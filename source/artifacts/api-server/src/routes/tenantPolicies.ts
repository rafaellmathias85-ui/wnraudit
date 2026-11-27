import { Router, type IRouter } from "express";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { db, microsoftTenantsTable } from "@workspace/db";
import { requireAuth } from "../middlewares/requireAuth";
import { requireFullAccess, canManagePolicies } from "../middlewares/requireFullAccess";
import { graphGetAllPages, GraphApiError } from "../lib/graphClient";
import { managementGraphWrite, managementAppConfigured, ManagementGraphError, getManagementTokenRoles } from "../lib/managementGraphClient";
import { buildManagementAdminConsentUrl } from "../lib/oauth";
import { getTenantCapabilities } from "../lib/posture/capabilities";
import { applyWinnerBaseline } from "../lib/winnerBaseline";
import { runExo, exoConnectorConfigured, ExoConnectorError, type ExoVertical } from "../lib/exoConnector";
import { provisionExchangeApp, ExchangeProvisionError } from "../lib/exchangeAppProvisioner";
import { normalizarInventario, quemPrendeOSite, urlDoSite } from "../lib/holdsAnalise";
import { situacaoPhl } from "../lib/holdsGraph";
import { logger } from "../lib/logger";

// Tenant de referência do baseline (Iepé): já tem as políticas nativas equivalentes,
// então "aplicar em todos" o pula para não criar duplicatas [WNR] ao lado das dele.
const BASELINE_SOURCE_TENANT = "04a879d0-8a03-4dbd-bb3b-085cf366880e";

const router: IRouter = Router();

// Mensagem única quando uma ação de escrita é tentada sem o app de gestão
// provisionado. É o mesmo gate do conditionalAccess.ts: nada de botão que
// finge aplicar — a escrita só liga quando o WNR Audit – Management existir.
const WRITE_APP_MISSING =
  "App de escrita (WNR Audit – Management) ainda não configurado. Crie o App Registration com as permissões " +
  "Policy.ReadWrite.ConditionalAccess (+ Application.ReadWrite.All) e reconsinta o tenant antes de ativar, criar ou excluir políticas.";

/** Resolve o tenant do cliente logado e devolve o microsoftTenantId, ou null (já responde 404). */
async function resolveTenant(req: any, res: any): Promise<string | null> {
  const customer = req.customer!;
  const tenantId = (req.query.tenantId as string | undefined) ?? (req.body?.tenantId as string | undefined);
  if (!tenantId) { res.status(400).json({ error: "tenantId é obrigatório" }); return null; }
  const [tenant] = await db
    .select({ id: microsoftTenantsTable.id, microsoftTenantId: microsoftTenantsTable.microsoftTenantId })
    .from(microsoftTenantsTable)
    .where(and(eq(microsoftTenantsTable.id, tenantId), eq(microsoftTenantsTable.customerId, customer.id)))
    .limit(1);
  if (!tenant) { res.status(404).json({ error: "Tenant não encontrado" }); return null; }
  (req as { _tenant?: unknown })._tenant = tenant;
  return tenant.microsoftTenantId;
}

function tenantFromReq(req: any): { id: string; microsoftTenantId: string } {
  return req._tenant;
}

// ─── Tipos crus do Graph ─────────────────────────────────────────────────────
interface CaPolicyRaw {
  id: string;
  displayName: string;
  state: "enabled" | "disabled" | "enabledForReportingButNotEnforced";
  createdDateTime?: string;
  modifiedDateTime?: string;
}
interface NamedLocationRaw {
  id: string;
  displayName: string;
  "@odata.type"?: string;
  createdDateTime?: string;
  modifiedDateTime?: string;
}

