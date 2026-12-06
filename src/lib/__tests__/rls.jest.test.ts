// Runs the shipped policy SQL against a real Postgres (PGlite, in process).
import { PGlite } from '@electric-sql/pglite';
import fs from 'fs';
import path from 'path';
import { tenantRlsStatements, SYSTEM_ROLE, TenantTable } from '../db/rlsPolicies';
import { createMasterSchema } from '../db/masterSchema';

const A = '11111111-1111-1111-1111-111111111111';
const B = '22222222-2222-2222-2222-222222222222';

const tables: TenantTable[] = [
    { table: 'scrape_results', column: 'organization_id', type: 'uuid' },
    { table: 'lead_cards', column: 'org_id', type: 'text' },
];

async function setup(force: boolean) {
    const pg = new PGlite();
    opened.push(pg);
    await pg.exec(`
        CREATE TABLE scrape_results (job_id INT PRIMARY KEY, organization_id UUID);
        CREATE TABLE lead_cards (lead_id INT PRIMARY KEY, org_id TEXT NOT NULL);
        INSERT INTO scrape_results VALUES (1, '${A}'), (2, '${B}');
        INSERT INTO lead_cards VALUES (1, '${A}'), (2, '${B}');
        CREATE ROLE app_rw NOLOGIN;
        CREATE ROLE tbl_owner NOLOGIN;
        ALTER TABLE scrape_results OWNER TO tbl_owner;
        ALTER TABLE lead_cards OWNER TO tbl_owner;
        GRANT SELECT, INSERT, UPDATE, DELETE ON scrape_results, lead_cards TO app_rw;
    `);
    await pg.exec(`CREATE ROLE ${SYSTEM_ROLE} NOLOGIN; GRANT SELECT, INSERT, UPDATE, DELETE ON scrape_results, lead_cards TO ${SYSTEM_ROLE};`);
    for (const s of tenantRlsStatements({ force, tables, systemAccess: true })) await pg.exec(s);
    return pg;
}

