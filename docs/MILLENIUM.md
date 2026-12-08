# Integração Millenium (Forever Liss) — NF de Devolução Automática e fluxo Forever

## Contexto

A NF de devolução da Forever Liss era obtida por um robô standalone fora do app
(`SCRIPT_REVERSA_FOREVER`): alguém colava chaves de acesso numa planilha Google,
o robô consultava o ERP **Millenium** da Forever Liss e salvava o XML no Google
Drive (com link público). No app, o cliente anexava esse XML manualmente ao
tomar a decisão (`decision-modal.tsx` → bucket `invoice-xmls`, coluna
`returns.return_invoice_xml_url`).

Esta integração faz o app gerar/buscar a NF de devolução sozinho; a planilha e o
Drive são aposentados no go-live. Junto com ela vem o **fluxo Forever** (plano
em `docs/PLANO-FLUXO-FOREVER.md`): a partir da data de virada, quem decide as
devoluções Forever é o **operador** da Logvale, com a NF de devolução já
pronta; o cliente só acompanha.

**Decisões de produto:**
- **Quem entra no fluxo**: o depositante configurado em
  `millenium_settings.depositor_id` **e** `received_at >= since` (a virada). As
  recebidas antes terminam no fluxo do cliente (o cliente decide, o prazo de
  72h vale, anexo manual).
- **Gatilho no recebimento**: toda devolução do fluxo identificada com chave de
  acesso entra na fila automaticamente (espelha o robô antigo, que processava
  todas as chaves da planilha sem filtro de decisão) — **exceto Caixa vazia e
  "Produto não corresponde"**: a chamada é de devolução *integral*, e emiti-la
  declararia mercadoria que não voltou. Nelas o operador decide na hora, com o
  XML opcional.
- **Carência de 10 min** antes de emitir, contada de quando a devolução entra
  na fila: recebimento, chave informada depois ou correção de
  depositante/estado — tempo para o operador corrigir.
- **O operador decide** (Estoque / Tratativa / Retirada) quando a NF está
  pronta, ou com o XML à mão quando a busca falhou; os botões ficam bloqueados
  na carência e na busca.
- **Chave informada depois** (operador ou cliente): a devolução entra na
  automação. Se ela já foi decidida sem XML, o worker emite mesmo assim; a
  decisão não muda, a NF só aparece para download.
- **Depois da emissão**, chave, depositante, nº de itens e os estados Caixa
  vazia / "Produto não corresponde" ficam travados na edição.
- **Configuração num lugar só, no banco** (`millenium_settings`): o app não
  tem env do Millenium.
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
| Migração | `supabase/migrations/028_millenium_return_invoice.sql` | Colunas da NF automática em `returns` — trava da emissão (`return_invoice_requested_at` + `return_invoice_requested_key`, este com índice único), `return_invoice_fetch_attempts`, `_last_checked_at`, `_last_error`, `_grace_from` (início da carência), `_saved_at` —, trigger `returns_millenium_tracking`, tabelas `millenium_settings` e `millenium_runs` e a função `millenium_health()` |
| Migração | `supabase/migrations/029_decision_source_operator.sql` | `decision_source` ganha `'operator'` (sozinha: um valor novo de enum não pode ser usado na mesma transação que o cria) |
| Migração | `supabase/migrations/031_millenium_guard.sql` | Trigger `returns_millenium_guard`: pela API (papéis `authenticated`/`anon` — operador, gerente, cliente) ninguém grava ou limpa a trava da emissão, nem troca identificação/chave, depositante, nº de itens ou "não corresponde" depois que ela foi pedida. Worker (service_role), jobs e SQL Editor passam |
| Migração | `supabase/migrations/030_forever_flow.sql` | Views `returns_millenium` / `returns_forever`, `is_forever_flow()`, RLS do cliente, job de 72h e aviso de 48h sem o fluxo, trava `millenium_claim_issue()`, `get_admin_dashboard` com o fluxo e a RPC `get_forever_dashboard` |
| Helpers puros | `supabase/functions/_shared/millenium.ts` | Leitura/validação da resposta do ERP, classificação das respostas do relay e o plano de cada devolução (`planNextStep`) — `__tests__/lib/millenium.test.ts`. A elegibilidade não mora mais aqui: só na view |
| Worker | `supabase/functions/millenium-return-invoice/index.ts` | Roda a fila a cada 10 min via pg_cron (`docs/JOBS.md`) |
| Relay | `infra/millenium-relay/` | `relay.js` + `Caddyfile` + systemd unit + `setup.sh` + runbook (`README.md`); testado com um ERP falso em `__tests__/infra/millenium-relay.test.ts` |
| Regras do fluxo | `lib/forever-flow.ts`, `lib/forever-settings.ts` | Estágios e rótulos (operador e cliente), regra do XML por estágio (`foreverXmlRule`, `canDecideForever`), `healthAlert`, `foreverDepositorFor`, `notForeverFlowFilter`; `readForeverSettings` lê `millenium_settings` |
| Operador | `app/(operator)/operador/forever/` | Aba **Forever**: contadores, lista por estágio, decisão (`decideForeverReturnAction`) e "Tentar de novo" (`retryForeverInvoiceAction`) |
| Cliente | `app/(client)/cliente/` | Só acompanha: badge do estágio no lugar dos botões; `submitDecisionAction` recusa |
| Edição | `lib/return-edit.ts`, `lib/actions/edit-return.ts`, `components/shared/edit-return-dialog.tsx` | Trava o que a emissão usou (`emissionLockedChanges`) |
| Admin | `lib/admin-dashboard/forever.ts`, `app/(manager)/admin/components/dashboard/forever-section.tsx`, `lib/admin-returns-filters.ts` | Bloco "Fluxo Forever" do dashboard, aviso de integração parada e filtro `forever=` em `/admin/devolucoes` |
| Harness | `supabase/harness/` | Postgres 16 em Docker com todas as migrations: cenários SQL (`run.sh`) e o teste ponta a ponta do worker (`worker/e2e.mjs`: o `index.ts` real, o relay real e um ERP falso) — ver o README |