// ─── Templates de criação (Conditional Access) ──────────────────────────────
// Nascem em report-only (enabledForReportingButNotEnforced) de propósito: aplicar
// um template NUNCA pode trancar ninguém pra fora; o admin promove pra ativo depois.
const ADMIN_ROLE_TEMPLATE_IDS = [
  "62e90394-69f5-4237-9190-012177145e10", // Global Administrator
  "e8611ab8-c189-46e8-94e1-60213ab1f814", // Privileged Role Administrator
  "194ae4cb-b126-40b2-bd5b-6091b380977d", // Security Administrator
  "29232cdf-9323-42fd-ade2-1d097af3e4de", // Exchange Administrator
  "f28a1f50-f6e7-4571-818b-6a12f2af6b6c", // SharePoint Administrator
  "b1be1c3e-b65d-4f19-8427-f6fa0d97feb9", // Conditional Access Administrator
  "fe930be7-5e62-47db-91af-98c3a49a38b1", // User Administrator
  "729827e3-9c14-49f7-bb1b-9608f156bbb8", // Helpdesk Administrator
];

type CaTemplate = { key: string; label: string; description: string; body: Record<string, unknown> };

const CA_TEMPLATES: CaTemplate[] = [
  {
    key: "block-legacy-auth",
    label: "Bloquear autenticação legada",
    description: "Bloqueia protocolos antigos (POP, IMAP, SMTP, ActiveSync) que não suportam MFA — porta de entrada comum de ataques.",
    body: {
      displayName: "[WNR] Bloquear autenticação legada",
      state: "enabledForReportingButNotEnforced",
      conditions: {
        clientAppTypes: ["exchangeActiveSync", "other"],
        applications: { includeApplications: ["All"] },
        users: { includeUsers: ["All"] },
      },
      grantControls: { operator: "OR", builtInControls: ["block"] },
    },
  },
  {
    key: "require-mfa-admins",
    label: "Exigir MFA para administradores",
    description: "Exige MFA de quem tem papéis administrativos no Entra (Global, Segurança, Exchange, SharePoint e afins).",
    body: {
      displayName: "[WNR] Exigir MFA para administradores",
      state: "enabledForReportingButNotEnforced",
      conditions: {
        applications: { includeApplications: ["All"] },
        users: { includeRoles: ADMIN_ROLE_TEMPLATE_IDS },
      },
      grantControls: { operator: "OR", builtInControls: ["mfa"] },
    },
  },
];

// ─── GET /tenant-policies?tenantId= — políticas reais do tenant (leitura) ────
router.get("/tenant-policies", requireAuth, async (req, res): Promise<void> => {
  const microsoftTenantId = await resolveTenant(req, res);
  if (!microsoftTenantId) return;
  const { id: dbTenantId } = tenantFromReq(req);

  const capabilities = await getTenantCapabilities(dbTenantId);
  const writeAppConfigured = managementAppConfigured();

  // Conditional Access exige Entra ID P1. Sem P1 não há o que listar aqui.
  const caGroup: {
    type: string; label: string; licensed: boolean; permissionMissing: boolean;
    canCreate: boolean; items: Array<{ id: string; displayName: string; state: string; modifiedDateTime?: string }>;
  } = { type: "conditionalAccess", label: "Acesso Condicional", licensed: capabilities.hasP1, permissionMissing: false, canCreate: true, items: [] };

  const namedGroup: {
    type: string; label: string; licensed: boolean; permissionMissing: boolean;
    canCreate: boolean; items: Array<{ id: string; displayName: string; kind: string; modifiedDateTime?: string }>;
  } = { type: "namedLocation", label: "Localizações nomeadas", licensed: capabilities.hasP1, permissionMissing: false, canCreate: false, items: [] };

  if (capabilities.hasP1) {
    try {
      const policies = await graphGetAllPages<CaPolicyRaw>(microsoftTenantId, "/identity/conditionalAccess/policies", { maxPages: 5 });
      caGroup.items = policies.map((p) => ({ id: p.id, displayName: p.displayName, state: p.state, modifiedDateTime: p.modifiedDateTime }));
    } catch (err) {
      if (err instanceof GraphApiError && (err.status === 401 || err.status === 403)) caGroup.permissionMissing = true;
      else { logger.error({ err }, "Falha ao listar Conditional Access"); res.status(502).json({ error: "Falha ao consultar o Graph (Acesso Condicional)" }); return; }
    }
    try {
      const locations = await graphGetAllPages<NamedLocationRaw>(microsoftTenantId, "/identity/conditionalAccess/namedLocations", { maxPages: 5 });
      namedGroup.items = locations.map((l) => ({
        id: l.id,
        displayName: l.displayName,
        kind: l["@odata.type"]?.includes("country") ? "Países/regiões" : "Faixas de IP",
        modifiedDateTime: l.modifiedDateTime,
      }));
    } catch (err) {
      if (err instanceof GraphApiError && (err.status === 401 || err.status === 403)) namedGroup.permissionMissing = true;
      else logger.error({ err }, "Falha ao listar localizações nomeadas"); // best-effort
    }
  }

  res.json({
    writeAppConfigured,
    exoConfigured: exoConnectorConfigured(),
    // O ator pode alterar? (lista nominal Rafael/Maurício). A tela esconde a escrita se false.
    canWrite: canManagePolicies(req),
    // Sessão anterior à atualização (sem e-mail): a tela pede pra re-entrar pelo Helpdesk.
    staleSession: !req.actorEmail,
    groups: [caGroup, namedGroup],
    caTemplates: CA_TEMPLATES.map((t) => ({ key: t.key, label: t.label, description: t.description })),
  });
});

