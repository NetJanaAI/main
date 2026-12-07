// Runs the importer and the filter compiler against a real Postgres (PGlite, in process).
import { PGlite } from '@electric-sql/pglite';
import { createMasterSchema } from '../../../lib/db/masterSchema';
import { importContacts, Query, wouldLoop } from '../importer';
import { arrangeContacts, compileFilter, FilterError, Group, listFields, searchContacts } from '../filters';
import { isSensitiveColumn, parseRow } from '../rows';
import { listCompanies, setParent } from '../groups';

const ORG = '11111111-1111-1111-1111-111111111111';
const OTHER = '22222222-2222-2222-2222-222222222222';

jest.setTimeout(60_000);

let pg: PGlite;
const query: Query = (sql, params) => pg.query(sql, params as any[]) as Promise<{ rows: any[] }>;
const all = (...rules: Group['rules']): Group => ({ op: 'and', rules });
const names = async (filter?: Group, org = ORG) => (await searchContacts(query, org, filter)).rows.map((r) => r.full_name).sort();

const FILE: Record<string, string>[] = [
    { Name: 'Asha Rao', Email: 'Asha@TataSteel.example', Company: 'Tata Steel', Group: 'Tata', Department: 'Procurement', City: 'Pune', 'Annual Budget': '500', 'Aadhaar No': '1234' },
    { Name: 'Bharat Shah', Email: 'bharat@tatamotors.example', Company: 'Tata Motors', Group: 'Tata', Department: 'IT', City: 'Mumbai', 'Annual Budget': 'unknown' },
    { Name: 'Chitra Iyer', Email: 'chitra@acme.example', Company: 'Acme', Department: 'Procurement', City: 'Pune', 'Annual Budget': '90' },
    { Name: 'test', Email: 'x@acme.example' },
    { Name: 'No Contact', Company: 'Acme' },
    { Name: 'Shared Box', Email: 'info@acme.example', Company: 'Acme' },
];

beforeAll(async () => {
    pg = new PGlite();
    await pg.exec(`CREATE TABLE tenants (id UUID PRIMARY KEY); INSERT INTO tenants VALUES ('${ORG}'), ('${OTHER}');`);
    await pg.exec('BEGIN');
    await createMasterSchema((sql) => pg.exec(sql));
    await createMasterSchema((sql) => pg.exec(sql)); // running it again must be harmless
    await pg.exec('COMMIT');
});
afterAll(async () => { await pg.close(); });

describe('upload', () => {
    it('refuses tax ID columns but keeps ordinary tax fields', () => {
        const ids = ['tax_id', 'Tax ID', 'TaxID', 'Tax No.', 'Tax Number', 'Tax Identification Number', 'Taxpayer ID', 'TIN', 'TIN No'];
        expect(ids.filter((h) => !isSensitiveColumn(h))).toEqual([]);
        const ordinary = ['Tax Notes', 'Tax Amount', 'GSTIN', 'Marketing', 'Rating'];
        expect(ordinary.filter(isSensitiveColumn)).toEqual([]);
    });

    it.each([
        ['email', ['Email ID', 'E-mail ID', 'EmailID', 'E-Mail', 'Mail ID', 'Official Email', 'Official Email ID', 'Work Email ID']],
        ['phone', ['Mobile No.', 'Mobile Number', 'Phone No', 'Contact No']],
        ['linkedin_url', ['LinkedIn Profile URL', 'LinkedIn ID', 'Linked In']],
    ])('recognises common headers for %s', (field, headers) => {
        const value = field === 'email' ? 'asha@acme.example' : field === 'phone' ? '9820011223' : 'https://linkedin.com/in/asha';
        const missed = headers.filter((header) => {
            const result = parseRow({ Name: 'Asha', Email: field === 'email' ? '' : 'a@acme.example', [header]: value });
            return !('contact' in result) || !result.contact[field as 'email' | 'phone' | 'linkedin_url'];
        });
        expect(missed).toEqual([]);
    });

    it.each(['asha-rao', '123456789'])('keeps a bare LinkedIn ID (%s) as an extra column', (id) => {
        const result = parseRow({ Name: 'Asha', Email: 'asha@acme.example', 'LinkedIn ID': id });
        expect(result).toMatchObject({ contact: { linkedin_url: null, custom: { linkedin_id: id } } });
    });

    it.each([
        ['email', 'Official Email', 'N.A.', 'Email', 'asha@acme.example', 'asha@acme.example'],
        ['phone', 'Contact No', 'ext 4', 'Phone', '9820011223', '9820011223'],
        ['linkedin_url', 'Linked In', 'yes', 'LinkedIn', 'https://linkedin.com/in/asha', 'https://www.linkedin.com/in/asha'],
    ])('uses the usable column for %s when an earlier one is not', (field, first, bad, second, good, stored) => {
        const result = parseRow({ Name: 'Asha', ...(field !== 'email' && { Email: 'a@acme.example' }), [first]: bad, [second]: good });
        expect(result).toMatchObject({ contact: { [field]: stored } });
    });

    it('keeps a second column for the same field as an extra column', () => {
        const result = parseRow({ Name: 'Asha', Email: 'asha@acme.example', 'Official Email': 'a.rao@acme.example' });
        expect(result).toMatchObject({ contact: { email: 'asha@acme.example', custom: { official_email: 'a.rao@acme.example' } } });
    });

    it('cleans, links companies to their group and sets aside bad rows', async () => {
        const report = await importContacts(query, ORG, FILE, 'file.csv');
        expect(report).toMatchObject({
            rows: 6, inserted: 4, rejected: 2, needsReview: 1,
            reasons: { missing_or_placeholder_name: 1, no_email_or_linkedin: 1 },
            skippedColumns: ['aadhaar_no'],
        });
        expect(report.customColumns).toEqual(['annual_budget']);
        const [asha] = (await searchContacts(query, ORG, all({ field: 'email', operator: 'eq', value: 'asha@tatasteel.example' }))).rows;
        expect(asha).toMatchObject({ company: 'Tata Steel', group: 'Tata', custom: { annual_budget: '500' } });
        const stored = await query("SELECT raw_payload::text AS raw FROM quarantine_employees UNION ALL SELECT custom_attributes::text FROM master_employees");
        expect(stored.rows.map((r) => r.raw).join()).not.toContain('1234');
    });

    it('uploading the same file again adds nothing', async () => {
        const report = await importContacts(query, ORG, FILE, 'file.csv');
        expect(report).toMatchObject({ inserted: 0, updated: 0, companiesCreated: 0 });
    });

    it('fills a gap but never overwrites a value on record', async () => {
        const report = await importContacts(query, ORG, [
            { Name: 'Asha Rao', Email: 'asha@tatasteel.example', Department: 'Finance', Phone: '+91 98765 43210' },
        ], 'second.csv');
        expect(report.updated).toBe(1);
        const [asha] = (await searchContacts(query, ORG, all({ field: 'full_name', operator: 'contains', value: 'asha' }))).rows;
        expect(asha).toMatchObject({ department: 'Procurement', phone: '+91 98765 43210' });
    });

    it('sends a row that points at two different people to review', async () => {
        await importContacts(query, ORG, [{ Name: 'Dev', LinkedIn: 'https://linkedin.com/in/dev', Company: 'Acme' }], 'a.csv');
        const report = await importContacts(query, ORG, [
            { Name: 'Mixed', Email: 'chitra@acme.example', LinkedIn: 'https://linkedin.com/in/dev' },
        ], 'b.csv');
        expect(report).toMatchObject({ inserted: 0, updated: 0, reasons: { conflicting_identity: 1 } });
    });

    it('does not treat a column named like an object method as a known field', () => {
        const result = parseRow({ Name: 'Eve', Email: 'eve@acme.example', constructor: 'x' });
        expect('contact' in result && result.contact.custom).toEqual({ constructor: 'x' });
    });
});