### Configuração: `millenium_settings`

Linha única (`id = true`). Legível por qualquer usuário autenticado — o RLS do
cliente e as views rodam como o próprio usuário e precisam dela; nada nela é
sensível. Só gerente altera; no go-live a alteração é por SQL (não há tela).

| Coluna | Padrão | Papel |
|---|---|---|
| `active` | `false` | Liga o fluxo Forever no app (aba do operador, bloqueio do cliente, bloco do admin) e a run normal do worker. Exige `depositor_id` e `since` (constraint) |
| `depositor_id` | — | O depositante Forever |
| `since` | — | Virada: recebidas antes ficam fora do fluxo e da automação (nunca emitir NF retroativa). Gravar com o fuso explícito, ex.: `'2026-12-15 00:00-03'` |
| `grace_minutes` | `10` | Carência antes da emissão |
| `max_attempts` | `18` | Consultas sem XML até "Falha ao buscar NF" (~3h com o cron de 10 min) |
| `pilot_rvs` | `'{}'` | Piloto: só estas RVs (em MAIÚSCULAS) têm NF automática. Vazio = todas |

`is_forever_flow(depositor_id, received_at)` = `active` + o depositante +
`received_at >= since`. É a mesma regra no RLS, no job de 72h, no aviso de 48h,
nos dashboards e no app (`foreverDepositorFor`, `notForeverFlowFilter`).

### Fila, estágios e ciclo de vida

A fila é **derivada por query** (sem tabela nova), pela view
`returns_millenium` (migration `030`, `security_invoker = on`): as devoluções
no escopo da integração (depositante + virada), ligada ou não, com o estágio
calculado. `returns_forever` são as mesmas só com `active = true` — é o que o
app lê. O estágio **não é gravado**:

| Ordem | Condição | `nf_stage` | Motivo (`nf_reason`) |
|---|---|---|---|
| 1 | `return_invoice_xml_url` preenchido | `nf_ok` | — |
| 2 | `item_count = 0` | `sem_automacao` | `caixa_vazia` |
| 3 | `mismatched_item_count is not null` | `sem_automacao` | `nao_corresponde` |
| 4 | `access_key is null` | `sem_automacao` | `sem_chave` |
| 5 | piloto ativo e RV fora dele | `sem_automacao` | `fora_piloto` |
| 6 | `fetch_attempts >= max_attempts` | `falha` | (`return_invoice_last_error`) |
| 7 | sem trava e `now() < coalesce(return_invoice_grace_from, received_at) + grace_minutes` | `carencia` | — |
| 8 | demais | `buscando` | — |

