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
  processava todas as chaves da planilha sem filtro de decisão) — **exceto
  Caixa vazia e "Produto não corresponde"**: a chamada é de devolução
  *integral*, e emiti-la declararia mercadoria que não voltou. Essas seguem
  no anexo manual.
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
                       relay.js 127.0.0.1:8787 (Node nativo, valida token, trava destino)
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
| Migração | `supabase/migrations/028_millenium_return_invoice.sql` | Trava da emissão (`return_invoice_requested_at` + `return_invoice_requested_key`, este com índice único), `return_invoice_fetch_attempts`, índice parcial da fila |
| Helpers puros | `supabase/functions/_shared/millenium.ts` | Toda a regra testável: elegibilidade (usada também pelo app), leitura/validação da resposta do ERP, classificação das respostas do relay e o plano de cada devolução (`planNextStep`) — `__tests__/lib/millenium.test.ts` |
| Worker | `supabase/functions/millenium-return-invoice/index.ts` | Roda a fila a cada 10 min via pg_cron (`docs/JOBS.md`) |
| Relay | `infra/millenium-relay/` | `relay.js` + `Caddyfile` + systemd unit + `setup.sh` + runbook (`README.md`); testado com um ERP falso em `__tests__/infra/millenium-relay.test.ts` |
| App | `app/(client)/cliente/actions.ts`, `decision-modal.tsx` | Modal não exige anexo quando a NF é automática; decisão nunca sobrescreve XML já gravado |

### Fila e ciclo de vida

A fila é **derivada por query** (sem tabela nova): devoluções do depositante
**ativo** cujo CNPJ principal (`depositors.cnpj`) é `MILLENIUM_DEPOSITOR_CNPJ`,
com `access_key` preenchida, `return_invoice_xml_url is null`,
`return_invoice_fetch_attempts < 18`, `received_at >= MILLENIUM_SINCE`,
`item_count > 0` (Caixa vazia fora) e `mismatched_item_count is null`
("Produto não corresponde" fora). A regra mora em `isMilleniumCandidate`
(`_shared/millenium.ts`) e é **a mesma no app** — ver "Na decisão" abaixo.
Como o gatilho é o recebimento, o fluxo do operador não mudou em nada.

Cada run da Edge Function (menos tentativas primeiro, depois as mais antigas;
até 200 por run, com orçamento de 60 s para começar chamadas novas):

1. **GET** `CONSULTAXMLDEV` via relay. A resposta real é OData
   (`{"odata.count":N,"value":[{"xml":…}]}`); cada XML é validado antes de ser
   aceito — `finNFe = 4` (devolução), protocolo autorizado (`cStat` 100/150) e
   `refNFe` = a chave da devolução. Exatamente um válido → grava
   `invoice-xmls/millenium/<return_id>.xml` + preenche `return_invoice_xml_url`
   e `return_invoice_key` (chave da própria NF de devolução, para os
   relatórios). Todos os botões de download existentes acendem sozinhos
   (`<RV>-nf-devolucao.xml`).
2. O ERP respondeu 2xx **sem nenhuma NF-e** e a devolução nunca foi travada →
   passada a **carência de 30 min** após o recebimento (tempo para o operador
   corrigir chave/depositante/estado), **trava e emite** (ver abaixo).
3. Qualquer outro caso sem XML — emissão já disparada, NF inválida no ERP,
   erro do ERP para esta chave — conta uma tentativa (`fetch_attempts + 1`) e
   **nunca emite**. O polling acontece **entre runs** do cron (sem sleep na
   function). Aos 18 attempts (~3h), a devolução sai da fila e o anexo manual
   volta a ser exigido na decisão.

Problemas gerais — relay fora, ERP fora (502/503/504), credencial recusada
(401/403), timeout — **encerram a run sem mexer em nenhuma devolução** (nem
contam tentativa); a function responde 503 com o motivo em `stopped`.

#### A emissão (efeito fiscal: no máximo uma por chave)

