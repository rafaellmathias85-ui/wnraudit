import { useEffect, useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { useListTenants } from "@workspace/api-client-react";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { HardDrive, ShieldAlert, ExternalLink, History, Loader2, RefreshCw, LogIn, Trash2, FileSpreadsheet } from "lucide-react";
import { apiFetch } from "@/lib/apiFetch";
import { useToast } from "@/hooks/use-toast";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";

interface SiteUsage {
  siteId: string;
  siteUrl: string | null;
  displayName: string;
  ownerDisplayName: string | null;
  lastActivityDate: string | null;
  fileCount: number;
  usedBytes: number;
  allocatedBytes: number;
  percentUsed: number | null;
  rootWebTemplate: string | null;
}
interface StorageOverviewResponse {
  generatedAt: string | null;
  period: string;
  sites: SiteUsage[];
  totalUsedBytes: number;
  totalAllocatedBytes: number;
}
interface VersionPolicyResponse {
  configured: boolean;
  policy: { DefaultTrimMode?: string | null; DefaultExpireAfterDays?: number | null; MajorVersionLimit?: number | null; Description?: string } | null;
}
interface DelegatedStatusResponse {
  status: {
    Status?: string;
    FilesProcessed?: number | null;
    VersionsProcessed?: number | null;
    VersionsDeleted?: number | null;
    VersionsFailed?: number | null;
    StorageReleasedInBytes?: number | null;
  } | null;
}
interface ReportStartResponse { ok: boolean; reportUrl: string; fileName: string }
interface ReportStatusResponse { status: string | null; inProgress: boolean; totalBytes: number | null; rowCount: number | null }
interface ScanSiteResult {
  siteId: string;
  displayName: string;
  siteUrl: string | null;
  status: "pending" | "running" | "done" | "error" | "skipped" | "forbidden";
  totalBytes: number | null;
  rowCount: number | null;
  error: string | null;
}
interface ScanStatusResponse { finished: boolean; totalSites: number; processedCount: number; totalBytes: number; sites: ScanSiteResult[] }

function formatBytes(bytes: number): string {
  if (bytes <= 0) return "0 GB";
  const gb = bytes / 1024 ** 3;
  if (gb >= 1024) return `${(gb / 1024).toFixed(2)} TB`;
  return `${gb.toFixed(2)} GB`;
}

const PERIOD_OPTIONS = [
  { value: "D7", label: "Últimos 7 dias" },
  { value: "D30", label: "Últimos 30 dias" },
  { value: "D90", label: "Últimos 90 dias" },
  { value: "D180", label: "Últimos 180 dias" },
];

export default function StorageOverview() {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const { data: tenants } = useListTenants();
  const [tenantId, setTenantId] = useState("");
  const activeTenantId = tenantId || tenants?.[0]?.id || "";
  const [period, setPeriod] = useState("D7");
  const [policySite, setPolicySite] = useState<SiteUsage | null>(null);
  const [days, setDays] = useState(30);
  const [cleanupAuth, setCleanupAuth] = useState<{ actionId: string; siteUrl: string } | null>(null);
  const [reportInfo, setReportInfo] = useState<{ reportUrl: string; fileName: string } | null>(null);
  const [scanId, setScanId] = useState<string | null>(null);

  // Retorno do login delegado (vai pra tela de login da Microsoft e volta aqui com os parâmetros).
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const actionId = params.get("cleanup_action_id");
    const site = params.get("cleanup_site");
    const cleanupError = params.get("cleanup_error");
    const returnedTenantId = params.get("tenantId");
    if (returnedTenantId) setTenantId(returnedTenantId);
    if (actionId && site) {
      setCleanupAuth({ actionId, siteUrl: site });
      toast({ title: "Autenticado", description: "Agora clique em \"Retenção de versões\" no site e depois em \"Executar limpeza real agora\"." });
      window.history.replaceState({}, "", window.location.pathname);
    } else if (cleanupError) {
      toast({ title: "Falha na autenticação", description: decodeURIComponent(cleanupError), variant: "destructive" });
      window.history.replaceState({}, "", window.location.pathname);
    }
  }, [toast]);

  const { data, isLoading, error } = useQuery<StorageOverviewResponse>({
    queryKey: ["storage-overview", activeTenantId, period],
    queryFn: () => apiFetch(`/storage/overview?tenantId=${activeTenantId}&period=${period}`),
    enabled: Boolean(activeTenantId),
  });

  const sites = data?.sites ?? [];

  const policyQueryKey = ["version-policy", activeTenantId, policySite?.siteUrl];
  const { data: policyData, isLoading: loadingPolicy } = useQuery<VersionPolicyResponse>({
    queryKey: policyQueryKey,
    queryFn: () => apiFetch(`/storage/version-policy?tenantId=${activeTenantId}&siteUrl=${encodeURIComponent(policySite!.siteUrl!)}`),
    enabled: Boolean(activeTenantId && policySite),
  });

  const hasDelegatedAuth = Boolean(cleanupAuth && policySite && cleanupAuth.siteUrl === policySite.siteUrl);

  const { data: statusData, refetch: refetchStatus, isFetching: loadingStatus } = useQuery<DelegatedStatusResponse>({
    queryKey: ["version-policy-delegated-status", activeTenantId, policySite?.siteUrl, cleanupAuth?.actionId],
    queryFn: () =>
      apiFetch(`/storage/version-policy/delegated-status?tenantId=${activeTenantId}&siteUrl=${encodeURIComponent(policySite!.siteUrl!)}&actionId=${cleanupAuth!.actionId}`),
    enabled: false,
  });

  const apply = useMutation({
    mutationFn: () =>
      apiFetch<{ ok: boolean; warning: string }>("/storage/version-policy/apply", {
        method: "POST",
        body: JSON.stringify({ tenantId: activeTenantId, siteUrl: policySite!.siteUrl!, expireAfterDays: days }),
      }),
    onSuccess: (res) => {
      toast({ title: "Política aplicada (bibliotecas novas)", description: res.warning });
      queryClient.invalidateQueries({ queryKey: policyQueryKey });
    },
    onError: (err: Error) => toast({ title: "Não foi possível aplicar", description: err.message, variant: "destructive" }),
  });

  const startAuth = useMutation({
    mutationFn: () => apiFetch<{ url: string }>(`/storage/version-policy/delegated-auth-url?tenantId=${activeTenantId}&siteUrl=${encodeURIComponent(policySite!.siteUrl!)}`),
    onSuccess: (res) => { window.location.href = res.url; },
    onError: (err: Error) => toast({ title: "Não foi possível iniciar autenticação", description: err.message, variant: "destructive" }),
  });

  const cleanup = useMutation({
    mutationFn: () =>
      apiFetch<{ ok: boolean; warning: string }>("/storage/version-policy/delegated-cleanup", {
        method: "POST",
        body: JSON.stringify({ tenantId: activeTenantId, siteUrl: policySite!.siteUrl!, actionId: cleanupAuth!.actionId, expireAfterDays: days }),
      }),
    onSuccess: (res) => {
      toast({ title: "Limpeza real iniciada", description: res.warning });
      queryClient.invalidateQueries({ queryKey: policyQueryKey });
    },
    onError: (err: Error) => toast({ title: "Não foi possível limpar", description: err.message, variant: "destructive" }),
  });

  const startReport = useMutation({
    mutationFn: () =>
      apiFetch<ReportStartResponse>("/storage/version-policy/delegated-report", {
        method: "POST",
        body: JSON.stringify({ tenantId: activeTenantId, siteId: policySite!.siteId, siteUrl: policySite!.siteUrl!, actionId: cleanupAuth!.actionId }),
      }),
    onSuccess: (res) => {
      setReportInfo({ reportUrl: res.reportUrl, fileName: res.fileName });
      toast({ title: "Relatório iniciado", description: "Pode levar um tempo pra Microsoft processar. Clique em \"Ver volume real de versões\" de novo pra checar." });
    },
    onError: (err: Error) => toast({ title: "Não foi possível gerar relatório", description: err.message, variant: "destructive" }),
  });

  const { data: reportStatusData, refetch: refetchReportStatus, isFetching: loadingReport } = useQuery<ReportStatusResponse>({
    queryKey: ["version-report-status", activeTenantId, policySite?.siteUrl, reportInfo?.reportUrl],
    queryFn: () =>
      apiFetch(
        `/storage/version-policy/delegated-report-status?tenantId=${activeTenantId}&siteId=${policySite!.siteId}&siteUrl=${encodeURIComponent(policySite!.siteUrl!)}&actionId=${cleanupAuth!.actionId}&reportUrl=${encodeURIComponent(reportInfo!.reportUrl)}&fileName=${encodeURIComponent(reportInfo!.fileName)}`,
      ),
    enabled: false,
  });

  const revealNames = useMutation({
    mutationFn: () => apiFetch("/storage/reveal-names", { method: "POST", body: JSON.stringify({ tenantId: activeTenantId }) }),
    onSuccess: () => {
      toast({ title: "Nomes reais ativados", description: "Pode levar alguns minutos pra Microsoft atualizar o relatório. Recarregue a tela em seguida." });
      queryClient.invalidateQueries({ queryKey: ["storage-overview", activeTenantId, period] });
    },
    onError: (err: Error) => toast({ title: "Não foi possível corrigir", description: err.message, variant: "destructive" }),
  });

  const anchorSiteUrl = sites.find((s) => s.siteUrl)?.siteUrl ?? null;

  const startBatchAuth = useMutation({
    mutationFn: () => {
      if (!anchorSiteUrl) throw new Error("Nenhum site deste tenant tem URL resolvida ainda — corrija os nomes ocultos primeiro.");
      return apiFetch<{ url: string }>(`/storage/version-policy/delegated-auth-url?tenantId=${activeTenantId}&siteUrl=${encodeURIComponent(anchorSiteUrl)}`);
    },
    onSuccess: (res) => { window.location.href = res.url; },
    onError: (err: Error) => toast({ title: "Não foi possível iniciar autenticação", description: err.message, variant: "destructive" }),
  });

  const startScan = useMutation({
    mutationFn: () =>
      apiFetch<{ scanId: string; totalSites: number }>("/storage/version-policy/scan-all", {
        method: "POST",
        body: JSON.stringify({
          tenantId: activeTenantId,
          actionId: cleanupAuth!.actionId,
          sites: sites.map((s) => ({ siteId: s.siteId, displayName: s.displayName, siteUrl: s.siteUrl })),
        }),
      }),
    onSuccess: (res) => {
      setScanId(res.scanId);
      toast({ title: "Varredura iniciada", description: `Processando ${res.totalSites} sites, um por vez. Pode levar bastante tempo.` });
    },
    onError: (err: Error) => toast({ title: "Não foi possível iniciar a varredura", description: err.message, variant: "destructive" }),
  });

  const { data: scanStatus } = useQuery<ScanStatusResponse>({
    queryKey: ["version-scan-status", activeTenantId, scanId],
    queryFn: () => apiFetch(`/storage/version-policy/scan-all/status?tenantId=${activeTenantId}&scanId=${scanId}`),
    enabled: Boolean(activeTenantId && scanId),
    refetchInterval: (query) => (query.state.data?.finished ? false : 15000),
  });

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between flex-wrap gap-3">
        <div>
          <h1 className="text-3xl font-display font-bold tracking-tight">Armazenamento</h1>
          <p className="text-muted-foreground mt-1">Espaço usado por site do SharePoint — arquivos, lixeira e histórico de versões somados.</p>
        </div>
        <div className="flex gap-2">
          {tenants && tenants.length > 0 && (
            <select className="border rounded-md px-3 py-2 text-sm bg-background" value={activeTenantId} onChange={(e) => setTenantId(e.target.value)}>
              {tenants.map((t) => (<option key={t.id} value={t.id}>{t.displayName}</option>))}
            </select>
          )}
          <select className="border rounded-md px-3 py-2 text-sm bg-background" value={period} onChange={(e) => setPeriod(e.target.value)}>
            {PERIOD_OPTIONS.map((p) => (<option key={p.value} value={p.value}>{p.label}</option>))}
          </select>
        </div>
      </div>

      {isLoading ? (
        <Skeleton className="h-64 w-full" />
      ) : error ? (
        <Card className="border-amber-300 bg-amber-50 dark:bg-amber-950/20">
          <CardContent className="p-4 flex gap-3 items-start">
            <ShieldAlert className="h-5 w-5 text-amber-600 shrink-0 mt-0.5" />
            <div className="text-sm text-amber-800 dark:text-amber-300">{(error as Error).message}</div>
          </CardContent>
        </Card>
      ) : (
        <>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <Card>
              <CardContent className="p-4">
                <p className="text-xs text-muted-foreground">Total usado (soma de todos os sites)</p>
                <p className="text-2xl font-bold mt-1">{formatBytes(data?.totalUsedBytes ?? 0)}</p>
              </CardContent>
            </Card>
            <Card>
              <CardContent className="p-4">
                <p className="text-xs text-muted-foreground">Sites no relatório</p>
                <p className="text-2xl font-bold mt-1">{sites.length}</p>
              </CardContent>
            </Card>
            <Card>
              <CardContent className="p-4">
                <p className="text-xs text-muted-foreground">Relatório atualizado em</p>
                <p className="text-2xl font-bold mt-1">{data?.generatedAt ?? "—"}</p>
              </CardContent>
            </Card>
          </div>

          {sites.length > 0 && sites.every((s) => !s.siteUrl) && (
            <Card className="border-amber-300 bg-amber-50 dark:bg-amber-950/20">
              <CardContent className="p-4 flex items-center justify-between flex-wrap gap-3">
                <div className="text-sm text-amber-800 dark:text-amber-300">
                  <strong>Nomes e URLs ainda ocultos neste tenant.</strong> Os nomes mostrados abaixo são códigos anônimos — ações de retenção de versões não funcionam até corrigir isso.
                </div>
                <Button size="sm" variant="outline" className="gap-2" onClick={() => revealNames.mutate()} disabled={revealNames.isPending}>
                  {revealNames.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <ShieldAlert className="h-4 w-4" />}
                  Corrigir nomes ocultos
                </Button>
              </CardContent>
            </Card>
          )}

          {sites.length > 0 && (
            <Card>
              <CardContent className="p-4 space-y-3">
                <div className="flex items-center justify-between flex-wrap gap-2">
                  <div>
                    <p className="text-sm font-medium">Histórico de versões — todos os sites</p>
                    <p className="text-xs text-muted-foreground">Varre site por site (login de admin necessário) e soma o total real do histórico de versões. Pode levar bastante tempo.</p>
                  </div>
                  <Button
                    size="sm"
                    variant="outline"
                    className="gap-2"
                    disabled={startBatchAuth.isPending || startScan.isPending || (scanStatus && !scanStatus.finished)}
                    onClick={() => (cleanupAuth ? startScan.mutate() : startBatchAuth.mutate())}
                  >
                    {startBatchAuth.isPending || startScan.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : cleanupAuth ? <FileSpreadsheet className="h-4 w-4" /> : <LogIn className="h-4 w-4" />}
                    {cleanupAuth ? "Calcular histórico de versões (todos os sites)" : "Autenticar e calcular (todos os sites)"}
                  </Button>
                </div>

                {scanStatus && (
                  <div className="space-y-2">
                    <div className="flex items-center justify-between text-sm">
                      <span>{scanStatus.processedCount} de {scanStatus.totalSites} sites processados{scanStatus.finished ? "" : " — em andamento"}</span>
                      <span className="font-semibold text-green-700 dark:text-green-400">Total até agora: {formatBytes(scanStatus.totalBytes)}</span>
                    </div>
                    <div className="border rounded-md divide-y max-h-64 overflow-y-auto">
                      {scanStatus.sites.map((s) => (
                        <div key={s.siteId} className="px-3 py-1.5 text-xs flex items-center justify-between gap-2">
                          <span className="truncate flex-1">{s.displayName}</span>
                          {s.status === "done" && <span className="text-green-700 dark:text-green-400">{formatBytes(s.totalBytes ?? 0)}</span>}
                          {s.status === "running" && <span className="text-muted-foreground flex items-center gap-1"><Loader2 className="h-3 w-3 animate-spin" /> processando...</span>}
                          {s.status === "pending" && <span className="text-muted-foreground">aguardando</span>}
                          {s.status === "skipped" && <span className="text-muted-foreground">não aplicável</span>}
                          {s.status === "forbidden" && <span className="text-amber-600" title={s.error ?? undefined}>sem acesso</span>}
                          {s.status === "error" && <span className="text-red-600" title={s.error ?? undefined}>falhou</span>}
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </CardContent>
            </Card>
          )}

          {sites.length === 0 ? (
            <Card>
              <CardContent className="py-12 text-center text-muted-foreground space-y-3">
                <HardDrive className="h-8 w-8 mx-auto" />
                <p>Nenhum site retornado pelo relatório. Isso costuma acontecer quando o tenant ainda está com os nomes/URLs ocultos por privacidade (configuração padrão da Microsoft).</p>
                <Button size="sm" variant="outline" className="gap-2" onClick={() => revealNames.mutate()} disabled={revealNames.isPending}>
                  {revealNames.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <ShieldAlert className="h-4 w-4" />}
                  Corrigir nomes ocultos
                </Button>
              </CardContent>
            </Card>
          ) : (
            <Card>
              <CardContent className="p-0 divide-y">
                {sites.map((site) => (
                  <div key={site.siteId} className="p-4 flex items-center gap-4">
                    <HardDrive className="h-4 w-4 text-muted-foreground shrink-0" />
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="text-sm font-medium truncate">{site.displayName}</span>
                        {site.siteUrl && (
                          <a href={site.siteUrl} target="_blank" rel="noopener noreferrer" className="text-muted-foreground hover:text-foreground shrink-0">
                            <ExternalLink className="h-3.5 w-3.5" />
                          </a>
                        )}
                      </div>
                      <p className="text-xs text-muted-foreground truncate">
                        {site.fileCount} arquivos{site.ownerDisplayName ? ` · dono: ${site.ownerDisplayName}` : ""}{site.lastActivityDate ? ` · última atividade: ${site.lastActivityDate}` : ""}
                      </p>
                    </div>
                    <Button
                      variant="outline"
                      size="sm"
                      className="gap-1 shrink-0"
                      disabled={!site.siteUrl}
                      title={site.siteUrl ? undefined : "Não foi possível resolver a URL deste site"}
                      onClick={() => { setPolicySite(site); setDays(30); setReportInfo(null); }}
                    >
                      <History className="h-3.5 w-3.5" /> Retenção de versões
                    </Button>
                    <div className="text-right shrink-0">
                      <p className="text-sm font-semibold">{formatBytes(site.usedBytes)}</p>
                      {site.percentUsed !== null && (
                        <Badge
                          variant="outline"
                          className={`mt-1 ${site.percentUsed >= 90 ? "bg-red-500/15 text-red-600 border-red-500/20" : site.percentUsed >= 70 ? "bg-orange-500/15 text-orange-600 border-orange-500/20" : "bg-green-500/15 text-green-600 border-green-500/20"}`}
                        >
                          {site.percentUsed}% da cota alocada
                        </Badge>
                      )}
                    </div>
                  </div>
                ))}
              </CardContent>
            </Card>
          )}

          <p className="text-xs text-muted-foreground">
            Fonte: relatório oficial "SharePoint site usage" da Microsoft (Graph Reports API), atualizado a cada ~24h pela própria Microsoft. O Graph não separa esse espaço em categorias (arquivos / lixeira / histórico de versões) — cada número acima é o total combinado do site. Pra ver quantas versões antigas um arquivo específico tem, abra-o em Gerenciar Bibliotecas e use "Ver versões". Pra ver o volume por subpasta, navegue dentro do site em Gerenciar Bibliotecas.
          </p>
        </>
      )}

      <Dialog open={Boolean(policySite)} onOpenChange={(open) => !open && setPolicySite(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Retenção de histórico de versões</DialogTitle>
            <DialogDescription>{policySite?.displayName}</DialogDescription>
          </DialogHeader>

          {loadingPolicy ? (
            <Skeleton className="h-24 w-full" />
          ) : !policyData?.configured ? (
            <Card className="border-amber-300 bg-amber-50 dark:bg-amber-950/20">
              <CardContent className="p-4 text-sm text-amber-800 dark:text-amber-300">
                Automação de versionamento (PnP) ainda não configurada neste servidor.
              </CardContent>
            </Card>
          ) : (
            <div className="space-y-4">
              <div className="text-sm text-muted-foreground">
                Política atual: <strong>{policyData.policy?.Description ?? "herda do tenant"}</strong>
                {policyData.policy?.DefaultExpireAfterDays ? ` · expira após ${policyData.policy.DefaultExpireAfterDays} dias` : ""}
              </div>

              <div className="space-y-1">
                <Label htmlFor="expire-days">Manter versões dos últimos (dias)</Label>
                <Input id="expire-days" type="number" min={30} value={days} onChange={(e) => setDays(Number(e.target.value))} className="max-w-[140px]" />
                <p className="text-xs text-muted-foreground">Mínimo exigido pelo SharePoint: 30 dias.</p>
              </div>

              <div className="flex items-center justify-between gap-2 pt-1">
                <span className="text-xs text-muted-foreground">Vale só para bibliotecas <strong>novas</strong> daqui pra frente.</span>
                <Button size="sm" variant="outline" disabled={apply.isPending || days < 30} onClick={() => apply.mutate()} className="gap-2">
                  {apply.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <History className="h-4 w-4" />}
                  Aplicar (bibliotecas novas)
                </Button>
              </div>

              <Card className="border-red-300 bg-red-50 dark:bg-red-950/20">
                <CardContent className="p-3 text-xs text-red-800 dark:text-red-300 space-y-2">
                  <p>
                    <strong>Limpeza real (irreversível).</strong> Apaga permanentemente todas as versões com mais de {days} dias em <strong>todas as bibliotecas já existentes</strong> deste site — a versão atual de cada arquivo nunca é afetada. O SharePoint só permite essa ação com um admin autenticado de verdade (não dá pra automatizar sem login). Roda como job em segundo plano e pode levar algumas horas pra refletir no espaço usado.
                  </p>
                  {!hasDelegatedAuth ? (
                    <Button size="sm" variant="destructive" className="gap-2" disabled={startAuth.isPending} onClick={() => startAuth.mutate()}>
                      {startAuth.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <LogIn className="h-4 w-4" />}
                      Autenticar como admin
                    </Button>
                  ) : (
                    <div className="flex items-center gap-2 flex-wrap">
                      <Button size="sm" variant="destructive" className="gap-2" disabled={cleanup.isPending || days < 30} onClick={() => cleanup.mutate()}>
                        {cleanup.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Trash2 className="h-4 w-4" />}
                        Executar limpeza real agora
                      </Button>
                      <Button variant="ghost" size="sm" className="gap-2 text-muted-foreground" onClick={() => refetchStatus()} disabled={loadingStatus}>
                        {loadingStatus ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}
                        Ver progresso
                      </Button>
                      <Button
                        variant="ghost"
                        size="sm"
                        className="gap-2 text-muted-foreground"
                        disabled={startReport.isPending || loadingReport}
                        onClick={() => (reportInfo ? refetchReportStatus() : startReport.mutate())}
                      >
                        {startReport.isPending || loadingReport ? <Loader2 className="h-4 w-4 animate-spin" /> : <FileSpreadsheet className="h-4 w-4" />}
                        Ver volume real de versões
                      </Button>
                    </div>
                  )}
                </CardContent>
              </Card>

              {statusData?.status && (
                <Card>
                  <CardContent className="p-3 text-sm space-y-1">
                    <p>Status: <strong>{statusData.status.Status ?? "—"}</strong></p>
                    {statusData.status.StorageReleasedInBytes != null && (
                      <p className="text-green-700 dark:text-green-400">
                        Espaço liberado: <strong>{formatBytes(statusData.status.StorageReleasedInBytes)}</strong>
                      </p>
                    )}
                    {statusData.status.FilesProcessed != null && <p>Arquivos processados: {statusData.status.FilesProcessed}</p>}
                    {statusData.status.VersionsProcessed != null && <p>Versões analisadas: {statusData.status.VersionsProcessed}</p>}
                    {statusData.status.VersionsDeleted != null && <p>Versões excluídas: {statusData.status.VersionsDeleted}</p>}
                    {statusData.status.VersionsFailed != null && <p>Falhas: {statusData.status.VersionsFailed}</p>}
                  </CardContent>
                </Card>
              )}

              {reportStatusData && (
                <Card>
                  <CardContent className="p-3 text-sm space-y-1">
                    <p>Status do relatório: <strong>{reportStatusData.status ?? "—"}</strong>{reportStatusData.inProgress ? " (ainda processando)" : ""}</p>
                    {reportStatusData.totalBytes != null ? (
                      <>
                        <p className="text-green-700 dark:text-green-400">
                          Histórico de versões: <strong>{formatBytes(reportStatusData.totalBytes)}</strong>{reportStatusData.inProgress ? " até agora" : " no total"}
                        </p>
                        {reportStatusData.rowCount != null && <p className="text-xs text-muted-foreground">{reportStatusData.rowCount} versões contabilizadas</p>}
                      </>
                    ) : (
                      <p className="text-xs text-muted-foreground">Relatório ainda processando — clique em "Ver volume real de versões" de novo em alguns instantes.</p>
                    )}
                  </CardContent>
                </Card>
              )}
            </div>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}
