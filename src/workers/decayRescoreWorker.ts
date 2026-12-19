import { Worker, Job } from 'bullmq';
import { connection } from '../lib/queue';
import { enqueueScrape, QuotaExceededError } from '../lib/quota';
import { queryAsSystem } from '../lib/database';
import { calculateDecay } from '../core/signals/intentDecay';
import { SecureLogger } from '../utils/logger';
import { Server } from 'socket.io';
import { IS_COVOSPAN } from '../config/mode';
import { isFeatureEnabled, Feature } from '../config/featureFlags';

export async function startDecayRescoreWorker(io: Server) {
    const worker = new Worker('decay-rescore', async (_job: Job) => {
        const BATCH_SIZE = 200;
        let cursor: string | null = null;
        let totalProcessed = 0;

        // OPS-01: Keyset batching — avoids loading all scrape_results into memory at once.
        // Rows flip to Dead while we walk, so an OFFSET would skip the rows that shift into its place.
        while (true) {
            const leads = await queryAsSystem(
                `SELECT job_id AS id, organization_id, domain AS company_name, domain AS url, 
                        -- Rows stored before base_score was written have 0; start those from the friction score.
                        COALESCE(NULLIF(base_score, 0), friction_score) AS base_score,
                        signal_captured_at, decay_status, previous_decay_status
                 FROM scrape_results
                 WHERE decay_status != 'Dead' AND ($1::uuid IS NULL OR job_id > $1)
                 ORDER BY job_id
                 LIMIT $2`,
                [cursor, BATCH_SIZE]
            );

            if (leads.rows.length === 0) break;

            for (const lead of leads.rows) {
                const decay = calculateDecay(parseFloat(lead.base_score), new Date(lead.signal_captured_at));
                
                // 2. Detect transition
                const statusChanged = lead.decay_status !== decay.status;
                const transitionedToCold = lead.decay_status === 'Warm' && decay.status === 'Cold';

                // 3. Update DB
                await queryAsSystem(
                    `UPDATE scrape_results SET 
                        freshness_score = $1, 
                        decay_status = $2, 
                        last_decay_calc = NOW(), 
                        previous_decay_status = $3
                     WHERE job_id = $4`,
                    [decay.decayedScore, decay.status, statusChanged ? lead.decay_status : lead.previous_decay_status, lead.id]
                );

                // 4. Handle transitions
                if (transitionedToCold) {
                    io.to(`org:${lead.organization_id}`).emit('lead:re_engage_alert', {
                        leadId: lead.id,
                        companyName: SecureLogger.maskPII(lead.company_name),
                        daysSince: decay.daysSince,
                        decayStatus: 'Cold',
                        previousStatus: 'Warm',
                        reengageUrl: `/leads/${lead.id}`
                    });

                    // 5. Hunter Mode Integration (CovoSpan Only)
                    if (IS_COVOSPAN && isFeatureEnabled(Feature.AUTONOMOUS_HUNTER, 'paid')) {
                        if (decay.decayedScore > 75) {
                            console.log(`[Hunter] Auto-rescrape triggered for ${lead.id} due to decay.`);
                            try {
                                await enqueueScrape(lead.organization_id, {
                                    jobId: `rescrape_${lead.id}_${Date.now()}`,
                                    url: lead.url,
                                    organizationId: lead.organization_id,
                                    reason: 'decay_threshold'
                                });
                                io.to(`org:${lead.organization_id}`).emit('hunter:auto_rescrape_queued', {
                                    leadId: lead.id,
                                    reason: 'decay_threshold'
                                });
                            } catch (e: any) {
                                if (!(e instanceof QuotaExceededError)) throw e;
                                console.warn(`[Hunter] Rescrape of ${lead.id} skipped: ${e.message}`);
                            }
                        }
                    }
                }

                // 6. Handle Death (Soft-delete — FLOW-06 fix: never hard-DELETE live data)
                if (decay.status === 'Dead') {
                    await queryAsSystem(
                        `INSERT INTO archived_scrape_results
                         SELECT *, NOW() as archived_at, 'Signal expired (Dead status)' as archival_reason
                         FROM scrape_results WHERE job_id = $1
                         ON CONFLICT DO NOTHING`,
                        [lead.id]
                    );
                    // Soft-delete: mark as Dead + set archived_at; do NOT hard DELETE.
                    await queryAsSystem(
                        `UPDATE scrape_results SET decay_status = 'Dead', last_decay_calc = NOW() WHERE job_id = $1`,
                        [lead.id]
                    );
                    io.to(`org:${lead.organization_id}`).emit('lead:archived', { leadId: lead.id });
                }
            }

            totalProcessed += leads.rows.length;
            if (leads.rows.length < BATCH_SIZE) break;
            cursor = leads.rows[leads.rows.length - 1].id;
        }

        // M-06: Rescore lead_cards (signal-pipeline originated leads)
        // These were previously never rescored because the worker only queried scrape_results.
        try {
            let leadCursor: string | null = null;
            while (true) {
                const pipelineLeads = await queryAsSystem(
                    `SELECT lead_id, org_id, company_name, intent_score, decay_score, created_at,
                            COALESCE(decay_status, 'Hot') as decay_status
                     FROM lead_cards
                     WHERE COALESCE(decay_status, 'Hot') != 'Dead' AND ($1::uuid IS NULL OR lead_id > $1)
                     ORDER BY lead_id
                     LIMIT $2`,
                    [leadCursor, BATCH_SIZE]
                );
                if (pipelineLeads.rows.length === 0) break;

                for (const lead of pipelineLeads.rows) {
                    const decay = calculateDecay(parseFloat(lead.intent_score), new Date(lead.created_at));

                    const transitionedToCold = lead.decay_status === 'Warm' && decay.status === 'Cold';

                    await queryAsSystem(
                        `UPDATE lead_cards SET 
                            decay_score = $1,
                            decay_status = $2,
                            last_decay_calc = NOW()
                         WHERE lead_id = $3`,
                        [decay.decayedScore, decay.status, lead.lead_id]
                    );

                    if (transitionedToCold) {
                        io.to(`org:${lead.org_id}`).emit('lead:re_engage_alert', {
                            leadId: lead.lead_id,
                            companyName: SecureLogger.maskPII(lead.company_name),
                            daysSince: decay.daysSince,
                            decayStatus: 'Cold',
                            previousStatus: 'Warm',
                            reengageUrl: `/leads/${lead.lead_id}`,
                            source: 'pipeline'
                        });
                    }

                    if (decay.status === 'Dead') {
                        // Archive dead pipeline leads (soft delete via status)
                        await queryAsSystem(
                            `UPDATE lead_cards SET decay_status = 'Dead', archived_at = NOW() WHERE lead_id = $1`,
                            [lead.lead_id]
                        );
                        io.to(`org:${lead.org_id}`).emit('lead:archived', { leadId: lead.lead_id, source: 'pipeline' });
                    }
                }

                totalProcessed += pipelineLeads.rows.length;
                if (pipelineLeads.rows.length < BATCH_SIZE) break;
                leadCursor = pipelineLeads.rows[pipelineLeads.rows.length - 1].lead_id;
            }
        } catch (e: any) {
            console.warn('[DecayWorker] lead_cards rescore failed (table may not have decay columns yet):', e.message);
        }

        return { processed: totalProcessed };
    }, { connection });

    console.log('[DecayWorker] Daily resonance monitor active.');
    return worker;
}
