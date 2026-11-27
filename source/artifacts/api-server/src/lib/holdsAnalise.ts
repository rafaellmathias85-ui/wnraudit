// Retenção e holds do Purview: QUEM prende um site do SharePoint/OneDrive e COMO soltar só ele.
// Funções puras (sem rede), testadas em holdsAnalise.test.ts. Os dados vêm de ipps-policy.ps1 (holds-list).

export type LocaisPolitica = {
  exchange: string[]; exchangeExc: string[];
  sharepoint: string[]; sharepointExc: string[];
  onedrive: string[]; onedriveExc: string[];
  grupos: string[]; gruposExc: string[];
  teamsCanais: string[]; teamsChats: string[];
  escoposAdaptaveis: string[];
};
export type RegraRetencao = { nome: string; duracao: string; acao: string; contarDe: string; rotuloPublicado: string };
export type PoliticaRetencao = {
  name: string; guid: string; enabled: boolean; mode: string; type: string;
  preservationLock: boolean; adaptive: boolean; workloads: string[];
  locais: LocaisPolitica; regras: RegraRetencao[]; distribuicao: string; alteradaEm: string | null;
};
export type HoldEdiscovery = { name: string; enabled: boolean; mode: string; sharepoint: string[]; exchange: string[]; pastasPublicas: string[]; distribuicao: string };
export type CasoEdiscovery = { name: string; status: string; tipo: string; holds: HoldEdiscovery[] };
export type RotuloRetencao = { name: string; record: boolean; regulatory: boolean; acao: string; duracao: string; tipo: string };
export type InventarioHolds = { policies: PoliticaRetencao[]; labels: RotuloRetencao[]; cases: CasoEdiscovery[] };

const arr = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : v == null || v === '' ? [] : [String(v)]);

/** Normaliza o que vem do PowerShell (listas de 1 item viram texto no JSON; nulos viram listas vazias). */
export function normalizarInventario(raw: any): InventarioHolds {
  const loc = (l: any): LocaisPolitica => ({
    exchange: arr(l?.exchange), exchangeExc: arr(l?.exchangeExc), sharepoint: arr(l?.sharepoint), sharepointExc: arr(l?.sharepointExc),
    onedrive: arr(l?.onedrive), onedriveExc: arr(l?.onedriveExc), grupos: arr(l?.grupos), gruposExc: arr(l?.gruposExc),
    teamsCanais: arr(l?.teamsCanais), teamsChats: arr(l?.teamsChats), escoposAdaptaveis: arr(l?.escoposAdaptaveis),
  });
  const lista = (v: any): any[] => (Array.isArray(v) ? v : v ? [v] : []);
  return {
    policies: lista(raw?.policies).map((p) => ({
      name: String(p.name), guid: String(p.guid ?? ''), enabled: !!p.enabled, mode: String(p.mode ?? ''), type: String(p.type ?? ''),
      preservationLock: !!p.preservationLock, adaptive: !!p.adaptive, workloads: arr(p.workloads), locais: loc(p.locais),
      regras: lista(p.regras).map((r) => ({ nome: String(r.nome ?? ''), duracao: String(r.duracao ?? ''), acao: String(r.acao ?? ''), contarDe: String(r.contarDe ?? ''), rotuloPublicado: String(r.rotuloPublicado ?? '') })),
      distribuicao: String(p.distribuicao ?? ''), alteradaEm: p.alteradaEm ?? null,
    })),
    labels: lista(raw?.labels).map((l) => ({ name: String(l.name), record: !!l.record, regulatory: !!l.regulatory, acao: String(l.acao ?? ''), duracao: String(l.duracao ?? ''), tipo: String(l.tipo ?? '') })),
    cases: lista(raw?.cases).map((c) => ({
      name: String(c.name), status: String(c.status ?? ''), tipo: String(c.tipo ?? ''),
      holds: lista(c.holds).map((h) => ({ name: String(h.name), enabled: !!h.enabled, mode: String(h.mode ?? ''), sharepoint: arr(h.sharepoint), exchange: arr(h.exchange), pastasPublicas: arr(h.pastasPublicas), distribuicao: String(h.distribuicao ?? '') })),
    })),
  };
}

/** Endereço do conjunto de sites (raiz, /sites/x, /teams/x ou /personal/x), minúsculo e sem barra no fim. */
export function urlDoSite(entrada: string): string | null {
  let u: URL;
  try { u = new URL(entrada.trim()); } catch { return null; }
  if (u.protocol !== 'https:' || !/\.sharepoint\.com$/i.test(u.hostname)) return null;
  const m = u.pathname.match(/^\/(sites|teams|personal)\/([^/]+)/i);
  return (`https://${u.hostname}` + (m ? `/${m[1]}/${decodeURIComponent(m[2])}` : '')).toLowerCase();
}

