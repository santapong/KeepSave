import type { KeySafety, KeyPreview, BatchRequest, BatchResponse, Capabilities, Session, Revision, Record as VaultRecord, Bundle, Verification, RestorePreview, RestoreSelection, RestoredRecords } from './coreTypes';
import type {
  AuthResponse,
  Project,
  Secret,
  APIKey,
  AuditEntry,
  PromotionRequest,
  DiffEntry,
  Organization,
  OrgMember,
  SecretTemplate,
  DependencyNode,
  ImportResult,
  DashboardApplication,
} from '../types';
import type {
  OAuthClient,
  MCPServer,
  MCPInstallation,
  MCPServerWithTools,
  GatewayStats,
} from '../types/mcp';

// API base URL resolution:
//   - Production (Vercel etc.): set VITE_API_BASE_URL to the absolute
//     backend origin, e.g. "https://api-uat.keepsave.example/api/v1".
//   - Local dev: leave VITE_API_BASE_URL unset so requests go to "/api/v1"
//     and Vite's dev proxy (vite.config.ts) forwards them to localhost:8080.
// See docs/DEPLOYMENT_PLAN.md sec 4.3.
export const BASE_URL = import.meta.env.VITE_API_BASE_URL ?? '/api/v1';

/**
 * The canonical storage key for the auth JWT.
 *
 * FU 0h (docs/FOLLOWUPS.md): historical inconsistency — HelpPage's embed-widget
 * code example previously suggested `localStorage('jwt')`, while the dashboard
 * has always used `keepsave_token`. `keepsave_token` is the standard.
 *
 * FE (token storage / EMBED_STATE.md §"Dashboard storage debt"): the JWT now
 * lives in `sessionStorage`, not `localStorage`. This keeps the token
 * tab-scoped (survives reloads, not browser restarts) and off persistent disk,
 * shrinking the theft window for an XSS or shared-machine attacker while
 * preserving refresh-without-relogin within a session. The migration below
 * moves any pre-existing localStorage token (canonical or legacy key) into
 * sessionStorage on boot so already-signed-in users aren't logged out.
 */
export const JWT_STORAGE_KEY = 'keepsave_token';

/** Clear browser identity only after an authoritative denial or committed logout. */
function clearProviderProofs(): void {
  try {
    for (const key of Object.keys(sessionStorage)) if (key.startsWith('keepsave_oauth:')) sessionStorage.removeItem(key);
  } catch { /* No provider proof can be reused without storage. */ }
}

export function invalidateBrowserSession(): void {
  clearToken();
  try { localStorage.removeItem('keepsave_user'); } catch { /* Storage may be disabled. */ }
  window.dispatchEvent(new CustomEvent('keepsave:session-expired'));
}

export type AccountSession = Session;
export const getAccountSessions = () => request<{ sessions: AccountSession[] }>('/account/sessions', {
  cache: 'no-store', redirect: 'error',
});
export async function revokeAccountSession(id: string): Promise<void> {
  // request() returns undefined only for the documented 204 acknowledgement.
  const result = await request<unknown>(`/account/sessions/${encodeURIComponent(id)}`, {
    method: 'DELETE', cache: 'no-store', redirect: 'error',
  });
  if (result !== undefined) throw new Error('Session revocation could not be confirmed.');
}
export async function logoutCurrentSession(): Promise<void> {
  const startedToken = getAuthToken();
  await request<void>('/auth/logout', { method: 'POST' });
  if (getAuthToken() === startedToken) invalidateBrowserSession();
}

/** Legacy keys that may have been used by older builds. Kept narrow on purpose. */
const LEGACY_JWT_KEYS = ['jwt', 'auth_token'] as const;

// Never fall back to origin-wide storage for a new session. An embedded
// browser that blocks tab storage can retain a session only for this page.
let pageToken: string | null = null;

function tokenStore(): Storage | null {
  try {
    return typeof sessionStorage === 'undefined' ? null : sessionStorage;
  } catch {
    return null;
  }
}

/**
 * One-time migration: move any JWT held in localStorage (under the canonical or
 * a legacy key) into sessionStorage, then strip the localStorage copies.
 * Idempotent. Call once at app boot.
 */
export function migrateLegacyJWTKey(): void {
  // Older dashboards saved a separate origin-wide profile. It cannot be
  // reliably paired with this tab's token and is no longer used.
  try { localStorage.removeItem('keepsave_user'); } catch { /* Optional. */ }
  const session = tokenStore();
  if (!session) return;

  // 1. Move a canonical-key token off localStorage onto the session store.
  try {
    if (typeof localStorage !== 'undefined') {
      const fromLocalCanonical = localStorage.getItem(JWT_STORAGE_KEY);
      if (fromLocalCanonical && session !== localStorage && !session.getItem(JWT_STORAGE_KEY)) {
        session.setItem(JWT_STORAGE_KEY, fromLocalCanonical);
      }
      if (session !== localStorage) {
        localStorage.removeItem(JWT_STORAGE_KEY);
      }
    }
  } catch {
    // ignore storage access errors
  }

  try {
    if (session.getItem(JWT_STORAGE_KEY)) {
      clearLegacyKeys();
      return;
    }
    for (const legacy of LEGACY_JWT_KEYS) {
      const value = readFromAnyStore(legacy);
      if (value) {
        session.setItem(JWT_STORAGE_KEY, value);
        clearLegacyKeys();
        return;
      }
    }
  } catch { /* Keep any legacy token intact if storage is inaccessible. */ }
}

