import { useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { useListTenants } from "@workspace/api-client-react";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Checkbox } from "@/components/ui/checkbox";
import { Skeleton } from "@/components/ui/skeleton";
import { ShieldAlert, FolderOpen, File, Copy, Move, Loader2, ChevronLeft, X, History } from "lucide-react";
import { apiFetch } from "@/lib/apiFetch";
import { useToast } from "@/hooks/use-toast";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";

interface Site { id: string; displayName: string; webUrl: string }
interface Drive { id: string; name: string; webUrl: string }
interface ItemRow {
  id: string;
  name: string;
  type: "folder" | "file";
  itemCount: number | null;
  size: number | null;
  lastModifiedDateTime: string;
  stale: boolean;
  daysSinceModified: number;
}
interface ItemsResponse { items: ItemRow[]; writeAppConfigured: boolean }
interface MigrateResult {
  results: Array<{ itemId: string; ok: boolean; reason?: string }>;
  mode: "copy" | "move";
  warning: string;
}
interface Crumb { id: string | null; name: string }
interface VersionsResponse {
  versions: Array<{ id: string; lastModifiedDateTime?: string; size?: number }>;
  totalBytes: number;
  count: number;
}

const ROOT_CRUMB: Crumb = { id: null, name: "Raiz" };

function formatBytes(bytes: number): string {
  if (bytes <= 0) return "0 KB";
  const mb = bytes / 1024 ** 2;
  if (mb >= 1024) return `${(mb / 1024).toFixed(2)} GB`;
  if (mb >= 1) return `${mb.toFixed(1)} MB`;
  return `${(bytes / 1024).toFixed(0)} KB`;
}

function Breadcrumb({ path, onNavigate }: { path: Crumb[]; onNavigate: (depth: number) => void }) {
  return (
    <div className="flex items-center gap-1 text-sm flex-wrap">
      {path.map((crumb, i) => (
        <span key={i} className="flex items-center gap-1">
          {i > 0 && <span className="text-muted-foreground">/</span>}
          <button
            className={i === path.length - 1 ? "font-medium" : "text-muted-foreground hover:text-foreground hover:underline"}
            onClick={() => onNavigate(i)}
            disabled={i === path.length - 1}
          >
            {crumb.name}
          </button>
        </span>
      ))}
    </div>
  );
}

