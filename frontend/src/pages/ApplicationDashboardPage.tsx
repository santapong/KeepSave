import { useState, useEffect, useCallback, useRef } from 'react';
import { Link } from 'react-router-dom';
import type { DashboardApplication } from '../types';
import { AppChatbot } from '../components/AppChatbot';
import * as api from '../api/client';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Badge } from '@/components/ui/badge';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from '@/components/ui/dialog';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import { Textarea } from '@/components/ui/textarea';
import { useToast } from '@/hooks/useToast';
import { Page, PageHeader, EmptyState } from '@/components/cosmic/primitives';
import { TypedConfirmModal } from '@/components/TypedConfirmModal';
import { AppWindow, Settings, Plus, Pencil, Trash2, Star, ArrowUpRight } from '@/components/icons';

function safeLink(value: string) {
  try {
    if (!/^https?:\/\//i.test(value) || /[?#\\\s]/.test(value)) return false;
    const url = new URL(value);
    return !!url.hostname && !url.username && !url.password && url.port !== '0';
  } catch {
    return false;
  }
}

function safeApp(app: DashboardApplication): DashboardApplication {
  return {
    ...app,
    url: safeLink(app.url) ? app.url : '',
    icon: app.icon && Array.from(app.icon).length <= 32 && !/[:/\\<>\p{Cc}]/u.test(app.icon) ? app.icon : '',
  };
}

export function ApplicationDashboardPage() {
  const [apps, setApps] = useState<DashboardApplication[]>([]);
  const [categories, setCategories] = useState<string[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');
  const [activeCategory, setActiveCategory] = useState('All');
  const [showAddForm, setShowAddForm] = useState(false);
  const [savingEntry, setSavingEntry] = useState(false);
  const [editingApp, setEditingApp] = useState<DashboardApplication | null>(null);
  const [page, setPage] = useState(0);
  const [deleteTarget, setDeleteTarget] = useState<DashboardApplication | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const [changing, setChanging] = useState<string | null>(null);
  const requestVersion = useRef(0);
  const [refreshVersion, setRefreshVersion] = useState(0);
  const refresh = () => setRefreshVersion(previous => previous + 1);
  const pageSize = 50;
  const { toast } = useToast();

  const load = useCallback(async () => {
    const version = ++requestVersion.current;
    setLoading(true);
    setUnavailable(false);
    try {
      const data = await api.listApplications(search, activeCategory, pageSize, page * pageSize);
      if (version !== requestVersion.current) return;
      if (!Array.isArray(data.applications)) throw new Error('Invalid directory response');
      if (page > 0 && !data.applications.length && page * pageSize >= data.total) {
        setPage(Math.max(0, Math.ceil(data.total / pageSize) - 1));
        return;
      }
      setApps(data.applications.map(safeApp));
      setCategories(data.categories || []);
      setTotal(data.total || 0);
    } catch {
      if (version !== requestVersion.current) return;
      setApps([]);
      setTotal(0);
      setUnavailable(true);
    }
    setLoading(false);
  }, [search, activeCategory, page]);

  useEffect(() => {
    void load();
    return () => { requestVersion.current += 1; };
  }, [load, refreshVersion]);

  // FE-F01/02/03: destructive delete is gated by a TypedConfirmModal (the user
  // must type the application name) instead of window.confirm.
  const performDelete = async (app: DashboardApplication) => {
    try {
      await api.deleteApplication(app.id);
      toast({ title: 'Application deleted', description: `"${app.name}" has been removed.` });
      refresh();
    } catch {
      toast({ title: 'Check the directory', description: 'Deletion could not be confirmed. Refresh before trying again.', variant: 'destructive' });
    }
  };

  const handleToggleFavorite = async (id: string) => {
    if (changing) return;
    const version = requestVersion.current;
    setChanging(id);
    try {
      const favorite = await api.toggleApplicationFavorite(id);
      if (version !== requestVersion.current) refresh();
      else setApps(current => current.map(app => app.id === id ? { ...app, is_favorite: favorite } : app));
    } catch {
      toast({ title: 'Check favorites', description: 'The change could not be confirmed. Refreshing the directory.', variant: 'destructive' });
      refresh();
    } finally {
      setChanging(null);
    }
  };

  return (
    <Page>
      <PageHeader
        eyebrow="Platform · applications"
        title="Applications"
        sub={unavailable || loading ? 'Your private directory of service links.' : `${total} ${search || activeCategory !== 'All' ? 'matching' : 'saved'} ${total === 1 ? 'application' : 'applications'}`}
        actions={
          <>
            <Button variant="outline" asChild>
              <Link to="/applications/settings" className="flex items-center gap-1.5">
                <Settings className="h-3.5 w-3.5" />
                Settings &amp; API
              </Link>
            </Button>
            <Button disabled={unavailable || loading} onClick={() => { setEditingApp(null); setShowAddForm(true); }}>
              <Plus className="h-3.5 w-3.5 mr-1.5" />
              Register Service
            </Button>
          </>
        }
      />

      {/* Search & Filter */}
      <div className="flex gap-3 mb-5 flex-wrap items-center">
        <Input
          type="text"
          aria-label="Search applications" placeholder="Search applications…"
          value={search}
          onChange={(e) => { setPage(0); setSearch(e.target.value); }}
          className="min-w-[220px] flex-1 max-w-[360px]"
        />
        <div className="flex gap-1 flex-wrap">
          {[...new Set(['All', ...categories])].map(cat => (
            <button key={cat} type="button" aria-pressed={activeCategory === cat}
              className="ks-directory-filter" onClick={() => { setPage(0); setActiveCategory(cat); }}>
              {cat}
            </button>
          ))}
        </div>
        {!unavailable && !loading && apps.length > 0 && <AppChatbot applications={apps} />}
      </div>

      {/* App Grid */}
      {unavailable ? (
        <div role="alert" className="cz-card p-6 space-y-3">
          <h2 className="font-semibold">Application directory unavailable</h2>
          <p>We couldn’t load your services. Settings and project keys are still available.</p>
          <Button variant="outline" onClick={load}>Retry</Button>
        </div>
      ) : loading ? (
        <div className="grid grid-cols-[repeat(auto-fill,minmax(min(290px,100%),1fr))] gap-4">
          {[...Array(6)].map((_, i) => (
            <Card key={i} className="p-5">
              <div className="flex justify-between items-start mb-3">
                <Skeleton className="h-12 w-12 rounded-xl" />
                <div className="flex gap-1">
                  <Skeleton className="h-6 w-6 rounded" />
                  <Skeleton className="h-6 w-6 rounded" />
                </div>
              </div>
              <Skeleton className="h-5 w-3/4 mb-2" />
              <Skeleton className="h-4 w-1/3 mb-3" />
              <Skeleton className="h-4 w-full" />
              <Skeleton className="h-4 w-2/3 mt-1" />
            </Card>
          ))}
        </div>
      ) : apps.length === 0 ? (
        <EmptyState title={search || activeCategory !== 'All' ? 'No matching applications' : 'No applications registered'}>
          {search || activeCategory !== 'All'
            ? <Button variant="outline" onClick={() => { setSearch(''); setActiveCategory('All'); setPage(0); }}>Clear filters</Button>
            : 'Register your first service to get started.'}
        </EmptyState>
      ) : (
        <div className="grid grid-cols-[repeat(auto-fill,minmax(min(290px,100%),1fr))] gap-4">
          {apps.map((app) => (
            <AppCard
              key={app.id}
              app={app}
              changing={changing !== null}
              onEdit={() => { setEditingApp(app); setShowAddForm(true); }}
              onDelete={() => setDeleteTarget(app)}
              onToggleFavorite={() => handleToggleFavorite(app.id)}
            />
          ))}
        </div>
      )}

      {/* Pagination */}
      {!loading && !unavailable && total > pageSize && (
        <div className="flex justify-center gap-2 mt-6">
          <Button
            variant="outline"
            size="sm"
            onClick={() => setPage((p) => Math.max(0, p - 1))}
            disabled={page === 0}
          >
            Previous
          </Button>
          <span className="flex items-center text-sm text-muted-foreground">
            Page {page + 1} of {Math.ceil(total / pageSize)}
          </span>
          <Button
            variant="outline"
            size="sm"
            onClick={() => setPage((p) => p + 1)}
            disabled={(page + 1) * pageSize >= total}
          >
            Next
          </Button>
        </div>
      )}

      {/* Add/Edit Form Modal */}
      <Dialog open={showAddForm} onOpenChange={(open) => { if (!open && !savingEntry) { setShowAddForm(false); setEditingApp(null); } }}>
        <DialogContent className="sm:max-w-[420px] max-h-[90vh] overflow-y-auto">
          <AddEditForm
            app={editingApp}
            saving={savingEntry}
            setSaving={setSavingEntry}
            onClose={() => { setShowAddForm(false); setEditingApp(null); }}
            onSaved={refresh}
          />
        </DialogContent>
      </Dialog>

      <TypedConfirmModal
        open={!!deleteTarget}
        onOpenChange={(open) => {
          if (!open) setDeleteTarget(null);
        }}
        title="Delete application"
        description={
          deleteTarget
            ? `This permanently removes "${deleteTarget.name}" from the dashboard. This action cannot be undone.`
            : ''
        }
        confirmPhrase={deleteTarget?.name ?? ''}
        confirmLabel="Delete application"
        onConfirm={() => {
          if (deleteTarget) performDelete(deleteTarget);
        }}
      />

    </Page>
  );
}

// --- AppCard Component ---

function AppCard({
  app,
  changing,
  onEdit,
  onDelete,
  onToggleFavorite,
}: {
  app: DashboardApplication;
  changing: boolean;
  onEdit: () => void;
  onDelete: () => void;
  onToggleFavorite: () => void;
}) {
  const link = app.url;

  return (
    <Card className="ks-directory-card flex min-w-0 flex-col">
      <CardContent className="p-5 flex flex-col flex-1">
        <div className="flex justify-between items-start mb-3">
          <div className="w-12 h-12 rounded-xl bg-background border border-border flex items-center justify-center overflow-hidden shrink-0">
            {app.icon ? (
              <span className="text-[28px]">{app.icon}</span>
            ) : (
              <AppWindow size={28} className="text-primary" />
            )}
          </div>
          <div className="flex gap-1">
            <Button
              variant="ghost"
              size="icon"
              className={cn('h-7 w-7', app.is_favorite ? 'text-warning' : 'text-muted-foreground')}
              onClick={onToggleFavorite}
              disabled={changing} aria-label={`Favorite ${app.name}`} aria-pressed={app.is_favorite} title="Favorite"
            >
              <Star className={cn('h-3.5 w-3.5', app.is_favorite && 'fill-current')} />
            </Button>
            <Button variant="ghost" size="icon" className="h-7 w-7 text-muted-foreground" onClick={onEdit} title="Edit" aria-label={`Edit ${app.name}`}>
              <Pencil className="h-3.5 w-3.5" />
            </Button>
            <Button variant="ghost" size="icon" className="h-7 w-7 text-muted-foreground" onClick={onDelete} title="Delete" aria-label={`Delete ${app.name}`}>
              <Trash2 className="h-3.5 w-3.5" />
            </Button>
          </div>
        </div>

        <div className="flex-1 min-w-0">
          <h3 className="mb-1.5 text-base font-bold text-foreground">
            {link ? <a href={link} target="_blank" rel="noopener noreferrer" className="ks-directory-link">
              {app.name} <ArrowUpRight size={16} />
            </a> : app.name}
          </h3>
          <Badge variant="secondary" className="text-xs">
            {app.category || 'General'}
          </Badge>
          <p className="mt-2.5 text-sm text-muted-foreground leading-relaxed line-clamp-3">
            {app.description || 'No description provided.'}
          </p>
        </div>
        <div className="ks-directory-meta">
          {link ? <span>{new URL(link).host}</span> : <span>Link unavailable · edit to repair</span>}
          <time dateTime={app.created_at}>{new Date(app.created_at).toLocaleDateString()}</time>
        </div>
      </CardContent>
    </Card>
  );
}

// --- Add/Edit Form ---

function AddEditForm({
  app,
  saving,
  setSaving,
  onClose,
  onSaved,
}: {
  app: DashboardApplication | null;
  saving: boolean;
  setSaving: (saving: boolean) => void;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [name, setName] = useState(app?.name || '');
  const [url, setUrl] = useState(app?.url || '');
  const [description, setDescription] = useState(app?.description || '');
  const [icon, setIcon] = useState(app?.icon || '');
  const [category, setCategory] = useState(app?.category || 'General');
  const [error, setError] = useState('');
  const { toast } = useToast();

  const isEdit = !!app;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (saving) return;
    if (!safeLink(url.trim())) {
      setError('Use an HTTP or HTTPS address without credentials, query parameters or a fragment.');
      return;
    }
    if (!name.trim() || Array.from(icon).length > 32 || /[:/\\<>]/.test(icon)) {
      setError('Enter a name and use only a short text or emoji icon.');
      return;
    }
    setSaving(true);
    setError('');
    try {
      if (isEdit) {
        await api.updateApplication(app.id, name, url, description, icon, category);
        toast({ title: 'Application updated', description: `"${name}" has been updated.` });
      } else {
        await api.createApplication(name, url, description, icon, category);
        toast({ title: 'Application registered', description: `"${name}" has been created.` });
      }
      onSaved();
      onClose();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to save';
      setError(msg);
      toast({ title: 'Error', description: msg, variant: 'destructive' });
    }
    setSaving(false);
  };

  return (
    <>
      <DialogHeader>
        <DialogTitle>
          {isEdit ? 'Edit Application' : 'Register New Service'}
        </DialogTitle>
        <DialogDescription>Save a private service link. Keep secrets and sign-in tokens out of this form.</DialogDescription>
      </DialogHeader>

      {error && (
        <div role="alert" className="p-2 px-3 rounded-lg bg-destructive/10 text-destructive text-sm mb-4">
          {error}
        </div>
      )}

      <form onSubmit={handleSubmit} aria-busy={saving}>
        <fieldset disabled={saving} className="space-y-4">
        <div className="space-y-2">
          <Label htmlFor="app-url">URL</Label>
          <Input id="app-url" maxLength={2048} type="url" autoComplete="off" value={url} onChange={(e) => setUrl(e.target.value)} required placeholder="https://..." />
        </div>

        <div className="space-y-2">
          <Label htmlFor="app-icon">Icon or initials (optional)</Label>
          <Input id="app-icon" value={icon} onChange={e => setIcon(e.target.value)} maxLength={32} placeholder="CI" />
        </div>

        <div className="space-y-2">
          <Label htmlFor="app-name">Name</Label>
          <Input id="app-name" maxLength={255} value={name} onChange={(e) => setName(e.target.value)} required placeholder="Service name" />
        </div>

        <div className="space-y-2">
          <Label htmlFor="app-description">Description</Label>
          <Textarea id="app-description" maxLength={4096} value={description} onChange={(e) => setDescription(e.target.value)} placeholder="What does this service do?" rows={3} />
        </div>

        <div className="space-y-2">
          <Label>Category</Label>
          <Select disabled={saving} value={category} onValueChange={setCategory}>
            <SelectTrigger aria-label="Category">
              <SelectValue placeholder="Select category" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="General">General</SelectItem>
              <SelectItem value="Automation">Automation</SelectItem>
              <SelectItem value="Dev Tools">Dev Tools</SelectItem>
              <SelectItem value="Infrastructure">Infrastructure</SelectItem>
              <SelectItem value="Personal">Personal</SelectItem>
              <SelectItem value="AI & ML">AI &amp; ML</SelectItem>
              <SelectItem value="Monitoring">Monitoring</SelectItem>
              <SelectItem value="Security">Security</SelectItem>
            </SelectContent>
          </Select>
        </div>

        <Button type="submit" disabled={saving} className="w-full mt-2">
          {saving ? 'Saving...' : isEdit ? 'Update Application' : 'Register Service'}
        </Button>
        </fieldset>
      </form>
    </>
  );
}