function readFromAnyStore(key: string): string | null {
  try {
    if (typeof sessionStorage !== 'undefined') {
      const v = sessionStorage.getItem(key);
      if (v) return v;
    }
  } catch {
    // ignore
  }
  try {
    if (typeof localStorage !== 'undefined') return localStorage.getItem(key);
  } catch {
    // ignore
  }
  return null;
}

function clearLegacyKeys(): void {
  for (const legacy of LEGACY_JWT_KEYS) {
    try {
      sessionStorage?.removeItem(legacy);
    } catch {
      // ignore
    }
    try {
      localStorage?.removeItem(legacy);
    } catch {
      // ignore
    }
  }
}

function getToken(): string | null {
  if (pageToken) return pageToken;
  try { return tokenStore()?.getItem(JWT_STORAGE_KEY) ?? null; }
  catch { return null; }
}

export function getAuthToken(): string | null {
  return getToken();
}

export function setToken(token: string): void {
  if (getToken() !== token) clearProviderProofs();
  const store = tokenStore();
  if (store) {
    // A failed replacement must not leave a second account active in memory.
    store.setItem(JWT_STORAGE_KEY, token);
    pageToken = null;
  } else {
    pageToken = token;
  }
}

export function clearToken(): void {
  pageToken = null;
  clearProviderProofs();
  try { tokenStore()?.removeItem(JWT_STORAGE_KEY); } catch { /* Storage may be disabled. */ }
}

// UI hints only. Every access decision and token check belongs to the API.
function sessionHints() {
  const token = getToken();
  if (!token) return null;
  try {
    const segment = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    const bytes = Uint8Array.from(atob(segment), ch => ch.charCodeAt(0));
    const payload = JSON.parse(new TextDecoder().decode(bytes));
    if (typeof payload?.exp !== 'number' || !Number.isFinite(payload.exp) ||
        payload.exp <= Date.now() / 1000 + 60) return null;
    return payload;
  } catch { return null; }
}

export function sessionProfile(): { id: string; email: string } | null {
  const hints = sessionHints();
  if (typeof hints?.user_id !== 'string' || typeof hints.email !== 'string') return null;
  return { id: hints.user_id, email: hints.email };
}

export function isAuthenticated(): boolean {
  return sessionHints() !== null;
}

const unconfirmedWrite = 'Could not confirm the save. Reload the secret and check its revision before trying again.';

export async function request<T>(
  path: string,
  options: RequestInit = {},
  operation?: 'secret-write' | 'secret-delete' | 'key-create' | 'key-revoke' | { expect: number }
): Promise<T> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...((options.headers as Record<string, string>) || {}),
  };

  const token = getToken();
  const passwordExchange = path === '/auth/login' || path === '/auth/register';
  if (token && !passwordExchange) {
    headers['Authorization'] = `Bearer ${token}`;
  }

  const writingSecret = operation === 'secret-write';
  let response: Response;
  try {
    response = await fetch(`${BASE_URL}${path}`, {
      ...options,
      headers,
      ...(writingSecret || passwordExchange ? { redirect: 'error', cache: 'no-store' } : {}),
      ...(passwordExchange ? { referrerPolicy: 'no-referrer' } : {}),
    });
  } catch (error) {
    if (writingSecret) throw new Error(unconfirmedWrite);
    if (operation === 'secret-delete') throw new Error('Could not confirm deletion. Reload the secret before trying again.');
    throw error;
  }

  if (getToken() !== token) throw new Error('Your account changed. Reload before continuing.');

  if (response.ok && ((operation === 'key-create' && response.status !== 201) ||
    (operation === 'key-revoke' && response.status !== 204))) {
    throw new Error('Could not confirm the API key change. Refresh before trying again.');
  }
  if (response.ok && typeof operation === 'object' && response.status !== operation.expect) {
    throw new Error('Unexpected response. Refresh before trying again.');
  }
  if (operation === 'secret-delete') {
    if (response.status === 409) throw new Error('This secret changed. Reload and review its latest revision before deleting.');
    if (response.status >= 500 || (response.ok && response.status !== 204)) {
      throw new Error('Could not confirm deletion. Reload the secret before trying again.');
    }
  }
  if (writingSecret && response.status === 409) {
    throw new Error('This secret changed. Reload its latest revision before saving again.');
  }
  if (writingSecret && (response.status >= 500 ||
    (response.ok && response.status !== (options.method === 'POST' ? 201 : 200)))) {
    throw new Error(unconfirmedWrite);
  }
  if (response.status === 204) {
    return undefined as T;
  }

  if (response.status === 401 && !passwordExchange) {
    if (getToken() === token) invalidateBrowserSession();
    throw new Error('Session expired. Please log in again.');
  }

  const data = await response.json().catch((error: unknown) => {
    if (writingSecret) throw new Error(unconfirmedWrite);
    throw error;
  });
  if (getToken() !== token) throw new Error('Your account changed. Reload before continuing.');
  if (!response.ok) {
    const errorMessage =
      typeof data.error === 'object' && data.error !== null
        ? data.error.message
        : data.error;
    throw new Error(errorMessage || `Request failed with status ${response.status}`);
  }

  if (writingSecret && !data?.secret?.id) throw new Error(unconfirmedWrite);
  return data;
}

