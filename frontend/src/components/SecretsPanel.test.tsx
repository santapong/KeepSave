import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { SecretsPanel } from './SecretsPanel';

vi.mock('../hooks/useCapabilities', () => ({ useCapabilities: () => ({ enabled: (name: string) => name === 'secret_history' }) }));

let finishRestore: () => void;
vi.mock('./SecretHistoryPanel', () => ({
  SecretHistoryPanel: ({ onRestored }: { onRestored: () => void }) => (
    <button onClick={() => { finishRestore = onRestored; }}>Start pending restore</button>
  ),
}));

vi.mock('../api/client', () => ({
  listSecrets: vi.fn(),
  createSecret: vi.fn(),
  updateSecret: vi.fn(),
  deleteSecret: vi.fn(),
}));

import { listSecrets, createSecret, updateSecret, deleteSecret } from '../api/client';

const mockSecrets = [
  {
    id: 's1',
    project_id: 'p1',
    environment_id: 'e1',
    key: 'DATABASE_URL',
    value: 'postgres://localhost/db',
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
  },
  {
    id: 's2',
    project_id: 'p1',
    environment_id: 'e1',
    key: 'API_KEY',
    value: 'secret-value',
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
  },
];

describe('SecretsPanel', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (listSecrets as ReturnType<typeof vi.fn>).mockResolvedValue(mockSecrets);
    (createSecret as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: 's3',
      project_id: 'p1',
      environment_id: 'e1',
      key: 'NEW_KEY',
      value: 'new-value',
      created_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-01T00:00:00Z',
    });
  });

  it('renders environment tabs', async () => {
    render(<SecretsPanel projectId="p1" />);
    expect(screen.getByText('alpha')).toBeInTheDocument();
    expect(screen.getByText('uat')).toBeInTheDocument();
    expect(screen.getByText('prod')).toBeInTheDocument();
  });

  it('loads and displays secrets', async () => {
    render(<SecretsPanel projectId="p1" />);
    await waitFor(() => {
      expect(screen.getByText('DATABASE_URL')).toBeInTheDocument();
      expect(screen.getByText('API_KEY')).toBeInTheDocument();
    });
    expect(listSecrets).toHaveBeenCalledWith('p1', 'alpha');
  });

  it('switches environments when tab is clicked', async () => {
    const user = userEvent.setup();
    render(<SecretsPanel projectId="p1" />);

    await waitFor(() => {
      expect(screen.getByText('DATABASE_URL')).toBeInTheDocument();
    });

    await user.click(screen.getByText('uat'));
    expect(listSecrets).toHaveBeenCalledWith('p1', 'uat');
  });

  it('reveals and hides secret values', async () => {
    const user = userEvent.setup();
    render(<SecretsPanel projectId="p1" />);

    await waitFor(() => {
      expect(screen.getByText('DATABASE_URL')).toBeInTheDocument();
    });

    const revealButtons = screen.getAllByTitle('Reveal value');
    await user.click(revealButtons[0]);

    expect(screen.getByText('postgres://localhost/db')).toBeInTheDocument();

    await user.click(screen.getByTitle('Hide value'));
    expect(screen.queryByText('postgres://localhost/db')).not.toBeInTheDocument();
  });

  it('shows add secret form and creates secret', async () => {
    const user = userEvent.setup();
    render(<SecretsPanel projectId="p1" />);

    await waitFor(() => {
      expect(screen.getByText('DATABASE_URL')).toBeInTheDocument();
    });

    await user.click(screen.getByText('Add Secret'));

    const keyInput = screen.getByPlaceholderText('e.g. DATABASE_URL');
    const valueInput = screen.getByPlaceholderText('Enter the secret value');

    await user.type(keyInput, 'NEW_KEY');
    await user.type(valueInput, 'new-value');
    await user.click(screen.getByText('Save'));

    expect(createSecret).toHaveBeenCalledWith('p1', 'NEW_KEY', 'new-value', 'alpha');
  });

  it('displays empty state when no secrets', async () => {
    (listSecrets as ReturnType<typeof vi.fn>).mockResolvedValue([]);
    render(<SecretsPanel projectId="p1" />);

    await waitFor(() => {
      expect(screen.getByText(/No secrets in ALPHA/)).toBeInTheDocument();
    });
  });

  it('displays error when loading fails', async () => {
    (listSecrets as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('Network error'));
    render(<SecretsPanel projectId="p1" />);

    await waitFor(() => {
      expect(screen.getByText('Network error')).toBeInTheDocument();
    });
  });

  // FE-F04: revealed secrets must auto-hide when the tab is switched away.
  it('re-masks revealed secrets when the document becomes hidden', async () => {
    const user = userEvent.setup();
    render(<SecretsPanel projectId="p1" />);

    await waitFor(() => {
      expect(screen.getByText('DATABASE_URL')).toBeInTheDocument();
    });

    const revealButtons = screen.getAllByTitle('Reveal value');
    await user.click(revealButtons[0]);
    expect(screen.getByText('postgres://localhost/db')).toBeInTheDocument();

    // Simulate the tab going to the background.
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => 'hidden',
    });
    document.dispatchEvent(new Event('visibilitychange'));

    await waitFor(() => {
      expect(screen.queryByText('postgres://localhost/db')).not.toBeInTheDocument();
    });

    // Restore for other tests.
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => 'visible',
    });
  });
  it('keeps the latest environment when an older request finishes late', async () => {
    let finishAlpha!: (rows: typeof mockSecrets) => void;
    vi.mocked(listSecrets).mockImplementationOnce(() => new Promise((resolve) => { finishAlpha = resolve; }));
    vi.mocked(listSecrets).mockResolvedValueOnce([{ ...mockSecrets[0], id: 'uat-id', key: 'UAT_ONLY' }]);
    const user = userEvent.setup();
    render(<SecretsPanel projectId="p1" />);
    await user.click(screen.getByRole('button', { name: 'uat', exact: true }));
    await screen.findByText('UAT_ONLY');
    finishAlpha(mockSecrets);
    await waitFor(() => expect(screen.queryByText('DATABASE_URL')).not.toBeInTheDocument());
    expect(screen.getByText('UAT_ONLY')).toBeInTheDocument();
  });

  it('disables competing mutations until an update is acknowledged', async () => {
    let finishUpdate!: () => void;
    vi.mocked(updateSecret).mockImplementationOnce(() => new Promise((resolve) => { finishUpdate = () => resolve(mockSecrets[0]); }));
    const user = userEvent.setup();
    render(<SecretsPanel projectId="p1" />);
    await screen.findByText('DATABASE_URL');
    await user.click(screen.getAllByTitle('Edit value')[0]);
    await user.clear(screen.getByLabelText('New secret value'));
    await user.type(screen.getByLabelText('New secret value'), crypto.randomUUID());
    await user.click(screen.getByRole('button', { name: 'Save', exact: true }));
    expect(screen.getByRole('button', { name: 'Save', exact: true })).toBeDisabled();
    for (const button of screen.getAllByTitle('Edit value')) expect(button).toBeDisabled();
    for (const button of screen.getAllByTitle('Delete secret')) expect(button).toBeDisabled();
    expect(screen.getByRole('button', { name: 'uat', exact: true })).toBeDisabled();
    finishUpdate();
    await waitFor(() => expect(screen.getAllByTitle('Edit value')[0]).not.toBeDisabled());
  });

  it('masks all values when the filter changes, even across equal-sized result sets', async () => {
    const user = userEvent.setup();
    render(<SecretsPanel projectId="p1" />);
    const filter = await screen.findByRole('searchbox', { name: 'Filter secrets by key' });
    await user.type(filter, 'DATABASE');
    await user.click(screen.getByRole('button', { name: 'Reveal All' }));
    expect(screen.getByText('postgres://localhost/db')).toBeVisible();
    await user.clear(filter);
    await user.type(filter, 'API');
    expect(screen.getByRole('button', { name: 'Reveal All' })).toBeEnabled();
    expect(screen.queryByText('secret-value')).toBeNull();
    await user.type(filter, '_MISSING');
    expect(screen.getByRole('button', { name: 'Reveal All' })).toBeDisabled();
    await user.click(screen.getByRole('button', { name: 'Clear secret filter' }));
    expect(screen.queryByText('postgres://localhost/db')).toBeNull();
    expect(listSecrets).toHaveBeenCalledTimes(1);
  });

  it('clears a cancelled add draft, including the toolbar cancel path', async () => {
    const user = userEvent.setup();
    render(<SecretsPanel projectId="p1" />);
    await screen.findByText('DATABASE_URL');
    await user.click(screen.getByText('Add Secret'));
    await user.type(screen.getByLabelText('Key'), 'NEW');
    await user.type(screen.getByLabelText('Value'), 'private-draft');
    await user.click(screen.getByRole('button', { name: 'Cancel add secret' }));
    await user.click(screen.getByText('Add Secret'));
    expect(screen.getByLabelText('Key')).toHaveValue('');
    expect(screen.getByLabelText('Value')).toHaveValue('');
    expect(createSecret).not.toHaveBeenCalled();
  });

  it('clears reveals and edit drafts on escape, filtering and environment changes', async () => {
    const user = userEvent.setup();
    render(<SecretsPanel projectId="p1" />);
    const edit = await screen.findByRole('button', { name: 'Edit API_KEY' });
    await user.click(screen.getByRole('button', { name: 'Reveal DATABASE_URL' }));
    await user.click(edit);
    expect(screen.queryByText('postgres://localhost/db')).toBeNull();
    expect(screen.getByLabelText('New secret value')).toHaveValue('');
    await user.type(screen.getByLabelText('New secret value'), 'draft{Escape}');
    expect(screen.queryByLabelText('New secret value')).toBeNull();
    await user.click(edit);
    await user.type(screen.getByLabelText('New secret value'), 'draft');
    await user.type(screen.getByRole('searchbox'), 'API');
    expect(screen.queryByLabelText('New secret value')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Reveal API_KEY' }));
    await user.click(screen.getByRole('button', { name: 'uat' }));
    await screen.findByText('DATABASE_URL');
    expect(screen.queryByText('secret-value')).toBeNull();
    expect(screen.getByRole('searchbox')).toHaveValue('');
    expect(updateSecret).not.toHaveBeenCalled();
  });

  it('deletes only the confirmed revision and keeps a newer secret on conflict', async () => {
    const user = userEvent.setup();
    vi.mocked(listSecrets).mockResolvedValueOnce([{ ...mockSecrets[1], revision: 2 }]);
    vi.mocked(deleteSecret).mockRejectedValueOnce(new Error('This secret changed. Reload and review its latest revision before deleting.'));
    render(<SecretsPanel projectId="p1" />);
    await user.click(await screen.findByRole('button', { name: 'Delete API_KEY' }));
    expect(screen.getByRole('dialog')).toHaveTextContent('revision 2');
    await user.type(screen.getByPlaceholderText('API_KEY'), 'API_KEY');
    await user.click(screen.getByRole('button', { name: 'Delete secret' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('This secret changed');
    expect(deleteSecret).toHaveBeenCalledTimes(1);
    expect(deleteSecret).toHaveBeenCalledWith('p1', 's2', 2);
    expect(screen.getByText('API_KEY')).toBeVisible();
    expect(screen.queryByText('secret-value')).toBeNull();
  });

  it('keeps the masked draft on conflict but never silently retries against a newer revision', async () => {
    const user = userEvent.setup();
    vi.mocked(listSecrets).mockResolvedValueOnce([{ ...mockSecrets[1], revision: 1 }])
      .mockResolvedValueOnce([{ ...mockSecrets[1], revision: 2 }]);
    vi.mocked(updateSecret).mockRejectedValueOnce(new Error('This secret changed.'));
    render(<SecretsPanel projectId="p1" />);
    await user.click(await screen.findByRole('button', { name: 'Edit API_KEY' }));
    await user.type(screen.getByLabelText('New secret value'), 'guarded');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('This secret changed.');
    expect(screen.getByLabelText('New secret value')).toHaveAttribute('type', 'password');
    expect(screen.getByLabelText('New secret value')).toHaveValue('guarded');
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    await screen.findByText('API_KEY');
    expect(screen.queryByLabelText('New secret value')).toBeNull();
    expect(updateSecret).toHaveBeenCalledExactlyOnceWith('p1', 's2', 'guarded', 1);
  });

  it('ignores a late restore callback after leaving the original environment', async () => {
    const user = userEvent.setup();
    vi.mocked(listSecrets).mockResolvedValueOnce([{ ...mockSecrets[1], revision: 2 }])
      .mockResolvedValueOnce([{ ...mockSecrets[0], id: 'uat', key: 'UAT_ONLY' }]);
    render(<SecretsPanel projectId="p1" />);
    await user.click(await screen.findByRole('button', { name: 'History for API_KEY' }));
    await user.click(screen.getByText('Start pending restore'));
    await user.click(screen.getByRole('button', { name: 'uat', exact: true }));
    await screen.findByText('UAT_ONLY');
    finishRestore();
    expect(listSecrets).toHaveBeenCalledTimes(2);
    expect(screen.getByText('UAT_ONLY')).toBeVisible();
  });
});
