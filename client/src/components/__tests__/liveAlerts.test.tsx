// The server sends the lead card itself on the shared, signed-in socket.
import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

const { io } = vi.hoisted(() => ({ io: vi.fn(() => ({ on: vi.fn(), off: vi.fn(), disconnect: vi.fn() })) }));
vi.mock('socket.io-client', () => ({ io }));
vi.mock('../../lib/api', () => ({ API_BASE_URL: '', api: { get: vi.fn(async () => ({ json: async () => [] })) } }));
vi.mock('../TokenTelemetry', () => ({ default: () => null }));
vi.mock('../SourceControl', () => ({ default: () => null }));

import TenderNotifications from '../TenderNotifications';
import Dashboard from '../../pages/app/Dashboard';
import { useAppStore } from '../../store/appStore';

const handlers: ((lead: unknown) => void)[] = [];
const socket = { on: (_: string, h: (lead: unknown) => void) => void handlers.push(h), off: vi.fn(), disconnect: vi.fn() };
const lead = { lead_id: 'l1', source_id: 'gem_xml', company_name: 'Indian Railways', watch_profile_id: 'p1' };

const receive = (ui: React.ReactNode) => {
  handlers.length = 0;
  useAppStore.setState({ socket: socket as never });
  render(<MemoryRouter>{ui}</MemoryRouter>);
  act(() => handlers.forEach((h) => h(lead)));
};

afterEach(cleanup);

it('the tender bell counts a match from the shared socket', () => {
  receive(<TenderNotifications />);
  expect(screen.getByLabelText('Tender notifications, 1 unread')).toBeTruthy();
  expect(io).not.toHaveBeenCalled();
});

it('the dashboard lists a live lead', () => {
  receive(<Dashboard />);
  expect(screen.getByText('Indian Railways')).toBeTruthy();
});
