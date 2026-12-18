// A tender that matches a watch profile must reach the tenant who owns that profile, tagged with it.
const add = jest.fn();
const processors: Record<string, (job: any) => Promise<unknown>> = {};
jest.mock('bullmq', () => ({
    Worker: jest.fn().mockImplementation((name, processor) => { processors[name] = processor; return { on: jest.fn() }; }),
    Queue: jest.fn().mockImplementation(() => ({ add: jest.fn() })),
}));
jest.mock('../../lib/queue', () => ({
    ...Object.fromEntries(['TIER1', 'TIER2', 'TIER3'].map((t) => [`${t}_QUEUE_NAME`, `${t.toLowerCase()}_queue`])),
    tier1Queue: { add: (...a: unknown[]) => add(...a) },
    tier2Queue: { add: jest.fn() },
    tier3Queue: { add: jest.fn() },
    redisConnection: {},
}));
jest.mock('../../lib/database', () => ({ query: jest.fn(), queryWithOrg: jest.fn(), db: { query: jest.fn() } }));
jest.mock('../entity-resolver', () => ({ resolveEntitySafe: jest.fn().mockResolvedValue('entity-1') }));
jest.mock('../lead-emitter', () => ({ emitLeadCard: jest.fn() }));

import { setupGeminiWorkers } from '../gemini-chain';
import { emitLeadCard } from '../lead-emitter';
import { WatchProfileMatcher } from '../tender-watch/matcher';

test('a matched tender becomes a lead for the watching tenant', async () => {
    const payload: any = { bid_id: 'B1', buyer_name: 'Railways', ministry_state: 'Maharashtra', department: 'Signalling', item_category: 'Equipment' };
    await WatchProfileMatcher.processGeMSignal(payload, [{ profile_id: 'p1', org_id: 'org-1', keywords: [], regions: [], is_active: true } as any]);
    setupGeminiWorkers({} as any);
    await processors['tier1_queue']({ data: add.mock.calls[0][1] });

    expect((emitLeadCard as jest.Mock).mock.calls[0][1]).toMatchObject({ org_id: 'org-1', watch_profile_id: 'p1' });
});
