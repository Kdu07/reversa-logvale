\set ON_ERROR_STOP 1
\set QUIET 1
set client_min_messages = warning;

create or replace function pg_temp.eq(label text, got anyelement, expected anyelement) returns void language plpgsql as $$
begin
  if got is distinct from expected then
    raise exception 'FALHOU %: obtido=% esperado=%', label, got, expected;
  end if;
  raise warning 'ok  %', label;
end $$;

-- ─── Dados ───────────────────────────────────────────────────────────────
insert into auth.users (id) values
  ('aaaaaaaa-0000-0000-0000-000000000001'), ('aaaaaaaa-0000-0000-0000-000000000002'),
  ('aaaaaaaa-0000-0000-0000-000000000003'), ('aaaaaaaa-0000-0000-0000-000000000004');
insert into profiles (id, role, full_name) values
  ('aaaaaaaa-0000-0000-0000-000000000001', 'manager',  'Gerente'),
  ('aaaaaaaa-0000-0000-0000-000000000002', 'operator', 'Operador'),
  ('aaaaaaaa-0000-0000-0000-000000000003', 'client',   'Cliente Forever'),
  ('aaaaaaaa-0000-0000-0000-000000000004', 'client',   'Cliente X');
insert into depositors (id, cnpj, razao_social) values
  ('dddddddd-0000-0000-0000-00000000000f', '11111111000111', 'FOREVER'),
  ('dddddddd-0000-0000-0000-0000000000aa', '22222222000122', 'OUTRO');
insert into client_depositors values
  ('aaaaaaaa-0000-0000-0000-000000000003', 'dddddddd-0000-0000-0000-00000000000f'),
  ('aaaaaaaa-0000-0000-0000-000000000004', 'dddddddd-0000-0000-0000-0000000000aa');

create or replace function pg_temp.k(n int) returns text language sql as $$ select lpad(n::text, 44, '0') $$;
create or replace function pg_temp.mk(p_rv text, p_dep text, p_age interval, p_key int, p_items int default 1)
returns void language sql as $$
  insert into returns (identifier_type, access_key, rv, item_count, damaged_item_count, depositor_id, received_at, received_by)
  values ('access_key', pg_temp.k(p_key), p_rv, p_items, 0,
          case p_dep when 'F' then 'dddddddd-0000-0000-0000-00000000000f'::uuid else 'dddddddd-0000-0000-0000-0000000000aa'::uuid end,
          now() - p_age, 'aaaaaaaa-0000-0000-0000-000000000002')
$$;

select pg_temp.mk('RV-OLD',     'F', '11 days', 1);
select pg_temp.mk('RV-OLD2',    'F', '11 days', 17);
select pg_temp.mk('RV-GRACE',   'F', '0',       2, 2);
select pg_temp.mk('RV-SEARCH',  'F', '1 hour',  3);
select pg_temp.mk('RV-REQ',     'F', '2 min',   4);
select pg_temp.mk('RV-FAIL',    'F', '5 hours', 5);
select pg_temp.mk('RV-OK',      'F', '3 hours', 8);
select pg_temp.mk('RV-ANCIENT', 'F', '5 days',  9);
select pg_temp.mk('RV-DEC',     'F', '2 days',  10);
select pg_temp.mk('RV-PROC',    'F', '3 days',  11);
select pg_temp.mk('RV-X',       'X', '5 days',  12);
select pg_temp.mk('RV-XWARN',   'X', '60 hours', 13);
select pg_temp.mk('RV-FWARN',   'F', '60 hours', 14);
select pg_temp.mk('RV-TRIG',    'F', '2 hours', 18);
insert into returns (identifier_type, access_key, rv, item_count, damaged_item_count, depositor_id, received_at, received_by)
values ('access_key', pg_temp.k(6), 'RV-EMPTY', 0, 0, 'dddddddd-0000-0000-0000-00000000000f', now() - interval '1 hour', 'aaaaaaaa-0000-0000-0000-000000000002');
insert into returns (identifier_type, access_key, rv, item_count, damaged_item_count, mismatched_item_count, mismatch_description, depositor_id, received_at, received_by)
values ('access_key', pg_temp.k(7), 'RV-MIS', 2, 0, 1, 'veio outro produto', 'dddddddd-0000-0000-0000-00000000000f', now() - interval '1 hour', 'aaaaaaaa-0000-0000-0000-000000000002');
insert into returns (identifier_type, postal_code, rv, item_count, damaged_item_count, depositor_id, received_at, received_by)
values ('postal_code', '01001000', 'RV-NOKEY', 1, 0, 'dddddddd-0000-0000-0000-00000000000f', now() - interval '1 hour', 'aaaaaaaa-0000-0000-0000-000000000002');

