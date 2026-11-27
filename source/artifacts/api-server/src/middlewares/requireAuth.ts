import type { Request, Response, NextFunction } from "express";
import { eq } from "drizzle-orm";
import { db, customersTable } from "@workspace/db";
import { verifySsoSession, SSO_SESSION_COOKIE } from "../lib/ssoSession";

const PENDING_ALLOWLIST: ReadonlyArray<RegExp> = [
  /^\/me$/,
  /^\/healthz$/,
];

// Acesso ao Audit é decidido inteiramente pelo Helpdesk: quem chega aqui sem
// um cookie de sessão SSO válido (emitido por /api/sso/helpdesk) não está
// autenticado — não existe mais login direto (Clerk) no Audit.
export async function requireAuth(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  const ssoCookie = req.cookies?.[SSO_SESSION_COOKIE] as string | undefined;
  const ssoSession = ssoCookie ? verifySsoSession(ssoCookie) : null;

  if (!ssoSession) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }

  const [customer] = await db
    .select()
    .from(customersTable)
    .where(eq(customersTable.id, ssoSession.customerId))
    .limit(1);

  if (!customer) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }

  req.customer = customer;
  req.actorRole = ssoSession.role;
  req.actorEmail = ssoSession.email;

  if (customer.status !== "active") {
    const path = req.path;
    const allowed = PENDING_ALLOWLIST.some((rx) => rx.test(path));
    if (!allowed) {
      res.status(403).json({
        error: "PendingApproval",
        status: customer.status,
      });
      return;
    }
  }

  next();
}
