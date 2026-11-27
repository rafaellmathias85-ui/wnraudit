import type { Request, Response, NextFunction } from "express";

// Quem pode ALTERAR Políticas de Alerta (ativar/desativar, criar, excluir,
// autorizar/provisionar, baseline). É uma lista NOMINAL por e-mail — não depende
// do papel no Helpdesk: o Maurício é SUPPORT lá e tem acesso total aqui; outros
// ADMIN do Helpdesk ficam só com leitura. Pode ser sobrescrita no .env por
// AUDIT_POLICY_ADMINS (e-mails separados por vírgula).
const DEFAULT_POLICY_ADMINS = ["rafael@wticorp.com.br", "mauricio@wticorp.com.br"];

function policyAdmins(): Set<string> {
  const raw = process.env.AUDIT_POLICY_ADMINS;
  const list = raw ? raw.split(",") : DEFAULT_POLICY_ADMINS;
  return new Set(list.map((e) => e.trim().toLowerCase()).filter(Boolean));
}

/** O ator da sessão pode alterar Políticas de Alerta? (cookie antigo sem e-mail → não) */
export function canManagePolicies(req: Request): boolean {
  const email = req.actorEmail?.toLowerCase();
  return Boolean(email && policyAdmins().has(email));
}

// Portão de ESCRITA das Políticas de Alerta. Fail-closed: sem e-mail na sessão
// (cookie anterior a esta versão) também é negado até re-entrar pelo Helpdesk.
// Deve vir SEMPRE depois de requireAuth (que preenche req.actorEmail).
export function requireFullAccess(req: Request, res: Response, next: NextFunction): void {
  if (!canManagePolicies(req)) {
    res.status(403).json({
      error: req.actorEmail
        ? "Somente Rafael e Maurício podem alterar políticas. Seu perfil tem acesso apenas de leitura."
        : "Sua sessão é anterior à atualização de permissões. Volte ao Helpdesk e abra o Audit de novo.",
      forbiddenRole: true,
    });
    return;
  }
  next();
}
