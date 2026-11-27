// Simulação de phishing — gravação direta na caixa de entrada pelo Microsoft Graph (14/11/2026).
//
// Em vez de enviar o e-mail pela internet (porta 25, filtros, IP, SPF — a Hostinger travou a
// porta 25 no meio do disparo da Biodelic), o Audit grava a mensagem direto na Caixa de Entrada
// do funcionário, com a permissão Mail.ReadWrite que o app do Audit já tem nos clientes.
// A Microsoft responde na hora: gravou = está na caixa de entrada. É o método das ferramentas
// profissionais de simulação ("direct message injection").
import { sql } from "drizzle-orm";
import { db } from "@workspace/db";
import { decryptSecret } from "./msProvisioner";
import { getOAuthClientSecretForClientId } from "./oauth";

const GRAPH = "https://graph.microsoft.com/v1.0";
const cache = new Map<string, { token: string; roles: string[]; ate: number }>();

async function tokenGraph(tenantId: string) {
  const c = cache.get(tenantId);
  if (c && c.ate > Date.now()) return c;
  const t = ((await db.execute(sql`SELECT microsoft_tenant_id, provisioned_app_id, encrypted_client_secret
    FROM microsoft_tenants WHERE id = ${tenantId} LIMIT 1`)).rows as Record<string, any>[])[0];
  if (!t) throw new Error("Cliente (tenant) não encontrado");
  const segredo = t.encrypted_client_secret ? decryptSecret(t.encrypted_client_secret) : getOAuthClientSecretForClientId(t.provisioned_app_id);
  const r = await fetch(`https://login.microsoftonline.com/${encodeURIComponent(t.microsoft_tenant_id)}/oauth2/v2.0/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: t.provisioned_app_id, client_secret: segredo, grant_type: "client_credentials", scope: "https://graph.microsoft.com/.default" }),
  });
  const j = (await r.json()) as { access_token?: string; error_description?: string };
  if (!r.ok || !j.access_token) throw new Error(`Falha ao autenticar no Microsoft 365 do cliente: ${j.error_description?.slice(0, 120) ?? r.status}`);
  const roles = (JSON.parse(Buffer.from(j.access_token.split(".")[1]!, "base64url").toString()).roles ?? []) as string[];
  const v = { token: j.access_token, roles, ate: Date.now() + 50 * 60_000 };
  cache.set(tenantId, v);
  return v;
}

/** O app do Audit pode gravar nas caixas deste cliente? */
export async function podeGravarNaCaixa(tenantId: string): Promise<boolean> {
  try {
    return (await tokenGraph(tenantId)).roles.includes("Mail.ReadWrite");
  } catch {
    return false;
  }
}

/** Domínios aceitos do tenant e onde o e-mail de cada um é recebido (Microsoft 365 ou outro). */
export async function emailFicaNoMicrosoft(tenantId: string, email: string): Promise<boolean> {
  const dominio = email.split("@")[1]?.toLowerCase() ?? "";
  if (dominio.endsWith(".onmicrosoft.com")) return true;
  try {
    const { promises: dns } = await import("node:dns");
    const mx = await dns.resolveMx(dominio);
    return mx.some((m) => /\.mail\.protection\.outlook\.com$/i.test(m.exchange));
  } catch {
    return false;
  }
}

export type Gravacao = { ok: true; messageId: string } | { ok: false; erro: string };

/**
 * Grava a simulação na Caixa de Entrada do destinatário. A mensagem aparece como recebida agora,
 * não lida e não como rascunho (propriedade PR_MESSAGE_FLAGS).
 */
export async function gravarNaCaixa(opts: {
  tenantId: string;
  para: string;
  paraNome: string;
  deNome: string;
  deEmail: string;
  assunto: string;
  html: string;
}): Promise<Gravacao> {
  const { token } = await tokenGraph(opts.tenantId);
  const agora = new Date().toISOString();
  const caixa = encodeURIComponent(opts.para);
  const r = await fetch(`${GRAPH}/users/${caixa}/mailFolders/inbox/messages`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      subject: opts.assunto,
      body: { contentType: "HTML", content: opts.html },
      from: { emailAddress: { name: opts.deNome, address: opts.deEmail } },
      sender: { emailAddress: { name: opts.deNome, address: opts.deEmail } },
      toRecipients: [{ emailAddress: { name: opts.paraNome, address: opts.para } }],
      singleValueExtendedProperties: [
        { id: "Integer 0x0E07", value: "1" }, // PR_MESSAGE_FLAGS = lida e NÃO rascunho
        { id: "SystemTime 0x0E06", value: agora }, // PR_MESSAGE_DELIVERY_TIME (recebida em)
        { id: "SystemTime 0x0039", value: agora }, // PR_CLIENT_SUBMIT_TIME (enviada em)
      ],
    }),
  });
  if (!r.ok) {
    const e = (await r.json().catch(() => ({}))) as { error?: { code?: string; message?: string } };
    const msg = e.error?.code === "ErrorInvalidUser" || e.error?.code === "MailboxNotEnabledForRESTAPI" || r.status === 404
      ? "Esta pessoa não tem caixa de correio no Microsoft 365"
      : `Microsoft 365 recusou (${r.status}): ${e.error?.message?.slice(0, 160) ?? ""}`;
    return { ok: false, erro: msg };
  }
  const m = (await r.json()) as { id: string };
  // volta para "não lida" (as flags acima a criam como lida para não virar rascunho)
  await fetch(`${GRAPH}/users/${caixa}/messages/${encodeURIComponent(m.id)}`, {
    method: "PATCH",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ isRead: false }),
  }).catch(() => {});
  return { ok: true, messageId: m.id };
}
