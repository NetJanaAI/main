import { parse } from 'csv-parse/sync';
import crypto from 'crypto';
import type { PoolClient } from 'pg';
import { query, queryWithOrg, withOrgTransaction } from '../../lib/database';
import { EmployeeContact } from '../entity-resolution/types';
import { TenantRAGStore } from '../rag/TenantRAGStore';

export interface ColumnMapping {
    [csvHeader: string]: string; // csvHeader -> platformField
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface IngestOptions {
    orgId?: string;
    indexVector?: boolean;
    type: 'company' | 'employee' | 'unified';
    mapping?: ColumnMapping;
}

export interface CsvPreviewResult {
    headers: string[];
    sampleRows: Record<string, string>[];
    totalRowsEstimate: number;
    suggestedMapping: Record<string, string>;
    detectedType: 'company' | 'employee' | 'unified';
}

export interface IngestReport {
    /** completed: every row saved. partial: some saved, some failed. failed: nothing was saved. */
    status: 'completed' | 'partial' | 'failed';
    totalRows: number;
    successCount: number;
    errorCount: number;
    updatedCount: number;
    createdCount: number;
    linkedEmployeesCount?: number;
    errors: Array<{ row: number; error: string; data?: any }>;
    durationMs: number;
}

const UNKNOWN_COMPANY = 'Unknown Organisation';

// Field synonyms for auto-mapping
const COMPANY_FIELD_SYNONYMS: Record<string, string[]> = {
    canonicalName: ['company', 'company_name', 'companyname', 'organization', 'organisation', 'entity', 'business_name', 'client', 'name', 'legal_name'],
    cin: ['cin', 'corporate_id', 'company_id', 'cin_number', 'mca_cin', 'registration_number', 'reg_no'],
    pan: ['pan', 'pan_number', 'tax_id', 'company_pan'],
    registeredState: ['state', 'registered_state', 'geo_state', 'location', 'region', 'province'],
    sector: ['sector', 'industry', 'category', 'nic_description', 'nic', 'business_type', 'domain'],
    authorizedCapital: ['authorized_capital', 'auth_capital', 'capital_authorized', 'capital'],
    paidUpCapital: ['paid_up_capital', 'paidup_capital', 'paid_capital'],
    registeredAddress: ['address', 'registered_address', 'office_address', 'location_address', 'street'],
    website: ['website', 'url', 'web', 'domain', 'link'],
    phone: ['phone', 'contact_number', 'telephone', 'mobile', 'tel']
};

const EMPLOYEE_FIELD_SYNONYMS: Record<string, string[]> = {
    name: ['name', 'full_name', 'employee_name', 'contact_name', 'person', 'executive', 'lead', 'individual'],
    designation: ['designation', 'title', 'job_title', 'role', 'position', 'seniority'],
    department: ['department', 'dept', 'function', 'team', 'division'],
    email: ['email', 'work_email', 'contact_email', 'e_mail', 'mail'],
    phone: ['phone', 'mobile', 'cell', 'telephone', 'contact_no', 'phone_number'],
    linkedinUrl: ['linkedin', 'linkedin_url', 'linkedin_profile', 'social', 'profile'],
    companyName: ['company', 'company_name', 'employer', 'organization', 'organisation', 'works_at'],
    cin: ['cin', 'company_cin', 'employer_cin']
};

export class CsvIngestionService {

