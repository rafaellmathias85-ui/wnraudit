import { Router, type IRouter } from "express";
import { and, eq } from "drizzle-orm";
import { db, microsoftTenantsTable } from "@workspace/db";
import { requireAuth } from "../middlewares/requireAuth";
import { graphGetReportCsv, resolveSitesByIds, setDisplayConcealedNames, getSiteDefaultDriveWebUrl, readAndDeleteSiteFile, GraphApiError } from "../lib/graphClient";
import { runPnpAction, pnpAutomationConfigured, PnpAutomationError } from "../lib/pnpAutomation";
import { buildDelegatedCleanupAuthUrl } from "../lib/oauth";
import { getDelegatedToken, getDelegatedTokenForTenant } from "../lib/delegatedTokenStore";
import { runVersionReportForSite } from "../lib/versionReport";
import { createScan, getScan, updateSiteResult, markScanFinished } from "../lib/versionScanStore";
import { logger } from "../lib/logger";

const router: IRouter = Router();

async function resolveTenant(customerId: string, tenantId: string) {
  const [tenant] = await db
    .select()
    .from(microsoftTenantsTable)
    .where(and(eq(microsoftTenantsTable.id, tenantId), eq(microsoftTenantsTable.customerId, customerId)))
    .limit(1);
  return tenant;
}

