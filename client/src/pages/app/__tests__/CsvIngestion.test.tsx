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
