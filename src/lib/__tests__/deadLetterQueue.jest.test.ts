const dbQuery = jest.fn();
const queueAdd = jest.fn();
jest.mock('../database', () => ({ query: (...a: unknown[]) => dbQuery(...a) }));
jest.mock('../queue', () => ({ dlqQueue: { add: (...a: unknown[]) => queueAdd(...a) }, tier2Queue: { add: jest.fn() } }));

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
