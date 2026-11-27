# Domínios dedicados de simulação — guia de configuração (Fase 1)

Objetivo: separar completamente a operação de simulação de phishing do domínio
institucional (`wticorp.com.br`), para que nenhum bloqueio de reputação
(Google Safe Browsing / Microsoft SmartScreen) atinja o site, o Helpdesk ou o
e-mail corporativo. Toda a aplicação ficou parametrizada: você registra os
domínios, aponta os registros DNS e preenche as variáveis — sem mexer no código.

Princípio: **são dois papéis, idealmente dois domínios**.

- **Domínio REMETENTE** (de onde saem os e-mails de simulação): autenticado com
  SPF, DKIM e DMARC próprios, num tenant Microsoft 365 **isolado** (reputação
  própria, sem vínculo com o tenant da Winner).
- **Domínio das LANDING PAGES** (páginas de captura e de treinamento, e os links
  de rastreio): pode ser um segundo domínio neutro, servido por este servidor do
  Audit (nginx), sem compartilhar DNS nem certificado com o institucional.

Os dois podem, a rigor, ser o mesmo domínio neutro; manter separados é o mais
seguro contra propagação de bloqueio.

---

## 1. Variáveis de ambiente (no `.env` do Audit)

| Variável | Papel | Exemplo |
|---|---|---|
| `PHISHING_SENDER_DOMAIN` | Domínio remetente (envelope e `De:`). Sem ele, cai no modo SMTP cadastrado na tela. | `avisos-rh.<neutro>.com` |
| `PHISHING_SENDER_IP` | IP público deste servidor, para a entrega avançada do cliente reconhecer. | `217.196.61.110` |
| `PHISHING_LANDING_BASE_URL` | **Novo (Fase 1).** Base das páginas e dos links de rastreio. Sem domínio fixo no código. | `https://treino.<neutro-2>.com` |
| `FRONTEND_BASE_URL` | Base do painel do Audit (fallback do landing se o acima faltar). | `https://wticorp.com.br/audit` |
| `PHISHING_DKIM_DOMAIN` | Domínio da assinatura DKIM (= remetente). | `<neutro>.com` |
| `PHISHING_DKIM_SELECTOR` | Seletor DKIM publicado no DNS. | `wnr1` |
| `PHISHING_DKIM_PRIVATE_KEY` | Chave privada DKIM (PEM; `\n` aceitos). **Segredo — nunca commitar.** | `-----BEGIN PRIVATE KEY-----\n…` |
| `PHISHING_SIM_HEADER_VALUE` | Valor do cabeçalho `X-PhishTest` que identifica a simulação. | `winner-sat-2026` |

> Observação de código: `baseRastreio()` agora **exige** `PHISHING_LANDING_BASE_URL`
> ou `FRONTEND_BASE_URL`. Não há mais domínio embutido; se faltarem os dois, o
> disparo falha com mensagem clara em vez de usar um domínio fixo.

---

## 2. Registros DNS do domínio REMETENTE

Trocar `<neutro>.com` pelo domínio adquirido e `SEU_IP` por `PHISHING_SENDER_IP`.

| Tipo | Nome | Valor | Para quê |
|---|---|---|---|
| A | `<neutro>.com` | `SEU_IP` | o host do servidor de envio |
| TXT (SPF) | `<neutro>.com` | `v=spf1 ip4:SEU_IP -all` | autoriza só este servidor a enviar pelo domínio |
| TXT (DKIM) | `wnr1._domainkey.<neutro>.com` | `v=DKIM1; k=rsa; p=<chave pública>` | assinatura DKIM (par da `PHISHING_DKIM_PRIVATE_KEY`) |
| TXT (DMARC) | `_dmarc.<neutro>.com` | `v=DMARC1; p=quarantine; rua=mailto:dmarc@<neutro>.com; adkim=s; aspf=s` | política de alinhamento e relatórios |
| PTR (reverso) | `SEU_IP` → `<neutro>.com` | criar na Hostinger | melhora a reputação de envio |

Gerar o par DKIM (2048 bits):

```
openssl genrsa -out dkim_private.pem 2048
openssl rsa -in dkim_private.pem -pubout -outform der 2>/dev/null | openssl base64 -A
```

O primeiro arquivo vira `PHISHING_DKIM_PRIVATE_KEY`; o segundo (base64) vai no `p=` do TXT DKIM.

---

## 3. Registros DNS do domínio das LANDING PAGES

| Tipo | Nome | Valor | Para quê |
|---|---|---|---|
| A | `treino.<neutro-2>.com` | `SEU_IP` | aponta para este servidor |
| (sem MX / SPF de envio) | — | — | este domínio só serve páginas, não envia e-mail |

No servidor: um `server {}` no nginx para `treino.<neutro-2>.com` com certificado
Let's Encrypt próprio (certbot), encaminhando para as mesmas rotas públicas do
Audit (`/api/phishing/track`, `/phishing/capture`, `/phishing/training`). Como o
certificado é emitido só para este domínio, não há vínculo com o institucional.

---

## 4. Tenant Microsoft 365 isolado (remetente)

1. Criar/usar um tenant M365 **separado** e adicionar `<neutro>.com` como domínio
   personalizado, concluindo a verificação (TXT que a Microsoft indica).
2. Publicar SPF, DKIM e DMARC acima nesse domínio.
3. Deixar o tenant sem caixas reais de produção — ele existe só para dar
   identidade autenticada ao remetente da simulação.

## 5. Autorização no tenant de CADA cliente (Advanced Delivery)

Este é o mecanismo **oficial** da Microsoft para simulações autorizadas: o próprio
administrador do cliente (ou o Audit, com a autorização já concedida do Exchange)
cadastra, em *Advanced Delivery → Phishing simulation* do Defender, o domínio
remetente, o IP do servidor e as URLs de simulação. O Audit já automatiza isso em
`lib/phishingDelivery.ts` (`configurarEntrega` → `phishsim-setup`): ao preparar a
entrega, ele envia `Domain`, `Ip` e `Urls` para o conector Exchange do cliente.

Checklist por cliente:

- [ ] Exchange do cliente autorizado no Audit (Políticas de Alerta).
- [ ] "Preparar entrega" concluído (grava domínio + IP + URLs na Advanced Delivery).
- [ ] Teste de entrega aprovado ("Caixa de entrada") antes do disparo.

Para clientes em **Google Workspace**, o equivalente é o administrador do cliente
adicionar o IP/domínio em *Inbound gateway* / allowlist de e-mail — configuração
feita pelo próprio cliente no painel dele.

> Nada aqui contorna filtro de forma indevida: a entrega só acontece porque o dono
> do tenant autorizou a simulação pelos canais oficiais. Sem essa autorização, o
> e-mail segue o fluxo normal de filtragem.

---

## 6. Resumo do que você precisa preencher

1. Comprar os domínios neutros (remetente e, opcional, landing).
2. Publicar os registros DNS das seções 2 e 3.
3. Gerar o par DKIM e publicar a chave pública.
4. Preencher as variáveis da seção 1 no `.env` do Audit (reiniciar o serviço).
5. Criar o `server {}` do nginx para o domínio de landing com certificado próprio.
6. Por cliente: autorizar o Exchange e rodar "Preparar entrega" + teste.