update returns set return_invoice_requested_at = now() - interval '1 min', return_invoice_requested_key = pg_temp.k(4) where rv = 'RV-REQ';
update returns set return_invoice_fetch_attempts = 18, return_invoice_last_error = 'o ERP respondeu 500 na consulta' where rv = 'RV-FAIL';
update returns set return_invoice_xml_url = 'millenium/ok.xml' where rv = 'RV-OK';
update returns set status = 'decided', decision = 'store_for_handling', decided_at = now() where rv = 'RV-DEC';
update returns set status = 'processed', decision = 'discard', decided_at = now() - interval '1 day',
  processed_at = now(), processed_by = 'aaaaaaaa-0000-0000-0000-000000000002' where rv = 'RV-PROC';

-- ─── A. Integração configurada, mas DESLIGADA ────────────────────────────
update millenium_settings set depositor_id = 'dddddddd-0000-0000-0000-00000000000f', since = now() - interval '10 days';

select pg_temp.eq('A1 trigger: carência começa no recebimento',
  (select return_invoice_grace_from = received_at from returns where rv = 'RV-SEARCH'), true);
select pg_temp.eq('A2 escopo = Forever desde a virada', (select count(*) from returns_millenium), 13::bigint);
select pg_temp.eq('A3 pré-virada fora do escopo', (select count(*) from returns_millenium where rv in ('RV-OLD','RV-OLD2','RV-X')), 0::bigint);
select pg_temp.eq('A4 desligada: in_flow falso', (select bool_or(in_flow) from returns_millenium), false);
select pg_temp.eq('A5 desligada: returns_forever vazia', (select count(*) from returns_forever), 0::bigint);
select pg_temp.eq('A6 desligada: is_forever_flow falso', is_forever_flow('dddddddd-0000-0000-0000-00000000000f', now()), false);
select pg_temp.eq('A7 desligada: aviso 48h inclui Forever', (select count(*) from returns_needing_warning where rv = 'RV-FWARN'), 1::bigint);

-- ─── B. Ligada ───────────────────────────────────────────────────────────
update millenium_settings set active = true;
select pg_temp.eq('B1 ligada: returns_forever = escopo', (select count(*) from returns_forever), 13::bigint);
select pg_temp.eq('B2 is_forever_flow (Forever, hoje)',     is_forever_flow('dddddddd-0000-0000-0000-00000000000f', now()), true);
select pg_temp.eq('B3 is_forever_flow (Forever, pré-virada)', is_forever_flow('dddddddd-0000-0000-0000-00000000000f', now() - interval '11 days'), false);
select pg_temp.eq('B4 is_forever_flow (outro depositante)', is_forever_flow('dddddddd-0000-0000-0000-0000000000aa', now()), false);

