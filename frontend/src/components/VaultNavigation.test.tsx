import { render, screen, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { beforeEach, expect, it, vi } from 'vitest';
import { getCapabilities } from '../api/client';
import { CapabilityProvider } from '../hooks/useCapabilities';
import { AdminDashboardPage } from '../pages/AdminDashboardPage';
import { CommandPalette } from './CommandPalette';
import { Sidebar } from './Sidebar';

vi.mock('../api/client', () => ({ getCapabilities: vi.fn() }));

beforeEach(() => {
  vi.mocked(getCapabilities).mockResolvedValue({
    profile: 'core',
    restricted_profile: true,
    application_origin: 'https://app.keepsave.invalid',
    landing_origin: 'https://keepsave.invalid',
    available: ['projects', 'team_vault'],
    postgresql_only: [],
    unavailable: ['mcp_execution', 'experimental_intelligence', 'legacy_oauth', 'plugin_execution'],
  });
});

it('keeps available vault navigation visible while omitting disabled features', async () => {
  render(<MemoryRouter><CapabilityProvider>
    <Sidebar user={null} collapsed={false} onToggle={() => undefined} onLogout={() => undefined} />
  </CapabilityProvider></MemoryRouter>);
  const nav = screen.getByRole('navigation', { name: 'Workspace navigation' });
  expect(await within(nav).findByRole('link', { name: 'Renewal reminders' })).toBeInTheDocument();
  expect(within(nav).getByRole('link', { name: 'Projects' })).toBeInTheDocument();
  expect(within(nav).queryByText(/MCP Hub|AI Intelligence|OAuth Clients|Developer access/)).not.toBeInTheDocument();
});

it('does not offer disabled actions in the command palette', async () => {
  render(<MemoryRouter><CapabilityProvider>
    <CommandPalette open onClose={() => undefined} />
  </CapabilityProvider></MemoryRouter>);
  expect(await screen.findByRole('option', { name: /Go to Projects/ })).toBeInTheDocument();
  expect(screen.queryByRole('option', { name: /MCP Hub|AI Intelligence|OAuth Clients/ })).not.toBeInTheDocument();
});

it('blocks direct navigation to the legacy MCP admin tab', async () => {
  render(<MemoryRouter initialEntries={['/admin/mcp']}><CapabilityProvider>
    <Routes><Route path="/admin/*" element={<AdminDashboardPage />} /></Routes>
  </CapabilityProvider></MemoryRouter>);
  expect(await screen.findByRole('heading', { name: 'Planned integration' })).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'MCP Hub' })).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Plugins' })).not.toBeInTheDocument();
});
