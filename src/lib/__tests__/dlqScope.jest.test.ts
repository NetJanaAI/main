// A failure with a known organisation is written as that organisation. One without, and the
// platform admin's view of all of them, can only be reached by the system role.
const query = jest.fn();
const queryWithOrg = jest.fn().mockResolvedValue({ rows: [] });
const queryAsSystem = jest.fn().mockResolvedValue({ rows: [] });
jest.mock('../database', () => ({ query, queryWithOrg, queryAsSystem }));
jest.mock('../queue', () => ({ dlqQueue: { add: jest.fn() }, tier2Queue: {} }));

import { DeadLetterQueue } from '../DeadLetterQueue';

const ORG = '11111111-1111-1111-1111-111111111111';
const failure = { url: 'https://example.com', error: 'boom', rawText: 'text' } as any;

beforeEach(() => { queryWithOrg.mockClear(); queryAsSystem.mockClear(); });

it('logs under the organisation when there is one', async () => {
    await DeadLetterQueue.log({ ...failure, organizationId: ORG });
    expect(queryWithOrg.mock.calls[0][2]).toBe(ORG);
    expect(queryAsSystem).not.toHaveBeenCalled();
});

it('logs as the system role when there is none', async () => {
    await DeadLetterQueue.log(failure);
    expect(queryAsSystem).toHaveBeenCalledTimes(1);
    expect(queryWithOrg).not.toHaveBeenCalled();
});

it('lists every organisation as the system role', async () => {
    await DeadLetterQueue.getAll();
    expect(queryAsSystem).toHaveBeenCalledTimes(1);
    expect(query).not.toHaveBeenCalled();
});
