import { useEffect, useId, useRef, useState } from 'react';
import { getAccountSessions, invalidateBrowserSession, revokeAccountSession, type AccountSession } from '../api/client';
import { ConfirmDialog } from './ConfirmDialog';
import { AppWindow, CheckCircle, ChevronRight, History, RefreshCw, ShieldCheck } from './icons';

// Client descriptions are hints supplied by browsers. Only the server marks the current session.
function clientName(agent: string) {
  const browser = [
    [/Edg(e|A|iOS)?\//, 'Edge'],
    [/(Firefox|FxiOS)\//, 'Firefox'],
    [/OPR\//, 'Opera'],
    [/(Chrome|CriOS)\//, 'Chrome'],
    [/Version\/.+Safari\//, 'Safari'],
  ] as const;
  const systems = [
    [/iPhone/, 'iPhone'], [/iPad/, 'iPad'], [/Android/, 'Android'],
    [/Windows/, 'Windows'], [/Macintosh/, 'macOS'], [/CrOS/, 'ChromeOS'], [/Linux/, 'Linux'],
  ] as const;
  const name = browser.find(([pattern]) => pattern.test(agent))?.[1];
  const system = systems.find(([pattern]) => pattern.test(agent))?.[1];
  if (system) return `${name ?? 'Client'} on ${system}`;
  return name ?? 'Other client';
}

function localTime(iso: string) {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? 'Time unavailable' : date.toLocaleString(undefined, {
    year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit',
  });
}

type Outcome = { id: string; confirmed: boolean };

interface SessionRowProps {
  session: AccountSession;
  busy: boolean;
  pending: boolean;
  onEnd: (session: AccountSession, button: HTMLButtonElement) => void;
}

function SessionRow({ session, busy, pending, onEnd }: SessionRowProps) {
  const descriptionId = useId();
  const active = session.status === 'active';
  const client = clientName(session.user_agent);
  const Icon = session.current ? ShieldCheck : AppWindow;
  return <li className="ks-session-row">
    <div className="ks-session-summary">
      <span className={session.current ? 'ks-session-icon is-current' : 'ks-session-icon'}><Icon size={19} /></span>
      <div className="ks-session-info" id={descriptionId}>
        <strong>{session.current ? 'This browser session' : client}</strong>
        {session.current && <span>{client}</span>}
        <span>Signed in <time dateTime={session.created_at}>{localTime(session.created_at)}</time></span>
        {session.ip_address && <span className="ks-session-ip">{session.ip_address}</span>}
      </div>
      {active
        ? <button type="button" className="cz-btn" aria-describedby={descriptionId} disabled={busy} onClick={event => onEnd(session, event.currentTarget)}>
          {pending ? (session.current ? 'Signing out…' : 'Revoking…') : session.current ? 'Sign out' : 'Revoke'}
        </button>
        : <span className="ks-session-state">{session.status === 'revoked' ? 'Revoked' : 'Expired'}</span>}
    </div>
    <details className="ks-session-details">
      <summary><ChevronRight size={13} />Client details</summary>
      {session.status !== 'revoked' && <p>{active ? 'Expires' : 'Expired'} <time dateTime={session.expires_at}>{localTime(session.expires_at)}</time></p>}
      <p>{session.user_agent || 'Client information unavailable'}</p>
    </details>
  </li>;
}

export function AccountSessions() {
  const [sessions, setSessions] = useState<AccountSession[] | null>(null);
  const [read, setRead] = useState<'loading' | 'ready' | 'failed'>('loading');
  const [attempt, setAttempt] = useState(0);
  const [target, setTarget] = useState<AccountSession | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const trigger = useRef<HTMLButtonElement | null>(null);

  function refresh() {
    setRead('loading');
    setAttempt(previous => previous + 1);
  }

  useEffect(() => {
    let active = true;
    getAccountSessions().then(({ sessions: rows }) => {
      if (!active) return;
      if (!Array.isArray(rows)) throw new Error('Invalid session response');
      setSessions(rows);
      setRead('ready');
      setOutcome(previous => {
        if (!previous || previous.confirmed) return previous;
        return rows.some(row => row.id === previous.id && row.status === 'revoked')
          ? { ...previous, confirmed: true } : null;
      });
    }).catch(() => { if (active) setRead('failed'); });
    return () => { active = false; };
  }, [attempt]);

  async function endSession(session: AccountSession) {
    if (isBlocked(session)) return;
    setPending(session.id);
    setOutcome(null);
    try {
      await revokeAccountSession(session.id);
    } catch {
      setOutcome({ id: session.id, confirmed: false });
      return;
    } finally {
      setPending(null);
    }
    if (session.current) {
      invalidateBrowserSession();
      return;
    }
    // Keep the committed result visible even if the following GET fails.
    setSessions(previous => previous?.map(row => row.id === session.id ? { ...row, status: 'revoked' } : row) ?? null);
    setOutcome({ id: session.id, confirmed: true });
    refresh();
  }

  const current = sessions?.find(session => session.current);
  const others = sessions?.filter(session => !session.current && session.status === 'active') ?? [];
  const history = sessions?.filter(session => !session.current && session.status !== 'active') ?? [];
  const conflict = outcome?.confirmed && sessions?.some(row => row.id === outcome.id && row.status === 'active');
  const busy = pending !== null || read === 'loading';
  const needsRefresh = read === 'failed' || !!conflict || outcome?.confirmed === false;
  function isBlocked(session: AccountSession) {
    return busy || (needsRefresh && (!session.current || outcome?.id === session.id));
  }
  const row = (session: AccountSession) => <SessionRow
    key={session.id}
    session={session}
    pending={pending === session.id}
    busy={isBlocked(session)}
    onEnd={(selected, button) => {
      if (selected.current) return void endSession(selected);
      trigger.current = button;
      setTarget(selected);
    }}
  />;
  let warning = '';
  if (outcome?.confirmed === false) {
    warning = read === 'failed'
      ? 'Revocation has not been confirmed. The session list is unavailable. Refresh to check again.'
      : 'Revocation has not been confirmed. Refresh to check the session before trying again.';
  } else if (conflict) {
    warning = 'The server confirmed revocation, but the list still shows this session as active. Refresh to check again.';
  } else if (read === 'failed') {
    warning = outcome?.confirmed
      ? 'Session revoked. The rest of the list may be out of date. Refresh to check it.'
      : sessions ? 'Could not refresh. These sessions may be out of date.' : 'Could not load your sessions. Refresh to try again.';
  }

  return <section className="ks-sessions" aria-labelledby="account-sessions-title">
    <header className="ks-sessions-heading">
      <h2 id="account-sessions-title" ref={heading} tabIndex={-1}>Your sessions</h2>
      <button type="button" className="cz-btn" onClick={refresh} aria-label="Refresh sessions" disabled={busy || target !== null}>
        <RefreshCw size={15} />{read === 'loading' && sessions ? 'Refreshing…' : 'Refresh'}
      </button>
    </header>
    {warning && <p className="ks-session-message is-warning" role="alert">{warning}</p>}
    {!warning && outcome?.confirmed && <p className="ks-session-message" role="status"><CheckCircle size={17} />Session revoked. You’re still signed in here.</p>}
    {!sessions && read === 'loading' && <p role="status">Loading your sessions…</p>}
    {sessions && <div className="cz-card ks-sessions-panel" aria-busy={busy}>
      {current && <ul aria-label="Current session">{row(current)}</ul>}
      <div className="ks-other-sessions">
        <h3>Other active sessions</h3>
        {others.length
          ? <ul>{others.map(row)}</ul>
          : <p>{needsRefresh || read === 'loading' ? 'No other active sessions in the last known list.' : 'No other active sessions in the latest results.'}</p>}
      </div>
      {history.length > 0 && <details className="ks-session-history">
        <summary><History size={17} />Past sessions ({history.length})<ChevronRight size={15} /></summary>
        <ul>{history.map(row)}</ul>
      </details>}
    </div>}
    {sessions && sessions.length >= 100 && <p className="ks-session-limit">Showing the 100 most recent sessions. Older sign-ins may still be active.</p>}
    <ConfirmDialog
      open={target !== null}
      onOpenChange={open => { if (!open) setTarget(null); }}
      title="Revoke this session?"
      description={target ? `${clientName(target.user_agent)} signed in on ${localTime(target.created_at)}${target.ip_address ? ' from ' + target.ip_address : ''}. KeepSave will block its next request. You’ll stay signed in here.` : ''}
      confirmLabel="Revoke session"
      onConfirm={() => { if (target) void endSession(target); }}
      onRestoreFocus={() => {
        const button = trigger.current;
        if (button?.isConnected && !button.disabled) button.focus();
        else heading.current?.focus();
      }}
    />
  </section>;
}
