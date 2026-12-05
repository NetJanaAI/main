import { Pool, PoolClient } from 'pg';
import format from 'pg-format';
import { tenantRlsStatements } from './db/rlsPolicies';
import { createMasterSchema } from './db/masterSchema';

// Read database configuration from environment (supports direct DATABASE_URL or Vercel Supabase integration POSTGRES_URL)
const DATABASE_URL = process.env.DATABASE_URL ||
    process.env.POSTGRES_URL ||
    process.env.POSTGRES_PRISMA_URL ||
    process.env.POSTGRES_URL_NON_POOLING ||
    process.env.SUPABASE_POSTGRES_URL;

let pool: Pool | null = null;


if (DATABASE_URL) {
    try {
        pool = new Pool({
            connectionString: DATABASE_URL,
            ssl: process.env.NODE_ENV === 'production'
                ? {
                    rejectUnauthorized: process.env.PG_SSL_REJECT_UNAUTHORIZED !== 'false',
                    ca: process.env.PG_SSL_CA_CERT
                        ? process.env.PG_SSL_CA_CERT
                        : (process.env.PG_SSL_CA_PATH
                            ? require('fs').readFileSync(process.env.PG_SSL_CA_PATH, 'utf8')
                            : undefined)
                  }
                : false,
            max: 20, // Limit concurrent connections to avoid saturating DB
            idleTimeoutMillis: 30000,
            connectionTimeoutMillis: 5000, // Fail fast if DB is unreachable
        });

        pool.on('error', (err) => {
            console.error('[Database] Unexpected error on idle client', err);
        });

        console.log(`[Database] Initialized PostgreSQL connection pool.`);
    } catch (e: any) {
        console.warn(`[Database] Failed to initialize PostgreSQL pool: ${e.message}`);
    }
} else {
    console.warn('[Database] DATABASE_URL not provided. Postgres persistence is disabled.');
}

/**
 * Execute a parameterized query.
 */
export async function query(text: string, params?: any[]) {
    if (!pool) {
        throw new Error('Database is not initialized (DATABASE_URL missing).');
    }

    // Simple query execution
    const start = Date.now();
    try {
        const res = await pool.query(text, params);
        const duration = Date.now() - start;
        // console.log(`[Database] Executed query in ${duration}ms: ${text.substring(0, 100)}...`);
        return res;
    } catch (error: any) {
        console.error(`[Database] Query error:`, error.message);
        throw error;
    }
}

/**
 * P0-A Fix: Executes a query scoped to a specific organization, setting the
 * Postgres session variable `app.current_organization_id` so that all RLS
 * policies on multi-tenant tables (lead_cards, scrape_results, campaigns, etc.)
 * are properly enforced.
 *
 * In production, an empty/missing orgId hard-fails to prevent silent data leaks.
 * In development, it falls back to an unscoped query with a loud warning.
 */
export async function queryWithOrg(text: string, params: any[], orgId: string | undefined) {
    if (!pool) {
        throw new Error('Database is not initialized (DATABASE_URL missing).');
    }

    const isProduction = process.env.NODE_ENV === 'production';

    if (!orgId) {
        if (isProduction) {
            throw new Error('[Database:RLS] queryWithOrg called without orgId in production. Refusing to execute unscoped query.');
        }
        // Dev: fall through with a clear warning so it's visible in logs
        console.warn('[Database:RLS] ⚠️  queryWithOrg called without orgId (dev mode). Running unscoped — RLS NOT enforced.');
        return query(text, params);
    }

    const client = await pool.connect();
    try {
        // set_config(..., true) lasts only for the current transaction. Without an explicit
        // BEGIN each statement is its own transaction, the setting is gone before the real
        // query runs, and (behind a transaction pooler) the two could use different connections.
        await client.query('BEGIN');
        await client.query("SELECT set_config('app.current_organization_id', $1, true)", [orgId]);
        const res = await client.query(text, params);
        await client.query('COMMIT');
        return res;
    } catch (error: any) {
        await rollbackQuietly(client);
        console.error(`[Database:RLS] Query error (org=${orgId}):`, error.message);
        throw error;
    } finally {
        client.release();
    }
}

async function rollbackQuietly(client: PoolClient) {
    try { await client.query('ROLLBACK'); } catch { /* connection already broken; release will discard it */ }
}

/**
 * Executes a query with system-level privileges, bypassing tenant RLS scopes.
 * Used for system workers (like pull APIs or canary alerts) that have validated
 * system-level authentication materials.
 */
export async function queryAsSystem(text: string, params: any[]) {
    if (!pool) {
        throw new Error('Database is not initialized (DATABASE_URL missing).');
    }

    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        await client.query("SELECT set_config('app.bypass_rls', 'true', true)");
        const res = await client.query(text, params);
        await client.query('COMMIT');
        return res;
    } catch (error: any) {
        await rollbackQuietly(client);
        console.error('[Database:System] Query error:', error.message);
        throw error;
    } finally {
        client.release();
    }
}


/**
 * P0-A Fix: Executes a function within a client transaction already scoped to the
 * given orgId. Use this for multi-statement ops that must share RLS context and
 * run atomically (e.g., insert lead + insert audit log in the same transaction).
 *
 * Usage:
 *   await withOrgTransaction(orgId, async (client) => {
 *       await client.query('INSERT INTO lead_cards ...', [...]);
 *       await client.query('INSERT INTO audit_logs ...', [...]);
 *   });
 */
export async function withOrgTransaction(
    orgId: string | undefined,
    fn: (client: PoolClient) => Promise<void>
): Promise<void> {
    if (!pool) {
        throw new Error('Database is not initialized (DATABASE_URL missing).');
    }

    const isProduction = process.env.NODE_ENV === 'production';
    if (!orgId && isProduction) {
        throw new Error('[Database:RLS] withOrgTransaction called without orgId in production.');
    }

    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        if (orgId) {
            await client.query("SELECT set_config('app.current_organization_id', $1, true)", [orgId]);
        }
        await fn(client);
        await client.query('COMMIT');
    } catch (e) {
        await client.query('ROLLBACK');
        throw e;
    } finally {
        client.release();
    }
}

/**
 * Runs `fn` in one transaction with RLS bypassed, for system work that spans tenants
 * (for example applying a provider webhook). Rolls back if `fn` throws.
 */
export async function withSystemTransaction(fn: (client: PoolClient) => Promise<void>): Promise<void> {
    if (!pool) {
        throw new Error('Database is not initialized (DATABASE_URL missing).');
    }
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        await client.query("SELECT set_config('app.bypass_rls', 'true', true)");
        await fn(client);
        await client.query('COMMIT');
    } catch (e) {
        await rollbackQuietly(client);
        throw e;
    } finally {
        client.release();
    }
}

/**
 * Perform initial database setup/migration (idempotent).
 */
