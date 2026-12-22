// lead_cards keeps the workspace as text, the tables joined to it as uuid. Runs the real SQL on PGlite.
import { PGlite } from '@electric-sql/pglite';

let pg: PGlite;
jest.mock('../../lib/database', () => ({ query: jest.fn(), queryWithOrg: (sql: string, params: any[]) => pg.query(sql, params) }));

jest.setTimeout(60_000);
const ORG = '11111111-1111-1111-1111-111111111111';
const OTHER = '22222222-2222-2222-2222-222222222222';
const LEADS = ['aaaaaaaa-0000-0000-0000-000000000001', 'aaaaaaaa-0000-0000-0000-000000000002'];

beforeAll(async () => {
    pg = new PGlite();
    await pg.exec(`
        CREATE TABLE lead_cards (lead_id UUID PRIMARY KEY, org_id TEXT NOT NULL, company_name TEXT);
        CREATE TABLE scrape_results (job_id UUID PRIMARY KEY, organization_id UUID, critic_analysis JSONB, grounding_score DECIMAL(4,3), citations JSONB);
        CREATE TABLE lead_influence_data (lead_id UUID, organization_id UUID, influence_map JSONB);
        INSERT INTO lead_cards VALUES ('${LEADS[0]}', '${ORG}', 'Acme'), ('${LEADS[1]}', '${ORG}', 'Beta');
        INSERT INTO scrape_results VALUES ('${LEADS[0]}', '${ORG}', '{}', 0.7, '[]'), ('${LEADS[1]}', '${OTHER}', '{}', 0.2, '[]');
        INSERT INTO lead_influence_data VALUES ('${LEADS[0]}', '${ORG}', '{"chief":"Asha"}'), ('${LEADS[1]}', '${OTHER}', '{"chief":"Bala"}');
    `);
});
afterAll(async () => { await pg.close(); });

async function intelligence(id: string, organizationId: string) {
    const router = require('../leads').default;
    const layer = router.stack.find((l: any) => l.route?.path === '/:id/intelligence');
    const res: any = { json: jest.fn(), status: jest.fn(() => res) };
    await layer.route.stack[layer.route.stack.length - 1].handle({ params: { id }, organizationId }, res);
    return res;
}

describe('GET /api/leads/:id/intelligence', () => {
    it('returns the lead with its own analysis', async () => {
        const res = await intelligence(LEADS[0], ORG);
        expect(res.status).not.toHaveBeenCalled();
        expect(res.json.mock.calls[0][0]).toMatchObject({ company_name: 'Acme', grounding_score: '0.700', influence_map: { chief: 'Asha' } });
    });

    it('adds nothing from another workspace, and hides the lead from it', async () => {
        expect((await intelligence(LEADS[1], ORG)).json.mock.calls[0][0]).toMatchObject({ company_name: 'Beta', grounding_score: null, influence_map: null });
        expect((await intelligence(LEADS[0], OTHER)).status).toHaveBeenCalledWith(404);
    });
});

describe('GET /api/leads/stats', () => {
    it('reports a database failure instead of zeros', async () => {
        const router = require('../leads').default;
        const layer = router.stack.find((l: any) => l.route?.path === '/stats');
        const res: any = { json: jest.fn(), status: jest.fn(() => res) };
        // The table above has no decay_status column, so the query fails.
        await layer.route.stack[layer.route.stack.length - 1].handle({ organizationId: ORG }, res);
        expect(res.status).toHaveBeenCalledWith(503);
        expect(res.json.mock.calls[0][0]).not.toHaveProperty('total');
    });
});
