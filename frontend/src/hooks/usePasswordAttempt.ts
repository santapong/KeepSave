import { useLayoutEffect, useRef, useState } from 'react';
import { useLocation } from 'react-router-dom';
import type { AuthResponse } from '../types';

// A password response belongs only to the form and navigation that started it.
// Aborting a request cannot undo a registration that the server already saved.
export function usePasswordAttempt() {
  const { key } = useLocation();
  const current = useRef<AbortController | null>(null);
  const [loading, setLoading] = useState(false);
  useLayoutEffect(() => {
    const cancel = () => {
      if (!current.current) return;
      current.current.abort();
      current.current = null;
      setLoading(false);
    };
    window.addEventListener('pagehide', cancel);
    return () => {
      window.removeEventListener('pagehide', cancel);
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
    setLoading(true);
    try {
      const session = await request(attempt.signal);
      if (!attempt.signal.aborted) accept(session);
    } catch (error) {
      if (!attempt.signal.aborted) reject(error);
    } finally {
      if (current.current === attempt) {
        current.current = null;
        setLoading(false);
      }
    }
  }
  return { loading, submit };
}
