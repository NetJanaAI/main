import 'dotenv/config'; // Load .env file immediately
import { devFallbacksAllowed } from './lib/secrets';
import { SecureLogger } from './utils/logger';
import { initDb } from './lib/database';

// Initialize Secure Logger immediately
SecureLogger.init();

// Environment Validation: Fail-fast if critical keys are missing
const DEV_HMAC_PLACEHOLDERS = new Set([
    'dev-safety-fallback-do-not-use-in-prod',
    'dev-safety-fallback',
    'dev-placeholder-long-random-string-32-chars',
]);

function validateEnv() {
    const missing: string[] = [];
    // Strict unless NODE_ENV is development or test, so an unset NODE_ENV cannot run on dev fallbacks.
    const isProduction = !devFallbacksAllowed();

    if (!process.env.GOOGLE_API_KEY && !process.env.OLLAMA_HOST && !process.env.LITELLM_API_BASE) missing.push('GOOGLE_API_KEY, OLLAMA_HOST or LITELLM_API_BASE');
    if (!process.env.DATABASE_URL) missing.push('DATABASE_URL');
    if (!process.env.CLERK_SECRET_KEY) missing.push('CLERK_SECRET_KEY');
    if (!process.env.REDIS_URL && !process.env.REDIS_HOST) missing.push('REDIS_URL or REDIS_HOST');
    if (!process.env.HMAC_SECRET) missing.push('HMAC_SECRET');
    if (!process.env.ALLOWED_INGEST_IPS) missing.push('ALLOWED_INGEST_IPS');
    if (!process.env.ALLOWED_ORIGINS) missing.push('ALLOWED_ORIGINS');

    // SEC-02: Block known dev placeholder HMAC secrets in production.
    // An attacker with repo access could use these to forge ingest payloads.
    if (isProduction && process.env.HMAC_SECRET && DEV_HMAC_PLACEHOLDERS.has(process.env.HMAC_SECRET)) {
        console.error('[Fatal] HMAC_SECRET is set to a known development placeholder. Generate a cryptographically random value: node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'hex\'))"');
        process.exit(1);
    }

    // P0-D Fix: Require ADMIN_SECRET in production when Clerk is not configured (standalone mode).
    // Without this, the /api/admin/* routes have no authentication in standalone prod deployments.
    if (isProduction && !process.env.CLERK_SECRET_KEY && !process.env.ADMIN_SECRET) {
        missing.push('ADMIN_SECRET (required when CLERK_SECRET_KEY is absent in standalone production mode)');
    }

    // P0-B Fix: Require CREDENTIAL_ENCRYPTION_KEY in production for the credential vault.
    if (isProduction && !process.env.CREDENTIAL_ENCRYPTION_KEY) {
        missing.push('CREDENTIAL_ENCRYPTION_KEY (generate with: node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'hex\'))")'); 
    }

    // Cross-tenant work logs in as its own database role.
    if (isProduction && !process.env.SYSTEM_DATABASE_URL) {
        missing.push('SYSTEM_DATABASE_URL (see docs/rls-rollout.md)');
    }

    // P0-5 Fix: Require API_KEY_SECRET in production for API key hashing.
    if (isProduction && !process.env.API_KEY_SECRET) {
        missing.push('API_KEY_SECRET');
    }

    if (missing.length > 0) {
        if (!isProduction) {
            console.warn(`[Warning] Missing environment variables: ${missing.join(', ')}`);
            console.warn(`[Warning] System starting in DEGRADED MODE for local exploration.`);
        } else {
            console.error(`[Fatal] Missing critical environment variables: ${missing.join(', ')}`);
            process.exit(1);
        }
    }
    console.log('[Startup] Environment validated successfully.');
}
validateEnv();

const dbReady = initDb().catch(e => {
    console.error("Database initialization failed", e);
    if (process.env.NODE_ENV === 'production') {
        process.exit(1);
    }
});

import Sentry from "@sentry/node";
import { nodeProfilingIntegration } from "@sentry/profiling-node";
import express from 'express';
import 'express-async-errors'; // Centralized async error handling
import { createServer } from 'http';
import { Server } from 'socket.io';
import cors from 'cors';
import helmet from 'helmet';
import { tenantRateLimiter, ipRateLimiter, intelIpRateLimiter, scrapeLimiter, entitySearchLimiter } from './middleware/rateLimit';
import path from 'path';

