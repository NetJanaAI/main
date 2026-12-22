// A workspace's upload must stay in that workspace. Runs the real SQL on PGlite.
import { PGlite } from '@electric-sql/pglite';

const TENANT = '11111111-1111-1111-1111-111111111111';
let pg: PGlite;

jest.mock('../../../lib/database', () => ({
    query: (sql: string, params: any[]) => pg.query(sql, params),
    queryWithOrg: (sql: string, params: any[]) => pg.query(sql, params),
    withOrgTransaction: (_org: string, fn: any) => pg.transaction(fn),
    db: { queryWithOrg: (sql: string, params: any[]) => pg.query(sql, params) },
}));

const indexed: any[] = [];
jest.mock('../../rag/TenantRAGStore', () => ({
    TenantRAGStore: class { async upsertBatch(docs: any[]) { indexed.push(...docs); } },
}));

import { CsvIngestionService } from '../csv-ingestion-service';
import { KnowledgeGraphService } from '../../knowledge-graph';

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

describe('re-uploads, failed rows and search records', () => {
    const upload = (tenant: string, type: 'company' | 'employee', csv: string, indexVector = false) =>
        CsvIngestionService.ingestCsv(csv, { type, orgId: tenant, indexVector });
    const nodes = async (tenant: string, type: string) =>
        (await pg.query<any>('SELECT label, data FROM graph_nodes WHERE type = $1 AND organization_id = $2::uuid', [type, tenant])).rows;

    it('keeps saved employee details that a later file leaves out', async () => {
        const tenant = '44444444-4444-4444-4444-444444444444';
        await upload(tenant, 'employee', 'name,companyName,email,phone,designation\nAsha,Acme Steel,asha@acme.example,123,CTO');
        await upload(tenant, 'employee', 'name,department\nAsha,Tech');
        expect((await nodes(tenant, 'EMPLOYEE'))[0].data).toMatchObject({ email: 'asha@acme.example', phone: '123', designation: 'CTO', companyName: 'Acme Steel', department: 'Tech' });
    });

    it.each([
        ['email', 'name,companyName,email\nAsha,Acme Steel,other@acme.example'],
        ['company', 'name,companyName\nAsha,New Co'],
    ])('does not carry details over to a namesake with a different %s', async (kind, second) => {
        const tenant = kind === 'email' ? '55555555-5555-5555-5555-555555555555' : '66666666-6666-6666-6666-666666666666';
        await upload(tenant, 'employee', 'name,companyName,email,phone\nAsha,Acme Steel,asha@acme.example,123');
        await upload(tenant, 'employee', second);
        // A different email or company is a second person; the first one stays as it was.
        const saved = (await nodes(tenant, 'EMPLOYEE')).map((n) => n.data.phone).sort();
        expect(saved).toEqual(['123', undefined]);
    });

    it('saves nothing for an employee row whose employer link fails', async () => {
        const tenant = '77777777-7777-7777-7777-777777777777';
        await pg.exec("ALTER TABLE graph_edges ADD CONSTRAINT no_boom CHECK (data->>'designation' <> 'BOOM') NOT VALID");
        const report = await upload(tenant, 'employee', 'name,companyName,designation\nAsha,Acme Steel,BOOM');
        expect(report.errorCount).toBe(1);
        expect([...(await nodes(tenant, 'ORG')), ...(await nodes(tenant, 'EMPLOYEE'))]).toEqual([]);
    });

    it('stores a capital of zero over an earlier amount', async () => {
        const tenant = '88888888-8888-8888-8888-888888888888';
        await upload(tenant, 'company', 'canonicalName,authorizedCapital,paidUpCapital\nZero Co,500,500');
        await upload(tenant, 'company', 'canonicalName,authorizedCapital,paidUpCapital\nZero Co,0,');
        expect((await nodes(tenant, 'ORG'))[0].data).toMatchObject({ authorizedCapital: 0, paidUpCapital: 500 });
    });

    it('names the saved employer in search records when a later file omits it', async () => {
        const tenant = 'b0000000-0000-0000-0000-000000000001';
        await upload(tenant, 'employee', 'name,companyName\nAsha,Saved Co');
        indexed.length = 0;
        await upload(tenant, 'employee', 'name,department\nAsha,Tech\nBala,Tech', true);
        // Bala was never given a company, so the placeholder must not be indexed as one.
        expect(indexed.map((d) => d.metadata.company_name)).toEqual(['Saved Co', undefined]);
        expect(indexed[0].content).toContain('Company: Saved Co');
    });

    it('treats composed and decomposed accents as one company', async () => {
        const tenant = 'b0000000-0000-0000-0000-000000000002';
        const name = 'Société Générale';
        await upload(tenant, 'company', `canonicalName\n${name.normalize('NFC')}\n${name.normalize('NFD')}`);
        expect(await nodes(tenant, 'ORG')).toHaveLength(1);
    });

    it('names the company in search records for rows that use the fallback columns', async () => {
        const tenant = '99999999-9999-9999-9999-999999999999';
        indexed.length = 0;
        await upload(tenant, 'company', 'company\nFallback Co', true);
        await upload(tenant, 'employee', 'name,company\nAsha,Fallback Co', true);
        expect(indexed.map((d) => d.metadata.company_name)).toEqual(['Fallback Co', 'Fallback Co']);
        expect(indexed.map((d) => d.content).join()).not.toMatch(/undefined|N\/A \(CIN/);
    });
});

describe('amounts, alternate spellings and employer changes', () => {
    const upload = (tenant: string, type: 'company' | 'employee', csv: string) => CsvIngestionService.ingestCsv(csv, { type, orgId: tenant });
    const employers = async (tenant: string) =>
        (await pg.query<any>('SELECT o.label FROM graph_edges e JOIN graph_nodes o ON o.id = e.to_id WHERE e.organization_id = $1::uuid ORDER BY 1', [tenant])).rows.map((r) => r.label);

    it('reads amounts written with separators and ignores ones it cannot read', async () => {
        const tenant = 'a0000000-0000-0000-0000-000000000001';
        await upload(tenant, 'company', 'canonicalName,authorizedCapital,paidUpCapital\nComma Co,"1,000,000","₹ 1,00,000"');
        await upload(tenant, 'company', 'canonicalName,authorizedCapital\nComma Co,5 lakh');
        const data = (await pg.query<any>('SELECT data FROM graph_nodes WHERE organization_id = $1::uuid', [tenant])).rows[0].data;
        expect(data).toMatchObject({ authorizedCapital: 1000000, paidUpCapital: 100000 });
    });

    it('finds a company by a spelling that was merged into it', async () => {
        const tenant = 'a0000000-0000-0000-0000-000000000002';
        await upload(tenant, 'employee', 'name,companyName\nAsha,Beta Works');
        await upload(tenant, 'employee', 'name,companyName\nBala,BETA-WORKS');
        for (const spelling of ['Beta Works', 'BETA-WORKS']) {
            expect(await KnowledgeGraphService.getGraphContext(spelling, tenant)).toContain('Bala');
        }
    });

    it('keeps details when the same company is spelled differently', async () => {
        const tenant = 'a0000000-0000-0000-0000-000000000003';
        await upload(tenant, 'employee', 'name,companyName,cin,phone\nAsha,Gamma Mills,U123,9820011223');
        await upload(tenant, 'employee', 'name,companyName,cin\nAsha,Gamma Mills Private Limited,U123');
        const data = (await pg.query<any>("SELECT data FROM graph_nodes WHERE type = 'EMPLOYEE' AND organization_id = $1::uuid", [tenant])).rows[0].data;
        expect(data.phone).toBe('9820011223');
        expect(await employers(tenant)).toEqual(['Gamma Mills']);
    });

    it('moves the employer link when the company changes, and not when the file omits it', async () => {
        const tenant = 'a0000000-0000-0000-0000-000000000004';
        await upload(tenant, 'employee', 'name,companyName,email\nAsha,Old Co,asha@mail.example');
        await upload(tenant, 'employee', 'name,companyName,email\nAsha,New Co,asha@mail.example');
        expect(await employers(tenant)).toEqual(['New Co']);
        await upload(tenant, 'employee', 'name,department\nAsha,Tech');
        expect(await employers(tenant)).toEqual(['New Co']);
    });
});

describe('people who share a name', () => {
    const upload = (tenant: string, csv: string) => CsvIngestionService.ingestCsv('name,companyName,email,phone,linkedinUrl\n' + csv, { type: 'employee', orgId: tenant });
    const people = async (tenant: string) =>
        (await pg.query<any>(`SELECT n.data->>'email' AS email, n.data->>'phone' AS phone, o.label AS employer FROM graph_nodes n
            JOIN graph_edges e ON e.from_id = n.id JOIN graph_nodes o ON o.id = e.to_id
            WHERE n.type = 'EMPLOYEE' AND n.organization_id = $1::uuid ORDER BY 1`, [tenant])).rows;

    it('keeps each email as its own person, also when the file is uploaded again', async () => {
        const tenant = 'c0000000-0000-0000-0000-000000000001';
        const file = 'Asha,Acme Steel,asha@acme.example,123,\nAsha,Acme Steel,asha.k@acme.example,456,\nAsha,New Co,asha@newco.example,,';
        for (let i = 0; i < 2; i++) expect((await upload(tenant, file)).errors).toEqual([]);
        expect(await people(tenant)).toEqual([
            { email: 'asha.k@acme.example', phone: '456', employer: 'Acme Steel' },
            { email: 'asha@acme.example', phone: '123', employer: 'Acme Steel' },
            { email: 'asha@newco.example', phone: null, employer: 'New Co' },
        ]);
    });

    it('treats the same LinkedIn profile as one person who changed email', async () => {
        const tenant = 'c0000000-0000-0000-0000-000000000002';
        await upload(tenant, 'Asha,Acme Steel,asha@acme.example,,https://www.linkedin.com/in/asha/');
        await upload(tenant, 'Asha,New Co,asha@newco.example,,linkedin.com/in/asha');
        expect(await people(tenant)).toEqual([{ email: 'asha@newco.example', phone: null, employer: 'New Co' }]);
    });

    it('does not replace a namesake at another company when a row has no email', async () => {
        const tenant = 'c0000000-0000-0000-0000-000000000003';
        const file = 'Asha,Acme Steel,asha@acme.example,123,\nAsha,New Co,,456,\nAsha,Third Co,,789,';
        for (let i = 0; i < 2; i++) expect((await upload(tenant, file)).errors).toEqual([]);
        expect((await people(tenant)).sort((a, b) => a.phone.localeCompare(b.phone))).toEqual([
            { email: 'asha@acme.example', phone: '123', employer: 'Acme Steel' },
            { email: null, phone: '456', employer: 'New Co' },
            { email: null, phone: '789', employer: 'Third Co' },
        ]);
    });

    it('still fills in someone saved without a company', async () => {
        const tenant = 'c0000000-0000-0000-0000-000000000004';
        await upload(tenant, 'Asha,,,123,');
        await upload(tenant, 'Asha,Acme Steel,asha@acme.example,,');
        expect(await people(tenant)).toEqual([{ email: 'asha@acme.example', phone: '123', employer: 'Acme Steel' }]);
    });
});
