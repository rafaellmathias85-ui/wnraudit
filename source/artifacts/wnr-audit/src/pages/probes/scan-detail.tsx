import { useQuery } from "@tanstack/react-query";
import { useLocation } from "wouter";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { ArrowLeft, CheckCircle, XCircle, ShieldAlert, ShieldCheck } from "lucide-react";
import { apiFetch } from "@/lib/apiFetch";
import { format } from "date-fns";
import { ptBR } from "date-fns/locale";

type SeverityKey = "critical" | "high" | "medium" | "low";

type Finding = {
  id: string;
  controlId: string;
  title: string;
  category: string;
  severity: SeverityKey;
  status: string;
  affectedResource: string | null;
  description: string;
  remediation: string;
  references: string[];
};

type ScanDetail = {
  id: string;
  status: string;
  startedAt: string;
  completedAt: string | null;
  totalChecks: number;
  passedChecks: number;
  failedChecks: number;
  criticalCount: number;
  highCount: number;
  mediumCount: number;
  lowCount: number;
  target: { id: string; name: string; ip: string; type: string; model: string | null; serialNumber: string | null; software: string | null };
  findings: Finding[];
};

const SEVERITY_ORDER: SeverityKey[] = ["critical", "high", "medium", "low"];

const SEVERITY_LABELS: Record<SeverityKey, string> = {
  critical: "Crítica",
  high: "Alta",
  medium: "Média",
  low: "Baixa",
};

const SEVERITY_CLASS: Record<SeverityKey, string> = {
  critical: "bg-destructive/15 text-destructive border border-destructive/20",
  high: "bg-orange-500/15 text-orange-600 border border-orange-500/20",
  medium: "bg-yellow-500/15 text-yellow-600 border border-yellow-500/20",
  low: "bg-blue-500/15 text-blue-600 border border-blue-500/20",
};

function SeverityBadge({ severity }: { severity: SeverityKey }) {
  return (
    <span
      className={`inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-semibold ${SEVERITY_CLASS[severity]}`}
    >
      {SEVERITY_LABELS[severity]}
    </span>
  );
}

function scoreColor(score: number) {
  if (score >= 80) return "text-success";
  if (score >= 60) return "text-warning";
  return "text-destructive";
}

