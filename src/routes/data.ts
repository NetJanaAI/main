// Upload, filter and arrange the tenant's own contact data.
import { Router, Response } from 'express';
import multer from 'multer';
import { parse } from 'csv-parse/sync';
import { z } from 'zod';
import { TenantRequest, requireTenant } from '../middleware/tenant';
import { withOrgTransaction } from '../lib/database';
import { csvField } from '../lib/csv';
import { importContacts, Query } from '../core/master/importer';
import { arrangeContacts, FilterError, Group, listFields, searchContacts, compileFilter } from '../core/master/filters';
import { MAX_ROWS } from '../core/master/rows';
import { listCompanies, setParent } from '../core/master/groups';
import { MAX_PUSH, PushError, pushContacts } from '../core/master/cmfContactPush';
import { collectMany, normalizeDomain } from '../signals/website/collector';
import { getConfirmed, saveObservations, signalsForDomains } from '../signals/website/store';
import { domainLimitFor, trackedDomains } from '../signals/website/refresh';

const router = Router();
router.use(requireTenant);
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });

/** Runs `work` in one transaction that RLS scopes to the tenant. */
async function inTenant<T>(orgId: string, work: (query: Query) => Promise<T>): Promise<T> {
    let result!: T;
    await withOrgTransaction(orgId, async (client) => {
        result = await work((sql, params) => client.query(sql, params as any[]));
    });
    return result;
}

function handle(res: Response, what: string, error: unknown) {
    if (error instanceof FilterError || error instanceof z.ZodError) {
        return res.status(400).json({ error: error instanceof z.ZodError ? 'Invalid request' : error.message });
    }
    console.error(`[Data] ${what} failed:`, error instanceof Error ? error.message : error);
    return res.status(500).json({ error: `${what} failed` });
}

const FilterBody = z.object({ filter: z.any().optional() });
const SearchBody = FilterBody.extend({ after: z.coerce.number().int().min(0).optional(), groupBy: z.string().max(80).optional() });
const ViewBody = z.object({ name: z.string().trim().min(1).max(80), filter: z.any() });

router.post('/upload', upload.single('file'), async (req: TenantRequest, res) => {
    if (!req.file) return res.status(400).json({ error: 'Attach a CSV file.' });
    let records: Record<string, string>[];
    try {
        records = parse(req.file.buffer, { columns: true, skip_empty_lines: true, bom: true, relax_column_count: true });
    } catch {
        return res.status(400).json({ error: 'The file is not readable CSV.' });
    }
    if (!records.length) return res.status(400).json({ error: 'The file has no rows.' });
    if (records.length > MAX_ROWS) return res.status(400).json({ error: `A file may hold at most ${MAX_ROWS} rows.` });
    try {
        const orgId = req.organizationId!;
        const report = await inTenant(orgId, (q) => importContacts(q, orgId, records, req.file!.originalname));
        return res.json(report);
    } catch (error) {
        return handle(res, 'Upload', error);
    }
});

router.get('/fields', async (req: TenantRequest, res) => {
    try {
        return res.json({ fields: await inTenant(req.organizationId!, (q) => listFields(q, req.organizationId!)) });
    } catch (error) {
        return handle(res, 'Field list', error);
    }
});

router.post('/search', async (req: TenantRequest, res) => {
    try {
        const { filter, after, groupBy } = SearchBody.parse(req.body);
        const orgId = req.organizationId!;
        return res.json(await inTenant(orgId, async (q) => ({
            ...(await searchContacts(q, orgId, filter as Group | undefined, after)),
            groups: groupBy ? await arrangeContacts(q, orgId, filter as Group | undefined, groupBy) : [],
        })));
    } catch (error) {
        return handle(res, 'Search', error);
    }
});

export const MAX_SIGNAL_DOMAINS = 200;
// Reading a site takes up to ~4 fetches of 8s each; 8 sites read side by side keep one request
// well under the caller's 60s limit. The rest come back as skipped for the next request.
export const MAX_COLLECT_PER_REQUEST = 8;
const SignalsBody = z.object({
    domains: z.array(z.string().min(1).max(253)).min(1).max(MAX_SIGNAL_DOMAINS),
    collect: z.boolean().optional(),
    target_roles: z.array(z.string().min(1).max(60)).max(10).optional(),
});

// What the tenant's confirmed website signals say about these companies (CraftMyFunnel scores ICP fit
// with them). With collect, companies not checked yet are read now, within the plan's company limit;
// the rest come back with no signals.
router.post('/signals', async (req: TenantRequest, res) => {
    try {
        const { domains, collect, target_roles } = SignalsBody.parse(req.body);
        const orgId = req.organizationId!;
        const wanted = [...new Set(domains.map((d) => normalizeDomain(d)).filter((d): d is string => !!d))];
        let known = await signalsForDomains(orgId, wanted);
        let collected = 0;
        let skipped = 0;
        let skippedDomains: string[] = [];
        const failed: { domain: string; reason: string }[] = [];

        const confirmed = await getConfirmed(orgId);
        if (collect && confirmed.length) {
            const unchecked = wanted.filter((d) => !known.has(d));
            const tracked = new Set(await trackedDomains(orgId));
            const room = Math.max(0, domainLimitFor(req.tenantTier) - tracked.size);
            // Companies already tracked don't count against the plan's limit; new ones do.
            const chosen: string[] = [];
            let newOnes = 0;
            for (const d of unchecked) {
                if (chosen.length >= MAX_COLLECT_PER_REQUEST) break;
                if (tracked.has(d)) chosen.push(d);
                else if (newOnes < room) { chosen.push(d); newOnes++; }
            }
            skippedDomains = unchecked.filter((d) => !chosen.includes(d));
            skipped = skippedDomains.length;
            if (chosen.length) {
                const results = await collectMany(chosen, { confirmed: new Set(confirmed), targetRoles: target_roles }, chosen.length);
                for (const r of results) {
                    if (r.ok) { await saveObservations(orgId, r.domain, r.observations); collected++; }
                    else failed.push({ domain: r.domain, reason: r.reason ?? 'Could not be read' });
                }
                if (collected) known = await signalsForDomains(orgId, wanted);
            }
        }

        return res.json({
            confirmed,
            collected,
            skipped,
            // Not read this time (batch or plan limit): the caller asks again for these.
            skipped_domains: skippedDomains,
            failed,
            companies: wanted.map((domain) => ({ domain, signals: known.get(domain) ?? [] })),
        });
    } catch (error) {
        return handle(res, 'Website signals', error);
    }
});

