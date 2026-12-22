// Turns one uploaded CSV row into a clean contact, or says why it cannot be used. No database here.
// The thresholds and lists below are the whole rule set: change them here and bump SCORE_VERSION.
import { departmentFromTitle, seniorityFromTitle } from './titleRules';

export const SCORE_VERSION = 'v3';
export const MAX_ROWS = 20_000;
const MAX_CUSTOM_KEYS = 30;
const MAX_VALUE_LENGTH = 300;

const ROLE_ACCOUNTS = new Set(['info', 'sales', 'admin', 'contact', 'support', 'hr', 'careers', 'accounts', 'noreply', 'no-reply', 'office', 'enquiry', 'marketing']);
const FREE_MAIL = new Set(['gmail.com', 'yahoo.com', 'yahoo.co.in', 'outlook.com', 'hotmail.com', 'live.com', 'icloud.com', 'rediffmail.com', 'proton.me', 'protonmail.com', 'aol.com',
    'ymail.com', 'rocketmail.com', 'yahoo.in', 'yahoo.co.uk', 'googlemail.com', 'outlook.in', 'hotmail.co.uk', 'live.in', 'live.co.uk', 'msn.com', 'me.com', 'mac.com',
    'pm.me', 'gmx.com', 'gmx.net', 'mail.com', 'zohomail.com', 'zohomail.in', 'indiatimes.com', 'rediff.com', 'sify.com']);
const PLACEHOLDER_NAMES = new Set(['test', 'na', 'n/a', 'none', 'null', 'unknown', 'xxx', '-', '.']);
// Columns we refuse to store at all.
const SENSITIVE = /(aadhaa?r|^pan$|pan_?(no|number|card)|passport|^ssn$|social_security|tax_?(id|no|number|identification|identifier)(_|$)|taxpayer|(^|_)tin(_|$)|bank|account_?(no|number)|ifsc|iban|card_?(no|number)|cvv|password|health|medical|blood|religion|caste)/;

const HEADERS = new Map<string, string>(Object.entries({
    name: 'full_name', full_name: 'full_name', contact_name: 'full_name', employee_name: 'full_name',
    first_name: 'first_name', last_name: 'last_name',
    email: 'email', email_address: 'email', work_email: 'email', email_id: 'email', e_mail: 'email', e_mail_id: 'email', emailid: 'email',
    mail_id: 'email', official_email: 'email', official_email_id: 'email', work_email_id: 'email',
    phone: 'phone', mobile: 'phone', phone_number: 'phone', contact_number: 'phone', mobile_no: 'phone', mobile_number: 'phone', phone_no: 'phone', contact_no: 'phone',
    linkedin: 'linkedin_url', linkedin_url: 'linkedin_url', linkedin_profile: 'linkedin_url', linkedin_profile_url: 'linkedin_url', linkedin_id: 'linkedin_url', linked_in: 'linkedin_url',
    department: 'department', dept: 'department', function: 'department',
    seniority: 'seniority', level: 'seniority',
    location: 'location', city: 'location',
    company: 'company_name', company_name: 'company_name', organisation: 'company_name', organization: 'company_name', employer: 'company_name',
    domain: 'company_domain', company_domain: 'company_domain', website: 'company_domain',
    industry: 'industry', sector: 'industry',
    parent_company: 'parent_company', parent: 'parent_company', group: 'parent_company', group_company: 'parent_company', group_name: 'parent_company',
    tags: 'tags', segment: 'tags',
}));

// Job titles arrive under several headers; keep them under one custom field so a search finds them all.
const CUSTOM_ALIASES = new Map([['title', 'job_title'], ['designation', 'job_title'], ['position', 'job_title'], ['jobtitle', 'job_title']]);

export interface Contact {
    full_name: string;
    email: string | null;
    phone: string | null;
    linkedin_url: string | null;
    department: string | null;
    seniority: string | null;
    location: string | null;
    company_name: string | null;
    company_domain: string | null;
    /** True when company_domain was read from the email address, not given in the file. */
    domain_from_email: boolean;
    industry: string | null;
    parent_company: string | null;
    tags: string[];
    custom: Record<string, string>;
    review_status: 'auto_approved' | 'needs_review';
    correctness_score: number;
}

export type RowResult = { contact: Contact } | { reason: string };

export function normaliseKey(header: string): string {
    return header.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 60);
}

export function isSensitiveColumn(header: string): boolean {
    return SENSITIVE.test(normaliseKey(header));
}

