// The list has to match what the workers do: a source with no saved row is on.
export {};
const queryWithOrg = jest.fn();
jest.mock('../../lib/database', () => ({ db: { queryWithOrg } }));
jest.mock('../../lib/cache', () => ({ cache: { del: jest.fn() } }));

it('GET /api/sources lists every source after one was switched off', async () => {
    queryWithOrg.mockResolvedValue({ rows: [{ source_id: 'gem', is_enabled: false }] });
    const router = require('../sources').default;
    const layer = router.stack.find((l: any) => l.route?.path === '/' && l.route.methods.get);
    const res: any = { json: jest.fn(), status: jest.fn(() => res) };
    await layer.route.stack[layer.route.stack.length - 1].handle({ organizationId: 'o' }, res);
    const list = res.json.mock.calls[0][0];
    expect(list).toHaveLength(require('../../lib/enabledSources').ALL_SOURCES.length);
    expect(list.filter((s: any) => !s.is_enabled)).toEqual([{ source_id: 'gem', is_enabled: false }]);
});
