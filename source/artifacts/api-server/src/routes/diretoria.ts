// Leitura para a Diretoria Virtual do Helpdesk (CISO). Somente GET, protegida por token de serviço
// (DIRETORIA_API_TOKEN no .env do Audit e do Helpdesk). Não altera nada no banco.
import crypto from "node:crypto";
import { Router, type IRouter, type Request, type Response, type NextFunction } from "express";
import { sql } from "drizzle-orm";
import { db } from "@workspace/db";
import { BUILTIN_TEMPLATES, recordEvent } from "./phishing";
import { enderecoRemetente, nomeRemetente } from "../lib/phishingMailer";
import { configurarEntrega, dispararCampanha, estadoEntrega } from "../lib/phishingDelivery";
import { registrarDisparo } from "../lib/phishingAudit";
import { logger } from "../lib/logger";

const router: IRouter = Router();

function exigirToken(req: Request, res: Response, next: NextFunction): void {
  const esperado = process.env.DIRETORIA_API_TOKEN ?? "";
  const recebido = (req.headers.authorization ?? "").replace(/^Bearer\s+/i, "");
  const ok =
    esperado.length >= 32 &&
    recebido.length === esperado.length &&
    crypto.timingSafeEqual(Buffer.from(recebido), Buffer.from(esperado));
  if (!ok) {
    res.status(401).json({ error: "Não autorizado" });
    return;
  }
  next();
}

const linhas = async (q: ReturnType<typeof sql>) => (await db.execute(q)).rows as Record<string, any>[];

// GET /api/diretoria/ciso — postura, alertas e phishing por tenant, mais os envios de senha recentes.
router.get("/diretoria/ciso", exigirToken, async (_req, res): Promise<void> => {
  const [tenants, achados, alertas, campanhas, pessoas, senhas] = await Promise.all([
    linhas(sql`SELECT id, display_name, primary_domain, status, last_scan_at FROM microsoft_tenants ORDER BY display_name`),
    // Achados em aberto da última varredura concluída de cada tenant
    linhas(sql`
      SELECT s.tenant_id, f.severity, COUNT(*)::int AS n
      FROM findings f JOIN scans s ON s.id = f.scan_id
      WHERE f.status = 'open' AND s.id IN (
        SELECT id FROM (SELECT id, ROW_NUMBER() OVER (PARTITION BY tenant_id ORDER BY started_at DESC) rn
                        FROM scans WHERE status = 'completed') r WHERE rn = 1)
      GROUP BY s.tenant_id, f.severity`),
    // Alertas dos últimos 30 dias ainda não descartados
    linhas(sql`
      SELECT microsoft_tenant_id AS tenant_id, severity, COUNT(*)::int AS n
      FROM alerts WHERE occurred_at >= now() - interval '30 days' AND status IN ('new', 'monitoring', 'confirmed')
      GROUP BY microsoft_tenant_id, severity`),
    // Campanhas com contagens por destinatário (cada pessoa conta uma vez por tipo de evento)
    linhas(sql`
      SELECT c.id, c.tenant_id, c.name, c.status, c.started_at, c.completed_at,
        COUNT(DISTINCT t.id)::int AS alvos,
        COUNT(DISTINCT t.id) FILTER (WHERE t.sent_at IS NOT NULL)::int AS enviados,
        COUNT(DISTINCT e.target_id) FILTER (WHERE e.event_type = 'clicked' AND e.human_verified)::int AS clicaram,
        COUNT(DISTINCT e.target_id) FILTER (WHERE e.event_type = 'submitted' AND e.human_verified)::int AS enviaram_senha,
        COUNT(DISTINCT e.target_id) FILTER (WHERE e.event_type = 'reported')::int AS reportaram,
        ARRAY_REMOVE(ARRAY_AGG(DISTINCT e.metadata->>'captureStyle') FILTER (WHERE e.event_type = 'sent'), NULL) AS categorias
      FROM phishing_campaigns c
      LEFT JOIN phishing_campaign_targets t ON t.campaign_id = c.id
      LEFT JOIN phishing_events e ON e.target_id = t.id
      GROUP BY c.id ORDER BY c.started_at NULLS LAST`),
    // Histórico por pessoa: em quantas campanhas caiu, reportou e quantos treinamentos concluiu
    linhas(sql`
      SELECT p.id, p.tenant_id, p.name, p.email, p.department,
        COUNT(DISTINCT t.campaign_id) FILTER (WHERE t.sent_at IS NOT NULL)::int AS campanhas,
        COUNT(DISTINCT t.campaign_id) FILTER (WHERE e.event_type = 'clicked' AND e.human_verified)::int AS clicou,
        COUNT(DISTINCT t.campaign_id) FILTER (WHERE e.event_type = 'submitted' AND e.human_verified)::int AS enviou_senha,
        COUNT(DISTINCT t.campaign_id) FILTER (WHERE e.event_type = 'reported')::int AS reportou,
        (SELECT COUNT(*)::int FROM awareness_completions ac WHERE ac.employee_id = p.id) AS treinamentos
      FROM phishing_employees p
      LEFT JOIN phishing_campaign_targets t ON t.employee_id = p.id
      LEFT JOIN phishing_events e ON e.target_id = t.id
      GROUP BY p.id ORDER BY p.name`),
    // Envios de senha confirmados como humanos nos últimos 30 dias (base dos chamados internos)
    linhas(sql`
      SELECT e.id AS evento_id, e.occurred_at, c.tenant_id, c.name AS campanha,
             p.name AS funcionario, p.email, p.department
      FROM phishing_events e
      JOIN phishing_campaign_targets t ON t.id = e.target_id
      JOIN phishing_campaigns c ON c.id = t.campaign_id
      JOIN phishing_employees p ON p.id = t.employee_id
      WHERE e.event_type = 'submitted' AND e.human_verified AND e.occurred_at >= now() - interval '30 days'
      ORDER BY e.occurred_at`),
  ]);

  const porTenant = (rows: Record<string, any>[]) => {
    const m: Record<string, Record<string, number>> = {};
    for (const r of rows) (m[r.tenant_id] ??= {})[r.severity] = r.n;
    return m;
  };
  const achadosT = porTenant(achados);
  const alertasT = porTenant(alertas);

  res.json({
    geradoEm: new Date().toISOString(),
    tenants: tenants.map((t) => ({
      id: t.id,
      nome: t.display_name,
      dominio: t.primary_domain,
      status: t.status,
      ultimaVarredura: t.last_scan_at,
      achados: achadosT[t.id] ?? {},
      alertas30d: alertasT[t.id] ?? {},
    })),
    campanhas: campanhas.map((c) => ({
      id: c.id, tenantId: c.tenant_id, nome: c.name, status: c.status, inicio: c.started_at, fim: c.completed_at,
      alvos: c.alvos, enviados: c.enviados, clicaram: c.clicaram, enviaramSenha: c.enviaram_senha,
      reportaram: c.reportaram, categorias: c.categorias ?? [],
    })),
    pessoas: pessoas.map((p) => ({
      id: p.id, tenantId: p.tenant_id, nome: p.name, email: p.email, departamento: p.department,
      campanhas: p.campanhas, clicou: p.clicou, enviouSenha: p.enviou_senha, reportou: p.reportou, treinamentos: p.treinamentos,
    })),
    enviosSenha: senhas.map((s) => ({
      eventoId: s.evento_id, ocorridoEm: s.occurred_at, tenantId: s.tenant_id, campanha: s.campanha,
      funcionario: s.funcionario, email: s.email, departamento: s.department,
    })),
  });
});

