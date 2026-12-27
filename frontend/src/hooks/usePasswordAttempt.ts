import { useLayoutEffect, useRef, useState } from 'react';
import { useLocation } from 'react-router-dom';
import type { AuthResponse } from '../types';

// A password response belongs only to the form and navigation that started it.
// Aborting a request cannot undo a registration that the server already saved.
export function usePasswordAttempt() {
  const { key } = useLocation();
  const current = useRef<AbortController | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  useLayoutEffect(() => {
    const cancel = () => {
      current.current?.abort();
      current.current = null;
    };
    const hide = () => { cancel(); setPending(null); };
    window.addEventListener('pagehide', hide);
    return () => {
      window.removeEventListener('pagehide', hide);
      cancel();
    };
  }, [key]);

  async function submit(
    request: (signal: AbortSignal) => Promise<AuthResponse>,
    accept: (session: AuthResponse) => void,
    reject: (error: unknown) => void,
  ) {
    if (current.current) return;
    const attempt = new AbortController();
    current.current = attempt;
    setPending(key);
    try {
      const session = await request(attempt.signal);
      if (!attempt.signal.aborted) accept(session);
    } catch (error) {
      if (!attempt.signal.aborted) reject(error);
    } finally {
      if (current.current === attempt) {
        current.current = null;
        setPending(null);
      }
    }
  }
  return { loading: pending === key, submit };
}
