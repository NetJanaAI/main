import { useCallback, useEffect, useMemo, useState } from 'react';
import { api } from '../../lib/api';

interface Company {
  id: string; name: string; domain: string | null; industry: string | null; parentId: string | null;
  contacts: number; departments: Record<string, number>;
}

const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const input = 'bg-black/40 border border-white/10 rounded px-2 py-1.5 text-xs text-white';

export default function GroupMap() {
  const [companies, setCompanies] = useState<Company[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    try {
      setCompanies((await (await api.get('/api/v1/data/companies')).json()).companies);
      setError('');
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load companies');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  const { children, totals, roots } = useMemo(() => {
    const byParent = new Map<string | null, Company[]>();
    const listed = new Set(companies.map((c) => c.id));
    for (const c of companies) {
      // A parent beyond the server's list limit: show the company at the top rather than lose it.
      const parent = c.parentId && listed.has(c.parentId) ? c.parentId : null;
      const list = byParent.get(parent) ?? [];
      list.push(c);
      byParent.set(parent, list);
    }
    const sums = new Map<string, number>();
    const total = (c: Company): number => {
      const n = c.contacts + (byParent.get(c.id) ?? []).reduce((sum, child) => sum + total(child), 0);
      sums.set(c.id, n);
      return n;
    };
    const top = byParent.get(null) ?? [];
    top.forEach(total);
    // Groups first, largest first; single companies after.
    top.sort((a, b) => Number(byParent.has(b.id)) - Number(byParent.has(a.id)) || (sums.get(b.id) ?? 0) - (sums.get(a.id) ?? 0));
    return { children: byParent, totals: sums, roots: top };
  }, [companies]);

  const matches = (c: Company): boolean =>
    c.name.toLowerCase().includes(search.toLowerCase()) || (children.get(c.id) ?? []).some(matches);

  const selected = companies.find((c) => c.id === selectedId) ?? null;
  const largest = Math.max(1, ...Array.from(totals.values()));

  const changeParent = async (companyId: string, parentId: string) => {
    try {
      await api.patch(`/api/v1/data/companies/${companyId}/parent`, { parentId: parentId || null });
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not change the parent');
    }
  };

  const node = (c: Company) => {
    const kids = (children.get(c.id) ?? []).filter(matches);
    return (
      <li key={c.id}>
        <button
          type="button" onClick={() => setSelectedId(c.id)} aria-pressed={selectedId === c.id}
          className={`w-full flex items-center gap-3 rounded-lg border px-3 py-2 text-left text-xs ${selectedId === c.id ? 'border-[#00ffca] bg-[#00ffca]/10' : 'border-white/10 bg-white/[0.02] hover:border-white/30'}`}
        >
          <span className="min-w-0 w-56 truncate font-bold text-white">{c.name}</span>
          <span className="h-2 rounded bg-[#00ffca]/60" style={{ width: `${((totals.get(c.id) ?? 0) / largest) * 35}%` }} />
          <span className="text-white/60 whitespace-nowrap">
            {count(totals.get(c.id) ?? 0, 'contact', 'contacts')}{kids.length > 0 && ` · ${c.contacts} here · ${count(children.get(c.id)!.length, 'subsidiary', 'subsidiaries')}`}
          </span>
        </button>
        {kids.length > 0 && <ul className="ml-4 mt-1 space-y-1 border-l border-white/15 pl-4">{kids.map(node)}</ul>}
      </li>
    );
  };

  return (
    <div className="h-full overflow-y-auto bg-[#020813] text-gray-200 p-6 space-y-4">
      <h1 className="text-xl font-black uppercase tracking-wider text-white">Companies &amp; Groups</h1>
      {error && <p role="alert" className="text-sm text-rose-400">{error}</p>}
      {!loading && !companies.length && !error && (
        <p className="text-sm text-white/50">No companies yet. Upload a file with “company” and “group” columns on the My Data page.</p>
      )}
      {companies.length > 0 && (
        <div className="grid gap-4 lg:grid-cols-[2fr_1fr]">
          <div className="space-y-2">
            <input aria-label="Search companies" placeholder="Search companies" className={`${input} w-full`} value={search} onChange={(e) => setSearch(e.target.value)} />
            <ul className="space-y-1">{roots.filter(matches).map(node)}</ul>
          </div>
          <aside className="rounded-xl border border-white/10 bg-white/[0.02] p-4 h-fit lg:sticky lg:top-0">
            {selected ? (
              <div className="space-y-3 text-xs">
                <h2 className="text-sm font-bold text-white">{selected.name}</h2>
                <p className="text-white/50">{[selected.industry, selected.domain].filter(Boolean).join(' · ') || 'No industry or website on record'}</p>
                <label className="block space-y-1">
                  <span className="text-white/50">Parent company</span>
                  <select className={`${input} w-full`} value={selected.parentId ?? ''} onChange={(e) => void changeParent(selected.id, e.target.value)}>
                    <option value="">None (top of its group)</option>
                    {companies.filter((c) => c.id !== selected.id).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                  </select>
                </label>
                <div>
                  <h3 className="text-white/50 mb-1">Contacts by department</h3>
                  <ul className="space-y-1">
                    {Object.entries(selected.departments).sort((a, b) => b[1] - a[1]).map(([department, n]) => (
                      <li key={department} className="flex justify-between"><span>{department}</span><span>{n}</span></li>
                    ))}
                    {!selected.contacts && <li className="text-white/40">None of your contacts work here.</li>}
                  </ul>
                </div>
              </div>
            ) : <p className="text-xs text-white/40">Select a company to see its departments or change its parent.</p>}
          </aside>
        </div>
      )}
    </div>
  );
}
