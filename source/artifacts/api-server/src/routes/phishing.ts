import { Router, type IRouter } from "express";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import {
  db,
  microsoftTenantsTable,
  phishingCampaignsTable,
  phishingTemplatesTable,
  phishingEmployeesTable,
  phishingCampaignTargetsTable,
  phishingEventsTable,
  phishingSmtpConfigsTable,
  awarenessModulesTable,
  awarenessCompletionsTable,
} from "@workspace/db";
import { requireAuth } from "../middlewares/requireAuth";
import { requireAdminActor } from "../middlewares/requireAdminActor";
import { registrarDisparo } from "../lib/phishingAudit";
import { enderecoRemetente, nomeRemetente, remetenteDireto, verifySmtpCredentials } from "../lib/phishingMailer";
import { logger } from "../lib/logger";
import { decryptSecret, encryptSecret } from "../lib/msProvisioner";
import { getOAuthClientSecretForClientId } from "../lib/oauth";
import { ExoConnectorError } from "../lib/exoConnector";
import {
  ROTULO_ENTREGA, conferirEntrega, configurarEntrega, dispararCampanha, enviarTesteEntrega, estadoEntrega, materializarTema,
  resultadoTesteEntrega, sincronizarFuncionarios,
} from "../lib/phishingDelivery";
import { podeGravarNaCaixa } from "../lib/phishingInject";

const router: IRouter = Router();

