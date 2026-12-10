export {};
const store = { getConfirmed: jest.fn(), saveObservations: jest.fn(), signalsForDomains: jest.fn() };
const collectMany = jest.fn();
const trackedDomains = jest.fn();

jest.mock('../../middleware/tenant', () => ({ requireTenant: (_req: any, _res: any, next: any) => next() }));
jest.mock('../../lib/database', () => ({ withOrgTransaction: jest.fn() }));
jest.mock('../../signals/website/store', () => store);
jest.mock('../../signals/website/collector', () => ({ ...jest.requireActual('../../signals/website/collector'), collectMany }));
jest.mock('../../signals/website/refresh', () => ({ ...jest.requireActual('../../signals/website/refresh'), trackedDomains }));

const ORG = '11111111-1111-1111-1111-111111111111';
const seen = { signal_key: 'running_ads', value: { present: true }, evidence_url: null, observed_at: '2026-12-01T00:00:00.000Z' };

function handler() {
    const router = require('../data').default;
    const layer = router.stack.find((l: any) => l.route && l.route.path === '/signals' && l.route.methods.post);
    return layer.route.stack[layer.route.stack.length - 1].handle;
}
const res = () => { const r: any = {}; r.status = jest.fn(() => r); r.json = jest.fn(() => r); return r; };
const call = async (body: unknown, tier = 'free') => {
    const r = res();
    await handler()({ organizationId: ORG, tenantTier: tier, body }, r);
    return r;
};

beforeEach(() => {
    jest.clearAllMocks();
    store.getConfirmed.mockResolvedValue(['running_ads']);
    trackedDomains.mockResolvedValue(['acme.com']);
});

describe('POST /api/v1/data/signals', () => {
    it('answers from what is already known, without reading any site', async () => {
        store.signalsForDomains.mockResolvedValue(new Map([['acme.com', [seen]]]));
        const r = await call({ domains: ['https://Acme.com/about', 'new.io'] });
        expect(collectMany).not.toHaveBeenCalled();
        expect(r.json).toHaveBeenCalledWith({
            confirmed: ['running_ads'],
            collected: 0,
            skipped: 0,
            skipped_domains: [],
            failed: [],
            companies: [{ domain: 'acme.com', signals: [seen] }, { domain: 'new.io', signals: [] }],
        });
    });

    it('with collect, reads unchecked companies within the plan limit', async () => {
        process.env.WEBSITE_SIGNALS_DOMAIN_LIMITS = JSON.stringify({ free: 2 });
        store.signalsForDomains.mockResolvedValueOnce(new Map()).mockResolvedValueOnce(new Map([['new.io', [seen]]]));
        collectMany.mockResolvedValue([{ domain: 'acme.com', ok: true, observations: [] }, { domain: 'new.io', ok: true, observations: [{ key: 'running_ads' }] }]);
        const r = await call({ domains: ['acme.com', 'new.io', 'third.io'], collect: true, target_roles: ['Sales'] });
        // acme.com is tracked already; the plan allows 2 companies, so one new one fits.
        expect(collectMany).toHaveBeenCalledWith(['acme.com', 'new.io'], { confirmed: new Set(['running_ads']), targetRoles: ['Sales'] }, 2);
        expect(store.saveObservations).toHaveBeenCalledTimes(2);
        const body = r.json.mock.calls[0][0];
        expect(body.collected).toBe(2);
        expect(body.skipped).toBe(1);
        delete process.env.WEBSITE_SIGNALS_DOMAIN_LIMITS;
    });

    it('reads at most 8 sites per request and reports the ones that failed', async () => {
        process.env.WEBSITE_SIGNALS_DOMAIN_LIMITS = JSON.stringify({ free: 1000 });
        store.signalsForDomains.mockResolvedValue(new Map());
        collectMany.mockImplementation(async (domains: string[]) => domains.map((domain, i) => (i === 0 ? { domain, ok: false, reason: 'Homepage returned HTTP 500' } : { domain, ok: true, observations: [] })));
        const domains = Array.from({ length: 20 }, (_, i) => `site${i}.com`);
        const r = await call({ domains, collect: true });
        expect(collectMany.mock.calls[0][0]).toEqual(domains.slice(0, 8));
        const body = r.json.mock.calls[0][0];
        expect(body).toMatchObject({ collected: 7, skipped: 12, skipped_domains: domains.slice(8), failed: [{ domain: 'site0.com', reason: 'Homepage returned HTTP 500' }] });
        delete process.env.WEBSITE_SIGNALS_DOMAIN_LIMITS;
    });

    it('reads nothing when the tenant has confirmed no signals', async () => {
        store.getConfirmed.mockResolvedValue([]);
        store.signalsForDomains.mockResolvedValue(new Map());
        await call({ domains: ['new.io'], collect: true });
        expect(collectMany).not.toHaveBeenCalled();
    });

    it('refuses too many domains', async () => {
        const r = await call({ domains: Array.from({ length: 201 }, (_, i) => `d${i}.com`) });
        expect(r.status).toHaveBeenCalledWith(400);
    });
});
