// Simulação de phishing — entrega e disparo (13/11/2026).
//
// 1. Entrega avançada: o Audit configura no Microsoft 365 do cliente (conector Exchange) a
//    "entrega avançada para simulação de phishing" com o domínio e o IP deste servidor. É o
//    mecanismo oficial da Microsoft: o e-mail chega na caixa de entrada sem passar pelo filtro
//    e os links não são abertos pelo Safe Links (sem cliques falsos).
// 2. Conferência: o rastreio de mensagens do Exchange do cliente diz, por funcionário, se o
//    e-mail chegou na caixa de entrada, foi para o lixo eletrônico, quarentena ou falhou.
// 3. Disparo único: a tela e o CISO do Helpdesk usam a mesma rotina (antes eram duas cópias).
import crypto from "node:crypto";
import { sql } from "drizzle-orm";
import { db } from "@workspace/db";
import { BUILTIN_TEMPLATES } from "../routes/phishing";
import { decryptSecret } from "./msProvisioner";
import { enderecoRemetente, injectTracking, remetenteDireto, sendPhishingEmail } from "./phishingMailer";
import { emailFicaNoMicrosoft, gravarNaCaixa, podeGravarNaCaixa } from "./phishingInject";
import { runExo, ExoConnectorError } from "./exoConnector";
import { logger } from "./logger";

type Linha = Record<string, any>;
const linhas = async (q: ReturnType<typeof sql>) => (await db.execute(q)).rows as Linha[];
const umaLinha = async (q: ReturnType<typeof sql>) => (await linhas(q))[0] ?? null;

/** Remetentes a procurar no rastreio: o do "De:" e o do envelope (bounce@), que é o que a Microsoft costuma registrar. */
function remetentesRastreio(de: string): string {
  const d = remetenteDireto();
  const lista = new Set([de.toLowerCase()]);
  if (d && de.toLowerCase().endsWith(`@${d.dominio}`)) lista.add(`bounce@${d.dominio}`);
  return [...lista].join(",");
}

/**
 * Base pública das páginas de simulação e dos links de rastreio.
 * Sem domínio fixo no código (Fase 1): usa o domínio dedicado de simulação
 * PHISHING_LANDING_BASE_URL quando definido; senão, FRONTEND_BASE_URL. Manter as
 * landing pages num domínio separado do institucional evita que um bloqueio de
 * reputação (Safe Browsing/SmartScreen) atinja o site/Helpdesk. Ver o guia de DNS.
 */
export function baseRastreio(): string {
  const bruto = process.env.PHISHING_LANDING_BASE_URL || process.env.FRONTEND_BASE_URL;
  if (!bruto) {
    throw new Error(
      "Defina PHISHING_LANDING_BASE_URL (domínio dedicado de simulação) ou FRONTEND_BASE_URL no .env do Audit.",
    );
  }
  return bruto.replace(/\/wnraudit\/?$/, "").replace(/\/$/, "");
}

/** URLs de simulação liberadas na entrega avançada (links do e-mail e páginas do Audit). */
function urlsSimulacao(): string[] {
  const u = new URL(baseRastreio());
  return [`${u.host}${u.pathname.replace(/\/$/, "")}/*`];
}

// ─── Entrega avançada ────────────────────────────────────────────────────────

export type EstadoEntrega = {
  modoDireto: boolean; // servidor configurado para enviar direto (PHISHING_SENDER_DOMAIN/IP)
  configurada: boolean; // domínio + IP + URLs deste servidor presentes no tenant
  dominio: string | null;
  ip: string | null;
  faltando: string[];
  verificadoEm: string | null;
  erro: string | null;
  needsSetup: boolean; // tenant sem autorização do conector Exchange
};

