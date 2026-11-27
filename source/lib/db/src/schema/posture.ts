import { pgTable, uuid, text, timestamp, jsonb, boolean, integer, uniqueIndex } from "drizzle-orm/pg-core";
import { microsoftTenantsTable } from "./tenants";

export interface PostureControl {
  key: string;
  title: string;
  status: "conforme" | "nao_conforme" | "nao_aplicavel" | "erro";
  current: string;
  expected: string;
  canRemediate: boolean;
}

// Snapshot simplificado por área (MFA, acesso_condicional, higiene...).
// Guarda o resultado já avaliado — reavaliação sobrescreve via upsert.
// Simplificação deliberada do modelo normalizado do documento original
// (posture_controls/control_results separados) pra entregar leitura real
// mais rápido; dá pra normalizar depois se o volume pedir.
export const postureSnapshotsTable = pgTable(
  "posture_snapshots",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    microsoftTenantId: uuid("microsoft_tenant_id")
      .notNull()
      .references(() => microsoftTenantsTable.id, { onDelete: "cascade" }),
    area: text("area").notNull(), // "mfa" | "acesso_condicional" | "higiene"
    score: integer("score").notNull(), // 0-100
    controls: jsonb("controls").$type<PostureControl[]>().notNull().default([]),
    evaluatedAt: timestamp("evaluated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("posture_snapshots_unique").on(t.microsoftTenantId, t.area)],
);

export type PostureSnapshot = typeof postureSnapshotsTable.$inferSelect;

// Capacidades/licenças detectadas por tenant (P1, P2, Intune...) — usado pra
// decidir o que avaliar/mostrar como "não aplicável" em vez de dar erro.
export const tenantCapabilitiesTable = pgTable("tenant_capabilities", {
  microsoftTenantId: uuid("microsoft_tenant_id")
    .primaryKey()
    .references(() => microsoftTenantsTable.id, { onDelete: "cascade" }),
  hasP1: boolean("has_p1").notNull().default(false),
  hasP2: boolean("has_p2").notNull().default(false),
  hasIntune: boolean("has_intune").notNull().default(false),
  checkedAt: timestamp("checked_at", { withTimezone: true }).notNull().defaultNow(),
});

export type TenantCapability = typeof tenantCapabilitiesTable.$inferSelect;
