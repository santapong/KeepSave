import { beforeEach, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ProjectAPIKeysPanel } from './ProjectAPIKeysPanel';
import { createAPIKey, deleteAPIKey, getKeySafety, listAPIKeys, previewAPIKey } from '../api/client';
import type { APIKey } from '../types';

vi.mock('../api/client', () => ({
  createAPIKey: vi.fn(), deleteAPIKey: vi.fn(), getKeySafety: vi.fn(), listAPIKeys: vi.fn(), previewAPIKey: vi.fn(),
}));

const key: APIKey = {
  project_id: 'a', id: 'id', name: 'importer', user_id: 'uid', environment: 'alpha',
  scopes: ['read:IMPORT_*'], created_at: '2026-12-27T00:00:00Z', expires_at: '2026-12-28T00:00:00Z',
};
const one = { matches: [{ environment: 'alpha', key: 'IMPORT_TOKEN' }], truncated: false };
beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(listAPIKeys).mockResolvedValue([]);
  vi.mocked(getKeySafety).mockResolvedValue({ reports_supported: true, reports: [] });
  vi.mocked(previewAPIKey).mockResolvedValue(one);
  vi.mocked(createAPIKey).mockImplementation(async (name, project_id, scopes, environment, expires_at) => ({
    raw_key: 'only-once-test-value', api_key: { ...key, name, project_id, scopes, environment, expires_at },
  }));
  vi.mocked(deleteAPIKey).mockResolvedValue(undefined);
});

async function start() {
  const tree = render(<ProjectAPIKeysPanel projectId="a" />);
  await waitFor(() => expect(screen.getByRole('button', { name: 'Create API Key' })).toBeEnabled());
  click('Create API Key');
  fireEvent.change(screen.getByLabelText('Key name'), { target: { value: 'importer' } });
  return tree;
}
function click(name: string) { fireEvent.click(screen.getByRole('button', { name })); }

it('opens the real panel, reviews a prefix and issues only the reviewed Alpha grant once', async () => {
  await start();
  expect(screen.getByLabelText('Alpha')).toBeChecked();
  expect(screen.getByLabelText('Read')).toBeChecked();
  fireEvent.click(screen.getByLabelText('Name prefix'));
  fireEvent.change(screen.getByLabelText('Prefix'), { target: { value: 'IMPORT_' } });
  click('Preview access');
  expect(await screen.findByText('IMPORT_TOKEN')).toBeVisible();
  expect(previewAPIKey).toHaveBeenCalledWith('a', ['read:IMPORT_*'], 'alpha');
  expect(screen.queryByText(/Unrestricted actions also apply/)).toBeNull();
  expect(createAPIKey).not.toHaveBeenCalled();
  expect(screen.getByRole('button', { name: 'Create key' })).toBeDisabled();
  fireEvent.click(screen.getByLabelText(/I reviewed/));
  const before = Date.now();
  const issue = screen.getByRole('button', { name: 'Create key' });
  fireEvent.click(issue); fireEvent.click(issue);
  expect(await screen.findByText('Key created')).toBeVisible();
  expect(createAPIKey).toHaveBeenCalledTimes(1);
  const args = vi.mocked(createAPIKey).mock.calls[0];
  expect(args.slice(0, 4)).toEqual(['importer', 'a', ['read:IMPORT_*'], 'alpha']);
  expect(Date.parse(args[4]!) % 1000).toBe(0);
  expect(Math.abs(Date.parse(args[4]!) - before - 86_400_000)).toBeLessThan(5_000);
  expect(document.body.innerText ?? document.body.textContent).not.toContain('only-once-test-value');
  expect(JSON.stringify([sessionStorage, localStorage])).not.toContain('only-once-test-value');
  click('Done');
  expect(screen.queryByText('Key created')).toBeNull();
});