select pg_temp.eq('S1 RV-GRACE carência',  (select nf_stage || '/' || flow_stage from returns_forever where rv = 'RV-GRACE'), 'carencia/carencia');
select pg_temp.eq('S2 RV-GRACE emissão em +10 min', (select emission_at = received_at + interval '10 min' from returns_forever where rv = 'RV-GRACE'), true);
select pg_temp.eq('S3 RV-SEARCH buscando', (select flow_stage from returns_forever where rv = 'RV-SEARCH'), 'buscando');
select pg_temp.eq('S4 RV-REQ travada = buscando (sem carência)', (select flow_stage from returns_forever where rv = 'RV-REQ'), 'buscando');
select pg_temp.eq('S5 RV-FAIL falha', (select flow_stage from returns_forever where rv = 'RV-FAIL'), 'falha');
select pg_temp.eq('S6 RV-EMPTY', (select flow_stage || '/' || nf_reason from returns_forever where rv = 'RV-EMPTY'), 'sem_automacao/caixa_vazia');
select pg_temp.eq('S7 RV-MIS',   (select flow_stage || '/' || nf_reason from returns_forever where rv = 'RV-MIS'),   'sem_automacao/nao_corresponde');
select pg_temp.eq('S8 RV-NOKEY', (select flow_stage || '/' || nf_reason from returns_forever where rv = 'RV-NOKEY'), 'sem_automacao/sem_chave');
select pg_temp.eq('S9 RV-OK nf_pronta', (select nf_stage || '/' || flow_stage from returns_forever where rv = 'RV-OK'), 'nf_ok/nf_pronta');
select pg_temp.eq('S10 RV-DEC decidida', (select flow_stage from returns_forever where rv = 'RV-DEC'), 'decidida');
select pg_temp.eq('S11 RV-PROC concluída', (select flow_stage from returns_forever where rv = 'RV-PROC'), 'concluida');
select pg_temp.eq('S12 RV-OK saved_at preenchido', (select return_invoice_saved_at is not null from returns where rv = 'RV-OK'), true);

-- Trigger da carência
update returns set return_invoice_grace_from = now() - interval '1 day' where rv in ('RV-NOKEY', 'RV-REQ', 'RV-TRIG');
update returns set access_key = pg_temp.k(15) where rv = 'RV-NOKEY';
select pg_temp.eq('T1 chave informada depois reinicia a carência', (select flow_stage from returns_forever where rv = 'RV-NOKEY'), 'carencia');
update returns set access_key = pg_temp.k(16) where rv = 'RV-REQ';
select pg_temp.eq('T2 emissão já pedida: carência não reinicia', (select return_invoice_grace_from < now() - interval '23 hours' from returns where rv = 'RV-REQ'), true);
update returns set item_count = 1 where rv = 'RV-TRIG';
select pg_temp.eq('T3 coluna listada sem mudar valor não reinicia', (select return_invoice_grace_from < now() - interval '23 hours' from returns where rv = 'RV-TRIG'), true);
update returns set damaged_item_count = 1 where rv = 'RV-TRIG';
select pg_temp.eq('T4 avaria não reinicia', (select return_invoice_grace_from < now() - interval '23 hours' from returns where rv = 'RV-TRIG'), true);
update returns set item_count = 2 where rv = 'RV-TRIG';
select pg_temp.eq('T5 quantidade muda: reinicia', (select flow_stage from returns_forever where rv = 'RV-TRIG'), 'carencia');
update returns set return_invoice_xml_url = 'decisions/x.xml' where rv = 'RV-TRIG';
select pg_temp.eq('T6 anexo grava saved_at', (select return_invoice_saved_at is not null from returns where rv = 'RV-TRIG'), true);
update returns set return_invoice_xml_url = null where rv = 'RV-TRIG';
select pg_temp.eq('T7 sem XML limpa saved_at', (select return_invoice_saved_at is null from returns where rv = 'RV-TRIG'), true);
update returns set depositor_id = 'dddddddd-0000-0000-0000-0000000000aa' where rv = 'RV-TRIG';
select pg_temp.eq('T8 trocou para outro depositante: sai do fluxo', (select count(*) from returns_forever where rv = 'RV-TRIG'), 0::bigint);
update returns set return_invoice_grace_from = now() - interval '1 day' where rv = 'RV-TRIG';
update returns set depositor_id = 'dddddddd-0000-0000-0000-00000000000f' where rv = 'RV-TRIG';
select pg_temp.eq('T9 voltou para Forever: carência reinicia', (select flow_stage from returns_forever where rv = 'RV-TRIG'), 'carencia');

