-- =====================================================================
-- Integração Millenium (Forever) — NF de devolução automática
--
-- A Edge Function millenium-return-invoice (cron a cada 10 min) busca no
-- ERP Millenium o XML da NF de devolução das devoluções da Forever recebidas
-- com chave de acesso e o grava em return_invoice_xml_url. Ver
-- docs/MILLENIUM.md e docs/PLANO-FLUXO-FOREVER.md. O fluxo em que o operador
-- decide (views, RLS, jobs) fica na 030.
--
-- returns:
--   return_invoice_requested_at / return_invoice_requested_key: a TRAVA da
--     emissão (o POST DEVOLUCAOINTEGRAL EMITE a NF na Sefaz — efeito fiscal).
--     A function grava as duas ANTES do POST, num update condicional
--     (`requested_at is null`), e só as limpa quando tem certeza de que o POST
--     não chegou ao ERP. O índice único em requested_key impede duas
--     devoluções com a mesma chave (dois volumes da mesma NF) de dispararem
--     duas emissões para o mesmo IDNFE.
--   return_invoice_fetch_attempts: runs sem XML. Ao atingir
--     millenium_settings.max_attempts a devolução vai para "Falha ao buscar NF".
--   return_invoice_last_checked_at / return_invoice_last_error: última
--     consulta ao ERP e o motivo curto do último problema (só para operador e
--     admin; nunca leva trecho da resposta do ERP).
--   return_invoice_grace_from: início da carência antes da emissão (trigger
--     abaixo). null = conta de received_at.
--   return_invoice_saved_at: quando a NF de devolução foi gravada (worker ou
--     anexo manual) — base dos tempos do dashboard (trigger abaixo).
--
-- millenium_settings: a configuração da integração e do fluxo Forever, numa
--   linha só. Fonte ÚNICA para o worker, o app, os jobs e o RLS (antes ficava
--   duplicada em envs da Vercel e secrets do Supabase).
-- millenium_runs: uma linha por execução do worker — é o que permite avisar
--   "integração parada" (relay/ERP fora não consome tentativas, de propósito).
-- =====================================================================

-- ─── returns ─────────────────────────────────────────────────────────────

alter table returns add column if not exists return_invoice_requested_at    timestamptz;
alter table returns add column if not exists return_invoice_requested_key   text;
alter table returns add column if not exists return_invoice_fetch_attempts  int not null default 0;
alter table returns add column if not exists return_invoice_last_checked_at timestamptz;
alter table returns add column if not exists return_invoice_last_error      text;
alter table returns add column if not exists return_invoice_grace_from      timestamptz;
alter table returns add column if not exists return_invoice_saved_at        timestamptz;

comment on column returns.return_invoice_requested_at is
  'Millenium: quando a emissão da NF de devolução foi pedida ao ERP (trava; nunca repetir).';
comment on column returns.return_invoice_requested_key is
  'Millenium: chave de acesso usada na emissão (índice único — uma emissão por chave).';
comment on column returns.return_invoice_fetch_attempts is
  'Millenium: runs do worker sem XML. No teto (millenium_settings.max_attempts) = falha.';
comment on column returns.return_invoice_last_checked_at is
  'Millenium: última consulta ao ERP.';
comment on column returns.return_invoice_last_error is
  'Millenium: motivo curto do último problema (null quando a NF foi gravada).';
comment on column returns.return_invoice_grace_from is
  'Millenium: início da carência antes da emissão (null = received_at).';
comment on column returns.return_invoice_saved_at is
  'Quando return_invoice_xml_url foi preenchido (worker ou anexo manual).';

-- Uma emissão por chave de acesso, no máximo.
create unique index if not exists uq_returns_millenium_requested_key
  on returns (return_invoice_requested_key)
  where return_invoice_requested_key is not null;

-- Fila da integração: com chave de acesso e ainda sem NF de devolução.
create index if not exists idx_returns_millenium_pending
  on returns (received_at)
  where return_invoice_xml_url is null
    and access_key is not null;

-- Carência e data da NF, mantidas pelo banco para valer para TODOS os
-- caminhos de escrita (recebimento, chave informada pelo cliente, edição do
-- operador/admin, decisão, worker):
--   * a carência (re)começa sempre que muda algo que decide a emissão —
--     chave, depositante, quantidade ou "não corresponde" — enquanto a
--     emissão não foi pedida. Assim, uma devolução que ENTRA na fila (chave
--     informada depois, depositante trocado para Forever, Caixa vazia
--     corrigida para Bom) ganha a carência inteira para conferência;
--   * chave trocada antes da emissão zera tentativas/motivo e tira a NF
--     automática achada pela chave antiga;
--   * return_invoice_saved_at acompanha return_invoice_xml_url.
create or replace function returns_millenium_tracking()
returns trigger
language plpgsql
as $$
begin
  if tg_op = 'INSERT' then
    new.return_invoice_grace_from := coalesce(new.return_invoice_grace_from, new.received_at);
    if new.return_invoice_xml_url is not null then
      new.return_invoice_saved_at := coalesce(new.return_invoice_saved_at, now());
    end if;
    return new;
  end if;

  if new.return_invoice_requested_at is null and (
       new.access_key            is distinct from old.access_key
    or new.depositor_id          is distinct from old.depositor_id
    or new.item_count            is distinct from old.item_count
    or new.mismatched_item_count is distinct from old.mismatched_item_count
  ) then
    new.return_invoice_grace_from := now();
  end if;

  -- Chave nova (corrigida ou informada depois) com a emissão ainda não
  -- pedida: o que foi apurado com a chave antiga deixa de valer — as
  -- tentativas recomeçam e uma NF AUTOMÁTICA achada pela chave antiga (o
  -- worker consulta já na carência) sai da devolução, que volta para a fila.
  -- XML anexado à mão fica.
  if new.access_key is distinct from old.access_key and new.return_invoice_requested_at is null then
    new.return_invoice_fetch_attempts := 0;
    new.return_invoice_last_error     := null;
    if old.return_invoice_xml_url like 'millenium/%'
       and new.return_invoice_xml_url is not distinct from old.return_invoice_xml_url then
      new.return_invoice_xml_url := null;
      new.return_invoice_key     := null;
    end if;
  end if;

  if new.return_invoice_xml_url is distinct from old.return_invoice_xml_url then
    new.return_invoice_saved_at := case when new.return_invoice_xml_url is null then null else now() end;
  end if;

  return new;
