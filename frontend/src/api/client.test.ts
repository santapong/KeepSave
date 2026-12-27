import { describe, it, expect, beforeEach, vi } from 'vitest';
import { setToken, clearToken, isAuthenticated, migrateLegacyJWTKey, JWT_STORAGE_KEY } from './client';

// Helper: create a fake JWT with a future exp claim
function makeFakeJWT(expSeconds: number): string {
  const header = btoa(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = btoa(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + expSeconds }));
  return `${header}.${payload}.fake-signature`;
}

describe('API Client Auth', () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
  });

  it('isAuthenticated returns false when no token', () => {
    expect(isAuthenticated()).toBe(false);
  });

  it('isAuthenticated returns true after setToken with valid JWT', () => {
    const token = makeFakeJWT(3600); // expires in 1 hour
    setToken(token);
    expect(isAuthenticated()).toBe(true);
    // Token is stored tab-scoped in sessionStorage, not persistent localStorage.
    expect(sessionStorage.getItem('keepsave_token')).toBe(token);
    expect(localStorage.getItem('keepsave_token')).toBeNull();
  });

  it('isAuthenticated returns false for expired JWT', () => {
    const token = makeFakeJWT(-100); // already expired
    setToken(token);
    expect(isAuthenticated()).toBe(false);
  });

  it('clearToken removes token and auth state', () => {
    const token = makeFakeJWT(3600);
    setToken(token);
    clearToken();
    expect(isAuthenticated()).toBe(false);
    expect(sessionStorage.getItem('keepsave_token')).toBeNull();
  });

  it('JWT_STORAGE_KEY is the canonical key', () => {
    expect(JWT_STORAGE_KEY).toBe('keepsave_token');
  });

  it('migrateLegacyJWTKey copies legacy `jwt` value into the session store', () => {
    const token = makeFakeJWT(3600);
    localStorage.setItem('jwt', token);
    migrateLegacyJWTKey();
    expect(sessionStorage.getItem('keepsave_token')).toBe(token);
    expect(localStorage.getItem('jwt')).toBeNull();
  });

  it('migrateLegacyJWTKey moves a persisted localStorage token into sessionStorage', () => {
    const token = makeFakeJWT(3600);
    // Simulate an already-signed-in user from the old localStorage scheme.
    localStorage.setItem('keepsave_token', token);
    migrateLegacyJWTKey();
    expect(sessionStorage.getItem('keepsave_token')).toBe(token);
    expect(localStorage.getItem('keepsave_token')).toBeNull();
    expect(isAuthenticated()).toBe(true);
  });

  it('migrateLegacyJWTKey is a no-op when canonical key already exists', () => {
    const token = makeFakeJWT(3600);
    setToken(token);
    localStorage.setItem('jwt', 'leftover');
    migrateLegacyJWTKey();
    expect(sessionStorage.getItem('keepsave_token')).toBe(token);
    // legacy key is still cleaned up to prevent confusion
    expect(localStorage.getItem('jwt')).toBeNull();
  });

  it('migrateLegacyJWTKey does nothing when no keys are set', () => {
    migrateLegacyJWTKey();
    expect(sessionStorage.getItem('keepsave_token')).toBeNull();
    expect(localStorage.getItem('keepsave_token')).toBeNull();
  });
});

