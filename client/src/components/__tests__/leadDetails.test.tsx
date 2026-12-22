// Most leads have no analysis yet, so the server sends nulls. That must not break the window or invent a score.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import IntelligenceModal from '../IntelligenceModal';

const lead = {
  lead_id: 'l1', company_name: 'Acme Mills', created_at: '2026-12-20T00:00:00Z', source_id: 'gem', intent_score: 40, decay_score: '12.50',
  critic_analysis: null, grounding_score: null, citations: null, influence_map: null, triangulated_sources: null,
};
const answer = (status: number, body: unknown) => vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(body), { status })));

beforeEach(() => { vi.spyOn(console, 'error').mockImplementation(() => {}); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it('opens a lead that has no analysis yet, without a made-up score', async () => {
  answer(200, lead);
  render(<IntelligenceModal leadId="l1" onClose={() => {}} />);
  expect(await screen.findByText('Acme Mills')).toBeTruthy();
  expect(screen.getByText('—')).toBeTruthy();
  expect(screen.queryByText('85%')).toBeNull();
});

it('shows the score a lead does have', async () => {
  answer(200, { ...lead, grounding_score: '0.700' });
  render(<IntelligenceModal leadId="l1" onClose={() => {}} />);
  expect(await screen.findByText('70%')).toBeTruthy();
});

it('says so when the details cannot be loaded, and can be closed', async () => {
  answer(500, { error: 'Internal server error' });
  const onClose = vi.fn();
  render(<IntelligenceModal leadId="l1" onClose={onClose} />);
  expect((await screen.findByRole('alert')).textContent).toMatch(/could not be loaded/);
  fireEvent.click(screen.getByRole('button', { name: 'Close' }));
  expect(onClose).toHaveBeenCalled();
});