// Texto vindo do banco dentro do HTML do relatório (nomes, e-mails, departamentos)
const esc = (s: unknown) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/** Token app-only do Graph para o tenant do cliente (credenciais guardadas no Audit). */
async function tokenDoTenant(tenant: typeof microsoftTenantsTable.$inferSelect): Promise<string> {
  const clientSecret = tenant.encryptedClientSecret
    ? decryptSecret(tenant.encryptedClientSecret)
    : getOAuthClientSecretForClientId(tenant.provisionedAppId);
  if (!tenant.provisionedAppId || !clientSecret) throw Object.assign(new Error("Credenciais OAuth do tenant não configuradas."), { status: 503 });
  const r = await fetch(`https://login.microsoftonline.com/${encodeURIComponent(tenant.microsoftTenantId)}/oauth2/v2.0/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: tenant.provisionedAppId, client_secret: clientSecret, grant_type: "client_credentials", scope: "https://graph.microsoft.com/.default" }),
  });
  const j = (await r.json()) as Record<string, unknown>;
  if (!r.ok) throw Object.assign(new Error("Falha ao autenticar no Microsoft Graph."), { status: 502 });
  return j.access_token as string;
}

/** Erro de rota com status (404/409/...) ou do conector Exchange (needsSetup). */
function responderErro(res: import("express").Response, e: unknown) {
  const err = e as Error & { status?: number };
  if (e instanceof ExoConnectorError) { res.status(e.needsSetup ? 424 : 502).json({ error: e.message, needsSetup: e.needsSetup }); return; }
  res.status(err.status ?? 500).json({ error: err.message ?? "Erro" });
}

// ─── Built-in Templates (seed) ──────────────────────────────────────────────

export const BUILTIN_TEMPLATES = [
  {
    name: "Microsoft 365 — Senha Expirando",
    category: "m365",
    subject: "⚠️ Sua senha do Microsoft 365 expira em 24 horas",
    htmlBody: `<div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto">
<div style="background:#0078d4;padding:20px;text-align:center">
  <img src="https://upload.wikimedia.org/wikipedia/commons/thumb/4/44/Microsoft_logo.svg/512px-Microsoft_logo.svg.png" height="30" alt="Microsoft" style="filter:brightness(0) invert(1)"/>
</div>
<div style="padding:30px;background:#fff">
  <h2 style="color:#0078d4">Ação necessária: Sua senha expira em breve</h2>
  <p>Olá,</p>
  <p>Sua senha da conta Microsoft 365 expirará em <strong>24 horas</strong>. Para evitar a interrupção do acesso aos seus serviços, você deve atualizar sua senha imediatamente.</p>
  <div style="text-align:center;margin:30px 0">
    <a href="{{PHISHING_LINK}}" style="background:#0078d4;color:#fff;padding:12px 28px;text-decoration:none;border-radius:4px;font-weight:bold">Atualizar senha agora</a>
  </div>
  <p>Se não atualizar sua senha em 24 horas, sua conta será bloqueada e você perderá acesso ao Outlook, Teams e OneDrive.</p>
  <p>Atenciosamente,<br>Equipe de Segurança Microsoft</p>
</div>
{{TRACKING_PIXEL}}
</div>`,
  },
  {
    name: "OneDrive — Arquivo Compartilhado",
    category: "m365",
    subject: "Seu colega compartilhou um arquivo com você no OneDrive",
    htmlBody: `<div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto">
<div style="background:#0078d4;padding:20px;text-align:center">
  <span style="color:#fff;font-size:22px;font-weight:bold">OneDrive</span>
</div>
<div style="padding:30px;background:#fff">
  <h2 style="color:#333">Arquivo compartilhado com você</h2>
  <p>Um colega compartilhou um documento importante com você:</p>
  <div style="border:1px solid #ddd;padding:15px;border-radius:8px;margin:20px 0">
    <strong>📄 Relatório_Financeiro_2025.xlsx</strong><br>
    <span style="color:#666;font-size:12px">Compartilhado via Microsoft OneDrive</span>
  </div>
  <div style="text-align:center;margin:20px 0">
    <a href="{{PHISHING_LINK}}" style="background:#0078d4;color:#fff;padding:12px 28px;text-decoration:none;border-radius:4px;font-weight:bold">Abrir no OneDrive</a>
  </div>
  <p style="color:#666;font-size:12px">Este link expirará em 7 dias.</p>
</div>
{{TRACKING_PIXEL}}
</div>`,
  },
  {
    name: "RH — Atualização de Benefícios",
    category: "hr",
    subject: "Ação necessária: Confirme seus benefícios até sexta-feira",
    htmlBody: `<div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto">
<div style="background:#2e7d32;padding:20px;text-align:center">
  <span style="color:#fff;font-size:20px;font-weight:bold">RH — Recursos Humanos</span>
</div>
<div style="padding:30px;background:#fff">
  <h2 style="color:#2e7d32">Confirmação de Benefícios — Prazo: Sexta-feira</h2>
  <p>Prezado colaborador,</p>
  <p>O período de confirmação de benefícios está aberto. Você precisa acessar o portal e confirmar suas opções até <strong>sexta-feira às 18h</strong>.</p>
  <p>Benefícios disponíveis para confirmação:</p>
  <ul>
    <li>Plano de saúde</li>
    <li>Vale-refeição / Vale-alimentação</li>
    <li>Seguro de vida</li>
  </ul>
  <div style="text-align:center;margin:30px 0">
    <a href="{{PHISHING_LINK}}" style="background:#2e7d32;color:#fff;padding:12px 28px;text-decoration:none;border-radius:4px;font-weight:bold">Acessar Portal de Benefícios</a>
  </div>
</div>
{{TRACKING_PIXEL}}
</div>`,
  },
  {
    name: "Financeiro — Boleto em Aberto",
    category: "financial",
    subject: "⚠️ Boleto em atraso — Regularize sua situação",
    htmlBody: `<div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto">
<div style="background:#c62828;padding:20px;text-align:center">
  <span style="color:#fff;font-size:20px;font-weight:bold">Central Financeira</span>
</div>
<div style="padding:30px;background:#fff">
  <h2 style="color:#c62828">Boleto em atraso — Ação imediata necessária</h2>
  <p>Identificamos um boleto bancário em aberto vinculado ao CNPJ da sua empresa.</p>
  <div style="background:#fff3e0;border-left:4px solid #ff9800;padding:15px;margin:20px 0">
    <strong>Vencimento:</strong> Ontem<br>
    <strong>Valor:</strong> R$ 2.847,50<br>
    <strong>Situação:</strong> Em atraso — multa incidindo
  </div>
  <div style="text-align:center;margin:20px 0">
    <a href="{{PHISHING_LINK}}" style="background:#c62828;color:#fff;padding:12px 28px;text-decoration:none;border-radius:4px;font-weight:bold">Visualizar e pagar boleto</a>
  </div>
</div>
{{TRACKING_PIXEL}}
</div>`,
  },
  {
    name: "TI — Atualização de Segurança Obrigatória",
    category: "it",
    subject: "[TI] Atualização crítica de segurança — instale até hoje",
    htmlBody: `<div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto">
<div style="background:#37474f;padding:20px;text-align:center">
  <span style="color:#fff;font-size:20px;font-weight:bold">🔒 Departamento de TI</span>
</div>
<div style="padding:30px;background:#fff">
  <h2 style="color:#37474f">Atualização crítica de segurança</h2>
  <p>O departamento de TI identificou uma vulnerabilidade crítica que afeta seu dispositivo.</p>
  <p>Uma atualização de segurança <strong>obrigatória</strong> está disponível e deve ser instalada <strong>hoje até as 17h</strong> para garantir a conformidade com as políticas de segurança da empresa.</p>
  <div style="background:#e3f2fd;border-left:4px solid #1565c0;padding:15px;margin:20px 0">
    <strong>CVE:</strong> CVE-2025-XXXXX<br>
    <strong>Criticidade:</strong> Alta<br>
    <strong>Sistemas afetados:</strong> Windows 10/11
  </div>
  <div style="text-align:center;margin:20px 0">
    <a href="{{PHISHING_LINK}}" style="background:#1565c0;color:#fff;padding:12px 28px;text-decoration:none;border-radius:4px;font-weight:bold">Instalar atualização agora</a>
  </div>
</div>
{{TRACKING_PIXEL}}
</div>`,
  },
];

// ─── Templates ───────────────────────────────────────────────────────────────

router.get("/phishing/templates", requireAuth, async (req, res): Promise<void> => {
  const customer = req.customer!;
  const custom = await db
    .select()
    .from(phishingTemplatesTable)
    .where(eq(phishingTemplatesTable.customerId, customer.id))
    .orderBy(desc(phishingTemplatesTable.createdAt));

  // Merge built-in templates (with synthetic IDs)
  const builtins = BUILTIN_TEMPLATES.map((t, i) => ({
    id: `builtin-${i}`,
    customerId: null,
    isBuiltIn: true,
    createdAt: new Date("2025-01-01").toISOString(),
    updatedAt: new Date("2025-01-01").toISOString(),
    ...t,
  }));

  res.json([...builtins, ...custom]);
});

router.post("/phishing/templates", requireAuth, async (req, res): Promise<void> => {
  const parsed = z
    .object({
      name: z.string().min(1),
      subject: z.string().min(1),
      htmlBody: z.string().min(1),
      category: z.string().optional().default("other"),
    })
    .safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }
  const customer = req.customer!;
  const [created] = await db
    .insert(phishingTemplatesTable)
    .values({ ...parsed.data, customerId: customer.id, isBuiltIn: false })
    .returning();
  res.status(201).json(created);
});

router.delete("/phishing/templates/:templateId", requireAuth, async (req, res): Promise<void> => {
  const customer = req.customer!;
  const [deleted] = await db
    .delete(phishingTemplatesTable)
    .where(
      and(
        eq(phishingTemplatesTable.id, req.params.templateId as string),
        eq(phishingTemplatesTable.customerId, customer.id),
      ),
    )
    .returning();
  if (!deleted) {
    res.status(404).json({ error: "Template não encontrado" });
    return;
  }
  res.sendStatus(204);
});

// ─── SMTP Configs ─────────────────────────────────────────────────────────────

router.get("/phishing/smtp", requireAuth, async (req, res): Promise<void> => {
  const customer = req.customer!;
  const configs = await db
    .select({
      id: phishingSmtpConfigsTable.id,
      displayName: phishingSmtpConfigsTable.displayName,
      email: phishingSmtpConfigsTable.email,
      smtpHost: phishingSmtpConfigsTable.smtpHost,
      smtpPort: phishingSmtpConfigsTable.smtpPort,
      smtpUser: phishingSmtpConfigsTable.smtpUser,
      status: phishingSmtpConfigsTable.status,
      lastTestedAt: phishingSmtpConfigsTable.lastTestedAt,
      createdAt: phishingSmtpConfigsTable.createdAt,
    })
    .from(phishingSmtpConfigsTable)
    .where(eq(phishingSmtpConfigsTable.customerId, customer.id))
    .orderBy(desc(phishingSmtpConfigsTable.createdAt));
  res.json(configs);
});

router.post("/phishing/smtp", requireAuth, async (req, res): Promise<void> => {
  const parsed = z
    .object({
      displayName: z.string().min(1),
      email: z.string().email(),
      smtpHost: z.string().min(1),
      smtpPort: z.number().int().min(1).max(65535).default(587),
      smtpUser: z.string().min(1),
      smtpPass: z.string().min(1),
    })
    .safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }
  const customer = req.customer!;
  const { smtpPass, ...rest } = parsed.data;
  const [created] = await db
    .insert(phishingSmtpConfigsTable)
    .values({
      customerId: customer.id,
      ...rest,
      encryptedSmtpPass: encryptSecret(smtpPass),
      status: "pending",
    })
    .returning({
      id: phishingSmtpConfigsTable.id,
      displayName: phishingSmtpConfigsTable.displayName,
      email: phishingSmtpConfigsTable.email,
      smtpHost: phishingSmtpConfigsTable.smtpHost,
      smtpPort: phishingSmtpConfigsTable.smtpPort,
      smtpUser: phishingSmtpConfigsTable.smtpUser,
      status: phishingSmtpConfigsTable.status,
      lastTestedAt: phishingSmtpConfigsTable.lastTestedAt,
      createdAt: phishingSmtpConfigsTable.createdAt,
    });
  res.status(201).json(created);
});

router.patch("/phishing/smtp/:id", requireAuth, async (req, res): Promise<void> => {
  const parsed = z
    .object({
      displayName: z.string().min(1).optional(),
      email: z.string().email().optional(),
      smtpHost: z.string().min(1).optional(),
      smtpPort: z.number().int().min(1).max(65535).optional(),
      smtpUser: z.string().min(1).optional(),
      smtpPass: z.string().min(1).optional(),
    })
    .safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }
  const customer = req.customer!;
  const { smtpPass, ...rest } = parsed.data;
  const updates: Record<string, unknown> = {
    ...rest,
    status: "pending",
    updatedAt: new Date(),
  };
  if (smtpPass) updates.encryptedSmtpPass = encryptSecret(smtpPass);

  const [updated] = await db
    .update(phishingSmtpConfigsTable)
    .set(updates)
    .where(
      and(
        eq(phishingSmtpConfigsTable.id, req.params.id as string),
        eq(phishingSmtpConfigsTable.customerId, customer.id),
      ),
    )
    .returning({
      id: phishingSmtpConfigsTable.id,
      displayName: phishingSmtpConfigsTable.displayName,
      email: phishingSmtpConfigsTable.email,
      smtpHost: phishingSmtpConfigsTable.smtpHost,
      smtpPort: phishingSmtpConfigsTable.smtpPort,
      smtpUser: phishingSmtpConfigsTable.smtpUser,
      status: phishingSmtpConfigsTable.status,
      lastTestedAt: phishingSmtpConfigsTable.lastTestedAt,
      createdAt: phishingSmtpConfigsTable.createdAt,
    });
  if (!updated) {
    res.status(404).json({ error: "Configuração SMTP não encontrada" });
    return;
  }
  res.json(updated);
});

router.post("/phishing/smtp/:id/test", requireAuth, async (req, res): Promise<void> => {
  const customer = req.customer!;
  const [config] = await db
    .select()
    .from(phishingSmtpConfigsTable)
    .where(
      and(
        eq(phishingSmtpConfigsTable.id, req.params.id as string),
        eq(phishingSmtpConfigsTable.customerId, customer.id),
      ),
    );
  if (!config) {
    res.status(404).json({ error: "Configuração SMTP não encontrada" });
    return;
  }
  try {
    const pass = decryptSecret(config.encryptedSmtpPass);
    await verifySmtpCredentials({ host: config.smtpHost, port: config.smtpPort, user: config.smtpUser, pass });
    await db
      .update(phishingSmtpConfigsTable)
      .set({ status: "verified", lastTestedAt: new Date(), updatedAt: new Date() })
      .where(eq(phishingSmtpConfigsTable.id, config.id));
    res.json({ ok: true, status: "verified" });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    await db
      .update(phishingSmtpConfigsTable)
      .set({ status: "failed", lastTestedAt: new Date(), updatedAt: new Date() })
      .where(eq(phishingSmtpConfigsTable.id, config.id));
    res.status(422).json({ ok: false, status: "failed", error: message });
  }
});

router.delete("/phishing/smtp/:id", requireAuth, async (req, res): Promise<void> => {
  const customer = req.customer!;
  const [deleted] = await db
    .delete(phishingSmtpConfigsTable)
    .where(
      and(
        eq(phishingSmtpConfigsTable.id, req.params.id as string),
        eq(phishingSmtpConfigsTable.customerId, customer.id),
      ),
    )
    .returning({ id: phishingSmtpConfigsTable.id });
  if (!deleted) {
    res.status(404).json({ error: "Configuração SMTP não encontrada" });
    return;
  }
  res.sendStatus(204);
});

// ─── Employees ────────────────────────────────────────────────────────────────

router.get("/phishing/employees", requireAuth, async (req, res): Promise<void> => {
  const customer = req.customer!;
  const rows = await db
    .select({
      id: phishingEmployeesTable.id,
      customerId: phishingEmployeesTable.customerId,
      tenantId: phishingEmployeesTable.tenantId,
      tenantDisplayName: microsoftTenantsTable.displayName,
      name: phishingEmployeesTable.name,
      email: phishingEmployeesTable.email,
      department: phishingEmployeesTable.department,
      createdAt: phishingEmployeesTable.createdAt,
      updatedAt: phishingEmployeesTable.updatedAt,
    })
    .from(phishingEmployeesTable)
    .leftJoin(microsoftTenantsTable, eq(phishingEmployeesTable.tenantId, microsoftTenantsTable.id))
    .where(eq(phishingEmployeesTable.customerId, customer.id))
    .orderBy(phishingEmployeesTable.name);
  res.json(rows);
});

router.post("/phishing/employees", requireAuth, async (req, res): Promise<void> => {
  const parsed = z
    .object({
      name: z.string().min(1),
      email: z.string().email(),
      department: z.string().optional(),
    })
    .safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }
  const customer = req.customer!;
  const [created] = await db
    .insert(phishingEmployeesTable)
    .values({ ...parsed.data, customerId: customer.id })
    .returning();
  res.status(201).json(created);
});

router.post("/phishing/employees/bulk", requireAuth, async (req, res): Promise<void> => {
  const parsed = z
    .object({
      employees: z.array(
        z.object({
          name: z.string().min(1),
          email: z.string().email(),
          department: z.string().optional(),
        }),
      ).min(1),
    })
    .safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }
  const customer = req.customer!;
  const rows = await db
    .insert(phishingEmployeesTable)
    .values(parsed.data.employees.map((e) => ({ ...e, customerId: customer.id })))
    .returning();
  res.status(201).json(rows);
});

// POST /phishing/employees/sync-from-tenant/:tenantId
// Importa usuários ativos do Microsoft 365 como funcionários de phishing.
// Insere apenas e-mails ainda não cadastrados (idempotente).
router.post(
  "/phishing/employees/sync-from-tenant/:tenantId",
  requireAuth,
  async (req, res): Promise<void> => {
    const customer = req.customer!;
    const { tenantId } = req.params as { tenantId: string };

    const [tenant] = await db
      .select()
      .from(microsoftTenantsTable)
      .where(
        and(
          eq(microsoftTenantsTable.id, tenantId),
          eq(microsoftTenantsTable.customerId, customer.id),
          eq(microsoftTenantsTable.status, "connected"),
        ),
      )
      .limit(1);

    if (!tenant) {
      res.status(404).json({ error: "Tenant não encontrado ou não está conectado." });
      return;
    }
    try {
      res.json(await sincronizarFuncionarios(customer.id, tenantId, await tokenDoTenant(tenant)));
    } catch (e) {
      responderErro(res, e);
    }
  },
);

router.patch("/phishing/employees/:employeeId", requireAuth, async (req, res): Promise<void> => {
  const parsed = z
    .object({
      name: z.string().min(1).optional(),
      email: z.string().email().optional(),
      department: z.string().optional(),
    })
    .safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }
  const customer = req.customer!;
  const [updated] = await db
    .update(phishingEmployeesTable)
    .set({ ...parsed.data, updatedAt: new Date() })
    .where(
      and(
        eq(phishingEmployeesTable.id, req.params.employeeId as string),
        eq(phishingEmployeesTable.customerId, customer.id),
      ),
    )
    .returning();
  if (!updated) {
    res.status(404).json({ error: "Funcionário não encontrado" });
    return;
  }
  res.json(updated);
});

router.delete("/phishing/employees/:employeeId", requireAuth, async (req, res): Promise<void> => {
  const customer = req.customer!;
  const [deleted] = await db
    .delete(phishingEmployeesTable)
    .where(
      and(
        eq(phishingEmployeesTable.id, req.params.employeeId as string),
        eq(phishingEmployeesTable.customerId, customer.id),
      ),
    )
    .returning();
  if (!deleted) {
    res.status(404).json({ error: "Funcionário não encontrado" });
    return;
  }
  res.sendStatus(204);
});

// ─── Campaigns ────────────────────────────────────────────────────────────────

router.get("/phishing/campaigns", requireAuth, async (req, res): Promise<void> => {
  const customer = req.customer!;
  const campaigns = await db
    .select({
      id: phishingCampaignsTable.id,
      customerId: phishingCampaignsTable.customerId,
      tenantId: phishingCampaignsTable.tenantId,
      tenantDisplayName: microsoftTenantsTable.displayName,
      name: phishingCampaignsTable.name,
      description: phishingCampaignsTable.description,
      status: phishingCampaignsTable.status,
      senderName: phishingCampaignsTable.senderName,
      senderEmail: phishingCampaignsTable.senderEmail,
      authorizationNote: phishingCampaignsTable.authorizationNote,
      startedAt: phishingCampaignsTable.startedAt,
      completedAt: phishingCampaignsTable.completedAt,
      createdAt: phishingCampaignsTable.createdAt,
      updatedAt: phishingCampaignsTable.updatedAt,
    })
    .from(phishingCampaignsTable)
    .leftJoin(microsoftTenantsTable, eq(phishingCampaignsTable.tenantId, microsoftTenantsTable.id))
    .where(eq(phishingCampaignsTable.customerId, customer.id))
    .orderBy(desc(phishingCampaignsTable.createdAt));

  // Add target counts
  const enriched = await Promise.all(
    campaigns.map(async (c) => {
      const [{ count: targetCount }] = await db
        .select({ count: sql<number>`count(*)::int` })
        .from(phishingCampaignTargetsTable)
        .where(eq(phishingCampaignTargetsTable.campaignId, c.id));
      const [{ count: clickCount }] = await db
        .select({ count: sql<number>`count(distinct target_id)::int` })
        .from(phishingEventsTable)
        .innerJoin(
          phishingCampaignTargetsTable,
          eq(phishingEventsTable.targetId, phishingCampaignTargetsTable.id),
        )
        .where(
          and(
            eq(phishingCampaignTargetsTable.campaignId, c.id),
            inArray(phishingEventsTable.eventType, ["clicked", "submitted"]),
            eq(phishingEventsTable.humanVerified, true),
          ),
        );
      return { ...c, targetCount, clickCount };
    }),
  );

  res.json(enriched);
});

// Criação simplificada (13/11/2026): cliente + tema. O remetente sai do tema (servidor da
// Winner) e todos os funcionários ativos do cliente entram como alvos — se o cliente ainda
// não tiver funcionários no módulo, eles são importados do Microsoft 365 na hora.
router.post("/phishing/campaigns", requireAuth, async (req, res): Promise<void> => {
  const parsed = z
    .object({
      name: z.string().min(1),
      description: z.string().optional(),
      senderName: z.string().min(1).optional(),
      senderEmail: z.string().email().optional(),
      authorizationNote: z.string().min(10, "Nota de autorização deve ter ao menos 10 caracteres"),
      tenantId: z.string().uuid().optional().nullable(),
      templateId: z.string().min(1).optional(),
      autoTargets: z.boolean().optional().default(true),
    })
    .safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }
  const customer = req.customer!;
  const { templateId, autoTargets, ...dados } = parsed.data;
  let tenant: typeof microsoftTenantsTable.$inferSelect | undefined;
  if (dados.tenantId) {
    [tenant] = await db
      .select()
      .from(microsoftTenantsTable)
      .where(and(eq(microsoftTenantsTable.id, dados.tenantId), eq(microsoftTenantsTable.customerId, customer.id)))
      .limit(1);
    if (!tenant) {
      res.status(400).json({ error: "Tenant não encontrado" });
      return;
    }
  }
  try {
    const tema = templateId ? await materializarTema(customer.id, templateId) : null;
    const senderEmail = enderecoRemetente(tema?.category) ?? dados.senderEmail;
    if (!senderEmail) {
      res.status(400).json({ error: "Escolha o e-mail remetente (SMTP)." });
      return;
    }
    const [created] = await db
      .insert(phishingCampaignsTable)
      .values({
        ...dados,
        senderEmail,
        senderName: dados.senderName ?? nomeRemetente(tema?.category),
        templateId: tema?.id ?? null,
        customerId: customer.id,
        status: "draft",
      })
      .returning();

    let alvos = 0;
    if (autoTargets && tenant) {
      const doTenant = () => db.select({ id: phishingEmployeesTable.id }).from(phishingEmployeesTable)
        .where(and(eq(phishingEmployeesTable.customerId, customer.id), eq(phishingEmployeesTable.tenantId, tenant!.id)));
      let funcs = await doTenant();
      if (funcs.length === 0) {
        await sincronizarFuncionarios(customer.id, tenant.id, await tokenDoTenant(tenant)).catch((e) => logger.warn({ err: e }, "Importação de funcionários na criação falhou"));
        funcs = await doTenant();
      }
      if (funcs.length > 0) {
        await db.insert(phishingCampaignTargetsTable).values(funcs.map((f) => ({ campaignId: created.id, employeeId: f.id, templateId: tema?.id ?? null })));
      }
      alvos = funcs.length;
    }
    res.status(201).json({ ...created, targetCount: alvos });
  } catch (e) {
    responderErro(res, e);
  }
});

router.get("/phishing/campaigns/:campaignId", requireAuth, async (req, res): Promise<void> => {
  const customer = req.customer!;
  const campaignId = req.params.campaignId as string;
  const [campaign] = await db
    .select({
      id: phishingCampaignsTable.id,
      customerId: phishingCampaignsTable.customerId,
      tenantId: phishingCampaignsTable.tenantId,
      tenantDisplayName: microsoftTenantsTable.displayName,
      name: phishingCampaignsTable.name,
      description: phishingCampaignsTable.description,
      status: phishingCampaignsTable.status,
      senderName: phishingCampaignsTable.senderName,
      senderEmail: phishingCampaignsTable.senderEmail,
      authorizationNote: phishingCampaignsTable.authorizationNote,
      startedAt: phishingCampaignsTable.startedAt,
      completedAt: phishingCampaignsTable.completedAt,
      createdAt: phishingCampaignsTable.createdAt,
      updatedAt: phishingCampaignsTable.updatedAt,
    })
    .from(phishingCampaignsTable)
    .leftJoin(microsoftTenantsTable, eq(phishingCampaignsTable.tenantId, microsoftTenantsTable.id))
    .where(
      and(
        eq(phishingCampaignsTable.id, campaignId),
        eq(phishingCampaignsTable.customerId, customer.id),
      ),
    )
    .limit(1);
  if (!campaign) {
    res.status(404).json({ error: "Campanha não encontrada" });
    return;
  }

  const targets = await db
    .select({
      id: phishingCampaignTargetsTable.id,
      trackingToken: phishingCampaignTargetsTable.trackingToken,
      sentAt: phishingCampaignTargetsTable.sentAt,
      sendError: phishingCampaignTargetsTable.sendError,
      deliveryStatus: phishingCampaignTargetsTable.deliveryStatus,
      deliveryCheckedAt: phishingCampaignTargetsTable.deliveryCheckedAt,
      employeeId: phishingCampaignTargetsTable.employeeId,
      employeeName: phishingEmployeesTable.name,
      employeeEmail: phishingEmployeesTable.email,
      employeeDepartment: phishingEmployeesTable.department,
    })
    .from(phishingCampaignTargetsTable)
    .innerJoin(
      phishingEmployeesTable,
      eq(phishingCampaignTargetsTable.employeeId, phishingEmployeesTable.id),
    )
    .where(eq(phishingCampaignTargetsTable.campaignId, campaignId));

  const targetIds = targets.map((t) => t.id);
  const events =
    targetIds.length > 0
      ? await db
          .select()
          .from(phishingEventsTable)
          .where(inArray(phishingEventsTable.targetId, targetIds))
          .orderBy(desc(phishingEventsTable.occurredAt))
      : [];

  const eventsByTarget = events.reduce(
    (acc, e) => {
      if (!acc[e.targetId]) acc[e.targetId] = [];
      acc[e.targetId].push(e);
      return acc;
    },
    {} as Record<string, typeof events>,
  );

  const targetsWithEvents = targets.map((t) => ({
    ...t,
    deliveryLabel: t.deliveryStatus ? (ROTULO_ENTREGA[t.deliveryStatus] ?? t.deliveryStatus) : null,
    events: eventsByTarget[t.id] ?? [],
  }));

  // tema da campanha (o mesmo de todos os alvos)
  const [tema] = await db
    .select({ id: phishingTemplatesTable.id, name: phishingTemplatesTable.name, subject: phishingTemplatesTable.subject, category: phishingTemplatesTable.category })
    .from(phishingTemplatesTable)
    .innerJoin(phishingCampaignTargetsTable, eq(phishingCampaignTargetsTable.templateId, phishingTemplatesTable.id))
    .where(eq(phishingCampaignTargetsTable.campaignId, campaignId))
    .limit(1);

  res.json({ ...campaign, tema: tema ?? null, modoDireto: Boolean(remetenteDireto()), targets: targetsWithEvents });
});

// ─── Entrega no Microsoft 365 do cliente ─────────────────────────────────────

// GET /phishing/config — a tela usa para esconder o SMTP quando o envio é direto pelo servidor
router.get("/phishing/config", requireAuth, async (_req, res): Promise<void> => {
  const d = remetenteDireto();
  res.json({ modoDireto: Boolean(d), dominio: d?.dominio ?? null });
});

async function tenantDoCliente(customerId: string, tenantId: string) {
  const [t] = await db.select({ id: microsoftTenantsTable.id }).from(microsoftTenantsTable)
    .where(and(eq(microsoftTenantsTable.id, tenantId), eq(microsoftTenantsTable.customerId, customerId))).limit(1);
  return t ?? null;
}

// GET /phishing/tenants/:tenantId/delivery[?refresh=1] — entrega avançada configurada?
router.get("/phishing/tenants/:tenantId/delivery", requireAuth, async (req, res): Promise<void> => {
  const tenantId = req.params.tenantId as string;
  if (!(await tenantDoCliente(req.customer!.id, tenantId))) { res.status(404).json({ error: "Tenant não encontrado" }); return; }
  try {
    // gravacaoDireta: o app do Audit grava direto na caixa (Mail.ReadWrite) — não depende de filtro
    const [estado, gravacaoDireta] = await Promise.all([estadoEntrega(tenantId, req.query.refresh === "1"), podeGravarNaCaixa(tenantId)]);
    res.json({ ...estado, gravacaoDireta });
  } catch (e) { responderErro(res, e); }
});

// POST /phishing/tenants/:tenantId/delivery — configura a entrega avançada no tenant (≈30 s)
router.post("/phishing/tenants/:tenantId/delivery", requireAuth, requireAdminActor, async (req, res): Promise<void> => {
  const tenantId = req.params.tenantId as string;
  if (!(await tenantDoCliente(req.customer!.id, tenantId))) { res.status(404).json({ error: "Tenant não encontrado" }); return; }
  try {
    const r = await configurarEntrega(tenantId);
    await registrarDisparo({ campaignId: null, tenantId, actorEmail: req.actorEmail, actorRole: req.actorRole, action: "delivery-config" });
    res.json(r);
  } catch (e) { responderErro(res, e); }
});

async function campanhaDoCliente(customerId: string, campaignId: string) {
  const [c] = await db.select({ id: phishingCampaignsTable.id }).from(phishingCampaignsTable)
    .where(and(eq(phishingCampaignsTable.id, campaignId), eq(phishingCampaignsTable.customerId, customerId))).limit(1);
  return c ?? null;
}

// GET /phishing/campaigns/:id/delivery-test[?refresh=1] — último teste de entrega (refresh lê o rastreio, ≈20 s)
router.get("/phishing/campaigns/:campaignId/delivery-test", requireAuth, async (req, res): Promise<void> => {
  const c = await campanhaDoCliente(req.customer!.id, req.params.campaignId as string);
  if (!c) { res.status(404).json({ error: "Campanha não encontrada" }); return; }
  try { res.json({ teste: await resultadoTesteEntrega(c.id, req.query.refresh === "1") }); } catch (e) { responderErro(res, e); }
});

// POST /phishing/campaigns/:id/delivery-test { employeeId } — envia 1 e-mail de teste para essa pessoa
router.post("/phishing/campaigns/:campaignId/delivery-test", requireAuth, requireAdminActor, async (req, res): Promise<void> => {
  const c = await campanhaDoCliente(req.customer!.id, req.params.campaignId as string);
  if (!c) { res.status(404).json({ error: "Campanha não encontrada" }); return; }
  const employeeId = String((req.body ?? {}).employeeId ?? "");
  if (!/^[0-9a-f-]{36}$/i.test(employeeId)) { res.status(400).json({ error: "Escolha quem recebe o teste" }); return; }
  try {
    const teste = await enviarTesteEntrega(c.id, employeeId);
    await registrarDisparo({ campaignId: c.id, actorEmail: req.actorEmail, actorRole: req.actorRole, action: "delivery-test", detail: { employeeId } });
    res.json({ teste });
  } catch (e) { responderErro(res, e); }
});

// POST /phishing/campaigns/:id/resend — campanha ativa: entrega só para quem ainda não recebeu
router.post("/phishing/campaigns/:campaignId/resend", requireAuth, requireAdminActor, async (req, res): Promise<void> => {
  const c = await campanhaDoCliente(req.customer!.id, req.params.campaignId as string);
  if (!c) { res.status(404).json({ error: "Campanha não encontrada" }); return; }
  try {
    // Só limpa o erro de quem NÃO está reservado agora (evita corrida com um disparo em curso).
    await db.execute(sql`UPDATE phishing_campaign_targets SET send_error = NULL
      WHERE campaign_id = ${c.id} AND sent_at IS NULL AND (claimed_at IS NULL OR claimed_at < now() - interval '15 minutes')`);
    const r = await dispararCampanha(c.id, { reenvio: true, via: "audit" });
    await registrarDisparo({ campaignId: c.id, actorEmail: req.actorEmail, actorRole: req.actorRole, action: "resend", detail: { alvos: r.alvos } });
    res.json(r);
  } catch (e) { responderErro(res, e); }
});

// POST /phishing/campaigns/:id/check-delivery — lê no Exchange do cliente onde cada e-mail caiu
router.post("/phishing/campaigns/:campaignId/check-delivery", requireAuth, async (req, res): Promise<void> => {
  const [c] = await db.select({ id: phishingCampaignsTable.id }).from(phishingCampaignsTable)
    .where(and(eq(phishingCampaignsTable.id, req.params.campaignId as string), eq(phishingCampaignsTable.customerId, req.customer!.id))).limit(1);
  if (!c) { res.status(404).json({ error: "Campanha não encontrada" }); return; }
  try { res.json(await conferirEntrega(c.id)); } catch (e) { responderErro(res, e); }
});

router.patch("/phishing/campaigns/:campaignId", requireAuth, async (req, res): Promise<void> => {
  const parsed = z
    .object({
      name: z.string().min(1).optional(),
      description: z.string().optional(),
      senderName: z.string().optional(),
      senderEmail: z.string().email().optional(),
      authorizationNote: z.string().optional(),
    })
    .safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }
  const customer = req.customer!;
  const [updated] = await db
    .update(phishingCampaignsTable)
    .set({ ...parsed.data, updatedAt: new Date() })
    .where(
      and(
        eq(phishingCampaignsTable.id, req.params.campaignId as string),
        eq(phishingCampaignsTable.customerId, customer.id),
      ),
    )
    .returning();
  if (!updated) {
    res.status(404).json({ error: "Campanha não encontrada" });
    return;
  }
  res.json(updated);
});

router.delete("/phishing/campaigns/:campaignId", requireAuth, async (req, res): Promise<void> => {
  const customer = req.customer!;
  const [deleted] = await db
    .delete(phishingCampaignsTable)
    .where(
      and(
        eq(phishingCampaignsTable.id, req.params.campaignId as string),
        eq(phishingCampaignsTable.customerId, customer.id),
      ),
    )
    .returning();
  if (!deleted) {
    res.status(404).json({ error: "Campanha não encontrada" });
    return;
  }
  res.sendStatus(204);
});

// Add targets to campaign
router.post(
  "/phishing/campaigns/:campaignId/targets",
  requireAuth,
  async (req, res): Promise<void> => {
    const parsed = z
      .object({
        employeeIds: z.array(z.string().uuid()).min(1),
        templateId: z.string().optional(),
      })
      .safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.message });
      return;
    }
    const customer = req.customer!;
    const [campaign] = await db
      .select()
      .from(phishingCampaignsTable)
      .where(
        and(
          eq(phishingCampaignsTable.id, req.params.campaignId as string),
          eq(phishingCampaignsTable.customerId, customer.id),
        ),
      )
      .limit(1);
    if (!campaign) {
      res.status(404).json({ error: "Campanha não encontrada" });
      return;
    }

    // só funcionários deste cliente, e sem repetir quem já é alvo
    const validos = await db.select({ id: phishingEmployeesTable.id }).from(phishingEmployeesTable)
      .where(and(eq(phishingEmployeesTable.customerId, customer.id), inArray(phishingEmployeesTable.id, parsed.data.employeeIds)));
    const jaAlvos = new Set((await db.select({ e: phishingCampaignTargetsTable.employeeId }).from(phishingCampaignTargetsTable)
      .where(eq(phishingCampaignTargetsTable.campaignId, campaign.id))).map((r) => r.e));
    const novos = validos.filter((v) => !jaAlvos.has(v.id));
    if (novos.length === 0) { res.status(201).json([]); return; }
    const templateId = parsed.data.templateId && !parsed.data.templateId.startsWith("builtin-") ? parsed.data.templateId : campaign.templateId;
    const rows = await db
      .insert(phishingCampaignTargetsTable)
      .values(novos.map((v) => ({ campaignId: campaign.id, employeeId: v.id, templateId: templateId ?? null })))
      .returning();
    res.status(201).json(rows);
  },
);

// Dispatch campaign (send emails)
router.post(
  "/phishing/campaigns/:campaignId/dispatch",
  requireAuth,
  requireAdminActor,
  async (req, res): Promise<void> => {
    const customer = req.customer!;

    const bodyParsed = z
      .object({ templateId: z.string().optional() })
      .safeParse(req.body);
    const campaignTemplateId = bodyParsed.data?.templateId;

    const [campaign] = await db
      .select()
      .from(phishingCampaignsTable)
      .where(
        and(
          eq(phishingCampaignsTable.id, req.params.campaignId as string),
          eq(phishingCampaignsTable.customerId, customer.id),
        ),
      )
      .limit(1);
    if (!campaign) {
      res.status(404).json({ error: "Campanha não encontrada" });
      return;
    }
    // rotina única de disparo (tela e CISO): lib/phishingDelivery.ts
    try {
      const r = await dispararCampanha(campaign.id, { templateId: campaignTemplateId, via: "audit" });
      await registrarDisparo({ campaignId: campaign.id, tenantId: campaign.tenantId, actorEmail: req.actorEmail, actorRole: req.actorRole, action: "dispatch", detail: { alvos: r.alvos, modo: r.modo } });
      res.json({ status: r.status, targetCount: r.alvos, remetente: r.remetente });
    } catch (e) {
      responderErro(res, e);
    }
  },
);

// Complete campaign
router.post(
  "/phishing/campaigns/:campaignId/complete",
  requireAuth,
  async (req, res): Promise<void> => {
    const customer = req.customer!;
    const [updated] = await db
      .update(phishingCampaignsTable)
      .set({ status: "completed", completedAt: new Date(), updatedAt: new Date() })
      .where(
        and(
          eq(phishingCampaignsTable.id, req.params.campaignId as string),
          eq(phishingCampaignsTable.customerId, customer.id),
        ),
      )
      .returning();
    if (!updated) {
      res.status(404).json({ error: "Campanha não encontrada" });
      return;
    }
    res.json(updated);
  },
);

// ─── Campaign HTML Report ─────────────────────────────────────────────────────

router.get(
  "/phishing/campaigns/:campaignId/report",
  requireAuth,
  async (req, res): Promise<void> => {
    const customer = req.customer!;
    const campaignId = req.params.campaignId as string;

    const [campaign] = await db
      .select({
        id: phishingCampaignsTable.id,
        customerId: phishingCampaignsTable.customerId,
        tenantId: phishingCampaignsTable.tenantId,
        tenantDisplayName: microsoftTenantsTable.displayName,
        name: phishingCampaignsTable.name,
        description: phishingCampaignsTable.description,
        status: phishingCampaignsTable.status,
        senderName: phishingCampaignsTable.senderName,
        senderEmail: phishingCampaignsTable.senderEmail,
        authorizationNote: phishingCampaignsTable.authorizationNote,
        startedAt: phishingCampaignsTable.startedAt,
        completedAt: phishingCampaignsTable.completedAt,
        createdAt: phishingCampaignsTable.createdAt,
        updatedAt: phishingCampaignsTable.updatedAt,
      })
      .from(phishingCampaignsTable)
      .leftJoin(microsoftTenantsTable, eq(phishingCampaignsTable.tenantId, microsoftTenantsTable.id))
      .where(and(eq(phishingCampaignsTable.id, campaignId), eq(phishingCampaignsTable.customerId, customer.id)))
      .limit(1);
    if (!campaign) { res.status(404).send("Campanha não encontrada"); return; }

    const targets = await db
      .select({
        id: phishingCampaignTargetsTable.id,
        employeeName: phishingEmployeesTable.name,
        employeeEmail: phishingEmployeesTable.email,
        employeeDepartment: phishingEmployeesTable.department,
        sentAt: phishingCampaignTargetsTable.sentAt,
        deliveryStatus: phishingCampaignTargetsTable.deliveryStatus,
      })
      .from(phishingCampaignTargetsTable)
      .innerJoin(phishingEmployeesTable, eq(phishingCampaignTargetsTable.employeeId, phishingEmployeesTable.id))
      .where(eq(phishingCampaignTargetsTable.campaignId, campaignId));

    const events = await db
      .select({
        targetId: phishingEventsTable.targetId,
        eventType: phishingEventsTable.eventType,
        humanVerified: phishingEventsTable.humanVerified,
        occurredAt: phishingEventsTable.occurredAt,
      })
      .from(phishingEventsTable)
      .where(inArray(phishingEventsTable.targetId, targets.map((t) => t.id)))
      .orderBy(phishingEventsTable.occurredAt);

    // All events — includes scanner/Safe Links signals (used for "detected" metrics).
    const eventsByTarget = new Map<string, Set<string>>();
    // Human-confirmed events only (humanVerified = true).
    const humanEventsByTarget = new Map<string, Set<string>>();
    // Timestamp of first human action (clicked, submitted, or reported).
    const actionAtByTarget = new Map<string, Date>();

    for (const e of events) {
      if (!eventsByTarget.has(e.targetId)) eventsByTarget.set(e.targetId, new Set());
      eventsByTarget.get(e.targetId)!.add(e.eventType);

      // "reported" is trusted regardless of humanVerified — it requires explicit navigation + button
      const trustAsHuman = e.humanVerified || e.eventType === "reported";
      if (trustAsHuman) {
        if (!humanEventsByTarget.has(e.targetId)) humanEventsByTarget.set(e.targetId, new Set());
        humanEventsByTarget.get(e.targetId)!.add(e.eventType);
        if (
          (e.eventType === "clicked" || e.eventType === "submitted" || e.eventType === "reported") &&
          !actionAtByTarget.has(e.targetId) &&
          e.occurredAt
        ) {
          actionAtByTarget.set(e.targetId, e.occurredAt as Date);
        }
      }
    }

    // Human-confirmed risk metrics.
    const humanClicked   = targets.filter((t) => { const evs = humanEventsByTarget.get(t.id); return evs?.has("clicked") || evs?.has("submitted"); }).length;
    const humanSubmitted = targets.filter((t) => humanEventsByTarget.get(t.id)?.has("submitted")).length;
    const humanReported  = targets.filter((t) => humanEventsByTarget.get(t.id)?.has("reported")).length;

    // Priority order (matches campaign-detail.tsx): submitted > clicked > reported > opened
    const getStatus = (targetId: string) => {
      const all   = eventsByTarget.get(targetId)   ?? new Set<string>();
      const human = humanEventsByTarget.get(targetId) ?? new Set<string>();
      if (human.has("submitted")) return { label: "Submeteu credenciais", color: "#c62828" };
      if (human.has("clicked"))   return { label: "Clicou no link",        color: "#e65100" };
      if (all.has("reported"))    return { label: "Reportou ao TI",        color: "#2e7d32" };
      if (all.has("sent"))        return { label: "Não clicou",            color: "#6b7280" };
      return                             { label: "Aguardando envio",      color: "#9ca3af" };
    };

    const total     = targets.length;
    const sent      = targets.filter((t) => t.sentAt).length;
    // Um conjunto só de números: ações humanas confirmadas. Sinais de scanner viram uma nota.
    const clicked   = humanClicked;
    const submitted = humanSubmitted;
    const reported  = humanReported;
    const conferidos = targets.filter((t) => t.deliveryStatus).length;
    const naCaixa   = targets.filter((t) => t.deliveryStatus === "Delivered" || t.deliveryStatus === "Expanded").length;
    const scannerCliques = targets.filter((t) => { const a = eventsByTarget.get(t.id); const h = humanEventsByTarget.get(t.id); return (a?.has("clicked") || a?.has("submitted")) && !(h?.has("clicked") || h?.has("submitted")); }).length;

    const fmtDate = (d: string | Date | null) =>
      d ? new Date(d).toLocaleDateString("pt-BR", { day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit" }) : "—";

    // Risk is based on HUMAN-confirmed clicks/submits only.
    const riskPct   = total > 0 ? Math.round((humanClicked / total) * 100) : 0;
    const riskLabel = riskPct >= 60 ? "Alto" : riskPct >= 30 ? "Médio" : riskPct > 0 ? "Baixo" : "Nenhum";
    const riskColor = riskPct >= 60 ? "#c62828" : riskPct >= 30 ? "#e65100" : riskPct > 0 ? "#f59e0b" : "#2e7d32";

    const logoSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 200" width="44" height="44" style="display:block">
<path d="M100 20 L170 50 V90 C170 140 140 175 100 190 C60 175 30 140 30 90 V50 L100 20 Z" fill="none" stroke="#fff" stroke-width="12" stroke-linejoin="round"/>
<rect x="75" y="100" width="50" height="35" rx="8" fill="#fff"/>
<path d="M85 100 V85 C85 75 115 75 115 85 V100" fill="none" stroke="#fff" stroke-width="12" stroke-linecap="round"/>
</svg>`;

    const statusLabel = campaign.status === "completed" ? "Concluída" : campaign.status === "active" ? "Ativa" : "Rascunho";

    // Confirmed risk actors (clicked or submitted) — human only.
    const riskActors = targets
      .filter((t) => { const evs = humanEventsByTarget.get(t.id); return evs?.has("clicked") || evs?.has("submitted"); })
      .map((t) => ({
        name: t.employeeName, email: t.employeeEmail,
        at: actionAtByTarget.get(t.id) ?? null,
        submitted: humanEventsByTarget.get(t.id)?.has("submitted") ?? false,
      }))
      .sort((a, b) => (a.at?.getTime() ?? 0) - (b.at?.getTime() ?? 0));

    // People who showed correct behavior (reported).
    const reporters = targets
      .filter((t) => eventsByTarget.get(t.id)?.has("reported"))
      .map((t) => ({ name: t.employeeName, email: t.employeeEmail, at: actionAtByTarget.get(t.id) ?? null }))
      .sort((a, b) => (a.at?.getTime() ?? 0) - (b.at?.getTime() ?? 0));

    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.send(`<!DOCTYPE html><html lang="pt-BR"><head><meta charset="utf-8">
<title>Relatório — ${esc(campaign.name)}</title>
<style>
*{box-sizing:border-box;margin:0;padding:0}
body{font-family:'Segoe UI',Arial,sans-serif;color:#1e293b;background:#fff;font-size:13px;line-height:1.5}
.page{max-width:860px;margin:0 auto;padding-bottom:40px}

/* ── Header ── */
.hdr{background:#0f2044;color:#fff;padding:22px 36px;display:flex;justify-content:space-between;align-items:center}
.hdr-left{display:flex;align-items:center;gap:14px}
.brand{font-size:18px;font-weight:800;letter-spacing:.5px}
.brand-sub{font-size:10px;color:#94a3b8;letter-spacing:2px;text-transform:uppercase;margin-top:2px}
.hdr-right{text-align:right;font-size:11px;color:#94a3b8}
.hdr-right strong{display:block;color:#e2e8f0;font-size:13px;margin-bottom:2px}

/* ── Campaign title bar ── */
.title-bar{background:#1e3a6e;color:#fff;padding:13px 36px;font-size:16px;font-weight:700}

/* ── Info grid ── */
.info-grid{display:grid;grid-template-columns:repeat(3,1fr);border-bottom:1px solid #e2e8f0}
.info-cell{padding:13px 20px;border-right:1px solid #e2e8f0}
.info-cell:last-child,.info-cell:nth-child(3){border-right:none}
.info-label{font-size:9px;letter-spacing:1.5px;text-transform:uppercase;color:#94a3b8;font-weight:700;margin-bottom:3px}
.info-value{font-size:12px;color:#1e293b;font-weight:600}

/* ── Section ── */
.sec{padding:22px 36px}
.sec+.sec{padding-top:0}
.sec-title{font-size:9px;letter-spacing:2px;text-transform:uppercase;color:#1e3a6e;font-weight:800;border-bottom:2px solid #1e3a6e;padding-bottom:5px;margin-bottom:14px}

/* ── Risk banner ── */
.risk-banner{display:flex;align-items:center;gap:16px;padding:14px 20px;border-radius:8px;margin-bottom:18px}
.risk-badge{font-size:16px;font-weight:800;color:#fff;padding:6px 18px;border-radius:6px;white-space:nowrap}
.risk-desc{font-size:12px;color:#475569;line-height:1.5}

/* ── Stats ── */
.stats{display:grid;grid-template-columns:repeat(5,1fr);gap:10px}
.stat{border:1px solid #e2e8f0;border-radius:8px;padding:14px 8px;text-align:center}
.stat-n{font-size:28px;font-weight:800;line-height:1}
.stat-l{font-size:10px;color:#64748b;margin-top:3px;font-weight:500}

/* ── Alert boxes ── */
.alert-box{border-radius:8px;padding:14px 18px;margin-bottom:12px}
.alert-red{border:1px solid #fca5a5;background:#fef2f2}
.alert-green{border:1px solid #86efac;background:#f0fdf4}
.alert-blue{border:1px solid #bae6fd;background:#f0f9ff}
.alert-head{font-size:13px;font-weight:700;margin-bottom:8px}
.alert-red .alert-head{color:#991b1b}
.alert-green .alert-head{color:#166534}
.alert-blue .alert-head{color:#075985}
.alert-list{list-style:none;display:flex;flex-direction:column;gap:5px}
.alert-list li{display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:12px;padding:5px 10px;background:#fff;border-radius:5px}
.al-name{font-weight:700;color:#1e293b;min-width:80px}
.al-mail{color:#64748b;flex:1}
.al-tag{padding:2px 10px;border-radius:20px;font-size:10px;font-weight:700;white-space:nowrap}
.tag-crit{background:#fde8e8;color:#b91c1c}
.tag-high{background:#fff3e0;color:#c2410c}
.tag-good{background:#dcfce7;color:#15803d}
.al-time{color:#64748b;font-size:11px;font-variant-numeric:tabular-nums;white-space:nowrap}

/* ── Note ── */
.note{font-size:11px;color:#94a3b8;margin-top:6px;font-style:italic}

/* ── Human metrics row ── */
.hm-row{display:grid;grid-template-columns:repeat(4,1fr);gap:10px;margin-top:14px}
.hm-card{border-radius:6px;padding:10px 14px;text-align:center}
.hm-n{font-size:22px;font-weight:800;line-height:1}
.hm-l{font-size:10px;margin-top:3px;font-weight:500}
.hm-risk{border:1px solid #fecaca;background:#fef2f2}
.hm-risk .hm-n{color:#b91c1c}
.hm-risk .hm-l{color:#ef4444}
.hm-good{border:1px solid #86efac;background:#f0fdf4}
.hm-good .hm-n{color:#16a34a}
.hm-good .hm-l{color:#22c55e}
.hm-neutral{border:1px solid #e2e8f0;background:#f8fafc}
.hm-neutral .hm-n{color:#475569}
.hm-neutral .hm-l{color:#94a3b8}

/* ── Table ── */
table{width:100%;border-collapse:collapse;font-size:12px}
thead th{padding:9px 12px;text-align:left;font-size:9px;letter-spacing:1px;text-transform:uppercase;color:#94a3b8;font-weight:700;border-bottom:2px solid #e2e8f0;background:#f8fafc}
tbody td{padding:10px 12px;border-bottom:1px solid #f1f5f9;vertical-align:middle}
tbody tr:last-child td{border-bottom:none}
.badge{display:inline-block;padding:3px 11px;border-radius:20px;font-size:11px;font-weight:600}

/* ── Footer ── */
.conf-box{margin:0 36px;padding:11px 14px;background:#fefce8;border:1px solid #fde047;border-radius:6px;font-size:11px;color:#713f12}
.footer{display:flex;justify-content:space-between;padding:14px 36px;border-top:1px solid #e2e8f0;margin-top:20px;font-size:11px;color:#94a3b8}

@media print{
  .no-print{display:none!important}
  body{-webkit-print-color-adjust:exact;print-color-adjust:exact}
  .hdr,.title-bar{-webkit-print-color-adjust:exact;print-color-adjust:exact}
  .risk-banner,.alert-box,.hm-card,.stat{-webkit-print-color-adjust:exact;print-color-adjust:exact}
}
</style></head><body><div class="page">

<!-- HEADER -->
<div class="hdr">
  <div class="hdr-left">
    ${logoSvg}
    <div>
      <div class="brand">Winner Tecnologia</div>
      <div class="brand-sub">WNR Audit · Segurança da Informação</div>
    </div>
  </div>
  <div class="hdr-right">
    <strong>Relatório de Campanha de Phishing Simulado</strong>
    Gerado em ${fmtDate(new Date())}
    <button onclick="window.print()" class="no-print" style="display:block;margin-top:8px;padding:5px 14px;background:#334155;color:#fff;border:none;border-radius:4px;cursor:pointer;font-size:11px;margin-left:auto">🖨️ Imprimir / PDF</button>
  </div>
</div>

<!-- TITLE BAR -->
<div class="title-bar">Phishing Simulado — ${esc(campaign.name)}</div>

<!-- INFO GRID -->
<div class="info-grid">
  <div class="info-cell"><div class="info-label">Cliente</div><div class="info-value">${esc(campaign.tenantDisplayName ?? "—")}</div></div>
  <div class="info-cell"><div class="info-label">Status</div><div class="info-value">${statusLabel}</div></div>
  <div class="info-cell"><div class="info-label">Remetente simulado</div><div class="info-value">${esc(campaign.senderName)} &lt;${esc(campaign.senderEmail)}&gt;</div></div>
  <div class="info-cell"><div class="info-label">Início</div><div class="info-value">${fmtDate(campaign.startedAt)}</div></div>
  <div class="info-cell"><div class="info-label">Conclusão</div><div class="info-value">${fmtDate(campaign.completedAt)}</div></div>
  <div class="info-cell"><div class="info-label">Total de alvos</div><div class="info-value">${total} funcionário(s)</div></div>
</div>

<!-- RESULTADOS -->
<div class="sec">
  <div class="sec-title">Resultados da Campanha</div>

  <!-- Risk banner -->
  <div class="risk-banner" style="background:${riskColor}12;border:1px solid ${riskColor}40">
    <span class="risk-badge" style="background:${riskColor}">${riskLabel}</span>
    <div class="risk-desc">
      <strong>${humanClicked} de ${total} funcionário(s)</strong> clicaram no link ou submeteram credenciais (ações humanas confirmadas, sem scanner).<br>
      ${humanReported > 0 ? `<strong>${humanReported} funcionário(s) reportaram</strong> o e-mail suspeito ao TI — comportamento correto esperado.` : "Nenhum funcionário reportou o e-mail ao TI."}
    </div>
  </div>

  <!-- Stats row -->
  <div class="stats">
    <div class="stat"><div class="stat-n">${sent}</div><div class="stat-l">Enviados</div></div>
    <div class="stat"><div class="stat-n" style="color:#1565c0">${conferidos ? naCaixa : "—"}</div><div class="stat-l">Na caixa de entrada</div></div>
    <div class="stat"><div class="stat-n" style="color:#e65100">${clicked}</div><div class="stat-l">Clicaram</div></div>
    <div class="stat"><div class="stat-n" style="color:#c62828">${submitted}</div><div class="stat-l">Digitaram a senha</div></div>
    <div class="stat"><div class="stat-n" style="color:#16a34a">${reported}</div><div class="stat-l">Reportaram</div></div>
  </div>
  <p class="note">Contamos só ações de pessoas (interação real na página).${scannerCliques ? ` ${scannerCliques} acesso(s) automático(s) de filtro de segurança foram descartados.` : ""}${conferidos ? ` Entrega conferida no Microsoft 365 do cliente: ${naCaixa} de ${conferidos} na caixa de entrada.` : ""}</p>

  <!-- Risk actors -->
  ${riskActors.length > 0 ? `
  <div class="alert-box alert-red" style="margin-top:16px">
    <div class="alert-head">⚠️ Ações de risco confirmadas (${riskActors.length})</div>
    <ul class="alert-list">${riskActors.map((c) => `
      <li>
        <span class="al-name">${esc(c.name)}</span>
        <span class="al-mail">${esc(c.email)}</span>
        <span class="al-tag ${c.submitted ? "tag-crit" : "tag-high"}">${c.submitted ? "Submeteu credenciais" : "Clicou no link"}</span>
        <span class="al-time">${c.at ? fmtDate(c.at) : "—"}</span>
      </li>`).join("")}
    </ul>
  </div>` : `
  <div class="alert-box alert-blue" style="margin-top:16px">
    <div class="alert-head">✓ Nenhum funcionário clicou no link</div>
    <div style="font-size:12px;color:#075985">Acessos automáticos de filtros de segurança não contam como clique.</div>
  </div>`}

  <!-- Reporters -->
  ${reporters.length > 0 ? `
  <div class="alert-box alert-green">
    <div class="alert-head">✓ Funcionários que reportaram corretamente (${reporters.length})</div>
    <ul class="alert-list">${reporters.map((r) => `
      <li>
        <span class="al-name">${esc(r.name)}</span>
        <span class="al-mail">${esc(r.email)}</span>
        <span class="al-tag tag-good">Reportou ao TI</span>
        <span class="al-time">${r.at ? fmtDate(r.at) : "—"}</span>
      </li>`).join("")}
    </ul>
  </div>` : ""}
</div>

<!-- DETALHAMENTO -->
<div class="sec">
  <div class="sec-title">Detalhamento por Funcionário</div>
  <table>
    <thead>
      <tr>
        <th>#</th><th>Nome</th><th>E-mail</th><th>Departamento</th>
        <th>Resultado</th><th>Entrega</th><th>Enviado em</th><th>Ação em</th>
      </tr>
    </thead>
    <tbody>${targets.map((t, i) => {
      const s = getStatus(t.id);
      const actionAt = actionAtByTarget.get(t.id) ?? null;
      return `<tr>
        <td style="color:#cbd5e1;font-size:11px">${i + 1}</td>
        <td style="font-weight:600">${esc(t.employeeName)}</td>
        <td style="color:#64748b">${esc(t.employeeEmail)}</td>
        <td style="color:#64748b">${esc(t.employeeDepartment ?? "—")}</td>
        <td><span class="badge" style="background:${s.color}18;color:${s.color}">${s.label}</span></td>
        <td style="color:#64748b;font-size:11px">${t.deliveryStatus ? esc(ROTULO_ENTREGA[t.deliveryStatus] ?? t.deliveryStatus) : "—"}</td>
        <td style="color:#94a3b8;font-size:11px">${t.sentAt ? fmtDate(t.sentAt) : "—"}</td>
        <td style="font-size:11px${actionAt ? ";color:#c62828;font-weight:600" : ";color:#cbd5e1"}">${actionAt ? fmtDate(actionAt) : "—"}</td>
      </tr>`;
    }).join("")}</tbody>
  </table>
</div>

<!-- CONFIDENTIALITY -->
<div class="conf-box">
  <strong>Confidencial:</strong> Este relatório é destinado exclusivamente ao cliente solicitante e não deve ser reproduzido ou distribuído sem autorização prévia. Campanha de phishing simulado realizada pela Winner Tecnologia.
</div>

<!-- FOOTER -->
<div class="footer">
  <div><strong>Winner Tecnologia</strong> · WNR Audit</div>
  <div>Gerado automaticamente em ${fmtDate(new Date())}</div>
</div>

</div></body></html>`);
  },
);

