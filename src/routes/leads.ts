import express from 'express';
import { queryWithOrg } from '../lib/database';
import { influenceQueue } from '../lib/queue';
import { getSharedRedisClient } from '../lib/redis';
import { z } from 'zod';

const redis = getSharedRedisClient();
import { requireTenant } from '../middleware/tenant';

const router = express.Router();
router.use(requireTenant);

const FeedbackSchema = z.object({
    status: z.enum(["contacted", "responded", "converted", "wrong"])
});

/**
 * GET /api/leads/stats
 * Real aggregate counts from lead_cards. Used by the Dashboard bottom bar.
 */
router.get('/stats', async (req, res) => {
    try {
        const orgId = (req as any).organizationId;
        const result = await queryWithOrg(`
            SELECT
                COUNT(*)                                                        AS total,
                COUNT(*) FILTER (WHERE COALESCE(decay_status, 'Hot') = 'Hot')  AS hot,
                COUNT(*) FILTER (WHERE COALESCE(decay_status, 'Hot') = 'Warm') AS warm,
                COUNT(*) FILTER (WHERE COALESCE(decay_status, 'Hot') = 'Cold') AS cold,
                COUNT(*) FILTER (WHERE created_at >= NOW() - INTERVAL '1 day') AS today,
                COALESCE(SUM(intent_score), 0)                                 AS alpha_sum
            FROM lead_cards
            WHERE org_id = $1
        `, [orgId], orgId);
        const row = result.rows[0] || {};
        res.json({
            total:  parseInt(row.total  || '0', 10),
            hot:    parseInt(row.hot    || '0', 10),
            warm:   parseInt(row.warm   || '0', 10),
            cold:   parseInt(row.cold   || '0', 10),
            today:  parseInt(row.today  || '0', 10),
            alpha_sum: parseInt(row.alpha_sum || '0', 10)
        });
    } catch (error: any) {
        // Zeros would read as "no leads", so say that the numbers are missing.
        console.error('[Leads Stats] DB query failed:', error.message);
        res.status(503).json({ error: 'Lead statistics are unavailable right now' });
    }
});

/**
 * GET /api/leads/match
 * Matches buyer intent to a user query for industry and product focus.
 */
router.get('/match', async (req, res) => {
    try {
        const { industry, query: searchQuery } = req.query;
        const orgId = (req as any).organizationId;

        if (!orgId) {
            return res.status(401).json({ error: 'Unauthorized: Valid Session or API Key Required' });
        }

        let sql = `
            SELECT lead_id, company_name, geo_state, sector, procurement_category, card_what_they_need, card_why_now, intent_score, decay_score, created_at, corroborated, signal_count, verity_tier
            FROM lead_cards
            WHERE org_id = $1
        `;
        const params: any[] = [orgId];

        if (industry && typeof industry === 'string') {
            params.push(`%${industry}%`);
            sql += ` AND sector ILIKE $${params.length}`;
        }

        if (searchQuery && typeof searchQuery === 'string') {
            params.push(`%${searchQuery}%`);
            sql += ` AND (procurement_category ILIKE $${params.length} OR card_what_they_need ILIKE $${params.length} OR company_name ILIKE $${params.length})`;
        }

        sql += ` ORDER BY intent_score DESC, created_at DESC LIMIT 50`;

        const results = await queryWithOrg(sql, params, orgId);
        res.json({ matches: results.rows });

    } catch (error: any) {
        console.error('[Leads Match Error]', error);
        res.status(500).json({ error: 'InternalError' });
    }
});

/**
 * GET /api/leads/re-engage-queue
 * Returns leads in 'Cold' status, sorted by freshness.
 */
router.get('/re-engage-queue', async (req, res) => {
    try {
        const organizationId = (req as any).organizationId || (req as any).user?.organizationId;
        const region = req.query.region;
        const industry = req.query.industry;

        if (!organizationId) return res.status(401).json({ error: "Unauthorized" });

        let sql = `
            SELECT job_id AS id, domain, friction_score, signals, geo_country, freshness_score, decay_status, signal_captured_at, previous_decay_status
            FROM scrape_results
            WHERE organization_id = $1 AND decay_status = 'Cold'
        `;
        const params: any[] = [organizationId];

        if (region) {
            params.push(region);
            sql += ` AND geo_country = $${params.length}`;
        }

        if (industry) {
            // FLOW-03: Filter by industry using the signals JSONB column.
            // signals->>'industry' or signals->>'sector' is indexed in some scraped results.
            params.push(`%${String(industry).toLowerCase()}%`);
            sql += ` AND (LOWER(signals->>'industry') LIKE $${params.length} OR LOWER(signals->>'sector') LIKE $${params.length})`;
        }

        sql += ` ORDER BY signal_captured_at DESC`;

        const results = await queryWithOrg(sql, params, organizationId);
        res.json(results.rows);

    } catch (error: any) {
        console.error('[Route] InternalError:', error);
        res.status(500).json({ error: 'InternalError' });
    }
});

/**
 * POST /api/leads/:id/enrich-influence
 * Enqueues an influence enrichment job.
 */
