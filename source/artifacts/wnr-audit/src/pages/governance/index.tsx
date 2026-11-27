import { useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { useListTenants } from "@workspace/api-client-react";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Switch } from "@/components/ui/switch";
import { Skeleton } from "@/components/ui/skeleton";
import { Database, FolderGit2, RefreshCw, Search, FolderOpen, File, Loader2 } from "lucide-react";
import { apiFetch } from "@/lib/apiFetch";
import { useToast } from "@/hooks/use-toast";
import { GovernancePoliciesPanel } from "./policies-panel";

interface CatalogSummary {
  sites: { total: number; inScope: number };
  drives: { total: number; inScope: number; synced: number };
  items: { total: number; shared: number; totalBytes: number };
}

interface SpSite {
  id: string;
  siteId: string;
  url: string | null;
  title: string | null;
  inScope: boolean;
}

interface SpDrive {
  id: string;
  driveId: string;
  name: string | null;
  inScope: boolean;
  deltaLink: string | null;
  lastFullAt: string | null;
  lastIncrementalAt: string | null;
  lastStatus: string | null;
  lastError: string | null;
}

interface SpItem {
  id: string;
  name: string;
  path: string | null;
  isFolder: boolean;
  size: number;
  isShared: boolean;
  modifiedAt: string | null;
}

interface SyncResult {
  itemsChanged: number;
  errors: number;
  status: "completed" | "failed";
  kind: "full" | "incremental";
}

function formatBytes(bytes: number): string {
  if (bytes <= 0) return "0 KB";
  const mb = bytes / 1024 ** 2;
  if (mb >= 1024) return `${(mb / 1024).toFixed(2)} GB`;
  if (mb >= 1) return `${mb.toFixed(1)} MB`;
  return `${(bytes / 1024).toFixed(0)} KB`;
}

