// Files with a "Job Title" column were stored as `jobtitle`; a role search must still find them.
import { compileFilter } from '../filters';
import { parseRow } from '../rows';

test('a job title search also reads the jobtitle column', () => {
    const params: unknown[] = [];
    const sql = compileFilter({ op: 'and', rules: [{ field: 'custom:job_title', operator: 'contains', value: 'head' }] }, params);
    expect(sql).toContain('COALESCE');
    expect(params).toEqual(['job_title', 'jobtitle', '%head%']);
});

test('other custom fields are read as they are', () => {
    const params: unknown[] = [];
    compileFilter({ op: 'and', rules: [{ field: 'custom:branch', operator: 'eq', value: 'West' }] }, params);
    expect(params).toEqual(['branch', 'west']);
});

test('a new upload stores a Jobtitle column as job_title', () => {
    const row = parseRow({ Name: 'Asha Rao', Email: 'asha@example.com', Jobtitle: 'Head of Operations' });
    expect(JSON.stringify(row)).toContain('"job_title":"Head of Operations"');
});

test('a filter on the old jobtitle key still finds newer job_title rows', () => {
    const params: unknown[] = [];
    compileFilter({ op: 'and', rules: [{ field: 'custom:jobtitle', operator: 'contains', value: 'head' }] }, params);
    expect(params).toEqual(['job_title', 'jobtitle', '%head%']);
});
