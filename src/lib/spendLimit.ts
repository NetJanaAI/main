// What happens when a tenant's daily model budget is used up: the job waits, it does not fail.
import { DelayedError, Job } from 'bullmq';

export class SpendLimitError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'SpendLimitError';
    }
}

const DAY_MS = 86_400_000;

/** Just after the next UTC midnight, when the date in the spend key changes. */
export function nextUtcDay(now = Date.now()): number {
    return (Math.floor(now / DAY_MS) + 1) * DAY_MS + 60_000;
}

/** Wraps a queue processor so a job over budget is postponed without using up its retries. */
export function waitOutSpendLimit<T>(processor: (job: Job) => Promise<T>) {
    return async (job: Job, token?: string): Promise<T> => {
        try {
            return await processor(job);
        } catch (error) {
            if (!(error instanceof SpendLimitError)) throw error;
            console.warn(`[SpendGuard] ${error.message}. Job ${job.id} waits until tomorrow.`);
            await job.moveToDelayed(nextUtcDay(), token);
            throw new DelayedError();
        }
    };
}
