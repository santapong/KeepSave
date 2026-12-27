import { useEffect, useRef, useState, type FormEvent } from 'react';
import { createAPIKey, previewAPIKey, type KeyPreview } from '../api/client';
import type { APIKey } from '../types';
import { AlertTriangle, Eye, KeyRound, ShieldCheck } from './icons';
import { Button } from './ui/button';

const environments = { alpha: 'Alpha', uat: 'UAT', prod: 'PROD', all: 'All environments' } as const;
const filters = { exact: 'Exact names', prefix: 'Name prefix', all: 'All keys' } as const;
const rights = { read: 'Read', write: 'Write', delete: 'Delete' } as const;
type Action = keyof typeof rights;
type Filter = keyof typeof filters;
type Environment = keyof typeof environments;
type Grant = { name: string; scopes: string[]; environment?: string; expiresAt: string };
type Review = { grant: Grant; result: KeyPreview };

function matchesReview(key: APIKey, grant: Grant, projectId: string) {
  if (!key?.id || key.project_id !== projectId || key.name !== grant.name ||
    (key.environment ?? undefined) !== grant.environment ||
    !key.expires_at || Date.parse(key.expires_at) !== Date.parse(grant.expiresAt) ||
    !Array.isArray(key.scopes) || key.scopes.length !== grant.scopes.length) return false;
  const scopes = [...key.scopes].sort();
  return [...grant.scopes].sort().every((scope, index) => scope === scopes[index]);
}

function scopeRules(filter: Filter, input: string, actions: Action[]) {
  const names = filter === 'all' ? [''] : filter === 'prefix'
    ? [input.trim().replace(/\*$/, '')]
    : [...new Set(input.split(/\r?\n/).map(line => line.trim()).filter(Boolean))];
  const patterns = names.map(n => filter === 'prefix' ? n + '*' : n);
  const scopes = actions.flatMap(action => patterns.map(pattern => pattern ? action + ':' + pattern : action));
  let error = '';
  if (filter !== 'all' && (!names.length || names.some(name => !name))) {
    error = 'Enter a name or prefix to limit access.';
  } else if (names.some(name => /[=\s*\p{Cc}]/u.test(name))) {
    error = 'Remove spaces, control characters, equals signs and extra wildcards.';
  } else if (patterns.some(name => new TextEncoder().encode(name).length > 255)) {
    error = 'Each name or pattern must fit in 255 bytes.';
  } else if (!actions.length) {
    error = 'Select at least one permission.';
  } else if (scopes.length > 100) {
    error = 'Use up to 100 combinations of permissions and names.';
  }
  return { scopes, error };
}

function Options<T extends string>({ label, options, value, onChange }: {
  label: string; options: Record<T, string>; value: T; onChange: (value: T) => void;
}) {
  return <fieldset className="ks-key-options">
    <legend>{label}</legend>
    <div>{(Object.keys(options) as T[]).map(item =>
      <label key={item}>
        <input type="radio" name={label} checked={value === item} onChange={() => onChange(item)} />
        <span>{options[item]}</span>
      </label>)}</div>
  </fieldset>;
}

interface FormProps {
  projectId: string;
  onCancel: () => void;
  onIssued: (key: APIKey, raw: string) => void;
  onUncertain: () => void;
}