// Auth
async function passwordSession(
  path: '/auth/register' | '/auth/login', email: string, password: string, signal?: AbortSignal,
): Promise<AuthResponse> {
  const data = await request<AuthResponse>(path, {
    method: 'POST', signal, body: JSON.stringify({ email, password }),
  }, { expect: path === '/auth/login' ? 200 : 201 });
  if (typeof data?.token !== 'string' || !data.token.trim() ||
    typeof data.user?.id !== 'string' || !data.user.id.trim() ||
    typeof data.user.email !== 'string' || !data.user.email.trim()) {
    throw new Error('Invalid session response. Sign in again.');
  }
  return data;
}

export function register(email: string, password: string, signal?: AbortSignal): Promise<AuthResponse> {
  return passwordSession('/auth/register', email, password, signal);
}

export function login(email: string, password: string, signal?: AbortSignal): Promise<AuthResponse> {
  return passwordSession('/auth/login', email, password, signal);
}

// Projects
export async function listProjects(): Promise<Project[]> {
  const data = await request<{ projects: Project[] }>('/projects');
  return data.projects;
}

export async function getProject(id: string): Promise<Project> {
  const data = await request<{ project: Project }>(`/projects/${id}`);
  return data.project;
}

export async function createProject(name: string, description: string): Promise<Project> {
  const data = await request<{ project: Project }>('/projects', {
    method: 'POST',
    body: JSON.stringify({ name, description }),
  });
  return data.project;
}

export async function updateProject(id: string, name: string, description: string): Promise<Project> {
  const data = await request<{ project: Project }>(`/projects/${id}`, {
    method: 'PUT',
    body: JSON.stringify({ name, description }),
  });
  return data.project;
}

export async function deleteProject(id: string): Promise<void> {
  await request(`/projects/${id}`, { method: 'DELETE' });
}

// Secrets
export async function listSecrets(projectId: string, environment: string): Promise<Secret[]> {
  const data = await request<{ secrets: Secret[] }>(
    `/projects/${projectId}/secrets?environment=${environment}`
  );
  return data.secrets;
}

export async function createSecret(
  projectId: string,
  key: string,
  value: string,
  environment: string
): Promise<Secret> {
  const data = await request<{ secret: Secret }>(`/projects/${encodeURIComponent(projectId)}/secrets`, {
    method: 'POST',
    body: JSON.stringify({ key, value, environment }),
  }, 'secret-write');
  return data.secret;
}

export async function updateSecret(
  projectId: string,
  secretId: string,
  value: string,
  expectedRevision?: number
): Promise<Secret> {
  if (expectedRevision !== undefined && (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1)) {
    throw new RangeError('Invalid revision. Reload the secret before saving.');
  }
  const data = await request<{ secret: Secret }>(
    `/projects/${encodeURIComponent(projectId)}/secrets/${encodeURIComponent(secretId)}`,
    {
      method: 'PUT',
      body: JSON.stringify({ value, ...(expectedRevision === undefined ? {} : { expected_revision: expectedRevision }) }),
    },
    'secret-write'
  );
  return data.secret;
}

export async function deleteSecret(projectId: string, secretId: string, revision?: number): Promise<void> {
  if (revision !== undefined && (!Number.isSafeInteger(revision) || revision < 1)) {
    throw new Error('Invalid secret revision. Reload before deleting.');
  }
  const query = revision === undefined ? '' : '?expected_revision=' + revision;
  await request(`/projects/${encodeURIComponent(projectId)}/secrets/${encodeURIComponent(secretId)}${query}`, {
    method: 'DELETE', cache: 'no-store', redirect: 'error',
  }, 'secret-delete');
}

// Promotions
export async function promoteDiff(
  projectId: string,
  sourceEnvironment: string,
  targetEnvironment: string,
  keys?: string[]
): Promise<DiffEntry[]> {
  const data = await request<{ diff: DiffEntry[] }>(`/projects/${projectId}/promote/diff`, {
    method: 'POST',
    body: JSON.stringify({
      source_environment: sourceEnvironment,
      target_environment: targetEnvironment,
      keys,
    }),
  });
  return data.diff;
}

