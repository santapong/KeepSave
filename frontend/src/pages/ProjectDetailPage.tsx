import { ArrowLeft, Plus } from '@/components/icons';
import { useState, useEffect } from 'react';
import { useParams, Link, Routes, Route, useNavigate, useLocation } from 'react-router-dom';
import { getProject, exportEnv, rotateProjectKeys } from '../api/client';
import { SecretsPanel } from '../components/SecretsPanel';
import { PromotionWizard } from '../components/PromotionWizard';
import { PromotionsList } from '../components/PromotionsList';
import { AuditLogViewer } from '../components/AuditLogViewer';
import { ProjectAPIKeysPanel } from '../components/ProjectAPIKeysPanel';
import { TypedConfirmModal } from '../components/TypedConfirmModal';
import { useToast } from '@/hooks/useToast';
import { OrbitalPipeline } from '../components/cosmic/OrbitalPipeline';
import { Page, PageHeader, SectionHead } from '../components/cosmic/primitives';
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
  const navigate = useNavigate();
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
    setError('');
    getProject(id)
      .then(value => { if (active) setProject(value); })
      .catch((err) => { if (active) setError(err instanceof Error ? err.message : 'Failed to load project'); });
    return () => { active = false; };
  }, [id]);

  // Task A.2: Export .env for the selected environment, triggers a download.
  async function handleExport(env: Env) {
    if (!id || !project) return;
    setExportPickerOpen(false);
    setExporting(true);
    try {
      const content = await exportEnv(id, env);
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
      toast({
        title: 'Export failed',
        description: err instanceof Error ? err.message : 'Failed to export .env file.',
        variant: 'destructive',
      });
    } finally {
      setExporting(false);
    }
  }

  // Project storage rotation does not revoke workload or provider access.
  async function handleRotateAll() {
    if (!id) return;
    setRotating(true);
    try {
      await rotateProjectKeys(id);
      setRotationVersion(current => current + 1);
      toast({ title: 'Encryption key rotated', description: 'Current values were re-encrypted. API keys and provider tokens are unchanged.' });
    } catch (err) {
      toast({
        title: 'Rotation failed',
        description: err instanceof Error ? err.message : 'Failed to rotate project keys.',
        variant: 'destructive',
      });
    } finally {
      setRotating(false);
    }
  }

  if (error) {
    return (
      <Page>
        <div className="cz-login-error">{error}</div>
      </Page>
    );
  }

  if (!project) {
    return (
      <Page>
        <div className="cz-faint" style={{ padding: '24px 0', fontSize: 11, letterSpacing: '0.14em', textTransform: 'uppercase' }}>
          Loading project…
        </div>
      </Page>
    );
  }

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
      <Link to="/" className="cz-btn cz-btn-ghost" style={{ marginBottom: 18, display: 'inline-flex' }}>
        <ArrowLeft size={14} /> All projects
      </Link>

      <PageHeader
        eyebrow={`Project · prj_${project.id.slice(0, 6)}`}
        title={project.name}
        sub={project.description || undefined}
        actions={
          <>
            <div style={{ position: 'relative' }}>
              <button className="cz-btn" disabled={exporting} onClick={() => setExportPickerOpen((v) => !v)}>
                {exporting ? 'Exporting…' : 'Export plaintext .env'}
              </button>
              {exportPickerOpen && (
                <div
                  role="menu"
                  className="cz-card"
                  style={{
                    position: 'absolute',
                    top: 'calc(100% + 6px)',
                    right: 0,
                    zIndex: 50,
                    minWidth: 170,
                    display: 'flex',
                    flexDirection: 'column',
                    padding: 6,
                    gap: 2,
                  }}
                  onMouseLeave={() => setExportPickerOpen(false)}
                >
                  <div className="cz-eyebrow" style={{ padding: '6px 10px' }}>Environment</div>
                  {ENVIRONMENTS.map((e) => (
                    <button
                      key={e}
                      role="menuitem"
                      className="cz-btn cz-btn-ghost"
                      style={{ justifyContent: 'flex-start', textTransform: 'uppercase' }}
                      onClick={() => handleExport(e)}
                    >
                      {e}
                    </button>
                  ))}
                </div>
              )}
            </div>
            <button className="cz-btn" disabled={rotating} onClick={() => setRotateModalOpen(true)}>
              {rotating ? 'Rotating…' : 'Rotate encryption key'}
            </button>
            <button className="cz-btn cz-btn-primary" onClick={() => navigate(`/projects/${id}/promote`)}>
              <Plus size={14} /> Promote
            </button>
          </>
        }
      />

      <div className="ks-workspace-summary">
        <span>Created {new Date(project.created_at).toLocaleDateString()}</span>
        <span>Alpha · UAT · Production</span>
        <span>Encrypted at rest · AES-256-GCM</span>
      </div>

      {/* Tabs */}
      <nav className="cz-tabs" aria-label="Project pages">
        {tabs.map((tab) => (
          <Link
            key={tab.key}
            to={tab.path}
            aria-current={currentTab === tab.key ? 'page' : undefined}
            className={`cz-tab ${currentTab === tab.key ? 'cz-on' : ''}`}
          >
            {tab.label}
          </Link>
        ))}
      </nav>

      <div style={{ marginTop: 8 }}>
        <Routes>
          <Route index element={<SecretsPanel projectId={id!} />} />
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
        onConfirm={handleRotateAll}
      />
    </Page>
  );
}
