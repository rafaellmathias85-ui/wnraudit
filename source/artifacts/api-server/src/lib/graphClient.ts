import { getWnrAuditOAuthCredentials } from "./oauth";

const MS_AUTH_BASE = "https://login.microsoftonline.com";
const GRAPH_BASE = "https://graph.microsoft.com/v1.0";

interface CachedToken {
  accessToken: string;
  expiresAt: number;
}

// Cache em memória por tenant — token app-only dura ~1h, reusar evita um
// round-trip de auth a cada chamada do Graph.
const tokenCache = new Map<string, CachedToken>();

async function fetchAppOnlyToken(microsoftTenantId: string): Promise<string> {
  const { clientId, clientSecret } = getWnrAuditOAuthCredentials();

  const res = await fetch(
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

  const data = (await res.json()) as Record<string, unknown>;
  if (!res.ok) {
    const desc = data.error_description as string | undefined;
    throw new Error(desc ?? `Falha ao obter token Graph: HTTP ${res.status}`);
  }

  return data.access_token as string;
}

export async function getAppOnlyGraphToken(microsoftTenantId: string): Promise<string> {
  const cached = tokenCache.get(microsoftTenantId);
  if (cached && cached.expiresAt > Date.now() + 60_000) {
    return cached.accessToken;
  }
  const accessToken = await fetchAppOnlyToken(microsoftTenantId);
  tokenCache.set(microsoftTenantId, { accessToken, expiresAt: Date.now() + 55 * 60 * 1000 });
  return accessToken;
}

// Um token em cache pode ter sido emitido ANTES de um admin conceder uma
// permissão nova — nesse caso ele continua "válido" (não expirado) mas sem o
// role novo, e fica preso em 401/403 até expirar sozinho em até 55min. Chamar
// isso após um 401/403 força a próxima chamada a buscar um token fresco.
export function invalidateAppOnlyGraphToken(microsoftTenantId: string): void {
  tokenCache.delete(microsoftTenantId);
}

// O relatório getSharePointSiteUsageDetail frequentemente vem com a coluna
// "Site URL" vazia (bug reconhecido da Microsoft), mas o "Site Id" sempre
// vem preenchido — e o Graph resolve um site diretamente pelo GUID puro via
// /sites/{guid}, sem precisar do id composto (hostname,siteId,webId). Batching
// evita 1 round-trip por site.
export async function resolveSitesByIds(
  microsoftTenantId: string,
  siteIds: string[],
): Promise<Map<string, { webUrl: string; displayName: string }>> {
  const token = await getAppOnlyGraphToken(microsoftTenantId);
  const result = new Map<string, { webUrl: string; displayName: string }>();
  const unique = [...new Set(siteIds)].filter((id) => id && id !== "00000000-0000-0000-0000-000000000000");
  const BATCH_SIZE = 20;

  for (let i = 0; i < unique.length; i += BATCH_SIZE) {
    const chunk = unique.slice(i, i + BATCH_SIZE);
    const body = {
      requests: chunk.map((id, idx) => ({
        id: String(idx),
        method: "GET",
        url: `/sites/${id}?$select=id,displayName,webUrl`,
      })),
    };
    const res = await fetch(`${GRAPH_BASE}/$batch`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!res.ok) continue; // enriquecimento é best-effort — não derruba a chamada principal
    const data = (await res.json()) as {
      responses: Array<{ id: string; status: number; body?: { displayName?: string; webUrl?: string } }>;
    };
    for (let j = 0; j < chunk.length; j++) {
      const r = data.responses.find((x) => x.id === String(j));
      if (r?.status === 200 && r.body?.webUrl) {
        result.set(chunk[j], { webUrl: r.body.webUrl, displayName: r.body.displayName ?? chunk[j] });
      }
    }
  }

  return result;
}

// Domínio inicial (.onmicrosoft.com) do tenant — o Connect-ExchangeOnline do
// conector (Fase 2) exige -Organization com esse domínio, não o GUID. Cacheia
// porque não muda e evita 1 round-trip Graph por chamada do conector EXO.
const initialDomainCache = new Map<string, string>();
export async function getInitialDomain(microsoftTenantId: string): Promise<string> {
  const cached = initialDomainCache.get(microsoftTenantId);
  if (cached) return cached;
  const token = await getAppOnlyGraphToken(microsoftTenantId);
  const res = await fetch(`${GRAPH_BASE}/organization?$select=verifiedDomains`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const data = (await res.json()) as {
    value?: Array<{ verifiedDomains?: Array<{ name: string; isInitial?: boolean }> }>;
    error?: { message?: string; code?: string };
  };
  if (!res.ok) {
    if (res.status === 401 || res.status === 403) invalidateAppOnlyGraphToken(microsoftTenantId);
    throw new GraphApiError(data.error?.message ?? `Falha ao resolver domínio do tenant (HTTP ${res.status})`, res.status, data.error?.code);
  }
  const domains = data.value?.[0]?.verifiedDomains ?? [];
  const initial = domains.find((d) => d.isInitial)?.name ?? domains[0]?.name;
  if (!initial) throw new GraphApiError("Tenant sem domínio .onmicrosoft.com identificável", 404);
  initialDomainCache.set(microsoftTenantId, initial);
  return initial;
}

export class GraphApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly code?: string,
  ) {
    super(message);
    this.name = "GraphApiError";
  }
}