export default function ProbeScanDetail({ scanId }: { scanId: string }) {
  const [, setLocation] = useLocation();

  const { data: scan, isLoading } = useQuery<ScanDetail>({
    queryKey: ["probe-scan", scanId],
    queryFn: () => apiFetch(`/probe-scans/${scanId}`),
  });

  if (isLoading) {
    return (
      <div className="space-y-6">
        <Skeleton className="h-10 w-72" />
        <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
          {[1, 2, 3, 4].map((i) => <Skeleton key={i} className="h-24" />)}
        </div>
        <Skeleton className="h-64 w-full" />
      </div>
    );
  }

  if (!scan) {
    return (
      <div className="text-center py-16 text-muted-foreground">
        Scan não encontrado.
        <br />
        <Button variant="link" onClick={() => setLocation("/probes")}>
          Voltar para probes
        </Button>
      </div>
    );
  }

  const complianceScore =
    scan.totalChecks > 0 ? Math.round((scan.passedChecks / scan.totalChecks) * 100) : 0;

  const failedFindings = scan.findings.filter((f) => f.status === "open");
  const passedFindings = scan.findings.filter((f) => f.status !== "open");

  return (
    <div className="space-y-8 animate-in fade-in duration-500">
      {/* Header */}
      <div className="flex items-center gap-4">
        <Button
          variant="ghost"
          size="icon"
          className="rounded-full"
          onClick={() => history.back()}
        >
          <ArrowLeft className="h-4 w-4" />
        </Button>
        <div>
          <h1 className="text-2xl font-display font-bold">
            Varredura — {scan.target.name}
          </h1>
          <p className="text-muted-foreground text-sm mt-0.5">
            {scan.target.ip}
            {scan.target.model && ` · ${scan.target.model}`}
            {scan.target.serialNumber && ` · S/N: ${scan.target.serialNumber}`}
          </p>
          {scan.target.software && (
            <p className="text-muted-foreground text-xs mt-0.5">{scan.target.software}</p>
          )}
          <p className="text-muted-foreground text-xs mt-0.5">
            {format(new Date(scan.startedAt), "dd 'de' MMMM 'de' yyyy 'às' HH:mm", { locale: ptBR })}
            {scan.completedAt &&
              ` • Concluída às ${format(new Date(scan.completedAt), "HH:mm")}`}
          </p>
        </div>
      </div>

      {/* Score cards */}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
        <Card>
          <CardContent className="p-4 text-center">
            <p className={`text-4xl font-bold font-display ${scoreColor(complianceScore)}`}>
              {complianceScore}%
            </p>
            <p className="text-xs text-muted-foreground mt-1 uppercase tracking-wider">Score CIS</p>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="p-4 text-center">
            <p className="text-4xl font-bold text-success">{scan.passedChecks}</p>
            <p className="text-xs text-muted-foreground mt-1 uppercase tracking-wider">Aprovados</p>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="p-4 text-center">
            <p className="text-4xl font-bold text-destructive">{scan.failedChecks}</p>
            <p className="text-xs text-muted-foreground mt-1 uppercase tracking-wider">Reprovados</p>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="p-4 text-center">
            <p className="text-4xl font-bold text-destructive">
              {scan.criticalCount + scan.highCount}
            </p>
            <p className="text-xs text-muted-foreground mt-1 uppercase tracking-wider">Crítico + Alto</p>
          </CardContent>
        </Card>
      </div>

      {/* Vulnerabilities */}
      {failedFindings.length > 0 && (
        <Card className="border-destructive/30">
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-destructive">
              <ShieldAlert className="h-5 w-5" />
              Vulnerabilidades Encontradas ({failedFindings.length})
            </CardTitle>
            <CardDescription>
              Controles que falharam e exigem atenção. Siga as instruções de remediação abaixo.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <div className="space-y-3">
              {SEVERITY_ORDER.flatMap((severity) =>
                failedFindings
                  .filter((f) => f.severity === severity)
                  .map((finding) => (
                    <div
                      key={finding.id}
                      className="rounded-lg border border-destructive/20 bg-destructive/5 p-4 space-y-2"
                    >
                      <div className="flex items-start gap-3">
                        <XCircle className="h-4 w-4 text-destructive mt-0.5 shrink-0" />
                        <div className="flex-1 space-y-1">
                          <div className="flex items-center gap-2 flex-wrap">
                            <span className="font-mono text-xs text-muted-foreground">
                              {finding.controlId}
                            </span>
                            <SeverityBadge severity={finding.severity} />
                            <Badge variant="outline" className="text-xs">{finding.category}</Badge>
                          </div>
                          <p className="font-medium text-sm">{finding.title}</p>
                          {finding.affectedResource && (
                            <p className="text-xs text-muted-foreground font-mono">
                              {finding.affectedResource}
                            </p>
                          )}
                          <p className="text-xs text-muted-foreground">{finding.description}</p>
                        </div>
                      </div>
                      <div className="ml-7 space-y-1.5 border-t pt-2">
                        <p className="text-xs font-medium">Remediação</p>
                        <p className="text-xs text-muted-foreground">{finding.remediation}</p>
                        {finding.references.length > 0 && (
                          <div className="flex gap-1.5 flex-wrap">
                            {finding.references.map((ref, i) => (
                              <a
                                key={i}
                                href={ref}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="text-xs text-primary underline underline-offset-2"
                              >
                                Referência {i + 1}
                              </a>
                            ))}
                          </div>
                        )}
                      </div>
                    </div>
                  ))
              )}
            </div>
          </CardContent>
        </Card>
      )}

      {/* Passed controls */}
      {passedFindings.length > 0 && (
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <ShieldCheck className="h-5 w-5 text-success" />
              Controles Aprovados ({passedFindings.length})
            </CardTitle>
          </CardHeader>
          <CardContent>
            <div className="space-y-2">
              {SEVERITY_ORDER.flatMap((severity) =>
                passedFindings
                  .filter((f) => f.severity === severity)
                  .map((finding) => (
                    <div
                      key={finding.id}
                      className="flex items-center gap-3 p-3 rounded-lg border border-success/20 bg-success/5"
                    >
                      <CheckCircle className="h-4 w-4 text-success shrink-0" />
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="font-mono text-xs text-muted-foreground">
                            {finding.controlId}
                          </span>
                          <SeverityBadge severity={finding.severity} />
                        </div>
                        <p className="text-sm truncate">{finding.title}</p>
                      </div>
                      <Badge
                        variant="outline"
                        className="text-xs shrink-0 border-success/30 text-success"
                      >
                        Aprovado
                      </Badge>
                    </div>
                  ))
              )}
            </div>
          </CardContent>
        </Card>
      )}

      {scan.totalChecks === 0 && (
        <Card>
          <CardContent className="py-12 text-center text-muted-foreground">
            <p className="text-sm">Nenhum controle avaliado neste scan.</p>
          </CardContent>
        </Card>
      )}
    </div>
  );
}
