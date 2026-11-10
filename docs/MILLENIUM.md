# Integração Millenium (Forever Liss) — NF de Devolução Automática

## Contexto

A NF de devolução da Forever Liss era obtida por um robô standalone fora do app
(`SCRIPT_REVERSA_FOREVER`): alguém colava chaves de acesso numa planilha Google,
o robô consultava o ERP **Millenium** da Forever Liss e salvava o XML no Google
Drive. No app, o cliente anexava esse XML manualmente ao tomar a decisão
(`decision-modal.tsx` → bucket `invoice-xmls`, coluna `returns.return_invoice_xml_url`).

Esta integração faz o app gerar/buscar a NF de devolução sozinho; a planilha e o
Drive foram aposentados no go-live.

**Decisões de produto:**
- **Gatilho no recebimento**: toda devolução da Forever Liss identificada com
  chave de acesso entra na fila automaticamente (espelha o robô antigo, que
  processava todas as chaves da planilha sem filtro de decisão).
- O anexo manual continua existindo como **fallback**: a automação é best-effort
  (mesmo padrão da NFEio — nunca bloqueia o fluxo).

## O problema do IP fixo

A TI da Forever Liss só aceita consultas de **IP de saída allowlistado**. Nem a
Vercel nem as Supabase Edge Functions têm IP de saída fixo, e o escritório não
tem IP fixo comercial. A solução é um **VPS Oracle Cloud Always Free** com
**Reserved Public IP** rodando um relay HTTP fino — esse IP é o único liberado
pela TI, e a lógica de negócio fica toda no app.

Detalhe técnico que também exige o relay: o endpoint de consulta do Millenium é
um **GET com body**, que `fetch`/undici (Deno e Node modernos) se recusam a
enviar. O relay usa `http.request` nativo do Node, que aceita.

## Arquitetura

```
pg_cron (*/10 min) ──► Edge Function millenium-return-invoice (Deno, service role)
                            │  HTTPS + X-Relay-Token
                            ▼
                       Caddy :443 (TLS automático) ── VPS Oracle, IP fixo reservado
                            ▼
                       relay.js :8080 (Node nativo, valida token, trava destino)
                            │  HTTP :6017 (Basic repassado; GET com body)
                            ▼
                       ERP Millenium (45.189.93.80)
```

### API Millenium (autenticação Basic, HTTP puro, porta 6017)

| Chamada | Endpoint | Efeito |
|---|---|---|
| `POST {IDNFE}` | `/api/MILLENIUM!TRQ_FACIL.CHAMADOS.DEVOLUCAOINTEGRAL` | Manda o ERP **emitir** a NF de devolução integral na Sefaz |
| `GET {IDNFE}` (com body!) | `/api/MILLENIUM!TRQ_FACIL.MOVIMENTACAO.CONSULTAXMLDEV` | Retorna o XML da NF de devolução, se já gerada |

`IDNFE` é a chave de acesso (44 dígitos) da NF **original** — a mesma que o
operador escaneia no recebimento (`returns.access_key`).

### Componentes no repositório

| Peça | Caminho | Papel |
|---|---|---|
| Migração | `supabase/migrations/014_millenium_return_invoice.sql` | `return_invoice_requested_at`, `return_invoice_fetch_attempts`, índice parcial da fila |
| Helpers puros | `supabase/functions/_shared/millenium.ts` | Sanitização do XML, extração de `nNF`/`dhEmi`, montagem da chamada ao relay (testado no Vitest) |
| Worker | `supabase/functions/millenium-return-invoice/index.ts` | Roda a fila a cada 10 min via pg_cron (`docs/JOBS.md`) |
| Relay | `infra/millenium-relay/` | `relay.js` + `Caddyfile` + systemd unit + `setup.sh` + runbook (`README.md`) |
| App | `app/(client)/cliente/actions.ts`, `decision-modal.tsx` | Modal não exige anexo quando a NF é automática; decisão nunca sobrescreve XML já gravado |

### Fila e ciclo de vida

A fila é **derivada por query** (sem tabela nova): devoluções do depositante com
CNPJ `MILLENIUM_DEPOSITOR_CNPJ`, com `access_key` preenchida,
`return_invoice_xml_url is null`, `return_invoice_fetch_attempts < 18` e
`received_at >= MILLENIUM_SINCE`. Como o gatilho é o recebimento, o fluxo do
operador não mudou em nada.

Cada run da Edge Function (lotes de 10, mais antigas primeiro):

1. **GET** `CONSULTAXMLDEV` via relay. XML veio → grava
   `invoice-xmls/millenium/<access_key>.xml` (upsert) + preenche
   `return_invoice_xml_url`. Todos os botões de download existentes acendem
   sozinhos (`<RV>-nf-devolucao.xml`).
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

### Relay (VPS Oracle)

- `POST /forward` com `X-Relay-Token` (comparação timing-safe), `X-Target-Method`
  (`GET`/`POST`) e `X-Target-Path` (precisa começar com
  `/api/MILLENIUM!TRQ_FACIL`). O destino vem **só** do env `MILLENIUM_TARGET` do
  VPS — o relay não é um proxy aberto.
