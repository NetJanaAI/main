// Writes parsed rows into the tenant's contact tables. Set-based: a few statements however many rows.
import { randomUUID } from 'crypto';
import { Contact, MAX_ROWS, SCORE_VERSION, isSensitiveColumn, normaliseKey, parseRow } from './rows';

export type Query = (sql: string, params?: unknown[]) => Promise<{ rows: any[] }>;

export interface ImportReport {
    batchId: string;
    rows: number;
    inserted: number;
    updated: number;
    unchanged: number;
    rejected: number;
    needsReview: number;
    companiesCreated: number;
    reasons: Record<string, number>;
    customColumns: string[];
    skippedColumns: string[];
}

interface Company { id: string; name: string; domain: string | null; parent: string | null; industry: string | null; isNew: boolean; changed: boolean }
type Person = Record<string, any> & { isNew: boolean; changed: boolean };

/** True when making `parent` the parent of `child` would form a loop. */
export function wouldLoop(parentOf: Map<string, string | null>, child: string, parent: string): boolean {
    const seen = new Set<string>();
    for (let at: string | null | undefined = parent; at; at = parentOf.get(at)) {
        if (at === child || seen.has(at)) return true;
        seen.add(at);
    }
    return false;
}

const words = (name: string) => name.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().split(/[^\p{L}\p{M}\p{N}]+/u).filter(Boolean);

/** Company names are the same when only case, punctuation or the legal form differs. */
const companyKey = (name: string) => words(name).join(' ').replace(/( (pvt|private|ltd|limited|llp|llc|inc|corp|corporation|plc|gmbh))+$/, '');

/** Tolerates word order, initials and a missing middle or last name: "RAO, A." is "Asha Rao". */
export function samePersonName(a: string, b: string): boolean {
    const [short, long] = [words(a), words(b)].map((w) => w.filter((t) => !/^(mr|mrs|ms|dr|shri|smt)$/.test(t))).sort((x, y) => x.length - y.length);
    return short.every((s) => long.some((l) => s === l || ((s.length === 1 || l.length === 1) && s[0] === l[0])));
}

