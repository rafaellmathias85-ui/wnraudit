import { useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { useLocation } from "wouter";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle, DialogDescription } from "@/components/ui/dialog";
import { useToast } from "@/hooks/use-toast";
import {
  ArrowLeft, Cpu, Plus, Trash2, Play, Wifi, WifiOff, Clock,
  Server, Flame, Globe, Network, HelpCircle, ChevronDown, ChevronUp,
  CheckCircle, XCircle, AlertCircle,
} from "lucide-react";
import { apiFetch } from "@/lib/apiFetch";
import { formatDistanceToNow, format } from "date-fns";
import { ptBR } from "date-fns/locale";

type Probe = {
  id: string;
  displayName: string;
  hostname: string | null;
  ipAddress: string | null;
  os: string | null;
  agentVersion: string | null;
  status: "pending" | "online" | "offline";
  lastSeenAt: string | null;
  createdAt: string;
};

type ProbeTarget = {
  id: string;
  probeId: string;
  name: string;
  ip: string;
  type: string;
  notes: string | null;
  model: string | null;
  serialNumber: string | null;
  software: string | null;
  lastScanAt: string | null;
  createdAt: string;
};

type ScanRow = {
  id: string;
  status: string;
  startedAt: string;
  completedAt: string | null;
  totalChecks: number;
  passedChecks: number;
  criticalCount: number;
  highCount: number;
};

const TARGET_TYPES: Record<string, { label: string; Icon: React.ComponentType<{ className?: string }> }> = {
  server:   { label: "Servidor",  Icon: Server },
  firewall: { label: "Firewall",  Icon: Flame },
  router:   { label: "Roteador",  Icon: Globe },
  switch:   { label: "Switch",    Icon: Network },
  other:    { label: "Outro",     Icon: HelpCircle },
};

function StatusBadge({ status }: { status: Probe["status"] }) {
  if (status === "online")
    return <Badge className="gap-1 bg-success hover:bg-success/80"><Wifi className="h-3 w-3" />Online</Badge>;
  if (status === "offline")
    return <Badge variant="destructive" className="gap-1"><WifiOff className="h-3 w-3" />Offline</Badge>;
  return <Badge variant="secondary" className="gap-1"><Clock className="h-3 w-3" />Aguardando</Badge>;
}

function ScanStatusIcon({ status }: { status: string }) {
  if (status === "completed") return <CheckCircle className="h-3.5 w-3.5 text-success shrink-0" />;
  if (status === "failed") return <XCircle className="h-3.5 w-3.5 text-destructive shrink-0" />;
  return <AlertCircle className="h-3.5 w-3.5 text-warning shrink-0" />;
}

function TargetScansPanel({ probeId, targetId }: { probeId: string; targetId: string }) {
  const [, setLocation] = useLocation();
  const { data: scans = [], isLoading } = useQuery<ScanRow[]>({
    queryKey: ["target-scans", targetId],
    queryFn: () => apiFetch(`/probes/${probeId}/targets/${targetId}/scans`),
  });

  if (isLoading) return <div className="py-2"><Skeleton className="h-8 w-full" /></div>;
  if (scans.length === 0)
    return <p className="text-xs text-muted-foreground py-2">Nenhum scan realizado ainda.</p>;

  return (
    <div className="space-y-1 pt-1">
      {scans.map((s) => (
        <button
          key={s.id}
          onClick={() => setLocation(`/probe-scans/${s.id}`)}
          className="w-full text-left flex items-center gap-2 p-2 rounded hover:bg-muted transition-colors"
        >
          <ScanStatusIcon status={s.status} />
          <span className="text-xs flex-1">
            {format(new Date(s.startedAt), "dd/MM/yyyy HH:mm", { locale: ptBR })}
          </span>
          <span className="text-xs text-muted-foreground">
            {s.passedChecks}/{s.totalChecks} ✓
          </span>
          {(s.criticalCount > 0 || s.highCount > 0) && (
            <Badge variant="destructive" className="text-xs px-1.5 py-0">
              {s.criticalCount + s.highCount} crítico/alto
            </Badge>
          )}
        </button>
      ))}
    </div>
  );
}

