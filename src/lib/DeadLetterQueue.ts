export interface FailedAnalysis {
    id?: string;
    timestamp?: string;
    url: string;
    error: string;
    rawText: string;
    llmResponse?: string;
    sourceQueue?: string;
    organizationId?: string;
    metadata?: any;
}

import { query } from './database';
import { tenantRlsStatements, TENANT_TABLES } from './db/rlsPolicies';
import { dlqQueue, tier2Queue } from './queue';
import crypto from 'crypto';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
let dbUnreachableUntil = 0;
const DB_COOLDOWN_MS = 60000; // 1 minute circuit-breaker cooldown

function normalizeSignal(row: any): any {
    // raw_text is shortened for display, so a retry uses the whole signal when it was kept.
    if (row.metadata?.signal) return row.metadata.signal;

    let rawPayload: Record<string, any> = {};
    try {
        if (typeof row.raw_text === 'string') {
            rawPayload = JSON.parse(row.raw_text);
        } else if (row.raw_text) {
            rawPayload = row.raw_text;
        }
    } catch {
        rawPayload = { raw_content: row.raw_text };
    }

    const companyName = row.metadata?.company_name || rawPayload.company_name_clean || rawPayload.company_name_raw || row.url || 'Unknown Company';
    
    const signal = {
        signal_id: row.metadata?.signal_id || crypto.randomUUID(),
        source_id: rawPayload.source_id || 'dlq_retry',
        source_tier: rawPayload.source_tier || 'TIER_2',
        collected_at: rawPayload.collected_at || row.created_at || new Date().toISOString(),
        company_name_raw: companyName,
        company_name_clean: companyName,
        cin: rawPayload.cin || null,
        geo_state: rawPayload.geo_state || 'Unknown',
        sector_inferred: rawPayload.sector_inferred || 'Unknown',
        signal_strength_I0: rawPayload.signal_strength_I0 || 0.8,
        lambda: rawPayload.lambda || 0.05,
        raw_payload: rawPayload.raw_payload || rawPayload || {},
        pii_safe: rawPayload.pii_safe !== false,
        geo_market: rawPayload.geo_market || 'IN'
    };

    return signal;
}

export const DeadLetterQueue = {
    log: async (failure: FailedAnalysis) => {
        // organization_id is a UUID foreign key; callers also pass 'default' or entity ids, which made the insert throw.
        const ref = failure.organizationId;
        const orgId = ref && UUID_RE.test(ref) ? ref : null;
        const metadata = ref && !orgId ? { ...failure.metadata, organization_ref: ref } : failure.metadata;
        try {
            await query(
                'INSERT INTO dead_letter_queue (url, error, raw_text, llm_response, source_queue, organization_id, metadata) VALUES ($1, $2, $3, $4, $5, $6, $7)',
                [
                    failure.url,
                    failure.error,
                    failure.rawText,
                    failure.llmResponse || null,
                    failure.sourceQueue || null,
                    orgId,
                    metadata ? JSON.stringify(metadata) : null
                ]
            );
            console.error(`[DLQ] Logged failed analysis for ${failure.url}`);
        } catch (err) {
            console.error('[DLQ] Postgres fail to write to dead letter queue:', err);
        }
        // Alert even when the row could not be stored.
        try {
            await dlqQueue.add('alert_failure', failure);
        } catch (err) {
            console.error('[DLQ] Failed to enqueue the failure alert:', err);
        }
    },

    getAll: async (): Promise<FailedAnalysis[]> => {
        try {
            const result = await query('SELECT * FROM dead_letter_queue ORDER BY created_at DESC LIMIT 100');
            return result.rows.map(row => ({
                id: row.id,
                timestamp: row.created_at,
                url: row.url,
                error: row.error,
                rawText: row.raw_text,
                llmResponse: row.llm_response,
                sourceQueue: row.source_queue,
                organizationId: row.organization_id,
                metadata: row.metadata
            }));
        } catch (err) {
            console.error('[DLQ] Postgres fail to read dead letter queue:', err);
            return [];
        }
    },

    delete: async (id: string) => {
        await query('DELETE FROM dead_letter_queue WHERE id = $1', [id]);
    },

    retry: async (id: string) => {
        const result = await query('SELECT * FROM dead_letter_queue WHERE id = $1', [id]);
        if (result.rows.length === 0) throw new Error("DLQ entry not found");
        
        const row = result.rows[0];
        const signal = normalizeSignal(row);
        
        // Re-inject into the target queue (defaulting to tier 2 for automated re-analysis)
        await tier2Queue.add('re-analysis', {
            signal,
            is_triangulated: !!row.metadata?.is_triangulated,
            triangulated_sources: row.metadata?.triangulated_sources || [],
            is_retry: true,
            original_error: row.error,
            // Tier 2 reads org_id; without it the lead is not filed under this tenant.
            org_id: row.organization_id ?? undefined
        });

        // Remove from DLQ on successful re-enqueue
        await query('DELETE FROM dead_letter_queue WHERE id = $1', [id]);
    },

    /**
     * OPS-03: Archive entries older than `ageDays` days into a separate archive table.
     * Prevents unbounded dead_letter_queue table growth which degrades the admin UI.
     * Should be called on a recurring schedule (e.g. monthly).
     */
    archiveOldEntries: async (ageDays: number = 30): Promise<{ archived: number }> => {
        const now = Date.now();
        if (now < dbUnreachableUntil) {
            // Database is in cooldown state after connection failure. Skip silently.
            return { archived: 0 };
        }

        try {
            // Ensure archive table exists (idempotent)
            await query(`
                CREATE TABLE IF NOT EXISTS dead_letter_queue_archive (
                    LIKE dead_letter_queue INCLUDING ALL,
                    archived_at TIMESTAMPTZ DEFAULT NOW()
                )
            `);
            // LIKE does not copy row level security, so an archive created here would be readable by every tenant.
            for (const statement of tenantRlsStatements({ force: false, tables: TENANT_TABLES.filter((t) => t.table === 'dead_letter_queue_archive') })) {
                await query(statement);
            }

            // Move old entries to archive table
            const result = await query(`
                WITH moved AS (
                    DELETE FROM dead_letter_queue
                    WHERE created_at < NOW() - ($1 || ' days')::INTERVAL
                    RETURNING *
                )
                INSERT INTO dead_letter_queue_archive SELECT *, NOW() FROM moved
                RETURNING id
            `, [ageDays]);

            const archived = result.rowCount ?? 0;
            console.log(`[DLQ] Archived ${archived} entries older than ${ageDays} days.`);
            return { archived };
        } catch (err: any) {
            // Trigger circuit breaker cooldown
            dbUnreachableUntil = Date.now() + DB_COOLDOWN_MS;
            console.warn('[DLQ] archiveOldEntries skipped due to database connection issue:', err.message);
            return { archived: 0 };
        }
    }
};
