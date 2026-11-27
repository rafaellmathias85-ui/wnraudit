import { Router, type IRouter } from "express";
import { and, eq, desc } from "drizzle-orm";
import {
  db,
  microsoftTenantsTable,
  policiesTable,
  policyRunsTable,
  actionPlansTable,
  actionPlanItemsTable,
} from "@workspace/db";
import { requireAuth } from "../middlewares/requireAuth";
import {
  runPolicy,
  submitActionPlan,
  approveActionPlan,
  rejectActionPlan,
  cancelActionPlan,
  executeActionPlan,
} from "../lib/governance/policyEngine";
import { logger } from "../lib/logger";

const router: IRouter = Router();

async function resolveTenant(customerId: string, tenantId: string) {
  const [tenant] = await db
    .select()
    .from(microsoftTenantsTable)
    .where(and(eq(microsoftTenantsTable.id, tenantId), eq(microsoftTenantsTable.customerId, customerId)))
    .limit(1);
  return tenant;
}

async function resolvePolicyForCustomer(customerId: string, policyId: string) {
  const [row] = await db
    .select({ policy: policiesTable })
    .from(policiesTable)
    .innerJoin(microsoftTenantsTable, eq(microsoftTenantsTable.id, policiesTable.microsoftTenantId))
    .where(and(eq(policiesTable.id, policyId), eq(microsoftTenantsTable.customerId, customerId)))
    .limit(1);
  return row?.policy;
}

async function resolvePlanForCustomer(customerId: string, planId: string) {
  const [row] = await db
    .select({ plan: actionPlansTable })
    .from(actionPlansTable)
    .innerJoin(microsoftTenantsTable, eq(microsoftTenantsTable.id, actionPlansTable.microsoftTenantId))
    .where(and(eq(actionPlansTable.id, planId), eq(microsoftTenantsTable.customerId, customerId)))
    .limit(1);
  return row?.plan;
}

// GET /governance/tenants/:tenantId/policies
router.get("/governance/tenants/:tenantId/policies", requireAuth, async (req, res): Promise<void> => {
  const customer = req.customer!;
  const tenant = await resolveTenant(customer.id, req.params.tenantId as string);
  if (!tenant) { res.status(404).json({ error: "Tenant não encontrado" }); return; }

  const policies = await db
    .select()
    .from(policiesTable)
    .where(eq(policiesTable.microsoftTenantId, tenant.id))
    .orderBy(desc(policiesTable.createdAt));
  res.json(policies);
});

// POST /governance/tenants/:tenantId/policies
// Toda política nasce em modo "somente_relatorio" — mudar isso é uma ação
// separada e explícita via PATCH, nunca na criação (ver 3.2 do documento).
router.post("/governance/tenants/:tenantId/policies", requireAuth, async (req, res): Promise<void> => {
  const customer = req.customer!;
  const tenant = await resolveTenant(customer.id, req.params.tenantId as string);
  if (!tenant) { res.status(404).json({ error: "Tenant não encontrado" }); return; }

  const { domain, code, name, description, config } = req.body as {
    domain?: string;
    code?: string;
    name?: string;
    description?: string;
    config?: Record<string, unknown>;
  };
  if (!domain || !code || !name) { res.status(400).json({ error: "domain, code e name são obrigatórios" }); return; }

  const [policy] = await db
    .insert(policiesTable)
    .values({
      microsoftTenantId: tenant.id,
      domain,
      code,
      name,
      description: description ?? null,
      config: config ?? {},
      mode: "somente_relatorio",
      createdBy: customer.email ?? customer.id,
    })
    .returning();

  res.status(201).json(policy);
});

// PATCH /governance/policies/:id  { mode?, enabled?, config?, description? }
router.patch("/governance/policies/:id", requireAuth, async (req, res): Promise<void> => {
  const customer = req.customer!;
  const policy = await resolvePolicyForCustomer(customer.id, req.params.id as string);
  if (!policy) { res.status(404).json({ error: "Política não encontrada" }); return; }

  const { mode, enabled, config, description } = req.body as {
    mode?: string;
    enabled?: boolean;
    config?: Record<string, unknown>;
    description?: string;
  };
  if (mode !== undefined && mode !== "somente_relatorio" && mode !== "simulacao" && mode !== "aplicar") {
    res.status(400).json({ error: "mode inválido" });
    return;
  }

  const updates: Record<string, unknown> = { updatedAt: new Date() };
  if (mode !== undefined) updates.mode = mode;
  if (enabled !== undefined) updates.enabled = enabled;
  if (config !== undefined) updates.config = config;
  if (description !== undefined) updates.description = description;

  await db.update(policiesTable).set(updates).where(eq(policiesTable.id, policy.id));
  logger.info({ policyId: policy.id, updates: { mode, enabled } }, "Política de governança atualizada");
  res.json({ ok: true });
});

