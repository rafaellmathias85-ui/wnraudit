import { useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Link } from "wouter";
import { useListTenants } from "@workspace/api-client-react";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Progress } from "@/components/ui/progress";
import { Skeleton } from "@/components/ui/skeleton";
import { RefreshCw, ShieldCheck, ChevronRight } from "lucide-react";
import { apiFetch } from "@/lib/apiFetch";
import { useToast } from "@/hooks/use-toast";
import type { PostureControl } from "./types";

interface PostureSnapshot {
  area: string;
  score: number;
  controls: PostureControl[];
  evaluatedAt: string;
}

interface PostureResponse {
  areas: PostureSnapshot[];
  capabilities: { hasP1: boolean; hasP2: boolean; hasIntune: boolean } | null;
  overallScore: number | null;
  lastEvaluatedAt: string | null;
}

const AREA_LABEL: Record<string, string> = {
  mfa: "MFA & Autenticação",
  acesso_condicional: "Acesso Condicional",
  higiene: "Higiene de Contas",
};

function statusFor(score: number): { label: string; className: string } {
  if (score >= 90) return { label: "Conforme", className: "bg-green-500/15 text-green-600 border-green-500/20" };
  if (score >= 60) return { label: "Atenção", className: "bg-yellow-500/15 text-yellow-600 border-yellow-500/20" };
  return { label: "Crítico", className: "bg-destructive/15 text-destructive border-destructive/20" };
}

export default function PostureDashboard() {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const { data: tenants } = useListTenants();
  const [tenantId, setTenantId] = useState("");
  const activeTenantId = tenantId || tenants?.[0]?.id || "";
  const activeTenant = tenants?.find((t) => t.id === activeTenantId);

  const { data, isLoading } = useQuery<PostureResponse>({
    queryKey: ["posture", activeTenantId],
    queryFn: () => apiFetch(`/posture?tenantId=${activeTenantId}`),
    enabled: Boolean(activeTenantId),
  });

  const reevaluate = useMutation({
    mutationFn: () => apiFetch("/posture/reevaluate", { method: "POST", body: JSON.stringify({ tenantId: activeTenantId }) }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["posture", activeTenantId] });
      toast({ title: "Postura reavaliada" });
    },
    onError: (err: Error) => toast({ title: "Erro ao reavaliar", description: err.message, variant: "destructive" }),
  });

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between flex-wrap gap-3">
        <div>
          <h1 className="text-3xl font-display font-bold tracking-tight">Postura & Políticas</h1>
          {activeTenant && <p className="text-muted-foreground mt-1">{activeTenant.displayName}</p>}
        </div>
        <div className="flex items-center gap-2">
          {tenants && tenants.length > 0 && (
            <select
              className="border rounded-md px-3 py-2 text-sm bg-background"
              value={activeTenantId}
              onChange={(e) => setTenantId(e.target.value)}
            >
              {tenants.map((t) => (<option key={t.id} value={t.id}>{t.displayName}</option>))}
            </select>
          )}
          <Button variant="outline" size="sm" onClick={() => reevaluate.mutate()} disabled={reevaluate.isPending || !activeTenantId} className="gap-2">
            <RefreshCw className={`h-4 w-4 ${reevaluate.isPending ? "animate-spin" : ""}`} /> Reavaliar agora
          </Button>
        </div>
      </div>

      {!activeTenantId ? (
        <Card><CardContent className="py-12 text-center text-muted-foreground">Conecte um tenant Microsoft para ver a postura de segurança.</CardContent></Card>
      ) : isLoading ? (
        <div className="grid gap-4 md:grid-cols-3">{[1, 2, 3].map((i) => <Skeleton key={i} className="h-32" />)}</div>
      ) : (
        <>
          <div className="grid gap-4 md:grid-cols-2">
            <Card>
              <CardContent className="p-5 flex items-center gap-4">
                <div className="text-3xl font-bold text-primary">{data?.overallScore ?? "—"}{data?.overallScore != null && "%"}</div>
                <div>
                  <div className="text-sm font-medium">Score geral de conformidade</div>
                  <div className="text-xs text-muted-foreground mt-0.5">
                    {data?.lastEvaluatedAt ? `Avaliado ${new Date(data.lastEvaluatedAt).toLocaleString("pt-BR")}` : "Ainda não avaliado"}
                  </div>
                </div>
              </CardContent>
            </Card>
            <Card>
              <CardContent className="p-5">
                <div className="text-sm font-medium mb-2">Licenciamento detectado</div>
                <div className="flex gap-2 flex-wrap text-xs">
                  <Badge variant="outline" className={data?.capabilities?.hasP1 ? "bg-green-500/15 text-green-600 border-green-500/20" : ""}>
                    Entra ID P1 {data?.capabilities?.hasP1 ? "— Ativo" : "— Não licenciado"}
                  </Badge>
                  <Badge variant="outline" className={data?.capabilities?.hasP2 ? "bg-green-500/15 text-green-600 border-green-500/20" : ""}>
                    Entra ID P2 {data?.capabilities?.hasP2 ? "— Ativo" : "— Não licenciado"}
                  </Badge>
                  <Badge variant="outline" className={data?.capabilities?.hasIntune ? "bg-green-500/15 text-green-600 border-green-500/20" : ""}>
                    Intune {data?.capabilities?.hasIntune ? "— Ativo" : "— Não licenciado"}
                  </Badge>
                </div>
              </CardContent>
            </Card>
          </div>

          <div>
            <h2 className="text-sm font-semibold mb-3">Áreas de postura</h2>
            {!data || data.areas.length === 0 ? (
              <Card>
                <CardContent className="py-10 text-center text-muted-foreground">
                  <ShieldCheck className="h-8 w-8 mx-auto mb-2" />
                  Ainda não há avaliação — clique em "Reavaliar agora".
                </CardContent>
              </Card>
            ) : (
              <div className="grid gap-4 md:grid-cols-3">
                {data.areas.map((snapshot) => {
                  const status = statusFor(snapshot.score);
                  const conformes = snapshot.controls.filter((c) => c.status === "conforme").length;
                  const applicable = snapshot.controls.filter((c) => c.status !== "nao_aplicavel").length;
                  const href = snapshot.area === "acesso_condicional"
                    ? `/posture/conditional-access?tenantId=${activeTenantId}`
                    : `/posture/${snapshot.area}?tenantId=${activeTenantId}`;
                  return (
                    <Link key={snapshot.area} href={href}>
                      <Card className="cursor-pointer hover:shadow-md transition-shadow">
                        <CardContent className="p-5">
                          <div className="flex items-center justify-between mb-2">
                            <span className="font-semibold text-sm">{AREA_LABEL[snapshot.area] ?? snapshot.area}</span>
                            <ChevronRight className="h-4 w-4 text-muted-foreground" />
                          </div>
                          <Badge variant="outline" className={status.className}>{status.label}</Badge>
                          <Progress value={snapshot.score} className="mt-3 h-1.5" />
                          <p className="text-xs text-muted-foreground mt-2">{conformes} de {applicable} controles conformes</p>
                        </CardContent>
                      </Card>
                    </Link>
                  );
                })}
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
}