`flow_stage` (o que as telas mostram): `processed` → `concluida`, `decided` →
`decidida`, `awaiting_decision` → o `nf_stage`, com `nf_ok` virando
`nf_pronta`. A view também traz `emission_at` (início da carência + carência) e
`millenium_max_attempts`.

O worker lê `returns_millenium` com `nf_stage in ('carencia','buscando')`, **em
qualquer status** (uma devolução decidida sem XML cuja chave chegou depois
também é atendida), menos tentativas primeiro, depois as mais antigas; até 200
por run, com orçamento de 60 s para começar chamadas novas. Como o gatilho é o
recebimento, o wizard do operador não mudou em nada.

Para cada devolução da fila:

1. **GET** `CONSULTAXMLDEV` via relay. A resposta real é OData
   (`{"odata.count":N,"value":[{"xml":…}]}`); cada XML é validado antes de ser
   aceito — `finNFe = 4` (devolução), protocolo autorizado (`cStat` 100/150) e
   a chave da devolução referenciada — em `<NFref><refNFe>` **ou** item a item
   em `<det><DFeReferenciado><chaveAcesso>` (NT 2025.002; é o que o ERP Forever
   emite hoje: na consulta real de 2026-12-03, 2 de 3 NFs não tinham NFref).
   Exatamente um válido → grava
   `invoice-xmls/millenium/<return_id>.xml` + preenche `return_invoice_xml_url`
   e `return_invoice_key` (chave da própria NF de devolução, para os
   relatórios). Todos os botões de download existentes acendem sozinhos
   (`<RV>-nf-devolucao.xml`).
   Isso vale **já na carência**: no teste no ERP real (03/12) a NF de
   devolução costumava existir antes de a caixa chegar, então a emissão é a
   exceção.
2. O ERP respondeu 2xx **sem nenhuma NF-e**, a devolução nunca foi travada e a
   **carência já passou** → **trava e emite** (ver abaixo). Ainda na carência,
   só registra a consulta (`return_invoice_last_checked_at`), sem contar
   tentativa.
3. Qualquer outro caso sem XML — emissão já disparada, NF inválida no ERP,
   erro do ERP para esta chave — conta uma tentativa (`fetch_attempts + 1`),
   grava o motivo em `return_invoice_last_error` e **nunca emite**. O polling
   acontece **entre runs** do cron (sem sleep na function). Em `max_attempts`
   (18, ~3h) a devolução vai para **"Falha ao buscar NF"**: o operador decide
   com o XML à mão ou clica em **Tentar de novo** (zera as tentativas; fica no
   histórico de edições como "Tentativas da NF: 18 → 0").

`return_invoice_last_error` é curto e nunca leva trecho do corpo do ERP (que
pode trazer dados do consumidor); só operador e admin o veem. Gravou o XML →
`last_error = null`.

Problemas gerais — relay fora, ERP fora (502/503/504), credencial recusada
(401/403), timeout — **encerram a run sem mexer em nenhuma devolução** (nem
contam tentativa); a function responde 503 com o motivo em `stopped`, e a run
fica em `millenium_runs` (ver "Saúde da integração").

A trigger `returns_millenium_tracking` (`028`) mantém a carência em dia:
- no INSERT, a carência começa no `received_at`;
- antes da emissão (`return_invoice_requested_at is null`), mudar a chave, o
  depositante, o nº de itens ou o "não corresponde" **recomeça a carência**
  (`return_invoice_grace_from = now()`) — cobre a chave informada depois e as
  correções de depositante e de estado;
- trocar a chave antes da emissão também zera as tentativas e o motivo e tira
  a NF **automática** achada pela chave antiga (`millenium/…`), que volta para
  a fila; XML anexado à mão fica;
- `return_invoice_saved_at` marca quando a NF chegou, por qualquer caminho
  (worker, anexo, decisão) — base dos tempos do dashboard.

#### A emissão (efeito fiscal: no máximo uma por chave)

A ordem é **travar → POST → destravar só se for certo que não chegou**:

1. RPC `millenium_claim_issue(return_id, access_key)` (só `service_role`):
   update condicional `return_invoice_requested_at = now()`,
   `return_invoice_requested_key = access_key` **onde** `requested_at is null`,
   a chave ainda é a que o worker leu e a devolução continua em `buscando` na
   view (carência vencida, estado e piloto). Chave corrigida, estado trocado ou
   piloto mudado entre a leitura e o POST → não emite; a próxima run reavalia.
   Duas execuções simultâneas não passam juntas, e o índice único em
   `requested_key` barra uma segunda devolução com a mesma chave (dois volumes
   da mesma NF; erro `23505`): ela só espera o XML, que o GET acha quando a
   emissão da primeira sair.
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
- `millenium_settings.since` impede emitir NF retroativa para devoluções
  históricas anteriores ao go-live.
- `active = false` (o padrão) ⇒ a function loga `disabled`, responde
  `{"disabled":true}` e não faz nada (nem grava run); sem depositante ou virada,
  idem. O ensaio (`MILLENIUM_DRY_RUN=1`) roda mesmo desligado, desde que
  depositante e virada estejam preenchidos.
- Secrets do relay ausentes ⇒ a run fica registrada com 500 e o motivo
  "faltam os secrets…".
- O XML fica num caminho com o id da devolução (UUID), não com a chave de
  acesso: o bucket `invoice-xmls` é legível por qualquer usuário autenticado e
  o XML traz nome/CPF/endereço do consumidor.