async function garantirTabela() {
  await db.execute(sql`CREATE TABLE IF NOT EXISTS phishing_delivery_status (
    tenant_id uuid PRIMARY KEY, configured boolean NOT NULL DEFAULT false, detail jsonb,
    error text, needs_setup boolean NOT NULL DEFAULT false, checked_at timestamptz NOT NULL DEFAULT now())`);
  // teste de entrega obrigatório (14/11/2026): 1 e-mail para uma caixa do cliente antes do disparo
  await db.execute(sql`CREATE TABLE IF NOT EXISTS phishing_delivery_tests (
    id bigserial PRIMARY KEY, campaign_id uuid NOT NULL, employee_id uuid NOT NULL, recipient text NOT NULL,
    sender text NOT NULL, sent_at timestamptz NOT NULL DEFAULT now(), status text, send_error text,
    checked_at timestamptz)`);
}

function avaliar(r: { domains?: string[] | null; ips?: string[] | null; urls?: string[] | null } | null) {
  const d = remetenteDireto();
  if (!d) return { configurada: false, faltando: ["servidor sem remetente direto"] };
  // o PowerShell devolve texto quando a lista tem um item só ("wnrtecnologia.com.br" em vez de ["..."])
  const lista = (x: unknown): string[] => (Array.isArray(x) ? x.map(String) : x ? [String(x)] : []);
  const has = (l: unknown, v: string) => lista(l).map((x) => x.toLowerCase()).includes(v.toLowerCase());
  const faltando: string[] = [];
  if (!has(r?.domains, d.dominio)) faltando.push(`domínio ${d.dominio}`);
  if (!has(r?.ips, d.ip)) faltando.push(`IP ${d.ip}`);
  for (const u of urlsSimulacao()) if (!has(r?.urls, u)) faltando.push(`URL ${u}`);
  return { configurada: faltando.length === 0, faltando };
}

async function tenantMs(tenantId: string) {
  const t = await umaLinha(sql`SELECT id, microsoft_tenant_id, display_name FROM microsoft_tenants WHERE id = ${tenantId} LIMIT 1`);
  if (!t) throw new Error("Cliente (tenant) não encontrado");
  return t;
}

async function gravarEstado(tenantId: string, configured: boolean, detail: unknown, error: string | null, needsSetup: boolean) {
  await garantirTabela();
  await db.execute(sql`INSERT INTO phishing_delivery_status (tenant_id, configured, detail, error, needs_setup, checked_at)
    VALUES (${tenantId}, ${configured}, ${JSON.stringify(detail ?? null)}::jsonb, ${error}, ${needsSetup}, now())
    ON CONFLICT (tenant_id) DO UPDATE SET configured = EXCLUDED.configured, detail = EXCLUDED.detail,
      error = EXCLUDED.error, needs_setup = EXCLUDED.needs_setup, checked_at = now()`);
}

function montarEstado(row: Linha | null): EstadoEntrega {
  const d = remetenteDireto();
  const ev = avaliar(row?.detail ?? null);
  return {
    modoDireto: Boolean(d),
    configurada: Boolean(row?.configured) && ev.configurada,
    dominio: d?.dominio ?? null,
    ip: d?.ip ?? null,
    faltando: row ? ev.faltando : ["ainda não verificado"],
    verificadoEm: row?.checked_at ? new Date(row.checked_at).toISOString() : null,
    erro: row?.error ?? null,
    needsSetup: Boolean(row?.needs_setup),
  };
}

/** Estado da entrega avançada do tenant. `atualizar` consulta o Exchange (≈20 s); senão usa o último resultado. */
export async function estadoEntrega(tenantId: string, atualizar = false): Promise<EstadoEntrega> {
  await garantirTabela();
  if (!atualizar) {
    const row = await umaLinha(sql`SELECT * FROM phishing_delivery_status WHERE tenant_id = ${tenantId}`);
    if (row) return montarEstado(row);
  }
  const t = await tenantMs(tenantId);
  try {
    const r = await runExo<{ domains?: string[]; ips?: string[]; urls?: string[] }>({ action: "phishsim-status", microsoftTenantId: t.microsoft_tenant_id });
    await gravarEstado(tenantId, avaliar(r).configurada, r, null, false);
  } catch (e) {
    const needsSetup = e instanceof ExoConnectorError && e.needsSetup;
    await gravarEstado(tenantId, false, null, (e as Error).message, needsSetup);
  }
  return montarEstado(await umaLinha(sql`SELECT * FROM phishing_delivery_status WHERE tenant_id = ${tenantId}`));
}

