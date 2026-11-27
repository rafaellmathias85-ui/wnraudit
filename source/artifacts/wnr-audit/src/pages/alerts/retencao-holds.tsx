// Retenção e holds (Purview): tudo o que pode impedir apagar conteúdo no tenant, "quem prende este
// site" e as ações de ativar/desativar e tirar só um site da política (com desfazer).
import { useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Switch } from "@/components/ui/switch";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Archive, ChevronDown, ChevronRight, Loader2, Lock, RefreshCw, Search, ShieldAlert, Undo2 } from "lucide-react";
import { apiFetch } from "@/lib/apiFetch";
import { useToast } from "@/hooks/use-toast";

type Locais = { exchange: string[]; exchangeExc: string[]; sharepoint: string[]; sharepointExc: string[]; onedrive: string[]; onedriveExc: string[]; grupos: string[]; gruposExc: string[]; teamsCanais: string[]; teamsChats: string[]; escoposAdaptaveis: string[] };
type Politica = { name: string; enabled: boolean; mode: string; type: string; preservationLock: boolean; adaptive: boolean; workloads: string[]; locais: Locais; regras: { nome: string; duracao: string; acao: string; contarDe: string }[]; distribuicao: string; alteradaEm: string | null };
type Hold = { name: string; enabled: boolean; sharepoint: string[]; exchange: string[]; pastasPublicas: string[] };
type Caso = { name: string; status: string; holds: Hold[] };
type Rotulo = { name: string; record: boolean; regulatory: boolean; acao: string; duracao: string };
type Grupo<T> = { ok: true; dados: T } | { ok: false; needsSetup: boolean; error: string };
type Resposta = { purview: Grupo<{ policies: Politica[]; labels: Rotulo[]; cases: Caso[] }>; litigation: Grupo<{ caixas: { caixa: string; duracao: string; desde: string | null }[]; holdsDaOrganizacao: string[] }> };
type Achado = { tipo: "retencao" | "ediscovery"; nome: string; caso?: string; ativa: boolean; modo: "excecao" | "local" | null; talvez: boolean; bloqueia: boolean; preservationLock: boolean; podeSoltar: boolean; motivo: string };
type Verificacao = { site: string; oneDrive: boolean; achados: Achado[]; phl: { verificado: boolean; existe: boolean; tamanhoBytes: number | null; itens: number | null; erro?: string } };

const bytes = (n: number | null) => n == null ? "—" : n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : n < 1073741824 ? `${(n / 1048576).toFixed(1)} MB` : `${(n / 1073741824).toFixed(2)} GB`;
const duracao = (d: string) => !d ? "—" : /unlimited/i.test(d) ? "para sempre" : /^\d+$/.test(d) ? `${d} dias` : d;
const acao = (a: string) => ({ Keep: "manter", KeepAndDelete: "manter e depois apagar", Delete: "apagar" } as Record<string, string>)[a] ?? (a || "—");
const bloqueia = (p: Politica) => p.regras.length ? p.regras.some((r) => /keep/i.test(r.acao)) : p.type.toLowerCase() === "hold";
const local = (l: string[], exc: string[], rotulo: string) => !l.length ? null : `${rotulo}: ${l.some((x) => x.toLowerCase() === "all") ? "todos" : `${l.length} local(is)`}${exc.length ? ` · ${exc.length} exceção(ões)` : ""}`;

