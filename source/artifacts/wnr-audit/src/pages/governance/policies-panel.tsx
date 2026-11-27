import { useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Play, Check, X, Ban, Zap, Loader2 } from "lucide-react";
import { apiFetch } from "@/lib/apiFetch";
import { useToast } from "@/hooks/use-toast";

type PolicyMode = "somente_relatorio" | "simulacao" | "aplicar";

interface Policy {
  id: string;
  domain: string;
  code: string;
  name: string;
  description: string | null;
  mode: PolicyMode;
  enabled: boolean;
  config: Record<string, unknown>;
}

interface RunResult {
  runId: string;
  actionPlanId: string | null;
}

type ActionPlanStatus = "draft" | "pending_approval" | "approved" | "rejected" | "executing" | "completed" | "failed" | "cancelled";

interface ActionPlan {
  id: string;
  domain: string;
  status: ActionPlanStatus;
  requiresApproval: boolean;
  justification: string | null;
  createdAt: string;
}

const STATUS_LABEL: Record<ActionPlanStatus, string> = {
  draft: "Rascunho",
  pending_approval: "Aguardando aprovação",
  approved: "Aprovado",
  rejected: "Rejeitado",
  executing: "Executando",
  completed: "Concluído",
  failed: "Falhou",
  cancelled: "Cancelado",
};

const MODE_LABEL: Record<PolicyMode, string> = {
  somente_relatorio: "Somente relatório",
  simulacao: "Simulação",
  aplicar: "Aplicar",
};

