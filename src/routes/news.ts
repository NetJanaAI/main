// Keywords a tenant follows, and the news about them.
import { Router, Response } from 'express';
import { z } from 'zod';
import { TenantRequest, requireTenant } from '../middleware/tenant';
import { queryWithOrg } from '../lib/database';
import { buildFeed, MAX_KEYWORDS } from '../core/news-trends/keywordNews';

const router = Router();
router.use(requireTenant);

const KeywordBody = z.object({ keyword: z.string().trim().min(2).max(80) });

const listKeywords = async (orgId: string) => (await queryWithOrg(
    'SELECT id, keyword FROM news_keywords WHERE organization_id = $1 ORDER BY lower(keyword)', [orgId], orgId,
)).rows as { id: string; keyword: string }[];

function handle(res: Response, what: string, error: unknown) {
    if (error instanceof z.ZodError) return res.status(400).json({ error: 'Use 2 to 80 characters.' });
    console.error(`[News] ${what} failed:`, error instanceof Error ? error.message : error);
    return res.status(500).json({ error: `${what} failed` });
}

router.get('/keywords', async (req: TenantRequest, res) => {
    try {
        return res.json({ keywords: await listKeywords(req.organizationId!) });
    } catch (error) {
        return handle(res, 'Keyword list', error);
    }
});

router.post('/keywords', async (req: TenantRequest, res) => {
    try {
        const { keyword } = KeywordBody.parse(req.body);
        const orgId = req.organizationId!;
        if ((await listKeywords(orgId)).length >= MAX_KEYWORDS) {
            return res.status(409).json({ error: `You can follow at most ${MAX_KEYWORDS} keywords.` });
        }
        await queryWithOrg(
            'INSERT INTO news_keywords (organization_id, keyword) VALUES ($1, $2) ON CONFLICT DO NOTHING', [orgId, keyword], orgId,
        );
        return res.status(201).json({ ok: true });
    } catch (error) {
        return handle(res, 'Adding the keyword', error);
    }
});

router.delete('/keywords/:id', async (req: TenantRequest, res) => {
    try {
        const id = z.string().uuid().parse(req.params.id);
        const orgId = req.organizationId!;
        await queryWithOrg('DELETE FROM news_keywords WHERE organization_id = $1 AND id = $2', [orgId, id], orgId);
        return res.json({ ok: true });
    } catch (error) {
        return handle(res, 'Removing the keyword', error);
    }
});

router.get('/feed', async (req: TenantRequest, res) => {
    try {
        const keywords = await listKeywords(req.organizationId!);
        return res.json(await buildFeed(keywords.map((k) => k.keyword)));
    } catch (error) {
        return handle(res, 'News feed', error);
    }
});

export default router;