describe('API Client requests', () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    vi.restoreAllMocks();
  });

  it('login sends correct request and returns auth response', async () => {
    const mockResponse = {
      user: { id: '123', email: 'test@example.com', created_at: '', updated_at: '' },
      token: 'jwt-token',
    };

    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve(mockResponse),
    });

    const { login } = await import('./client');
    const result = await login('test@example.com', 'password123');

    expect(global.fetch).toHaveBeenCalledWith(
      '/api/v1/auth/login',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ email: 'test@example.com', password: 'password123' }),
      })
    );
    expect(result.token).toBe('jwt-token');
    expect(result.user.email).toBe('test@example.com');
  });

  it.each(['register', 'login'] as const)('%s never redirects, replays or includes an earlier bearer token', async operation => {
    const api = await import('./client');
    const current = makeFakeJWT(3600);
    setToken(current);
    global.fetch = vi.fn().mockRejectedValue(new TypeError('redirect refused'));
    await expect(api[operation]('test@example.invalid', 'form-input-only')).rejects.toThrow();
    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(global.fetch).toHaveBeenCalledWith('/api/v1/auth/' + operation, expect.objectContaining({
      method: 'POST', redirect: 'error', cache: 'no-store', referrerPolicy: 'no-referrer',
      headers: { 'Content-Type': 'application/json' },
    }));
    expect(api.getAuthToken()).toBe(current);
  });

  it.each(['login', 'register'] as const)('%s requires the contracted success status and a complete session', async operation => {
    const api = await import('./client');
    const status = operation === 'login' ? 200 : 201;
    const session = { token: 'synthetic', user: { id: 'id', email: 'test@example.invalid' } };
    for (const [code, payload] of [[202, session], [status, {}], [status, { user: session.user, token: ' ' }],
      [status, { token: session.token, user: {} }], [status, null]]) {
      global.fetch = vi.fn().mockResolvedValue({ ok: true, status: code, json: async () => payload });
      await expect(api[operation]('test@example.invalid', 'input-only')).rejects.toThrow(/unexpected response|invalid session/i);
    }
    global.fetch = vi.fn().mockResolvedValue({ ok: true, status, json: async () => session });
    await expect(api[operation]('test@example.invalid', 'input-only')).resolves.toEqual(session);
  });

  it('listProjects sends auth header when token is set', async () => {
    setToken(makeFakeJWT(3600));

    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ projects: [] }),
    });

    const { listProjects } = await import('./client');
    await listProjects();

    expect(global.fetch).toHaveBeenCalledWith(
      '/api/v1/projects',
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: expect.stringContaining('Bearer '),
        }),
      })
    );
  });

  it('throws error on non-OK response', async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 400,
      json: () => Promise.resolve({ error: 'invalid credentials' }),
    });

    const { login } = await import('./client');
    await expect(login('bad@example.com', 'wrong')).rejects.toThrow('invalid credentials');
  });

  it('throws session expired on 401 response', async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 401,
      json: () => Promise.resolve({ error: 'unauthorized' }),
    });

    const { listProjects } = await import('./client');
    await expect(listProjects()).rejects.toThrow('Session expired');
  });

  it('handles 204 No Content responses', async () => {
    setToken(makeFakeJWT(3600));

    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 204,
    });

    const { deleteProject } = await import('./client');
    await deleteProject('123');

    expect(global.fetch).toHaveBeenCalledWith(
      '/api/v1/projects/123',
      expect.objectContaining({ method: 'DELETE' })
    );
  });
});


describe('audited secret writes', () => {
  beforeEach(() => {
    sessionStorage.clear();
    localStorage.clear();
    setToken(makeFakeJWT(3600));
  });

  it('sends the observed revision once and refuses to retry a conflict', async () => {
    const { updateSecret } = await import('./client');
    global.fetch = vi.fn().mockResolvedValue({ status: 409, ok: false });
    await expect(updateSecret('project', 'secret', 'fixture', 3)).rejects.toThrow('latest revision');
    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(global.fetch).toHaveBeenCalledWith('/api/v1/projects/project/secrets/secret', expect.objectContaining({
      method: 'PUT', redirect: 'error', cache: 'no-store',
      body: JSON.stringify({ value: 'fixture', expected_revision: 3 }),
    }));
    await expect(updateSecret('project', 'secret', 'fixture', Number.NaN)).rejects.toThrow(RangeError);
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  it('keeps a lost create response unconfirmed and never redirects or replays', async () => {
    const { createSecret } = await import('./client');
    global.fetch = vi.fn().mockRejectedValue(new TypeError('connection closed'));
    await expect(createSecret('project', 'KEY', 'fixture', 'alpha')).rejects.toThrow('Could not confirm');
    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(global.fetch).toHaveBeenCalledWith('/api/v1/projects/project/secrets', expect.objectContaining({
      method: 'POST', redirect: 'error', cache: 'no-store',
    }));
  });

  it('recognizes a committed creation and accepts the legacy revision-less update', async () => {
    const { createSecret, updateSecret } = await import('./client');
    global.fetch = vi.fn()
      .mockResolvedValueOnce({ status: 201, ok: true, json: async () => ({ secret: { id: 's', revision: 1 } }) })
      .mockResolvedValueOnce({ status: 200, ok: true, json: async () => ({ secret: { id: 's', revision: 2 } }) });
    expect((await createSecret('p', 'NAME', 'fixture', 'alpha')).revision).toBe(1);
    expect((await updateSecret('p', 's', 'changed')).revision).toBe(2);
    expect(global.fetch).toHaveBeenLastCalledWith('/api/v1/projects/p/secrets/s', expect.objectContaining({
      method: 'PUT', body: JSON.stringify({ value: 'changed' }),
    }));
  });
});

describe('audited secret reads', () => {
  beforeEach(() => {
    sessionStorage.clear();
    localStorage.clear();
    setToken(makeFakeJWT(3600));
  });

  it('keeps ordered batch names in JSON and sends only requested fields once', async () => {
    const { readSecretBatch } = await import('./client');
    const result = { secrets: [], missing_keys: ['B', 'A'] };
    global.fetch = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => result });
    const keys = ['B', 'A', 'B'];
    expect(await readSecretBatch('project', { environment: 'uat', keys, ignored: 1 })).toEqual(result);
    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(global.fetch).toHaveBeenCalledWith('/api/v1/projects/project/secrets/batch', expect.objectContaining({
      method: 'POST', cache: 'no-store', redirect: 'error',
      body: JSON.stringify({ environment: 'uat', keys }),
    }));
  });

  it('fetches only the requested historical revision and rejects ambiguous numbers', async () => {
    const { readSecretVersion } = await import('./client');
    const record = { revision: 2, deleted: false, environment: 'alpha' };
    global.fetch = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => record });
    for (const revision of [0, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
      await expect(readSecretVersion('project', 'secret', revision)).rejects.toThrow(RangeError);
    }
    expect(await readSecretVersion('project', 'secret', 2)).toEqual(record);
    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(global.fetch).toHaveBeenCalledWith('/api/v1/projects/project/secrets/secret/versions/2',
      expect.objectContaining({ method: 'GET', cache: 'no-store', redirect: 'error' }));
  });
});

