import app from "./app";
import { logger } from "./lib/logger";
import { ensureSchema } from "./lib/ensureSchema";
import { seedAlertPolicies } from "./lib/alerts/alertSeed";
import { runSignInCollector } from "./lib/alerts/signInCollector";
import { runDirectoryAuditCollector } from "./lib/alerts/directoryAuditCollector";
import { runMailRuleCollector } from "./lib/alerts/mailRuleCollector";
import { runPostureEvaluation } from "./lib/posture/postureEvaluator";
import { runRevealNamesSync } from "./lib/revealNamesSync";
import { registerJob, startScheduler } from "./lib/scheduler";
import "./lib/governance/registerEvaluators";

// Validações de ambiente obrigatórias — falham ruidosamente no boot,
// antes de aceitar qualquer requisição.
const SESSION_SECRET = process.env.SESSION_SECRET;
if (!SESSION_SECRET || SESSION_SECRET === "change-me-to-a-long-random-string") {
  throw new Error(
    "SESSION_SECRET inválido: defina um valor aleatório seguro (mínimo 32 chars) no .env."
  );
}
if (SESSION_SECRET.length < 32) {
  throw new Error(
    `SESSION_SECRET muito curto (${SESSION_SECRET.length} chars). Mínimo: 32 caracteres.`
  );
}

const rawPort = process.env["PORT"];

if (!rawPort) {
  throw new Error(
    "PORT environment variable is required but was not provided.",
  );
}

const port = Number(rawPort);

if (Number.isNaN(port) || port <= 0) {
  throw new Error(`Invalid PORT value: "${rawPort}"`);
}

function start() {
  // Ouve só em loopback — tráfego externo passa exclusivamente pelo nginx.
  // Evita exposição direta da API na internet mesmo se o firewall falhar.
  app.listen(port, "127.0.0.1", (err) => {
    if (err) {
      logger.error({ err }, "Error listening on port");
      process.exit(1);
    }

    logger.info({ port, host: "127.0.0.1" }, "Server listening");

    // Roda o bootstrap de schema em background, depois que a porta já abriu.
    // Se o banco estiver indisponível no momento do deploy, o servidor ainda
    // sobe (autoscale considera saudável) e as rotas que dependem do banco
    // retornarão 5xx até o banco voltar.
    ensureSchema()
      .then(() => seedAlertPolicies())
      .then(() => {
        registerJob({
          name: "signInCollector",
          cronExpr: "*/5 * * * *",
          lockTtlMs: 4 * 60 * 1000,
          run: runSignInCollector,
        });
        registerJob({
          name: "directoryAuditCollector",
          cronExpr: "*/5 * * * *",
          lockTtlMs: 4 * 60 * 1000,
          run: runDirectoryAuditCollector,
        });
        registerJob({
          name: "mailRuleCollector",
          cronExpr: "*/15 * * * *",
          lockTtlMs: 10 * 60 * 1000,
          run: runMailRuleCollector,
        });
        registerJob({
          name: "postureEvaluation",
          cronExpr: "0 6 * * *",
          lockTtlMs: 20 * 60 * 1000,
          run: runPostureEvaluation,
        });
        registerJob({
          name: "revealNamesSync",
          cronExpr: "0 */6 * * *",
          lockTtlMs: 10 * 60 * 1000,
          run: runRevealNamesSync,
        });
        startScheduler();
        // Primeira avaliação de postura logo no boot, pra não esperar até
        // 06h pra ter dado real na tela (reavaliação diária continua normal).
        runPostureEvaluation().catch((err) => logger.error({ err }, "Falha na avaliação inicial de postura"));
        // Idem pra correção de nomes ocultos — corrige tenants já conectados
        // sem esperar o próximo ciclo de 6h.
        runRevealNamesSync().catch((err) => logger.error({ err }, "Falha na sincronização inicial de nomes ocultos"));
      })
      .catch((schemaErr) => {
        logger.error(
          { err: schemaErr },
          "ensureSchema falhou no boot — servidor segue rodando, rotas que usam o banco podem falhar até o banco voltar",
        );
      });
  });
}

try {
  start();
} catch (err) {
  logger.error({ err }, "Fatal startup error");
  process.exit(1);
}
