import { goTo } from './goTo';

// Signing in at Google replaces this page, so the answers so far wait in this browser tab.
const KEY = 'netjana_google_signin';

type Saved<T> = { state: string; form: T };

function read<T>(): Saved<T> | null {
  try {
    return JSON.parse(sessionStorage.getItem(KEY) ?? 'null');
  } catch {
    return null;
  }
}

export function leaveForGoogle(authUrl: string, form: unknown) {
  const state = crypto.randomUUID();
  sessionStorage.setItem(KEY, JSON.stringify({ state, form }));
  goTo(`${authUrl}&state=${state}`);
}

/** The answers saved before leaving, or null when the user has not come back from Google. */
export const savedForm = <T,>() => read<T>()?.form ?? null;

/**
 * Takes Google's answer out of the address, once. Returns null when there is none, and no code when
 * the user cancelled or the answer does not belong to a sign-in this tab started.
 */
export function takeGoogleReturn(): { code: string | null } | null {
  const params = new URLSearchParams(window.location.search);
  const saved = read();
  sessionStorage.removeItem(KEY);
  if (!params.has('state')) return null;
  window.history.replaceState(window.history.state, '', window.location.pathname);
  return { code: saved?.state === params.get('state') ? params.get('code') : null };
}
