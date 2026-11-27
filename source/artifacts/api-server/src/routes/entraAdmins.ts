import { Router, type IRouter } from "express";
import { and, eq } from "drizzle-orm";
import { db, microsoftTenantsTable } from "@workspace/db";
import { requireAuth } from "../middlewares/requireAuth";
import { graphGetAllPages, GraphApiError } from "../lib/graphClient";
import { getTenantCapabilities } from "../lib/posture/capabilities";
import { logger } from "../lib/logger";

const router: IRouter = Router();

type RoleTier = "tier0" | "alto_impacto" | "dispositivos";

interface RoleDef {
  key: string;
  templateId: string;
  label: string;
  tier: RoleTier;
}

// Template IDs fixos dos papéis internos do Entra ID (iguais em todo tenant —
// conferidos contra roleDefinitions dos tenants conectados).
// tier0 = equivale a Admin Global (consegue chegar nele direta ou indiretamente).
const ROLE_CATALOG: RoleDef[] = [
  { key: "global_admin", templateId: "62e90394-69f5-4237-9190-012177145e10", label: "Administrador Global", tier: "tier0" },
  { key: "privileged_role_admin", templateId: "e8611ab8-c189-46e8-94e1-60213ab1f814", label: "Administrador de Funções Privilegiadas", tier: "tier0" },
  { key: "privileged_auth_admin", templateId: "7be44c8a-adaf-4e2a-84d6-ab2649e08a13", label: "Administrador de Autenticação Privilegiada", tier: "tier0" },
  { key: "partner_tier2", templateId: "e00e864a-17c5-4a4b-9c06-f5b95a8d5bd8", label: "Suporte de Parceiro Nível 2", tier: "tier0" },
  { key: "application_admin", templateId: "9b895d92-2cd3-44c7-9d02-a6ac2d5ea5c3", label: "Administrador de Aplicativos", tier: "tier0" },
  { key: "cloud_application_admin", templateId: "158c047a-c907-4556-b7ef-446551a6b5f7", label: "Administrador de Aplicativos de Nuvem", tier: "tier0" },
  { key: "hybrid_identity_admin", templateId: "8ac3fc64-6eca-42ea-9e69-59f4c7b60eb2", label: "Administrador de Identidade Híbrida", tier: "tier0" },
  { key: "directory_sync", templateId: "d29b2b05-8046-44ba-8758-1e26182fcf32", label: "Contas de Sincronização de Diretório", tier: "tier0" },
  { key: "conditional_access_admin", templateId: "b1be1c3e-b65d-4f19-8427-f6fa0d97feb9", label: "Administrador de Acesso Condicional", tier: "tier0" },
  { key: "exchange_admin", templateId: "29232cdf-9323-42fd-ade2-1d097af3e4de", label: "Administrador do Exchange", tier: "alto_impacto" },
  { key: "sharepoint_admin", templateId: "f28a1f50-f6e7-4571-818b-6a12f2af6b6c", label: "Administrador do SharePoint", tier: "alto_impacto" },
  { key: "intune_admin", templateId: "3a2c62db-5318-420d-8d74-23affee5d9d5", label: "Administrador do Intune", tier: "alto_impacto" },
  { key: "security_admin", templateId: "194ae4cb-b126-40b2-bd5b-6091b380977d", label: "Administrador de Segurança", tier: "alto_impacto" },
  { key: "user_admin", templateId: "fe930be7-5e62-47db-91af-98c3a49a38b1", label: "Administrador de Usuários", tier: "alto_impacto" },
  { key: "authentication_admin", templateId: "c4e39bd9-1100-46d3-8c65-fb160da0071f", label: "Administrador de Autenticação", tier: "alto_impacto" },
  // Dá admin local em todos os dispositivos ingressados no Entra.
  { key: "device_local_admin", templateId: "9f06204d-73c1-4d4c-880a-6edb90606fd8", label: "Administrador Local (dispositivos)", tier: "dispositivos" },
];
type RoleKey = string;

interface GraphPrincipal {
  id: string;
  "@odata.type"?: string;
  displayName?: string;
  userPrincipalName?: string;
  appId?: string;
}

