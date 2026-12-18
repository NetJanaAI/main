// The one filter compiler. Field names from the request are only ever looked up in FIELDS or sent as
// a bound parameter (custom columns); they are never written into the SQL text.
import type { Query } from './importer';

type Type = 'text' | 'number' | 'boolean';
export const FIELDS: Record<string, { sql: string; type: Type; label: string }> = {
    full_name: { sql: 'e.full_name', type: 'text', label: 'Name' },
    email: { sql: 'e.email', type: 'text', label: 'Email' },
    phone: { sql: 'e.phone', type: 'text', label: 'Phone' },
    linkedin_url: { sql: 'e.linkedin_url', type: 'text', label: 'LinkedIn' },
    department: { sql: 'e.department', type: 'text', label: 'Department' },
    seniority: { sql: 'e.seniority', type: 'text', label: 'Seniority' },
    location: { sql: 'e.normalized_location', type: 'text', label: 'Location' },
    company: { sql: 'c.company_name', type: 'text', label: 'Company' },
    industry: { sql: 'c.industry', type: 'text', label: 'Industry' },
    group: { sql: 'g.group_name', type: 'text', label: 'Group' },
    review_status: { sql: 'e.review_status', type: 'text', label: 'Review status' },
    email_status: { sql: 'e.email_status', type: 'text', label: 'Email status' },
    source: { sql: 'e.source_system', type: 'text', label: 'Source file' },
    tag: { sql: "array_to_string(e.segment_tags, ', ')", type: 'text', label: 'Tags' },
    score: { sql: 'e.correctness_score', type: 'number', label: 'Completeness score' },
    has_email: { sql: '(e.email IS NOT NULL)', type: 'boolean', label: 'Has email' },
    has_phone: { sql: '(e.phone IS NOT NULL)', type: 'boolean', label: 'Has phone' },
    has_linkedin: { sql: '(e.linkedin_url IS NOT NULL)', type: 'boolean', label: 'Has LinkedIn' },
    missing_company: { sql: '(e.company_id IS NULL)', type: 'boolean', label: 'No company' },
};

export const OPERATORS = ['contains', 'eq', 'neq', 'in', 'gte', 'lte', 'exists', 'not_exists'] as const;
export type Operator = typeof OPERATORS[number];
export interface Rule { field: string; operator: Operator; value?: unknown }
export interface Group { op: 'and' | 'or'; rules: Array<Rule | Group> }

const MAX_DEPTH = 3;
const MAX_RULES = 30;
const NUMBER = String.raw`^-?[0-9]+(\.[0-9]+)?$`;

export class FilterError extends Error {}

type Bind = (value: unknown) => string;

function fieldExpression(field: string, bind: Bind): { sql: string; type: Type | 'custom' } {
    // A "Job Title" column is stored as `jobtitle`, so a job title search reads both.
    if (field === 'custom:job_title' || field === 'custom:jobtitle') {
        return { sql: `COALESCE(e.custom_attributes ->> ${bind('job_title')}::text, e.custom_attributes ->> ${bind('jobtitle')}::text)`, type: 'custom' };
    }
    if (field.startsWith('custom:')) return { sql: `(e.custom_attributes ->> ${bind(field.slice(7))}::text)`, type: 'custom' };
    if (Object.prototype.hasOwnProperty.call(FIELDS, field)) return FIELDS[field];
    throw new FilterError(`Unknown field: ${field}`);
}

function compileRule(rule: Rule, bind: Bind): string {
    const op = rule.operator;
    if (!OPERATORS.includes(op)) throw new FilterError(`Unknown operator: ${op}`);
    const { sql, type } = fieldExpression(String(rule.field), bind);
    if (op === 'exists' || op === 'not_exists') {
        const present = type === 'number' || type === 'boolean' ? `${sql} IS NOT NULL` : `COALESCE(${sql}, '') <> ''`;
        return op === 'exists' ? present : `NOT (${present})`;
    }
    if (type === 'boolean') {
        if (op !== 'eq') throw new FilterError(`${rule.field} only supports eq`);
        return `${sql} = ${bind(rule.value === true || rule.value === 'true')}`;
    }
    if (op === 'gte' || op === 'lte') {
        const n = Number(rule.value);
        if (rule.value === '' || rule.value === undefined || !Number.isFinite(n)) throw new FilterError(`${rule.field} needs a number`);
        // A cell that is not a number simply does not match; it must not break the query.
        const numeric = type === 'number' ? sql : `(CASE WHEN ${sql} ~ '${NUMBER}' THEN ${sql}::numeric END)`;
        return `${numeric} ${op === 'gte' ? '>=' : '<='} ${bind(n)}::numeric`;
    }
    if (type === 'number') throw new FilterError(`${rule.field} supports gte, lte, exists and not_exists`);
    const text = `lower(COALESCE(${sql}, ''))`;
    if (op === 'in') {
        const list = (Array.isArray(rule.value) ? rule.value : String(rule.value ?? '').split(','))
            .map((v) => String(v).trim().toLowerCase()).filter(Boolean).slice(0, 200);
        if (!list.length) throw new FilterError(`${rule.field} needs at least one value`);
        return `${text} = ANY(${bind(list)}::text[])`;
    }
    const value = String(rule.value ?? '').trim().toLowerCase();
    if (!value) throw new FilterError(`${rule.field} needs a value`);
    if (op === 'contains') return `${text} LIKE ${bind(`%${value.replace(/[\\%_]/g, '\\$&')}%`)}`;
    // neq includes rows where the value is missing.
    return `${text} ${op === 'eq' ? '=' : '<>'} ${bind(value)}`;
}