// ─── Tracking (public — no auth) ─────────────────────────────────────────────

// User-Agent fragments of known e-mail security scanners / link detonators.
const SCANNER_UA_PATTERNS = [
  "microsoft office", "skypeuripreview", "msoffice", "ms-office", "office365", "msnbot", "bingpreview",
  "python-requests", "python/", "curl/", "wget/", "go-http-client",
  "java/", "okhttp/", "libwww-perl", "axios/", "node-fetch", "got (",
  "headlesschrome", "headless", "phantomjs", "slurp", "proofpoint",
  "mimecast", "barracuda", "symantec", "forcepoint", "trendmicro",
  "cisco", "ironport", "fireeye", "urldefense", "safelinks",
];

// Faixas dos servidores de e-mail da Microsoft (Exchange Online Protection), de onde vêm
// as checagens automáticas de link e imagem. Antes era uma lista de prefixos amplos
// ("104.", "13.", "20.", "52."...) que pegava a Cloudflare, AWS e Azure inteiros: um clique
// real vindo de iCloud Private Relay/WARP (104.x, 172.6x) era descartado como scanner.
// O sinal principal de pessoa é a interação na página; o IP só rebaixa.
const MICROSOFT_EOP_CIDRS = ["40.92.0.0/15", "40.107.0.0/16", "52.100.0.0/14", "104.47.0.0/17", "40.93.0.0/16", "40.94.0.0/16", "52.238.78.88/32"];

