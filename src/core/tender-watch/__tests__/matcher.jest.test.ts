const add = jest.fn();
jest.mock('../../../lib/queue', () => ({ tier1Queue: { add: (...a: unknown[]) => add(...a) } }));
jest.mock('../../../lib/database', () => ({ query: jest.fn() }));

import { WatchProfileMatcher, profileMatches } from '../matcher';

const text = 'ministry of railways maharashtra signalling equipment';
const payload: any = {
    bid_id: 'GEM/2026/B/1', buyer_name: 'Ministry of Railways', ministry_state: 'Maharashtra',
    department: 'Signalling', item_category: 'Equipment', bid_deadline: '2026-12-31T00:00:00Z',
};
const profile = (keywords: string[], regions: string[], id = 'p1'): any =>
    ({ profile_id: id, org_id: 'org-1', keywords, regions, is_active: true });

describe('profileMatches', () => {
    it('matches on keywords alone', () => expect(profileMatches(text, profile(['railways'], []))).toBe(true));
    it('matches on region alone (was never matched before)', () => expect(profileMatches(text, profile([], ['maharashtra']))).toBe(true));
    it('empty keywords and regions mean any', () => expect(profileMatches(text, profile([], []))).toBe(true));
    it('requires both when both are set', () => {
        expect(profileMatches(text, profile(['railways'], ['gujarat']))).toBe(false);
        expect(profileMatches(text, profile(['textiles'], ['maharashtra']))).toBe(false);
        expect(profileMatches(text, profile(['railways'], ['maharashtra']))).toBe(true);
    });
    it('does not match when keywords miss', () => expect(profileMatches(text, profile(['textiles'], []))).toBe(false));
});

describe('processGeMSignal', () => {
    beforeEach(() => add.mockReset());

    it('queues the same signal id and job id every time the tender is seen again', async () => {
        await WatchProfileMatcher.processGeMSignal(payload, [profile(['railways'], [])]);
        await WatchProfileMatcher.processGeMSignal(payload, [profile(['railways'], [])]);
        const [first, second] = add.mock.calls;
        expect(first[1].signal.signal_id).toBe(second[1].signal.signal_id);
        expect(first[2].jobId).toBe(second[2].jobId);
    });

    it('uses a different id for a different profile', async () => {
        await WatchProfileMatcher.processGeMSignal(payload, [profile(['railways'], [], 'p1'), profile(['railways'], [], 'p2')]);
        expect(add.mock.calls[0][2].jobId).not.toBe(add.mock.calls[1][2].jobId);
    });

    it('queues nothing when no profile matches', async () => {
        await WatchProfileMatcher.processGeMSignal(payload, [profile(['textiles'], [])]);
        expect(add).not.toHaveBeenCalled();
    });
});