A ordem é **travar → POST → destravar só se for certo que não chegou**:

1. Update condicional `return_invoice_requested_at = now()`,
   `return_invoice_requested_key = access_key` **onde `requested_at is null`**.
   Duas execuções simultâneas não passam juntas, e o índice único em
   `requested_key` barra uma segunda devolução com a mesma chave (dois volumes
   da mesma NF): ela só espera o XML, que o GET acha quando a emissão da
   primeira sair.
2. POST `DEVOLUCAOINTEGRAL` via relay.
3. O relay marca os erros dele com o header `X-Relay-Error`:
   - `upstream_unreachable` (a conexão TCP com o ERP nem abriu) e erros de
     contrato (`unauthorized`, `bad_path`…) → **não chegou**: a trava é
     liberada e a próxima run tenta de novo;
   - `upstream_no_response` (conectou e o ERP não respondeu a tempo ou caiu
     no meio), timeout do fetch ou resposta cortada → **pode ter chegado**: a
     trava fica e o POST nunca se repete — o GET das próximas runs acha o XML
     se a NF saiu;
   - resposta do ERP (sem o header), qualquer status → **chegou**; o status e
     o começo do corpo vão para o log.

Se a function morrer entre a trava e o POST, a devolução fica travada sem
emissão — cai no anexo manual depois das tentativas. O pior caso é **nunca
emitir**, nunca emitir duas vezes.

Salvaguardas:
- `MILLENIUM_SINCE` (data de corte; data pura = 00:00 de São Paulo) impede
  emitir NF retroativa para devoluções históricas anteriores ao go-live.
- Qualquer secret ausente (ou `MILLENIUM_SINCE` inválida) ⇒ function loga
  `disabled` e não faz nada.
- O XML fica num caminho com o id da devolução (UUID), não com a chave de
  acesso: o bucket `invoice-xmls` é legível por qualquer usuário autenticado e
  o XML traz nome/CPF/endereço do consumidor.

Na decisão: com `milleniumAuto` o anexo do XML é opcional para Retirada/Estoque
(revalidado no servidor por `isMilleniumAutoReturn`). `milleniumAuto` é
verdadeiro quando o worker **já gravou** o XML (`millenium/…`) ou quando a
devolução **ainda está na fila dele** pela mesma regra (`isMilleniumCandidate`
— por isso o app também precisa de `MILLENIUM_SINCE`). Fora da fila (antes do
corte, tentativas esgotadas, Caixa vazia, não corresponde) o anexo volta a
ser obrigatório, então o modal nunca promete uma NF que não vai chegar. O
`submitDecisionAction` só grava `return_invoice_xml_url` quando o cliente
anexou algo — nunca apaga o XML que o worker gravou —, e o worker só grava o
dele se a coluna ainda estiver vazia (anexo manual feito nesse meio-tempo
vence). Tratativa e Reenvio seguem as regras de sempre.

Risco residual: um cliente que decide **sem anexo** enquanto a devolução está
na fila e o ERP depois não gera a NF (18 tentativas) fica com a decisão sem
NF de devolução — o worker loga `JÁ DECIDIDA sem NF de devolução — tratar
manualmente`.

### Relay (Lightsail)

- `POST /forward` com `X-Relay-Token` (comparação timing-safe), `X-Target-Method`
  (`GET`/`POST`) e `X-Target-Path` (só os **dois endpoints exatos** da
  integração; `ALLOWED_PATHS` no env troca a lista). O destino vem **só** do
  env `MILLENIUM_TARGET` da instância — o relay não é um proxy aberto.
- `Authorization` (Basic do ERP) é repassado do chamador; a instância não guarda
  a credencial do Millenium.
- `GET /healthz` público para smoke test. Erros do próprio relay levam o
  header `X-Relay-Error`: `502 upstream_unreachable` = a conexão com o ERP nem
  abriu (é o que se vê enquanto o IP não está liberado); `504
  upstream_no_response` = conectou mas o ERP não respondeu em 30 s (pode ter
  recebido). Conexão nova por chamada (`agent: false`), para a distinção valer.
