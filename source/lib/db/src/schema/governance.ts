import {
  pgTable,
  uuid,
  text,
  timestamp,
  jsonb,
  boolean,
  integer,
  bigint,
  pgEnum,
  uniqueIndex,
  index,
} from "drizzle-orm/pg-core";
import { microsoftTenantsTable } from "./tenants";

// Catálogo do SharePoint/OneDrive — Fase 1 do módulo de Governança
// (WNR-Audit-Governanca-SharePoint). Escopo opt-in: nada aqui é sincronizado
// em massa por padrão — sp_sites.in_scope / sp_drives.in_scope controlam o
// que entra. Ver docs/governanca-sharepoint para o desenho completo.

export const spSitesTable = pgTable(
  "sp_sites",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    microsoftTenantId: uuid("microsoft_tenant_id")
      .notNull()
      .references(() => microsoftTenantsTable.id, { onDelete: "cascade" }),
    siteId: text("site_id").notNull(), // id composto do Graph (hostname,guid,guid)
    url: text("url"),
    title: text("title"),
    template: text("template"),
    isPersonal: boolean("is_personal").notNull().default(false),
    groupId: text("group_id"),
    owners: jsonb("owners").$type<string[]>().default([]),
    storageUsedBytes: bigint("storage_used_bytes", { mode: "number" }),
    storageQuotaBytes: bigint("storage_quota_bytes", { mode: "number" }),
    lastActivityAt: timestamp("last_activity_at", { withTimezone: true }),
    lockState: text("lock_state"),
    inScope: boolean("in_scope").notNull().default(false),
    scopeSetBy: text("scope_set_by"),
    scopeSetAt: timestamp("scope_set_at", { withTimezone: true }),
    discoveredAt: timestamp("discovered_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("sp_sites_tenant_site_unique").on(t.microsoftTenantId, t.siteId),
    index("sp_sites_tenant_scope_idx").on(t.microsoftTenantId, t.inScope),
  ],
);

export type SpSite = typeof spSitesTable.$inferSelect;
export type InsertSpSite = typeof spSitesTable.$inferInsert;

export const spDrivesTable = pgTable(
  "sp_drives",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    microsoftTenantId: uuid("microsoft_tenant_id")
      .notNull()
      .references(() => microsoftTenantsTable.id, { onDelete: "cascade" }),
    siteRef: uuid("site_ref")
      .notNull()
      .references(() => spSitesTable.id, { onDelete: "cascade" }),
    driveId: text("drive_id").notNull(),
    name: text("name"),
    driveType: text("drive_type"),
    deltaLink: text("delta_link"),
    inScope: boolean("in_scope").notNull().default(false),
    scopeSetBy: text("scope_set_by"),
    scopeSetAt: timestamp("scope_set_at", { withTimezone: true }),
    lastFullAt: timestamp("last_full_at", { withTimezone: true }),
    lastIncrementalAt: timestamp("last_incremental_at", { withTimezone: true }),
    lastStatus: text("last_status"),
    lastError: text("last_error"),
  },
  (t) => [
    uniqueIndex("sp_drives_tenant_drive_unique").on(t.microsoftTenantId, t.driveId),
    index("sp_drives_site_idx").on(t.siteRef),
    index("sp_drives_tenant_scope_idx").on(t.microsoftTenantId, t.inScope),
  ],
);

export type SpDrive = typeof spDrivesTable.$inferSelect;
export type InsertSpDrive = typeof spDrivesTable.$inferInsert;

// Volume alto em tenants grandes (centenas de milhares de itens por
// biblioteca) — índices pensados pros filtros mais comuns do explorador e
// das políticas (idade, compartilhado, hash, extensão), não pra tudo.
export const spItemsTable = pgTable(
  "sp_items",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    microsoftTenantId: uuid("microsoft_tenant_id")
      .notNull()
      .references(() => microsoftTenantsTable.id, { onDelete: "cascade" }),
    driveRef: uuid("drive_ref")
      .notNull()
      .references(() => spDrivesTable.id, { onDelete: "cascade" }),
    itemId: text("item_id").notNull(),
    name: text("name").notNull(),
    path: text("path"),
    isFolder: boolean("is_folder").notNull().default(false),
    size: bigint("size", { mode: "number" }).notNull().default(0),
    extension: text("extension"),
    createdAt: timestamp("created_at", { withTimezone: true }),
    createdBy: text("created_by"),
    modifiedAt: timestamp("modified_at", { withTimezone: true }),
    modifiedBy: text("modified_by"),
    quickXorHash: text("quick_xor_hash"),
    isShared: boolean("is_shared").notNull().default(false),
    lastAccessedAt: timestamp("last_accessed_at", { withTimezone: true }),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("sp_items_drive_item_unique").on(t.driveRef, t.itemId),
    index("sp_items_tenant_drive_idx").on(t.microsoftTenantId, t.driveRef),
    index("sp_items_tenant_modified_idx").on(t.microsoftTenantId, t.modifiedAt),
    index("sp_items_tenant_hash_idx").on(t.microsoftTenantId, t.quickXorHash),
    index("sp_items_tenant_shared_idx").on(t.microsoftTenantId, t.isShared),
    index("sp_items_tenant_extension_idx").on(t.microsoftTenantId, t.extension),
  ],
);

