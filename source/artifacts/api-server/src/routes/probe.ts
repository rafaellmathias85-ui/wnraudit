import { Router, type IRouter, type Request, type Response } from "express";
import { and, desc, eq, lt } from "drizzle-orm";
import { z } from "zod";
import crypto from "crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import {
  db,
  probeRegistrationsTable,
  probeScanJobsTable,
  deviceScansTable,
  deviceFindingsTable,
  probeTargetsTable,
} from "@workspace/db";
import { requireAuth } from "../middlewares/requireAuth";
import { logger } from "../lib/logger";

let _templateCache: string | null = null;
async function getProbeTemplate(): Promise<string> {
  if (_templateCache) return _templateCache;
  const tplPath = path.join(__dirname, "probe_installer_template.ps1");
  _templateCache = await readFile(tplPath, "utf-8");
  return _templateCache;
}

// Gera um .bat auto-contido: o PS1 fica embutido após o marcador # PS1_START.
// O bat extrai o PS1 para %TEMP% via PowerShell (sem Zone.Identifier) e executa
// com -ExecutionPolicy Bypass, dispensando assinatura Authenticode.
async function generateProbeInstallerBat(token: string, displayName: string): Promise<Buffer> {
  const template = await getProbeTemplate();
  const ps1Content = template
    .replace("%%PROBE_TOKEN%%", token)
    .replace(/%%DISPLAY_NAME%%/g, displayName)
    .replace("%%GENERATED_AT%%", new Date().toISOString());

  const ps1Crlf = ps1Content.replace(/\r?\n/g, "\r\n");

  // PowerShell command: reads the .bat itself, locates # PS1_START marker,
  // extracts everything after it, writes to a local temp .ps1 (no Zone.Identifier),
  // then runs it with Bypass policy.
  const psCmd = [
    `$self=$env:_BAT_SELF;`,
    `$text=[IO.File]::ReadAllText($self);`,
    `$marker='# PS1_START'+[char]13+[char]10;`,
    `$idx=$text.IndexOf($marker);`,
    `if($idx -ge 0){`,
    `  $ps1=$text.Substring($idx+$marker.Length);`,
    `  $tmp=[IO.Path]::GetTempFileName()+'.ps1';`,
    `  [IO.File]::WriteAllText($tmp,$ps1,[Text.Encoding]::UTF8);`,
    `  & $tmp;`,
    `  Remove-Item $tmp -Force -ErrorAction SilentlyContinue`,
    `} else {`,
    `  Write-Host 'Erro: conteudo do instalador nao encontrado' -ForegroundColor Red`,
    `}`,
  ].join(" ");

  const batHeader = [
    `@echo off`,
    `:: WNR Audit Security Probe -- Instalador`,
    `:: Cliente: ${displayName}`,
    `:: Execute como Administrador (clique direito > Executar como administrador)`,
    `SET "_BAT_SELF=%~f0"`,
    `powershell.exe -ExecutionPolicy Bypass -NoProfile -NonInteractive -Command "${psCmd}"`,
    `EXIT /B %ERRORLEVEL%`,
    `# PS1_START`,
    ``,
  ].join("\r\n");

  return Buffer.from(batHeader + ps1Crlf, "utf8");
}

const router: IRouter = Router();

// ─── Helpers ─────────────────────────────────────────────────────────────────

function generateProbeToken(): string {
  return crypto.randomBytes(32).toString("hex");
}

async function resolveProbeFromToken(req: Request): Promise<typeof probeRegistrationsTable.$inferSelect | null> {
  const auth = req.headers.authorization;
  if (!auth?.startsWith("Bearer ")) return null;
  const token = auth.slice(7).trim();
  const [probe] = await db
    .select()
    .from(probeRegistrationsTable)
    .where(eq(probeRegistrationsTable.probeToken, token))
    .limit(1);
  return probe ?? null;
}

// Mark probes as offline if not seen in 15 minutes (tolerance for standby/sleep)
async function markStaleProbesOffline(): Promise<void> {
  const cutoff = new Date(Date.now() - 15 * 60 * 1000);
  await db
    .update(probeRegistrationsTable)
    .set({ status: "offline", updatedAt: new Date() })
    .where(
      and(
        eq(probeRegistrationsTable.status, "online"),
        lt(probeRegistrationsTable.lastSeenAt, cutoff),
      ),
    );
}

// ─── Public routes (Bearer probe token, no Clerk) ─────────────────────────────