-- Piloto
update millenium_settings set pilot_rvs = '{rv-search}';
select pg_temp.eq('P1 piloto: RV dentro segue', (select flow_stage from returns_forever where rv = 'RV-SEARCH'), 'buscando');
select pg_temp.eq('P2 piloto: RV fora', (select flow_stage || '/' || nf_reason from returns_forever where rv = 'RV-GRACE'), 'sem_automacao/fora_piloto');
select pg_temp.eq('P3 piloto: com NF continua pronta', (select flow_stage from returns_forever where rv = 'RV-OK'), 'nf_pronta');
select pg_temp.eq('P4 piloto: fora do piloto segue no fluxo', is_forever_flow('dddddddd-0000-0000-0000-00000000000f', now()), true);
update millenium_settings set pilot_rvs = '{}';

-- Constraints
do $$ begin
  update returns set return_invoice_requested_key = lpad('4', 44, '0') where rv = 'RV-SEARCH';
  raise exception 'FALHOU U1: chave repetida aceita';
exception when unique_violation then raise warning 'ok  U1 uma emissão por chave (índice único)';
end $$;
do $$ begin
  update millenium_settings set since = null;
  raise exception 'FALHOU U2: ativa sem virada aceita';
exception when check_violation then raise warning 'ok  U2 ativa exige depositante + virada';
end $$;

-- ─── R. RLS (usuário comum, sem bypass) ──────────────────────────────────
set role authenticated;
select set_config('request.jwt.claim.sub', 'aaaaaaaa-0000-0000-0000-000000000003', false);  -- cliente Forever
select pg_temp.eq('R1 cliente Forever vê o fluxo dele', (select count(*) from returns_forever), 13::bigint);
select pg_temp.eq('R2 cliente lê a configuração', (select count(*) from millenium_settings), 1::bigint);
with u as (update returns set status = 'decided', decision = 'discard', decided_at = now(), decided_by_type = 'client'
              where rv = 'RV-GRACE' returning 1) select pg_temp.eq('R3 cliente não decide devolução do fluxo', count(*), 0::bigint) from u;
with u as (update returns set status = 'decided', decision = 'discard', decided_at = now(), decided_by_type = 'client'
              where rv = 'RV-OLD' returning 1) select pg_temp.eq('R4 cliente decide a pré-virada', count(*), 1::bigint) from u;
with u as (update millenium_settings set grace_minutes = 0 returning 1) select pg_temp.eq('R5 cliente não altera a configuração', count(*), 0::bigint) from u;
select pg_temp.eq('R6 cliente não lê as runs', (select count(*) from millenium_runs), 0::bigint);
select set_config('request.jwt.claim.sub', 'aaaaaaaa-0000-0000-0000-000000000004', false);  -- cliente de outro depositante
select pg_temp.eq('R7 outro cliente não vê o fluxo Forever', (select count(*) from returns_forever), 0::bigint);
select pg_temp.eq('R8 outro cliente não vê o escopo', (select count(*) from returns_millenium), 0::bigint);
select set_config('request.jwt.claim.sub', 'aaaaaaaa-0000-0000-0000-000000000002', false);  -- operador
select pg_temp.eq('R9 operador vê o fluxo', (select count(*) from returns_forever), 13::bigint);
with u as (update returns set status = 'decided', decision = 'return_to_stock', decided_at = now(),
                                 decided_by = 'aaaaaaaa-0000-0000-0000-000000000002', decided_by_type = 'operator'
              where rv = 'RV-OK' returning 1) select pg_temp.eq('R10 operador decide com origem operator', count(*), 1::bigint) from u;