// ─── Anti-spam (Exchange Online — Fase 2 / conector PowerShell) ──────────────
// Carregado sob demanda (conectar no EXO leva ~10s), por isso é um endpoint
// separado do GET principal. needsSetup=true → falta consent/papel neste tenant.
function handleExoError(err: unknown, res: any): void {
  if (err instanceof ExoConnectorError) {
    res.status(err.needsSetup ? 501 : 502).json({ error: err.message, needsSetup: err.needsSetup });
    return;
  }
  logger.error({ err }, "Falha no conector Exchange");
  res.status(502).json({ error: "Falha ao falar com o Exchange Online do tenant" });
}

const ExoToggle = z.object({ tenantId: z.string().uuid(), enable: z.boolean() });
const ExoCreate = z.object({ tenantId: z.string().uuid(), name: z.string().min(1).max(64).regex(/^[\w .\-]+$/, "Use apenas letras, números, espaço, ponto, hífen e sublinhado") });

// Registra as 4 rotas REST de uma vertical do conector (list/toggle/create/delete)
// sob /tenant-policies/<key>. create/remove são opcionais por vertical.
function registerExoVertical(key: ExoVertical, opts: { create?: boolean; remove?: boolean } = {}): void {
  // GET list — carrega sob demanda (conectar no EXO/Purview leva ~10-30s).
  router.get(`/tenant-policies/${key}`, requireAuth, async (req, res): Promise<void> => {
    const microsoftTenantId = await resolveTenant(req, res);
    if (!microsoftTenantId) return;
    if (!exoConnectorConfigured()) {
      res.status(501).json({ error: "Conector Exchange não configurado neste servidor.", needsSetup: true });
      return;
    }
    try {
      const result = await runExo<{ policies: unknown[] }>({ action: `list-${key}`, microsoftTenantId });
      res.json({ policies: result?.policies ?? [] });
    } catch (err) { handleExoError(err, res); }
  });

  // PATCH :name — ativa/desativa
  router.patch(`/tenant-policies/${key}/:name`, requireAuth, requireFullAccess, async (req, res): Promise<void> => {
    const parsed = ExoToggle.safeParse(req.body);
    if (!parsed.success) { res.status(400).json({ error: parsed.error.message }); return; }
    const microsoftTenantId = await resolveTenant(req, res);
    if (!microsoftTenantId) return;
    try {
      const r = await runExo<{ ok: boolean; enabled: boolean }>({ action: `toggle-${key}`, microsoftTenantId, name: req.params.name as string, enable: parsed.data.enable });
      logger.info({ key, name: req.params.name, enable: parsed.data.enable }, "Política de tenant (conector) alternada");
      res.json(r);
    } catch (err) { handleExoError(err, res); }
  });

  if (opts.create) {
    router.post(`/tenant-policies/${key}`, requireAuth, requireFullAccess, async (req, res): Promise<void> => {
      const parsed = ExoCreate.safeParse(req.body);
      if (!parsed.success) { res.status(400).json({ error: parsed.error.issues[0]?.message ?? parsed.error.message }); return; }
      const microsoftTenantId = await resolveTenant(req, res);
      if (!microsoftTenantId) return;
      try {
        const r = await runExo<{ ok: boolean; name: string; enabled: boolean }>({ action: `create-${key}`, microsoftTenantId, name: parsed.data.name });
        logger.info({ key, name: parsed.data.name }, "Política de tenant (conector) criada (desligada)");
        res.status(201).json(r);
      } catch (err) { handleExoError(err, res); }
    });
  }

  if (opts.remove) {
    router.delete(`/tenant-policies/${key}/:name`, requireAuth, requireFullAccess, async (req, res): Promise<void> => {
      const microsoftTenantId = await resolveTenant(req, res);
      if (!microsoftTenantId) return;
      try {
        const r = await runExo<{ ok: boolean }>({ action: `delete-${key}`, microsoftTenantId, name: req.params.name as string });
        logger.info({ key, name: req.params.name }, "Política de tenant (conector) excluída");
        res.json(r);
      } catch (err) { handleExoError(err, res); }
    });
  }
}

