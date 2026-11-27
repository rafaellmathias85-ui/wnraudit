// Baseline de segurança "Winner" — espelha o conjunto do Iepé, porém ADAPTADO para ser
// portável entre tenants (o do Iepé referencia grupos/usuário/localização que só existem lá).
// Tudo nasce em report-only (enabledForReportingButNotEnforced): nunca tranca ninguém; o
// Rafael promove para ativa por cliente depois de conferir (e de excluir um break-glass).
//
// Leitura (dedup) via app de leitura (graphClient); escrita via app de gestão (managementGraphClient).
import { graphGetAllPages } from "./graphClient";
import { managementGraphWrite, ManagementGraphError, managementAppConfigured } from "./managementGraphClient";
import { logger } from "./logger";

// Papéis administrativos (role template IDs — iguais em todo tenant), mesmos usados pelo Iepé.
export const ADMIN_ROLE_TEMPLATE_IDS = [
  "62e90394-69f5-4237-9190-012177145e10", // Global Administrator
  "194ae4cb-b126-40b2-bd5b-6091b380977d", // Security Administrator
  "f28a1f50-f6e7-4571-818b-6a12f2af6b6c", // SharePoint Administrator
  "29232cdf-9323-42fd-ade2-1d097af3e4de", // Exchange Administrator
  "b1be1c3e-b65d-4f19-8427-f6fa0d97feb9", // Conditional Access Administrator
  "729827e3-9c14-49f7-bb1b-9608f156bbb8", // Helpdesk Administrator
  "b0f54661-2d74-4c50-afa3-1ec803f12efe", // Billing Administrator
  "fe930be7-5e62-47db-91af-98c3a49a38b1", // User Administrator
  "c4e39bd9-1100-46d3-8c65-fb160da0071f", // Authentication Administrator
  "966707d0-3269-4727-9be2-8c3a10f19b9d", // Password Administrator
  "e8611ab8-c189-46e8-94e1-60213ab1f814", // Privileged Role Administrator
];

export const BASELINE_LOCATION_NAME = "Acesso Brasil";

const LOCATION_DEF = {
  "@odata.type": "#microsoft.graph.countryNamedLocation",
  displayName: BASELINE_LOCATION_NAME,
  countriesAndRegions: ["BR"],
  includeUnknownCountriesAndRegions: false,
  countryLookupMethod: "clientIpAddress",
};

// Nomes com prefixo [WNR] para identificar e NÃO duplicar em reaplicações.
function baselinePolicies(brazilLocationId: string) {
  return [
    {
      displayName: "[WNR] Exigir MFA",
      state: "enabledForReportingButNotEnforced",
      conditions: {
        clientAppTypes: ["all"],
        applications: { includeApplications: ["All"] },
        users: { includeUsers: ["All"] },
      },
      grantControls: { operator: "OR", builtInControls: ["mfa"] },
    },
    {
      displayName: "[WNR] Dispositivo em conformidade para administradores",
      state: "enabledForReportingButNotEnforced",
      conditions: {
        clientAppTypes: ["all"],
        applications: { includeApplications: ["All"] },
        users: { includeUsers: ["None"], includeRoles: ADMIN_ROLE_TEMPLATE_IDS },
      },
      grantControls: { operator: "OR", builtInControls: ["compliantDevice", "domainJoinedDevice"] },
    },
    {
      displayName: "[WNR] Acesso apenas do Brasil",
      state: "enabledForReportingButNotEnforced",
      conditions: {
        clientAppTypes: ["all"],
        applications: { includeApplications: ["All"] },
        users: { includeUsers: ["All"] },
        locations: { includeLocations: ["All"], excludeLocations: [brazilLocationId] },
      },
      grantControls: { operator: "OR", builtInControls: ["block"] },
    },
  ];
}

export interface BaselineReport {
  tenant: string;
  needsConsent: boolean;       // app de gestão sem Policy.ReadWrite.ConditionalAccess nesse tenant
  created: string[];
  skipped: string[];           // já existiam
  errors: string[];
}

interface NamedLocationLite { id: string; displayName: string }
interface CaPolicyLite { id: string; displayName: string }

/**
 * Cria no tenant a localização "Acesso Brasil" (se faltar) e as 3 políticas [WNR] em report-only,
 * de forma idempotente (não duplica). Tolerante a 403: devolve needsConsent em vez de estourar.
 */
export async function applyWinnerBaseline(microsoftTenantId: string): Promise<BaselineReport> {
  const report: BaselineReport = { tenant: microsoftTenantId, needsConsent: false, created: [], skipped: [], errors: [] };
  if (!managementAppConfigured()) { report.needsConsent = true; report.errors.push("App de gestão não configurado no servidor"); return report; }

  // Dedup: lê o que já existe (app de leitura).
  let existingLocs: NamedLocationLite[] = [];
  let existingPols: CaPolicyLite[] = [];
  try {
    existingLocs = await graphGetAllPages<NamedLocationLite>(microsoftTenantId, "/identity/conditionalAccess/namedLocations", { maxPages: 5 });
    existingPols = await graphGetAllPages<CaPolicyLite>(microsoftTenantId, "/identity/conditionalAccess/policies?$select=id,displayName", { maxPages: 10 });
  } catch (err) {
    report.errors.push(`Falha ao ler estado atual: ${(err as Error).message}`);
    return report;
  }

  const is403 = (err: unknown) => err instanceof ManagementGraphError && (err.status === 403 || err.status === 401);

  // 1. Localização "Acesso Brasil"
  let brazilId = existingLocs.find((l) => l.displayName === BASELINE_LOCATION_NAME)?.id;
  if (!brazilId) {
    try {
      const loc = await managementGraphWrite<NamedLocationLite>(microsoftTenantId, "/identity/conditionalAccess/namedLocations", "POST", LOCATION_DEF);
      brazilId = loc?.id;
      report.created.push(`Localização "${BASELINE_LOCATION_NAME}"`);
    } catch (err) {
      if (is403(err)) { report.needsConsent = true; report.errors.push("Sem permissão de escrita (consentir o app de gestão neste tenant)"); return report; }
      report.errors.push(`Localização "${BASELINE_LOCATION_NAME}": ${(err as Error).message}`);
      return report; // sem a localização, a 3ª política não pode ser criada
    }
  } else {
    report.skipped.push(`Localização "${BASELINE_LOCATION_NAME}"`);
  }

  // 2. Políticas
  const existingNames = new Set(existingPols.map((p) => p.displayName));
  for (const pol of baselinePolicies(brazilId!)) {
    if (existingNames.has(pol.displayName)) { report.skipped.push(pol.displayName); continue; }
    try {
      await managementGraphWrite(microsoftTenantId, "/identity/conditionalAccess/policies", "POST", pol);
      report.created.push(pol.displayName);
    } catch (err) {
      if (is403(err)) { report.needsConsent = true; report.errors.push("Sem permissão de escrita (consentir o app de gestão neste tenant)"); return report; }
      report.errors.push(`${pol.displayName}: ${(err as Error).message}`);
    }
  }

  logger.info({ tenant: microsoftTenantId, created: report.created.length, skipped: report.skipped.length }, "Baseline Winner aplicado");
  return report;
}
