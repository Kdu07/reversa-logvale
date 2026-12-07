# Plano — Fluxo Forever (operador decide, NF de devolução automática)

> Status: **implementado** (Fases A–G, 2026-12-03/04); falta o go-live (seção 6). Branch
> `feat/millenium-nf-devolucao`. Nada entra na `main` sem pedido explícito.
> Complementa `docs/MILLENIUM.md` (a integração com o ERP), já atualizado com o fluxo.

## 1. Resumo

Nas devoluções **Forever**, a Logvale faz tudo e o cliente só acompanha:

1. o operador recebe a devolução (wizard de 7 etapas, sem mudança);
2. o sistema emite e busca sozinho a NF de devolução no ERP Millenium;
3. com a NF pronta, o **operador decide** (Estoque / Retirada / Reembalagem / Tratativa);
4. o operador faz a tratativa em `/operador/tratativas`, como hoje.

O cliente vê o andamento (estágio) e baixa a NF de devolução, mas **não decide**.

## 2. Decisões tomadas

| # | Tema | Decisão |
|---|---|---|
| D1 | Quem entra no fluxo | Depositante **Forever** **e** `received_at >= data de virada`. |
| D2 | Devoluções Forever anteriores à virada | **Terminam no fluxo do cliente** (cliente decide, 72h vale, anexo manual). |
| D3 | Caixa vazia / Produto não corresponde | Fora da automação; decisão **liberada na hora**, XML **opcional** em qualquer decisão. |
| D4 | Chave informada depois | **Operador e cliente** podem informar; a devolução entra na automação. |
| D5 | Nome na interface | **"Forever"**. |
| D6 | Carência antes da emissão | **10 minutos**, contados de quando a devolução **entra na fila**: recebimento, chave informada depois, ou correção de depositante/estado que a torne elegível. |
| D7 | Chave informada após decisão sem XML | O worker **emite mesmo assim**; a decisão não muda, a NF só aparece para download. |
| D8 | Decidir antes da NF | **Não**: botões bloqueados em carência e busca. |
| D9 | Editar depois da emissão | Chave, depositante e estado dos itens **bloqueados** depois que a emissão foi pedida. |
| D10 | Fonte da configuração | **Uma só, no banco** (tabela `millenium_settings`) — sai `MILLENIUM_DEPOSITOR_CNPJ` / `MILLENIUM_SINCE` / `MILLENIUM_ONLY_RVS` da Vercel e dos secrets. |

## 3. Estágios

O estágio **não é gravado**: é calculado numa view SQL a partir das colunas que já
existem. Há duas camadas:

**`nf_stage`** — situação da NF de devolução (independe da decisão):

| Ordem | Condição | `nf_stage` | Motivo exibido |
|---|---|---|---|
| 1 | `return_invoice_xml_url` preenchido | `nf_ok` | — |
| 2 | `item_count = 0` | `sem_automacao` | Caixa vazia |
| 3 | `mismatched_item_count is not null` | `sem_automacao` | Produto não corresponde |
| 4 | `access_key is null` | `sem_automacao` | Sem chave de acesso |
| 5 | piloto ativo e RV fora dele | `sem_automacao` | Fora do piloto |
| 6 | `fetch_attempts >= max_attempts` | `falha` | `return_invoice_last_error` |
| 7 | sem trava e `now() < return_invoice_grace_from + grace` | `carencia` | "Emissão em N min" |
| 8 | demais | `buscando` | tentativa n / max + último motivo |

**`flow_stage`** — o que a tela mostra:

| `status` | `flow_stage` |
|---|---|
| `processed` | `concluida` |
| `decided` | `decidida` |
| `awaiting_decision` | `nf_stage`, com `nf_ok` → `nf_pronta` |

Rótulos:

| `flow_stage` | Operador | Cliente |
|---|---|---|
| `carencia` | Em carência — emissão em N min | Buscando NF |
| `buscando` | Buscando NF (n/18) | Buscando NF |
| `falha` | Falha ao buscar NF + motivo | Falha ao buscar NF |
| `sem_automacao` | Sem NF automática + motivo | Em análise pela Logvale |
| `nf_pronta` | NF pronta — decidir | NF emitida — aguardando decisão |
| `decidida` | Decidida: \<decisão\> | Decidida: \<decisão\> |
| `concluida` | Concluída | Concluída |

O motivo técnico (`last_error`) **só aparece para operador e admin**. Ele é curto e nunca
leva trecho do corpo da resposta do ERP, que pode trazer dados do consumidor.

## 4. Regras de decisão do operador

| `nf_stage` | Estoque / Retirada / Reembalagem | Tratativa |
|---|---|---|
| `carencia`, `buscando` | bloqueado | bloqueado |
| `nf_ok` | liberado, sem anexo | liberado |
| `falha` | XML manual **obrigatório** | liberado, sem XML |
| `sem_automacao` (sem chave / fora do piloto) | XML manual **obrigatório** | liberado, sem XML |
| `sem_automacao` (Caixa vazia / não corresponde) | liberado, XML **opcional** | liberado |

