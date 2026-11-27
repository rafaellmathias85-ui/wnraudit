import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useListTenants } from "@workspace/api-client-react";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { ShieldAlert, Crown, Laptop, User, UsersRound, Bot, KeyRound, Flame } from "lucide-react";
import { apiFetch } from "@/lib/apiFetch";

type RoleTier = "tier0" | "alto_impacto" | "dispositivos";

interface RoleInfo {
  key: string;
  label: string;
  tier: RoleTier;
}

interface RoleGrant {
  role: string;
  assignment: "ativa" | "elegivel";
  viaGroup: string | null;
}

interface PrivilegedPrincipal {
  id: string;
  kind: "user" | "servicePrincipal" | "group";
  memberCount?: number | null;
  displayName: string;
  userPrincipalName: string | null;
  accountEnabled: boolean | null;
  userType: string | null;
  lastSignIn: string | null;
  grants: RoleGrant[];
}

interface Response {
  principals: PrivilegedPrincipal[];
  roleCatalog: RoleInfo[];
  eligibleAvailable: boolean;
  signInAvailable: boolean;
}

const TIER_LABEL: Record<RoleTier, string> = {
  tier0: "Tier 0 — equivale a Admin Global",
  alto_impacto: "Alto impacto",
  dispositivos: "Dispositivos",
};

const TIER_BADGE: Record<RoleTier, string> = {
  tier0: "bg-red-500/15 text-red-600 border-red-500/20",
  alto_impacto: "bg-orange-500/15 text-orange-600 border-orange-500/20",
  dispositivos: "bg-amber-500/15 text-amber-700 border-amber-500/20",
};

// "todos" | "tier:<tier>" | "role:<key>"
type Filter = string;