/** Cria/completa a entrega avançada no tenant do cliente (só acrescenta; não remove nada que já exista). */
export async function configurarEntrega(tenantId: string): Promise<EstadoEntrega> {
  const d = remetenteDireto();
  if (!d) throw new Error("Servidor sem remetente direto (PHISHING_SENDER_DOMAIN e PHISHING_SENDER_IP no .env do Audit).");
  const t = await tenantMs(tenantId);
  try {
    const r = await runExo<{ domains?: string[]; ips?: string[]; urls?: string[] }>({
      action: "phishsim-setup",
      microsoftTenantId: t.microsoft_tenant_id,
      extra: { Domain: d.dominio, Ip: d.ip, Urls: urlsSimulacao().join(",") },
    });
    await gravarEstado(tenantId, avaliar(r).configurada, r, null, false);
    logger.info({ tenant: t.display_name }, "Entrega avançada de simulação configurada");
  } catch (e) {
    const needsSetup = e instanceof ExoConnectorError && e.needsSetup;
    await gravarEstado(tenantId, false, null, (e as Error).message, needsSetup);
    throw e;
  }
  return estadoEntrega(tenantId);
}

// ─── Conferência da entrega (rastreio de mensagens) ─────────────────────────

export const ROTULO_ENTREGA: Record<string, string> = {
  Delivered: "Caixa de entrada",
  FilteredAsSpam: "Lixo eletrônico",
  Quarantined: "Quarentena",
  Failed: "Não entregue",
  Pending: "Em trânsito",
  GettingStatus: "Em trânsito",
  Expanded: "Caixa de entrada",
};

/** Lê no Exchange do cliente o que aconteceu com cada e-mail da campanha e grava por alvo. */
export async function conferirEntrega(campaignId: string) {
  const c = await umaLinha(sql`SELECT id, tenant_id, sender_email, started_at FROM phishing_campaigns WHERE id = ${campaignId}`);
  if (!c) throw new Error("Campanha não encontrada");
  if (!c.tenant_id) throw new Error("Campanha sem cliente (tenant): não há rastreio para consultar.");
  if (!c.started_at) throw new Error("Campanha ainda não foi disparada.");
  const t = await tenantMs(c.tenant_id);
  const inicio = new Date(new Date(c.started_at).getTime() - 86_400_000).toISOString().slice(0, 10);
  const r = await runExo<{ messages?: { recipient: string; status: string }[] | null }>({
    action: "phishsim-trace",
    microsoftTenantId: t.microsoft_tenant_id,
    extra: { Sender: remetentesRastreio(c.sender_email), Start: inicio },
  });
  const porEmail = new Map((r?.messages ?? []).map((m) => [m.recipient.toLowerCase(), m.status]));
  const alvos = await linhas(sql`SELECT t.id, lower(e.email) AS email, t.delivery_status FROM phishing_campaign_targets t
    JOIN phishing_employees e ON e.id = t.employee_id WHERE t.campaign_id = ${campaignId} AND t.sent_at IS NOT NULL`);
  const resumo: Record<string, number> = {};
  for (const a of alvos) {
    // E-mail gravado direto na caixa não aparece no rastreio (não veio pela internet); mantém o
    // "Delivered" que a gravação já confirmou, em vez de apagá-lo por não achar no rastreio.
    const st = porEmail.get(a.email) ?? a.delivery_status ?? null;
    await db.execute(sql`UPDATE phishing_campaign_targets SET delivery_status = ${st}, delivery_checked_at = now() WHERE id = ${a.id}`);
    const k = st ? (ROTULO_ENTREGA[st] ?? st) : "Sem registro no rastreio";
    resumo[k] = (resumo[k] ?? 0) + 1;
  }
  return { conferidos: alvos.length, resumo };
}

