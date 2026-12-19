// Table changes need the database owner; everything else runs as the app login.
const pools: { url: string; connect: jest.Mock; end: jest.Mock }[] = [];
jest.mock('pg', () => ({
    Pool: jest.fn().mockImplementation(({ connectionString }) => {
        const client = { query: jest.fn().mockResolvedValue({ rows: [{ id: 'default-org' }], rowCount: 1 }), release: jest.fn() };
        const pool = { url: connectionString, connect: jest.fn().mockResolvedValue(client), end: jest.fn(), on: jest.fn(), query: jest.fn() };
        pools.push(pool);
        return pool;
    }),
}));

async function run(env: Record<string, string>) {
    pools.length = 0;
    delete process.env.MIGRATION_DATABASE_URL;
    Object.assign(process.env, env);
    let initDb!: () => Promise<void>;
    jest.isolateModules(() => { ({ initDb } = require('../database')); });
    await initDb();
}

const saved = { ...process.env };
afterAll(() => { process.env = saved; });

it('migrates on the owner connection when one is set, then closes it', async () => {
    await run({ DATABASE_URL: 'postgres://app', MIGRATION_DATABASE_URL: 'postgres://owner' });
    const [app, owner] = pools;
    expect(owner.url).toBe('postgres://owner');
    expect(owner.connect).toHaveBeenCalled();
    expect(owner.end).toHaveBeenCalled();
    expect(app.connect).not.toHaveBeenCalled();
});

it('uses the app connection when no owner connection is set', async () => {
    await run({ DATABASE_URL: 'postgres://app' });
    expect(pools).toHaveLength(1);
    expect(pools[0].connect).toHaveBeenCalled();
    expect(pools[0].end).not.toHaveBeenCalled();
});
