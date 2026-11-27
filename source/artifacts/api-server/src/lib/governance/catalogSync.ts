import { and, eq, isNull, sql } from "drizzle-orm";
import {
  db,
  spSitesTable,
  spDrivesTable,
  spItemsTable,
  type MicrosoftTenant,
  type SpSite,
  type SpDrive,
  type InsertSpItem,
} from "@workspace/db";
import { graphGetAllPages, graphGetDelta, GraphApiError } from "../graphClient";
import { logger } from "../logger";

interface GraphSite {
  id: string;
  displayName: string;
  webUrl: string;
}

interface GraphDrive {
  id: string;
  name: string;
  webUrl: string;
  driveType?: string;
}

interface GraphDeltaItem {
  id: string;
  name?: string;
  size?: number;
  parentReference?: { path?: string };
  folder?: unknown;
  file?: { hashes?: { quickXorHash?: string } };
  createdDateTime?: string;
  createdBy?: { user?: { displayName?: string } };
  lastModifiedDateTime?: string;
  lastModifiedBy?: { user?: { displayName?: string } };
  shared?: unknown;
  deleted?: { state?: string };
}

// Descoberta de sites — barata, cobre o tenant inteiro (ver 2.0: a
// descoberta não respeita escopo, só a sincronização de itens respeita).
export async function discoverSites(tenant: MicrosoftTenant): Promise<{ discovered: number }> {
  const sites = await graphGetAllPages<GraphSite>(
    tenant.microsoftTenantId,
    "/sites?search=*&$select=id,displayName,webUrl&$top=200",
    { maxPages: 10 },
  );

  let discovered = 0;
  for (const site of sites) {
    await db
      .insert(spSitesTable)
      .values({
        microsoftTenantId: tenant.id,
        siteId: site.id,
        url: site.webUrl,
        title: site.displayName,
        updatedAt: new Date(),
      })
      .onConflictDoUpdate({
        target: [spSitesTable.microsoftTenantId, spSitesTable.siteId],
        set: { url: site.webUrl, title: site.displayName, updatedAt: new Date() },
      });
    discovered++;
  }
  return { discovered };
}

// Descoberta das bibliotecas de UM site — também não exige escopo (o escopo
// só trava a sincronização de itens, não a listagem de bibliotecas
// disponíveis pro técnico marcar).
export async function discoverDrivesForSite(tenant: MicrosoftTenant, site: SpSite): Promise<{ discovered: number }> {
  let drives: GraphDrive[];
  try {
    drives = await graphGetAllPages<GraphDrive>(
      tenant.microsoftTenantId,
      `/sites/${site.siteId}/drives?$select=id,name,webUrl,driveType&$top=200`,
      { maxPages: 5 },
    );
  } catch (err) {
    if (err instanceof GraphApiError && (err.status === 403 || err.status === 401 || err.status === 404)) {
      return { discovered: 0 }; // site sem bibliotecas normais (ex.: site de sistema)
    }
    throw err;
  }

  let discovered = 0;
  for (const drive of drives) {
    await db
      .insert(spDrivesTable)
      .values({
        microsoftTenantId: tenant.id,
        siteRef: site.id,
        driveId: drive.id,
        name: drive.name,
        driveType: drive.driveType ?? null,
      })
      .onConflictDoUpdate({
        target: [spDrivesTable.microsoftTenantId, spDrivesTable.driveId],
        set: { name: drive.name, driveType: drive.driveType ?? null },
      });
    discovered++;
  }
  return { discovered };
}

function extractExtension(name: string): string | null {
  const idx = name.lastIndexOf(".");
  if (idx <= 0 || idx === name.length - 1) return null;
  return name.slice(idx + 1).toLowerCase();
}

const UPSERT_BATCH_SIZE = 500;

