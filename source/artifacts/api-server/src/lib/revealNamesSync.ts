import { eq } from "drizzle-orm";
import { db, microsoftTenantsTable } from "@workspace/db";
import { setDisplayConcealedNames } from "./graphClient";
import { logger } from "./logger";

// Por padrão a Microsoft anonimiza nomes/URLs de site em todos os relatórios
// (desde 2021, por privacidade) — isso quebra a tela de Armazenamento. Pra
// tenants novos isso já é desligado automaticamente no momento da conexão
// (ver oauthCallback.ts), mas tenants que já estavam conectados ANTES dessa
// mudança nunca passaram por isso. Esse job roda periodicamente pra todos os
// tenants conectados e corrige silenciosamente quem ainda estiver pendente —
// idempotente: não faz nada se já estiver desligado.
export async function runRevealNamesSync(): Promise<void> {
  const tenants = await db
    .select()
    .from(microsoftTenantsTable)
    .where(eq(microsoftTenantsTable.status, "connected"));

  let fixed = 0;
  for (const tenant of tenants) {
    try {
      await setDisplayConcealedNames(tenant.microsoftTenantId, false);
      fixed++;
    } catch (err) {
      // Permissão ainda não consentida nesse tenant específico é esperado
      // (precisa reconectar pra pegar o ReportSettings.ReadWrite.All) — não é
      // um erro que vale a pena logar alto, só seguimos pros próximos.
      logger.debug({ tenantId: tenant.id, err }, "Não foi possível desligar anonimização de relatórios para este tenant (segue pros próximos)");
    }
  }
  logger.info({ total: tenants.length, fixed }, "Sincronização de nomes ocultos nos relatórios concluída");
}