// Exchange Online (EOP): anti-spam, anti-phishing e mail flow — ciclo completo.
registerExoVertical("antispam", { create: true, remove: true });
registerExoVertical("antiphish", { create: true, remove: true });
registerExoVertical("mailflow", { create: true, remove: true });
// Purview (Security & Compliance): retenção (toggle/excluir) e alertas (toggle).
registerExoVertical("retention", { remove: true });
registerExoVertical("alert", {});

// ─── Inventário: QUALQUER política do tenant (além das 5 gerenciadas) ────────
interface InventoryResult { group: string; categories: Array<{ key: string; label: string; items: unknown[] }> }
type InventoryGroupOut = InventoryResult | { needsSetup: boolean; error: string };

function inventoryGroupFrom(settled: PromiseSettledResult<InventoryResult | null>): InventoryGroupOut {
  if (settled.status === "fulfilled") return settled.value ?? { group: "", categories: [] };
  const err = settled.reason;
  if (err instanceof ExoConnectorError) return { needsSetup: err.needsSetup, error: err.message };
  logger.error({ err }, "Falha no inventário de políticas");
  return { needsSetup: false, error: "Falha ao consultar o tenant" };
}

// GET /tenant-policies/inventory?tenantId= — varre Exchange e Purview em paralelo.
router.get("/tenant-policies/inventory", requireAuth, async (req, res): Promise<void> => {
  const microsoftTenantId = await resolveTenant(req, res);
  if (!microsoftTenantId) return;
  if (!exoConnectorConfigured()) {
    res.status(501).json({ error: "Conector Exchange não configurado neste servidor.", needsSetup: true });
    return;
  }
  const [exo, ipps] = await Promise.allSettled([
    runExo<InventoryResult>({ action: "inventory-exo", microsoftTenantId }),
    runExo<InventoryResult>({ action: "inventory-ipps", microsoftTenantId }),
  ]);
  res.json({ exchange: inventoryGroupFrom(exo), purview: inventoryGroupFrom(ipps) });
});

// ─── Retenção e holds (Purview) + Litigation Hold (Exchange) ─────────────────
// O que pode impedir apagar conteúdo: políticas de retenção (com locais), holds de eDiscovery,
// rótulos de retenção/registro e Litigation Hold. Leitura aberta; alterar só a lista nominal.
function grupoDe(settled: PromiseSettledResult<any>) {
  if (settled.status === "fulfilled") return { ok: true, dados: settled.value };
  const err = settled.reason;
  if (err instanceof ExoConnectorError) return { ok: false, needsSetup: err.needsSetup, error: err.message };
  logger.error({ err }, "Falha ao ler retenção/holds");
  return { ok: false, needsSetup: false, error: "Falha ao consultar o tenant" };
}

