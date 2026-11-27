import type { MicrosoftTenant, PostureControl } from "@workspace/db";
import { graphGetAllPages, GraphApiError } from "../graphClient";
import { getTenantCapabilities } from "./capabilities";

interface GraphUser {
  id: string;
  accountEnabled: boolean;
  assignedLicenses?: Array<{ skuId: string }>;
  userType?: string;
  signInActivity?: { lastSignInDateTime?: string };
}

export async function evaluateHygieneArea(
  tenant: MicrosoftTenant,
): Promise<{ score: number; controls: PostureControl[] }> {
  const controls: PostureControl[] = [];
  const capabilities = await getTenantCapabilities(tenant.id);

  let users: GraphUser[] = [];
  try {
    const selectFields = capabilities.hasP1
      ? "id,accountEnabled,assignedLicenses,userType,signInActivity"
      : "id,accountEnabled,assignedLicenses,userType";
    users = await graphGetAllPages<GraphUser>(
      tenant.microsoftTenantId,
      `/users?$select=${selectFields}&$top=999`,
      { maxPages: 5 },
    );
  } catch (err) {
    if (err instanceof GraphApiError && (err.status === 403 || err.status === 401)) {
      return {
        score: 100,
        controls: [
          {
            key: "hygiene_permission_missing",
            title: "Higiene de contas",
            status: "nao_aplicavel",
            current: "—",
            expected: "Permissão Directory.Read.All não consentida neste tenant",
            canRemediate: false,
          },
        ],
      };
    }
    throw err;
  }

  const disabledWithLicense = users.filter((u) => !u.accountEnabled && (u.assignedLicenses?.length ?? 0) > 0);
  controls.push({
    key: "disabled_with_license",
    title: "Contas desabilitadas ainda licenciadas",
    status: disabledWithLicense.length === 0 ? "conforme" : "nao_conforme",
    current: `${disabledWithLicense.length} de ${users.length} usuários`,
    expected: "0 — economia direta de licença",
    canRemediate: false,
  });

  const guests = users.filter((u) => u.userType === "Guest");
  controls.push({
    key: "guest_accounts",
    title: "Contas de convidado (guest)",
    status: guests.length === 0 ? "conforme" : "nao_conforme",
    current: `${guests.length} convidados`,
    expected: "Revisar periodicamente — sem convidados sem uso",
    canRemediate: false,
  });

  if (capabilities.hasP1) {
    const ninetyDaysAgo = Date.now() - 90 * 24 * 60 * 60 * 1000;
    const inactive = users.filter((u) => {
      const last = u.signInActivity?.lastSignInDateTime;
      return u.accountEnabled && (!last || new Date(last).getTime() < ninetyDaysAgo);
    });
    controls.push({
      key: "inactive_users",
      title: "Usuários inativos > 90 dias",
      status: inactive.length === 0 ? "conforme" : "nao_conforme",
      current: `${inactive.length} de ${users.length} usuários`,
      expected: "0 — segurança + economia de licença",
      canRemediate: false,
    });
  } else {
    controls.push({
      key: "inactive_users",
      title: "Usuários inativos > 90 dias",
      status: "nao_aplicavel",
      current: "—",
      expected: "Requer Entra ID P1 (signInActivity)",
      canRemediate: false,
    });
  }

  const applicable = controls.filter((c) => c.status !== "nao_aplicavel");
  const conformes = applicable.filter((c) => c.status === "conforme").length;
  const score = applicable.length > 0 ? Math.round((conformes / applicable.length) * 100) : 100;

  return { score, controls };
}
