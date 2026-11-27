// Testes da Fase 1 do anti-phishing (sem rede, sem banco).
// Rodar: npx tsx src/lib/phishingHardening.test.ts
export {};
let falhas = 0;
const ok = (nome: string, cond: boolean, d = "") => {
  console.log(cond ? `  OK   ${nome}` : `  FALHOU  ${nome} ${d}`);
  if (!cond) falhas++;
};

(async () => {
  const UUID = "11111111-2222-4333-8444-555555555555";

  // 1) Rate limit por token (C2): chave por pessoa, não por IP do escritório
  console.log("1) Rate limit por token");
  const { ROTAS_RASTREIO_PUBLICO, tokenDoCaminho } = await import("./phishingRateLimit");
  ok("extrai token do pixel", tokenDoCaminho(`/api/phishing/track/${UUID}/open`) === UUID);
  ok("extrai token do clique", tokenDoCaminho(`/api/phishing/track/${UUID}/click`) === UUID);
  ok("extrai token da captura", tokenDoCaminho(`/api/phishing/capture-info/${UUID}`) === UUID);
  ok("extrai token do treinamento", tokenDoCaminho(`/api/phishing/training/${UUID}`) === UUID);
  ok("token em MAIÚSCULAS normaliza p/ minúsculas", tokenDoCaminho(`/api/phishing/track/${UUID.toUpperCase()}/open`) === UUID);
  ok("caminho sem token → null (cai em chave fixa)", tokenDoCaminho("/api/phishing/track/lixo/open") === null);
  ok("rota pública de rastreio reconhecida", ROTAS_RASTREIO_PUBLICO.test(`/api/phishing/track/${UUID}/open`));
  ok("rota autenticada NÃO é pública", !ROTAS_RASTREIO_PUBLICO.test("/api/phishing/campaigns"));
  ok("config autenticada NÃO é pública", !ROTAS_RASTREIO_PUBLICO.test("/api/phishing/config"));

  // 2) RBAC de disparo (A1): só ADMIN (super_admin)
  console.log("\n2) RBAC — só ADMIN dispara");
  const { requireAdminActor } = await import("../middlewares/requireAdminActor");
  const rodar = (actorRole?: string, actorEmail?: string) => {
    let chamouNext = false;
    let status = 0;
    let body: any = null;
    const req: any = { actorRole, actorEmail };
    const res: any = { status(c: number) { status = c; return this; }, json(b: any) { body = b; return this; } };
    requireAdminActor(req, res, () => { chamouNext = true; });
    return { chamouNext, status, body };
  };
  const admin = rodar("super_admin", "rafael@wticorp.com.br");
  ok("ADMIN passa (next)", admin.chamouNext && admin.status === 0);
  const support = rodar("user", "suporte@wticorp.com.br");
  ok("SUPPORT é barrado com 403", !support.chamouNext && support.status === 403 && support.body?.forbiddenRole === true);
  const antigo = rodar(undefined, undefined);
  ok("sessão sem papel é barrada (fail-closed)", !antigo.chamouNext && antigo.status === 403);

  // 3) Reporte não vira clique (M9): {{REPORT_LINK}} não pode virar o link de clique
  console.log("\n3) injectTracking — reporte não conta como clique");
  const { injectTracking } = await import("./phishingMailer");
  const base = "https://sim.exemplo.com";
  const clickUrl = `${base}/api/phishing/track/${UUID}/click`;
  const html = injectTracking(`<a href="{{PHISHING_LINK}}">entrar</a><a href="{{REPORT_LINK}}">reportar</a>{{TRACKING_PIXEL}}`, UUID, base);
  ok("{{PHISHING_LINK}} vira o link de clique", html.includes(`href="${clickUrl}"`));
  ok("{{REPORT_LINK}} NÃO vira o link de clique", !html.includes(`"reportar"`) ? true : !html.match(/href="[^"]*track[^"]*click"[^>]*>reportar/i));
  ok("pixel de abertura injetado", html.includes(`/api/phishing/track/${UUID}/open`));
  ok("sem pixel duplicado quando há placeholder", html.split(`/track/${UUID}/open`).length === 2);

  console.log(falhas === 0 ? "\nTODOS OS TESTES PASSARAM" : `\n${falhas} TESTE(S) FALHARAM`);
  process.exit(falhas === 0 ? 0 : 1);
})();
