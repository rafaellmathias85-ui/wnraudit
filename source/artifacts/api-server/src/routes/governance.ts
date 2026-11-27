import { Router, type IRouter } from "express";
import { and, eq, isNull, sql } from "drizzle-orm";
import {
  db,
  microsoftTenantsTable,
  spSitesTable,
  spDrivesTable,
  spItemsTable,
  spSyncRunsTable,
} from "@workspace/db";
import { requireAuth } from "../middlewares/requireAuth";
import { discoverSites, discoverDrivesForSite, syncDriveItems } from "../lib/governance/catalogSync";
import { logger } from "../lib/logger";

const router: IRouter = Router();

async function resolveTenant(customerId: string, tenantId: string) {
  const [tenant] = await db
    .select()
    .from(microsoftTenantsTable)
    .where(and(eq(microsoftTenantsTable.id, tenantId), eq(microsoftTenantsTable.customerId, customerId)))
    .limit(1);
  return tenant;
}

// Garante que o site pertence a um tenant do cliente autenticado antes de
// qualquer leitura/escrita por id de site — site_id sozinho não prova posse.
async function resolveSiteForCustomer(customerId: string, siteId: string) {
  const [row] = await db
    .select({ site: spSitesTable, tenant: microsoftTenantsTable })
    .from(spSitesTable)
    .innerJoin(microsoftTenantsTable, eq(microsoftTenantsTable.id, spSitesTable.microsoftTenantId))
    .where(and(eq(spSitesTable.id, siteId), eq(microsoftTenantsTable.customerId, customerId)))
    .limit(1);
  return row;
}

async function resolveDriveForCustomer(customerId: string, driveId: string) {
  const [row] = await db
    .select({ drive: spDrivesTable, tenant: microsoftTenantsTable })
    .from(spDrivesTable)
    .innerJoin(microsoftTenantsTable, eq(microsoftTenantsTable.id, spDrivesTable.microsoftTenantId))
    .where(and(eq(spDrivesTable.id, driveId), eq(microsoftTenantsTable.customerId, customerId)))
    .limit(1);
  return row;
}

// GET /governance/tenants/:tenantId/catalog/summary
router.get("/governance/tenants/:tenantId/catalog/summary", requireAuth, async (req, res): Promise<void> => {
  const customer = req.customer!;
  const tenant = await resolveTenant(customer.id, req.params.tenantId as string);
  if (!tenant) { res.status(404).json({ error: "Tenant não encontrado" }); return; }

  const [siteCounts] = await db
    .select({
      total: sql<number>`count(*)::int`,
      inScope: sql<number>`count(*) filter (where ${spSitesTable.inScope})::int`,
    })
    .from(spSitesTable)
    .where(eq(spSitesTable.microsoftTenantId, tenant.id));

  const [driveCounts] = await db
    .select({
      total: sql<number>`count(*)::int`,
      inScope: sql<number>`count(*) filter (where ${spDrivesTable.inScope})::int`,
      synced: sql<number>`count(*) filter (where ${spDrivesTable.deltaLink} is not null)::int`,
    })
    .from(spDrivesTable)
    .where(eq(spDrivesTable.microsoftTenantId, tenant.id));

  const [itemCounts] = await db
    .select({
      total: sql<number>`count(*)::int`,
      shared: sql<number>`count(*) filter (where ${spItemsTable.isShared})::int`,
      totalBytes: sql<number>`coalesce(sum(${spItemsTable.size}), 0)::bigint`,
    })
    .from(spItemsTable)
    .where(and(eq(spItemsTable.microsoftTenantId, tenant.id), isNull(spItemsTable.deletedAt)));

  res.json({
    sites: siteCounts ?? { total: 0, inScope: 0 },
    drives: driveCounts ?? { total: 0, inScope: 0, synced: 0 },
    items: itemCounts ?? { total: 0, shared: 0, totalBytes: 0 },
  });
});

// GET /governance/tenants/:tenantId/sites
router.get("/governance/tenants/:tenantId/sites", requireAuth, async (req, res): Promise<void> => {
  const customer = req.customer!;
  const tenant = await resolveTenant(customer.id, req.params.tenantId as string);
  if (!tenant) { res.status(404).json({ error: "Tenant não encontrado" }); return; }

  const sites = await db
    .select()
    .from(spSitesTable)
    .where(eq(spSitesTable.microsoftTenantId, tenant.id))
    .orderBy(spSitesTable.title);
  res.json(sites);
});

// POST /governance/tenants/:tenantId/sites/discover — varre os sites do
// tenant inteiro no Graph e atualiza o catálogo (upsert). Não altera escopo
// de nada: sites novos entram sempre com in_scope=false.
router.post("/governance/tenants/:tenantId/sites/discover", requireAuth, async (req, res): Promise<void> => {
  const customer = req.customer!;
  const tenant = await resolveTenant(customer.id, req.params.tenantId as string);
  if (!tenant) { res.status(404).json({ error: "Tenant não encontrado" }); return; }

  try {
    const result = await discoverSites(tenant);
    res.json(result);
  } catch (err) {
    logger.error({ tenantId: tenant.id, err }, "Falha na descoberta de sites de governança");
    res.status(502).json({ error: "Falha ao descobrir sites no Microsoft Graph" });
  }
});