// ─── Teste de entrega obrigatório ───────────────────────────────────────────
// Antes de disparar para todos, 1 e-mail igual ao da campanha vai para uma caixa do cliente
// escolhida (ex.: quem autorizou). O rastreio do Exchange do cliente diz onde ele caiu; o
// disparo só é liberado com "Caixa de entrada" (válido por 24 h). O link desse e-mail usa um
// código que não pertence a nenhum alvo: clique nele não conta na campanha.

export type TesteEntrega = {
  destinatario: string;
  enviadoEm: string;
  status: string | null; // Delivered | FilteredAsSpam | Quarantined | Failed | null (aguardando rastreio)
  rotulo: string;
  aprovado: boolean;
  erro: string | null;
  verificadoEm: string | null;
};

const ENTREGUE = new Set(["Delivered", "Expanded"]);

function montarTeste(r: Linha | null): TesteEntrega | null {
  if (!r) return null;
  const valido = Date.now() - new Date(r.sent_at).getTime() < 24 * 3600_000;
  return {
    destinatario: r.recipient,
    enviadoEm: new Date(r.sent_at).toISOString(),
    status: r.status ?? null,
    rotulo: r.send_error ? "Não enviado" : r.status ? (ROTULO_ENTREGA[r.status] ?? r.status) : "Aguardando o rastreio",
    aprovado: Boolean(r.status && ENTREGUE.has(r.status) && valido),
    erro: r.send_error ?? null,
    verificadoEm: r.checked_at ? new Date(r.checked_at).toISOString() : null,
  };
}

async function campanhaParaTeste(campaignId: string) {
  const c = await umaLinha(sql`
    SELECT c.id, c.tenant_id, c.sender_name, tpl.subject, tpl.html_body AS html, tpl.category
    FROM phishing_campaigns c LEFT JOIN phishing_templates tpl ON tpl.id = c.template_id WHERE c.id = ${campaignId}`);
  if (!c) throw Object.assign(new Error("Campanha não encontrada"), { status: 404 });
  return c;
}

/** Envia o e-mail de teste para um funcionário da campanha. */
export async function enviarTesteEntrega(campaignId: string, employeeId: string): Promise<TesteEntrega> {
  await garantirTabela();
  const c = await campanhaParaTeste(campaignId);
  if (!c.tenant_id) throw Object.assign(new Error("Campanha sem cliente: o teste de entrega usa o rastreio do Microsoft 365 do cliente."), { status: 400 });
  if (!c.subject) throw Object.assign(new Error("Escolha o tema do e-mail antes do teste."), { status: 400 });
  const remetente = enderecoRemetente(c.category);
  if (!remetente) throw Object.assign(new Error("Servidor sem remetente direto configurado."), { status: 400 });
  const gravacao = await podeGravarNaCaixa(c.tenant_id);
  if (!gravacao) {
    const e = await estadoEntrega(c.tenant_id);
    if (!e.configurada) throw Object.assign(new Error("Prepare a entrega no Microsoft 365 do cliente antes do teste."), { status: 409 });
  }
  const emp = await umaLinha(sql`SELECT e.id, e.name, e.email FROM phishing_campaign_targets t JOIN phishing_employees e ON e.id = t.employee_id
    WHERE t.campaign_id = ${campaignId} AND e.id = ${employeeId} LIMIT 1`);
  if (!emp) throw Object.assign(new Error("Escolha um funcionário desta campanha."), { status: 400 });

  let erro: string | null = null;
  const token = crypto.randomUUID(); // não pertence a nenhum alvo: clique no teste não conta
  try {
    if (gravacao) {
      // grava direto na caixa: a resposta da Microsoft já é a prova de entrega
      if (!(await emailFicaNoMicrosoft(c.tenant_id, emp.email))) throw new Error("O e-mail desta pessoa é recebido fora do Microsoft 365 (ex.: Google).");
      const g = await gravarNaCaixa({ tenantId: c.tenant_id, para: emp.email, paraNome: emp.name, deNome: c.sender_name, deEmail: remetente, assunto: c.subject, html: injectTracking(c.html, token, baseRastreio()) });
      if (!g.ok) throw new Error(g.erro);
    } else {
      await sendPhishingEmail({
        to: emp.email, toName: emp.name, fromName: c.sender_name, fromEmail: remetente,
        subject: c.subject, htmlBody: c.html, trackingToken: token, trackingBaseUrl: baseRastreio(),
      });
    }
  } catch (err) {
    erro = (err as Error).message?.slice(0, 300) ?? "falha no envio";
  }
  const st = erro ? "Failed" : gravacao ? "Delivered" : null;
  const r = await umaLinha(sql`INSERT INTO phishing_delivery_tests (campaign_id, employee_id, recipient, sender, send_error, status, checked_at)
    VALUES (${campaignId}, ${emp.id}, ${String(emp.email).toLowerCase()}, ${remetente}, ${erro}, ${st}, ${st ? new Date() : null}) RETURNING *`);
  logger.info({ campaignId, para: emp.email, erro }, "Teste de entrega da simulação enviado");
  return montarTeste(r)!;
}