// GET /tenant-policies/holds?tenantId= — inventário completo (Purview + Exchange, em paralelo)
router.get("/tenant-policies/holds", requireAuth, async (req, res): Promise<void> => {
  const microsoftTenantId = await resolveTenant(req, res);
  if (!microsoftTenantId) return;
  if (!exoConnectorConfigured()) { res.status(501).json({ error: "Conector Exchange não configurado neste servidor.", needsSetup: true }); return; }
  const [ipps, exo] = await Promise.allSettled([
    runExo<any>({ action: "holds-list", microsoftTenantId }).then(normalizarInventario),
    runExo<any>({ action: "list-litigation", microsoftTenantId }),
  ]);
  res.json({ purview: grupoDe(ipps), litigation: grupoDe(exo) });
});

const SiteCheck = z.object({ tenantId: z.string().uuid(), url: z.string().min(10).max(500) });

// POST /tenant-policies/holds/site-check { tenantId, url } — quem prende este site, e a Preservation Hold Library dele
router.post("/tenant-policies/holds/site-check", requireAuth, async (req, res): Promise<void> => {
  const parsed = SiteCheck.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: "Informe o endereço do site." }); return; }
  const site = urlDoSite(parsed.data.url);
  if (!site) { res.status(400).json({ error: "Endereço inválido: use o link de um site do SharePoint ou de um OneDrive (https://….sharepoint.com/…)." }); return; }
  const microsoftTenantId = await resolveTenant(req, res);
  if (!microsoftTenantId) return;
  if (!exoConnectorConfigured()) { res.status(501).json({ error: "Conector Exchange não configurado neste servidor.", needsSetup: true }); return; }
  try {
    const [inv, phl] = await Promise.all([
      runExo<any>({ action: "holds-list", microsoftTenantId }).then(normalizarInventario),
      situacaoPhl(microsoftTenantId, site),
    ]);
    res.json({ ...quemPrendeOSite(site, inv), phl, rotulos: inv.labels });
  } catch (err) { handleExoError(err, res); }
});

const NomeHold = z.string().min(1).max(200).regex(/^[^\r\n\0]+$/);
const HoldToggle = z.object({ tenantId: z.string().uuid(), tipo: z.enum(["retencao", "ediscovery"]), name: NomeHold, enable: z.boolean() });

// PATCH /tenant-policies/holds/toggle — ativa/desativa uma política de retenção ou um hold de eDiscovery
router.patch("/tenant-policies/holds/toggle", requireAuth, requireFullAccess, async (req, res): Promise<void> => {
  const parsed = HoldToggle.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: "Dados inválidos" }); return; }
  const microsoftTenantId = await resolveTenant(req, res);
  if (!microsoftTenantId) return;
  try {
    const { tipo, name, enable } = parsed.data;
    const r = await runExo<any>({ action: tipo === "retencao" ? "toggle-retention" : "toggle-casehold", microsoftTenantId, name, enable });
    logger.info({ microsoftTenantId, tipo, name, enable, por: req.actorEmail }, "Retenção/hold alternado");
    res.json(r);
  } catch (err) { handleExoError(err, res); }
});

const ExcluirSite = z.object({
  tenantId: z.string().uuid(), tipo: z.enum(["retencao", "ediscovery"]), name: NomeHold,
  url: z.string().min(10).max(500), modo: z.enum(["excecao", "local"]), desfazer: z.boolean(),
});

// POST /tenant-policies/holds/exclude-site — tira (ou devolve, com desfazer) SÓ este site da política/hold
router.post("/tenant-policies/holds/exclude-site", requireAuth, requireFullAccess, async (req, res): Promise<void> => {
  const parsed = ExcluirSite.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: "Dados inválidos" }); return; }
  const site = urlDoSite(parsed.data.url);
  if (!site) { res.status(400).json({ error: "Endereço de site inválido." }); return; }
  const { tipo, name, modo, desfazer } = parsed.data;
  if (tipo === "ediscovery" && modo !== "local") { res.status(400).json({ error: "Hold de eDiscovery só tem site listado (modo local)." }); return; }
  const microsoftTenantId = await resolveTenant(req, res);
  if (!microsoftTenantId) return;
  try {
    const r = await runExo<any>({
      action: "holds-exclude-site", microsoftTenantId, name,
      extra: { Tipo: tipo === "retencao" ? "retention" : "casehold", Url: site, Modo: modo, Desfazer: desfazer ? "true" : "false" },
    });
    logger.info({ microsoftTenantId, tipo, name, site, modo, desfazer, por: req.actorEmail }, desfazer ? "Site devolvido à retenção/hold" : "Site retirado da retenção/hold");
    res.json(r);
  } catch (err) { handleExoError(err, res); }
});

