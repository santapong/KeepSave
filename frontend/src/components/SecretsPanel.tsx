import { useState, useEffect, useCallback, useRef, type FormEvent } from 'react';
import { listSecrets, createSecret, updateSecret, deleteSecret } from '../api/client';
import { formatDate } from '../utils/formatDate';
import type { Secret } from '../types';
import '../styles/secret-list.css';
import { useToast } from '@/hooks/useToast';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { TypedConfirmModal } from './TypedConfirmModal';
import { SecretHistoryPanel } from './SecretHistoryPanel';
import { useCapabilities } from '../hooks/useCapabilities';

import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import {
  Plus,
  X,
  Eye,
  EyeOff,
  Copy,
  Check,
  Pencil,
  Trash2,
  Search,
  Lock,
  KeyRound,
  Clock,
} from '@/components/icons';

/** FU 0i: auto-hide revealed secrets after this many seconds. */
const REVEAL_TIMEOUT_SECONDS = 30;
/** Clear a copied secret from the clipboard after this many ms (best-effort). */
const CLIPBOARD_CLEAR_MS = 20000;

const ENVIRONMENTS = ['alpha', 'uat', 'prod'] as const;
type Environment = (typeof ENVIRONMENTS)[number];

const environmentNotes: Record<Environment, string> = {
  alpha: 'Development values stay in Alpha until you promote them.',
  uat: 'Check these values before promoting them to production.',
  prod: 'Live environment. Review changes carefully.',
};

interface SecretsPanelProps {
  projectId: string;
}

export function SecretsPanel({ projectId }: SecretsPanelProps) {
  // A navigation can occur before an old write returns. Do not reuse its
  // draft, reveals, confirmation state, or request counter for another project.
  return <ProjectSecrets key={projectId} projectId={projectId} />;
}

