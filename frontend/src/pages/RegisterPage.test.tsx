import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { register } from '../api/client';
import { RegisterPage } from './RegisterPage';

vi.mock('../api/client', () => ({ register: vi.fn() }));
vi.mock('three', () => ({ WebGLRenderer: class { constructor() { throw new Error('no graphics'); } } }));
vi.mock('animejs', () => ({ animate: vi.fn() }));

afterEach(() => { cleanup(); vi.clearAllMocks(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it('keeps signup independent of animation and exposes password requirements before submitting', async () => {
  let show: () => void;
  vi.stubGlobal('IntersectionObserver', class {
    constructor(callback: (items: { isIntersecting: boolean }[]) => void) {
      show = () => callback([{ isIntersecting: true }]);
    }
    observe() {} disconnect() {}
  });
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ width: 620, height: 300 } as DOMRect);
  const onLogin = vi.fn();
  render(<MemoryRouter><RegisterPage onLogin={onLogin} /></MemoryRouter>);
  expect(screen.getByRole('heading', { level: 1, name: 'Create account' })).toBeVisible();
  expect(screen.getByRole('link', { name: 'Skip to form' })).toHaveAttribute('href', '#' + screen.getByRole('main').id);
  const input = screen.getByLabelText('Password');
  expect(input).toHaveAccessibleDescription(/uppercase.*lowercase.*number.*symbol/i);
  const address = 'signup@example.invalid';
  const sample = 'Form-demo-1!';
  fireEvent.change(screen.getByLabelText('Email'), { target: { value: address } });
  fireEvent.change(input, { target: { value: sample } });
  fireEvent.change(screen.getByLabelText('Confirm password'), { target: { value: sample } });
  fireEvent.click(screen.getByRole('button', { name: 'Play animation' }));
  act(() => show());
  expect(await screen.findByText(/WebGL unavailable/)).toBeInTheDocument();
  expect(input).toHaveValue(sample);
  expect(input).toHaveAttribute('type', 'password');
  expect(screen.getByLabelText('Confirm password')).toHaveValue(sample);
  expect(register).not.toHaveBeenCalled();
  vi.mocked(register).mockRejectedValueOnce(new Error('Example response'));
  const submit = screen.getByRole('button', { name: 'Create account' });
  fireEvent.click(submit);
  fireEvent.click(submit);
  await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Example response'));
  expect(register).toHaveBeenCalledTimes(1);
  expect(register).toHaveBeenCalledWith(address, sample, expect.any(AbortSignal));
  expect(onLogin).not.toHaveBeenCalled();
});

it('discards late registration after navigation without adopting the response', async () => {
  const onLogin = vi.fn();
  let resolve!: (response: Awaited<ReturnType<typeof register>>) => void;
  vi.mocked(register).mockImplementationOnce(() => new Promise(done => { resolve = done; }));
  const view = render(<MemoryRouter><RegisterPage onLogin={onLogin} /></MemoryRouter>);
  fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'app@example.invalid' } });
  for (const label of ['Password', 'Confirm password']) {
    fireEvent.change(screen.getByLabelText(label), { target: { value: 'Form-demo-1!' } });
  }
  fireEvent.click(screen.getByRole('button', { name: 'Create account' }));
  view.unmount();
  await act(async () => resolve({ user: { id: 'id', email: 'app@example.invalid', created_at: '', updated_at: '' }, token: 'test' }));
  expect(onLogin).not.toHaveBeenCalled();
  expect(vi.mocked(register).mock.calls[0][2]?.aborted).toBe(true);
});