it('discards stale previews, prevents invalid wildcards and resets on cancellation or project change', async () => {
  const tree = await start();
  const input = screen.getByLabelText('Secret names');
  fireEvent.change(input, { target: { value: '*' } });
  expect(screen.getByRole('button', { name: 'Preview access' })).toBeDisabled();
  fireEvent.change(input, { target: { value: 'TOKEN\nURL\nTOKEN' } });
  click('Preview access');
  await screen.findByText('IMPORT_TOKEN');
  expect(previewAPIKey).toHaveBeenCalledWith('a', ['read:TOKEN', 'read:URL'], 'alpha');
  fireEvent.click(screen.getByLabelText('UAT'));
  expect(screen.queryByRole('button', { name: 'Create key' })).toBeNull();
  click('Cancel');
  click('Create API Key');
  expect(screen.getByLabelText('Alpha')).toBeChecked();
  expect(screen.getByLabelText('Key name')).toHaveValue('');
  tree.rerender(<ProjectAPIKeysPanel projectId="b" />);
  expect(await screen.findByRole('button', { name: 'Create API Key' })).toBeVisible();
  expect(createAPIKey).not.toHaveBeenCalled();
});

it('requires a deliberate broad grant and omits the environment marker on the wire', async () => {
  await start();
  fireEvent.click(screen.getByLabelText('All environments'));
  fireEvent.click(screen.getByLabelText('All keys'));
  fireEvent.click(screen.getByLabelText('Write'));
  click('Preview access');
  await screen.findByText('IMPORT_TOKEN');
  expect(previewAPIKey).toHaveBeenCalledWith('a', ['read', 'write'], undefined);
  expect(screen.getByText(/Unrestricted actions also apply/)).toBeVisible();
  expect(screen.getByRole('button', { name: 'Create key' })).toBeDisabled();
  fireEvent.click(screen.getByLabelText(/I reviewed/));
  click('Create key');
  await waitFor(() => expect(createAPIKey).toHaveBeenCalledWith('importer', 'a', ['read', 'write'], undefined, expect.any(String)));
  expect(await screen.findByText('Key created')).toBeVisible();
});

it('keeps cached copies and provider rotation separate from a confirmed revocation', async () => {
  vi.mocked(listAPIKeys).mockResolvedValue([key]);
  vi.mocked(getKeySafety).mockResolvedValue({ reports_supported: true, reports: [
    { key_id: key.id, status: 'provider_rejected', reported_at: key.created_at },
  ], encryption: { sealed_revisions: 268435456, warning_at: 268435456, rotation_recommended: true } });
  render(<ProjectAPIKeysPanel projectId="a" />);
  await screen.findByText('Provider rejected token');
  expect(screen.getByText(/Rotation recommended/)).toBeVisible();
  click('Revoke importer');
  fireEvent.change(await screen.findByPlaceholderText('importer'), { target: { value: 'importer' } });
  click('Revoke key');
  expect(await screen.findByText('Vault access revoked')).toBeVisible();
  expect(deleteAPIKey).toHaveBeenCalledWith('id');
  expect(screen.getByText(/Clear cached/)).toBeVisible();
  expect(screen.getByText(/Rotate the provider/)).toBeVisible();
  expect(screen.queryByText('Provider rejected token')).toBeNull();
});

it('does not echo backend failures or retry a possibly committed create', async () => {
  vi.mocked(createAPIKey).mockRejectedValue(new Error('private-canary'));
  await start();
  fireEvent.change(screen.getByLabelText('Secret names'), { target: { value: 'IMPORT_TOKEN' } });
  click('Preview access');
  await screen.findByText('IMPORT_TOKEN');
  click('Create key');
  expect(await screen.findByText(/could not confirm/i)).toBeVisible();
  expect(screen.queryByText(/private-canary/)).toBeNull();
  expect(screen.queryByRole('button', { name: 'Create key' })).toBeNull();
  expect(createAPIKey).toHaveBeenCalledTimes(1);
});

async function issueExact() {
  await start();
  fireEvent.change(screen.getByLabelText('Secret names'), { target: { value: 'IMPORT_TOKEN' } });
  click('Preview access');
  await screen.findByText('IMPORT_TOKEN');
  click('Create key');
}

it.each([
  { project_id: 'other' }, { name: 'changed' }, { environment: undefined },
  { scopes: ['read'] }, { scopes: ['read:IMPORT_TOKEN', 'write'] }, { expires_at: '2099-01-01T00:00:00Z' },
])('withholds the key if the returned grant differs from review %o', async delta => {
  vi.mocked(createAPIKey).mockImplementation(async (name, project_id, scopes, environment, expires_at) => ({
    raw_key: 'not-for-display', api_key: { ...key, name, project_id, scopes, environment, expires_at, ...delta },
  }));
  await issueExact();
  expect(await screen.findByText(/could not confirm/i)).toBeVisible();
  expect(screen.queryByRole('button', { name: 'Copy key' })).toBeNull();
  expect(screen.getByRole('button', { name: 'Create API Key' })).toBeDisabled();
});