end;
$$;

drop trigger if exists returns_millenium_tracking on returns;
create trigger returns_millenium_tracking
  before insert or update of access_key, depositor_id, item_count, mismatched_item_count, return_invoice_xml_url
  on returns
  for each row execute function returns_millenium_tracking();

-- ─── millenium_settings ──────────────────────────────────────────────────

create table if not exists millenium_settings (
  id            boolean primary key default true check (id),
  -- Liga o fluxo Forever (operador decide; cliente, 72h e aviso de 48h fora)
  -- e o worker em modo real. Desligado, o worker só roda em ensaio.
  active        boolean     not null default false,
  depositor_id  uuid        references depositors(id),
  -- Data de virada: só devoluções recebidas a partir dela entram no fluxo e
  -- na automação (a emissão tem efeito fiscal — nunca retroativa).
  since         timestamptz,
  grace_minutes int         not null default 10 check (grace_minutes between 0 and 1440),
  max_attempts  int         not null default 18 check (max_attempts between 1 and 1000),
  -- Piloto: só estas RVs (MAIÚSCULAS) têm NF automática. Vazio = todas.
  pilot_rvs     text[]      not null default '{}',
  constraint millenium_settings_active_complete
    check (not active or (depositor_id is not null and since is not null))
);

comment on table millenium_settings is
  'Configuração da integração Millenium e do fluxo Forever (linha única). Ver docs/MILLENIUM.md.';

insert into millenium_settings (id) values (true) on conflict (id) do nothing;

alter table millenium_settings enable row level security;

-- Leitura para qualquer usuário autenticado: o RLS de returns (cliente
-- decidindo) e as views da 030 rodam como o próprio usuário e precisam dela.
-- Nada sensível: depositante, data de virada, carência, teto e piloto.
drop policy if exists "authenticated read millenium settings" on millenium_settings;
create policy "authenticated read millenium settings" on millenium_settings
  for select using (auth.uid() is not null);

drop policy if exists "managers update millenium settings" on millenium_settings;
create policy "managers update millenium settings" on millenium_settings
  for update using (is_manager()) with check (is_manager());

-- ─── millenium_runs ──────────────────────────────────────────────────────

create table if not exists millenium_runs (
  id          bigint generated always as identity primary key,
  started_at  timestamptz not null default now(),
  finished_at timestamptz,
  -- Status HTTP que a function devolveu: 200 ok · 503 interrompida por
  -- relay/ERP/credencial · 500 erro interno. null = em andamento ou morreu.
  http_status int,
  -- Motivo de a run ter parado antes do fim (null = percorreu a fila).
  stopped     text,
  stats       jsonb   not null default '{}'::jsonb,
  dry_run     boolean not null default false
);

create index if not exists idx_millenium_runs_started on millenium_runs (started_at desc);

alter table millenium_runs enable row level security;

-- Só leitura para a equipe; quem grava é o worker (service role).
drop policy if exists "staff read millenium runs" on millenium_runs;
create policy "staff read millenium runs" on millenium_runs
  for select using (is_operator() or is_manager());

-- Saúde da integração, a partir das últimas runs:
--   never   — nenhuma run registrada;
--   stale   — a última run começou há mais de 30 min (cron parado);
--   failing — a última run foi interrompida (>= 500) ou morreu sem terminar;
--   ok      — o resto.
-- failingSince = a primeira run depois da última run boa (com problema).
-- Roda como quem chama (RLS de millenium_runs: operador e gerente).
create or replace function public.millenium_health()
returns jsonb
language sql
stable
as $$
  with last_run as (
    select * from public.millenium_runs order by started_at desc limit 1
  ),
  last_ok as (
    select max(started_at) as at
    from public.millenium_runs
    where http_status between 200 and 499
  ),
  failing_since as (
    select min(r.started_at) as at
    from public.millenium_runs r, last_ok
    where r.started_at > coalesce(last_ok.at, '-infinity'::timestamptz)
  )
  select jsonb_build_object(
    'status', case
      when lr.id is null                                 then 'never'
      when lr.started_at < now() - interval '30 minutes' then 'stale'
      when lr.http_status >= 500
        or (lr.http_status is null and lr.started_at < now() - interval '5 minutes')
                                                         then 'failing'
      else 'ok'
    end,
    'lastRunAt',    lr.started_at,
    'lastStatus',   lr.http_status,
    'lastStopped',  lr.stopped,
    'lastDryRun',   lr.dry_run,
    'lastOkAt',     lo.at,
    'failingSince', fs.at
  )
  from (select 1) one
  left join last_run lr on true
  cross join last_ok lo
  cross join failing_since fs
$$;

revoke all on function public.millenium_health() from public, anon;
grant execute on function public.millenium_health() to authenticated;
