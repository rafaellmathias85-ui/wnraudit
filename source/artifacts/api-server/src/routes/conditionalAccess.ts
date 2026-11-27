import { Router, type IRouter } from "express";
import { and, eq } from "drizzle-orm";
import { db, microsoftTenantsTable } from "@workspace/db";
import { requireAuth } from "../middlewares/requireAuth";
import { graphGetAllPages, GraphApiError } from "../lib/graphClient";
import { getTenantCapabilities } from "../lib/posture/capabilities";
import { buildManagementAdminConsentUrl } from "../lib/oauth";

const router: IRouter = Router();

interface CaPolicy {
  id: string;
  displayName: string;
  state: "enabled" | "disabled" | "enabledForReportingButNotEnforced";
  createdDateTime?: string;
  modifiedDateTime?: string;
}

// App de escrita (WNR Audit – Management) ainda não provisionado — ver
// docs/wnr-api-app-registration.md. Enquanto não existir, qualquer ação de
// escrita retorna 501 com essa explicação em vez de fingir que aplicou algo.
function writeAppConfigured(): boolean {
  return Boolean(process.env.WNR_MANAGEMENT_CLIENT_ID && process.env.WNR_MANAGEMENT_CLIENT_SECRET);
}

// GET /conditional-access/management-consent-url?tenantId= — gera o link de
// admin consent do app de escrita (WNR Audit – Management) pro admin do
// cliente clicar. Não exige o app já estar consentido nesse tenant — é
// exatamente o que essa URL resolve.
router.get("/conditional-access/management-consent-url", requireAuth, async (req, res): Promise<void> => {
  const customer = req.customer!;
  const tenantId = req.query.tenantId as string | undefined;
  if (!tenantId) { res.status(400).json({ error: "tenantId é obrigatório" }); return; }
  const [tenant] = await db
    .select()
    .from(microsoftTenantsTable)
    .where(and(eq(microsoftTenantsTable.id, tenantId), eq(microsoftTenantsTable.customerId, customer.id)))
    .limit(1);
  if (!tenant) { res.status(404).json({ error: "Tenant não encontrado" }); return; }

  try {
    const url = buildManagementAdminConsentUrl({ microsoftTenantId: tenant.microsoftTenantId, label: tenant.displayName });
    res.json({ url });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : "Falha ao gerar link" });
  }
});

router.get("/conditional-access", requireAuth, async (req, res): Promise<void> => {
  const customer = req.customer!;
  const tenantId = req.query.tenantId as string | undefined;
  if (!tenantId) { res.status(400).json({ error: "tenantId é obrigatório" }); return; }

  const [tenant] = await db
    .select()
    .from(microsoftTenantsTable)
    .where(and(eq(microsoftTenantsTable.id, tenantId), eq(microsoftTenantsTable.customerId, customer.id)))
    .limit(1);
  if (!tenant) { res.status(404).json({ error: "Tenant não encontrado" }); return; }

  const capabilities = await getTenantCapabilities(tenantId);
  if (!capabilities.hasP1) {
    res.json({ licensed: false, policies: [], writeAppConfigured: writeAppConfigured() });
    return;
  }

  try {
    const policies = await graphGetAllPages<CaPolicy>(
      tenant.microsoftTenantId,
      "/identity/conditionalAccess/policies",
      { maxPages: 3 },
    );
    res.json({ licensed: true, policies, writeAppConfigured: writeAppConfigured() });
  } catch (err) {
    if (err instanceof GraphApiError && (err.status === 403 || err.status === 401)) {
      res.json({ licensed: true, policies: [], permissionMissing: true, writeAppConfigured: writeAppConfigured() });
      return;
    }
    res.status(502).json({ error: "Falha ao consultar o Graph" });
  }
});

// Qualquer ação de escrita (aplicar template, promover pra ativo) passa por
// aqui enquanto o app de gestão não existe — resposta clara, não um erro genérico.
router.post("/conditional-access/apply", requireAuth, async (_req, res): Promise<void> => {
  res.status(501).json({
    error:
      "App de escrita (WNR Audit – Management) ainda não configurado. É preciso criar o App Registration com permissão Policy.ReadWrite.ConditionalAccess e reconsentir o tenant antes de aplicar políticas.",
  });
});

export default router;