export default function EntraAdminsPage() {
  const { data: tenants } = useListTenants();
  const [tenantId, setTenantId] = useState("");
  const activeTenantId = tenantId || tenants?.[0]?.id || "";
  const [filter, setFilter] = useState<Filter>("todos");
  const [search, setSearch] = useState("");

  const { data, isLoading, error } = useQuery<Response>({
    queryKey: ["entra-privileged-users", activeTenantId],
    queryFn: () => apiFetch(`/entra/privileged-users?tenantId=${activeTenantId}`),
    enabled: Boolean(activeTenantId),
  });

  const principals = data?.principals ?? [];
  const catalog = data?.roleCatalog ?? [];
  const roleByKey = useMemo(() => new Map(catalog.map((r) => [r.key, r])), [catalog]);
  const tierOf = (roleKey: string) => roleByKey.get(roleKey)?.tier;

  // Contagem só de contas (usuários/aplicativos) — o grupo aparece na lista,
  // mas seus membros já são contados individualmente.
  const accounts = principals.filter((p) => p.kind !== "group");
  const countWhere = (pred: (g: RoleGrant) => boolean) => accounts.filter((p) => p.grants.some(pred)).length;
  const globalCount = countWhere((g) => g.role === "global_admin");
  const otherTier0Count = accounts.filter(
    (p) => !p.grants.some((g) => g.role === "global_admin") && p.grants.some((g) => tierOf(g.role) === "tier0"),
  ).length;
  const highImpactCount = countWhere((g) => tierOf(g.role) === "alto_impacto");
  const localCount = countWhere((g) => g.role === "device_local_admin");

  const matchesFilter = (g: RoleGrant) => {
    if (filter.startsWith("tier:")) return tierOf(g.role) === filter.slice(5);
    if (filter.startsWith("role:")) return g.role === filter.slice(5);
    return true;
  };

  const visible = useMemo(() => {
    const term = search.trim().toLowerCase();
    return principals.filter((p) => {
      if (filter !== "todos" && !p.grants.some(matchesFilter)) return false;
      if (!term) return true;
      return p.displayName.toLowerCase().includes(term) || (p.userPrincipalName ?? "").toLowerCase().includes(term);
    });
  }, [principals, filter, search, roleByKey]);

  const tiers: RoleTier[] = ["tier0", "alto_impacto", "dispositivos"];
  const tierRank = (roleKey: string) => tiers.indexOf(tierOf(roleKey) ?? "dispositivos");

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between flex-wrap gap-3">
        <div>
          <h1 className="text-3xl font-display font-bold tracking-tight">Administradores do Entra ID</h1>
          <p className="text-muted-foreground mt-1">
            Contas com funções privilegiadas no Entra ID do tenant selecionado, agrupadas por nível de risco.
          </p>
        </div>
        {tenants && tenants.length > 0 && (
          <select
            className="border rounded-md px-3 py-2 text-sm bg-background"
            value={activeTenantId}
            onChange={(e) => setTenantId(e.target.value)}
          >
            {tenants.map((t) => (<option key={t.id} value={t.id}>{t.displayName}</option>))}
          </select>
        )}
      </div>

      {isLoading ? (
        <Skeleton className="h-64 w-full" />
      ) : error ? (
        <Card className="border-amber-300 bg-amber-50 dark:bg-amber-950/20">
          <CardContent className="p-4 flex gap-3 items-start">
            <ShieldAlert className="h-5 w-5 text-amber-600 shrink-0 mt-0.5" />
            <p className="text-sm text-amber-800 dark:text-amber-300">{(error as Error).message}</p>
          </CardContent>
        </Card>
      ) : (
        <>
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
            {[
              { icon: Crown, color: "text-red-600", value: globalCount, label: "com Administrador Global", filter: "role:global_admin" },
              { icon: KeyRound, color: "text-red-600", value: otherTier0Count, label: "com outra função Tier 0 (sem ser Admin Global)", filter: "tier:tier0" },
              { icon: Flame, color: "text-orange-600", value: highImpactCount, label: "com função de alto impacto", filter: "tier:alto_impacto" },
              { icon: Laptop, color: "text-amber-600", value: localCount, label: "com Administrador Local de dispositivos", filter: "role:device_local_admin" },
            ].map((c) => (
              <Card key={c.filter} className="cursor-pointer hover:bg-muted/50" onClick={() => setFilter(c.filter)}>
                <CardContent className="p-4 flex items-center gap-3">
                  <c.icon className={`h-5 w-5 shrink-0 ${c.color}`} />
                  <div>
                    <p className="text-2xl font-bold">{c.value}</p>
                    <p className="text-xs text-muted-foreground">{c.label}</p>
                  </div>
                </CardContent>
              </Card>
            ))}
          </div>

          <div className="flex gap-2 flex-wrap items-center">
            <select className="border rounded-md px-3 py-2 text-sm bg-background" value={filter} onChange={(e) => setFilter(e.target.value)}>
              <option value="todos">Todas as funções</option>
              {tiers.map((tier) => {
                const roles = catalog.filter((r) => r.tier === tier);
                if (roles.length === 0) return null;
                return (
                  <optgroup key={tier} label={TIER_LABEL[tier]}>
                    {roles.length > 1 && <option value={`tier:${tier}`}>Todas — {TIER_LABEL[tier]}</option>}
                    {roles.map((r) => (<option key={r.key} value={`role:${r.key}`}>Somente {r.label}</option>))}
                  </optgroup>
                );
              })}
            </select>
            <Input className="w-72" placeholder="Buscar por nome ou e-mail" value={search} onChange={(e) => setSearch(e.target.value)} />
          </div>

          {!data?.eligibleAvailable && (
            <p className="text-xs text-muted-foreground">
              Atribuições elegíveis (PIM) não disponíveis neste tenant — exibindo somente atribuições ativas.
            </p>
          )}

          {visible.length === 0 ? (
            <Card><CardContent className="py-12 text-center text-muted-foreground">Nenhum administrador encontrado.</CardContent></Card>
          ) : (
            <Card>
              <CardContent className="p-0 divide-y">
                {visible.map((p) => (
                  <div key={p.id} className="p-3 flex items-start gap-3 flex-wrap">
                    {p.kind === "servicePrincipal"
                      ? <Bot className="h-4 w-4 text-muted-foreground shrink-0 mt-1" />
                      : p.kind === "group"
                        ? <UsersRound className="h-4 w-4 text-muted-foreground shrink-0 mt-1" />
                        : <User className="h-4 w-4 text-muted-foreground shrink-0 mt-1" />}
                    <div className="flex-1 min-w-[220px]">
                      <p className="text-sm font-medium">{p.displayName}</p>
                      <p className="text-xs text-muted-foreground">{p.userPrincipalName ?? "—"}</p>
                      {data?.signInAvailable && p.kind === "user" && (
                        <p className="text-xs text-muted-foreground">
                          Último login: {p.lastSignIn ? new Date(p.lastSignIn).toLocaleString("pt-BR") : "nunca / sem registro"}
                        </p>
                      )}
                    </div>
                    <div className="flex gap-1 flex-wrap justify-end">
                      {[...p.grants].sort((a, b) => tierRank(a.role) - tierRank(b.role)).map((g, i) => (
                        <Badge
                          key={i}
                          variant="outline"
                          className={TIER_BADGE[tierOf(g.role) ?? "dispositivos"]}
                        >
                          {roleByKey.get(g.role)?.label ?? g.role}
                          {g.assignment === "elegivel" ? " · elegível (PIM)" : ""}
                          {g.viaGroup ? ` · via grupo ${g.viaGroup}` : ""}
                        </Badge>
                      ))}
                      {p.kind === "servicePrincipal" && <Badge variant="outline">Aplicativo</Badge>}
                      {p.kind === "group" && (
                        <Badge variant="outline">
                          {p.memberCount == null
                            ? "Grupo externo/parceiro — membros não visíveis neste tenant"
                            : `Grupo · ${p.memberCount} membro(s)`}
                        </Badge>
                      )}
                      {p.userType === "Guest" && <Badge variant="outline" className="bg-purple-500/15 text-purple-600 border-purple-500/20">Convidado</Badge>}
                      {p.accountEnabled === false && <Badge variant="outline" className="bg-muted text-muted-foreground">Conta desabilitada</Badge>}
                    </div>
                  </div>
                ))}
              </CardContent>
            </Card>
          )}
        </>
      )}
    </div>
  );
}