// POST /governance/policies/:id/run
router.post("/governance/policies/:id/run", requireAuth, async (req, res): Promise<void> => {
  const customer = req.customer!;
  const policy = await resolvePolicyForCustomer(customer.id, req.params.id as string);
  if (!policy) { res.status(404).json({ error: "Política não encontrada" }); return; }

  try {
    const result = await runPolicy(policy.id);
    res.json(result);
  } catch (err) {
    const message = err instanceof Error ? err.message : "Falha desconhecida ao executar política";
    res.status(422).json({ error: message });
  }
});

// GET /governance/policies/:id/runs
router.get("/governance/policies/:id/runs", requireAuth, async (req, res): Promise<void> => {
  const customer = req.customer!;
  const policy = await resolvePolicyForCustomer(customer.id, req.params.id as string);
  if (!policy) { res.status(404).json({ error: "Política não encontrada" }); return; }

  const runs = await db
    .select()
    .from(policyRunsTable)
    .where(eq(policyRunsTable.policyId, policy.id))
    .orderBy(desc(policyRunsTable.startedAt));
  res.json(runs);
});

// GET /governance/action-plans/:id
router.get("/governance/action-plans/:id", requireAuth, async (req, res): Promise<void> => {
  const customer = req.customer!;
  const plan = await resolvePlanForCustomer(customer.id, req.params.id as string);
  if (!plan) { res.status(404).json({ error: "Plano de ação não encontrado" }); return; }

  const items = await db.select().from(actionPlanItemsTable).where(eq(actionPlanItemsTable.actionPlanId, plan.id));
  res.json({ plan, items });
});

// GET /governance/tenants/:tenantId/action-plans — lista pra tela de aprovação
router.get("/governance/tenants/:tenantId/action-plans", requireAuth, async (req, res): Promise<void> => {
  const customer = req.customer!;
  const tenant = await resolveTenant(customer.id, req.params.tenantId as string);
  if (!tenant) { res.status(404).json({ error: "Tenant não encontrado" }); return; }

  const plans = await db
    .select()
    .from(actionPlansTable)
    .where(eq(actionPlansTable.microsoftTenantId, tenant.id))
    .orderBy(desc(actionPlansTable.createdAt));
  res.json(plans);
});

router.post("/governance/action-plans/:id/submit", requireAuth, async (req, res): Promise<void> => {
  const customer = req.customer!;
  const plan = await resolvePlanForCustomer(customer.id, req.params.id as string);
  if (!plan) { res.status(404).json({ error: "Plano de ação não encontrado" }); return; }
  try {
    await submitActionPlan(plan.id);
    res.json({ ok: true });
  } catch (err) {
    res.status(409).json({ error: err instanceof Error ? err.message : "Falha ao submeter plano" });
  }
});

// POST /governance/action-plans/:id/approve { justification? }
// Aprovação feita aqui no painel do técnico — a aprovação via Helpdesk
// (e-mail pro gestor do cliente) é a Fase 3, ainda não construída.
router.post("/governance/action-plans/:id/approve", requireAuth, async (req, res): Promise<void> => {
  const customer = req.customer!;
  const plan = await resolvePlanForCustomer(customer.id, req.params.id as string);
  if (!plan) { res.status(404).json({ error: "Plano de ação não encontrado" }); return; }
  const { justification } = req.body as { justification?: string };
  try {
    await approveActionPlan(plan.id, customer.email ?? customer.id, justification);
    logger.info({ planId: plan.id, approvedBy: customer.email }, "Plano de ação aprovado");
    res.json({ ok: true });
  } catch (err) {
    res.status(409).json({ error: err instanceof Error ? err.message : "Falha ao aprovar plano" });
  }
});

router.post("/governance/action-plans/:id/reject", requireAuth, async (req, res): Promise<void> => {
  const customer = req.customer!;
  const plan = await resolvePlanForCustomer(customer.id, req.params.id as string);
  if (!plan) { res.status(404).json({ error: "Plano de ação não encontrado" }); return; }
  try {
    await rejectActionPlan(plan.id, customer.email ?? customer.id);
    res.json({ ok: true });
  } catch (err) {
    res.status(409).json({ error: err instanceof Error ? err.message : "Falha ao rejeitar plano" });
  }
});

router.post("/governance/action-plans/:id/cancel", requireAuth, async (req, res): Promise<void> => {
  const customer = req.customer!;
  const plan = await resolvePlanForCustomer(customer.id, req.params.id as string);
  if (!plan) { res.status(404).json({ error: "Plano de ação não encontrado" }); return; }
  try {
    await cancelActionPlan(plan.id);
    res.json({ ok: true });
  } catch (err) {
    res.status(409).json({ error: err instanceof Error ? err.message : "Falha ao cancelar plano" });
  }
});

router.post("/governance/action-plans/:id/execute", requireAuth, async (req, res): Promise<void> => {
  const customer = req.customer!;
  const plan = await resolvePlanForCustomer(customer.id, req.params.id as string);
  if (!plan) { res.status(404).json({ error: "Plano de ação não encontrado" }); return; }
  try {
    const result = await executeActionPlan(plan.id);
    logger.info({ planId: plan.id, ...result }, "Plano de ação executado");
    res.json(result);
  } catch (err) {
    res.status(409).json({ error: err instanceof Error ? err.message : "Falha ao executar plano" });
  }
});

export default router;