export async function promote(
  projectId: string,
  sourceEnvironment: string,
  targetEnvironment: string,
  overridePolicy: string,
  keys?: string[],
  notes?: string
): Promise<PromotionRequest> {
  const data = await request<{ promotion: PromotionRequest }>(`/projects/${projectId}/promote`, {
    method: 'POST',
    body: JSON.stringify({
      source_environment: sourceEnvironment,
      target_environment: targetEnvironment,
      override_policy: overridePolicy,
      keys,
      notes,
    }),
  });
  return data.promotion;
}

export async function listPromotions(projectId: string): Promise<PromotionRequest[]> {
  const data = await request<{ promotions: PromotionRequest[] }>(
    `/projects/${projectId}/promotions`
  );
  return data.promotions;
}

export async function approvePromotion(
  projectId: string,
  promotionId: string
): Promise<PromotionRequest> {
  const data = await request<{ promotion: PromotionRequest }>(
    `/projects/${projectId}/promotions/${promotionId}/approve`,
    { method: 'POST' }
  );
  return data.promotion;
}

export async function rejectPromotion(
  projectId: string,
  promotionId: string
): Promise<PromotionRequest> {
  const data = await request<{ promotion: PromotionRequest }>(
    `/projects/${projectId}/promotions/${promotionId}/reject`,
    { method: 'POST' }
  );
  return data.promotion;
}

export async function rollbackPromotion(
  projectId: string,
  promotionId: string
): Promise<void> {
  await request(`/projects/${projectId}/promotions/${promotionId}/rollback`, {
    method: 'POST',
  });
}

// Audit Log
export async function listAuditLog(projectId: string, limit = 50): Promise<AuditEntry[]> {
  const data = await request<{ audit_log: AuditEntry[] }>(
    `/projects/${projectId}/audit-log?limit=${limit}`
  );
  return data.audit_log;
}

// API Keys
export async function listAPIKeys(): Promise<APIKey[]> {
  const data = await request<{ api_keys: APIKey[] }>('/api-keys', { cache: 'no-store', redirect: 'error' });
  return data.api_keys;
}

export type { KeyPreview, KeySafety } from './coreTypes';

export function previewAPIKey(projectId: string, scopes: string[], environment?: string): Promise<KeyPreview> {
  return request('/api-keys/preview', {
    method: 'POST', cache: 'no-store', redirect: 'error',
    body: JSON.stringify({ project_id: projectId, scopes, environment }),
  });
}

export function getKeySafety(projectId: string): Promise<KeySafety> {
  return request(`/projects/${encodeURIComponent(projectId)}/key-safety`, { cache: 'no-store', redirect: 'error' });
}

export async function createAPIKey(
  name: string,
  projectId: string,
  scopes: string[],
  environment?: string,
  expiresAt?: string
): Promise<{ api_key: APIKey; raw_key: string }> {
  return request('/api-keys', {
    method: 'POST', cache: 'no-store', redirect: 'error',
    body: JSON.stringify({
      name,
      project_id: projectId,
      scopes,
      environment,
      expires_at: expiresAt,
    }),
  }, 'key-create');
}

export async function deleteAPIKey(id: string): Promise<void> {
  await request(`/api-keys/${encodeURIComponent(id)}`, { method: 'DELETE', cache: 'no-store', redirect: 'error' }, 'key-revoke');
}

// User lookup
export async function lookupUserByEmail(email: string): Promise<{ id: string; email: string }> {
  const data = await request<{ user: { id: string; email: string } }>(`/users/lookup?email=${encodeURIComponent(email)}`);
  return data.user;
}

// Organizations
export async function listOrganizations(): Promise<Organization[]> {
  const data = await request<{ organizations: Organization[] }>('/organizations');
  return data.organizations || [];
}

export async function createOrganization(name: string): Promise<Organization> {
  const data = await request<{ organization: Organization }>('/organizations', {
    method: 'POST',
    body: JSON.stringify({ name }),
  });
  return data.organization;
}

export async function getOrganization(orgId: string): Promise<Organization> {
  const data = await request<{ organization: Organization }>(`/organizations/${orgId}`);
  return data.organization;
}

export async function updateOrganization(orgId: string, name: string): Promise<Organization> {
  const data = await request<{ organization: Organization }>(`/organizations/${orgId}`, {
    method: 'PUT',
    body: JSON.stringify({ name }),
  });
  return data.organization;
}

export async function deleteOrganization(orgId: string): Promise<void> {
  await request(`/organizations/${orgId}`, { method: 'DELETE' });
}

export async function listOrgMembers(orgId: string): Promise<OrgMember[]> {
  const data = await request<{ members: OrgMember[] }>(`/organizations/${orgId}/members`);
  return data.members || [];
}

export async function addOrgMember(orgId: string, userId: string, role: string): Promise<OrgMember> {
  const data = await request<{ member: OrgMember }>(`/organizations/${orgId}/members`, {
    method: 'POST',
    body: JSON.stringify({ user_id: userId, role }),
  });
  return data.member;
}