export const ehOneDrive = (url: string) => /-my\.sharepoint\.com/i.test(url);
const mesmoSite = (a: string, b: string) => urlDoSite(a) === urlDoSite(b) && urlDoSite(a) !== null;
const temTodos = (l: string[]) => l.some((x) => x.toLowerCase() === 'all');

/** A política guarda (impede apagar) o que pega? Retenção só de exclusão ("Delete") não segura nada. */
export function bloqueiaExclusao(p: Pick<PoliticaRetencao, 'regras' | 'type'>): boolean {
  if (!p.regras.length) return p.type.toLowerCase() === 'hold';
  return p.regras.some((r) => /keep/i.test(r.acao) || (!r.acao && r.duracao !== ''));
}

export type Achado = {
  tipo: 'retencao' | 'ediscovery';
  nome: string; caso?: string;
  ativa: boolean;
  /** como o site está na política: "excecao" = política pega todos (solta com exceção); "local" = site listado (solta removendo) */
  modo: 'excecao' | 'local' | null;
  /** true = não dá para afirmar (escopo adaptável ou grupo do Microsoft 365) */
  talvez: boolean;
  bloqueia: boolean;
  preservationLock: boolean;
  podeSoltar: boolean;
  motivo: string;
};

/** Toda política e todo hold de eDiscovery que pegam o site, com o jeito de soltar só ele. */
export function quemPrendeOSite(entrada: string, inv: InventarioHolds): { site: string; oneDrive: boolean; achados: Achado[] } {
  const site = urlDoSite(entrada);
  if (!site) throw new Error('Informe o endereço de um site do SharePoint ou de um OneDrive (https://….sharepoint.com/…).');
  const od = ehOneDrive(site);
  const achados: Achado[] = [];
  for (const p of inv.policies) {
    const locs = od ? p.locais.onedrive : p.locais.sharepoint, exc = od ? p.locais.onedriveExc : p.locais.sharepointExc;
    const base = { tipo: 'retencao' as const, nome: p.name, ativa: p.enabled, bloqueia: bloqueiaExclusao(p), preservationLock: p.preservationLock };
    const onde = od ? 'todos os OneDrives' : 'todos os sites do SharePoint';
    if (p.adaptive || p.locais.escoposAdaptaveis.length) {
      achados.push({ ...base, modo: null, talvez: true, podeSoltar: false, motivo: `Política com escopo adaptável (${p.locais.escoposAdaptaveis.join(', ') || 'consulta dinâmica'}): o site entra se combinar com a consulta do escopo. Ajuste o escopo no Purview.` });
      continue;
    }
    if (locs.some((l) => mesmoSite(l, site))) {
      achados.push({ ...base, modo: 'local', talvez: false, podeSoltar: !p.preservationLock, motivo: 'O site está listado nos locais da política.' });
    } else if (temTodos(locs)) {
      if (exc.some((l) => mesmoSite(l, site))) continue; // já é exceção: não pega
      achados.push({ ...base, modo: 'excecao', talvez: false, podeSoltar: !p.preservationLock, motivo: `A política vale para ${onde}, e o site não está entre as exceções.` });
    } else if (!od && temTodos(p.locais.grupos)) {
      achados.push({ ...base, modo: null, talvez: true, podeSoltar: false, motivo: 'A política vale para todos os Grupos do Microsoft 365: se este site for de um grupo (equipe do Teams, por exemplo), ele está preso. A exceção é feita pelo grupo, no Purview.' });
    }
  }
  for (const c of inv.cases) for (const h of c.holds) {
    if (h.sharepoint.some((l) => mesmoSite(l, site))) {
      achados.push({ tipo: 'ediscovery', nome: h.name, caso: c.name, ativa: h.enabled, modo: 'local', talvez: false, bloqueia: true, preservationLock: false, podeSoltar: true,
        motivo: `O site está no hold "${h.name}" do caso de eDiscovery "${c.name}".` });
    }
  }
  // o que está ativo e bloqueia primeiro
  achados.sort((a, b) => Number(b.ativa && b.bloqueia) - Number(a.ativa && a.bloqueia) || Number(a.talvez) - Number(b.talvez));
  return { site, oneDrive: od, achados };
}