/** Último teste da campanha. `atualizar` lê o rastreio do Exchange do cliente (≈20 s). */
export async function resultadoTesteEntrega(campaignId: string, atualizar = false): Promise<TesteEntrega | null> {
  await garantirTabela();
  const t = await umaLinha(sql`SELECT * FROM phishing_delivery_tests WHERE campaign_id = ${campaignId} ORDER BY sent_at DESC LIMIT 1`);
  if (!t || !atualizar || t.send_error || (t.status && t.status !== "Pending" && t.status !== "GettingStatus")) return montarTeste(t);
  const c = await campanhaParaTeste(campaignId);
  const tm = await tenantMs(c.tenant_id);
  const r = await runExo<{ messages?: { recipient: string; status: string; received: string }[] | null }>({
    action: "phishsim-trace",
    microsoftTenantId: tm.microsoft_tenant_id,
    extra: { Sender: remetentesRastreio(t.sender), Start: new Date(new Date(t.sent_at).getTime() - 86_400_000).toISOString().slice(0, 10) },
  });
  // só mensagens recebidas depois deste teste (ignora testes anteriores para o mesmo endereço)
  const m = (r?.messages ?? []).find((x) => x.recipient.toLowerCase() === t.recipient && new Date(x.received).getTime() >= new Date(t.sent_at).getTime() - 120_000);
  const row = await umaLinha(sql`UPDATE phishing_delivery_tests SET status = ${m?.status ?? null}, checked_at = now() WHERE id = ${t.id} RETURNING *`);
  return montarTeste(row);
}

/** Conferência automática depois do disparo (10 e 40 min): grava onde cada e-mail caiu. */
function agendarConferencia(campaignId: string) {
  for (const min of [10, 40]) {
    setTimeout(() => {
      conferirEntrega(campaignId)
        .then((r) => {
          const barrados = Object.entries(r.resumo).filter(([k]) => k !== "Caixa de entrada" && k !== "Sem registro no rastreio");
          if (barrados.length) logger.warn({ campaignId, resumo: r.resumo }, "Simulação: há e-mails fora da caixa de entrada");
        })
        .catch((err) => logger.warn({ err, campaignId }, "Conferência automática da entrega falhou"));
    }, min * 60_000).unref();
  }
}

// ─── Tema e disparo ─────────────────────────────────────────────────────────