- Caddy na frente faz TLS automático (Let's Encrypt) — o trecho app→relay é
  HTTPS; o trecho relay→ERP é HTTP puro (limitação do lado deles).
- O relay escuta só em `127.0.0.1:8787` e o `setup.sh` convive com o que já
  roda na instância (ver `infra/millenium-relay/README.md`, "Servidor web já
  existente").

## Variáveis e secrets

| Onde | Nome | Conteúdo |
|---|---|---|
| Vercel + `.env.local` | `MILLENIUM_DEPOSITOR_CNPJ` | CNPJ principal (14 dígitos) do depositante Forever Liss — liga a elegibilidade no app |
| Vercel + `.env.local` | `MILLENIUM_SINCE` | **Mesma** data de corte do secret do Supabase — sem ela o app não sabe quais devoluções o worker vai atender e a integração fica desligada no modal |
| Supabase (`supabase secrets set`) | `MILLENIUM_RELAY_URL` | `https://relay.<domínio>` |
| Supabase | `MILLENIUM_RELAY_TOKEN` | Token gerado pelo `setup.sh` (em `/etc/millenium-relay.env` na instância) |
| Supabase | `MILLENIUM_BASIC_AUTH` | Base64 de `usuario:senha` do ERP (ou o header `Basic …` completo) |
| Supabase | `MILLENIUM_DEPOSITOR_CNPJ` | Mesmo CNPJ acima |
| Supabase | `MILLENIUM_SINCE` | Data de corte ISO (ex.: `2026-12-15`) — devoluções recebidas antes ficam fora |
| Supabase (opcional) | `MILLENIUM_DRY_RUN` | `1` = **ensaio**: consulta o ERP de verdade (só GET), mas não emite, não grava no banco nem no storage — loga `[millenium][ensaio] RV…: EMITIRIA / GRAVARIA / …` |
| Supabase + Vercel (opcional) | `MILLENIUM_ONLY_RVS` | **Piloto**: RVs separadas por vírgula; só elas entram na fila (app e worker). Vazio = todas |
| Lightsail (`/etc/millenium-relay.env`) | `RELAY_TOKEN`, `MILLENIUM_TARGET`, `PORT` | Config do relay (opcionais: `ALLOWED_PATHS`, `CONNECT_TIMEOUT_MS`, `RESPONSE_TIMEOUT_MS`) |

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
   Caddy se faltarem, cria o serviço, gera o `RELAY_TOKEN` (não é impresso;
   vira o secret `MILLENIUM_RELAY_TOKEN`) e mostra o IP de saída, que tem que
   ser o Static IP. O token fica só em `/etc/millenium-relay.env` (modo 600).
6. **Smoke test**: `curl https://relay.<domínio>/healthz` deve responder
   `{"ok":true}`. Um `/forward` de teste responderá
   `502 upstream_unreachable` **até a TI liberar o IP** — isso confirma que só
   falta a liberação.
7. **Enviar o Static IP à TI da Forever Liss** para allowlist, junto com as
   perguntas abaixo (endpoint oficial, idempotência, devolução parcial, HTTPS).

## Go-live (Fase 3)

0. **Atualizar o relay no Lightsail** (o `relay.js` instalado em 2026-12-01 é
   anterior ao `X-Relay-Error`; sem a versão nova a function nunca libera uma
   trava — seguro, mas emissões que não chegaram não são refeitas): copiar
   `infra/millenium-relay/` e rodar `sudo ./setup.sh relay.logvalebr.com.br`
   (token e destino são mantidos).
   **Conferir a resposta de "sem NF"** na instância, com
   `./consulta.sh <chave>` (só leitura): a chave de uma NF Forever **sem**
   devolução tem de voltar **2xx** com `value: []` (ou outro corpo sem XML) —
   o script diz se é o esperado. Se o ERP responder erro (4xx/500) nesse caso,
   a function nunca emite — ajustar `interpretConsulta` antes.
1. `supabase db push` (migration `028`) — **antes** de mergear a branch na main:
   o merge dispara o deploy na Vercel e a lista de pendências do cliente já lê
   `return_invoice_fetch_attempts` (com ou sem as envs `MILLENIUM_*`).
2. `supabase secrets set MILLENIUM_RELAY_URL=… MILLENIUM_RELAY_TOKEN=…
   MILLENIUM_BASIC_AUTH=… MILLENIUM_DEPOSITOR_CNPJ=… MILLENIUM_SINCE=…`
3. `supabase functions deploy millenium-return-invoice` + agendar o cron
   (`docs/JOBS.md`, seção pg_cron — `*/10 * * * *`).
4. `MILLENIUM_DEPOSITOR_CNPJ` **e** `MILLENIUM_SINCE` (o mesmo valor do
   secret) na Vercel + redeploy do app.
5. **Ensaio** (sem efeito nenhum): `MILLENIUM_DRY_RUN=1`, cron desligado, e
   chamar a function à mão (`curl` de `docs/JOBS.md`) por 1–2 dias; conferir
   nos logs o que ela EMITIRIA/GRAVARIA para as devoluções reais. Sem as envs
   `MILLENIUM_*` na Vercel nessa fase (o modal segue exigindo o anexo).
   **Piloto**: tirar `MILLENIUM_DRY_RUN`, definir `MILLENIUM_ONLY_RVS` (Supabase
   **e** Vercel) com uma devolução que precise mesmo de NF e cuja chave **não**
   esteja na planilha do robô (senão os dois emitem), e receber 1 devolução Forever real → em até ~40 min (carência de
   30 min + cron) conferir o log `[millenium]` (emissão disparada + resposta
   do ERP), o XML no bucket, as colunas preenchidas, o download
   `<RV>-nf-devolucao.xml` e o modal de decisão sem exigir anexo.
6. Desligar o robô antigo; a planilha vira histórico (os XMLs do Drive estão com
   link público — revogar o compartilhamento depois).

## Pendências com a TI da Forever Liss

- Qual é o endpoint oficial (tabela acima) e em qual a liberação do IP vale.
- Se `DEVOLUCAOINTEGRAL` é idempotente por `IDNFE` (o que acontece se o POST
  chegar duas vezes para a mesma chave) — o app já garante no máximo um POST
  por chave, mas é bom saber.
- Quanto tempo a emissão leva (o relay espera 30 s pela resposta do POST).
- Como tratar devolução **parcial** (a chamada é de devolução integral).
- Se existe HTTPS para a API.

## Riscos e observações

- **Emissão tem efeito fiscal**: a trava `return_invoice_requested_at` /
  `return_invoice_requested_key` (no máximo um POST por chave), a carência de
  30 min, `MILLENIUM_SINCE` (nunca retroativo) e a exclusão de Caixa vazia /
  "Produto não corresponde" existem por isso.
- **Editar a devolução depois da emissão** (chave, depositante, estado) não
  desfaz a NF: com a trava já gravada, a devolução só espera o XML e, sem
  ele, cai no anexo manual.
- Devoluções Forever **sem** chave de acesso (CEP/código de logística/ilegível)
  ficam fora da automação — seguem no fluxo manual existente. Se o cliente
  informar a chave depois (`/cliente/notas-pendentes`), a devolução passa a
  entrar na fila na próxima run (desde que recebida depois de `MILLENIUM_SINCE`).
- O relay roda numa instância Lightsail pessoal: a integração depende dela.
  Ao trocar de máquina, mover o **mesmo Static IP** e rodar o `setup.sh` de novo
  (preservando o `/etc/millenium-relay.env`, ou gerar outro token e atualizar o
  secret `MILLENIUM_RELAY_TOKEN`).
