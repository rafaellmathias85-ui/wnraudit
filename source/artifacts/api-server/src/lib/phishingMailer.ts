import { promises as dns } from "node:dns";
import nodemailer from "nodemailer";
import { logger } from "./logger";

export type SmtpCredentials = {
  host: string;
  port: number;
  user: string;
  pass: string;
};

// ─── Remetente das simulações (13/11/2026) ───────────────────────────────────
// O envio sai direto deste servidor para o servidor de e-mail do cliente (MX), com
// um domínio da Winner que não manda nenhum outro e-mail (PHISHING_SENDER_DOMAIN).
// O Microsoft 365 do cliente reconhece a simulação pela "entrega avançada"
// (domínio + IP deste servidor), configurada pelo Audit — ver lib/phishingDelivery.ts.
// Sem PHISHING_SENDER_DOMAIN, continua o modo antigo (SMTP cadastrado na tela).
export function remetenteDireto(): { dominio: string; ip: string } | null {
  const dominio = (process.env.PHISHING_SENDER_DOMAIN ?? "").trim().toLowerCase();
  const ip = (process.env.PHISHING_SENDER_IP ?? "").trim();
  return dominio && ip ? { dominio, ip } : null;
}

/** Endereço do remetente para um tema (parte local fixa por tema, domínio do servidor). */
export function enderecoRemetente(categoria: string | null | undefined): string | null {
  const r = remetenteDireto();
  if (!r) return null;
  const local: Record<string, string> = { m365: "no-reply", hr: "rh", financial: "financeiro", it: "suporte" };
  return `${local[categoria ?? ""] ?? "avisos"}@${r.dominio}`;
}

/** Nome exibido sugerido para um tema. */
export function nomeRemetente(categoria: string | null | undefined): string {
  const nomes: Record<string, string> = { m365: "Microsoft 365", hr: "Recursos Humanos", financial: "Central Financeira", it: "Suporte TI" };
  return nomes[categoria ?? ""] ?? "Suporte TI";
}

function dkimDoServidor() {
  const dkimDomain = process.env.PHISHING_DKIM_DOMAIN;
  const dkimSelector = process.env.PHISHING_DKIM_SELECTOR;
  const dkimKey = process.env.PHISHING_DKIM_PRIVATE_KEY?.replace(/\\n/g, "\n");
  return dkimDomain && dkimSelector && dkimKey
    ? { domainName: dkimDomain, keySelector: dkimSelector, privateKey: dkimKey }
    : undefined;
}

function buildTransport(creds: SmtpCredentials) {
  const dkim = dkimDoServidor();
  return nodemailer.createTransport({
    host: creds.host,
    port: creds.port,
    secure: creds.port === 465,
    auth: { user: creds.user, pass: creds.pass },
    ...(dkim ? { dkim } : {}),
  });
}

function getEnvCredentials(): SmtpCredentials {
  const host = process.env.SMTP_HOST;
  const port = process.env.SMTP_PORT ? Number(process.env.SMTP_PORT) : 587;
  const user = process.env.SMTP_USER;
  const pass = process.env.SMTP_PASS;

  if (!host || !user || !pass) {
    throw new Error(
      "Nenhuma configuração SMTP encontrada. Cadastre um e-mail SMTP em Simulação de Phishing → SMTP.",
    );
  }
  return { host, port, user, pass };
}

export function createSmtpTransport(creds?: SmtpCredentials) {
  return buildTransport(creds ?? getEnvCredentials());
}

export async function verifySmtpCredentials(creds: SmtpCredentials): Promise<void> {
  const transport = buildTransport(creds);
  await transport.verify();
  transport.close();
}

// MX do domínio do destinatário (cacheado durante o disparo)
const mxCache = new Map<string, { host: string; ate: number }>();
async function mxDe(dominio: string): Promise<string> {
  const c = mxCache.get(dominio);
  if (c && c.ate > Date.now()) return c.host;
  const mx = (await dns.resolveMx(dominio)).sort((a, b) => a.priority - b.priority)[0];
  if (!mx) throw new Error(`Domínio ${dominio} não recebe e-mail (sem MX)`);
  mxCache.set(dominio, { host: mx.exchange, ate: Date.now() + 10 * 60_000 });
  return mx.exchange;
}