function ipNaFaixa(ip: string, cidr: string): boolean {
  const [rede, bitsTxt] = cidr.split("/");
  const n = (x: string) => x.split(".").reduce((a, o) => (a << 8) + Number(o), 0) >>> 0;
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(ip)) return false;
  const bits = Number(bitsTxt);
  const mascara = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
  return (n(ip) & mascara) === (n(rede!) & mascara);
}

function normalizeIp(ip: string | undefined): string {
  if (!ip) return "";
  // Strip IPv6-mapped IPv4 prefix and any port suffix.
  return ip.replace(/^::ffff:/i, "").replace(/:\d+$/, "").trim();
}

function looksLikeMicrosoftScanner(ip: string | undefined, ua: string | undefined): boolean {
  const cleanIp = normalizeIp(ip);
  const uaLower = (ua ?? "").toLowerCase();
  const uaMatch = SCANNER_UA_PATTERNS.some((p) => uaLower.includes(p));
  const ipMatch = cleanIp !== "" && MICROSOFT_EOP_CIDRS.some((c) => ipNaFaixa(cleanIp, c));
  return uaMatch || ipMatch;
}

/**
 * Records a tracking event. Instead of discarding scanner-triggered hits, we
 * STORE every event but tag it with `humanVerified`:
 *   - false → detected signal that may have been generated by a scanner / Safe
 *     Links detonation / Outlook image proxy (kept for the "detected" metrics).
 *   - true  → confirmed real human: the client proved a genuine interaction AND
 *     the origin is not a known scanner / Microsoft datacenter IP and did not
 *     arrive implausibly fast.
 *
 * This makes the two dimensions explicit and lets the report show a separate
 * "Ações Humanas Confirmadas" block next to the raw metrics.
 *
 * `clientHumanClaim` is the interaction proof coming from the training SPA
 * (genuine pointer/scroll/key/touch). Server-side signals can only DEMOTE it,
 * never promote — so a scanner claiming humanity is still recorded as false.
 */