Reenvio não aparece: é só da Blackskull. A regra fica numa função pura
(`lib/forever-flow.ts`), usada pelo modal **e** revalidada no servidor.

## 5. Fases de implementação

### Fase 0 — Preparação ✅
- [x] Correções de 03/12 commitadas (`de0387a`) + este plano (`2d4879b`).
- [x] Branch rebaseada na `main` (`062f918`, coluna "Nº NF Origem"), sem conflito.

### Fase A — Banco ✅

A `028` ainda não foi aplicada em nenhum banco, então foi **editada no lugar**. As outras
são novas.

**`028_millenium_return_invoice.sql` (editada)**
- [x] `returns.return_invoice_last_checked_at`, `returns.return_invoice_last_error`.
- [x] `returns.return_invoice_grace_from` (início da carência) + trigger `returns_millenium_tracking`
  (`BEFORE INSERT OR UPDATE OF access_key, depositor_id, item_count, mismatched_item_count, return_invoice_xml_url`):
  - no INSERT, a carência começa no `received_at`;
  - no UPDATE, quando um desses campos **muda de valor** e a emissão ainda não foi pedida
    (`return_invoice_requested_at is null`), a carência recomeça em `now()`. Cobre a chave
    informada depois (cliente ou operador/admin), a troca de depositante e a troca de estado;
  - devoluções antigas ficam com `null` = conta de `received_at` (sem backfill).
- [x] `returns.return_invoice_saved_at` (novo, não estava no plano): preenchido pela mesma trigger
  quando `return_invoice_xml_url` passa a ter valor, por qualquer caminho (worker, anexo, decisão).
  É a base dos tempos "recebimento→NF" e "NF→decisão" do dashboard.
- [x] `millenium_settings` (linha única): `active`, `depositor_id`, `since`, `grace_minutes` (10),
  `max_attempts` (18), `pilot_rvs`. Ativa exige depositante + virada (constraint).
  - RLS: **leitura para qualquer autenticado** (e não só equipe): o RLS do cliente em `returns` e
    as views rodam como o próprio usuário e precisam dela. Nada sensível.
  - Escrita só para gerente. O go-live é feito por SQL, sem tela.
- [x] `millenium_runs` + função `millenium_health()` → `never` / `stale` (última run há mais de
  30 min) / `failing` (última run ≥ 500 ou morreu) / `ok`, com `failingSince` e o motivo.
  Leitura só para operador e gerente.

**`029_decision_source_operator.sql` (nova, sozinha)**
- [x] `alter type decision_source add value if not exists 'operator'`.

**`030_forever_flow.sql` (nova)**
- [x] Duas views, ambas com `security_invoker = on`:
  - `returns_millenium`: devoluções no **escopo** da integração (depositante + virada),
    **ligada ou não**, com `in_flow`, `nf_stage`, `nf_reason`, `flow_stage`, `emission_at` e
    `millenium_max_attempts`. É a fila do worker, inclusive no ensaio com a integração desligada;
  - `returns_forever`: as mesmas, só com a integração ativa. É o que o app lê.
- [x] `is_forever_flow(depositor_id, received_at)`: SQL simples, sem `security definer`, para o
  planner poder embutir. A configuração já é legível por qualquer autenticado.
- [x] Policy `clients decide their returns` com `and not is_forever_flow(...)`.
- [x] `job_auto_decision()` e `returns_needing_warning` ignoram o fluxo Forever.
- [x] `get_admin_dashboard`: `awaiting.foreverFlow` (fora de vencidas / a vencer / no prazo /
  sem prazo e do quadro "Vencidas e a vencer") + `volume.*.decidedByOperator`.
- [x] `get_forever_dashboard(p_from, p_to)`: `settings`, `health`, `now` (estágios, NF pronta
  há > 24 h, falhas por motivo, fora da automação por motivo) e `period` (recebidas, NFs
  automáticas / manuais / sem NF, decisões, medianas recebimento→NF, NF→decisão, decisão→tratativa).

**Validação** ✅: harness em `supabase/harness/` (Postgres 16 em Docker + o mínimo do Supabase;
ver o README). Aplica **todas** as migrations 000→030 num banco novo e roda 77 cenários:
- estágios de cada caso;
- trigger da carência e de `saved_at`;
- piloto;
- índice único da emissão e a constraint de `active`;
- RLS: cliente Forever, outro cliente, operador, gerente e anon;
- jobs de 72h e de 48h;
- os dois dashboards e a saúde da integração.

Todos passam, e 028–030 podem ser reaplicadas sem erro.