export async function importContacts(
    query: Query,
    orgId: string,
    records: Record<string, string>[],
    sourceName: string,
): Promise<ImportReport> {
    if (records.length > MAX_ROWS) throw new Error(`A file may hold at most ${MAX_ROWS} rows.`);

    const batchId = randomUUID();
    const reasons: Record<string, number> = {};
    const quarantine: { raw: Record<string, string>; reason: string }[] = [];
    const contacts: { contact: Contact; raw: Record<string, string> }[] = [];
    const reject = (raw: Record<string, string>, reason: string) => {
        reasons[reason] = (reasons[reason] ?? 0) + 1;
        quarantine.push({ raw: Object.fromEntries(Object.entries(raw).filter(([k]) => !isSensitiveColumn(k))), reason });
    };
    for (const raw of records) {
        const result = parseRow(raw);
        if ('contact' in result) contacts.push({ contact: result.contact, raw });
        else reject(raw, result.reason);
    }

    await query(
        `INSERT INTO import_batches (batch_id, organization_id, status, row_count) VALUES ($1, $2, 'processing', $3)`,
        [batchId, orgId, records.length],
    );

    // ---- companies: match on domain (unless the names disagree), then approved alias, then name ----
    const existingCompanies = await query(
        'SELECT id, company_name, domain, parent_company_id, industry FROM companies WHERE organization_id = $1',
        [orgId],
    );
    const aliases = await query('SELECT alias, company_id FROM company_aliases WHERE organization_id = $1', [orgId]);
    const byId = new Map<string, Company>();
    const byDomain = new Map<string, Company>();
    const byName = new Map<string, Company>();
    const index = (c: Company) => {
        byId.set(c.id, c);
        if (c.domain) byDomain.set(c.domain, c);
        if (!byName.has(c.name.toLowerCase())) byName.set(c.name.toLowerCase(), c);
    };
    for (const r of existingCompanies.rows) {
        index({ id: r.id, name: r.company_name, domain: r.domain, parent: r.parent_company_id, industry: r.industry, isNew: false, changed: false });
    }
    for (const a of aliases.rows) {
        const company = byId.get(a.company_id);
        if (company) byName.set(a.alias, company);
    }

    const findOrCreate = (name: string, domain: string | null, industry: string | null, domainFromEmail = false): Company => {
        const named = byName.get(name.toLowerCase());
        const holder = domain ? byDomain.get(domain) : undefined;
        let company = holder ?? named;
        if (holder && holder !== named && name !== domain) {
            // A company known only from email addresses is called after its domain until a row names it.
            const unnamed = holder.name === domain;
            if (unnamed && !named) {
                holder.name = name;
                holder.changed = true;
                byName.set(name.toLowerCase(), holder);
            } else if (unnamed || (domainFromEmail && companyKey(name) !== companyKey(holder.name))) {
                // Sister companies often share an email domain, so there the name in the file decides.
                company = named;
                domain = null;
            }
        }
        // Same name but a different website is a different company.
        if (company && domain && company.domain && company.domain !== domain) company = undefined;
        if (!company) {
            company = { id: randomUUID(), name, domain, parent: null, industry, isNew: true, changed: false };
            index(company);
            return company;
        }
        if (domain && !company.domain) { company.domain = domain; company.changed = true; byDomain.set(domain, company); }
        if (industry && !company.industry) { company.industry = industry; company.changed = true; }
        return company;
    };

    // Companies with a website first, so a parent named in another row joins them instead of duplicating.
    const companyOf = new Map<Contact, Company>();
    for (const { contact } of contacts) {
        if (contact.company_name) companyOf.set(contact, findOrCreate(contact.company_name, contact.company_domain, contact.industry, contact.domain_from_email));
    }
    for (const { contact } of contacts) {
        const company = companyOf.get(contact);
        if (!company || !contact.parent_company) continue;
        const parent = findOrCreate(contact.parent_company, null, null);
        const parentOf = new Map([...byId.values()].map((c) => [c.id, c.parent]));
        // A parent already on record wins: it may have been corrected by hand.
        if (!company.parent && !wouldLoop(parentOf, company.id, parent.id)) {
            company.parent = parent.id;
            company.changed = true;
        }
    }

    // ---- contacts: identity is the email or the LinkedIn URL, exact match only ----
    const found = await query(
        `SELECT id::text AS id, full_name, email, linkedin_url, phone, department, seniority, normalized_location, company_id, custom_attributes, segment_tags
         FROM master_employees
         WHERE organization_id = $1 AND (email = ANY($2::text[]) OR linkedin_url = ANY($3::text[]))`,
        [orgId, contacts.map((c) => c.contact.email).filter(Boolean), contacts.map((c) => c.contact.linkedin_url).filter(Boolean)],
    );

    const byEmail = new Map<string, Person>();
    const byLink = new Map<string, Person>();
    const people: Person[] = [];
    const remember = (p: Person) => {
        if (p.email) byEmail.set(p.email, p);
        if (p.linkedin_url) byLink.set(p.linkedin_url, p);
    };
    for (const r of found.rows) {
        const person: Person = { ...r, isNew: false, changed: false };
        people.push(person);
        remember(person);
    }

    let needsReview = 0;
    let unchanged = 0;
    for (const { contact, raw } of contacts) {
        const a = contact.email ? byEmail.get(contact.email) : undefined;
        const b = contact.linkedin_url ? byLink.get(contact.linkedin_url) : undefined;
        const match = a ?? b;
        const conflict = (a && b && a !== b)
            || (match && contact.email && match.email && match.email !== contact.email)
            || (match && contact.linkedin_url && match.linkedin_url && match.linkedin_url !== contact.linkedin_url);
        if (conflict) { reject(raw, 'conflicting_identity'); continue; }
        // A shared mailbox: without a matching LinkedIn profile, another name is another person.
        if (a && !b && !samePersonName(a.full_name, contact.full_name)) { reject(raw, 'same_email_different_name'); continue; }

        const incoming: Record<string, any> = {
            email: contact.email, linkedin_url: contact.linkedin_url, phone: contact.phone,
            department: contact.department, seniority: contact.seniority,
            normalized_location: contact.location, company_id: companyOf.get(contact)?.id ?? null,
        };

        if (!match) {
            const person: Person = {
                ...incoming, isNew: true, changed: false,
                full_name: contact.full_name, custom_attributes: { ...contact.custom }, segment_tags: [...contact.tags],
                review_status: contact.review_status, correctness_score: contact.correctness_score,
            };
            if (contact.review_status === 'needs_review') needsReview++;
            people.push(person);
            remember(person);
            continue;
        }

        // A doubtful row never changes a record we already hold.
        if (contact.review_status === 'needs_review') { reject(raw, 'doubtful_update'); continue; }

        // Fill gaps only. Nothing on record is overwritten.
        let changed = false;
        for (const [field, value] of Object.entries(incoming)) {
            if (value && !match[field]) { match[field] = value; changed = true; }
        }
        for (const [key, value] of Object.entries(contact.custom)) {
            if (!Object.prototype.hasOwnProperty.call(match.custom_attributes, key)) { match.custom_attributes[key] = value; changed = true; }
        }
        for (const tag of contact.tags) {
            if (!match.segment_tags.includes(tag)) { match.segment_tags.push(tag); changed = true; }
        }
        if (changed) { match.changed = true; remember(match); } else unchanged++;
    }

    // ---- new companies are saved only when a contact, or a company below them, belongs to them ----
    const used = new Set<string>();
    const use = (id: string | null) => {
        for (let c = id ? byId.get(id) : undefined; c && !used.has(c.id); c = c.parent ? byId.get(c.parent) : undefined) used.add(c.id);
    };
    for (const p of people) use(p.company_id);
    for (const c of byId.values()) if (!c.isNew) use(c.id);

    const toCompanyRow = (c: Company) => ({ id: c.id, company_name: c.name, domain: c.domain, parent_company_id: c.parent, industry: c.industry });
    const newCompanies = [...byId.values()].filter((c) => c.isNew && used.has(c.id));
    if (newCompanies.length) {
        await query(
            `INSERT INTO companies (id, organization_id, company_name, domain, industry)
             SELECT id, $1, company_name, domain, industry
             FROM jsonb_to_recordset($2::jsonb) AS x(id uuid, company_name text, domain text, industry text)`,
            [orgId, JSON.stringify(newCompanies.map(toCompanyRow))],
        );
    }
    // Parents are set here, once every company exists.
    const touched = [...newCompanies.filter((c) => c.parent), ...[...byId.values()].filter((c) => !c.isNew && c.changed)];
    if (touched.length) {
        await query(
            `UPDATE companies c SET company_name = x.company_name, domain = x.domain, industry = x.industry, parent_company_id = x.parent_company_id, updated_at = now()
             FROM jsonb_to_recordset($2::jsonb) AS x(id uuid, company_name text, domain text, industry text, parent_company_id uuid)
             WHERE c.organization_id = $1 AND c.id = x.id`,
            [orgId, JSON.stringify(touched.map(toCompanyRow))],
        );
    }

    const inserts = people.filter((p) => p.isNew);
    const updates = people.filter((p) => !p.isNew && p.changed);
    const columns = `email text, linkedin_url text, phone text, department text, seniority text, normalized_location text,
        company_id uuid, custom_attributes jsonb, segment_tags jsonb`;
    const tagArray = 'ARRAY(SELECT jsonb_array_elements_text(x.segment_tags))';
    if (inserts.length) {
        await query(
            `INSERT INTO master_employees (organization_id, full_name, email, linkedin_url, phone, department, seniority,
                normalized_location, company_id, custom_attributes, segment_tags, review_status, correctness_score,
                score_version, source_system, batch_id)
             SELECT $1, x.full_name, x.email, x.linkedin_url, x.phone, x.department, x.seniority, x.normalized_location,
                x.company_id, x.custom_attributes, ${tagArray}, x.review_status, x.correctness_score, $3, $4, $5
             FROM jsonb_to_recordset($2::jsonb) AS x(full_name text, review_status text, correctness_score numeric, ${columns})`,
            [orgId, JSON.stringify(inserts), SCORE_VERSION, sourceName.slice(0, 120), batchId],
        );
    }
    if (updates.length) {
        await query(
            `UPDATE master_employees e SET email = x.email, linkedin_url = x.linkedin_url, phone = x.phone,
                department = x.department, seniority = x.seniority, normalized_location = x.normalized_location,
                company_id = x.company_id, custom_attributes = x.custom_attributes, segment_tags = ${tagArray}, updated_at = now()
             FROM jsonb_to_recordset($2::jsonb) AS x(id bigint, ${columns})
             WHERE e.organization_id = $1 AND e.id = x.id`,
            [orgId, JSON.stringify(updates)],
        );
    }
    if (quarantine.length) {
        await query(
            `INSERT INTO quarantine_employees (organization_id, batch_id, raw_payload, rejection_reason)
             SELECT $1, $2, x.raw, x.reason FROM jsonb_to_recordset($3::jsonb) AS x(raw jsonb, reason text)`,
            [orgId, batchId, JSON.stringify(quarantine)],
        );
    }
    await query(
        `UPDATE import_batches SET status = 'completed', rejected_count = $3 WHERE organization_id = $1 AND batch_id = $2`,
        [orgId, batchId, quarantine.length],
    );

    return {
        batchId,
        rows: records.length,
        inserted: inserts.length,
        updated: updates.length,
        unchanged,
        rejected: quarantine.length,
        needsReview,
        companiesCreated: newCompanies.length,
        reasons,
        customColumns: [...new Set(contacts.flatMap((c) => Object.keys(c.contact.custom)))],
        skippedColumns: Object.keys(records[0] ?? {}).filter(isSensitiveColumn).map(normaliseKey),
    };
}