with u as (update millenium_settings set grace_minutes = 0 returning 1) select pg_temp.eq('R11 operador não altera a configuração', count(*), 0::bigint) from u;
select set_config('request.jwt.claim.sub', 'aaaaaaaa-0000-0000-0000-000000000001', false);  -- gerente
with u as (update millenium_settings set grace_minutes = 10 returning 1) select pg_temp.eq('R12 gerente altera a configuração', count(*), 1::bigint) from u;
reset role;
select pg_temp.eq('R13 anon sem acesso à view', has_table_privilege('anon', 'returns_forever', 'select'), false);
select pg_temp.eq('S13 decidida pelo operador', (select flow_stage from returns_forever where rv = 'RV-OK'), 'decidida');

-- ─── J. Jobs ─────────────────────────────────────────────────────────────
select pg_temp.eq('J1 aviso 48h: outro depositante entra', (select count(*) from returns_needing_warning where rv = 'RV-XWARN'), 1::bigint);
select pg_temp.eq('J2 aviso 48h: fluxo Forever fora', (select count(*) from returns_needing_warning where rv = 'RV-FWARN'), 0::bigint);
select job_auto_decision();
select pg_temp.eq('J3 72h não decide o fluxo Forever', (select status::text from returns where rv = 'RV-ANCIENT'), 'awaiting_decision');
select pg_temp.eq('J4 72h decide a pré-virada', (select status::text || '/' || decided_by_type from returns where rv = 'RV-OLD2'), 'decided/auto');
select pg_temp.eq('J5 72h decide outro depositante', (select status::text from returns where rv = 'RV-X'), 'decided');

-- ─── D. Dashboards (RPC security definer; o papel vem do claim) ──────────
select set_config('request.jwt.claim.sub', 'aaaaaaaa-0000-0000-0000-000000000001', false);
create temp table dash as select get_admin_dashboard(now() - interval '30 days', now() + interval '1 day',
  now() - interval '61 days', now() - interval '30 days') as j;
select pg_temp.eq('D1 admin: aguardando no fluxo Forever',
  ((select j -> 'attention' -> 'awaiting' ->> 'foreverFlow' from dash)::int),
  (select count(*)::int from returns_forever where status = 'awaiting_decision'));
select pg_temp.eq('D2 admin: baldes somam o total',
  (select (a->>'overdue')::int + (a->>'dueSoon')::int + (a->>'onTime')::int + (a->>'noDeadline')::int + (a->>'foreverFlow')::int
     = (a->>'total')::int from (select j -> 'attention' -> 'awaiting' as a from dash) x), true);
select pg_temp.eq('D3 admin: quadro de vencidas sem o fluxo Forever',
  (select count(*) from dash, jsonb_array_elements(j -> 'attention' -> 'urgent') e where e->>'rv' = 'RV-FWARN'), 0::bigint);
select pg_temp.eq('D4 admin: quadro de vencidas com o outro depositante',
  (select count(*) from dash, jsonb_array_elements(j -> 'attention' -> 'urgent') e where e->>'rv' = 'RV-XWARN'), 1::bigint);
select pg_temp.eq('D5 admin: decididas pelo operador', ((select j -> 'volume' -> 'current' ->> 'decidedByOperator' from dash)::int), 1);

create temp table fdash as select get_forever_dashboard(now() - interval '30 days', now() + interval '1 day') as j;
select pg_temp.eq('D6 Forever: falha',     ((select j -> 'now' -> 'stages' ->> 'falha' from fdash)::int), 1);
select pg_temp.eq('D7 Forever: decididas', ((select j -> 'now' -> 'stages' ->> 'decidida' from fdash)::int), 2);
select pg_temp.eq('D8 Forever: motivo da falha',
  (select j -> 'now' -> 'failReasons' -> 0 ->> 'reason' from fdash), 'o ERP respondeu 500 na consulta');