interface GraphAssignment {
  id: string;
  principal?: GraphPrincipal;
}

interface GraphUser {
  id: string;
  displayName?: string;
  userPrincipalName?: string;
  accountEnabled?: boolean;
  userType?: string;
  signInActivity?: { lastSignInDateTime?: string };
}

interface RoleGrant {
  role: RoleKey;
  assignment: "ativa" | "elegivel";
  viaGroup: string | null;
}

interface PrivilegedPrincipal {
  id: string;
  kind: "user" | "servicePrincipal" | "group";
  // Só pra grupos: null = membros não puderam ser lidos (ex.: grupo de
  // parceiro/GDAP, que existe no tenant do parceiro e não no do cliente).
  memberCount?: number | null;
  displayName: string;
  userPrincipalName: string | null;
  accountEnabled: boolean | null;
  userType: string | null;
  lastSignIn: string | null;
  grants: RoleGrant[];
}

async function resolveTenant(customerId: string, tenantId: string) {
  const [tenant] = await db
    .select()
    .from(microsoftTenantsTable)
    .where(and(eq(microsoftTenantsTable.id, tenantId), eq(microsoftTenantsTable.customerId, customerId)))
    .limit(1);
  return tenant;
}

function principalKind(p: GraphPrincipal): "user" | "group" | "servicePrincipal" | "other" {
  const t = p["@odata.type"] ?? "";
  if (t.endsWith(".user")) return "user";
  if (t.endsWith(".group")) return "group";
  if (t.endsWith(".servicePrincipal")) return "servicePrincipal";
  return "other";
}

