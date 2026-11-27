import { and, eq } from "drizzle-orm";
import {
  db,
  microsoftTenantsTable,
  alertsTable,
  tenantAlertSettingsTable,
  alertPoliciesTable,
  type MicrosoftTenant,
} from "@workspace/db";
import { graphGetAllPages, GraphApiError } from "../graphClient";
import { logger } from "../logger";

interface GraphUser {
  id: string;
  userPrincipalName: string;
  mail?: string;
}

interface GraphMessageRule {
  id: string;
  displayName: string;
  isEnabled: boolean;
  actions?: {
    forwardTo?: Array<{ emailAddress?: { address?: string } }>;
    redirectTo?: Array<{ emailAddress?: { address?: string } }>;
    forwardAsAttachmentTo?: Array<{ emailAddress?: { address?: string } }>;
  };
}

async function isPolicyEnabled(microsoftTenantId: string, code: string): Promise<boolean> {
  const [policy] = await db.select().from(alertPoliciesTable).where(eq(alertPoliciesTable.code, code)).limit(1);
  if (!policy) return false;
  const [setting] = await db
    .select()
    .from(tenantAlertSettingsTable)
    .where(
      and(
        eq(tenantAlertSettingsTable.microsoftTenantId, microsoftTenantId),
        eq(tenantAlertSettingsTable.alertPolicyId, policy.id),
      ),
    )
    .limit(1);
  return setting ? setting.enabled : true;
}

function extractExternalForward(rule: GraphMessageRule, ownDomains: string[]): string | null {
  if (!rule.isEnabled) return null;
  const targets = [
    ...(rule.actions?.forwardTo ?? []),
    ...(rule.actions?.redirectTo ?? []),
    ...(rule.actions?.forwardAsAttachmentTo ?? []),
  ];
  for (const t of targets) {
    const address = t.emailAddress?.address?.toLowerCase();
    if (!address) continue;
    const domain = address.split("@")[1];
    if (domain && !ownDomains.includes(domain)) return address;
  }
  return null;
}

/**
 * Inventário de regras de encaminhamento externo (A17). Diferente dos
 * coletores de sign-in/directory audit: não tem um "evento" com timestamp
 * novo a cada execução — é um raio-x do estado atual, então o dedup_key usa
 * tenant+usuário+regra (não muda entre execuções, então não duplica alerta
 * pra regra já vista, mas detecta regra nova/alterada via dedup_key novo
 * quando o Graph reatribui o id da regra em uma edição).
 */
async function collectForTenant(tenant: MicrosoftTenant): Promise<void> {
  const enabled = await isPolicyEnabled(tenant.id, "A17");
  if (!enabled) return;

  const [tenantRow] = await db
    .select({ primaryDomain: microsoftTenantsTable.primaryDomain })
    .from(microsoftTenantsTable)
    .where(eq(microsoftTenantsTable.id, tenant.id))
    .limit(1);
  const ownDomains = tenantRow?.primaryDomain ? [tenantRow.primaryDomain.toLowerCase()] : [];

  let users: GraphUser[];
  try {
    users = await graphGetAllPages<GraphUser>(
      tenant.microsoftTenantId,
      "/users?$select=id,userPrincipalName,mail&$top=999",
      { maxPages: 3 },
    );
  } catch (err) {
    if (err instanceof GraphApiError && (err.status === 403 || err.status === 401)) {
      logger.debug({ tenantId: tenant.id }, "Listagem de usuários indisponível (permissão)");
      return;
    }
    throw err;
  }

  const newAlerts: (typeof alertsTable.$inferInsert)[] = [];

  for (const user of users) {
    let rules: GraphMessageRule[];
    try {
      rules = await graphGetAllPages<GraphMessageRule>(
        tenant.microsoftTenantId,
        `/users/${user.id}/mailFolders/inbox/messageRules`,
        { maxPages: 1 },
      );
    } catch (err) {
      if (err instanceof GraphApiError && (err.status === 403 || err.status === 401 || err.status === 404)) {
        // Sem permissão (MailboxSettings.Read não consentido) ou caixa sem Exchange — segue pro próximo usuário.
        continue;
      }
      throw err;
    }

    for (const rule of rules) {
      const externalAddress = extractExternalForward(rule, ownDomains);
      if (!externalAddress) continue;

      newAlerts.push({
        customerId: tenant.customerId,
        microsoftTenantId: tenant.id,
        policyCode: "A17",
        severity: "high",
        title: "Regra de encaminhamento externo",
        summary: `Regra "${rule.displayName}" em ${user.userPrincipalName} encaminha para ${externalAddress}`,
        targetUser: user.userPrincipalName,
        evidence: { ruleName: rule.displayName, forwardTo: externalAddress },
        dedupKey: `${tenant.id}:A17:${user.id}:${rule.id}`,
        occurredAt: new Date(),
      });
    }
  }

  if (newAlerts.length > 0) {
    await db.insert(alertsTable).values(newAlerts).onConflictDoNothing();
    logger.info({ tenantId: tenant.id, count: newAlerts.length }, "Alertas A17 gerados");
  }
}

export async function runMailRuleCollector(): Promise<void> {
  const tenants = await db
    .select()
    .from(microsoftTenantsTable)
    .where(eq(microsoftTenantsTable.status, "connected"));

  for (const tenant of tenants) {
    try {
      await collectForTenant(tenant);
    } catch (err) {
      logger.error({ tenantId: tenant.id, err }, "Falha ao coletar regras de e-mail do tenant");
    }
  }
}
