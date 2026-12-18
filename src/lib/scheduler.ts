import * as cron from 'node-cron';
import { connection } from './queue';
import { enqueueScrape } from './quota';
import { queryAsSystem, queryWithOrg } from './database';
import { Queue } from 'bullmq';
import { runOnce } from './cronLock';

const decayQueue = new Queue('decay-rescore', { connection });

type ScheduleEntry = {
    id: string;
    domain: string;
    cron_expression: string;
    use_online_ai: boolean;
    spider_mode: boolean;
    max_pages: number;
    organization_id: string | null;
};

// In-memory registry of active cron tasks
const activeTasks = new Map<string, cron.ScheduledTask>();

/**
 * Register a new domain scrape cron job.
 */
export function addSchedule(entry: ScheduleEntry) {
    // Cancel any existing schedule for this domain before re-registering
    removeSchedule(entry.id);

    if (!cron.validate(entry.cron_expression)) {
        console.warn(`[Scheduler] Invalid cron expression for ${entry.domain}: "${entry.cron_expression}"`);
        return;
    }

    const task = cron.schedule(entry.cron_expression, () => runOnce(`scrape:${entry.id}`, 30, async () => {
        console.log(`[Scheduler] Auto-triggering scrape for ${entry.domain} (cron: ${entry.cron_expression})`);
        try {
            const { v4: uuidv4 } = await import('uuid');
            if (!entry.organization_id) {
                console.warn(`[Scheduler] Skipping ${entry.domain}: schedule has no organization.`);
                return;
            }
            const jobId = uuidv4();
            await enqueueScrape(entry.organization_id, {
                jobId,
                url: `https://${entry.domain}`,
                useOnlineAI: entry.use_online_ai,
                spiderMode: entry.spider_mode,
                maxPages: entry.max_pages,
                organizationId: entry.organization_id
            }, { jobId });

            // Update last_run timestamp
            await queryWithOrg(`UPDATE scrape_schedules SET last_run = NOW() WHERE id = $1`, [entry.id], entry.organization_id);
            console.log(`[Scheduler] Enqueued scheduled scrape for ${entry.domain} (Job: ${jobId})`);
        } catch (err: any) {
            console.error(`[Scheduler] Failed to enqueue scheduled scrape for ${entry.domain}:`, err.message);
        }
    }), { timezone: 'Asia/Kolkata' }); // IST by default, configurable

    activeTasks.set(entry.id, task);
    console.log(`[Scheduler] Registered schedule for ${entry.domain} (${entry.cron_expression})`);
}

/**
 * Remove a schedule by its id. Two tenants can schedule the same domain, so the domain is not a key.
 */
export function removeSchedule(id: string) {
    const existing = activeTasks.get(id);
    if (existing) {
        existing.stop();
        activeTasks.delete(id);
        console.log(`[Scheduler] Removed schedule ${id}`);
    }
}

/**
 * List all active schedule identifiers.
 */
export function listSchedules(): string[] {
    return Array.from(activeTasks.keys());
}

/**
 * Bootstrap all schedules from the database on server start.
 */
export async function bootstrapSchedules() {
    try {
        const result = await queryAsSystem(`SELECT * FROM scrape_schedules`, []);
        result.rows.forEach(row => addSchedule(row));
        console.log(`[Scheduler] Bootstrapped ${result.rows.length} scheduled scrapes from DB.`);

        // Schedule Daily Intent Decay Rescore (02:00 IST)
        cron.schedule('0 2 * * *', () => runOnce('decay-rescore', 60, async () => {
            console.log('[Scheduler] Triggering daily intent decay rescore...');
            await decayQueue.add('rescore', {});
        }), { timezone: 'Asia/Kolkata' });

        // Schedule Canary Heartbeat (Every 5 minutes)
        cron.schedule('*/5 * * * *', () => runOnce('canary-heartbeat', 60, async () => {
            console.log('[Scheduler] Triggering HACanary heartbeat...');
            const { HACanary } = await import('./canary');
            await HACanary.runHeartbeat();
        }));

        // Refresh website signals for every tenant's tracked companies (daily, 03:30 IST)
        cron.schedule('30 3 * * *', async () => {
            console.log('[Scheduler] Refreshing website signals...');
            const { refreshAllTenants } = await import('../signals/website/refresh');
            await refreshAllTenants();
        }, { timezone: 'Asia/Kolkata' });

        // Remove website observations that newer ones have replaced (daily, 04:30 IST)
        cron.schedule('30 4 * * *', () => runOnce('observation-purge', 60, async () => {
            const { purgeExpiredObservations } = await import('../signals/website/store');
            await purgeExpiredObservations();
        }), { timezone: 'Asia/Kolkata' });

        // Schedule Signal Drought Monitor (Every hour)
        cron.schedule('0 * * * *', () => runOnce('signal-drought', 60, async () => {
            console.log('[Scheduler] Triggering Signal Drought Monitor...');
            const { SignalDroughtMonitor } = await import('./canary');
            await SignalDroughtMonitor.checkDrought();
        }));

        // Schedule Tender Watch Engine (Every 30 minutes)
        cron.schedule('*/30 * * * *', () => runOnce('tender-watch', 60, async () => {
            console.log('[Scheduler] Triggering Tender Watch Engine...');
            const { fetchGeMXMLFeed } = await import('../core/collectors/gem-xml');
            const { WatchProfileMatcher } = await import('../core/tender-watch/matcher');

            const feedUrl = process.env.GEM_XML_FEED_URL || 'https://gem.gov.in/rss_feed';

            const payloads = await fetchGeMXMLFeed(feedUrl);
            if (payloads.length === 0) return;

            const profiles = await WatchProfileMatcher.getActiveProfiles();
            for (const payload of payloads) {
                await WatchProfileMatcher.processGeMSignal(payload, profiles);
            }
        }));

    } catch (e: any) {
        console.warn(`[Scheduler] Could not bootstrap schedules (DB unavailable):`, e.message);
    }
}
