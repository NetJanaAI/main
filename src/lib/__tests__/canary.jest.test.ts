const post = jest.fn();
jest.mock('axios', () => ({ __esModule: true, default: { post: (...a: unknown[]) => post(...a) } }));
jest.mock('../telemetry', () => ({ getSystemHealth: jest.fn() }));
jest.mock('../database', () => ({ queryAsSystem: jest.fn().mockResolvedValue({ rows: [{ recent_count: '0' }] }) }));

import { getSystemHealth } from '../telemetry';
import { queryAsSystem } from '../database';
import { HACanary } from '../canary';

describe('HACanary.runHeartbeat', () => {
    const env = { ...process.env };
    beforeEach(() => {
        post.mockReset();
        (queryAsSystem as jest.Mock).mockClear();
        process.env.SLACK_WEBHOOK_URL = 'https://hooks.example.test/x';
        delete process.env.BRAIN_WEBHOOK_URL;
        (getSystemHealth as jest.Mock).mockResolvedValue({ status: 'UP' });
    });
    afterAll(() => { process.env = env; });

    it('does not run the drought check (the hourly job owns it)', async () => {
        await HACanary.runHeartbeat();
        expect(queryAsSystem).not.toHaveBeenCalled();
        expect(post).not.toHaveBeenCalled();
    });

    it('survives a failing Slack call while reporting a health problem', async () => {
        (getSystemHealth as jest.Mock).mockResolvedValue({ status: 'DOWN' });
        post.mockRejectedValue(new Error('slack down'));
        await expect(HACanary.runHeartbeat()).resolves.toBeUndefined();
    });

    it('survives a failing Slack call in the error path', async () => {
        process.env.BRAIN_WEBHOOK_URL = 'https://brain.example.test/x';
        post.mockRejectedValue(new Error('network'));
        await expect(HACanary.runHeartbeat()).resolves.toBeUndefined();
    });
});
