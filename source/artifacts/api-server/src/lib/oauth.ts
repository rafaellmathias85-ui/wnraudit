import crypto from "node:crypto";

const MS_AUTH_BASE = "https://login.microsoftonline.com";

export function getOAuthRedirectUri(): string {
  if (process.env.MS_OAUTH_REDIRECT_URI) return process.env.MS_OAUTH_REDIRECT_URI;
  const domain = process.env.REPLIT_DEV_DOMAIN;
  if (domain) return `https://${domain}/api/oauth/ms/callback`;
  return "http://localhost:3000/api/oauth/ms/callback";
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Resolve client ID + secret como par atômico: só usa WNR_API_* se AMBOS
 * estiverem configurados; caso contrário cai para o par MS_OAUTH_*.
 * Evita enviar o ID de um App Registration com o segredo de outro (AADSTS7000215).
 */
export function getWnrAuditOAuthCredentials(): { clientId: string; clientSecret: string } {
  let clientId: string | undefined;
  let clientSecret: string | undefined;

  if (process.env.WNR_API_CLIENT_ID && process.env.WNR_API_CLIENT_SECRET) {
    clientId = process.env.WNR_API_CLIENT_ID;
    clientSecret = process.env.WNR_API_CLIENT_SECRET;
  } else if (process.env.MS_OAUTH_CLIENT_ID && process.env.MS_OAUTH_CLIENT_SECRET) {
    clientId = process.env.MS_OAUTH_CLIENT_ID;
    clientSecret = process.env.MS_OAUTH_CLIENT_SECRET;
  }

  if (!clientId || !clientSecret) {
    throw new Error(
      "Credenciais OAuth incompletas: configure o par WNR_API_CLIENT_ID + WNR_API_CLIENT_SECRET ou MS_OAUTH_CLIENT_ID + MS_OAUTH_CLIENT_SECRET.",
    );
  }

  if (UUID_PATTERN.test(clientSecret)) {
    throw new Error(
      "O client secret configurado parece ser o 'Secret ID' (GUID) do Azure Portal. Use o campo 'Value' do segredo (Certificates & secrets).",
    );
  }

  return { clientId, clientSecret };
}

export function getWnrAuditOAuthClientId(): string {
  return getWnrAuditOAuthCredentials().clientId;
}

export function getWnrAuditOAuthClientSecret(): string {
  return getWnrAuditOAuthCredentials().clientSecret;
}

export function getOAuthClientSecretForClientId(clientId: string | null | undefined): string {
  if (
    clientId &&
    process.env.WNR_API_CLIENT_ID &&
    clientId === process.env.WNR_API_CLIENT_ID
  ) {
    const secret = process.env.WNR_API_CLIENT_SECRET;
    if (!secret) throw new Error("WNR_API_CLIENT_SECRET não configurado");
    return secret;
  }

  if (
    clientId &&
    process.env.MS_OAUTH_CLIENT_ID &&
    clientId === process.env.MS_OAUTH_CLIENT_ID
  ) {
    const secret = process.env.MS_OAUTH_CLIENT_SECRET;
    if (!secret) throw new Error("MS_OAUTH_CLIENT_SECRET não configurado");
    return secret;
  }

  return getWnrAuditOAuthClientSecret();
}

function getHmacKey(): string {
  const s = process.env.SESSION_SECRET;
  if (!s) throw new Error("SESSION_SECRET não configurado");
  return s;
}

export function createSignedState(tenantId: string, customerId: string): string {
  const payload = JSON.stringify({ tenantId, customerId, ts: Date.now() });
  const b64 = Buffer.from(payload).toString("base64url");
  const hmac = crypto.createHmac("sha256", getHmacKey()).update(b64).digest("hex");
  return `${b64}.${hmac}`;
}

export function verifySignedState(state: string): { tenantId: string; customerId: string } {
  const dotIndex = state.lastIndexOf(".");
  if (dotIndex === -1) throw new Error("Estado OAuth inválido");
  const b64 = state.slice(0, dotIndex);
  const sig = state.slice(dotIndex + 1);
  const expected = crypto.createHmac("sha256", getHmacKey()).update(b64).digest("hex");
  if (!crypto.timingSafeEqual(Buffer.from(sig, "hex"), Buffer.from(expected, "hex"))) {
    throw new Error("Assinatura do estado OAuth inválida");
  }
  const parsed = JSON.parse(Buffer.from(b64, "base64url").toString("utf8")) as {
    tenantId: string;
    customerId: string;
    ts: number;
  };
  const ageMs = Date.now() - parsed.ts;
  if (ageMs > 15 * 60 * 1000) throw new Error("Estado OAuth expirado (limite: 15 minutos)");
  return { tenantId: parsed.tenantId, customerId: parsed.customerId };
}

// Consentimento do app de escrita (WNR Audit – Management) é um fluxo à parte
// do "conectar tenant": não precisa atualizar microsoftTenantsTable, só
// confirmar visualmente que o admin aceitou. Usa o MESMO redirect_uri (já
// registrado no app), diferenciado só pelo conteúdo do state.
const MANAGEMENT_CONSENT_MARKER = "mgmt-consent";

export interface ManagementConsentChain {
  tenantId: string;
  customerId: string;
  // Reconsentimento disparado pela tela Políticas de Alerta: volta pra ela (e não
  // pra tela do tenant) e NÃO reaplica o baseline de Acesso Condicional — num
  // cliente já conectado isso recriaria políticas removidas de propósito.
  returnTo?: "policies";
}

export function signManagementConsentState(label: string, chain?: ManagementConsentChain): string {
  const payload = JSON.stringify({ kind: MANAGEMENT_CONSENT_MARKER, label, chain, ts: Date.now() });
  const b64 = Buffer.from(payload).toString("base64url");
  const hmac = crypto.createHmac("sha256", getHmacKey()).update(b64).digest("hex");
  return `${b64}.${hmac}`;
}

export function verifyManagementConsentState(state: string): { label: string; chain?: ManagementConsentChain } | null {
  try {
    const dotIndex = state.lastIndexOf(".");
    if (dotIndex === -1) return null;
    const b64 = state.slice(0, dotIndex);
    const sig = state.slice(dotIndex + 1);
    const expected = crypto.createHmac("sha256", getHmacKey()).update(b64).digest("hex");
    if (sig.length !== expected.length) return null;
    if (!crypto.timingSafeEqual(Buffer.from(sig, "hex"), Buffer.from(expected, "hex"))) return null;
    const parsed = JSON.parse(Buffer.from(b64, "base64url").toString("utf8")) as {
      kind?: string;
      label?: string;
      chain?: ManagementConsentChain;
      ts?: number;
    };
    if (parsed.kind !== MANAGEMENT_CONSENT_MARKER || !parsed.label) return null;
    return { label: parsed.label, chain: parsed.chain };
  } catch {
    return null;
  }
}

export function buildManagementAdminConsentUrl(opts: { microsoftTenantId: string; label: string; chain?: ManagementConsentChain }): string {
  const clientId = process.env.WNR_MANAGEMENT_CLIENT_ID;
  if (!clientId) throw new Error("WNR_MANAGEMENT_CLIENT_ID não configurado");
  const redirectUri = getOAuthRedirectUri();
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    scope: "https://graph.microsoft.com/.default",
    state: signManagementConsentState(opts.label, opts.chain),
  });
  return `${MS_AUTH_BASE}/${encodeURIComponent(opts.microsoftTenantId.trim())}/v2.0/adminconsent?${params.toString()}`;
}

