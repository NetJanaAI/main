import { Router, Response } from 'express';
import multer from 'multer';
import { z } from 'zod';
import { PDFParse } from 'pdf-parse';
import { TenantRAGStore } from '../core/rag/TenantRAGStore';
import { ChunkingPipeline } from '../core/rag/ChunkingPipeline';
import { RAGQueryEngine } from '../core/rag/RAGQueryEngine';
import { TenantRequest, requireTenant } from '../middleware/tenant';
import { queryWithOrg } from '../lib/database';

const router = Router();
router.use(requireTenant);
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } }); // 10MB limit

const QuerySchema = z.object({
    question: z.string().min(2, 'Question must be at least 2 characters long'),
    entityId: z.string().optional(),
    docTypes: z.array(z.string()).optional(),
    k: z.number().min(1).max(20).optional().default(6)
});

/**
 * POST /api/knowledge/query
 * Natural language Q&A over the organization's ingested knowledge base.
 */
router.post('/query', async (req: TenantRequest, res: Response) => {
    try {
        const orgId = req.organizationId as string;
        const parseResult = QuerySchema.safeParse(req.body);

        if (!parseResult.success) {
            return res.status(400).json({
                error: 'ValidationError',
                details: parseResult.error.issues
            });
        }

        const { question, entityId, docTypes, k } = parseResult.data;

        const result = await RAGQueryEngine.query({
            orgId,
            question,
            entityId,
            docTypes,
            k
        });

        res.json(result);
    } catch (err: any) {
        console.error('[Knowledge API] Query failed:', err.message);
        res.status(500).json({ error: 'RAG query failed' });
    }
});

/**
 * POST /api/knowledge/upload
 * Uploads a document (PDF or Text/Markdown/CSV), chunks it with sliding window,
 * and indexes each chunk into the persistent RAG vector store.
 */
router.post('/upload', upload.single('file'), async (req: TenantRequest, res: Response) => {
    try {
        const orgId = req.organizationId as string;
        if (!req.file) {
            return res.status(400).json({ error: 'No file uploaded' });
        }

        const entityId = req.body.entityId || null;
        const sourceLabel = req.file.originalname;
        let text = '';

        if (req.file.mimetype === 'application/pdf') {
            const parser = new PDFParse({ data: req.file.buffer });
            try {
                // Without page markers, so a scan with no text counts as empty below.
                text = (await parser.getText({ pageJoiner: '' })).text;
            } catch (e: any) {
                console.warn('[Knowledge API] PDF could not be read:', e.message);
                return res.status(422).json({ error: 'This PDF could not be read. It may be damaged or password-protected.' });
            } finally {
                await parser.destroy();
            }
        } else {
            text = req.file.buffer.toString('utf-8');
        }

        if (!text || !text.trim()) {
            return res.status(422).json({ error: 'Uploaded document contains no readable text' });
        }

        // Chunk text using 512 token sliding window with 50-token overlap
        const rawChunks = ChunkingPipeline.chunkText(text, 512, 50);
        const store = new TenantRAGStore(orgId);

        const chunks = rawChunks.map((chunk, idx) => ({
            content: `[DOCUMENT UPLOAD: ${sourceLabel} - Part ${idx + 1}/${rawChunks.length}]\n${chunk}`,
            chunkIndex: idx,
            contentHash: ChunkingPipeline.hashContent(chunk),
            metadata: {
                filename: sourceLabel,
                mimetype: req.file!.mimetype,
                entityId,
                part: idx + 1,
                totalParts: rawChunks.length,
                uploadedAt: new Date().toISOString()
            }
        }));

        const insertedCount = await store.upsertBatch(chunks, 'upload', sourceLabel, entityId || undefined);

        res.json({
            message: 'Document processed, chunked, and indexed successfully.',
            filename: sourceLabel,
            chunks: insertedCount,
            entityId,
            timestamp: new Date().toISOString()
        });
    } catch (error: any) {
        console.error('[Knowledge API] Upload failed:', error.message);
        res.status(500).json({ error: 'Failed to process document' });
    }
});

/**
 * GET /api/knowledge/sources
 * Returns a distinct inventory of all ingested sources for the organization.
 */
router.get('/sources', async (req: TenantRequest, res: Response) => {
    try {
        const orgId = req.organizationId as string;

        const result = await queryWithOrg(
            `SELECT 
                source_id,
                doc_type,
                entity_id,
                COUNT(*) as chunk_count,
                MIN(created_at) as first_indexed,
                MAX(updated_at) as last_updated
             FROM rag_embeddings
             WHERE org_id = $1
             GROUP BY source_id, doc_type, entity_id
             ORDER BY last_updated DESC`,
            [orgId], orgId
        );

        res.json({
            sources: result.rows,
            total: result.rows.length
        });
    } catch (err: any) {
        // If DB query fails or table empty, return empty list gracefully
        console.warn('[Knowledge API] Sources query warning:', err.message);
        res.json({ sources: [], total: 0 });
    }
});

/**
 * GET /api/knowledge/stats
 * Returns aggregated statistics of all indexed knowledge chunks.
 */
router.get('/stats', async (req: TenantRequest, res: Response) => {
    try {
        const orgId = req.organizationId as string;
        const store = new TenantRAGStore(orgId);
        const stats = await store.getTenantStats();
        res.json({ stats });
    } catch (err: any) {
        console.error('[Knowledge API] Stats error:', err.message);
        res.status(500).json({ error: 'Failed to fetch knowledge statistics' });
    }
});

/**
 * DELETE /api/knowledge/sources/:sourceId
 * Removes all embeddings associated with a specific source.
 */
router.delete('/sources/:sourceId', async (req: TenantRequest, res: Response) => {
    try {
        const orgId = req.organizationId as string;
        const { sourceId } = req.params;

        await queryWithOrg(
            `DELETE FROM rag_embeddings WHERE org_id = $1 AND source_id = $2`,
            [orgId, sourceId], orgId
        );

        res.json({ message: `Source "${sourceId}" successfully purged from knowledge base.` });
    } catch (err: any) {
        console.error('[Knowledge API] Delete source error:', err.message);
        res.status(500).json({ error: 'Failed to delete source' });
    }
});

export default router;
