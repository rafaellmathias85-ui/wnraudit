// Testes de "quem prende este site". Rodar: npx tsx src/lib/holdsAnalise.test.ts (sem rede, sem tenant).
export {};
let falhas = 0;
const ok = (nome: string, cond: boolean, d = '') => { console.log(cond ? `  OK   ${nome}` : `  FALHOU  ${nome} ${d}`); if (!cond) falhas++; };

(async () => {
  const h = await import('./holdsAnalise');
  const vazio = { exchange: [], exchangeExc: [], sharepoint: [], sharepointExc: [], onedrive: [], onedriveExc: [], grupos: [], gruposExc: [], teamsCanais: [], teamsChats: [], escoposAdaptaveis: [] };
  const pol = (over: any) => ({ name: 'P', guid: 'g', enabled: true, mode: 'Enforce', type: 'Hold', preservationLock: false, adaptive: false, workloads: ['SharePoint'],
    regras: [{ nome: 'r', duracao: 'Unlimited', acao: 'Keep', contarDe: '', rotuloPublicado: '' }], distribuicao: 'Success', alteradaEm: null, ...over, locais: { ...vazio, ...(over.locais ?? {}) } });
  const inv = (policies: any[], cases: any[] = []) => ({ policies, labels: [], cases });
  const SITE = 'https://contoso.sharepoint.com/sites/Financeiro';

  console.log('1) Endereço do site');
  ok('link profundo vira o endereço do site', h.urlDoSite('https://contoso.sharepoint.com/sites/Financeiro/Shared%20Documents/Forms/AllItems.aspx?id=1') === 'https://contoso.sharepoint.com/sites/financeiro');
  ok('site raiz', h.urlDoSite('https://contoso.sharepoint.com/') === 'https://contoso.sharepoint.com');
  ok('OneDrive (personal)', h.urlDoSite('https://contoso-my.sharepoint.com/personal/ana_contoso_com/Documents') === 'https://contoso-my.sharepoint.com/personal/ana_contoso_com');
  ok('endereço que não é SharePoint é recusado', h.urlDoSite('https://exemplo.com/sites/x') === null && h.urlDoSite('nada') === null);

  console.log('\n2) Quem prende o site');
  let r = h.quemPrendeOSite(SITE, inv([pol({ name: 'Todos os sites', locais: { sharepoint: ['All'] } })]));
  ok('política com "todos os sites" pega o site → soltar com exceção', r.achados.length === 1 && r.achados[0].modo === 'excecao' && r.achados[0].bloqueia && r.achados[0].podeSoltar, JSON.stringify(r.achados));
  r = h.quemPrendeOSite(SITE, inv([pol({ locais: { sharepoint: ['All'], sharepointExc: ['https://contoso.sharepoint.com/sites/financeiro/'] } })]));
  ok('site já nas exceções → não pega', r.achados.length === 0);
  r = h.quemPrendeOSite(SITE + '/Lists/x', inv([pol({ name: 'Só o financeiro', locais: { sharepoint: ['https://CONTOSO.sharepoint.com/sites/Financeiro'] } })]));
  ok('site listado (maiúsculas e link profundo) → soltar removendo o local', r.achados[0]?.modo === 'local');
  r = h.quemPrendeOSite('https://contoso-my.sharepoint.com/personal/ana_contoso_com', inv([pol({ name: 'SP', locais: { sharepoint: ['All'] } }), pol({ name: 'OD', locais: { onedrive: ['All'] } })]));
  ok('OneDrive: só a política de OneDrive pega (a de SharePoint não)', r.oneDrive && r.achados.length === 1 && r.achados[0].nome === 'OD');
  r = h.quemPrendeOSite(SITE, inv([pol({ preservationLock: true, locais: { sharepoint: ['All'] } })]));
  ok('Preservation Lock → pega, mas não pode soltar', r.achados[0]?.preservationLock && !r.achados[0].podeSoltar);
  r = h.quemPrendeOSite(SITE, inv([pol({ regras: [{ nome: 'r', duracao: '365', acao: 'Delete', contarDe: '', rotuloPublicado: '' }], locais: { sharepoint: ['All'] } })]));
  ok('retenção só de exclusão ("Delete") não bloqueia apagar', r.achados[0]?.bloqueia === false);
  r = h.quemPrendeOSite(SITE, inv([pol({ adaptive: true, locais: { escoposAdaptaveis: ['Sites do RH'] } })]));
  ok('escopo adaptável → "talvez" e sem botão de soltar', r.achados[0]?.talvez && !r.achados[0].podeSoltar);
  r = h.quemPrendeOSite(SITE, inv([pol({ locais: { grupos: ['All'] } })]));
  ok('todos os Grupos do Microsoft 365 → "talvez" (site de grupo)', r.achados[0]?.talvez === true);
  r = h.quemPrendeOSite(SITE, inv([], [{ name: 'Caso 1', status: 'Active', tipo: 'eDiscovery', holds: [{ name: 'Hold A', enabled: true, mode: 'Enforce', sharepoint: [SITE], exchange: [], pastasPublicas: [], distribuicao: 'Success' }] }]));
  ok('hold de eDiscovery com o site → identifica o caso e o hold', r.achados[0]?.tipo === 'ediscovery' && r.achados[0].caso === 'Caso 1' && r.achados[0].nome === 'Hold A' && r.achados[0].modo === 'local');
  r = h.quemPrendeOSite(SITE, inv([pol({ name: 'Retenção de emails' })]));
  ok('caso real Biodelic: política ativa mas sem nenhum local → não prende nada', r.achados.length === 0);
  r = h.quemPrendeOSite(SITE, inv([pol({ name: 'Desligada', enabled: false, locais: { sharepoint: ['All'] } }), pol({ name: 'Ligada', locais: { sharepoint: ['All'] } })]));
  ok('a ativa vem primeiro', r.achados[0]?.nome === 'Ligada' && r.achados[1]?.ativa === false);
  let erro = false; try { h.quemPrendeOSite('nada', inv([])); } catch { erro = true; }
  ok('endereço inválido → erro claro', erro);

  console.log('\n3) Dados do PowerShell');
  const n = h.normalizarInventario({ policies: { name: 'Uma', enabled: true, locais: { sharepoint: 'All' }, regras: { nome: 'r', acao: 'Keep', duracao: 'Unlimited' } }, labels: null, cases: [] });
  ok('lista de 1 item vinda como objeto/texto vira lista', n.policies.length === 1 && n.policies[0].locais.sharepoint[0] === 'All' && n.policies[0].regras.length === 1 && n.labels.length === 0);

  console.log(falhas ? `\n${falhas} FALHA(S)` : '\nTodos os testes passaram.');
  process.exit(falhas ? 1 : 0);
})();
