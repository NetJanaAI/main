import { useCallback, useEffect, useState } from 'react';
import { api, authFetch } from '../../lib/api';

interface Field { key: string; label: string; type: 'text' | 'number' | 'boolean' }
interface Rule { field: string; operator: string; value: string }
interface Filter { op: 'and' | 'or'; rules: Rule[] }
interface Contact { id: string; full_name: string; email: string | null; company: string | null; group: string | null; department: string | null; seniority: string | null; location: string | null; review_status: string }
interface Report { rows: number; inserted: number; updated: number; unchanged: number; rejected: number; needsReview: number; companiesCreated: number; reasons: Record<string, number>; skippedColumns: string[] }
interface View { id: string; name: string; filter: Filter }
interface Rejected { id: string; reason: string; row: Record<string, string> }

const OPERATORS: Record<Field['type'], [string, string][]> = {
  text: [['contains', 'contains'], ['eq', 'is'], ['neq', 'is not'], ['in', 'is one of'], ['gte', 'at least'], ['lte', 'at most'], ['exists', 'is filled'], ['not_exists', 'is empty']],
  number: [['gte', 'at least'], ['lte', 'at most'], ['exists', 'is filled'], ['not_exists', 'is empty']],
  boolean: [['eq', 'is']],
};
const NO_VALUE = new Set(['exists', 'not_exists']);
const box = 'rounded-xl bg-white/[0.02] border border-white/10 p-4';
const input = 'bg-black/40 border border-white/10 rounded px-2 py-1.5 text-xs text-white';
const button = 'px-3 py-1.5 rounded text-xs font-bold bg-white/10 text-white hover:bg-white/20 disabled:opacity-40';

/** Rules that are still being typed are left out rather than sent as errors. */
const complete = (filter: Filter): Filter => ({ op: filter.op, rules: filter.rules.filter((r) => NO_VALUE.has(r.operator) || r.value.trim() !== '') });