function ProjectSecrets({ projectId }: SecretsPanelProps) {
  const { enabled } = useCapabilities();
  const [historyTarget, setHistoryTarget] = useState<{ secret: Secret; version: number } | null>(null);
  const [env, setEnv] = useState<Environment>('alpha');
  const [secrets, setSecrets] = useState<Secret[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const requestVersion = useRef(0);
  const [error, setError] = useState('');
  const [showAdd, setShowAdd] = useState(false);
  const [newKey, setNewKey] = useState('');
  const [newValue, setNewValue] = useState('');
  const [revealUntil, setRevealUntil] = useState<Record<string, number>>({});
  const [now, setNow] = useState(0);
  const [editing, setEditing] = useState<string | null>(null);
  const [editValue, setEditValue] = useState('');
  const [searchQuery, setSearchQuery] = useState('');
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<Secret | null>(null);
  const { toast } = useToast();
  const addTrigger = useRef<HTMLButtonElement>(null);
  // Only clear a clipboard value when we can still verify it belongs to this copy.
  const clipboardClearRef = useRef<{ timer: number } | null>(null);

  const maskAll = useCallback(() => {
    setRevealUntil({});
    setCopiedId(null);
  }, []);

  const resetDrafts = useCallback(() => {
    setNewKey('');
    setNewValue('');
    setShowAdd(false);
    setEditing(null);
    setEditValue('');
    maskAll();
    setHistoryTarget(null);
    setDeleteTarget(null);
  }, [maskAll]);

  const loadSecrets = useCallback(async () => {
    const version = ++requestVersion.current;
    resetDrafts();
    setSecrets([]);
    setLoading(true);
    setError('');
    try {
      const data = await listSecrets(projectId, env);
      if (version === requestVersion.current) setSecrets(data);
    } catch (err) {
      if (version === requestVersion.current) setError(err instanceof Error ? err.message : 'Failed to load secrets');
    } finally {
      if (version === requestVersion.current) setLoading(false);
    }
  }, [projectId, env, resetDrafts]);

  useEffect(() => {
    setSearchQuery('');
    void loadSecrets();
    return () => { requestVersion.current++; };
  }, [loadSecrets]);

  // Expiry uses wall time. A delayed timer must not extend the reveal window.
  useEffect(() => {
    const entries = Object.entries(revealUntil);
    if (entries.length === 0) return;
    const timer = window.setInterval(() => {
      const time = Date.now();
      setNow(time);
      const live = entries.filter(([, end]) => end > time);
      if (live.length !== entries.length) {
        setRevealUntil(current => current === revealUntil ? Object.fromEntries(live) : current);
        toast({ title: 'Auto-hidden', description: 'The 30-second reveal window ended.' });
      }
    }, 1000);
    return () => window.clearInterval(timer);
  }, [revealUntil, toast]);

  useEffect(() => {
    const onVisibility = () => { if (document.visibilityState === 'hidden') maskAll(); };
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', maskAll);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pagehide', maskAll);
      if (clipboardClearRef.current) window.clearTimeout(clipboardClearRef.current.timer);
    };
  }, [maskAll]);

  const filteredSecrets = secrets.filter((s) =>
    s.key.toLowerCase().includes(searchQuery.toLowerCase())
  );

  async function handleAdd(e: FormEvent) {
    e.preventDefault();
    if (saving) return;
    const version = requestVersion.current;
    setSaving(true);
    setError('');
    try {
      await createSecret(projectId, newKey.toUpperCase(), newValue, env);
      if (version !== requestVersion.current) return;
      setNewKey('');
      setNewValue('');
      setShowAdd(false);
      toast({ title: 'Created', description: `Secret ${newKey.toUpperCase()} added to ${env.toUpperCase()}` });
      void loadSecrets();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create secret');
    } finally {
      setSaving(false);
    }
  }

  async function handleUpdate(secretId: string) {
    if (saving) return;
    const version = requestVersion.current;
    setSaving(true);
    setError('');
    try {
      const current = secrets.find((secret) => secret.id === secretId);
      if (current?.revision) await updateSecret(projectId, secretId, editValue, current.revision);
      else await updateSecret(projectId, secretId, editValue);
      if (version !== requestVersion.current) return;
      setEditing(null);
      setEditValue('');
      toast({ title: 'Updated', description: 'Secret value updated' });
      void loadSecrets();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update secret');
    } finally {
      setSaving(false);
    }
  }

  async function performDelete(secret: Secret) {
    if (saving) return;
    const version = requestVersion.current;
    setSaving(true);
    setError('');
    try {
      await deleteSecret(projectId, secret.id, secret.revision);
      if (version !== requestVersion.current) return;
      toast({ title: 'Deleted', description: 'Secret deleted' });
      void loadSecrets();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to delete secret');
    } finally {
      setSaving(false);
    }
  }

  const allRevealed = filteredSecrets.length > 0 && filteredSecrets.every(s => revealUntil[s.id] > now);

  function toggleReveal(id: string) {
    const time = Date.now();
    setNow(time);
    setRevealUntil(current => {
      const next = { ...current };
      if (next[id] > time) delete next[id];
      else next[id] = time + REVEAL_TIMEOUT_SECONDS * 1000;
      return next;
    });
  }

  function toggleRevealAll() {
    if (allRevealed) {
      maskAll();
      return;
    }
    const time = Date.now();
    setNow(time);
    setRevealUntil(Object.fromEntries(filteredSecrets.map(s => [s.id, time + REVEAL_TIMEOUT_SECONDS * 1000])));
  }

  function filter(value: string) {
    resetDrafts();
    setSearchQuery(value);
  }

  function toggleAdd() {
    resetDrafts();
    if (!showAdd) setShowAdd(true);
    if (showAdd) addTrigger.current?.focus();
  }

  // Best-effort: wipe the secret from the clipboard after a delay, but only if
  // the clipboard still contains our value. Never erase unrelated content.
  function scheduleClipboardClear(value: string) {
    if (clipboardClearRef.current) {
      window.clearTimeout(clipboardClearRef.current.timer);
    }
    const timer = window.setTimeout(async () => {
      try {
        const current = await navigator.clipboard.readText();
        if (current === value && clipboardClearRef.current?.timer === timer) {
          await navigator.clipboard.writeText('');
        }
      } catch {
        // Clipboard unavailable; nothing more we can do.
      } finally {
        if (clipboardClearRef.current?.timer === timer) clipboardClearRef.current = null;
      }
    }, CLIPBOARD_CLEAR_MS);
    clipboardClearRef.current = { timer };
  }

  async function copyToClipboard(secretId: string, value: string | undefined) {
    if (!value) return;
    try {
      await navigator.clipboard.writeText(value);
    } catch {
      toast({ title: 'Copy failed', description: 'Check your clipboard permissions.', variant: 'destructive' });
      return;
    }
    setCopiedId(secretId);
    toast({ title: 'Copied', description: 'Clear your clipboard after use. Automatic clearing is best effort.' });
    window.setTimeout(() => setCopiedId(null), 2000);
    scheduleClipboardClear(value);
  }

  function maskValue(): string {
    return '\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022';
  }

  return (
    <section className="ks-secrets-panel ks-secret-list" aria-label="Environment secrets">
      <div className="ks-secret-header">
        <div className="ks-environment-switch" role="group" aria-label="Secret environment">
          {ENVIRONMENTS.map(item => (
            <Button key={item} disabled={saving} aria-pressed={env === item} variant="outline"
              onClick={() => {
                if (item === env) return;
                resetDrafts();
                setSecrets([]);
                setLoading(true);
                setEnv(item);
              }}>
              <span className={`ks-secret-dot ks-secret-${item}`} aria-hidden="true" />
              {item}
            </Button>
          ))}
        </div>
        <Button ref={addTrigger} disabled={loading || saving} onClick={toggleAdd}
          aria-label={showAdd ? 'Cancel add secret' : undefined} aria-expanded={showAdd}
          variant={showAdd ? 'outline' : 'default'}>
          {showAdd ? <><X size={16} />Cancel</> : <><Plus size={16} />Add Secret</>}
        </Button>
      </div>
      <p className="ks-secret-note">{environmentNotes[env]}</p>
      {error && (
        <div role="alert" className="ks-secret-error">
          <span>{error}</span>
          <Button variant="outline" size="sm" onClick={loadSecrets} disabled={loading || saving}>Retry</Button>
          <Button variant="ghost" size="icon" aria-label="Dismiss error" onClick={() => setError('')}>
            <X size={16} />
          </Button>
        </div>
      )}
      {historyTarget &&
        <SecretHistoryPanel key={`${projectId}:${historyTarget.secret.id}`} projectId={projectId} secret={historyTarget.secret}
          onClose={() => setHistoryTarget(null)}
          onRestored={() => { if (historyTarget.version === requestVersion.current) void loadSecrets(); }} />}
      {showAdd && (
        <Card className="ks-secret-add">
          <CardContent>
            <form onSubmit={handleAdd} onKeyDown={event => {
              if (event.key === 'Escape' && !saving) toggleAdd();
            }}>
              <h3>Add a secret to {env.toUpperCase()}</h3>
              <div className="ks-secret-fields">
                <div>
                  <Label htmlFor="secret-key">Key</Label>
                  <Input id="secret-key" disabled={saving} autoFocus autoComplete="off"
                    placeholder="e.g. DATABASE_URL" value={newKey} spellCheck={false}
                    onChange={event => setNewKey(event.target.value.toUpperCase())}
                    required className="font-mono" />
                </div>
                <div>
                  <Label htmlFor="secret-value">Value</Label>
                  <Input id="secret-value" disabled={saving} autoComplete="new-password"
                    placeholder="Enter the secret value" value={newValue} required type="password"
                    onChange={event => setNewValue(event.target.value)} />
                </div>
              </div>
              <div className="ks-secret-actions">
                <Button type="button" variant="outline" disabled={saving} onClick={toggleAdd}>Cancel</Button>
                <Button type="submit" disabled={saving}>{saving ? 'Saving…' : 'Save'}</Button>
              </div>
            </form>
          </CardContent>
        </Card>
      )}
      {loading ? <p role="status" className="ks-secret-placeholder">Loading secrets…</p>
        : error && !secrets.length ? null : !secrets.length ? (
          !showAdd && <div className="ks-secret-placeholder">
            <Lock size={23} />
            <h3>No secrets in {env.toUpperCase()}</h3>
            <p>Add the first key and value for this environment.</p>
            <Button disabled={saving} onClick={toggleAdd}><Plus size={16} /> Add Your First Secret</Button>
          </div>
        ) : (
          <div className="ks-secret-board">
            <div className="ks-secret-tools">
              <h3><Lock size={16} /> Secrets
                <span aria-live="polite" aria-atomic="true">
                  {searchQuery ? `${filteredSecrets.length} of ${secrets.length}` : secrets.length}
                </span>
              </h3>
              <div className="ks-secret-filter">
                <Search size={16} />
                <Input type="search" aria-label="Filter secrets by key" placeholder="Filter by key name..."
                  disabled={saving} autoComplete="off" value={searchQuery} onChange={event => filter(event.target.value)} />
                {searchQuery && <button aria-label="Clear secret filter" disabled={saving} onClick={() => filter('')}>
                  <X size={16} />
                </button>}
              </div>
              <Button variant="outline" onClick={toggleRevealAll} aria-pressed={allRevealed}
                disabled={!filteredSecrets.length || saving || !!editing || showAdd}>
                {allRevealed ? <><EyeOff size={16} />Hide All</> : <><Eye size={16} />Reveal All</>}
              </Button>
            </div>
            {filteredSecrets.length === 0 ?
              <div className="ks-secret-placeholder">
                <p>No matching keys in {env.toUpperCase()}.</p>
                <Button variant="outline" onClick={() => filter('')}>Show all keys</Button>
              </div>
              : <Table aria-label={`Secrets in ${env.toUpperCase()}`}>
                <TableHeader>
                  <TableRow>
                    <TableHead scope="col">Key</TableHead>
                    <TableHead scope="col">Value</TableHead>
                    <TableHead scope="col">Updated</TableHead>
                    <TableHead scope="col">Actions</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {filteredSecrets.map(s => {
                    const visible = revealUntil[s.id] > now;
                    const pending = saving || showAdd || !!editing;
                    return <TableRow key={s.id} className="ks-secret-row">
                      <TableCell className="ks-secret-name">
                        <div>
                          <KeyRound size={16} />
                          <code>{s.key}</code>
                          {s.revision && <span className="ks-secret-revision">r{s.revision}</span>}
                        </div>
                      </TableCell>
                      <TableCell className="ks-secret-value">
                        {editing === s.id ?
                          <form className="ks-secret-edit" onSubmit={event => { event.preventDefault(); void handleUpdate(s.id); }}>
                            <Input disabled={saving} type="password" aria-label="New secret value"
                              autoComplete="new-password" required placeholder="New secret value"
                              value={editValue} onChange={event => setEditValue(event.target.value)} autoFocus
                              onKeyDown={event => { if (event.key === 'Escape' && !saving) resetDrafts(); }} />
                            <Button disabled={saving} type="submit" size="sm">Save</Button>
                            <Button disabled={saving} type="button" size="sm" variant="outline" onClick={resetDrafts}>Cancel</Button>
                          </form>
                          : visible ? <div className="ks-secret-open">
                            <code>{s.value}</code>
                            <small><Clock size={12} /> Hides in {Math.ceil((revealUntil[s.id] - now) / 1000)}s</small>
                          </div> : <span className="ks-secret-mask">
                            <span aria-hidden="true">{maskValue()}</span>
                            <span className="sr-only">Value hidden</span>
                          </span>}
                      </TableCell>
                      <TableCell className="ks-secret-updated">
                        <time dateTime={s.updated_at} title={new Date(s.updated_at).toLocaleString()}>{formatDate(s.updated_at)}</time>
                      </TableCell>
                      <TableCell className="ks-secret-buttons">
                        <div className="ks-secret-actions">
                          {enabled('secret_history') && <Button variant="ghost" size="sm"
                            disabled={pending || !s.revision} onClick={() => { maskAll(); setHistoryTarget({ secret: s, version: requestVersion.current }); }}
                            title="Secret revision history" aria-label={`History for ${s.key}`}>History</Button>}
                          <Button variant="ghost" size="icon" disabled={pending}
                            onClick={() => toggleReveal(s.id)} aria-pressed={visible}
                            aria-label={`${visible ? 'Hide' : 'Reveal'} ${s.key}`} title={visible ? 'Hide value' : 'Reveal value'}>
                            {visible ? <EyeOff size={16} /> : <Eye size={16} />}
                          </Button>
                          {visible && <Button variant="ghost" size="icon" disabled={pending}
                            onClick={() => copyToClipboard(s.id, s.value)}
                            aria-label={`Copy ${s.key}`} title="Copy to clipboard">
                            {copiedId === s.id ? <Check size={16} /> : <Copy size={16} />}
                          </Button>}
                          <Button variant="ghost" size="icon" disabled={pending}
                            onClick={() => { resetDrafts(); setEditing(s.id); }}
                            aria-label={`Edit ${s.key}`} title="Edit value">
                            <Pencil size={16} />
                          </Button>
                          <Button variant="ghost" size="icon" disabled={pending} className="ks-secret-delete"
                            onClick={() => { maskAll(); setDeleteTarget(s); }}
                            aria-label={`Delete ${s.key}`} title="Delete secret">
                            <Trash2 size={16} />
                          </Button>
                        </div>
                      </TableCell>
                    </TableRow>;
                  })}
                </TableBody>
              </Table>}
          </div>
        )}
      <TypedConfirmModal open={!!deleteTarget}
        onOpenChange={open => { if (!open) setDeleteTarget(null); }}
        title="Delete secret"
        description={deleteTarget ? `Remove “${deleteTarget.key}”${deleteTarget.revision ? ` at revision ${deleteTarget.revision}` : ''} from ${env.toUpperCase()}? This action cannot be undone.` : ''}
        confirmPhrase={deleteTarget?.key ?? ''} confirmLabel="Delete secret"
        onConfirm={() => { if (deleteTarget) void performDelete(deleteTarget); }} />
    </section>
  );
}
