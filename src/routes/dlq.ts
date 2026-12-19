import express from 'express';
import { z } from 'zod';
import { queryWithOrg } from '../lib/database';
import { rawSignalsQueue, scrapeQueue } from '../lib/queue';

const router = express.Router();
const DlqParams = z.object({ id: z.string().uuid() });

/**
 * GET /api/dlq
 * Returns the latest 50 dead letter queue items.
 */
router.get('/', async (req: any, res: any) => {
    try {
        const orgId = req.organizationId;
        if (!orgId) return res.status(401).json({ error: 'Unauthorized' });
        const page = parseInt(req.query.page as string || '1');
        const limit = 50;
        const offset = (page - 1) * limit;

        const results = await queryWithOrg(`
            SELECT id, url, error, raw_text, source_queue, created_at
            FROM dead_letter_queue
            WHERE organization_id = $3
            ORDER BY created_at DESC
            LIMIT $1 OFFSET $2
        `, [limit, offset, orgId], orgId);

        const countRes = await queryWithOrg(`SELECT COUNT(*) FROM dead_letter_queue WHERE organization_id = $1`, [orgId], orgId);
        const total = parseInt(countRes.rows[0]?.count || '0', 10);

        res.json({
            items: results.rows,
            total,
            page,
            totalPages: Math.ceil(total / limit)
        });
    } catch (e: any) {
        console.error('[DLQ] List error:', e);
        res.status(500).json({ error: 'Internal error' });
    }
});

/**
 * POST /api/dlq/:id/retry
 * Re-queues the message into its original source queue
 */
router.post('/:id/retry', async (req: any, res: any) => {
    try {
        const orgId = req.organizationId;
        if (!orgId) return res.status(401).json({ error: 'Unauthorized' });
        const parsedId = DlqParams.safeParse(req.params);
        if (!parsedId.success) return res.status(400).json({ error: 'Invalid id' });
        const dlqId = parsedId.data.id;

        const result = await queryWithOrg(`SELECT * FROM dead_letter_queue WHERE id = $1 AND organization_id = $2`, [dlqId, orgId], orgId);
        if (result.rows.length === 0) {
            return res.status(404).json({ error: 'DLQ item not found' });
        }

        const item = result.rows[0];
        const payloadStr = item.raw_text;
        
        let payload;
        try {
            payload = JSON.parse(payloadStr);
        } catch(e) {
            payload = { data: payloadStr };
        }

        // Route back to appropriate queue based on source_queue
        switch (item.source_queue) {
            case 'rawSignalsQueue':
                await rawSignalsQueue.add('process_raw', payload);
                break;
            case 'scrapeQueue':
                await scrapeQueue.add('scrape', payload);
                break;
            default:
                // Fallback to rawSignals
                await rawSignalsQueue.add('process_raw', payload);
        }

        // Delete from DLQ after successful re-queue
        await queryWithOrg(`DELETE FROM dead_letter_queue WHERE id = $1 AND organization_id = $2`, [dlqId, orgId], orgId);

        res.json({ success: true, message: 'Re-queued successfully' });
    } catch (e: any) {
        console.error('[DLQ] Retry error:', e);
        res.status(500).json({ error: 'Internal error' });
    }
});

export default router;
