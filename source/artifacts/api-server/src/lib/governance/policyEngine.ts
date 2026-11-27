import { eq } from "drizzle-orm";
import {
  db,
  policiesTable,
  policyRunsTable,
  actionPlansTable,
  actionPlanItemsTable,
  microsoftTenantsTable,
  type Policy,
  type MicrosoftTenant,
  type ActionPlan,
} from "@workspace/db";
import { logger } from "../logger";

export interface EvaluatedItem {
  targetType: string;
  targetRef: string;
  description: string;
  simulatedEffect: Record<string, unknown>;
}

export interface EvaluationResult {
  matchedCount: number;
  summary: Record<string, unknown>;
  items: EvaluatedItem[];
}

export interface PolicyEvaluator {
  evaluate(tenant: MicrosoftTenant, policy: Policy): Promise<EvaluationResult>;
}

export interface PolicyExecutor {
  // Aplica UM item do plano de verdade — lança erro em caso de falha (o
  // chamador marca o item como failed e segue pros próximos, não aborta tudo).
  apply(tenant: MicrosoftTenant, item: { targetType: string; targetRef: string; simulatedEffect: Record<string, unknown> | null }): Promise<void>;
}

const evaluators = new Map<string, PolicyEvaluator>();
const executors = new Map<string, PolicyExecutor>();

// Registro de avaliadores/executores por código de política (G1, G7, ... ou
// os códigos internos de catálogo como CATALOGO-STALE). Mantém o motor
// genérico — plugar um novo tipo de política é só registrar aqui, sem mexer
// no estado/transições abaixo.
export function registerPolicyEvaluator(code: string, evaluator: PolicyEvaluator): void {
  evaluators.set(code, evaluator);
}
export function registerPolicyExecutor(code: string, executor: PolicyExecutor): void {
  executors.set(code, executor);
}

async function resolveTenantById(tenantId: string): Promise<MicrosoftTenant | undefined> {
  const [tenant] = await db.select().from(microsoftTenantsTable).where(eq(microsoftTenantsTable.id, tenantId)).limit(1);
  return tenant;
}

// Executa uma política: sempre cria um policy_run. Em modo somente_relatorio
// o run JÁ É o resultado final — nenhum action_plan é criado, não existe nada
// pra aprovar ou executar (ver 3.2 do documento: toda política nova nasce
// nesse modo, e aqui é onde isso vira "não executa nada de verdade").
// Em simulacao/aplicar, o run vira um action_plan em draft — que ainda
// precisa ser submetido e aprovado antes de qualquer execução real.
export async function runPolicy(policyId: string): Promise<{ runId: string; actionPlanId: string | null }> {
  const [policy] = await db.select().from(policiesTable).where(eq(policiesTable.id, policyId)).limit(1);
  if (!policy) throw new Error("Política não encontrada");
  if (!policy.enabled) throw new Error("Política desabilitada");

  const tenant = await resolveTenantById(policy.microsoftTenantId);
  if (!tenant) throw new Error("Tenant da política não encontrado");

  const [run] = await db
    .insert(policyRunsTable)
    .values({ policyId: policy.id, microsoftTenantId: policy.microsoftTenantId, mode: policy.mode, status: "running" })
    .returning();

  const evaluator = evaluators.get(policy.code);
  if (!evaluator) {
    await db
      .update(policyRunsTable)
      .set({ finishedAt: new Date(), status: "failed", errorMessage: `Nenhum avaliador registrado para o código "${policy.code}"` })
      .where(eq(policyRunsTable.id, run!.id));
    throw new Error(`Nenhum avaliador registrado para o código "${policy.code}"`);
  }

  let result: EvaluationResult;
  try {
    result = await evaluator.evaluate(tenant, policy);
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : "Falha desconhecida na avaliação";
    await db.update(policyRunsTable).set({ finishedAt: new Date(), status: "failed", errorMessage }).where(eq(policyRunsTable.id, run!.id));
    logger.error({ policyId, err }, "Falha ao avaliar política");
    throw err;
  }

  await db
    .update(policyRunsTable)
    .set({ finishedAt: new Date(), status: "completed", matchedCount: result.matchedCount, summary: result.summary })
    .where(eq(policyRunsTable.id, run!.id));

  if (policy.mode === "somente_relatorio" || result.items.length === 0) {
    return { runId: run!.id, actionPlanId: null };
  }

  const [plan] = await db
    .insert(actionPlansTable)
    .values({
      policyRunId: run!.id,
      microsoftTenantId: policy.microsoftTenantId,
      domain: policy.domain,
      status: "draft",
      requiresApproval: true,
    })
    .returning();

  await db.insert(actionPlanItemsTable).values(
    result.items.map((item) => ({
      actionPlanId: plan!.id,
      targetType: item.targetType,
      targetRef: item.targetRef,
      description: item.description,
      simulatedEffect: item.simulatedEffect,
    })),
  );

  return { runId: run!.id, actionPlanId: plan!.id };
}

