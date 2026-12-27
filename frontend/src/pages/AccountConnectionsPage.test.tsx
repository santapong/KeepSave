import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { BrowserRouter } from 'react-router-dom';
import { beforeEach, expect, it, vi } from 'vitest';
import { AccountConnectionsPage } from './AccountConnectionsPage';
import { getAccountSessions, revokeAccountSession, invalidateBrowserSession } from '../api/client';
import { getConnections } from '../api/socialAuth';
import { getAccountMethods, getIdentityAvailability, getVerifiedContacts, removeAccountMethod } from '../api/identityPlatform';
vi.mock('../api/client', () => ({ getAccountSessions: vi.fn(), revokeAccountSession: vi.fn(), invalidateBrowserSession: vi.fn() }));
vi.mock('../api/socialAuth', () => ({ getConnections: vi.fn(), startSocialLogin: vi.fn() }));
vi.mock('../api/identityPlatform', async importOriginal => ({
  ...(await importOriginal<typeof import('../api/identityPlatform')>()),
  getIdentityAvailability: vi.fn().mockResolvedValue({ identity: false, email: false }),
  getAccountMethods: vi.fn(), getVerifiedContacts: vi.fn(), removeAccountMethod: vi.fn(),
}));
const sessions = [{ id: 'current', current: true, created_at: '2026-10-01T00:00:00Z', expires_at: '2026-10-02T00:00:00Z', status: 'active' as const, ip_address: '', user_agent: '' }];
beforeEach(() => { vi.clearAllMocks(); vi.mocked(getConnections).mockResolvedValue({ connected: [], available: { github: false, google: false } }); vi.mocked(getAccountSessions).mockResolvedValue({ sessions }); });
it('shows current session and invalidates browser state after a confirmed revoke', async () => {
 vi.mocked(revokeAccountSession).mockResolvedValue(undefined); render(<BrowserRouter><AccountConnectionsPage /></BrowserRouter>);
 fireEvent.click(await screen.findByRole('button', { name: 'Sign out' }));
 await waitFor(() => expect(invalidateBrowserSession).toHaveBeenCalledTimes(1)); expect(revokeAccountSession).toHaveBeenCalledWith('current');
});
it('keeps browser state when session revocation fails', async () => {
 vi.mocked(revokeAccountSession).mockRejectedValue(new Error('unavailable')); render(<BrowserRouter><AccountConnectionsPage /></BrowserRouter>);
 fireEvent.click(await screen.findByRole('button', { name: 'Sign out' }));
 expect(await screen.findByRole('alert')).toHaveTextContent('not been confirmed'); expect(invalidateBrowserSession).not.toHaveBeenCalled();
});

const remote = {
  ...sessions[0], id: 'other-login', current: false, ip_address: '192.0.2.5',
  user_agent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Firefox/135.0',
};
const ended = { ...remote, status: 'revoked' as const };

async function openRevokeDialog() {
  render(<BrowserRouter><AccountConnectionsPage /></BrowserRouter>);
  fireEvent.click(await screen.findByRole('button', { name: 'Revoke' }));
  return within(screen.getByRole('dialog', { name: 'Revoke this session?' }));
}

it('pins this browser, names the other client in the confirmation, and allows cancellation', async () => {
  vi.mocked(getAccountSessions).mockResolvedValueOnce({ sessions: [remote, ...sessions] });
  const dialog = await openRevokeDialog();
  expect(dialog.getByText(/Firefox on Windows signed in/)).toHaveTextContent('192.0.2.5');
  fireEvent.click(dialog.getByRole('button', { name: 'Cancel' }));
  expect(revokeAccountSession).not.toHaveBeenCalled();
  expect(screen.getAllByRole('listitem')[0]).toHaveTextContent('This browser session');
  expect(screen.getByRole('button', { name: 'Revoke' })).toHaveAccessibleDescription(/Firefox on Windows/);
});

it('keeps a confirmed remote revocation when the next read fails and retries only the read', async () => {
  vi.mocked(getAccountSessions)
    .mockResolvedValueOnce({ sessions: [remote, ...sessions] })
    .mockRejectedValueOnce(new Error('private storage diagnostic'))
    .mockResolvedValueOnce({ sessions: [ended, ...sessions] });
  vi.mocked(revokeAccountSession).mockResolvedValue(undefined);
  const dialog = await openRevokeDialog();
  fireEvent.click(dialog.getByRole('button', { name: 'Revoke session' }));
  const warning = await screen.findByRole('alert');
  expect(warning).toHaveTextContent('Session revoked');
  expect(warning).not.toHaveTextContent('private storage diagnostic');
  expect(screen.queryByRole('button', { name: 'Revoke' })).not.toBeInTheDocument();
  expect(revokeAccountSession).toHaveBeenCalledWith(remote.id);
  fireEvent.click(screen.getByRole('button', { name: 'Refresh sessions' }));
  await waitFor(() => expect(getAccountSessions).toHaveBeenCalledTimes(3));
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  fireEvent.click(screen.getByText('Past sessions (1)'));
  expect(screen.getByText('Revoked')).toBeVisible();
  expect(revokeAccountSession).toHaveBeenCalledTimes(1);
  expect(invalidateBrowserSession).not.toHaveBeenCalled();
});

