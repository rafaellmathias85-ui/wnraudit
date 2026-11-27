import { and, eq } from "drizzle-orm";
import {
  db,
  microsoftTenantsTable,
  syncCursorsTable,
  alertsTable,
  tenantAlertSettingsTable,
  alertPoliciesTable,
  type MicrosoftTenant,
} from "@workspace/db";
import { graphGetAllPages, GraphApiError } from "../graphClient";
import { logger } from "../logger";

interface GraphDirectoryAudit {
  id: string;
  activityDateTime: string;
  activityDisplayName: string;
  category: string;
  initiatedBy?: { user?: { userPrincipalName?: string } };
  targetResources?: Array<{
    userPrincipalName?: string;
    displayName?: string;
    modifiedProperties?: Array<{ displayName?: string; newValue?: string }>;
  }>;
}

const SOURCE = "directory_audits";
const PRIVILEGED_ROLES = [
  "Global Administrator",
  "Privileged Role Administrator",
  "Exchange Administrator",
  "SharePoint Administrator",
  "Security Administrator",
  "User Administrator",
];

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

async function getCursor(microsoftTenantId: string): Promise<string> {
  const [row] = await db
    .select()
    .from(syncCursorsTable)
    .where(and(eq(syncCursorsTable.microsoftTenantId, microsoftTenantId), eq(syncCursorsTable.source, SOURCE)))
    .limit(1);
  return row?.cursor ?? new Date(Date.now() - 15 * 60 * 1000).toISOString();
}

async function setCursor(microsoftTenantId: string, cursor: string): Promise<void> {
  await db
    .insert(syncCursorsTable)
    .values({ microsoftTenantId, source: SOURCE, cursor })
    .onConflictDoUpdate({
      target: [syncCursorsTable.microsoftTenantId, syncCursorsTable.source],
      set: { cursor, updatedAt: new Date() },
    });
}

async function collectForTenant(tenant: MicrosoftTenant): Promise<void> {
  const cursor = await getCursor(tenant.id);
  const filter = `activityDateTime ge ${cursor}`;
  const path = `/auditLogs/directoryAudits?$filter=${encodeURIComponent(filter)}&$top=200&$orderby=activityDateTime asc`;

  let events: GraphDirectoryAudit[];
  try {
    events = await graphGetAllPages<GraphDirectoryAudit>(tenant.microsoftTenantId, path, { maxPages: 5 });
  } catch (err) {
    if (err instanceof GraphApiError && (err.status === 403 || err.status === 401)) {
      logger.debug({ tenantId: tenant.id, status: err.status }, "Directory audits indisponível neste tenant (permissão)");
      return;
    }
    throw err;
  }

  if (events.length === 0) return;

  const a8Enabled = await isPolicyEnabled(tenant.id, "A8");
  const a12Enabled = await isPolicyEnabled(tenant.id, "A12");

  const newAlerts: (typeof alertsTable.$inferInsert)[] = [];

  for (const event of events) {
    const target = event.targetResources?.[0];
    const targetUser = target?.userPrincipalName ?? target?.displayName ?? null;
    const actor = event.initiatedBy?.user?.userPrincipalName ?? null;

    if (
      a8Enabled &&
      (event.activityDisplayName === "User deleted security info" ||
        event.activityDisplayName === "Admin deleted security info" ||
        event.activityDisplayName === "User registered security info")
    ) {
      newAlerts.push({
        customerId: tenant.customerId,
        microsoftTenantId: tenant.id,
        policyCode: "A8",
        severity: "high",
        title: "Método de MFA removido ou alterado",
        summary: `${event.activityDisplayName} — alvo: ${targetUser ?? "desconhecido"}${actor ? `, por ${actor}` : ""}`,
        targetUser,
        evidence: { activity: event.activityDisplayName, actor, category: event.category },
        dedupKey: `${tenant.id}:A8:${event.id}`,
        occurredAt: new Date(event.activityDateTime),
      });
    }

    if (a12Enabled && event.activityDisplayName === "Add member to role") {
      const roleProp = target?.modifiedProperties?.find((p) => p.displayName === "Role.DisplayName");
      const roleName = roleProp?.newValue?.replace(/^"|"$/g, "");
      if (roleName && PRIVILEGED_ROLES.some((r) => roleName.includes(r))) {
        newAlerts.push({
          customerId: tenant.customerId,
          microsoftTenantId: tenant.id,
          policyCode: "A12",
          severity: "critical",
          title: "Usuário adicionado a função privilegiada",
          summary: `${targetUser ?? "usuário desconhecido"} adicionado à função ${roleName}${actor ? ` por ${actor}` : ""}`,
          targetUser,
          evidence: { role: roleName, actor },
          dedupKey: `${tenant.id}:A12:${event.id}`,
          occurredAt: new Date(event.activityDateTime),
        });
      }
    }
  }

  if (newAlerts.length > 0) {
    await db.insert(alertsTable).values(newAlerts).onConflictDoNothing();
    logger.info({ tenantId: tenant.id, count: newAlerts.length }, "Alertas de directory audit gerados");
  }

  const lastAt = events[events.length - 1]!.activityDateTime;
  await setCursor(tenant.id, lastAt);
}

export async function runDirectoryAuditCollector(): Promise<void> {
  const tenants = await db
    .select()
    .from(microsoftTenantsTable)
    .where(eq(microsoftTenantsTable.status, "connected"));

  for (const tenant of tenants) {
    try {
      await collectForTenant(tenant);
    } catch (err) {
      logger.error({ tenantId: tenant.id, err }, "Falha ao coletar directory audits do tenant");
    }
  }
}
