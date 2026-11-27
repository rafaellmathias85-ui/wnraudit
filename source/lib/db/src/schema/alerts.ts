import {
  pgTable,
  uuid,
  text,
  timestamp,
  jsonb,
  boolean,
  integer,
  pgEnum,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { customersTable } from "./customers";
import { microsoftTenantsTable } from "./tenants";

export const alertSeverityEnum = pgEnum("alert_severity", [
  "low",
  "medium",
  "high",
  "critical",
]);

export const alertStatusEnum = pgEnum("alert_status", [
  "new",
  "monitoring",
  "confirmed",
  "false_positive",
]);

// Catálogo de políticas de alerta (A1, A2, A5...). Uma linha por política
// disponível no sistema — não varia por tenant. Config por tenant fica em
// tenantAlertSettingsTable.
export const alertPoliciesTable = pgTable("alert_policies", {
  id: uuid("id").primaryKey().defaultRandom(),
  code: text("code").notNull().unique(), // "A1", "A5", "A27"...
  title: text("title").notNull(),
  description: text("description").notNull(),
  category: text("category").notNull(), // identidade | email_bec | dados | apps
  defaultSeverity: alertSeverityEnum("default_severity").notNull().default("medium"),
  source: text("source").notNull(), // "signins" | "directory_audits" | "message_trace" | ...
  configurable: boolean("configurable").notNull().default(false),
  defaultParams: jsonb("default_params").$type<Record<string, unknown>>().default({}),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export type AlertPolicy = typeof alertPoliciesTable.$inferSelect;

// Configuração de uma política para um tenant específico: ativa/inativa,
// parâmetros (limite, janela, domínios...), severidade customizada.
export const tenantAlertSettingsTable = pgTable(
  "tenant_alert_settings",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    microsoftTenantId: uuid("microsoft_tenant_id")
      .notNull()
      .references(() => microsoftTenantsTable.id, { onDelete: "cascade" }),
    alertPolicyId: uuid("alert_policy_id")
      .notNull()
      .references(() => alertPoliciesTable.id, { onDelete: "cascade" }),
    enabled: boolean("enabled").notNull().default(true),
    severity: alertSeverityEnum("severity"),
    params: jsonb("params").$type<Record<string, unknown>>().default({}),
    excludedUsers: jsonb("excluded_users").$type<string[]>().default([]),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("tenant_alert_settings_unique").on(t.microsoftTenantId, t.alertPolicyId)],
);

export type TenantAlertSetting = typeof tenantAlertSettingsTable.$inferSelect;

// Alertas gerados pelo motor de regras.
export const alertsTable = pgTable(
  "alerts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customersTable.id, { onDelete: "cascade" }),
    microsoftTenantId: uuid("microsoft_tenant_id")
      .notNull()
      .references(() => microsoftTenantsTable.id, { onDelete: "cascade" }),
    policyCode: text("policy_code").notNull(),
    severity: alertSeverityEnum("severity").notNull(),
    status: alertStatusEnum("status").notNull().default("new"),
    title: text("title").notNull(),
    summary: text("summary").notNull(),
    targetUser: text("target_user"),
    evidence: jsonb("evidence").$type<Record<string, unknown>>().notNull().default({}),
    dedupKey: text("dedup_key").notNull(),
    occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull(),
    validationNote: text("validation_note"),
    validatedAt: timestamp("validated_at", { withTimezone: true }),
    helpdeskTicketId: text("helpdesk_ticket_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("alerts_dedup_key_unique").on(t.dedupKey)],
);

export type Alert = typeof alertsTable.$inferSelect;
export type InsertAlert = typeof alertsTable.$inferInsert;

// Cursor de sincronização por tenant+fonte, pra paginação incremental dos
// coletores (ex.: "até qual sign-in já processamos").
export const syncCursorsTable = pgTable(
  "sync_cursors",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    microsoftTenantId: uuid("microsoft_tenant_id")
      .notNull()
      .references(() => microsoftTenantsTable.id, { onDelete: "cascade" }),
    source: text("source").notNull(), // "signins" | "directory_audits"
    cursor: text("cursor"), // ISO timestamp do último evento processado
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("sync_cursors_unique").on(t.microsoftTenantId, t.source)],
);

export type SyncCursor = typeof syncCursorsTable.$inferSelect;

// Lock simples por job, pra evitar execução concorrente do mesmo job caso o
// agendador dispare duas vezes (restart do processo, etc.) — single-instance,
// sem fila distribuída.
export const jobLocksTable = pgTable("job_locks", {
  jobName: text("job_name").primaryKey(),
  lockedUntil: timestamp("locked_until", { withTimezone: true }).notNull(),
  runCount: integer("run_count").notNull().default(0),
  lastError: text("last_error"),
});

export type JobLock = typeof jobLocksTable.$inferSelect;
