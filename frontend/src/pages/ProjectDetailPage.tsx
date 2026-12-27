import { ArrowLeft, ChevronDown, Download, GitPullRequest, History, KeyRound, LockKeyhole, RefreshCw, ShieldCheck, Activity, Clock, RotateCcw } from '@/components/icons';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Dialog, DialogContent, DialogTitle, DialogDescription } from '@/components/ui/dialog';
import { ProjectMark } from '../components/ProjectMark';
import { useState, useEffect, useRef } from 'react';
import { useParams, Link, Routes, Route, useLocation } from 'react-router-dom';
import { getProject, exportEnv, rotateProjectKeys } from '../api/client';
import { SecretsPanel } from '../components/SecretsPanel';
import { PromotionWizard } from '../components/PromotionWizard';
import { PromotionsList } from '../components/PromotionsList';
import { AuditLogViewer } from '../components/AuditLogViewer';
import { ProjectAPIKeysPanel } from '../components/ProjectAPIKeysPanel';
import { TypedConfirmModal } from '../components/TypedConfirmModal';
import { useToast } from '@/hooks/useToast';
import { OrbitalPipeline } from '../components/cosmic/OrbitalPipeline';
import { Page, SectionHead } from '../components/cosmic/primitives';
import type { Project } from '../types';
import { ProjectRecoveryPanel } from '../components/ProjectRecoveryPanel';
import { SecretLifecyclePanel } from '../components/SecretLifecyclePanel';
import { SafeAuditPanel } from '../components/SafeAuditPanel';
import { useCapabilities } from '../hooks/useCapabilities';

const ENVIRONMENTS = ['alpha', 'uat', 'prod'] as const;
type Env = (typeof ENVIRONMENTS)[number];

type Tab = 'secrets' | 'promote' | 'promotions' | 'audit' | 'api-keys' | 'recovery' | 'lifecycle';