### Fase B — Worker (`supabase/functions/millenium-return-invoice/`) ✅
- [x] Configuração lida de `millenium_settings`, não mais dos secrets.
  - Os secrets ficam só para o relay (`MILLENIUM_RELAY_URL`, `MILLENIUM_RELAY_TOKEN`, `MILLENIUM_BASIC_AUTH`) e para o `MILLENIUM_DRY_RUN`.
  - Sem depositante ou virada → `{"disabled":true}`. Com `active = false` também, **sem gravar run**;
    o ensaio (`DRY_RUN`) roda mesmo assim, lendo a fila pela view base `returns_millenium`.
- [x] Fila = `returns_millenium` com `nf_stage in ('carencia','buscando')`, **sem filtro de
  status** (D7), ordenada por menos tentativas e depois pelas mais antigas, até 200 por run.
  A regra de elegibilidade fica só no SQL: `isMilleniumCandidate`, `parseMilleniumSince`,
  `parseRvList`, `MILLENIUM_MAX_ATTEMPTS` e `MILLENIUM_ISSUE_GRACE_MINUTES` saíram do TS.
- [x] `planNextStep({ verdict, requestedAt, emissionAt, now })`: o `emission_at` vem pronto da
  view (início da carência + `grace_minutes`). **Mudança em relação ao plano:** o worker
  consulta o ERP (GET) **já durante a carência** e, se o XML existir, grava na hora. O teste no
  ERP real (03/12) mostrou que a NF de devolução costuma existir antes de a caixa chegar, então
  a emissão vira a exceção. Na carência sem XML, só registra a consulta (`carência antes da emissão`).
- [x] **Trava da emissão no banco** (`millenium_claim_issue`, seção 7 da `030`, só `service_role`):
  um update condicional que, no instante da gravação, confere de novo que a emissão não foi
  pedida, que a chave é a mesma que o worker leu e que a devolução continua em `buscando` na
  view (carência vencida, estado e piloto). Chave corrigida, estado trocado ou piloto mudado
  entre a leitura e o POST → não emite. `23505` no índice único = outra devolução com a mesma
  chave já pediu.
- [x] **Chave trocada antes da emissão** (trigger da `028`): zera tentativas e motivo e tira a NF
  **automática** achada pela chave antiga (`millenium/…`), que volta para a fila. XML anexado à
  mão fica.
- [x] Cada consulta grava `last_checked_at` e, quando há problema, `last_error` (motivo curto,
  `shortReason`, nunca trecho da resposta do ERP). Gravou o XML → `last_error = null`.
  Em espera depois do POST, o motivo do ERP (ex.: "o ERP respondeu 500 ao pedido de emissão")
  não é apagado pelo "aguardando o XML". O **400** quer dizer que a NFd já existe (TI, 2026-12-07):
  motivo "o ERP informou que a NF de devolução já existe; buscando o XML" e nova consulta na mesma run.
- [x] Cada run grava uma linha em `millenium_runs`: `http_status` (200 ok, 503 interrompida por
  relay/ERP/tempo, 500 erro interno ou secrets faltando), `stopped`, `stats` e `dry_run`.
  Runs com mais de 7 dias são apagadas no início de cada run.
- [x] Mantidos:
  - trava antes do POST e índice único por chave;
  - interpretação do `X-Relay-Error` (`not_delivered` solta a trava; `unknown` mantém e só espera o XML);
  - validação do XML (finNFe 4, cStat 100/150, chave de origem referenciada);
  - gravação condicional do XML (se alguém anexou um XML manual, o manual vence).
- [x] Trazido da Fase D: `milleniumAuto` desfeito no cliente, `MILLENIUM_*` fora de `lib/env.ts`
  e do `.env.example`; `submit-decision-millenium.test.ts` removido. Fica o ajuste "nunca gravar
  `null` em `return_invoice_xml_url`", com teste.

O tempo até a emissão fica entre 10 e 20 min depois de a chave entrar (carência + intervalo do
cron de 10 min). O XML chega numa run seguinte, conforme o ERP processar.

**Validação** ✅:
- harness SQL com 94 cenários (os da Fase A + trava da emissão + troca de chave);
- teste ponta a ponta do worker (`supabase/harness/worker/`, ver o README): o `index.ts` real
  rodando em Node com um shim do Deno, contra PostgREST + Postgres com todas as migrations, o
  **relay real** e um ERP falso. Cenários: NF já existente, emissão e XML na run seguinte,
  carência, caixa vazia / não corresponde / sem chave / fora do piloto, mesma chave em duas
  devoluções, duas runs ao mesmo tempo (uma emissão só), POST que chega sem resposta (não
  repete), ERP fora do ar (não consome tentativa), XML inválido, teto de tentativas, ensaio e
  integração desligada. Passou em duas execuções seguidas;
- 603 testes unitários, `tsc` e `lint` ok.