export function compileFilter(filter: Group | undefined, params: unknown[]): string {
    let rules = 0;
    const bind: Bind = (v) => `$${params.push(v)}`;
    const walk = (group: Group, depth: number): string => {
        if (depth > MAX_DEPTH) throw new FilterError('Filter is nested too deeply');
        if (!group || (group.op !== 'and' && group.op !== 'or') || !Array.isArray(group.rules)) throw new FilterError('Invalid filter');
        const parts = group.rules.map((node) => {
            if (!node || typeof node !== 'object') throw new FilterError('Invalid filter');
            if ('rules' in node) return walk(node, depth + 1);
            if (++rules > MAX_RULES) throw new FilterError(`At most ${MAX_RULES} rules`);
            return compileRule(node, bind);
        });
        return parts.length ? `(${parts.join(group.op === 'and' ? ' AND ' : ' OR ')})` : 'TRUE';
    };
    return filter ? walk(filter, 1) : 'TRUE';
}

// Each company's group is the company at the top of its parent chain.
const GROUPS_CTE = `
    WITH RECURSIVE g(id, group_name, depth) AS (
        SELECT id, company_name, 0 FROM companies WHERE organization_id = $1 AND parent_company_id IS NULL
        UNION ALL
        SELECT child.id, g.group_name, g.depth + 1 FROM companies child
        JOIN g ON child.parent_company_id = g.id WHERE child.organization_id = $1 AND g.depth < 20
    )
`;
const FROM = `
    FROM master_employees e
    LEFT JOIN companies c ON c.organization_id = e.organization_id AND c.id = e.company_id
    LEFT JOIN g ON g.id = e.company_id
`;

export async function searchContacts(query: Query, orgId: string, filter: Group | undefined, afterId = 0, limit = 100) {
    const params: unknown[] = [orgId];
    const where = compileFilter(filter, params);
    const total = await query(`${GROUPS_CTE} SELECT count(*)::int AS n ${FROM} WHERE e.organization_id = $1 AND ${where}`, params);
    const page = [...params, afterId, Math.min(Math.max(limit, 1), 20_000)];
    const rows = await query(
        `${GROUPS_CTE}
         SELECT e.id::text AS id, e.full_name, e.email, e.phone, e.linkedin_url, e.department, e.seniority,
                e.normalized_location AS location, c.company_name AS company, c.domain, c.industry, g.group_name AS "group",
                e.review_status, e.email_status, e.correctness_score::float AS score, e.source_system AS source,
                e.segment_tags AS tags, e.custom_attributes AS custom
         ${FROM}
         WHERE e.organization_id = $1 AND ${where} AND e.id > $${page.length - 1}
         ORDER BY e.id LIMIT $${page.length}`,
        page,
    );
    return { total: total.rows[0].n as number, rows: rows.rows };
}

export async function arrangeContacts(query: Query, orgId: string, filter: Group | undefined, groupBy: string) {
    const params: unknown[] = [orgId];
    const where = compileFilter(filter, params);
    const { sql } = fieldExpression(groupBy, (v) => `$${params.push(v)}`);
    const result = await query(
        `${GROUPS_CTE} SELECT COALESCE((${sql})::text, '') AS key, count(*)::int AS count ${FROM}
         WHERE e.organization_id = $1 AND ${where} GROUP BY 1 ORDER BY 2 DESC, 1 LIMIT 200`,
        params,
    );
    return result.rows as { key: string; count: number }[];
}

export async function listFields(query: Query, orgId: string) {
    const custom = await query(
        'SELECT DISTINCT jsonb_object_keys(custom_attributes) AS key FROM master_employees WHERE organization_id = $1 ORDER BY 1 LIMIT 200',
        [orgId],
    );
    return [
        ...Object.entries(FIELDS).map(([key, f]) => ({ key, label: f.label, type: f.type })),
        ...custom.rows.map((r) => ({ key: `custom:${r.key}`, label: r.key as string, type: 'text' as const })),
    ];
}
