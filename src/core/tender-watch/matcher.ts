import { queryAsSystem } from '../../lib/database';
import { WatchProfile, GeMCollectorPayload } from '../../lib/schemas';
import { tier1Queue } from '../../lib/queue';
import { v5 as uuidv5 } from 'uuid';

// Fixed namespace so the same tender and profile always produce the same signal id.
const TENDER_SIGNAL_NAMESPACE = '6f1c2f64-3b0e-4d9e-9a54-0d6f6b1d7a11';

/**
 * A profile matches when its keywords match AND its regions match. An empty list means "any".
 * `text` must already be lower-cased.
 */
export function profileMatches(text: string, profile: Pick<WatchProfile, 'keywords' | 'regions'>): boolean {
    const hit = (terms: string[] | undefined) =>
        !terms || terms.length === 0 || terms.some(t => text.includes(t.toLowerCase()));
    return hit(profile.keywords) && hit(profile.regions);
}

export class WatchProfileMatcher {
    /**
     * Fetch all active watch profiles across all organizations.
     */
    static async getActiveProfiles(): Promise<WatchProfile[]> {
        const res = await queryAsSystem(`SELECT * FROM watch_profiles WHERE is_active = TRUE`, []);
        return res.rows.map(row => ({
            profile_id: row.profile_id,
            org_id: row.org_id,
            keywords: typeof row.keywords === 'string' ? JSON.parse(row.keywords) : row.keywords,
            regions: typeof row.regions === 'string' ? JSON.parse(row.regions) : row.regions,
            min_amount: row.min_amount,
            is_active: row.is_active
        }));
    }

    /**
     * Matches a single GeM payload against active profiles and queues the matching ones.
     */
    static async processGeMSignal(payload: GeMCollectorPayload, profiles: WatchProfile[]) {
        const textToSearch = [
            payload.buyer_name,
            payload.ministry_state,
            payload.department,
            payload.item_category
        ].join(' ').toLowerCase();

        for (const profile of profiles) {
            if (profileMatches(textToSearch, profile)) {
                await this.dispatchToTier1(payload, profile);
            }
        }
    }

    private static async dispatchToTier1(payload: GeMCollectorPayload, profile: WatchProfile) {
        // Deterministic: the 30-minute poll sees the same tender again and must not create a second lead.
        const signalId = uuidv5(`${payload.bid_id}:${profile.profile_id}`, TENDER_SIGNAL_NAMESPACE);
        const rawSignal = {
            signal_id: signalId,
            source_id: 'gem_xml',
            source_tier: 'TIER_1',
            collected_at: new Date().toISOString(),
            company_name_raw: payload.buyer_name,
            company_name_clean: payload.buyer_name, // Should be resolved further down
            geo_state: payload.ministry_state,
            sector_inferred: payload.item_category,
            signal_strength_I0: 0.95, // High strength for explicit tenders
            lambda: 0.1,
            raw_payload: payload,
            pii_safe: true,
            geo_market: 'IN',
            // Custom field to pass watch profile info
            watch_profile_id: profile.profile_id,
            org_id: profile.org_id
        };

        await tier1Queue.add('process_signal', {
            signal: rawSignal,
            is_triangulated: false,
            // Override the default org behavior by specifying the matched org
            organizationId: profile.org_id,
            org_id: profile.org_id
        }, { jobId: `tender-${signalId}` });

        console.log(`[WatchMatcher] Matched tender ${payload.bid_id} to profile ${profile.profile_id}. Dispatched to Tier 1.`);
    }
}
