import { it, expect, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import { fireEvent, render, screen } from '@testing-library/react';
import { ApplicationSettingsPage } from './ApplicationSettingsPage';
import { listProjects, listAPIKeys } from '../api/client';

vi.mock('../api/client', () => ({ listProjects: vi.fn(), listAPIKeys: vi.fn() }));

it('takes new and existing credentials to the chosen project with no projectless issuance', async () => {
  vi.mocked(listProjects).mockResolvedValue([{ id: 'p', name: 'Importer', owner_id: 'u', description: '', created_at: '', updated_at: '' }]);
  vi.mocked(listAPIKeys).mockResolvedValue([{ id: 'id', name: 'daily', project_id: 'p', user_id: 'u', scopes: ['read:IMPORT_*'], created_at: '2026-12-01' }]);
  render(<MemoryRouter><ApplicationSettingsPage /></MemoryRouter>);
  const select = await screen.findByRole('combobox', { name: 'Project' });
  expect(screen.queryByRole('link', { name: 'Create or manage keys' })).toBeNull();
  fireEvent.change(select, { target: { value: 'p' } });
  expect(screen.getByRole('link', { name: 'Create or manage keys' })).toHaveAttribute('href', '/projects/p/api-keys');
  expect(screen.getByRole('link', { name: 'Review or revoke daily' })).toHaveAttribute('href', '/projects/p/api-keys');
});

it('offers project creation instead of a key with a missing project ID', async () => {
  vi.mocked(listProjects).mockResolvedValue([]);
  vi.mocked(listAPIKeys).mockResolvedValue([]);
  render(<MemoryRouter><ApplicationSettingsPage /></MemoryRouter>);
  expect(await screen.findByRole('link', { name: 'Create a project first' })).toHaveAttribute('href', '/');
  expect(screen.queryByRole('button', { name: /create.*key/i })).toBeNull();
});