export async function recordEvent(
  token: string,
  eventType: "opened" | "clicked" | "submitted" | "reported",
  metadata?: Record<string, unknown>,
  clientHumanClaim = false,
) {
  const [target] = await db
    .select()
    .from(phishingCampaignTargetsTable)
    .where(eq(phishingCampaignTargetsTable.trackingToken, token))
    .limit(1);
  if (!target) return null;

  const rawUA = (metadata?.ua as string | undefined) ?? "";
  const ip = metadata?.ip as string | undefined;
  const isKnownScanner = looksLikeMicrosoftScanner(ip, rawUA);
  const msSinceSent = target.sentAt
    ? Date.now() - new Date(target.sentAt).getTime()
    : Infinity;
  const isTooFast = msSinceSent < 10_000;

  // Human only when the client proved interaction AND nothing server-side
  // contradicts it. Scanners/detonation get recorded with humanVerified=false.
  const humanVerified = clientHumanClaim && !isKnownScanner && !isTooFast;

  const enrichedMeta = {
    ...(metadata ?? {}),
    ip: normalizeIp(ip),
    isKnownScanner,
    msSinceSent,
    humanVerified,
  };

  if (!humanVerified) {
    logger.info(
      { token, eventType, ua: rawUA, ip: normalizeIp(ip), msSinceSent, isKnownScanner, clientHumanClaim },
      "Event recorded as detected (not human-confirmed)",
    );
  }

  // Idempotent per (target, eventType). If a later event upgrades the confidence
  // from detected → human-confirmed, we promote the existing row instead of
  // inserting a duplicate.
  const [existing] = await db
    .select({ id: phishingEventsTable.id, humanVerified: phishingEventsTable.humanVerified })
    .from(phishingEventsTable)
    .where(
      and(
        eq(phishingEventsTable.targetId, target.id),
        eq(phishingEventsTable.eventType, eventType),
      ),
    )
    .limit(1);

  if (!existing) {
    await db.insert(phishingEventsTable).values({
      targetId: target.id,
      eventType,
      humanVerified,
      metadata: enrichedMeta,
    });
  } else if (humanVerified && !existing.humanVerified) {
    await db
      .update(phishingEventsTable)
      .set({ humanVerified: true, metadata: enrichedMeta })
      .where(eq(phishingEventsTable.id, existing.id));
  }

  return target;
}

