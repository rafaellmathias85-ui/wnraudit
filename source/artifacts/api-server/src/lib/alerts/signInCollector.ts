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

interface GraphSignIn {
  id: string;
  createdDateTime: string;
  userPrincipalName?: string;
  appDisplayName?: string;
  ipAddress?: string;
  status?: { errorCode?: number };
  location?: { city?: string; countryOrRegion?: string };
}

const SOURCE = "signins";
const DEFAULT_ALLOWED_COUNTRIES = ["BR"];
const DEFAULT_BUSINESS_HOURS = { startHour: 7, endHour: 20, days: [1, 2, 3, 4, 5, 6] };
const DEFAULT_FAILURE_THRESHOLD = { failures: 3, windowMinutes: 30 };

interface PolicySettings<T> {
  enabled: boolean;
  params: T;
}

async function getPolicySettings<T>(
  microsoftTenantId: string,
  code: string,
  fallbackParams: T,
): Promise<PolicySettings<T>> {
  const [policy] = await db.select().from(alertPoliciesTable).where(eq(alertPoliciesTable.code, code)).limit(1);
  if (!policy) return { enabled: false, params: fallbackParams };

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

  const enabled = setting?.enabled ?? true;
  const params = ((setting?.params && Object.keys(setting.params).length > 0
    ? setting.params
    : policy.defaultParams) ?? fallbackParams) as T;
  return { enabled, params };
}