// ─── Escrita (via app de gestão) ─────────────────────────────────────────────
function ensureWriteApp(res: any): boolean {
  if (!managementAppConfigured()) { res.status(501).json({ error: WRITE_APP_MISSING }); return false; }
  return true;
}

function handleWriteError(err: unknown, res: any): void {
  if (err instanceof ManagementGraphError) {
    const status = err.status === 403 || err.status === 401 ? 403 : err.status >= 400 && err.status < 500 ? err.status : 502;
    res.status(status).json({ error: err.message });
    return;
  }
  logger.error({ err }, "Falha em escrita de política de tenant");
  res.status(502).json({ error: "Falha ao aplicar a alteração no tenant" });
}

const ToggleBody = z.object({ tenantId: z.string().uuid(), state: z.enum(["enabled", "disabled", "enabledForReportingButNotEnforced"]) });

// PATCH /tenant-policies/conditional-access/:id — ativa/desativa/report-only
router.patch("/tenant-policies/conditional-access/:id", requireAuth, requireFullAccess, async (req, res): Promise<void> => {
  const parsed = ToggleBody.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: parsed.error.message }); return; }
  const microsoftTenantId = await resolveTenant(req, res);
  if (!microsoftTenantId) return;
  if (!ensureWriteApp(res)) return;
  try {
    await managementGraphWrite(microsoftTenantId, `/identity/conditionalAccess/policies/${encodeURIComponent(req.params.id as string)}`, "PATCH", { state: parsed.data.state });
    logger.info({ id: req.params.id, state: parsed.data.state }, "CA policy state alterado");
    res.json({ ok: true, state: parsed.data.state });
  } catch (err) { handleWriteError(err, res); }
});

// DELETE /tenant-policies/conditional-access/:id?tenantId=
router.delete("/tenant-policies/conditional-access/:id", requireAuth, requireFullAccess, async (req, res): Promise<void> => {
  const microsoftTenantId = await resolveTenant(req, res);
  if (!microsoftTenantId) return;
  if (!ensureWriteApp(res)) return;
  try {
    await managementGraphWrite(microsoftTenantId, `/identity/conditionalAccess/policies/${encodeURIComponent(req.params.id as string)}`, "DELETE");
    logger.info({ id: req.params.id }, "CA policy excluída");
    res.json({ ok: true });
  } catch (err) { handleWriteError(err, res); }
});

const CreateBody = z.object({ tenantId: z.string().uuid(), template: z.string() });

// POST /tenant-policies/conditional-access — cria a partir de um template (report-only)
router.post("/tenant-policies/conditional-access", requireAuth, requireFullAccess, async (req, res): Promise<void> => {
  const parsed = CreateBody.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: parsed.error.message }); return; }
  const template = CA_TEMPLATES.find((t) => t.key === parsed.data.template);
  if (!template) { res.status(400).json({ error: "Template desconhecido" }); return; }
  const microsoftTenantId = await resolveTenant(req, res);
  if (!microsoftTenantId) return;
  if (!ensureWriteApp(res)) return;
  try {
    const created = await managementGraphWrite<CaPolicyRaw>(microsoftTenantId, "/identity/conditionalAccess/policies", "POST", template.body);
    logger.info({ template: template.key, id: created?.id }, "CA policy criada a partir de template");
    res.status(201).json({ ok: true, policy: created });
  } catch (err) { handleWriteError(err, res); }
});

// POST /tenant-policies/apply-baseline — aplica o baseline Winner (Iepé adaptado) a UM tenant
router.post("/tenant-policies/apply-baseline", requireAuth, requireFullAccess, async (req, res): Promise<void> => {
  const microsoftTenantId = await resolveTenant(req, res);
  if (!microsoftTenantId) return;
  if (!ensureWriteApp(res)) return;
  try {
    const report = await applyWinnerBaseline(microsoftTenantId);
    res.json(report);
  } catch (err) { handleWriteError(err, res); }
});

