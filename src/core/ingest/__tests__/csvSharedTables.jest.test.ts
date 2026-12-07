// A workspace's upload must stay in that workspace. Runs the real SQL on PGlite.
import { PGlite } from '@electric-sql/pglite';

const TENANT = '11111111-1111-1111-1111-111111111111';
let pg: PGlite;

jest.mock('../../../lib/database', () => ({
    query: (sql: string, params: any[]) => pg.query(sql, params),
    queryWithOrg: (sql: string, params: any[]) => pg.query(sql, params),
}));

import { CsvIngestionService } from '../csv-ingestion-service';

jest.setTimeout(60_000);

beforeAll(async () => {
    pg = new PGlite();
    await pg.exec(`
        CREATE TABLE canonical_entity_cache (entity_id TEXT PRIMARY KEY, canonical_name TEXT NOT NULL, cin TEXT, pan TEXT,
            company_status TEXT, authorized_capital NUMERIC, paid_up_capital NUMERIC, registered_address TEXT,
            registered_state TEXT, nic_description TEXT, employees JSONB DEFAULT '[]', resolution_method TEXT,
            enrichment_status TEXT, updated_at TIMESTAMPTZ);
        CREATE TABLE org_registry (org_id TEXT PRIMARY KEY, canonical_name TEXT, geo_state TEXT, cin TEXT, pan TEXT,
            resolution_method TEXT, verity_tier TEXT, first_seen TIMESTAMPTZ, last_signal_at TIMESTAMPTZ);
        CREATE TABLE graph_nodes (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), type TEXT, label TEXT, data JSONB,
            organization_id UUID, UNIQUE (type, label, organization_id));
        CREATE TABLE graph_edges (from_id UUID, to_id UUID, type TEXT, data JSONB, organization_id UUID,
            UNIQUE (from_id, to_id, type, organization_id));
        INSERT INTO canonical_entity_cache (entity_id, canonical_name, registered_address) VALUES ('E1', 'Acme Steel', 'Public address');
    `);
});
afterAll(async () => { await pg.close(); });

const shared = async () => ({
    directory: (await pg.query('SELECT entity_id, registered_address, employees FROM canonical_entity_cache ORDER BY 1')).rows,
    registry: (await pg.query('SELECT org_id FROM org_registry')).rows,
});

describe('CSV upload and the shared company directory', () => {
    it.each(['company', 'employee', 'unified'] as const)('a %s upload leaves the shared tables untouched', async (type) => {
        const before = await shared();
        const report = await CsvIngestionService.ingestCsv(
            'canonicalName,companyName,registeredAddress,name,email\n"Acme Steel","Acme Steel","Private address","Asha Rao","asha@acme.example"\n"New Co","New Co","1 Road","Bala","bala@newco.example"',
            { type, orgId: TENANT },
        );
        expect(report.errors).toEqual([]);
        expect(await shared()).toEqual(before);
    });

    it('keeps the upload in the workspace graph', async () => {
        const nodes = (await pg.query<any>('SELECT type, label, data, organization_id FROM graph_nodes')).rows;
        expect(nodes.every((n) => n.organization_id === TENANT)).toBe(true);
        expect(nodes.find((n) => n.type === 'ORG' && n.label === 'Acme Steel').data).toMatchObject({ entityId: 'E1', registeredAddress: 'Private address' });
        expect(nodes.find((n) => n.type === 'EMPLOYEE' && n.label === 'Asha Rao').data.email).toBe('asha@acme.example');
    });

    it('reports a re-uploaded company as updated, and fails rows that have no workspace', async () => {
        const csv = 'canonicalName\n"Acme Steel"';
        expect(await CsvIngestionService.ingestCsv(csv, { type: 'company', orgId: TENANT })).toMatchObject({ createdCount: 0, updatedCount: 1 });
        expect((await CsvIngestionService.ingestCsv(csv, { type: 'company' })).errorCount).toBe(1);
    });
});

describe('one graph node per company', () => {
    const orgLabels = async (tenant: string) =>
        (await pg.query<any>("SELECT label FROM graph_nodes WHERE type = 'ORG' AND organization_id = $1::uuid ORDER BY 1", [tenant])).rows.map((r) => r.label);

    it('merges two spellings that resolve to the same entity', async () => {
        const tenant = '22222222-2222-2222-2222-222222222222';
        await CsvIngestionService.ingestCsv('canonicalName\n"Acme Steel"\n"ACME STEEL"', { type: 'company', orgId: tenant });
        expect(await orgLabels(tenant)).toEqual(['Acme Steel']);
    });

    it('keeps different companies apart when their names have no Latin letters', async () => {
        const tenant = '33333333-3333-3333-3333-333333333333';
        await CsvIngestionService.ingestCsv('canonicalName\n"टाटा"\n"रिलायंस"', { type: 'company', orgId: tenant });
        expect(await orgLabels(tenant)).toHaveLength(2);
    });
});