describe('filters', () => {
    it('combines rules, custom columns and numbers', async () => {
        expect(await names(all({ field: 'department', operator: 'eq', value: 'procurement' }, { field: 'location', operator: 'eq', value: 'pune' })))
            .toEqual(['Asha Rao', 'Chitra Iyer']);
        // "unknown" is not a number: it does not match and does not break the query.
        expect(await names(all({ field: 'custom:annual_budget', operator: 'gte', value: 100 }))).toEqual(['Asha Rao']);
        expect(await names({ op: 'or', rules: [{ field: 'group', operator: 'eq', value: 'tata' }, { field: 'full_name', operator: 'eq', value: 'chitra iyer' }] }))
            .toEqual(['Asha Rao', 'Bharat Shah', 'Chitra Iyer']);
    });

    it('arranges the matches by any field', async () => {
        expect(await arrangeContacts(query, ORG, undefined, 'group')).toEqual([
            { key: 'Acme', count: 3 }, { key: 'Tata', count: 2 },
        ]);
    });

    it('lists uploaded columns as filter fields', async () => {
        expect((await listFields(query, ORG)).map((f) => f.key)).toContain('custom:annual_budget');
    });

    it('treats % in a search value as text', async () => {
        expect(await names(all({ field: 'full_name', operator: 'contains', value: '%' }))).toEqual([]);
    });

    it('never puts a field name into the SQL, and refuses unknown ones', () => {
        const params: unknown[] = [];
        const sql = compileFilter(all({ field: "custom:x'); DROP TABLE companies;--", operator: 'eq', value: 'y' }), params);
        expect(sql).not.toContain('DROP');
        for (const field of ['e.email) OR (1=1', 'toString', '__proto__']) {
            expect(() => compileFilter(all({ field, operator: 'eq', value: 'y' }), [])).toThrow(FilterError);
        }
    });

    it('shows another tenant nothing', async () => {
        expect(await names(undefined, OTHER)).toEqual([]);
    });
});

describe('group links', () => {
    it('counts contacts per company and department', async () => {
        const companies = await listCompanies(query, ORG);
        const byName = new Map(companies.map((c) => [c.name, c]));
        expect(byName.get('Tata Steel')).toMatchObject({ parentId: byName.get('Tata')!.id, contacts: 1, departments: { Procurement: 1 } });
        expect(byName.get('Tata')).toMatchObject({ parentId: null, contacts: 0 });
        expect(await listCompanies(query, OTHER)).toEqual([]);
    });

    it('lets a person correct a parent, but never into a loop or across tenants', async () => {
        const byName = new Map((await listCompanies(query, ORG)).map((c) => [c.name, c.id]));
        const [tata, steel, acme] = ['Tata', 'Tata Steel', 'Acme'].map((n) => byName.get(n)!);
        expect(await setParent(query, ORG, tata, steel)).toBe('loop');
        expect(await setParent(query, ORG, acme, acme)).toBe('loop');
        expect(await setParent(query, OTHER, acme, null)).toBe('not_found');
        expect(await setParent(query, ORG, acme, tata)).toBeNull();
        expect(await names(all({ field: 'group', operator: 'eq', value: 'tata' }))).toContain('Chitra Iyer');
    });

    it('detects a loop', () => {
        const parents = new Map([['b', 'a'], ['c', 'b'], ['a', null]]);
        expect(wouldLoop(parents, 'a', 'c')).toBe(true);
        expect(wouldLoop(parents, 'c', 'a')).toBe(false);
    });
});
