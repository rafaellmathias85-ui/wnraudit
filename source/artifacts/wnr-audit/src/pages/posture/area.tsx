import { useQuery } from "@tanstack/react-query";
import { Link, useSearch } from "wouter";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { ChevronLeft, Check, X, AlertCircle } from "lucide-react";
import { apiFetch } from "@/lib/apiFetch";
import type { PostureControl } from "./types";

interface PostureSnapshot {
  area: string;
  score: number;
  controls: PostureControl[];
  evaluatedAt: string;
}

interface PostureResponse {
  areas: PostureSnapshot[];
}

const AREA_LABEL: Record<string, string> = {
  mfa: "MFA & Autenticação",
  acesso_condicional: "Acesso Condicional",
  higiene: "Higiene de Contas",
};

const STATUS_ICON: Record<PostureControl["status"], { icon: typeof Check; className: string; label: string }> = {
  conforme: { icon: Check, className: "text-green-600 bg-green-500/15 border-green-500/20", label: "Conforme" },
  nao_conforme: { icon: X, className: "text-destructive bg-destructive/15 border-destructive/20", label: "Não conforme" },
  nao_aplicavel: { icon: AlertCircle, className: "text-muted-foreground bg-muted border-border", label: "Não aplicável" },
  erro: { icon: AlertCircle, className: "text-orange-600 bg-orange-500/15 border-orange-500/20", label: "Erro na avaliação" },
};

export default function PostureAreaDetail({ area }: { area: string }) {
  const search = useSearch();
  const tenantId = new URLSearchParams(search).get("tenantId") ?? "";

  const { data, isLoading } = useQuery<PostureResponse>({
    queryKey: ["posture", tenantId],
    queryFn: () => apiFetch(`/posture?tenantId=${tenantId}`),
    enabled: Boolean(tenantId),
  });

  const snapshot = data?.areas.find((a) => a.area === area);

  if (isLoading) return <Skeleton className="h-64 w-full max-w-3xl" />;

  return (
    <div className="space-y-6 max-w-3xl">
      <Link href="/posture" className="text-sm text-muted-foreground flex items-center gap-1 hover:text-foreground">
        <ChevronLeft className="h-4 w-4" /> Postura
      </Link>
      <h1 className="text-2xl font-bold">{AREA_LABEL[area] ?? area}</h1>

      {!snapshot ? (
        <Card><CardContent className="py-10 text-center text-muted-foreground">Esta área ainda não foi avaliada.</CardContent></Card>
      ) : (
        <Card>
          <CardContent className="p-0 divide-y">
            {snapshot.controls.map((control) => {
              const meta = STATUS_ICON[control.status];
              const Icon = meta.icon;
              return (
                <div key={control.key} className="p-4 flex items-start gap-4">
                  <Badge variant="outline" className={`shrink-0 gap-1 ${meta.className}`}>
                    <Icon className="h-3 w-3" /> {meta.label}
                  </Badge>
                  <div className="flex-1 min-w-0">
                    <div className="font-medium text-sm">{control.title}</div>
                    <div className="text-xs text-muted-foreground mt-1">Atual: {control.current}</div>
                    <div className="text-xs text-muted-foreground">Esperado: {control.expected}</div>
                  </div>
                </div>
              );
            })}
          </CardContent>
        </Card>
      )}
    </div>
  );
}