// Tracking pixel — opened
router.get("/phishing/track/:token/open", async (req, res): Promise<void> => {
  const token = req.params.token as string;
  // A pixel load can never prove a human (Outlook/Defender prefetch it), so the
  // open is always recorded as detected-only (humanVerified stays false).
  await recordEvent(token, "opened", { ip: req.ip, ua: req.headers["user-agent"] }, false).catch(
    () => {},
  );
  // Return 1x1 transparent GIF
  const gif = Buffer.from(
    "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7",
    "base64",
  );
  res.set({ "Content-Type": "image/gif", "Cache-Control": "no-store" });
  res.send(gif);
});

// Tracking click — redirect to capture page (fake login form).
// The capture page records "submitted" only when the user fills and submits the form.
// Scanners follow this redirect but do not interact with the form inside the SPA.
router.get("/phishing/track/:token/click", async (req, res): Promise<void> => {
  const basePath = process.env.BASE_PATH ?? "/audit/";
  res.redirect(302, `${basePath}phishing/capture/${encodeURIComponent(req.params.token as string)}`);
});

// Capture page style info — public, no auth required.
// Returns the visual style the capture page should use based on the campaign template.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

router.get("/phishing/capture-info/:token", async (req, res): Promise<void> => {
  // Token malformado respondia 500 (cast uuid falhava). Valida antes: 404 limpo.
  if (!UUID_RE.test(req.params.token as string)) { res.status(404).json({ error: "Token inválido" }); return; }
  const [row] = await db
    .select({ metadata: phishingEventsTable.metadata })
    .from(phishingEventsTable)
    .innerJoin(
      phishingCampaignTargetsTable,
      eq(phishingEventsTable.targetId, phishingCampaignTargetsTable.id),
    )
    .where(
      and(
        eq(phishingCampaignTargetsTable.trackingToken, req.params.token as string),
        eq(phishingEventsTable.eventType, "sent"),
      ),
    )
    .limit(1);
  const style = (row?.metadata as { captureStyle?: string } | null)?.captureStyle ?? "generic";
  res.json({ style });
});

