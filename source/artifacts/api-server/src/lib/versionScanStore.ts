import crypto from "node:crypto";

export interface SiteScanResult {
  siteId: string;
  displayName: string;
  siteUrl: string | null;
  status: "pending" | "running" | "done" | "error" | "skipped" | "forbidden";
  totalBytes: number | null;
  rowCount: number | null;
  error: string | null;
}

export interface VersionScan {
  tenantId: string;
  startedAt: number;
  finishedAt: number | null;
  sites: SiteScanResult[];
}

// Varredura de histórico de versões em todos os sites do tenant — roda em
// segundo plano (pode levar bastante tempo com muitos sites), por isso o
// progresso fica em memória e o front consulta por polling, igual às outras
// operações assíncronas desse módulo. Não persiste em DB — é uma consulta
// pontual, não um dado que precisa sobreviver a um restart do servidor.
const scans = new Map<string, VersionScan>();
const SCAN_TTL_MS = 12 * 60 * 60 * 1000;

export function createScan(tenantId: string, sites: Array<{ siteId: string; displayName: string; siteUrl: string | null }>): string {
  const scanId = crypto.randomUUID();
  scans.set(scanId, {
    tenantId,
    startedAt: Date.now(),
    finishedAt: null,
    sites: sites.map((s) => ({ ...s, status: "pending", totalBytes: null, rowCount: null, error: null })),
  });
  setTimeout(() => scans.delete(scanId), SCAN_TTL_MS).unref();
  return scanId;
}

export function getScan(scanId: string, tenantId: string): VersionScan | null {
  const scan = scans.get(scanId);
  if (!scan || scan.tenantId !== tenantId) return null;
  return scan;
}

export function updateSiteResult(scanId: string, siteId: string, patch: Partial<SiteScanResult>): void {
  const scan = scans.get(scanId);
  if (!scan) return;
  const site = scan.sites.find((s) => s.siteId === siteId);
  if (site) Object.assign(site, patch);
}

export function markScanFinished(scanId: string): void {
  const scan = scans.get(scanId);
  if (scan) scan.finishedAt = Date.now();
}