export function KeyGrantForm({ projectId, onCancel, onIssued, onUncertain }: FormProps) {
  const [name, setName] = useState('');
  const [environment, setEnvironment] = useState<Environment>('alpha');
  const [hours, setHours] = useState(24);
  const [filter, setFilter] = useState<Filter>('exact');
  const [names, setNames] = useState('');
  const [actions, setActions] = useState<Action[]>(['read']);
  const [review, setReview] = useState<Review | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState<'preview' | 'create' | null>(null);
  const sending = useRef(false);
  const reviewHeading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (!review || !window.matchMedia?.('(max-width: 1050px)').matches) return;
    reviewHeading.current?.focus({ preventScroll: true });
    reviewHeading.current?.scrollIntoView?.({ block: 'start' });
  }, [review]);
  const { scopes, error: scopeError } = scopeRules(filter, names, actions);
  const needsConfirmation = filter !== 'exact' || environment === 'all' || environment === 'prod'
    || actions.some(action => action !== 'read') || !review?.result.matches.length || review.result.truncated;
  const ready = name.trim().length > 0 && !scopeError;

  function invalidate() {
    setReview(null);
    setError('');
    setConfirmed(false);
  }
  function toggle(action: Action) {
    setActions(list => list.includes(action)
      ? list.filter(item => item !== action)
      : [...list.filter(item => !(action === 'write' && item === 'delete')), action].sort());
  }
  async function preview(event: FormEvent) {
    event.preventDefault();
    if (!ready || busy || sending.current) return;
    invalidate();
    setBusy('preview');
    const grant = {
      name: name.trim(), scopes, environment: environment === 'all' ? undefined : environment,
      // Keep exact comparisons on installations storing whole-second DATETIME.
      expiresAt: new Date(Math.floor(Date.now() / 1000) * 1000 + hours * 3_600_000).toISOString(),
    };
    try {
      const result = await previewAPIKey(projectId, grant.scopes, grant.environment);
      setReview({ grant, result });
    } catch {
      setError('Access could not be previewed. Check your project permissions and try again.');
    } finally {
      setBusy(null);
    }
  }
  async function issue() {
    if (!review || !ready || sending.current || busy || (needsConfirmation && !confirmed)) return;
    const grant = review.grant;
    if (Date.parse(grant.expiresAt) < Date.now() + 60_000) {
      invalidate();
      setError('This preview expired. Preview access again before creating a key.');
      return;
    }
    sending.current = true;
    setBusy('create');
    try {
      const result = await createAPIKey(grant.name, projectId, grant.scopes, grant.environment, grant.expiresAt);
      if (typeof result.raw_key !== 'string' || !result.raw_key || document.hidden ||
        !matchesReview(result.api_key, grant, projectId)) {
        onUncertain();
        return;
      }
      onIssued(result.api_key, result.raw_key);
    } catch {
      // A committed one-time key cannot be safely fetched or posted again.
      onUncertain();
    }
  }

  return <section className="ks-grant cz-card" aria-label="Create a workload key">
    <form onSubmit={preview} onChange={invalidate}>
      <div className="ks-grant-stage"><span>1</span> Configure access</div>
      <fieldset disabled={busy !== null} className="ks-key-fields">
        <div className="ks-key-pair">
          <label>Key name
            <input value={name} placeholder="tender-importer" maxLength={255} autoComplete="off" required
              onChange={event => setName(event.target.value)} />
          </label>
          <label>Lifetime
            <select value={hours} onChange={event => setHours(Number(event.target.value))}>
              <option value={1}>1 hour</option><option value={24}>24 hours</option>
              <option value={168}>7 days</option><option value={720}>30 days</option>
              <option value={2160}>90 days</option>
            </select>
          </label>
        </div>
        <Options label="Environment" options={environments} value={environment} onChange={setEnvironment} />
        <Options label="Secret access" options={filters} value={filter} onChange={choice => { setFilter(choice); setNames(''); }} />
        {filter === 'exact' && <label>Secret names
          <textarea rows={2} value={names} onChange={event => setNames(event.target.value)}
            spellCheck={false} placeholder={'IMPORT_FEED_URL\nIMPORT_FEED_TOKEN'} aria-describedby="ks-key-hint" />
        </label>}
        {filter === 'prefix' && <label>Prefix
          <input value={names} spellCheck={false} autoComplete="off" onChange={event => setNames(event.target.value)}
            placeholder="IMPORT_" aria-describedby="ks-key-hint" />
        </label>}
        <p id="ks-key-hint" className="ks-key-hint">{filter === 'exact' ? 'One exact name per line. Names are case sensitive.'
          : filter === 'prefix' ? 'Includes current and future names starting with this prefix.'
          : 'Includes every current and future secret in the selected environment scope.'}</p>
        <fieldset className="ks-key-options">
          <legend>Permissions</legend>
          <div>{(Object.keys(rights) as Action[]).map(action =>
            <label key={action}>
              <input type="checkbox" checked={actions.includes(action) || (action === 'delete' && actions.includes('write'))}
                disabled={action === 'delete' && actions.includes('write')} onChange={() => toggle(action)} />
              <span>{rights[action]}</span>
            </label>)}</div>
        </fieldset>
        {actions.includes('write') && <p className="ks-key-warning">Write also allows deletion under KeepSave’s existing scope rules.</p>}
        {scopeError && (names || !actions.length) && <p role="alert" className="ks-key-warning">{scopeError}</p>}
        {error && <p role="alert" className="ks-key-warning">{error}</p>}
      </fieldset>
      <div className="ks-key-actions">
        <Button disabled={!ready || busy !== null} type="submit" variant={review ? 'outline' : 'default'}>
          <Eye size={16} />{busy === 'preview' ? 'Checking…' : 'Preview access'}
        </Button>
        <Button variant="ghost" type="button" onClick={onCancel} disabled={busy === 'create'}>Cancel</Button>
      </div>
    </form>
    <aside className="ks-grant-review" aria-label="Access preview" aria-live="polite">
      <h3 ref={reviewHeading} tabIndex={-1} className="ks-grant-stage"><span>2</span> Review access</h3>
      <div className="ks-grant-facts">
        <div><small>Environment</small><strong>{environments[environment]}</strong></div>
        <div><small>Lifetime</small><strong>{hours >= 168 ? hours / 24 + ' days' : hours === 1 ? '1 hour' : '24 hours'}</strong></div>
      </div>
      {environment === 'all' && filter === 'all' && <p className="ks-key-warning">
        Unrestricted actions also apply to the owner’s application directory. Unrestricted read includes account activity.
      </p>}
      {!scopeError && <div className="ks-key-tags">{scopes.map(scope => <code key={scope}>{scope}</code>)}</div>}
      {!review ? <div className="ks-preview-prompt">
        <ShieldCheck size={24} /><p>Preview access to see which names match. Values stay encrypted during review.</p>
      </div> :
        <>
          <div className="ks-key-matches">
            <strong>{review.result.truncated ? 'First 100 matches' : review.result.matches.length + ' matching ' + (review.result.matches.length === 1 ? 'name' : 'names')}</strong>
            {!review.result.matches.length && <p>No current names match. Future matches will be accessible.</p>}
            <ul>{review.result.matches.map(({ key, environment: env }) =>
              <li key={env + '/' + key}><code>{key}</code><span>{env}</span></li>)}</ul>
          </div>
          <p>Expires <time dateTime={review.grant.expiresAt}>{new Date(review.grant.expiresAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}</time>. Matches can change after preview.</p>
          {needsConfirmation && <label className="ks-key-confirm">
            <input type="checkbox" checked={confirmed} onChange={event => setConfirmed(event.target.checked)} />
            <span>I reviewed {environment === 'all' ? 'all environments' : environments[environment]}, the permissions and {filter === 'exact' ? 'the selected names' : 'access to future matches'}.</span>
          </label>}
          {review.result.truncated && <p className="ks-key-warning"><AlertTriangle size={14} /> The grant includes matches beyond this list.</p>}
          <Button type="button" onClick={issue} disabled={busy !== null || (needsConfirmation && !confirmed)}>
            <KeyRound size={16} />{busy === 'create' ? 'Creating…' : 'Create key'}
          </Button>
        </>}
    </aside>
  </section>;
}
