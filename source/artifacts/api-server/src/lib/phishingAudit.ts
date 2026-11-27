// Log de auditoria imutável dos disparos de phishing simulado (Fase 1, 27/11/2026).
// Append-only: registra quem disparou (e-mail + papel), de onde (tela do Audit ou
// serviço da Diretoria/CISO), a ação, a campanha e o tenant. Nenhuma rota atualiza
// ou apaga estas linhas. Tabela criada em lib/ensureSchema.ts.
import { sql } from "drizzle-orm";
import { db } from "@workspace/db";
import { logger } from "./logger";

export type DisparoAuditoria = {
  campaignId?: string | null;
  tenantId?: string | null;
  actorEmail?: string | null;
  actorRole?: string | null;
  actorSource?: "audit-ui" | "ciso-service";
  action: "dispatch" | "resend" | "delivery-config" | "delivery-test" | "schedule";
  detail?: Record<string, unknown>;
};

/** Grava um registro de auditoria. Nunca lança: falha de auditoria não derruba o disparo, só loga. */
export async function registrarDisparo(a: DisparoAuditoria): Promise<void> {
  try {
    await db.execute(sql`
      INSERT INTO phishing_dispatch_audit (campaign_id, tenant_id, actor_email, actor_role, actor_source, action, detail)
      VALUES (${a.campaignId ?? null}, ${a.tenantId ?? null}, ${a.actorEmail ?? null}, ${a.actorRole ?? null},
              ${a.actorSource ?? "audit-ui"}, ${a.action}, ${JSON.stringify(a.detail ?? {})}::jsonb)`);
    logger.info(
      { campaignId: a.campaignId, tenantId: a.tenantId, actor: a.actorEmail, role: a.actorRole, source: a.actorSource, action: a.action },
      "Auditoria de disparo de phishing registrada",
    );
  } catch (err) {
    logger.error({ err, campaignId: a.campaignId, action: a.action }, "Falha ao gravar auditoria de disparo de phishing");
  }
}