// Parser de CSV tolerante a campos entre aspas (o relatório da Microsoft usa
// aspas em "Owner Display Name" quando o nome tem vírgula).
function parseCsv(rawText: string): string[][] {
  // O CSV da Microsoft vem com BOM (U+FEFF) no início — sem remover isso o
  // primeiro header ("Report Refresh Date") nunca bate no indexOf.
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

const VALID_PERIODS = new Set(["D7", "D30", "D90", "D180"]);

// GET /storage/overview?tenantId=&period=D7
// Armazenamento total por site, via relatório oficial getSharePointSiteUsageDetail
// da Microsoft (Reports.Read.All). O valor "usado" já soma arquivos + lixeira +
// histórico de versões — o Graph não expõe essas categorias separadamente,
// nem o total do pool de armazenamento do tenant (isso só existe no Admin Center).
router.get("/storage/overview", requireAuth, async (req, res): Promise<void> => {
  const customer = req.customer!;
  const tenantId = req.query.tenantId as string | undefined;
  const period = (req.query.period as string | undefined) ?? "D7";
  if (!tenantId) { res.status(400).json({ error: "tenantId é obrigatório" }); return; }
  if (!VALID_PERIODS.has(period)) { res.status(400).json({ error: "period deve ser D7, D30, D90 ou D180" }); return; }
  const tenant = await resolveTenant(customer.id, tenantId);
  if (!tenant) { res.status(404).json({ error: "Tenant não encontrado" }); return; }

  let csvText: string;
  try {
    csvText = await graphGetReportCsv(tenant.microsoftTenantId, `/reports/getSharePointSiteUsageDetail(period='${period}')`);
  } catch (err) {
    if (err instanceof GraphApiError && (err.status === 403 || err.status === 401)) {
      res.status(403).json({
        error: "Permissão Reports.Read.All não consentida neste tenant. Clique em \"Conectar com Microsoft\" de novo na tela do tenant pra renovar o consentimento.",
      });
      return;
    }
    logger.error({ tenantId, err }, "Falha ao obter relatório de uso do SharePoint");
    res.status(502).json({ error: "Falha ao consultar o relatório de armazenamento da Microsoft" });
    return;
  }

  const rows = parseCsv(csvText);
  if (rows.length <= 1) {
    res.json({ generatedAt: null, period, sites: [], totalUsedBytes: 0, totalAllocatedBytes: 0 });
    return;
  }

  const header = rows[0];
  const idx = (name: string) => header.indexOf(name);
  const iRefresh = idx("Report Refresh Date");
  const iSiteId = idx("Site Id");
  const iSiteUrl = idx("Site URL");
  const iOwner = idx("Owner Display Name");
  const iDeleted = idx("Is Deleted");
  const iLastActivity = idx("Last Activity Date");
  const iFileCount = idx("File Count");
  const iUsed = idx("Storage Used (Byte)");
  const iAllocated = idx("Storage Allocated (Byte)");
  const iTemplate = idx("Root Web Template");

  const dataRows = rows.slice(1).filter((r) => r.length > 1);

  // O relatório costuma vir com "Site URL" vazio (bug conhecido da Microsoft)
  // — resolvemos o nome/URL reais a partir do "Site Id" via Graph em lote.
  let resolved = new Map<string, { webUrl: string; displayName: string }>();
  try {
    resolved = await resolveSitesByIds(tenant.microsoftTenantId, dataRows.map((r) => r[iSiteId]).filter(Boolean));
  } catch {
    // Enriquecimento é best-effort — segue sem URL/nome resolvido se falhar.
  }

  const parsed = dataRows
    .map((r) => {
      const siteId = r[iSiteId] || "";
      const reportSiteUrl = r[iSiteUrl] || "";
      const siteInfo = resolved.get(siteId);
      const ownerDisplayName = r[iOwner] || null;
      const fallbackName = ownerDisplayName?.replace(/\s+Owners$/i, "") || siteId;
      const usedBytes = Number(r[iUsed] ?? 0) || 0;
      const allocatedBytes = Number(r[iAllocated] ?? 0) || 0;
      return {
        siteId,
        siteUrl: siteInfo?.webUrl || reportSiteUrl || null,
        displayName: siteInfo?.displayName || fallbackName,
        ownerDisplayName,
        isDeleted: (r[iDeleted] ?? "").toLowerCase() === "true",
        lastActivityDate: r[iLastActivity] || null,
        fileCount: Number(r[iFileCount] ?? 0) || 0,
        usedBytes,
        allocatedBytes,
        percentUsed: allocatedBytes > 0 ? Math.round((usedBytes / allocatedBytes) * 1000) / 10 : null,
        rootWebTemplate: r[iTemplate] || null,
      };
    })
    .filter((s) => !s.isDeleted && s.siteId);

  parsed.sort((a, b) => b.usedBytes - a.usedBytes);

  const totalUsedBytes = parsed.reduce((sum, s) => sum + s.usedBytes, 0);
  const totalAllocatedBytes = parsed.reduce((sum, s) => sum + s.allocatedBytes, 0);

  res.json({
    generatedAt: rows[1]?.[iRefresh] || null,
    period,
    sites: parsed,
    totalUsedBytes,
    totalAllocatedBytes,
  });
});

// Limpeza de histórico de versões: não existe API do Graph pra apagar
// versões antigas (só List/Get/Download/Restore) — a única forma suportada
// pela Microsoft é via PnP.PowerShell (recurso "SharePoint", não Graph),
// autenticado com o mesmo certificado do app de escrita.

// GET /storage/version-policy?tenantId=&siteUrl=
router.get("/storage/version-policy", requireAuth, async (req, res): Promise<void> => {
  const customer = req.customer!;
  const { tenantId, siteUrl } = req.query as Record<string, string | undefined>;
  if (!tenantId || !siteUrl) { res.status(400).json({ error: "tenantId e siteUrl são obrigatórios" }); return; }
  if (!pnpAutomationConfigured()) { res.json({ configured: false, policy: null }); return; }
  const tenant = await resolveTenant(customer.id, tenantId);
  if (!tenant) { res.status(404).json({ error: "Tenant não encontrado" }); return; }

  try {
    const policy = await runPnpAction({
      siteUrl,
      microsoftTenantId: tenant.microsoftTenantId,
      action: "get-policy",
    });
    res.json({ configured: true, policy });
  } catch (err) {
    const message = err instanceof PnpAutomationError ? err.message : "Falha ao consultar política de versões";
    logger.error({ tenantId, siteUrl, err }, "Falha ao consultar política de versões (PnP)");
    res.status(502).json({ error: message });
  }
});

// POST /storage/version-policy/apply — define a política de retenção pra
// bibliotecas NOVAS (go-forward). Isso funciona com o certificado (app-only).
// NÃO limpa o que já existe — o Graph/SharePoint rejeita a API de limpeza
// retroativa pra autenticação app-only ("Cannot call this API with an
// app-only principal"), só aceita um admin logado de verdade. Pra isso, ver
// /version-policy/delegated-*.
router.post("/storage/version-policy/apply", requireAuth, async (req, res): Promise<void> => {
  const customer = req.customer!;
  const { tenantId, siteUrl, expireAfterDays } = req.body as {
    tenantId?: string;
    siteUrl?: string;
    expireAfterDays?: number;
  };
  if (!pnpAutomationConfigured()) {
    res.status(501).json({ error: "Automação de versionamento (PnP) ainda não configurada neste servidor." });
    return;
  }
  if (!tenantId || !siteUrl) { res.status(400).json({ error: "tenantId e siteUrl são obrigatórios" }); return; }
  const days = Number(expireAfterDays ?? 30);
  if (!Number.isFinite(days) || days < 30) {
    res.status(400).json({ error: "expireAfterDays precisa ser um número >= 30 (mínimo exigido pelo SharePoint)." });
    return;
  }
  const tenant = await resolveTenant(customer.id, tenantId);
  if (!tenant) { res.status(404).json({ error: "Tenant não encontrado" }); return; }

  try {
    await runPnpAction({
      siteUrl,
      microsoftTenantId: tenant.microsoftTenantId,
      action: "set-policy",
      expireAfterDays: days,
    });
    logger.info({ tenantId, siteUrl, days }, "Política de retenção de versões aplicada (bibliotecas novas)");
    res.json({
      ok: true,
      warning: `Política de ${days} dias aplicada para bibliotecas novas. Isso NÃO limpa o histórico já existente — use "Autenticar como admin" para rodar a limpeza real das versões já existentes.`,
    });
  } catch (err) {
    const message = err instanceof PnpAutomationError ? err.message : "Falha ao aplicar política de versões";
    logger.error({ tenantId, siteUrl, err }, "Falha ao aplicar política de versões (PnP)");
    res.status(502).json({ error: message });
  }
});

// GET /storage/version-policy/delegated-auth-url?tenantId=&siteUrl=
// Gera a URL de login interativo (delegado) de um admin — única forma que o
// SharePoint aceita pra rodar a limpeza real de versões. O token obtido não
// é persistido, só fica em memória por até 10 minutos (ver delegatedTokenStore.ts).
router.get("/storage/version-policy/delegated-auth-url", requireAuth, async (req, res): Promise<void> => {
  const customer = req.customer!;
  const { tenantId, siteUrl } = req.query as Record<string, string | undefined>;
  if (!tenantId || !siteUrl) { res.status(400).json({ error: "tenantId e siteUrl são obrigatórios" }); return; }
  const tenant = await resolveTenant(customer.id, tenantId);
  if (!tenant) { res.status(404).json({ error: "Tenant não encontrado" }); return; }

  try {
    const sharepointHostname = new URL(siteUrl).hostname;
    const url = buildDelegatedCleanupAuthUrl({
      microsoftTenantId: tenant.microsoftTenantId,
      sharepointHostname,
      chain: { tenantId, customerId: customer.id, siteUrl },
    });
    res.json({ url });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : "Falha ao gerar link de autenticação" });
  }
});

