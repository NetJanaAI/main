import { PGlite } from '@electric-sql/pglite';

const pg = new PGlite();
jest.mock('../../../lib/database', () => ({
    queryWithOrg: jest.fn(),
    withOrgTransaction: jest.fn(),
    withSystemTransaction: (fn: (client: unknown) => Promise<void>) => fn({ query: (sql: string, p?: unknown[]) => pg.query(sql, p as any[]) }),
}));

import { purgeExpiredObservations } from '../store';
import { setBounded } from '../../../lib/boundedMap';

describe('memory and row growth', () => {
    it('removes replaced, expired observations but keeps each company tracked', async () => {
        await pg.query('CREATE TABLE signal_observation (organization_id text, company_domain text, signal_key text, observed_at timestamptz, expires_at timestamptz)');
        await pg.query(`INSERT INTO signal_observation VALUES
            ('a', 'old-and-new.example', 'replaced', now() - interval '60 days', now() - interval '30 days'),
            ('a', 'old-and-new.example', 'current',  now(),                      now() + interval '30 days'),
            ('a', 'only-old.example',    'last-seen', now() - interval '60 days', now() - interval '30 days'),
            ('b', 'only-old.example',    'other-tenant', now(),                   now() + interval '30 days')`);
        await purgeExpiredObservations();
        const left = await pg.query<{ signal_key: string }>('SELECT signal_key FROM signal_observation ORDER BY signal_key');
        expect(left.rows.map((r) => r.signal_key)).toEqual(['current', 'last-seen', 'other-tenant']);
    });

    it('drops the least recently written entry at the cap', () => {
        const map = new Map<string, number>();
        for (const key of ['a', 'b', 'a', 'c']) setBounded(map, key, 1, 2);
        expect([...map.keys()]).toEqual(['a', 'c']);
    });
});