export function buildAdminConsentUrl(opts: {
  microsoftTenantId: string;
  state: string;
}): string {
  const clientId = getWnrAuditOAuthClientId();
  const redirectUri = getOAuthRedirectUri();
  const tenantId = opts.microsoftTenantId.trim();
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    scope: "https://graph.microsoft.com/.default",
    state: opts.state,
  });
  return `${MS_AUTH_BASE}/${encodeURIComponent(tenantId)}/v2.0/adminconsent?${params.toString()}`;
}

export interface OrganizationInfo {
  tenantId: string;
  displayName: string | null;
  verifiedDomains: string[];
  defaultDomain: string | null;
}

export async function verifyClientCredentialsAccess(microsoftTenantId: string): Promise<OrganizationInfo> {
  const { clientId, clientSecret } = getWnrAuditOAuthCredentials();

  const tokenRes = await fetch(
    `${MS_AUTH_BASE}/${encodeURIComponent(microsoftTenantId)}/oauth2/v2.0/token`,
    {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        grant_type: "client_credentials",
        scope: "https://graph.microsoft.com/.default",
      }),
    },
  );

  const tokenData = await tokenRes.json() as Record<string, unknown>;

  if (!tokenRes.ok) {
    const desc = tokenData.error_description as string | undefined;
    const err = tokenData.error as string | undefined;
    throw new Error(desc ?? err ?? `Falha ao obter token: HTTP ${tokenRes.status}`);
  }

  const accessToken = tokenData.access_token as string;

  const graphRes = await fetch(
    "https://graph.microsoft.com/v1.0/organization?$select=id,displayName,verifiedDomains",
    {
      headers: { Authorization: `Bearer ${accessToken}` },
    },
  );

  if (!graphRes.ok) {
    const graphData = await graphRes.json() as Record<string, unknown>;
    const msg =
      ((graphData?.error as Record<string, unknown> | undefined)?.message as string | undefined)
      ?? `Graph API retornou ${graphRes.status}`;
    throw new Error(`Consentimento concedido, mas faltam permissões no Graph: ${msg}`);
  }

  const graphData = await graphRes.json() as {
    value?: Array<{
      id?: string;
      displayName?: string;
      verifiedDomains?: Array<{ name?: string; isDefault?: boolean }>;
    }>;
  };

  const org = graphData.value?.[0];
  if (!org?.id) {
    throw new Error("Não foi possível obter informações da organização Microsoft.");
  }

  const verifiedDomains = (org.verifiedDomains ?? [])
    .map((d) => d.name?.toLowerCase())
    .filter((d): d is string => Boolean(d));

  const defaultDomain = (org.verifiedDomains ?? [])
    .find((d) => d.isDefault && d.name)?.name?.toLowerCase() ?? null;

  return {
    tenantId: org.id,
    displayName: org.displayName ?? null,
    verifiedDomains,
    defaultDomain,
  };
}

