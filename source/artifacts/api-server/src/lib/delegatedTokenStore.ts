import crypto from "node:crypto";
import { refreshDelegatedCleanupToken } from "./oauth";

// Token delegado (login real de admin) pra ações que o Graph/PnP recusa em
// app-only. NUNCA persiste em disco/DB — só em memória, e só serve pra ações
// que o próprio admin disparou. O job de limpeza do SharePoint pode levar
// horas, bem mais que a validade de um access_token — por isso guardamos
// também o refresh_token (pedido via offline_access) e renovamos sozinhos
// quando alguém consulta o progresso, em vez de exigir login de novo.
interface DelegatedEntry {
  accessToken: string;
  refreshToken: string | null;
  microsoftTenantId: string;
  sharepointHostname: string;
  tenantId: string;
  siteUrl: string;
  accessTokenExpiresAt: number;
}

// Limite externo de quanto tempo guardamos a sessão mesmo renovando — não é
// pra virar armazenamento permanente, é só pra cobrir um job que demora horas.
const MAX_SESSION_MS = 6 * 60 * 60 * 1000;
const store = new Map<string, DelegatedEntry & { createdAt: number }>();

export function saveDelegatedToken(opts: {
  accessToken: string;
  refreshToken: string | null;
  microsoftTenantId: string;
  sharepointHostname: string;
  tenantId: string;
  siteUrl: string;
  expiresInSeconds: number;
}): string {
  const actionId = crypto.randomUUID();
  const now = Date.now();
  store.set(actionId, {
    accessToken: opts.accessToken,
    refreshToken: opts.refreshToken,
    microsoftTenantId: opts.microsoftTenantId,
    sharepointHostname: opts.sharepointHostname,
    tenantId: opts.tenantId,
    siteUrl: opts.siteUrl,
    accessTokenExpiresAt: now + opts.expiresInSeconds * 1000,
    createdAt: now,
  });
  setTimeout(() => store.delete(actionId), MAX_SESSION_MS).unref();
  return actionId;
}

async function resolveEntry(entry: DelegatedEntry & { createdAt: number }, actionId: string): Promise<string | null> {
  if (Date.now() - entry.createdAt > MAX_SESSION_MS) {
    store.delete(actionId);
    return null;
  }
  if (entry.accessTokenExpiresAt > Date.now() + 60_000) {
    return entry.accessToken;
  }
  if (!entry.refreshToken) return null;
  try {
    const refreshed = await refreshDelegatedCleanupToken(entry.microsoftTenantId, entry.refreshToken, entry.sharepointHostname);
    entry.accessToken = refreshed.accessToken;
    entry.refreshToken = refreshed.refreshToken;
    entry.accessTokenExpiresAt = Date.now() + refreshed.expiresInSeconds * 1000;
    return entry.accessToken;
  } catch {
    store.delete(actionId);
    return null;
  }
}

// Retorna um access_token válido pra essa ação, renovando via refresh_token
// se o que está em memória já expirou (ou está perto disso). Verifica o site
// exato usado no login — uso normal, de uma ação pontual nesse site.
export async function getDelegatedToken(actionId: string, tenantId: string, siteUrl: string): Promise<string | null> {
  const entry = store.get(actionId);
  if (!entry) return null;
  if (entry.tenantId !== tenantId || entry.siteUrl !== siteUrl) return null;
  return resolveEntry(entry, actionId);
}

// Mesma coisa, mas sem exigir que seja o MESMO site do login — usado pra
// varreduras em lote (ex.: todos os sites do tenant), já que o escopo
// AllSites.FullControl pedido no login já é por natureza válido pro tenant
// inteiro, não só pro site onde o admin autenticou.
export async function getDelegatedTokenForTenant(actionId: string, tenantId: string): Promise<string | null> {
  const entry = store.get(actionId);
  if (!entry) return null;
  if (entry.tenantId !== tenantId) return null;
  return resolveEntry(entry, actionId);
}