// Training SPA arrived — records opened + clicked.
// NOTE: Safe Links detonation executes JS, so "JS ran" is NOT proof of a human.
// The SPA only calls this after a genuine interaction and sends humanVerified.
// We enforce the scanner/human check here (requireHuman) so sandbox detonations
// that reach this endpoint without interaction are rejected.
router.post("/phishing/track/:token/arrived", async (req, res): Promise<void> => {
  const token = req.params.token as string;
  const clientHumanClaim = (req.body?.humanVerified === true);
  const base = { ip: req.ip, ua: req.headers["user-agent"], via: "training-spa" };
  // Both events carry the same human claim; recordEvent demotes it if the origin
  // looks like a scanner. The click landing implies the mail was opened.
  await recordEvent(token, "opened",  base, clientHumanClaim).catch(() => {});
  await recordEvent(token, "clicked", base, clientHumanClaim).catch(() => {});
  res.json({ ok: true });
});

// First keystroke in capture-page form — proves a human reached and typed into the
// fake login form. Scanners follow the /click redirect but never type in form fields.
router.post("/phishing/track/:token/interact", async (req, res): Promise<void> => {
  const token = req.params.token as string;
  const clientHumanClaim = (req.body?.humanVerified === true);
  const base = { ip: req.ip, ua: req.headers["user-agent"], via: "capture-page" };
  // Typing in the form proves the email was opened and the link was clicked.
  await recordEvent(token, "opened",  base, clientHumanClaim).catch(() => {});
  await recordEvent(token, "clicked", base, clientHumanClaim).catch(() => {});
  res.json({ ok: true });
});

