const dbQuery = jest.fn();
const queueAdd = jest.fn();
const tier2Add = jest.fn();
jest.mock('../database', () => ({ queryWithOrg: (...a: unknown[]) => dbQuery(...a), queryAsSystem: (...a: unknown[]) => dbQuery(...a) }));
jest.mock('../queue', () => ({ dlqQueue: { add: (...a: unknown[]) => queueAdd(...a) }, tier2Queue: { add: (...a: unknown[]) => tier2Add(...a) } }));

import { DeadLetterQueue } from '../DeadLetterQueue';

const failure = (organizationId?: string) => ({
    url: 'acme.example', error: 'boom', rawText: 'x', sourceQueue: 'analysis_tier', organizationId,
});
const insertParams = () => dbQuery.mock.calls[0][1] as unknown[];

describe('DeadLetterQueue.log', () => {
    beforeEach(() => { dbQuery.mockReset().mockResolvedValue({ rows: [] }); queueAdd.mockReset(); });

    it('stores a UUID organisation id as given', async () => {
        const id = '11111111-1111-1111-1111-111111111111';
        await DeadLetterQueue.log(failure(id));
        expect(insertParams()[5]).toBe(id);
    });

    it("stores NULL for the 'default' placeholder and keeps the original in metadata", async () => {
        await DeadLetterQueue.log(failure('default'));
        expect(insertParams()[5]).toBeNull();
        expect(JSON.parse(insertParams()[6] as string).organization_ref).toBe('default');
    });

    it('stores NULL for an entity id that is not a UUID', async () => {
        await DeadLetterQueue.log(failure('ent_42'));
        expect(insertParams()[5]).toBeNull();
    });

    it('still raises the alert when the insert fails', async () => {
        dbQuery.mockRejectedValue(new Error('db down'));
        await DeadLetterQueue.log(failure('default'));
        expect(queueAdd).toHaveBeenCalledTimes(1);
    });
});

describe('retrying a failed signal', () => {
    const signal = { signal_id: 's-1', company_name_clean: 'Acme', geo_state: 'Gujarat', raw_payload: { note: 'x'.repeat(2000) } };
    const org = '11111111-1111-4111-8111-111111111111';

    beforeEach(() => {
        dbQuery.mockReset();
        tier2Add.mockReset();
        dbQuery.mockResolvedValue({
            rows: [{ url: 'Acme', raw_text: JSON.stringify(signal.raw_payload).slice(0, 500), metadata: { signal }, organization_id: org }],
        });
    });

    it('sends the whole stored signal, not the shortened text, to the same tenant', async () => {
        await DeadLetterQueue.retry('row-1');
        expect(tier2Add.mock.calls[0][1]).toMatchObject({ signal, org_id: org });
    });
});
