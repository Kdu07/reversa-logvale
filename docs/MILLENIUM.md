# Integração Millenium (Forever Liss) — NF de Devolução Automática

## Contexto

A NF de devolução da Forever Liss era obtida por um robô standalone fora do app
(`SCRIPT_REVERSA_FOREVER`): alguém colava chaves de acesso numa planilha Google,
o robô consultava o ERP **Millenium** da Forever Liss e salvava o XML no Google
Drive (com link público). No app, o cliente anexava esse XML manualmente ao
tomar a decisão (`decision-modal.tsx` → bucket `invoice-xmls`, coluna
`returns.return_invoice_xml_url`).

Esta integração faz o app gerar/buscar a NF de devolução sozinho; a planilha e o
Drive são aposentados no go-live.

**Decisões de produto:**
- **Gatilho no recebimento**: toda devolução da Forever Liss identificada com
  chave de acesso entra na fila automaticamente (espelha o robô antigo, que
  processava todas as chaves da planilha sem filtro de decisão).
- O anexo manual continua existindo como **fallback**: a automação é best-effort
  (nunca bloqueia o fluxo).

## O problema do IP fixo

A TI da Forever Liss só aceita consultas de **IP de saída allowlistado**. Nem a
Vercel nem as Supabase Edge Functions têm IP de saída fixo (a Vercel só oferece
isso como recurso pago, e liberar as faixas compartilhadas dela abriria o ERP
para qualquer cliente da Vercel). A solução é uma instância **AWS Lightsail**
com **Static IP** rodando um relay HTTP fino — esse IP é o único liberado pela
TI, e a lógica de negócio fica toda no app.

Detalhe técnico que também exige o relay: o endpoint de consulta do Millenium é
um **GET com body**, que `fetch`/undici (Deno e Node modernos) se recusam a
enviar. O relay usa `http.request` nativo do Node, que aceita.

## Arquitetura

```
pg_cron (*/10 min) ──► Edge Function millenium-return-invoice (Deno, service role)
                            │  HTTPS + X-Relay-Token
                            ▼
                       Caddy :443 (TLS automático) ── Lightsail, Static IP
                            ▼
                       relay.js 127.0.0.1:8080 (Node nativo, valida token, trava destino)
                            │  HTTP :6017 (Basic repassado; GET com body)
                            ▼
                       ERP Millenium (MILLENIUM_TARGET — ver "Endpoint do ERP")
```

### API Millenium (autenticação Basic, HTTP puro, porta 6017)

| Chamada | Endpoint | Efeito |
|---|---|---|
| `POST {IDNFE}` | `/api/MILLENIUM!TRQ_FACIL.CHAMADOS.DEVOLUCAOINTEGRAL` | Manda o ERP **emitir** a NF de devolução integral na Sefaz |
| `GET {IDNFE}` (com body!) | `/api/MILLENIUM!TRQ_FACIL.MOVIMENTACAO.CONSULTAXMLDEV` | Retorna o XML da NF de devolução, se já gerada |

`IDNFE` é a chave de acesso (44 dígitos) da NF **original** — a mesma que o
operador escaneia no recebimento (`returns.access_key`).

### Endpoint do ERP — confirmar com a TI

O material recebido cita **três** endereços diferentes para a mesma API:

| Onde | Endereço | Observação |
|---|---|---|
| POST no `GET & POST API FOREVERLISS REVERSA.txt` | `http://foreverliss4.hostlp.online:6017` | Em 2026-12-01 resolvia para `192.99.215.55` |
| GET no mesmo `.txt` | `http://192.168.15.110:6017` | IP de rede **interna** — inacessível de fora |
| `index.js` do robô (GET e POST) | `http://45.189.93.80:6017` | É o que o robô usa hoje; padrão do `setup.sh` |

Pedir à TI qual é o oficial **e em qual deles a liberação do IP vale**. O
destino fica só em `MILLENIUM_TARGET` na instância; para trocar:
`sudo ./setup.sh relay.<domínio> http://<host>:6017` (o token é mantido).

A API é **HTTP sem TLS**: a credencial Basic trafega aberta entre o Lightsail e
o ERP (limitação do lado deles — perguntar se há HTTPS). A credencial nunca vai
para o código: só para o secret `MILLENIUM_BASIC_AUTH` no Supabase.

### Componentes no repositório