// GET /api/diretoria/cdo — dados e LGPD por tenant: higiene de contas (última fotografia de postura)
// e catálogo SharePoint. Uso e compartilhamentos só entram quando o catálogo os tiver coletado.
router.get("/diretoria/cdo", exigirToken, async (_req, res): Promise<void> => {
  const [higiene, sites, compartilhamentos] = await Promise.all([
    linhas(sql`
      SELECT DISTINCT ON (microsoft_tenant_id) microsoft_tenant_id AS tenant_id, evaluated_at, controls
      FROM posture_snapshots WHERE area = 'higiene' ORDER BY microsoft_tenant_id, evaluated_at DESC`),
    linhas(sql`
      SELECT microsoft_tenant_id AS tenant_id, COUNT(*)::int AS total,
        COUNT(*) FILTER (WHERE is_personal)::int AS pessoais,
        COUNT(*) FILTER (WHERE last_activity_at IS NOT NULL)::int AS com_uso,
        COUNT(*) FILTER (WHERE last_activity_at < now() - interval '180 days')::int AS inativos_180d
      FROM sp_sites GROUP BY microsoft_tenant_id`),
    linhas(sql`SELECT COUNT(*)::int AS n FROM sp_shares`),
  ]);
  const porTenant = <T,>(rows: Record<string, any>[], f: (r: Record<string, any>) => T) => Object.fromEntries(rows.map((r) => [r.tenant_id, f(r)]));
  res.json({
    geradoEm: new Date().toISOString(),
    compartilhamentosColetados: compartilhamentos[0]?.n ?? 0,
    higiene: porTenant(higiene, (r) => ({
      avaliadoEm: r.evaluated_at,
      controles: (Array.isArray(r.controls) ? r.controls : []).map((c: any) => ({ chave: c.key, titulo: c.title, status: c.status, atual: c.current })),
    })),
    sites: porTenant(sites, (r) => ({ total: r.total, pessoais: r.pessoais, comUso: r.com_uso, inativos180d: r.inativos_180d })),
  });
});

