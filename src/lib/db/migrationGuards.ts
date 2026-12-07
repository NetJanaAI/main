// Helpers for initDb, which runs the whole migration in one transaction.
interface Queryable {
    query(sql: string, params?: unknown[]): Promise<unknown>;
}

// Arbitrary constant shared by every process that runs initDb.
const MIGRATION_LOCK_ID = 7310001;

// Serialises concurrent starts (app and worker boot together) until the transaction ends.
export function lockMigrations(client: Queryable) {
    return client.query('SELECT pg_advisory_xact_lock($1)', [MIGRATION_LOCK_ID]);
}

// A failed statement aborts the surrounding transaction, so a plain try/catch does not tolerate it.
// The savepoint rolls back only the failed statement. Returns whether it succeeded.
export async function tolerate(client: Queryable, sql: string): Promise<boolean> {
    await client.query('SAVEPOINT tolerated');
    try {
        await client.query(sql);
        await client.query('RELEASE SAVEPOINT tolerated');
        return true;
    } catch {
        await client.query('ROLLBACK TO SAVEPOINT tolerated');
        await client.query('RELEASE SAVEPOINT tolerated');
        return false;
    }
}