router.post('/export', async (req: TenantRequest, res) => {
    try {
        const { filter } = FilterBody.parse(req.body);
        const orgId = req.organizationId!;
        const { rows } = await inTenant(orgId, (q) => searchContacts(q, orgId, filter as Group | undefined, 0, MAX_ROWS));
        const columns = ['full_name', 'email', 'phone', 'linkedin_url', 'company', 'group', 'department', 'seniority', 'location', 'industry', 'review_status'];
        const custom = [...new Set(rows.flatMap((r) => Object.keys(r.custom)))];
        const lines = [
            [...columns, ...custom].map(csvField).join(','),
            ...rows.map((r) => [...columns.map((c) => r[c]), ...custom.map((c) => r.custom[c])].map(csvField).join(',')),
        ];
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', 'attachment; filename="netjana-contacts.csv"');
        return res.send(lines.join('\r\n'));
    } catch (error) {
        return handle(res, 'Export', error);
    }
});

// Contacts still waiting for a human look stay here unless they are asked for.
router.post('/push', async (req: TenantRequest, res) => {
    try {
        const { filter, includeNeedsReview } = FilterBody.extend({ includeNeedsReview: z.boolean().optional() }).parse(req.body);
        const orgId = req.organizationId!;
        const { total, rows } = await inTenant(orgId, (q) => searchContacts(q, orgId, filter as Group | undefined, 0, MAX_ROWS));
        const chosen = includeNeedsReview ? rows : rows.filter((r) => r.review_status === 'auto_approved');
        if (!chosen.length) return res.status(400).json({ error: 'No approved contacts match.' });
        if (chosen.length > MAX_PUSH) return res.status(400).json({ error: `Narrow the list: at most ${MAX_PUSH} contacts can be sent at once.` });
        return res.json({ matched: total, ...(await pushContacts(orgId, chosen)) });
    } catch (error) {
        if (error instanceof PushError) return res.status(502).json({ error: error.message });
        return handle(res, 'Sending to CraftMyFunnel', error);
    }
});

router.get('/review', async (req: TenantRequest, res) => {
    try {
        const orgId = req.organizationId!;
        const result = await inTenant(orgId, (q) => q(
            `SELECT id::text AS id, rejection_reason AS reason, raw_payload AS row, created_at
             FROM quarantine_employees WHERE organization_id = $1 ORDER BY id DESC LIMIT 200`,
            [orgId],
        ));
        return res.json({ rows: result.rows });
    } catch (error) {
        return handle(res, 'Review list', error);
    }
});

router.get('/views', async (req: TenantRequest, res) => {
    try {
        const orgId = req.organizationId!;
        const result = await inTenant(orgId, (q) => q(
            'SELECT id, name, filter_payload AS filter FROM saved_filter_views WHERE organization_id = $1 ORDER BY name',
            [orgId],
        ));
        return res.json({ views: result.rows });
    } catch (error) {
        return handle(res, 'View list', error);
    }
});

router.post('/views', async (req: TenantRequest, res) => {
    try {
        const { name, filter } = ViewBody.parse(req.body);
        compileFilter(filter as Group, []); // refuse to save a filter that could not run
        const orgId = req.organizationId!;
        await inTenant(orgId, (q) => q(
            'INSERT INTO saved_filter_views (organization_id, name, filter_payload, created_by) VALUES ($1, $2, $3::jsonb, $4)',
            [orgId, name, JSON.stringify(filter), req.auth?.sub ?? 'api-key'],
        ));
        return res.status(201).json({ ok: true });
    } catch (error) {
        return handle(res, 'Saving the view', error);
    }
});

router.delete('/views/:id', async (req: TenantRequest, res) => {
    try {
        const id = z.string().uuid().parse(req.params.id);
        const orgId = req.organizationId!;
        await inTenant(orgId, (q) => q('DELETE FROM saved_filter_views WHERE organization_id = $1 AND id = $2', [orgId, id]));
        return res.json({ ok: true });
    } catch (error) {
        return handle(res, 'Deleting the view', error);
    }
});

router.get('/companies', async (req: TenantRequest, res) => {
    try {
        const orgId = req.organizationId!;
        return res.json({ companies: await inTenant(orgId, (q) => listCompanies(q, orgId)) });
    } catch (error) {
        return handle(res, 'Company list', error);
    }
});

router.patch('/companies/:id/parent', async (req: TenantRequest, res) => {
    try {
        const id = z.string().uuid().parse(req.params.id);
        const { parentId } = z.object({ parentId: z.string().uuid().nullable() }).parse(req.body);
        const orgId = req.organizationId!;
        const refused = await inTenant(orgId, (q) => setParent(q, orgId, id, parentId));
        if (refused === 'not_found') return res.status(404).json({ error: 'Company not found' });
        if (refused === 'loop') return res.status(409).json({ error: 'That would make a company its own parent.' });
        return res.json({ ok: true });
    } catch (error) {
        return handle(res, 'Changing the parent', error);
    }
});

export default router;