// PATCH /governance/sites/:siteId/scope  { inScope: boolean }
router.patch("/governance/sites/:siteId/scope", requireAuth, async (req, res): Promise<void> => {
  const customer = req.customer!;
  const row = await resolveSiteForCustomer(customer.id, req.params.siteId as string);
  if (!row) { res.status(404).json({ error: "Site não encontrado" }); return; }

  const { inScope } = req.body as { inScope?: boolean };
  if (typeof inScope !== "boolean") { res.status(400).json({ error: "inScope (boolean) é obrigatório" }); return; }

  await db
    .update(spSitesTable)
    .set({ inScope, scopeSetBy: customer.email ?? customer.id, scopeSetAt: new Date(), updatedAt: new Date() })
    .where(eq(spSitesTable.id, row.site.id));

  res.json({ ok: true });
});

// GET /governance/sites/:siteId/drives
router.get("/governance/sites/:siteId/drives", requireAuth, async (req, res): Promise<void> => {
  const customer = req.customer!;
  const row = await resolveSiteForCustomer(customer.id, req.params.siteId as string);
  if (!row) { res.status(404).json({ error: "Site não encontrado" }); return; }

  const drives = await db.select().from(spDrivesTable).where(eq(spDrivesTable.siteRef, row.site.id));
  res.json(drives);
});

// POST /governance/sites/:siteId/drives/discover
router.post("/governance/sites/:siteId/drives/discover", requireAuth, async (req, res): Promise<void> => {
  const customer = req.customer!;
  const row = await resolveSiteForCustomer(customer.id, req.params.siteId as string);
  if (!row) { res.status(404).json({ error: "Site não encontrado" }); return; }

  try {
    const result = await discoverDrivesForSite(row.tenant, row.site);
    res.json(result);
  } catch (err) {
    logger.error({ siteId: row.site.id, err }, "Falha na descoberta de bibliotecas de governança");
    res.status(502).json({ error: "Falha ao descobrir bibliotecas no Microsoft Graph" });
  }
});

// PATCH /governance/drives/:driveId/scope  { inScope: boolean }
// Ligar o escopo aqui não sincroniza nada sozinho — só habilita o botão de
// sincronizar. Fica explícito e sob controle do técnico, sempre.
router.patch("/governance/drives/:driveId/scope", requireAuth, async (req, res): Promise<void> => {
  const customer = req.customer!;
  const row = await resolveDriveForCustomer(customer.id, req.params.driveId as string);
  if (!row) { res.status(404).json({ error: "Biblioteca não encontrada" }); return; }

  const { inScope } = req.body as { inScope?: boolean };
  if (typeof inScope !== "boolean") { res.status(400).json({ error: "inScope (boolean) é obrigatório" }); return; }

  await db
    .update(spDrivesTable)
    .set({ inScope, scopeSetBy: customer.email ?? customer.id, scopeSetAt: new Date() })
    .where(eq(spDrivesTable.id, row.drive.id));

  res.json({ ok: true });
});

// POST /governance/drives/:driveId/sync — dispara a sincronização (full na
// primeira vez, incremental depois) de UMA biblioteca em escopo.
router.post("/governance/drives/:driveId/sync", requireAuth, async (req, res): Promise<void> => {
  const customer = req.customer!;
  const row = await resolveDriveForCustomer(customer.id, req.params.driveId as string);
  if (!row) { res.status(404).json({ error: "Biblioteca não encontrada" }); return; }

  if (!row.drive.inScope) {
    res.status(409).json({ error: "Biblioteca fora de escopo — marque-a antes de sincronizar" });
    return;
  }

  const kind = row.drive.deltaLink ? ("incremental" as const) : ("full" as const);
  const [run] = await db
    .insert(spSyncRunsTable)
    .values({ microsoftTenantId: row.tenant.id, driveRef: row.drive.id, kind, status: "running" })
    .returning();

  try {
    const result = await syncDriveItems(row.tenant, row.drive);
    await db
      .update(spSyncRunsTable)
      .set({
        finishedAt: new Date(),
        itemsChanged: result.itemsChanged,
        errors: result.errors,
        status: result.status,
        errorMessage: result.errorMessage ?? null,
      })
      .where(eq(spSyncRunsTable.id, run!.id));
    res.json({ ...result, kind });
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : "Falha desconhecida";
    await db
      .update(spSyncRunsTable)
      .set({ finishedAt: new Date(), status: "failed", errors: 1, errorMessage })
      .where(eq(spSyncRunsTable.id, run!.id));
    logger.error({ driveId: row.drive.id, err }, "Falha na sincronização de biblioteca de governança");
    res.status(502).json({ error: "Falha ao sincronizar biblioteca" });
  }
});

// GET /governance/drives/:driveId/items?path=&limit=&offset= — explorador
// somente leitura do catálogo já sincronizado (não consulta o Graph).
router.get("/governance/drives/:driveId/items", requireAuth, async (req, res): Promise<void> => {
  const customer = req.customer!;
  const row = await resolveDriveForCustomer(customer.id, req.params.driveId as string);
  if (!row) { res.status(404).json({ error: "Biblioteca não encontrada" }); return; }

  const limit = Math.min(Number(req.query.limit ?? 200), 500);
  const offset = Number(req.query.offset ?? 0);

  const items = await db
    .select()
    .from(spItemsTable)
    .where(and(eq(spItemsTable.driveRef, row.drive.id), isNull(spItemsTable.deletedAt)))
    .orderBy(spItemsTable.path, spItemsTable.name)
    .limit(limit)
    .offset(offset);

  res.json(items);
});

export default router;