    /**
     * Inspect uploaded CSV content, extract headers, first 5 rows, and suggest column mappings.
     */
    static previewCsv(csvContent: string): CsvPreviewResult {
        if (!csvContent || !csvContent.trim()) {
            throw new Error('CSV file is empty');
        }

        const records: Record<string, string>[] = parse(csvContent, {
            columns: true,
            skip_empty_lines: true,
            trim: true,
            relax_quotes: true,
            relax_column_count: true,
            to: 100 // parse first 100 to estimate
        });

        if (records.length === 0) {
            throw new Error('No tabular rows detected in CSV file');
        }

        const headers = Object.keys(records[0]);
        const sampleRows = records.slice(0, 5);

        // Detect type based on header matches
        let employeeScore = 0;
        let companyScore = 0;

        const normalizedHeaders = headers.map(h => h.toLowerCase().replace(/[^a-z0-9]/g, '_'));

        for (const h of normalizedHeaders) {
            if (['email', 'designation', 'title', 'employee_name', 'linkedin', 'department'].some(term => h.includes(term))) {
                employeeScore += 2;
            }
            if (['cin', 'authorized_capital', 'paid_up_capital', 'company_status', 'nic'].some(term => h.includes(term))) {
                companyScore += 2;
            }
        }

        let detectedType: 'company' | 'employee' | 'unified' = 'company';
        if (employeeScore > companyScore && employeeScore >= 2) {
            detectedType = (companyScore >= 2) ? 'unified' : 'employee';
        }

        // Build suggested mappings
        const suggestedMapping: Record<string, string> = {};
        const synonymDict = (detectedType === 'employee') 
            ? EMPLOYEE_FIELD_SYNONYMS 
            : (detectedType === 'unified') 
                ? { ...COMPANY_FIELD_SYNONYMS, ...EMPLOYEE_FIELD_SYNONYMS } 
                : COMPANY_FIELD_SYNONYMS;

        for (const rawHeader of headers) {
            const clean = rawHeader.toLowerCase().replace(/[^a-z0-9]/g, '_').replace(/^_+|_+$/g, '');
            for (const [field, synonyms] of Object.entries(synonymDict)) {
                if (clean === field.toLowerCase() || synonyms.includes(clean)) {
                    suggestedMapping[rawHeader] = field;
                    break;
                }
            }
        }

        // Quick line count estimation
        const totalRowsEstimate = (csvContent.match(/\r\n|\r|\n/g)?.length || 1) - 1;

        return {
            headers,
            sampleRows,
            totalRowsEstimate: Math.max(totalRowsEstimate, records.length),
            suggestedMapping,
            detectedType
        };
    }