type PhishingMailOptions = {
  to: string;
  toName: string;
  fromName: string;
  fromEmail: string;
  subject: string;
  htmlBody: string;
  trackingToken: string;
  trackingBaseUrl: string;
};

export function injectTracking(html: string, token: string, baseUrl: string): string {
  const pixelUrl = `${baseUrl}/api/phishing/track/${token}/open`;
  const clickUrl = `${baseUrl}/api/phishing/track/${token}/click`;
  const pixelTag = `<img src="${pixelUrl}" width="1" height="1" style="display:none" alt="" />`;

  // Sem link de "reportar" no e-mail (13/11/2026): ele entregava o teste e ensinava a
  // clicar em link de e-mail suspeito. Reportar = encaminhar o e-mail para o TI; o
  // Helpdesk reconhece o link de rastreio no encaminhamento e registra o reporte.
  // {{REPORT_LINK}} é removido (não vira link de clique): reportar = encaminhar ao
  // TI. Antes virava o clickUrl, então "reportar" contava como clique (falso positivo).
  const corpo = html.replace(/\{\{PHISHING_LINK\}\}/g, clickUrl).replace(/\{\{REPORT_LINK\}\}/g, "#");
  return corpo.includes("{{TRACKING_PIXEL}}") ? corpo.replace(/\{\{TRACKING_PIXEL\}\}/g, pixelTag) : corpo + pixelTag;
}

function cabecalhos(): Record<string, string> {
  const headers: Record<string, string> = {
    // Desencoraja respostas automáticas / fora do escritório ao remetente simulado.
    "X-Auto-Response-Suppress": "All",
    "Auto-Submitted": "auto-generated",
  };
  const simHeaderValue = process.env.PHISHING_SIM_HEADER_VALUE;
  if (simHeaderValue) headers["X-PhishTest"] = simHeaderValue;
  return headers;
}

export async function sendPhishingEmail(opts: PhishingMailOptions & { smtpCreds?: SmtpCredentials }): Promise<void> {
  const html = injectTracking(opts.htmlBody, opts.trackingToken, opts.trackingBaseUrl);
  const direto = remetenteDireto();
  const remetenteEhDoServidor = direto && opts.fromEmail.toLowerCase().endsWith(`@${direto.dominio}`);

  if (remetenteEhDoServidor) {
    // Envio direto ao MX do destinatário (porta 25, STARTTLS quando oferecido).
    const host = await mxDe(opts.to.split("@")[1]!.toLowerCase());
    const dkim = dkimDoServidor();
    const transport = nodemailer.createTransport({
      host,
      port: 25,
      secure: false,
      name: direto.dominio, // EHLO
      tls: { servername: host },
      connectionTimeout: 20_000,
      greetingTimeout: 20_000,
      ...(dkim ? { dkim } : {}),
    });
    try {
      await transport.sendMail({
        from: `"${opts.fromName}" <${opts.fromEmail}>`,
        to: `"${opts.toName}" <${opts.to}>`,
        // envelope (MAIL FROM) no mesmo domínio: é o que a entrega avançada do cliente reconhece
        envelope: { from: `bounce@${direto.dominio}`, to: opts.to },
        subject: opts.subject,
        html,
        headers: cabecalhos(),
      });
    } finally {
      transport.close();
    }
  } else {
    const transport = createSmtpTransport(opts.smtpCreds);
    await transport.sendMail({
      from: `"${opts.fromName}" <${opts.fromEmail}>`,
      to: `"${opts.toName}" <${opts.to}>`,
      subject: opts.subject,
      html,
      headers: cabecalhos(),
    });
  }

  logger.info({ to: opts.to, token: opts.trackingToken, direto: Boolean(remetenteEhDoServidor) }, "Phishing email sent");
}