/** Converte o tema escolhido (embutido "builtin-N" ou próprio) num template do cliente e devolve o id. */
export async function materializarTema(customerId: string, templateId: string): Promise<{ id: string; category: string }> {
  if (templateId.startsWith("builtin-")) {
    const base = BUILTIN_TEMPLATES[Number(templateId.slice(8))];
    if (!base) throw new Error("Tema não encontrado");
    const row = await umaLinha(sql`INSERT INTO phishing_templates (customer_id, name, subject, html_body, category, is_built_in)
      VALUES (${customerId}, ${base.name}, ${base.subject}, ${base.htmlBody}, ${base.category}, false) RETURNING id, category`);
    return { id: row!.id, category: row!.category };
  }
  const row = await umaLinha(sql`SELECT id, category FROM phishing_templates WHERE id = ${templateId} AND customer_id = ${customerId}`);
  if (!row) throw new Error("Tema não encontrado");
  return { id: row.id, category: row.category };
}

const pausa = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Dispara a campanha (ou, com `reenvio`, só para quem ainda não recebeu, com a campanha já ativa).
 * Com o Microsoft 365 do cliente permitindo (Mail.ReadWrite do app do Audit), a mensagem é gravada
 * direto na Caixa de Entrada de cada funcionário — sem porta 25, filtro ou rastreio. Sem essa
 * permissão, cai no envio por SMTP (modo antigo), com as travas de entrega avançada e teste.
 * Falha registrada por funcionário; se nada sair num disparo novo, a campanha volta a rascunho.
 */