router.post('/:id/enrich-influence', async (req, res) => {
    try {
        const organizationId = (req as any).organizationId || (req as any).user?.organizationId;
        const leadId = req.params.id;

        if (!organizationId) return res.status(401).json({ error: "Unauthorized" });

        // Get region from lead
        const lead = await queryWithOrg("SELECT geo_country FROM scrape_results WHERE job_id = $1 AND organization_id = $2", [leadId, organizationId], organizationId);
        if (lead.rows.length === 0) return res.status(404).json({ error: "Lead not found" });

        const region = lead.rows[0].geo_country?.toLowerCase().includes('uae') ? 'UAE' : 'India';

        await influenceQueue.add('enrich', {
            leadId,
            organizationId,
            region
        });

        res.json({ status: "Enqued", leadId, region });

    } catch (error: any) {
        console.error('[Route] InternalError:', error);
        res.status(500).json({ error: 'InternalError' });
    }
});

/**
 * GET /api/leads/:id/influence
 * Returns the latest influence map for a lead.
 */
router.get('/:id/influence', async (req, res) => {
    try {
        const leadId = req.params.id;
        const organizationId = (req as any).organizationId || (req as any).user?.organizationId;

        if (!organizationId) return res.status(401).json({ error: "Unauthorized" });

        const result = await queryWithOrg(`
            SELECT influence_map
            FROM lead_influence_data
            WHERE lead_id = $1 AND organization_id = $2
            ORDER BY enriched_at DESC
            LIMIT 1
        `, [leadId, organizationId], organizationId);

        if (result.rows.length === 0) {
            return res.status(404).json({ error: "Influence data not found" });
        }

        const map = result.rows[0].influence_map || {};
        res.json({
            map,
            scores: {
                tradeBodies: map.tradeBodies?.length || 0,
                publications: map.publications?.length || 0,
                events: map.events?.length || 0,
                podcasts: map.podcasts?.length || 0
            },
            overallScore: map.influenceScore || 0,
            alphaScore: map.alphaScore || map.influenceScore || 0
        });
    } catch (error: any) {
        console.error('[Route] InternalError:', error);
        res.status(500).json({ error: 'InternalError' });
    }
});

/**
 * PATCH /api/leads/:id/feedback
 * ML Recalibration loop insertion.
 */
router.patch('/:id/feedback', async (req, res) => {
    try {
        const lead_id = req.params.id;
        const orgId = (req as any).organizationId;
        if (!orgId) return res.status(401).json({ error: 'Unauthorized' });
        const validation = FeedbackSchema.safeParse(req.body);
        if (!validation.success) {
            return res.status(400).json({ error: 'Invalid feedback status' });
        }

        const { status } = validation.data;
        const now = new Date().toISOString();
        const dateStr = now.split('T')[0];

        const result = await queryWithOrg('SELECT source_id FROM lead_cards WHERE lead_id = $1 AND org_id = $2', [lead_id, orgId], orgId);
        if (result.rows.length === 0) {
            return res.status(404).json({ error: 'Lead not found' });
        }

        const source_id = result.rows[0].source_id;

        await queryWithOrg(
            `UPDATE lead_cards SET feedback_status = $1, feedback_at = $2 WHERE lead_id = $3 AND org_id = $4`,
            [status, now, lead_id, orgId], orgId
        );

        await redis.incr(`fb:${source_id}:${status}:${dateStr}`);

        await redis.hincrby(`source_perf:${source_id}`, status, 1);
        await redis.hincrby(`source_perf:${source_id}`, 'total', 1);

        const perfData = await redis.hgetall(`source_perf:${source_id}`);
        const globalContacted = parseInt(perfData.contacted || '0', 10);
        const globalConverted = parseInt(perfData.converted || '0', 10);
        await redis.hset(`source_perf:${source_id}`, 'conversion_rate', (globalContacted > 0 ? globalConverted / globalContacted : 0).toString());

        // The counters above are shared across tenants for weight calibration; the caller only sees its own results.
        const own = await queryWithOrg(
            `SELECT COUNT(*) FILTER (WHERE feedback_status = 'contacted') AS contacted,
                    COUNT(*) FILTER (WHERE feedback_status = 'converted') AS converted
             FROM lead_cards WHERE org_id = $1 AND source_id = $2`,
            [orgId, source_id], orgId
        );
        const contacted = Number(own.rows[0]?.contacted) || 0;
        const converted = Number(own.rows[0]?.converted) || 0;
        const conversion_rate = contacted + converted > 0 ? converted / (contacted + converted) : 0;

        res.json({ message: 'Feedback recorded', source_id, conversion_rate });

    } catch (err: any) {
        console.error('[Leads] Feedback error:', err);
        res.status(500).json({ error: 'Internal server error' });
    }
});

/**
 * GET /api/leads/:id/intelligence
 * Performs a deep-join to fetch adversarial reasoning and triangulation proof.
 */
router.get('/:id/intelligence', async (req: any, res: any) => {
    try {
        const lead_id = req.params.id;
        const orgId = req.organizationId as string;

        const result = await queryWithOrg(`
            SELECT 
                l.*, 
                s.critic_analysis, 
                s.grounding_score,
                s.citations,
                i.influence_map
            FROM lead_cards l
            LEFT JOIN scrape_results s ON l.lead_id = s.job_id AND s.organization_id::text = l.org_id
            LEFT JOIN lead_influence_data i ON l.lead_id = i.lead_id AND i.organization_id::text = l.org_id
            WHERE l.lead_id = $1 AND l.org_id = $2
        `, [lead_id, orgId], orgId);

        if (result.rows.length === 0) {
            return res.status(404).json({ error: 'Intelligence node not found for this lead.' });
        }

        res.json(result.rows[0]);
    } catch (e: any) {
        console.error('[Leads Intelligence] Error:', e);
        res.status(500).json({ error: 'Internal server error' });
    }
});

export default router;
