import { beforeEach, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { ApplicationDashboardPage } from './ApplicationDashboardPage';
import { listApplications, toggleApplicationFavorite, updateApplication } from '../api/client';

vi.mock('../api/client', () => ({ listApplications: vi.fn(), toggleApplicationFavorite: vi.fn(), updateApplication: vi.fn() }));

const app = { id: 'a', owner_id: 'owner', name: 'Daily Alerts', category: 'General', icon: 'A',
  url: 'https://example.invalid/alerts', description: 'Test link', created_at: '2026-01-01', updated_at: '2026-01-02', is_favorite: false };
const result = { applications: [app], total: 1, categories: ['General'], offset: 0, limit: 50 };
function mount() { render(<MemoryRouter><ApplicationDashboardPage /></MemoryRouter>); }
beforeEach(() => { vi.resetAllMocks(); vi.mocked(listApplications).mockResolvedValue(result); });

it('keeps project settings reachable and distinguishes a failed directory from an empty one', async () => {
  vi.mocked(listApplications).mockRejectedValueOnce(new Error('internal detail'));
  mount();
  expect(await screen.findByRole('alert')).toHaveTextContent('Application directory unavailable');
  expect(screen.queryByText('No applications registered')).toBeNull();
  expect(screen.queryByText('internal detail')).toBeNull();
  expect(screen.getByRole('link', { name: 'Settings & API' })).toHaveAttribute('href', '/applications/settings');
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(await screen.findByRole('link', { name: 'Daily Alerts' })).toHaveAttribute('href', app.url);
  expect(screen.queryByText('Active')).toBeNull();
});

it('keeps older malformed metadata inert and reports a successful favorite', async () => {
  vi.mocked(listApplications).mockResolvedValueOnce({ ...result, applications: [
    { ...app, url: 'https://unexpected.invalid/?token=synthetic', icon: 'data:image/png;base64,invalid' },
  ] });
  vi.mocked(toggleApplicationFavorite).mockResolvedValue(true);
  mount();
  await screen.findByText('Daily Alerts');
  expect(screen.queryByRole('link', { name: 'Daily Alerts' })).toBeNull();
  expect(screen.queryByRole('img', { name: 'Daily Alerts' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'App Assistant' }));
  fireEvent.change(screen.getByLabelText('Search saved applications'), { target: { value: 'List apps' } });
  fireEvent.click(screen.getByRole('button', { name: 'Ask' }));
  expect(screen.getByRole('log')).toHaveTextContent('Visible applications (1)');
  expect(screen.getByRole('log')).not.toHaveTextContent('unexpected.invalid');
  expect(screen.getByRole('log')).not.toHaveTextContent('data:image');
  fireEvent.click(screen.getByRole('button', { name: 'Close' }));
  fireEvent.click(screen.getByRole('button', { name: 'Favorite Daily Alerts' }));
  expect(await screen.findByRole('button', { name: 'Favorite Daily Alerts', pressed: true })).toBeEnabled();
});

it('prevents a slow save from dismissing a different draft', async () => {
  let saved!: (value: typeof app) => void;
  vi.mocked(updateApplication).mockReturnValueOnce(new Promise(resolve => { saved = resolve; }));
  mount();
  fireEvent.click(await screen.findByRole('button', { name: 'Edit Daily Alerts' }));
  const dialog = await screen.findByRole('dialog');
  fireEvent.click(within(dialog).getByRole('button', { name: 'Update Application' }));
  expect(updateApplication).toHaveBeenCalledTimes(1);
  fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }));
  expect(screen.getByRole('dialog')).toBeVisible();
  expect(within(dialog).getByLabelText('Name')).toBeDisabled();
  await act(async () => saved(app));
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('refreshes current filters if the user searches while a favorite is pending', async () => {
  let favorite!: (value: boolean) => void;
  let stale!: (value: typeof result) => void;
  vi.mocked(toggleApplicationFavorite).mockReturnValueOnce(new Promise(resolve => { favorite = resolve; }));
  vi.mocked(listApplications).mockResolvedValueOnce(result)
    .mockReturnValueOnce(new Promise(resolve => { stale = resolve; }))
    .mockResolvedValueOnce({ ...result, applications: [{ ...app, is_favorite: true }] });
  mount();
  fireEvent.click(await screen.findByRole('button', { name: 'Favorite Daily Alerts' }));
  fireEvent.change(screen.getByLabelText('Search applications'), { target: { value: 'Daily' } });
  await waitFor(() => expect(listApplications).toHaveBeenCalledTimes(2));
  await act(async () => favorite(true));
  expect(await screen.findByRole('button', { name: 'Favorite Daily Alerts', pressed: true })).toBeEnabled();
  await act(async () => stale(result));
  expect(listApplications).toHaveBeenLastCalledWith('Daily', 'All', 50, 0);
  expect(screen.getByRole('button', { name: 'Favorite Daily Alerts' })).toHaveAttribute('aria-pressed', 'true');
});