- `Authorization` (Basic do ERP) é repassado do chamador; o VPS não guarda a
  credencial do Millenium.
- `GET /healthz` público para smoke test. `502` + `{"error":"upstream_unreachable"}`
  é reservado para "não alcancei o ERP" (é o que se vê até a TI liberar o IP).
- Caddy na frente faz TLS automático (Let's Encrypt) — o trecho app→relay é
  HTTPS; o trecho relay→ERP é HTTP puro (limitação do lado deles).

## Variáveis e secrets

| Onde | Nome | Conteúdo |
|---|---|---|
| Vercel + `.env.local` | `MILLENIUM_DEPOSITOR_CNPJ` | CNPJ (14 dígitos) do depositante Forever Liss — liga a elegibilidade no app |
| Supabase (`supabase secrets set`) | `MILLENIUM_RELAY_URL` | `https://relay.<domínio>` |
| Supabase | `MILLENIUM_RELAY_TOKEN` | Token gerado pelo `setup.sh` (em `/etc/millenium-relay.env` no VPS) |
| Supabase | `MILLENIUM_BASIC_AUTH` | Base64 de `usuario:senha` do ERP (ou o header `Basic …` completo) |
| Supabase | `MILLENIUM_DEPOSITOR_CNPJ` | Mesmo CNPJ acima |
| Supabase | `MILLENIUM_SINCE` | Data de corte ISO (ex.: `2026-09-01`) — devoluções recebidas antes ficam fora |
| VPS (`/etc/millenium-relay.env`) | `RELAY_TOKEN`, `MILLENIUM_TARGET`, `PORT` | Config do relay |

## Runbook — provisionar o VPS (Fase 2)

1. **Criar a VM** (Oracle Cloud → Compute → Instances → Create): shape Always
   Free (`VM.Standard.A1.Flex` 1 OCPU/6 GB ou `VM.Standard.E2.1.Micro`), imagem
   Ubuntu 24.04, chave SSH própria.
2. **Reservar o IP**: Networking → Reserved Public IPs → criar e associar à VNIC
   da VM (trocar o IP efêmero pelo reservado). É esse IP que a TI libera — ele
   sobrevive a recriações da VM.
3. **Security List/NSG da subnet**: ingress TCP **80** e **443** de `0.0.0.0/0`
   (80 é necessário para o desafio ACME do Let's Encrypt).
4. **DNS**: registro `A` `relay.<domínio>` → IP reservado (Registro.br ou onde o
   domínio estiver).
5. **Na VM**: copiar `infra/millenium-relay/` e rodar
   `sudo ./setup.sh relay.<domínio>` — instala Node + Caddy, cria o serviço,
   gera o `RELAY_TOKEN` (impresso no final; vira o secret
   `MILLENIUM_RELAY_TOKEN`) e abre 80/443 no iptables local (as imagens Oracle
   bloqueiam tudo além do 22 **também** no iptables, não só na Security List).
6. **Smoke test**: `curl https://relay.<domínio>/healthz` deve responder
   `{"ok":true}`. Um `/forward` de teste responderá
   `502 upstream_unreachable` **até a TI liberar o IP** — isso confirma que só
   falta a liberação.
7. **Enviar o IP reservado à TI da Forever Liss** para allowlist.

## Go-live (Fase 3)

1. `supabase secrets set MILLENIUM_RELAY_URL=… MILLENIUM_RELAY_TOKEN=…
   MILLENIUM_BASIC_AUTH=… MILLENIUM_DEPOSITOR_CNPJ=… MILLENIUM_SINCE=…`
2. `supabase functions deploy millenium-return-invoice` + agendar o cron
   (`docs/JOBS.md`, seção pg_cron — `*/10 * * * *`).
3. `MILLENIUM_DEPOSITOR_CNPJ` na Vercel + redeploy do app.
4. **Piloto**: receber 1 devolução Forever real → conferir XML no bucket,
   coluna preenchida, download `<RV>-nf-devolucao.xml`, modal de decisão sem
   exigir anexo.
5. Desligar o robô antigo; a planilha vira histórico.

## Riscos e observações

- **Emissão tem efeito fiscal**: `return_invoice_requested_at` (nunca re-emitir)
  e `MILLENIUM_SINCE` (nunca retroativo) existem por isso. Confirmar com a TI se
  `DEVOLUCAOINTEGRAL` é idempotente por `IDNFE` e como tratar devolução parcial.
- Devoluções Forever **sem** chave de acesso (CEP/código de logística/ilegível)
  ficam fora da automação — seguem no fluxo manual existente.
- VMs Always Free ociosas podem ser recuperadas pela Oracle; o Reserved IP
  permite recriar a VM mantendo o IP (sem nova liberação da TI). O `setup.sh` é
  idempotente — basta rodá-lo de novo na VM nova (ele preserva o token se o
  `/etc/millenium-relay.env` for restaurado; senão, gere outro e atualize o
  secret `MILLENIUM_RELAY_TOKEN`).
