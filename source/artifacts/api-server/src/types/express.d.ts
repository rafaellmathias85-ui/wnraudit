import type { Customer } from "@workspace/db";

declare global {
  namespace Express {
    interface Request {
      customer?: Customer;
      // Papel do ator da sessão SSO (ADMIN→super_admin / SUPPORT→user). Pode ser
      // undefined em cookies antigos (tratar como não-admin).
      actorRole?: "super_admin" | "user";
      // E-mail do ator da sessão SSO (minúsculo). undefined em cookies antigos.
      actorEmail?: string;
    }
  }
}

export {};
