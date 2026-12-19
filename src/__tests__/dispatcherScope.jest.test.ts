// A result is saved as its organisation. One with no organisation can only be saved by the system role.
export {};
const queryWithOrg = jest.fn();
const queryAsSystem = jest.fn();

jest.mock('../lib/database', () => ({ queryWithOrg, queryAsSystem }));
jest.mock('../lib/ai/SovereignFirewall', () => ({ SovereignFirewall: jest.fn() }));
jest.mock('../lib/dataCapsule', () => ({ generateCapsule: () => ({}), signCapsule: () => 'sig' }));
jest.mock('../lib/secrets', () => ({ getHmacSecret: () => 'secret' }));
jest.mock('../config/mode', () => ({ IS_COVOSPAN: false }));
jest.mock('axios', () => ({ post: jest.fn() }));

const ORG = '11111111-1111-1111-1111-111111111111';
const data = { jobId: 'j1', domain: 'acme.com', frictionScore: 1, signals: [] };

beforeEach(() => {
    queryWithOrg.mockReset().mockResolvedValue({ rows: [{ id: 'c1' }] });
    queryAsSystem.mockReset().mockResolvedValue({ rows: [{ id: 'c1' }] });
    for (const level of ['log', 'info', 'warn'] as const) jest.spyOn(console, level).mockImplementation(() => undefined);
});

it('runs every statement as the organisation', async () => {
    const { sendResults } = await import('../dispatcher');
    await sendResults(data, ORG);
    expect(queryWithOrg.mock.calls.length).toBeGreaterThanOrEqual(3);
    expect(queryWithOrg.mock.calls.every((c) => c[2] === ORG)).toBe(true);
    expect(queryAsSystem).not.toHaveBeenCalled();
});

it('saves a result with no organisation as the system role', async () => {
    const { sendResults } = await import('../dispatcher');
    await sendResults(data);
    expect(queryAsSystem.mock.calls.some((c) => /INSERT INTO scrape_results/.test(c[0]))).toBe(true);
    expect(queryWithOrg).not.toHaveBeenCalled();
});
