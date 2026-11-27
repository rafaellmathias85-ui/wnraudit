import { eq } from "drizzle-orm";
import { db, microsoftTenantsTable, postureSnapshotsTable, type MicrosoftTenant } from "@workspace/db";
import { refreshTenantCapabilities } from "./capabilities";
import { evaluateMfaArea } from "./mfaEvaluator";
import { evaluateConditionalAccessArea } from "./conditionalAccessEvaluator";
import { evaluateHygieneArea } from "./hygieneEvaluator";
import { logger } from "../logger";

const AREAS: Array<{ area: string; evaluate: (tenant: MicrosoftTenant) => Promise<{ score: number; controls: unknown }> }> = [
  { area: "mfa", evaluate: evaluateMfaArea },
  { area: "acesso_condicional", evaluate: evaluateConditionalAccessArea },
  { area: "higiene", evaluate: evaluateHygieneArea },
];

async function evaluateTenant(tenant: MicrosoftTenant): Promise<void> {
  await refreshTenantCapabilities(tenant);

  for (const { area, evaluate } of AREAS) {
    try {
      const result = await evaluate(tenant);
      await db
        .insert(postureSnapshotsTable)
        .values({
          microsoftTenantId: tenant.id,
          area,
          score: result.score,
          controls: result.controls as never,
          evaluatedAt: new Date(),
        })
        .onConflictDoUpdate({
          target: [postureSnapshotsTable.microsoftTenantId, postureSnapshotsTable.area],
          set: { score: result.score, controls: result.controls as never, evaluatedAt: new Date() },
        });
    } catch (err) {
      logger.error({ tenantId: tenant.id, area, err }, "Falha ao avaliar área de postura");
    }
  }
}

export async function runPostureEvaluation(): Promise<void> {
  const tenants = await db
    .select()
    .from(microsoftTenantsTable)
    .where(eq(microsoftTenantsTable.status, "connected"));

  for (const tenant of tenants) {
    try {
      await evaluateTenant(tenant);
    } catch (err) {
      logger.error({ tenantId: tenant.id, err }, "Falha ao avaliar postura do tenant");
    }
  }
}