export function RetencaoHoldsSection({ tenantId, show, canWrite, setupHint }: { tenantId: string; show: boolean; canWrite: boolean; setupHint: ReactNode }) {
  const { toast } = useToast();
  const qc = useQueryClient();
  const [url, setUrl] = useState("");
  const [verif, setVerif] = useState<Verificacao | null>(null);
  const [soltos, setSoltos] = useState<Record<string, boolean>>({}); // achados já soltos nesta tela (para oferecer "Desfazer")
  const [confirmar, setConfirmar] = useState<{ tipo: "soltar" | "desfazer" | "toggle"; achado?: Achado; politica?: { tipo: "retencao" | "ediscovery"; nome: string; ligar: boolean; lock?: boolean } } | null>(null);
  const [verAjuda, setVerAjuda] = useState(false);

  const q = useQuery<Resposta, Error & { needsSetup?: boolean; status?: number }>({
    queryKey: ["holds", tenantId], queryFn: () => apiFetch(`/tenant-policies/holds?tenantId=${tenantId}`), enabled: Boolean(tenantId) && show, retry: false,
  });
  const verificar = useMutation({
    mutationFn: (u: string): Promise<Verificacao> => apiFetch(`/tenant-policies/holds/site-check`, { method: "POST", body: JSON.stringify({ tenantId, url: u }) }),
    onSuccess: (r) => { setVerif(r); setSoltos({}); },
    onError: (e: Error) => toast({ title: "Não foi possível verificar o site", description: e.message, variant: "destructive" }),
  });
  const soltar = useMutation({
    mutationFn: ({ a, desfazer }: { a: Achado; desfazer: boolean }) => apiFetch(`/tenant-policies/holds/exclude-site`, { method: "POST",
      body: JSON.stringify({ tenantId, tipo: a.tipo, name: a.nome, url: verif!.site, modo: a.modo, desfazer }) }),
    onSuccess: (_r, { a, desfazer }) => {
      setSoltos((s) => ({ ...s, [a.tipo + ":" + a.nome]: !desfazer }));
      qc.invalidateQueries({ queryKey: ["holds", tenantId] });
      toast({ title: desfazer ? "Site devolvido à política" : "Site retirado da política", description: desfazer ? `${verif?.site} voltou para "${a.nome}".` : `A Microsoft mantém o conteúdo preso por mais 30 dias (carência) antes de liberar a exclusão.` });
    },
    onError: (e: Error) => toast({ title: "A Microsoft recusou a alteração", description: e.message, variant: "destructive" }),
  });
  const alternar = useMutation({
    mutationFn: (p: { tipo: "retencao" | "ediscovery"; nome: string; ligar: boolean }) => apiFetch(`/tenant-policies/holds/toggle`, { method: "PATCH", body: JSON.stringify({ tenantId, tipo: p.tipo, name: p.nome, enable: p.ligar }) }),
    onSuccess: (_r, p) => { qc.invalidateQueries({ queryKey: ["holds", tenantId] }); toast({ title: p.ligar ? "Ativada" : "Desativada", description: p.nome }); },
    onError: (e: Error) => toast({ title: "A Microsoft recusou a alteração", description: e.message, variant: "destructive" }),
  });

  if (!show) return null;
  const purview = q.data?.purview, lit = q.data?.litigation;
  const needsSetup = (q.error && (q.error.needsSetup || q.error.status === 501)) || (purview && !purview.ok && purview.needsSetup);
  const inv = purview?.ok ? purview.dados : null;

  return (
    <section className="space-y-3">
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <div className="flex items-center gap-2">
          <Archive className="h-5 w-5 text-primary" />
          <h2 className="text-lg font-semibold">Retenção e holds (Purview)</h2>
          {q.isFetching && <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />}
        </div>
        {q.data && <Button size="sm" variant="outline" onClick={() => q.refetch()}><RefreshCw className="h-4 w-4 mr-1" /> Atualizar</Button>}
      </div>
      <p className="text-sm text-muted-foreground -mt-1">Tudo o que pode impedir apagar conteúdo no tenant: políticas de retenção, holds de eDiscovery, rótulos de registro e Litigation Hold.</p>

      {q.isLoading ? (
        <Card><CardContent className="py-8 flex items-center justify-center gap-2 text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" /> Lendo o Purview e o Exchange do tenant…</CardContent></Card>
      ) : needsSetup ? (
        <Card className="border-amber-300 bg-amber-50 dark:bg-amber-950/20"><CardContent className="p-4 flex gap-3 items-start">
          <ShieldAlert className="h-5 w-5 text-amber-600 shrink-0 mt-0.5" /><div className="text-sm text-amber-800 dark:text-amber-300 space-y-1">{setupHint}</div>
        </CardContent></Card>
      ) : q.error || (purview && !purview.ok) ? (
        <Card><CardContent className="py-6 text-center text-sm text-muted-foreground space-y-2"><p>Não foi possível ler: {q.error?.message || (purview && !purview.ok ? purview.error : "")}</p>
          <Button size="sm" variant="outline" onClick={() => q.refetch()}><RefreshCw className="h-4 w-4 mr-1" /> Tentar de novo</Button></CardContent></Card>
      ) : inv && <>
        {/* Resumo */}
        <div className="flex flex-wrap gap-2 text-sm">
          <Badge variant="outline">{inv.policies.length} política(s) de retenção · {inv.policies.filter((p) => p.enabled).length} ativa(s)</Badge>
          <Badge variant="outline">{inv.cases.reduce((n, c) => n + c.holds.length, 0)} hold(s) de eDiscovery</Badge>
          <Badge variant="outline">{inv.labels.length} rótulo(s) · {inv.labels.filter((l) => l.record || l.regulatory).length} de registro</Badge>
          <Badge variant="outline">{lit?.ok ? `${lit.dados.caixas.length} caixa(s) com Litigation Hold` : "Litigation Hold: indisponível"}</Badge>
        </div>

        {/* Verificar um site */}
        <Card><CardContent className="p-4 space-y-3">
          <div className="text-sm font-semibold">Por que este site não pode ser apagado?</div>
          <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); if (url.trim()) verificar.mutate(url.trim()); }}>
            <Input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="Cole o endereço do site ou do OneDrive (https://….sharepoint.com/sites/…)" />
            <Button type="submit" disabled={verificar.isPending || !url.trim()}>{verificar.isPending ? <Loader2 className="h-4 w-4 mr-1 animate-spin" /> : <Search className="h-4 w-4 mr-1" />} Verificar</Button>
          </form>
          {verif && <div className="space-y-2 text-sm">
            <p className="text-muted-foreground break-all">Site: <b className="text-foreground">{verif.site}</b>{verif.oneDrive ? " (OneDrive)" : ""}</p>
            <p className="text-muted-foreground">Preservation Hold Library: {!verif.phl.verificado ? `não foi possível verificar (${verif.phl.erro})` : !verif.phl.existe ? "não existe — nenhuma retenção agiu neste site" : `existe · ${bytes(verif.phl.tamanhoBytes)} em ${verif.phl.itens ?? 0} item(ns)${verif.phl.tamanhoBytes ? " — há conteúdo preservado" : " — vazia (sobra de retenção antiga)"}`}</p>
            {verif.achados.length === 0 ? (
              <p className="p-3 rounded-md border border-green-500/30 bg-green-500/10">Nenhuma política de retenção nem hold de eDiscovery pega este site. Se a exclusão continua bloqueada, confira rótulos de registro aplicados aos documentos (abaixo) ou um hold ainda em período de carência (até 30 dias após ser retirado).</p>
            ) : verif.achados.map((a) => {
              const chave = a.tipo + ":" + a.nome, solto = soltos[chave];
              return <div key={chave} className="p-3 rounded-md border space-y-1.5">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge variant="outline">{a.tipo === "retencao" ? "Política de retenção" : "Hold de eDiscovery"}</Badge>
                  <b>{a.nome}</b>{a.caso && <span className="text-muted-foreground">· caso {a.caso}</span>}
                  <Badge variant="outline" className={a.ativa ? "bg-green-500/15 text-green-700 border-green-500/30" : ""}>{a.ativa ? "Ativa" : "Inativa"}</Badge>
                  {a.bloqueia ? <Badge variant="outline" className="bg-red-500/10 text-red-600 border-red-500/30">Bloqueia exclusão</Badge> : <Badge variant="outline">Não bloqueia exclusão</Badge>}
                  {a.preservationLock && <Badge variant="outline" className="bg-red-500/10 text-red-600 border-red-500/30"><Lock className="h-3 w-3 mr-1" />Preservation Lock</Badge>}
                  {a.talvez && <Badge variant="outline" className="bg-amber-500/10 text-amber-700 border-amber-500/30">Pode pegar</Badge>}
                </div>
                <p className="text-muted-foreground">{a.motivo}</p>
                {a.preservationLock && <p className="text-red-600">A Microsoft não permite tirar locais nem desativar uma política com Preservation Lock. O conteúdo fica preso até o fim da retenção.</p>}
                {canWrite && a.podeSoltar && a.modo && <div className="flex gap-2 pt-1">
                  {!solto ? <Button size="sm" variant="outline" disabled={soltar.isPending} onClick={() => setConfirmar({ tipo: "soltar", achado: a })}>Tirar só este site da {a.tipo === "retencao" ? "política" : "retenção do caso"}</Button>
                    : <Button size="sm" variant="outline" disabled={soltar.isPending} onClick={() => setConfirmar({ tipo: "desfazer", achado: a })}><Undo2 className="h-4 w-4 mr-1" /> Desfazer (devolver o site)</Button>}
                </div>}
                {!canWrite && a.podeSoltar && <p className="text-xs text-muted-foreground">Tirar o site da política é feito pelo Rafael ou pelo Maurício.</p>}
              </div>;
            })}
          </div>}
        </CardContent></Card>

        {/* Políticas de retenção */}
        <Card><CardContent className="p-0 divide-y">
          <div className="px-4 py-2 text-xs font-semibold uppercase tracking-wider text-muted-foreground bg-muted/40">Políticas de retenção</div>
          {inv.policies.length === 0 && <div className="p-4 text-sm text-muted-foreground">Nenhuma política de retenção no tenant.</div>}
          {inv.policies.map((p) => {
            const locs = [local(p.locais.sharepoint, p.locais.sharepointExc, "SharePoint"), local(p.locais.onedrive, p.locais.onedriveExc, "OneDrive"), local(p.locais.exchange, p.locais.exchangeExc, "E-mail"),
              local(p.locais.grupos, p.locais.gruposExc, "Grupos"), local(p.locais.teamsCanais, [], "Canais do Teams"), local(p.locais.teamsChats, [], "Chats do Teams"),
              p.locais.escoposAdaptaveis.length ? `Escopo adaptável: ${p.locais.escoposAdaptaveis.join(", ")}` : null].filter(Boolean) as string[];
            return <div key={p.name} className="p-4 flex items-start justify-between gap-4">
              <div className="min-w-0 space-y-1 text-sm">
                <div className="flex flex-wrap items-center gap-2"><b>{p.name}</b>
                  {bloqueia(p) ? <Badge variant="outline" className="bg-red-500/10 text-red-600 border-red-500/30 text-[10px]">Bloqueia exclusão</Badge> : <Badge variant="outline" className="text-[10px]">Só apaga</Badge>}
                  {p.preservationLock && <Badge variant="outline" className="bg-red-500/10 text-red-600 border-red-500/30 text-[10px]"><Lock className="h-3 w-3 mr-1" />Preservation Lock</Badge>}
                  {p.mode && p.mode !== "Enforce" && <Badge variant="outline" className="text-[10px]">{p.mode}</Badge>}
                </div>
                <div className="text-xs text-muted-foreground">{p.regras.map((r) => `${acao(r.acao)} ${duracao(r.duracao)}`).join(" · ") || "sem regra"}{p.alteradaEm ? ` · alterada em ${p.alteradaEm.split("-").reverse().join("/")}` : ""}</div>
                <div className="text-xs text-muted-foreground">{locs.length ? locs.join(" · ") : <span className="text-amber-700">Sem nenhum local: não prende nada hoje.</span>}</div>
              </div>
              <Switch checked={p.enabled} disabled={!canWrite || alternar.isPending || (p.preservationLock && p.enabled)}
                title={!canWrite ? "Somente Rafael e Maurício alteram" : p.preservationLock ? "Preservation Lock: não pode ser desativada" : p.enabled ? "Desativar a política" : "Ativar a política"}
                onCheckedChange={(c) => setConfirmar({ tipo: "toggle", politica: { tipo: "retencao", nome: p.name, ligar: c, lock: p.preservationLock } })} />
            </div>;
          })}
        </CardContent></Card>

        {/* eDiscovery */}
        <Card><CardContent className="p-0 divide-y">
          <div className="px-4 py-2 text-xs font-semibold uppercase tracking-wider text-muted-foreground bg-muted/40">Holds de eDiscovery</div>
          {inv.cases.every((c) => !c.holds.length) && <div className="p-4 text-sm text-muted-foreground">Nenhum hold de eDiscovery ({inv.cases.length} caso(s) no tenant).</div>}
          {inv.cases.flatMap((c) => c.holds.map((h) => (
            <div key={c.name + h.name} className="p-4 flex items-start justify-between gap-4 text-sm">
              <div className="min-w-0 space-y-1"><div><b>{h.name}</b> <span className="text-muted-foreground">· caso {c.name} ({c.status})</span></div>
                <div className="text-xs text-muted-foreground">{[h.sharepoint.length && `${h.sharepoint.length} site(s)/OneDrive(s)`, h.exchange.length && `${h.exchange.length} caixa(s)`, h.pastasPublicas.length && "pastas públicas"].filter(Boolean).join(" · ") || "sem locais"}</div></div>
              <Switch checked={h.enabled} disabled={!canWrite || alternar.isPending} title={canWrite ? "Ativar/desativar o hold" : "Somente Rafael e Maurício alteram"}
                onCheckedChange={(v) => setConfirmar({ tipo: "toggle", politica: { tipo: "ediscovery", nome: h.name, ligar: v } })} />
            </div>)))}
        </CardContent></Card>

        {/* Rótulos e Litigation Hold */}
        <div className="grid gap-3 lg:grid-cols-2">
          <Card><CardContent className="p-0 divide-y">
            <div className="px-4 py-2 text-xs font-semibold uppercase tracking-wider text-muted-foreground bg-muted/40">Rótulos de retenção</div>
            {inv.labels.length === 0 ? <div className="p-4 text-sm text-muted-foreground">Nenhum rótulo de retenção.</div> : inv.labels.map((l) => (
              <div key={l.name} className="px-4 py-2.5 text-sm flex flex-wrap items-center gap-2"><b>{l.name}</b>
                {l.regulatory ? <Badge variant="outline" className="bg-red-500/10 text-red-600 border-red-500/30 text-[10px]">Registro regulatório</Badge> : l.record ? <Badge variant="outline" className="bg-amber-500/10 text-amber-700 border-amber-500/30 text-[10px]">Registro</Badge> : <Badge variant="outline" className="text-[10px]">Comum</Badge>}
                <span className="text-xs text-muted-foreground">{acao(l.acao)} {duracao(l.duracao)}</span></div>))}
            {inv.labels.some((l) => l.record || l.regulatory) && <p className="px-4 py-2 text-xs text-muted-foreground">Documento com rótulo de registro não pode ser apagado até o fim da retenção; o de registro regulatório não pode nem ter o rótulo removido. O rótulo é tirado documento a documento, no SharePoint.</p>}
          </CardContent></Card>
          <Card><CardContent className="p-0 divide-y">
            <div className="px-4 py-2 text-xs font-semibold uppercase tracking-wider text-muted-foreground bg-muted/40">Litigation Hold (caixas de e-mail)</div>
            {!lit?.ok ? <div className="p-4 text-sm text-muted-foreground">{lit ? lit.error : "—"}</div>
              : lit.dados.caixas.length === 0 ? <div className="p-4 text-sm text-muted-foreground">Nenhuma caixa com Litigation Hold.</div>
              : lit.dados.caixas.map((m) => <div key={m.caixa} className="px-4 py-2.5 text-sm"><b>{m.caixa}</b> <span className="text-xs text-muted-foreground">· {m.duracao && m.duracao !== "Unlimited" ? m.duracao : "por tempo indeterminado"}{m.desde ? ` · desde ${m.desde.split("-").reverse().join("/")}` : ""}</span></div>)}
            <p className="px-4 py-2 text-xs text-muted-foreground">Litigation Hold vale só para e-mail: não impede apagar sites do SharePoint.</p>
          </CardContent></Card>
        </div>

        {/* Antes de remover */}
        <section>
          <button type="button" onClick={() => setVerAjuda(!verAjuda)} className="flex items-center gap-1.5 text-sm font-semibold">{verAjuda ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />} Antes de tirar um site ou desativar uma retenção</button>
          {verAjuda && <div className="mt-2 p-4 rounded-md border text-sm space-y-2 text-muted-foreground">
            <p><b className="text-foreground">Compliance:</b> retenção e hold existem por obrigação legal, contratual ou de auditoria. Hold de eDiscovery geralmente está ligado a um processo — confirme com o responsável jurídico do cliente antes de mexer.</p>
            <p><b className="text-foreground">Carência de 30 dias:</b> ao tirar um site de uma retenção, o SharePoint mantém o conteúdo preso por mais 30 dias (proteção da Microsoft contra remoção por engano). A exclusão da origem só é liberada depois disso.</p>
            <p><b className="text-foreground">Preservation Hold Library:</b> guarda as cópias do que foi editado ou apagado enquanto a retenção valia. Ela não é esvaziada na hora: o SharePoint limpa sozinho depois da carência. Não apague a PHL manualmente.</p>
            <p><b className="text-foreground">Versões:</b> com retenção, o SharePoint guarda versões que de outra forma seriam descartadas; depois de solto o site, valem de novo as regras normais de versões da biblioteca.</p>
            <p><b className="text-foreground">Auditoria:</b> toda alteração fica no log de auditoria do Microsoft 365 (feita pelo app WNR Audit - Exchange) e no log do Audit, com quem pediu.</p>
            <p><b className="text-foreground">Reverter:</b> use "Desfazer (devolver o site)" ou ative a política de novo. O site volta a ser protegido a partir da reaplicação — o que foi apagado no intervalo não volta.</p>
            <p><b className="text-foreground">Preservation Lock:</b> política travada não pode ser desativada nem ter locais removidos, por ninguém.</p>
          </div>}
        </section>
      </>}

      <AlertDialog open={!!confirmar} onOpenChange={(o) => { if (!o) setConfirmar(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{confirmar?.tipo === "soltar" ? "Tirar este site da proteção?" : confirmar?.tipo === "desfazer" ? "Devolver o site à proteção?" : confirmar?.politica?.ligar ? "Ativar?" : "Desativar para todos os locais?"}</AlertDialogTitle>
            <AlertDialogDescription asChild><div className="space-y-2 text-sm">
              {confirmar?.tipo === "soltar" && <><p><b>{verif?.site}</b> sai de <b>{confirmar.achado?.nome}</b>. Os outros locais da {confirmar.achado?.tipo === "retencao" ? "política" : "retenção do caso"} continuam como estão.</p>
                <p>O conteúdo continua preso por mais <b>30 dias</b> (carência da Microsoft) antes de a exclusão ser liberada. Para voltar atrás, use "Desfazer".</p></>}
              {confirmar?.tipo === "desfazer" && <p><b>{verif?.site}</b> volta para <b>{confirmar.achado?.nome}</b>. A proteção vale de novo a partir de agora.</p>}
              {confirmar?.tipo === "toggle" && (confirmar.politica?.ligar
                ? <p><b>{confirmar.politica?.nome}</b> volta a valer para todos os locais dela.</p>
                : <p><b>{confirmar?.politica?.nome}</b> deixa de proteger <b>todos</b> os locais dela, não só um site. Para soltar apenas um site, use "Por que este site não pode ser apagado?". O conteúdo continua preso por 30 dias de carência.</p>)}
            </div></AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancelar</AlertDialogCancel>
            <AlertDialogAction onClick={() => {
              const c = confirmar; setConfirmar(null);
              if (!c) return;
              if (c.tipo === "toggle" && c.politica) alternar.mutate(c.politica);
              else if (c.achado) soltar.mutate({ a: c.achado, desfazer: c.tipo === "desfazer" });
            }}>Confirmar</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}
