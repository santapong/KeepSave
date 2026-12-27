import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import type { APIKey, Project } from '../types';
import { listAPIKeys, listProjects } from '../api/client';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { KeyAccountAccess } from '@/components/KeyAccountAccess';
import { Page, PageHeader } from '@/components/cosmic/primitives';
import { ArrowLeft, KeyRound } from '@/components/icons';

// Application records are account-level and cannot supply a project ID.
// Keep issuance, one-time display and revocation inside the project workflow.
export function ApplicationSettingsPage() {
  const [projects, setProjects] = useState<Project[]>([]);
  const [keys, setKeys] = useState<APIKey[]>([]);
  const [state, setState] = useState<'loading' | 'ready' | 'failed'>('loading');
  const [project, setProject] = useState('');
  useEffect(() => {
    let active = true;
    Promise.all([listProjects(), listAPIKeys()]).then(([owned, grants]) => {
      if (!active) return;
      setProjects(owned);
      setKeys(grants);
      setState('ready');
    }).catch(() => { if (active) setState('failed'); });
    return () => { active = false; };
  }, []);

  return (
    <Page>
      <Link to="/applications" className="cz-btn cz-btn-ghost" style={{ marginBottom: 16, display: 'inline-flex' }}>
        <ArrowLeft size={14} /> Back to Applications
      </Link>
      <PageHeader eyebrow="Platform · applications" title="Application settings"
        sub="Manage workload keys by project and review the application API." />
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 items-start">
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Project API keys</CardTitle>
            <CardDescription>Choose the project that owns the secrets. Preview names before issuing a key.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            {state === 'loading' && <p role="status">Loading projects…</p>}
            {state === 'failed' && <p role="alert">Could not load projects. <Link className="underline" to="/">Return to projects</Link></p>}
            {state === 'ready' && (projects.length === 0
              ? <Link className="cz-btn cz-btn-primary" to="/">Create a project first</Link>
              : <>
                <label className="block text-sm font-medium">Project
                  <select value={project} onChange={event => setProject(event.target.value)}
                    className="block w-full mt-2 border bg-background text-foreground rounded-lg p-2">
                    <option disabled value="">Choose a project</option>
                    {projects.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
                  </select>
                </label>
                {project && <Link className="cz-btn cz-btn-primary" to={`/projects/${project}/api-keys`}>
                  <KeyRound size={16} /> Create or manage keys
                </Link>}
                {keys.length > 0 && <h3 className="text-sm font-semibold">Your existing keys</h3>}
                {keys.map(key => {
                  const owner = projects.find(p => p.id === key.project_id);
                  return <div className="space-y-2 pt-3 border-t text-sm break-words" key={key.id}>
                    <strong>{key.name}</strong>
                    <p className="text-xs text-muted-foreground">
                      {owner?.name ?? 'Unavailable project'} · {key.environment?.toUpperCase() ?? 'All environments'} · Created {new Date(key.created_at).toLocaleDateString()}
                    </p>
                    <div className="flex flex-wrap gap-1">
                      {key.scopes.map((scope, i) => <Badge key={i} variant="outline">{scope}</Badge>)}
                      <KeyAccountAccess grant={key} />
                    </div>
                    {owner && <Link to={`/projects/${owner.id}/api-keys`} className="inline-block text-primary underline">Review or revoke {key.name}</Link>}
                  </div>;
                })}
              </>)}
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle className="text-base">API Reference</CardTitle>
            <CardDescription>
              Where the application directory is installed, use a human Bearer session. Legacy X-API-Key access requires a matching unrestricted action and no environment limit.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            <EndpointDoc method="GET" path="/api/v1/applications" description="List applications with search, category filter, and pagination" params="?search=&category=&limit=50&offset=0" />
            <EndpointDoc method="POST" path="/api/v1/applications" description="Create a new application" body='{"name": "My App", "url": "https://...", "description": "...", "icon": "\uD83D\uDE80", "category": "General"}' />
            <EndpointDoc method="GET" path="/api/v1/applications/:id" description="Get a single application by ID" />
            <EndpointDoc method="PUT" path="/api/v1/applications/:id" description="Update an application" body='{"name": "...", "url": "...", ...}' />
            <EndpointDoc method="DELETE" path="/api/v1/applications/:id" description="Delete an application" />
            <EndpointDoc method="POST" path="/api/v1/applications/:id/favorite" description="Toggle favorite status" />

          </CardContent>
        </Card>
      </div>
    </Page>
  );
}

function EndpointDoc({ method, path, description, params, body }: { method: string; path: string; description: string; params?: string; body?: string }) {
  const methodColors: Record<string, string> = {
    GET: 'bg-success hover:bg-success text-success-foreground',
    POST: 'bg-primary hover:bg-primary text-primary-foreground',
    PUT: 'bg-warning hover:bg-warning text-warning-foreground',
    DELETE: 'bg-destructive hover:bg-destructive text-destructive-foreground',
  };
  return (
    <div className="p-2.5 bg-muted rounded-lg border">
      <div className="flex items-center gap-2 mb-1">
        <Badge className={`${methodColors[method] || 'bg-muted text-muted-foreground'} text-[11px] font-bold font-mono px-2 py-0`}>
          {method}
        </Badge>
        <code className="text-xs text-foreground font-mono">{path}{params || ''}</code>
      </div>
      <p className="text-xs text-muted-foreground">{description}</p>
      {body && <pre className="mt-1.5 text-[11px] text-muted-foreground font-mono whitespace-pre-wrap">{body}</pre>}
    </div>
  );
}
