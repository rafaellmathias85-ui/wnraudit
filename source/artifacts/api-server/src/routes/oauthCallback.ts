import { Router, type IRouter } from "express";
import { and, eq } from "drizzle-orm";
import { db, microsoftTenantsTable } from "@workspace/db";
import { verifySignedState, verifyClientCredentialsAccess, getWnrAuditOAuthClientId, verifyManagementConsentState, buildManagementAdminConsentUrl, verifyDelegatedCleanupState, exchangeDelegatedCleanupCode } from "../lib/oauth";
import { managementAppConfigured } from "../lib/managementGraphClient";
import { applyWinnerBaseline } from "../lib/winnerBaseline";
import { provisionExchangeApp, exchangeProvisionerConfigured } from "../lib/exchangeAppProvisioner";
import { setDisplayConcealedNames } from "../lib/graphClient";
import { saveDelegatedToken } from "../lib/delegatedTokenStore";
import { logger } from "../lib/logger";

const router: IRouter = Router();

function getFrontendBase(): string {
  if (process.env.FRONTEND_BASE_URL) return process.env.FRONTEND_BASE_URL;
  const domain = process.env.REPLIT_DEV_DOMAIN;
  if (domain) return `https://${domain}/wnr-audit`;
  return "http://localhost:5173/wnr-audit";
}

// Depois que o app de leitura (WNR-API) é consentido com sucesso, encadeia
// automaticamente o consentimento do app de escrita (WNR-Audit-Management)
// no mesmo fluxo — o admin aceita as duas telas em sequência, sem precisar
// de um link separado depois. Se o app de escrita não estiver configurado
// no servidor, ou a geração do link falhar, cai de volta pro redirect normal.
async function finishReadAppConsent(
  res: import("express").Response,
  opts: { frontendBase: string; tenantId: string; customerId: string; microsoftTenantId: string; label: string | null },
): Promise<void> {
  // Desliga a anonimização de relatórios do tenant (nomes/URLs ocultos por
  // padrão desde 2021) — sem isso a tela de Armazenamento não funciona.
  // Não bloqueia a conexão se essa permissão específica ainda não tiver sido
  // consentida (ReportSettings.ReadWrite.All é mais recente que as outras).
  try {
    await setDisplayConcealedNames(opts.microsoftTenantId, false);
  } catch (err) {
    logger.warn({ tenantId: opts.tenantId, err }, "Falha ao desligar anonimização de relatórios (não bloqueia a conexão)");
  }

  const redirectBase = `${opts.frontendBase}/tenants/${opts.tenantId}`;
  if (managementAppConfigured()) {
    try {
      const mgmtUrl = buildManagementAdminConsentUrl({
        microsoftTenantId: opts.microsoftTenantId,
        label: opts.label ?? opts.microsoftTenantId,
        chain: { tenantId: opts.tenantId, customerId: opts.customerId },
      });
      res.redirect(mgmtUrl);
      return;
    } catch {
      // segue para o redirect padrão abaixo
    }
  }
  res.redirect(`${redirectBase}?oauth_success=true`);
}

