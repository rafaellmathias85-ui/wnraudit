const MS_AUTH_BASE = "https://login.microsoftonline.com";
const GRAPH_BASE = "https://graph.microsoft.com/v1.0";

interface CachedToken {
  accessToken: string;
  expiresAt: number;
}

const tokenCache = new Map<string, CachedToken>();

function getManagementCredentials(): { clientId: string; clientSecret: string } {
  const clientId = process.env.WNR_MANAGEMENT_CLIENT_ID;
  const clientSecret = process.env.WNR_MANAGEMENT_CLIENT_SECRET;
  if (!clientId || !clientSecret) {
    throw new Error("App de escrita (WNR Audit – Management) não configurado");
  }
  return { clientId, clientSecret };
}

export function managementAppConfigured(): boolean {
  return Boolean(process.env.WNR_MANAGEMENT_CLIENT_ID && process.env.WNR_MANAGEMENT_CLIENT_SECRET);
}

async function fetchManagementToken(microsoftTenantId: string): Promise<string> {
  const { clientId, clientSecret } = getManagementCredentials();
  const res = await fetch(`${MS_AUTH_BASE}/${encodeURIComponent(microsoftTenantId)}/oauth2/v2.0/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      grant_type: "client_credentials",
      scope: "https://graph.microsoft.com/.default",
    }),
  });
  const data = (await res.json()) as Record<string, unknown>;
  if (!res.ok) {
    throw new ManagementGraphError(
      (data.error_description as string) ?? `Falha ao obter token de escrita: HTTP ${res.status}`,
      res.status,
    );
  }
  return data.access_token as string;
}

async function getManagementToken(microsoftTenantId: string, forceRefresh = false): Promise<string> {
  if (!forceRefresh) {
    const cached = tokenCache.get(microsoftTenantId);
    if (cached && cached.expiresAt > Date.now() + 60_000) return cached.accessToken;
  }
  const accessToken = await fetchManagementToken(microsoftTenantId);
  tokenCache.set(microsoftTenantId, { accessToken, expiresAt: Date.now() + 55 * 60 * 1000 });
  return accessToken;
}

/**
 * Permissões de aplicação (roles) que o app de gestão REALMENTE tem neste tenant,
 * lidas de um token novo (forçado), para refletir um consentimento recém-feito.
 * Lança ManagementGraphError se nem token sai (app não consentido no tenant).
 */
export async function getManagementTokenRoles(microsoftTenantId: string): Promise<string[]> {
  const token = await getManagementToken(microsoftTenantId, true);
  const payload = token.split(".")[1] ?? "";
  try {
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as { roles?: unknown };
    return Array.isArray(claims.roles) ? claims.roles.filter((r): r is string => typeof r === "string") : [];
  } catch {
    return [];
  }
}

// Um token cacheado pode ser ANTERIOR a um (re)consentimento do tenant — nesse
// caso o Graph responde 401/403 mesmo com o consent já feito. Renova o token
// (forçado) e tenta a chamada mais uma vez antes de desistir.
function isAuthStatus(status: number): boolean {
  return status === 401 || status === 403;
}

export class ManagementGraphError extends Error {
  constructor(message: string, public readonly status: number) {
    super(message);
    this.name = "ManagementGraphError";
  }
}

async function parseErrorBody(res: Response): Promise<string> {
  try {
    const data = (await res.json()) as { error?: { message?: string; code?: string } };
    return data.error?.message ? `${data.error.code ?? ""} ${data.error.message}`.trim() : `HTTP ${res.status}`;
  } catch {
    return `HTTP ${res.status}`;
  }
}

export async function managementGraphGet<T>(microsoftTenantId: string, path: string): Promise<T> {
  const call = (token: string) => fetch(`${GRAPH_BASE}${path}`, { headers: { Authorization: `Bearer ${token}` } });
  let res = await call(await getManagementToken(microsoftTenantId));
  if (isAuthStatus(res.status)) res = await call(await getManagementToken(microsoftTenantId, true));
  if (!res.ok) throw new ManagementGraphError(await parseErrorBody(res), res.status);
  return res.json() as Promise<T>;
}

// Ações assíncronas do Graph (ex.: copy) respondem 202 com a URL de progresso
// no header Location, sem corpo. Retorna essa URL pra poll separado.
export async function managementGraphAsyncAction(
  microsoftTenantId: string,
  path: string,
  body: unknown,
): Promise<string> {
  const token = await getManagementToken(microsoftTenantId);
  const res = await fetch(`${GRAPH_BASE}${path}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (res.status !== 202) throw new ManagementGraphError(await parseErrorBody(res), res.status);
  const location = res.headers.get("location");
  if (!location) throw new ManagementGraphError("Graph não retornou URL de acompanhamento da cópia", 502);
  return location;
}

export interface AsyncOperationStatus {
  status: "notStarted" | "inProgress" | "completed" | "failed" | "waiting" | string;
  percentageComplete?: number;
  resourceId?: string;
  error?: { message?: string };
}

// A URL de monitoramento retornada pelo Graph é pública (não exige Bearer) —
// documentado pela Microsoft para a API de long-running operations.
export async function pollAsyncOperation(monitorUrl: string): Promise<AsyncOperationStatus> {
  const res = await fetch(monitorUrl);
  if (!res.ok) throw new ManagementGraphError(`Falha ao consultar status da cópia: HTTP ${res.status}`, res.status);
  return res.json() as Promise<AsyncOperationStatus>;
}

export async function managementGraphWrite<T>(
  microsoftTenantId: string,
  path: string,
  method: "POST" | "PATCH" | "DELETE",
  body?: unknown,
): Promise<T | null> {
  const call = (token: string) => fetch(`${GRAPH_BASE}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  let res = await call(await getManagementToken(microsoftTenantId));
  if (isAuthStatus(res.status)) res = await call(await getManagementToken(microsoftTenantId, true));
  if (!res.ok) throw new ManagementGraphError(await parseErrorBody(res), res.status);
  if (res.status === 204) return null;
  const text = await res.text();
  return text ? (JSON.parse(text) as T) : null;
}
