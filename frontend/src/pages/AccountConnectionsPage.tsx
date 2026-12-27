import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { getConnections, startSocialLogin, type Provider, type Providers } from '../api/socialAuth';
import '../styles/auth.css';
import { AccountSafety } from '../components/AccountSafety';
import { AccountDelegations } from '../components/AccountDelegations';
import { useCapabilities } from '../hooks/useCapabilities';
import { AccountSessions } from '../components/AccountSessions';
import { PageHeader } from '../components/cosmic/primitives';
import '../styles/account.css';

function SignInConnections() {
  const [connections, setConnections] = useState<{ connected: Provider[]; available: Providers } | null>(null);
  const [pending, setPending] = useState<Provider | null>(null);
  const [error, setError] = useState('');
  const [params, setParams] = useSearchParams();
  const [linked] = useState(() => params.get('connected') === '1');
  useEffect(() => {
    if (!params.has('connected')) return;
    const next = new URLSearchParams(params);
    next.delete('connected');
    setParams(next, { replace: true });
  }, [params, setParams]);
  useEffect(() => {
    let active = true;
    getConnections().then((data) => { if (active) setConnections(data); }).catch(() => { if (active) setError('Could not load your sign-in connections. Please reload to try again.'); });
    return () => { active = false; };
  }, []);
  async function connect(provider: Provider) {
    setError(''); setPending(provider);
    try { await startSocialLogin(provider, 'link'); }
    catch (error) { setError(error instanceof Error ? error.message : 'Could not connect this provider.'); setPending(null); }
  }
  return (
    <section aria-labelledby="account-methods-title" className="cz-card ks-sign-in-options">
      <h2 id="account-methods-title">Sign-in connections</h2>
      {linked && !!connections?.connected.length && <p role="status">Your sign-in connection has been saved.</p>}
      {error && <p className="ks-auth-error" role="alert">{error}</p>}
      {!connections && !error && <p role="status">Loading your connections…</p>}
      {connections && <div className="ks-connections-list">
        {(['github', 'google'] as const).map(provider => {
          const connected = connections.connected.includes(provider);
          const available = connections.available[provider];
          const name = provider === 'github' ? 'GitHub' : 'Google';
          return (
            <div key={provider} className="ks-connections-row">
              <div>
                <strong>{name}</strong>
                <p>{connected ? 'Connected to this account' : available ? 'Use this provider to sign in next time.' : 'Awaiting provider setup.'}</p>
              </div>
              {available && !connected && (
                <button className="cz-btn" aria-label={`Connect ${name}`} disabled={!!pending} onClick={() => void connect(provider)}>
                  {pending === provider ? 'Connecting…' : 'Connect'}
                </button>
              )}
            </div>
          );
        })}
      </div>}
    </section>
  );
}

export function AccountConnectionsPage() {
  const { enabled } = useCapabilities();
  // Removing a sign-in method also revokes other sessions on the server.
  const [revision, setRevision] = useState(0);
  return (
    <div className="cz-page ks-account-settings">
      <PageHeader title="Account settings" />
      <div className="ks-account-grid">
        <AccountSessions key={revision} />
        <div className="ks-account-options">
          <SignInConnections key={revision} />
          <AccountSafety onMethodsChanged={() => setRevision(value => value + 1)} />
          {enabled('mcp_delegation') && <AccountDelegations />}
        </div>
      </div>
    </div>
  );
}
