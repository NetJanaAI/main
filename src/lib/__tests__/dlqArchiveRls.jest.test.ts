// The app login cannot change tables, so initDb creates the archive and gives it its tenant policy.
const queries: string[] = [];
jest.mock('../database', () => ({
    queryAsSystem: jest.fn(async (sql: string) => { queries.push(sql); return { rows: [], rowCount: 0 }; }),
}));
jest.mock('../queue', () => ({ dlqQueue: {}, tier2Queue: {} }));

import { DeadLetterQueue } from '../DeadLetterQueue';
import { TENANT_TABLES } from '../db/rlsPolicies';

it('archives old entries without changing any table', async () => {
    await DeadLetterQueue.archiveOldEntries(30);
    expect(queries.some((q) => /INSERT INTO dead_letter_queue_archive/.test(q))).toBe(true);
    expect(queries.filter((q) => /\b(CREATE|ALTER|DROP)\b/.test(q))).toEqual([]);
});

it('keeps the archive under the tenant policy initDb applies', () => {
    expect(TENANT_TABLES.map((t) => t.table)).toContain('dead_letter_queue_archive');
});