export function ProjectDetailPage() {
  const { enabled } = useCapabilities();
  const { id } = useParams<{ id: string }>();
  const [project, setProject] = useState<Project | null>(null);
  const [error, setError] = useState('');
  const [exporting, setExporting] = useState(false);
  const [exportPickerOpen, setExportPickerOpen] = useState(false);
  const [rotating, setRotating] = useState(false);
  const [rotationVersion, setRotationVersion] = useState(0);
  const [rotateModalOpen, setRotateModalOpen] = useState(false);
  const tabBar = useRef<HTMLElement>(null);
  const actionsTrigger = useRef<HTMLButtonElement>(null);
  const pendingExport = useRef<AbortController | null>(null);
  const projectVersion = useRef(0);
  const location = useLocation();
  const { toast } = useToast();

  const currentTab: Tab = (() => {
    const path = location.pathname;
    if (path.includes('/promote')) return 'promote';
    if (path.includes('/promotions')) return 'promotions';
    if (path.includes('/audit')) return 'audit';
    if (path.includes('/api-keys')) return 'api-keys';
    if (path.includes('/lifecycle')) return 'lifecycle';
    if (path.includes('/recovery')) return 'recovery';
    return 'secrets';
  })();

  useEffect(() => {
    if (!id) return;
    let active = true;
    setProject(null);
    setRotating(false);
    setExportPickerOpen(false);
    setRotateModalOpen(false);
    setError('');
    getProject(id)
      .then(value => { if (active) setProject(value); })
      .catch((err) => { if (active) setError(err instanceof Error ? err.message : 'Failed to load project'); });
    return () => { active = false; projectVersion.current++; };
  }, [id]);

  useEffect(() => {
    setExporting(false);
    const abort = () => pendingExport.current?.abort();
    window.addEventListener('pagehide', abort);
    return () => {
      abort();
      window.removeEventListener('pagehide', abort);
    };
  }, [location.pathname]);

  // Task A.2: Export .env for the selected environment, triggers a download.
  async function handleExport(env: Env) {
    if (!id || !project) return;
    setExportPickerOpen(false);
    setExporting(true);
    pendingExport.current?.abort();
    const controller = new AbortController();
    pendingExport.current = controller;
    try {
      const content = await exportEnv(id, env, controller.signal);
      if (controller.signal.aborted || document.hidden) return;
      const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${project.name}.${env}.env`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      toast({ title: 'Exported', description: `Downloaded ${env.toUpperCase()} secrets as .env file.` });
    } catch (err) {
      if (controller.signal.aborted) return;
      toast({
        title: 'Export failed',
        description: err instanceof Error ? err.message : 'Failed to export .env file.',
        variant: 'destructive',
      });
    } finally {
      if (controller === pendingExport.current) {
        pendingExport.current = null;
        setExporting(false);
      }
    }
  }

  // Project storage rotation does not revoke workload or provider access.
  async function handleRotateAll() {
    if (!id) return;
    const version = projectVersion.current;
    setRotating(true);
    try {
      await rotateProjectKeys(id);
      if (version !== projectVersion.current) return;
      setRotationVersion(current => current + 1);
      toast({ title: 'Encryption key rotated', description: 'Current values were re-encrypted. API keys and provider tokens are unchanged.' });
    } catch (err) {
      if (version !== projectVersion.current) return;
      toast({
        title: 'Rotation failed',
        description: err instanceof Error ? err.message : 'Failed to rotate project keys.',
        variant: 'destructive',
      });
    } finally {
      if (version === projectVersion.current) setRotating(false);
    }
  }

  useEffect(() => {
    const nav = tabBar.current;
    const link = nav?.querySelector<HTMLElement>('[aria-current="page"]');
    if (!nav || !link) return;
    function keepVisible() {
      if (!nav || !link) return;
      const area = nav.getBoundingClientRect();
      const active = link.getBoundingClientRect();
      if (active.right > area.right) nav.scrollLeft += active.right - area.right + 12;
      else if (active.left < area.left) nav.scrollLeft -= area.left - active.left + 12;
    }
    keepVisible();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(keepVisible);
    observer.observe(nav);
    return () => observer.disconnect();
  }, [currentTab, project]);

  if (error) {
    return (
      <Page>
        <div className="cz-login-error">{error}</div>
      </Page>
    );
  }

  if (!project || project.id !== id) {
    return (
      <Page>
        <div className="cz-faint" style={{ padding: '24px 0', fontSize: 11, letterSpacing: '0.14em', textTransform: 'uppercase' }}>
          Loading project…
        </div>
      </Page>
    );
  }

  const icons = { secrets: LockKeyhole, promote: GitPullRequest, promotions: History, audit: Activity, 'api-keys': KeyRound, recovery: RotateCcw, lifecycle: Clock };
  const tabs: { key: Tab; label: string; path: string }[] = [
    { key: 'secrets', label: 'Secrets', path: `/projects/${id}` },
    { key: 'promote', label: 'Pipeline', path: `/projects/${id}/promote` },
    { key: 'promotions', label: 'History', path: `/projects/${id}/promotions` },
    { key: 'audit', label: 'Audit', path: `/projects/${id}/audit` },
    { key: 'api-keys', label: 'API Keys', path: `/projects/${id}/api-keys` },
    ...(enabled('team_vault') ? [{ key: 'lifecycle' as const, label: 'Lifecycle', path: `/projects/${id}/lifecycle` }] : []),
    ...(enabled('encrypted_recovery') ? [{ key: 'recovery' as const, label: 'Recovery', path: `/projects/${id}/recovery` }] : []),
  ];


  return (
    <Page>
      <div className="ks-project-context">
        <Link to="/" className="ks-back"><ArrowLeft size={15} /> All projects</Link>
        <span className="ks-encryption"><ShieldCheck size={15} /> AES-256-GCM</span>
      </div>
      <header className="ks-project-head">
        <div className="ks-project-identity">
          <ProjectMark name={project.name} />
          <div>
            <h1>{project.name}</h1>
            {project.description && <p>{project.description}</p>}
            <div className="ks-project-details">
              <code>prj_{project.id.slice(0, 8)}</code>
              <span>Created {new Date(project.created_at).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })}</span>
            </div>
          </div>
        </div>
        <div className="ks-project-tools">
          <DropdownMenu>
            <DropdownMenuTrigger ref={actionsTrigger} className="cz-btn" disabled={exporting || rotating}>
              {exporting ? 'Exporting…' : rotating ? 'Rotating…' : 'Project actions'} <ChevronDown size={15} />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="ks-project-actions">
              <DropdownMenuItem onSelect={() => setExportPickerOpen(true)}><Download size={16} /> Export plaintext .env</DropdownMenuItem>
              <DropdownMenuItem onSelect={() => setRotateModalOpen(true)}><RefreshCw size={16} /> Rotate encryption key</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          {currentTab === 'secrets' && <Link className="cz-btn" to={`/projects/${id}/promote`}>
            <GitPullRequest size={15} /> Promote
          </Link>}
        </div>
      </header>

      <nav ref={tabBar} className="ks-project-tabs" aria-label="Project pages">
        {tabs.map(tab => {
          const Icon = icons[tab.key];
          return <Link key={tab.key} to={tab.path} aria-current={currentTab === tab.key ? 'page' : undefined}>
            <Icon size={16} />{tab.label}
          </Link>;
        })}
      </nav>

      <Dialog key={project.id} open={exportPickerOpen} onOpenChange={setExportPickerOpen}>
        <DialogContent className="ks-export-dialog" onCloseAutoFocus={event => { event.preventDefault(); actionsTrigger.current?.focus(); }}>
          <DialogTitle>Export plaintext .env</DialogTitle>
          <DialogDescription>Choose an environment in {project.name}. The downloaded file contains unencrypted values. Store it privately and keep it out of source control.</DialogDescription>
          {ENVIRONMENTS.map(env => <button type="button" key={env} className="cz-btn" onClick={() => handleExport(env)}>
            <Download size={16} /> Download {env === 'prod' ? 'Production' : env === 'alpha' ? 'Alpha' : 'UAT'} .env
          </button>)}
          <button type="button" className="cz-btn cz-btn-ghost" onClick={() => setExportPickerOpen(false)}>Cancel</button>
        </DialogContent>
      </Dialog>
      <div>
        <Routes>
          <Route index element={<SecretsPanel key={rotationVersion} projectId={id!} />} />
          <Route path="recovery" element={enabled('encrypted_recovery') ? <ProjectRecoveryPanel key={id} projectId={id!} projectName={project.name} /> : <p className="cz-muted">Encrypted recovery is unavailable on this instance.</p>} />
          <Route
            path="promote"
            element={
              <div>
                <SectionHead index="01" title="Promotion pipeline" meta="alpha · uat · prod" />
                <OrbitalPipeline
                  stages={[
                    { id: 'alpha', label: 'alpha', sub: 'Development' },
                    { id: 'uat', label: 'uat', sub: 'Staging' },
                    { id: 'prod', label: 'prod', sub: 'Production' },
                  ]}
                />
                <SectionHead index="02" title="Promote changes" meta="diff · approve · apply" style={{ marginTop: 38 }} />
                <PromotionWizard projectId={id!} />
              </div>
            }
          />
          <Route path="promotions" element={<PromotionsList projectId={id!} />} />
          <Route path="audit" element={enabled('team_vault') ? <SafeAuditPanel key={id} projectId={id!} /> : <AuditLogViewer projectId={id!} />} />
          <Route path="lifecycle" element={enabled('team_vault') ? <SecretLifecyclePanel key={id} projectId={id!} /> : <p className="cz-muted">Lifecycle controls are unavailable on this installation.</p>} />
          <Route path="api-keys" element={<ProjectAPIKeysPanel projectId={id!} rotationVersion={rotationVersion} />} />
        </Routes>
      </div>

      <TypedConfirmModal
        open={rotateModalOpen}
        onOpenChange={setRotateModalOpen}
        title="Rotate project encryption key"
        description={`Rotate the data encryption key for "${project.name}". API keys and provider tokens will stay valid. Retained history and promotion snapshots remain readable through their original keys.`}
        confirmPhrase={project.name}
        confirmLabel="Rotate encryption key"
        restoreFocus={() => actionsTrigger.current?.focus()}
        onConfirm={handleRotateAll}
      />
    </Page>
  );
}