// ─── Escrita (o CISO do Helpdesk aciona o Audit) ────────────────────────────
// Só o serviço da Diretoria, via token. Monta rascunho, dispara e fecha campanhas.
// Nunca grava senha digitada (classe D no Helpdesk) e nunca altera o tenant do cliente.

const CAT_NOME: Record<string, string> = { m365: "Microsoft 365", hr: "RH", financial: "Financeiro", it: "TI", generic: "Geral" };
const umLinha = async (q: ReturnType<typeof sql>) => ((await db.execute(q)).rows as Record<string, any>[])[0] ?? null;

// POST /api/diretoria/campanha — monta uma campanha de phishing EM RASCUNHO (não dispara).
// body: { tenantId, categoria?, nome?, template?: { name, subject, htmlBody, category } }
router.post("/diretoria/campanha", exigirToken, async (req, res): Promise<void> => {
  const b = (req.body ?? {}) as Record<string, any>;
  const tenantId = String(b.tenantId ?? "").trim();
  if (!tenantId) { res.status(400).json({ error: "tenantId é obrigatório" }); return; }

  const tenant = await umLinha(sql`SELECT id, customer_id, display_name FROM microsoft_tenants WHERE id = ${tenantId} LIMIT 1`);
  if (!tenant) { res.status(404).json({ error: "tenant não encontrado" }); return; }
  const customerId = tenant.customer_id as string;

  const alvos = await umLinha(sql`SELECT COUNT(*)::int AS n FROM phishing_employees WHERE tenant_id = ${tenantId} AND customer_id = ${customerId}`);
  if (!alvos || alvos.n === 0) { res.status(400).json({ error: "tenant sem funcionários no módulo de phishing" }); return; }

  const categoria = String(b.categoria ?? b.template?.category ?? "m365");
  const temTpl = b.template && b.template.subject && b.template.htmlBody;
  const tpl = temTpl
    ? { name: String(b.template.name ?? `CISO ${categoria}`), subject: String(b.template.subject), htmlBody: String(b.template.htmlBody), category: String(b.template.category ?? categoria), geradoIA: true }
    : (() => { const base = BUILTIN_TEMPLATES.find((t) => t.category === categoria) ?? BUILTIN_TEMPLATES[0]; return { name: `${base.name} (rascunho CISO)`, subject: base.subject, htmlBody: base.htmlBody, category: base.category, geradoIA: false }; })();

  const tplRow = await umLinha(sql`INSERT INTO phishing_templates (customer_id, name, subject, html_body, category, is_built_in)
    VALUES (${customerId}, ${tpl.name}, ${tpl.subject}, ${tpl.htmlBody}, ${tpl.category}, false) RETURNING id`);
  const templateId = tplRow!.id as string;

  // remetente: o do servidor (direto, por tema); sem ele, o primeiro SMTP verificado (modo antigo)
  const direto = enderecoRemetente(tpl.category);
  const smtp = direto ? null : await umLinha(sql`SELECT email, display_name FROM phishing_smtp_configs WHERE customer_id = ${customerId} AND status = 'verified' ORDER BY created_at LIMIT 1`);
  const senderEmail = direto ?? (smtp?.email as string) ?? "";
  const senderName = direto ? nomeRemetente(tpl.category) : ((smtp?.display_name as string) ?? "Suporte TI");
  const nome = String(b.nome ?? `Phishing ${CAT_NOME[categoria] ?? categoria} — ${tenant.display_name}`);
  const nota = `Rascunho gerado pela Diretoria Virtual (CISO) em ${new Date().toISOString().slice(0, 10)} para ${tenant.display_name}. Aguardando liberação do responsável antes do disparo.`;

  const camp = await umLinha(sql`INSERT INTO phishing_campaigns (customer_id, tenant_id, name, description, status, sender_name, sender_email, authorization_note, template_id)
    VALUES (${customerId}, ${tenantId}, ${nome}, ${`cat=${categoria};ia=${tpl.geradoIA}`}, 'draft', ${senderName}, ${senderEmail}, ${nota}, ${templateId}) RETURNING id`);
  const campanhaId = camp!.id as string;

  await db.execute(sql`INSERT INTO phishing_campaign_targets (campaign_id, employee_id, template_id)
    SELECT ${campanhaId}, id, ${templateId} FROM phishing_employees WHERE tenant_id = ${tenantId} AND customer_id = ${customerId}`);

  // deixa a entrega no Microsoft 365 do cliente pronta até a liberação (em segundo plano)
  if (direto) {
    void estadoEntrega(tenantId, true)
      .then((e) => (e.configurada || e.needsSetup ? e : configurarEntrega(tenantId)))
      .catch((err) => logger.warn({ err, tenantId }, "CISO: preparar entrega falhou"));
  }

  res.status(201).json({ campanhaId, templateId, categoria, alvos: alvos.n, senderEmail, senderName, geradoIA: tpl.geradoIA, remetenteConfigurado: Boolean(senderEmail) });
});

