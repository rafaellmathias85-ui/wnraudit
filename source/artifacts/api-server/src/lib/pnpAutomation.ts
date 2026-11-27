import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const SCRIPT_PATH = path.join(__dirname, "../scripts/pnp-version-policy.ps1");

export function pnpAutomationConfigured(): boolean {
  return Boolean(
    process.env.WNR_MANAGEMENT_CLIENT_ID &&
    process.env.EXCHANGE_CERT_PATH &&
    process.env.EXCHANGE_CERT_PASSWORD,
  );
}

export type PnpAction = "get-policy" | "set-policy" | "delete" | "delete-status" | "report" | "report-status";

export interface PnpActionOpts {
  siteUrl: string;
  action: PnpAction;
  expireAfterDays?: number;
  majorVersions?: number;
  majorWithMinorVersions?: number;
  // Necessário só pra report/report-status — local (dentro da própria
  // biblioteca do site) onde o Graph grava o CSV do relatório.
  reportUrl?: string;
  // Autenticação app-only (certificado) — funciona pra get-policy e pro
  // go-forward de set-policy, mas é REJEITADA pelo Graph/SharePoint pra
  // delete/delete-status/report ("Cannot call this API with an app-only principal").
  microsoftTenantId?: string;
  // Autenticação delegada (login real de admin, renovável via refresh_token,
  // nunca persistido) — única forma de rodar delete/report de verdade.
  accessToken?: string;
}

export class PnpAutomationError extends Error {}

// Executa o script PnP.PowerShell via pwsh (processo filho) — não existe API
// HTTP pra essas configurações de versionamento do SharePoint, só PowerShell.
export async function runPnpAction<T = unknown>(opts: PnpActionOpts): Promise<T> {
  const args = ["-NoProfile", "-NonInteractive", "-File", SCRIPT_PATH, "-SiteUrl", opts.siteUrl, "-Action", opts.action];

  if (opts.accessToken) {
    args.push("-AccessToken", opts.accessToken);
  } else {
    if (!pnpAutomationConfigured()) {
      throw new PnpAutomationError("Automação de versionamento (PnP) não configurada neste servidor.");
    }
    args.push(
      "-ClientId", process.env.WNR_MANAGEMENT_CLIENT_ID!,
      "-CertPath", process.env.EXCHANGE_CERT_PATH!,
      "-CertPassword", process.env.EXCHANGE_CERT_PASSWORD!,
      "-TenantId", opts.microsoftTenantId!,
    );
  }
  if (opts.expireAfterDays !== undefined) args.push("-ExpireAfterDays", String(opts.expireAfterDays));
  if (opts.majorVersions !== undefined) args.push("-MajorVersions", String(opts.majorVersions));
  if (opts.majorWithMinorVersions !== undefined) args.push("-MajorWithMinorVersions", String(opts.majorWithMinorVersions));
  if (opts.reportUrl) args.push("-ReportUrl", opts.reportUrl);

  try {
    const { stdout } = await execFileAsync("pwsh", args, { timeout: 90_000 });
    // O host do PowerShell pode intercalar/reordenar avisos de cmdlets com o
    // stdout real (o warning às vezes aparece DEPOIS do nosso JSON) — por
    // isso o script prefixa o resultado com um marcador único, e procuramos
    // por ele em vez de assumir alguma posição fixa na saída.
    const marker = "WNR_RESULT:";
    const line = stdout.split("\n").map((l) => l.trim()).find((l) => l.startsWith(marker));
    return (line ? JSON.parse(line.slice(marker.length)) : null) as T;
  } catch (err) {
    const execErr = err as { stdout?: string; stderr?: string; message?: string };
    const output = `${execErr.stdout ?? ""}${execErr.stderr ?? ""}`;
    const match = output.match(/PNP_ERROR: (.+)/);
    throw new PnpAutomationError(match?.[1] ?? execErr.message ?? "Falha ao executar automação PnP");
  }
}
