import { Router, type IRouter } from "express";
import crypto from "crypto";
import { eq } from "drizzle-orm";
import { db, customersTable } from "@workspace/db";
import { logger } from "../lib/logger";
import { signSsoSession, SSO_SESSION_COOKIE } from "../lib/ssoSession";

function getSharedCustomerId(): string {
  const id = process.env.AUDIT_SHARED_CUSTOMER_ID;
  if (!id) throw new Error("AUDIT_SHARED_CUSTOMER_ID não configurado");
  return id;
}

const router: IRouter = Router();

// Mapeia o role do Helpdesk para o role interno do Audit. Só ADMIN e SUPPORT
// do Helpdesk têm acesso — qualquer outro role é recusado aqui mesmo que o
// Helpdesk (que já filtra isso ao emitir o token) tenha alguma falha.
const ROLE_MAP: Record<string, "super_admin" | "user"> = {
  ADMIN: "super_admin",
  SUPPORT: "user",
};

function getHandoffSecret(): string {
  const secret = process.env.HELPDESK_SSO_SECRET;
  if (!secret) throw new Error("HELPDESK_SSO_SECRET não configurado");
  return secret;
}

function verifyHandoffToken(
  token: string,
): { email: string; name: string | null; role: string } | null {
  const dotIndex = token.lastIndexOf(".");
  if (dotIndex === -1) return null;
  const b64 = token.slice(0, dotIndex);
  const sig = token.slice(dotIndex + 1);
  let expected: string;
  try {
    expected = crypto.createHmac("sha256", getHandoffSecret()).update(b64).digest("hex");
  } catch {
    return null;
  }
  if (sig.length !== expected.length) return null;
  if (!crypto.timingSafeEqual(Buffer.from(sig, "hex"), Buffer.from(expected, "hex"))) return null;

  let payload: { email: string; name?: string; role: string; iat: number; exp: number };
  try {
    payload = JSON.parse(Buffer.from(b64, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (Date.now() > payload.exp) return null;
  return { email: payload.email, name: payload.name ?? null, role: payload.role };
}

// GET /api/sso/helpdesk?token=... — chamado após redirect do Helpdesk
// (/api/audit-sso lá). Valida o token de curta duração e cria a sessão
// interna do Audit via cookie.
//
// Acesso ao Audit não é gerenciado por conta individual aqui — quem pode
// entrar é decidido inteiramente pelo Helpdesk (role ADMIN/SUPPORT). Todo
// mundo que passa por esse handoff cai na MESMA conta compartilhada
// (AUDIT_SHARED_CUSTOMER_ID), que é quem realmente possui os tenants,
// probes etc. cadastrados. A tela de "Usuários" dentro do Audit não é usada
// para controlar quem entra.
router.get("/sso/helpdesk", async (req, res): Promise<void> => {
  const token = req.query.token as string | undefined;
  const frontendBase = (process.env.FRONTEND_BASE_URL || "").replace(/\/$/, "");

  if (!token) {
    res.status(400).send("Token ausente");
    return;
  }

  const claims = verifyHandoffToken(token);
  if (!claims) {
    res.status(401).send("Token inválido ou expirado");
    return;
  }

  const mappedRole = ROLE_MAP[claims.role];
  if (!mappedRole) {
    res.status(403).send("Perfil sem acesso ao Audit");
    return;
  }

  const sharedCustomerId = getSharedCustomerId();
  const [customer] = await db
    .select()
    .from(customersTable)
    .where(eq(customersTable.id, sharedCustomerId))
    .limit(1);

  if (!customer) {
    logger.error({ sharedCustomerId }, "SSO Helpdesk: AUDIT_SHARED_CUSTOMER_ID não encontrado");
    res.status(500).send("Conta compartilhada do Audit não configurada corretamente");
    return;
  }

  await db
    .update(customersTable)
    .set({ lastLoginAt: new Date() })
    .where(eq(customersTable.id, customer.id));

  logger.info(
    { customerId: customer.id, actorEmail: claims.email, actorRole: claims.role },
    "SSO Helpdesk: sessão criada na conta compartilhada",
  );

  const sessionToken = signSsoSession(customer.id, 12 * 60 * 60 * 1000, { role: mappedRole, email: claims.email });
  res.cookie(SSO_SESSION_COOKIE, sessionToken, {
    httpOnly: true,
    secure: true,
    sameSite: "lax",
    maxAge: 12 * 60 * 60 * 1000,
    path: "/",
  });
  res.redirect(`${frontendBase}/dashboard`);
});

// GET /api/sso/logout — limpa a sessão interna do Audit e manda o usuário de
// volta para o Helpdesk (raiz do domínio). Não existe "logout" de verdade sem
// Clerk: quem controla a sessão de identidade é o Helpdesk.
router.get("/sso/logout", (_req, res): void => {
  res.clearCookie(SSO_SESSION_COOKIE, { path: "/" });
  res.redirect("/");
});

export default router;