// POST /storage/version-policy/delegated-cleanup — usa o token delegado
// (obtido no login interativo) pra aplicar a política retroativa E rodar a
// limpeza de verdade. actionId vem do redirect pós-login.
router.post("/storage/version-policy/delegated-cleanup", requireAuth, async (req, res): Promise<void> => {
  const customer = req.customer!;
  const { tenantId, siteUrl, actionId, expireAfterDays } = req.body as {
    tenantId?: string;
    siteUrl?: string;
    actionId?: string;
    expireAfterDays?: number;
  };
  if (!tenantId || !siteUrl || !actionId) { res.status(400).json({ error: "tenantId, siteUrl e actionId são obrigatórios" }); return; }
  const days = Number(expireAfterDays ?? 30);
  if (!Number.isFinite(days) || days < 30) {
    res.status(400).json({ error: "expireAfterDays precisa ser um número >= 30" });
    return;
  }
  const tenant = await resolveTenant(customer.id, tenantId);
  if (!tenant) { res.status(404).json({ error: "Tenant não encontrado" }); return; }

  const accessToken = await getDelegatedToken(actionId, tenantId, siteUrl);
  if (!accessToken) {
    res.status(401).json({ error: "Sessão de autenticação expirada ou inválida. Clique em \"Autenticar como admin\" de novo." });
    return;
  }

  // O SharePoint serializa jobs de política de versão por site: se a
  // sincronização da política pras bibliotecas existentes (set-policy) de uma
  // chamada anterior ainda estiver em andamento, ela rejeita uma nova — mas
  // isso NÃO deve impedir a gente de tentar enfileirar a exclusão de verdade,
  // que é o que o admin realmente quer.
  let policySyncWarning: string | null = null;
  try {
    await runPnpAction({ siteUrl, accessToken, action: "set-policy", expireAfterDays: days });
  } catch (err) {
    policySyncWarning = err instanceof PnpAutomationError ? err.message : "Falha ao sincronizar a política nas bibliotecas existentes";
    logger.warn({ tenantId, siteUrl, err }, "Sincronização de política de versão falhou — seguindo direto pra exclusão");
  }

  try {
    await runPnpAction({ siteUrl, accessToken, action: "delete", expireAfterDays: days });
    logger.info({ tenantId, siteUrl, days }, "Limpeza real de versões disparada (login delegado)");
    res.json({
      ok: true,
      warning: policySyncWarning
        ? `Exclusão disparada. A sincronização da política nas bibliotecas existentes não rodou agora (${policySyncWarning}) — provavelmente já tinha sido enfileirada numa tentativa anterior e ainda está em andamento, o que não impede a exclusão. Isso roda em segundo plano e pode levar algumas horas pra refletir no espaço usado.`
        : `Limpeza disparada: versões com mais de ${days} dias serão apagadas em todas as bibliotecas deste site. Isso roda como um job do próprio SharePoint em segundo plano e pode levar algumas horas pra refletir no espaço usado.`,
    });
  } catch (err) {
    const message = err instanceof PnpAutomationError ? err.message : "Falha ao rodar a limpeza de versões";
    logger.error({ tenantId, siteUrl, err }, "Falha ao rodar limpeza delegada de versões");
    res.status(502).json({ error: message });
  }
});