import scrapeRoutes from './routes/scrape';
import resultsRoutes from './routes/results';
import capsulesRoutes from './routes/capsules';
import campaignsRoutes from './routes/campaigns';
import schedulesRoutes from './routes/schedules';
import knowledgeRoutes from './routes/knowledge';
import wikiRoutes from './routes/wiki';
import vaultRoutes from './routes/vault';
import adminRoutes from './routes/admin';
import ingestRoutes from './routes/ingest';
import leadsRoutes from './routes/leads';
import profileRoutes from './routes/profile';
import watchProfilesRoutes from './routes/watch-profiles';
import googleSearchRoutes from './routes/google-search';
import apiManagerRoutes from './routes/api-manager';
import websiteSignalsRoutes from './routes/websiteSignals';
import reportsRoutes from './routes/reports';
import shareRoutes from './routes/share';
import covospanRoutes from './routes/covospan';
import telemetryRoutes from './routes/telemetry';
import sourceRoutes from './routes/sources';
import webhookRoutes from './routes/webhooks';
import usageRoutes from './routes/usage';
import netjanaIntelRoutes from './routes/netjana-intel';
import analyticsRoutes from './routes/analytics';
import dlqRoutes from './routes/dlq';
import entitiesRoutes from './routes/entities';
import csvIngestRoutes from './routes/csv-ingest';
import dataRoutes from './routes/data';
import newsRoutes from './routes/news';
import enterpriseRoutes from './routes/enterprise';

import { bootstrapSchedules } from './lib/scheduler';
import { setupRecalibrationCron } from './lib/recalibration';
import { tenantContext } from './middleware/tenant';
import { HACanary } from './lib/canary';
import { errorHandler } from './middleware/error-handler';
import { register, getCachedSystemHealth, healthView } from './lib/telemetry';
import { connection, decayRescoreQueue } from './lib/queue';
import { setupScrapeWorker } from './workers/scrapeWorker';
import { setupDlqWorker } from './workers/dlqWorker';
import { startInfluenceWorker } from './workers/influenceMapWorker';
import { requireSignedScreenshot } from './lib/signedScreenshot';
import { startDecayRescoreWorker } from './workers/decayRescoreWorker';
import { setupRouterWorker } from './core/router';
import { setupGeminiWorkers } from './core/gemini-chain';
import { setupTier3Worker } from './workers/tier3Worker';
import { setupEntityEnrichmentWorker } from './workers/entityEnrichmentWorker';
import { setupRagIndexWorker } from './workers/ragIndexWorker';
import { replayGuard } from './middleware/replayGuard';
import { socketAuthMiddleware } from './middleware/socketAuth';
import { parseTrustProxy } from './lib/trustProxy';

const app = express();
app.set('trust proxy', parseTrustProxy(process.env.TRUST_PROXY));
const httpServer = createServer(app);

// Sentry Initialization
// P1-D Fix: Use env-configurable sampling rates. Default to 10% to avoid runaway costs.
// Set SENTRY_TRACES_SAMPLE_RATE=1.0 temporarily for debugging a specific issue.
if (process.env.SENTRY_DSN && !process.env.SENTRY_DSN.includes('placeholder')) {
  Sentry.init({
    dsn: process.env.SENTRY_DSN,
    integrations: [
      nodeProfilingIntegration(),
    ],
    tracesSampleRate: parseFloat(process.env.SENTRY_TRACES_SAMPLE_RATE || '0.1'),
    profilesSampleRate: parseFloat(process.env.SENTRY_PROFILES_SAMPLE_RATE || '0.1'),
  });
}

// Use raw body for Clerk webhooks before global json parsing
app.use('/api/webhooks', express.raw({ type: 'application/json' }), (req: any, res, next) => {
    req.rawBody = req.body;
    next();
}, webhookRoutes);

const allowedOrigins = process.env.ALLOWED_ORIGINS
    ? process.env.ALLOWED_ORIGINS.split(',').map(o => o.trim())
    : "*";

const io = new Server(httpServer, {
    cors: {
        origin: allowedOrigins,
        methods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
        credentials: true
    }
});

// globalLimiter has been replaced by tenantRateLimiter below