### Fase C — Operador ✅
- [x] Sidebar: item **Forever** em "Operação", depois de "Tratativas", só com
  `millenium_settings.active` (`readForeverSettings` no layout; erro ou tabela ausente → some).
- [x] Página `app/(operator)/operador/forever/`:
  - aviso no topo quando a integração está parada (`millenium_health()` → `healthAlert`): nunca
    rodou, sem execução há mais de 30 min, ou última execução interrompida, com o motivo;
  - 6 contadores clicáveis (`StatCard`): NF pronta, Falha, Sem NF automática, Em carência,
    Buscando NF, Decididas (aguardando tratativa). Concluídas ficam só no filtro;
  - tabela paginada (RV, Nº NF Origem, recebida em, estágio + detalhe, ações), filtro de estágio
    (padrão "Aguardando decisão": as mais antigas primeiro) e busca por RV com o scanner.
    Atualiza sozinha a cada 60 s, menos com um modal aberto;
  - detalhe do estágio (`operatorStageDetail`): "emissão em N min" na carência, "tentativa n/18 ·
    motivo" na busca, o motivo na falha e o porquê em "Sem NF automática";
  - ações: botões de decisão onde a regra libera; **Tentar de novo** em falha (também em
    decidida sem NF, D7); **Editar** / **Informar chave** (`EditReturnDialog`) enquanto aguarda e
    a emissão não foi pedida; download da NF de devolução quando existe.
- [x] **Mudança:** modal próprio do operador (`forever-decision-modal.tsx`) em vez de mover o
  `DecisionModal` do cliente, que fica intocado (Reenvio, PDFs). Mesmos visual e contagem de 2 s.
  O upload do XML manual usa `invoice-xmls/decisions/<id>/…`.
- [x] **Mudança:** os botões são os mesmos do cliente: **Estoque, Tratativa e Retirada**.
  Reembalagem não aparece (o cliente também não tem esse botão) e o servidor recusa.
  Tratativa aceita XML **opcional** em falha / sem chave / fora do piloto (a seção 4 dizia só
  "sem XML"). Não há "Anexar XML" separado: o anexo vai junto com a decisão.
- [x] Regras puras em `lib/forever-flow.ts` (`foreverXmlRule`, `canDecideForever`, rótulos do
  operador e do cliente, `healthAlert`), usadas pelo modal e revalidadas no servidor.
- [x] Ações em `app/(operator)/operador/forever/actions.ts`:
  - `getForeverReturnsAction`: lista + contagem por estágio + saúde, tudo pela view `returns_forever`;
  - `decideForeverReturnAction`: revalida papel, fluxo Forever, ainda aguardando, estágio e
    regra do XML. Grava `decided_by_type = 'operator'` e a chave do XML manual. Update
    condicional: com anexo, só se ainda não há NF; com "NF pronta", só se a NF ainda existe.
    Nenhuma linha → "a devolução mudou enquanto você decidia";
  - `retryForeverInvoiceAction`: só com `nf_stage = 'falha'`; zera tentativas e motivo
    (condicional ao número lido) e grava em `return_edits` ("Tentativas da NF: 18 → 0",
    campo novo `invoice_attempts`).
- [x] Quem decidiu: `DecisionSource` ganhou `'operator'` e `DECIDED_BY_LABELS.operator =
  'Operador (Logvale)'` (adiantado da Fase D). Tratativas (coluna "Decidido por" + detalhes),
  Minhas Devoluções e `/admin/devolucoes` mostram o selo "Operador" e "Operador: \<nome\>".
  Nas Tratativas o nome de quem decidiu que o RLS esconde do operador vem do service role, o que
  também corrige o nome do **cliente**, que aparecia "—" para o operador.
- [x] (resolvido na Fase F) A Visão geral do operador contava as devoluções Forever em
  "Aguardando cliente" (e o link levava a uma lista que as incluía).

**Validação** ✅: 643 testes (novos: `forever-flow.test.ts`, `forever-actions.test.ts` e casos
em `get-trativas.test.ts`), harness SQL com 99 cenários (seção O: o caminho das actions do
operador com o RLS real), `tsc`, `lint` e `build` ok. A tela não foi aberta no navegador: não há
Supabase local com as migrations 028–030.

### Fase D — Cliente ✅
- [x] `getClientReturnsAction`: `foreverStage` em cada pendente, lido de `returns_forever` (como o
  próprio cliente, RLS valendo) só para os ids da página. Erro ao ler a view → `null`, e quem
  barra é o servidor.
- [x] `returns-table` (pendentes): nas linhas do fluxo Forever, no lugar dos botões, o **badge do
  estágio** com o rótulo do cliente (`CLIENT_STAGE_LABELS`: "Buscando NF", "Falha ao buscar NF",
  "Em análise pela Logvale", "NF emitida — aguardando decisão"), "Decisão feita pela Logvale" e o
  download da NF de devolução assim que ela existe. "Sem prazo" no lugar da contagem; o aviso das
  72h some quando todas as linhas são sem prazo ou Forever. Sem motivo técnico para o cliente.