export async function updateOrgMemberRole(orgId: string, userId: string, role: string): Promise<OrgMember> {
  const data = await request<{ member: OrgMember }>(`/organizations/${orgId}/members/${userId}`, {
    method: 'PUT',
    body: JSON.stringify({ role }),
  });
  return data.member;
}

export async function removeOrgMember(orgId: string, userId: string): Promise<void> {
  await request(`/organizations/${orgId}/members/${userId}`, { method: 'DELETE' });
}

export async function assignProjectToOrg(orgId: string, projectId: string): Promise<void> {
  await request(`/organizations/${orgId}/projects`, {
    method: 'POST',
    body: JSON.stringify({ project_id: projectId }),
  });
}

export async function listOrgProjects(orgId: string): Promise<Project[]> {
  const data = await request<{ projects: Project[] }>(`/organizations/${orgId}/projects`);
  return data.projects || [];
}

// Templates
export async function listTemplates(organizationId?: string): Promise<SecretTemplate[]> {
  const query = organizationId ? `?organization_id=${organizationId}` : '';
  const data = await request<{ templates: SecretTemplate[] }>(`/templates${query}`);
  return data.templates || [];
}

export async function listBuiltinTemplates(): Promise<SecretTemplate[]> {
  const data = await request<{ templates: SecretTemplate[] }>('/templates/builtin');
  return data.templates || [];
}

export async function createTemplate(
  name: string,
  description: string,
  stack: string,
  keys: Record<string, unknown>,
  organizationId?: string,
  isGlobal?: boolean
): Promise<SecretTemplate> {
  const data = await request<{ template: SecretTemplate }>('/templates', {
    method: 'POST',
    body: JSON.stringify({
      name,
      description,
      stack,
      keys,
      organization_id: organizationId || '',
      is_global: isGlobal || false,
    }),
  });
  return data.template;
}

export async function deleteTemplate(templateId: string): Promise<void> {
  await request(`/templates/${templateId}`, { method: 'DELETE' });
}

export async function applyTemplate(
  templateId: string,
  projectId: string,
  environment: string
): Promise<Secret[]> {
  const data = await request<{ secrets: Secret[] }>(`/templates/${templateId}/apply`, {
    method: 'POST',
    body: JSON.stringify({ project_id: projectId, environment }),
  });
  return data.secrets;
}

// Import/Export .env
export async function exportEnv(projectId: string, environment: string, signal?: AbortSignal): Promise<string> {
  const data = await request<{ content: string }>(
    `/projects/${encodeURIComponent(projectId)}/env-export?environment=${encodeURIComponent(environment)}`,
    { cache: 'no-store', redirect: 'error', signal }, { expect: 200 }
  );
  if (typeof data?.content !== 'string') throw new Error('Invalid export response.');
  return data.content;
}

export async function importEnv(
  projectId: string,
  environment: string,
  content: string,
  overwrite: boolean
): Promise<ImportResult> {
  const data = await request<{ result: ImportResult }>(`/projects/${projectId}/env-import`, {
    method: 'POST',
    body: JSON.stringify({ environment, content, overwrite }),
  });
  return data.result;
}

// Phase 7: Admin Dashboard & Observability
export async function getAdminDashboard(): Promise<Record<string, unknown>> {
  return request<Record<string, unknown>>('/admin/dashboard');
}

export async function getTraces(): Promise<Record<string, unknown>[]> {
  const data = await request<{ spans: Record<string, unknown>[] }>('/admin/traces');
  return data.spans || [];
}

// Phase 9: Enterprise - SSO
export async function configureSSOProvider(
  orgId: string,
  provider: string,
  issuerUrl: string,
  clientId: string,
  clientSecret: string
): Promise<Record<string, unknown>> {
  const data = await request<{ sso_config: Record<string, unknown> }>(`/organizations/${orgId}/sso`, {
    method: 'POST',
    body: JSON.stringify({ provider, issuer_url: issuerUrl, client_id: clientId, client_secret: clientSecret }),
  });
  return data.sso_config;
}

export async function listSSOConfigs(orgId: string): Promise<Record<string, unknown>[]> {
  const data = await request<{ sso_configs: Record<string, unknown>[] }>(`/organizations/${orgId}/sso`);
  return data.sso_configs || [];
}

// Phase 9: Enterprise - Compliance
export async function generateComplianceReport(orgId: string, reportType: string): Promise<Record<string, unknown>> {
  const data = await request<{ report: Record<string, unknown> }>(`/organizations/${orgId}/compliance`, {
    method: 'POST',
    body: JSON.stringify({ report_type: reportType }),
  });
  return data.report;
}

export async function listComplianceReports(orgId: string): Promise<Record<string, unknown>[]> {
  const data = await request<{ reports: Record<string, unknown>[] }>(`/organizations/${orgId}/compliance`);
  return data.reports || [];
}

