// The sweep spans organisations, and copying a lead to the archive and deleting it must be one transaction.
const inTransaction: string[] = [];
const queryAsSystem = jest.fn().mockResolvedValue({ rows: [{ job_id: 'job-1', organization_id: 'org-1' }] });
const withSystemTransaction = jest.fn(async (fn: (client: unknown) => Promise<void>) =>
    fn({ query: async (sql: string) => { inTransaction.push(sql.trim().split(/\s+/)[0]); return { rows: [] }; } }));

jest.mock('../../../lib/database', () => ({ queryAsSystem, withSystemTransaction, getSystemPool: jest.fn(), db: { query: jest.fn() } }));
jest.mock('../../../lib/cache', () => ({ deleteKeysMatching: jest.fn() }));
jest.mock('../TenantRAGStore', () => ({ TenantRAGStore: jest.fn(() => ({ clearJobData: jest.fn() })) }));
jest.mock('../../compliance/AuditTrail', () => ({ AuditTrail: { log: jest.fn() } }));

import { VanishProtocol } from '../VanishProtocol';

it('finds stale leads as the system role and moves each one in a single transaction', async () => {
    expect(await VanishProtocol.executeVanishSweep(30)).toBe(1);
    expect(queryAsSystem).toHaveBeenCalledTimes(1);
    expect(withSystemTransaction).toHaveBeenCalledTimes(1);
    expect(inTransaction).toEqual(['INSERT', 'DELETE']);
});
