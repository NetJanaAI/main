import { Router, Request, Response } from 'express';
import { z } from 'zod';
import { decryptCredential, encryptCredential, isEncrypted } from '../lib/credentialVault';

/**
 * Reads the search terms people typed into Google when the user's own website came up (Search Console).
 * Nothing is stored: Google's short-lived access goes back to the browser encrypted, only for the
 * few minutes between choosing a website and choosing terms.
 */
const router = Router();

const SCOPE = 'https://www.googleapis.com/auth/webmasters.readonly';
const SITES_URL = 'https://www.googleapis.com/webmasters/v3/sites';
const SEALED_FOR_MS = 15 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_TERMS = 50;
const MAX_TERM_LENGTH = 100; // the watch profile limit for one keyword

const ConnectBody = z.object({ code: z.string().min(1).max(2000) });
const TermsBody = z.object({ sealed: z.string().max(10_000), site: z.string().min(1).max(2000) });

function googleApp() {
    const { GOOGLE_OAUTH_CLIENT_ID: id, GOOGLE_OAUTH_CLIENT_SECRET: secret, GOOGLE_OAUTH_REDIRECT_URL: redirect } = process.env;
    return id && secret && redirect ? { id, secret, redirect } : null;
}

/** Calls Google. A failure logs only Google's error name: the request and its reply can hold secrets. */
async function askGoogle(url: string, init: RequestInit): Promise<any> {
    const res = await fetch(url, { ...init, signal: AbortSignal.timeout(15_000) });
    const body: any = await res.json().catch(() => ({}));
    if (!res.ok) {
        const reason = typeof body.error === 'string' ? body.error : body.error?.errors?.[0]?.reason || body.error?.status;
        throw new Error(`Google answered ${res.status} ${reason || ''}`);
    }
    return body;
}

// Always 502, never Google's own status: the app reads a 401 as "your NetJana session ended".
function googleFailed(res: Response, e: any) {
    console.error('[google-search] Request failed:', e.message);
    res.status(502).json({ error: 'Google did not answer as expected. Connect again, or type your keywords.' });
}

/** The Google token inside `sealed`, if it was sealed for this workspace and is still fresh. */
function unseal(sealed: string, orgId: string): string | null {
    // decryptCredential returns text it does not recognise unchanged, so a made-up value must stop here.
    if (!isEncrypted(sealed)) return null;
    try {
        const { org, token, expires } = JSON.parse(decryptCredential(sealed));
        return org === orgId && expires > Date.now() ? token : null;
    } catch {
        return null;
    }
}

router.use((req, res, next) => {
    if (!(req as any).organizationId) return res.status(400).json({ error: 'Organization ID required' });
    next();
});

router.get('/config', (_req: Request, res: Response) => {
    const app = googleApp();
    if (!app) return res.json({ enabled: false });
    const params = new URLSearchParams({
        client_id: app.id,
        redirect_uri: app.redirect,
        response_type: 'code',
        scope: SCOPE,
        access_type: 'online', // no lasting access
        prompt: 'select_account',
    });
    res.json({ enabled: true, authUrl: `https://accounts.google.com/o/oauth2/v2/auth?${params}` });
});

router.post('/connect', async (req: Request, res: Response) => {
    const app = googleApp();
    if (!app) return res.status(503).json({ error: 'Google sign-in is not set up on this server.' });
    const parsed = ConnectBody.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'Invalid payload' });

    try {
        const { access_token: token, scope } = await askGoogle('https://oauth2.googleapis.com/token', {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({
                code: parsed.data.code,
                client_id: app.id,
                client_secret: app.secret,
                redirect_uri: app.redirect,
                grant_type: 'authorization_code',
            }).toString(),
        });
        if (!String(scope).split(' ').includes(SCOPE)) {
            return res.status(400).json({ error: 'Google sign-in worked, but access to Search Console was not allowed. Connect again and allow it.' });
        }

        const { siteEntry = [] } = await askGoogle(SITES_URL, { headers: { Authorization: `Bearer ${token}` } });
        const sites = siteEntry
            .filter((s: any) => s.permissionLevel !== 'siteUnverifiedUser' && /^(https?:|sc-domain:)/.test(s.siteUrl))
            .map((s: any) => s.siteUrl);
        const sealed = encryptCredential(JSON.stringify({ org: (req as any).organizationId, token, expires: Date.now() + SEALED_FOR_MS }));
        res.json({ sites, sealed });
    } catch (e) {
        googleFailed(res, e);
    }
});

router.post('/terms', async (req: Request, res: Response) => {
    const parsed = TermsBody.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'Invalid payload' });
    const token = unseal(parsed.data.sealed, (req as any).organizationId);
    if (!token) return res.status(400).json({ error: 'The Google sign-in has expired. Connect again.' });

    const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
    try {
        const { rows = [] } = await askGoogle(`${SITES_URL}/${encodeURIComponent(parsed.data.site)}/searchAnalytics/query`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ startDate: day(Date.now() - 90 * DAY_MS), endDate: day(Date.now()), dimensions: ['query'], rowLimit: 1000 }),
        });
        // Google sorts by clicks and leaves ties in any order; on a quiet site nearly everything is a tie.
        const terms = rows
            .map((r: any) => ({ term: r.keys[0], clicks: r.clicks, impressions: r.impressions }))
            .filter((t: any) => t.term.length <= MAX_TERM_LENGTH)
            .sort((a: any, b: any) => b.clicks - a.clicks || b.impressions - a.impressions)
            .slice(0, MAX_TERMS);
        res.json({ terms });
    } catch (e) {
        googleFailed(res, e);
    }
});

export default router;
