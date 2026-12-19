// The shared company tables have RLS on, so a non-owner app login needs its own policy.
import { PGlite } from '@electric-sql/pglite';
import { APP_ROLE, sharedTableStatements } from '../db/rlsPolicies';

jest.setTimeout(60_000);

it('lets the app login use the shared tables, and no other role', async () => {
    const pg = new PGlite();
    await pg.exec(`
        CREATE TABLE org_registry (org_id TEXT PRIMARY KEY);
        CREATE TABLE entity_merge_log (merged_into TEXT);
        ALTER TABLE org_registry ENABLE ROW LEVEL SECURITY;
        ALTER TABLE entity_merge_log ENABLE ROW LEVEL SECURITY;
        CREATE ROLE ${APP_ROLE} NOLOGIN;
        CREATE ROLE other NOLOGIN;
        GRANT SELECT, INSERT, UPDATE ON org_registry, entity_merge_log TO ${APP_ROLE}, other;
        INSERT INTO org_registry VALUES ('seed');
    `);
    // Twice: initDb runs on every start.
    for (const s of [...sharedTableStatements(), ...sharedTableStatements()]) await pg.exec(s);

    await pg.exec(`SET ROLE ${APP_ROLE}`);
    await pg.exec(`INSERT INTO org_registry VALUES ('new'); INSERT INTO entity_merge_log VALUES ('new')`);
    expect((await pg.query('SELECT * FROM org_registry')).rows).toHaveLength(2);

    await pg.exec('SET ROLE other');
    expect((await pg.query('SELECT * FROM org_registry')).rows).toHaveLength(0);
    await pg.close();
});
