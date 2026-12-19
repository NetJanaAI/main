// A placeholder is reused within one organisation only, including in the local backup file.
import fs from 'fs';
import os from 'os';
import path from 'path';

const none = async () => ({ rows: [] });
const queryWithOrg = jest.fn(none);
const queryAsSystem = jest.fn(none);
jest.mock('../../database', () => ({ queryWithOrg, queryAsSystem }));

import { SovereignFirewall } from '../SovereignFirewall';

const A = '11111111-1111-1111-1111-111111111111';
const B = '22222222-2222-2222-2222-222222222222';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-'));
const mask = (org?: string) => new SovereignFirewall('TEST', org).maskData('write to someone@example.com');

beforeAll(() => {
    delete process.env.REDIS_URL;
    jest.spyOn(process, 'cwd').mockReturnValue(dir);
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
});
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

it('reuses a placeholder within an organisation but never across them', async () => {
    const first = await mask(A);
    expect(await mask(A)).toBe(first);
    expect(await mask(B)).not.toBe(first);
    expect(await mask()).not.toBe(first);
});

it('looks the value up only among the organisation\'s own rows', async () => {
    queryWithOrg.mockClear();
    await mask(B);
    const [sql, params, org] = queryWithOrg.mock.calls[0] as unknown as [string, unknown[], string];
    expect(sql).toMatch(/organization_id IS NOT DISTINCT FROM \$2/);
    expect(params[1]).toBe(B);
    expect(org).toBe(B);
});