export async function dispararCampanha(campaignId: string, opts: { templateId?: string; via?: string; reenvio?: boolean } = {}) {
  const camp = await umaLinha(sql`SELECT id, customer_id, tenant_id, status, sender_name, sender_email, template_id FROM phishing_campaigns WHERE id = ${campaignId}`);
  if (!camp) throw Object.assign(new Error("Campanha não encontrada"), { status: 404 });
  if (opts.reenvio ? camp.status !== "active" : camp.status === "active")
    throw Object.assign(new Error(opts.reenvio ? "Só dá para reenviar numa campanha ativa" : "Campanha já está ativa"), { status: 409 });

  // tema escolhido no disparo (tela antiga) ou na criação; alvos sem tema herdam
  let temaId: string | null = camp.template_id ?? null;
  if (opts.templateId) temaId = (await materializarTema(camp.customer_id, opts.templateId)).id;
  if (temaId) {
    await db.execute(sql`UPDATE phishing_campaigns SET template_id = ${temaId} WHERE id = ${campaignId}`);
    await db.execute(sql`UPDATE phishing_campaign_targets SET template_id = ${temaId} WHERE campaign_id = ${campaignId} AND template_id IS NULL`);
  }

  const alvos = await linhas(sql`
    SELECT t.id, t.tracking_token, t.sent_at, e.name AS nome, e.email,
           tpl.subject, tpl.html_body AS html, tpl.category
    FROM phishing_campaign_targets t
    JOIN phishing_employees e ON e.id = t.employee_id
    LEFT JOIN phishing_templates tpl ON tpl.id = t.template_id
    WHERE t.campaign_id = ${campaignId}`);
  if (alvos.length === 0) throw Object.assign(new Error("A campanha não tem alvos"), { status: 400 });
  if (alvos.some((a) => !a.subject)) throw Object.assign(new Error("Escolha o tema do e-mail antes de disparar"), { status: 400 });
  const pendentes = alvos.filter((a) => !a.sent_at);
  if (opts.reenvio && pendentes.length === 0) throw Object.assign(new Error("Todos já receberam"), { status: 409 });

  const categoria = alvos[0]!.category as string;
  const gravacao = camp.tenant_id ? await podeGravarNaCaixa(camp.tenant_id) : false;
  let remetente = enderecoRemetente(categoria) ?? (camp.sender_email as string);
  let smtpCreds: { host: string; port: number; user: string; pass: string } | undefined;

  if (!opts.reenvio && camp.tenant_id) {
    // prova de entrega: o teste precisa ter chegado na caixa de entrada (últimas 24 h)
    const teste = await resultadoTesteEntrega(campaignId);
    if (!teste?.aprovado) throw Object.assign(new Error(teste
      ? `O teste de entrega não foi aprovado (${teste.rotulo}). Repita o teste antes de disparar.`
      : "Faça o teste de entrega antes de disparar: 1 e-mail para uma caixa do cliente."), { status: 409 });
  }
  if (!gravacao) {
    if (camp.tenant_id && remetenteDireto()) {
      const e = await estadoEntrega(camp.tenant_id);
      if (!e.configurada) throw Object.assign(new Error("Prepare a entrega no Microsoft 365 do cliente antes de disparar (botão \"Preparar entrega\")."), { status: 409 });
    }
    if (!remetenteDireto()) {
      remetente = camp.sender_email as string;
      if (!remetente) throw Object.assign(new Error("Campanha sem remetente configurado"), { status: 400 });
      const smtp = await umaLinha(sql`SELECT smtp_host, smtp_port, smtp_user, encrypted_smtp_pass FROM phishing_smtp_configs
        WHERE customer_id = ${camp.customer_id} AND email = ${remetente} AND status = 'verified' LIMIT 1`);
      smtpCreds = smtp ? { host: smtp.smtp_host, port: smtp.smtp_port, user: smtp.smtp_user, pass: decryptSecret(smtp.encrypted_smtp_pass) } : undefined;
    }
  }

  if (!opts.reenvio) {
    // Ativação atômica: só um disparo vence a corrida. Se outro (tela x CISO, ou
    // dois cliques) já ativou entre a checagem do topo e aqui, este para sem reenviar.
    const ativou = await umaLinha(sql`UPDATE phishing_campaigns
      SET status = 'active', started_at = now(), updated_at = now(), sender_email = ${remetente}
      WHERE id = ${campaignId} AND status <> 'active' RETURNING id`);
    if (!ativou) throw Object.assign(new Error("Campanha já está ativa"), { status: 409 });
  }
  const base = baseRastreio();
  const noMicrosoft = new Map<string, boolean>();

  void (async () => {
    let enviados = alvos.length - pendentes.length;
    for (const a of pendentes) {
      // Reserva o alvo antes de enviar (idempotência): reenvio duplo ou disparo
      // simultâneo (tela x CISO) pulam quem já está reservado ou enviado. A
      // reserva expira em 15 min para retomar após um reinício no meio do laço.
      const reservado = await umaLinha(sql`UPDATE phishing_campaign_targets SET claimed_at = now()
        WHERE id = ${a.id} AND sent_at IS NULL
          AND (claimed_at IS NULL OR claimed_at < now() - interval '15 minutes') RETURNING id`);
      if (!reservado) continue;
      try {
        if (gravacao) {
          const dom = String(a.email).split("@")[1]!.toLowerCase();
          if (!noMicrosoft.has(dom)) noMicrosoft.set(dom, await emailFicaNoMicrosoft(camp.tenant_id, a.email));
          if (!noMicrosoft.get(dom)) throw new Error("O e-mail desta pessoa é recebido fora do Microsoft 365 (ex.: Google): não dá para gravar na caixa.");
          const g = await gravarNaCaixa({
            tenantId: camp.tenant_id, para: a.email, paraNome: a.nome, deNome: camp.sender_name, deEmail: remetente,
            assunto: a.subject, html: injectTracking(a.html, a.tracking_token, base),
          });
          if (!g.ok) throw new Error(g.erro);
        } else {
          await sendPhishingEmail({
            to: a.email, toName: a.nome, fromName: camp.sender_name, fromEmail: remetente,
            subject: a.subject, htmlBody: a.html, trackingToken: a.tracking_token, trackingBaseUrl: base, smtpCreds,
          });
        }
        enviados++;
        await db.execute(sql`UPDATE phishing_campaign_targets SET sent_at = now(), send_error = NULL,
          delivery_status = ${gravacao ? "Delivered" : null}, delivery_checked_at = ${gravacao ? new Date() : null} WHERE id = ${a.id}`);
        await db.execute(sql`INSERT INTO phishing_events (target_id, event_type, metadata)
          VALUES (${a.id}, 'sent', ${JSON.stringify({ captureStyle: a.category ?? "generic", via: opts.via ?? "audit", modo: gravacao ? "gravacao" : "smtp" })}::jsonb)`);
      } catch (err) {
        const msg = (err as Error).message?.slice(0, 300) ?? "falha no envio";
        // Libera a reserva (claimed_at = NULL) para o "Reenviar" tentar de novo.
        await db.execute(sql`UPDATE phishing_campaign_targets SET send_error = ${msg}, claimed_at = NULL WHERE id = ${a.id}`);
        logger.error({ err, targetId: a.id }, "Falha ao entregar e-mail de simulação");
      }
      await pausa(gravacao ? 300 : 1000);
    }
    if (enviados === 0 && !opts.reenvio) {
      await db.execute(sql`UPDATE phishing_campaigns SET status = 'draft', started_at = NULL, updated_at = now() WHERE id = ${campaignId}`);
      logger.error({ campaignId }, "Nenhum e-mail da campanha saiu: voltou para rascunho");
    } else if (camp.tenant_id && !gravacao && remetenteDireto()) {
      agendarConferencia(campaignId);
    }
  })().catch((err) => logger.error({ err, campaignId }, "Disparo da campanha falhou"));

  return { status: "dispatching", alvos: pendentes.length, remetente, modo: gravacao ? "gravacao" : "smtp" };
}

