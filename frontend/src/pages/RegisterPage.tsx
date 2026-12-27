import { useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { register as apiRegister } from '../api/client';
import { BlackHoleScene } from '../components/cosmic/BlackHoleScene';
import { AuthShell } from '../components/auth/AuthShell';
import { ArrowRight, ArrowUpRight } from '@/components/icons';
import { usePasswordAttempt } from '../hooks/usePasswordAttempt';
import type { User } from '../types';

interface RegisterPageProps {
  onLogin: (user: User, token: string) => void;
}

export function RegisterPage({ onLogin }: RegisterPageProps) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState('');
  const { loading, submit } = usePasswordAttempt();

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (loading) return;
    setError('');
    if (password !== confirm) {
      setError('Passwords do not match');
      return;
    }
    await submit(
      signal => apiRegister(email, password, signal),
      result => onLogin(result.user, result.token),
      error => setError(error instanceof Error ? error.message : 'Registration failed'),
    );
  }

  return (
    <AuthShell signupScene={<BlackHoleScene />}>
      <h1 className="ks-signup-heading">Create account</h1>
      <p className="ks-auth-lead">Set up your KeepSave workspace.</p>
      {error && <div className="ks-auth-error" role="alert">{error}</div>}
      <form className="ks-auth-form" aria-busy={loading} onSubmit={handleSubmit}>
        <label htmlFor="register-email">Email</label>
        <input id="register-email" autoComplete="username" type="email" value={email}
          onChange={e => setEmail(e.target.value)} placeholder="you@company.com" required disabled={loading} />
        <label htmlFor="register-password">Password</label>
        <input id="register-password" autoComplete="new-password" type="password" value={password}
          onChange={e => setPassword(e.target.value)} placeholder="Create a password" minLength={8}
          aria-describedby="register-guidance" required disabled={loading} />
        <p id="register-guidance" className="ks-signup-guidance">
          Use at least 8 characters with uppercase and lowercase letters, a number and a symbol.
        </p>
        <label htmlFor="register-confirm">Confirm password</label>
        <input id="register-confirm" autoComplete="new-password" type="password" value={confirm}
          onChange={e => setConfirm(e.target.value)} placeholder="Repeat your password" minLength={8}
          required disabled={loading} />
        <button type="submit" className="ks-auth-submit" disabled={loading}>
          {loading ? 'Creating account…' : <>Create account <ArrowRight size={17} /></>}
        </button>
      </form>
      <p className="ks-auth-register">Already have an account? <Link to="/login">Sign in <ArrowUpRight size={14} /></Link></p>
    </AuthShell>
  );
}
