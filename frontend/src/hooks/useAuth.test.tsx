import { act, renderHook } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { useAuth } from './useAuth';
import { clearToken, getAuthToken, migrateLegacyJWTKey, setToken } from '../api/client';
import { toast } from './useToast';
vi.mock('./useToast', () => ({ toast: vi.fn() }));
const token = () => `e30.${btoa(JSON.stringify({ exp: Date.now() / 1000 + 3600 }))}.synthetic`;
beforeEach(() => { localStorage.clear(); sessionStorage.clear(); vi.clearAllMocks(); });
it('keeps an active session after failed server logout and explains the unconfirmed revocation', async () => {
 setToken(token()); localStorage.setItem('keepsave_user', JSON.stringify({ id: 'owner' }));
 const fetch = vi.fn().mockResolvedValue({ status: 503, ok: false, json: async () => ({ error: 'unavailable' }) }); vi.stubGlobal('fetch', fetch);
 const { result } = renderHook(useAuth); await act(() => result.current.logout());
 expect(result.current.authenticated).toBe(true); expect(getAuthToken()).not.toBeNull();
 expect(toast).toHaveBeenCalledWith(expect.objectContaining({ description: expect.stringContaining('not been confirmed') }));
 vi.unstubAllGlobals();
});
it('updates the hook only after server logout is committed', async () => {
 setToken(token()); localStorage.setItem('keepsave_user', JSON.stringify({ id: 'owner' }));
 vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ status: 204, ok: true }));
 const { result } = renderHook(useAuth); await act(() => result.current.logout());
 expect(result.current.authenticated).toBe(false); expect(result.current.user).toBeNull(); expect(getAuthToken()).toBeNull();
 vi.unstubAllGlobals();
});

const profile = { id: 'owner', email: 'owner@example.invalid', created_at: '', updated_at: '' };
function sessionFor(user: typeof profile) {
 const bytes = new TextEncoder().encode(JSON.stringify({ exp: Date.now()/1000 + 3600, user_id: user.id, email: user.email }));
 const payload = btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
 return `e30.${payload}.synthetic`;
}
it('reloads the display identity from this session even when another tab saved its profile', () => {
 const current = { ...profile, email: 'ทีม@example.invalid' };
 setToken(sessionFor(current));
 localStorage.setItem('keepsave_user', JSON.stringify({ id: 'other', email: 'other@example.invalid' }));
 migrateLegacyJWTKey();
 const { result } = renderHook(useAuth);
 expect(result.current.user).toMatchObject({ id: current.id, email: current.email });
 expect(localStorage.getItem('keepsave_user')).toBeNull();
});
it('does not depend on a second profile write to install a session', () => {
 const { result } = renderHook(useAuth);
 const real = Storage.prototype.setItem;
 const blocked = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function(this: Storage,key,value) {
   if (key === 'keepsave_user') throw new Error('profile quota exceeded');
   return real.call(this,key,value);
 });
 try {
   act(() => result.current.login(profile, sessionFor(profile)));
   expect(result.current.authenticated).toBe(true);
   expect(result.current.user?.email).toBe(profile.email);
   expect(localStorage.getItem('keepsave_user')).toBeNull();
 } finally { blocked.mockRestore(); }
});
it('keeps new credentials out of origin-wide storage when tab storage is blocked', () => {
 const blocked = vi.spyOn(window, 'sessionStorage', 'get').mockImplementation(() => { throw new Error('blocked'); });
 try {
   const value = sessionFor(profile);
   setToken(value);
   expect(getAuthToken()).toBe(value);
   expect(localStorage.getItem('keepsave_token')).toBeNull();
   clearToken();
   expect(getAuthToken()).toBeNull();
 } finally { blocked.mockRestore(); }
});