function TargetCard({
  target,
  probe,
  probeId,
  onDelete,
  onScan,
  isScanPending,
}: {
  target: ProbeTarget;
  probe: Probe | undefined;
  probeId: string;
  onDelete: () => void;
  onScan: () => void;
  isScanPending: boolean;
}) {
  const [scansOpen, setScansOpen] = useState(false);
  const meta = TARGET_TYPES[target.type] ?? TARGET_TYPES.other;
  const { Icon } = meta;

  return (
    <Card>
      <CardContent className="pt-4">
        <div className="flex items-start gap-4">
          <Icon className="h-5 w-5 text-muted-foreground shrink-0 mt-0.5" />
          <div className="flex-1 min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="font-medium text-sm">{target.name}</span>
              <Badge variant="outline" className="text-xs">{meta.label}</Badge>
            </div>
            <p className="text-xs text-muted-foreground font-mono mt-0.5">{target.ip}</p>
            {(target.model || target.serialNumber) && (
              <p className="text-xs text-muted-foreground mt-0.5">
                {[target.model, target.serialNumber && `S/N: ${target.serialNumber}`].filter(Boolean).join(" · ")}
              </p>
            )}
            {target.software && (
              <p className="text-xs text-muted-foreground truncate">{target.software}</p>
            )}
            {target.notes && (
              <p className="text-xs text-muted-foreground mt-0.5 truncate">{target.notes}</p>
            )}
            {target.lastScanAt && (
              <p className="text-xs text-muted-foreground mt-0.5">
                Último scan:{" "}
                {formatDistanceToNow(new Date(target.lastScanAt), { addSuffix: true, locale: ptBR })}
              </p>
            )}
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <Button
              size="sm"
              variant="outline"
              className="gap-1 h-7 text-xs px-2"
              onClick={() => setScansOpen((v) => !v)}
            >
              Histórico
              {scansOpen ? <ChevronUp className="h-3 w-3" /> : <ChevronDown className="h-3 w-3" />}
            </Button>
            <Button
              size="sm"
              className="gap-1 h-7 text-xs px-2"
              disabled={probe?.status !== "online" || isScanPending}
              onClick={onScan}
            >
              <Play className="h-3 w-3" />
              Scan
            </Button>
            <Button
              size="icon"
              variant="ghost"
              className="h-7 w-7 text-muted-foreground hover:text-destructive"
              onClick={onDelete}
            >
              <Trash2 className="h-3.5 w-3.5" />
            </Button>
          </div>
        </div>
        {scansOpen && (
          <div className="mt-2 ml-9 border-t pt-1">
            <TargetScansPanel probeId={probeId} targetId={target.id} />
          </div>
        )}
      </CardContent>
    </Card>
  );
}