export function normaliseDomain(value: string): string | null {
    const host = value.trim().toLowerCase().replace(/^[a-z]+:\/\//, '').replace(/^www\./, '').split(/[/?#:]/)[0];
    return /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host) ? host : null;
}

function normaliseLinkedin(value: string): string | null {
    const match = /linkedin\.com\/(in|pub)\/([^/?#\s]+)/i.exec(value);
    return match ? `https://www.linkedin.com/${match[1].toLowerCase()}/${match[2].toLowerCase()}` : null;
}

// A field with a value outside these gets the whole row rejected.
const USABLE: Record<string, (value: string) => boolean> = {
    email: (value) => /^[^\s@,;]+@[^\s@,;]+\.[a-z]{2,}$/.test(value.toLowerCase()),
    linkedin_url: (value) => normaliseLinkedin(value) !== null,
    phone: (value) => { const length = value.replace(/\D/g, '').length; return length >= 7 && length <= 15; },
};

function isUnusable([header, cell]: [string, string]): boolean {
    const value = String(cell ?? '').trim();
    return USABLE[HEADERS.get(normaliseKey(header)) ?? '']?.(value) === false;
}

export function parseRow(raw: Record<string, string>): RowResult {
    const known: Record<string, string> = {};
    const custom: Record<string, string> = {};
    // Unusable values go last, so that of two columns for one field the usable one wins.
    const cells = Object.entries(raw).sort((a, b) => Number(isUnusable(a)) - Number(isUnusable(b)));
    for (const [header, cell] of cells) {
        const value = String(cell ?? '').trim();
        const key = normaliseKey(header);
        if (!key || !value || isSensitiveColumn(header)) continue;
        // A "LinkedIn ID" is often a handle or number: only a profile URL counts, or the whole row would be rejected.
        const field = key === 'linkedin_id' && !normaliseLinkedin(value) ? undefined : HEADERS.get(key);
        // A second column for the same field is kept as an extra column, not thrown away.
        if (field && known[field] === undefined) known[field] = value.slice(0, MAX_VALUE_LENGTH);
        else if (Object.keys(custom).length < MAX_CUSTOM_KEYS) {
            const name = CUSTOM_ALIASES.get(key) ?? key;
            if (!Object.prototype.hasOwnProperty.call(custom, name)) custom[name] = value.slice(0, MAX_VALUE_LENGTH);
        }
    }

    const name = known.full_name || [known.first_name, known.last_name].filter(Boolean).join(' ');
    if (!name || PLACEHOLDER_NAMES.has(name.toLowerCase())) return { reason: 'missing_or_placeholder_name' };

    const email = known.email?.toLowerCase() ?? null;
    if (email && !USABLE.email(email)) return { reason: 'malformed_email' };
    const linkedin = known.linkedin_url ? normaliseLinkedin(known.linkedin_url) : null;
    if (known.linkedin_url && !linkedin) return { reason: 'broken_linkedin_url' };
    if (!email && !linkedin) return { reason: 'no_email_or_linkedin' };
    if (known.phone !== undefined && !USABLE.phone(known.phone)) return { reason: 'invalid_phone' };

    const [mailbox, mailDomain] = email ? email.split('@') : ['', ''];
    const website = known.company_domain ? normaliseDomain(known.company_domain) : null;
    const companyDomain = website
        ?? (mailDomain && !FREE_MAIL.has(mailDomain) ? mailDomain : null);
    const companyName = known.company_name ?? companyDomain;

    const filled = [email, known.phone, linkedin, companyName, known.department, known.seniority].filter(Boolean).length;

    return {
        contact: {
            full_name: name,
            email,
            phone: known.phone ?? null,
            linkedin_url: linkedin,
            // The file's own value wins; otherwise the job title is read. The score counts only the file's values.
            department: known.department ?? departmentFromTitle(custom.job_title ?? ''),
            seniority: known.seniority ?? seniorityFromTitle(custom.job_title ?? ''),
            location: known.location ?? null,
            company_name: companyName,
            company_domain: companyDomain,
            domain_from_email: !website,
            industry: known.industry ?? null,
            parent_company: known.parent_company ?? null,
            tags: (known.tags ?? '').split(/[;|,]/).map((t) => t.trim()).filter(Boolean).slice(0, 10),
            custom,
            // A shared mailbox or a person with no company needs a human look.
            review_status: email && !ROLE_ACCOUNTS.has(mailbox) && companyName ? 'auto_approved' : 'needs_review',
            correctness_score: Math.round((filled / 6) * 1000) / 1000,
        },
    };
}