import Redis from 'ioredis';
async function waitForRedis(maxMs = 30_000): Promise<void> {
    const client = new Redis({ ...(connection as any), lazyConnect: true });
    client.on('error', () => {});
    const start = Date.now();
    while (Date.now() - start < maxMs) {
        try { await client.ping(); await client.quit(); return; }
        catch { await new Promise(r => setTimeout(r, 1000)); }
    }
    throw new Error('[Startup] Redis not available after 30s. Aborting.');
}

async function startWorkers(ioInstance: Server) {
    try {
        await waitForRedis();

        const scrapeWorker = process.env.ROLE === 'api_only'
            ? null
            : setupScrapeWorker(ioInstance);
        if (!scrapeWorker) {
            console.log('[Startup] Scrape worker disabled for ROLE=api_only.');
        }
        const dlqWorker = setupDlqWorker();
        const influenceWorker = await startInfluenceWorker(ioInstance);
        const decayWorker = await startDecayRescoreWorker(ioInstance);
        const routerWorker = setupRouterWorker();
        const { tier1Worker, tier2Worker } = setupGeminiWorkers(ioInstance);
        // S1-1: Wire Tier 3 enrichment worker — was missing, LOW-confidence signals were silently queued forever
        const tier3Worker = setupTier3Worker(ioInstance);
        const entityEnrichmentWorker = setupEntityEnrichmentWorker(ioInstance);
        const ragIndexWorker = setupRagIndexWorker();
        setupRecalibrationCron();

        console.log('[Startup] Workers initialized successfully.');

        // Collect all worker handles for graceful shutdown
        const allWorkers = [
            scrapeWorker,
            dlqWorker,
            influenceWorker,
            decayWorker,
            routerWorker,
            tier1Worker,
            tier2Worker,
            tier3Worker,
            entityEnrichmentWorker,
            ragIndexWorker,
        ].filter(Boolean) as import('bullmq').Worker[];

        return allWorkers;
    } catch (err) {
        console.error('[Startup] Failed to start workers:', err);
        return [];
    }
}

// S0-1: Graceful shutdown — wire after workers are ready
let _registeredWorkers: import('bullmq').Worker[] = [];

/**
 * P0-1 Fix: Graceful shutdown handler.
 * On SIGTERM/SIGINT:
 *  1. Stop accepting new HTTP connections.
 *  2. Close all BullMQ workers (allows in-flight jobs to complete up to lockDuration).
 *  3. Close the Postgres pool.
 *  4. Exit 0.
 * A hard-kill timeout ensures we never hang forever.
 */
async function gracefulShutdown(signal: string) {
    console.log(`[Shutdown] ${signal} received — starting graceful shutdown...`);

    const HARD_KILL_MS = 15_000;
    const killTimer = setTimeout(() => {
        console.error('[Shutdown] Hard-kill timeout reached. Forcing exit.');
        process.exit(1);
    }, HARD_KILL_MS);
    killTimer.unref(); // Don't prevent exit if everything closes cleanly

    // 1. Stop accepting new HTTP connections
    httpServer.close(() => {
        console.log('[Shutdown] HTTP server closed.');
    });

    // 2. Close all BullMQ workers
    if (_registeredWorkers.length > 0) {
        console.log(`[Shutdown] Closing ${_registeredWorkers.length} BullMQ workers...`);
        await Promise.allSettled(_registeredWorkers.map(w => w.close()));
        console.log('[Shutdown] All workers closed.');
    }

    // 3. Close Postgres pool
    try {
        const { pool } = await import('./lib/database');
        if (pool) await pool.end();
        console.log('[Shutdown] Postgres pool closed.');
    } catch (e: any) {
        console.warn('[Shutdown] Postgres pool close warning:', e.message);
    }

    clearTimeout(killTimer);
    console.log('[Shutdown] Clean exit.');
    process.exit(0);
}

startWorkers(io).then(workers => {
    _registeredWorkers = workers;
});

const devConnectSources = process.env.NODE_ENV === 'production' ? [] : ['http://localhost:3001', 'ws://localhost:3001'];

