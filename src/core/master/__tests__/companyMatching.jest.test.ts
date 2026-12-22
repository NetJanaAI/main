// Which company and which person an uploaded row belongs to, against a real Postgres (PGlite, in process).
import { PGlite } from '@electric-sql/pglite';
import { createMasterSchema } from '../../../lib/db/masterSchema';
import { importContacts, Query, samePersonName } from '../importer';

jest.setTimeout(60_000);

let pg: PGlite;
let tenants = 0;
const query: Query = (sql, params) => pg.query(sql, params as any[]) as Promise<{ rows: any[] }>;
const newTenant = async () => {
    const id = `33333333-3333-3333-3333-${String(++tenants).padStart(12, '0')}`;
    await pg.query('INSERT INTO tenants VALUES ($1)', [id]);
    return id;
};
const people = async (org: string) => (await query(
    `SELECT e.full_name AS name, c.company_name AS company, c.domain FROM master_employees e
     LEFT JOIN companies c ON c.id = e.company_id WHERE e.organization_id = $1 ORDER BY e.full_name`, [org])).rows;

beforeAll(async () => {
    pg = new PGlite();
    await pg.exec('CREATE TABLE tenants (id UUID PRIMARY KEY)');
    await pg.exec('BEGIN');
    await createMasterSchema((sql) => pg.exec(sql));
    await pg.exec('COMMIT');
});
afterAll(async () => { await pg.close(); });

describe('companies that share an email domain', () => {
    const FILE = [
        { Name: 'Asha Rao', Email: 'asha@group.example', Company: 'Group Motors' },
        { Name: 'Bala Iyer', Email: 'bala@group.example', Company: 'Group Steel' },
        { Name: 'Chitra Sen', Email: 'chitra@group.example', Company: 'Group Steel' },
    ];

    it('keeps the company named in the file, also when it is uploaded again', async () => {
        const org = await newTenant();
        await importContacts(query, org, FILE, 'a.csv');
        const expected = [
            { name: 'Asha Rao', company: 'Group Motors', domain: 'group.example' },
            { name: 'Bala Iyer', company: 'Group Steel', domain: null },
            { name: 'Chitra Sen', company: 'Group Steel', domain: null },
        ];
        expect(await people(org)).toEqual(expected);
        expect(await importContacts(query, org, FILE, 'a.csv')).toMatchObject({ inserted: 0, updated: 0, companiesCreated: 0 });
        expect(await people(org)).toEqual(expected);
    });

    it('treats a different legal suffix as the same company', async () => {
        const org = await newTenant();
        await importContacts(query, org, [
            { Name: 'Asha Rao', Email: 'asha@acme.example', Company: 'Acme Mills' },
            { Name: 'Bala Iyer', Email: 'bala@acme.example', Company: 'ACME Mills Pvt. Ltd.' },
            { Name: 'Chitra Sen', Email: 'chitra@acme.example' },
        ], 'a.csv');
        expect((await people(org)).map((p) => p.company)).toEqual(['Acme Mills', 'Acme Mills', 'Acme Mills']);
    });

    it('follows an approved alias and a website given in the file', async () => {
        const org = await newTenant();
        await importContacts(query, org, [{ Name: 'Asha Rao', Email: 'asha@acme.example', Company: 'Acme Mills' }], 'a.csv');
        await query(`INSERT INTO company_aliases (organization_id, company_id, alias, relation, approved_by)
                     SELECT $1, id, 'am group', 'alias', 'tester' FROM companies WHERE organization_id = $1`, [org]);
        await importContacts(query, org, [
            { Name: 'Bala Iyer', Email: 'bala@acme.example', Company: 'AM Group' },
            { Name: 'Chitra Sen', Email: 'chitra@acme.example', Company: 'Acme Trading', Website: 'https://acme.example' },
        ], 'b.csv');
        expect((await people(org)).map((p) => p.company)).toEqual(['Acme Mills', 'Acme Mills', 'Acme Mills']);
    });

    it('names a company known only by its domain after the first row that has a name', async () => {
        const org = await newTenant();
        const file: Record<string, string>[] = [
            { Name: 'Asha Rao', Email: 'asha@group.example' },
            { Name: 'Bala Iyer', Email: 'bala@group.example', Company: 'Group Motors' },
            { Name: 'Chitra Sen', Email: 'chitra@group.example', Company: 'Group Steel' },
        ];
        const expected = [
            { name: 'Asha Rao', company: 'Group Motors', domain: 'group.example' },
            { name: 'Bala Iyer', company: 'Group Motors', domain: 'group.example' },
            { name: 'Chitra Sen', company: 'Group Steel', domain: null },
        ];
        await importContacts(query, org, file.slice(0, 1), 'a.csv');
        for (let i = 0; i < 2; i++) {
            await importContacts(query, org, file, 'b.csv');
            expect(await people(org)).toEqual(expected);
        }
    });

    it('prefers a company that already has the name over one known only by its domain', async () => {
        const org = await newTenant();
        await importContacts(query, org, [
            { Name: 'Asha Rao', LinkedIn: 'https://linkedin.com/in/asha', Company: 'Group Motors' },
            { Name: 'Bala Iyer', Email: 'bala@group.example' },
            { Name: 'Chitra Sen', Email: 'chitra@group.example', Company: 'Group Motors' },
        ], 'a.csv');
        expect(await people(org)).toEqual([
            { name: 'Asha Rao', company: 'Group Motors', domain: null },
            { name: 'Bala Iyer', company: 'group.example', domain: 'group.example' },
            { name: 'Chitra Sen', company: 'Group Motors', domain: null },
        ]);
    });

    it('adds no company that nobody belongs to, but does add a parent', async () => {
        const org = await newTenant();
        const companies = async () => (await query('SELECT company_name FROM companies WHERE organization_id = $1 ORDER BY 1', [org])).rows.map((r) => r.company_name);
        await importContacts(query, org, [
            { Name: 'Asha Rao', Email: 'asha@group.example', Company: 'Group Motors' },
            { Name: 'Bala Iyer', Email: 'bala@group.example' },
        ], 'a.csv');
        // Bala is on record at Group Motors, and nothing on record is overwritten.
        const report = await importContacts(query, org, [
            { Name: 'Bala Iyer', Email: 'bala@group.example', Company: 'Group Steel', Group: 'Steel Holdings' },
            { Name: 'Asha Rao', Email: 'asha@group.example', Company: 'Group Motors', Group: 'Motor Holdings' },
        ], 'b.csv');
        expect(report).toMatchObject({ companiesCreated: 1, rejected: 0 });
        expect(await companies()).toEqual(['Group Motors', 'Motor Holdings']);
    });

    it('does not join companies through a public mail provider', async () => {
        const org = await newTenant();
        await importContacts(query, org, [
            { Name: 'Asha Rao', Email: 'example.asha@ymail.com', Company: 'Asha Traders' },
            { Name: 'Bala Iyer', Email: 'example.bala@ymail.com', Company: 'Bala Exports' },
        ], 'a.csv');
        expect(await people(org)).toEqual([
            { name: 'Asha Rao', company: 'Asha Traders', domain: null },
            { name: 'Bala Iyer', company: 'Bala Exports', domain: null },
        ]);
    });
});

