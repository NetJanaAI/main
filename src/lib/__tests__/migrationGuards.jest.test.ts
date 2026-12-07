// Runs the guards against a real Postgres (PGlite, in process).
import { PGlite } from '@electric-sql/pglite';
import { lockMigrations, tolerate } from '../db/migrationGuards';

const bad = 'ALTER TABLE does_not_exist ADD COLUMN x INT';
const opened: PGlite[] = [];
afterAll(async () => { await Promise.all(opened.map(p => p.close())); });

async function fresh() {
    const pg = new PGlite();
    opened.push(pg);
    return pg;
}

describe('migration guards', () => {
    it('a plain try/catch does not survive a failed statement (the bug)', async () => {
        const pg = await fresh();
        await pg.exec('BEGIN');
        try { await pg.exec(bad); } catch { /* swallowed, as initDb did */ }
        await expect(pg.exec('CREATE TABLE after_fail (id INT)')).rejects.toThrow(/aborted/);
        await pg.exec('ROLLBACK');
    });

    it('tolerate() lets the migration continue and keeps earlier work', async () => {
        const pg = await fresh();
        await pg.exec('BEGIN');
        await pg.exec('CREATE TABLE before_fail (id INT)');
        expect(await tolerate(pg, bad)).toBe(false);
        await pg.exec('CREATE TABLE after_fail (id INT)');
        await pg.exec('COMMIT');
        const r = await pg.query<{ n: number }>(
            "SELECT count(*)::int AS n FROM information_schema.tables WHERE table_name IN ('before_fail','after_fail')");
        expect(r.rows[0].n).toBe(2);
    });

    it('tolerate() reports success for a valid statement', async () => {
        const pg = await fresh();
        await pg.exec('BEGIN');
        expect(await tolerate(pg, 'CREATE TABLE ok_table (id INT)')).toBe(true);
        await pg.exec('COMMIT');
    });

    it('the advisory lock is taken inside a transaction', async () => {
        const pg = await fresh();
        await pg.exec('BEGIN');
        await lockMigrations(pg);
        const r = await pg.query<{ n: number }>("SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory'");
        expect(r.rows[0].n).toBe(1);
        await pg.exec('COMMIT');
    });
});
