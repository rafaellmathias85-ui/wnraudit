// Preservation Hold Library (PHL) de um site, pelo Graph (app de leitura, Sites.Read.All).
// A PHL é criada pelo SharePoint quando uma retenção/hold passa a valer no site; ela guarda as
// cópias do que foi editado ou apagado. PHL com conteúdo = a retenção já agiu ali.
import { getAppOnlyGraphToken } from "./graphClient";

export type SituacaoPhl = { verificado: boolean; existe: boolean; tamanhoBytes: number | null; itens: number | null; erro?: string };

async function get(token: string, path: string): Promise<any> {
  const r = await fetch(`https://graph.microsoft.com/v1.0${path}`, { headers: { Authorization: `Bearer ${token}` } });
  if (!r.ok) throw new Error(`Graph ${r.status} em ${path.split("?")[0]}`);
  return r.json();
}

/** site = endereço do conjunto de sites, já normalizado (urlDoSite). */
export async function situacaoPhl(microsoftTenantId: string, site: string): Promise<SituacaoPhl> {
  try {
    const token = await getAppOnlyGraphToken(microsoftTenantId);
    const u = new URL(site);
    const s = await get(token, u.pathname && u.pathname !== "/" ? `/sites/${u.hostname}:${u.pathname}?$select=id` : `/sites/${u.hostname}?$select=id`);
    const listas = await get(token, `/sites/${s.id}/lists?$select=id,displayName,list&$top=500`);
    const phl = (listas.value ?? []).find((l: any) => l?.list?.template === "preservationHold" || l?.displayName === "Preservation Hold Library");
    if (!phl) return { verificado: true, existe: false, tamanhoBytes: null, itens: null };
    const drive = await get(token, `/sites/${s.id}/lists/${phl.id}/drive?$select=id`);
    const raiz = await get(token, `/drives/${drive.id}/root?$select=size,folder`);
    return { verificado: true, existe: true, tamanhoBytes: Number(raiz.size ?? 0), itens: Number(raiz.folder?.childCount ?? 0) };
  } catch (e) {
    return { verificado: false, existe: false, tamanhoBytes: null, itens: null, erro: String((e as Error)?.message ?? e).slice(0, 200) };
  }
}
