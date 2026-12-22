// The report must say what was really saved, not "Successfully Completed" for an empty or failed upload.
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

const { authFetch } = vi.hoisted(() => ({ authFetch: vi.fn() }));
vi.mock('../../../lib/api', () => ({ authFetch }));

import CsvIngestion from '../CsvIngestion';

const preview = { headers: ['Company Name'], sampleRows: [{ 'Company Name': 'Acme Steel' }], totalRowsEstimate: 1, suggestedMapping: {}, detectedType: 'company' };
const reply = (data: unknown) => ({ ok: true, json: async () => ({ ok: true, data }) });

const upload = async (report: object) => {
  authFetch.mockResolvedValueOnce(reply(preview)).mockResolvedValueOnce(reply(report));
  const { container } = render(<MemoryRouter><CsvIngestion /></MemoryRouter>);
  const input = container.querySelector('input[type=file]') as HTMLInputElement;
  fireEvent.change(input, { target: { files: [new File(['Company Name\nAcme Steel'], 'rows.csv', { type: 'text/csv' })] } });
  fireEvent.click(await screen.findByText(/Execute Ingestion/));
};

const counts = { totalRows: 2, createdCount: 0, updatedCount: 0, durationMs: 10 };

afterEach(() => {
  cleanup();
  authFetch.mockReset();
});

it('says nothing was saved when no row was saved', async () => {
  await upload({ ...counts, status: 'failed', successCount: 0, errorCount: 2, errors: [{ row: 2, error: 'Missing company name in record' }] });
  expect(await screen.findByText('Nothing Was Saved')).toBeTruthy();
  expect(screen.queryByText(/Successfully Completed/)).toBeNull();
  expect(screen.getByText(/0 of 2 rows saved, 2 skipped or failed/)).toBeTruthy();
});

it('says the ingestion was partial when some rows failed', async () => {
  await upload({ ...counts, status: 'partial', successCount: 1, errorCount: 1, errors: [{ row: 3, error: 'Missing company name in record' }] });
  expect(await screen.findByText('Ingestion Partly Completed')).toBeTruthy();
  expect(screen.queryByText(/Successfully Completed/)).toBeNull();
});

it('says completed only when every row was saved', async () => {
  await upload({ ...counts, status: 'completed', successCount: 2, errorCount: 0, errors: [] });
  await waitFor(() => expect(screen.getByText('Ingestion Successfully Completed')).toBeTruthy());
});

// A static host answers POST /api/... with an empty 405, and GET with index.html.
const unreadable = (status: number, body: string) => ({ ok: status < 400, status, json: async () => JSON.parse(body) });
const choose = () => {
  const { container } = render(<MemoryRouter><CsvIngestion /></MemoryRouter>);
  const input = container.querySelector('input[type=file]') as HTMLInputElement;
  fireEvent.change(input, { target: { files: [new File(['Company Name\nAcme Steel'], 'rows.csv', { type: 'text/csv' })] } });
};

it.each([[405, ''], [200, '<!doctype html>']])('says the server gave no valid response to a preview (%i)', async (status, body) => {
  authFetch.mockResolvedValueOnce(unreadable(status, body));
  choose();
  expect(await screen.findByText(new RegExp(`did not send a valid response \\(HTTP ${status}\\)`))).toBeTruthy();
});

it('says the server gave no valid response to an ingestion', async () => {
  authFetch.mockResolvedValueOnce(reply(preview)).mockResolvedValueOnce(unreadable(502, ''));
  choose();
  fireEvent.click(await screen.findByText(/Execute Ingestion/));
  expect(await screen.findByText(/did not send a valid response \(HTTP 502\)/)).toBeTruthy();
});

it('still shows the error the server sent', async () => {
  authFetch.mockResolvedValueOnce({ ok: false, status: 400, json: async () => ({ ok: false, error: 'Failed to parse CSV file' }) });
  choose();
  expect(await screen.findByText('Failed to parse CSV file')).toBeTruthy();
});