async function requirePlan(planId: string): Promise<ActionPlan> {
  const [plan] = await db.select().from(actionPlansTable).where(eq(actionPlansTable.id, planId)).limit(1);
  if (!plan) throw new Error("Plano de ação não encontrado");
  return plan;
}

// draft -> pending_approval. Fase 3 (Helpdesk) vai disparar isso junto com o
// envio do pedido de aprovação — aqui é só a transição de estado.
export async function submitActionPlan(planId: string): Promise<void> {
  const plan = await requirePlan(planId);
  if (plan.status !== "draft") throw new Error(`Plano não está em rascunho (status atual: ${plan.status})`);
  await db.update(actionPlansTable).set({ status: "pending_approval", submittedAt: new Date() }).where(eq(actionPlansTable.id, planId));
}

export async function approveActionPlan(planId: string, approvedBy: string, justification?: string): Promise<void> {
  const plan = await requirePlan(planId);
  if (plan.status !== "pending_approval") throw new Error(`Plano não está aguardando aprovação (status atual: ${plan.status})`);
  await db
    .update(actionPlansTable)
    .set({ status: "approved", approvedBy, approvedAt: new Date(), justification: justification ?? plan.justification })
    .where(eq(actionPlansTable.id, planId));
}

export async function rejectActionPlan(planId: string, rejectedBy: string): Promise<void> {
  const plan = await requirePlan(planId);
  if (plan.status !== "pending_approval") throw new Error(`Plano não está aguardando aprovação (status atual: ${plan.status})`);
  await db.update(actionPlansTable).set({ status: "rejected", rejectedBy, rejectedAt: new Date() }).where(eq(actionPlansTable.id, planId));
}

export async function cancelActionPlan(planId: string): Promise<void> {
  const plan = await requirePlan(planId);
  if (plan.status === "executing" || plan.status === "completed") throw new Error(`Plano já em execução/concluído (status atual: ${plan.status})`);
  await db.update(actionPlansTable).set({ status: "cancelled" }).where(eq(actionPlansTable.id, planId));
}

// Executa um plano já aprovado. Só roda de verdade se a política estiver em
// modo "aplicar" — em "simulacao" o plano pode ser aprovado (prova o fluxo de
// aprovação ponta a ponta) mas a execução real fica bloqueada de propósito.
export async function executeActionPlan(planId: string): Promise<{ applied: number; failed: number }> {
  const plan = await requirePlan(planId);
  if (plan.status !== "approved") throw new Error(`Plano não está aprovado (status atual: ${plan.status})`);

  const [run] = await db.select().from(policyRunsTable).where(eq(policyRunsTable.id, plan.policyRunId)).limit(1);
  if (!run) throw new Error("Execução de política de origem não encontrada");
  const [policy] = await db.select().from(policiesTable).where(eq(policiesTable.id, run.policyId)).limit(1);
  if (!policy) throw new Error("Política de origem não encontrada");

  if (policy.mode !== "aplicar") {
    throw new Error(`Política está em modo "${policy.mode}" — mude para "aplicar" antes de executar de verdade`);
  }

  const executor = executors.get(policy.code);
  if (!executor) throw new Error(`Nenhum executor registrado para o código "${policy.code}" ainda`);

  const tenant = await resolveTenantById(plan.microsoftTenantId);
  if (!tenant) throw new Error("Tenant do plano não encontrado");

  await db.update(actionPlansTable).set({ status: "executing" }).where(eq(actionPlansTable.id, planId));

  const items = await db.select().from(actionPlanItemsTable).where(eq(actionPlanItemsTable.actionPlanId, planId));

  let applied = 0;
  let failed = 0;
  for (const item of items) {
    try {
      await executor.apply(tenant, item);
      await db.update(actionPlanItemsTable).set({ status: "applied", appliedAt: new Date() }).where(eq(actionPlanItemsTable.id, item.id));
      applied++;
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : "Falha desconhecida ao aplicar item";
      await db.update(actionPlanItemsTable).set({ status: "failed", errorMessage }).where(eq(actionPlanItemsTable.id, item.id));
      logger.error({ planId, itemId: item.id, err }, "Falha ao aplicar item do plano de ação");
      failed++;
    }
  }

  await db
    .update(actionPlansTable)
    .set({ status: failed === 0 ? "completed" : "failed", executedAt: new Date() })
    .where(eq(actionPlansTable.id, planId));

  return { applied, failed };
}
