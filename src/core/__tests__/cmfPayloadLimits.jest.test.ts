jest.mock('../../lib/database', () => ({ query: jest.fn(), queryWithOrg: jest.fn() }));

import { mapLeadCardToCraftMyFunnelPayload } from '../CraftMyFunnelPusher';

// CraftMyFunnel answers 400 for any field over its limit, and a 400 is not retried.
const LIMITS = {
    company_name: 160, geo_state: 80, sector: 120, source_id: 120, procurement_category: 160,
    procurement_timeline: 160, card_company: 320, card_why_now: 400, card_what_they_need: 300, card_do_this: 240,
} as const;

const base = { lead_id: '11111111-1111-4111-8111-111111111111', intent_score: 80 };

describe('CraftMyFunnel payload limits', () => {
    test('trims every text field to what the receiver accepts', () => {
        const long = Object.fromEntries(Object.keys(LIMITS).map((k) => [k, 'x'.repeat(1000)]));
        const { lead } = mapLeadCardToCraftMyFunnelPayload({ ...base, ...long });
        for (const [field, max] of Object.entries(LIMITS)) {
            expect([field, lead[field as keyof typeof LIMITS]!.length]).toEqual([field, max]);
        }
    });

    test('sends the timestamp as ISO text when the row holds a Date', () => {
        const created_at = new Date('2026-12-07T05:00:00.000Z');
        const payload = mapLeadCardToCraftMyFunnelPayload({ ...base, company_name: 'Acme', created_at });
        expect(payload.timestamp).toBe('2026-12-07T05:00:00.000Z');
        expect(payload.lead.created_at).toBe('2026-12-07T05:00:00.000Z');
    });
});
