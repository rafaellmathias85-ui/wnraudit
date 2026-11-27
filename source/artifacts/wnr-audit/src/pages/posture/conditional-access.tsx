import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link, useSearch } from "wouter";
import { useListTenants } from "@workspace/api-client-react";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { ChevronLeft, ShieldAlert } from "lucide-react";
import { apiFetch } from "@/lib/apiFetch";

interface CaPolicy {
  id: string;
  displayName: string;
  state: "enabled" | "disabled" | "enabledForReportingButNotEnforced";
}

interface CaResponse {
  licensed: boolean;
  policies: CaPolicy[];
  permissionMissing?: boolean;
  writeAppConfigured: boolean;
}

const STATE_LABEL: Record<CaPolicy["state"], { label: string; className: string }> = {
  enabled: { label: "Ativo", className: "bg-green-500/15 text-green-600 border-green-500/20" },
  enabledForReportingButNotEnforced: { label: "Report-only", className: "bg-yellow-500/15 text-yellow-600 border-yellow-500/20" },
  disabled: { label: "Desativado", className: "bg-muted text-muted-foreground border-border" },
};

export default function ConditionalAccessPage() {
  const search = useSearch();
  const initialTenantId = new URLSearchParams(search).get("tenantId") ?? "";
  const { data: tenants } = useListTenants();
  const [tenantId, setTenantId] = useState(initialTenantId);
  const activeTenantId = tenantId || tenants?.[0]?.id || "";

  const { data, isLoading } = useQuery<CaResponse>({
    queryKey: ["conditional-access", activeTenantId],
    queryFn: () => apiFetch(`/conditional-access?tenantId=${activeTenantId}`),
    enabled: Boolean(activeTenantId),
  });

  return (
    <div className="space-y-6 max-w-4xl">
      <Link href="/posture" className="text-sm text-muted-foreground flex items-center gap-1 hover:text-foreground">
        <ChevronLeft className="h-4 w-4" /> Postura
      </Link>

      <div className="flex items-center justify-between flex-wrap gap-3">
        <h1 className="text-2xl font-bold">Acesso Condicional</h1>
        {tenants && tenants.length > 0 && (
          <select className="border rounded-md px-3 py-2 text-sm bg-background" value={activeTenantId} onChange={(e) => setTenantId(e.target.value)}>
            {tenants.map((t) => (<option key={t.id} value={t.id}>{t.displayName}</option>))}
          </select>
        )}
      </div>

      {isLoading ? (
        <Skeleton className="h-64 w-full" />
      ) : !data?.licensed ? (
        <Card><CardContent className="py-10 text-center text-muted-foreground">Este tenant não tem Entra ID P1 — Acesso Condicional não disponível.</CardContent></Card>
      ) : data.permissionMissing ? (
        <Card><CardContent className="py-10 text-center text-muted-foreground">Permissão Policy.Read.All não consentida neste tenant.</CardContent></Card>
      ) : (
        <>
          <Card>
            <CardContent className="p-0 divide-y">
              {data.policies.length === 0 ? (
                <div className="py-10 text-center text-muted-foreground">Nenhuma política de Acesso Condicional encontrada neste tenant.</div>
              ) : (
                data.policies.map((policy) => {
                  const meta = STATE_LABEL[policy.state];
                  return (
                    <div key={policy.id} className="p-4 flex items-center justify-between gap-4">
                      <span className="font-medium text-sm">{policy.displayName}</span>
                      <Badge variant="outline" className={meta.className}>{meta.label}</Badge>
                    </div>
                  );
                })
              )}
            </CardContent>
          </Card>

          {!data.writeAppConfigured && (
            <Card className="border-amber-300 bg-amber-50 dark:bg-amber-950/20">
              <CardContent className="p-4 flex gap-3 items-start">
                <ShieldAlert className="h-5 w-5 text-amber-600 shrink-0 mt-0.5" />
                <div className="text-sm text-amber-800 dark:text-amber-300">
                  <strong>App de escrita não consentido.</strong> Visualização de políticas existentes funciona normalmente, mas aplicar templates ou promover políticas pra ativo exige o App Registration <strong>WNR Audit – Management</strong> (permissão Policy.ReadWrite.ConditionalAccess) e reconsentimento do tenant.
                </div>
              </CardContent>
            </Card>
          )}
        </>
      )}
    </div>
  );
}
