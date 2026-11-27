import express, { type Express } from "express";
import cors from "cors";
import cookieParser from "cookie-parser";
import helmet from "helmet";
import { rateLimit } from "express-rate-limit";
import pinoHttp from "pino-http";
import router from "./routes";
import { logger } from "./lib/logger";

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

// Global rate limiting: 300 req/min por IP
app.use(
  rateLimit({
    windowMs: 60 * 1000,
    max: 300,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    message: { error: "Muitas requisições. Tente novamente em um minuto." },
  }),
);

// Strict rate limiting for auth-adjacent endpoints
const strictLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: { error: "Limite de tentativas atingido. Tente novamente em 15 minutos." },
});
app.use("/api/phishing/track", strictLimiter);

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
