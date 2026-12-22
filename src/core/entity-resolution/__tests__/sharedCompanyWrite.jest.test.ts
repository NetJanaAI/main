// A looked-up name may add a company to the shared directory, never change one that is there. Real SQL on PGlite.
import { PGlite } from '@electric-sql/pglite';

let pg: PGlite;
// An ES module, which Jest cannot load on Node 22.
jest.mock('double-metaphone', () => ({ doubleMetaphone: (word: string) => [word.toUpperCase().slice(0, 4), ''] }));
jest.mock('axios-retry', () => Object.assign(jest.fn(), { exponentialDelay: jest.fn(), isNetworkOrIdempotentRequestError: jest.fn() }));
jest.mock('../../../lib/cache', () => ({ cache: { get: jest.fn(async () => null), set: jest.fn(), del: jest.fn() } }));
jest.mock('../../../lib/queue', () => ({ entityEnrichmentQueue: { add: jest.fn() } }));
jest.mock('../../../lib/database', () => ({ query: (sql: string, params: any[]) => pg.query(sql, params) }));

import { HybridEntityResolver } from '../hybrid-entity-resolver';
import { getInstaClient } from '../insta-client';

jest.setTimeout(60_000);
const CIN = 'U72200MH2010PTC201234';
const row = async () => (await pg.query<any>('SELECT canonical_name, directors, enrichment_status FROM canonical_entity_cache WHERE cin = $1', [CIN])).rows;

beforeAll(async () => {
    pg = new PGlite();
    await pg.exec(`
        CREATE TABLE canonical_entity_cache (entity_id TEXT PRIMARY KEY, canonical_name TEXT NOT NULL, cin TEXT, pan TEXT, company_status TEXT,
            incorporation_date DATE, authorized_capital NUMERIC, paid_up_capital NUMERIC, registered_address TEXT, registered_state TEXT,
            registered_pincode TEXT, nic_code TEXT, nic_description TEXT, directors JSONB, charges JSONB, establishments JSONB,
            group_hierarchy JSONB, resolution_method TEXT, enrichment_status TEXT, updated_at TIMESTAMPTZ);
        CREATE TABLE org_registry (org_id TEXT PRIMARY KEY, cin TEXT, pan TEXT, company_status TEXT, last_signal_at TIMESTAMPTZ);
        INSERT INTO org_registry (org_id, cin, company_status) VALUES ('o1', '${CIN}', 'STRUCK_OFF');
    `);
});
afterAll(async () => { await pg.close(); });

it('a lookup adds a new company, and a second one leaves it as it is', async () => {
    const resolver = new HybridEntityResolver();
    await resolver.resolve({ rawName: 'Alpha Works Private Limited', cinHint: CIN, geoState: 'MH' });
    const [first] = await row();
    expect(first.enrichment_status).toBe('PENDING');
    await pg.query(`UPDATE canonical_entity_cache SET directors = '[{"name":"Asha"}]' WHERE cin = $1`, [CIN]);

    const mine = await resolver.resolve({ rawName: 'Something Else', cinHint: CIN, geoState: 'MH' });
    expect(mine.canonicalName).not.toBe(first.canonical_name);
    expect(await row()).toEqual([{ ...first, directors: [{ name: 'Asha' }] }]);
    expect((await pg.query<any>('SELECT company_status FROM org_registry')).rows).toEqual([{ company_status: 'STRUCK_OFF' }]);
});

it('a finished enrichment still updates the company', async () => {
    const entityId = (await pg.query<any>('SELECT entity_id FROM canonical_entity_cache')).rows[0].entity_id;
    await getInstaClient().writeCanonicalEntity({
        entityId, canonicalName: 'ALPHA WORKS', cin: CIN, companyStatus: 'ACTIVE', directors: [], charges: [], establishments: [],
        groupHierarchy: {}, resolutionMethod: 'CIN_DIRECT', enrichmentStatus: 'COMPLETED',
    } as any);
    expect(await row()).toMatchObject([{ canonical_name: 'ALPHA WORKS', enrichment_status: 'COMPLETED' }]);
});
