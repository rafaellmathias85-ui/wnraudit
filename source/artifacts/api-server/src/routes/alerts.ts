import { Router, type IRouter } from "express";
import { and, desc, eq } from "drizzle-orm";
import { z } from "zod";
import {
  db,
  alertsTable,
  alertPoliciesTable,
  tenantAlertSettingsTable,
  microsoftTenantsTable,
} from "@workspace/db";
import { requireAuth } from "../middlewares/requireAuth";
import { logger } from "../lib/logger";

const router: IRouter = Router();

// GET /alerts?tenantId=&severity=&status=
router.get("/alerts", requireAuth, async (req, res): Promise<void> => {
  const customer = req.customer!;
  const { tenantId, severity, status } = req.query as Record<string, string | undefined>;

  const conditions = [eq(alertsTable.customerId, customer.id)];
  if (tenantId) conditions.push(eq(alertsTable.microsoftTenantId, tenantId));
  if (severity) conditions.push(eq(alertsTable.severity, severity as "low" | "medium" | "high" | "critical"));
  if (status) conditions.push(eq(alertsTable.status, status as "new" | "monitoring" | "confirmed" | "false_positive"));

  const alerts = await db
    .select()
    .from(alertsTable)
    .where(and(...conditions))
    .orderBy(desc(alertsTable.occurredAt))
    .limit(200);

  res.json(alerts);
});

// GET /alerts/:id
router.get("/alerts/:id", requireAuth, async (req, res): Promise<void> => {
  const customer = req.customer!;
  const [alert] = await db
    .select()
    .from(alertsTable)
    .where(and(eq(alertsTable.id, req.params.id as string), eq(alertsTable.customerId, customer.id)))
    .limit(1);
  if (!alert) { res.status(404).json({ error: "Alerta não encontrado" }); return; }
  res.json(alert);
});

const ValidateBody = z.object({
  status: z.enum(["confirmed", "false_positive", "monitoring"]),
  note: z.string().optional(),
});

// POST /alerts/:id/validate — Confirmar / Falso positivo / Monitorar
router.post("/alerts/:id/validate", requireAuth, async (req, res): Promise<void> => {
  const customer = req.customer!;
  const parsed = ValidateBody.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: parsed.error.message }); return; }

  const [updated] = await db
    .update(alertsTable)
    .set({
      status: parsed.data.status,
      validationNote: parsed.data.note ?? null,
      validatedAt: new Date(),
    })
    .where(and(eq(alertsTable.id, req.params.id as string), eq(alertsTable.customerId, customer.id)))
    .returning();

  if (!updated) { res.status(404).json({ error: "Alerta não encontrado" }); return; }

  logger.info({ alertId: updated.id, status: updated.status }, "Alerta validado");
  res.json(updated);
});

// GET /alerts/policies?tenantId= — catálogo + estado (ativo/inativo, params) para o tenant
router.get("/alerts/policies", requireAuth, async (req, res): Promise<void> => {
  const customer = req.customer!;
  const tenantId = req.query.tenantId as string | undefined;
  if (!tenantId) { res.status(400).json({ error: "tenantId é obrigatório" }); return; }

  const [tenant] = await db
    .select({ id: microsoftTenantsTable.id })
    .from(microsoftTenantsTable)
    .where(and(eq(microsoftTenantsTable.id, tenantId), eq(microsoftTenantsTable.customerId, customer.id)))
    .limit(1);
  if (!tenant) { res.status(404).json({ error: "Tenant não encontrado" }); return; }

  const policies = await db.select().from(alertPoliciesTable).orderBy(alertPoliciesTable.code);
  const settings = await db
    .select()
    .from(tenantAlertSettingsTable)
    .where(eq(tenantAlertSettingsTable.microsoftTenantId, tenantId));

  const settingsByPolicyId = new Map(settings.map((s) => [s.alertPolicyId, s]));

  res.json(
    policies.map((policy) => {
      const setting = settingsByPolicyId.get(policy.id);
      return {
        ...policy,
        enabled: setting?.enabled ?? true,
        severity: setting?.severity ?? policy.defaultSeverity,
        params: setting?.params ?? policy.defaultParams,
        excludedUsers: setting?.excludedUsers ?? [],
      };
    }),
  );
});

const UpdatePolicyBody = z.object({
  tenantId: z.string().uuid(),
  enabled: z.boolean().optional(),
  severity: z.enum(["low", "medium", "high", "critical"]).optional(),
  params: z.record(z.unknown()).optional(),
  excludedUsers: z.array(z.string()).optional(),
});

// PATCH /alerts/policies/:code — liga/desliga e configura uma política para um tenant
router.patch("/alerts/policies/:code", requireAuth, async (req, res): Promise<void> => {
  const customer = req.customer!;
  const parsed = UpdatePolicyBody.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: parsed.error.message }); return; }

  const [tenant] = await db
    .select({ id: microsoftTenantsTable.id })
    .from(microsoftTenantsTable)
    .where(and(eq(microsoftTenantsTable.id, parsed.data.tenantId), eq(microsoftTenantsTable.customerId, customer.id)))
    .limit(1);
  if (!tenant) { res.status(404).json({ error: "Tenant não encontrado" }); return; }

  const [policy] = await db
    .select()
    .from(alertPoliciesTable)
    .where(eq(alertPoliciesTable.code, req.params.code as string))
    .limit(1);
  if (!policy) { res.status(404).json({ error: "Política não encontrada" }); return; }

  const values = {
    microsoftTenantId: tenant.id,
    alertPolicyId: policy.id,
    enabled: parsed.data.enabled ?? true,
    severity: parsed.data.severity ?? null,
    params: parsed.data.params ?? {},
    excludedUsers: parsed.data.excludedUsers ?? [],
    updatedAt: new Date(),
  };

  const [saved] = await db
    .insert(tenantAlertSettingsTable)
    .values(values)
    .onConflictDoUpdate({
      target: [tenantAlertSettingsTable.microsoftTenantId, tenantAlertSettingsTable.alertPolicyId],
      set: values,
    })
    .returning();

  res.json(saved);
});

export default router;