    /**
     * Process and ingest CSV records based on confirmed column mappings and options.
     */
    static async ingestCsv(csvContent: string, options: IngestOptions): Promise<IngestReport> {
        const start = Date.now();
        const records: Record<string, string>[] = parse(csvContent, {
            columns: true,
            skip_empty_lines: true,
            trim: true,
            relax_quotes: true,
            relax_column_count: true
        });

        const mapping = options.mapping || {};
        const orgId = options.orgId || 'default';
        const errors: Array<{ row: number; error: string; data?: any }> = [];

        let successCount = 0;
        let createdCount = 0;
        let updatedCount = 0;
        let linkedEmployeesCount = 0;

        const ragDocsToIndex: Array<{ content: string; chunkIndex: number; contentHash: string; metadata: any }> = [];

        for (let i = 0; i < records.length; i++) {
            const rowNum = i + 2; // +1 for 0-index, +1 for header line
            const rawRow = records[i];

            // Apply mapping
            const mappedRow: Record<string, string> = {};
            for (const [csvKey, val] of Object.entries(rawRow)) {
                const targetKey = mapping[csvKey] || csvKey;
                mappedRow[targetKey] = (val || '').trim().normalize('NFC');
            }

            try {
                if (options.type === 'company') {
                    const res = await this.ingestCompanyRecord({ ...mappedRow, companyPhone: mappedRow.phone }, orgId);
                    if (res.isNew) createdCount++;
                    else updatedCount++;
                    successCount++;

                    if (options.indexVector) {
                        const content = `[COMPANY DIRECTORY: ${res.name}]
CIN: ${mappedRow.cin || 'N/A'} | PAN: ${mappedRow.pan || 'N/A'}
State: ${mappedRow.registeredState || 'N/A'} | Sector: ${mappedRow.sector || 'N/A'}
Address: ${mappedRow.registeredAddress || 'N/A'}
Website: ${mappedRow.website || 'N/A'} | Phone: ${mappedRow.phone || 'N/A'}`;
                        const contentHash = crypto.createHash('sha256').update(content).digest('hex');
                        ragDocsToIndex.push({
                            content,
                            chunkIndex: ragDocsToIndex.length,
                            contentHash,
                            metadata: {
                                doc_type: 'company_csv',
                                entity_id: res.entityId,
                                company_name: res.name,
                                cin: mappedRow.cin,
                                org_id: orgId
                            }
                        });
                    }
                } else if (options.type === 'employee') {
                    const res = await this.ingestEmployeeRecord(mappedRow, orgId);
                    if (res.createdCompany) createdCount++;
                    linkedEmployeesCount++;
                    successCount++;

                    if (options.indexVector) {
                        const employerName = res.company;
                        const content = `[EXECUTIVE CONTACT: ${mappedRow.name}]
Title: ${mappedRow.designation || 'N/A'} | Dept: ${mappedRow.department || 'N/A'}
Company: ${employerName || 'N/A'} (CIN: ${mappedRow.cin || 'N/A'})
Email: ${mappedRow.email || 'N/A'} | Phone: ${mappedRow.phone || 'N/A'}
LinkedIn: ${mappedRow.linkedinUrl || 'N/A'}`;
                        const contentHash = crypto.createHash('sha256').update(content).digest('hex');
                        ragDocsToIndex.push({
                            content,
                            chunkIndex: ragDocsToIndex.length,
                            contentHash,
                            metadata: {
                                doc_type: 'employee_csv',
                                contact_name: mappedRow.name,
                                company_name: employerName,
                                email: mappedRow.email,
                                org_id: orgId
                            }
                        });
                    }
                } else {
                    // Unified mode: Company + Employee in same row
                    const compRes = await this.ingestCompanyRecord(mappedRow, orgId);
                    if (compRes.isNew) createdCount++;
                    else updatedCount++;

                    if (mappedRow.name || mappedRow.email) {
                        await this.ingestEmployeeRecord({
                            ...mappedRow,
                            companyName: mappedRow.canonicalName || mappedRow.companyName,
                            cin: mappedRow.cin
                        }, orgId);
                        linkedEmployeesCount++;
                    }
                    successCount++;
                }
            } catch (err: any) {
                errors.push({
                    row: rowNum,
                    error: err.message || 'Processing error',
                    data: rawRow
                });
            }
        }

        // Asynchronously index in RAG if requested
        if (options.indexVector && ragDocsToIndex.length > 0) {
            try {
                const ragStore = new TenantRAGStore(orgId);
                await ragStore.upsertBatch(ragDocsToIndex, 'upload', 'csv_ingest');
            } catch (ragErr: any) {
                console.warn('[CsvIngestion] RAG indexing failed:', ragErr.message);
            }
        }

        return {
            status: successCount + createdCount + updatedCount === 0 ? 'failed' : errors.length > 0 ? 'partial' : 'completed',
            totalRows: records.length,
            successCount,
            errorCount: errors.length,
            createdCount,
            updatedCount,
            linkedEmployeesCount,
            errors: errors.slice(0, 50), // cap to top 50 errors for UI
            durationMs: Date.now() - start
        };
    }