select pg_temp.eq('D9 Forever: NFs automáticas no período', ((select j -> 'period' ->> 'autoInvoices' from fdash)::int), 1);
select pg_temp.eq('D10 Forever: decididas pelo operador', ((select j -> 'period' ->> 'decidedByOperator' from fdash)::int), 1);
select pg_temp.eq('D11 Forever: configuração', (select j -> 'settings' ->> 'depositorName' from fdash), 'FOREVER');
select pg_temp.eq('D12 Forever: sem runs = never', (select j -> 'health' ->> 'status' from fdash), 'never');
select set_config('request.jwt.claim.sub', 'aaaaaaaa-0000-0000-0000-000000000002', false);
do $$ begin
  perform get_forever_dashboard(now() - interval '30 days', now());
  raise exception 'FALHOU D13: operador abriu o dashboard Forever';
exception when insufficient_privilege then raise warning 'ok  D13 dashboard Forever só para gerente';
end $$;

-- ─── H. Saúde da integração ──────────────────────────────────────────────
insert into millenium_runs (started_at, finished_at, http_status) values (now() - interval '20 min', now() - interval '19 min', 200);
select pg_temp.eq('H1 última run ok', millenium_health() ->> 'status', 'ok');
insert into millenium_runs (started_at, finished_at, http_status, stopped) values (now() - interval '10 min', now() - interval '9 min', 503, 'relay: upstream_unreachable (502)');
insert into millenium_runs (started_at, finished_at, http_status, stopped) values (now() - interval '1 min', now(), 503, 'relay: upstream_unreachable (502)');
select pg_temp.eq('H2 interrompida = failing', millenium_health() ->> 'status', 'failing');
select pg_temp.eq('H3 parada desde a 1ª run com problema',
  ((millenium_health() ->> 'failingSince')::timestamptz) = (select min(started_at) from millenium_runs where http_status = 503), true);
select pg_temp.eq('H4 motivo', millenium_health() ->> 'lastStopped', 'relay: upstream_unreachable (502)');
delete from millenium_runs;
insert into millenium_runs (started_at, finished_at, http_status) values (now() - interval '40 min', now() - interval '39 min', 200);
select pg_temp.eq('H5 sem run há 30+ min = stale', millenium_health() ->> 'status', 'stale');
insert into millenium_runs (started_at) values (now() - interval '8 min');
select pg_temp.eq('H6 run que morreu = failing', millenium_health() ->> 'status', 'failing');
insert into millenium_runs (started_at) values (now() - interval '1 min');
select pg_temp.eq('H7 run em andamento = ok', millenium_health() ->> 'status', 'ok');

-- ─── C. Trava da emissão (millenium_claim_issue) ─────────────────────────
select pg_temp.eq('C1 carência: não trava', millenium_claim_issue((select id from returns where rv = 'RV-GRACE'), pg_temp.k(2)), false);
select pg_temp.eq('C2 chave diferente da consultada: não trava', millenium_claim_issue((select id from returns where rv = 'RV-SEARCH'), pg_temp.k(99)), false);
select pg_temp.eq('C3 buscando: trava', millenium_claim_issue((select id from returns where rv = 'RV-SEARCH'), pg_temp.k(3)), true);
select pg_temp.eq('C4 grava a chave da trava', (select return_invoice_requested_key from returns where rv = 'RV-SEARCH'), pg_temp.k(3));
select pg_temp.eq('C5 segunda trava: não', millenium_claim_issue((select id from returns where rv = 'RV-SEARCH'), pg_temp.k(3)), false);
select pg_temp.eq('C6 caixa vazia: não trava', millenium_claim_issue((select id from returns where rv = 'RV-EMPTY'), pg_temp.k(6)), false);
select pg_temp.eq('C7 com NF: não trava', millenium_claim_issue((select id from returns where rv = 'RV-OK'), pg_temp.k(8)), false);
select pg_temp.eq('C7b decidida sem NF: trava (D7)', millenium_claim_issue((select id from returns where rv = 'RV-DEC'), pg_temp.k(10)), true);
select pg_temp.mk('RV-DUP', 'F', '1 hour', 3);
do $$ begin
  perform millenium_claim_issue((select id from returns where rv = 'RV-DUP'), lpad('3', 44, '0'));
  raise exception 'FALHOU C8: segunda devolução com a mesma chave travou';
