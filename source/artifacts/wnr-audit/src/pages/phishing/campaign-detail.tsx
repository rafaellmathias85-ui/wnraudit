import React, { useState } from "react";
import { Link } from "wouter";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Label } from "@/components/ui/label";
import { useToast } from "@/hooks/use-toast";
import {
  ArrowLeft, CheckCircle2, Users, MousePointerClick, AlertTriangle, Send, ShieldCheck, Plus, Building2, XCircle, Clock,
  FileText, Inbox, RefreshCw, Circle,
} from "lucide-react";
import { format } from "date-fns";
import { ptBR } from "date-fns/locale";
import { apiFetch, apiBase } from "@/lib/apiFetch";

type Event = { id: string; eventType: string; occurredAt: string; humanVerified?: boolean };
type Target = {
  id: string;
  employeeId: string;
  employeeName: string;
  employeeEmail: string;
  employeeDepartment: string | null;
  sentAt: string | null;
  sendError: string | null;
  deliveryStatus: string | null;
  deliveryLabel: string | null;
  deliveryCheckedAt: string | null;
  events: Event[];
};
type Campaign = {
  id: string;
  name: string;
  description: string | null;
  status: string;
  senderName: string;
  senderEmail: string;
  tenantId: string | null;
  tenantDisplayName: string | null;
  startedAt: string | null;
  completedAt: string | null;
  createdAt: string;
  tema: { id: string; name: string; subject: string; category: string } | null;
  modoDireto: boolean;
  targets: Target[];
};
type Employee = {
  id: string;
  name: string;
  email: string;
  department: string | null;
  tenantId: string | null;
  tenantDisplayName: string | null;
};
type Template = { id: string; name: string; subject: string };
type Entrega = {
  modoDireto: boolean;
  gravacaoDireta?: boolean;
  configurada: boolean;
  dominio: string | null;
  faltando: string[];
  verificadoEm: string | null;
  erro: string | null;
  needsSetup: boolean;
};

type TesteEntrega = {
  destinatario: string;
  enviadoEm: string;
  status: string | null;
  rotulo: string;
  aprovado: boolean;
  erro: string | null;
  verificadoEm: string | null;
};

const STATUS_CONFIG: Record<string, { label: string; color: string; Icon: React.ElementType }> = {
  submitted: { label: "Digitou a senha",        color: "text-destructive",      Icon: AlertTriangle },
  clicked:   { label: "Clicou no link",         color: "text-orange-600",       Icon: MousePointerClick },
  reported:  { label: "Reportou ao TI",         color: "text-green-600",        Icon: ShieldCheck },
  sent:      { label: "Não clicou",             color: "text-muted-foreground", Icon: Send },
  failed:    { label: "Falha no envio",         color: "text-destructive",      Icon: XCircle },
  pending:   { label: "Aguardando envio",       color: "text-muted-foreground", Icon: Clock },
};

// Só ações de pessoas contam (interação real na página). "Reportou" vem do encaminhamento
// ao TI ou da confirmação na página, que um filtro automático não faz.
const humano = (e: Event) => e.humanVerified === true;
function statusDoAlvo(t: Target): string {
  if (t.events.some((e) => humano(e) && e.eventType === "submitted")) return "submitted";
  if (t.events.some((e) => humano(e) && e.eventType === "clicked")) return "clicked";
  if (t.events.some((e) => e.eventType === "reported")) return "reported";
  if (t.sentAt) return "sent";
  if (t.sendError) return "failed";
  return "pending";
}

const COR_ENTREGA: Record<string, string> = {
  Delivered: "text-green-700 border-green-300 bg-green-50",
  Expanded: "text-green-700 border-green-300 bg-green-50",
  FilteredAsSpam: "text-amber-700 border-amber-300 bg-amber-50",
  Quarantined: "text-amber-700 border-amber-300 bg-amber-50",
  Failed: "text-red-700 border-red-300 bg-red-50",
};

