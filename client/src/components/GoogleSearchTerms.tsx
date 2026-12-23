import { useEffect, useState } from 'react';
import { Loader2, Search } from 'lucide-react';
import { api } from '../lib/api';
import { leaveForGoogle, takeGoogleReturn } from '../lib/googleReturn';

type Term = { term: string; clicks: number; impressions: number };

const siteName = (site: string) => site.replace(/^sc-domain:/, '');
const messageOf = (error: unknown) => (error instanceof Error ? error.message : 'Something went wrong. Try again.');

/**
 * Lets the user pick keywords from what people really typed into Google before their website came up.
 * `form` is only kept safe during the trip to Google; `onAdd` receives the ticked terms.
 */
export default function GoogleSearchTerms({ form, onAdd }: { form: unknown; onAdd: (terms: string[]) => void }) {
  const [authUrl, setAuthUrl] = useState<string | null>(null);
  const [connection, setConnection] = useState<{ sites: string[]; sealed: string } | null>(null);
  const [site, setSite] = useState('');
  const [terms, setTerms] = useState<Term[] | null>(null);
  const [ticked, setTicked] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  const readTerms = async (chosen: string, sealed: string) => {
    setSite(chosen);
    setTerms(null);
    setTicked([]);
    setMessage(null);
    if (!chosen) return;
    setBusy(true);
    try {
      const { terms: found } = await (await api.post('/api/google-search/terms', { sealed, site: chosen })).json();
      setTerms(found);
      if (found.length === 0) setMessage('Google has no search terms to show for this website yet. New or quiet websites often have none. Type your keywords above.');
    } catch (error) {
      setMessage(messageOf(error));
    } finally {
      setBusy(false);
    }
  };

  const connect = async (code: string | null) => {
    if (!code) {
      setMessage('Google sign-in did not finish. Try again, or type your keywords above.');
      return;
    }
    setBusy(true);
    try {
      const found = await (await api.post('/api/google-search/connect', { code })).json();
      setConnection(found);
      if (found.sites.length === 0) setMessage('This Google account has no website in Google Search Console. Add your website there first, or sign in with another account.');
      if (found.sites.length === 1) await readTerms(found.sites[0], found.sealed);
    } catch (error) {
      setMessage(messageOf(error));
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    api.get('/api/google-search/config')
      .then(res => res.json())
      .then(config => setAuthUrl(config.enabled ? config.authUrl : null))
      .catch(() => setAuthUrl(null)); // typing keywords always works, so there is nothing to report
    // Google's code works once, and React may run this twice: the second run finds nothing to take.
    const back = takeGoogleReturn();
    if (back) void connect(back.code);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (!authUrl && !busy && !message && !connection) return null;

  return (
    <div className="rounded-xl border border-white/10 bg-white/[0.03] p-4">
      {authUrl && (
        <button
          type="button"
          onClick={() => leaveForGoogle(authUrl, form)}
          disabled={busy}
          className="inline-flex items-center gap-2 rounded-xl border border-[#00ffca]/40 bg-[#00ffca]/10 px-4 py-2.5 text-sm font-bold text-[#00ffca] hover:bg-[#00ffca]/20 disabled:opacity-50 transition-colors"
        >
          <Search className="h-4 w-4" />
          {connection ? 'Use another Google account' : 'Use search terms from Google'}
        </button>
      )}
      {!connection && (
        <p className="mt-3 text-xs text-white/55 leading-relaxed">
          See what people typed into Google when your website came up. Your website must be in Google Search Console. NetJana only reads these terms and does not save your Google access.
        </p>
      )}

      {connection && connection.sites.length > 1 && (
        <label className="mt-4 block text-xs font-bold text-white/60">
          Your website
          <select
            value={site}
            onChange={event => void readTerms(event.target.value, connection.sealed)}
            disabled={busy}
            className="mt-2 w-full rounded-xl bg-white/[0.04] border border-white/10 px-3 py-2.5 text-sm text-white outline-none focus:border-[#00ffca]/60"
          >
            <option value="">Choose a website</option>
            {connection.sites.map(item => <option key={item} value={item}>{siteName(item)}</option>)}
          </select>
        </label>
      )}

      {busy && (
        <p role="status" className="mt-4 flex items-center gap-2 text-xs text-white/60">
          <Loader2 className="h-4 w-4 animate-spin" /> Reading from Google…
        </p>
      )}
      {message && <p role="alert" className="mt-4 text-xs text-amber-200 leading-relaxed">{message}</p>}

      {terms && terms.length > 0 && (
        <fieldset className="mt-4">
          <legend className="text-xs font-bold text-white/60">
            Last 90 days on {siteName(site)}. Tick the ones your buyers would use.
          </legend>
          <ul className="mt-2 max-h-64 overflow-y-auto rounded-xl border border-white/10 divide-y divide-white/5">
            {terms.map(({ term, clicks, impressions }) => (
              <li key={term}>
                <label className="flex items-start gap-3 px-3 py-2.5 text-sm text-white/85 cursor-pointer hover:bg-white/[0.04]">
                  <input
                    type="checkbox"
                    checked={ticked.includes(term)}
                    onChange={() => setTicked(now => (now.includes(term) ? now.filter(t => t !== term) : [...now, term]))}
                    className="mt-0.5 h-4 w-4 shrink-0 accent-[#00ffca]"
                  />
                  <span className="min-w-0 break-words">
                    {term}
                    <span className="block text-xs text-white/50">{impressions} shown, {clicks} clicked</span>
                  </span>
                </label>
              </li>
            ))}
          </ul>
          <button
            type="button"
            disabled={ticked.length === 0}
            onClick={() => { onAdd(ticked); setTicked([]); }}
            className="mt-3 rounded-xl bg-[#00ffca] px-4 py-2.5 text-sm font-bold text-black hover:bg-white disabled:opacity-40 transition-colors"
          >
            Add {ticked.length} to keywords
          </button>
          <p className="mt-2 text-xs text-white/55 leading-relaxed">
            Short terms match more. After adding, shorten long ones in the box above: “cnc machine” finds more than “cnc machine supplier near me”.
          </p>
        </fieldset>
      )}
    </div>
  );
}