export default function GovernanceCatalog() {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const { data: tenants } = useListTenants();
  const [tenantId, setTenantId] = useState("");
  const activeTenantId = tenantId || tenants?.[0]?.id || "";

  const [siteId, setSiteId] = useState("");
  const [driveId, setDriveId] = useState("");

  const summaryKey = ["governance-summary", activeTenantId];
  const { data: summary, isLoading: loadingSummary } = useQuery<CatalogSummary>({
    queryKey: summaryKey,
    queryFn: () => apiFetch(`/governance/tenants/${activeTenantId}/catalog/summary`),
    enabled: Boolean(activeTenantId),
  });

  const sitesKey = ["governance-sites", activeTenantId];
  const { data: sites, isLoading: loadingSites } = useQuery<SpSite[]>({
    queryKey: sitesKey,
    queryFn: () => apiFetch(`/governance/tenants/${activeTenantId}/sites`),
    enabled: Boolean(activeTenantId),
  });

  const drivesKey = ["governance-drives", siteId];
  const { data: drives, isLoading: loadingDrives } = useQuery<SpDrive[]>({
    queryKey: drivesKey,
    queryFn: () => apiFetch(`/governance/sites/${siteId}/drives`),
    enabled: Boolean(siteId),
  });

  const itemsKey = ["governance-items", driveId];
  const { data: items, isLoading: loadingItems } = useQuery<SpItem[]>({
    queryKey: itemsKey,
    queryFn: () => apiFetch(`/governance/drives/${driveId}/items`),
    enabled: Boolean(driveId),
  });

  const discoverSites = useMutation({
    mutationFn: () => apiFetch<{ discovered: number }>(`/governance/tenants/${activeTenantId}/sites/discover`, { method: "POST" }),
    onSuccess: (res) => {
      toast({ title: `${res.discovered} sites encontrados` });
      queryClient.invalidateQueries({ queryKey: sitesKey });
      queryClient.invalidateQueries({ queryKey: summaryKey });
    },
    onError: (err: Error) => toast({ title: "Falha ao descobrir sites", description: err.message, variant: "destructive" }),
  });

  const toggleSiteScope = useMutation({
    mutationFn: ({ id, inScope }: { id: string; inScope: boolean }) =>
      apiFetch(`/governance/sites/${id}/scope`, { method: "PATCH", body: JSON.stringify({ inScope }) }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: sitesKey }),
    onError: (err: Error) => toast({ title: "Falha ao alterar escopo do site", description: err.message, variant: "destructive" }),
  });

  const discoverDrives = useMutation({
    mutationFn: (id: string) => apiFetch<{ discovered: number }>(`/governance/sites/${id}/drives/discover`, { method: "POST" }),
    onSuccess: (res) => {
      toast({ title: `${res.discovered} bibliotecas encontradas` });
      queryClient.invalidateQueries({ queryKey: drivesKey });
      queryClient.invalidateQueries({ queryKey: summaryKey });
    },
    onError: (err: Error) => toast({ title: "Falha ao descobrir bibliotecas", description: err.message, variant: "destructive" }),
  });

  const toggleDriveScope = useMutation({
    mutationFn: ({ id, inScope }: { id: string; inScope: boolean }) =>
      apiFetch(`/governance/drives/${id}/scope`, { method: "PATCH", body: JSON.stringify({ inScope }) }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: drivesKey }),
    onError: (err: Error) => toast({ title: "Falha ao alterar escopo da biblioteca", description: err.message, variant: "destructive" }),
  });

  const syncDrive = useMutation({
    mutationFn: (id: string) => apiFetch<SyncResult>(`/governance/drives/${id}/sync`, { method: "POST" }),
    onSuccess: (res) => {
      toast({
        title: `Sincronização ${res.kind === "full" ? "completa" : "incremental"} concluída`,
        description: `${res.itemsChanged} itens atualizados${res.errors > 0 ? `, ${res.errors} erro(s)` : ""}`,
        variant: res.status === "failed" ? "destructive" : undefined,
      });
      queryClient.invalidateQueries({ queryKey: drivesKey });
      queryClient.invalidateQueries({ queryKey: itemsKey });
      queryClient.invalidateQueries({ queryKey: summaryKey });
    },
    onError: (err: Error) => toast({ title: "Falha na sincronização", description: err.message, variant: "destructive" }),
  });

  function selectSite(id: string) {
    setSiteId(id);
    setDriveId("");
  }

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between flex-wrap gap-3">
        <div>
          <h1 className="text-3xl font-display font-bold tracking-tight">Governança SharePoint</h1>
          <p className="text-muted-foreground mt-1">
            Catálogo de sites, bibliotecas e arquivos — nada é sincronizado sem marcar o escopo abaixo.
          </p>
        </div>
        {tenants && tenants.length > 0 && (
          <select
            className="border rounded-md px-3 py-2 text-sm bg-background"
            value={activeTenantId}
            onChange={(e) => {
              setTenantId(e.target.value);
              setSiteId("");
              setDriveId("");
            }}
          >
            {tenants.map((t) => (<option key={t.id} value={t.id}>{t.displayName}</option>))}
          </select>
        )}
      </div>

      {loadingSummary ? (
        <Skeleton className="h-24 w-full" />
      ) : summary && (
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
          <Card>
            <CardContent className="p-4 flex items-center gap-3">
              <Database className="h-5 w-5 text-muted-foreground shrink-0" />
              <div>
                <p className="text-2xl font-bold">{summary.sites.inScope}<span className="text-sm text-muted-foreground font-normal"> / {summary.sites.total}</span></p>
                <p className="text-xs text-muted-foreground">sites em escopo</p>
              </div>
            </CardContent>
          </Card>
          <Card>
            <CardContent className="p-4 flex items-center gap-3">
              <FolderGit2 className="h-5 w-5 text-muted-foreground shrink-0" />
              <div>
                <p className="text-2xl font-bold">{summary.drives.synced}<span className="text-sm text-muted-foreground font-normal"> / {summary.drives.inScope} em escopo</span></p>
                <p className="text-xs text-muted-foreground">bibliotecas sincronizadas</p>
              </div>
            </CardContent>
          </Card>
          <Card>
            <CardContent className="p-4 flex items-center gap-3">
              <File className="h-5 w-5 text-muted-foreground shrink-0" />
              <div>
                <p className="text-2xl font-bold">{summary.items.total.toLocaleString("pt-BR")}</p>
                <p className="text-xs text-muted-foreground">itens catalogados · {formatBytes(summary.items.totalBytes)} · {summary.items.shared} compartilhados</p>
              </div>
            </CardContent>
          </Card>
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <Card>
          <CardContent className="p-4 space-y-3">
            <div className="flex items-center justify-between">
              <h2 className="font-semibold text-sm">Sites</h2>
              <Button size="sm" variant="outline" className="gap-2" disabled={!activeTenantId || discoverSites.isPending} onClick={() => discoverSites.mutate()}>
                {discoverSites.isPending ? <RefreshCw className="h-3.5 w-3.5 animate-spin" /> : <Search className="h-3.5 w-3.5" />}
                Descobrir sites
              </Button>
            </div>
            {loadingSites ? (
              <Skeleton className="h-48 w-full" />
            ) : !sites || sites.length === 0 ? (
              <p className="text-sm text-muted-foreground py-8 text-center">Nenhum site catalogado ainda — clique em "Descobrir sites".</p>
            ) : (
              <div className="border rounded-md divide-y max-h-96 overflow-y-auto">
                {sites.map((site) => (
                  <div
                    key={site.id}
                    className={`p-3 flex items-center gap-3 cursor-pointer ${siteId === site.id ? "bg-muted" : "hover:bg-muted/50"}`}
                    onClick={() => selectSite(site.id)}
                  >
                    <div className="flex-1 min-w-0">
                      <p className="text-sm font-medium truncate">{site.title ?? site.siteId}</p>
                      {site.url && <p className="text-xs text-muted-foreground truncate">{site.url}</p>}
                    </div>
                    <Badge variant="outline" className={site.inScope ? "bg-green-500/15 text-green-600 border-green-500/20 shrink-0" : "shrink-0"}>
                      {site.inScope ? "Em escopo" : "Fora de escopo"}
                    </Badge>
                    <Switch
                      checked={site.inScope}
                      onCheckedChange={(checked) => toggleSiteScope.mutate({ id: site.id, inScope: checked })}
                      onClick={(e) => e.stopPropagation()}
                    />
                  </div>
                ))}
              </div>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardContent className="p-4 space-y-3">
            <div className="flex items-center justify-between">
              <h2 className="font-semibold text-sm">Bibliotecas</h2>
              {siteId && (
                <Button size="sm" variant="outline" className="gap-2" disabled={discoverDrives.isPending} onClick={() => discoverDrives.mutate(siteId)}>
                  {discoverDrives.isPending ? <RefreshCw className="h-3.5 w-3.5 animate-spin" /> : <Search className="h-3.5 w-3.5" />}
                  Descobrir bibliotecas
                </Button>
              )}
            </div>
            {!siteId ? (
              <p className="text-sm text-muted-foreground py-8 text-center">Selecione um site para ver suas bibliotecas.</p>
            ) : loadingDrives ? (
              <Skeleton className="h-48 w-full" />
            ) : !drives || drives.length === 0 ? (
              <p className="text-sm text-muted-foreground py-8 text-center">Nenhuma biblioteca catalogada ainda — clique em "Descobrir bibliotecas".</p>
            ) : (
              <div className="border rounded-md divide-y max-h-96 overflow-y-auto">
                {drives.map((drive) => (
                  <div
                    key={drive.id}
                    className={`p-3 flex items-center gap-3 cursor-pointer ${driveId === drive.id ? "bg-muted" : "hover:bg-muted/50"}`}
                    onClick={() => setDriveId(drive.id)}
                  >
                    <div className="flex-1 min-w-0">
                      <p className="text-sm font-medium truncate">{drive.name ?? drive.driveId}</p>
                      <p className="text-xs text-muted-foreground truncate">
                        {drive.deltaLink
                          ? `Última sinc.: ${drive.lastIncrementalAt ?? drive.lastFullAt ?? "—"}`
                          : "Nunca sincronizada"}
                        {drive.lastStatus === "failed" && drive.lastError ? ` · erro: ${drive.lastError}` : ""}
                      </p>
                    </div>
                    <Switch
                      checked={drive.inScope}
                      onCheckedChange={(checked) => toggleDriveScope.mutate({ id: drive.id, inScope: checked })}
                      onClick={(e) => e.stopPropagation()}
                    />
                    <Button
                      size="sm"
                      variant="outline"
                      className="gap-2 shrink-0"
                      disabled={!drive.inScope || (syncDrive.isPending && syncDrive.variables === drive.id)}
                      onClick={(e) => { e.stopPropagation(); syncDrive.mutate(drive.id); }}
                    >
                      {syncDrive.isPending && syncDrive.variables === drive.id ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
                      Sincronizar
                    </Button>
                  </div>
                ))}
              </div>
            )}
          </CardContent>
        </Card>
      </div>

      {driveId && (
        <Card>
          <CardContent className="p-4 space-y-3">
            <h2 className="font-semibold text-sm">Itens catalogados</h2>
            {loadingItems ? (
              <Skeleton className="h-64 w-full" />
            ) : !items || items.length === 0 ? (
              <p className="text-sm text-muted-foreground py-8 text-center">Nenhum item sincronizado ainda — clique em "Sincronizar" na biblioteca acima.</p>
            ) : (
              <div className="border rounded-md divide-y max-h-96 overflow-y-auto">
                {items.map((item) => (
                  <div key={item.id} className="p-3 flex items-center gap-3">
                    {item.isFolder ? <FolderOpen className="h-4 w-4 text-muted-foreground shrink-0" /> : <File className="h-4 w-4 text-muted-foreground shrink-0" />}
                    <div className="flex-1 min-w-0">
                      <p className="text-sm font-medium truncate">{item.name}</p>
                      {item.path && <p className="text-xs text-muted-foreground truncate">{item.path}</p>}
                    </div>
                    {!item.isFolder && <span className="text-xs text-muted-foreground shrink-0">{formatBytes(item.size)}</span>}
                    {item.isShared && (
                      <Badge variant="outline" className="bg-blue-500/15 text-blue-600 border-blue-500/20 shrink-0">Compartilhado</Badge>
                    )}
                  </div>
                ))}
              </div>
            )}
          </CardContent>
        </Card>
      )}

      {activeTenantId && (
        <div className="space-y-3">
          <h2 className="text-xl font-display font-bold tracking-tight">Políticas de governança</h2>
          <GovernancePoliciesPanel tenantId={activeTenantId} />
        </div>
      )}
    </div>
  );
}
