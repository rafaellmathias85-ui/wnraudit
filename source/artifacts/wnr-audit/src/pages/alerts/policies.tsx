import { useEffect, useRef, useState, type ReactNode } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { useListTenants } from "@workspace/api-client-react";
import { Card, CardContent } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { Badge } from "@/components/ui/badge";
import { Switch } from "@/components/ui/switch";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Input } from "@/components/ui/input";
import { ShieldCheck, Globe, Plus, Trash2, ShieldAlert, Mail, Clock, Filter, Loader2, RefreshCw, Fish, Bell, KeyRound, CheckCircle2, type LucideIcon } from "lucide-react";
import { apiFetch } from "@/lib/apiFetch";
import { RetencaoHoldsSection } from "./retencao-holds";
import { useToast } from "@/hooks/use-toast";

// ─── Tipos da resposta /tenant-policies ──────────────────────────────────────
interface CaItem { id: string; displayName: string; state: "enabled" | "disabled" | "enabledForReportingButNotEnforced"; modifiedDateTime?: string }
interface NamedItem { id: string; displayName: string; kind: string; modifiedDateTime?: string }
interface Group {
  type: "conditionalAccess" | "namedLocation";
  label: string; licensed: boolean; permissionMissing: boolean; canCreate: boolean;
  items: Array<CaItem | NamedItem>;
}
interface CaTemplate { key: string; label: string; description: string }
interface TenantPoliciesResponse {
  writeAppConfigured: boolean; exoConfigured: boolean; groups: Group[]; caTemplates: CaTemplate[];
  canWrite?: boolean;      // ator está na lista nominal (Rafael/Maurício)
  staleSession?: boolean;  // sessão anterior à atualização: precisa re-entrar pelo Helpdesk
}

interface ApiError extends Error { status?: number; needsSetup?: boolean }

// Resultado do provisionamento automático do app Exchange/Purview.
interface ProvisionResult {
  servicePrincipalCreated: boolean; manageAsAppGranted: boolean; manageAsAppAlready: boolean;
  rolesAssigned: string[]; rolesAlready: string[]; warnings: string[];
}
function resumoProvision(r: ProvisionResult): string {
  const feito: string[] = [];
  if (r.servicePrincipalCreated) feito.push("app conectado");
  if (r.manageAsAppGranted) feito.push("permissão concedida");
  if (r.rolesAssigned.length) feito.push(`papéis atribuídos: ${r.rolesAssigned.join(", ")}`);
  if (feito.length === 0) return "Este tenant já estava autorizado. Recarregando as políticas…";
  return feito.join(" · ") + ". Recarregando as políticas…";
}

// Item cru vindo do conector (campos extras variam por vertical).
interface ConnRaw { name: string; isDefault: boolean; enabled: boolean; priority?: number | null; [k: string]: unknown }

const STATE_LABEL: Record<CaItem["state"], { label: string; className: string }> = {
  enabled: { label: "Ativa", className: "bg-green-500/15 text-green-600 border-green-500/20" },
  enabledForReportingButNotEnforced: { label: "Report-only", className: "bg-yellow-500/15 text-yellow-600 border-yellow-500/20" },
  disabled: { label: "Desativada", className: "bg-muted text-muted-foreground border-border" },
};

const ACTION_LABEL: Record<string, string> = {
  MoveToJmf: "Lixo Eletrônico", Quarantine: "Quarentena", Delete: "Excluir",
  AddXHeader: "Marcar cabeçalho", ModifySubject: "Alterar assunto", Redirect: "Redirecionar", NoAction: "Nenhuma",
};

type PendingDelete = { kind: "ca" | "named"; id: string; name: string } | null;

// ─── Seção genérica de uma vertical do conector (anti-spam/anti-phishing/mail
// flow/retenção/alertas). Carrega sob demanda, com estados de loading, "falta
// configurar" (needsSetup), erro e lista com switch + exclusão por item. ──────
interface ConnItem { name: string; isDefault: boolean; enabled: boolean; canToggle: boolean; canDelete: boolean; subtitle: ReactNode }