/** Funcionários ativos do Microsoft 365 do cliente → módulo de phishing (só acrescenta). */
export async function sincronizarFuncionarios(customerId: string, tenantId: string, accessToken: string) {
  type GraphUser = { displayName?: string; mail?: string; userPrincipalName?: string; department?: string };
  const users: GraphUser[] = [];
  // Só membros da própria empresa: userType eq 'Member' exclui convidados/externos
  // (B2B). Antes, um convidado com o campo mail preenchido entrava como alvo —
  // phishing simulado para fora da empresa, sem autorização (Fase 1, A2).
  let next: string | null = "https://graph.microsoft.com/v1.0/users?$select=displayName,mail,userPrincipalName,department,accountEnabled,userType&$top=999&$filter=accountEnabled eq true and userType eq 'Member'";
  while (next) {
    const r = await fetch(next, { headers: { Authorization: `Bearer ${accessToken}` } });
    if (!r.ok) throw new Error("Falha ao buscar usuários no Microsoft Graph.");
    const page = (await r.json()) as { value?: GraphUser[]; "@odata.nextLink"?: string };
    users.push(...(page.value ?? []));
    next = page["@odata.nextLink"] ?? null;
  }
  const candidatos = users
    .map((u) => {
      const email = u.mail?.trim().toLowerCase() || (u.userPrincipalName && !u.userPrincipalName.includes("#EXT#") ? u.userPrincipalName.trim().toLowerCase() : null);
      return email && u.displayName ? { name: u.displayName.trim(), email, department: u.department?.trim() || null } : null;
    })
    .filter((u): u is { name: string; email: string; department: string | null } => u !== null);
  const existentes = new Set((await linhas(sql`SELECT lower(email) AS email FROM phishing_employees WHERE customer_id = ${customerId}`)).map((r) => r.email));
  const novos = candidatos.filter((c) => !existentes.has(c.email));
  for (const n of novos) {
    await db.execute(sql`INSERT INTO phishing_employees (customer_id, tenant_id, name, email, department) VALUES (${customerId}, ${tenantId}, ${n.name}, ${n.email}, ${n.department})`);
  }
  return { inserted: novos.length, skipped: candidatos.length - novos.length, total: candidatos.length };
}