exception when unique_violation then raise warning 'ok  C8 mesma chave em outra devolução: 23505';
end $$;
update millenium_settings set active = false;
select pg_temp.eq('C9 desligada: não trava', millenium_claim_issue((select id from returns where rv = 'RV-ANCIENT'), pg_temp.k(9)), false);
update millenium_settings set active = true;
select pg_temp.eq('C10 religada: trava',
  millenium_claim_issue((select id from returns where rv = 'RV-ANCIENT'), pg_temp.k(9)), true);
select pg_temp.eq('C11 só o worker executa', has_function_privilege('authenticated', 'millenium_claim_issue(uuid, text)', 'execute'), false);

-- ─── K. Chave trocada antes da emissão ───────────────────────────────────
select pg_temp.mk('RV-KFAIL', 'F', '6 hours', 40);
update returns set return_invoice_fetch_attempts = 18, return_invoice_last_error = 'x' where rv = 'RV-KFAIL';
select pg_temp.eq('K1 em falha', (select flow_stage from returns_forever where rv = 'RV-KFAIL'), 'falha');
update returns set access_key = pg_temp.k(41) where rv = 'RV-KFAIL';
select pg_temp.eq('K2 chave corrigida: tentativas zeradas e nova carência',
  (select flow_stage || '/' || return_invoice_fetch_attempts || '/' || coalesce(return_invoice_last_error, '-')
     from returns_forever where rv = 'RV-KFAIL'), 'carencia/0/-');
select pg_temp.mk('RV-KAUTO', 'F', '1 hour', 42);
update returns set return_invoice_xml_url = 'millenium/kauto.xml', return_invoice_key = pg_temp.k(142) where rv = 'RV-KAUTO';
update returns set access_key = pg_temp.k(43) where rv = 'RV-KAUTO';
select pg_temp.eq('K3 NF automática da chave antiga sai',
  (select (return_invoice_xml_url is null and return_invoice_key is null and return_invoice_saved_at is null)::text || '/' || flow_stage
     from returns_forever where rv = 'RV-KAUTO'), 'true/carencia');
select pg_temp.mk('RV-KMAN', 'F', '1 hour', 44);
update returns set return_invoice_xml_url = 'decisions/kman.xml' where rv = 'RV-KMAN';
update returns set access_key = pg_temp.k(45) where rv = 'RV-KMAN';
select pg_temp.eq('K4 XML anexado à mão fica', (select return_invoice_xml_url from returns where rv = 'RV-KMAN'), 'decisions/kman.xml');
select pg_temp.mk('RV-KREQ', 'F', '1 hour', 46);
update returns set return_invoice_requested_at = now(), return_invoice_requested_key = pg_temp.k(46),
  return_invoice_xml_url = 'millenium/kreq.xml', return_invoice_fetch_attempts = 3 where rv = 'RV-KREQ';
update returns set access_key = pg_temp.k(47) where rv = 'RV-KREQ';
select pg_temp.eq('K5 emissão já pedida: nada muda',
  (select return_invoice_xml_url || '/' || return_invoice_fetch_attempts from returns where rv = 'RV-KREQ'), 'millenium/kreq.xml/3');

-- ─── O. Tela Forever do operador (o caminho das actions da Fase C) ───────
set role authenticated;
select set_config('request.jwt.claim.sub', 'aaaaaaaa-0000-0000-0000-000000000002', false);  -- operador
select pg_temp.eq('O1 operador lê a saúde da integração', (millenium_health() ->> 'status') is not null, true);
select pg_temp.eq('O2 operador conta por estágio', (select count(*) from returns_forever where flow_stage = 'falha') >= 1, true);
with u as (update returns set return_invoice_fetch_attempts = 0, return_invoice_last_error = null
             where rv = 'RV-FAIL' and return_invoice_fetch_attempts = 18 returning 1)
  select pg_temp.eq('O3 operador zera as tentativas (Tentar de novo)', count(*), 1::bigint) from u;