/**
 * GET no Graph com paginação automática via @odata.nextLink.
 * Retorna todos os itens de `value` concatenados (uso em coletores batch,
 * não pensado pra listas enormes sem limite).
 */
export async function graphGetAllPages<T>(
  microsoftTenantId: string,
  path: string,
  opts: { maxPages?: number } = {},
): Promise<T[]> {
  const maxPages = opts.maxPages ?? 20;
  const token = await getAppOnlyGraphToken(microsoftTenantId);
  let url = path.startsWith("https://") ? path : `${GRAPH_BASE}${path}`;
  const items: T[] = [];

  for (let page = 0; page < maxPages; page++) {
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${token}`, ConsistencyLevel: "eventual" },
    });
    const data = (await res.json()) as {
      value?: T[];
      "@odata.nextLink"?: string;
      error?: { message?: string; code?: string };
    };

    if (!res.ok) {
      if (res.status === 401 || res.status === 403) invalidateAppOnlyGraphToken(microsoftTenantId);
      throw new GraphApiError(
        data.error?.message ?? `Graph retornou HTTP ${res.status} em ${path}`,
        res.status,
        data.error?.code,
      );
    }

    items.push(...(data.value ?? []));
    if (!data["@odata.nextLink"]) break;
    url = data["@odata.nextLink"];
  }

  return items;
}

/**
 * Busca um relatório do Graph (ex.: getSharePointSiteUsageDetail) que
 * responde com um 302 pra uma URL de download pré-autenticada contendo um
 * CSV. O fetch do Node segue o redirect automaticamente e descarta o header
 * Authorization na troca de origem (graph.microsoft.com -> reports.office.com),
 * como manda o spec de fetch — não precisa de tratamento manual aqui.
 */
export async function graphGetReportCsv(microsoftTenantId: string, path: string): Promise<string> {
  const token = await getAppOnlyGraphToken(microsoftTenantId);
  const url = path.startsWith("https://") ? path : `${GRAPH_BASE}${path}`;
  const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok) {
    let message = `Graph retornou HTTP ${res.status} em ${path}`;
    let code: string | undefined;
    try {
      const data = (await res.json()) as { error?: { message?: string; code?: string } };
      if (data.error?.message) message = data.error.message;
      code = data.error?.code;
    } catch {
      // corpo de erro não é JSON — mantém a mensagem genérica
    }
    if (res.status === 401 || res.status === 403) invalidateAppOnlyGraphToken(microsoftTenantId);
    throw new GraphApiError(message, res.status, code);
  }
  return res.text();
}

// Por padrão a Microsoft anonimiza nomes de usuário/grupo/site em todos os
// relatórios (desde set/2021, por privacidade) — isso faz "Site URL" e
// "Owner Display Name" virarem hashes/GUIDs vazios no CSV do site usage.
// Essa chamada desliga essa anonimização pro tenant (equivalente ao toggle
// "Exibir nomes ocultos..." no admin center), sem precisar de ação manual
// por cliente. Só existe na API beta do Graph.
export async function setDisplayConcealedNames(microsoftTenantId: string, displayConcealedNames: boolean): Promise<void> {
  const token = await getAppOnlyGraphToken(microsoftTenantId);
  const res = await fetch("https://graph.microsoft.com/beta/admin/reportSettings", {
    method: "PATCH",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ displayConcealedNames }),
  });
  if (!res.ok && res.status !== 204) {
    let message = `Graph retornou HTTP ${res.status} ao atualizar reportSettings`;
    let code: string | undefined;
    try {
      const data = (await res.json()) as { error?: { message?: string; code?: string } };
      if (data.error?.message) message = data.error.message;
      code = data.error?.code;
    } catch {
      // corpo de erro não é JSON
    }
    if (res.status === 401 || res.status === 403) invalidateAppOnlyGraphToken(microsoftTenantId);
    throw new GraphApiError(message, res.status, code);
  }
}

// O job de relatório de versões (PnP, delegado) precisa de um destino DENTRO
// de uma biblioteca do próprio site — resolvemos a biblioteca padrão (/drive,
// singular) em vez de assumir o nome "Shared Documents" (que nem sempre existe
// ou tem esse nome exato, dependendo do idioma/configuração do site).
export async function getSiteDefaultDriveWebUrl(microsoftTenantId: string, siteId: string): Promise<string> {
  const token = await getAppOnlyGraphToken(microsoftTenantId);
  const res = await fetch(`${GRAPH_BASE}/sites/${siteId}/drive?$select=webUrl`, { headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok) {
    if (res.status === 401 || res.status === 403) invalidateAppOnlyGraphToken(microsoftTenantId);
    throw new GraphApiError(`Falha ao resolver biblioteca padrão do site (HTTP ${res.status})`, res.status);
  }
  const data = (await res.json()) as { webUrl?: string };
  if (!data.webUrl) throw new GraphApiError("Este site não tem uma biblioteca de documentos padrão", 404);
  return data.webUrl;
}

// Lê o conteúdo de um arquivo pelo nome na raiz da biblioteca padrão do site
// — usado pro CSV temporário do relatório de versões. deleteAfter=false
// permite espiar o progresso enquanto o job ainda está escrevendo o arquivo,
// sem apagar no meio do processamento. Retorna null se o arquivo ainda não
// existe (job nem começou a escrever).
export async function readAndDeleteSiteFile(
  microsoftTenantId: string,
  siteId: string,
  fileName: string,
  deleteAfter = true,
): Promise<string | null> {
  const token = await getAppOnlyGraphToken(microsoftTenantId);
  const path = `/sites/${siteId}/drive/root:/${encodeURIComponent(fileName)}`;
  const contentRes = await fetch(`${GRAPH_BASE}${path}:/content`, { headers: { Authorization: `Bearer ${token}` } });
  if (contentRes.status === 404) return null;
  if (!contentRes.ok) {
    if (contentRes.status === 401 || contentRes.status === 403) invalidateAppOnlyGraphToken(microsoftTenantId);
    throw new GraphApiError(`Falha ao ler relatório de versões (HTTP ${contentRes.status})`, contentRes.status);
  }
  const text = await contentRes.text();
  if (!deleteAfter) return text;
  await fetch(`${GRAPH_BASE}${path}:`, { method: "DELETE", headers: { Authorization: `Bearer ${token}` } }).catch(() => {});
  return text;
}

export interface DeltaResult<T> {
  items: T[];
  deltaLink: string;
}

// Leitura delta de uma biblioteca — primeira chamada usa o path (full sync),
// chamadas seguintes usam o deltaLink salvo (incremental). Pagina até achar
// o @odata.deltaLink e o devolve pra salvar e reusar da próxima vez. O header
// Prefer habilita os itens virem marcados quando só o COMPARTILHAMENTO mudou
// (não o conteúdo) — usado pela sincronização de permissões (catálogo 2.3).
export async function graphGetDelta<T>(microsoftTenantId: string, pathOrDeltaLink: string): Promise<DeltaResult<T>> {
  const token = await getAppOnlyGraphToken(microsoftTenantId);
  let url = pathOrDeltaLink.startsWith("https://") ? pathOrDeltaLink : `${GRAPH_BASE}${pathOrDeltaLink}`;
  const items: T[] = [];
  let deltaLink: string | null = null;

  // Delta pode ter muitas páginas em bibliotecas grandes — sem limite fixo
  // aqui (quem chama decide timeout/orçamento de tempo do job).
  for (let page = 0; page < 2000; page++) {
    const res = await fetch(url, {
      headers: {
        Authorization: `Bearer ${token}`,
        Prefer: "deltashowsharingchanges, hierarchicalsharing",
      },
    });
    const data = (await res.json()) as {
      value?: T[];
      "@odata.nextLink"?: string;
      "@odata.deltaLink"?: string;
      error?: { message?: string; code?: string };
    };
    if (!res.ok) {
      if (res.status === 401 || res.status === 403) invalidateAppOnlyGraphToken(microsoftTenantId);
      // 410 Gone / resyncRequired: o deltaLink expirou, quem chama precisa refazer full.
      throw new GraphApiError(data.error?.message ?? `Graph retornou HTTP ${res.status} no delta`, res.status, data.error?.code);
    }
    items.push(...(data.value ?? []));
    if (data["@odata.deltaLink"]) {
      deltaLink = data["@odata.deltaLink"];
      break;
    }
    if (!data["@odata.nextLink"]) break;
    url = data["@odata.nextLink"];
  }

  if (!deltaLink) throw new GraphApiError("Delta não retornou um deltaLink final — resultado pode estar incompleto", 502);
  return { items, deltaLink };
}
