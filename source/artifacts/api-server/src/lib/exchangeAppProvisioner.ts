import {
  managementGraphGet,
  managementGraphWrite,
  managementAppConfigured,
  ManagementGraphError,
} from "./managementGraphClient";
import { logger } from "./logger";

// ─────────────────────────────────────────────────────────────────────────────
// Provisionamento automático do app "WNR Audit - Exchange" num tenant de cliente.
//
// A autorização do Exchange/Purview app-only tem DUAS partes de naturezas
// diferentes, e só UMA delas é "permissão de consentimento":
//   1. Exchange.ManageAsApp  → é uma permissão de app (entra no admin consent).
//   2. Papel de diretório "Administrador do Exchange" / "de Conformidade"
//      → NÃO é permissão, é um papel RBAC. Nunca aparece em tela de consentimento;
//        a Microsoft EXIGE esse papel para EOP/Purview app-only.
//
// Em vez de pedir pro cliente fazer isso tenant a tenant no portal, o servidor
// executa os dois passos sozinho usando o app de gestão (WNR Audit – Management),
// que já roda app-only. Pré-requisito único (uma vez, por tenant): o app de
// gestão precisa das permissões Application.ReadWrite.All, AppRoleAssignment.
// ReadWrite.All e RoleManagement.ReadWrite.Directory consentidas
// (tools/fix-wnr-management-exchange.ps1 + reconsentimento).
// ─────────────────────────────────────────────────────────────────────────────

const EXCHANGE_ONLINE_RESOURCE_APP_ID = "00000002-0000-0ff1-ce00-000000000000";
const EXCHANGE_MANAGE_AS_APP_ROLE_ID = "dc50a0fb-09a3-484d-be87-e023b12c6440"; // Exchange.ManageAsApp

// Papéis de diretório built-in: no endpoint unificado roleManagement, o
// roleDefinitionId de um papel built-in é igual ao seu roleTemplateId.
const DIRECTORY_ROLES: Array<{ id: string; name: string }> = [
  { id: "29232cdf-9323-42fd-ade2-1d097af3e4de", name: "Administrador do Exchange" },
  { id: "17315797-102d-40b4-93e0-432062caca18", name: "Administrador de Conformidade" },
];

export class ExchangeProvisionError extends Error {
  constructor(message: string, public readonly needsManagementConsent = false) {
    super(message);
    this.name = "ExchangeProvisionError";
  }
}

export interface ExchangeProvisionResult {
  exoAppId: string;
  servicePrincipalCreated: boolean;
  manageAsAppGranted: boolean;
  manageAsAppAlready: boolean;
  rolesAssigned: string[];
  rolesAlready: string[];
  warnings: string[];
}

/** O servidor está apto a auto-provisionar? (app Exchange + app de gestão configurados) */
export function exchangeProvisionerConfigured(): boolean {
  return Boolean(process.env.EXO_APP_ID) && managementAppConfigured();
}

function filterPath(base: string, filter: string, extra = ""): string {
  return `${base}?$filter=${encodeURIComponent(filter)}${extra}`;
}

/**
 * Deixa o app "WNR Audit - Exchange" pronto para uso app-only no tenant:
 *   1. garante o service principal do app no tenant (equivale ao admin consent da existência do app);
 *   2. concede a permissão Exchange.ManageAsApp;
 *   3. atribui os papéis de diretório Exchange + Conformidade ao SP do app.
 *
 * Idempotente: pode rodar em todo (re)consentimento e em lote. Só age no que falta.
 */