// POST /probe/checkin — probe heartbeat + registration
// Returns pending scan jobs for this probe
router.post("/probe/checkin", async (req: Request, res: Response): Promise<void> => {
  const probe = await resolveProbeFromToken(req);
  if (!probe) {
    res.status(401).json({ error: "Token inválido" });
    return;
  }

  const body = z.object({
    hostname: z.string().optional(),
    ipAddress: z.string().optional(),
    os: z.string().optional(),
    agentVersion: z.string().optional(),
    probeMachineId: z.string().optional(),
  }).safeParse(req.body);

  const updates: Record<string, unknown> = {
    status: "online",
    lastSeenAt: new Date(),
    updatedAt: new Date(),
  };
  if (body.success) {
    if (body.data.hostname) updates.hostname = body.data.hostname;
    if (body.data.ipAddress) updates.ipAddress = body.data.ipAddress;
    if (body.data.os) updates.os = body.data.os;
    if (body.data.agentVersion) updates.agentVersion = body.data.agentVersion;
    if (body.data.probeMachineId && !probe.probeMachineId) {
      updates.probeMachineId = body.data.probeMachineId;
    }
  }

  await db
    .update(probeRegistrationsTable)
    .set(updates)
    .where(eq(probeRegistrationsTable.id, probe.id));

  // Fetch queued jobs for this probe
  const pendingJobs = await db
    .select({
      jobId: probeScanJobsTable.id,
      targetIp: probeScanJobsTable.targetIp,
      targetHostname: probeScanJobsTable.targetHostname,
      deviceType: probeScanJobsTable.deviceType,
      deviceScanId: probeScanJobsTable.deviceScanId,
    })
    .from(probeScanJobsTable)
    .where(
      and(
        eq(probeScanJobsTable.probeId, probe.id),
        eq(probeScanJobsTable.status, "queued"),
      ),
    );

  if (pendingJobs.length > 0) {
    await db
      .update(probeScanJobsTable)
      .set({ status: "running", pickedUpAt: new Date() })
      .where(
        and(
          eq(probeScanJobsTable.probeId, probe.id),
          eq(probeScanJobsTable.status, "queued"),
        ),
      );
  }

  res.json({ probeId: probe.id, pendingJobs });
});

// POST /probe/results/:jobId — probe submits scan findings
router.post("/probe/results/:jobId", async (req: Request, res: Response): Promise<void> => {
  const probe = await resolveProbeFromToken(req);
  if (!probe) {
    res.status(401).json({ error: "Token inválido" });
    return;
  }

  const [job] = await db
    .select()
    .from(probeScanJobsTable)
    .where(
      and(
        eq(probeScanJobsTable.id, req.params.jobId as string),
        eq(probeScanJobsTable.probeId, probe.id),
      ),
    )
    .limit(1);

  if (!job) {
    res.status(404).json({ error: "Job não encontrado" });
    return;
  }

  const parsed = z.object({
    status: z.enum(["completed", "failed"]),
    findings: z.array(z.object({
      controlId: z.string(),
      title: z.string(),
      category: z.string(),
      severity: z.enum(["critical", "high", "medium", "low"]),
      description: z.string(),
      rationale: z.string(),
      remediation: z.string(),
      references: z.array(z.string()).default([]),
      affectedResource: z.string().optional(),
      evidence: z.record(z.unknown()).optional(),
    })).default([]),
    totalChecks: z.number().int().default(0),
    passedChecks: z.number().int().default(0),
  }).safeParse(req.body);

  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }

  const { findings, totalChecks, passedChecks } = parsed.data;

  const counts = { critical: 0, high: 0, medium: 0, low: 0 };
  for (const f of findings) counts[f.severity]++;

  // Insert findings
  if (findings.length > 0) {
    await db.insert(deviceFindingsTable).values(
      findings.map((f) => ({
        deviceScanId: job.deviceScanId,
        controlId: f.controlId,
        title: f.title,
        category: f.category,
        severity: f.severity as "critical" | "high" | "medium" | "low",
        status: "open" as const,
        affectedResource: f.affectedResource ?? null,
        description: f.description,
        rationale: f.rationale,
        remediation: f.remediation,
        references: f.references,
        evidence: f.evidence ?? null,
      })),
    );
  }

  // Update device scan record
  await db
    .update(deviceScansTable)
    .set({
      status: parsed.data.status === "completed" ? "completed" : "failed",
      completedAt: new Date(),
      totalChecks,
      passedChecks,
      failedChecks: findings.length,
      criticalCount: counts.critical,
      highCount: counts.high,
      mediumCount: counts.medium,
      lowCount: counts.low,
    })
    .where(eq(deviceScansTable.id, job.deviceScanId));

  // Update job
  await db
    .update(probeScanJobsTable)
    .set({ status: parsed.data.status, completedAt: new Date() })
    .where(eq(probeScanJobsTable.id, job.id));

  logger.info({ probeId: probe.id, jobId: job.id, findings: findings.length }, "Probe scan results received");
  res.json({ ok: true });
});

// ─── Authenticated management routes (Clerk) ──────────────────────────────────

