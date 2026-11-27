import { Router, type IRouter } from "express";
import { and, eq } from "drizzle-orm";
import { db, microsoftTenantsTable } from "@workspace/db";
import { requireAuth } from "../middlewares/requireAuth";
import { graphGetAllPages, GraphApiError } from "../lib/graphClient";
import {
  managementAppConfigured,
  managementGraphGet,
  managementGraphAsyncAction,
  pollAsyncOperation,
  managementGraphWrite,
  ManagementGraphError,
} from "../lib/managementGraphClient";
import { logger } from "../lib/logger";

const router: IRouter = Router();

interface GraphSite {
  id: string;
  displayName: string;
  webUrl: string;
}

interface GraphDrive {
  id: string;
  name: string;
  webUrl: string;
  quota?: { used?: number; total?: number };
}

interface GraphDriveItem {
  id: string;
  name: string;
  folder?: { childCount?: number };
  file?: { mimeType?: string };
  size?: number;
  lastModifiedDateTime: string;
  webUrl: string;
}

async function resolveTenant(customerId: string, tenantId: string) {
  const [tenant] = await db
    .select()
    .from(microsoftTenantsTable)
    .where(and(eq(microsoftTenantsTable.id, tenantId), eq(microsoftTenantsTable.customerId, customerId)))
    .limit(1);
  return tenant;
}

const writeAppConfigured = managementAppConfigured;

// GET /libraries/sites?tenantId=
// $top=200 + maxPages mais alto: com o limite anterior (3 páginas, $top
// implícito ~10) tenants com muitos sites ficavam com a lista incompleta no
// seletor de destino.
router.get("/libraries/sites", requireAuth, async (req, res): Promise<void> => {
  const customer = req.customer!;
  const tenantId = req.query.tenantId as string | undefined;
  if (!tenantId) { res.status(400).json({ error: "tenantId é obrigatório" }); return; }
  const tenant = await resolveTenant(customer.id, tenantId);
  if (!tenant) { res.status(404).json({ error: "Tenant não encontrado" }); return; }

  try {
    const sites = await graphGetAllPages<GraphSite>(
      tenant.microsoftTenantId,
      "/sites?search=*&$select=id,displayName,webUrl&$top=200",
      { maxPages: 10 },
    );
    const seen = new Set<string>();
    const deduped = sites.filter((s) => {
      if (seen.has(s.id)) return false;
      seen.add(s.id);
      return true;
    });
    deduped.sort((a, b) => a.displayName.localeCompare(b.displayName));
    res.json(deduped);
  } catch (err) {
    if (err instanceof GraphApiError && (err.status === 403 || err.status === 401)) {
      res.json([]);
      return;
    }
    res.status(502).json({ error: "Falha ao consultar sites do SharePoint" });
  }
});

// GET /libraries?tenantId=&siteId=
router.get("/libraries", requireAuth, async (req, res): Promise<void> => {
  const customer = req.customer!;
  const { tenantId, siteId } = req.query as Record<string, string | undefined>;
  if (!tenantId || !siteId) { res.status(400).json({ error: "tenantId e siteId são obrigatórios" }); return; }
  const tenant = await resolveTenant(customer.id, tenantId);
  if (!tenant) { res.status(404).json({ error: "Tenant não encontrado" }); return; }

  try {
    const drives = await graphGetAllPages<GraphDrive>(
      tenant.microsoftTenantId,
      `/sites/${siteId}/drives?$select=id,name,webUrl,quota&$top=200`,
      { maxPages: 5 },
    );
    res.json(drives);
  } catch (err) {
    if (err instanceof GraphApiError && (err.status === 403 || err.status === 401)) {
      res.json([]);
      return;
    }
    res.status(502).json({ error: "Falha ao consultar bibliotecas do site" });
  }
});