| Peça | Caminho | Papel |
|---|---|---|
| Migração | `supabase/migrations/028_millenium_return_invoice.sql` | `return_invoice_requested_at`, `return_invoice_fetch_attempts`, índice parcial da fila |
| Helpers puros | `supabase/functions/_shared/millenium.ts` | Sanitização do XML, extração de `nNF`/`dhEmi`, montagem da chamada ao relay (testado no Vitest) |
| Worker | `supabase/functions/millenium-return-invoice/index.ts` | Roda a fila a cada 10 min via pg_cron (`docs/JOBS.md`) |
| Relay | `infra/millenium-relay/` | `relay.js` + `Caddyfile` + systemd unit + `setup.sh` + runbook (`README.md`) |
| App | `app/(client)/cliente/actions.ts`, `decision-modal.tsx` | Modal não exige anexo quando a NF é automática; decisão nunca sobrescreve XML já gravado |

### Fila e ciclo de vida

A fila é **derivada por query** (sem tabela nova): devoluções do depositante
**ativo** cujo CNPJ principal (`depositors.cnpj`) é `MILLENIUM_DEPOSITOR_CNPJ`,
com `access_key` preenchida, `return_invoice_xml_url is null`,
`return_invoice_fetch_attempts < 18` e `received_at >= MILLENIUM_SINCE`. Como o
gatilho é o recebimento, o fluxo do operador não mudou em nada.

Cada run da Edge Function (lotes de 10, mais antigas primeiro):

1. **GET** `CONSULTAXMLDEV` via relay. XML veio → grava
   `invoice-xmls/millenium/<access_key>.xml` (upsert) + preenche
   `return_invoice_xml_url`. Todos os botões de download existentes acendem
   sozinhos (`<RV>-nf-devolucao.xml`), e a chave da NF de devolução
   (`return_invoice_key`) é preenchida pelo backfill preguiçoso dos relatórios
   (`resolveReturnInvoiceKeys`).
2. XML não veio e `return_invoice_requested_at is null` → **POST**
   `DEVOLUCAOINTEGRAL` (emite a NF na Sefaz) e marca `requested_at`.
   **Essa marca é a trava de idempotência: o POST nunca é repetido** — emissão
   tem efeito fiscal no ERP deles.
3. XML não veio e já emitida → `fetch_attempts + 1`. O polling acontece **entre
   runs** do cron (sem sleep na function). Aos 18 attempts (~3h), sai da fila e
   fica para o anexo manual.

Salvaguardas:
- `MILLENIUM_SINCE` (data de corte) impede emitir NF retroativa para devoluções
  históricas anteriores ao go-live.
- Erro de rede no POST (relay devolve `502 upstream_unreachable`) **não** marca
  `requested_at` — a próxima run tenta de novo.
- Qualquer secret ausente ⇒ function loga `disabled` e não faz nada.

Na decisão: com `milleniumAuto` o anexo do XML é opcional para Retirada/Estoque
(revalidado no servidor por `isMilleniumAutoReturn`), e o `submitDecisionAction`
só grava `return_invoice_xml_url` quando o cliente anexou algo — nunca apaga o
XML que o worker já gravou. Tratativa e Reenvio seguem as regras de sempre.

### Relay (Lightsail)

- `POST /forward` com `X-Relay-Token` (comparação timing-safe), `X-Target-Method`
  (`GET`/`POST`) e `X-Target-Path` (precisa começar com
  `/api/MILLENIUM!TRQ_FACIL`). O destino vem **só** do env `MILLENIUM_TARGET` da
  instância — o relay não é um proxy aberto.
- `Authorization` (Basic do ERP) é repassado do chamador; a instância não guarda
  a credencial do Millenium.
- `GET /healthz` público para smoke test. `502` + `{"error":"upstream_unreachable"}`
  é reservado para "não alcancei o ERP" (é o que se vê até a TI liberar o IP).