export default function ProbeDetail({ probeId }: { probeId: string }) {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [, setLocation] = useLocation();
  const [isAddOpen, setIsAddOpen] = useState(false);
  const [deleteTargetId, setDeleteTargetId] = useState<string | null>(null);
  const [form, setForm] = useState({ name: "", ip: "", type: "server", notes: "", model: "", serialNumber: "", software: "" });

  const { data: probes = [], isLoading: probesLoading } = useQuery<Probe[]>({
    queryKey: ["probes"],
    queryFn: () => apiFetch("/probes"),
    refetchInterval: 30_000,
  });
  const probe = probes.find((p) => p.id === probeId);

  const { data: targets = [], isLoading: targetsLoading } = useQuery<ProbeTarget[]>({
    queryKey: ["probe-targets", probeId],
    queryFn: () => apiFetch(`/probes/${probeId}/targets`),
    refetchInterval: 30_000,
  });

  const addTarget = useMutation({
    mutationFn: () =>
      apiFetch<ProbeTarget>(`/probes/${probeId}/targets`, {
        method: "POST",
        body: JSON.stringify({
          name: form.name.trim(),
          ip: form.ip.trim(),
          type: form.type,
          notes: form.notes.trim() || undefined,
          model: form.model.trim() || undefined,
          serialNumber: form.serialNumber.trim() || undefined,
          software: form.software.trim() || undefined,
        }),
      }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["probe-targets", probeId] });
      setIsAddOpen(false);
      setForm({ name: "", ip: "", type: "server", notes: "", model: "", serialNumber: "", software: "" });
    },
    onError: (e: Error) => toast({ variant: "destructive", title: "Erro", description: e.message }),
  });

  const delTarget = useMutation({
    mutationFn: (id: string) => apiFetch(`/probes/${probeId}/targets/${id}`, { method: "DELETE" }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["probe-targets", probeId] });
      setDeleteTargetId(null);
    },
    onError: (e: Error) =>
      toast({ variant: "destructive", title: "Erro ao remover", description: e.message }),
  });

  const triggerScan = useMutation({
    mutationFn: (targetId: string) =>
      apiFetch(`/probes/${probeId}/targets/${targetId}/scan`, { method: "POST" }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["probe-targets", probeId] });
      toast({
        title: "Scan agendado",
        description: "O probe executará a varredura no próximo check-in (até 60 s).",
      });
    },
    onError: (e: Error) =>
      toast({ variant: "destructive", title: "Erro ao agendar scan", description: e.message }),
  });

  if (!probesLoading && !probe) {
    return (
      <div className="text-center py-16 text-muted-foreground">
        Probe não encontrado.
        <br />
        <Button variant="link" onClick={() => setLocation("/probes")}>
          Voltar para lista
        </Button>
      </div>
    );
  }

  return (
    <div className="space-y-6 animate-in fade-in duration-500">
      {/* Header */}
      <div className="flex items-center gap-3">
        <Button variant="ghost" size="icon" onClick={() => setLocation("/probes")}>
          <ArrowLeft className="h-4 w-4" />
        </Button>
        <Cpu className="h-5 w-5 text-muted-foreground" />
        <h1 className="text-2xl font-display font-bold flex-1">
          {probe?.displayName ?? "Carregando..."}
        </h1>
        {probe && <StatusBadge status={probe.status} />}
      </div>

      {/* Probe info card */}
      {probe && (
        <Card>
          <CardContent className="pt-4 grid grid-cols-2 sm:grid-cols-4 gap-4 text-sm">
            <div>
              <p className="text-xs text-muted-foreground">Hostname</p>
              <p className="font-mono truncate">{probe.hostname ?? "—"}</p>
            </div>
            <div>
              <p className="text-xs text-muted-foreground">IP do Agente</p>
              <p className="font-mono">{probe.ipAddress ?? "—"}</p>
            </div>
            <div>
              <p className="text-xs text-muted-foreground">Sistema</p>
              <p className="truncate">{probe.os ?? "—"}</p>
            </div>
            <div>
              <p className="text-xs text-muted-foreground">Último check-in</p>
              <p>
                {probe.lastSeenAt
                  ? formatDistanceToNow(new Date(probe.lastSeenAt), { addSuffix: true, locale: ptBR })
                  : "Nunca"}
              </p>
            </div>
          </CardContent>
        </Card>
      )}

      {/* Targets section */}
      <div className="flex items-center justify-between">
        <h2 className="text-lg font-semibold">Alvos Monitorados</h2>
        <Button
          size="sm"
          className="gap-1"
          onClick={() => setIsAddOpen(true)}
          disabled={probe?.status !== "online"}
        >
          <Plus className="h-4 w-4" />
          Adicionar Alvo
        </Button>
      </div>
      {probe?.status !== "online" && probe && (
        <p className="text-xs text-muted-foreground -mt-4">
          O probe precisa estar Online para adicionar alvos e executar scans.
        </p>
      )}

      {targetsLoading ? (
        <div className="space-y-3">
          {[1, 2].map((i) => <Skeleton key={i} className="h-20" />)}
        </div>
      ) : targets.length === 0 ? (
        <Card>
          <CardContent className="py-12 text-center text-muted-foreground">
            <Server className="h-10 w-10 mx-auto mb-3 opacity-40" />
            <p className="text-sm">Nenhum alvo cadastrado.</p>
            <p className="text-xs mt-1">
              Adicione IPs de servidores, firewalls ou roteadores para monitoramento.
            </p>
          </CardContent>
        </Card>
      ) : (
        <div className="space-y-3">
          {targets.map((target) => (
            <TargetCard
              key={target.id}
              target={target}
              probe={probe}
              probeId={probeId}
              onDelete={() => setDeleteTargetId(target.id)}
              onScan={() => triggerScan.mutate(target.id)}
              isScanPending={triggerScan.isPending}
            />
          ))}
        </div>
      )}

      {/* Add Target Dialog */}
      <Dialog open={isAddOpen} onOpenChange={setIsAddOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Adicionar Alvo</DialogTitle>
            <DialogDescription>
              Cadastre um IP para ser monitorado por este probe.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3 py-2">
            <div className="space-y-1">
              <Label>Nome *</Label>
              <Input
                placeholder="Ex: Servidor de Arquivos"
                value={form.name}
                onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))}
                autoFocus
              />
            </div>
            <div className="space-y-1">
              <Label>Endereço IP *</Label>
              <Input
                placeholder="Ex: 192.168.1.10"
                value={form.ip}
                onChange={(e) => setForm((f) => ({ ...f, ip: e.target.value }))}
              />
            </div>
            <div className="space-y-1">
              <Label>Tipo</Label>
              <Select
                value={form.type}
                onValueChange={(v) => setForm((f) => ({ ...f, type: v }))}
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="server">Servidor</SelectItem>
                  <SelectItem value="firewall">Firewall</SelectItem>
                  <SelectItem value="router">Roteador</SelectItem>
                  <SelectItem value="switch">Switch</SelectItem>
                  <SelectItem value="other">Outro</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className="border-t pt-3 mt-1">
              <p className="text-xs font-medium text-muted-foreground mb-2">Identificação do dispositivo (opcional)</p>
              <div className="space-y-2">
                <div className="space-y-1">
                  <Label className="text-xs">Modelo</Label>
                  <Input
                    placeholder="Ex: UDM Pro, Dell PowerEdge R740"
                    value={form.model}
                    onChange={(e) => setForm((f) => ({ ...f, model: e.target.value }))}
                  />
                </div>
                <div className="space-y-1">
                  <Label className="text-xs">Número de Série</Label>
                  <Input
                    placeholder="Ex: XYZ194YUN"
                    value={form.serialNumber}
                    onChange={(e) => setForm((f) => ({ ...f, serialNumber: e.target.value }))}
                  />
                </div>
                <div className="space-y-1">
                  <Label className="text-xs">Software / SO</Label>
                  <Input
                    placeholder="Ex: UniFi OS 3.2, Windows Server 2019"
                    value={form.software}
                    onChange={(e) => setForm((f) => ({ ...f, software: e.target.value }))}
                  />
                </div>
              </div>
            </div>
            <div className="space-y-1">
              <Label>Observações</Label>
              <Input
                placeholder="Opcional"
                value={form.notes}
                onChange={(e) => setForm((f) => ({ ...f, notes: e.target.value }))}
              />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setIsAddOpen(false)}>Cancelar</Button>
            <Button
              disabled={!form.name.trim() || !form.ip.trim() || addTarget.isPending}
              onClick={() => addTarget.mutate()}
            >
              {addTarget.isPending ? "Adicionando..." : "Adicionar"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Delete Target Dialog */}
      <Dialog open={!!deleteTargetId} onOpenChange={(o) => !o && setDeleteTargetId(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Remover alvo?</DialogTitle>
            <DialogDescription>
              O alvo e seu histórico de scans serão removidos. Esta ação não pode ser desfeita.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setDeleteTargetId(null)}>Cancelar</Button>
            <Button
              variant="destructive"
              disabled={delTarget.isPending}
              onClick={() => deleteTargetId && delTarget.mutate(deleteTargetId)}
            >
              {delTarget.isPending ? "Removendo..." : "Remover"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
