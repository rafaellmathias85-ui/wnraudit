import type { Request, Response, NextFunction } from "express";

// Fase 1 anti-phishing (27/11/2026): só o perfil ADMIN do Helpdesk
// (actorRole = "super_admin" após o SSO) dispara ou agenda campanhas.
// SUPPORT e demais perfis (actorRole = "user", ou cookie antigo sem papel)
// ficam somente-leitura: continuam vendo campanhas e relatórios, mas não
// executam disparo, reenvio, teste de entrega nem configuração de entrega.
//
// Fail-closed: sessão sem papel (cookie anterior a esta versão) é negada até
// a pessoa reentrar pelo Helpdesk. Deve vir SEMPRE depois de requireAuth.
export function requireAdminActor(req: Request, res: Response, next: NextFunction): void {
  if (req.actorRole === "super_admin") {
    next();
    return;
  }
  res.status(403).json({
    error: req.actorEmail
      ? "Apenas o perfil ADMIN pode disparar ou agendar campanhas de phishing. Seu perfil tem acesso de leitura."
      : "Sua sessão é anterior à atualização de permissões. Volte ao Helpdesk e abra o Audit de novo.",
    forbiddenRole: true,
  });
}