describe('one email address, two people', () => {
    it('sets the second person aside instead of filling in the first', async () => {
        const org = await newTenant();
        const report = await importContacts(query, org, [
            { Name: 'Asha Rao', Email: 'desk@acme.example', Company: 'Acme' },
            { Name: 'Bala Iyer', Email: 'desk@acme.example', Company: 'Acme', Phone: '9820011223' },
        ], 'a.csv');
        expect(report).toMatchObject({ inserted: 1, updated: 0, rejected: 1, reasons: { same_email_different_name: 1 } });
        const saved = await query('SELECT full_name, phone FROM master_employees WHERE organization_id = $1', [org]);
        expect(saved.rows).toEqual([{ full_name: 'Asha Rao', phone: null }]);
    });

    it('checks the name against a contact saved earlier, and accepts another spelling of it', async () => {
        const org = await newTenant();
        await importContacts(query, org, [{ Name: 'Asha Rao', Email: 'asha@acme.example' }], 'a.csv');
        const other = await importContacts(query, org, [{ Name: 'Bala Iyer', Email: 'asha@acme.example', Phone: '9820011223' }], 'b.csv');
        expect(other.reasons).toEqual({ same_email_different_name: 1 });
        const same = await importContacts(query, org, [{ Name: 'RAO, A.', Email: 'asha@acme.example', Phone: '9820011223' }], 'c.csv');
        expect(same).toMatchObject({ updated: 1, rejected: 0 });
    });

    it.each([
        ['Asha Rao', 'asha rao', true], ['Asha Rao', 'Rao Asha', true], ['Asha Rao', 'Dr. Asha K. Rao', true],
        ['Asha', 'Asha Rao', true], ['A. Rao', 'Asha Rao', true], ['José Díaz', 'Jose Diaz', true], ['आशा राव', 'आशा राव', true],
        ['Asha Rao', 'Bala Rao', false], ['Asha Rao', 'Bala Iyer', false], ['आशा राव', 'बाला राव', false],
    ])('%s / %s -> %s', (a, b, expected) => {
        expect(samePersonName(a, b)).toBe(expected);
        expect(samePersonName(b, a)).toBe(expected);
    });
});