export async function provisionExchangeApp(microsoftTenantId: string): Promise<ExchangeProvisionResult> {
  const exoAppId = process.env.EXO_APP_ID;
  if (!exoAppId) {
    throw new ExchangeProvisionError("Conector Exchange não configurado neste servidor (EXO_APP_ID ausente).");
  }
  if (!managementAppConfigured()) {
    throw new ExchangeProvisionError("App de gestão (WNR Audit – Management) não configurado neste servidor.");
  }

  const result: ExchangeProvisionResult = {
    exoAppId,
    servicePrincipalCreated: false,
    manageAsAppGranted: false,
    manageAsAppAlready: false,
    rolesAssigned: [],
    rolesAlready: [],
    warnings: [],
  };

  try {
    // 1. Service principal do app Exchange no tenant do cliente.
    const spQuery = await managementGraphGet<{ value: Array<{ id: string }> }>(
      microsoftTenantId,
      filterPath("/servicePrincipals", `appId eq '${exoAppId}'`, "&$select=id"),
    );
    let exoSpId: string;
    if (spQuery.value?.length) {
      exoSpId = spQuery.value[0].id;
    } else {
      const created = await managementGraphWrite<{ id: string }>(
        microsoftTenantId,
        "/servicePrincipals",
        "POST",
        { appId: exoAppId },
      );
      if (!created?.id) throw new ExchangeProvisionError("Falha ao criar o service principal do app Exchange no tenant.");
      exoSpId = created.id;
      result.servicePrincipalCreated = true;
      // Dá um tempo para o SP recém-criado propagar antes de atribuir papéis/roles.
      await new Promise((r) => setTimeout(r, 3000));
    }

    // 2. Service principal de recurso do Exchange Online (sempre existe num tenant com Exchange).
    const exoResQuery = await managementGraphGet<{ value: Array<{ id: string }> }>(
      microsoftTenantId,
      filterPath("/servicePrincipals", `appId eq '${EXCHANGE_ONLINE_RESOURCE_APP_ID}'`, "&$select=id"),
    );
    const exoResourceSpId = exoResQuery.value?.[0]?.id;

    // 3. Concede Exchange.ManageAsApp (permissão de aplicação) se ainda não houver.
    if (exoResourceSpId) {
      const existing = await managementGraphGet<{ value: Array<{ appRoleId: string; resourceId: string }> }>(
        microsoftTenantId,
        `/servicePrincipals/${exoSpId}/appRoleAssignments`,
      );
      const hasManageAsApp = (existing.value ?? []).some(
        (a) => a.appRoleId === EXCHANGE_MANAGE_AS_APP_ROLE_ID && a.resourceId === exoResourceSpId,
      );
      if (hasManageAsApp) {
        result.manageAsAppAlready = true;
      } else {
        await managementGraphWrite(microsoftTenantId, `/servicePrincipals/${exoSpId}/appRoleAssignments`, "POST", {
          principalId: exoSpId,
          resourceId: exoResourceSpId,
          appRoleId: EXCHANGE_MANAGE_AS_APP_ROLE_ID,
        });
        result.manageAsAppGranted = true;
      }
    } else {
      result.warnings.push(
        "Service principal do Exchange Online não encontrado no tenant — pulei a permissão Exchange.ManageAsApp.",
      );
    }

    // 4. Atribui os papéis de diretório (Exchange + Conformidade) ao SP do app.
    const roleAssignments = await managementGraphGet<{ value: Array<{ roleDefinitionId: string }> }>(
      microsoftTenantId,
      filterPath("/roleManagement/directory/roleAssignments", `principalId eq '${exoSpId}'`),
    );
    const present = new Set((roleAssignments.value ?? []).map((a) => a.roleDefinitionId));
    for (const role of DIRECTORY_ROLES) {
      if (present.has(role.id)) {
        result.rolesAlready.push(role.name);
        continue;
      }
      try {
        await managementGraphWrite(microsoftTenantId, "/roleManagement/directory/roleAssignments", "POST", {
          roleDefinitionId: role.id,
          principalId: exoSpId,
          directoryScopeId: "/",
        });
        result.rolesAssigned.push(role.name);
      } catch (err) {
        // "A conflicting object ... already exists": corrida/propagação — trata como já presente.
        if (err instanceof ManagementGraphError && /conflict|already exists|already assigned/i.test(err.message)) {
          result.rolesAlready.push(role.name);
        } else {
          throw err;
        }
      }
    }

    logger.info({ tenant: microsoftTenantId, ...result }, "App Exchange provisionado automaticamente");
    return result;
  } catch (err) {
    if (err instanceof ExchangeProvisionError) throw err;
    if (err instanceof ManagementGraphError) {
      const needsConsent = err.status === 403 || err.status === 401;
      const msg = needsConsent
        ? "O app WNR Audit – Management ainda não tem (ou não foi reconsentido com) as permissões necessárias neste tenant: " +
          "Application.ReadWrite.All, AppRoleAssignment.ReadWrite.All e RoleManagement.ReadWrite.Directory. " +
          "Rode tools/fix-wnr-management-exchange.ps1 (como Global Admin da Winner) e reconsinta este tenant."
        : `Falha ao provisionar o app Exchange: ${err.message}`;
      throw new ExchangeProvisionError(msg, needsConsent);
    }
    throw new ExchangeProvisionError(`Falha ao provisionar o app Exchange: ${(err as Error).message}`);
  }
}
