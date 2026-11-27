import { db, alertPoliciesTable } from "@workspace/db";
import { logger } from "../logger";

// Catálogo de políticas já com coletor implementado. Políticas do mockup
// ainda sem coletor real (A2, A5, A8, A17, A22, A27...) não entram aqui —
// só aparecem no catálogo quando o motor por trás delas existir de verdade.
const POLICIES: (typeof alertPoliciesTable.$inferInsert)[] = [
  {
    code: "A1",
    title: "Login fora do país permitido",
    description:
      "Identifica um login bem-sucedido a partir de um país fora da lista de países permitidos da organização.",
    category: "identidade",
    defaultSeverity: "critical",
    source: "signins",
    configurable: true,
    defaultParams: { allowedCountries: ["BR"] },
  },
  {
    code: "A2",
    title: "Login fora do horário corporativo",
    description: "Identifica login bem-sucedido fora da janela de horário corporativo configurada para o cliente.",
    category: "identidade",
    defaultSeverity: "medium",
    source: "signins",
    configurable: true,
    defaultParams: { startHour: 7, endHour: 20, days: [1, 2, 3, 4, 5, 6] },
  },
  {
    code: "A4",
    title: "Login com sucesso após múltiplas falhas",
    description: "Identifica autenticação bem-sucedida logo após várias tentativas falhadas para o mesmo usuário.",
    category: "identidade",
    defaultSeverity: "high",
    source: "signins",
    configurable: true,
    defaultParams: { failures: 3, windowMinutes: 30 },
  },
  {
    code: "A8",
    title: "Método de MFA removido ou alterado",
    description: "Identifica remoção ou alteração de método de MFA, com atenção redobrada em contas de administrador.",
    category: "identidade",
    defaultSeverity: "high",
    source: "directory_audits",
    configurable: false,
    defaultParams: {},
  },
  {
    code: "A12",
    title: "Usuário adicionado a função privilegiada",
    description: "Identifica adição de usuário a uma função administrativa privilegiada (Global Admin e similares).",
    category: "identidade",
    defaultSeverity: "critical",
    source: "directory_audits",
    configurable: false,
    defaultParams: {},
  },
  {
    code: "A17",
    title: "Regra de encaminhamento externo",
    description: "Identifica regra de caixa de entrada criada para encaminhar e-mails a um domínio externo.",
    category: "email_bec",
    defaultSeverity: "high",
    source: "mail_rules",
    configurable: false,
    defaultParams: {},
  },
];

export async function seedAlertPolicies(): Promise<void> {
  for (const policy of POLICIES) {
    await db.insert(alertPoliciesTable).values(policy).onConflictDoNothing({ target: alertPoliciesTable.code });
  }
  logger.info({ count: POLICIES.length }, "Catálogo de políticas de alerta verificado");
}