describe('server session controls', () => {
  beforeEach(() => { localStorage.clear(); sessionStorage.clear(); vi.restoreAllMocks(); });
  it('retains identity and provider proofs when logout is unavailable', async () => {
    const { logoutCurrentSession, getAuthToken } = await import('./client');
    setToken(makeFakeJWT(3600)); const token = getAuthToken();
    localStorage.setItem('keepsave_user', '{"id":"owner"}');
    sessionStorage.setItem('keepsave_oauth:pending', 'proof');
    global.fetch = vi.fn().mockResolvedValue({ status: 503, ok: false, json: async () => ({ error: 'unavailable' }) });
    await expect(logoutCurrentSession()).rejects.toThrow('unavailable');
    expect(getAuthToken()).toBe(token); expect(localStorage.getItem('keepsave_user')).not.toBeNull();
    expect(sessionStorage.getItem('keepsave_oauth:pending')).toBe('proof');
  });
  it('clears identity and link proofs only after confirmed logout', async () => {
    const { logoutCurrentSession, getAuthToken } = await import('./client');
    setToken(makeFakeJWT(3600)); localStorage.setItem('keepsave_user', '{"id":"owner"}');
    sessionStorage.setItem('keepsave_oauth:pending', 'proof');
    global.fetch = vi.fn().mockResolvedValue({ status: 204, ok: true });
    await logoutCurrentSession(); expect(getAuthToken()).toBeNull();
    expect(localStorage.getItem('keepsave_user')).toBeNull(); expect(sessionStorage.getItem('keepsave_oauth:pending')).toBeNull();
  });
  it('clears state on a protected 401 even when its response is not JSON', async () => {
    const { listProjects, getAuthToken } = await import('./client'); setToken(makeFakeJWT(3600));
    global.fetch = vi.fn().mockResolvedValue({ status: 401, ok: false, json: async () => { throw new Error('not JSON'); } });
    await expect(listProjects()).rejects.toThrow('Session expired'); expect(getAuthToken()).toBeNull();
  });
  it('a failed password sign-in does not invalidate another current session', async () => {
    const { login, getAuthToken } = await import('./client'); setToken(makeFakeJWT(3600)); const previous = getAuthToken();
    global.fetch = vi.fn().mockResolvedValue({ status: 401, ok: false, json: async () => ({ error: { message: 'Invalid credentials' } }) });
    await expect(login('bad@example.com', 'wrong')).rejects.toThrow('Invalid credentials'); expect(getAuthToken()).toBe(previous);
  });
  it('identity replacement discards pending provider proofs', () => {
    setToken(makeFakeJWT(3600)); sessionStorage.setItem('keepsave_oauth:pending', 'proof');
    setToken(makeFakeJWT(7200)); expect(sessionStorage.getItem('keepsave_oauth:pending')).toBeNull();
  });
});