app.use(helmet({
    contentSecurityPolicy: {
        directives: {
            ...helmet.contentSecurityPolicy.getDefaultDirectives(),
            // challenges.cloudflare.com serves the CAPTCHA on Clerk's sign-up form
            "script-src": ["'self'", "'unsafe-inline'", "https://clerk.netjana.ai", "https://*.clerk.accounts.dev", "https://challenges.cloudflare.com"],
            "frame-src": ["'self'", "https://challenges.cloudflare.com"],
            "connect-src": ["'self'", "https://clerk.netjana.ai", "https://*.clerk.accounts.dev", "wss://*.clerk.accounts.dev", ...devConnectSources],
            "img-src": ["'self'", "data:", "https://img.clerk.com"],
            "worker-src": ["'self'", "blob:"]
        },
    },
}));

app.use(cors({
    origin: (origin, callback) => {
        // In production, only allow specific origins
        if (process.env.NODE_ENV === 'production') {
            const allowed = process.env.ALLOWED_ORIGINS ? process.env.ALLOWED_ORIGINS.split(',') : [];
            if (!origin || allowed.indexOf(origin) !== -1) {
                callback(null, true);
            } else {
                callback(new Error('Not allowed by CORS'));
            }
        } else {
            callback(null, true); // Allow all in dev
        }
    },
    credentials: true
}));
app.use(express.json({
    verify: (req: any, res, buf) => {
        req.rawBody = buf;
    }
}));
// Coarse per-IP limit first (cheap, before any auth lookup); the per-tenant limiter follows tenantContext.
app.use('/api', ipRateLimiter);

// --- Observability Endpoints ---
// P2-2: Gate /metrics behind METRICS_BEARER_TOKEN in production.
// Set the token and configure your Prometheus scraper with:
//   authorization: { credentials: "<your-token>" }
app.get('/metrics', async (req, res) => {
    const metricsToken = process.env.METRICS_BEARER_TOKEN;
    const authHeader = req.headers.authorization;
    if (metricsToken ? authHeader !== `Bearer ${metricsToken}` : process.env.NODE_ENV === 'production') {
        res.status(401).set('WWW-Authenticate', 'Bearer realm="metrics"').end('Unauthorized');
        return;
    }
    try {
        res.set('Content-Type', register.contentType);
        res.end(await register.metrics());
    } catch (e) {
        console.error('[metrics] Collection failed:', e);
        res.status(500).end('Internal server error');
    }
});


app.get('/health', async (req, res) => {
    const health = await getCachedSystemHealth();
    res.status(health.status === 'UP' ? 200 : 503).json(healthView(health, req.headers.authorization));
});

// Pass io instance to request object middleware
app.use(tenantContext);
app.use('/api', tenantRateLimiter);
app.use((req, res, next) => {
    (req as any).io = io;
    next();
});

