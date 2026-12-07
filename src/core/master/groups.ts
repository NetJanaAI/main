// The tenant's companies, their parent links and head counts.
import { Query, wouldLoop } from './importer';

export interface CompanyNode {
    id: string;
    name: string;
    domain: string | null;
    industry: string | null;
    parentId: string | null;
    contacts: number;
    departments: Record<string, number>;
}

export async function listCompanies(query: Query, orgId: string): Promise<CompanyNode[]> {
    const companies = await query(
        `SELECT id, company_name AS name, domain, industry, parent_company_id AS "parentId"
         FROM companies WHERE organization_id = $1 ORDER BY lower(company_name) LIMIT 5000`,
        [orgId],
    );
    const counts = await query(
        `SELECT company_id, COALESCE(NULLIF(department, ''), 'Not given') AS department, count(*)::int AS n
         FROM master_employees WHERE organization_id = $1 AND company_id IS NOT NULL GROUP BY 1, 2`,
        [orgId],
    );
    const byCompany = new Map<string, Record<string, number>>();
    for (const row of counts.rows) {
        const departments = byCompany.get(row.company_id) ?? {};
        departments[row.department] = row.n;
        byCompany.set(row.company_id, departments);
    }
    return companies.rows.map((c) => {
        const departments = byCompany.get(c.id) ?? {};
        return { ...c, departments, contacts: Object.values(departments).reduce((a, b) => a + b, 0) };
    });
}

/** Sets or clears a company's parent. Returns why it was refused, or null when done. */
export async function setParent(query: Query, orgId: string, companyId: string, parentId: string | null): Promise<'not_found' | 'loop' | null> {
    const rows = await query('SELECT id, parent_company_id FROM companies WHERE organization_id = $1 FOR UPDATE', [orgId]);
    const parentOf = new Map<string, string | null>(rows.rows.map((r) => [r.id, r.parent_company_id]));
    if (!parentOf.has(companyId) || (parentId && !parentOf.has(parentId))) return 'not_found';
    if (parentId && wouldLoop(parentOf, companyId, parentId)) return 'loop';
    await query(
        'UPDATE companies SET parent_company_id = $3, updated_at = now() WHERE organization_id = $1 AND id = $2',
        [orgId, companyId, parentId],
    );
    return null;
}