select pg_temp.eq('O4 volta para a busca, sem nova carência',
  (select flow_stage from returns_forever where rv = 'RV-FAIL'), 'buscando');
insert into return_edits (return_id, edited_by, changes)
  select id, 'aaaaaaaa-0000-0000-0000-000000000002',
         '[{"field":"invoice_attempts","label":"Tentativas da NF","from":"18","to":"0"}]'::jsonb
  from returns where rv = 'RV-FAIL';
select pg_temp.eq('O5 histórico gravado pelo operador',
  (select count(*) from return_edits e join returns r on r.id = e.return_id where r.rv = 'RV-FAIL'), 1::bigint);
reset role;

-- ─── G. Trava protegida no banco (031) ───────────────────────────────────
-- Executa o SQL e exige a recusa 42501 do trigger returns_millenium_guard.
create or replace function pg_temp.refused(label text, stmt text) returns void language plpgsql as $$
begin
  begin
    execute stmt;
  exception when insufficient_privilege then
    raise warning 'ok  %', label;
    return;
  end;
  raise exception 'FALHOU %: o banco aceitou', label;
end $$;
-- RV-KREQ: emissão já pedida (seção K)
set role authenticated;
select set_config('request.jwt.claim.sub', 'aaaaaaaa-0000-0000-0000-000000000002', false);  -- operador
select pg_temp.refused('G1 operador não limpa a trava',
  $q$update returns set return_invoice_requested_at = null, return_invoice_requested_key = null where rv = 'RV-KREQ'$q$);
select pg_temp.refused('G2 operador não troca a chave depois da emissão',
  $q$update returns set access_key = pg_temp.k(48) where rv = 'RV-KREQ'$q$);
select pg_temp.refused('G3 operador não troca o depositante depois da emissão',
  $q$update returns set depositor_id = 'dddddddd-0000-0000-0000-0000000000aa' where rv = 'RV-KREQ'$q$);
select pg_temp.refused('G4 operador não marca Caixa vazia depois da emissão',
  $q$update returns set item_count = 0 where rv = 'RV-KREQ'$q$);
select pg_temp.refused('G5 operador não grava uma trava',
  $q$update returns set return_invoice_requested_at = now() where rv = 'RV-KMAN'$q$);
select pg_temp.refused('G6 operador não insere devolução já travada',
  $q$insert into returns (identifier_type, access_key, rv, item_count, damaged_item_count, depositor_id, received_at,
       received_by, return_invoice_requested_at)
     values ('access_key', pg_temp.k(49), 'RV-GINS', 1, 0, 'dddddddd-0000-0000-0000-00000000000f', now(),
       'aaaaaaaa-0000-0000-0000-000000000002', now())$q$);
with u as (update returns set final_customer_name = 'Fulano' where rv = 'RV-KREQ' returning 1)
  select pg_temp.eq('G7 cliente final segue editável depois da emissão', count(*), 1::bigint) from u;
with u as (update returns set access_key = pg_temp.k(50) where rv = 'RV-KMAN' returning 1)
  select pg_temp.eq('G8 sem emissão pedida, a chave segue editável', count(*), 1::bigint) from u;
select set_config('request.jwt.claim.sub', 'aaaaaaaa-0000-0000-0000-000000000001', false);  -- gerente
select pg_temp.refused('G9 gerente também não limpa a trava',
  $q$update returns set return_invoice_requested_at = null where rv = 'RV-KREQ'$q$);
select pg_temp.refused('G10 gerente não troca a chave depois da emissão',
  $q$update returns set access_key = pg_temp.k(48) where rv = 'RV-KREQ'$q$);
reset role;
set role service_role;
with u as (update returns set return_invoice_requested_at = null, return_invoice_requested_key = null
             where rv = 'RV-KREQ' returning 1)
  select pg_temp.eq('G11 o worker (service_role) libera a trava', count(*), 1::bigint) from u;
reset role;

select 'TODOS OS CENÁRIOS PASSARAM' as resultado;