// GET /libraries/:driveId/items?tenantId=&parentId=&thresholdDays=90
// Lista arquivos e pastas de uma pasta específica (ou da raiz, se parentId
// não for informado) — usado tanto pra navegar na origem (com seleção)
// quanto pra escolher a pasta de destino (navegação somente leitura).
router.get("/libraries/:driveId/items", requireAuth, async (req, res): Promise<void> => {
  const customer = req.customer!;
  const tenantId = req.query.tenantId as string | undefined;
  const parentId = req.query.parentId as string | undefined;
  const thresholdDays = Number(req.query.thresholdDays ?? 90);
  if (!tenantId) { res.status(400).json({ error: "tenantId é obrigatório" }); return; }
  const tenant = await resolveTenant(customer.id, tenantId);
  if (!tenant) { res.status(404).json({ error: "Tenant não encontrado" }); return; }

  const basePath = parentId
    ? `/drives/${req.params.driveId}/items/${parentId}/children`
    : `/drives/${req.params.driveId}/root/children`;

  try {
    const items = await graphGetAllPages<GraphDriveItem>(
      tenant.microsoftTenantId,
      `${basePath}?$select=id,name,folder,file,size,lastModifiedDateTime,webUrl&$top=200`,
      { maxPages: 10 },
    );
    const cutoff = Date.now() - thresholdDays * 24 * 60 * 60 * 1000;

    const result = items.map((i) => ({
      id: i.id,
      name: i.name,
      type: i.folder ? ("folder" as const) : ("file" as const),
      itemCount: i.folder?.childCount ?? null,
      size: i.size ?? null,
      lastModifiedDateTime: i.lastModifiedDateTime,
      webUrl: i.webUrl,
      stale: new Date(i.lastModifiedDateTime).getTime() < cutoff,
      daysSinceModified: Math.floor((Date.now() - new Date(i.lastModifiedDateTime).getTime()) / (24 * 60 * 60 * 1000)),
    }));

    result.sort((a, b) => {
      if (a.type !== b.type) return a.type === "folder" ? -1 : 1;
      return a.name.localeCompare(b.name);
    });

    res.json({ items: result, writeAppConfigured: writeAppConfigured() });
  } catch (err) {
    if (err instanceof GraphApiError && (err.status === 403 || err.status === 401)) {
      res.status(403).json({ error: "Permissão Sites.Read.All não consentida neste tenant" });
      return;
    }
    res.status(502).json({ error: "Falha ao consultar itens da biblioteca" });
  }
});

interface GraphDriveItemVersion {
  id: string;
  lastModifiedDateTime?: string;
  size?: number;
}

// GET /libraries/:driveId/items/:itemId/versions?tenantId=
// Histórico de versões de UM arquivo — é a única forma que o Graph oferece
// pra ver esse consumo de espaço; não existe um rollup por biblioteca/tenant
// (precisaria de uma chamada por arquivo, inviável em escala).
router.get("/libraries/:driveId/items/:itemId/versions", requireAuth, async (req, res): Promise<void> => {
  const customer = req.customer!;
  const tenantId = req.query.tenantId as string | undefined;
  if (!tenantId) { res.status(400).json({ error: "tenantId é obrigatório" }); return; }
  const tenant = await resolveTenant(customer.id, tenantId);
  if (!tenant) { res.status(404).json({ error: "Tenant não encontrado" }); return; }

  try {
    const versions = await graphGetAllPages<GraphDriveItemVersion>(
      tenant.microsoftTenantId,
      `/drives/${req.params.driveId}/items/${req.params.itemId}/versions?$select=id,lastModifiedDateTime,size`,
      { maxPages: 10 },
    );
    const totalBytes = versions.reduce((sum, v) => sum + (v.size ?? 0), 0);
    res.json({ versions, totalBytes, count: versions.length });
  } catch (err) {
    if (err instanceof GraphApiError && (err.status === 403 || err.status === 401)) {
      res.status(403).json({ error: "Permissão Sites.Read.All não consentida neste tenant" });
      return;
    }
    res.status(502).json({ error: "Falha ao consultar histórico de versões" });
  }
});

const COPY_POLL_INTERVAL_MS = 3000;
const COPY_POLL_TIMEOUT_MS = 90_000;

