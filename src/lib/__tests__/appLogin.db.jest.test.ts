/**
 * The app against a real Postgres, logged in the way production should be: an owner for table
 * changes, `netjana_app` for requests and `netjana_system` for cross-organisation work.
 * Skipped unless RLS_TEST_ADMIN_URL points at the superuser of a throwaway server on this computer,
 * for example postgres://postgres:secret@127.0.0.1:54329/postgres. It drops and recreates the
 * `netjana_rls_test` database and the three roles. pgvector search is not covered.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import express from 'express';
import { Client } from 'pg';

const ADMIN_URL = process.env.RLS_TEST_ADMIN_URL;
const suite = ADMIN_URL ? describe : describe.skip;

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const DB = 'netjana_rls_test';

// The jobs run inside a queue worker; keep hold of the function so the test can call it.
let mockJob: (job: unknown) => Promise<unknown>;
jest.mock('bullmq', () => ({
    Worker: jest.fn((_name: string, processor: typeof mockJob) => { mockJob = processor; return { on: () => undefined }; }),
    Queue: jest.fn(() => ({ add: jest.fn(), upsertJobScheduler: jest.fn() })),
}));
jest.mock('node-cron', () => ({ validate: () => true, schedule: () => ({ stop: () => undefined }) }));
jest.mock('axios', () => ({ post: jest.fn().mockResolvedValue({ data: {} }), get: jest.fn().mockResolvedValue({ data: {} }) }));
jest.mock('../queue', () => {
    const q = { add: jest.fn(), getJob: jest.fn(), getJobCounts: jest.fn().mockResolvedValue({}) };
    return new Proxy({}, { get: (_t, name) => (name === '__esModule' ? true : q) });
});

// There is no Redis here and none of these checks depend on what is cached.
jest.mock('ioredis', () => {
    const client: any = new Proxy({}, {
        get: (_t, name) => {
            if (name === 'then') return undefined;
            if (name === 'on' || name === 'once') return () => client;
            if (name === 'pipeline' || name === 'multi') return () => client;
            if (name === 'scan') return async () => ['0', []];
            return async () => null;
        },
    });
    const Fake = jest.fn(() => client);
    return { __esModule: true, default: Fake, Redis: Fake };
});

suite('app logins against a real Postgres', () => {
    jest.setTimeout(120_000);
    const dbErrors: string[] = [];
    let db: typeof import('../database');
    let dir: string;

    const urlFor = (user: string) => {
        const u = new URL(ADMIN_URL!);
        u.username = user;
        u.password = 'x';
        u.pathname = `/${DB}`;
        return u.toString();
    };
    const run = async (connectionString: string, ...statements: string[]) => {
        const c = new Client({ connectionString });
        await c.connect();
        try {
            for (const s of statements) await c.query(s);
        } finally {
            await c.end();
        }
    };
    const rows = async (sql: string, params: unknown[] = []) => (await db.queryAsSystem(sql, params)).rows;

    beforeAll(async () => {
        // The role names match production's, so dropping them on a real server would break it.
        if (!['127.0.0.1', 'localhost'].includes(new URL(ADMIN_URL!).hostname)) {
            throw new Error('RLS_TEST_ADMIN_URL must point at a server on this computer.');
        }
        const inDb = new URL(ADMIN_URL!);
        inDb.pathname = `/${DB}`;
        await run(ADMIN_URL!, `DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`,
            ...['netjana_owner', 'netjana_app', 'netjana_system'].map((r) => `DROP ROLE IF EXISTS ${r}`),
            `CREATE ROLE netjana_owner LOGIN PASSWORD 'x' NOSUPERUSER NOBYPASSRLS`,
            `CREATE DATABASE ${DB} OWNER netjana_owner`);

        // The grants are read from the runbook, so the test and the live switch cannot drift.
        const blocks = fs.readFileSync(path.join(__dirname, '../../../docs/rls-rollout.md'), 'utf8')
            .match(/```sql[\s\S]*?```/g)!.filter((b) => b.includes('CREATE ROLE netjana_'));
        const statements = blocks.join('\n').replace(/```(sql)?/g, '').replace(/<[^>]*>/g, 'x')
            .split(';').map((s) => s.trim()).filter(Boolean);
        await run(inDb.toString(), ...statements.filter((s) => s.startsWith('CREATE ROLE')));

        Object.assign(process.env, {
            DATABASE_URL: urlFor('netjana_app'),
            SYSTEM_DATABASE_URL: urlFor('netjana_system'),
            MIGRATION_DATABASE_URL: urlFor('netjana_owner'),
            ADMIN_SECRET: 'admin-test-secret',
            API_KEY_SECRET: 'key-test-secret',
            HMAC_SECRET: '',
        });
        delete process.env.REDIS_URL;
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rls-'));
        jest.spyOn(process, 'cwd').mockReturnValue(dir);
        for (const level of ['log', 'info', 'warn', 'error'] as const) {
            jest.spyOn(console, level).mockImplementation((...args: unknown[]) => {
                const line = args.map((a) => (a instanceof Error ? a.message : String(a))).join(' ');
                // Several paths catch database errors and carry on, so every one is collected.
                // This local server has no pgvector, so the embedding column is expected to be missing.
                if (/Query error|permission denied|row-level security/i.test(line) && !/column "embedding"/.test(line)) {
                    dbErrors.push(line);
                }
            });
        }

        db = require('../database');
        await db.initDb();
        await run(urlFor('netjana_owner'), ...statements.filter((s) => !s.startsWith('CREATE ROLE')));
        await db.initDb();
        await rows(`INSERT INTO tenants (id, name, api_key_hash) VALUES ($1, 'A', 'a'), ($2, 'B', 'b')`, [A, B]);
    });

    afterAll(async () => {
        await db?.pool?.end();
        await (await db?.getSystemPool())?.end();
        if (dir) fs.rmSync(dir, { recursive: true, force: true });
    });

    it('runs the app as a login the rules bind', async () => {
        const who = (await db.query(`SELECT rolname, rolsuper, rolbypassrls,
            (SELECT count(*)::int FROM pg_tables WHERE tableowner = current_user) AS owned
            FROM pg_roles WHERE rolname = current_user`)).rows[0];
        expect(who).toEqual({ rolname: 'netjana_app', rolsuper: false, rolbypassrls: false, owned: 0 });
    });

    it('lets the app use a table the owner creates later', async () => {
        await run(urlFor('netjana_owner'), 'CREATE TABLE added_later (id SERIAL PRIMARY KEY)');
        await db.query('INSERT INTO added_later DEFAULT VALUES');
        await db.queryAsSystem('INSERT INTO added_later DEFAULT VALUES', []);
    });

    it('saves delivery results, with and without an organisation', async () => {
        const { sendResults } = require('../../dispatcher');
        await sendResults({ jobId: 'aaaaaaaa-0000-0000-0000-000000000001', domain: 'a.example', frictionScore: 5, geoCountry: 'IN' }, A);
        await sendResults({ jobId: 'aaaaaaaa-0000-0000-0000-000000000002', domain: 'n.example', frictionScore: 5, geoCountry: 'IN' });
        for (const table of ['scrape_results', 'capsule_log']) {
            const saved = await rows(`SELECT job_id, organization_id FROM ${table} WHERE job_id IN ('aaaaaaaa-0000-0000-0000-000000000001','aaaaaaaa-0000-0000-0000-000000000002') ORDER BY job_id`);
            expect(saved).toEqual([{ job_id: 'aaaaaaaa-0000-0000-0000-000000000001', organization_id: A }, { job_id: 'aaaaaaaa-0000-0000-0000-000000000002', organization_id: null }]);
        }
        expect(await rows(`SELECT state FROM campaigns WHERE domain = 'a.example'`)).toEqual([{ state: 'DISCOVERED' }]);
    });

    it('keeps one organisation out of another\'s rows', async () => {
        const count = 'SELECT count(*)::int AS n FROM scrape_results';
        expect((await db.queryWithOrg(count, [], A)).rows[0].n).toBe(1);
        expect((await db.queryWithOrg(count, [], B)).rows[0].n).toBe(0);
        expect((await db.query(count)).rows[0].n).toBe(0);
        await expect(db.queryWithOrg(`INSERT INTO campaigns (domain, organization_id) VALUES ('x', $1)`, [A], B))
            .rejects.toThrow(/row-level security/);
        dbErrors.length = 0; // the refusal above was on purpose
    });

    it('records, lists and clears failed jobs', async () => {
        const { DeadLetterQueue } = require('../DeadLetterQueue');
        for (const organizationId of [A, undefined]) {
            await DeadLetterQueue.log({ url: 'u', error: 'e', rawText: 't', organizationId });
        }
        const all = await DeadLetterQueue.getAll();
        expect(all).toHaveLength(2);
        await DeadLetterQueue.delete(all[0].id);
        await DeadLetterQueue.retry(all[1].id);
        expect(await DeadLetterQueue.getAll()).toHaveLength(0);
        await DeadLetterQueue.archiveOldEntries(0);
    });

    it('masks private values separately per organisation', async () => {
        const { SovereignFirewall } = require('../ai/SovereignFirewall');
        const mask = (org?: string) => new SovereignFirewall('TEST', org).maskData('to someone@example.com');
        const first = await mask(A);
        fs.rmSync(path.join(dir, 'data'), { recursive: true, force: true });
        expect(await mask(A)).toBe(first);
        await mask(B);
        await mask();
        expect((await rows('SELECT organization_id FROM pii_vault ORDER BY 1')).map((r) => r.organization_id))
            .toEqual([A, B, null]);
    });

    it('writes a lead card for its organisation only', async () => {
        const { emitLeadCard } = require('../../core/lead-emitter');
        await emitLeadCard({ to: () => ({ emit: () => undefined }), emit: () => undefined }, {
            lead_id: '33333333-3333-3333-3333-333333333333', org_id: A, company_name: 'Acme', geo_state: 'MH',
            sector: 's', source_id: 'src', source_tier: 'TIER_2', verity_tier: 'V', buying_stage: 'b',
            intent_score: 80, decay_score: 80, created_at: new Date().toISOString(),
        });
        expect((await db.queryWithOrg('SELECT company_name FROM lead_cards', [], A)).rows).toEqual([{ company_name: 'Acme' }]);
        expect((await db.queryWithOrg('SELECT company_name FROM lead_cards', [], B)).rows).toEqual([]);
    });

    it('resolves companies in the shared tables', async () => {
        const { resolveEntity } = require('../../core/entity-resolver');
        const first = await resolveEntity('Zenith Widgets Private Limited', 'MH', null);
        expect(await resolveEntity('Zenith Widgets Pvt Ltd', 'MH', null)).toBe(first);
        await resolveEntity('Zenith Widgets', 'MH', 'U12345MH2020PTC000001');
        expect((await db.query('SELECT count(*)::int AS n FROM org_registry')).rows[0].n).toBeGreaterThan(0);
        await db.query("INSERT INTO canonical_entity_cache (entity_id, canonical_name, resolution_method) VALUES ('e1', 'Zenith', 'TEST')");
        expect((await db.query('SELECT entity_id FROM canonical_entity_cache')).rows).toEqual([{ entity_id: 'e1' }]);
    });

    it('checks the ingest allowlist in the database', async () => {
        await rows(`INSERT INTO allowed_ips (cidr, label) VALUES ('203.0.113.9', 't')`);
        const { ingestAuthGuard } = require('../../middleware/ingestAuth');
        process.env.ENFORCE_INGEST_AUTH = 'true';
        const status = jest.fn(() => ({ json: () => undefined }));
        await ingestAuthGuard({ ip: '203.0.113.9', headers: {}, socket: {} }, { status }, () => undefined);
        delete process.env.ENFORCE_INGEST_AUTH;
        expect(status).not.toHaveBeenCalledWith(403);
    });

    it('answers every page an organisation or an admin opens', async () => {
        const app = express();
        app.use(express.json());
        app.use((req: any, _res, next) => { req.organizationId = A; req.tenantId = A; next(); });
        const mounts: Record<string, string> = {
            admin: '/api/admin', analytics: '/api/analytics', campaigns: '/api/campaigns', capsules: '/api/capsules',
            covospan: '/api/covospan', 'api-manager': '/api/integrations', data: '/api/v1/data', dlq: '/api/dlq',
            enterprise: '/api/enterprise', knowledge: '/api/knowledge', leads: '/api/leads', news: '/api/v1/news',
            profile: '/api/profile', reports: '/api/reports', results: '/api/results', schedules: '/api/schedules',
            sources: '/api/sources', telemetry: '/api/telemetry', usage: '/api/usage', vault: '/api/vault',
            'watch-profiles': '/api/watch-profiles', wiki: '/api/wiki',
        };
        for (const [file, at] of Object.entries(mounts)) app.use(at, require(`../../routes/${file}`).default);
        const server = app.listen(0);
        const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
        const headers = { 'content-type': 'application/json', 'x-admin-secret': 'admin-test-secret' };
        const call = async (method: string, url: string, body?: unknown) => {
            const res = await fetch(base + url, { method, headers, body: body ? JSON.stringify(body) : undefined });
            return { url: `${method} ${url}`, status: res.status, text: await res.text() };
        };
        try {
            const pages = [
                '/api/admin/tenants', '/api/admin/dlq', '/api/admin/security/ips', '/api/admin/security/audit',
                '/api/analytics/dashboard', '/api/analytics/pipeline', '/api/campaigns', '/api/capsules',
                '/api/covospan/config', '/api/covospan/log', '/api/covospan/stats', '/api/integrations/integrations',
                '/api/integrations/craftmyfunnel/connection', '/api/integrations/craftmyfunnel/telemetry',
                '/api/v1/data/fields', '/api/v1/data/review', '/api/v1/data/views', '/api/v1/data/companies',
                '/api/dlq', '/api/enterprise/seats', '/api/enterprise/billing', '/api/knowledge/sources',
                '/api/knowledge/stats', '/api/leads/stats', '/api/leads/match', '/api/leads/re-engage-queue',
                '/api/v1/news/keywords', '/api/v1/news/feed', '/api/profile/credits', '/api/reports/export',
                '/api/results', '/api/schedules', '/api/sources', '/api/telemetry/tokens', '/api/telemetry/health',
                '/api/telemetry/sources', '/api/usage', '/api/vault/export', '/api/watch-profiles', '/api/wiki',
            ];
            const answers = [];
            for (const page of pages) answers.push(await call('GET', page));
            answers.push(await call('PUT', '/api/wiki/ent-1', { title: 'T', bodyMd: 'body' }));
            answers.push(await call('POST', '/api/schedules', { domain: 'example.com', cron_expression: '0 0 * * *' }));
            answers.push(await call('POST', '/api/v1/news/keywords', { keyword: 'tenders' }));
            answers.push(await call('POST', '/api/admin/security/ips', { cidr: '198.51.100.1', organization_id: A }));
            answers.push(await call('POST', '/api/admin/tenants', { name: 'C' }));
            answers.push(await call('POST', '/api/v1/data/search', {}));
            expect(answers.filter((r) => r.status >= 400).map((r) => `${r.url} ${r.status} ${r.text.slice(0, 120)}`)).toEqual([]);
        } finally {
            server.close();
        }
    });

    it('imports a contact file and finds it only for that organisation', async () => {
        const { importContacts } = require('../../core/master/importer');
        await db.withOrgTransaction(A, async (client) => {
            await importContacts((s: string, p: unknown[]) => client.query(s, p as any[]), A,
                [{ 'Company Name': 'Acme', 'Full Name': 'Test Person', Designation: 'Director', Email: 'test.person@acme.example' }], 'f.csv');
        });
        const count = 'SELECT count(*)::int AS n FROM master_employees';
        expect((await db.queryWithOrg(count, [], A)).rows[0].n).toBe(1);
        expect((await db.queryWithOrg(count, [], B)).rows[0].n).toBe(0);
    });

    it('runs the background jobs that span organisations', async () => {
        await rows(`UPDATE scrape_results SET base_score = 90, decay_status = 'Hot',
            signal_captured_at = NOW() - INTERVAL '60 days'`);
        const { startDecayRescoreWorker } = require('../../workers/decayRescoreWorker');
        await startDecayRescoreWorker({ to: () => ({ emit: () => undefined }), emit: () => undefined });
        await mockJob({});
        expect(await rows(`SELECT count(*)::int AS n FROM scrape_results WHERE decay_status <> 'Hot'`))
            .toEqual([{ n: 2 }]);

        const scheduler = require('../scheduler');
        await scheduler.bootstrapSchedules();
        expect(scheduler.listSchedules()).toHaveLength(1);

        await rows(`INSERT INTO watch_profiles (org_id, keywords) VALUES ($1, '["x"]'), ($2, '["y"]')`, [A, B]);
        const { WatchProfileMatcher } = require('../../core/tender-watch/matcher');
        expect(await WatchProfileMatcher.getActiveProfiles()).toHaveLength(2);

        const post = require('axios').post as jest.Mock;
        process.env.SLACK_WEBHOOK_URL = 'http://slack.invalid';
        post.mockClear();
        const { SignalDroughtMonitor } = require('../canary');
        await SignalDroughtMonitor.checkDrought();
        delete process.env.SLACK_WEBHOOK_URL;
        expect(post).not.toHaveBeenCalled(); // it saw the lead card, so there is no drought
    });

    it('keeps the search index table to its organisation', async () => {
        await db.queryWithOrg(`INSERT INTO rag_embeddings (org_id, doc_type, content, content_hash, metadata)
            VALUES ($1, 'note', 'text', 'h', '{}')`, [A], A);
        const count = `SELECT count(*)::int AS n FROM rag_embeddings WHERE content_hash = 'h'`;
        expect((await db.queryWithOrg(count, [], A)).rows[0].n).toBe(1);
        expect((await db.queryWithOrg(count, [], B)).rows[0].n).toBe(0);
    });

    it('purges old data and a whole organisation as the system role', async () => {
        const { VanishProtocol } = require('../../core/rag/VanishProtocol');
        await rows(`UPDATE scrape_results SET timestamp = NOW() - INTERVAL '900 days' WHERE job_id = 'aaaaaaaa-0000-0000-0000-000000000001'`);
        await VanishProtocol.executeVanishSweep(30);
        // The decay job already copied this signal to the archive; the sweep must still remove it.
        const old = 'aaaaaaaa-0000-0000-0000-000000000001';
        expect(await rows('SELECT job_id FROM scrape_results WHERE job_id = $1', [old])).toEqual([]);
        expect(await rows('SELECT job_id FROM archived_scrape_results WHERE job_id = $1', [old])).toHaveLength(1);
        await VanishProtocol.purge(A);
        expect(await rows('SELECT count(*)::int AS n FROM lead_cards')).toEqual([{ n: 0 }]);
    });

    it('had no database error anywhere along the way', () => {
        expect(dbErrors).toEqual([]);
    });
});
