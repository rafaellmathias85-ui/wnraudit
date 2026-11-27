import type { MicrosoftTenant, PostureControl } from "@workspace/db";
import { graphGetAllPages, getAppOnlyGraphToken, GraphApiError } from "../graphClient";

interface SecurityDefaultsPolicy {
  isEnabled: boolean;
}

interface AuthMethodsPolicy {
  authenticationMethodConfigurations?: Array<{ id: string; state: "enabled" | "disabled" }>;
}

interface RegistrationDetail {
  isMfaRegistered: boolean;
}

async function graphGetSingle<T>(microsoftTenantId: string, path: string): Promise<T | null> {
  const token = await getAppOnlyGraphToken(microsoftTenantId);
  const res = await fetch(`https://graph.microsoft.com/v1.0${path}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as { error?: { message?: string } };
    throw new GraphApiError(data.error?.message ?? `Graph HTTP ${res.status} em ${path}`, res.status);
  }
  return res.json() as Promise<T>;
}

export async function evaluateMfaArea(tenant: MicrosoftTenant): Promise<{ score: number; controls: PostureControl[] }> {
  const controls: PostureControl[] = [];

  // Control 1: Security Defaults
  try {
    const sd = await graphGetSingle<SecurityDefaultsPolicy>(
      tenant.microsoftTenantId,
      "/policies/identitySecurityDefaultsEnforcementPolicy",
    );
    controls.push({
      key: "security_defaults",
      title: "Security Defaults ligado",
      status: sd?.isEnabled ? "conforme" : "nao_conforme",
      current: sd?.isEnabled ? "Ativado" : "Desativado",
      expected: "Ativado (tenants sem Acesso Condicional licenciado)",
      canRemediate: true,
    });
  } catch (err) {
    controls.push(errorControl("security_defaults", "Security Defaults ligado", err));
  }

  // Control 2: usuários sem MFA registrado (requer P1 — pode 403)
  try {
    const registrations = await graphGetAllPages<RegistrationDetail>(
      tenant.microsoftTenantId,
      "/reports/authenticationMethods/userRegistrationDetails?$top=999",
      { maxPages: 5 },
    );
    const total = registrations.length;
    const semMfa = registrations.filter((r) => !r.isMfaRegistered).length;
    controls.push({
      key: "users_without_mfa",
      title: "Usuários sem MFA registrado",
      status: semMfa === 0 ? "conforme" : "nao_conforme",
      current: `${semMfa} de ${total} usuários`,
      expected: "0 usuários",
      canRemediate: false,
    });
  } catch (err) {
    if (err instanceof GraphApiError && (err.status === 403 || err.status === 401)) {
      controls.push({
        key: "users_without_mfa",
        title: "Usuários sem MFA registrado",
        status: "nao_aplicavel",
        current: "—",
        expected: "Requer Entra ID P1",
        canRemediate: false,
      });
    } else {
      controls.push(errorControl("users_without_mfa", "Usuários sem MFA registrado", err));
    }
  }

  // Control 3: SMS/voz desabilitados (métodos fracos)
  try {
    const policy = await graphGetSingle<AuthMethodsPolicy>(
      tenant.microsoftTenantId,
      "/policies/authenticationMethodsPolicy",
    );
    const sms = policy?.authenticationMethodConfigurations?.find((c) => c.id === "Sms");
    const voice = policy?.authenticationMethodConfigurations?.find((c) => c.id === "Voice");
    const anyWeakEnabled = sms?.state === "enabled" || voice?.state === "enabled";
    controls.push({
      key: "weak_methods_disabled",
      title: "SMS e voz desabilitados",
      status: anyWeakEnabled ? "nao_conforme" : "conforme",
      current: anyWeakEnabled ? "SMS ou voz habilitado" : "Desabilitados",
      expected: "Desabilitados",
      canRemediate: true,
    });
  } catch (err) {
    controls.push(errorControl("weak_methods_disabled", "SMS e voz desabilitados", err));
  }

  const applicable = controls.filter((c) => c.status !== "nao_aplicavel");
  const conformes = applicable.filter((c) => c.status === "conforme").length;
  const score = applicable.length > 0 ? Math.round((conformes / applicable.length) * 100) : 100;

  return { score, controls };
}

function errorControl(key: string, title: string, err: unknown): PostureControl {
  return {
    key,
    title,
    status: "erro",
    current: err instanceof Error ? err.message : "Falha ao avaliar",
    expected: "—",
    canRemediate: false,
  };
}