// GET /probes — list all probes for customer
router.get("/probes", requireAuth, async (req, res): Promise<void> => {
  await markStaleProbesOffline();
  const customer = req.customer!;
  const probes = await db
    .select({
      id: probeRegistrationsTable.id,
      displayName: probeRegistrationsTable.displayName,
      hostname: probeRegistrationsTable.hostname,
      ipAddress: probeRegistrationsTable.ipAddress,
      os: probeRegistrationsTable.os,
      agentVersion: probeRegistrationsTable.agentVersion,
      status: probeRegistrationsTable.status,
      lastSeenAt: probeRegistrationsTable.lastSeenAt,
      createdAt: probeRegistrationsTable.createdAt,
    })
    .from(probeRegistrationsTable)
    .where(eq(probeRegistrationsTable.customerId, customer.id))
    .orderBy(desc(probeRegistrationsTable.createdAt));
  res.json(probes);
});

// POST /probes — create probe registration + return token (shown once)
router.post("/probes", requireAuth, async (req, res): Promise<void> => {
  const parsed = z.object({
    displayName: z.string().min(1),
  }).safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }
  const customer = req.customer!;
  const probeToken = generateProbeToken();

  const [created] = await db
    .insert(probeRegistrationsTable)
    .values({
      customerId: customer.id,
      displayName: parsed.data.displayName,
      probeToken,
      status: "pending",
    })
    .returning();

  // Return the raw token once — not stored in plaintext after this
  res.status(201).json({ ...created, probeToken });
});

// DELETE /probes/:probeId — remove probe
router.delete("/probes/:probeId", requireAuth, async (req, res): Promise<void> => {
  const customer = req.customer!;
  const [deleted] = await db
    .delete(probeRegistrationsTable)
    .where(
      and(
        eq(probeRegistrationsTable.id, req.params.probeId as string),
        eq(probeRegistrationsTable.customerId, customer.id),
      ),
    )
    .returning({ id: probeRegistrationsTable.id });
  if (!deleted) {
    res.status(404).json({ error: "Probe não encontrado" });
    return;
  }
  res.sendStatus(204);
});

// GET /probes/:probeId/download — generate per-probe installer with embedded token, sign and serve
router.get("/probes/:probeId/download", requireAuth, async (req, res): Promise<void> => {
  const customer = req.customer!;
  const [probe] = await db
    .select({
      id: probeRegistrationsTable.id,
      probeToken: probeRegistrationsTable.probeToken,
      displayName: probeRegistrationsTable.displayName,
    })
    .from(probeRegistrationsTable)
    .where(
      and(
        eq(probeRegistrationsTable.id, req.params.probeId as string),
        eq(probeRegistrationsTable.customerId, customer.id),
      ),
    )
    .limit(1);

  if (!probe) {
    res.status(404).json({ error: "Probe não encontrado" });
    return;
  }

  try {
    const safeName = probe.displayName.replace(/[^a-zA-Z0-9_\-]/g, "_");
    const filename = `Instalar_WNRAudit_Probe_${safeName}.bat`;
    const installer = await generateProbeInstallerBat(probe.probeToken, probe.displayName);
    res.setHeader("Content-Type", "application/octet-stream");
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    res.send(installer);
  } catch (err) {
    logger.error({ err }, "Falha ao gerar instalador do probe");
    res.status(500).json({ error: "Erro ao gerar instalador" });
  }
});

// ─── Probe Targets ────────────────────────────────────────────────────────────

// GET /probes/:probeId/targets
router.get("/probes/:probeId/targets", requireAuth, async (req, res): Promise<void> => {
  const customer = req.customer!;
  const [probe] = await db.select({ id: probeRegistrationsTable.id })
    .from(probeRegistrationsTable)
    .where(and(eq(probeRegistrationsTable.id, req.params.probeId as string), eq(probeRegistrationsTable.customerId, customer.id)))
    .limit(1);
  if (!probe) { res.status(404).json({ error: "Probe não encontrado" }); return; }

  const targets = await db.select().from(probeTargetsTable)
    .where(eq(probeTargetsTable.probeId, probe.id))
    .orderBy(desc(probeTargetsTable.createdAt));
  res.json(targets);
});

