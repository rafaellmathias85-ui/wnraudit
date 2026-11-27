# Simulação de Phishing — como funciona (revisado em 13/11/2026)

## Por que mudou

A campanha real da De Goeye (24/10/2026, 34 funcionários) saiu por uma conta Gmail. O rastreio do
Exchange da De Goeye mostrou: **30 e-mails no Lixo Eletrônico e 3 não entregues — nenhum na caixa de
entrada**. Gmail se passando pela Microsoft é exatamente o que o filtro deve barrar.

## Como funciona agora

1. **Envio direto pelo servidor.** O Audit entrega o e-mail direto no servidor de e-mail do cliente
   (porta 25), com remetente `@wnrtecnologia.com.br` — domínio da Winner que não envia nenhum outro
   e-mail (sem risco para o e-mail da empresa). O endereço muda por tema (`no-reply@`, `rh@`,
   `financeiro@`, `suporte@`). Configuração no `.env` do Audit:
   `PHISHING_SENDER_DOMAIN=wnrtecnologia.com.br` e `PHISHING_SENDER_IP=217.196.61.110`.
   Sem essas duas variáveis, volta o modo antigo (SMTP cadastrado na tela).
2. **Entrega avançada no Microsoft 365 do cliente.** Na campanha, o botão **Preparar entrega**
   configura no tenant do cliente, pelo conector Exchange do Audit, a "entrega avançada para simulação
   de phishing" (domínio + IP deste servidor + URLs `wticorp.com.br/audit/*`). É o mecanismo oficial da
   Microsoft para simulações autorizadas: o e-mail chega na caixa de entrada sem filtro e os links não
   são abertos pelo Safe Links (sem cliques falsos). Só acrescenta; não remove nada que o cliente tenha.
   Exige o Exchange autorizado no cliente (Políticas de Alerta → Autorizar Exchange).
   O disparo fica bloqueado até a entrega estar preparada.
3. **Conferir entrega.** Depois do disparo, o botão **Conferir entrega** lê o rastreio de mensagens do
   Exchange do cliente e mostra, por funcionário: Caixa de entrada, Lixo eletrônico, Quarentena ou
   Não entregue.
4. **Um disparo só.** A tela e o CISO do Helpdesk usam a mesma rotina (`lib/phishingDelivery.ts`):
   um e-mail por segundo, falha registrada por funcionário; se nada sair, a campanha volta a rascunho.

## O que conta como resultado

Um conjunto só de números, **só ações de pessoas**:

- **Clicou**: abriu a página do link e houve interação real (mouse, toque, rolagem, tecla) ou ficou
  5 s com a página visível. Antes só contava quem digitava no formulário.
- **Digitou a senha**: enviou o formulário falso (a senha nunca é gravada).
- **Reportou ao TI**: encaminhou o e-mail para o TI (chamados@). Não há mais link de "reportar" no
  e-mail (entregava o teste e ensinava a clicar em link suspeito). O Helpdesk acha o link de rastreio
  no encaminhamento, registra no Audit, agradece o funcionário e não abre chamado.
- Acessos vindos dos servidores de e-mail da Microsoft (faixas do Exchange Online Protection) ou de
  navegador automatizado não contam; aparecem só como nota. (A lista antiga de prefixos de IP pegava
  Cloudflare/AWS/Azure inteiros e descartava cliques reais.)
- Abertura por imagem não é mais exibida como resultado: o Outlook bloqueia ou pré-carrega imagens,
  então o número não era confiável.

## DNS (opcional, gratuito)

Não é necessário com a entrega avançada. Para envios a clientes sem ela, ajuda publicar no Cloudflare:
`wnrtecnologia.com.br TXT "v=spf1 ip4:217.196.61.110 -all"`.