    /**
     * Upsert a company into the importing workspace's graph. The shared company directory is only read,
     * to link the upload to a known entity: one workspace's file must never change what others see.
     */
    private static async ingestCompanyRecord(row: Record<string, string>, orgId: string, tx?: PoolClient): Promise<{ entityId: string; nodeId: string; name: string; isNew: boolean }> {
        const write = (sql: string, params: any[]) => tx ? tx.query(sql, params) : queryWithOrg(sql, params, orgId);
        const canonicalName = row.canonicalName || row.name || row.company;
        if (!canonicalName) {
            throw new Error('Missing company name in record');
        }
        if (!UUID_PATTERN.test(orgId)) {
            throw new Error('No workspace to own this record');
        }

        const cin = row.cin ? row.cin.toUpperCase().replace(/\s+/g, '') : null;
        // Inside a transaction, read on its connection rather than taking a second one.
        const known = await (tx ? tx.query.bind(tx) : query)(
            'SELECT entity_id FROM canonical_entity_cache WHERE cin = $1 OR UPPER(canonical_name) = UPPER($2) ORDER BY (cin = $1) DESC NULLS LAST LIMIT 1',
            [cin, canonicalName]
        );
        // Deterministic entity ID: CIN if valid, otherwise clean name sha256 hash
        // Keeps letters of every script, or all non-Latin names would hash to one entity.
        const cleanName = canonicalName.toUpperCase().replace(/[^\p{L}\p{M}\p{N}]/gu, '');
        const entityId: string = known.rows[0]?.entity_id || cin || `COMP_${crypto.createHash('sha256').update(cleanName).digest('hex').slice(0, 16)}`;

        // "1,00,000" is a number; "5 lakh" is left out rather than stored as 5.
        const amount = (value?: string) => {
            const digits = (value ?? '').replace(/[,\s₹]/g, '');
            return digits && Number.isFinite(Number(digits)) ? Number(digits) : undefined;
        };

        // Empty cells are left out, so a later file cannot blank what an earlier one filled.
        const data = {
            entityId,
            cin: cin || undefined,
            pan: row.pan ? row.pan.toUpperCase().replace(/\s+/g, '') : undefined,
            registeredState: row.registeredState || row.state || undefined,
            sector: row.sector || row.nicDescription || undefined,
            registeredAddress: row.registeredAddress || undefined,
            authorizedCapital: amount(row.authorizedCapital),
            paidUpCapital: amount(row.paidUpCapital),
            website: row.website || undefined,
            phone: row.companyPhone || undefined,
        };

        // Another spelling of a company already in this workspace goes to that node, not a second one.
        const sameEntity = await write(
            `UPDATE graph_nodes SET data = COALESCE(data, '{}'::jsonb) || $1::jsonb
                 || CASE WHEN label = $4 OR COALESCE(data->'aliases', '[]'::jsonb) ? $4 THEN '{}'::jsonb
                    ELSE jsonb_build_object('aliases', COALESCE(data->'aliases', '[]'::jsonb) || to_jsonb($4::text)) END
             WHERE id = (SELECT id FROM graph_nodes WHERE type = 'ORG' AND organization_id = $2::uuid AND data->>'entityId' = $3 LIMIT 1)
             RETURNING id`,
            [JSON.stringify(data), orgId, entityId, canonicalName]
        );
        if (sameEntity.rows[0]) return { entityId, nodeId: sameEntity.rows[0].id, name: canonicalName, isNew: false };

        const res = await write(
            `INSERT INTO graph_nodes (type, label, data, organization_id)
             VALUES ('ORG', $1, $2, $3::uuid)
             ON CONFLICT (type, label, organization_id) DO UPDATE SET data = COALESCE(graph_nodes.data, '{}'::jsonb) || EXCLUDED.data
             RETURNING id, (xmax = 0) AS inserted`,
            [canonicalName, JSON.stringify(data), orgId]
        );

        return { entityId, nodeId: res.rows[0].id, name: canonicalName, isNew: res.rows[0].inserted };
    }