it('checks current state after a lost acknowledgement before allowing a repeat', async () => {
  vi.mocked(getAccountSessions).mockResolvedValueOnce({ sessions: [remote, ...sessions] })
    .mockResolvedValueOnce({ sessions: [ended, ...sessions] });
  vi.mocked(revokeAccountSession).mockRejectedValueOnce(new Error('disconnected'));
  const dialog = await openRevokeDialog();
  fireEvent.click(dialog.getByRole('button', { name: 'Revoke session' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('not been confirmed');
  expect(screen.getByRole('button', { name: 'Revoke' })).toBeDisabled();
  expect(screen.getByRole('button', { name: 'Sign out' })).toBeEnabled();
  fireEvent.click(screen.getByRole('button', { name: 'Refresh sessions' }));
  await screen.findByText(/Session revoked/);
  expect(screen.queryByRole('button', { name: 'Revoke' })).not.toBeInTheDocument();
  expect(revokeAccountSession).toHaveBeenCalledTimes(1);
});

it('flags a contradictory read without offering a second destructive action', async () => {
  vi.mocked(getAccountSessions).mockResolvedValue({ sessions: [remote, ...sessions] });
  vi.mocked(revokeAccountSession).mockResolvedValue(undefined);
  const dialog = await openRevokeDialog();
  fireEvent.click(dialog.getByRole('button', { name: 'Revoke session' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('still shows this session as active');
  expect(screen.getByRole('button', { name: 'Revoke' })).toBeDisabled();
  expect(revokeAccountSession).toHaveBeenCalledTimes(1);
});

it('recovers from an unavailable list and discloses the server history limit', async () => {
  const past = Array.from({ length: 100 }, (_, index) => ({ ...ended, id: String(index) }));
  vi.mocked(getAccountSessions).mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ sessions: past });
  render(<BrowserRouter><AccountConnectionsPage /></BrowserRouter>);
  expect(await screen.findByRole('alert')).toHaveTextContent('Could not load your sessions');
  expect(screen.queryByText('Other active sessions')).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Refresh sessions' }));
  expect(await screen.findByText(/100 most recent/)).toHaveTextContent('Older sign-ins may still be active');
  expect(screen.queryByText('This browser session')).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Revoke' })).not.toBeInTheDocument();
});

it('refreshes sessions after a sign-in method is removed even if the method list then fails', async () => {
  vi.mocked(getIdentityAvailability).mockResolvedValueOnce({ identity: true, email: false });
  vi.mocked(getAccountMethods)
    .mockResolvedValueOnce({ methods: [{ name: 'password', usable: true }, { name: 'google', usable: true }] })
    .mockRejectedValueOnce(new Error('offline'));
  vi.mocked(getVerifiedContacts).mockResolvedValue({ contacts: [] });
  vi.mocked(removeAccountMethod).mockResolvedValue(undefined);
  vi.mocked(getAccountSessions).mockResolvedValueOnce({ sessions: [remote, ...sessions] })
    .mockResolvedValueOnce({ sessions: [ended, ...sessions] });
  render(<BrowserRouter><AccountConnectionsPage /></BrowserRouter>);
  fireEvent.click(await screen.findByRole('button', { name: 'Remove Google' }));
  fireEvent.click(screen.getByRole('button', { name: 'Remove method' }));
  await screen.findByText(/Could not refresh your sign-in methods/);
  expect(screen.getByText(/Google removed/)).toHaveTextContent('Other browser sessions have been revoked');
  expect(screen.getByText('Past sessions (1)')).toBeVisible();
  expect(screen.queryByRole('button', { name: 'Remove Google' })).not.toBeInTheDocument();
  expect(removeAccountMethod).toHaveBeenCalledTimes(1);
  expect(revokeAccountSession).not.toHaveBeenCalled();
});

it('can sign out here after another session was revoked and its readback failed', async () => {
  vi.mocked(getAccountSessions).mockResolvedValueOnce({ sessions: [...sessions, remote] })
    .mockRejectedValueOnce(new Error('refresh failed'));
  vi.mocked(revokeAccountSession).mockResolvedValue(undefined);
  const dialog = await openRevokeDialog();
  fireEvent.click(dialog.getByRole('button', { name: 'Revoke session' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Session revoked');
  fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));
  await waitFor(() => expect(invalidateBrowserSession).toHaveBeenCalledTimes(1));
  expect(revokeAccountSession).toHaveBeenNthCalledWith(2, 'current');
});

it('rechecks uncertain method removal before retrying and clears old provider confirmation', async () => {
  window.history.replaceState({}, '', '/account?connected=1&source=test');
  vi.mocked(getIdentityAvailability).mockResolvedValueOnce({ identity: true, email: false });
  vi.mocked(getConnections).mockResolvedValue({ connected: ['github'], available: { github: true, google: false } });
  vi.mocked(getAccountMethods)
    .mockResolvedValueOnce({ methods: [{ name: 'password', usable: true }, { name: 'github', usable: true }] })
    .mockResolvedValueOnce({ methods: [{ name: 'password', usable: true }] });
  vi.mocked(getVerifiedContacts).mockResolvedValue({ contacts: [] });
  vi.mocked(removeAccountMethod).mockRejectedValueOnce(new Error('disconnected'));
  render(<BrowserRouter><AccountConnectionsPage /></BrowserRouter>);
  await screen.findByText('Your sign-in connection has been saved.');
  expect(window.location.search).toBe('?source=test');
  fireEvent.click(screen.getByRole('button', { name: 'Remove GitHub' }));
  fireEvent.click(screen.getByRole('button', { name: 'Remove method' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Removal could not be confirmed');
  expect(screen.getByRole('button', { name: 'Remove GitHub' })).toBeDisabled();
  fireEvent.click(screen.getByRole('button', { name: 'Refresh sign-in methods' }));
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Remove GitHub' })).not.toBeInTheDocument());
  expect(screen.queryByText('Your sign-in connection has been saved.')).not.toBeInTheDocument();
  expect(removeAccountMethod).toHaveBeenCalledTimes(1);
  expect(getAccountSessions).toHaveBeenCalledTimes(2);
  window.history.replaceState({}, '', '/');
});