export default function DataWorkbench() {
  const [fields, setFields] = useState<Field[]>([]);
  const [filter, setFilter] = useState<Filter>({ op: 'and', rules: [] });
  const [applied, setApplied] = useState<Filter>({ op: 'and', rules: [] });
  const [groupBy, setGroupBy] = useState('company');
  const [rows, setRows] = useState<Contact[]>([]);
  const [total, setTotal] = useState(0);
  const [groups, setGroups] = useState<{ key: string; count: number }[]>([]);
  const [views, setViews] = useState<View[]>([]);
  const [viewName, setViewName] = useState('');
  const [report, setReport] = useState<Report | null>(null);
  const [rejected, setRejected] = useState<Rejected[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const run = useCallback(async (work: () => Promise<void>) => {
    setBusy(true);
    setError('');
    try {
      await work();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Request failed');
    } finally {
      setBusy(false);
    }
  }, []);

  const load = useCallback(() => run(async () => {
    const data = await (await api.post('/api/v1/data/search', { filter: applied, groupBy })).json();
    setRows(data.rows);
    setTotal(data.total);
    setGroups(data.groups);
  }), [applied, groupBy, run]);

  const loadMeta = useCallback(() => run(async () => {
    setFields((await (await api.get('/api/v1/data/fields')).json()).fields);
    setViews((await (await api.get('/api/v1/data/views')).json()).views);
    setRejected((await (await api.get('/api/v1/data/review')).json()).rows);
  }), [run]);

  useEffect(() => { void loadMeta(); }, [loadMeta]);
  useEffect(() => { void load(); }, [load]);

  const upload = (file: File) => run(async () => {
    const form = new FormData();
    form.append('file', file);
    setReport(await (await api.postForm('/api/v1/data/upload', form)).json());
    await loadMeta();
    await load();
  });

  const more = () => run(async () => {
    const data = await (await api.post('/api/v1/data/search', { filter: applied, after: rows[rows.length - 1].id })).json();
    setRows((current) => [...current, ...data.rows]);
  });

  const download = () => run(async () => {
    const res = await authFetch('/api/v1/data/export', { method: 'POST', body: JSON.stringify({ filter: applied }) });
    if (!res.ok) throw new Error('Export failed');
    const url = URL.createObjectURL(await res.blob());
    const link = document.createElement('a');
    link.href = url;
    link.download = 'netjana-contacts.csv';
    link.click();
    URL.revokeObjectURL(url);
  });

  const [sent, setSent] = useState('');
  const send = () => run(async () => {
    setSent('');
    const res = await authFetch('/api/v1/data/push', { method: 'POST', body: JSON.stringify({ filter: applied }) });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Sending failed');
    setSent(`Sent ${data.sent} of ${data.matched}: ${data.created} new, ${data.filled} filled in, ${data.unchanged} already there, ${data.doNotContact} on do-not-contact.`);
  });

  const saveView = () => run(async () => {
    await api.post('/api/v1/data/views', { name: viewName, filter: complete(filter) });
    setViewName('');
    await loadMeta();
  });

  const setRule = (index: number, change: Partial<Rule>) =>
    setFilter((f) => ({ ...f, rules: f.rules.map((r, i) => (i === index ? { ...r, ...change } : r)) }));
  const typeOf = (key: string) => fields.find((f) => f.key === key)?.type ?? 'text';
  const largest = groups[0]?.count || 1;

  return (
    <div className="h-full overflow-y-auto bg-[#020813] text-gray-200 p-6 space-y-5">
      <h1 className="text-xl font-black uppercase tracking-wider text-white">My Data</h1>
      {error && <p role="alert" className="text-sm text-rose-400">{error}</p>}

      <section className={box}>
        <label className="text-xs font-bold text-white block mb-2" htmlFor="data-file">Upload a CSV file</label>
        <input
          id="data-file" type="file" accept=".csv,text/csv" disabled={busy} className="text-xs"
          onChange={(e) => { const file = e.target.files?.[0]; e.target.value = ''; if (file) void upload(file); }}
        />
        <p className="text-[11px] text-white/40 mt-2">
          Needs a name and an email or LinkedIn URL. Add a “company” column and a “group” column to build group views. Other columns become filters.
        </p>
        {report && (
          <p role="status" className="text-xs text-[#00ffca] mt-2">
            {report.rows} rows: {report.inserted} added, {report.updated} filled in, {report.unchanged} unchanged, {report.rejected} set aside, {report.needsReview} to review, {report.companiesCreated} new companies.
            {report.skippedColumns.length > 0 && ` Not stored (sensitive): ${report.skippedColumns.join(', ')}.`}
          </p>
        )}
      </section>

      <section className={`${box} space-y-2`}>
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs font-bold text-white">Show contacts matching</span>
          <select aria-label="Match all or any" className={input} value={filter.op} onChange={(e) => setFilter({ ...filter, op: e.target.value as Filter['op'] })}>
            <option value="and">all filters</option>
            <option value="or">any filter</option>
          </select>
        </div>
        {filter.rules.map((rule, i) => (
          <div key={i} className="flex flex-wrap gap-2">
            <select aria-label="Field" className={input} value={rule.field} onChange={(e) => setRule(i, { field: e.target.value, operator: OPERATORS[typeOf(e.target.value)][0][0], value: typeOf(e.target.value) === 'boolean' ? 'true' : '' })}>
              {fields.map((f) => <option key={f.key} value={f.key}>{f.label}</option>)}
            </select>
            <select aria-label="Condition" className={input} value={rule.operator} onChange={(e) => setRule(i, { operator: e.target.value })}>
              {OPERATORS[typeOf(rule.field)].map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>
            {typeOf(rule.field) === 'boolean' ? (
              <select aria-label="Value" className={input} value={rule.value} onChange={(e) => setRule(i, { value: e.target.value })}>
                <option value="true">yes</option>
                <option value="false">no</option>
              </select>
            ) : !NO_VALUE.has(rule.operator) && (
              <input aria-label="Value" className={input} value={rule.value} onChange={(e) => setRule(i, { value: e.target.value })} />
            )}
            <button type="button" className={button} onClick={() => setFilter((f) => ({ ...f, rules: f.rules.filter((_, n) => n !== i) }))}>Remove</button>
          </div>
        ))}
        <div className="flex flex-wrap items-center gap-2 pt-1">
          <button type="button" className={button} disabled={!fields.length} onClick={() => setFilter((f) => ({ ...f, rules: [...f.rules, { field: 'department', operator: 'contains', value: '' }] }))}>+ Add filter</button>
          <button type="button" className={button} disabled={busy} onClick={() => setApplied(complete(filter))}>Apply</button>
          <input aria-label="Name for this view" placeholder="Name this view" className={input} value={viewName} onChange={(e) => setViewName(e.target.value)} />
          <button type="button" className={button} disabled={!viewName.trim() || !filter.rules.length} onClick={() => void saveView()}>Save view</button>
          {views.map((view) => (
            <span key={view.id} className="inline-flex items-center rounded bg-white/5">
              <button type="button" className="px-2 py-1 text-xs" onClick={() => { setFilter(view.filter); setApplied(view.filter); }}>{view.name}</button>
              <button type="button" aria-label={`Delete view ${view.name}`} className="px-2 py-1 text-xs text-white/40" onClick={() => void run(async () => { await api.delete(`/api/v1/data/views/${view.id}`); await loadMeta(); })}>×</button>
            </span>
          ))}
        </div>
      </section>

      <section className={box}>
        <div className="flex items-center gap-2 mb-3">
          <label className="text-xs font-bold text-white" htmlFor="arrange-by">Arrange by</label>
          <select id="arrange-by" className={input} value={groupBy} onChange={(e) => setGroupBy(e.target.value)}>
            {fields.filter((f) => f.type === 'text').map((f) => <option key={f.key} value={f.key}>{f.label}</option>)}
          </select>
        </div>
        <ul className="space-y-1 max-h-64 overflow-y-auto">
          {groups.map((g) => (
            <li key={g.key} className="flex items-center gap-2 text-xs">
              <button
                type="button" className="w-48 shrink-0 truncate text-left hover:text-[#00ffca]" title="Filter to this value"
                onClick={() => {
                  const rule = g.key ? { field: groupBy, operator: 'eq', value: g.key } : { field: groupBy, operator: 'not_exists', value: '' };
                  const next = { op: 'and' as const, rules: [...complete(filter).rules, rule] };
                  setFilter(next);
                  setApplied(next);
                }}
              >{g.key || '(blank)'}</button>
              <span className="h-2 rounded bg-[#00ffca]/60" style={{ width: `${(g.count / largest) * 60}%` }} />
              <span className="text-white/60">{g.count}</span>
            </li>
          ))}
        </ul>
      </section>

      <section className={box}>
        <div className="flex items-center justify-between mb-3">
          <h2 className="text-xs font-bold text-white">{total} contacts</h2>
          <div className="flex gap-2">
            <button type="button" className={button} disabled={busy || !total} onClick={() => void send()}>Send to CraftMyFunnel</button>
            <button type="button" className={button} disabled={busy || !total} onClick={() => void download()}>Download CSV</button>
          </div>
        </div>
        {sent && <p role="status" className="text-xs text-[#00ffca] mb-3">{sent}</p>}
        <div className="overflow-x-auto">
          <table className="w-full text-xs text-left">
            <thead className="text-white/40">
              <tr>{['Name', 'Email', 'Company', 'Group', 'Department', 'Seniority', 'Location', 'Status'].map((h) => <th key={h} className="py-1 pr-3">{h}</th>)}</tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.id} className="border-t border-white/5">
                  {[r.full_name, r.email, r.company, r.group, r.department, r.seniority, r.location, r.review_status === 'needs_review' ? 'To review' : 'OK'].map((cell, i) => (
                    <td key={i} className="py-1 pr-3">{cell || '—'}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {!busy && !rows.length && <p className="text-xs text-white/40 py-4">No contacts yet. Upload a file, or change the filters.</p>}
        {rows.length < total && <button type="button" className={`${button} mt-3`} disabled={busy} onClick={() => void more()}>Load more</button>}
      </section>

      {rejected.length > 0 && (
        <details className={box}>
          <summary className="text-xs font-bold text-white cursor-pointer">Rows set aside ({rejected.length === 200 ? 'latest 200' : rejected.length})</summary>
          <ul className="mt-2 space-y-1 max-h-64 overflow-y-auto">
            {rejected.map((r) => (
              <li key={r.id} className="text-xs text-white/60">
                <span className="text-amber-400">{r.reason.replace(/_/g, ' ')}</span>: {Object.values(r.row).filter(Boolean).slice(0, 4).join(' · ')}
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}
