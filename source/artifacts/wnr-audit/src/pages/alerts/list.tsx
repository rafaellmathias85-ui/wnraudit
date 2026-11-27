import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "wouter";
import { useListTenants, Severity } from "@workspace/api-client-react";
import { Card, CardContent } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { SeverityBadge } from "@/components/ui/severity-badge";
import { Badge } from "@/components/ui/badge";
import { ChevronRight, ShieldAlert } from "lucide-react";
import { apiFetch } from "@/lib/apiFetch";
import { formatDistanceToNow } from "date-fns";
import { ptBR } from "date-fns/locale";

interface Alert {
  id: string;
  policyCode: string;
  severity: Severity;
  status: "new" | "monitoring" | "confirmed" | "false_positive";
  title: string;
  summary: string;
  occurredAt: string;
  helpdeskTicketId: string | null;
}

const STATUS_LABEL: Record<Alert["status"], { label: string; className: string }> = {
  new: { label: "Novo", className: "bg-destructive/15 text-destructive border-destructive/20" },
  monitoring: { label: "Monitorando", className: "bg-blue-500/15 text-blue-600 border-blue-500/20" },
  confirmed: { label: "Confirmado", className: "bg-orange-500/15 text-orange-600 border-orange-500/20" },
  false_positive: { label: "Falso positivo", className: "bg-muted text-muted-foreground border-border" },
};

export default function AlertsList() {
  const { data: tenants } = useListTenants();
  const [tenantId, setTenantId] = useState<string>("");

  const activeTenantId = tenantId || tenants?.[0]?.id || "";

  const { data: alerts, isLoading } = useQuery<Alert[]>({
    queryKey: ["alerts", activeTenantId],
    queryFn: () => apiFetch(`/alerts?tenantId=${activeTenantId}`),
    enabled: Boolean(activeTenantId),
    refetchInterval: 60_000,
  });

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between flex-wrap gap-3">
        <div>
          <h1 className="text-3xl font-display font-bold tracking-tight">Alertas</h1>
          <p className="text-muted-foreground mt-1">Eventos de segurança detectados nos tenants Microsoft conectados.</p>
        </div>
        {tenants && tenants.length > 0 && (
          <select
            className="border rounded-md px-3 py-2 text-sm bg-background"
            value={activeTenantId}
            onChange={(e) => setTenantId(e.target.value)}
          >
            {tenants.map((t) => (
              <option key={t.id} value={t.id}>{t.displayName}</option>
            ))}
          </select>
        )}
      </div>

      {!activeTenantId ? (
        <Card>
          <CardContent className="py-12 text-center">
            <ShieldAlert className="h-10 w-10 mx-auto text-muted-foreground mb-3" />
            <p className="text-muted-foreground">Conecte um tenant Microsoft para começar a receber alertas.</p>
          </CardContent>
        </Card>
      ) : isLoading ? (
        <div className="space-y-2">
          {[1, 2, 3].map((i) => <Skeleton key={i} className="h-16 w-full" />)}
        </div>
      ) : !alerts || alerts.length === 0 ? (
        <Card>
          <CardContent className="py-12 text-center">
            <ShieldAlert className="h-10 w-10 mx-auto text-muted-foreground mb-3" />
            <p className="text-muted-foreground">Nenhum alerta neste tenant ainda. O motor de detecção roda a cada 5 minutos.</p>
          </CardContent>
        </Card>
      ) : (
        <Card>
          <CardContent className="p-0 divide-y">
            {alerts.map((alert) => (
              <Link key={alert.id} href={`/alerts/${alert.id}`}>
                <div className="flex items-center gap-4 px-4 py-3 hover:bg-muted/50 cursor-pointer">
                  <SeverityBadge severity={alert.severity} />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span className="font-medium text-sm">{alert.policyCode} — {alert.title}</span>
                    </div>
                    <p className="text-xs text-muted-foreground truncate mt-0.5">{alert.summary}</p>
                  </div>
                  {alert.helpdeskTicketId && (
                    <Badge variant="outline" className="text-xs shrink-0">Chamado #{alert.helpdeskTicketId}</Badge>
                  )}
                  <Badge variant="outline" className={`text-xs shrink-0 ${STATUS_LABEL[alert.status].className}`}>
                    {STATUS_LABEL[alert.status].label}
                  </Badge>
                  <span className="text-xs text-muted-foreground shrink-0 w-24 text-right">
                    {formatDistanceToNow(new Date(alert.occurredAt), { addSuffix: true, locale: ptBR })}
                  </span>
                  <ChevronRight className="h-4 w-4 text-muted-foreground shrink-0" />
                </div>
              </Link>
            ))}
          </CardContent>
        </Card>
      )}
    </div>
  );
}