async function getCursor(microsoftTenantId: string): Promise<string> {
  const [row] = await db
    .select()
    .from(syncCursorsTable)
    .where(and(eq(syncCursorsTable.microsoftTenantId, microsoftTenantId), eq(syncCursorsTable.source, SOURCE)))
    .limit(1);
  // Primeira execução: olha só os últimos 15 min pra não gerar uma avalanche
  // de alertas retroativos no primeiro boot.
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

function isOutsideBusinessHours(
  dateIso: string,
  hours: { startHour: number; endHour: number; days: number[] },
): boolean {
  const d = new Date(dateIso);
  const day = d.getUTCDay() === 0 ? 7 : d.getUTCDay(); // 1=seg...7=dom, em UTC (aproximação — sem timezone do cliente)
  const hour = d.getHours(); // horário local do processo (servidor em UTC) — limitação conhecida de v1
  if (!hours.days.includes(day)) return true;
  return hour < hours.startHour || hour >= hours.endHour;
}

async function collectForTenant(tenant: MicrosoftTenant): Promise<void> {
  const cursor = await getCursor(tenant.id);
  const filter = `createdDateTime ge ${cursor}`;
  const path = `/auditLogs/signIns?$filter=${encodeURIComponent(filter)}&$top=200&$orderby=createdDateTime asc`;

  let signIns: GraphSignIn[];
  try {
    signIns = await graphGetAllPages<GraphSignIn>(tenant.microsoftTenantId, path, { maxPages: 5 });
  } catch (err) {
    if (err instanceof GraphApiError && (err.status === 403 || err.status === 401)) {
      // Tenant sem P1 (ou permissão ainda não consentida) — não é erro do job,
      // só não dá pra coletar sign-ins pra esse tenant.
      logger.debug({ tenantId: tenant.id, status: err.status }, "Sign-ins indisponível neste tenant (licença/permissão)");
      return;
    }
    throw err;
  }

  if (signIns.length === 0) return;

  const a1 = await getPolicySettings<{ allowedCountries: string[] }>(tenant.id, "A1", {
    allowedCountries: DEFAULT_ALLOWED_COUNTRIES,
  });
  const a2 = await getPolicySettings<{ startHour: number; endHour: number; days: number[] }>(
    tenant.id,
    "A2",
    DEFAULT_BUSINESS_HOURS,
  );
  const a4 = await getPolicySettings<{ failures: number; windowMinutes: number }>(
    tenant.id,
    "A4",
    DEFAULT_FAILURE_THRESHOLD,
  );

  const newAlerts: (typeof alertsTable.$inferInsert)[] = [];

  // A1 + A2: avaliados por evento individual
  for (const signIn of signIns) {
    const success = (signIn.status?.errorCode ?? 0) === 0;
    if (!success) continue;

    const country = signIn.location?.countryOrRegion?.toUpperCase();
    if (a1.enabled && country && !a1.params.allowedCountries.includes(country)) {
      newAlerts.push({
        customerId: tenant.customerId,
        microsoftTenantId: tenant.id,
        policyCode: "A1",
        severity: "critical",
        title: "Login fora do país permitido",
        summary: `${signIn.userPrincipalName ?? "usuário desconhecido"} entrou de ${signIn.location?.city ?? "localização desconhecida"}/${country}`,
        targetUser: signIn.userPrincipalName ?? null,
        evidence: { ip: signIn.ipAddress ?? null, country, city: signIn.location?.city ?? null, app: signIn.appDisplayName ?? null },
        dedupKey: `${tenant.id}:A1:${signIn.id}`,
        occurredAt: new Date(signIn.createdDateTime),
      });
    }

    if (a2.enabled && isOutsideBusinessHours(signIn.createdDateTime, a2.params)) {
      newAlerts.push({
        customerId: tenant.customerId,
        microsoftTenantId: tenant.id,
        policyCode: "A2",
        severity: "medium",
        title: "Login fora do horário corporativo",
        summary: `${signIn.userPrincipalName ?? "usuário desconhecido"} entrou às ${new Date(signIn.createdDateTime).toLocaleTimeString("pt-BR")}`,
        targetUser: signIn.userPrincipalName ?? null,
        evidence: { ip: signIn.ipAddress ?? null, app: signIn.appDisplayName ?? null },
        dedupKey: `${tenant.id}:A2:${signIn.id}`,
        occurredAt: new Date(signIn.createdDateTime),
      });
    }
  }

  // A4: login com sucesso após múltiplas falhas seguidas, por usuário, dentro do lote processado
  if (a4.enabled) {
    const byUser = new Map<string, GraphSignIn[]>();
    for (const signIn of signIns) {
      const user = signIn.userPrincipalName;
      if (!user) continue;
      if (!byUser.has(user)) byUser.set(user, []);
      byUser.get(user)!.push(signIn);
    }

    for (const [user, events] of byUser) {
      let consecutiveFailures: GraphSignIn[] = [];
      for (const event of events) {
        const success = (event.status?.errorCode ?? 0) === 0;
        if (!success) {
          consecutiveFailures.push(event);
          continue;
        }
        if (consecutiveFailures.length >= a4.params.failures) {
          const firstFailure = consecutiveFailures[0]!;
          const windowMs = a4.params.windowMinutes * 60 * 1000;
          const withinWindow =
            new Date(event.createdDateTime).getTime() - new Date(firstFailure.createdDateTime).getTime() <= windowMs;
          if (withinWindow) {
            newAlerts.push({
              customerId: tenant.customerId,
              microsoftTenantId: tenant.id,
              policyCode: "A4",
              severity: "high",
              title: "Login com sucesso após múltiplas falhas",
              summary: `${user} entrou com sucesso após ${consecutiveFailures.length} tentativas falhadas`,
              targetUser: user,
              evidence: { ip: event.ipAddress ?? null, app: event.appDisplayName ?? null, failedAttempts: consecutiveFailures.length },
              dedupKey: `${tenant.id}:A4:${event.id}`,
              occurredAt: new Date(event.createdDateTime),
            });
          }
        }
        consecutiveFailures = [];
      }
    }
  }

  if (newAlerts.length > 0) {
    await db.insert(alertsTable).values(newAlerts).onConflictDoNothing();
    logger.info({ tenantId: tenant.id, count: newAlerts.length }, "Alertas de sign-in gerados");
  }

  const lastCreatedAt = signIns[signIns.length - 1]!.createdDateTime;
  await setCursor(tenant.id, lastCreatedAt);
}

export async function runSignInCollector(): Promise<void> {
  const tenants = await db
    .select()
    .from(microsoftTenantsTable)
    .where(eq(microsoftTenantsTable.status, "connected"));

  for (const tenant of tenants) {
    try {
      await collectForTenant(tenant);
    } catch (err) {
      logger.error({ tenantId: tenant.id, err }, "Falha ao coletar sign-ins do tenant");
    }
  }
}