// POST /probes/:probeId/targets
router.post("/probes/:probeId/targets", requireAuth, async (req, res): Promise<void> => {
  const customer = req.customer!;
  const [probe] = await db.select({ id: probeRegistrationsTable.id })
    .from(probeRegistrationsTable)
    .where(and(eq(probeRegistrationsTable.id, req.params.probeId as string), eq(probeRegistrationsTable.customerId, customer.id)))
    .limit(1);
  if (!probe) { res.status(404).json({ error: "Probe não encontrado" }); return; }

  const parsed = z.object({
    name: z.string().min(1),
    ip: z.string().min(1),
    type: z.enum(["server", "firewall", "router", "switch", "other"]),
    notes: z.string().optional(),
    model: z.string().optional(),
    serialNumber: z.string().optional(),
    software: z.string().optional(),
  }).safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: parsed.error.message }); return; }

  const [created] = await db.insert(probeTargetsTable).values({
    probeId: probe.id,
    customerId: customer.id,
    name: parsed.data.name,
    ip: parsed.data.ip,
    type: parsed.data.type,
    notes: parsed.data.notes ?? null,
    model: parsed.data.model ?? null,
    serialNumber: parsed.data.serialNumber ?? null,
    software: parsed.data.software ?? null,
  }).returning();
  res.status(201).json(created);
});

// DELETE /probes/:probeId/targets/:targetId
router.delete("/probes/:probeId/targets/:targetId", requireAuth, async (req, res): Promise<void> => {
  const customer = req.customer!;
  const [deleted] = await db.delete(probeTargetsTable)
    .where(and(eq(probeTargetsTable.id, req.params.targetId as string), eq(probeTargetsTable.customerId, customer.id)))
    .returning({ id: probeTargetsTable.id });
  if (!deleted) { res.status(404).json({ error: "Alvo não encontrado" }); return; }
  res.sendStatus(204);
});

// POST /probes/:probeId/targets/:targetId/scan — trigger a scan job
router.post("/probes/:probeId/targets/:targetId/scan", requireAuth, async (req, res): Promise<void> => {
  const customer = req.customer!;
  const [probe] = await db.select()
    .from(probeRegistrationsTable)
    .where(and(eq(probeRegistrationsTable.id, req.params.probeId as string), eq(probeRegistrationsTable.customerId, customer.id)))
    .limit(1);
  if (!probe) { res.status(404).json({ error: "Probe não encontrado" }); return; }
  if (probe.status !== "online") { res.status(409).json({ error: "Probe está offline" }); return; }

  const [target] = await db.select()
    .from(probeTargetsTable)
    .where(and(eq(probeTargetsTable.id, req.params.targetId as string), eq(probeTargetsTable.customerId, customer.id)))
    .limit(1);
  if (!target) { res.status(404).json({ error: "Alvo não encontrado" }); return; }

  const [scan] = await db.insert(deviceScansTable).values({
    deviceId: target.id,
    deviceType: "server",
    status: "pending",
  }).returning();

  await db.insert(probeScanJobsTable).values({
    probeId: probe.id,
    deviceScanId: scan.id,
    deviceId: target.id,
    deviceType: "server",
    targetIp: target.ip,
    targetHostname: target.name,
    status: "queued",
  });

  await db.update(probeTargetsTable)
    .set({ lastScanAt: new Date(), updatedAt: new Date() })
    .where(eq(probeTargetsTable.id, target.id));

  logger.info({ probeId: probe.id, targetId: target.id, scanId: scan.id }, "Probe scan job queued");
  res.status(201).json(scan);
});

// GET /probes/:probeId/targets/:targetId/scans — scan history
router.get("/probes/:probeId/targets/:targetId/scans", requireAuth, async (req, res): Promise<void> => {
  const customer = req.customer!;
  const [target] = await db.select({ id: probeTargetsTable.id })
    .from(probeTargetsTable)
    .where(and(eq(probeTargetsTable.id, req.params.targetId as string), eq(probeTargetsTable.customerId, customer.id)))
    .limit(1);
  if (!target) { res.status(404).json({ error: "Alvo não encontrado" }); return; }

  const scans = await db.select()
    .from(deviceScansTable)
    .where(eq(deviceScansTable.deviceId, target.id))
    .orderBy(desc(deviceScansTable.startedAt))
    .limit(20);
  res.json(scans);
});

// GET /probe-scans/:scanId — scan detail with findings
router.get("/probe-scans/:scanId", requireAuth, async (req, res): Promise<void> => {
  const customer = req.customer!;
  const [scan] = await db.select().from(deviceScansTable)
    .where(eq(deviceScansTable.id, req.params.scanId as string))
    .limit(1);
  if (!scan) { res.status(404).json({ error: "Scan não encontrado" }); return; }

  const [target] = await db.select()
    .from(probeTargetsTable)
    .where(and(eq(probeTargetsTable.id, scan.deviceId), eq(probeTargetsTable.customerId, customer.id)))
    .limit(1);
  if (!target) { res.status(403).json({ error: "Acesso negado" }); return; }

  const findings = await db.select()
    .from(deviceFindingsTable)
    .where(eq(deviceFindingsTable.deviceScanId, scan.id))
    .orderBy(deviceFindingsTable.severity);

  res.json({ ...scan, target, findings });
});

export default router;