function Passo({ ok, titulo, children }: { ok: boolean | null; titulo: string; children?: React.ReactNode }) {
  return (
    <div className="flex items-start gap-3 py-2">
      {ok === null ? <Circle className="h-5 w-5 text-muted-foreground mt-0.5 shrink-0" /> : ok ? <CheckCircle2 className="h-5 w-5 text-green-600 mt-0.5 shrink-0" /> : <XCircle className="h-5 w-5 text-amber-600 mt-0.5 shrink-0" />}
      <div className="flex-1 min-w-0">
        <div className="text-sm font-medium">{titulo}</div>
        {children && <div className="text-xs text-muted-foreground mt-0.5">{children}</div>}
      </div>
    </div>
  );
}

export default function CampaignDetail({ campaignId }: { campaignId: string }) {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [isAddTargetsOpen, setIsAddTargetsOpen] = useState(false);
  const [selectedEmployees, setSelectedEmployees] = useState<string[]>([]);
  const [isDispatchOpen, setIsDispatchOpen] = useState(false);
  const [dispatchTemplateId, setDispatchTemplateId] = useState<string>("");
  const [filterTenantId, setFilterTenantId] = useState<string>("all");
  const [testeParaId, setTesteParaId] = useState<string>("");

  // Papel de quem entrou: só ADMIN (super_admin) dispara/testa/prepara entrega.
  // SUPPORT fica leitura. O servidor também barra (requireAdminActor); isto só
  // esconde os botões de quem não pode, para não oferecer uma ação que dará 403.
  const { data: eu } = useQuery<{ actorRole: string | null }>({
    queryKey: ["me"],
    queryFn: () => apiFetch("/me"),
    staleTime: 10 * 60_000,
  });
  const podeDisparar = eu?.actorRole === "super_admin";

  const { data: campaign, isLoading } = useQuery<Campaign>({
    queryKey: ["phishing-campaign", campaignId],
    queryFn: () => apiFetch(`/phishing/campaigns/${campaignId}`),
    // atualiza enquanto os e-mails ainda estão saindo
    refetchInterval: (query) => {
      const data = query.state.data;
      if (!data || data.status !== "active") return false;
      const pendentes = data.targets.some((t) => !t.sentAt && !t.sendError);
      return pendentes ? 3_000 : false;
    },
  });

  const precisaEntrega = Boolean(campaign?.modoDireto && campaign?.tenantId);
  const rascunho = campaign?.status === "draft";
  const { data: entrega, isFetching: verificandoEntrega, refetch: reverificarEntrega } = useQuery<Entrega>({
    queryKey: ["phishing-entrega", campaign?.tenantId, rascunho],
    // rascunho: verifica no Exchange (~20 s); ativa: só lê o último estado (para saber se é gravação direta)
    queryFn: () => apiFetch(`/phishing/tenants/${campaign!.tenantId}/delivery${rascunho ? "?refresh=1" : ""}`),
    enabled: precisaEntrega,
    staleTime: 5 * 60_000,
  });

  // teste de entrega: o rastreio leva alguns minutos; enquanto aguarda, consulta a cada 90 s
  const { data: testeResp, isFetching: verificandoTeste, refetch: verificarTeste } = useQuery<{ teste: TesteEntrega | null }>({
    queryKey: ["phishing-teste-entrega", campaignId],
    queryFn: () => apiFetch(`/phishing/campaigns/${campaignId}/delivery-test?refresh=1`),
    enabled: precisaEntrega && campaign?.status === "draft",
    refetchInterval: (query) => {
      const t = query.state.data?.teste;
      return t && !t.status && !t.erro ? 90_000 : false;
    },
  });
  const teste = testeResp?.teste ?? null;

  const enviarTeste = useMutation({
    mutationFn: (employeeId: string) =>
      apiFetch<{ teste: TesteEntrega }>(`/phishing/campaigns/${campaignId}/delivery-test`, { method: "POST", body: JSON.stringify({ employeeId }) }),
    onSuccess: (r) => {
      queryClient.setQueryData(["phishing-teste-entrega", campaignId], r);
      toast(r.teste.erro
        ? { variant: "destructive", title: "Teste não enviado", description: r.teste.erro }
        : { title: "Teste enviado", description: `Para ${r.teste.destinatario}. O rastreio da Microsoft leva alguns minutos; a tela confere sozinha.` });
    },
    onError: (e: Error) => toast({ variant: "destructive", title: "Não foi possível enviar o teste", description: e.message }),
  });

  const { data: employees = [] } = useQuery<Employee[]>({
    queryKey: ["phishing-employees"],
    queryFn: () => apiFetch("/phishing/employees"),
    enabled: isAddTargetsOpen,
  });

  const { data: templates = [] } = useQuery<Template[]>({
    queryKey: ["phishing-templates"],
    queryFn: () => apiFetch("/phishing/templates"),
    enabled: isDispatchOpen && !campaign?.tema,
  });

  const prepararEntrega = useMutation({
    mutationFn: () => apiFetch<Entrega>(`/phishing/tenants/${campaign!.tenantId}/delivery`, { method: "POST" }),
    onSuccess: (e) => {
      queryClient.setQueryData(["phishing-entrega", campaign?.tenantId], e);
      toast(e.configurada
        ? { title: "Entrega preparada", description: "O Microsoft 365 do cliente vai entregar a simulação na caixa de entrada." }
        : { variant: "destructive", title: "Entrega incompleta", description: e.faltando.join(", ") });
    },
    onError: (e: Error & { needsSetup?: boolean }) =>
      toast({ variant: "destructive", title: e.needsSetup ? "Cliente sem autorização do Exchange" : "Não foi possível preparar", description: e.needsSetup ? "Autorize o Exchange deste cliente em Políticas de Alerta e tente de novo." : e.message }),
  });

  const dispatch = useMutation({
    mutationFn: (templateId: string) =>
      apiFetch(`/phishing/campaigns/${campaignId}/dispatch`, {
        method: "POST",
        body: JSON.stringify({ templateId: templateId || undefined }),
      }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["phishing-campaign", campaignId] });
      setIsDispatchOpen(false);
      toast({ title: "Campanha disparada", description: "Os e-mails saem um por segundo. Em alguns minutos, use \"Conferir entrega\"." });
    },
    onError: (e: Error) => toast({ variant: "destructive", title: "Erro ao disparar", description: e.message }),
  });

  const reenviar = useMutation({
    mutationFn: () => apiFetch<{ alvos: number }>(`/phishing/campaigns/${campaignId}/resend`, { method: "POST" }),
    onSuccess: (r) => {
      queryClient.invalidateQueries({ queryKey: ["phishing-campaign", campaignId] });
      toast({ title: "Reenviando", description: `${r.alvos} funcionário(s) que ainda não tinham recebido.` });
    },
    onError: (e: Error) => toast({ variant: "destructive", title: "Não foi possível reenviar", description: e.message }),
  });

  const conferir = useMutation({
    mutationFn: () => apiFetch<{ conferidos: number; resumo: Record<string, number> }>(`/phishing/campaigns/${campaignId}/check-delivery`, { method: "POST" }),
    onSuccess: (r) => {
      queryClient.invalidateQueries({ queryKey: ["phishing-campaign", campaignId] });
      toast({ title: "Entrega conferida", description: Object.entries(r.resumo).map(([k, v]) => `${k}: ${v}`).join(" · ") || "Nada no rastreio ainda." });
    },
    onError: (e: Error) => toast({ variant: "destructive", title: "Não foi possível conferir", description: e.message }),
  });

  const complete = useMutation({
    mutationFn: () => apiFetch(`/phishing/campaigns/${campaignId}/complete`, { method: "POST" }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["phishing-campaign", campaignId] });
      toast({ title: "Campanha concluída" });
    },
    onError: (e: Error) => toast({ variant: "destructive", title: "Erro", description: e.message }),
  });

  const addTargets = useMutation({
    mutationFn: (employeeIds: string[]) =>
      apiFetch(`/phishing/campaigns/${campaignId}/targets`, {
        method: "POST",
        body: JSON.stringify({ employeeIds }),
      }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["phishing-campaign", campaignId] });
      setIsAddTargetsOpen(false);
      setSelectedEmployees([]);
      toast({ title: "Alvos adicionados" });
    },
    onError: (e: Error) => toast({ variant: "destructive", title: "Erro", description: e.message }),
  });

  if (isLoading) {
    return (
      <div className="space-y-4">
        <Skeleton className="h-10 w-48" />
        <Skeleton className="h-32 w-full" />
        <Skeleton className="h-64 w-full" />
      </div>
    );
  }

  if (!campaign) return null;

  const targets = campaign.targets ?? [];
  const enviados = targets.filter((t) => t.sentAt).length;
  const falhas = targets.filter((t) => !t.sentAt && t.sendError).length;
  const conferidos = targets.filter((t) => t.deliveryStatus).length;
  const naCaixa = targets.filter((t) => t.deliveryStatus === "Delivered" || t.deliveryStatus === "Expanded").length;
  const clicaram = targets.filter((t) => t.events.some((e) => humano(e) && ["clicked", "submitted"].includes(e.eventType))).length;
  const digitaram = targets.filter((t) => t.events.some((e) => humano(e) && e.eventType === "submitted")).length;
  const reportaram = targets.filter((t) => t.events.some((e) => e.eventType === "reported")).length;
  const ruido = targets.filter((t) =>
    t.events.some((e) => !humano(e) && ["clicked", "submitted"].includes(e.eventType)) &&
    !t.events.some((e) => humano(e) && ["clicked", "submitted"].includes(e.eventType)),
  ).length;

  const gravacao = entrega?.gravacaoDireta === true;
  const prontoParaDisparar =
    targets.length > 0 && (!precisaEntrega || ((entrega?.configurada === true || gravacao) && teste?.aprovado === true));
  const naoReceberam = targets.filter((t) => !t.sentAt).length;

  const existingEmployeeIds = new Set(targets.map((t) => t.employeeId));
  const tenantOptions = Array.from(
    new Map(
      employees
        .filter((e) => e.tenantId && e.tenantDisplayName)
        .map((e) => [e.tenantId!, { id: e.tenantId!, name: e.tenantDisplayName! }]),
    ).values(),
  ).sort((a, b) => a.name.localeCompare(b.name));

  const availableEmployees = employees.filter((e) => {
    if (existingEmployeeIds.has(e.id)) return false;
    if (campaign.tenantId && e.tenantId && e.tenantId !== campaign.tenantId) return false;
    if (filterTenantId === "none") return !e.tenantId;
    if (filterTenantId !== "all") return e.tenantId === filterTenantId;
    return true;
  });

  const abrirRelatorio = async () => {
    const res = await fetch(`${apiBase}/api/phishing/campaigns/${campaignId}/report`, { credentials: "include" });
    if (!res.ok) { toast({ variant: "destructive", title: "Erro ao gerar relatório" }); return; }
    const html = await res.text();
    const win = window.open("", "_blank");
    win?.document.open();
    win?.document.write(html);
    win?.document.close();
  };

  return (
    <div className="space-y-6 animate-in fade-in duration-500">
      <div className="flex items-center gap-4">
        <Link href="/phishing">
          <Button variant="ghost" size="icon" className="rounded-full">
            <ArrowLeft className="h-4 w-4" />
          </Button>
        </Link>
        <div className="flex-1">
          <div className="flex items-center gap-2 flex-wrap">
            <h1 className="text-2xl font-display font-bold">{campaign.name}</h1>
            {campaign.tenantDisplayName && (
              <Badge variant="outline" className="gap-1">
                <Building2 className="h-3 w-3" />
                {campaign.tenantDisplayName}
              </Badge>
            )}
          </div>
          <p className="text-muted-foreground text-sm">
            De: {campaign.senderName} &lt;{campaign.senderEmail}&gt;
            {campaign.tema ? ` · Tema: ${campaign.tema.name}` : ""}
          </p>
        </div>
        <div className="flex gap-2">
          {campaign.status === "draft" && (
            <>
              <Dialog
                open={isAddTargetsOpen}
                onOpenChange={(open) => {
                  setIsAddTargetsOpen(open);
                  if (!open) { setSelectedEmployees([]); setFilterTenantId("all"); }
                }}
              >
                <DialogTrigger asChild>
                  <Button variant="outline" className="gap-2">
                    <Plus className="h-4 w-4" />
                    Adicionar Alvos
                  </Button>
                </DialogTrigger>
                <DialogContent className="max-w-md">
                  <DialogHeader>
                    <DialogTitle>Selecionar Funcionários</DialogTitle>
                  </DialogHeader>
                  {!campaign.tenantId && tenantOptions.length > 0 && (
                    <div className="px-1">
                      <Label className="text-xs text-muted-foreground mb-1 block">Filtrar por cliente</Label>
                      <Select value={filterTenantId} onValueChange={(v) => { setFilterTenantId(v); setSelectedEmployees([]); }}>
                        <SelectTrigger className="h-8 text-sm">
                          <SelectValue placeholder="Todos os clientes" />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="all">Todos os clientes</SelectItem>
                          {tenantOptions.map((t) => (
                            <SelectItem key={t.id} value={t.id}>{t.name}</SelectItem>
                          ))}
                          <SelectItem value="none">Sem cliente</SelectItem>
                        </SelectContent>
                      </Select>
                    </div>
                  )}
                  {campaign.tenantDisplayName && (
                    <p className="text-xs text-muted-foreground px-1">
                      Mostrando funcionários de <strong>{campaign.tenantDisplayName}</strong> que ainda não estão na campanha.
                    </p>
                  )}
                  <div className="max-h-72 overflow-y-auto space-y-2 py-2">
                    {availableEmployees.length === 0 ? (
                      <p className="text-muted-foreground text-sm text-center py-6">
                        Nenhum funcionário disponível.
                        <Link href="/phishing/employees"><Button variant="link" size="sm">Cadastrar funcionários</Button></Link>
                      </p>
                    ) : (
                      availableEmployees.map((e) => (
                        <label key={e.id} className="flex items-center gap-3 p-2 rounded-md hover:bg-muted cursor-pointer">
                          <input
                            type="checkbox"
                            checked={selectedEmployees.includes(e.id)}
                            onChange={(ev) =>
                              setSelectedEmployees((prev) => (ev.target.checked ? [...prev, e.id] : prev.filter((id) => id !== e.id)))
                            }
                          />
                          <div className="flex-1 min-w-0">
                            <div className="text-sm font-medium">{e.name}</div>
                            <div className="text-xs text-muted-foreground truncate">
                              {e.email}{e.department ? ` · ${e.department}` : ""}
                            </div>
                          </div>
                        </label>
                      ))
                    )}
                  </div>
                  <DialogFooter>
                    <Button variant="outline" onClick={() => setIsAddTargetsOpen(false)}>Cancelar</Button>
                    <Button onClick={() => addTargets.mutate(selectedEmployees)} disabled={selectedEmployees.length === 0 || addTargets.isPending}>
                      Adicionar ({selectedEmployees.length})
                    </Button>
                  </DialogFooter>
                </DialogContent>
              </Dialog>

              {podeDisparar && (
              <Dialog open={isDispatchOpen} onOpenChange={(open) => { setIsDispatchOpen(open); if (open) setDispatchTemplateId(""); }}>
                <DialogTrigger asChild>
                  <Button className="gap-2" disabled={!prontoParaDisparar}>
                    <Send className="h-4 w-4" />
                    Disparar Campanha
                  </Button>
                </DialogTrigger>
                <DialogContent className="max-w-md">
                  <DialogHeader>
                    <DialogTitle>Confirmar Disparo</DialogTitle>
                  </DialogHeader>
                  <div className="space-y-4 py-2">
                    <p className="text-sm text-muted-foreground">
                      Serão enviados e-mails de phishing simulado para <strong>{targets.length} funcionário(s)</strong>
                      {campaign.tenantDisplayName ? <> de <strong>{campaign.tenantDisplayName}</strong></> : null}.
                    </p>
                    {campaign.tema ? (
                      <p className="text-sm">Assunto: <em>{campaign.tema.subject}</em></p>
                    ) : (
                      <div className="space-y-2">
                        <Label>Tema do e-mail</Label>
                        <Select value={dispatchTemplateId} onValueChange={setDispatchTemplateId}>
                          <SelectTrigger>
                            <SelectValue placeholder="Selecione o tema…" />
                          </SelectTrigger>
                          <SelectContent>
                            {templates.map((t) => (
                              <SelectItem key={t.id} value={t.id}>{t.name}</SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </div>
                    )}
                  </div>
                  <DialogFooter>
                    <Button variant="outline" onClick={() => setIsDispatchOpen(false)}>Cancelar</Button>
                    <Button onClick={() => dispatch.mutate(dispatchTemplateId)} disabled={(!campaign.tema && !dispatchTemplateId) || dispatch.isPending}>
                      <Send className="h-4 w-4 mr-2" />
                      {dispatch.isPending ? "Disparando…" : "Disparar"}
                    </Button>
                  </DialogFooter>
                </DialogContent>
              </Dialog>
              )}
              {!podeDisparar && (
                <Badge variant="outline" className="gap-1 self-center">
                  <ShieldCheck className="h-3.5 w-3.5" />
                  Somente leitura — disparo é do ADMIN
                </Badge>
              )}
            </>
          )}
          {podeDisparar && campaign.status === "active" && naoReceberam > 0 && !targets.some((t) => !t.sentAt && !t.sendError) && (
            <Button className="gap-2" onClick={() => reenviar.mutate()} disabled={reenviar.isPending}>
              <Send className="h-4 w-4" />
              {reenviar.isPending ? "Reenviando…" : `Reenviar para quem não recebeu (${naoReceberam})`}
            </Button>
          )}
          {campaign.status === "active" && campaign.tenantId && !gravacao && (
            <Button variant="outline" className="gap-2" onClick={() => conferir.mutate()} disabled={conferir.isPending}>
              <Inbox className="h-4 w-4" />
              {conferir.isPending ? "Conferindo…" : "Conferir entrega"}
            </Button>
          )}
          {campaign.status === "active" && (
            <Button variant="outline" className="gap-2" onClick={() => complete.mutate()} disabled={complete.isPending}>
              <CheckCircle2 className="h-4 w-4" />
              Concluir
            </Button>
          )}
          {(campaign.status === "active" || campaign.status === "completed") && (
            <Button variant="outline" className="gap-2" onClick={abrirRelatorio}>
              <FileText className="h-4 w-4" />
              Relatório
            </Button>
          )}
        </div>
      </div>

      {/* Antes de disparar: o que falta */}
      {campaign.status === "draft" && (
        <Card>
          <CardHeader className="pb-1">
            <CardTitle className="text-base">Antes de disparar</CardTitle>
          </CardHeader>
          <CardContent className="pt-0 divide-y">
            <Passo ok={targets.length > 0} titulo={`${targets.length} funcionário(s) na campanha`}>
              {targets.length === 0 ? "Adicione funcionários (ou importe do Microsoft 365 em Funcionários)." : null}
            </Passo>
            <Passo ok={Boolean(campaign.tema) || null} titulo={campaign.tema ? `Tema: ${campaign.tema.name}` : "Tema: escolhido no disparo"} />
            {precisaEntrega && (
              <Passo
                ok={verificandoEntrega && !entrega ? null : gravacao || (entrega?.configurada ?? null)}
                titulo={
                  verificandoEntrega && !entrega ? "Verificando a entrega no Microsoft 365 do cliente…"
                  : gravacao ? "Entrega direta na caixa de entrada (Microsoft 365)"
                  : entrega?.configurada ? "Entrega preparada no Microsoft 365 do cliente"
                  : "Entrega ainda não preparada no Microsoft 365 do cliente"
                }
              >
                {gravacao ? (
                  <>O Audit grava o e-mail direto na Caixa de Entrada de cada funcionário: não passa por filtro, quarentena nem lixo eletrônico, e a Microsoft confirma na hora.{entrega?.configurada ? " Links liberados para simulação (sem cliques de robô)." : ""}</>
                ) : entrega?.configurada ? (
                  <>A simulação chega na caixa de entrada, sem filtro, e os links não são abertos por robôs. Remetente @{entrega.dominio}.</>
                ) : entrega?.needsSetup ? (
                  <>O Audit ainda não tem autorização do Exchange neste cliente. <Link href="/alerts/policies" className="underline">Autorize em Políticas de Alerta</Link> e volte aqui.</>
                ) : (
                  <>Sem isso, o Microsoft 365 joga a simulação no lixo eletrônico. {entrega?.erro ? `(${entrega.erro})` : ""}</>
                )}
                <div className="flex gap-2 mt-2">
                  {podeDisparar && !entrega?.configurada && !entrega?.needsSetup && (
                    <Button size="sm" variant={gravacao ? "outline" : "default"} onClick={() => prepararEntrega.mutate()} disabled={prepararEntrega.isPending || verificandoEntrega}>
                      {prepararEntrega.isPending ? "Preparando (≈30 s)…" : gravacao ? "Liberar links (recomendado)" : "Preparar entrega"}
                    </Button>
                  )}
                  <Button size="sm" variant="ghost" className="gap-1" onClick={() => reverificarEntrega()} disabled={verificandoEntrega || prepararEntrega.isPending}>
                    <RefreshCw className={`h-3.5 w-3.5 ${verificandoEntrega ? "animate-spin" : ""}`} />
                    Verificar de novo
                  </Button>
                </div>
              </Passo>
            )}
            {precisaEntrega && (
              <Passo
                ok={teste?.aprovado ? true : teste && (teste.erro || (teste.status && !teste.aprovado)) ? false : null}
                titulo={
                  !teste ? "Teste de entrega: ainda não feito"
                  : teste.aprovado ? `Teste de entrega aprovado: chegou na caixa de entrada de ${teste.destinatario}`
                  : teste.erro || teste.status ? `Teste de entrega: ${teste.rotulo} (${teste.destinatario})`
                  : `Teste de entrega: aguardando o rastreio da Microsoft (${teste.destinatario})`
                }
              >
                {teste?.aprovado ? (
                  <>Enviado em {format(new Date(teste.enviadoEm), "dd/MM HH:mm", { locale: ptBR })}. Vale por 24 horas.</>
                ) : teste && !teste.status && !teste.erro ? (
                  <>
                    Enviado às {format(new Date(teste.enviadoEm), "HH:mm")}. A Microsoft leva de 5 a 15 minutos para registrar a mensagem no rastreio;
                    esta tela confere sozinha a cada 90 segundos{teste.verificadoEm ? ` (última verificação às ${format(new Date(teste.verificadoEm), "HH:mm")})` : ""}.
                    Se quem recebeu confirmar que o e-mail chegou, basta aguardar o rastreio.
                  </>
                ) : (
                  <>{gravacao
                    ? "Antes de disparar para todos, 1 e-mail igual ao da campanha é gravado na caixa de quem você escolher (ex.: quem autorizou o teste), para conferir como aparece. O resultado sai na hora."
                    : "Antes de disparar para todos, 1 e-mail igual ao da campanha vai para uma caixa do cliente (ex.: quem autorizou o teste). O disparo só é liberado quando o rastreio confirmar a caixa de entrada."}{teste?.erro ? ` Erro: ${teste.erro}` : ""}</>
                )}
                {!teste?.aprovado && podeDisparar && (
                  <div className="flex flex-wrap items-center gap-2 mt-2">
                    <Select value={testeParaId} onValueChange={setTesteParaId}>
                      <SelectTrigger className="h-8 w-72 text-xs">
                        <SelectValue placeholder="Quem recebe o teste…" />
                      </SelectTrigger>
                      <SelectContent>
                        {targets.map((t) => (
                          <SelectItem key={t.employeeId} value={t.employeeId}>{t.employeeName} · {t.employeeEmail}</SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    <Button size="sm" onClick={() => enviarTeste.mutate(testeParaId)} disabled={!testeParaId || !(entrega?.configurada || gravacao) || enviarTeste.isPending}>
                      {enviarTeste.isPending ? "Enviando…" : teste ? "Enviar outro teste" : "Enviar teste"}
                    </Button>
                    {teste && !teste.status && !teste.erro && (
                      <Button size="sm" variant="ghost" className="gap-1" onClick={() => verificarTeste()} disabled={verificandoTeste}>
                        <RefreshCw className={`h-3.5 w-3.5 ${verificandoTeste ? "animate-spin" : ""}`} />
                        Verificar agora
                      </Button>
                    )}
                  </div>
                )}
              </Passo>
            )}
          </CardContent>
        </Card>
      )}

      {/* Números: só ações de pessoas */}
      <div className="grid grid-cols-2 sm:grid-cols-5 gap-3">
        {[
          { label: "Enviados", value: `${enviados}${falhas ? ` (+${falhas} falha)` : ""}`, icon: Send, color: "text-muted-foreground" },
          { label: "Na caixa de entrada", value: conferidos ? `${naCaixa} de ${conferidos}` : "—", icon: Inbox, color: "text-blue-600" },
          { label: "Clicaram", value: clicaram, icon: MousePointerClick, color: "text-orange-600" },
          { label: "Digitaram a senha", value: digitaram, icon: AlertTriangle, color: "text-destructive" },
          { label: "Reportaram ao TI", value: reportaram, icon: ShieldCheck, color: "text-green-600" },
        ].map((s) => (
          <Card key={s.label}>
            <CardContent className="p-4 text-center">
              <s.icon className={`h-5 w-5 mx-auto mb-1 ${s.color}`} />
              <div className="text-2xl font-bold">{s.value}</div>
              <div className="text-xs text-muted-foreground">{s.label}</div>
            </CardContent>
          </Card>
        ))}
      </div>
      <p className="text-xs text-muted-foreground -mt-3">
        Contamos só ações de pessoas (interação real na página).
        {ruido ? ` ${ruido} acesso(s) automático(s) de filtro de segurança foram descartados.` : ""}
        {campaign.status === "active" && !conferidos && campaign.tenantId ? " Use \"Conferir entrega\" para ver onde cada e-mail caiu." : ""}
        {" "}Para reportar, o funcionário encaminha o e-mail para o TI (chamados@) — o Helpdesk registra aqui sozinho.
      </p>

      {/* Alvos */}
      <Card>
        <CardHeader className="pb-3 border-b">
          <CardTitle className="text-base flex items-center gap-2">
            <Users className="h-4 w-4" />
            Funcionários ({targets.length})
          </CardTitle>
        </CardHeader>
        <CardContent className="p-0">
          {targets.length === 0 ? (
            <div className="py-12 text-center text-muted-foreground text-sm">Nenhum funcionário ainda.</div>
          ) : (
            <div className="divide-y">
              {targets.map((t) => {
                const st = statusDoAlvo(t);
                const cfg = STATUS_CONFIG[st] ?? STATUS_CONFIG.pending;
                return (
                  <div key={t.id} className="flex items-center justify-between gap-4 px-6 py-3 hover:bg-muted/30">
                    <div className="min-w-0">
                      <div className="text-sm font-medium">{t.employeeName}</div>
                      <div className="text-xs text-muted-foreground truncate">
                        {t.employeeEmail}{t.employeeDepartment ? ` · ${t.employeeDepartment}` : ""}
                      </div>
                      {!t.sentAt && t.sendError && <div className="text-xs text-destructive mt-0.5">{t.sendError}</div>}
                    </div>
                    <div className="text-right flex flex-col items-end gap-0.5 shrink-0">
                      <div className={`flex items-center gap-1 text-sm font-medium ${cfg.color}`}>
                        <cfg.Icon className="h-3.5 w-3.5" />
                        {cfg.label}
                      </div>
                      {t.deliveryLabel && (
                        <Badge variant="outline" className={`h-5 gap-1 ${COR_ENTREGA[t.deliveryStatus ?? ""] ?? ""}`}>
                          <Inbox className="h-3 w-3" />
                          {t.deliveryLabel}
                        </Badge>
                      )}
                      {t.sentAt && (
                        <div className="text-xs text-muted-foreground">
                          Enviado em {format(new Date(t.sentAt), "dd/MM HH:mm", { locale: ptBR })}
                        </div>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
