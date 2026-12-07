// The same schema routine is used by initDb and the isolated RLS tests.
type SqlExecutor = (sql: string) => Promise<unknown>;

const statements = [
    `CREATE TABLE IF NOT EXISTS companies (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        organization_id UUID NOT NULL REFERENCES tenants(id),
        domain TEXT NOT NULL,
        company_name TEXT NOT NULL,
        industry TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        UNIQUE (organization_id, id),
        UNIQUE (organization_id, domain),
        CHECK (domain = lower(domain) AND domain <> '')
    )`,
    `CREATE TABLE IF NOT EXISTS import_batches (
        batch_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        organization_id UUID NOT NULL REFERENCES tenants(id),
        status TEXT NOT NULL,
        row_count INTEGER NOT NULL DEFAULT 0 CHECK (row_count >= 0),
        rejected_count INTEGER NOT NULL DEFAULT 0 CHECK (rejected_count >= 0),
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        UNIQUE (organization_id, batch_id)
    )`,
    `CREATE TABLE IF NOT EXISTS master_employees (
        id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        organization_id UUID NOT NULL REFERENCES tenants(id),
        company_id UUID,
        full_name TEXT NOT NULL,
        email TEXT,
        phone TEXT,
        linkedin_url TEXT,
        department TEXT,
        seniority TEXT,
        normalized_location TEXT,
        custom_attributes JSONB NOT NULL DEFAULT '{}'::jsonb,
        segment_tags TEXT[] NOT NULL DEFAULT '{}',
        email_status TEXT NOT NULL DEFAULT 'unverified' CHECK (email_status IN ('unverified', 'safe', 'risky', 'invalid', 'unknown')),
        correctness_score NUMERIC(4,3) CHECK (correctness_score BETWEEN 0 AND 1),
        decision_confidence NUMERIC(4,3) CHECK (decision_confidence BETWEEN 0 AND 1),
        review_status TEXT NOT NULL DEFAULT 'needs_review' CHECK (review_status IN ('auto_approved', 'needs_review', 'rejected')),
        source_system TEXT,
        batch_id UUID,
        verification_method TEXT,
        score_version TEXT,
        last_verified_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        UNIQUE (organization_id, id),
        FOREIGN KEY (organization_id, company_id) REFERENCES companies (organization_id, id),
        FOREIGN KEY (organization_id, batch_id) REFERENCES import_batches (organization_id, batch_id),
        CHECK (email IS NOT NULL OR linkedin_url IS NOT NULL),
        CHECK (email IS NULL OR (email = lower(email) AND email <> '')),
        CHECK (linkedin_url IS NULL OR (linkedin_url = lower(trim(trailing '/' from linkedin_url)) AND linkedin_url <> '')),
        CHECK (jsonb_typeof(custom_attributes) = 'object')
    )`,
    `CREATE TABLE IF NOT EXISTS quarantine_employees (
        id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        organization_id UUID NOT NULL REFERENCES tenants(id),
        batch_id UUID NOT NULL,
        raw_payload JSONB NOT NULL,
        rejection_reason TEXT NOT NULL,
        match_confidence NUMERIC(4,3) CHECK (match_confidence BETWEEN 0 AND 1),
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        FOREIGN KEY (organization_id, batch_id) REFERENCES import_batches (organization_id, batch_id)
    )`,
    `CREATE TABLE IF NOT EXISTS company_aliases (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        organization_id UUID NOT NULL REFERENCES tenants(id),
        company_id UUID NOT NULL,
        alias TEXT NOT NULL,
        relation TEXT NOT NULL CHECK (relation IN ('alias', 'subsidiary')),
        approved_by TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        UNIQUE (organization_id, alias),
        FOREIGN KEY (organization_id, company_id) REFERENCES companies (organization_id, id),
        CHECK (alias = lower(alias) AND alias <> '')
    )`,
    `CREATE TABLE IF NOT EXISTS employment_history (
        id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        organization_id UUID NOT NULL REFERENCES tenants(id),
        employee_id BIGINT NOT NULL,
        previous_company TEXT,
        new_company TEXT NOT NULL,
        match_confidence NUMERIC(4,3) CHECK (match_confidence BETWEEN 0 AND 1),
        detected_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        FOREIGN KEY (organization_id, employee_id) REFERENCES master_employees (organization_id, id)
    )`,
    `CREATE TABLE IF NOT EXISTS filter_definitions (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        organization_id UUID NOT NULL REFERENCES tenants(id),
        filter_key TEXT NOT NULL,
        label TEXT NOT NULL,
        field_type TEXT NOT NULL CHECK (field_type IN ('column', 'jsonb', 'tag', 'quality')),
        data_type TEXT NOT NULL CHECK (data_type IN ('text', 'fuzzy_text', 'enum', 'number_range', 'date_range', 'boolean')),
        target_path TEXT NOT NULL,
        aliases JSONB NOT NULL DEFAULT '[]'::jsonb,
        is_active BOOLEAN NOT NULL DEFAULT true,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        UNIQUE (organization_id, filter_key)
    )`,
    `CREATE TABLE IF NOT EXISTS saved_filter_views (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        organization_id UUID NOT NULL REFERENCES tenants(id),
        name TEXT NOT NULL,
        filter_payload JSONB NOT NULL,
        created_by TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`,
    // A company named in a file (often a parent) may have no website.
    `ALTER TABLE companies ALTER COLUMN domain DROP NOT NULL`,
    `ALTER TABLE companies ADD COLUMN IF NOT EXISTS parent_company_id UUID`,
    `ALTER TABLE companies DROP CONSTRAINT IF EXISTS companies_parent_fk`,
    `ALTER TABLE companies ADD CONSTRAINT companies_parent_fk
        FOREIGN KEY (organization_id, parent_company_id) REFERENCES companies (organization_id, id)`,
    `CREATE INDEX IF NOT EXISTS idx_companies_parent ON companies (organization_id, parent_company_id)`,
    `CREATE TABLE IF NOT EXISTS news_keywords (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        organization_id UUID NOT NULL REFERENCES tenants(id),
        keyword TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_news_keywords_org ON news_keywords (organization_id, lower(keyword))`,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_master_employees_email ON master_employees (organization_id, email) WHERE email IS NOT NULL`,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_master_employees_linkedin ON master_employees (organization_id, linkedin_url) WHERE linkedin_url IS NOT NULL`,
    `CREATE INDEX IF NOT EXISTS idx_master_employees_company ON master_employees (organization_id, company_id)`,
    `CREATE INDEX IF NOT EXISTS idx_master_employees_email_status ON master_employees (organization_id, email_status)`,
    `CREATE INDEX IF NOT EXISTS idx_master_employees_review_status ON master_employees (organization_id, review_status)`,
    `CREATE INDEX IF NOT EXISTS idx_master_employees_batch ON master_employees (organization_id, batch_id)`,
    `CREATE INDEX IF NOT EXISTS idx_quarantine_employees_batch ON quarantine_employees (organization_id, batch_id)`,
    `CREATE INDEX IF NOT EXISTS idx_company_aliases_company ON company_aliases (organization_id, company_id)`,
    `CREATE INDEX IF NOT EXISTS idx_employment_history_employee ON employment_history (organization_id, employee_id)`,
    `CREATE INDEX IF NOT EXISTS idx_master_employees_attributes ON master_employees USING gin (custom_attributes jsonb_path_ops)`,
];

export async function createMasterSchema(execute: SqlExecutor): Promise<void> {
    for (const sql of statements) await execute(sql);

    // PGlite does not bundle pg_trgm. A savepoint keeps the enclosing initDb transaction usable.
    await execute('SAVEPOINT master_schema_trgm');
    let hasTrgm = false;
    try {
        await execute('CREATE EXTENSION IF NOT EXISTS pg_trgm');
        hasTrgm = true;
        await execute('RELEASE SAVEPOINT master_schema_trgm');
    } catch (error) {
        await execute('ROLLBACK TO SAVEPOINT master_schema_trgm');
        await execute('RELEASE SAVEPOINT master_schema_trgm');
        console.warn('[Database] pg_trgm extension unavailable:', error instanceof Error ? error.message : String(error));
    }
    if (hasTrgm) {
        await execute('CREATE INDEX IF NOT EXISTS idx_master_employees_name_trgm ON master_employees USING gin (full_name gin_trgm_ops)');
        await execute('CREATE INDEX IF NOT EXISTS idx_companies_name_trgm ON companies USING gin (company_name gin_trgm_ops)');
    }
}