- Caddy na frente faz TLS automático (Let's Encrypt) — o trecho app→relay é
  HTTPS; o trecho relay→ERP é HTTP puro (limitação do lado deles).
- O relay escuta só em `127.0.0.1:8080` e o `setup.sh` convive com o que já
  roda na instância (ver `infra/millenium-relay/README.md`, "Servidor web já
  existente").

## Variáveis e secrets

| Onde | Nome | Conteúdo |
|---|---|---|
| Vercel + `.env.local` | `MILLENIUM_DEPOSITOR_CNPJ` | CNPJ principal (14 dígitos) do depositante Forever Liss — liga a elegibilidade no app |
| Supabase (`supabase secrets set`) | `MILLENIUM_RELAY_URL` | `https://relay.<domínio>` |
| Supabase | `MILLENIUM_RELAY_TOKEN` | Token gerado pelo `setup.sh` (em `/etc/millenium-relay.env` na instância) |
| Supabase | `MILLENIUM_BASIC_AUTH` | Base64 de `usuario:senha` do ERP (ou o header `Basic …` completo) |
| Supabase | `MILLENIUM_DEPOSITOR_CNPJ` | Mesmo CNPJ acima |
| Supabase | `MILLENIUM_SINCE` | Data de corte ISO (ex.: `2026-12-15`) — devoluções recebidas antes ficam fora |
| Lightsail (`/etc/millenium-relay.env`) | `RELAY_TOKEN`, `MILLENIUM_TARGET`, `PORT` | Config do relay |

## Runbook — provisionar o relay no Lightsail (Fase 2)

1. **Instância**: usar uma instância Ubuntu 22.04/24.04 existente ou criar uma
   (Lightsail → *Create instance* → *Linux/Unix* → *OS Only* → Ubuntu; o plano
   mais barato sobra). Blueprints Bitnami trazem Apache em 80/443 — funciona,
   mas pelo caminho `SKIP_CADDY=1` do README do relay.
2. **Static IP**: *Networking* → *Create static IP* → anexar à instância. É
   esse IP que a TI libera. Ele é gratuito **enquanto anexado** (solto é
   cobrado) e sobrevive a trocar de instância: basta desanexar e anexar na nova,
   sem nova liberação da TI.
3. **Firewall** da instância (*Networking* → *IPv4 Firewall*): adicionar HTTP
   (**80**) e HTTPS (**443**). O 80 é necessário para o desafio ACME do
   Let's Encrypt. SSH (22) já vem aberto.
4. **DNS**: registro `A` `relay.<domínio>` → Static IP (Registro.br ou onde o
   domínio estiver).
5. **Na instância**: copiar `infra/millenium-relay/` e rodar
   `sudo ./setup.sh relay.<domínio> [http://<host-do-erp>:6017]` — instala Node e
   Caddy se faltarem, cria o serviço, gera o `RELAY_TOKEN` (impresso no final;
   vira o secret `MILLENIUM_RELAY_TOKEN`) e mostra o IP de saída, que tem que
   ser o Static IP. O token fica só em `/etc/millenium-relay.env` (modo 600).
6. **Smoke test**: `curl https://relay.<domínio>/healthz` deve responder
   `{"ok":true}`. Um `/forward` de teste responderá
   `502 upstream_unreachable` **até a TI liberar o IP** — isso confirma que só
   falta a liberação.
7. **Enviar o Static IP à TI da Forever Liss** para allowlist, junto com as
   perguntas abaixo (endpoint oficial, idempotência, devolução parcial, HTTPS).

## Go-live (Fase 3)

1. `supabase db push` (migration `028`).
2. `supabase secrets set MILLENIUM_RELAY_URL=… MILLENIUM_RELAY_TOKEN=…
   MILLENIUM_BASIC_AUTH=… MILLENIUM_DEPOSITOR_CNPJ=… MILLENIUM_SINCE=…`
3. `supabase functions deploy millenium-return-invoice` + agendar o cron
   (`docs/JOBS.md`, seção pg_cron — `*/10 * * * *`).
4. `MILLENIUM_DEPOSITOR_CNPJ` na Vercel + redeploy do app.
5. **Piloto**: receber 1 devolução Forever real → conferir XML no bucket,
   coluna preenchida, download `<RV>-nf-devolucao.xml`, modal de decisão sem
   exigir anexo.
6. Desligar o robô antigo; a planilha vira histórico (os XMLs do Drive estão com
   link público — revogar o compartilhamento depois).

## Pendências com a TI da Forever Liss

- Qual é o endpoint oficial (tabela acima) e em qual a liberação do IP vale.
- Se `DEVOLUCAOINTEGRAL` é idempotente por `IDNFE` (o que acontece se o POST
  chegar duas vezes para a mesma chave).
- Como tratar devolução **parcial** (a chamada é de devolução integral).
- Se existe HTTPS para a API.

## Riscos e observações

- **Emissão tem efeito fiscal**: `return_invoice_requested_at` (nunca re-emitir)
  e `MILLENIUM_SINCE` (nunca retroativo) existem por isso.
- Devoluções Forever **sem** chave de acesso (CEP/código de logística/ilegível)
  ficam fora da automação — seguem no fluxo manual existente. Se o cliente
  informar a chave depois (`/cliente/notas-pendentes`), a devolução passa a
  entrar na fila na próxima run (desde que recebida depois de `MILLENIUM_SINCE`).
- O relay roda numa instância Lightsail pessoal: a integração depende dela.
  Ao trocar de máquina, mover o **mesmo Static IP** e rodar o `setup.sh` de novo
  (preservando o `/etc/millenium-relay.env`, ou gerar outro token e atualizar o
  secret `MILLENIUM_RELAY_TOKEN`).