// POST /tenant-policies/apply-baseline-all — aplica em todos os tenants conectados do cliente
// (pula o tenant de referência). Report-only; idempotente.
router.post("/tenant-policies/apply-baseline-all", requireAuth, requireFullAccess, async (req, res): Promise<void> => {
  const customer = req.customer!;
  if (!ensureWriteApp(res)) return;
  const tenants = await db
    .select({ microsoftTenantId: microsoftTenantsTable.microsoftTenantId, displayName: microsoftTenantsTable.displayName, status: microsoftTenantsTable.status })
    .from(microsoftTenantsTable)
    .where(eq(microsoftTenantsTable.customerId, customer.id));
  const alvos = tenants.filter((t) => t.status === "connected" && t.microsoftTenantId !== BASELINE_SOURCE_TENANT);
  const reports: Array<{ displayName: string | null } & Awaited<ReturnType<typeof applyWinnerBaseline>>> = [];
  for (const t of alvos) {
    try {
      const r = await applyWinnerBaseline(t.microsoftTenantId);
      reports.push({ displayName: t.displayName, ...r });
    } catch (err) {
      reports.push({ displayName: t.displayName, tenant: t.microsoftTenantId, needsConsent: false, created: [], skipped: [], errors: [(err as Error).message] });
    }
  }
  res.json({ total: alvos.length, reports });
});

// ─── Provisionamento automático do app Exchange/Purview (abordagem A) ────────
// Usa o app de gestão (app-only) para, no tenant do cliente: criar o SP do app
// "WNR Audit - Exchange", conceder Exchange.ManageAsApp e atribuir os papéis de
// diretório Exchange + Conformidade. Substitui o passo-a-passo manual no portal.
function handleProvisionError(err: unknown, res: any): void {
  if (err instanceof ExchangeProvisionError) {
    res.status(err.needsManagementConsent ? 501 : 502).json({ error: err.message, needsManagementConsent: err.needsManagementConsent });
    return;
  }
  logger.error({ err }, "Falha ao provisionar o app Exchange");
  res.status(502).json({ error: "Falha ao provisionar o app Exchange no tenant" });
}

// POST /tenant-policies/provision-exchange { tenantId } — autoriza UM tenant.
router.post("/tenant-policies/provision-exchange", requireAuth, requireFullAccess, async (req, res): Promise<void> => {
  const microsoftTenantId = await resolveTenant(req, res);
  if (!microsoftTenantId) return;
  if (!exoConnectorConfigured()) { res.status(501).json({ error: "Conector Exchange não configurado neste servidor.", needsSetup: true }); return; }
  if (!ensureWriteApp(res)) return;
  try {
    const result = await provisionExchangeApp(microsoftTenantId);
    logger.info({ microsoftTenantId, ...result }, "App Exchange provisionado via tela");
    res.json(result);
  } catch (err) { handleProvisionError(err, res); }
});

// POST /tenant-policies/provision-exchange-all — autoriza todos os tenants conectados do cliente.
router.post("/tenant-policies/provision-exchange-all", requireAuth, requireFullAccess, async (req, res): Promise<void> => {
  const customer = req.customer!;
  if (!exoConnectorConfigured()) { res.status(501).json({ error: "Conector Exchange não configurado neste servidor.", needsSetup: true }); return; }
  if (!ensureWriteApp(res)) return;
  const tenants = await db
    .select({ microsoftTenantId: microsoftTenantsTable.microsoftTenantId, displayName: microsoftTenantsTable.displayName, status: microsoftTenantsTable.status })
    .from(microsoftTenantsTable)
    .where(eq(microsoftTenantsTable.customerId, customer.id));
  const alvos = tenants.filter((t) => t.status === "connected");
  const results: Array<{ displayName: string | null; ok: boolean; error?: string; needsManagementConsent?: boolean } & Partial<Awaited<ReturnType<typeof provisionExchangeApp>>>> = [];
  for (const t of alvos) {
    try {
      const r = await provisionExchangeApp(t.microsoftTenantId);
      results.push({ displayName: t.displayName, ok: true, ...r });
    } catch (err) {
      results.push({
        displayName: t.displayName,
        ok: false,
        error: (err as Error).message,
        needsManagementConsent: err instanceof ExchangeProvisionError ? err.needsManagementConsent : false,
      });
    }
  }
  res.json({ total: alvos.length, results });
});