export type SpItem = typeof spItemsTable.$inferSelect;
export type InsertSpItem = typeof spItemsTable.$inferInsert;

export const spShareScopeEnum = pgEnum("sp_share_scope", ["anonymous", "organization", "users"]);
export const spShareLinkTypeEnum = pgEnum("sp_share_link_type", ["view", "edit", "blocksDownload"]);

export const spSharesTable = pgTable(
  "sp_shares",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    microsoftTenantId: uuid("microsoft_tenant_id")
      .notNull()
      .references(() => microsoftTenantsTable.id, { onDelete: "cascade" }),
    itemRef: uuid("item_ref")
      .notNull()
      .references(() => spItemsTable.id, { onDelete: "cascade" }),
    permissionId: text("permission_id").notNull(),
    kind: text("kind").notNull(), // "link" | "direct"
    scope: spShareScopeEnum("scope"),
    linkType: spShareLinkTypeEnum("link_type"),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    hasPassword: boolean("has_password").notNull().default(false),
    grantee: text("grantee"),
    granteeType: text("grantee_type"),
    isExternal: boolean("is_external").notNull().default(false),
    roles: jsonb("roles").$type<string[]>().default([]),
    createdAt: timestamp("created_at", { withTimezone: true }),
    removedAt: timestamp("removed_at", { withTimezone: true }),
  },
  (t) => [
    uniqueIndex("sp_shares_item_permission_unique").on(t.itemRef, t.permissionId),
    index("sp_shares_tenant_scope_idx").on(t.microsoftTenantId, t.scope),
    index("sp_shares_tenant_external_idx").on(t.microsoftTenantId, t.isExternal),
  ],
);

export type SpShare = typeof spSharesTable.$inferSelect;
export type InsertSpShare = typeof spSharesTable.$inferInsert;

// Histórico diário do relatório de uso de espaço (Reports API) por site —
// alimenta G11 (sites perto da cota) e a visão de armazenamento sem precisar
// reconsultar a Microsoft toda vez.
export const spSiteUsageTable = pgTable(
  "sp_site_usage",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    microsoftTenantId: uuid("microsoft_tenant_id")
      .notNull()
      .references(() => microsoftTenantsTable.id, { onDelete: "cascade" }),
    siteRef: uuid("site_ref")
      .notNull()
      .references(() => spSitesTable.id, { onDelete: "cascade" }),
    reportDate: text("report_date").notNull(), // YYYY-MM-DD, como vem no CSV da Microsoft
    storageUsedBytes: bigint("storage_used_bytes", { mode: "number" }).notNull().default(0),
    storageAllocatedBytes: bigint("storage_allocated_bytes", { mode: "number" }).notNull().default(0),
    fileCount: integer("file_count").notNull().default(0),
    activeFileCount: integer("active_file_count").notNull().default(0),
    lastActivityAt: timestamp("last_activity_at", { withTimezone: true }),
  },
  (t) => [uniqueIndex("sp_site_usage_unique").on(t.siteRef, t.reportDate)],
);

export type SpSiteUsage = typeof spSiteUsageTable.$inferSelect;
export type InsertSpSiteUsage = typeof spSiteUsageTable.$inferInsert;

export const spSyncRunKindEnum = pgEnum("sp_sync_run_kind", ["full", "incremental"]);
export const spSyncRunStatusEnum = pgEnum("sp_sync_run_status", ["running", "completed", "failed"]);

export const spSyncRunsTable = pgTable(
  "sp_sync_runs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    microsoftTenantId: uuid("microsoft_tenant_id")
      .notNull()
      .references(() => microsoftTenantsTable.id, { onDelete: "cascade" }),
    driveRef: uuid("drive_ref").references(() => spDrivesTable.id, { onDelete: "cascade" }),
    kind: spSyncRunKindEnum("kind").notNull(),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    itemsChanged: integer("items_changed").notNull().default(0),
    errors: integer("errors").notNull().default(0),
    status: spSyncRunStatusEnum("status").notNull().default("running"),
    errorMessage: text("error_message"),
  },
  (t) => [index("sp_sync_runs_tenant_idx").on(t.microsoftTenantId, t.startedAt)],
);

export type SpSyncRun = typeof spSyncRunsTable.$inferSelect;
export type InsertSpSyncRun = typeof spSyncRunsTable.$inferInsert;

