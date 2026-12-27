import { useCallback, useEffect, useRef, useState } from 'react';
import { deleteAPIKey, getKeySafety, listAPIKeys, type KeySafety } from '../api/client';
import type { APIKey } from '../types';
import { Activity, Check, Copy, KeyRound, LockKeyhole, Plus, RefreshCw, ShieldCheck, Trash2 } from './icons';
import { Button } from './ui/button';
import { TypedConfirmModal } from './TypedConfirmModal';
import { HoldToReveal } from './cosmic/HoldToReveal';
import { KeyGrantForm } from './KeyGrantForm';
import { KeyAccountAccess } from './KeyAccountAccess';
import '../styles/project-keys.css';

interface ProjectAPIKeysPanelProps { projectId: string; rotationVersion?: number }
type WorkloadReport = KeySafety['reports'][number];
const statuses: Record<WorkloadReport['status'], string> = {
  success: 'Run succeeded', provider_rejected: 'Provider rejected token',
  vault_denied: 'Vault access denied', provider_unavailable: 'Provider unavailable',
};

function OneTimeKey({ value, dismiss }: { value: string; dismiss: () => void }) {
  const [copy, setCopy] = useState<'idle' | 'copied' | 'failed'>('idle');
  useEffect(() => {
    const hide = () => { if (document.hidden) dismiss(); };
    const timer = window.setTimeout(dismiss, 60_000);
    document.addEventListener('visibilitychange', hide);
    window.addEventListener('pagehide', dismiss);
    hide();
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', hide);
      window.removeEventListener('pagehide', dismiss);
    };
  }, [dismiss]);
  async function copyKey() {
    try {
      await navigator.clipboard.writeText(value);
      setCopy('copied');
    } catch {
      setCopy('failed');
    }
  }
  return <section className="cz-card ks-key-issued" aria-label="One-time API key">
    <h3><Check size={18} /> Key created</h3>
    <p>Save this key in the workload’s private store. It disappears in one minute or when you leave this tab.</p>
    <div className="ks-key-actions">
      <HoldToReveal value={value} bricks={16} />
      <Button size="sm" variant="outline" onClick={copyKey}><Copy size={14} />{copy === 'copied' ? 'Copied' : 'Copy key'}</Button>
      <Button size="sm" onClick={dismiss}>Done</Button>
    </div>
    {copy === 'failed' && <p role="alert">Clipboard unavailable. Hold to reveal and copy privately.</p>}
    {copy === 'copied' && <p role="status">Clear your clipboard after storing the key.</p>}
  </section>;
}

function Offboarding({ name, dismiss }: { name: string; dismiss: () => void }) {
  return <section className="ks-key-followup cz-card" aria-label="Offboarding checklist">
    <div className="ks-key-eyebrow"><ShieldCheck size={16} /> {name}</div>
    <h3>Vault access revoked</h3>
    <p>New reads with this key should return 401. Values already copied can still work at the provider.</p>
    <ol>
      <li>Clear cached values with <code>client.clear_cache()</code>. Discard saved copies and restart affected jobs.</li>
      <li>Rotate the provider credential and update authorized workloads with its replacement.</li>
      <li>Verify the old token fails at the provider and the replacement succeeds. Check human sessions separately.</li>
    </ol>
    <Button size="sm" variant="outline" onClick={dismiss}>Dismiss checklist</Button>
  </section>;
}

function Health({ report, safety }: { report?: WorkloadReport; safety: KeySafety | null }) {
  if (!safety) return <span>Unknown</span>;
  if (!safety.reports_supported) return <span>Unavailable</span>;
  if (!report) return <span>No report</span>;
  return <div>
    <strong className={report.status === 'success' ? 'ks-key-ok ks-reported' : 'ks-key-warning ks-reported'}>
        <Activity size={15} />{statuses[report.status] ?? 'Unknown outcome'}
      </strong>
    <small>Reported {new Date(report.reported_at).toLocaleString()}</small>
  </div>;
}