    /**
     * Upsert an employee contact and link it to the employer, inside the importing workspace.
     */
    private static async ingestEmployeeRecord(row: Record<string, string>, orgId: string): Promise<{ contactId: string; createdCompany: boolean; company?: string }> {
        const name = row.name;
        if (!name) {
            throw new Error('Missing employee name');
        }

        const companyName = row.companyName || row.company || UNKNOWN_COMPANY;
        const cin = row.cin ? row.cin.toUpperCase().replace(/\s+/g, '') : null;
        const email = row.email ? row.email.toLowerCase().trim() : undefined;
        const phone = row.phone ? row.phone.trim() : undefined;
        const designation = row.designation || 'Staff / Executive';
        const department = row.department || undefined;
        const linkedinUrl = row.linkedinUrl || undefined;

        // Defaults filled in for a new record must not overwrite what an earlier file saved.
        const hasCompany = Boolean(row.companyName || row.company);
        const defaulted = [...(row.designation ? [] : ['designation']), ...(hasCompany ? [] : ['companyName', 'employerEntityId'])];
        let result: { contactId: string; createdCompany: boolean; company?: string } = { contactId: '', createdCompany: false };

        // One transaction, so a row reported as failed leaves nothing behind.
        await withOrgTransaction(orgId, async (tx) => {
            const employer = await this.ingestCompanyRecord({ canonicalName: companyName, cin: cin || '' }, orgId, tx);
            const contactId = `EMP_${crypto.createHash('sha256').update(`${employer.entityId}_${email || name}_${designation}`).digest('hex').slice(0, 16)}`;

            const contact: EmployeeContact = {
                id: contactId,
                name,
                designation,
                department,
                email,
                phone,
                linkedinUrl,
                companyName,
                cin: cin || undefined,
                source: 'CSV_INGEST',
                createdAt: new Date().toISOString()
            };

            // Nodes are unique per label, so someone else with this name (a different email or company, and no
            // shared LinkedIn profile) needs a label of their own.
            const saved: { label: string; email?: string; linkedin?: string; company?: string; entity?: string }[] = (await tx.query(
                `SELECT label, data->>'email' AS email, data->>'linkedinUrl' AS linkedin, data->>'companyName' AS company,
                        data->>'employerEntityId' AS entity
                   FROM graph_nodes WHERE type = 'EMPLOYEE' AND organization_id = $1::uuid AND data->>'name' = $2
                  ORDER BY (label = $2) DESC, label`,
                [orgId, name]
            )).rows;
            const profile = (url?: string) => url?.toLowerCase().replace(/^(https?:\/\/)?(www\.)?|\/+$/g, '') || undefined;
            const open = saved.filter((p) => !email || !p.email);
            const same = saved.find((p) => email && p.email === email)
                ?? saved.find((p) => linkedinUrl && profile(p.linkedin) === profile(linkedinUrl))
                ?? open.find((p) => p.entity === employer.entityId || p.company?.toUpperCase() === companyName.toUpperCase())
                // A namesake at another company is someone else, unless one of the two has no company.
                ?? open.find((p) => !hasCompany || !p.company || p.company === UNKNOWN_COMPANY);
            const label = same?.label ?? (saved.length ? `${name} (${email || companyName})` : name);

            // A new email (same LinkedIn) or, without one, a new company replaces what was saved: don't mix.
            // The company is the same if either its entity or its name matches.
            const nodeRes = await tx.query(
                `INSERT INTO graph_nodes (type, label, data, organization_id)
                 VALUES ('EMPLOYEE', $1, $2, $3::uuid)
                 ON CONFLICT (type, label, organization_id) DO UPDATE SET data = CASE
                     WHEN graph_nodes.data->>'email' <> EXCLUDED.data->>'email'
                       OR (graph_nodes.data->>'companyName' <> $5
                           AND UPPER(graph_nodes.data->>'companyName') <> UPPER((EXCLUDED.data - $4::text[])->>'companyName')
                           AND graph_nodes.data->>'employerEntityId' IS DISTINCT FROM (EXCLUDED.data - $4::text[])->>'employerEntityId')
                     THEN EXCLUDED.data
                     ELSE COALESCE(graph_nodes.data, '{}'::jsonb) || (EXCLUDED.data - $4::text[])
                 END
                 RETURNING id, data->>'companyName' AS company`,
                [label, JSON.stringify({ ...contact, employerEntityId: employer.entityId }), orgId, defaulted, UNKNOWN_COMPANY]
            );
            const employee = nodeRes.rows[0];
            const edgeData = JSON.stringify({ designation, department });

            if (!hasCompany && employee.company !== companyName) {
                // The file names no company and the saved one survived the merge: keep that link.
                await tx.query(
                    `UPDATE graph_edges SET data = COALESCE(data, '{}'::jsonb) || ($1::jsonb - $2::text[])
                     WHERE from_id = $3 AND type = 'EMPLOYED_AT' AND organization_id = $4::uuid`,
                    [edgeData, defaulted, employee.id, orgId]
                );
            } else {
                await tx.query(
                    "DELETE FROM graph_edges WHERE from_id = $1 AND to_id <> $2 AND type = 'EMPLOYED_AT' AND organization_id = $3::uuid",
                    [employee.id, employer.nodeId, orgId]
                );
                await tx.query(
                    `INSERT INTO graph_edges (from_id, to_id, type, data, organization_id)
                     VALUES ($1, $2, 'EMPLOYED_AT', $3, $4::uuid)
                     ON CONFLICT (from_id, to_id, type, organization_id)
                     DO UPDATE SET data = COALESCE(graph_edges.data, '{}'::jsonb) || (EXCLUDED.data - $5::text[])`,
                    [employee.id, employer.nodeId, edgeData, orgId, defaulted]
                );
            }

            // The saved employer, which a file without a company column leaves in place.
            const company = employee.company === UNKNOWN_COMPANY ? undefined : employee.company;
            result = { contactId, createdCompany: employer.isNew, company };
        });

        return result;
    }

