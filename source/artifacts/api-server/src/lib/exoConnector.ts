import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { getInitialDomain } from "./graphClient";
import { logger } from "./logger";

const execFileAsync = promisify(execFile);
// Mesmo padrão do pnpAutomation: o script fica em scripts/ e o build.mjs copia
// pra dist/scripts/. Em runtime __dirname = dist, então "../scripts" resolve
// para o scripts/ ao lado do dist (onde o fonte também sobe no deploy).
const SCRIPT_EXO = path.join(__dirname, "../scripts/exo-policy.ps1");
const SCRIPT_IPPS = path.join(__dirname, "../scripts/ipps-policy.ps1");
// Simulação de phishing: entrega avançada e rastreio de mensagens (lib/phishingDelivery.ts)
const SCRIPT_PHISHSIM = path.join(__dirname, "../scripts/exo-phishsim.ps1");

// Retenção e alertas vivem no Purview (Security & Compliance PowerShell —
// Connect-IPPSSession), não no Exchange Online. Mesma app/cert, endpoint diferente.
const IPPS_ACTIONS = new Set<string>([
  "list-retention", "toggle-retention", "delete-retention",
  "list-alert", "toggle-alert",
  "holds-list", "holds-exclude-site", "toggle-casehold",
]);

// Conector Exchange Online (Fase 2): gerencia políticas que NÃO existem no Graph
// (anti-spam/EOP) via Exchange Online PowerShell app-only (certificado). É Node →
// pwsh → EXO → JSON. Exige, por tenant, o admin consent do app "WNR Audit - Exchange"
// + o papel de diretório "Administrador do Exchange" atribuído a ele.
export function exoConnectorConfigured(): boolean {
  return Boolean(process.env.EXO_APP_ID && process.env.EXO_CERT_PATH && process.env.EXO_CERT_PASSWORD);
}

// needsSetup = o servidor está configurado, mas ESTE tenant ainda não deu consent
// ou não atribuiu o papel de Exchange ao app (erro recuperável pelo cliente).
export class ExoConnectorError extends Error {
  constructor(message: string, public readonly needsSetup = false) {
    super(message);
    this.name = "ExoConnectorError";
  }
}

export type ExoVertical = "antispam" | "antiphish" | "mailflow" | "retention" | "alert";
export type ExoAction =
  | `list-${ExoVertical}` | `toggle-${ExoVertical}` | `create-${ExoVertical}` | `delete-${ExoVertical}`
  | "inventory-exo" | "inventory-ipps"
  // Retenção e holds (Purview) e Litigation Hold (Exchange)
  | "holds-list" | "holds-exclude-site" | "toggle-casehold" | "list-litigation"
  // Simulação de phishing (exo-phishsim.ps1)
  | "phishsim-status" | "phishsim-setup" | "phishsim-trace";

interface ExoRunOpts {
  action: ExoAction;
  microsoftTenantId: string;
  name?: string;
  enable?: boolean;
  /** parâmetros extras do script (ex.: Tipo, Url, Modo, Desfazer) — viram -Chave valor */
  extra?: Record<string, string>;
}

// Mensagens do EXO/IPPS que significam "falta configurar este tenant" e não um bug nosso.
const SETUP_SIGNATURES = [
  /isn't supported in this scenario/i, // papel de diretório (Exchange) ausente
  /COMPLIANCE_ROLE_MISSING/i, // papel de conformidade (Purview) ausente
  /is not recognized as a name of a cmdlet/i, // Purview sem papel: cmdlets não carregam
  /service principal/i, // app não consentido (sem SP no tenant)
  /AADSTS7000229/i,
  /AADSTS650051/i,
  /was not found in the directory/i,
  /admin.?consent/i,
];

export async function runExo<T = unknown>(opts: ExoRunOpts): Promise<T> {
  if (!exoConnectorConfigured()) {
    throw new ExoConnectorError("Conector Exchange não configurado neste servidor.", true);
  }
  const organization = await getInitialDomain(opts.microsoftTenantId);
  const isIpps = IPPS_ACTIONS.has(opts.action) || opts.action === "inventory-ipps";
  const script = opts.action.startsWith("phishsim-") ? SCRIPT_PHISHSIM : isIpps ? SCRIPT_IPPS : SCRIPT_EXO;
  // As duas ações de inventário viram o mesmo -Action "inventory" no respectivo script.
  const psAction = opts.action === "inventory-exo" || opts.action === "inventory-ipps" ? "inventory" : opts.action;

  const args = [
    "-NoProfile",
    "-NonInteractive",
    "-File",
    script,
    "-Action",
    psAction,
    "-AppId",
    process.env.EXO_APP_ID!,
    "-CertPath",
    process.env.EXO_CERT_PATH!,
    "-CertPassword",
    process.env.EXO_CERT_PASSWORD!,
    "-Organization",
    organization,
  ];
  if (opts.name) args.push("-Name", opts.name);
  if (opts.enable !== undefined) args.push("-Enable", opts.enable ? "true" : "false");
  for (const [k, v] of Object.entries(opts.extra ?? {})) {
    if (!/^[A-Za-z]+$/.test(k)) throw new ExoConnectorError(`Parâmetro inválido: ${k}`);
    args.push(`-${k}`, v);
  }

  try {
    const { stdout } = await execFileAsync("pwsh", args, { timeout: 120_000 });
    // O host do PowerShell pode intercalar avisos com o stdout real — por isso
    // o script prefixa o resultado com um marcador único em vez de confiar na posição.
    const marker = "WNR_RESULT:";
    const line = stdout.split("\n").map((l) => l.trim()).find((l) => l.startsWith(marker));
    return (line ? JSON.parse(line.slice(marker.length)) : null) as T;
  } catch (err) {
    const execErr = err as { stdout?: string; stderr?: string; message?: string };
    const output = `${execErr.stdout ?? ""}${execErr.stderr ?? ""}`;
    const match = output.match(/EXO_ERROR: (.+)/);
    const needsSetup = SETUP_SIGNATURES.some((re) => re.test(output));
    // Remove o marcador técnico interno antes de mostrar ao usuário.
    const message = (match?.[1]?.trim() ?? execErr.message ?? "Falha ao executar o conector Exchange")
      .replace(/^COMPLIANCE_ROLE_MISSING\s*/, "")
      .replace(/^PRESERVATION_LOCK\s*/, "");
    if (!needsSetup) logger.error({ action: opts.action, output: output.slice(0, 800) }, "Conector Exchange falhou");
    throw new ExoConnectorError(message, needsSetup);
  }
}