// Routes
app.use('/api/scrape', scrapeLimiter, scrapeRoutes);
app.use('/api/results', resultsRoutes);
app.use('/api/capsules', capsulesRoutes);
app.use('/api/campaigns', campaignsRoutes);
app.use('/api/campaign', campaignsRoutes);
app.use('/api/schedules', schedulesRoutes);
app.use('/api/knowledge', knowledgeRoutes);
app.use('/api/wiki', wikiRoutes);
app.use('/api/vault', vaultRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api/enterprise', enterpriseRoutes);
app.use('/api/usage', usageRoutes);
app.use('/api/reports', reportsRoutes);
app.use('/api/share', shareRoutes);
// SEC-07: Apply replayGuard AFTER ingestAuthGuard (already applied in ingestRoutes).
// This prevents replay attacks: timestamp ±300s window + Redis nonce dedup.
app.use('/api/ingest', replayGuard, ingestRoutes);
app.use('/api/leads', leadsRoutes);
app.use('/api/lead', leadsRoutes);
app.use('/api/profile', profileRoutes);
app.use('/api/watch-profiles', watchProfilesRoutes);
app.use('/api/google-search', googleSearchRoutes);
app.use('/api/integrations', apiManagerRoutes);
app.use('/api/website-signals', websiteSignalsRoutes);
app.use('/api/covospan', covospanRoutes);
app.use('/api/telemetry', telemetryRoutes);
app.use('/api/sources', sourceRoutes);
app.use('/api/analytics', analyticsRoutes);
app.use('/api/dlq', dlqRoutes);
app.use('/api/v1/entities', entitySearchLimiter, entitiesRoutes);
app.use('/api/v1/ingest/csv', csvIngestRoutes);
app.use('/api/v1/data', dataRoutes);
app.use('/api/v1/news', newsRoutes);

// NetJana Intel Pull API — external pull endpoint for full lead card details.
// Mounted at /v1 (not /api) to clearly distinguish it from internal APIs.
// Auth: x-api-key: NETJANA_PULL_API_KEY  |  Rate-limited: 60 req/min per key.
app.use('/v1/intel', intelIpRateLimiter, netjanaIntelRoutes);
app.use('/share', shareRoutes);

// Error Handling (Must be last)
app.use(errorHandler);

// UI-02: Use connection authentication middleware
io.use(socketAuthMiddleware);

io.on('connection', (socket: any) => {
    console.log('Client connected:', socket.id);
    
    // Automatically join the tenant's own room. Client cannot request another org's room.
    const orgId = socket.organizationId;
    if (orgId) {
        socket.join(`org:${orgId}`);
        console.log(`Socket ${socket.id} joined room org:${orgId}`);
    }

    socket.on('disconnect', () => {
        console.log('Client disconnected:', socket.id);
    });
});

// Serve screenshots independently of dev/prod mode
const screenshotsDist = path.join(process.cwd(), 'data', 'screenshots');
app.use('/screenshots', requireSignedScreenshot, express.static(screenshotsDist));

// Serve frontend in production or if build exists (default behavior outside dev)
if (process.env.NODE_ENV === 'production' || process.env.SERVE_FRONTEND === 'true') {
    const clientDist = path.join(process.cwd(), 'client', 'dist');
    if (require('fs').existsSync(clientDist)) {
        app.use(express.static(clientDist));
        app.get('*', (req, res) => {
            if (!req.path.startsWith('/api')) {
                res.sendFile(path.join(clientDist, 'index.html'));
            }
        });
        console.log(`[Production] Serving static frontend from ${clientDist}`);
    } else {
        console.warn(`[Production] Static frontend build NOT found at ${clientDist}`);
    }
}

const PORT = process.env.PORT || 3000;

dbReady.finally(() => httpServer.listen(PORT, () => {
    console.log(`Server running on http://localhost:${PORT}`);
    // Bootstrap all persisted cron schedules from DB
    bootstrapSchedules().catch(e => console.warn('[Startup] Scheduler bootstrap failed:', e.message));

    // OPS-02: Schedule decay-rescore job every 24 hours if not already scheduled.
    // Previously the worker existed but was never triggered automatically.
    decayRescoreQueue.add('daily-rescore', {}, {
        repeat: { every: 24 * 60 * 60 * 1000 }, // every 24h
        jobId: 'decay-rescore-daily',             // stable ID prevents duplicate registrations
    }).catch(e => console.warn('[Startup] Decay rescore scheduling failed:', e.message));

    // OPS-03: Schedule DLQ archival cron to run daily.
    // Prevents unbounded DLQ growth. Clean up entries older than DLQ_ARCHIVE_INTERVAL_DAYS.
    const DLQ_ARCHIVE_INTERVAL_DAYS = parseInt(process.env.DLQ_ARCHIVE_INTERVAL_DAYS || '30', 10);
    import('./lib/DeadLetterQueue').then(({ DeadLetterQueue }) => {
        setInterval(
            () => DeadLetterQueue.archiveOldEntries(DLQ_ARCHIVE_INTERVAL_DAYS).catch(
                (e: any) => console.warn('[DLQ Archival] Failed:', e.message)
            ),
            24 * 60 * 60 * 1000 // Run daily to avoid 32-bit signed integer overflow (max ~24.8 days)
        );
    }).catch(() => {});

    // Wire HA Canary Heartbeat
    setInterval(() => HACanary.runHeartbeat(), 5 * 60 * 1000);
}));

// --- Process Signal Handling ---

// P0-1 Fix: SIGTERM (Docker/Kubernetes graceful stop) and SIGINT (Ctrl+C in dev)
// Both trigger the same graceful shutdown sequence: drain workers → close HTTP → exit 0
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT',  () => gracefulShutdown('SIGINT'));

// Keep uncaught error logging for unexpected runtime failures
process.on('uncaughtException', (err) => {
    console.error('[Process] Uncaught Exception:', err);
    process.exit(1);
});

process.on('unhandledRejection', (reason, promise) => {
    console.error('[Process] Unhandled Rejection at:', promise, 'reason:', reason);
});
