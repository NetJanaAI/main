// A refused or failed request must not look like "0 leads" or "still loading". Only fetch is faked here,
// so the app's own request helper decides what a refusal looks like to the page.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import Dashboard from '../../pages/app/Dashboard';

const fetchMock = vi.fn();
const reply = (status: number, body: unknown) => async () => new Response(JSON.stringify(body), { status });
const refused = reply(429, { error: 'Too many requests' });
const answers = (stats: () => Promise<Response>, tokens = stats, sources = stats) =>
  fetchMock.mockImplementation((url: string) => (url.includes('stats') ? stats() : url.includes('tokens') ? tokens() : sources()));

beforeEach(() => { vi.stubGlobal('fetch', fetchMock); vi.spyOn(console, 'error').mockImplementation(() => {}); });
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it('says what is missing when every request is refused', async () => {
  answers(refused);
  render(<MemoryRouter><Dashboard /></MemoryRouter>);
  expect(await screen.findByText(/Lead counts could not be loaded/)).toBeTruthy();
  expect(await screen.findByText(/Token usage could not be loaded/)).toBeTruthy();
  expect(await screen.findByText(/Signal sources could not be loaded/)).toBeTruthy();
  expect(screen.getByText('Total Volume').nextSibling?.textContent).toBe('—');
});

it('keeps the last counts when a refresh fails, and asks at most four times a minute', async () => {
  vi.useFakeTimers();
  answers(reply(200, { total: 42, hot: 1, warm: 2, cold: 3, today: 4 }), reply(200, { realtime: [], historical: [], roles: [] }), reply(200, []));
  render(<MemoryRouter><Dashboard /></MemoryRouter>);
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  expect(screen.getByText('42')).toBeTruthy();

  fetchMock.mockClear();
  answers(refused);
  await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
  expect(fetchMock.mock.calls.length).toBeLessThanOrEqual(4);
  expect(screen.getByText('42')).toBeTruthy();
  expect(screen.getByText(/Lead counts could not be loaded, so these may be out of date/)).toBeTruthy();
  expect(screen.getByText(/Token usage could not be loaded, so these numbers may be out of date/)).toBeTruthy();
});