it('drops one-time material when the page hides', async () => {
  await issueExact();
  await screen.findByText('Key created');
  const visibility = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
  try {
    fireEvent(document, new Event('visibilitychange'));
    expect(screen.queryByText('Key created')).toBeNull();
  } finally {
    visibility.mockRestore();
  }
});

it('never opens the copy panel for a response received in the background', async () => {
  let resolve!: (value: { raw_key: string; api_key: APIKey }) => void;
  vi.mocked(createAPIKey).mockReturnValue(new Promise(done => { resolve = done; }));
  await issueExact();
  const [name, project_id, scopes, environment, expires_at] = vi.mocked(createAPIKey).mock.calls[0];
  const visibility = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
  try {
    resolve({ raw_key: 'not-for-display', api_key: { ...key, name, project_id, scopes, environment, expires_at } });
    expect(await screen.findByText(/could not confirm/i)).toBeVisible();
    expect(screen.queryByText('Key created')).toBeNull();
  } finally {
    visibility.mockRestore();
  }
});

it('updates the active key count after storage rotation', async () => {
  vi.mocked(getKeySafety).mockResolvedValueOnce({ reports_supported: true, reports: [],
    encryption: { sealed_revisions: 45, warning_at: 268435456, rotation_recommended: false } });
  const tree = render(<ProjectAPIKeysPanel projectId="a" rotationVersion={0} />);
  expect(await screen.findByText(/45 encrypted revisions/)).toBeVisible();
  vi.mocked(getKeySafety).mockResolvedValueOnce({ reports_supported: true, reports: [],
    encryption: { sealed_revisions: 10, warning_at: 268435456, rotation_recommended: false } });
  tree.rerender(<ProjectAPIKeysPanel projectId="a" rotationVersion={1} />);
  expect(await screen.findByText(/10 encrypted revisions/)).toBeVisible();
  expect(listAPIKeys).toHaveBeenCalledTimes(1);
});

it('cannot claim success or show the checklist after an unconfirmed revocation', async () => {
  vi.mocked(listAPIKeys).mockResolvedValue([key]);
  vi.mocked(deleteAPIKey).mockRejectedValueOnce(new Error('synthetic error detail'));
  render(<ProjectAPIKeysPanel projectId="a" />);
  fireEvent.click(await screen.findByRole('button', { name: 'Revoke importer' }));
  fireEvent.change(await screen.findByPlaceholderText('importer'), { target: { value: 'importer' } });
  click('Revoke key');
  expect(await screen.findByText(/Could not confirm revocation/)).toBeVisible();
  expect(screen.queryByText('Vault access revoked')).toBeNull();
  expect(screen.getByRole('button', { name: 'Revoke importer' })).toBeDisabled();
  expect(deleteAPIKey).toHaveBeenCalledTimes(1);
  expect(screen.queryByText(/synthetic error detail/)).toBeNull();
});

it('expires the one-time display after one minute', async () => {
  const { act } = await import('@testing-library/react');
  await start();
  fireEvent.change(screen.getByLabelText('Secret names'), { target: { value: 'IMPORT_TOKEN' } });
  click('Preview access');
  await screen.findByText('IMPORT_TOKEN');
  vi.useFakeTimers();
  try {
    await act(async () => click('Create key'));
    expect(screen.getByText('Key created')).toBeVisible();
    act(() => vi.advanceTimersByTime(60_001));
    expect(screen.queryByText('Key created')).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

it('distinguishes an unrestricted account action from restricted keys already issued', async () => {
  vi.mocked(listAPIKeys).mockResolvedValue([
    { ...key, scopes: ['read'] },
    { ...key, id: 'other', environment: undefined, scopes: ['read:*'] },
    { ...key, id: 'broad', environment: undefined, scopes: ['read', 'write'] },
  ]);
  render(<ProjectAPIKeysPanel projectId="a" />);
  expect(await screen.findByText(/Account access · applications \(read, write, delete\) and activity/)).toBeVisible();
  expect(screen.getAllByText(/Account access/)).toHaveLength(1);
});