- [x] `submitDecisionAction`: recusa devolução do fluxo Forever ("Esta devolução é decidida pela
  Logvale"), depois das validações de entrada. O RLS já barrava, mas em silêncio (0 linhas e `ok`).
- [x] (feito na Fase B) `milleniumAuto` desfeito, `MILLENIUM_*` fora de `lib/env.ts`.
  Fica o ajuste "nunca gravar `null` em `return_invoice_xml_url`".
- [x] Notas Pendentes: continua aceitando a chave de devolução Forever (D4). Só textos: a
  decidida pela Logvale mostra "(pela Logvale)" e as descrições citam a Logvale.
- [x] Histórico: selo **"Logvale"** nas decisões do operador (ao lado do "Auto"); a exportação
  XLSX usa `DECIDED_BY_LABELS` ("Operador (Logvale)").

**Validação** ✅: 646 testes (novos: estágio Forever nas pendências, erro da view, recusa na
decisão do cliente), `tsc`, `lint` e `build` ok. Tela não aberta no navegador.

### Fase E — Edição (`lib/actions/edit-return.ts`, `lib/return-edit.ts`, `EditReturnDialog`) ✅
- [x] Com `return_invoice_requested_at` preenchido, travam **o que a emissão usou** — as mesmas
  colunas que reiniciam a carência na trigger: tipo de identificação + chave, depositante, nº de
  itens e os estados Caixa vazia / Produto não corresponde (`emissionLockedChanges`). No diálogo
  esses campos ficam desabilitados, com um aviso "NF pedida ao ERP em …"; no servidor a edição é
  recusada para operador **e** gestor, com a mensagem nomeando o que não pode mudar ("A NF de
  devolução já foi pedida ao ERP: não dá mais para alterar a chave de acesso e o depositante.").
  **Ajuste vs plano:** Bom ↔ Avaria (e quantos avariados), RV, CEP/código e cliente final seguem
  editáveis — não mexem na NF.
- [x] Corrida com o worker: quando a edição muda algo travável, o update leva
  `return_invoice_requested_at is null`; se a emissão for pedida entre a leitura e o update, 0
  linhas → "A devolução mudou enquanto você editava…" e nada vai para o histórico. (Todo update
  agora confere as linhas: antes, um update barrado pelo RLS respondia `ok`.)
- [x] Fluxo Forever não tem prazo: trocar para o depositante do fluxo (integração ativa + recebida a
  partir da virada — `foreverDepositorFor`, a mesma regra de `is_forever_flow()`) não pergunta
  "manter / reiniciar 72h" nem mexe em `decision_deadline_from`; o diálogo mostra "Fluxo Forever:
  sem prazo de 72h". Sair do fluxo para outro depositante continua perguntando.
  `readForeverSettings` passou a ler também `depositor_id` e `since`.
- [x] (feito na Fase A) Mudar chave, depositante ou estado dentro da carência reinicia a carência
  (trigger `returns_millenium_tracking`).
- [x] Aba Forever: "Editar" aparece em toda devolução aguardando (antes sumia depois da emissão),
  já que o diálogo trava sozinho o que não pode mudar.

**Validação** ✅: 664 testes (novos: `emissionLockedChanges`/mensagem, recusa para operador e
gestor, edição livre de RV/Avaria/cliente final após a emissão, condição do update e corrida,
depositante Forever sem pergunta de prazo, antes da virada/integração desligada pergunta,
`foreverDepositorFor`), `tsc`, `lint` e `build` ok. Sem mudança de SQL. Tela não aberta no navegador.

### Fase F — Admin ✅
- [x] Bloco **Fluxo Forever** em `/admin` (`getForeverDashboardAction` → `get_forever_dashboard`
  → `mapForeverDashboard` em `lib/admin-dashboard/forever.ts`, puro; componente
  `components/dashboard/forever-section.tsx`). Só aparece com `millenium_settings.active`; erro
  da RPC vira aviso dentro do bloco. Fica por último, abaixo da barra do período.
  - **Agora:** painel da integração (funcionando / parada / falhando, última execução, último
    sucesso, "ensaio" quando a run foi dry run, desde quando falha) + 6 cartões por estágio
    (os mesmos da aba do operador), cada um levando a `/admin/devolucoes?forever=<estágio>`;
    faixa âmbar "N com NF pronta há mais de 24h sem decisão"; painéis de falhas por motivo e
    de "sem NF automática" por motivo.
  - **No período:** recebidas (link para a lista), NF automática, NF anexada à mão, sem NF,
    medianas recebimento→NF, NF→decisão e decisão→tratativa, e decisões por tipo (cada uma
    leva à lista com `forever=all&decision=…&from&to`).
  - **Ajuste vs plano:** "tempos médios" são **medianas** (o que a RPC da 030 já calcula, igual
    ao resto do dashboard); o filtro de depositante do período não se aplica ao bloco.
  - Aviso no **topo** do dashboard quando a integração está parada/falhando, com link para o bloco.
- [x] Resto do dashboard: no quadro "Prazo das pendentes" entra o segmento **"Fluxo Forever
  (operador decide)"** (`awaiting.foreverFlow`, link `forever=awaiting`); o KPI "Decididas
  pelo cliente" mostra "+ N pelo operador (Forever)" e a taxa de auto-decisão passa a contar
  as decisões do operador no total; "Decisões no período" cita o operador.
- [x] `/admin/devolucoes`: filtro `forever=` em `lib/admin-returns-filters.ts` — um
  `flow_stage`, `awaiting` (os 5 estágios aguardando) ou `all` — com chip removível
  ("Forever: NF pronta"). Com ele a lista lê a **view `returns_forever`**, que tem as mesmas
  colunas e relações de `returns` (embeds de depositante, perfis e fotos conferidos no
  PostgREST v12 do harness). O filtro `deadline=…` exclui o fluxo Forever com
  `notForeverFlowFilter` (o contrário de `is_forever_flow`, expressão conferida no PostgREST).
- [x] Relatórios XLSX: "Decidido por: Operador (Logvale)" na aba detalhada (já vinha de
  `DECIDED_BY_LABELS`); no **Resumo**, bloco "Quem decidiu" (Cliente / Automático (72h) /
  Operador (Logvale)); na aba **Por depositante**, coluna "Pelo operador".
- [x] Visão geral do operador: "Aguardando cliente" e "Sem chave de acesso" deixam o fluxo
  Forever de fora, e o escopo "Todas aguardando decisão" de Minhas Devoluções também (a
  descrição avisa que elas ficam na aba Forever) — o número clicado continua batendo com a lista.

**Validação** ✅: 688 testes (novos: filtro `forever=` e chip, prazo sem Forever, mapeamento
das duas RPCs, action do bloco, "Quem decidiu" no XLSX, exclusão do Forever na home e em
Minhas Devoluções), 99 cenários SQL, `tsc`, `lint` e `build` ok. Sem mudança de SQL. Tela não
aberta no navegador.

### Fase G — Testes e documentação ✅
- [x] Vitest — escritos junto com cada fase (B–F):
  - `lib/forever-flow.ts`: rótulos e regras de decisão da seção 4;
  - `planNextStep`: carência a partir do `emission_at` da view;
  - `decideForeverReturnAction`: papel, estágio, XML obrigatório/opcional, `decided_by_type`;
  - `retryForeverInvoiceAction`;
  - `submitDecisionAction` recusando o fluxo Forever;
  - bloqueio de edição depois da emissão;
  - `mapAdminDashboard` e `mapForeverDashboard`.
- [x] SQL validado no Postgres local: harness com 99 cenários (Fases A e C).
- [x] Teste ponta a ponta do worker contra PostgREST + Postgres + relay real + ERP falso,
  com a view e com `millenium_settings` (Fase B), repetido no fim da Fase G (2026-12-04): 40 verificações, passou em duas execuções
  seguidas; harness SQL de novo com os 99 cenários.
- [x] `tsc`, `lint` e testes completos (688) no fim da Fase G; `build` ok na Fase F (só docs depois).
- [x] Docs:
  - `docs/MILLENIUM.md` reescrito: contexto e decisões do fluxo Forever, componentes 028–030,
    `millenium_settings`, estágios e fila pela view, carência de 10 min (GET já na carência),
    emissão por `millenium_claim_issue`, "Quem decide" no lugar de "Na decisão", edição travada,
    saúde da integração, secrets (só os do relay + `DRY_RUN`) e go-live com os passos da seção 6.
    As seções de infraestrutura (IP fixo, arquitetura, API, endpoint, relay, runbook, pendências
    com a TI) e o texto do `DFeReferenciado` da outra sessão ficaram como estavam;
  - `docs/JOBS.md`: o job de 72h e o aviso de 48h ignoram o fluxo Forever;
  - `.env.example`: `MILLENIUM_*` já tinham saído na Fase B (só um comentário apontando para a tabela);
  - `CLAUDE.md` local, no merge: texto pronto na seção 8 abaixo;
  - manual: rascunho em `docs/MANUAL-FOREVER.md`, com os trechos HTML para colar no go-live
    (capturas 20–23 a tirar). Fica fora do manual público até lá porque ele vai ao ar no merge.
- [x] Risco novo documentado: desligar (`active = false`) com devoluções no fluxo as devolve ao
  cliente com as 72h contadas do recebimento — o job pode auto-decidir as mais antigas.

## 6. Go-live (atualiza a Fase 3 de `docs/MILLENIUM.md`)

1. **Relay**: atualizar o `relay.js` no Lightsail (`sudo ./setup.sh relay.logvalebr.com.br`)
   e conferir com `./consulta.sh <chave sem devolução>` que o ERP responde 2xx sem XML.
2. **Banco**: `supabase db push` (028–031), com `millenium_settings.active = false`. Faz isso
   **antes** do merge: o app passa a ler `returns_forever`.
3. **Secrets**: só `MILLENIUM_RELAY_URL`, `MILLENIUM_RELAY_TOKEN` e `MILLENIUM_BASIC_AUTH`.
   Deploy da function + cron `*/10`.
4. **Merge** na `main`, que faz o deploy na Vercel. Com `active = false` nada muda para ninguém.
5. **Ensaio** (sem efeito):
   - `MILLENIUM_DRY_RUN=1` e `settings.since` = uma data recente, com `active` ainda `false`;
   - chamar a function à mão por 1–2 dias e conferir nos logs o que ela EMITIRIA ou GRAVARIA.
6. **Avisar o cliente** da mudança: a partir da virada, a Logvale decide as devoluções Forever.
7. **Piloto**:
   - sem `DRY_RUN`; `since = now()`, `pilot_rvs = '{RV…}'` e `active = true`;
   - a partir daqui **todas** as devoluções Forever novas são decididas pelo operador. Só as do piloto têm NF automática; as outras ficam em "Sem NF automática — fora do piloto" e o operador anexa o XML do robô antigo;
   - a chave do piloto **não pode** estar na planilha do robô.

   Conferir:
   - log `[millenium]`;
   - XML no bucket e colunas preenchidas;
   - estágios na aba Forever e na tela do cliente;
   - decisão sem anexo;
   - download `<RV>-nf-devolucao.xml`.
8. **Liberar para todas e desligar o robô antigo no mesmo momento**: primeiro o robô (ninguém mais
   lança chave na planilha), depois `pilot_rvs = '{}'` — com os dois ligados, os dois podem emitir
   para a mesma chave.
9. Revogar os links públicos do Drive.

## 7. Riscos e pontos de atenção

- **Efeito fiscal**: continua no máximo uma emissão por chave. As salvaguardas da integração não mudam.
- **View sem `security_invoker`** vazaria dados entre clientes: é obrigatório e está coberto no teste SQL.
- **Integração parada** não consome tentativas: é o aviso por `millenium_runs` que torna isso visível.
- **Piloto**: durante o piloto o operador decide **todas** as devoluções Forever novas, inclusive as sem NF automática. A equipe precisa saber anexar o XML do robô nesse período.
- **Troca de depositante para Forever** numa devolução já recebida, com `received_at >= since`: ela passa ao fluxo Forever. Se tiver chave, a carência de 10 min começa na edição.
- **Desligar com devoluções no fluxo** (`active = false`): elas voltam ao cliente com as 72h contadas do recebimento, e o job pode auto-decidir as mais antigas (e o aviso de 48h disparar) logo em seguida. Desligar com a aba Forever vazia, ou avisar o cliente antes.
- **TI da Forever** (2026-12-07): o ERP nunca emite duas NFd para a mesma NF de saída (400 na 2ª) e o SAC emite NFd à mão. **Pendentes:** devolução parcial (a mais importante), resposta/tempo da emissão, significado do `xml: null`, HTTPS, homologação.

## 8. Texto para o `CLAUDE.md` (aplicar no merge)

O `CLAUDE.md` não é versionado neste worktree: no merge, aplicar no `CLAUDE.md`
local os trechos abaixo (em inglês, como o resto do arquivo).

**Route Groups and Roles** — no item `app/(operator)/operador/`, depois de "Tratativas (…)":

> + the **Forever** tab (`/operador/forever`, only while `millenium_settings.active`), where the operator decides the Forever returns once the automatic return NF is ready — see *Forever flow* below

No item `app/(client)/cliente/`, ao fim:

> Forever-flow returns show their stage badge instead of the decision buttons (the client only follows them).

No item `app/(manager)/admin/`, na lista de filtros de `/admin/devolucoes`:

> `forever=<flow_stage>|awaiting|all` (reads the `returns_forever` view)

**Business Logic** — novo parágrafo depois de *Multiple CNPJs per depositor*:

> **Forever flow + Millenium return NF (migrations `028`–`030`, `docs/MILLENIUM.md`):** for the Forever depositor, returns received from the switch-over date on are decided by the **operator**, not the client, and their return NF is issued/fetched automatically from the depositor's ERP (Millenium) by the `millenium-return-invoice` Edge Function. Config lives only in the single-row table `millenium_settings` (`active`, `depositor_id`, `since`, `grace_minutes` = 10, `max_attempts` = 18, `pilot_rvs`) — no app env var; `is_forever_flow(depositor_id, received_at)` (active + depositor + `received_at >= since`) is the rule used by RLS, the 72h job, the 48h view, the dashboards and the app (`foreverDepositorFor`, `notForeverFlowFilter` in `lib/forever-flow.ts`). The stage is never stored: the `security_invoker` views `returns_millenium` (integration scope, on or off — the worker queue) and `returns_forever` (= in flow; what the app reads) compute `nf_stage` (`nf_ok` / `sem_automacao` + `nf_reason` / `falha` / `carencia` / `buscando`) and `flow_stage` (adds `nf_pronta` / `decidida` / `concluida`). Every key gets a 10-min grace period (`return_invoice_grace_from`, restarted by the `returns_millenium_tracking` trigger when key/depositor/item count/mismatch change before emission); the worker GETs the ERP even during grace, and only after it POSTs `DEVOLUCAOINTEGRAL` — at most once per key (fiscal effect): `millenium_claim_issue` RPC + unique index on `return_invoice_requested_key`, never retroactive (`since`). Caixa vazia / Produto não corresponde / no key / outside the pilot are `sem_automacao`. The operator decides at `/operador/forever` (`decideForeverReturnAction`, `decided_by_type = 'operator'`, label "Operador (Logvale)"; Estoque/Tratativa/Retirada only; XML rule per stage in `foreverXmlRule`: none when `nf_ok`, required for Estoque/Retirada on `falha` / no key / pilot, optional otherwise; blocked during grace/fetch) and can "Tentar de novo" on `falha` (`retryForeverInvoiceAction`, logged in `return_edits`). The client only sees the stage (`CLIENT_STAGE_LABELS`); `submitDecisionAction` and the `clients decide their returns` policy refuse Forever returns. Once `return_invoice_requested_at` is set, `updateReturnAction` refuses changing identifier/key, depositor, item count and the empty/mismatch states (`emissionLockedChanges`), and the `returns_millenium_guard` trigger (`031`) enforces the same in the database for API users (`authenticated`/`anon`), who also can never set or clear the emission lock (only the worker's service role can); moving a return into the flow never asks about the 72h deadline. Each worker run writes `millenium_runs`; `millenium_health()` (`never`/`stale` > 30 min/`failing`/`ok`) drives the "integration stopped" alert on the Forever tab and the admin dashboard, whose "Fluxo Forever" block comes from the RPC `get_forever_dashboard` (`mapForeverDashboard`, `lib/admin-dashboard/forever.ts`). "Aguardando cliente", the deadline filters and the "Todas aguardando decisão" scope exclude the flow. Turning `active` off sends in-flow returns back to the client **with the 72h deadline counted from `received_at`**.

**Integrations** — novo item:

> - **Millenium ERP (Forever)** (`supabase/functions/millenium-return-invoice/`, pure helpers in `supabase/functions/_shared/millenium.ts`): the ERP only accepts an allowlisted IP, so calls go through a thin relay on an AWS Lightsail static IP (`infra/millenium-relay/`, Caddy + Node). Secrets only in Supabase: `MILLENIUM_RELAY_URL`, `MILLENIUM_RELAY_TOKEN`, `MILLENIUM_BASIC_AUTH` (the ERP credential never goes in any file) + optional `MILLENIUM_DRY_RUN=1` (GET-only rehearsal, runs even with `active = false`).

**Background Jobs** — no item das Edge Functions:

> `supabase/functions/millenium-return-invoice/` (every 10 min, pg_cron with `timeout_milliseconds := 120000`; only accepts the service-role key — 401 otherwise, since `verify_jwt` alone lets the public anon key through; `{"disabled":true}` while `millenium_settings.active = false`). The 72h auto-decision and the 48h warning skip the Forever flow (`030`).

**Key Database Tables** — ao fim da lista de migrations:

> the Millenium columns on `returns` (`return_invoice_requested_at/_key`, `_fetch_attempts`, `_last_checked_at`, `_last_error`, `_grace_from`, `_saved_at`), `millenium_settings`, `millenium_runs` + `millenium_health()` in `028_millenium_return_invoice.sql`; `decision_source` `'operator'` in `029`; the `returns_millenium` / `returns_forever` views, `is_forever_flow()`, `millenium_claim_issue()` and `get_forever_dashboard` in `030_forever_flow.sql`; the `returns_millenium_guard` trigger in `031_millenium_guard.sql`.

**Testing Setup** — nova frase:

> `supabase/harness/` runs every migration on a throwaway Postgres 16 in Docker (`run.sh`, SQL scenarios incl. RLS) and an end-to-end test of the Millenium worker against PostgREST + the real relay + a fake ERP (`worker/e2e.mjs`) — see its README.

**Project Docs** — novos itens:

> - `docs/MILLENIUM.md` — Millenium ERP integration + Forever flow (relay, queue, emission safeguards, go-live)
> - `docs/PLANO-FLUXO-FOREVER.md` — Forever flow plan and phase log