- Depois da emissão, a edição trava o que ela usou (ver "Editar depois da
  emissão").

### Quem decide: o fluxo Forever

Substitui o antigo "Na decisão" (o `milleniumAuto` do modal do cliente saiu).

**Cliente** — não decide. Nas pendências, no lugar dos botões, o badge do
estágio ("Buscando NF", "Falha ao buscar NF", "Em análise pela Logvale", "NF
emitida — aguardando decisão"), "Sem prazo" no lugar da contagem e o download
da NF de devolução assim que ela existe; no histórico, o selo "Logvale" nas
decisões do operador. `submitDecisionAction` recusa ("Esta devolução é decidida
pela Logvale") e o RLS também (`clients decide their returns` com
`not is_forever_flow(...)`). O cliente continua podendo informar a chave em
Notas Pendentes.

**Operador** — aba **Forever** (`/operador/forever`, só com `active`): aviso
quando a integração está parada, 6 contadores (NF pronta, Falha, Sem NF
automática, Em carência, Buscando NF, Decididas), lista por estágio (padrão
"Aguardando decisão", as mais antigas primeiro), busca por RV com o scanner e
atualização a cada 60 s. Decide com os mesmos botões do cliente — **Estoque,
Tratativa e Retirada** (sem Reembalagem nem Reenvio):

| `nf_stage` | Estoque / Retirada | Tratativa |
|---|---|---|
| `carencia`, `buscando` | bloqueado | bloqueado |
| `nf_ok` (NF pronta) | liberado, sem anexo | liberado, sem anexo |
| `falha` | XML manual **obrigatório** | liberado, XML opcional |
| `sem_automacao` — sem chave / fora do piloto | XML manual **obrigatório** | liberado, XML opcional |
| `sem_automacao` — Caixa vazia / não corresponde | liberado, XML opcional | liberado, XML opcional |

A regra (`foreverXmlRule` / `canDecideForever`, `lib/forever-flow.ts`) vale no
modal e é revalidada em `decideForeverReturnAction`, que grava
`decided_by_type = 'operator'` com update condicional (com anexo, só se ainda
não há NF; com "NF pronta", só se a NF ainda existe; nenhuma linha → "a
devolução mudou enquanto você decidia"). O XML manual vai para
`invoice-xmls/decisions/<id>/…`. Depois da decisão, a tratativa segue em
`/operador/tratativas`, como sempre; "Decidido por" mostra "Operador
(Logvale)".

Worker e decisão não brigam pelo XML: o worker só grava o dele se a coluna
ainda estiver vazia (anexo manual feito nesse meio-tempo vence), e a decisão
nunca grava `null` em `return_invoice_xml_url`. Uma devolução decidida sem NF
(Tratativa em falha, Caixa vazia…) que ganha a chave depois é emitida assim
mesmo, e a NF só aparece para download. Se uma decidida esgota as tentativas
sem XML, o worker loga `JÁ DECIDIDA sem NF de devolução — tratar manualmente`
e "Tentar de novo" aparece nela também.

**Admin** — bloco "Fluxo Forever" no `/admin` (saúde da integração, 6 cartões
por estágio, NF pronta há mais de 24h sem decisão, falhas e "sem NF
automática" por motivo, números do período e decisões do operador), aviso no
topo quando a integração para, segmento "Fluxo Forever (operador decide)" no
quadro de prazos das pendentes e filtro `forever=<estágio|awaiting|all>` em
`/admin/devolucoes` (que então lê `returns_forever`). O filtro de prazo
(`deadline=`), "Aguardando cliente" e "Sem chave de acesso" da Visão geral do
operador e o escopo "Todas aguardando decisão" de Minhas Devoluções deixam o
fluxo de fora. Nos relatórios XLSX: "Operador (Logvale)" em "Decidido por",
bloco "Quem decidiu" no Resumo e a coluna "Pelo operador" em "Por depositante".

**Sem prazo** — o job de 72h e o aviso de 48h ignoram o fluxo
(`docs/JOBS.md`).

### Editar depois da emissão

Com `return_invoice_requested_at` preenchido, ficam travados o tipo de
identificação + a chave, o depositante, o nº de itens e os estados Caixa vazia
/ "Produto não corresponde" — o que a emissão usou (`emissionLockedChanges`, as
mesmas colunas que reiniciam a carência). O diálogo desabilita esses campos
com o aviso "NF pedida ao ERP em …" e o servidor recusa a mudança para operador
e gerente. Bom ↔ Avaria, RV, CEP/código e cliente final seguem editáveis. Se a
emissão for pedida entre a leitura e o update, o update condicional
(`return_invoice_requested_at is null`) não acha a linha → "A devolução mudou
enquanto você editava…". Trocar para o depositante Forever não pergunta
"manter / reiniciar 72h": o fluxo não tem prazo.

### Saúde da integração

Cada run grava uma linha em `millenium_runs`: `http_status` (200 ok, 503
interrompida por relay/ERP/tempo, 500 erro interno ou secrets faltando),
`stopped`, `stats` e `dry_run`. Runs com mais de 7 dias são apagadas no começo
de cada run. `millenium_health()` (leitura só para operador e gerente) resume:

| Estado | Quando |
|---|---|
| `never` | nenhuma run registrada |
| `stale` | a última run começou há mais de 30 min (cron parado) |
| `failing` | a última run terminou com status ≥ 500, ou começou há mais de 5 min e não terminou (morreu) |
| `ok` | demais |

Fora de `ok`, a aba Forever e o dashboard do admin mostram o aviso
(`healthAlert`) com o motivo. Integração parada não consome tentativas: sem
esse aviso, as devoluções ficariam "Buscando NF" em silêncio.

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
  upstream_no_response` = conectou mas o ERP não respondeu a tempo — 30 s na
  consulta, 90 s na emissão (pode ter recebido). A emissão espera mais porque
  o `DEVOLUCAOINTEGRAL` aguarda a Sefaz: em 2026-12-08 a 1ª emissão real (RV21289)
  passou dos 30 s, foi cortada e mesmo assim saiu. Conexão nova por chamada (`agent: false`), para a distinção valer.
- Caddy na frente faz TLS automático (Let's Encrypt) — o trecho app→relay é
  HTTPS; o trecho relay→ERP é HTTP puro (limitação do lado deles).
- O relay escuta só em `127.0.0.1:8787` e o `setup.sh` convive com o que já
  roda na instância (ver `infra/millenium-relay/README.md`, "Servidor web já
  existente").

## Variáveis e secrets

O app (Vercel / `.env.local`) **não tem env do Millenium**: a configuração fica
em `millenium_settings` (acima).

| Onde | Nome | Conteúdo |
|---|---|---|
| Supabase (`supabase secrets set`) | `MILLENIUM_RELAY_URL` | `https://relay.<domínio>` |
| Supabase | `MILLENIUM_RELAY_TOKEN` | Token gerado pelo `setup.sh` (em `/etc/millenium-relay.env` na instância) |
| Supabase | `MILLENIUM_BASIC_AUTH` | Base64 de `usuario:senha` do ERP (ou o header `Basic …` completo) |
| Supabase (opcional) | `MILLENIUM_DRY_RUN` | `1` = **ensaio**: consulta o ERP de verdade (só GET), mas não emite e não grava nas devoluções nem no storage (só a linha da run, marcada como ensaio) — loga `[millenium][ensaio] RV…: EMITIRIA / GRAVARIA / …`. Roda mesmo com `active = false` |
| Lightsail (`/etc/millenium-relay.env`) | `RELAY_TOKEN`, `MILLENIUM_TARGET`, `PORT` | Config do relay (opcionais: `ALLOWED_PATHS`, `CONNECT_TIMEOUT_MS` = 10 s, `RESPONSE_TIMEOUT_MS` = 30 s, `POST_RESPONSE_TIMEOUT_MS` = 90 s) |

Saíram, por virarem colunas de `millenium_settings`: `MILLENIUM_DEPOSITOR_CNPJ`,
`MILLENIUM_SINCE` e `MILLENIUM_ONLY_RVS` (nos secrets e na Vercel). Se algum já
tiver sido definido, pode ser apagado.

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

0. ✅ **(2026-12-07)** Relay do Lightsail atualizado para a versão com
   `X-Relay-Error` (`sudo ./setup.sh relay.logvalebr.com.br`, token e destino
   mantidos; backup em `/opt/millenium-relay/relay.js.bak-*`). Resposta de
   "sem NF" conferida com `./consulta.sh` numa chave Forever sem devolução:
   **`200 {"odata.count":1,"value":[{"xml":null}]}`** — o worker lê como
   `absent` (item sem XML é ignorado) e seguiria para a emissão após a
   carência. Se o relay for reinstalado em outra máquina, repetir os dois.
1. **Banco**: `supabase db push` (migrations `028`–`031`), deixando
   `millenium_settings.active = false` (o padrão). Isso vem **antes** do merge
   da branch na main: o merge dispara o deploy na Vercel e o app passa a ler
   `millenium_settings` e `returns_forever`.
2. **Worker**: `supabase secrets set MILLENIUM_RELAY_URL=… MILLENIUM_RELAY_TOKEN=…
   MILLENIUM_BASIC_AUTH=…`, `supabase functions deploy millenium-return-invoice`
   e agendar o cron (`docs/JOBS.md`, seção pg_cron — `*/10 * * * *`). Com
   `active = false` ela responde `disabled`.
3. **Merge** na `main` (deploy na Vercel). Com `active = false` nada muda para
   ninguém.
4. **Ensaio** (sem efeito nenhum): `supabase secrets set MILLENIUM_DRY_RUN=1` e
   depositante + uma virada recente, com `active` ainda `false`:

   ```sql
   update millenium_settings
      set depositor_id = (select id from depositors where cnpj = '<CNPJ Forever>' and active),
          since        = '2026-12-10 00:00-03'
    where id = true;
   ```

   Chamar a function à mão (`curl` de `docs/JOBS.md`) por 1–2 dias e conferir
   nos logs o que ela EMITIRIA / GRAVARIA para as devoluções reais.
5. **Avisar o cliente**: a partir da virada a Logvale decide as devoluções
   Forever; ele só acompanha e baixa a NF de devolução.
6. **Piloto**: `supabase secrets unset MILLENIUM_DRY_RUN` e

   ```sql
   update millenium_settings
      set since = now(), pilot_rvs = '{RV…}', active = true
    where id = true;
   ```

   - A partir daqui **todas** as devoluções Forever novas são decididas pelo
     operador. Só as do piloto têm NF automática; as outras ficam em "Sem NF
     automática — fora do piloto" e o operador anexa o XML do robô antigo.
   - A chave do piloto não deve estar na planilha do robô. O ERP não emite
     uma 2ª NFd para a mesma NF de saída (responde 400), mas o processo fica
     mais limpo com uma só automação por chave.
   - Conferir, em até ~20 min (carência de 10 min + cron): o log `[millenium]`
     (XML achado, ou emissão disparada + resposta do ERP), o XML no bucket e as
     colunas preenchidas, os estágios na aba Forever e na tela do cliente, a
     decisão sem anexo, o download `<RV>-nf-devolucao.xml` e o painel
     "Integração com o ERP" do `/admin` como "Funcionando".
7. **Liberar para todas e desligar o robô antigo no mesmo momento** — primeiro
   o robô (e ninguém mais lança chave na planilha), depois
   `update millenium_settings set pilot_rvs = '{}' where id = true;`. O ERP
   nunca emite duas NFd para a mesma NF de saída (a 2ª tentativa recebe 400),
   então não há risco fiscal; desligar junto evita só trabalho em dobro.
8. A planilha vira histórico (os XMLs do Drive estão com link público —
   revogar o compartilhamento).

## Respostas da TI da Forever Liss

- **Host**: `45.189.93.80:6017`, com o Static IP 54.20.29.168 liberado
  (2026-12-02).
- **O SAC emite NFd à mão** (2026-12-07): quando o consumidor reclama (atraso,
  avaria, desistência), o SAC da Forever pede a emissão. Por isso a NF de
  devolução costuma existir antes de a caixa chegar, e na maioria das
  devoluções o worker só a encontra na consulta, sem emitir nada.
- **Uma NFd por NF de saída** (2026-12-07): a API nunca emite duas NFd para a
  mesma NF de saída. O 2º `DEVOLUCAOINTEGRAL` responde **400**, e o caminho é
  consultar o XML. O worker trata o 400 assim (`issuanceFollowUp`): mantém a
  trava, grava como motivo a mensagem do ERP (`erpErrorMessage`: só o texto
  depois de "Remote Call Error:(…) (EValidationError)", sem números longos nem
  e-mails) — "o ERP recusou a emissão: "…"; buscando o XML", ou "o ERP
  informou que a NF de devolução já existe; buscando o XML" se não veio
  mensagem — e consulta de novo **na mesma run**. Se o XML não aparecer, segue
  consultando nas próximas runs até o teto e cai em "Falha ao buscar NF".
  Caso real (RV21290, 2026-12-08): "Nessa nota já está vinculada uma
  troca\devolução para o produto selecionado!", com a consulta seguindo
  `xml: null` — a NF de saída tem uma troca/devolução aberta no ERP sem NFd
  (provavelmente uma troca); só o SAC/TI da Forever resolve.

## Pendências com a TI da Forever Liss

Perguntadas em 2026-12-07, ainda sem resposta:

- Se `{"odata.count":1,"value":[{"xml":null}]}` sempre quer dizer "não há
  NFd" e o que a consulta devolve enquanto a NF está sendo autorizada.
- Como é a resposta de sucesso do `DEVOLUCAOINTEGRAL` e quanto tempo a emissão
  leva (o relay espera 90 s pela resposta do POST; a 1ª emissão real passou
  dos 30 s).
- Como tratar devolução **parcial** (a chamada é de devolução integral e o ERP
  só emite uma NFd por NF de saída) — **a mais importante**: sem resposta, uma
  devolução parcial com chave recebe a NFd integral.
- Se existe HTTPS para a API (hoje o Basic trafega em HTTP).
- Se há ambiente de homologação e limites de chamadas / janela de manutenção.

## Riscos e observações

- **Emissão tem efeito fiscal**: a trava (`millenium_claim_issue` + índice
  único em `return_invoice_requested_key`: no máximo um POST por chave), a
  carência de 10 min, `since` (nunca retroativo) e a exclusão de Caixa vazia /
  "Produto não corresponde" existem por isso.
- **Editar a devolução depois da emissão** não desfaz a NF — por isso o que a
  emissão usou fica travado.
- Devoluções Forever **sem** chave de acesso (CEP/código de logística/ilegível)
  ficam em "Sem NF automática": o operador decide com o XML à mão (ou
  Tratativa). Se o operador ou o cliente informar a chave depois, a devolução
  entra na fila, com a carência de 10 min contada dali.
- **Troca de depositante para Forever** numa devolução já recebida, com
  `received_at >= since`: ela passa ao fluxo Forever. Se tiver chave, a
  carência começa na edição.
- **Piloto**: durante o piloto o operador decide **todas** as devoluções
  Forever novas, inclusive as sem NF automática — a equipe precisa saber anexar
  o XML do robô nesse período.
- **Desligar com devoluções no fluxo** (`active = false`): elas voltam para o
  cliente, com o prazo de 72h contado do recebimento — o job pode auto-decidir
  as mais antigas (e o aviso de 48h disparar) logo em seguida. Desligar com a
  aba Forever vazia, ou avisar o cliente antes.
- **Integração parada** não consome tentativas; é o aviso por `millenium_runs`
  que a torna visível.
- **Views sem `security_invoker`** vazariam dados entre clientes: as duas têm,
  e o harness SQL cobre isso.
- O relay roda numa instância Lightsail pessoal: a integração depende dela.
  Ao trocar de máquina, mover o **mesmo Static IP** e rodar o `setup.sh` de novo
  (preservando o `/etc/millenium-relay.env`, ou gerar outro token e atualizar o
  secret `MILLENIUM_RELAY_TOKEN`).