// Phase 9: Enterprise - Backups
export async function createBackup(projectId: string, type = 'full'): Promise<Record<string, unknown>> {
  const data = await request<{ backup: Record<string, unknown> }>(`/projects/${projectId}/backups`, {
    method: 'POST',
    body: JSON.stringify({ type }),
  });
  return data.backup;
}

export async function listBackups(projectId: string): Promise<Record<string, unknown>[]> {
  const data = await request<{ backups: Record<string, unknown>[] }>(`/projects/${projectId}/backups`);
  return data.backups || [];
}

// Phase 9: Enterprise - Secret Policies
export async function getSecretPolicy(projectId: string): Promise<Record<string, unknown>> {
  const data = await request<{ policy: Record<string, unknown> }>(`/projects/${projectId}/policy`);
  return data.policy;
}

export async function setSecretPolicy(
  projectId: string,
  maxAgeDays: number,
  reminderDays: number,
  requireRotation: boolean
): Promise<Record<string, unknown>> {
  const data = await request<{ policy: Record<string, unknown> }>(`/projects/${projectId}/policy`, {
    method: 'PUT',
    body: JSON.stringify({
      max_age_days: maxAgeDays,
      rotation_reminder_days: reminderDays,
      require_rotation: requireRotation,
    }),
  });
  return data.policy;
}

// Phase 11: Agent Leases
export async function createLease(
  projectId: string,
  environment: string,
  secretKeys: string[],
  durationMinutes: number
): Promise<Record<string, unknown>> {
  const data = await request<{ lease: Record<string, unknown> }>(`/projects/${projectId}/leases`, {
    method: 'POST',
    body: JSON.stringify({
      environment,
      secret_keys: secretKeys,
      duration_minutes: durationMinutes,
    }),
  });
  return data.lease;
}

export async function listLeases(projectId: string): Promise<Record<string, unknown>[]> {
  const data = await request<{ leases: Record<string, unknown>[] }>(`/projects/${projectId}/leases`);
  return data.leases || [];
}

export async function revokeLease(projectId: string, leaseId: string): Promise<void> {
  await request(`/projects/${projectId}/leases/${leaseId}`, { method: 'DELETE' });
}

// Phase 11: Agent Analytics
export async function getAgentActivity(projectId: string): Promise<Record<string, unknown>[]> {
  const data = await request<{ activities: Record<string, unknown>[] }>(`/projects/${projectId}/agent-activity`);
  return data.activities || [];
}

export async function getAgentHeatmap(projectId: string): Promise<Record<string, unknown>[]> {
  const data = await request<{ heatmap: Record<string, unknown>[] }>(`/projects/${projectId}/agent-heatmap`);
  return data.heatmap || [];
}

// Phase 12: Platform - Events
export async function getEvents(): Promise<Record<string, unknown>[]> {
  const data = await request<{ events: Record<string, unknown>[] }>('/platform/events');
  return data.events || [];
}

export async function replayEvents(eventType: string): Promise<void> {
  await request('/platform/events/replay', {
    method: 'POST',
    body: JSON.stringify({ event_type: eventType }),
  });
}

// Phase 12: Platform - Plugins
export async function getPlugins(): Promise<Record<string, unknown>[]> {
  const data = await request<{ plugins: Record<string, unknown>[] }>('/platform/plugins');
  return data.plugins || [];
}

export async function registerPlugin(
  name: string,
  pluginType: string,
  version: string,
  config: Record<string, unknown> = {}
): Promise<Record<string, unknown>> {
  const data = await request<{ plugin: Record<string, unknown> }>('/platform/plugins', {
    method: 'POST',
    body: JSON.stringify({ name, plugin_type: pluginType, version, config }),
  });
  return data.plugin;
}

// Phase 12: Platform - Access Policies
export async function listAccessPolicies(projectId: string): Promise<Record<string, unknown>[]> {
  const data = await request<{ policies: Record<string, unknown>[] }>(`/projects/${projectId}/access-policies`);
  return data.policies || [];
}

export async function createAccessPolicy(
  projectId: string,
  policyType: string,
  config: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const data = await request<{ policy: Record<string, unknown> }>(`/projects/${projectId}/access-policies`, {
    method: 'POST',
    body: JSON.stringify({ policy_type: policyType, config }),
  });
  return data.policy;
}

// Phase 13: OAuth Client Management
export async function listOAuthClients(): Promise<OAuthClient[]> {
  const data = await request<{ clients: OAuthClient[] }>('/oauth/clients');
  return data.clients || [];
}

export async function registerOAuthClient(
  name: string,
  description: string,
  redirectURIs: string[],
  scopes: string[],
  grantTypes: string[],
  isPublic: boolean
): Promise<{ client: OAuthClient; client_secret: string }> {
  return request('/oauth/clients', {
    method: 'POST',
    body: JSON.stringify({
      name,
      description,
      redirect_uris: redirectURIs,
      scopes,
      grant_types: grantTypes,
      is_public: isPublic,
    }),
  });
}

export async function deleteOAuthClient(clientId: string): Promise<void> {
  await request(`/oauth/clients/${clientId}`, { method: 'DELETE' });
}