// GET /storage/version-policy/delegated-status?tenantId=&siteUrl=&actionId=
router.get("/storage/version-policy/delegated-status", requireAuth, async (req, res): Promise<void> => {
  const customer = req.customer!;
  const { tenantId, siteUrl, actionId } = req.query as Record<string, string | undefined>;
  if (!tenantId || !siteUrl || !actionId) { res.status(400).json({ error: "tenantId, siteUrl e actionId são obrigatórios" }); return; }
  const tenant = await resolveTenant(customer.id, tenantId);
  if (!tenant) { res.status(404).json({ error: "Tenant não encontrado" }); return; }

  const accessToken = await getDelegatedToken(actionId, tenantId, siteUrl);
  if (!accessToken) {
    res.status(401).json({ error: "Sessão de autenticação expirada. Autentique de novo pra ver o progresso." });
    return;
  }

  try {
    const status = await runPnpAction({ siteUrl, accessToken, action: "delete-status" });
    res.json({ status });
  } catch (err) {
    const message = err instanceof PnpAutomationError ? err.message : "Falha ao consultar status da limpeza";
    res.status(502).json({ error: message });
  }
});

// POST /storage/reveal-names — liga "mostrar nomes reais" nos relatórios do
// tenant (desliga a anonimização padrão da Microsoft). Usado sob demanda pra
// tenants já conectados; para conexões novas isso já é aplicado automaticamente
// (ver oauthCallback.ts).
router.post("/storage/reveal-names", requireAuth, async (req, res): Promise<void> => {
  const customer = req.customer!;
  const { tenantId } = req.body as { tenantId?: string };
  if (!tenantId) { res.status(400).json({ error: "tenantId é obrigatório" }); return; }
  const tenant = await resolveTenant(customer.id, tenantId);
  if (!tenant) { res.status(404).json({ error: "Tenant não encontrado" }); return; }

  try {
    await setDisplayConcealedNames(tenant.microsoftTenantId, false);
    res.json({ ok: true });
  } catch (err) {
    if (err instanceof GraphApiError && (err.status === 403 || err.status === 401)) {
      res.status(403).json({ error: "Permissão ReportSettings.ReadWrite.All não consentida neste tenant. Clique em \"Conectar com Microsoft\" de novo na tela do tenant." });
      return;
    }
    logger.error({ tenantId, err }, "Falha ao desligar anonimização de relatórios");
    res.status(502).json({ error: "Falha ao atualizar configuração de relatórios" });
  }
});

