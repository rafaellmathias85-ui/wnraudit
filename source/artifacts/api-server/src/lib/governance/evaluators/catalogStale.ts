import { and, eq, isNull, lt } from "drizzle-orm";
import { db, spItemsTable, spDrivesTable, type MicrosoftTenant, type Policy } from "@workspace/db";
import { registerPolicyEvaluator, type EvaluationResult } from "../policyEngine";

interface CatalogStaleConfig {
  thresholdDays?: number;
}

const SAFETY_LIMIT = 5000;

// Avaliador 100% somente-leitura sobre o catálogo já sincronizado (sem
// chamadas ao Graph) — serve pra provar o motor de políticas ponta a ponta
// sem nenhum risco: nunca existe um executor real por trás deste código, só
// relatório/simulação.
registerPolicyEvaluator("CATALOGO-STALE", {
  async evaluate(tenant: MicrosoftTenant, policy: Policy): Promise<EvaluationResult> {
    const config = (policy.config ?? {}) as CatalogStaleConfig;
    const thresholdDays = config.thresholdDays ?? 180;
    const cutoff = new Date(Date.now() - thresholdDays * 24 * 60 * 60 * 1000);

    const rows = await db
      .select({ item: spItemsTable, driveName: spDrivesTable.name })
      .from(spItemsTable)
      .innerJoin(spDrivesTable, eq(spDrivesTable.id, spItemsTable.driveRef))
      .where(
        and(
          eq(spItemsTable.microsoftTenantId, tenant.id),
          eq(spItemsTable.isFolder, false),
          eq(spDrivesTable.inScope, true),
          isNull(spItemsTable.deletedAt),
          lt(spItemsTable.modifiedAt, cutoff),
        ),
      )
      .limit(SAFETY_LIMIT);

    const totalBytes = rows.reduce((sum, r) => sum + (r.item.size ?? 0), 0);

    return {
      matchedCount: rows.length,
      summary: { thresholdDays, totalBytes, truncated: rows.length === SAFETY_LIMIT },
      items: rows.map((r) => ({
        targetType: "sp_item",
        targetRef: r.item.id,
        description: `Arquivo parado há mais de ${thresholdDays} dias: ${r.item.name} (${r.driveName ?? "biblioteca"})`,
        simulatedEffect: { size: r.item.size, modifiedAt: r.item.modifiedAt, path: r.item.path },
      })),
    };
  },
});
