import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { BrowserRouter, MemoryRouter, useNavigate } from 'react-router-dom';
import { LoginPage } from './LoginPage';

vi.mock('../api/client', () => ({
  login: vi.fn(),
}));

vi.mock('../api/socialAuth', () => ({ getProviders: vi.fn().mockResolvedValue({ github: false, google: false }), startSocialLogin: vi.fn() }));

import { login as apiLogin } from '../api/client';

describe('LoginPage', () => {
  const mockOnLogin = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
  });

  function renderLogin() {
    return render(
      <BrowserRouter>
        <LoginPage onLogin={mockOnLogin} />
      </BrowserRouter>
    );
  }

  it('renders login form', () => {
    renderLogin();
    expect(screen.getByText(/your orbit/i)).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Sign in' })).toBeInTheDocument();
    expect(screen.getByLabelText(/email/i)).toBeInTheDocument();
    expect(screen.getByLabelText('Password', { exact: true })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /enter the vault/i })).toBeInTheDocument();
  });

  it('remasks revealed input on page hide, backgrounding and submit', async () => {
    renderLogin();
    const password = screen.getByLabelText('Password', { exact: true });
    fireEvent.change(password, { target: { value: 'only-a-test-input' } });
    fireEvent.change(screen.getByLabelText(/email/i), { target: { value: 'test@example.invalid' } });
    const reveal = () => fireEvent.click(screen.getByRole('button', { name: 'Show password' }));
    reveal();
    expect(password).toHaveAttribute('type', 'text');
    fireEvent(window, new Event('pagehide'));
    expect(password).toHaveAttribute('type', 'password');
    reveal();
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    try { fireEvent(document, new Event('visibilitychange')); } finally { hidden.mockRestore(); }
    expect(password).toHaveAttribute('type', 'password');
    expect(password).toHaveValue('only-a-test-input');
    reveal();
    vi.mocked(apiLogin).mockRejectedValueOnce(new Error('Retry sign in'));
    fireEvent.click(screen.getByRole('button', { name: /enter the vault/i }));
    await screen.findByRole('alert');
    expect(password).toHaveAttribute('type', 'password');
  });

  it('preserves entered credentials when switching appearance', async () => {
    const user = userEvent.setup();
    renderLogin();
    const email = screen.getByLabelText(/email/i);
    const password = screen.getByLabelText('Password', { exact: true });
    await user.type(email, 'local@example.invalid');
    await user.type(password, 'example-input-only');
    const before = document.documentElement.dataset.theme;
    await user.click(screen.getByRole('button', { name: /Switch to (light|dark) mode/ }));
    expect(document.documentElement.dataset.theme).not.toBe(before);
    expect(email).toHaveValue('local@example.invalid');
    expect(password).toHaveValue('example-input-only');
  });

  it('ignores a late sign-in after the form has been left', async () => {
    let resolve!: (response: Awaited<ReturnType<typeof apiLogin>>) => void;
    vi.mocked(apiLogin).mockImplementationOnce(() => new Promise(done => { resolve = done; }));
    const view = renderLogin();
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'test@example.invalid' } });
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'input-only' } });
    fireEvent.click(screen.getByRole('button', { name: /enter the vault/i }));
    view.unmount();
    await act(async () => resolve({ user: { id: 'id', email: 'test@example.invalid', created_at: '', updated_at: '' }, token: 'test' }));
    expect(mockOnLogin).not.toHaveBeenCalled();
    expect(vi.mocked(apiLogin).mock.calls[0][2]?.aborted).toBe(true);
  });

  it('allows retry after a same-route navigation and Back during sign-in', async () => {
    let resolve!: (response: Awaited<ReturnType<typeof apiLogin>>) => void;
    vi.mocked(apiLogin).mockImplementationOnce(() => new Promise(done => { resolve = done; }));
    function Navigation() {
      const navigate = useNavigate();
      return <>
        <button onClick={() => navigate('/login#sign-in')}>Change hash</button>
        <button onClick={() => navigate(-1)}>Back</button>
      </>;
    }
    render(<MemoryRouter initialEntries={['/login']}><LoginPage onLogin={mockOnLogin} /><Navigation /></MemoryRouter>);
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'test@example.invalid' } });
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'input-only' } });
    const submit = screen.getByRole('button', { name: /enter the vault/i });
    fireEvent.click(submit);
    expect(submit).toBeDisabled();
    fireEvent.click(screen.getByText('Change hash'));
    expect(submit).toBeEnabled();
    expect(vi.mocked(apiLogin).mock.calls[0][2]?.aborted).toBe(true);
    fireEvent.click(screen.getByText('Back'));
    await act(async () => resolve({ user: { id: 'id', email: 'test@example.invalid', created_at: '', updated_at: '' }, token: 'test' }));
    expect(mockOnLogin).not.toHaveBeenCalled();
    expect(submit).toBeEnabled();
  });

  it('calls onLogin on successful login', async () => {
    const user = userEvent.setup();
    const mockUser = { id: '1', email: 'test@test.com', created_at: '', updated_at: '' };
    (apiLogin as ReturnType<typeof vi.fn>).mockResolvedValue({
      user: mockUser,
      token: 'jwt-token',
    });

    renderLogin();

    await user.type(screen.getByLabelText(/email/i), 'test@test.com');
    await user.type(screen.getByLabelText('Password', { exact: true }), 'password123');
    await user.click(screen.getByRole('button', { name: /enter the vault/i }));

    await waitFor(() => {
      expect(mockOnLogin).toHaveBeenCalledWith(mockUser, 'jwt-token');
    });
  });

  it('shows error message on failed login', async () => {
    const user = userEvent.setup();
    (apiLogin as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('invalid credentials'));

    renderLogin();

    await user.type(screen.getByLabelText(/email/i), 'bad@test.com');
    await user.type(screen.getByLabelText('Password', { exact: true }), 'wrongpass');
    await user.click(screen.getByRole('button', { name: /enter the vault/i }));

    await waitFor(() => {
      expect(screen.getByText('invalid credentials')).toBeInTheDocument();
    });
  });

  it('has link to register page', () => {
    renderLogin();
    expect(screen.getByText(/open an account/i)).toBeInTheDocument();
  });
});
