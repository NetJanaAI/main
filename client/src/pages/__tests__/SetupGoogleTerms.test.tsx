// Setup > Target buyers: real search terms from the user's own Google Search Console become keywords.
// Only fetch and the jump to Google are faked.
import { StrictMode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

const goTo = vi.hoisted(() => vi.fn());
vi.mock('../../lib/goTo', () => ({ goTo }));
import SetupWizard from '../SetupWizard';

const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth?client_id=x';
const TERMS = [
  { term: 'cnc machine', clicks: 12, impressions: 300 },
  { term: 'steel, sheet', clicks: 0, impressions: 1 },
];
const fetchMock = vi.fn();
let answers: Record<string, [number, unknown]>;
const calls = (path: string) => fetchMock.mock.calls.filter(([url]) => url === path);
const sent = (path: string) => calls(path).map(([, init]) => JSON.parse(init.body));

beforeEach(() => {
  goTo.mockReset();
  fetchMock.mockReset();
  sessionStorage.clear();
  window.history.replaceState(null, '', '/setup');
  answers = {
    '/api/google-search/config': [200, { enabled: true, authUrl: AUTH_URL }],
    '/api/google-search/connect': [200, { sites: ['sc-domain:example.com', 'https://shop.example.com/'], sealed: 'sealed-value' }],
    '/api/google-search/terms': [200, { terms: TERMS }],
  };
  fetchMock.mockImplementation(async (url: string) => {
    const [status, body] = answers[url] ?? [200, {}];
    return new Response(JSON.stringify(body), { status });
  });
  vi.stubGlobal('fetch', fetchMock);
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

// StrictMode as in main.tsx: it runs effects twice, and Google's code works only once.
const open = () => render(<StrictMode><MemoryRouter><SetupWizard /></MemoryRouter></StrictMode>);
const keywords = () => screen.getByLabelText(/Buyer keywords/) as HTMLTextAreaElement;

async function goToTargets(company = 'Acme Tools') {
  open();
  fireEvent.change(screen.getByLabelText('Company name'), { target: { value: company } });
  fireEvent.change(screen.getByLabelText('Industry or market'), { target: { value: 'Manufacturing' } });
  fireEvent.click(screen.getByText('Continue'));
}

/** Fills the first step, leaves for Google and comes back with `query` added to the address. */
async function signInWithGoogle(query = 'code=one-time-code', state?: string) {
  await goToTargets();
  fireEvent.click(await screen.findByText('Use search terms from Google'));
  const left = new URL(goTo.mock.calls[0][0]);
  cleanup(); // the browser leaves the page, so everything on it is lost
  window.history.replaceState(null, '', `/setup?${query}&state=${state ?? left.searchParams.get('state')}`);
  open();
}

it('shows nothing about Google until the server is set up for it', async () => {
  answers['/api/google-search/config'] = [200, { enabled: false }];
  await goToTargets();
  await waitFor(() => expect(calls('/api/google-search/config').length).toBeGreaterThan(0));
  expect(screen.queryByText(/Google/)).toBeNull();
});

it('keeps the answers during the trip to Google and uses the code once', async () => {
  await signInWithGoogle();
  const picker = await screen.findByLabelText('Your website');
  expect(screen.getByText('Acme Tools')).toBeTruthy();
  expect(sent('/api/google-search/connect')).toEqual([{ code: 'one-time-code' }]);
  expect(window.location.search).toBe('');
  expect([...picker.querySelectorAll('option')].map(o => o.textContent)).toEqual(['Choose a website', 'example.com', 'https://shop.example.com/']);
});

it('puts only the ticked terms in the keywords, and saves nothing before launch', async () => {
  await signInWithGoogle();
  fireEvent.change(await screen.findByLabelText('Your website'), { target: { value: 'sc-domain:example.com' } });
  fireEvent.click(await screen.findByLabelText(/steel, sheet/));
  expect(sent('/api/google-search/terms')).toEqual([{ sealed: 'sealed-value', site: 'sc-domain:example.com' }]);
  fireEvent.click(screen.getByText('Add 1 to keywords'));
  // The sample words are replaced, and a comma inside a term must not split it in two.
  expect(keywords().value).toBe('steel sheet');

  fireEvent.click(screen.getByLabelText(/steel, sheet/));
  fireEvent.click(screen.getByLabelText(/cnc machine/));
  fireEvent.click(screen.getByText('Add 2 to keywords'));
  expect(keywords().value).toBe('steel sheet, cnc machine');
  expect(calls('/api/watch-profiles')).toEqual([]);
});

it('adds to keywords the user typed instead of replacing them', async () => {
  await signInWithGoogle();
  fireEvent.change(keywords(), { target: { value: 'lathe, CNC machine' } });
  fireEvent.change(await screen.findByLabelText('Your website'), { target: { value: 'sc-domain:example.com' } });
  for (const box of await screen.findAllByRole('checkbox')) fireEvent.click(box);
  fireEvent.click(screen.getByText('Add 2 to keywords'));
  expect(keywords().value).toBe('lathe, CNC machine, steel sheet');
});

it('reads the only website without asking', async () => {
  answers['/api/google-search/connect'] = [200, { sites: ['https://example.com/'], sealed: 's' }];
  await signInWithGoogle();
  expect(await screen.findByLabelText(/cnc machine/)).toBeTruthy();
  expect(sent('/api/google-search/terms')).toHaveLength(1);
});

it('ignores a return that this browser did not start', async () => {
  await signInWithGoogle('code=someone-elses', 'wrong');
  expect(await screen.findByText(/Google sign-in did not finish/)).toBeTruthy();
  expect(calls('/api/google-search/connect')).toEqual([]);
  expect(screen.getByText('Acme Tools')).toBeTruthy();
});

it('says so when the user cancels at Google', async () => {
  await signInWithGoogle('error=access_denied');
  expect(await screen.findByText(/Google sign-in did not finish/)).toBeTruthy();
  expect(calls('/api/google-search/connect')).toEqual([]);
});

it('explains an account with no website, and a website with no terms', async () => {
  answers['/api/google-search/connect'] = [200, { sites: [], sealed: 's' }];
  await signInWithGoogle();
  expect(await screen.findByText(/no website in Google Search Console/)).toBeTruthy();
  cleanup();

  goTo.mockReset();
  answers['/api/google-search/connect'] = [200, { sites: ['https://example.com/'], sealed: 's' }];
  answers['/api/google-search/terms'] = [200, { terms: [] }];
  window.history.replaceState(null, '', '/setup');
  await signInWithGoogle();
  expect(await screen.findByText(/Google has no search terms to show/)).toBeTruthy();
});

it('shows the server message when Google fails, and typing keywords still works', async () => {
  answers['/api/google-search/connect'] = [502, { error: 'Google did not answer as expected.' }];
  await signInWithGoogle();
  expect(await screen.findByText('Google did not answer as expected.')).toBeTruthy();
  fireEvent.change(keywords(), { target: { value: 'lathe' } });
  fireEvent.click(screen.getByText('Continue'));
  expect(screen.getByText('Choose where signals come from.')).toBeTruthy();
});

it('stops at 100 keywords, the most the server accepts', async () => {
  await goToTargets();
  fireEvent.change(keywords(), { target: { value: Array.from({ length: 101 }, (_, i) => `k${i}`).join(',') } });
  fireEvent.click(screen.getByText('Continue'));
  expect(screen.getByText('Use at most 100 keywords.')).toBeTruthy();
});