// GET /entra/privileged-users?tenantId=
router.get("/entra/privileged-users", requireAuth, async (req, res): Promise<void> => {
  const customer = req.customer!;
  const tenantId = req.query.tenantId as string | undefined;
  if (!tenantId) { res.status(400).json({ error: "tenantId é obrigatório" }); return; }
  const tenant = await resolveTenant(customer.id, tenantId);
  if (!tenant) { res.status(404).json({ error: "Tenant não encontrado" }); return; }

  const msTenant = tenant.microsoftTenantId;
  const byId = new Map<string, PrivilegedPrincipal>();
  const groupMembersCache = new Map<string, GraphPrincipal[] | null>();
  let eligibleAvailable = true;

  function addGrant(p: GraphPrincipal, grant: RoleGrant, memberCount?: number | null) {
    const kind = principalKind(p);
    if (kind === "other") return;
    let entry = byId.get(p.id);
    if (!entry) {
      entry = {
        id: p.id,
        kind,
        displayName: p.displayName ?? p.id,
        userPrincipalName: p.userPrincipalName ?? (kind === "servicePrincipal" ? p.appId ?? null : null),
        accountEnabled: null,
        userType: null,
        lastSignIn: null,
        grants: [],
        ...(kind === "group" ? { memberCount: memberCount ?? null } : {}),
      };
      byId.set(p.id, entry);
    }
    const dup = entry.grants.some(
      (g) => g.role === grant.role && g.assignment === grant.assignment && g.viaGroup === grant.viaGroup,
    );
    if (!dup) entry.grants.push(grant);
  }

  async function expandGroup(group: GraphPrincipal): Promise<GraphPrincipal[] | null> {
    if (groupMembersCache.has(group.id)) return groupMembersCache.get(group.id)!;
    let members: GraphPrincipal[] | null;
    try {
      members = await graphGetAllPages<GraphPrincipal>(
        msTenant,
        `/groups/${group.id}/transitiveMembers?$select=id,displayName,userPrincipalName,appId&$top=999`,
        { maxPages: 10 },
      );
    } catch (err) {
      logger.warn({ tenantId, groupId: group.id, err }, "Membros do grupo administrativo não puderam ser lidos");
      members = null;
    }
    groupMembersCache.set(group.id, members);
    return members;
  }

  async function collect(role: RoleKey, assignment: "ativa" | "elegivel", items: GraphAssignment[]) {
    for (const a of items) {
      if (!a.principal) continue;
      if (principalKind(a.principal) === "group") {
        const members = await expandGroup(a.principal);
        addGrant(a.principal, { role, assignment, viaGroup: null }, members ? members.length : null);
        for (const m of members ?? []) addGrant(m, { role, assignment, viaGroup: a.principal.displayName ?? a.principal.id });
      } else {
        addGrant(a.principal, { role, assignment, viaGroup: null });
      }
    }
  }

  // Uma consulta filtrada por função — a listagem sem filtro omite
  // atribuições a grupos de parceiro (GDAP), confirmado nos tenants reais.
  const fetchAssignments = (endpoint: string, templateId: string) =>
    graphGetAllPages<GraphAssignment>(
      msTenant,
      `/roleManagement/directory/${endpoint}?$filter=roleDefinitionId eq '${templateId}'&$expand=principal`,
      { maxPages: 10 },
    );

  try {
    const active = await Promise.all(ROLE_CATALOG.map((r) => fetchAssignments("roleAssignments", r.templateId)));
    for (let i = 0; i < ROLE_CATALOG.length; i++) await collect(ROLE_CATALOG[i]!.key, "ativa", active[i]!);

    // Atribuições elegíveis (PIM) — exigem Entra ID P2 e permissão de leitura
    // de role management. Testa com uma função antes de disparar as demais.
    try {
      const first = await fetchAssignments("roleEligibilitySchedules", ROLE_CATALOG[0]!.templateId);
      const rest = await Promise.all(ROLE_CATALOG.slice(1).map((r) => fetchAssignments("roleEligibilitySchedules", r.templateId)));
      const eligible = [first, ...rest];
      for (let i = 0; i < ROLE_CATALOG.length; i++) await collect(ROLE_CATALOG[i]!.key, "elegivel", eligible[i]!);
    } catch (err) {
      if (err instanceof GraphApiError && [400, 401, 403].includes(err.status)) {
        eligibleAvailable = false;
      } else {
        throw err;
      }
    }
  } catch (err) {
    if (err instanceof GraphApiError && (err.status === 401 || err.status === 403)) {
      res.status(403).json({ error: "Permissão Directory.Read.All (ou RoleManagement.Read.Directory) não consentida neste tenant" });
      return;
    }
    logger.error({ tenantId, err }, "Falha ao consultar administradores do Entra ID");
    res.status(502).json({ error: "Falha ao consultar funções administrativas no Microsoft Graph" });
    return;
  }

  // Enriquecimento dos usuários (status da conta, tipo, último login) —
  // best-effort: se falhar, a lista de admins continua válida.
  const capabilities = await getTenantCapabilities(tenant.id);
  const select = capabilities.hasP1
    ? "id,displayName,userPrincipalName,accountEnabled,userType,signInActivity"
    : "id,displayName,userPrincipalName,accountEnabled,userType";
  const userIds = [...byId.values()].filter((p) => p.kind === "user").map((p) => p.id);
  for (let i = 0; i < userIds.length; i += 15) {
    const chunk = userIds.slice(i, i + 15);
    const filter = `id in (${chunk.map((id) => `'${id}'`).join(",")})`;
    try {
      const users = await graphGetAllPages<GraphUser>(msTenant, `/users?$filter=${encodeURIComponent(filter)}&$select=${select}`, { maxPages: 1 });
      for (const u of users) {
        const entry = byId.get(u.id);
        if (!entry) continue;
        entry.displayName = u.displayName ?? entry.displayName;
        entry.userPrincipalName = u.userPrincipalName ?? entry.userPrincipalName;
        entry.accountEnabled = u.accountEnabled ?? null;
        entry.userType = u.userType ?? null;
        entry.lastSignIn = u.signInActivity?.lastSignInDateTime ?? null;
      }
    } catch (err) {
      logger.warn({ tenantId, err }, "Falha ao enriquecer dados de usuários administradores");
    }
  }

  const principals = [...byId.values()].sort((a, b) => a.displayName.localeCompare(b.displayName));
  const roleCatalog = ROLE_CATALOG.map(({ key, label, tier }) => ({ key, label, tier }));
  res.json({ principals, roleCatalog, eligibleAvailable, signInAvailable: capabilities.hasP1 });
});

export default router;