// POST /storage/version-policy/delegated-report — gera o relatório real de
// uso de histórico de versões do site (quantos bytes seriam liberados na
// retenção configurada). Só funciona com login delegado (mesma restrição do
// job de limpeza). O relatório é um CSV temporário gravado na biblioteca
// padrão do próprio site, lido via Graph e apagado em seguida.
router.post("/storage/version-policy/delegated-report", requireAuth, async (req, res): Promise<void> => {
  const customer = req.customer!;
  const { tenantId, siteId, siteUrl, actionId } = req.body as {
    tenantId?: string;
    siteId?: string;
    siteUrl?: string;
    actionId?: string;
  };
  if (!tenantId || !siteId || !siteUrl || !actionId) {
    res.status(400).json({ error: "tenantId, siteId, siteUrl e actionId são obrigatórios" });
    return;
  }
  const tenant = await resolveTenant(customer.id, tenantId);
  if (!tenant) { res.status(404).json({ error: "Tenant não encontrado" }); return; }

  const accessToken = await getDelegatedToken(actionId, tenantId, siteUrl);
  if (!accessToken) {
    res.status(401).json({ error: "Sessão de autenticação expirada. Clique em \"Autenticar como admin\" de novo." });
    return;
  }

  try {
    const driveWebUrl = await getSiteDefaultDriveWebUrl(tenant.microsoftTenantId, siteId);
    const fileName = `wnr-version-report-${Date.now()}.csv`;
    const reportUrl = `${driveWebUrl}/${fileName}`;
    await runPnpAction({ siteUrl, accessToken, action: "report", reportUrl });
    res.json({ ok: true, reportUrl, fileName });
  } catch (err) {
    const message = err instanceof PnpAutomationError || err instanceof GraphApiError ? err.message : "Falha ao gerar relatório de versões";
    logger.error({ tenantId, siteUrl, err }, "Falha ao gerar relatório de versões (PnP)");
    res.status(502).json({ error: message });
  }
});

// GET /storage/version-policy/delegated-report-status
router.get("/storage/version-policy/delegated-report-status", requireAuth, async (req, res): Promise<void> => {
  const customer = req.customer!;
  const { tenantId, siteId, siteUrl, actionId, reportUrl, fileName } = req.query as Record<string, string | undefined>;
  if (!tenantId || !siteUrl || !actionId || !reportUrl) {
    res.status(400).json({ error: "tenantId, siteUrl, actionId e reportUrl são obrigatórios" });
    return;
  }
  const tenant = await resolveTenant(customer.id, tenantId);
  if (!tenant) { res.status(404).json({ error: "Tenant não encontrado" }); return; }

  const accessToken = await getDelegatedToken(actionId, tenantId, siteUrl);
  if (!accessToken) {
    res.status(401).json({ error: "Sessão de autenticação expirada. Autentique de novo pra ver o relatório." });
    return;
  }

  try {
    const status = await runPnpAction<Record<string, unknown>>({ siteUrl, accessToken, action: "report-status", reportUrl });
    const statusValue = String(status?.Status ?? status?.status ?? "").toLowerCase();
    const inProgress = ["in_progress", "inprogress", "queued", "new", "running", "notstarted", ""].includes(statusValue);

    let totalBytes: number | null = null;
    let rowCount: number | null = null;
    if (siteId && fileName) {
      // Enquanto o job ainda está rodando, o CSV já existe e vai crescendo
      // conforme processa — só apagamos o arquivo quando o job realmente
      // terminar, pra não truncar a leitura de alguém consultando no meio.
      const rawCsv = await readAndDeleteSiteFile(tenant.microsoftTenantId, siteId, fileName, !inProgress).catch(() => null);
      if (rawCsv) {
        const rows = parseCsv(rawCsv);
        if (rows.length > 1) {
          const sizeIdx = rows[0].indexOf("Size");
          if (sizeIdx !== -1) {
            totalBytes = 0;
            for (const r of rows.slice(1)) {
              const n = Number(r[sizeIdx]);
              if (Number.isFinite(n)) totalBytes += n;
            }
            rowCount = rows.length - 1;
          }
        }
      }
    }
    res.json({ status: statusValue || null, inProgress, totalBytes, rowCount });
  } catch (err) {
    const message = err instanceof PnpAutomationError ? err.message : "Falha ao consultar status do relatório";
    res.status(502).json({ error: message });
  }
});