export function GovernancePoliciesPanel({ tenantId }: { tenantId: string }) {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [newPolicy, setNewPolicy] = useState({ name: "Arquivos parados há 180+ dias", code: "CATALOGO-STALE", thresholdDays: "180" });

  const policiesKey = ["governance-policies", tenantId];
  const { data: policies, isLoading: loadingPolicies } = useQuery<Policy[]>({
    queryKey: policiesKey,
    queryFn: () => apiFetch(`/governance/tenants/${tenantId}/policies`),
    enabled: Boolean(tenantId),
  });

  const plansKey = ["governance-action-plans", tenantId];
  const { data: plans, isLoading: loadingPlans } = useQuery<ActionPlan[]>({
    queryKey: plansKey,
    queryFn: () => apiFetch(`/governance/tenants/${tenantId}/action-plans`),
    enabled: Boolean(tenantId),
  });

  const createPolicy = useMutation({
    mutationFn: () =>
      apiFetch<Policy>(`/governance/tenants/${tenantId}/policies`, {
        method: "POST",
        body: JSON.stringify({
          domain: "governanca_sharepoint",
          code: newPolicy.code,
          name: newPolicy.name,
          config: { thresholdDays: Number(newPolicy.thresholdDays) || 180 },
        }),
      }),
    onSuccess: () => {
      toast({ title: "Política criada em modo somente relatório" });
      queryClient.invalidateQueries({ queryKey: policiesKey });
    },
    onError: (err: Error) => toast({ title: "Falha ao criar política", description: err.message, variant: "destructive" }),
  });

  const runPolicy = useMutation({
    mutationFn: (id: string) => apiFetch<RunResult>(`/governance/policies/${id}/run`, { method: "POST" }),
    onSuccess: (res) => {
      toast({ title: res.actionPlanId ? "Execução concluída — plano de ação criado" : "Relatório gerado (somente relatório)" });
      queryClient.invalidateQueries({ queryKey: plansKey });
      queryClient.invalidateQueries({ queryKey: ["governance-policy-runs"] });
    },
    onError: (err: Error) => toast({ title: "Falha ao executar política", description: err.message, variant: "destructive" }),
  });

  const changeMode = useMutation({
    mutationFn: ({ id, mode }: { id: string; mode: PolicyMode }) =>
      apiFetch(`/governance/policies/${id}`, { method: "PATCH", body: JSON.stringify({ mode }) }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: policiesKey }),
    onError: (err: Error) => toast({ title: "Falha ao alterar modo", description: err.message, variant: "destructive" }),
  });

  const submitPlan = useMutation({
    mutationFn: (id: string) => apiFetch(`/governance/action-plans/${id}/submit`, { method: "POST" }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: plansKey }),
    onError: (err: Error) => toast({ title: "Falha ao submeter plano", description: err.message, variant: "destructive" }),
  });
  const approvePlan = useMutation({
    mutationFn: (id: string) => apiFetch(`/governance/action-plans/${id}/approve`, { method: "POST", body: JSON.stringify({}) }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: plansKey }),
    onError: (err: Error) => toast({ title: "Falha ao aprovar plano", description: err.message, variant: "destructive" }),
  });
  const rejectPlan = useMutation({
    mutationFn: (id: string) => apiFetch(`/governance/action-plans/${id}/reject`, { method: "POST" }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: plansKey }),
    onError: (err: Error) => toast({ title: "Falha ao rejeitar plano", description: err.message, variant: "destructive" }),
  });
  const cancelPlan = useMutation({
    mutationFn: (id: string) => apiFetch(`/governance/action-plans/${id}/cancel`, { method: "POST" }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: plansKey }),
    onError: (err: Error) => toast({ title: "Falha ao cancelar plano", description: err.message, variant: "destructive" }),
  });
  const executePlan = useMutation({
    mutationFn: (id: string) => apiFetch<{ applied: number; failed: number }>(`/governance/action-plans/${id}/execute`, { method: "POST" }),
    onSuccess: (res) => {
      toast({ title: `${res.applied} aplicados, ${res.failed} falharam` });
      queryClient.invalidateQueries({ queryKey: plansKey });
    },
    onError: (err: Error) => toast({ title: "Falha ao executar plano", description: err.message, variant: "destructive" }),
  });

  return (
    <div className="space-y-6">
      <Card>
        <CardContent className="p-4 space-y-3">
          <h2 className="font-semibold text-sm">Motor de políticas — nova política</h2>
          <p className="text-xs text-muted-foreground">
            Toda política nova nasce em modo <strong>somente relatório</strong> — nada é alterado de verdade até você mudar o modo explicitamente.
          </p>
          <div className="flex gap-2 flex-wrap items-end">
            <div>
              <label className="text-xs font-medium text-muted-foreground block mb-1">Nome</label>
              <Input className="w-64" value={newPolicy.name} onChange={(e) => setNewPolicy((p) => ({ ...p, name: e.target.value }))} />
            </div>
            <div>
              <label className="text-xs font-medium text-muted-foreground block mb-1">Dias parado</label>
              <Input className="w-28" type="number" value={newPolicy.thresholdDays} onChange={(e) => setNewPolicy((p) => ({ ...p, thresholdDays: e.target.value }))} />
            </div>
            <Button size="sm" disabled={createPolicy.isPending} onClick={() => createPolicy.mutate()}>
              {createPolicy.isPending && <Loader2 className="h-3.5 w-3.5 animate-spin mr-1" />}
              Criar política
            </Button>
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardContent className="p-4 space-y-3">
          <h2 className="font-semibold text-sm">Políticas do tenant</h2>
          {loadingPolicies ? (
            <Skeleton className="h-32 w-full" />
          ) : !policies || policies.length === 0 ? (
            <p className="text-sm text-muted-foreground py-6 text-center">Nenhuma política criada ainda.</p>
          ) : (
            <div className="border rounded-md divide-y">
              {policies.map((policy) => (
                <div key={policy.id} className="p-3 flex items-center gap-3 flex-wrap">
                  <div className="flex-1 min-w-0">
                    <p className="text-sm font-medium truncate">{policy.name}</p>
                    <p className="text-xs text-muted-foreground truncate">{policy.code} · {policy.domain}</p>
                  </div>
                  <select
                    className="border rounded-md px-2 py-1 text-xs bg-background"
                    value={policy.mode}
                    onChange={(e) => changeMode.mutate({ id: policy.id, mode: e.target.value as PolicyMode })}
                  >
                    {(Object.keys(MODE_LABEL) as PolicyMode[]).map((m) => (<option key={m} value={m}>{MODE_LABEL[m]}</option>))}
                  </select>
                  <Button size="sm" variant="outline" className="gap-1" disabled={runPolicy.isPending && runPolicy.variables === policy.id} onClick={() => runPolicy.mutate(policy.id)}>
                    {runPolicy.isPending && runPolicy.variables === policy.id ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Play className="h-3.5 w-3.5" />}
                    Executar
                  </Button>
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardContent className="p-4 space-y-3">
          <h2 className="font-semibold text-sm">Planos de ação</h2>
          {loadingPlans ? (
            <Skeleton className="h-32 w-full" />
          ) : !plans || plans.length === 0 ? (
            <p className="text-sm text-muted-foreground py-6 text-center">Nenhum plano de ação gerado ainda.</p>
          ) : (
            <div className="border rounded-md divide-y">
              {plans.map((plan) => (
                <div key={plan.id} className="p-3 flex items-center gap-3 flex-wrap">
                  <div className="flex-1 min-w-0">
                    <p className="text-sm font-medium">{plan.domain}</p>
                    <p className="text-xs text-muted-foreground">{new Date(plan.createdAt).toLocaleString("pt-BR")}</p>
                  </div>
                  <Badge variant="outline">{STATUS_LABEL[plan.status]}</Badge>
                  {plan.status === "draft" && (
                    <Button size="sm" variant="outline" className="gap-1" onClick={() => submitPlan.mutate(plan.id)}>Submeter</Button>
                  )}
                  {plan.status === "pending_approval" && (
                    <>
                      <Button size="sm" variant="outline" className="gap-1 text-green-600" onClick={() => approvePlan.mutate(plan.id)}><Check className="h-3.5 w-3.5" /> Aprovar</Button>
                      <Button size="sm" variant="outline" className="gap-1 text-red-600" onClick={() => rejectPlan.mutate(plan.id)}><X className="h-3.5 w-3.5" /> Rejeitar</Button>
                    </>
                  )}
                  {(plan.status === "draft" || plan.status === "pending_approval" || plan.status === "approved") && (
                    <Button size="sm" variant="ghost" className="gap-1 text-muted-foreground" onClick={() => cancelPlan.mutate(plan.id)}><Ban className="h-3.5 w-3.5" /> Cancelar</Button>
                  )}
                  {plan.status === "approved" && (
                    <Button size="sm" className="gap-1" disabled={executePlan.isPending} onClick={() => executePlan.mutate(plan.id)}>
                      {executePlan.isPending && executePlan.variables === plan.id ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Zap className="h-3.5 w-3.5" />}
                      Executar
                    </Button>
                  )}
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