function ProjectKeys({ projectId, rotationVersion }: ProjectAPIKeysPanelProps) {
  const [keys, setKeys] = useState<APIKey[]>([]);
  const [safety, setSafety] = useState<KeySafety | null>(null);
  const [reportRefresh, setReportRefresh] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [issuing, setIssuing] = useState(false);
  const [issued, setIssued] = useState<{ id: string; raw: string } | null>(null);
  const [target, setTarget] = useState<APIKey | null>(null);
  const [revoking, setRevoking] = useState(false);
  const [offboarded, setOffboarded] = useState('');
  const ticket = useRef(0);
  const dismiss = useCallback(() => setIssued(null), []);

  const refresh = useCallback(async () => {
    const req = ++ticket.current;
    setLoading(true);
    try {
      const list = await listAPIKeys();
      if (req !== ticket.current) return;
      const visible = list.filter(k => k.project_id === projectId);
      setKeys(visible);
      setIssued(old => old && visible.some(k => k.id === old.id) ? old : null);
      setError('');
    } catch {
      if (req !== ticket.current) return;
      setKeys([]);
      setIssued(null);
      setError('Could not confirm current keys. Refresh before creating or revoking a key.');
    }
    setLoading(false);
  }, [projectId]);
  useEffect(() => {
    void refresh();
    return () => { ticket.current += 1; };
  }, [refresh]);

  // Rotation changes storage metadata only. A late report response must not
  // restore a revoked row or clear an unresolved issuance warning.
  useEffect(() => {
    let active = true;
    getKeySafety(projectId).then(
      info => { if (active) setSafety(info); },
      () => { if (active) setSafety(null); },
    );
    return () => { active = false; };
  }, [projectId, rotationVersion, reportRefresh]);

  async function revoke(key: APIKey) {
    if (revoking) return;
    setRevoking(true);
    if (issued?.id === key.id) dismiss();
    try {
      await deleteAPIKey(key.id);
      setKeys(list => list.filter(item => item.id !== key.id));
      setOffboarded(key.name);
    } catch {
      setError('Could not confirm revocation. Refresh the list and verify access before retrying.');
    } finally {
      setRevoking(false);
    }
  }

  const usage = safety?.encryption;
  return <div className="ks-keys">
    <div className="ks-key-top">
      <div>
        <h2>{issuing ? 'Create an API key' : 'API Keys'}</h2>
        <p>{issuing ? 'Choose the smallest set of permissions your workload needs.' : 'Manage credentials and the last outcome reported by each workload.'}</p>
      </div>
      {!issuing && <div className="ks-key-actions">
        <Button variant="outline" disabled={loading || revoking} onClick={() => { setReportRefresh(n => n + 1); void refresh(); }} aria-label="Refresh keys and reports"><RefreshCw size={16} /></Button>
        <Button disabled={loading || revoking || !!error} onClick={() => { dismiss(); setIssuing(true); }}>
          <Plus size={16} />Create API Key
        </Button>
      </div>}
    </div>
    {error && <p role="alert" className="ks-key-warning">{error}</p>}
    {issuing && <KeyGrantForm projectId={projectId} onCancel={() => setIssuing(false)}
      onIssued={(key, raw) => {
        ++ticket.current;
        setLoading(false);
        setIssuing(false);
        setKeys(items => [key, ...items.filter(k => k.id !== key.id)]);
        setIssued({ id: key.id, raw });
      }}
      onUncertain={() => {
        setIssuing(false);
        setError('We could not confirm creation. Refresh the list first. Revoke any unexpected key before trying again.');
      }} />}
    {issued && <OneTimeKey value={issued.raw} dismiss={dismiss} />}
    {offboarded && <Offboarding name={offboarded} dismiss={() => setOffboarded('')} />}
    {!loading && !safety && <p role="status">Reports and encryption counts require a current project owner session and a compatible API.</p>}
    {usage && <div className="ks-key-usage">
      <LockKeyhole size={15} />
      <span>AES-256-GCM</span>
      <span>{usage.sealed_revisions.toLocaleString()} encrypted revisions with the active data key</span>
      {usage.rotation_recommended && <strong className="ks-key-warning">Rotation recommended · review project key usage</strong>}
    </div>}
    {loading ? <p role="status">Loading keys and reports…</p> : keys.length > 0 ?
      <section aria-label="Project keys" className="cz-card ks-key-list">
        {keys.map(key => <article key={key.id}>
          <div className="ks-key-title">
            <strong>{key.name}</strong>
            <small>{key.environment?.toUpperCase() || 'All environments'} · Created {new Date(key.created_at).toLocaleDateString()}</small>
            <div className="ks-key-tags">{key.scopes.map((scope, i) => <code key={i}>{scope}</code>)}</div>
            <div><KeyAccountAccess grant={key} /></div>
          </div>
          <div><span className="ks-key-caption">Expiry</span>
            {key.expires_at ? <time dateTime={key.expires_at}>{new Date(key.expires_at).toLocaleString()}</time> : 'None recorded'}
          </div>
          <div><span className="ks-key-caption">Workload report</span>
            <Health report={safety?.reports.find(r => r.key_id === key.id)} safety={safety} />
          </div>
          <Button size="sm" variant="outline" className="ks-key-revoke" disabled={revoking || issuing || !!error}
            aria-label={'Revoke ' + key.name} onClick={() => setTarget(key)}><Trash2 size={14} /> Revoke</Button>
        </article>)}
      </section> : !error && !issuing && <div className="cz-card ks-keys-empty">
        <KeyRound size={24} /><h3>No API keys for this project</h3>
        <p>Start with Alpha and choose the exact names your first job needs.</p>
      </div>}
    {safety?.reports_supported && <details className="ks-key-help">
      <summary><Activity size={15} /> How workload reporting works</summary>
      <p>Reports come from the workload. KeepSave does not test your provider. Use the Python SDK with a read key after a run.</p>
      <code>client.report_workload_health(project_id, "success")</code>
      <p>You can also report <code>vault_denied</code>, <code>provider_rejected</code> or <code>provider_unavailable</code>. Send at most one report every 30 seconds. A revoked key cannot report.</p>
    </details>}
    <TypedConfirmModal open={target !== null} onOpenChange={open => { if (!open) setTarget(null); }}
      title="Revoke API key" confirmPhrase={target?.name ?? ''} confirmLabel="Revoke key"
      description={target ? `Revoke “${target.name}” in ${target.environment || 'all environments'}? New reads will stop. You must also clear cached values and rotate credentials at the provider. This cannot be undone.` : ''}
      onConfirm={() => { if (target) void revoke(target); }} />
  </div>;
}

// Keep preview, one-time credential and late responses inside the originating project.
export function ProjectAPIKeysPanel(props: ProjectAPIKeysPanelProps) {
  return <ProjectKeys key={props.projectId} {...props} />;
}