// Phase 13: MCP Server Hub
export async function listPublicMCPServers(): Promise<MCPServer[]> {
  const data = await request<{ servers: MCPServer[] }>('/mcp/servers/public');
  return data.servers || [];
}

export async function listMyMCPServers(): Promise<MCPServer[]> {
  const data = await request<{ servers: MCPServer[] }>('/mcp/servers');
  return data.servers || [];
}

export async function getMCPServer(serverId: string): Promise<MCPServer> {
  const data = await request<{ server: MCPServer }>(`/mcp/servers/${serverId}`);
  return data.server;
}

export async function registerMCPServer(
  name: string,
  description: string,
  githubUrl: string,
  githubBranch: string,
  entryCommand: string,
  transport: string,
  envMappings: Record<string, unknown>,
  isPublic: boolean
): Promise<MCPServer> {
  const data = await request<{ server: MCPServer }>('/mcp/servers', {
    method: 'POST',
    body: JSON.stringify({
      name,
      description,
      github_url: githubUrl,
      github_branch: githubBranch,
      entry_command: entryCommand,
      transport,
      env_mappings: envMappings,
      is_public: isPublic,
    }),
  });
  return data.server;
}

export async function deleteMCPServer(serverId: string): Promise<void> {
  await request(`/mcp/servers/${serverId}`, { method: 'DELETE' });
}

export async function rebuildMCPServer(serverId: string): Promise<void> {
  await request(`/mcp/servers/${serverId}/rebuild`, { method: 'POST' });
}

// MCP Installations
export async function listMCPInstallations(): Promise<MCPInstallation[]> {
  const data = await request<{ installations: MCPInstallation[] }>('/mcp/installations');
  return data.installations || [];
}

export async function installMCPServer(
  mcpServerId: string,
  projectId?: string,
  config?: Record<string, unknown>
): Promise<MCPInstallation> {
  const data = await request<{ installation: MCPInstallation }>('/mcp/installations', {
    method: 'POST',
    body: JSON.stringify({
      mcp_server_id: mcpServerId,
      project_id: projectId || '',
      config: config || {},
    }),
  });
  return data.installation;
}

export async function uninstallMCPServer(installId: string): Promise<void> {
  await request(`/mcp/installations/${installId}`, { method: 'DELETE' });
}

// MCP Gateway
export async function listMCPTools(): Promise<MCPServerWithTools[]> {
  const data = await request<{ servers: MCPServerWithTools[] }>('/mcp/gateway/tools');
  return data.servers || [];
}

export async function getMCPGatewayStats(): Promise<GatewayStats[]> {
  const data = await request<{ stats: GatewayStats[] }>('/mcp/gateway/stats');
  return data.stats || [];
}

export async function getMCPConfig(): Promise<Record<string, unknown>> {
  return request<Record<string, unknown>>('/mcp/config');
}

// Dependency Graph
export async function analyzeDependencies(
  projectId: string,
  environment: string
): Promise<unknown[]> {
  const data = await request<{ dependencies: unknown[] }>(
    `/projects/${projectId}/dependencies/analyze?environment=${environment}`,
    { method: 'POST' }
  );
  return data.dependencies || [];
}

export async function getDependencyGraph(
  projectId: string,
  environment: string
): Promise<DependencyNode[]> {
  const data = await request<{ graph: DependencyNode[] }>(
    `/projects/${projectId}/dependencies/graph?environment=${environment}`
  );
  return data.graph || [];
}

// Phase 14: Application Dashboard

export async function listApplications(
  search?: string,
  category?: string,
  limit?: number,
  offset?: number
): Promise<{ applications: DashboardApplication[]; categories: string[]; total: number; limit: number; offset: number }> {
  const params = new URLSearchParams();
  if (search) params.set('search', search);
  if (category && category !== 'All') params.set('category', category);
  if (limit) params.set('limit', String(limit));
  if (offset) params.set('offset', String(offset));
  const query = params.toString() ? `?${params.toString()}` : '';
  return request<{ applications: DashboardApplication[]; categories: string[]; total: number; limit: number; offset: number }>(`/applications${query}`);
}

export async function createApplication(
  name: string,
  url: string,
  description: string,
  icon: string,
  category: string
): Promise<DashboardApplication> {
  const data = await request<{ application: DashboardApplication }>('/applications', {
    method: 'POST',
    body: JSON.stringify({ name, url, description, icon, category }),
  }, { expect: 201 });
  return data.application;
}

export async function updateApplication(
  id: string,
  name: string,
  url: string,
  description: string,
  icon: string,
  category: string
): Promise<DashboardApplication> {
  const data = await request<{ application: DashboardApplication }>(`/applications/${id}`, {
    method: 'PUT',
    body: JSON.stringify({ name, url, description, icon, category }),
  }, { expect: 200 });
  return data.application;
}

export async function deleteApplication(id: string): Promise<void> {
  await request(`/applications/${id}`, { method: 'DELETE' }, { expect: 204 });
}

