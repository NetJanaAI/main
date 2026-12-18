// One definition of the tenant isolation policy, used by initDb and by the RLS tests,
// so the policy that is tested is the policy that ships.

export interface TenantTable {
    table: string;
    column: 'organization_id' | 'org_id';
    type: 'uuid' | 'text';
}

const uuidTables = [
    'scrape_results', 'lead_influence_data', 'roi_exports', 'campaigns', 'organization_seats',
    'audit_logs', 'graph_nodes', 'graph_edges', 'outreach_logs', 'approval_queue',
    'dead_letter_queue', 'pii_vault', 'capsule_log', 'scrape_schedules',
    'data_source_credentials', 'webhook_secrets', 'allowed_ips', 'craftmyfunnel_connections',
    'signal_observation', 'signal_confirmations',
    'archived_scrape_results', 'dead_letter_queue_archive',
    // Child tables precede parents so VanishProtocol can delete without cascading business data.
    'employment_history', 'quarantine_employees', 'company_aliases', 'master_employees',
    'import_batches', 'companies', 'filter_definitions', 'saved_filter_views',
    'news_keywords',
];
const textOrgIdTables = [
    'lead_cards', 'llm_usage_logs', 'covospan_configs', 'covospan_push_log',
    'craftmyfunnel_push_log', 'source_configs', 'watch_profiles', 'rag_embeddings',
    'wiki_pages', 'wiki_revisions',
];

// org_registry, entity_merge_log and canonical_entity_cache are shared reference data
// with no tenant column, so they are intentionally not listed here.
export const TENANT_TABLES: TenantTable[] = [
    ...uuidTables.map((table): TenantTable => ({ table, column: 'organization_id', type: 'uuid' })),
    ...textOrgIdTables.map((table): TenantTable => ({ table, column: 'org_id', type: 'text' })),
    { table: 'rag_audit_log', column: 'organization_id', type: 'text' },
];

export const POLICY_NAME = 'tenant_isolation';
export const SYSTEM_POLICY_NAME = 'system_access';
// Login used for cross-tenant system work. Never grant it to the application's tenant role.
export const SYSTEM_ROLE = 'netjana_system';
// The non-owner login the application runs as (docs/rls-rollout.md).
export const APP_ROLE = 'netjana_app';

// Shared reference tables: RLS is on and there is no tenant column, so the app login needs
// its own policy or it sees no rows. Named roles only, never TO PUBLIC.
export function sharedTableStatements(): string[] {
    return ['org_registry', 'entity_merge_log'].flatMap((table) => [
        `DROP POLICY IF EXISTS app_shared_access ON ${table}`,
        `CREATE POLICY app_shared_access ON ${table} TO ${APP_ROLE} USING (true) WITH CHECK (true)`,
    ]);
}

// Policies created by earlier migrations; dropped so exactly one policy governs each table.
const LEGACY_POLICY_NAMES = [
    'org_isolation_policy', 'org_isolation_policy_lead_cards', 'org_isolation_policy_usage',
    'org_isolation_policy_covospan_configs', 'org_isolation_policy_covospan_push_log',
    'org_isolation_policy_sources', 'org_isolation_policy_watch', 'org_isolation_policy_rag',
    'org_isolation_policy_wiki', 'org_isolation_policy_wiki_rev',
];

function predicate({ column, type }: TenantTable): string {
    // current_setting(..., true) returns NULL instead of raising when the setting was never
    // made, and NULLIF turns the empty string left behind by a finished transaction into NULL,
    // so a connection with no tenant context matches no rows.
    const current = `NULLIF(current_setting('app.current_organization_id', true), '')`;
    const tenant = type === 'uuid' ? `${current}::uuid` : current;
    return `(${column} = ${tenant})`;
}

/**
 * Idempotent statements that enable, optionally force, and (re)define the isolation policy.
 * systemAccess adds the cross-tenant policy for SYSTEM_ROLE, which must already exist.
 * FORCE makes the policy bind the table owner too; superusers and BYPASSRLS roles still skip it.
 */
export function tenantRlsStatements(options: { force: boolean; tables?: TenantTable[]; systemAccess?: boolean }): string[] {
    const statements: string[] = [];
    for (const t of options.tables ?? TENANT_TABLES) {
        for (const legacy of LEGACY_POLICY_NAMES) {
            statements.push(`DROP POLICY IF EXISTS ${legacy} ON ${t.table}`);
        }
        statements.push(`ALTER TABLE ${t.table} ENABLE ROW LEVEL SECURITY`);
        statements.push(`ALTER TABLE ${t.table} ${options.force ? 'FORCE' : 'NO FORCE'} ROW LEVEL SECURITY`);
        statements.push(`DROP POLICY IF EXISTS ${POLICY_NAME} ON ${t.table}`);
        const p = predicate(t);
        statements.push(`CREATE POLICY ${POLICY_NAME} ON ${t.table} USING ${p} WITH CHECK ${p}`);
        statements.push(`DROP POLICY IF EXISTS ${SYSTEM_POLICY_NAME} ON ${t.table}`);
        if (options.systemAccess) {
            statements.push(`CREATE POLICY ${SYSTEM_POLICY_NAME} ON ${t.table} TO ${SYSTEM_ROLE} USING (true) WITH CHECK (true)`);
        }
    }
    return statements;
}
