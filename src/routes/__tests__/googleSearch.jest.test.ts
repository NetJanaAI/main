// Reads the search terms people typed into Google before they saw the user's own site.
// Google is faked; the calls to the test server itself go through the real fetch.
import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import { encryptCredential } from '../../lib/credentialVault';
import router from '../google-search';

const ORG = '11111111-1111-1111-1111-111111111111';
const OTHER_ORG = '22222222-2222-2222-2222-222222222222';
const SCOPE = 'https://www.googleapis.com/auth/webmasters.readonly';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const SITES_URL = 'https://www.googleapis.com/webmasters/v3/sites';

const realFetch = global.fetch;
const google = jest.fn();
const reply = (status: number, body: unknown) => async () => new Response(JSON.stringify(body), { status });

let server: Server;
let base: string;
let org: string | undefined;

beforeAll(async () => {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { (req as any).organizationId = org; next(); });
    app.use('/', router);
    await new Promise<void>((r) => { server = app.listen(0, '127.0.0.1', () => r()); });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    global.fetch = ((url: any, init?: any) => (String(url).startsWith(base) ? realFetch(url, init) : google(String(url), init))) as typeof fetch;
});
afterAll(() => { global.fetch = realFetch; return new Promise<void>((r) => server.close(() => r())); });
beforeEach(() => {
    google.mockReset();
    org = ORG;
    process.env.GOOGLE_OAUTH_CLIENT_ID = 'client-id';
    process.env.GOOGLE_OAUTH_CLIENT_SECRET = 'client-secret';
    process.env.GOOGLE_OAUTH_REDIRECT_URL = 'https://app.example.test/setup';
});

const post = (path: string, body: unknown) => fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const sealed = (over: object = {}) => encryptCredential(JSON.stringify({ org: ORG, token: 'google-token', expires: Date.now() + 60_000, ...over }));

/** Answers the sign-in and the site list. */
function googleSignsIn(sites: unknown, scope = SCOPE) {
    google.mockImplementation((url: string) => (url === TOKEN_URL
        ? reply(200, { access_token: 'google-token', expires_in: 3599, scope, token_type: 'Bearer' })()
        : reply(200, sites)()));
}

