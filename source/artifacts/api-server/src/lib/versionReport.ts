import { getSiteDefaultDriveWebUrl, readAndDeleteSiteFile } from "./graphClient";
import { runPnpAction, PnpAutomationError } from "./pnpAutomation";

// Parser de CSV tolerante a aspas e BOM — igual ao usado no relatório de uso
// de sites, só que aqui o arquivo pode ter centenas de milhares de linhas
// (uma por versão de arquivo), então mantemos simples e rápido.
function parseCsv(rawText: string): string[][] {
  const text = rawText.charCodeAt(0) === 0xfeff ? rawText.slice(1) : rawText;
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; } else { inQuotes = false; }
      } else {
        field += c;
      }
    } else if (c === '"') {
      inQuotes = true;
    } else if (c === ",") {
      row.push(field); field = "";
    } else if (c === "\r") {
      // ignora
    } else if (c === "\n") {
      row.push(field); field = "";
      rows.push(row); row = [];
    } else {
      field += c;
    }
  }
  if (field.length > 0 || row.length > 0) { row.push(field); rows.push(row); }
  return rows.filter((r) => !(r.length === 1 && r[0] === ""));
}

export interface VersionReportResult {
  totalBytes: number;
  rowCount: number;
}

const POLL_INTERVAL_MS = 8_000;

// Gera o relatório de uso de histórico de versões de UM site, espera
// terminar e soma a coluna "Size" (uma linha por versão de arquivo). Apaga o
// CSV temporário da biblioteca do cliente ao final. `maxWaitMs` limita quanto
// tempo esperamos por esse site antes de desistir (sites muito grandes podem
// levar vários minutos) — quem chama decide o que fazer com esse limite.
export async function runVersionReportForSite(opts: {
  microsoftTenantId: string;
  siteId: string;
  siteUrl: string;
  accessToken: string;
  maxWaitMs?: number;
}): Promise<VersionReportResult> {
  const driveWebUrl = await getSiteDefaultDriveWebUrl(opts.microsoftTenantId, opts.siteId);
  const fileName = `wnr-version-report-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.csv`;
  const reportUrl = `${driveWebUrl}/${fileName}`;

  await runPnpAction({ siteUrl: opts.siteUrl, accessToken: opts.accessToken, action: "report", reportUrl });

  const deadline = Date.now() + (opts.maxWaitMs ?? 25 * 60 * 1000);
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
    const status = await runPnpAction<Record<string, unknown>>({ siteUrl: opts.siteUrl, accessToken: opts.accessToken, action: "report-status", reportUrl });
    const statusValue = String(status?.Status ?? status?.status ?? "").toLowerCase();
    const inProgress = ["in_progress", "inprogress", "queued", "new", "running", "notstarted", ""].includes(statusValue);
    if (!inProgress) {
      const rawCsv = await readAndDeleteSiteFile(opts.microsoftTenantId, opts.siteId, fileName, true);
      if (!rawCsv) return { totalBytes: 0, rowCount: 0 };
      const rows = parseCsv(rawCsv);
      if (rows.length <= 1) return { totalBytes: 0, rowCount: 0 };
      const sizeIdx = rows[0].indexOf("Size");
      if (sizeIdx === -1) return { totalBytes: 0, rowCount: rows.length - 1 };
      let totalBytes = 0;
      for (const r of rows.slice(1)) {
        const n = Number(r[sizeIdx]);
        if (Number.isFinite(n)) totalBytes += n;
      }
      return { totalBytes, rowCount: rows.length - 1 };
    }
  }

  // Timeout — tenta ler o que já foi escrito até agora (parcial) sem apagar,
  // pra pelo menos dar uma estimativa, e segue em frente.
  const partialCsv = await readAndDeleteSiteFile(opts.microsoftTenantId, opts.siteId, fileName, false).catch(() => null);
  if (!partialCsv) throw new PnpAutomationError(`Relatório de versões não terminou a tempo para ${opts.siteUrl}`);
  const rows = parseCsv(partialCsv);
  const sizeIdx = rows[0]?.indexOf("Size") ?? -1;
  let totalBytes = 0;
  if (sizeIdx !== -1) {
    for (const r of rows.slice(1)) {
      const n = Number(r[sizeIdx]);
      if (Number.isFinite(n)) totalBytes += n;
    }
  }
  throw new PnpAutomationError(`Tempo esgotado (resultado parcial: ${(totalBytes / 1024 ** 3).toFixed(2)} GB em ${Math.max(rows.length - 1, 0)} versões)`);
}