function ConnectorSection({
  tenantId, show, sectionKey, title, Icon, mapItem, allowDelete, create, setupHint, canWrite,
}: {
  tenantId: string;
  show: boolean;
  sectionKey: "antispam" | "antiphish" | "mailflow" | "retention" | "alert";
  title: string;
  Icon: LucideIcon;
  mapItem: (raw: ConnRaw) => ConnItem;
  allowDelete: boolean;
  create?: { placeholder: string; note: string };
  setupHint: ReactNode;
  canWrite: boolean;
}) {
  const { toast } = useToast();
  const qc = useQueryClient();
  const [newName, setNewName] = useState("");
  const [pending, setPending] = useState<string | null>(null);

  const q = useQuery<{ policies: ConnRaw[] }, ApiError>({
    queryKey: [sectionKey, tenantId],
    queryFn: () => apiFetch(`/tenant-policies/${sectionKey}?tenantId=${tenantId}`),
    enabled: Boolean(tenantId) && show,
    retry: false,
  });
  const invalidate = () => qc.invalidateQueries({ queryKey: [sectionKey, tenantId] });
  const onErr = (verbo: string) => (err: Error) => toast({ title: `Erro ao ${verbo}`, description: err.message, variant: "destructive" });

  const toggle = useMutation({
    mutationFn: ({ name, enable }: { name: string; enable: boolean }) =>
      apiFetch(`/tenant-policies/${sectionKey}/${encodeURIComponent(name)}`, { method: "PATCH", body: JSON.stringify({ tenantId, enable }) }),
    onSuccess: invalidate, onError: onErr("alterar a política"),
  });
  const createMut = useMutation({
    mutationFn: (name: string) => apiFetch(`/tenant-policies/${sectionKey}`, { method: "POST", body: JSON.stringify({ tenantId, name }) }),
    onSuccess: () => { invalidate(); setNewName(""); toast({ title: "Política criada", description: create?.note }); },
    onError: onErr("criar a política"),
  });
  const removeMut = useMutation({
    mutationFn: (name: string) => apiFetch(`/tenant-policies/${sectionKey}/${encodeURIComponent(name)}?tenantId=${tenantId}`, { method: "DELETE" }),
    onSuccess: () => { invalidate(); setPending(null); toast({ title: "Política excluída" }); },
    onError: (err: Error) => { setPending(null); onErr("excluir a política")(err); },
  });

  if (!show) return null;
  const needsSetup = Boolean(q.error?.needsSetup) || q.error?.status === 501;
  const items = q.data?.policies.map(mapItem) ?? [];

  return (
    <section className="space-y-3">
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <div className="flex items-center gap-2">
          <Icon className="h-5 w-5 text-primary" />
          <h2 className="text-lg font-semibold">{title}</h2>
          {q.data && <Badge variant="outline">{items.length}</Badge>}
          {q.isFetching && <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />}
        </div>
        {create && canWrite && q.data && !needsSetup && (
          <div className="flex items-center gap-2">
            <Input value={newName} onChange={(e) => setNewName(e.target.value)} placeholder={create.placeholder} className="h-9 w-60" />
            <Button size="sm" variant="outline" disabled={createMut.isPending || newName.trim().length === 0} onClick={() => createMut.mutate(newName.trim())}>
              {createMut.isPending ? <Loader2 className="h-4 w-4 mr-1 animate-spin" /> : <Plus className="h-4 w-4 mr-1" />} Nova política
            </Button>
          </div>
        )}
      </div>

      {q.isLoading ? (
        <Card><CardContent className="py-8 flex items-center justify-center gap-2 text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" /> Conectando ao tenant…</CardContent></Card>
      ) : needsSetup ? (
        <Card className="border-amber-300 bg-amber-50 dark:bg-amber-950/20"><CardContent className="p-4 flex gap-3 items-start">
          <ShieldAlert className="h-5 w-5 text-amber-600 shrink-0 mt-0.5" />
          <div className="text-sm text-amber-800 dark:text-amber-300 space-y-1">{setupHint}</div>
        </CardContent></Card>
      ) : q.error ? (
        <Card><CardContent className="py-8 text-center text-muted-foreground space-y-2">
          <p>Não foi possível carregar: {q.error.message}</p>
          <Button size="sm" variant="outline" onClick={() => q.refetch()}><RefreshCw className="h-4 w-4 mr-1" /> Tentar de novo</Button>
        </CardContent></Card>
      ) : items.length > 0 ? (
        <Card><CardContent className="p-0 divide-y">
          {items.map((p) => (
            <div key={p.name} className="p-4 flex items-center justify-between gap-4">
              <div className="min-w-0">
                <div className="font-medium text-sm truncate flex items-center gap-2">{p.name}{p.isDefault && <Badge variant="outline" className="text-[10px]">Padrão</Badge>}</div>
                <div className="text-xs text-muted-foreground mt-0.5 flex flex-wrap gap-x-3 gap-y-0.5">{p.subtitle}</div>
              </div>
              <div className="flex items-center gap-3 shrink-0">
                <Switch checked={p.enabled} disabled={!canWrite || !p.canToggle || toggle.isPending}
                  onCheckedChange={(c) => toggle.mutate({ name: p.name, enable: c })}
                  aria-label="Ativar/desativar" title={!canWrite ? "Somente administradores podem alterar" : p.canToggle ? "Ativar/desativar" : "Esta política não pode ser alternada"} />
                {allowDelete && canWrite && (
                  <Button size="icon" variant="ghost" className="text-muted-foreground hover:text-destructive" disabled={!p.canDelete}
                    title={p.canDelete ? "Excluir" : "A política padrão não pode ser excluída"}
                    onClick={() => setPending(p.name)}>
                    <Trash2 className="h-4 w-4" />
                  </Button>
                )}
              </div>
            </div>
          ))}
        </CardContent></Card>
      ) : (
        <Card><CardContent className="py-8 text-center text-muted-foreground">Nenhuma política nesta categoria neste tenant.</CardContent></Card>
      )}

      <AlertDialog open={Boolean(pending)} onOpenChange={(open) => { if (!open) setPending(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Excluir política?</AlertDialogTitle>
            <AlertDialogDescription>A política <strong>{pending}</strong> será removida do tenant no Microsoft 365. Esta ação não pode ser desfeita.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancelar</AlertDialogCancel>
            <AlertDialogAction className="bg-destructive text-destructive-foreground hover:bg-destructive/90" disabled={removeMut.isPending}
              onClick={(e) => { e.preventDefault(); if (pending) removeMut.mutate(pending); }}>Excluir</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}

// ─── Inventário: lista QUALQUER política do tenant (read-only), além das 5
// gerenciadas acima. Varre Exchange (EOP/Defender) e Purview. ────────────────
interface InvItem { name: string; isDefault: boolean; enabled: boolean | null; info?: string }
interface InvCategory { key: string; label: string; items: InvItem[] }
type InvGroup = { categories: InvCategory[]; group?: string } | { needsSetup: boolean; error: string };
interface InventoryResponse { exchange: InvGroup; purview: InvGroup }

function StateBadge({ enabled }: { enabled: boolean | null }) {
  if (enabled === null) return <Badge variant="outline" className="text-[10px]">—</Badge>;
  return enabled
    ? <Badge variant="outline" className="text-[10px] bg-green-500/15 text-green-600 border-green-500/20">Ativa</Badge>
    : <Badge variant="outline" className="text-[10px] bg-muted text-muted-foreground border-border">Inativa</Badge>;
}

function renderInvGroup(title: string, Icon: LucideIcon, group: InvGroup | undefined, setupHint: ReactNode): ReactNode {
  const needsSetup = group && "needsSetup" in group && group.needsSetup;
  const cats = group && "categories" in group ? group.categories.filter((c) => c.items.length > 0) : [];
  return (
    <div className="space-y-2">
      <div className="flex items-center gap-2"><Icon className="h-4 w-4 text-muted-foreground" /><h3 className="text-sm font-semibold">{title}</h3></div>
      {needsSetup ? (
        <Card className="border-amber-300 bg-amber-50 dark:bg-amber-950/20"><CardContent className="p-4 flex gap-3 items-start">
          <ShieldAlert className="h-5 w-5 text-amber-600 shrink-0 mt-0.5" />
          <div className="text-sm text-amber-800 dark:text-amber-300 space-y-1">{setupHint}</div>
        </CardContent></Card>
      ) : group && "error" in group && group.error ? (
        <Card><CardContent className="py-6 text-center text-sm text-muted-foreground">{group.error}</CardContent></Card>
      ) : cats.length === 0 ? (
        <Card><CardContent className="py-6 text-center text-sm text-muted-foreground">Nenhuma outra política encontrada.</CardContent></Card>
      ) : (
        <div className="space-y-3">
          {cats.map((cat) => (
            <Card key={cat.key}><CardContent className="p-0">
              <div className="px-4 py-2 border-b bg-muted/40 text-xs font-medium flex items-center gap-2">{cat.label}<Badge variant="outline" className="text-[10px]">{cat.items.length}</Badge></div>
              <div className="divide-y">
                {cat.items.map((it) => (
                  <div key={it.name} className="px-4 py-2.5 flex items-center justify-between gap-3">
                    <div className="min-w-0 flex items-center gap-2">
                      <span className="text-sm truncate">{it.name}</span>
                      {it.isDefault && <Badge variant="outline" className="text-[10px]">Padrão</Badge>}
                      {it.info ? <span className="text-xs text-muted-foreground truncate">· {it.info}</span> : null}
                    </div>
                    <StateBadge enabled={it.enabled} />
                  </div>
                ))}
              </div>
            </CardContent></Card>
          ))}
        </div>
      )}
    </div>
  );
}

function InventorySection({ tenantId, show, exchangeHint, purviewHint }: { tenantId: string; show: boolean; exchangeHint: ReactNode; purviewHint: ReactNode }) {
  const q = useQuery<InventoryResponse, ApiError>({
    queryKey: ["inventory", tenantId],
    queryFn: () => apiFetch(`/tenant-policies/inventory?tenantId=${tenantId}`),
    enabled: Boolean(tenantId) && show,
    retry: false,
  });
  if (!show) return null;
  const needsSetupAll = Boolean(q.error?.needsSetup) || q.error?.status === 501;
  return (
    <section className="space-y-3">
      <div className="flex items-center gap-2">
        <ShieldCheck className="h-5 w-5 text-primary" />
        <h2 className="text-lg font-semibold">Outras políticas do tenant</h2>
        {q.isFetching && <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />}
      </div>
      <p className="text-sm text-muted-foreground -mt-1">
        Descoberta completa — qualquer outra política encontrada no tenant (Exchange/EOP/Defender e Purview), além das categorias gerenciadas acima. Somente leitura por enquanto.
      </p>
      {q.isLoading ? (
        <Card><CardContent className="py-8 flex items-center justify-center gap-2 text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" /> Varrendo as políticas do tenant…</CardContent></Card>
      ) : needsSetupAll ? (
        <Card className="border-amber-300 bg-amber-50 dark:bg-amber-950/20"><CardContent className="p-4 flex gap-3 items-start">
          <ShieldAlert className="h-5 w-5 text-amber-600 shrink-0 mt-0.5" />
          <div className="text-sm text-amber-800 dark:text-amber-300 space-y-1">{exchangeHint}</div>
        </CardContent></Card>
      ) : q.error ? (
        <Card><CardContent className="py-8 text-center text-muted-foreground space-y-2">
          <p>Não foi possível varrer as políticas: {q.error.message}</p>
          <Button size="sm" variant="outline" onClick={() => q.refetch()}><RefreshCw className="h-4 w-4 mr-1" /> Tentar de novo</Button>
        </CardContent></Card>
      ) : (
        <div className="grid gap-4 lg:grid-cols-2">
          {renderInvGroup("Exchange / EOP / Defender", Mail, q.data?.exchange, exchangeHint)}
          {renderInvGroup("Microsoft Purview", Clock, q.data?.purview, purviewHint)}
        </div>
      )}
    </section>
  );
}

export default function AlertPoliciesPage() {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const { data: tenants } = useListTenants();
  const [tenantId, setTenantId] = useState<string>("");
  const activeTenantId = tenantId || tenants?.[0]?.id || "";
  const [pendingDelete, setPendingDelete] = useState<PendingDelete>(null);

  const { data, isLoading } = useQuery<TenantPoliciesResponse>({
    queryKey: ["tenant-policies", activeTenantId],
    queryFn: () => apiFetch(`/tenant-policies?tenantId=${activeTenantId}`),
    enabled: Boolean(activeTenantId),
  });

  // Escrita só para a lista nominal (Rafael/Maurício) — decidido pelo backend.
  const canWrite = Boolean(data?.canWrite);
  const staleSession = Boolean(data?.staleSession);

  const invalidate = () => queryClient.invalidateQueries({ queryKey: ["tenant-policies", activeTenantId] });
  const onErr = (verbo: string) => (err: Error) => toast({ title: `Erro ao ${verbo}`, description: err.message, variant: "destructive" });

  const toggleCa = useMutation({
    mutationFn: ({ id, state }: { id: string; state: CaItem["state"] }) =>
      apiFetch(`/tenant-policies/conditional-access/${id}`, { method: "PATCH", body: JSON.stringify({ tenantId: activeTenantId, state }) }),
    onSuccess: invalidate,
    onError: onErr("alterar a política"),
  });
  const createCa = useMutation({
    mutationFn: (template: string) =>
      apiFetch(`/tenant-policies/conditional-access`, { method: "POST", body: JSON.stringify({ tenantId: activeTenantId, template }) }),
    onSuccess: () => { invalidate(); toast({ title: "Política criada", description: "Criada em modo report-only. Promova para ativa quando quiser aplicar." }); },
    onError: onErr("criar a política"),
  });
  const removePolicy = useMutation({
    mutationFn: ({ kind, id }: { kind: "ca" | "named"; id: string }) =>
      apiFetch(
        kind === "ca"
          ? `/tenant-policies/conditional-access/${id}?tenantId=${activeTenantId}`
          : `/tenant-policies/named-location/${id}?tenantId=${activeTenantId}`,
        { method: "DELETE" },
      ),
    onSuccess: () => { invalidate(); setPendingDelete(null); toast({ title: "Política excluída" }); },
    onError: (err: Error) => { setPendingDelete(null); onErr("excluir a política")(err); },
  });

  interface BaselineReport { tenant: string; displayName?: string | null; needsConsent: boolean; created: string[]; skipped: string[]; errors: string[] }
  const resumoReport = (r: BaselineReport) =>
    r.needsConsent
      ? "Precisa consentir o app de gestão neste tenant."
      : `${r.created.length} criada(s), ${r.skipped.length} já existia(m)${r.errors.length ? `, ${r.errors.length} erro(s)` : ""}.`;

  const applyBaseline = useMutation({
    mutationFn: (): Promise<BaselineReport> =>
      apiFetch(`/tenant-policies/apply-baseline`, { method: "POST", body: JSON.stringify({ tenantId: activeTenantId }) }),
    onSuccess: (r) => { invalidate(); toast({ title: "Baseline aplicado", description: resumoReport(r), variant: r.needsConsent || r.errors.length ? "destructive" : undefined }); },
    onError: onErr("aplicar o baseline"),
  });
  const applyBaselineAll = useMutation({
    mutationFn: (): Promise<{ total: number; reports: BaselineReport[] }> =>
      apiFetch(`/tenant-policies/apply-baseline-all`, { method: "POST", body: JSON.stringify({}) }),
    onSuccess: (res) => {
      invalidate();
      const semConsent = res.reports.filter((r) => r.needsConsent).map((r) => r.displayName).filter(Boolean);
      const criadas = res.reports.reduce((n, r) => n + r.created.length, 0);
      toast({
        title: `Baseline em ${res.total} cliente(s)`,
        description: `${criadas} política(s) criada(s).` + (semConsent.length ? ` Pendente de consentimento: ${semConsent.join(", ")}.` : ""),
        variant: semConsent.length ? "destructive" : undefined,
      });
    },
    onError: onErr("aplicar o baseline em todos"),
  });

  // Invalida todas as consultas das seções do conector + inventário (pós-autorização).
  const invalidateExoSections = () => {
    ["antispam", "antiphish", "mailflow", "retention", "alert", "inventory", "holds"].forEach((k) =>
      queryClient.invalidateQueries({ queryKey: [k, activeTenantId] }));
    invalidate();
  };

  // Autoriza o app Exchange/Purview NESTE tenant (cria SP, concede permissão, atribui papéis).
  const provisionExchange = useMutation({
    mutationFn: (): Promise<ProvisionResult> =>
      apiFetch(`/tenant-policies/provision-exchange`, { method: "POST", body: JSON.stringify({ tenantId: activeTenantId }) }),
    onSuccess: (r) => { invalidateExoSections(); toast({ title: "Exchange/Purview autorizado", description: resumoProvision(r) }); },
    onError: onErr("autorizar o Exchange/Purview"),
  });

  // Autoriza em LOTE todos os clientes conectados.
  const provisionExchangeAll = useMutation({
    mutationFn: (): Promise<{ total: number; results: Array<{ displayName: string | null; ok: boolean; error?: string }> }> =>
      apiFetch(`/tenant-policies/provision-exchange-all`, { method: "POST", body: JSON.stringify({}) }),
    onSuccess: (res) => {
      invalidateExoSections();
      const ok = res.results.filter((r) => r.ok).length;
      const falhas = res.results.filter((r) => !r.ok).map((r) => r.displayName).filter(Boolean);
      toast({
        title: `Exchange autorizado em ${ok}/${res.total} cliente(s)`,
        description: falhas.length ? `Pendências (ver app de gestão): ${falhas.join(", ")}.` : "Todos os clientes conectados foram autorizados.",
        variant: falhas.length ? "destructive" : undefined,
      });
    },
    onError: onErr("autorizar o Exchange em todos"),
  });

  // ─── Consentimento pelo próprio Audit (sem abrir URL na mão) ────────────────
  interface ConsentTenant { id: string; displayName: string; ready: boolean; missing: string[] }
  const consentStatus = useQuery<{ configured: boolean; tenants: ConsentTenant[] }>({
    queryKey: ["consent-status"],
    queryFn: () => apiFetch(`/tenant-policies/consent-status`),
    enabled: canWrite,
    retry: false,
  });
  const pendentes = consentStatus.data?.tenants.filter((t) => !t.ready) ?? [];
  const activePending = pendentes.some((t) => t.id === activeTenantId);

  // Abre a tela de consentimento da Microsoft para o cliente; ao aceitar, volta pra cá.
  const startConsent = useMutation({
    mutationFn: (id: string): Promise<{ url: string }> =>
      apiFetch(`/tenant-policies/consent-url`, { method: "POST", body: JSON.stringify({ tenantId: id }) }),
    onSuccess: (r) => { window.location.href = r.url; },
    onError: onErr("abrir o consentimento"),
  });

  // Volta da tela de consentimento: conclui a autorização do Exchange sozinho,
  // tentando de novo enquanto a Microsoft propaga o consentimento recém-dado.
  const [finalizando, setFinalizando] = useState<{ tentativa: number; total: number } | null>(null);
  const handledReturn = useRef(false);
  useEffect(() => {
    if (handledReturn.current) return;
    const params = new URLSearchParams(window.location.search);
    const voltaTenant = params.get("tenantId");
    const ok = params.get("consent") === "ok";
    const erro = params.get("consent_error");
    if (!voltaTenant || (!ok && !erro)) return;
    handledReturn.current = true;
    setTenantId(voltaTenant);
    window.history.replaceState(null, "", window.location.pathname);
    if (erro) { toast({ title: "Consentimento não concluído", description: erro, variant: "destructive" }); return; }
    void (async () => {
      const TOTAL = 6;
      for (let i = 1; i <= TOTAL; i++) {
        setFinalizando({ tentativa: i, total: TOTAL });
        await new Promise((r) => setTimeout(r, i === 1 ? 5000 : 10000));
        try {
          const r = (await apiFetch(`/tenant-policies/provision-exchange`, { method: "POST", body: JSON.stringify({ tenantId: voltaTenant }) })) as ProvisionResult;
          setFinalizando(null);
          ["antispam", "antiphish", "mailflow", "retention", "alert", "inventory", "holds", "tenant-policies"].forEach((k) =>
            queryClient.invalidateQueries({ queryKey: [k, voltaTenant] }));
          queryClient.invalidateQueries({ queryKey: ["consent-status"] });
          toast({ title: "Cliente autorizado", description: resumoProvision(r) });
          return;
        } catch (err) {
          if (i === TOTAL) {
            setFinalizando(null);
            queryClient.invalidateQueries({ queryKey: ["consent-status"] });
            toast({
              title: "Consentimento feito, mas a autorização ainda não concluiu",
              description: `${(err as Error).message} Tente "Autorizar automaticamente" em alguns minutos.`,
              variant: "destructive",
            });
          }
        }
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const exoOn = Boolean(data?.exoConfigured);
  const writeOn = Boolean(data?.writeAppConfigured);
  const caGroup = data?.groups.find((g) => g.type === "conditionalAccess");
  const namedGroup = data?.groups.find((g) => g.type === "namedLocation");

  // Botão que dispara a autorização automática (abordagem A): o servidor usa o
  // app de gestão para criar o SP, conceder a permissão e atribuir os papéis.
  const autoAuthorizeBtn = !canWrite ? (
    <p className="text-xs pt-1">A autorização é feita pelo Rafael ou pelo Maurício.</p>
  ) : activePending ? (
    // Cliente sem o consentimento em dia: primeiro consentir (pelo Audit); na volta
    // a tela conclui a autorização do Exchange sozinha.
    <div className="pt-1 space-y-1">
      <Button size="sm" disabled={startConsent.isPending} onClick={() => startConsent.mutate(activeTenantId)}>
        {startConsent.isPending ? <Loader2 className="h-4 w-4 mr-1 animate-spin" /> : <KeyRound className="h-4 w-4 mr-1" />}
        Consentir neste cliente
      </Button>
      <p className="text-xs">Abre a tela de consentimento da Microsoft. Entre como Global Admin do cliente e aceite — ao voltar, o Audit conclui a autorização sozinho.</p>
    </div>
  ) : (
    <div className="pt-1 space-y-1">
      <Button size="sm" disabled={!writeOn || provisionExchange.isPending} onClick={() => provisionExchange.mutate()}>
        {provisionExchange.isPending ? <Loader2 className="h-4 w-4 mr-1 animate-spin" /> : <ShieldCheck className="h-4 w-4 mr-1" />}
        Autorizar automaticamente
      </Button>
      {!writeOn && <p className="text-xs">Requer o app <strong>WNR Audit – Management</strong> configurado neste servidor.</p>}
    </div>
  );

  // Dica dos cards âmbar "falta configurar este tenant" por família de conector.
  const exchangeSetupHint = (
    <>
      <p><strong>Falta autorizar o app de Exchange neste tenant.</strong> O Audit faz isso sozinho — dá o consent e atribui os papéis via app de gestão:</p>
      {autoAuthorizeBtn}
      <details className="text-xs">
        <summary className="cursor-pointer select-none">Ou autorizar manualmente no portal Entra</summary>
        <ol className="list-decimal ml-5 space-y-0.5 mt-1">
          <li>Dar <em>admin consent</em> ao app <strong>WNR Audit - Exchange</strong>;</li>
          <li>Atribuir o papel <strong>Administrador do Exchange</strong> a esse app (Funções e administradores).</li>
        </ol>
      </details>
    </>
  );
  const purviewSetupHint = (
    <>
      <p><strong>Falta autorizar o Purview neste tenant.</strong> O Audit também resolve automaticamente (inclui o papel <strong>Administrador de Conformidade</strong>, que o Microsoft 365 exige para retenção e alertas via app):</p>
      {autoAuthorizeBtn}
      <details className="text-xs">
        <summary className="cursor-pointer select-none">Ou autorizar manualmente no portal Entra</summary>
        <p className="mt-1">Além do <em>admin consent</em> do app <strong>WNR Audit - Exchange</strong>, atribua a ele o papel <strong>Administrador de Conformidade</strong> em Funções e administradores.</p>
      </details>
    </>
  );

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between flex-wrap gap-3">
        <div>
          <h1 className="text-3xl font-display font-bold tracking-tight">Políticas de Alerta</h1>
          <p className="text-muted-foreground mt-1">Políticas reais do tenant Microsoft 365 — veja, ative/desative, crie e exclua pelo Audit.</p>
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          {data && canWrite && (
            <Button size="sm" variant="outline" disabled={!writeOn || applyBaselineAll.isPending}
              onClick={() => applyBaselineAll.mutate()} title="Cria o baseline de segurança (report-only) em todos os clientes conectados">
              <ShieldCheck className="h-4 w-4 mr-1" /> Aplicar baseline em todos
            </Button>
          )}
          {data && exoOn && canWrite && (
            <Button size="sm" variant="outline" disabled={!writeOn || provisionExchangeAll.isPending}
              onClick={() => provisionExchangeAll.mutate()} title="Dá consent e atribui os papéis do Exchange/Purview (anti-spam, anti-phishing, mail flow, retenção e alertas) em todos os clientes conectados">
              {provisionExchangeAll.isPending ? <Loader2 className="h-4 w-4 mr-1 animate-spin" /> : <Mail className="h-4 w-4 mr-1" />} Autorizar Exchange em todos
            </Button>
          )}
          {tenants && tenants.length > 0 && (
            <select className="border rounded-md px-3 py-2 text-sm bg-background" value={activeTenantId} onChange={(e) => setTenantId(e.target.value)}>
              {tenants.map((t) => (<option key={t.id} value={t.id}>{t.displayName}</option>))}
            </select>
          )}
        </div>
      </div>

      {!activeTenantId ? (
        <Card><CardContent className="py-12 text-center text-muted-foreground">Conecte um tenant Microsoft para ver as políticas.</CardContent></Card>
      ) : isLoading ? (
        <div className="space-y-3">{[1, 2, 3].map((i) => <Skeleton key={i} className="h-24" />)}</div>
      ) : (
        <>
          {data && staleSession && (
            <Card className="border-amber-300 bg-amber-50 dark:bg-amber-950/20">
              <CardContent className="p-4 flex gap-3 items-start">
                <RefreshCw className="h-5 w-5 text-amber-600 shrink-0 mt-0.5" />
                <div className="text-sm text-amber-800 dark:text-amber-300">
                  <strong>Sessão desatualizada.</strong> As permissões foram atualizadas. Clique em <strong>Helpdesk</strong> (canto superior) e abra o Audit de novo para carregar o seu acesso.
                </div>
              </CardContent>
            </Card>
          )}
          {data && !staleSession && !canWrite && (
            <Card className="border-sky-300 bg-sky-50 dark:bg-sky-950/20">
              <CardContent className="p-4 flex gap-3 items-start">
                <ShieldCheck className="h-5 w-5 text-sky-600 shrink-0 mt-0.5" />
                <div className="text-sm text-sky-800 dark:text-sky-300">
                  <strong>Acesso de leitura.</strong> Você pode visualizar todas as políticas e o inventário. Ativar/desativar, criar, excluir ou autorizar é restrito ao Rafael e ao Maurício.
                </div>
              </CardContent>
            </Card>
          )}
          {finalizando && (
            <Card className="border-sky-300 bg-sky-50 dark:bg-sky-950/20">
              <CardContent className="p-4 flex gap-3 items-center">
                <Loader2 className="h-5 w-5 text-sky-600 shrink-0 animate-spin" />
                <div className="text-sm text-sky-800 dark:text-sky-300">
                  <strong>Concluindo a autorização deste cliente…</strong> A Microsoft leva alguns instantes para propagar o consentimento (tentativa {finalizando.tentativa} de {finalizando.total}).
                </div>
              </CardContent>
            </Card>
          )}

          {canWrite && consentStatus.data?.configured && (
            pendentes.length > 0 ? (
              <Card className="border-amber-300 bg-amber-50 dark:bg-amber-950/20">
                <CardContent className="p-4 space-y-3">
                  <div className="flex gap-3 items-start">
                    <KeyRound className="h-5 w-5 text-amber-600 shrink-0 mt-0.5" />
                    <div className="text-sm text-amber-800 dark:text-amber-300">
                      <strong>Consentimento pendente em {pendentes.length} cliente(s).</strong> Clique em <strong>Consentir</strong>, entre como Global Admin do cliente e aceite. Ao voltar, o Audit conclui a autorização (Exchange, Purview e Acesso Condicional) sozinho.
                    </div>
                  </div>
                  <div className="flex flex-wrap gap-2 pl-8">
                    {pendentes.map((t) => (
                      <Button key={t.id} size="sm" variant="outline" className="bg-background"
                        disabled={startConsent.isPending} onClick={() => startConsent.mutate(t.id)}
                        title={`Falta: ${t.missing.join(", ")}`}>
                        <KeyRound className="h-4 w-4 mr-1" /> Consentir — {t.displayName}
                      </Button>
                    ))}
                  </div>
                </CardContent>
              </Card>
            ) : (
              <div className="flex items-center gap-2 text-sm text-muted-foreground">
                <CheckCircle2 className="h-4 w-4 text-green-600" /> Consentimento em dia em todos os {consentStatus.data.tenants.length} clientes conectados.
              </div>
            )
          )}

          {canWrite && !writeOn && (
            <Card className="border-amber-300 bg-amber-50 dark:bg-amber-950/20">
              <CardContent className="p-4 flex gap-3 items-start">
                <ShieldAlert className="h-5 w-5 text-amber-600 shrink-0 mt-0.5" />
                <div className="text-sm text-amber-800 dark:text-amber-300">
                  <strong>Modo somente-leitura.</strong> A visualização das políticas funciona, mas ativar/desativar, criar ou excluir exige o App Registration <strong>WNR Audit – Management</strong> (permissão Policy.ReadWrite.ConditionalAccess) e o reconsentimento deste tenant.
                </div>
              </CardContent>
            </Card>
          )}

          {/* ── Conditional Access ── */}
          <section className="space-y-3">
            <div className="flex items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <ShieldCheck className="h-5 w-5 text-primary" />
                <h2 className="text-lg font-semibold">Acesso Condicional</h2>
                {caGroup && caGroup.licensed && !caGroup.permissionMissing && (
                  <Badge variant="outline">{caGroup.items.length}</Badge>
                )}
              </div>
              {data && canWrite && caGroup?.licensed && !caGroup.permissionMissing && (
                <div className="flex items-center gap-2">
                <Button size="sm" variant="outline" disabled={!writeOn || applyBaseline.isPending}
                  onClick={() => applyBaseline.mutate()} title="Cria neste tenant o baseline do Iepé (MFA, dispositivo p/ admins, acesso só do Brasil), em report-only">
                  <ShieldCheck className="h-4 w-4 mr-1" /> Aplicar baseline do Iepé
                </Button>
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button size="sm" variant="outline" disabled={!writeOn || createCa.isPending}>
                      <Plus className="h-4 w-4 mr-1" /> Nova política
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="w-80">
                    {data.caTemplates.map((t) => (
                      <DropdownMenuItem key={t.key} onClick={() => createCa.mutate(t.key)} className="flex flex-col items-start gap-0.5 py-2">
                        <span className="font-medium text-sm">{t.label}</span>
                        <span className="text-xs text-muted-foreground">{t.description}</span>
                      </DropdownMenuItem>
                    ))}
                  </DropdownMenuContent>
                </DropdownMenu>
                </div>
              )}
            </div>

            {!caGroup?.licensed ? (
              <Card><CardContent className="py-8 text-center text-muted-foreground">Este tenant não tem Entra ID P1 — Acesso Condicional não está disponível.</CardContent></Card>
            ) : caGroup.permissionMissing ? (
              <Card><CardContent className="py-8 text-center text-muted-foreground">Permissão <code>Policy.Read.All</code> não consentida neste tenant.</CardContent></Card>
            ) : caGroup.items.length === 0 ? (
              <Card><CardContent className="py-8 text-center text-muted-foreground">Nenhuma política de Acesso Condicional neste tenant. Use "Nova política" para criar a partir de um modelo.</CardContent></Card>
            ) : (
              <Card><CardContent className="p-0 divide-y">
                {(caGroup.items as CaItem[]).map((p) => {
                  const meta = STATE_LABEL[p.state];
                  return (
                    <div key={p.id} className="p-4 flex items-center justify-between gap-4">
                      <div className="min-w-0">
                        <div className="font-medium text-sm truncate">{p.displayName}</div>
                        <Badge variant="outline" className={`${meta.className} mt-1`}>{meta.label}</Badge>
                      </div>
                      <div className="flex items-center gap-3 shrink-0">
                        <Switch
                          checked={p.state === "enabled"}
                          disabled={!writeOn || !canWrite || toggleCa.isPending}
                          onCheckedChange={(checked) => toggleCa.mutate({ id: p.id, state: checked ? "enabled" : "disabled" })}
                          aria-label="Ativar/desativar"
                        />
                        {canWrite && (
                          <Button size="icon" variant="ghost" className="text-muted-foreground hover:text-destructive" disabled={!writeOn}
                            onClick={() => setPendingDelete({ kind: "ca", id: p.id, name: p.displayName })}>
                            <Trash2 className="h-4 w-4" />
                          </Button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </CardContent></Card>
            )}
          </section>

          {/* ── Named Locations ── */}
          {namedGroup?.licensed && !namedGroup.permissionMissing && namedGroup.items.length > 0 && (
            <section className="space-y-3">
              <div className="flex items-center gap-2">
                <Globe className="h-5 w-5 text-primary" />
                <h2 className="text-lg font-semibold">Localizações nomeadas</h2>
                <Badge variant="outline">{namedGroup.items.length}</Badge>
              </div>
              <Card><CardContent className="p-0 divide-y">
                {(namedGroup.items as NamedItem[]).map((l) => (
                  <div key={l.id} className="p-4 flex items-center justify-between gap-4">
                    <div className="min-w-0">
                      <div className="font-medium text-sm truncate">{l.displayName}</div>
                      <span className="text-xs text-muted-foreground">{l.kind}</span>
                    </div>
                    {canWrite && (
                      <Button size="icon" variant="ghost" className="text-muted-foreground hover:text-destructive" disabled={!writeOn}
                        onClick={() => setPendingDelete({ kind: "named", id: l.id, name: l.displayName })}>
                        <Trash2 className="h-4 w-4" />
                      </Button>
                    )}
                  </div>
                ))}
              </CardContent></Card>
            </section>
          )}

          {/* ── Exchange Online (EOP) — anti-spam, anti-phishing, mail flow ── */}
          <ConnectorSection
            tenantId={activeTenantId} show={exoOn} canWrite={canWrite} sectionKey="antispam" title="Anti-spam (Exchange Online)" Icon={Mail}
            allowDelete create={{ placeholder: "Nome da nova política de anti-spam", note: "Criada desligada (não afeta ninguém). Ative pelo switch quando quiser aplicar." }}
            setupHint={exchangeSetupHint}
            mapItem={(p) => ({
              name: p.name, isDefault: p.isDefault, enabled: p.enabled, canToggle: !p.isDefault, canDelete: !p.isDefault,
              subtitle: (<>
                <span>Spam → {ACTION_LABEL[p.spamAction as string] ?? p.spamAction}</span>
                <span>Alta confiança → {ACTION_LABEL[p.highConfidenceSpamAction as string] ?? p.highConfidenceSpamAction}</span>
                <span>Phishing → {ACTION_LABEL[p.phishSpamAction as string] ?? p.phishSpamAction}</span>
                <span>Bulk ≥ {String(p.bulkThreshold)}</span>
                {p.priority != null && <span>Prioridade {p.priority}</span>}
              </>),
            })}
          />

          <ConnectorSection
            tenantId={activeTenantId} show={exoOn} canWrite={canWrite} sectionKey="antiphish" title="Anti-phishing" Icon={Fish}
            allowDelete create={{ placeholder: "Nome da nova política de anti-phishing", note: "Criada desligada. Ative pelo switch quando quiser aplicar." }}
            setupHint={exchangeSetupHint}
            mapItem={(p) => ({
              name: p.name, isDefault: p.isDefault, enabled: p.enabled, canToggle: !p.isDefault, canDelete: !p.isDefault,
              subtitle: (<>
                <span>Spoof intelligence → {p.enableSpoofIntelligence ? "Ligado" : "Desligado"}</span>
                <span>Dica de 1º contato → {p.firstContactSafetyTips ? "Ligada" : "Desligada"}</span>
                {p.dmarcRejectAction ? <span>DMARC → {String(p.dmarcRejectAction)}</span> : null}
                {p.priority != null && <span>Prioridade {p.priority}</span>}
              </>),
            })}
          />

          <ConnectorSection
            tenantId={activeTenantId} show={exoOn} canWrite={canWrite} sectionKey="mailflow" title="Mail flow (regras de transporte)" Icon={Filter}
            allowDelete create={{ placeholder: "Nome da nova regra (aviso de externo)", note: "Criada desligada: regra de aviso de remetente externo. Ative pelo switch quando quiser aplicar." }}
            setupHint={exchangeSetupHint}
            mapItem={(p) => ({
              name: p.name, isDefault: false, enabled: p.enabled, canToggle: true, canDelete: true,
              subtitle: (<>
                {p.mode ? <span>Modo {String(p.mode)}</span> : null}
                {p.priority != null && <span>Prioridade {p.priority}</span>}
                {p.description ? <span className="truncate max-w-[32rem]">{String(p.description)}</span> : null}
              </>),
            })}
          />

          {/* ── Microsoft Purview (Security & Compliance) — retenção, alertas ── */}
          {/* Retenção e holds: políticas com locais, eDiscovery, rótulos, Litigation Hold e "quem prende este site" */}
          <RetencaoHoldsSection tenantId={activeTenantId} show={exoOn} canWrite={canWrite} setupHint={purviewSetupHint} />

          <ConnectorSection
            tenantId={activeTenantId} show={exoOn} canWrite={canWrite} sectionKey="alert" title="Alertas (Purview)" Icon={Bell}
            allowDelete={false} setupHint={purviewSetupHint}
            mapItem={(p) => ({
              name: p.name, isDefault: p.isDefault, enabled: p.enabled, canToggle: true, canDelete: false,
              subtitle: (<>
                {p.severity ? <span>Severidade → {String(p.severity)}</span> : null}
                {p.category ? <span>{String(p.category)}</span> : null}
                {p.threatType ? <span>{String(p.threatType)}</span> : null}
              </>),
            })}
          />

          {/* ── Descoberta completa: qualquer outra política do tenant ── */}
          <InventorySection tenantId={activeTenantId} show={exoOn} exchangeHint={exchangeSetupHint} purviewHint={purviewSetupHint} />
        </>
      )}

      <AlertDialog open={Boolean(pendingDelete)} onOpenChange={(open) => { if (!open) setPendingDelete(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Excluir política?</AlertDialogTitle>
            <AlertDialogDescription>
              A política <strong>{pendingDelete?.name}</strong> será removida do tenant no Microsoft 365. Esta ação não pode ser desfeita.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancelar</AlertDialogCancel>
            <AlertDialogAction
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
              disabled={removePolicy.isPending}
              onClick={(e) => { e.preventDefault(); if (pendingDelete) removePolicy.mutate({ kind: pendingDelete.kind, id: pendingDelete.id }); }}
            >
              Excluir
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