// GET /oauth/ms/callback
// Recebe o redirect da Microsoft após admin consent.
// Parâmetros esperados: ?tenant=...&state=... (sucesso) ou ?error=...&state=... (erro)
// Não requer sessão pois é um redirect do browser da Microsoft.
router.get("/oauth/ms/callback", async (req, res) => {
  const { state, error, error_description, error_subcode, code } = req.query as Record<string, string | undefined>;
  const microsoftTenantId = req.query.tenant as string | undefined;

  const frontendBase = getFrontendBase();

  // Login delegado pontual (um admin real) só pra rodar a limpeza de
  // histórico de versões — a única forma que o SharePoint aceita pra isso
  // (rejeita autenticação app-only). O token NUNCA é persistido, fica só em
  // memória por até 10 minutos (delegatedTokenStore.ts).
  const cleanupChain = state ? verifyDelegatedCleanupState(state) : null;
  if (cleanupChain) {
    // Essa ação é disparada a partir da tela de Armazenamento, não da tela
    // do tenant — precisa voltar pro mesmo lugar, senão os parâmetros do
    // redirect nunca são lidos por ninguém.
    const redirectBase = `${frontendBase}/storage`;
    if (error) {
      const msg = encodeURIComponent(error_description ?? error);
      res.redirect(`${redirectBase}?cleanup_error=${msg}`);
      return;
    }
    if (!code) {
      res.redirect(`${redirectBase}?cleanup_error=${encodeURIComponent("Código de autorização não retornado pela Microsoft.")}`);
      return;
    }
    try {
      const [cleanupTenant] = await db
        .select()
        .from(microsoftTenantsTable)
        .where(and(eq(microsoftTenantsTable.id, cleanupChain.tenantId), eq(microsoftTenantsTable.customerId, cleanupChain.customerId)))
        .limit(1);
      if (!cleanupTenant) throw new Error("Tenant não encontrado");
      const sharepointHostname = new URL(cleanupChain.siteUrl).hostname;
      const tokenResult = await exchangeDelegatedCleanupCode(cleanupTenant.microsoftTenantId, code, sharepointHostname);
      const actionId = saveDelegatedToken({
        accessToken: tokenResult.accessToken,
        refreshToken: tokenResult.refreshToken,
        expiresInSeconds: tokenResult.expiresInSeconds,
        microsoftTenantId: cleanupTenant.microsoftTenantId,
        sharepointHostname,
        tenantId: cleanupChain.tenantId,
        siteUrl: cleanupChain.siteUrl,
      });
      res.redirect(`${redirectBase}?tenantId=${cleanupChain.tenantId}&cleanup_action_id=${actionId}&cleanup_site=${encodeURIComponent(cleanupChain.siteUrl)}`);
    } catch (err) {
      const msg = encodeURIComponent((err as Error).message ?? "Falha ao concluir autenticação");
      res.redirect(`${redirectBase}?cleanup_error=${msg}`);
    }
    return;
  }

  // Consentimento do app de escrita (WNR Audit – Management): fluxo à parte,
  // não mexe em microsoftTenantsTable, só confirma visualmente.
  const mgmtConsent = state ? verifyManagementConsentState(state) : null;
  if (mgmtConsent) {
    // Encadeado a partir da conexão de um tenant (chain presente): o app de
    // leitura já foi consentido e o tenant já está marcado como conectado —
    // só falta voltar pra tela do tenant, com ou sem sucesso neste segundo
    // consentimento (ele nunca bloqueia a conexão em si).
    // Reconsentimento disparado pela tela Políticas de Alerta: só volta pra ela.
    // A própria tela conclui a autorização do Exchange (com novas tentativas,
    // enquanto a Microsoft propaga o consentimento) — nada de baseline aqui.
    if (mgmtConsent.chain?.returnTo === "policies") {
      const back = `${frontendBase}/alerts/policies?tenantId=${encodeURIComponent(mgmtConsent.chain.tenantId)}`;
      if (error) {
        const isCancelled = error_subcode === "cancel" || error === "access_denied";
        const msg = isCancelled ? "O administrador cancelou o consentimento." : (error_description ?? error);
        res.redirect(`${back}&consent_error=${encodeURIComponent(msg)}`);
        return;
      }
      res.redirect(`${back}&consent=ok`);
      return;
    }
    if (mgmtConsent.chain) {
      const redirectBase = `${frontendBase}/tenants/${mgmtConsent.chain.tenantId}`;
      if (error) {
        const msg = encodeURIComponent(error_description ?? error);
        res.redirect(`${redirectBase}?oauth_success=true&mgmt_error=${msg}`);
        return;
      }
      // Cliente novo acabou de autorizar o app de gestão: aplica o baseline Winner
      // (report-only) automaticamente, em segundo plano. Espera alguns segundos para
      // o consentimento propagar antes de escrever. Nunca bloqueia o redirect.
      const chain = mgmtConsent.chain;
      setTimeout(() => {
        void (async () => {
          try {
            const [t] = await db
              .select({ mtid: microsoftTenantsTable.microsoftTenantId })
              .from(microsoftTenantsTable)
              .where(and(eq(microsoftTenantsTable.id, chain.tenantId), eq(microsoftTenantsTable.customerId, chain.customerId)))
              .limit(1);
            if (!t) return;
            try {
              const r = await applyWinnerBaseline(t.mtid);
              logger.info({ tenant: t.mtid, created: r.created, needsConsent: r.needsConsent }, "Baseline auto-aplicado após consentimento do app de gestão");
            } catch (err) {
              logger.warn({ err }, "Falha ao auto-aplicar baseline após consentimento");
            }
            // Autoriza o app Exchange/Purview no mesmo embalo: cria o SP, concede
            // Exchange.ManageAsApp e atribui os papéis de diretório. Best-effort —
            // depende de o app de gestão ter as permissões de provisionamento.
            if (exchangeProvisionerConfigured()) {
              try {
                const ex = await provisionExchangeApp(t.mtid);
                logger.info({ tenant: t.mtid, rolesAssigned: ex.rolesAssigned, manageAsAppGranted: ex.manageAsAppGranted }, "App Exchange auto-provisionado após consentimento do app de gestão");
              } catch (err) {
                logger.warn({ err }, "Falha ao auto-provisionar app Exchange após consentimento");
              }
            }
          } catch (err) {
            logger.warn({ err }, "Falha no pós-consentimento (baseline/Exchange)");
          }
        })();
      }, 8000);
      res.redirect(`${redirectBase}?oauth_success=true&mgmt_success=true`);
      return;
    }
    if (error) {
      res.status(200).send(`<html><body style="font-family:sans-serif;padding:40px"><h2>Consentimento não concluído</h2><p>${error_description ?? error}</p><p>Tenant: ${mgmtConsent.label}</p></body></html>`);
      return;
    }
    res.status(200).send(`<html><body style="font-family:sans-serif;padding:40px"><h2>✅ Consentimento concedido</h2><p>Tenant: <strong>${mgmtConsent.label}</strong></p><p>Pode fechar esta aba.</p></body></html>`);
    return;
  }

  // Verificar estado primeiro para ter o tenantId
  if (!state) {
    res.redirect(`${frontendBase}?oauth_error=Estado+OAuth+ausente`);
    return;
  }

  let tenantId: string;
  let customerId: string;

  try {
    const parsed = verifySignedState(state);
    tenantId = parsed.tenantId;
    customerId = parsed.customerId;
  } catch (err) {
    const msg = encodeURIComponent((err as Error).message ?? "Estado OAuth inválido");
    res.redirect(`${frontendBase}?oauth_error=${msg}`);
    return;
  }

  const redirectBase = `${frontendBase}/tenants/${tenantId}`;

  // Erro retornado pela Microsoft (ex: admin cancelou o consent)
  if (error) {
    // AADSTS650051: service principal already exists in this tenant.
    // This happens when the tenant had previously connected and the SP was not removed.
    // The consent may still be valid — attempt client_credentials verification directly.
    const isSpAlreadyExists = (error_description ?? "").includes("AADSTS650051");
    if (isSpAlreadyExists) {
      const [existingTenant] = await db
        .select()
        .from(microsoftTenantsTable)
        .where(
          and(
            eq(microsoftTenantsTable.id, tenantId),
            eq(microsoftTenantsTable.customerId, customerId),
          ),
        )
        .limit(1);

      if (existingTenant) {
        try {
          const orgInfo = await verifyClientCredentialsAccess(existingTenant.microsoftTenantId);
          const clientId = getWnrAuditOAuthClientId();
          await db
            .update(microsoftTenantsTable)
            .set({
              microsoftTenantId: orgInfo.tenantId,
              primaryDomain: orgInfo.defaultDomain ?? existingTenant.primaryDomain,
              displayName: orgInfo.displayName ?? existingTenant.displayName,
              status: "connected",
              provisioningStatus: "completed",
              provisionedAppId: clientId,
              encryptedClientSecret: null,
              lastErrorMessage: null,
              updatedAt: new Date(),
            })
            .where(eq(microsoftTenantsTable.id, tenantId));

          await finishReadAppConsent(res, {
            frontendBase,
            tenantId,
            customerId,
            microsoftTenantId: orgInfo.tenantId,
            label: orgInfo.displayName ?? existingTenant.displayName,
          });
          return;
        } catch {
          // Credentials don't work — fall through to standard error handling
        }
      }
    }

    const isCancelled = error_subcode === "cancel" || error === "access_denied";
    const userMsg = isCancelled
      ? "O administrador cancelou a autorização."
      : (error_description ?? `Erro: ${error}`);
    const encoded = encodeURIComponent(userMsg);
    res.redirect(`${redirectBase}?oauth_error=${encoded}`);
    return;
  }

  if (!microsoftTenantId) {
    res.redirect(`${redirectBase}?oauth_error=${encodeURIComponent("Tenant ID não retornado pela Microsoft.")}`);
    return;
  }

  // Buscar tenant no DB para confirmar que pertence ao customer esperado
  const [tenant] = await db
    .select()
    .from(microsoftTenantsTable)
    .where(
      and(
        eq(microsoftTenantsTable.id, tenantId),
        eq(microsoftTenantsTable.customerId, customerId),
      ),
    )
    .limit(1);

  if (!tenant) {
    res.redirect(`${redirectBase}?oauth_error=${encodeURIComponent("Tenant não encontrado no sistema.")}`);
    return;
  }

  // Verificar credenciais OAuth e obter informações da organização
  let orgInfo;
  try {
    orgInfo = await verifyClientCredentialsAccess(microsoftTenantId);
  } catch (err) {
    const msg = encodeURIComponent((err as Error).message ?? "Falha ao validar acesso ao Microsoft Graph.");
    res.redirect(`${redirectBase}?oauth_error=${msg}`);
    return;
  }

  // Validar que o tenant que concedeu acesso corresponde ao registrado.
  // O `microsoftTenantId` salvo no DB pode ser um GUID (id da organização) ou
  // um domínio (ex: contoso.onmicrosoft.com, contoso.com). Comparamos contra
  // o id da organização e contra todos os domínios verificados retornados pelo Graph.
  const registered = tenant.microsoftTenantId.toLowerCase().trim();
  const matchesGuid = registered === orgInfo.tenantId.toLowerCase();
  const matchesDomain = orgInfo.verifiedDomains.includes(registered);

  if (!matchesGuid && !matchesDomain) {
    const msg = encodeURIComponent(
      `O tenant que concedeu o acesso (${orgInfo.displayName ?? orgInfo.tenantId}) não corresponde ao tenant registrado (${tenant.microsoftTenantId}).`,
    );
    res.redirect(`${redirectBase}?oauth_error=${msg}`);
    return;
  }

  // Marcar tenant como conectado via OAuth (usando o App WNR-Audit).
  // Salvamos o GUID canônico no microsoftTenantId e o domínio padrão como primaryDomain.
  const clientId = getWnrAuditOAuthClientId();

  await db
    .update(microsoftTenantsTable)
    .set({
      microsoftTenantId: orgInfo.tenantId,
      primaryDomain: orgInfo.defaultDomain ?? tenant.primaryDomain,
      displayName: orgInfo.displayName ?? tenant.displayName,
      status: "connected",
      provisioningStatus: "completed",
      provisionedAppId: clientId,
      encryptedClientSecret: null,
      lastErrorMessage: null,
      updatedAt: new Date(),
    })
    .where(eq(microsoftTenantsTable.id, tenantId));

  await finishReadAppConsent(res, {
    frontendBase,
    tenantId,
    customerId,
    microsoftTenantId: orgInfo.tenantId,
    label: orgInfo.displayName ?? tenant.displayName,
  });
});

export default router;