// Algumas APIs do SharePoint (jobs de limpeza de histórico de versões) rejeitam
// autenticação app-only ("Cannot call this API with an app-only principal") —
// só aceitam um usuário real logado (delegated). Esse fluxo pede login
// interativo de um admin, pontual, só pra essa ação específica; o token NUNCA
// é persistido — fica em memória por poucos minutos (ver delegatedTokenStore.ts).
const DELEGATED_CLEANUP_MARKER = "version-cleanup-auth";

export interface DelegatedCleanupChain {
  tenantId: string;
  customerId: string;
  siteUrl: string;
}

function signDelegatedCleanupState(chain: DelegatedCleanupChain): string {
  const payload = JSON.stringify({ kind: DELEGATED_CLEANUP_MARKER, chain, ts: Date.now() });
  const b64 = Buffer.from(payload).toString("base64url");
  const hmac = crypto.createHmac("sha256", getHmacKey()).update(b64).digest("hex");
  return `${b64}.${hmac}`;
}

export function verifyDelegatedCleanupState(state: string): DelegatedCleanupChain | null {
  try {
    const dotIndex = state.lastIndexOf(".");
    if (dotIndex === -1) return null;
    const b64 = state.slice(0, dotIndex);
    const sig = state.slice(dotIndex + 1);
    const expected = crypto.createHmac("sha256", getHmacKey()).update(b64).digest("hex");
    if (sig.length !== expected.length) return null;
    if (!crypto.timingSafeEqual(Buffer.from(sig, "hex"), Buffer.from(expected, "hex"))) return null;
    const parsed = JSON.parse(Buffer.from(b64, "base64url").toString("utf8")) as {
      kind?: string;
      chain?: DelegatedCleanupChain;
      ts?: number;
    };
    if (parsed.kind !== DELEGATED_CLEANUP_MARKER || !parsed.chain) return null;
    if (Date.now() - (parsed.ts ?? 0) > 15 * 60 * 1000) return null;
    return parsed.chain;
  } catch {
    return null;
  }
}

export function buildDelegatedCleanupAuthUrl(opts: { microsoftTenantId: string; sharepointHostname: string; chain: DelegatedCleanupChain }): string {
  const clientId = getWnrAuditOAuthClientId();
  const redirectUri = getOAuthRedirectUri();
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: "code",
    response_mode: "query",
    scope: `https://${opts.sharepointHostname}/AllSites.FullControl offline_access`,
    state: signDelegatedCleanupState(opts.chain),
  });
  return `${MS_AUTH_BASE}/${encodeURIComponent(opts.microsoftTenantId)}/oauth2/v2.0/authorize?${params.toString()}`;
}

export interface DelegatedTokenResult {
  accessToken: string;
  refreshToken: string | null;
  expiresInSeconds: number;
}

export async function exchangeDelegatedCleanupCode(
  microsoftTenantId: string,
  code: string,
  sharepointHostname: string,
): Promise<DelegatedTokenResult> {
  const { clientId, clientSecret } = getWnrAuditOAuthCredentials();
  const res = await fetch(`${MS_AUTH_BASE}/${encodeURIComponent(microsoftTenantId)}/oauth2/v2.0/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      grant_type: "authorization_code",
      code,
      redirect_uri: getOAuthRedirectUri(),
      scope: `https://${sharepointHostname}/AllSites.FullControl offline_access`,
    }),
  });
  const data = (await res.json()) as Record<string, unknown>;
  if (!res.ok) {
    throw new Error((data.error_description as string) ?? `Falha ao trocar código por token: HTTP ${res.status}`);
  }
  return {
    accessToken: data.access_token as string,
    refreshToken: (data.refresh_token as string) ?? null,
    expiresInSeconds: Number(data.expires_in ?? 3600),
  };
}

// O job de limpeza do SharePoint pode levar horas — bem mais que a validade
// de um access_token (~1h). Em vez de exigir login de novo só pra CONSULTAR
// o progresso, usamos o refresh_token (pedido via offline_access) pra renovar
// silenciosamente. O refresh_token também nunca é persistido em disco/DB.
export async function refreshDelegatedCleanupToken(
  microsoftTenantId: string,
  refreshToken: string,
  sharepointHostname: string,
): Promise<DelegatedTokenResult> {
  const { clientId, clientSecret } = getWnrAuditOAuthCredentials();
  const res = await fetch(`${MS_AUTH_BASE}/${encodeURIComponent(microsoftTenantId)}/oauth2/v2.0/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      scope: `https://${sharepointHostname}/AllSites.FullControl offline_access`,
    }),
  });
  const data = (await res.json()) as Record<string, unknown>;
  if (!res.ok) {
    throw new Error((data.error_description as string) ?? `Falha ao renovar token: HTTP ${res.status}`);
  }
  return {
    accessToken: data.access_token as string,
    refreshToken: (data.refresh_token as string) ?? refreshToken,
    expiresInSeconds: Number(data.expires_in ?? 3600),
  };
}
