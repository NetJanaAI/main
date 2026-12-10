// A LiteLLM gateway is a model provider on its own: no Google key or Ollama host needed.
jest.mock('../database', () => ({ query: jest.fn().mockResolvedValue({ rows: [] }) }));

import { getSystemHealth } from '../telemetry';

describe('system health with only a LiteLLM gateway', () => {
    const saved = { ...process.env };
    afterEach(() => { process.env = { ...saved }; });

    it('reports the gateway as the model provider, not a missing one', async () => {
        delete process.env.GOOGLE_API_KEY;
        delete process.env.OLLAMA_HOST;
        process.env.NODE_ENV = 'production';
        process.env.LITELLM_API_BASE = 'http://litellm.invalid:4000/v1';

        const health = await getSystemHealth();

        expect(health.mode.modelProvider).toBe('litellm');
        expect(health.checks.find(c => c.component === 'Model Provider')?.status).toBe('OK');
        expect(health.checks.find(c => c.component === 'Production Config')?.missing || [])
            .not.toContain('GOOGLE_API_KEY or OLLAMA_HOST');
    });
});