// ─── Consentimento do app de gestão, feito de dentro do Audit ────────────────
// Permissões que o app de gestão precisa em cada cliente para as Políticas de
// Alerta funcionarem por completo (escrita de CA + provisionar o app Exchange).
const MGMT_REQUIRED_ROLES = [
  "Policy.ReadWrite.ConditionalAccess",
  "Policy.Read.All",
  "Application.ReadWrite.All",
  "AppRoleAssignment.ReadWrite.All",
  "RoleManagement.ReadWrite.Directory",
];

// GET /tenant-policies/consent-status — quais clientes conectados estão com o
// consentimento do app de gestão em dia (lido do token real de cada um).
router.get("/tenant-policies/consent-status", requireAuth, async (req, res): Promise<void> => {
  const customer = req.customer!;
  if (!managementAppConfigured()) { res.json({ configured: false, tenants: [] }); return; }
  const tenants = await db
    .select({ id: microsoftTenantsTable.id, microsoftTenantId: microsoftTenantsTable.microsoftTenantId, displayName: microsoftTenantsTable.displayName, status: microsoftTenantsTable.status })
    .from(microsoftTenantsTable)
    .where(eq(microsoftTenantsTable.customerId, customer.id));
  const conectados = tenants.filter((t) => t.status === "connected");
  const result = await Promise.all(conectados.map(async (t) => {
    try {
      const roles = new Set(await getManagementTokenRoles(t.microsoftTenantId));
      const missing = MGMT_REQUIRED_ROLES.filter((r) => !roles.has(r));
      return { id: t.id, displayName: t.displayName, ready: missing.length === 0, missing };
    } catch {
      // Nem token sai: o app de gestão nunca foi consentido neste cliente.
      return { id: t.id, displayName: t.displayName, ready: false, missing: MGMT_REQUIRED_ROLES };
    }
  }));
  result.sort((a, b) => Number(a.ready) - Number(b.ready) || a.displayName.localeCompare(b.displayName));
  res.json({ configured: true, tenants: result });
});

// POST /tenant-policies/consent-url { tenantId } — link da tela de consentimento
// da Microsoft para ESTE cliente; ao aceitar, volta para Políticas de Alerta.
router.post("/tenant-policies/consent-url", requireAuth, requireFullAccess, async (req, res): Promise<void> => {
  const microsoftTenantId = await resolveTenant(req, res);
  if (!microsoftTenantId) return;
  if (!ensureWriteApp(res)) return;
  const { id } = tenantFromReq(req);
  const [t] = await db.select({ displayName: microsoftTenantsTable.displayName }).from(microsoftTenantsTable).where(eq(microsoftTenantsTable.id, id)).limit(1);
  try {
    const url = buildManagementAdminConsentUrl({
      microsoftTenantId,
      label: t?.displayName ?? microsoftTenantId,
      chain: { tenantId: id, customerId: req.customer!.id, returnTo: "policies" },
    });
    res.json({ url });
  } catch (err) {
    res.status(503).json({ error: (err as Error).message });
  }
});

// DELETE /tenant-policies/named-location/:id?tenantId=
router.delete("/tenant-policies/named-location/:id", requireAuth, requireFullAccess, async (req, res): Promise<void> => {
  const microsoftTenantId = await resolveTenant(req, res);
  if (!microsoftTenantId) return;
  if (!ensureWriteApp(res)) return;
  try {
    await managementGraphWrite(microsoftTenantId, `/identity/conditionalAccess/namedLocations/${encodeURIComponent(req.params.id as string)}`, "DELETE");
    res.json({ ok: true });
  } catch (err) { handleWriteError(err, res); }
});

export default router;