// Mirrors queryWithOrg: tenant setting and statement share one transaction.
async function countAs(pg: PGlite, role: string, orgId: string | null, table: string) {
    await pg.exec('BEGIN');
    try {
        await pg.exec(`SET LOCAL ROLE ${role}`);
        if (orgId) await pg.query("SELECT set_config('app.current_organization_id', $1, true)", [orgId]);
        const r = await pg.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`);
        return r.rows[0].n;
    } finally {
        await pg.exec('ROLLBACK');
    }
}

// Booting an in-process Postgres is slow when the machine is busy; the default 5s is not enough.
jest.setTimeout(60_000);

const opened: PGlite[] = [];
afterAll(async () => { await Promise.all(opened.map((p) => p.close())); });

describe('tenant RLS policy', () => {
    it("a second tenant's role reads zero of the first tenant's rows", async () => {
        const pg = await setup(true);
        expect(await countAs(pg, 'app_rw', A, 'scrape_results')).toBe(1);
        const onlyB = await (async () => {
            await pg.exec('BEGIN');
            await pg.exec('SET LOCAL ROLE app_rw');
            await pg.query("SELECT set_config('app.current_organization_id', $1, true)", [B]);
            const r = await pg.query<{ organization_id: string }>('SELECT organization_id FROM scrape_results');
            await pg.exec('ROLLBACK');
            return r.rows;
        })();
        expect(onlyB).toEqual([{ organization_id: B }]);
        expect(await countAs(pg, 'app_rw', B, 'lead_cards')).toBe(1);
    });

    it('a connection with no tenant context reads nothing', async () => {
        const pg = await setup(true);
        expect(await countAs(pg, 'app_rw', null, 'scrape_results')).toBe(0);
        expect(await countAs(pg, 'app_rw', null, 'lead_cards')).toBe(0);
    });

    it('cannot write a row for another tenant', async () => {
        const pg = await setup(true);
        await pg.exec('BEGIN');
        await pg.exec('SET LOCAL ROLE app_rw');
        await pg.query("SELECT set_config('app.current_organization_id', $1, true)", [A]);
        await expect(pg.query(`INSERT INTO lead_cards VALUES (9, '${B}')`)).rejects.toThrow(/row-level security/);
        await pg.exec('ROLLBACK');
    });

    it('FORCE binds the table owner; without it the owner sees every tenant', async () => {
        const forced = await setup(true);
        expect(await countAs(forced, 'tbl_owner', A, 'scrape_results')).toBe(1);
        expect(await countAs(forced, 'tbl_owner', null, 'scrape_results')).toBe(0);

        const unforced = await setup(false);
        expect(await countAs(unforced, 'tbl_owner', A, 'scrape_results')).toBe(2);
    });

    it('a superuser role bypasses RLS even with FORCE, so the app role must not be one', async () => {
        const pg = await setup(true);
        expect(await countAs(pg, 'postgres', A, 'scrape_results')).toBe(2);
    });

    it('a session setting cannot widen what a tenant role reads', async () => {
        const pg = await setup(true);
        await pg.exec("SELECT set_config('app.bypass_rls', 'true', false)");
        expect(await countAs(pg, 'app_rw', A, 'scrape_results')).toBe(1);
        expect(await countAs(pg, 'app_rw', null, 'lead_cards')).toBe(0);
    });

    it('the system role reads and writes across tenants', async () => {
        const pg = await setup(true);
        expect(await countAs(pg, SYSTEM_ROLE, null, 'scrape_results')).toBe(2);
        await pg.exec(`BEGIN; SET LOCAL ROLE ${SYSTEM_ROLE}; INSERT INTO lead_cards VALUES (9, '${B}'); ROLLBACK;`);
    });

    it('no shipped source relies on a bypass setting', () => {
        for (const file of ['../database.ts', '../db/rlsPolicies.ts', '../../core/rag/VanishProtocol.ts']) {
            expect(fs.readFileSync(path.join(__dirname, file), 'utf8')).not.toContain('bypass_rls');
        }
    });

    it('is idempotent', async () => {
        const pg = await setup(true);
        for (const s of tenantRlsStatements({ force: true, tables, systemAccess: true })) await pg.exec(s);
        expect(await countAs(pg, 'app_rw', A, 'lead_cards')).toBe(1);
    });
});

const masterTables: TenantTable[] = [
    'companies', 'master_employees', 'quarantine_employees', 'company_aliases',
    'employment_history', 'import_batches', 'filter_definitions', 'saved_filter_views',
].map((table) => ({ table, column: 'organization_id', type: 'uuid' }));

const COMPANY = '33333333-3333-3333-3333-333333333333';
const BATCH = '44444444-4444-4444-4444-444444444444';

async function setupMasterSchema() {
    const pg = new PGlite();
    opened.push(pg);
    await pg.exec('CREATE TABLE tenants (id UUID PRIMARY KEY)');
    await pg.query('INSERT INTO tenants (id) VALUES ($1), ($2)', [A, B]);
    await pg.exec('BEGIN');
    await createMasterSchema((sql) => pg.exec(sql));
    await pg.exec('COMMIT');

    await pg.query('INSERT INTO companies (id, organization_id, domain, company_name) VALUES ($1, $2, $3, $4)', [COMPANY, A, 'example.test', 'Example']);
    await pg.query('INSERT INTO import_batches (batch_id, organization_id, status) VALUES ($1, $2, $3)', [BATCH, A, 'staged']);
    await pg.query('INSERT INTO master_employees (organization_id, company_id, email, full_name, batch_id) VALUES ($1, $2, $3, $4, $5)', [A, COMPANY, 'person@example.test', 'Test Person', BATCH]);
    await pg.query('INSERT INTO quarantine_employees (organization_id, batch_id, raw_payload, rejection_reason) VALUES ($1, $2, $3, $4)', [A, BATCH, '{}', 'synthetic']);
    await pg.query('INSERT INTO company_aliases (organization_id, company_id, alias, relation, approved_by) VALUES ($1, $2, $3, $4, $5)', [A, COMPANY, 'example alias', 'alias', 'reviewer']);
    await pg.query('INSERT INTO employment_history (organization_id, employee_id, new_company) VALUES ($1, $2, $3)', [A, 1, 'Example']);
    await pg.query('INSERT INTO filter_definitions (organization_id, filter_key, label, field_type, data_type, target_path) VALUES ($1, $2, $3, $4, $5, $6)', [A, 'email', 'Email', 'column', 'text', 'email']);
    await pg.query('INSERT INTO saved_filter_views (organization_id, name, filter_payload, created_by) VALUES ($1, $2, $3, $4)', [A, 'Test', '{}', 'reviewer']);

    await pg.exec('CREATE ROLE app_rw NOLOGIN NOSUPERUSER NOBYPASSRLS');
    await pg.exec(`GRANT SELECT, INSERT, UPDATE, DELETE ON ${masterTables.map((t) => t.table).join(', ')} TO app_rw`);
    await pg.exec('GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO app_rw');
    for (const sql of tenantRlsStatements({ force: true, tables: masterTables })) await pg.exec(sql);
    return pg;
}

async function runAs(pg: PGlite, orgId: string, sql: string, params: unknown[] = []) {
    await pg.exec('BEGIN');
    try {
        await pg.exec('SET LOCAL ROLE app_rw');
        await pg.query("SELECT set_config('app.current_organization_id', $1, true)", [orgId]);
        return await pg.query(sql, params);
    } finally {
        await pg.exec('ROLLBACK');
    }
}

describe('master database shipped schema and policies', () => {
    it('hides all eight tables from a second tenant and rejects cross-tenant inserts', async () => {
        const pg = await setupMasterSchema();
        for (const { table } of masterTables) {
            expect(await countAs(pg, 'app_rw', A, table)).toBe(1);
            expect(await countAs(pg, 'app_rw', B, table)).toBe(0);
            expect(await countAs(pg, 'app_rw', null, table)).toBe(0);
        }

        const inserts: Array<[string, unknown[]]> = [
            ['INSERT INTO companies (organization_id, domain, company_name) VALUES ($1, $2, $3)', [A, 'other.test', 'Other']],
            ['INSERT INTO import_batches (organization_id, status) VALUES ($1, $2)', [A, 'staged']],
            ['INSERT INTO master_employees (organization_id, full_name, email) VALUES ($1, $2, $3)', [A, 'Other', 'other@example.test']],
            ['INSERT INTO quarantine_employees (organization_id, batch_id, raw_payload, rejection_reason) VALUES ($1, $2, $3, $4)', [A, BATCH, '{}', 'test']],
            ['INSERT INTO company_aliases (organization_id, company_id, alias, relation, approved_by) VALUES ($1, $2, $3, $4, $5)', [A, COMPANY, 'other alias', 'alias', 'reviewer']],
            ['INSERT INTO employment_history (organization_id, employee_id, new_company) VALUES ($1, $2, $3)', [A, 1, 'Other']],
            ['INSERT INTO filter_definitions (organization_id, filter_key, label, field_type, data_type, target_path) VALUES ($1, $2, $3, $4, $5, $6)', [A, 'other', 'Other', 'column', 'text', 'email']],
            ['INSERT INTO saved_filter_views (organization_id, name, filter_payload, created_by) VALUES ($1, $2, $3, $4)', [A, 'Other', '{}', 'reviewer']],
        ];
        for (const [sql, params] of inserts) await expect(runAs(pg, B, sql, params)).rejects.toThrow(/row-level security/);
    });

    it('rejects cross-tenant foreign keys even when the referenced row exists', async () => {
        const pg = await setupMasterSchema();
        await expect(runAs(pg, B, 'INSERT INTO master_employees (organization_id, company_id, full_name, email) VALUES ($1, $2, $3, $4)', [B, COMPANY, 'Other', 'other@example.test'])).rejects.toThrow(/foreign key/);
        await expect(runAs(pg, B, 'INSERT INTO company_aliases (organization_id, company_id, alias, relation, approved_by) VALUES ($1, $2, $3, $4, $5)', [B, COMPANY, 'other', 'alias', 'reviewer'])).rejects.toThrow(/foreign key/);
        await expect(runAs(pg, B, 'INSERT INTO employment_history (organization_id, employee_id, new_company) VALUES ($1, $2, $3)', [B, 1, 'Other'])).rejects.toThrow(/foreign key/);
        await expect(runAs(pg, B, 'INSERT INTO quarantine_employees (organization_id, batch_id, raw_payload, rejection_reason) VALUES ($1, $2, $3, $4)', [B, BATCH, '{}', 'test'])).rejects.toThrow(/foreign key/);
    });

    it('runs the shipped DDL and policies a second time', async () => {
        const pg = await setupMasterSchema();
        await pg.exec('BEGIN');
        await createMasterSchema((sql) => pg.exec(sql));
        for (const sql of tenantRlsStatements({ force: true, tables: masterTables })) await pg.exec(sql);
        await pg.exec('COMMIT');
        for (const { table } of masterTables) expect(await countAs(pg, 'app_rw', A, table)).toBe(1);
    });
});