// Sincroniza os itens de UMA biblioteca — full (sem deltaLink salvo) ou
// incremental (com deltaLink salvo). Só roda se a biblioteca estiver em
// escopo (ver 2.0) — quem chama já deve ter filtrado isso.
export async function syncDriveItems(
  tenant: MicrosoftTenant,
  drive: SpDrive,
): Promise<{ itemsChanged: number; errors: number; status: "completed" | "failed"; errorMessage?: string }> {
  const isFull = !drive.deltaLink;
  const startPath = drive.deltaLink ?? `/drives/${drive.driveId}/root/delta?$select=id,name,size,parentReference,folder,file,createdDateTime,createdBy,lastModifiedDateTime,lastModifiedBy,shared,deleted&$top=200`;

  let result;
  try {
    result = await graphGetDelta<GraphDeltaItem>(tenant.microsoftTenantId, startPath);
  } catch (err) {
    const message = err instanceof GraphApiError ? err.message : "Falha desconhecida no delta";
    // deltaLink expirado (410/resyncRequired) — limpa pra próxima rodada ser full.
    if (err instanceof GraphApiError && (err.status === 410 || err.status === 400)) {
      await db.update(spDrivesTable).set({ deltaLink: null, lastStatus: "resync_required", lastError: message }).where(eq(spDrivesTable.id, drive.id));
    } else {
      await db.update(spDrivesTable).set({ lastStatus: "failed", lastError: message }).where(eq(spDrivesTable.id, drive.id));
    }
    logger.error({ tenantId: tenant.id, driveId: drive.driveId, err }, "Falha na sincronização delta da biblioteca");
    return { itemsChanged: 0, errors: 1, status: "failed", errorMessage: message };
  }

  let changed = 0;
  let errors = 0;
  const upserts: InsertSpItem[] = [];
  const deletedIds: string[] = [];

  for (const item of result.items) {
    try {
      if (item.deleted) {
        deletedIds.push(item.id);
        continue;
      }
      const isFolder = Boolean(item.folder);
      upserts.push({
        microsoftTenantId: tenant.id,
        driveRef: drive.id,
        itemId: item.id,
        name: item.name ?? "(sem nome)",
        path: item.parentReference?.path ?? null,
        isFolder,
        size: item.size ?? 0,
        extension: isFolder ? null : extractExtension(item.name ?? ""),
        createdAt: item.createdDateTime ? new Date(item.createdDateTime) : null,
        createdBy: item.createdBy?.user?.displayName ?? null,
        modifiedAt: item.lastModifiedDateTime ? new Date(item.lastModifiedDateTime) : null,
        modifiedBy: item.lastModifiedBy?.user?.displayName ?? null,
        quickXorHash: item.file?.hashes?.quickXorHash ?? null,
        isShared: Boolean(item.shared),
        updatedAt: new Date(),
      });
    } catch (err) {
      errors++;
      logger.warn({ tenantId: tenant.id, driveId: drive.driveId, itemId: item.id, err }, "Falha ao processar item do delta");
    }
  }

  for (let i = 0; i < upserts.length; i += UPSERT_BATCH_SIZE) {
    const chunk = upserts.slice(i, i + UPSERT_BATCH_SIZE);
    await db
      .insert(spItemsTable)
      .values(chunk)
      .onConflictDoUpdate({
        target: [spItemsTable.driveRef, spItemsTable.itemId],
        // excluded.* referencia a linha que tentou ser inserida — padrão do
        // Postgres pra "pega o valor novo" num upsert em lote.
        set: {
          name: sql`excluded.name`,
          path: sql`excluded.path`,
          isFolder: sql`excluded.is_folder`,
          size: sql`excluded.size`,
          extension: sql`excluded.extension`,
          modifiedAt: sql`excluded.modified_at`,
          modifiedBy: sql`excluded.modified_by`,
          quickXorHash: sql`excluded.quick_xor_hash`,
          isShared: sql`excluded.is_shared`,
          updatedAt: sql`excluded.updated_at`,
          deletedAt: null,
        },
      });
    changed += chunk.length;
  }

  for (const itemId of deletedIds) {
    await db
      .update(spItemsTable)
      .set({ deletedAt: new Date() })
      .where(and(eq(spItemsTable.driveRef, drive.id), eq(spItemsTable.itemId, itemId), isNull(spItemsTable.deletedAt)));
    changed++;
  }

  await db
    .update(spDrivesTable)
    .set({
      deltaLink: result.deltaLink,
      lastStatus: "ok",
      lastError: null,
      ...(isFull ? { lastFullAt: new Date() } : { lastIncrementalAt: new Date() }),
    })
    .where(eq(spDrivesTable.id, drive.id));

  return { itemsChanged: changed, errors, status: "completed" };
}