it('an earlier denied request does not erase a newly established browser session', async () => {
 const { listProjects, getAuthToken } = await import('./client');
 sessionStorage.clear(); setToken(makeFakeJWT(3600));
 let finish!: (response: unknown) => void;
 global.fetch = vi.fn().mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
 const oldRequest = listProjects(); const fresh = makeFakeJWT(7200); setToken(fresh);
 finish({ status: 401, ok: false }); await expect(oldRequest).rejects.toThrow('Your account changed'); expect(getAuthToken()).toBe(fresh);
});

it('refuses a successful response belonging to a previous account', async () => {
 const { listProjects, getAuthToken } = await import('./client');
 sessionStorage.clear(); setToken(makeFakeJWT(3600));
 let finish!: (response: unknown) => void;
 global.fetch = vi.fn().mockImplementation(() => new Promise(resolve => { finish = resolve; }));
 const oldRequest = listProjects(); const fresh = makeFakeJWT(7200); setToken(fresh);
 const body = vi.fn().mockResolvedValue({ projects: [{ id: 'former-account-project' }] });
 finish({ status: 200, ok: true, json: body });
 await expect(oldRequest).rejects.toThrow('Your account changed'); expect(body).not.toHaveBeenCalled(); expect(getAuthToken()).toBe(fresh);
});

it('requires a committed 204 before confirming a session revoke or method removal', async () => {
  const { revokeAccountSession } = await import('./client');
  const { removeAccountMethod } = await import('./identityPlatform');
  setToken(makeFakeJWT(3600));
  for (const action of [() => revokeAccountSession('session'), () => removeAccountMethod('github')]) {
    global.fetch = vi.fn()
      .mockResolvedValueOnce(new Response('{"queued":true}', { status: 202 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    await expect(action()).rejects.toThrow('could not be confirmed');
    await expect(action()).resolves.toBeUndefined();
    expect(global.fetch).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
      method: 'DELETE', cache: 'no-store', redirect: 'error',
    }));
  }
});

describe('API key mutation contracts', () => {
  it('requires a confirmed 201 and a confirmed 204, never an intermediate success', async () => {
    const { createAPIKey, deleteAPIKey } = await import('./client');
    global.fetch = vi.fn().mockResolvedValue({ ok: true, status: 202, json: async () => ({}) });
    await expect(createAPIKey('importer', 'project', ['read:IMPORT_*'], 'alpha')).rejects.toThrow(/could not confirm/i);
    await expect(deleteAPIKey('key')).rejects.toThrow(/could not confirm/i);
    expect(global.fetch).toHaveBeenCalledTimes(2);
  });

  it('keeps all-environment UI markers out of the grant body', async () => {
    const { createAPIKey } = await import('./client');
    const expires_at = '2027-01-01T00:00:00Z';
    global.fetch = vi.fn().mockResolvedValue({ ok: true, status: 201, json: async () => ({}) });
    await createAPIKey('importer', 'project', ['read:IMPORT_*'], undefined, expires_at);
    expect(global.fetch).toHaveBeenCalledWith('/api/v1/api-keys', expect.objectContaining({
      method: 'POST', redirect: 'error', cache: 'no-store',
      body: JSON.stringify({ name: 'importer', project_id: 'project', scopes: ['read:IMPORT_*'], expires_at }),
    }));
  });
});

describe('sensitive project actions', () => {
  it('guards deletion with the displayed revision and refuses stale or ambiguous outcomes', async () => {
    const { deleteSecret } = await import('./client');
    global.fetch = vi.fn()
      .mockResolvedValueOnce({ ok: false, status: 409 })
      .mockResolvedValueOnce({ ok: true, status: 202 });
    await expect(deleteSecret('p', 's', 7)).rejects.toThrow(/changed/);
    expect(global.fetch).toHaveBeenCalledWith('/api/v1/projects/p/secrets/s?expected_revision=7',
      expect.objectContaining({ method: 'DELETE', cache: 'no-store', redirect: 'error' }));
    await expect(deleteSecret('p', 's', 7)).rejects.toThrow(/confirm deletion/);
    await expect(deleteSecret('p', 's', 0)).rejects.toThrow(/Invalid secret revision/);
    expect(global.fetch).toHaveBeenCalledTimes(2);
  });

  it('refuses redirects and caching for an explicit export', async () => {
    const { exportEnv } = await import('./client');
    global.fetch = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ content: 'TEST_ONLY=example' }) });
    const controller = new AbortController();
    await exportEnv('p', 'alpha', controller.signal);
    expect(global.fetch).toHaveBeenCalledWith('/api/v1/projects/p/env-export?environment=alpha',
      expect.objectContaining({ cache: 'no-store', redirect: 'error', signal: controller.signal }));
  });
});
