import express, { type Express } from "express";
import cors from "cors";
import cookieParser from "cookie-parser";
import helmet from "helmet";
import { rateLimit } from "express-rate-limit";
import pinoHttp from "pino-http";
import router from "./routes";
import { logger } from "./lib/logger";
import { ROTAS_RASTREIO_PUBLICO, tokenDoCaminho } from "./lib/phishingRateLimit";

const app: Express = express();

// Behind nginx: trust the first proxy hop so req.ip reflects the real client
// (X-Forwarded-For) instead of 127.0.0.1. Required for phishing scanner IP
// detection and accurate rate limiting.
app.set("trust proxy", 1);

app.use(
  pinoHttp({
    logger,
    serializers: {
      req(req) {
        return {
          id: req.id,
          method: req.method,
          url: req.url?.split("?")[0],
        };
      },
      res(res) {
        return {
          statusCode: res.statusCode,
        };
      },
    },
  }),
);

// Security headers
app.use(
  helmet({
    contentSecurityPolicy: false, // frontend served separately
    crossOriginEmbedderPolicy: false,
  }),
);

// Rotas públicas de rastreio da simulação: o escritório inteiro de um cliente
// sai pela mesma internet (NAT), então NÃO podem ser limitadas por IP — senão,
// a partir de certa pessoa, cliques e envios somem ou viram erro (que entrega o
// teste). São limitadas por TOKEN (cada pessoa), com teto por IP alto só contra
// abuso. Helpers em lib/phishingRateLimit.ts. Ver docs/auditoria-anti-phishing.md (C2).

// Global: 300 req/min por IP — pula as rotas públicas de rastreio (tratadas abaixo).
app.use(
  rateLimit({
    windowMs: 60 * 1000,
    max: 300,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    skip: (req) => ROTAS_RASTREIO_PUBLICO.test(req.path),
    message: { error: "Muitas requisições. Tente novamente em um minuto." },
  }),
);

// Rastreio por token: cada pessoa gera ~3–8 requisições; 60/15 min sobra.
// Requisição sem token no caminho (ex.: token malformado) cai numa chave fixa
// com o mesmo teto, sem afetar os demais.
const limitePorToken = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 60,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  keyGenerator: (req) => `tok:${tokenDoCaminho(req.path) ?? "sem-token"}`,
  // Pixel e redirect devem sempre responder algo renderizável; o excesso é
  // ignorado em silêncio (o evento já foi contado na 1ª vez, é idempotente).
  handler: (_req, res) => res.status(204).end(),
});
// Teto por IP só contra abuso automatizado — alto o bastante para um escritório grande.
const tetoAbusoPorIp = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 5000,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  handler: (_req, res) => res.status(204).end(),
});
app.use(ROTAS_RASTREIO_PUBLICO, tetoAbusoPorIp, limitePorToken);

const allowedOrigin =
  process.env.NODE_ENV === "production"
    ? process.env.FRONTEND_BASE_URL?.replace(/\/$/, "") || false
    : true;
app.use(cors({ credentials: true, origin: allowedOrigin }));
app.use(express.json({ limit: "2mb" }));
app.use(express.urlencoded({ extended: true, limit: "2mb" }));
app.use(cookieParser());

app.get("/api/healthz", (_req, res) => {
  res.json({ status: "ok" });
});

app.use("/api", router);

app.use((_req, res) => {
  res.redirect(301, "/");
});

export default app;