export default function LibrariesManager() {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const { data: tenants } = useListTenants();
  const [tenantId, setTenantId] = useState("");
  const activeTenantId = tenantId || tenants?.[0]?.id || "";

  const [siteId, setSiteId] = useState("");
  const [driveId, setDriveId] = useState("");
  const [path, setPath] = useState<Crumb[]>([ROOT_CRUMB]);
  const currentParentId = path[path.length - 1].id;

  const [destSiteId, setDestSiteId] = useState("");
  const [destDriveId, setDestDriveId] = useState("");
  const [destPath, setDestPath] = useState<Crumb[]>([ROOT_CRUMB]);
  const destParentId = destPath[destPath.length - 1].id;

  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [thresholdDays, setThresholdDays] = useState(90);
  const [versionsItem, setVersionsItem] = useState<ItemRow | null>(null);

  function resetSourceTo(nextSiteId: string) {
    setSiteId(nextSiteId);
    setDriveId("");
    setPath([ROOT_CRUMB]);
    setSelected(new Set());
  }
  function resetSourceDrive(nextDriveId: string) {
    setDriveId(nextDriveId);
    setPath([ROOT_CRUMB]);
    setSelected(new Set());
  }
  function navigateInto(folder: ItemRow) {
    setPath((prev) => [...prev, { id: folder.id, name: folder.name }]);
    setSelected(new Set());
  }
  function navigateTo(depth: number) {
    setPath((prev) => prev.slice(0, depth + 1));
    setSelected(new Set());
  }

  function resetDestTo(nextSiteId: string) {
    setDestSiteId(nextSiteId);
    setDestDriveId("");
    setDestPath([ROOT_CRUMB]);
  }
  function resetDestDrive(nextDriveId: string) {
    setDestDriveId(nextDriveId);
    setDestPath([ROOT_CRUMB]);
  }
  function navigateDestInto(folder: ItemRow) {
    setDestPath((prev) => [...prev, { id: folder.id, name: folder.name }]);
  }
  function navigateDestTo(depth: number) {
    setDestPath((prev) => prev.slice(0, depth + 1));
  }

  const { data: sites, isLoading: loadingSites } = useQuery<Site[]>({
    queryKey: ["library-sites", activeTenantId],
    queryFn: () => apiFetch(`/libraries/sites?tenantId=${activeTenantId}`),
    enabled: Boolean(activeTenantId),
  });

  const { data: drives, isLoading: loadingDrives } = useQuery<Drive[]>({
    queryKey: ["libraries", activeTenantId, siteId],
    queryFn: () => apiFetch(`/libraries?tenantId=${activeTenantId}&siteId=${siteId}`),
    enabled: Boolean(activeTenantId && siteId),
  });

  const { data: destDrives, isLoading: loadingDestDrives } = useQuery<Drive[]>({
    queryKey: ["libraries", activeTenantId, destSiteId],
    queryFn: () => apiFetch(`/libraries?tenantId=${activeTenantId}&siteId=${destSiteId}`),
    enabled: Boolean(activeTenantId && destSiteId),
  });

  const itemsQueryKey = ["library-items", activeTenantId, driveId, currentParentId, thresholdDays];
  const { data: itemsData, isLoading: loadingItems } = useQuery<ItemsResponse>({
    queryKey: itemsQueryKey,
    queryFn: () =>
      apiFetch(
        `/libraries/${driveId}/items?tenantId=${activeTenantId}${currentParentId ? `&parentId=${currentParentId}` : ""}&thresholdDays=${thresholdDays}`,
      ),
    enabled: Boolean(activeTenantId && driveId),
  });

  const { data: destItemsData, isLoading: loadingDestItems } = useQuery<ItemsResponse>({
    queryKey: ["library-items", activeTenantId, destDriveId, destParentId],
    queryFn: () =>
      apiFetch(`/libraries/${destDriveId}/items?tenantId=${activeTenantId}${destParentId ? `&parentId=${destParentId}` : ""}`),
    enabled: Boolean(activeTenantId && destDriveId),
  });

  const items = itemsData?.items ?? [];
  const staleCount = items.filter((f) => f.stale).length;
  const destFolders = (destItemsData?.items ?? []).filter((i) => i.type === "folder");

  const { data: versionsData, isLoading: loadingVersions } = useQuery<VersionsResponse>({
    queryKey: ["library-item-versions", activeTenantId, driveId, versionsItem?.id],
    queryFn: () => apiFetch(`/libraries/${driveId}/items/${versionsItem!.id}/versions?tenantId=${activeTenantId}`),
    enabled: Boolean(activeTenantId && driveId && versionsItem),
  });

  const sameDestinationAsSource = destDriveId === driveId && destParentId === currentParentId;

  function toggleSelected(id: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  }

  const migrate = useMutation({
    mutationFn: (mode: "copy" | "move") =>
      apiFetch<MigrateResult>(`/libraries/${driveId}/migrate`, {
        method: "POST",
        body: JSON.stringify({
          tenantId: activeTenantId,
          destinationDriveId: destDriveId,
          destinationParentId: destParentId ?? undefined,
          itemIds: Array.from(selected),
          mode,
        }),
      }),
    onSuccess: (res) => {
      const okCount = res.results.filter((r) => r.ok).length;
      const verb = res.mode === "copy" ? "copiadas" : "movidas";
      const failures = res.results.filter((r) => !r.ok);
      const description = failures.length > 0
        ? failures.map((f) => f.reason).filter(Boolean).join(" | ") || res.warning
        : res.warning;
      toast({
        title: `${okCount} de ${res.results.length} itens ${verb}`,
        description,
        variant: failures.length > 0 && okCount === 0 ? "destructive" : undefined,
      });
      setSelected(new Set());
      queryClient.invalidateQueries({ queryKey: itemsQueryKey });
      if (res.mode === "move") {
        queryClient.invalidateQueries({ queryKey: ["library-items", activeTenantId, destDriveId, destParentId] });
      }
    },
    onError: (err: Error) => toast({ title: "Operação indisponível", description: err.message, variant: "destructive" }),
  });

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between flex-wrap gap-3">
        <div>
          <h1 className="text-3xl font-display font-bold tracking-tight">Gerenciar Bibliotecas</h1>
          <p className="text-muted-foreground mt-1">Identifique pastas e arquivos obsoletos no SharePoint e organize a limpeza.</p>
        </div>
        {tenants && tenants.length > 0 && (
          <select
            className="border rounded-md px-3 py-2 text-sm bg-background"
            value={activeTenantId}
            onChange={(e) => {
              setTenantId(e.target.value);
              resetSourceTo("");
              resetDestTo("");
            }}
          >
            {tenants.map((t) => (<option key={t.id} value={t.id}>{t.displayName}</option>))}
          </select>
        )}
      </div>

      <div className="flex gap-3 flex-wrap items-end">
        <div>
          <label className="text-xs font-medium text-muted-foreground block mb-1">Biblioteca de origem</label>
          <div className="flex gap-2">
            <select className="border rounded-md px-3 py-2 text-sm bg-background min-w-[180px]" value={siteId} onChange={(e) => resetSourceTo(e.target.value)} disabled={!activeTenantId}>
              <option value="">{loadingSites ? "Carregando..." : "Site"}</option>
              {sites?.map((s) => (<option key={s.id} value={s.id}>{s.displayName}</option>))}
            </select>
            <select className="border rounded-md px-3 py-2 text-sm bg-background min-w-[180px]" value={driveId} onChange={(e) => resetSourceDrive(e.target.value)} disabled={!siteId}>
              <option value="">{loadingDrives ? "Carregando..." : "Biblioteca"}</option>
              {drives?.map((d) => (<option key={d.id} value={d.id}>{d.name}</option>))}
            </select>
          </div>
        </div>
        <select className="border rounded-md px-3 py-2 text-sm bg-background" value={thresholdDays} onChange={(e) => setThresholdDays(Number(e.target.value))}>
          <option value={30}>Paradas há 30+ dias</option>
          <option value={90}>Paradas há 90+ dias</option>
          <option value={180}>Paradas há 180+ dias</option>
          <option value={365}>Paradas há 1+ ano</option>
        </select>
      </div>

      {!driveId ? (
        <Card><CardContent className="py-12 text-center text-muted-foreground">Selecione um site e uma biblioteca para ver pastas e arquivos.</CardContent></Card>
      ) : (
        <>
          <div className="flex items-center justify-between flex-wrap gap-2">
            <div className="flex items-center gap-2">
              <Button variant="ghost" size="sm" className="gap-1 px-2" disabled={path.length <= 1} onClick={() => navigateTo(path.length - 2)}>
                <ChevronLeft className="h-4 w-4" /> Voltar
              </Button>
              <Breadcrumb path={path} onNavigate={navigateTo} />
            </div>
            <Badge variant="outline" className="bg-orange-500/15 text-orange-600 border-orange-500/20">
              {staleCount} de {items.length} parados há {thresholdDays}+ dias
            </Badge>
          </div>

          {loadingItems ? (
            <Skeleton className="h-64 w-full" />
          ) : items.length === 0 ? (
            <Card><CardContent className="py-12 text-center text-muted-foreground"><FolderOpen className="h-8 w-8 mx-auto mb-2" />Pasta vazia.</CardContent></Card>
          ) : (
            <Card>
              <CardContent className="p-0 divide-y">
                {items.map((item) => (
                  <div key={item.id} className="p-3 flex items-center gap-3">
                    <Checkbox checked={selected.has(item.id)} onCheckedChange={() => toggleSelected(item.id)} />
                    {item.type === "folder" ? (
                      <button className="flex items-center gap-2 flex-1 min-w-0 text-left hover:underline" onClick={() => navigateInto(item)}>
                        <FolderOpen className="h-4 w-4 text-muted-foreground shrink-0" />
                        <span className="text-sm font-medium truncate">{item.name}</span>
                      </button>
                    ) : (
                      <span className="flex items-center gap-2 flex-1 min-w-0">
                        <File className="h-4 w-4 text-muted-foreground shrink-0" />
                        <span className="text-sm font-medium truncate">{item.name}</span>
                      </span>
                    )}
                    {item.type === "folder" && (
                      <span className="text-xs text-muted-foreground shrink-0">
                        {item.itemCount} itens{item.size != null ? ` · ${formatBytes(item.size)}` : ""}
                      </span>
                    )}
                    {item.type === "file" && item.size != null && (
                      <span className="text-xs text-muted-foreground shrink-0">{formatBytes(item.size)}</span>
                    )}
                    {item.type === "file" && (
                      <Button variant="ghost" size="sm" className="gap-1 text-xs text-muted-foreground shrink-0 h-7 px-2" onClick={() => setVersionsItem(item)}>
                        <History className="h-3.5 w-3.5" /> Versões
                      </Button>
                    )}
                    <Badge
                      variant="outline"
                      className={`shrink-0 ${item.stale ? "bg-orange-500/15 text-orange-600 border-orange-500/20" : "bg-green-500/15 text-green-600 border-green-500/20"}`}
                    >
                      {item.stale ? `Parado há ${item.daysSinceModified} dias` : "Em uso"}
                    </Badge>
                  </div>
                ))}
              </CardContent>
            </Card>
          )}

          {itemsData?.writeAppConfigured && (
            <Card>
              <CardContent className="p-4 space-y-3">
                <label className="text-xs font-medium text-muted-foreground block">Destino (copiar/mover {selected.size > 0 ? `${selected.size} item(ns)` : "os itens marcados"} para)</label>
                <div className="flex gap-2 flex-wrap items-end">
                  <select className="border rounded-md px-3 py-2 text-sm bg-background min-w-[180px]" value={destSiteId} onChange={(e) => resetDestTo(e.target.value)} disabled={!activeTenantId}>
                    <option value="">Site de destino</option>
                    {sites?.map((s) => (<option key={s.id} value={s.id}>{s.displayName}</option>))}
                  </select>
                  <select className="border rounded-md px-3 py-2 text-sm bg-background min-w-[180px]" value={destDriveId} onChange={(e) => resetDestDrive(e.target.value)} disabled={!destSiteId}>
                    <option value="">{loadingDestDrives ? "Carregando..." : "Biblioteca de destino"}</option>
                    {destDrives?.map((d) => (<option key={d.id} value={d.id}>{d.name}</option>))}
                  </select>
                </div>

                {destDriveId && (
                  <div className="flex items-center gap-2">
                    <Button variant="ghost" size="sm" className="gap-1 px-2" disabled={destPath.length <= 1} onClick={() => navigateDestTo(destPath.length - 2)}>
                      <ChevronLeft className="h-4 w-4" /> Voltar
                    </Button>
                    <Breadcrumb path={destPath} onNavigate={navigateDestTo} />
                  </div>
                )}

                {destDriveId && (
                  loadingDestItems ? (
                    <Skeleton className="h-24 w-full" />
                  ) : destFolders.length === 0 ? (
                    <p className="text-xs text-muted-foreground py-2">Nenhuma subpasta aqui — os itens serão enviados para esta pasta.</p>
                  ) : (
                    <div className="border rounded-md divide-y max-h-48 overflow-y-auto">
                      {destFolders.map((folder) => (
                        <button key={folder.id} className="w-full text-left px-3 py-2 text-sm flex items-center gap-2 hover:bg-muted" onClick={() => navigateDestInto(folder)}>
                          <FolderOpen className="h-4 w-4 text-muted-foreground shrink-0" /> {folder.name}
                        </button>
                      ))}
                    </div>
                  )
                )}

                {sameDestinationAsSource && (
                  <p className="text-xs text-amber-600">O destino é a mesma pasta de origem.</p>
                )}

                <div className="flex items-center gap-2 justify-end pt-1">
                  <Button variant="ghost" size="sm" disabled={selected.size === 0 || migrate.isPending} onClick={() => setSelected(new Set())} className="gap-2 text-muted-foreground">
                    <X className="h-4 w-4" /> Cancelar seleção
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={selected.size === 0 || !destDriveId || sameDestinationAsSource || migrate.isPending}
                    onClick={() => migrate.mutate("copy")}
                    className="gap-2"
                  >
                    {migrate.isPending && migrate.variables === "copy" ? <Loader2 className="h-4 w-4 animate-spin" /> : <Copy className="h-4 w-4" />}
                    Copiar {selected.size > 0 ? `(${selected.size})` : ""}
                  </Button>
                  <Button
                    size="sm"
                    disabled={selected.size === 0 || !destDriveId || sameDestinationAsSource || migrate.isPending}
                    onClick={() => migrate.mutate("move")}
                    className="gap-2"
                  >
                    {migrate.isPending && migrate.variables === "move" ? <Loader2 className="h-4 w-4 animate-spin" /> : <Move className="h-4 w-4" />}
                    Mover {selected.size > 0 ? `(${selected.size})` : ""}
                  </Button>
                </div>
              </CardContent>
            </Card>
          )}

          {!itemsData?.writeAppConfigured ? (
            <Card className="border-amber-300 bg-amber-50 dark:bg-amber-950/20">
              <CardContent className="p-4 flex gap-3 items-start">
                <ShieldAlert className="h-5 w-5 text-amber-600 shrink-0 mt-0.5" />
                <div className="text-sm text-amber-800 dark:text-amber-300">
                  <strong>Identificação de pastas e arquivos obsoletos já é real</strong> — os dados acima vêm direto do SharePoint. As ações de <strong>copiar</strong> e <strong>mover</strong> ainda dependem do App Registration de escrita (Sites.ReadWrite.All), que ainda não foi provisionado.
                </div>
              </CardContent>
            </Card>
          ) : (
            <p className="text-xs text-muted-foreground">
              Aviso: copiar/mover preserva o conteúdo atual dos arquivos, mas não o histórico de versões anteriores. No modo mover, a origem só é apagada depois da cópia confirmada no destino.
            </p>
          )}
        </>
      )}

      <Dialog open={Boolean(versionsItem)} onOpenChange={(open) => !open && setVersionsItem(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Histórico de versões</DialogTitle>
            <DialogDescription>{versionsItem?.name}</DialogDescription>
          </DialogHeader>
          {loadingVersions ? (
            <Skeleton className="h-32 w-full" />
          ) : (
            <div className="space-y-3">
              <p className="text-sm">
                <strong>{versionsData?.count ?? 0}</strong> versões no histórico, somando <strong>{formatBytes(versionsData?.totalBytes ?? 0)}</strong>
                {versionsItem?.size != null && ` (versão atual: ${formatBytes(versionsItem.size)})`}
              </p>
              {versionsData && versionsData.versions.length > 0 && (
                <div className="border rounded-md divide-y max-h-56 overflow-y-auto">
                  {versionsData.versions.map((v) => (
                    <div key={v.id} className="px-3 py-2 text-xs flex items-center justify-between gap-2">
                      <span className="text-muted-foreground">{v.lastModifiedDateTime ?? "—"}</span>
                      <span>{formatBytes(v.size ?? 0)}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}
