const exec = jest.fn();
const decr = jest.fn().mockResolvedValue(0);
const invoke = jest.fn();
const recordUsage = jest.fn();

jest.mock('../redis', () => ({
    getSharedRedisClient: () => ({ decr, pipeline: () => ({ incr: jest.fn(), expire: jest.fn(), exec }) }),
}));
jest.mock('@langchain/openai', () => ({ ChatOpenAI: jest.fn().mockImplementation(() => ({ invoke })) }));
jest.mock('../ai/token-tracker', () => ({ TokenTracker: { recordUsage, estimateTokens: () => 1 } }));
jest.mock('../database', () => ({ query: jest.fn(), queryWithOrg: jest.fn() }));

import { DelayedError } from 'bullmq';
import { callModel } from '../model-api';
import { nextUtcDay, SpendLimitError, waitOutSpendLimit } from '../spendLimit';

const call = () => callModel({ role: 'gate', system: 's', user: 'u', orgId: 'o', spendKey: 'k', dailyLimit: 2 });
const counted = (n: number) => exec.mockResolvedValueOnce([[null, n], [null, 1]]);

describe('model spend limit', () => {
    beforeAll(() => { process.env.LITELLM_API_BASE = 'http://localhost:4000'; });
    afterAll(() => { delete process.env.LITELLM_API_BASE; });
    beforeEach(() => {
        exec.mockReset();
        invoke.mockReset().mockResolvedValue({ content: '{}' });
        recordUsage.mockReset().mockResolvedValue(undefined);
    });

    it('counts every call to the provider, including the retry', async () => {
        counted(1);
        counted(2);
        invoke.mockRejectedValueOnce(new Error('timeout'));
        await expect(call()).resolves.toBe('{}');
        expect(exec).toHaveBeenCalledTimes(2);
    });

    it('does not call the provider once the budget is used up, even for a retry', async () => {
        counted(2);
        counted(3);
        invoke.mockRejectedValueOnce(new Error('timeout'));
        await expect(call()).rejects.toBeInstanceOf(SpendLimitError);
        expect(invoke).toHaveBeenCalledTimes(1);
    });

    it('keeps a paid answer when recording the usage fails', async () => {
        counted(1);
        recordUsage.mockRejectedValue(new Error('redis down'));
        await expect(call()).resolves.toBe('{}');
        expect(invoke).toHaveBeenCalledTimes(1);
    });

    it('postpones the job to the next day instead of failing it', async () => {
        const moveToDelayed = jest.fn();
        const run = waitOutSpendLimit(async () => { throw new SpendLimitError('over'); });
        await expect(run({ id: '1', moveToDelayed } as any, 'token')).rejects.toBeInstanceOf(DelayedError);
        expect(moveToDelayed).toHaveBeenCalledWith(nextUtcDay(), 'token');
        expect(nextUtcDay(Date.parse('2026-03-01T23:59:00Z'))).toBe(Date.parse('2026-03-02T00:01:00Z'));

        const other = waitOutSpendLimit(async () => { throw new Error('boom'); });
        await expect(other({ id: '2', moveToDelayed } as any)).rejects.toThrow('boom');
        expect(moveToDelayed).toHaveBeenCalledTimes(1);
    });
});