export async function initDb() {
    if (!pool) return;

    console.log('[Database] Running idempotency migration check...');

    const client = await connectWithRetry(pool);
    try {
        await client.query('BEGIN');

        // 1. Tenants Table (Stage 9)
        await client.query(`
            CREATE TABLE IF NOT EXISTS tenants (
                id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                name TEXT NOT NULL UNIQUE,
                display_name TEXT,
                clerk_user_id TEXT UNIQUE,
                clerk_org_id TEXT UNIQUE,
                api_key_hash TEXT,
                quota_limit INT DEFAULT 100,
                plan TEXT DEFAULT 'free',
                tier TEXT DEFAULT 'free',
                created_at TIMESTAMPTZ DEFAULT NOW()
            );
        `);

        // Migration logic for existing tables
        try { await client.query("ALTER TABLE tenants ADD COLUMN IF NOT EXISTS display_name TEXT"); } catch(e) {}
        try { await client.query("ALTER TABLE tenants ADD COLUMN IF NOT EXISTS clerk_user_id TEXT UNIQUE"); } catch(e) {}
        try { await client.query("ALTER TABLE tenants ADD COLUMN IF NOT EXISTS clerk_org_id TEXT UNIQUE"); } catch(e) {}
        try { await client.query("ALTER TABLE tenants ADD COLUMN IF NOT EXISTS plan TEXT DEFAULT 'free'"); } catch(e) {}
        try { await client.query("ALTER TABLE tenants ADD COLUMN IF NOT EXISTS tier TEXT DEFAULT 'free'"); } catch(e) {}
        // Razorpay subscription that extra seats are billed to (NULL = no paid plan on file).
        try { await client.query("ALTER TABLE tenants ADD COLUMN IF NOT EXISTS razorpay_subscription_id TEXT"); } catch(e) {}
        // Last status Razorpay reported for that subscription (created, authenticated, active, ...).
        try { await client.query("ALTER TABLE tenants ADD COLUMN IF NOT EXISTS razorpay_subscription_status TEXT"); } catch(e) {}
        // Set when Clerk reports the user or organisation deleted. Inactive tenants cannot authenticate; their data stays until an admin purges it.
        try { await client.query("ALTER TABLE tenants ADD COLUMN IF NOT EXISTS deactivated_at TIMESTAMPTZ"); } catch(e) {}
        // Set when VanishProtocol.purge has erased the tenant's data; the row stays as an anonymous tombstone for the audit trail.
        try { await client.query("ALTER TABLE tenants ADD COLUMN IF NOT EXISTS purged_at TIMESTAMPTZ"); } catch(e) {}
        try { await client.query("CREATE UNIQUE INDEX IF NOT EXISTS idx_tenants_razorpay_subscription ON tenants (razorpay_subscription_id) WHERE razorpay_subscription_id IS NOT NULL"); } catch(e) {}
        // Creation time of the newest Razorpay event applied, so a late older event cannot overwrite it.
        try { await client.query("ALTER TABLE tenants ADD COLUMN IF NOT EXISTS razorpay_status_at TIMESTAMPTZ"); } catch(e) {}
        // Razorpay delivers at least once; the event id is recorded in the same transaction as its effect.
        await client.query(`
            CREATE TABLE IF NOT EXISTS razorpay_events (
                event_id TEXT PRIMARY KEY,
                event_type TEXT NOT NULL,
                received_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
            );
        `);

        // 1.5 Data Source Credentials Table
        await client.query(`
            CREATE TABLE IF NOT EXISTS data_source_credentials (
                id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                organization_id UUID REFERENCES tenants(id),
                provider TEXT NOT NULL,
                credential_name TEXT NOT NULL,
                credential_value TEXT NOT NULL, -- Encrypted
                is_active BOOLEAN DEFAULT TRUE,
                created_at TIMESTAMPTZ DEFAULT NOW(),
                updated_at TIMESTAMPTZ DEFAULT NOW()
            );
        `);

        // Insert Default Tenant if none exists
        await client.query(`
            INSERT INTO tenants (name) VALUES ('Default Organization') ON CONFLICT (name) DO NOTHING;
        `);

        // Get the default organization ID to use as a default for other tables
        const defaultOrgRes = await client.query("SELECT id FROM tenants WHERE name = 'Default Organization' LIMIT 1");
        const defaultOrgId = defaultOrgRes.rows[0]?.id;

        if (!defaultOrgId) {
            throw new Error('[Database] FATAL: Default org not found — migration cannot continue.');
        }

        // 1.4 Webhook Secrets & Allowed IPs
        await client.query(`
            CREATE TABLE IF NOT EXISTS webhook_secrets (
                id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                organization_id UUID REFERENCES tenants(id),
                source TEXT NOT NULL,
                secret_hash TEXT NOT NULL,
                created_at TIMESTAMPTZ DEFAULT NOW()
            );

            CREATE TABLE IF NOT EXISTS allowed_ips (
                id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                organization_id UUID REFERENCES tenants(id),
                cidr TEXT NOT NULL,
                label TEXT,
                created_at TIMESTAMPTZ DEFAULT NOW()
            );
        `);

        // 1.5 Dead Letter Queue
        await client.query(`
            CREATE TABLE IF NOT EXISTS dead_letter_queue (
                id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                url TEXT,
                error TEXT,
                raw_text TEXT,
                llm_response TEXT,
                source_queue TEXT,
                organization_id UUID REFERENCES tenants(id),
                metadata JSONB,
                created_at TIMESTAMPTZ DEFAULT NOW()
            );
        `);
        // Migration for existing DLQ tables
        try { await client.query("ALTER TABLE dead_letter_queue ADD COLUMN IF NOT EXISTS source_queue TEXT"); } catch(e) {}
        try { await client.query("ALTER TABLE dead_letter_queue ADD COLUMN IF NOT EXISTS organization_id UUID REFERENCES tenants(id)"); } catch(e) {}
        try { await client.query("ALTER TABLE dead_letter_queue ADD COLUMN IF NOT EXISTS metadata JSONB"); } catch(e) {}
        // Created here (not only lazily by DeadLetterQueue.archiveOldEntries) so it gets a tenant policy below.
        await client.query(`
            CREATE TABLE IF NOT EXISTS dead_letter_queue_archive (
                LIKE dead_letter_queue INCLUDING ALL,
                archived_at TIMESTAMPTZ DEFAULT NOW()
            );
        `);

        // 2. PII Vault Table
        await client.query(`
            CREATE TABLE IF NOT EXISTS pii_vault (
                token TEXT PRIMARY KEY,
                original_value TEXT NOT NULL,
                pii_type TEXT NOT NULL,
                region_id TEXT NOT NULL,
                organization_id UUID REFERENCES tenants(id) DEFAULT '${defaultOrgId}',
                created_at TIMESTAMPTZ DEFAULT NOW()
            );
        `);

        // 3. Scrape Results Table
        await client.query(`
            CREATE TABLE IF NOT EXISTS scrape_results (
                job_id UUID PRIMARY KEY,
                domain TEXT NOT NULL,
                friction_score INT NOT NULL,
                signals JSONB,
                geo_country TEXT,
                estimated_roi INT,
                compliance_verified BOOLEAN,
                critic_analysis JSONB,
                screenshot_path TEXT,
                spider_stats JSONB,
                organization_id UUID REFERENCES tenants(id) DEFAULT '${defaultOrgId}',
                timestamp TIMESTAMPTZ DEFAULT NOW(),

                -- UI-04: Adversarial Critic output columns (referenced by GET /api/leads/:id/intelligence)
                grounding_score DECIMAL(4,3) DEFAULT NULL,
                citations JSONB DEFAULT NULL,

                -- Intent Decay Tracking (Phase 5)
                base_score DECIMAL(5,2) DEFAULT 0,
                signal_captured_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                freshness_score DECIMAL(5,2) DEFAULT 100,
                decay_status VARCHAR(10) DEFAULT 'Hot',
                last_decay_calc TIMESTAMPTZ,
                previous_decay_status VARCHAR(10),

                -- Influence & Alpha Scoring (Phase 6)
                influence_score DECIMAL(5,2) DEFAULT 0,
                influence_enriched_at TIMESTAMPTZ,
                alpha_score DECIMAL(5,2) DEFAULT 0
            );
        `);

        // Indices for decay tracking
        await client.query(`CREATE INDEX IF NOT EXISTS idx_leads_decay_status ON scrape_results (organization_id, decay_status);`);
        await client.query(`CREATE INDEX IF NOT EXISTS idx_leads_freshness ON scrape_results (organization_id, freshness_score);`);
        await client.query(`CREATE INDEX IF NOT EXISTS idx_leads_alpha ON scrape_results (organization_id, alpha_score);`);

        // Archive Table
        await client.query(`
            CREATE TABLE IF NOT EXISTS archived_scrape_results (
                LIKE scrape_results INCLUDING ALL,
                archived_at TIMESTAMPTZ DEFAULT NOW(),
                archival_reason TEXT
            );
        `);

        // 4. Capsule Log Table (Stage 5) — no upstream deps beyond tenants
        await client.query(`
            CREATE TABLE IF NOT EXISTS capsule_log (
                id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                job_id TEXT NOT NULL,
                domain TEXT NOT NULL,
                capsule JSONB NOT NULL,
                status TEXT NOT NULL DEFAULT 'pending',
                delivered_at TIMESTAMPTZ,
                organization_id UUID REFERENCES tenants(id) DEFAULT '${defaultOrgId}',
                created_at TIMESTAMPTZ DEFAULT NOW()
            );
        `);

        // 5. Scrape Schedules Table (Stage 6) — no upstream deps beyond tenants
        await client.query(`
            CREATE TABLE IF NOT EXISTS scrape_schedules (
                id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                domain TEXT NOT NULL UNIQUE,
                cron_expression TEXT NOT NULL,
                use_online_ai BOOLEAN DEFAULT false,
                spider_mode BOOLEAN DEFAULT false,
                max_pages INT DEFAULT 5,
                organization_id UUID REFERENCES tenants(id) DEFAULT '${defaultOrgId}',
                created_at TIMESTAMPTZ DEFAULT NOW(),
                last_run TIMESTAMPTZ
            );
        `);
        // Multi-tenant remediation: schedules are unique per org/domain, not globally.
        try { await client.query("ALTER TABLE scrape_schedules DROP CONSTRAINT IF EXISTS scrape_schedules_domain_key"); } catch(e) {}
        await client.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_scrape_schedules_org_domain ON scrape_schedules (organization_id, domain);`);

        // 6. Campaigns Table (Stage 6) — must exist before roi_exports
        await client.query(`
            CREATE TABLE IF NOT EXISTS campaigns (
                id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                domain TEXT NOT NULL UNIQUE,
                state TEXT NOT NULL DEFAULT 'DISCOVERED',
                capsule_id TEXT,
                notes TEXT,
                organization_id UUID REFERENCES tenants(id) DEFAULT '${defaultOrgId}',
                created_at TIMESTAMPTZ DEFAULT NOW(),
                updated_at TIMESTAMPTZ DEFAULT NOW()
            );
        `);
        // Multi-tenant remediation: campaign domains must only be unique per org.
        try { await client.query("ALTER TABLE campaigns DROP CONSTRAINT IF EXISTS campaigns_domain_key"); } catch(e) {}
        await client.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_campaigns_org_domain ON campaigns (organization_id, domain);`);

        // 7. Lead Influence Data Table (Phase 6) — requires scrape_results
        await client.query(`
            CREATE TABLE IF NOT EXISTS lead_influence_data (
                id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                lead_id UUID NOT NULL REFERENCES scrape_results(job_id) ON DELETE CASCADE,
                organization_id UUID NOT NULL,
                influence_map JSONB NOT NULL,
                enriched_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
            );
        `);
        await client.query(`CREATE INDEX IF NOT EXISTS idx_influence_lead ON lead_influence_data (lead_id);`);
        await client.query(`CREATE INDEX IF NOT EXISTS idx_influence_org ON lead_influence_data (organization_id);`);

        // 8. ROI Exports Table (Phase 7) — requires campaigns
        await client.query(`
            CREATE TABLE IF NOT EXISTS roi_exports (
                id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                campaign_id UUID NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
                organization_id UUID NOT NULL,
                generated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                hmac_hash TEXT NOT NULL,
                is_redacted BOOLEAN DEFAULT false
            );
        `);
        await client.query(`CREATE INDEX IF NOT EXISTS idx_roi_campaign ON roi_exports (campaign_id);`);
        await client.query(`CREATE INDEX IF NOT EXISTS idx_roi_org ON roi_exports (organization_id);`);

        // 9. Organization Seats Table
        await client.query(`
            CREATE TABLE IF NOT EXISTS organization_seats (
                id TEXT PRIMARY KEY,
                organization_id UUID NOT NULL REFERENCES tenants(id),
                email TEXT NOT NULL,
                name TEXT NOT NULL,
                status TEXT NOT NULL DEFAULT 'active',
                created_at TIMESTAMPTZ DEFAULT NOW(),
                UNIQUE(organization_id, email)
            );
        `);
        // Razorpay add-on that paid for this seat. A 'billing' seat has been reserved but its charge is unconfirmed.
        await client.query(`ALTER TABLE organization_seats ADD COLUMN IF NOT EXISTS razorpay_addon_id TEXT;`);
        await client.query(`ALTER TABLE organization_seats ENABLE ROW LEVEL SECURITY;`);

        // 10. Audit Logs Table (SOC2 Compliance)
        await client.query(`
            CREATE TABLE IF NOT EXISTS audit_logs (
                id UUID PRIMARY KEY,
                actor_id TEXT NOT NULL,
                organization_id UUID NOT NULL REFERENCES tenants(id),
                action TEXT NOT NULL,
                resource TEXT NOT NULL,
                metadata JSONB,
                signature TEXT NOT NULL,
                timestamp TIMESTAMPTZ NOT NULL
            );
        `);
        await client.query(`ALTER TABLE audit_logs ENABLE ROW LEVEL SECURITY;`);

        // 11. Lead Cards Table (Step 5)
        await client.query(`
            CREATE TABLE IF NOT EXISTS lead_cards (
                lead_id UUID PRIMARY KEY,
                org_id TEXT NOT NULL, -- Changed to TEXT to support resolveEntitySafe logic
                company_name TEXT NOT NULL,
                geo_state TEXT NOT NULL,
                sector TEXT,
                source_id TEXT NOT NULL,
                source_tier TEXT NOT NULL,
                verity_tier TEXT NOT NULL,
                buying_stage TEXT,
                procurement_category TEXT,
                procurement_timeline TEXT,
                intent_score INT NOT NULL,
                decay_score DECIMAL(5,2) NOT NULL,
                -- Audit remediation: triangulation + decay lifecycle columns
                is_triangulated BOOLEAN DEFAULT false,
                triangulated_sources JSONB,
                corroborated BOOLEAN DEFAULT false,
                signal_count INT DEFAULT 1,
                decay_status VARCHAR(20) DEFAULT 'Hot',
                last_decay_calc TIMESTAMPTZ,
                archived_at TIMESTAMPTZ,
                card_company TEXT,
                card_why_now TEXT,
                card_what_they_need TEXT,
                card_do_this TEXT,
                push_status VARCHAR(20) DEFAULT 'PENDING',
                locked_until TIMESTAMPTZ,
                push_attempts INT DEFAULT 0,
                created_at TIMESTAMPTZ DEFAULT NOW(),
                feedback_status TEXT DEFAULT NULL,
                feedback_at TIMESTAMPTZ DEFAULT NULL,
                -- STUB-03: Contact email for outreach dispatch
                contact_email TEXT DEFAULT NULL
            );
        `);
        await client.query(`ALTER TABLE lead_cards ENABLE ROW LEVEL SECURITY;`);

        // Audit remediation migration: add columns if upgrading from older schema
        const leadCardMigrations = [
            "ALTER TABLE lead_cards ADD COLUMN IF NOT EXISTS is_triangulated BOOLEAN DEFAULT false",
            "ALTER TABLE lead_cards ADD COLUMN IF NOT EXISTS triangulated_sources JSONB",
            "ALTER TABLE lead_cards ADD COLUMN IF NOT EXISTS decay_status VARCHAR(20) DEFAULT 'Hot'",
            "ALTER TABLE lead_cards ADD COLUMN IF NOT EXISTS last_decay_calc TIMESTAMPTZ",
            "ALTER TABLE lead_cards ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ",
            "ALTER TABLE lead_cards ADD COLUMN IF NOT EXISTS push_status VARCHAR(20) DEFAULT 'PENDING'",
            "ALTER TABLE lead_cards ADD COLUMN IF NOT EXISTS locked_until TIMESTAMPTZ",
            "ALTER TABLE lead_cards ADD COLUMN IF NOT EXISTS push_attempts INT DEFAULT 0",
            // STUB-03: contact_email for outreach dispatch resolution
            "ALTER TABLE lead_cards ADD COLUMN IF NOT EXISTS contact_email TEXT DEFAULT NULL",
            // UI-04: grounding_score + citations for /intelligence endpoint
            "ALTER TABLE scrape_results ADD COLUMN IF NOT EXISTS grounding_score DECIMAL(4,3) DEFAULT NULL",
            "ALTER TABLE scrape_results ADD COLUMN IF NOT EXISTS citations JSONB DEFAULT NULL"
        ];
        for (const migration of leadCardMigrations) {
            try {
                await client.query(migration);
            } catch (e: any) {
                // DB-03: Log swallowed migration errors so silent partial migrations are detectable in logs.
                // Expected errors (e.g. column already exists with a different type) will surface here.
                if (!e.message?.includes('already exists')) {
                    console.error(`[Database] Migration warning: ${migration.substring(0, 80)}... Error: ${e.message}`);
                }
            }
        }

        // Performance indexes for lead_cards
        await client.query(`CREATE INDEX IF NOT EXISTS idx_lead_cards_org ON lead_cards (org_id);`);
        await client.query(`CREATE INDEX IF NOT EXISTS idx_lead_cards_decay ON lead_cards (decay_status) WHERE decay_status != 'Dead';`);
        await client.query(`CREATE INDEX IF NOT EXISTS idx_lead_cards_score ON lead_cards (intent_score DESC);`);
        await client.query(`CREATE INDEX IF NOT EXISTS idx_lead_cards_source ON lead_cards (org_id, source_id);`);
        await client.query(`CREATE INDEX IF NOT EXISTS idx_lead_cards_push_queue ON lead_cards (push_status, locked_until);`);

        // 11A. Organization Canonical Registry (Phase 2)
        await client.query(`
            CREATE TABLE IF NOT EXISTS org_registry (
                org_id          TEXT PRIMARY KEY,
                canonical_name  TEXT NOT NULL,
                geo_state       TEXT NOT NULL,
                geo_market      TEXT NOT NULL DEFAULT 'IN',
                phonetic_key    TEXT,
                cin             TEXT,
                resolution_method TEXT NOT NULL,
                first_seen      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                last_signal_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                signal_count    INT NOT NULL DEFAULT 1,
                cumulative_score DECIMAL(6,2) DEFAULT 0,
                verity_tier     TEXT NOT NULL DEFAULT 'UNSCORED',
                created_at      TIMESTAMPTZ DEFAULT NOW()
            );
        `);
        await client.query(`CREATE INDEX IF NOT EXISTS idx_org_canonical ON org_registry (canonical_name, geo_state);`);
        await client.query(`CREATE INDEX IF NOT EXISTS idx_org_phonetic  ON org_registry (phonetic_key, geo_state);`);
        await client.query(`CREATE INDEX IF NOT EXISTS idx_org_cin       ON org_registry (cin) WHERE cin IS NOT NULL;`);
        await client.query(`ALTER TABLE org_registry ADD COLUMN IF NOT EXISTS pan TEXT;`);
        await client.query(`ALTER TABLE org_registry ADD COLUMN IF NOT EXISTS company_status TEXT NOT NULL DEFAULT 'ACTIVE';`);
        await client.query(`ALTER TABLE org_registry ENABLE ROW LEVEL SECURITY;`);

        // 11B. Entity Merge Log (Phase 2)
        await client.query(`
            CREATE TABLE IF NOT EXISTS entity_merge_log (
                id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                raw_name        TEXT NOT NULL,
                clean_name      TEXT NOT NULL,
                merged_into     TEXT NOT NULL REFERENCES org_registry(org_id),
                resolution_method TEXT NOT NULL,
                merged_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
            );
        `);
        await client.query(`CREATE INDEX IF NOT EXISTS idx_merge_org ON entity_merge_log (merged_into);`);
        await client.query(`CREATE INDEX IF NOT EXISTS idx_merge_at  ON entity_merge_log (merged_at);`);
        await client.query(`ALTER TABLE entity_merge_log ENABLE ROW LEVEL SECURITY;`);

        // 11C. Canonical Entity Cache (InstaFinancials & Hybrid Entity Resolution)
        await client.query(`
            CREATE TABLE IF NOT EXISTS canonical_entity_cache (
                entity_id           TEXT PRIMARY KEY,
                canonical_name      TEXT NOT NULL,
                cin                 TEXT,
                pan                 TEXT,
                company_status      TEXT NOT NULL DEFAULT 'ACTIVE',
                incorporation_date  DATE,
                authorized_capital  NUMERIC(15,2),
                paid_up_capital     NUMERIC(15,2),
                registered_address  TEXT,
                registered_state    TEXT,
                registered_pincode  TEXT,
                nic_code            TEXT,
                nic_description     TEXT,
                directors           JSONB DEFAULT '[]'::jsonb,
                employees           JSONB DEFAULT '[]'::jsonb,
                charges             JSONB DEFAULT '[]'::jsonb,
                establishments      JSONB DEFAULT '[]'::jsonb,
                group_hierarchy     JSONB DEFAULT '{}'::jsonb,
                resolution_method   TEXT NOT NULL,
                enrichment_status   TEXT NOT NULL DEFAULT 'PENDING',
                created_at          TIMESTAMPTZ DEFAULT NOW(),
                updated_at          TIMESTAMPTZ DEFAULT NOW()
            );
        `);
        await client.query(`ALTER TABLE canonical_entity_cache ADD COLUMN IF NOT EXISTS employees JSONB DEFAULT '[]'::jsonb;`);
        await client.query(`CREATE INDEX IF NOT EXISTS idx_canonical_cin ON canonical_entity_cache (cin) WHERE cin IS NOT NULL;`);
        await client.query(`CREATE INDEX IF NOT EXISTS idx_canonical_pan ON canonical_entity_cache (pan) WHERE pan IS NOT NULL;`);
        await client.query(`CREATE INDEX IF NOT EXISTS idx_canonical_status ON canonical_entity_cache (company_status);`);
        await client.query(`CREATE INDEX IF NOT EXISTS idx_canonical_enrichment ON canonical_entity_cache (enrichment_status);`);
        await client.query(`ALTER TABLE canonical_entity_cache ENABLE ROW LEVEL SECURITY;`);
        await client.query(`
            DO $$
            BEGIN
                IF NOT EXISTS (
                    SELECT 1 FROM pg_policies WHERE tablename = 'canonical_entity_cache' AND policyname = 'allow_all_read'
                ) THEN
                    CREATE POLICY allow_all_read ON canonical_entity_cache FOR SELECT USING (TRUE);
                END IF;
                IF NOT EXISTS (
                    SELECT 1 FROM pg_policies WHERE tablename = 'canonical_entity_cache' AND policyname = 'allow_system_write'
                ) THEN
                    CREATE POLICY allow_system_write ON canonical_entity_cache FOR ALL USING (TRUE) WITH CHECK (TRUE);
                END IF;
            END
            $$;
        `);

        // 12. Knowledge Graph Nodes
        await client.query(`
            CREATE TABLE IF NOT EXISTS graph_nodes (
                id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                type TEXT NOT NULL, -- ORG, DIRECTOR, SECTOR, GEOSTATE, SOURCE
                label TEXT NOT NULL,
                data JSONB,
                organization_id UUID REFERENCES tenants(id) DEFAULT '${defaultOrgId}',
                created_at TIMESTAMPTZ DEFAULT NOW(),
                UNIQUE(type, label, organization_id)
            );
        `);
        await client.query(`CREATE INDEX IF NOT EXISTS idx_graph_nodes_type_label ON graph_nodes (type, label);`);
        await client.query(`ALTER TABLE graph_nodes ENABLE ROW LEVEL SECURITY;`);

        // 13. Knowledge Graph Edges
        await client.query(`
            CREATE TABLE IF NOT EXISTS graph_edges (
                id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                from_id UUID NOT NULL REFERENCES graph_nodes(id) ON DELETE CASCADE,
                to_id UUID NOT NULL REFERENCES graph_nodes(id) ON DELETE CASCADE,
                type TEXT NOT NULL, -- FILED_BY, LOCATED_IN, OPERATES_IN, TRIGGERED_BY, DIRECTOR_OF
                data JSONB,
                organization_id UUID REFERENCES tenants(id) DEFAULT '${defaultOrgId}',
                created_at TIMESTAMPTZ DEFAULT NOW(),
                UNIQUE(from_id, to_id, type, organization_id)
            );
        `);
        await client.query(`CREATE INDEX IF NOT EXISTS idx_graph_edges_from ON graph_edges (from_id);`);
        await client.query(`CREATE INDEX IF NOT EXISTS idx_graph_edges_to ON graph_edges (to_id);`);
        await client.query(`ALTER TABLE graph_edges ENABLE ROW LEVEL SECURITY;`);

        await client.query(`ALTER TABLE graph_edges ENABLE ROW LEVEL SECURITY;`);

        // 14. Outreach Logs
        await client.query(`
            CREATE TABLE IF NOT EXISTS outreach_logs (
                id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                lead_id UUID NOT NULL REFERENCES lead_cards(lead_id) ON DELETE CASCADE,
                channel TEXT NOT NULL, -- WABA, EMAIL, LINKEDIN
                status TEXT NOT NULL DEFAULT 'PENDING',
                sent_at TIMESTAMPTZ,
                organization_id UUID REFERENCES tenants(id) DEFAULT '${defaultOrgId}',
                created_at TIMESTAMPTZ DEFAULT NOW()
            );
        `);
        await client.query(`CREATE INDEX IF NOT EXISTS idx_outreach_lead ON outreach_logs (lead_id);`);
        await client.query(`CREATE INDEX IF NOT EXISTS idx_outreach_org_time ON outreach_logs (organization_id, created_at);`);
        await client.query(`ALTER TABLE outreach_logs ENABLE ROW LEVEL SECURITY;`);

        // 15. Approval Queue
        await client.query(`
            CREATE TABLE IF NOT EXISTS approval_queue (
                id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                lead_id UUID NOT NULL REFERENCES lead_cards(lead_id) ON DELETE CASCADE,
                approver_id TEXT,
                status TEXT NOT NULL DEFAULT 'PENDING', -- PENDING, APPROVED, REJECTED
                organization_id UUID REFERENCES tenants(id) DEFAULT '${defaultOrgId}',
                created_at TIMESTAMPTZ DEFAULT NOW(),
                UNIQUE(lead_id, organization_id)
            );
        `);
        await client.query(`CREATE INDEX IF NOT EXISTS idx_approval_status ON approval_queue (status);`);
        await client.query(`ALTER TABLE approval_queue ENABLE ROW LEVEL SECURITY;`);

        // 16. ConvoSpan Integration Config
        await client.query(`
            CREATE TABLE IF NOT EXISTS covospan_configs (
                id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                org_id       TEXT NOT NULL UNIQUE,
                endpoint_url TEXT NOT NULL,
                api_key      TEXT NOT NULL,
                hmac_secret  TEXT,
                campaign_id  TEXT,
                is_active    BOOLEAN NOT NULL DEFAULT TRUE,
                created_at   TIMESTAMPTZ DEFAULT NOW(),
                updated_at   TIMESTAMPTZ DEFAULT NOW()
            );
        `);
        await client.query(`CREATE INDEX IF NOT EXISTS idx_covospan_org ON covospan_configs (org_id);`);

        // 17. ConvoSpan Push Log
        await client.query(`
            CREATE TABLE IF NOT EXISTS covospan_push_log (
                id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                lead_id      UUID NOT NULL,
                org_id       TEXT NOT NULL,
                status       TEXT NOT NULL CHECK (status IN ('SUCCESS', 'FAILED', 'SKIPPED')),
                detail       TEXT,
                triggered_by TEXT NOT NULL DEFAULT 'auto',
                attempts     INT DEFAULT 0,
                campaign_id  TEXT,
                pushed_at    TIMESTAMPTZ DEFAULT NOW()
            );
        `);
        await client.query(`CREATE INDEX IF NOT EXISTS idx_covospan_log_org    ON covospan_push_log (org_id, pushed_at DESC);`);
        await client.query(`CREATE INDEX IF NOT EXISTS idx_covospan_log_lead   ON covospan_push_log (lead_id);`);
        await client.query(`CREATE INDEX IF NOT EXISTS idx_covospan_log_status ON covospan_push_log (org_id, status);`);

        // 17A. CraftMyFunnel Push Log
        await client.query(`
            CREATE TABLE IF NOT EXISTS craftmyfunnel_push_log (
                id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                lead_id             TEXT NOT NULL,
                org_id              TEXT NOT NULL,
                status              TEXT NOT NULL CHECK (status IN ('RECEIVED', 'LOST', 'DOWN', 'SKIPPED')),
                request_sent        BOOLEAN NOT NULL DEFAULT FALSE,
                ack_received        BOOLEAN NOT NULL DEFAULT FALSE,
                response_status     INT,
                detail              TEXT,
                triggered_by        TEXT NOT NULL DEFAULT 'auto',
                attempts            INT DEFAULT 0,
                campaign_id         TEXT,
                connection_status   TEXT,
                verification_mode   TEXT,
                matched             BOOLEAN,
                safe_for_automation BOOLEAN,
                pushed_at           TIMESTAMPTZ DEFAULT NOW()
            );
        `);
        await client.query(`CREATE INDEX IF NOT EXISTS idx_cmf_log_org ON craftmyfunnel_push_log (org_id, pushed_at DESC);`);
        await client.query(`CREATE INDEX IF NOT EXISTS idx_cmf_log_lead ON craftmyfunnel_push_log (lead_id);`);
        await client.query(`CREATE INDEX IF NOT EXISTS idx_cmf_log_status ON craftmyfunnel_push_log (org_id, status);`);

        // 17B. Per-tenant CraftMyFunnel connection (key and HMAC secret encrypted by credentialVault)
        await client.query(`
            CREATE TABLE IF NOT EXISTS craftmyfunnel_connections (
                organization_id UUID PRIMARY KEY,
                api_base_url    TEXT NOT NULL,
                api_key_enc     TEXT NOT NULL,
                hmac_secret_enc TEXT NOT NULL,
                created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
            );
        `);
        await client.query(`CREATE INDEX IF NOT EXISTS idx_lead_cards_org_created ON lead_cards (org_id, created_at, lead_id);`);

        // 17C. Website signals: observations read from companies' own public pages
        await client.query(`
            CREATE TABLE IF NOT EXISTS signal_observation (
                id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                organization_id UUID NOT NULL,
                company_domain  TEXT NOT NULL,
                signal_key      TEXT NOT NULL,
                value           JSONB NOT NULL,
                evidence_url    TEXT,
                observed_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                expires_at      TIMESTAMPTZ NOT NULL
            );
        `);
        await client.query(`CREATE INDEX IF NOT EXISTS idx_signal_obs_latest ON signal_observation (organization_id, company_domain, signal_key, observed_at DESC);`);
        await client.query(`
            CREATE TABLE IF NOT EXISTS signal_confirmations (
                organization_id UUID NOT NULL,
                signal_key      TEXT NOT NULL,
                confirmed_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                PRIMARY KEY (organization_id, signal_key)
            );
        `);
        await client.query(`ALTER TABLE lead_cards ADD COLUMN IF NOT EXISTS company_domain TEXT;`);

        // 18. LLM Usage Audit (Phase 9)
        await client.query(`
            CREATE TABLE IF NOT EXISTS llm_usage_logs (
                id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                org_id       TEXT NOT NULL,
                role         TEXT NOT NULL,
                model        TEXT NOT NULL,
                input_tokens INT DEFAULT 0,
                output_tokens INT DEFAULT 0,
                tokens_saved INT DEFAULT 0, -- TOON Optimization Delta
                timestamp    TIMESTAMPTZ DEFAULT NOW()
            );
        `);
        await client.query(`CREATE INDEX IF NOT EXISTS idx_llm_usage_org ON llm_usage_logs (org_id, timestamp DESC);`);
        await client.query(`CREATE INDEX IF NOT EXISTS idx_llm_usage_role ON llm_usage_logs (role);`);

        // 18A. System Canaries / Worker Heartbeats
        await client.query(`
            CREATE TABLE IF NOT EXISTS system_canaries (
                type           TEXT PRIMARY KEY,
                status         TEXT NOT NULL DEFAULT 'UNKNOWN',
                last_heartbeat TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                metadata       JSONB,
                updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
            );
        `);

        // 18B. RAG Audit Log
        await client.query(`
            CREATE TABLE IF NOT EXISTS rag_audit_log (
                id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                organization_id VARCHAR(255) NOT NULL,
                namespace VARCHAR(255) NOT NULL,
                operation VARCHAR(50) CHECK (operation IN ('read', 'write', 'delete')),
                doc_id VARCHAR(255),
                request_id TEXT,
                timestamp TIMESTAMPTZ DEFAULT NOW(),
                metadata JSONB
            );
        `);
        await client.query(`CREATE INDEX IF NOT EXISTS idx_rag_audit_org ON rag_audit_log(organization_id);`);
        await client.query(`CREATE INDEX IF NOT EXISTS idx_rag_audit_ts ON rag_audit_log(timestamp);`);


        // Enable RLS on core multi-tenant tables
        await client.query(`ALTER TABLE scrape_results ENABLE ROW LEVEL SECURITY;`);
        await client.query(`ALTER TABLE lead_influence_data ENABLE ROW LEVEL SECURITY;`);
        await client.query(`ALTER TABLE roi_exports ENABLE ROW LEVEL SECURITY;`);
        await client.query(`ALTER TABLE campaigns ENABLE ROW LEVEL SECURITY;`);
        await client.query(`ALTER TABLE llm_usage_logs ENABLE ROW LEVEL SECURITY;`);

        // Create Policies (Simplified for demonstration - in production these use current_setting('app.current_organization_id'))
        // For the sake of this standalone/covospan agentic demo, we assume the 'organization_id' column is the partition key.
        const rlsTables = ['scrape_results', 'lead_influence_data', 'roi_exports', 'campaigns', 'organization_seats', 'audit_logs', 'graph_nodes', 'graph_edges', 'outreach_logs', 'approval_queue'];
        for (const table of rlsTables) {
            await client.query(`
                DO $$
                BEGIN
                    IF EXISTS (SELECT 1 FROM pg_policies WHERE tablename = '${table}' AND policyname = 'org_isolation_policy') THEN
                        DROP POLICY org_isolation_policy ON ${table};
                    END IF;
                    CREATE POLICY org_isolation_policy ON ${table}
                    USING (
                        current_setting('app.bypass_rls', true) = 'true'
                        OR organization_id = current_setting('app.current_organization_id')::uuid
                    );
                END $$;
            `);
        }

        // DB-02: lead_cards uses org_id TEXT (not organization_id UUID).
        // Policy must cast current_setting to TEXT for comparison to work correctly.
        await client.query(`
            DO $$
            BEGIN
                IF EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'lead_cards' AND policyname = 'org_isolation_policy_lead_cards') THEN
                    DROP POLICY org_isolation_policy_lead_cards ON lead_cards;
                END IF;
                CREATE POLICY org_isolation_policy_lead_cards ON lead_cards
                USING (
                    current_setting('app.bypass_rls', true) = 'true'
                    OR org_id = current_setting('app.current_organization_id')
                );
            END $$;
        `);

        // Separate policy for llm_usage_logs using org_id instead of organization_id
        await client.query(`
            DO $$
            BEGIN
                IF EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'llm_usage_logs' AND policyname = 'org_isolation_policy_usage') THEN
                    DROP POLICY org_isolation_policy_usage ON llm_usage_logs;
                END IF;
                CREATE POLICY org_isolation_policy_usage ON llm_usage_logs
                USING (
                    current_setting('app.bypass_rls', true) = 'true'
                    OR org_id = current_setting('app.current_organization_id')
                );
            END $$;
        `);

        // Enable RLS on covospan tables
        await client.query(`ALTER TABLE covospan_configs ENABLE ROW LEVEL SECURITY;`);
        await client.query(`ALTER TABLE covospan_push_log ENABLE ROW LEVEL SECURITY;`);

        // Separate policies for covospan tables using org_id
        await client.query(`
            DO $$
            BEGIN
                IF EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'covospan_configs' AND policyname = 'org_isolation_policy_covospan_configs') THEN
                    DROP POLICY org_isolation_policy_covospan_configs ON covospan_configs;
                END IF;
                CREATE POLICY org_isolation_policy_covospan_configs ON covospan_configs
                USING (
                    current_setting('app.bypass_rls', true) = 'true'
                    OR org_id = current_setting('app.current_organization_id')
                );
            END $$;
        `);

        await client.query(`
            DO $$
            BEGIN
                IF EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'covospan_push_log' AND policyname = 'org_isolation_policy_covospan_push_log') THEN
                    DROP POLICY org_isolation_policy_covospan_push_log ON covospan_push_log;
                END IF;
                CREATE POLICY org_isolation_policy_covospan_push_log ON covospan_push_log
                USING (
                    current_setting('app.bypass_rls', true) = 'true'
                    OR org_id = current_setting('app.current_organization_id')
                );
            END $$;
        `);


        // 19. Intelligence Source Autonomy (Phase 10)
        await client.query(`
            CREATE TABLE IF NOT EXISTS source_configs (
                id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                org_id       TEXT NOT NULL,
                source_id    TEXT NOT NULL,
                is_enabled   BOOLEAN DEFAULT TRUE,
                updated_at   TIMESTAMPTZ DEFAULT NOW(),
                UNIQUE(org_id, source_id)
            );
        `);
        await client.query(`CREATE INDEX IF NOT EXISTS idx_source_configs_org ON source_configs (org_id);`);
        await client.query(`ALTER TABLE source_configs ENABLE ROW LEVEL SECURITY;`);

        // Source Config RLS using org_id
        await client.query(`
            DO $$
            BEGIN
                IF EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'source_configs' AND policyname = 'org_isolation_policy_sources') THEN
                    DROP POLICY org_isolation_policy_sources ON source_configs;
                END IF;
                CREATE POLICY org_isolation_policy_sources ON source_configs
                USING (
                    current_setting('app.bypass_rls', true) = 'true'
                    OR org_id = current_setting('app.current_organization_id')
                );
            END $$;
        `);


        // 20. Tender Watch Profiles (Phase 2)
        await client.query(`
            CREATE TABLE IF NOT EXISTS watch_profiles (
                profile_id   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                org_id       TEXT NOT NULL,
                keywords     JSONB NOT NULL DEFAULT '[]',
                regions      JSONB NOT NULL DEFAULT '[]',
                min_amount   INT DEFAULT 0,
                is_active    BOOLEAN DEFAULT TRUE,
                created_at   TIMESTAMPTZ DEFAULT NOW(),
                updated_at   TIMESTAMPTZ DEFAULT NOW()
            );
        `);
        await client.query(`CREATE INDEX IF NOT EXISTS idx_watch_profiles_org ON watch_profiles (org_id) WHERE is_active = TRUE;`);
        await client.query(`ALTER TABLE watch_profiles ENABLE ROW LEVEL SECURITY;`);

        // Watch Profiles RLS using org_id
        await client.query(`
            DO $$
            BEGIN
                IF EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'watch_profiles' AND policyname = 'org_isolation_policy_watch') THEN
                    DROP POLICY org_isolation_policy_watch ON watch_profiles;
                END IF;
                CREATE POLICY org_isolation_policy_watch ON watch_profiles
                USING (
                    current_setting('app.bypass_rls', true) = 'true'
                    OR org_id = current_setting('app.current_organization_id')
                );
            END $$;
        `);

        // 21. Persistent RAG Vector Store & Company Wiki
        // A failed statement aborts the whole transaction unless it is rolled back to a savepoint.
        await client.query('SAVEPOINT pgvector');
        try {
            await client.query('CREATE EXTENSION IF NOT EXISTS vector;');
        } catch (extErr: any) {
            await client.query('ROLLBACK TO SAVEPOINT pgvector');
            console.warn('[Database] pgvector extension not available or failed to load:', extErr.message);
        }

        await client.query(`
            CREATE TABLE IF NOT EXISTS rag_embeddings (
                id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                org_id        TEXT NOT NULL,
                entity_id     TEXT,
                doc_type      TEXT NOT NULL,
                source_id     TEXT,
                chunk_index   INT NOT NULL DEFAULT 0,
                content       TEXT NOT NULL,
                content_hash  TEXT NOT NULL,
                metadata      JSONB DEFAULT '{}'::jsonb,
                created_at    TIMESTAMPTZ DEFAULT NOW(),
                updated_at    TIMESTAMPTZ DEFAULT NOW(),
                UNIQUE (org_id, doc_type, content_hash)
            );
        `);

        // Check if vector extension type exists
        const vectorTypeCheck = await client.query("SELECT 1 FROM pg_type WHERE typname = 'vector'");
        const hasVectorType = vectorTypeCheck.rows.length > 0;

        if (hasVectorType) {
            await client.query(`
                DO $$
                BEGIN
                    IF NOT EXISTS (
                        SELECT 1 FROM information_schema.columns 
                        WHERE table_name = 'rag_embeddings' AND column_name = 'embedding'
                    ) THEN
                        ALTER TABLE rag_embeddings ADD COLUMN embedding vector(768);
                    END IF;
                END $$;
            `);
        } else {
            await client.query(`
                DO $$
                BEGIN
                    IF NOT EXISTS (
                        SELECT 1 FROM information_schema.columns 
                        WHERE table_name = 'rag_embeddings' AND column_name = 'embedding'
                    ) THEN
                        ALTER TABLE rag_embeddings ADD COLUMN embedding JSONB;
                    END IF;
                END $$;
            `);
        }

        await client.query(`CREATE INDEX IF NOT EXISTS idx_rag_embeddings_org_type ON rag_embeddings (org_id, doc_type);`);
        await client.query(`CREATE INDEX IF NOT EXISTS idx_rag_embeddings_entity ON rag_embeddings (entity_id) WHERE entity_id IS NOT NULL;`);
        await client.query(`CREATE INDEX IF NOT EXISTS idx_rag_embeddings_hash ON rag_embeddings (content_hash);`);
        await client.query(`ALTER TABLE rag_embeddings ENABLE ROW LEVEL SECURITY;`);

        await client.query(`
            DO $$
            BEGIN
                IF EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'rag_embeddings' AND policyname = 'org_isolation_policy_rag') THEN
                    DROP POLICY org_isolation_policy_rag ON rag_embeddings;
                END IF;
                CREATE POLICY org_isolation_policy_rag ON rag_embeddings
                USING (
                    current_setting('app.bypass_rls', true) = 'true'
                    OR org_id = current_setting('app.current_organization_id')
                );
            END $$;
        `);

        // Wiki Pages & Revisions
        await client.query(`
            CREATE TABLE IF NOT EXISTS wiki_pages (
                id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                org_id        TEXT NOT NULL,
                entity_id     TEXT NOT NULL,
                slug          TEXT NOT NULL,
                title         TEXT NOT NULL,
                body_md       TEXT NOT NULL DEFAULT '',
                author_id     TEXT,
                author_name   TEXT,
                version       INT NOT NULL DEFAULT 1,
                is_published  BOOLEAN DEFAULT TRUE,
                created_at    TIMESTAMPTZ DEFAULT NOW(),
                updated_at    TIMESTAMPTZ DEFAULT NOW(),
                UNIQUE (org_id, entity_id)
            );

            CREATE TABLE IF NOT EXISTS wiki_revisions (
                id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                page_id       UUID NOT NULL REFERENCES wiki_pages(id) ON DELETE CASCADE,
                org_id        TEXT NOT NULL,
                entity_id     TEXT NOT NULL,
                body_md       TEXT NOT NULL,
                author_id     TEXT,
                author_name   TEXT,
                version       INT NOT NULL,
                change_summary TEXT,
                created_at    TIMESTAMPTZ DEFAULT NOW()
            );
        `);

        await client.query(`CREATE INDEX IF NOT EXISTS idx_wiki_pages_org_entity ON wiki_pages (org_id, entity_id);`);
        await client.query(`CREATE INDEX IF NOT EXISTS idx_wiki_pages_org_slug ON wiki_pages (org_id, slug);`);
        await client.query(`CREATE INDEX IF NOT EXISTS idx_wiki_revisions_page ON wiki_revisions (page_id, version DESC);`);
        await client.query(`ALTER TABLE wiki_pages ENABLE ROW LEVEL SECURITY;`);
        await client.query(`ALTER TABLE wiki_revisions ENABLE ROW LEVEL SECURITY;`);

        await client.query(`
            DO $$
            BEGIN
                IF EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'wiki_pages' AND policyname = 'org_isolation_policy_wiki') THEN
                    DROP POLICY org_isolation_policy_wiki ON wiki_pages;
                END IF;
                CREATE POLICY org_isolation_policy_wiki ON wiki_pages
                USING (
                    current_setting('app.bypass_rls', true) = 'true'
                    OR org_id = current_setting('app.current_organization_id')
                );

                IF EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'wiki_revisions' AND policyname = 'org_isolation_policy_wiki_rev') THEN
                    DROP POLICY org_isolation_policy_wiki_rev ON wiki_revisions;
                END IF;
                CREATE POLICY org_isolation_policy_wiki_rev ON wiki_revisions
                USING (
                    current_setting('app.bypass_rls', true) = 'true'
                    OR org_id = current_setting('app.current_organization_id')
                );
            END $$;
        `);

        await createMasterSchema((sql) => client.query(sql));

        // Single hardened isolation policy per tenant table. FORCE (so the policy also binds the
        // table owner) is opt-in: many background paths still call db.query without a tenant and
        // would see no rows. See docs/rls-rollout.md before setting RLS_FORCE=true.
        const forceRls = process.env.RLS_FORCE === 'true';
        for (const statement of tenantRlsStatements({ force: forceRls })) {
            await client.query(statement);
        }

        await client.query('COMMIT');
        console.log(`[Database] Schema migration complete (RLS force=${forceRls}).`);
    } catch (e: any) {
        await client.query('ROLLBACK');
        console.error('[Database] Migration failed:', e.message);
        throw e;
    } finally {
        client.release();
    }
}

async function connectWithRetry(targetPool: Pool, attempts = 3): Promise<PoolClient> {
    let lastError: unknown;

    for (let attempt = 1; attempt <= attempts; attempt += 1) {
        try {
            return await targetPool.connect();
        } catch (error) {
            lastError = error;
            if (attempt < attempts) {
                await new Promise(resolve => setTimeout(resolve, attempt * 1000));
            }
        }
    }

    throw lastError;
}

export const db = {
    query,
    queryWithOrg,
    queryAsSystem,
    withOrgTransaction,
    initDb
};

export { format, pool };
