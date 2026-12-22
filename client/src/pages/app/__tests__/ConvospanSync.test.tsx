// A page left open must not use up the workspace's request limit.
import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, render } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import ConvospanSync from '../ConvospanSync';

const empty = { config: null, log: [], totals: {}, by_campaign: [], by_source: [], by_buying_stage: [], recent_failures: [] };

afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });

it('asks at most 50 times in 15 minutes', async () => {
  const fetchMock = vi.fn(async () => new Response(JSON.stringify(empty), { status: 200 }));
  vi.stubGlobal('fetch', fetchMock);
  vi.useFakeTimers();
  render(<MemoryRouter><ConvospanSync /></MemoryRouter>);
  await act(async () => { await vi.advanceTimersByTimeAsync(15 * 60_000); });
  expect(fetchMock.mock.calls.length).toBeGreaterThan(3);
  expect(fetchMock.mock.calls.length).toBeLessThanOrEqual(50);
});