// POST /storage/version-policy/scan-all — varre o histórico de versões de
// TODOS os sites do tenant, um por um (sequencial, pra não sobrecarregar o
// SharePoint com dezenas de jobs simultâneos). Pode levar bastante tempo com
// muitos sites — roda em segundo plano, o front acompanha por polling em
// /scan-all/status. O mesmo login delegado serve pra todos os sites, já que
// AllSites.FullControl é por natureza um escopo de tenant inteiro.
router.post("/storage/version-policy/scan-all", requireAuth, async (req, res): Promise<void> => {
  const customer = req.customer!;
  const { tenantId, actionId, sites } = req.body as {
    tenantId?: string;
    actionId?: string;
    sites?: Array<{ siteId: string; displayName: string; siteUrl: string | null }>;
  };
  if (!tenantId || !actionId || !sites?.length) {
    res.status(400).json({ error: "tenantId, actionId e sites são obrigatórios" });
    return;
  }
  const tenant = await resolveTenant(customer.id, tenantId);
  if (!tenant) { res.status(404).json({ error: "Tenant não encontrado" }); return; }

  const initialToken = await getDelegatedTokenForTenant(actionId, tenantId);
  if (!initialToken) {
    res.status(401).json({ error: "Sessão de autenticação expirada ou inválida. Clique em \"Autenticar como admin\" de novo." });
    return;
  }

  const scanId = createScan(tenantId, sites);
  res.json({ scanId, totalSites: sites.length });

  // Processamento em segundo plano — a resposta HTTP já foi enviada.
  (async () => {
    for (const site of sites) {
      if (!site.siteUrl) {
        updateSiteResult(scanId, site.siteId, { status: "skipped", error: "Site sem URL resolvida" });
        continue;
      }
      updateSiteResult(scanId, site.siteId, { status: "running" });
      try {
        const accessToken = await getDelegatedTokenForTenant(actionId, tenantId);
        if (!accessToken) {
          updateSiteResult(scanId, site.siteId, { status: "error", error: "Sessão de autenticação expirou durante a varredura" });
          continue;
        }
        const result = await runVersionReportForSite({
          microsoftTenantId: tenant.microsoftTenantId,
          siteId: site.siteId,
          siteUrl: site.siteUrl,
          accessToken,
        });
        updateSiteResult(scanId, site.siteId, { status: "done", totalBytes: result.totalBytes, rowCount: result.rowCount });
      } catch (err) {
        const message = err instanceof PnpAutomationError || err instanceof GraphApiError ? err.message : "Falha ao processar este site";
        // Alguns sites (ex.: canais privados do Teams) bloqueiam até admin
        // com AllSites.FullControl — não é bug nosso, é restrição de
        // privacidade do próprio site. Marcamos diferente de uma falha real.
        const isForbidden = /unauthorized|access.?denied|forbidden/i.test(message);
        updateSiteResult(scanId, site.siteId, { status: isForbidden ? "forbidden" : "error", error: message });
        logger.warn({ tenantId, siteId: site.siteId, err }, "Falha ao varrer histórico de versões de um site");
      }
    }
    markScanFinished(scanId);
    logger.info({ tenantId, scanId, totalSites: sites.length }, "Varredura de histórico de versões concluída");
  })().catch((err) => {
    logger.error({ tenantId, scanId, err }, "Varredura de histórico de versões falhou de forma inesperada");
    markScanFinished(scanId);
  });
});

// GET /storage/version-policy/scan-all/status?tenantId=&scanId=
router.get("/storage/version-policy/scan-all/status", requireAuth, async (req, res): Promise<void> => {
  const { tenantId, scanId } = req.query as Record<string, string | undefined>;
  if (!tenantId || !scanId) { res.status(400).json({ error: "tenantId e scanId são obrigatórios" }); return; }
  const scan = getScan(scanId, tenantId);
  if (!scan) { res.status(404).json({ error: "Varredura não encontrada (pode ter expirado)" }); return; }

  const totalBytes = scan.sites.reduce((sum, s) => sum + (s.totalBytes ?? 0), 0);
  const processedCount = scan.sites.filter((s) => s.status === "done" || s.status === "error" || s.status === "skipped").length;
  res.json({
    finished: scan.finishedAt !== null,
    totalSites: scan.sites.length,
    processedCount,
    totalBytes,
    sites: scan.sites,
  });
});

export default router;