// POST /api/diretoria/campanha/:id/disparar — dispara pela mesma rotina da tela (lib/phishingDelivery.ts).
// Se a entrega no Microsoft 365 do cliente ainda não estiver pronta, prepara antes.
router.post("/diretoria/campanha/:id/disparar", exigirToken, async (req, res): Promise<void> => {
  const id = String(req.params.id);
  const camp = await umLinha(sql`SELECT id, tenant_id, status FROM phishing_campaigns WHERE id = ${id} LIMIT 1`);
  if (!camp) { res.status(404).json({ error: "campanha não encontrada" }); return; }
  if (camp.status !== "draft") { res.status(409).json({ error: `campanha não está em rascunho (status ${camp.status})` }); return; }
  try {
    if (camp.tenant_id && enderecoRemetente("m365")) {
      const e = await estadoEntrega(camp.tenant_id, true);
      if (!e.configurada) await configurarEntrega(camp.tenant_id);
    }
    const r = await dispararCampanha(id, { via: "ciso" });
    await registrarDisparo({ campaignId: id, tenantId: camp.tenant_id, actorSource: "ciso-service", actorRole: "service", action: "dispatch", detail: { alvos: r.alvos, modo: r.modo } });
    res.json({ status: r.status, alvos: r.alvos });
  } catch (err) {
    const e = err as Error & { status?: number };
    res.status(e.status ?? 502).json({ error: e.message });
  }
});

// POST /api/diretoria/phishing/reportado — o Helpdesk recebeu um e-mail da simulação encaminhado
// para o TI (o link de rastreio vem no corpo). Registra "reportou" para aquele funcionário.
// body: { token, de? } → { ok, funcionario, campanha } ou 404 quando o token não é de nenhuma campanha.
router.post("/diretoria/phishing/reportado", exigirToken, async (req, res): Promise<void> => {
  const token = String((req.body ?? {}).token ?? "").trim().toLowerCase();
  if (!/^[0-9a-f-]{36}$/.test(token)) { res.status(400).json({ error: "token inválido" }); return; }
  const alvo = await umLinha(sql`SELECT e.name AS funcionario, lower(e.email) AS email, c.name AS campanha
    FROM phishing_campaign_targets t JOIN phishing_employees e ON e.id = t.employee_id JOIN phishing_campaigns c ON c.id = t.campaign_id
    WHERE t.tracking_token = ${token} LIMIT 1`);
  if (!alvo) { res.status(404).json({ error: "token não pertence a nenhuma campanha" }); return; }
  await recordEvent(token, "reported", { via: "encaminhado-ao-ti", de: String((req.body ?? {}).de ?? "").slice(0, 200) }, true);
  res.json({ ok: true, funcionario: alvo.funcionario, email: alvo.email, campanha: alvo.campanha });
});

// POST /api/diretoria/campanha/:id/concluir — fecha a campanha e devolve o resumo para o relatório.
router.post("/diretoria/campanha/:id/concluir", exigirToken, async (req, res): Promise<void> => {
  const id = String(req.params.id);
  const camp = await umLinha(sql`SELECT id FROM phishing_campaigns WHERE id = ${id} LIMIT 1`);
  if (!camp) { res.status(404).json({ error: "campanha não encontrada" }); return; }
  await db.execute(sql`UPDATE phishing_campaigns SET status = 'completed', completed_at = now(), updated_at = now() WHERE id = ${id} AND status <> 'completed'`);
  const m = await umLinha(sql`
    SELECT COUNT(DISTINCT t.id)::int AS alvos,
      COUNT(DISTINCT t.id) FILTER (WHERE t.sent_at IS NOT NULL)::int AS enviados,
      COUNT(DISTINCT e.target_id) FILTER (WHERE e.event_type='opened' AND e.human_verified)::int AS abriram,
      COUNT(DISTINCT e.target_id) FILTER (WHERE e.event_type='clicked' AND e.human_verified)::int AS clicaram,
      COUNT(DISTINCT e.target_id) FILTER (WHERE e.event_type='submitted' AND e.human_verified)::int AS enviaram_senha,
      COUNT(DISTINCT e.target_id) FILTER (WHERE e.event_type='reported')::int AS reportaram
    FROM phishing_campaign_targets t LEFT JOIN phishing_events e ON e.target_id = t.id
    WHERE t.campaign_id = ${id}`);
  res.json({ campanhaId: id, metricas: m });
});

export default router;
