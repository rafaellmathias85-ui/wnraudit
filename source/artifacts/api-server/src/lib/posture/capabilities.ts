import { eq } from "drizzle-orm";
import { db, tenantCapabilitiesTable, type MicrosoftTenant } from "@workspace/db";
import { graphGetAllPages, GraphApiError } from "../graphClient";
import { logger } from "../logger";

interface SubscribedSku {
  skuPartNumber: string;
  servicePlans?: Array<{ servicePlanName: string; provisioningStatus: string }>;
}

const P1_MARKERS = ["AAD_PREMIUM", "EMS", "SPE_E3", "SPB"]; // SKUs que incluem Entra ID P1
const P2_MARKERS = ["AAD_PREMIUM_P2", "SPE_E5", "EMSPREMIUM"];
const INTUNE_MARKERS = ["INTUNE", "EMS", "SPE_E3", "SPE_E5", "SPB"];

export async function refreshTenantCapabilities(tenant: MicrosoftTenant): Promise<void> {
  let skus: SubscribedSku[];
  try {
    skus = await graphGetAllPages<SubscribedSku>(tenant.microsoftTenantId, "/subscribedSkus", { maxPages: 2 });
  } catch (err) {
    if (err instanceof GraphApiError && (err.status === 403 || err.status === 401)) {
      logger.debug({ tenantId: tenant.id }, "subscribedSkus indisponível (permissão)");
      return;
    }
    throw err;
  }

  const partNumbers = skus.map((s) => s.skuPartNumber.toUpperCase());
  const hasAny = (markers: string[]) => partNumbers.some((p) => markers.some((m) => p.includes(m)));

  await db
    .insert(tenantCapabilitiesTable)
    .values({
      microsoftTenantId: tenant.id,
      hasP1: hasAny(P1_MARKERS),
      hasP2: hasAny(P2_MARKERS),
      hasIntune: hasAny(INTUNE_MARKERS),
      checkedAt: new Date(),
    })
    .onConflictDoUpdate({
      target: tenantCapabilitiesTable.microsoftTenantId,
      set: {
        hasP1: hasAny(P1_MARKERS),
        hasP2: hasAny(P2_MARKERS),
        hasIntune: hasAny(INTUNE_MARKERS),
        checkedAt: new Date(),
      },
    });
}

export async function getTenantCapabilities(microsoftTenantId: string) {
  const [row] = await db
    .select()
    .from(tenantCapabilitiesTable)
    .where(eq(tenantCapabilitiesTable.microsoftTenantId, microsoftTenantId))
    .limit(1);
  return row ?? { hasP1: false, hasP2: false, hasIntune: false, checkedAt: null };
}