describe('GET /config', () => {
    it('is off until the Google app is set up', async () => {
        delete process.env.GOOGLE_OAUTH_CLIENT_SECRET;
        expect(await (await fetch(`${base}/config`)).json()).toEqual({ enabled: false });
    });

    it('asks only for read access to Search Console, once', async () => {
        const { enabled, authUrl } = await (await fetch(`${base}/config`)).json();
        expect(enabled).toBe(true);
        const url = new URL(authUrl);
        expect(url.origin + url.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
        expect(Object.fromEntries(url.searchParams)).toEqual({
            client_id: 'client-id', redirect_uri: 'https://app.example.test/setup', response_type: 'code',
            scope: SCOPE, access_type: 'online', prompt: 'select_account',
        });
    });

    it('needs a workspace', async () => {
        org = undefined;
        expect((await fetch(`${base}/config`)).status).toBe(400);
    });
});

describe('POST /connect', () => {
    it('lists the websites the person can read, and never returns the Google token in the clear', async () => {
        googleSignsIn({ siteEntry: [
            { siteUrl: 'sc-domain:example.com', permissionLevel: 'siteOwner' },
            { siteUrl: 'https://shop.example.com/', permissionLevel: 'siteRestrictedUser' },
            { siteUrl: 'https://not-mine.example/', permissionLevel: 'siteUnverifiedUser' },
            { siteUrl: 'sc-creator-profile:tiktok.com/user/x', permissionLevel: 'siteOwner' },
        ] });
        const res = await post('/connect', { code: 'one-time-code' });
        const text = await res.text();
        expect(res.status).toBe(200);
        expect(JSON.parse(text).sites).toEqual(['sc-domain:example.com', 'https://shop.example.com/']);
        expect(text).not.toContain('google-token');

        const [url, init] = google.mock.calls[0];
        expect(url).toBe(TOKEN_URL);
        expect(Object.fromEntries(new URLSearchParams(init.body))).toEqual({
            code: 'one-time-code', client_id: 'client-id', client_secret: 'client-secret',
            redirect_uri: 'https://app.example.test/setup', grant_type: 'authorization_code',
        });
        expect(google.mock.calls[1][0]).toBe(SITES_URL);
        expect(google.mock.calls[1][1].headers.Authorization).toBe('Bearer google-token');
    });

    it('returns no websites when Google leaves the list out', async () => {
        googleSignsIn({});
        expect((await (await post('/connect', { code: 'c' })).json()).sites).toEqual([]);
    });

    it('says so when the person did not allow Search Console access', async () => {
        googleSignsIn({}, 'openid');
        const res = await post('/connect', { code: 'c' });
        expect(res.status).toBe(400);
        expect(google).toHaveBeenCalledTimes(1);
    });

    it('rejects a missing code without calling Google', async () => {
        expect((await post('/connect', {})).status).toBe(400);
        expect(google).not.toHaveBeenCalled();
    });

    it('is refused while the Google app is not set up', async () => {
        delete process.env.GOOGLE_OAUTH_CLIENT_ID;
        expect((await post('/connect', { code: 'c' })).status).toBe(503);
        expect(google).not.toHaveBeenCalled();
    });

    // The app treats its own 401 as "your NetJana session ended", so Google's must not leak through.
    it.each([[400, 'invalid_grant'], [401, 'invalid_client']])('turns Google %i into its own error and logs no secret', async (status, error) => {
        const logged = jest.spyOn(console, 'error').mockImplementation(() => {});
        google.mockImplementation(reply(status, { error, error_description: 'one-time-code client-secret' }));
        const res = await post('/connect', { code: 'one-time-code' });
        const log = JSON.stringify(logged.mock.calls);
        logged.mockRestore();
        expect(res.status).toBe(502);
        expect(log).toContain(error);
        expect(log).not.toMatch(/one-time-code|client-secret/);
    });

    it('answers when Google cannot be reached', async () => {
        const logged = jest.spyOn(console, 'error').mockImplementation(() => {});
        google.mockRejectedValue(new Error('network down'));
        expect((await post('/connect', { code: 'c' })).status).toBe(502);
        logged.mockRestore();
    });
});

describe('POST /terms', () => {
    const row = (term: string, clicks: number, impressions: number) => ({ keys: [term], clicks, impressions, ctr: 0, position: 1 });

    it('returns the most used terms first, breaking ties by how often the site was shown', async () => {
        google.mockImplementation(reply(200, { rows: [row('acme', 9, 20), row('rare', 0, 1), row('cnc machine', 0, 500)] }));
        const res = await post('/terms', { sealed: sealed(), site: 'sc-domain:example.com' });
        expect(res.status).toBe(200);
        expect((await res.json()).terms).toEqual([
            { term: 'acme', clicks: 9, impressions: 20 },
            { term: 'cnc machine', clicks: 0, impressions: 500 },
            { term: 'rare', clicks: 0, impressions: 1 },
        ]);
        const [url, init] = google.mock.calls[0];
        expect(url).toBe(`${SITES_URL}/sc-domain%3Aexample.com/searchAnalytics/query`);
        const body = JSON.parse(init.body);
        expect(body.dimensions).toEqual(['query']);
        expect(body.startDate < body.endDate).toBe(true);
    });

    it('returns at most 50 terms, and none too long to save as a keyword', async () => {
        google.mockImplementation(reply(200, { rows: [row('x'.repeat(101), 999, 999), ...Array.from({ length: 80 }, (_, i) => row(`term ${i}`, 80 - i, 1))] }));
        const { terms } = await (await post('/terms', { sealed: sealed(), site: 'https://example.com/' })).json();
        expect(terms).toHaveLength(50);
        expect(terms[0].term).toBe('term 0');
    });

    it('returns an empty list when Google has no data', async () => {
        google.mockImplementation(reply(200, {}));
        expect((await (await post('/terms', { sealed: sealed(), site: 'https://example.com/' })).json()).terms).toEqual([]);
    });

    it.each([
        ['another workspace', () => sealed({ org: OTHER_ORG })],
        ['an expired sign-in', () => sealed({ expires: Date.now() - 1 })],
        ['a changed value', () => sealed().replace(/.$/, (c) => (c === '0' ? '1' : '0'))],
        ['plain text made up by the caller', () => JSON.stringify({ org: ORG, token: 't', expires: Date.now() + 60_000 })],
    ])('rejects %s without calling Google', async (_name, value) => {
        const res = await post('/terms', { sealed: value(), site: 'https://example.com/' });
        expect(res.status).toBe(400);
        expect(google).not.toHaveBeenCalled();
    });

    it('does not pass on a Google 401', async () => {
        const logged = jest.spyOn(console, 'error').mockImplementation(() => {});
        google.mockImplementation(reply(401, { error: { code: 401, status: 'UNAUTHENTICATED' } }));
        expect((await post('/terms', { sealed: sealed(), site: 'https://example.com/' })).status).toBe(502);
        expect(JSON.stringify(logged.mock.calls)).toContain('UNAUTHENTICATED');
        logged.mockRestore();
    });
});
