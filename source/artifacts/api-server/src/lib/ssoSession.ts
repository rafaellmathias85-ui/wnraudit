import crypto from "crypto";

// Sessão interna criada após o handoff vindo do Helpdesk (SSO). Assinada com
// SESSION_SECRET (o mesmo segredo já usado para assinar o state do OAuth da
// Microsoft neste projeto) — não depende do Clerk.

export const SSO_SESSION_COOKIE = "wnraudit_sso_session";

export type ActorRole = "super_admin" | "user";

interface SsoSessionPayload {
  customerId: string;
  // Papel do ATOR que entrou (ADMIN→super_admin / SUPPORT→user no Helpdesk).
  // Opcional por compatibilidade com cookies antigos (sem role) — nesse caso o
  // backend trata como não-admin (fail-closed), e o usuário readquire escrita ao
  // re-entrar pelo Helpdesk.
  role?: ActorRole;
  // E-mail do ator (vem do Helpdesk). Usado na lista nominal de quem pode
  // alterar Políticas de Alerta. Opcional por compatibilidade com cookies antigos.
  email?: string;
  exp: number;
}

function getSessionSecret(): string {
  const secret = process.env.SESSION_SECRET;
  if (!secret) throw new Error("SESSION_SECRET não configurado");
  return secret;
}

export function signSsoSession(
  customerId: string,
  ttlMs: number,
  actor: { role?: ActorRole; email?: string } = {},
): string {
  const payload: SsoSessionPayload = {
    customerId,
    role: actor.role,
    email: actor.email?.trim().toLowerCase(),
    exp: Date.now() + ttlMs,
  };
  const b64 = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const sig = crypto.createHmac("sha256", getSessionSecret()).update(b64).digest("hex");
  return `${b64}.${sig}`;
}

export function verifySsoSession(token: string): { customerId: string; role?: ActorRole; email?: string } | null {
  const dotIndex = token.lastIndexOf(".");
  if (dotIndex === -1) return null;
  const b64 = token.slice(0, dotIndex);
  const sig = token.slice(dotIndex + 1);
  let expected: string;
  try {
    expected = crypto.createHmac("sha256", getSessionSecret()).update(b64).digest("hex");
  } catch {
    return null;
  }
  if (sig.length !== expected.length) return null;
  if (!crypto.timingSafeEqual(Buffer.from(sig, "hex"), Buffer.from(expected, "hex"))) return null;

  let payload: SsoSessionPayload;
  try {
    payload = JSON.parse(Buffer.from(b64, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (typeof payload.customerId !== "string" || Date.now() > payload.exp) return null;
  const role = payload.role === "super_admin" || payload.role === "user" ? payload.role : undefined;
  const email = typeof payload.email === "string" && payload.email ? payload.email : undefined;
  return { customerId: payload.customerId, role, email };
}
