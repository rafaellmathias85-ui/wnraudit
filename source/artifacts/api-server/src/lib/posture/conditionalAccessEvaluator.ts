import type { MicrosoftTenant, PostureControl } from "@workspace/db";
import { graphGetAllPages, GraphApiError } from "../graphClient";
import { getTenantCapabilities } from "./capabilities";

interface CaPolicy {
  id: string;
  displayName: string;
  state: "enabled" | "disabled" | "enabledForReportingButNotEnforced";
}

export async function evaluateConditionalAccessArea(
  tenant: MicrosoftTenant,
): Promise<{ score: number; controls: PostureControl[] }> {
  const capabilities = await getTenantCapabilities(tenant.id);

  if (!capabilities.hasP1) {
    return {
      score: 100,
      controls: [
        {
          key: "ca_not_licensed",
          title: "Acesso Condicional",
          status: "nao_aplicavel",
          current: "—",
          expected: "Requer Entra ID P1",
          canRemediate: false,
        },
      ],
    };
  }

  const controls: PostureControl[] = [];

  try {
    const policies = await graphGetAllPages<CaPolicy>(
      tenant.microsoftTenantId,
      "/identity/conditionalAccess/policies",
      { maxPages: 3 },
    );

    const active = policies.filter((p) => p.state === "enabled").length;
    const reportOnly = policies.filter((p) => p.state === "enabledForReportingButNotEnforced").length;
    const disabled = policies.filter((p) => p.state === "disabled").length;

    controls.push({
      key: "ca_policies_exist",
      title: "Políticas de Acesso Condicional existentes",
      status: policies.length > 0 ? "conforme" : "nao_conforme",
      current: `${policies.length} políticas (${active} ativas, ${reportOnly} report-only, ${disabled} desativadas)`,
      expected: "Ao menos 1 política ativa cobrindo MFA",
      canRemediate: false,
    });

    const mfaPolicyActive = policies.some(
      (p) => p.state === "enabled" && /mfa/i.test(p.displayName),
    );
    controls.push({
      key: "ca_mfa_enforced",
      title: "MFA exigido via Acesso Condicional",
      status: mfaPolicyActive ? "conforme" : "nao_conforme",
      current: mfaPolicyActive ? "Política de MFA ativa encontrada" : "Nenhuma política de MFA ativa identificada pelo nome",
      expected: "Política ativa exigindo MFA para todos os usuários",
      canRemediate: true,
    });

    if (reportOnly > 0) {
      controls.push({
        key: "ca_report_only_pending",
        title: "Políticas em report-only aguardando promoção",
        status: "nao_conforme",
        current: `${reportOnly} política(s) em report-only`,
        expected: "0 — revisar e promover para ativo",
        canRemediate: false,
      });
    }
  } catch (err) {
    if (err instanceof GraphApiError && (err.status === 403 || err.status === 401)) {
      controls.push({
        key: "ca_permission_missing",
        title: "Acesso Condicional",
        status: "nao_aplicavel",
        current: "—",
        expected: "Permissão Policy.Read.All não consentida neste tenant",
        canRemediate: false,
      });
    } else {
      controls.push({
        key: "ca_error",
        title: "Acesso Condicional",
        status: "erro",
        current: err instanceof Error ? err.message : "Falha ao avaliar",
        expected: "—",
        canRemediate: false,
      });
    }
  }

  const applicable = controls.filter((c) => c.status !== "nao_aplicavel");
  const conformes = applicable.filter((c) => c.status === "conforme").length;
  const score = applicable.length > 0 ? Math.round((conformes / applicable.length) * 100) : 100;

  return { score, controls };
}