// Motor de políticas genérico — Fase 2 (WNR-Audit-Governanca-SharePoint,
// seção 3). Não é específico de SharePoint: domain diferencia onde a política
// atua (ex.: "governanca_sharepoint", "postura"), code referencia o catálogo
// do documento (G1, G7, ...). Toda política nova nasce em modo
// "somente_relatorio" (ver 3.2) — mudar pra simulação/aplicação é uma decisão
// humana explícita, feita depois, nunca automática.
export const policyModeEnum = pgEnum("policy_mode", ["somente_relatorio", "simulacao", "aplicar"]);

export const policiesTable = pgTable(
  "policies",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    microsoftTenantId: uuid("microsoft_tenant_id")
      .notNull()
      .references(() => microsoftTenantsTable.id, { onDelete: "cascade" }),
    domain: text("domain").notNull(),
    code: text("code").notNull(),
    name: text("name").notNull(),
    description: text("description"),
    config: jsonb("config").$type<Record<string, unknown>>().default({}),
    mode: policyModeEnum("mode").notNull().default("somente_relatorio"),
    enabled: boolean("enabled").notNull().default(true),
    createdBy: text("created_by"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("policies_tenant_domain_idx").on(t.microsoftTenantId, t.domain),
    index("policies_tenant_code_idx").on(t.microsoftTenantId, t.code),
  ],
);
export type Policy = typeof policiesTable.$inferSelect;
export type InsertPolicy = typeof policiesTable.$inferInsert;

export const policyRunStatusEnum = pgEnum("policy_run_status", ["running", "completed", "failed"]);

export const policyRunsTable = pgTable(
  "policy_runs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    policyId: uuid("policy_id")
      .notNull()
      .references(() => policiesTable.id, { onDelete: "cascade" }),
    microsoftTenantId: uuid("microsoft_tenant_id")
      .notNull()
      .references(() => microsoftTenantsTable.id, { onDelete: "cascade" }),
    mode: policyModeEnum("mode").notNull(),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    status: policyRunStatusEnum("status").notNull().default("running"),
    matchedCount: integer("matched_count").notNull().default(0),
    summary: jsonb("summary").$type<Record<string, unknown>>().default({}),
    errorMessage: text("error_message"),
  },
  (t) => [index("policy_runs_policy_idx").on(t.policyId, t.startedAt)],
);
export type PolicyRun = typeof policyRunsTable.$inferSelect;
export type InsertPolicyRun = typeof policyRunsTable.$inferInsert;

// Plano de ação — proposta gerada por uma execução de política. Mesmo em modo
// "aplicar", nada executa sem passar por approved (ver Fase 3: aprovação via
// Helpdesk). "somente_relatorio" nunca gera action_plan — a execução em si JÁ
// É o relatório (ver runPolicy em policyEngine.ts).
export const actionPlanStatusEnum = pgEnum("action_plan_status", [
  "draft",
  "pending_approval",
  "approved",
  "rejected",
  "executing",
  "completed",
  "failed",
  "cancelled",
]);

export const actionPlansTable = pgTable(
  "action_plans",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    policyRunId: uuid("policy_run_id")
      .notNull()
      .references(() => policyRunsTable.id, { onDelete: "cascade" }),
    microsoftTenantId: uuid("microsoft_tenant_id")
      .notNull()
      .references(() => microsoftTenantsTable.id, { onDelete: "cascade" }),
    domain: text("domain").notNull(),
    status: actionPlanStatusEnum("status").notNull().default("draft"),
    requiresApproval: boolean("requires_approval").notNull().default(true),
    justification: text("justification"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    submittedAt: timestamp("submitted_at", { withTimezone: true }),
    approvedBy: text("approved_by"),
    approvedAt: timestamp("approved_at", { withTimezone: true }),
    rejectedBy: text("rejected_by"),
    rejectedAt: timestamp("rejected_at", { withTimezone: true }),
    executedAt: timestamp("executed_at", { withTimezone: true }),
  },
  (t) => [index("action_plans_tenant_status_idx").on(t.microsoftTenantId, t.status)],
);
export type ActionPlan = typeof actionPlansTable.$inferSelect;
export type InsertActionPlan = typeof actionPlansTable.$inferInsert;

export const actionPlanItemStatusEnum = pgEnum("action_plan_item_status", ["pending", "applied", "failed", "skipped"]);

export const actionPlanItemsTable = pgTable(
  "action_plan_items",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    actionPlanId: uuid("action_plan_id")
      .notNull()
      .references(() => actionPlansTable.id, { onDelete: "cascade" }),
    targetType: text("target_type").notNull(),
    targetRef: text("target_ref").notNull(),
    description: text("description").notNull(),
    simulatedEffect: jsonb("simulated_effect").$type<Record<string, unknown>>().default({}),
    status: actionPlanItemStatusEnum("status").notNull().default("pending"),
    appliedAt: timestamp("applied_at", { withTimezone: true }),
    errorMessage: text("error_message"),
  },
  (t) => [index("action_plan_items_plan_idx").on(t.actionPlanId)],
);
export type ActionPlanItem = typeof actionPlanItemsTable.$inferSelect;
export type InsertActionPlanItem = typeof actionPlanItemsTable.$inferInsert;
