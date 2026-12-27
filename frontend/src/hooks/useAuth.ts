import { useState, useCallback, useEffect } from 'react';
import { sessionProfile, isAuthenticated, setToken, invalidateBrowserSession, logoutCurrentSession } from '../api/client';
import type { User } from '../types';
import { toast } from './useToast';

export function useAuth() {
  const [user, setUser] = useState<Pick<User, 'id' | 'email'> | null>(sessionProfile);
  const [authenticated, setAuthenticated] = useState(isAuthenticated);

  useEffect(() => {
    setAuthenticated(isAuthenticated());
  }, [user]);

  // Listen for session-expired events dispatched by the API client on 401
  useEffect(() => {
    const handleSessionExpired = () => {
      setUser(null);
      setAuthenticated(false);
    };

    window.addEventListener('keepsave:session-expired', handleSessionExpired);
    return () => {
      window.removeEventListener('keepsave:session-expired', handleSessionExpired);
    };
  }, []);

  // Periodically check if the token is still valid
  useEffect(() => {
    const interval = setInterval(() => {
      if (!isAuthenticated()) {
        invalidateBrowserSession();
      }
    }, 60_000);
    return () => clearInterval(interval);
  }, []);

  const handleLogin = useCallback((userData: User, token: string) => {
    setToken(token);
    setUser({ id: userData.id, email: userData.email });
    setAuthenticated(true);
  }, []);

  const handleLogout = useCallback(async () => {
    try {
      await logoutCurrentSession();
    } catch {
      if (isAuthenticated()) {
        toast({ title: 'Could not sign out', description: 'Server revocation has not been confirmed. Please try again.', variant: 'destructive' });
      }
    }
  }, []);

  return { user, authenticated, login: handleLogin, logout: handleLogout };
}