// Report as phishing via email link — redirects to training SPA with action=report.
// Events (opened + reported) are recorded by the SPA's useEffect via POST /report.
// Scanners follow this redirect but cannot execute JavaScript, so no false events.
router.get("/phishing/track/:token/report-email", async (req, res): Promise<void> => {
  const basePath = process.env.BASE_PATH ?? "/audit/";
  res.redirect(302, `${basePath}phishing/training/${encodeURIComponent(req.params.token as string)}?action=report`);
});

// Report as phishing (called from training SPA). The report footer link is also
// followed by Safe Links, so we apply the same scanner/human check here.
router.post("/phishing/track/:token/report", async (req, res): Promise<void> => {
  const token = req.params.token as string;
  const clientHumanClaim = (req.body?.humanVerified === true);
  const base = { ip: req.ip, ua: req.headers["user-agent"], via: "training-spa" };
  // Reaching this from a real human means the email was opened — record both.
  await recordEvent(token, "opened",   base, clientHumanClaim).catch(() => {});
  await recordEvent(token, "reported", base, clientHumanClaim).catch(() => {});
  res.json({ message: "Obrigado por reportar. Isso é exatamente o que esperamos de você!" });
});

// Submit credentials (record event only — never store credentials)
router.post("/phishing/track/:token/submit", async (req, res): Promise<void> => {
  const token = req.params.token as string;
  // Submitting a form requires human input; treat as a human claim (still demoted
  // server-side if the origin is a known scanner / Microsoft datacenter IP).
  await recordEvent(token, "submitted", {
    ip: req.ip,
    ua: req.headers["user-agent"],
    fieldsReceived: Object.keys(req.body ?? {}),
  }, true).catch(() => {});

  // Find the first built-in awareness module to redirect to
  const [module] = await db
    .select({ id: awarenessModulesTable.id })
    .from(awarenessModulesTable)
    .where(eq(awarenessModulesTable.isBuiltIn, true))
    .limit(1);

  const basePath = process.env.BASE_PATH ?? "/audit/";
  if (module) {
    res.redirect(302, `${basePath}phishing/training/${token}?module=${module.id}`);
  } else {
    res.redirect(302, `${basePath}phishing/training/${token}`);
  }
});

// Get target info by token (for training page)
router.get("/phishing/training/:token", async (req, res): Promise<void> => {
  const token = req.params.token as string;
  const [target] = await db
    .select({
      campaignId: phishingCampaignTargetsTable.campaignId,
      employeeName: phishingEmployeesTable.name,
    })
    .from(phishingCampaignTargetsTable)
    .innerJoin(
      phishingEmployeesTable,
      eq(phishingCampaignTargetsTable.employeeId, phishingEmployeesTable.id),
    )
    .where(eq(phishingCampaignTargetsTable.trackingToken, token))
    .limit(1);

  if (!target) {
    res.status(404).json({ error: "Token inválido" });
    return;
  }

  const modules = await db
    .select()
    .from(awarenessModulesTable)
    .where(eq(awarenessModulesTable.isBuiltIn, true))
    .orderBy(awarenessModulesTable.createdAt);

  res.json({ employeeName: target.employeeName, modules });
});

// Training completion — public: the employee opens the training page without
// logging into the Audit, so the tracking token identifies who completed it.
router.post("/phishing/training/:token/complete", async (req, res): Promise<void> => {
  const parsed = z
    .object({
      token: z.string().uuid(),
      moduleId: z.string().uuid(),
      score: z.number().int().min(0).max(100).optional(),
    })
    .safeParse({ ...req.body, token: req.params.token });
  if (!parsed.success) {
    res.status(400).json({ error: "Dados inválidos" });
    return;
  }
  const { token, moduleId, score } = parsed.data;

  const [target] = await db
    .select({ employeeId: phishingCampaignTargetsTable.employeeId })
    .from(phishingCampaignTargetsTable)
    .where(eq(phishingCampaignTargetsTable.trackingToken, token))
    .limit(1);
  if (!target) {
    res.status(404).json({ error: "Token inválido" });
    return;
  }

  // Only the built-in modules shown on the training page can be completed here
  const [module] = await db
    .select({ id: awarenessModulesTable.id })
    .from(awarenessModulesTable)
    .where(and(eq(awarenessModulesTable.id, moduleId), eq(awarenessModulesTable.isBuiltIn, true)))
    .limit(1);
  if (!module) {
    res.status(404).json({ error: "Módulo não encontrado" });
    return;
  }

  // One completion per employee and module; a retake only updates the score
  const [existing] = await db
    .select({ id: awarenessCompletionsTable.id })
    .from(awarenessCompletionsTable)
    .where(
      and(
        eq(awarenessCompletionsTable.employeeId, target.employeeId),
        eq(awarenessCompletionsTable.moduleId, moduleId),
      ),
    )
    .limit(1);
  if (existing) {
    if (score !== undefined) {
      await db
        .update(awarenessCompletionsTable)
        .set({ score, completedAt: new Date() })
        .where(eq(awarenessCompletionsTable.id, existing.id));
    }
    res.json({ ok: true });
    return;
  }

  await db.insert(awarenessCompletionsTable).values({
    employeeId: target.employeeId,
    moduleId,
    score: score ?? null,
  });
  res.status(201).json({ ok: true });
});

export default router;