export async function toggleApplicationFavorite(id: string): Promise<boolean> {
  const data = await request<{ is_favorite: boolean }>(`/applications/${id}/favorite`, {
    method: 'POST',
  }, { expect: 200 });
  if (typeof data?.is_favorite !== 'boolean') throw new Error('Unexpected favorite state.');
  return data.is_favorite;
}

// Phase 14: Additional Dashboard endpoints

export async function getGlobalAgentActivity(): Promise<Record<string, unknown>[]> {
  const data = await request<{ activities: Record<string, unknown>[] }>('/agent/activity');
  return data.activities || [];
}

export async function getWebhookDeliveries(): Promise<Record<string, unknown>[]> {
  const data = await request<{ deliveries: Record<string, unknown>[] }>('/webhook-deliveries');
  return data.deliveries || [];
}

export async function getPrometheusMetrics(): Promise<string> {
  const token = getToken();
  const headers: Record<string, string> = {};
  if (token) headers['Authorization'] = `Bearer ${token}`;
  const response = await fetch('/metrics', { headers });
  return response.text();
}

// Project key rotation (FU: wires the "Rotate all" dead button on ProjectDetailPage).
// NOTE: The /rotate-keys endpoint has a known IDOR finding (audit A01-F5); the
// architectural fix lives behind RequireProjectAccess middleware (ADR-0005).
// Wiring the button does NOT introduce new exploitability — an attacker can
// already trigger the endpoint via direct API call.
export interface KeyRotationResult {
  message: string;
  result?: Record<string, unknown>;
}

export async function rotateProjectKeys(projectId: string): Promise<KeyRotationResult> {
  return request<KeyRotationResult>(`/projects/${projectId}/rotate-keys`, {
    method: 'POST',
  });
}

// .env export — returns the raw .env content for the given environment.
// (See A01-F3 IDOR caveat in `exportEnv` above.)
export async function exportEnvAsBlob(projectId: string, environment: string): Promise<Blob> {
  const content = await exportEnv(projectId, environment);
  return new Blob([content], { type: 'text/plain;charset=utf-8' });
}

export async function togglePlugin(pluginId: string, enabled: boolean): Promise<Record<string, unknown>> {
  const data = await request<{ plugin: Record<string, unknown> }>(`/platform/plugins/${pluginId}`, {
    method: 'PUT',
    body: JSON.stringify({ enabled }),
  });
  return data.plugin;
}

export async function deleteAccessPolicy(projectId: string, policyId: string): Promise<void> {
  await request(`/projects/${projectId}/access-policies/${policyId}`, { method: 'DELETE' });
}


// Reliable vault metadata and encrypted recovery contracts are generated from core OpenAPI.
// Value reads are explicit and audited. Loading a history panel must never
// fetch the values behind the displayed revisions.
export function readSecretBatch(project: string, { environment, keys }: BatchRequest): Promise<BatchResponse> {
  return request<BatchResponse>(`/projects/${encodeURIComponent(project)}/secrets/batch`, {
    method: 'POST',
    body: JSON.stringify({ environment, keys }),
    cache: 'no-store',
    redirect: 'error',
  });
}

export async function readSecretVersion(project: string, secret: string, revision: number): Promise<VaultRecord> {
  if (!Number.isSafeInteger(revision) || revision < 1) throw new RangeError('Invalid revision number');
  const path = `/projects/${encodeURIComponent(project)}/secrets/${encodeURIComponent(secret)}/versions/${revision}`;
  return request<VaultRecord>(path, { method: 'GET', cache: 'no-store', redirect: 'error' });
}

export const getCapabilities = () => request<Capabilities>('/capabilities');
export const listSecretHistory = (project: string, secret: string) => request<Revision[]>(`/projects/${encodeURIComponent(project)}/secrets/${encodeURIComponent(secret)}/versions`);
export const restoreSecretVersion = (project: string, secret: string, revision: number, expected: number) => request<VaultRecord>(`/projects/${encodeURIComponent(project)}/secrets/${encodeURIComponent(secret)}/versions/${revision}/restore`, { method: 'POST', body: JSON.stringify({ expected_current_revision: expected }) });
export const createEncryptedBackup = (project: string) => request<Bundle>(`/projects/${encodeURIComponent(project)}/backups`, { method: 'POST' });
export const verifyEncryptedBackup = (project: string, bundle: Bundle) => request<Verification>(`/projects/${encodeURIComponent(project)}/backups/verify`, { method: 'POST', body: JSON.stringify(bundle) });
export const previewBackupRestore = (project: string, bundle: Bundle) => request<RestorePreview>(`/projects/${encodeURIComponent(project)}/backups/preview`, { method: 'POST', body: JSON.stringify(bundle) });
export const restoreBackupRecords = (project: string, bundle: Bundle, records: RestoreSelection[]) => request<RestoredRecords>(`/projects/${encodeURIComponent(project)}/backups/restore`, { method: 'POST', body: JSON.stringify({ bundle, records }) });
