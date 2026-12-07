import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { api } from '../../lib/api';

interface Keyword { id: string; keyword: string }
interface Article { link: string; title: string; sourceName: string; isoDate: string; keywords: string[] }

export default function NewsWatch() {
  const [keywords, setKeywords] = useState<Keyword[]>([]);
  const [articles, setArticles] = useState<Article[]>([]);
  const [unavailable, setUnavailable] = useState<string[]>([]);
  const [draft, setDraft] = useState('');
  const [only, setOnly] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      setKeywords((await (await api.get('/api/v1/news/keywords')).json()).keywords);
      const feed = await (await api.get('/api/v1/news/feed')).json();
      setArticles(feed.articles);
      setUnavailable(feed.unavailable);
      setError('');
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load the news');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  const change = async (action: () => Promise<unknown>) => {
    try {
      await action();
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not update your keywords');
    }
  };

  const add = (event: FormEvent) => {
    event.preventDefault();
    const keyword = draft.trim();
    if (!keyword) return;
    setDraft('');
    void change(() => api.post('/api/v1/news/keywords', { keyword }));
  };

  const shown = only ? articles.filter((a) => a.keywords.includes(only)) : articles;

  return (
    <div className="h-full overflow-y-auto bg-[#020813] text-gray-200 p-6 space-y-4">
      <h1 className="text-xl font-black uppercase tracking-wider text-white">News Watch</h1>
      <form onSubmit={add} className="flex flex-wrap gap-2">
        <input
          aria-label="Keyword to follow" placeholder="Company, product or topic" maxLength={80} value={draft}
          onChange={(e) => setDraft(e.target.value)}
          className="w-72 bg-black/40 border border-white/10 rounded px-2 py-1.5 text-xs text-white"
        />
        <button type="submit" className="rounded bg-[#00ffca] px-3 py-1.5 text-xs font-bold text-black">Follow</button>
        <button type="button" onClick={() => void load()} className="rounded border border-white/15 px-3 py-1.5 text-xs">Refresh</button>
      </form>

      <ul className="flex flex-wrap gap-2">
        {keywords.map((k) => (
          <li key={k.id} className={`flex items-center rounded-full border text-xs ${only === k.keyword ? 'border-[#00ffca] bg-[#00ffca]/10' : 'border-white/15'}`}>
            <button type="button" aria-pressed={only === k.keyword} className="py-1 pl-3 pr-1" onClick={() => setOnly(only === k.keyword ? '' : k.keyword)}>{k.keyword}</button>
            <button
              type="button" aria-label={`Stop following ${k.keyword}`} className="py-1 pl-1 pr-3 text-white/40 hover:text-rose-400"
              onClick={() => { if (only === k.keyword) setOnly(''); void change(() => api.delete(`/api/v1/news/keywords/${k.id}`)); }}
            >×</button>
          </li>
        ))}
      </ul>

      {error && <p role="alert" className="text-sm text-rose-400">{error}</p>}
      {unavailable.length > 0 && <p role="status" className="text-xs text-amber-400">News could not be fetched for: {unavailable.join(', ')}. Try Refresh.</p>}
      {loading && <p className="text-sm text-white/50">Loading…</p>}
      {!loading && !error && !keywords.length && <p className="text-sm text-white/50">Follow a keyword to see Google News about it.</p>}
      {!loading && keywords.length > 0 && !shown.length && !unavailable.length && <p className="text-sm text-white/50">No news found.</p>}

      <ul className="space-y-2">
        {shown.map((a) => (
          <li key={a.link} className="rounded-lg border border-white/10 bg-white/[0.02] p-3">
            <a href={a.link} target="_blank" rel="noopener noreferrer" className="text-sm font-bold text-white hover:text-[#00ffca]">{a.title}</a>
            <p className="mt-1 text-xs text-white/50">{a.sourceName} · {new Date(a.isoDate).toLocaleDateString()} · {a.keywords.join(', ')}</p>
          </li>
        ))}
      </ul>
    </div>
  );
}
