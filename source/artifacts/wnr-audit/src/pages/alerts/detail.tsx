import { useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Link, useLocation } from "wouter";
import { Severity } from "@workspace/api-client-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Skeleton } from "@/components/ui/skeleton";
import { SeverityBadge } from "@/components/ui/severity-badge";
import { AlertTriangle, X, Clock, ChevronLeft } from "lucide-react";
import { apiFetch } from "@/lib/apiFetch";
import { useToast } from "@/hooks/use-toast";

interface AlertDetail {
  id: string;
  policyCode: string;
  severity: Severity;
  status: "new" | "monitoring" | "confirmed" | "false_positive";
  title: string;
  summary: string;
  targetUser: string | null;
  evidence: Record<string, unknown>;
  occurredAt: string;
  validationNote: string | null;
}

export default function AlertDetailPage({ alertId }: { alertId: string }) {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [, setLocation] = useLocation();
  const [note, setNote] = useState("");

  const { data: alert, isLoading } = useQuery<AlertDetail>({
    queryKey: ["alert", alertId],
    queryFn: () => apiFetch(`/alerts/${alertId}`),
  });

  const validate = useMutation({
    mutationFn: (status: "confirmed" | "false_positive" | "monitoring") =>
      apiFetch(`/alerts/${alertId}/validate`, {
        method: "POST",
        body: JSON.stringify({ status, note: note || undefined }),
      }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["alert", alertId] });
      queryClient.invalidateQueries({ queryKey: ["alerts"] });
      toast({ title: "Validação registrada" });
      setLocation("/alerts");
    },
    onError: (err: Error) => toast({ title: "Erro ao validar", description: err.message, variant: "destructive" }),
  });

  if (isLoading || !alert) {
    return <Skeleton className="h-64 w-full max-w-3xl" />;
  }

  const evidence = alert.evidence as { ip?: string; country?: string; city?: string; app?: string };

  return (
    <div className="space-y-6 max-w-3xl">
      <Link href="/alerts" className="text-sm text-muted-foreground flex items-center gap-1 hover:text-foreground">
        <ChevronLeft className="h-4 w-4" /> Alertas
      </Link>

      <div className="flex items-center gap-3">
        <SeverityBadge severity={alert.severity} />
        <h1 className="text-2xl font-bold">{alert.policyCode} — {alert.title}</h1>
      </div>

      <Card>
        <CardHeader><CardTitle className="text-base">Evidência</CardTitle></CardHeader>
        <CardContent className="grid grid-cols-2 gap-4 text-sm">
          <div><div className="text-xs text-muted-foreground uppercase">Usuário</div><div className="font-medium">{alert.targetUser ?? "—"}</div></div>
          <div><div className="text-xs text-muted-foreground uppercase">Data/Hora</div><div className="font-medium">{new Date(alert.occurredAt).toLocaleString("pt-BR")}</div></div>
          <div><div className="text-xs text-muted-foreground uppercase">IP de origem</div><div className="font-medium">{evidence.ip ?? "—"}</div></div>
          <div><div className="text-xs text-muted-foreground uppercase">Localização</div><div className="font-medium">{[evidence.city, evidence.country].filter(Boolean).join(", ") || "—"}</div></div>
          <div><div className="text-xs text-muted-foreground uppercase">Aplicativo</div><div className="font-medium">{evidence.app ?? "—"}</div></div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Validar este alerta</CardTitle>
          <p className="text-xs text-muted-foreground">A validação fica registrada no histórico e ajusta o aprendizado de futuras ocorrências similares.</p>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="flex gap-2 flex-wrap">
            <Button variant="destructive" disabled={validate.isPending} onClick={() => validate.mutate("confirmed")} className="gap-2">
              <AlertTriangle className="h-4 w-4" /> Confirmar — ameaça real
            </Button>
            <Button variant="outline" disabled={validate.isPending} onClick={() => validate.mutate("false_positive")} className="gap-2">
              <X className="h-4 w-4" /> Falso positivo
            </Button>
            <Button variant="outline" disabled={validate.isPending} onClick={() => validate.mutate("monitoring")} className="gap-2">
              <Clock className="h-4 w-4" /> Monitorar
            </Button>
          </div>
          <div>
            <label className="text-xs font-medium text-muted-foreground">Observação (opcional)</label>
            <Textarea
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder="Ex.: usuário confirmou viagem a trabalho."
              className="mt-1"
              rows={3}
            />
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