    /**
     * Provide ready-to-download sample CSV templates for the user.
     */
    static getSampleCsvTemplate(type: 'company' | 'employee' | 'unified'): string {
        if (type === 'company') {
            return `Company Name,CIN,PAN,Registered State,Sector,Authorized Capital,Paid Up Capital,Address,Website,Phone
"Tata Consultancy Services Limited","L22210MH1995PLC084781","AAACT2727Q","Maharashtra","Information Technology",4000000000,3659054790,"Nirmal Building, 9th Floor, Nariman Point, Mumbai - 400021","https://www.tcs.com","+91-22-67789999"
"Infosys Limited","L85110KA1981PLC013115","AAACI4747K","Karnataka","Software & Cloud Solutions",2400000000,2071300000,"Electronics City, Hosur Road, Bengaluru - 560100","https://www.infosys.com","+91-80-28520261"
"Indian Oil Corporation Limited","L23201MH1959GOI011388","AAACI1681G","Maharashtra","Refining & Petrochemicals",15000000000,14121239000,"Indian Oil Bhavan, G-9, Ali Yavar Jung Marg, Bandra East, Mumbai - 400051","https://iocl.com","+91-22-26447616"`;
        }

        if (type === 'employee') {
            return `Employee Name,Designation,Department,Email,Phone,Company Name,CIN,LinkedIn URL
"Rajesh Gopinathan","Managing Director & CEO","Leadership","rajesh.g@tcs.com","+91-9820011223","Tata Consultancy Services Limited","L22210MH1995PLC084781","https://linkedin.com/in/rajesh-gopinathan"
"Salil Parekh","Chief Executive Officer","Executive","salil.parekh@infosys.com","+91-9845012345","Infosys Limited","L85110KA1981PLC013115","https://linkedin.com/in/salil-parekh"
"Anand Vardhan","Head of Procurement","Procurement","anand.v@iocl.com","+91-9920199882","Indian Oil Corporation Limited","L23201MH1959GOI011388","https://linkedin.com/in/anand-vardhan"
"Priya Sharma","VP Enterprise Sales","Sales","priya.sharma@tcs.com","+91-9810055443","Tata Consultancy Services Limited","L22210MH1995PLC084781","https://linkedin.com/in/priya-sharma-sales"`;
        }

        return `Company Name,CIN,Registered State,Sector,Employee Name,Designation,Email,Phone
"Tata Consultancy Services Limited","L22210MH1995PLC084781","Maharashtra","IT Services","Rajesh Gopinathan","Managing Director & CEO","rajesh.g@tcs.com","+91-9820011223"
"Infosys Limited","L85110KA1981PLC013115","Karnataka","IT Services","Salil Parekh","CEO","salil.parekh@infosys.com","+91-9845012345"
"Indian Oil Corporation Limited","L23201MH1959GOI011388","Maharashtra","Energy","Anand Vardhan","Head of Procurement","anand.v@iocl.com","+91-9920199882"`;
    }
}
