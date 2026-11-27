import { Router, type IRouter } from "express";
import { and, eq } from "drizzle-orm";
import { db, postureSnapshotsTable, microsoftTenantsTable, tenantCapabilitiesTable } from "@workspace/db";
import { requireAuth } from "../middlewares/requireAuth";
import { refreshTenantCapabilities } from "../lib/posture/capabilities";
import { evaluateMfaArea } from "../lib/posture/mfaEvaluator";
import { evaluateConditionalAccessArea } from "../lib/posture/conditionalAccessEvaluator";
import { evaluateHygieneArea } from "../lib/posture/hygieneEvaluator";
import { logger } from "../lib/logger";

const router: IRouter = Router();

async function resolveTenant(customerId: string, tenantId: string) {
  const [tenant] = await db
    .select()
    .from(microsoftTenantsTable)
    .where(and(eq(microsoftTenantsTable.id, tenantId), eq(microsoftTenantsTable.customerId, customerId)))
    .limit(1);
  return tenant ?? null;
}

// GET /posture?tenantId= — snapshots já avaliados + capacidades/licença
router.get("/posture", requireAuth, async (req, res): Promise<void> => {
  const customer = req.customer!;
  const tenantId = req.query.tenantId as string | undefined;
  if (!tenantId) { res.status(400).json({ error: "tenantId é obrigatório" }); return; }

  const tenant = await resolveTenant(customer.id, tenantId);
  if (!tenant) { res.status(404).json({ error: "Tenant não encontrado" }); return; }

  const snapshots = await db
    .select()
    .from(postureSnapshotsTable)
    .where(eq(postureSnapshotsTable.microsoftTenantId, tenantId));

  const [capabilities] = await db
    .select()
    .from(tenantCapabilitiesTable)
    .where(eq(tenantCapabilitiesTable.microsoftTenantId, tenantId))
    .limit(1);

  const applicableSnapshots = snapshots.filter((s) =>
    s.controls.some((c) => c.status !== "nao_aplicavel"),
  );
  const overallScore =
    applicableSnapshots.length > 0
      ? Math.round(applicableSnapshots.reduce((sum, s) => sum + s.score, 0) / applicableSnapshots.length)
      : null;

  res.json({
    areas: snapshots,
    capabilities: capabilities ?? null,
    overallScore,
    lastEvaluatedAt: snapshots.length > 0
      ? snapshots.reduce((max, s) => (s.evaluatedAt > max ? s.evaluatedAt : max), snapshots[0]!.evaluatedAt)
      : null,
  });
});

// POST /posture/reevaluate — roda a avaliação na hora pro tenant (botão "Reavaliar agora")
router.post("/posture/reevaluate", requireAuth, async (req, res): Promise<void> => {
  const customer = req.customer!;
  const tenantId = req.body?.tenantId as string | undefined;
  if (!tenantId) { res.status(400).json({ error: "tenantId é obrigatório" }); return; }

  const tenant = await resolveTenant(customer.id, tenantId);
  if (!tenant) { res.status(404).json({ error: "Tenant não encontrado" }); return; }

  try {
    await refreshTenantCapabilities(tenant);
    const areas = [
      { area: "mfa", evaluate: evaluateMfaArea },
      { area: "acesso_condicional", evaluate: evaluateConditionalAccessArea },
      { area: "higiene", evaluate: evaluateHygieneArea },
    ] as const;

    for (const { area, evaluate } of areas) {
      const result = await evaluate(tenant);
      await db
        .insert(postureSnapshotsTable)
        .values({ microsoftTenantId: tenant.id, area, score: result.score, controls: result.controls, evaluatedAt: new Date() })
        .onConflictDoUpdate({
          target: [postureSnapshotsTable.microsoftTenantId, postureSnapshotsTable.area],
          set: { score: result.score, controls: result.controls, evaluatedAt: new Date() },
        });
    }
    res.json({ ok: true });
  } catch (err) {
    logger.error({ tenantId, err }, "Falha ao reavaliar postura sob demanda");
    res.status(500).json({ error: "Falha ao reavaliar — tente novamente em instantes" });
  }
});

export default router;