// Aviso conhecido (documentado pro usuário): a cópia via Graph preserva o
// conteúdo e metadados básicos, mas NÃO o histórico de versões anteriores do
// arquivo — mesma limitação que identificamos na Winner Data Migrations.
async function copyAndVerify(
  microsoftTenantId: string,
  sourceDriveId: string,
  itemId: string,
  destinationDriveId: string,
  destinationParentId: string | undefined,
  mode: "copy" | "move",
): Promise<{ ok: boolean; reason?: string }> {
  const parentReference: Record<string, string> = { driveId: destinationDriveId };
  if (destinationParentId) parentReference.id = destinationParentId;

  const monitorUrl = await managementGraphAsyncAction(
    microsoftTenantId,
    `/drives/${sourceDriveId}/items/${itemId}/copy`,
    { parentReference },
  );

  const deadline = Date.now() + COPY_POLL_TIMEOUT_MS;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, COPY_POLL_INTERVAL_MS));
    const status = await pollAsyncOperation(monitorUrl);
    if (status.status === "completed") {
      // Só apaga a origem no modo "mover", e só depois da cópia CONFIRMADA — nunca antes.
      if (mode === "move") {
        await managementGraphWrite(microsoftTenantId, `/drives/${sourceDriveId}/items/${itemId}`, "DELETE");
      }
      return { ok: true };
    }
    if (status.status === "failed") {
      return { ok: false, reason: status.error?.message ?? "Cópia falhou no Graph" };
    }
  }
  return {
    ok: false,
    reason: mode === "move"
      ? "Cópia iniciada mas não confirmada em 90s — origem NÃO foi apagada. Verifique manualmente no destino antes de tentar de novo."
      : "Cópia iniciada mas não confirmada em 90s. Verifique manualmente no destino antes de tentar de novo.",
  };
}

// POST /libraries/:driveId/migrate — copia ou move os itens selecionados pra
// outra biblioteca/pasta. "copiar" preserva o item na origem; "mover" copia
// (assíncrono, com confirmação) e só apaga a origem depois de confirmado.
// Limitação conhecida: a cópia do Graph não preserva histórico de versões
// anteriores do arquivo, só o conteúdo atual.
router.post("/libraries/:driveId/migrate", requireAuth, async (req, res): Promise<void> => {
  const customer = req.customer!;
  const { tenantId, destinationDriveId, destinationParentId, itemIds, mode } = req.body as {
    tenantId?: string;
    destinationDriveId?: string;
    destinationParentId?: string;
    itemIds?: string[];
    mode?: string;
  };

  if (!writeAppConfigured()) {
    res.status(501).json({ error: "App de escrita (WNR Audit – Management) ainda não configurado neste servidor." });
    return;
  }
  if (!tenantId || !destinationDriveId || !itemIds?.length) {
    res.status(400).json({ error: "tenantId, destinationDriveId e itemIds são obrigatórios" });
    return;
  }
  if (mode !== "copy" && mode !== "move") {
    res.status(400).json({ error: "mode deve ser 'copy' ou 'move'" });
    return;
  }

  const tenant = await resolveTenant(customer.id, tenantId);
  if (!tenant) { res.status(404).json({ error: "Tenant não encontrado" }); return; }

  // O Graph exige parentReference.id (ou path/sharepointIds/name) em toda
  // cópia — mesmo quando o destino é a raiz da biblioteca. Se nenhuma
  // subpasta de destino foi escolhida, resolvemos o id do item raiz do drive
  // de destino uma única vez e usamos ele.
  let effectiveDestinationParentId = destinationParentId;
  if (!effectiveDestinationParentId) {
    try {
      const root = await managementGraphGet<{ id: string }>(tenant.microsoftTenantId, `/drives/${destinationDriveId}/root?$select=id`);
      effectiveDestinationParentId = root.id;
    } catch (err) {
      const reason = err instanceof ManagementGraphError ? err.message : "Falha ao resolver a pasta raiz de destino";
      res.status(502).json({ error: reason });
      return;
    }
  }

  const results: Array<{ itemId: string; ok: boolean; reason?: string }> = [];

  for (const itemId of itemIds) {
    try {
      const outcome = await copyAndVerify(
        tenant.microsoftTenantId,
        req.params.driveId as string,
        itemId,
        destinationDriveId,
        effectiveDestinationParentId,
        mode,
      );
      results.push({ itemId, ...outcome });
    } catch (err) {
      const reason = err instanceof ManagementGraphError ? err.message : "Falha inesperada na operação";
      logger.error({ tenantId, itemId, mode, err }, "Falha ao copiar/mover item da biblioteca");
      results.push({ itemId, ok: false, reason });
    }
  }

  const okCount = results.filter((r) => r.ok).length;
  logger.info({ tenantId, driveId: req.params.driveId, mode, okCount, total: results.length }, "Operação de biblioteca concluída");
  res.json({
    results,
    mode,
    warning: mode === "move"
      ? "A cópia preserva o conteúdo atual dos arquivos, mas não o histórico de versões anteriores. O item original só foi removido depois de confirmado no destino."
      : "A cópia preserva o conteúdo atual dos arquivos, mas não o histórico de versões anteriores. O item original NÃO foi removido da origem.",
  });
});

export default router;
