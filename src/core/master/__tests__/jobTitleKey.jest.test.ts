// Files with a "Job Title" column were stored as `jobtitle`; a role search must still find them.
import { compileFilter } from '../filters';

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
