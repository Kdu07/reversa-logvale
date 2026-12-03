-- =====================================================================
-- 030 — Fluxo Forever: o operador decide, com a NF de devolução automática
--
-- Ver docs/PLANO-FLUXO-FOREVER.md. Uma devolução está no fluxo Forever quando
-- a integração está ativa (millenium_settings.active), é do depositante
-- configurado e foi recebida a partir da data de virada (since). Nela:
--   * o cliente só acompanha — não decide (RLS abaixo);
--   * não há auto-decisão de 72h nem aviso de 48h (jobs abaixo);
--   * o operador decide quando a NF de devolução está pronta.
-- As devoluções Forever anteriores à virada terminam no fluxo do cliente.
--
-- 1. returns_millenium — devoluções no ESCOPO da integração (depositante +
--    virada, ligada ou não), com o estágio da NF calculado. É a fila do
--    worker (também em ensaio, com a integração ainda desligada).
-- 2. returns_forever — as mesmas, só com a integração ativa: o que o app lê
--    (aba Forever, tabela do cliente, dashboard). Ambas com
--    security_invoker: o cliente só enxerga as próprias devoluções.
-- 3. is_forever_flow() — a mesma regra para RLS, jobs e RPCs.
-- 4. RLS "clients decide their returns", job_auto_decision e
--    returns_needing_warning ignoram o fluxo Forever.
-- 5. get_admin_dashboard — devoluções do fluxo Forever saem dos baldes de
--    prazo (vão para `foreverFlow`) + `decidedByOperator`.
-- 6. get_forever_dashboard — o bloco Forever do /admin.
-- 7. millenium_claim_issue — a trava da emissão, conferida contra a mesma
--    regra da view no instante do update (só o worker chama).
--
-- Estágios (o estágio não é gravado: deriva das colunas, nunca dessincroniza):
--   nf_stage   — situação da NF de devolução, na ordem:
--     nf_ok          return_invoice_xml_url preenchido (worker ou anexo)
--     sem_automacao  fora da automação; motivo em nf_reason:
--                    caixa_vazia · nao_corresponde · sem_chave · fora_piloto
--     falha          tentativas esgotadas (millenium_settings.max_attempts)
--     carencia       emissão ainda não pedida e dentro da carência
--     buscando       o worker está emitindo/consultando
--   flow_stage — o que a tela mostra: concluida (processed) · decidida
--                (decided) · nf_pronta (aguardando, com NF) · ou o nf_stage
-- =====================================================================

-- ─── 1. Escopo da integração ─────────────────────────────────────────────

create or replace view public.returns_millenium
with (security_invoker = on) as
select
  r.*,
  s.active                         as in_flow,
  st.nf_stage,
  st.nf_reason,
  case r.status
    when 'processed' then 'concluida'
    when 'decided'   then 'decidida'
    else case st.nf_stage when 'nf_ok' then 'nf_pronta' else st.nf_stage end
  end                              as flow_stage,
  -- Fim da carência: a emissão pode sair a partir daqui
  coalesce(r.return_invoice_grace_from, r.received_at)
    + make_interval(mins => s.grace_minutes) as emission_at,
  s.max_attempts                   as millenium_max_attempts
from public.returns r
join public.millenium_settings s
  on s.id
 and s.depositor_id is not null
 and s.since is not null
 and r.depositor_id = s.depositor_id
 and r.received_at >= s.since
cross join lateral (
  select
    case
      when r.return_invoice_xml_url is not null              then 'nf_ok'
      when r.item_count = 0                                   then 'sem_automacao'
      when r.mismatched_item_count is not null                then 'sem_automacao'
      when r.access_key is null                               then 'sem_automacao'
      when cardinality(s.pilot_rvs) > 0
       and not upper(r.rv) = any (array(select upper(p) from unnest(s.pilot_rvs) p))
                                                              then 'sem_automacao'
      when r.return_invoice_fetch_attempts >= s.max_attempts  then 'falha'
      when r.return_invoice_requested_at is null
       and now() < coalesce(r.return_invoice_grace_from, r.received_at)
                   + make_interval(mins => s.grace_minutes)   then 'carencia'
      else 'buscando'
    end as nf_stage,
    case
      when r.return_invoice_xml_url is not null              then null
      when r.item_count = 0                                   then 'caixa_vazia'
      when r.mismatched_item_count is not null                then 'nao_corresponde'
      when r.access_key is null                               then 'sem_chave'
      when cardinality(s.pilot_rvs) > 0
       and not upper(r.rv) = any (array(select upper(p) from unnest(s.pilot_rvs) p))
                                                              then 'fora_piloto'
    end as nf_reason
) st;

comment on view public.returns_millenium is
  'Devoluções no escopo da integração Millenium (depositante + virada), com nf_stage/flow_stage. Fila do worker.';

-- ─── 2. Fluxo Forever (integração ativa) ─────────────────────────────────

create or replace view public.returns_forever
with (security_invoker = on) as
select * from public.returns_millenium where in_flow;

comment on view public.returns_forever is
  'Devoluções do fluxo Forever (operador decide). Lida pelo app; RLS de returns vale (security_invoker).';

revoke all on public.returns_millenium, public.returns_forever from anon;

-- ─── 3. Regra única para RLS, jobs e RPCs ────────────────────────────────

-- SQL simples (sem security definer nem search_path) para o planner poder
-- embutir. Roda como quem chama: millenium_settings é legível por qualquer
-- autenticado (028); jobs e RPCs security definer leem como dono.
create or replace function public.is_forever_flow(p_depositor_id uuid, p_received_at timestamptz)
returns boolean
language sql
stable
as $$
  select exists (
    select 1
    from public.millenium_settings s
    where s.id
      and s.active
      and s.depositor_id = p_depositor_id
      and p_received_at >= s.since
  )
$$;

comment on function public.is_forever_flow(uuid, timestamptz) is
  'Devolução no fluxo Forever (integração ativa + depositante + recebida a partir da virada)?';

-- ─── 4. Cliente não decide; sem 72h nem aviso de 48h ─────────────────────

drop policy if exists "clients decide their returns" on returns;
create policy "clients decide their returns" on returns
  for update using (
    is_client() and status = 'awaiting_decision'
    and depositor_id is not null
    and client_has_depositor(depositor_id)
    and not public.is_forever_flow(depositor_id, received_at)
  ) with check (
    is_client() and status in ('awaiting_decision', 'decided')
  );

create or replace function job_auto_decision()
returns void as $$
begin
  update returns r
  set
    status = 'decided',
    decision = 'store_for_handling',
    decided_at = now(),
    decided_by_type = 'auto'
  where
    r.status = 'awaiting_decision'
    and coalesce(r.decision_deadline_from, r.received_at) < now() - interval '72 hours'
    and not exists (
      select 1 from depositors d
      where d.id = r.depositor_id and d.no_decision_deadline
    )
    -- Fluxo Forever: quem decide é o operador, depois da NF (030)
    and not public.is_forever_flow(r.depositor_id, r.received_at);
end;
$$ language plpgsql security definer;

create or replace view returns_needing_warning as
  select
    r.id, r.received_at, r.depositor_id, r.rv, r.access_key, r.postal_code,
    cd.client_id
  from returns r
  join client_depositors cd on cd.depositor_id = r.depositor_id
  join depositors d on d.id = r.depositor_id
  where r.status = 'awaiting_decision'
    and r.warning_sent_at is null
    and coalesce(r.decision_deadline_from, r.received_at) < now() - interval '48 hours'
    and coalesce(r.decision_deadline_from, r.received_at) >= now() - interval '72 hours'
    and not d.no_decision_deadline
    and not public.is_forever_flow(r.depositor_id, r.received_at);

-- ─── 5. Dashboard do admin (025) ─────────────────────────────────────────
-- Igual à 025, exceto: devoluções do fluxo Forever saem de vencidas / a
-- vencer / no prazo / sem prazo e do quadro "Vencidas e a vencer" (não têm
-- prazo do cliente) e entram em `awaiting.foreverFlow`; KPIs ganham
-- `decidedByOperator`.

create or replace function public.get_admin_dashboard(
  p_from             timestamptz,
  p_to               timestamptz,
  p_prev_from        timestamptz,
  p_prev_to          timestamptz,
  p_depositor        uuid default null,
  p_urgent_depositor uuid default null,
  p_bucket           text default 'day'   -- 'hour' | 'day' | 'week'
)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_now      timestamptz := now();
  v_tz       constant text := 'America/Sao_Paulo';
  v_step     interval;
  v_first    timestamp;
  v_last     timestamp;
  v_awaiting jsonb;
  v_urgent   jsonb;
  v_urg_deps jsonb;
  v_backlog  jsonb;
  v_back_by  jsonb;
  v_nokey    jsonb;
  v_warn     bigint;
  v_kpis     jsonb;
  v_series   jsonb;
  v_by_dec   jsonb;
  v_cond     jsonb;
  v_ident    jsonb;
  v_deps     jsonb;
  v_team     jsonb;
  v_options  jsonb;
begin
  -- Só gerente ativo
  if not exists (
    select 1 from profiles where id = auth.uid() and role = 'manager' and active
  ) then
    raise exception 'Access denied' using errcode = '42501';
  end if;

  if p_bucket not in ('hour', 'day', 'week') then
    raise exception 'Agrupamento inválido: %', p_bucket using errcode = '22023';
  end if;
  if p_to <= p_from or p_to - p_from > interval '367 days'
     or p_prev_to <= p_prev_from or p_prev_to - p_prev_from > interval '367 days' then
    raise exception 'Período inválido' using errcode = '22023';
  end if;

  -- ------------------------------------------------------------------
  -- 1. Precisa de ação agora (foto atual)
  -- ------------------------------------------------------------------
  select jsonb_build_object(
    'total',      count(*),
    'overdue',    count(*) filter (where not p.forever and not p.no_deadline and p.deadline_at <  v_now),
    'dueSoon',    count(*) filter (where not p.forever and not p.no_deadline and p.deadline_at >= v_now
                                                         and p.deadline_at <  v_now + interval '24 hours'),
    'onTime',     count(*) filter (where not p.forever and not p.no_deadline and p.deadline_at >= v_now + interval '24 hours'),
    'noDeadline', count(*) filter (where not p.forever and p.no_deadline),
    'foreverFlow', count(*) filter (where p.forever)
  )
  into v_awaiting
  from (
    select public.is_forever_flow(r.depositor_id, r.received_at) as forever,
           coalesce(d.no_decision_deadline, false) as no_deadline,
           coalesce(r.decision_deadline_from, r.received_at) + interval '72 hours' as deadline_at
    from returns r
    left join depositors d on d.id = r.depositor_id
    where r.status = 'awaiting_decision'
  ) p;

  -- Vencidas e a vencer (< 24h): até 20, mais urgentes primeiro
  select coalesce(jsonb_agg(jsonb_build_object(
           'id',            u.id,
           'rv',            u.rv,
           'depositorId',   u.depositor_id,
           'depositorName', u.razao_social,
           'hoursLeft',     round((extract(epoch from u.deadline_at - v_now) / 3600.0)::numeric, 1)
         ) order by u.deadline_at), '[]'::jsonb)
  into v_urgent
  from (
    select r.id, r.rv, r.depositor_id, d.razao_social,
           coalesce(r.decision_deadline_from, r.received_at) + interval '72 hours' as deadline_at
    from returns r
    left join depositors d on d.id = r.depositor_id
    where r.status = 'awaiting_decision'
      and not coalesce(d.no_decision_deadline, false)
      and not public.is_forever_flow(r.depositor_id, r.received_at)
      and coalesce(r.decision_deadline_from, r.received_at) < v_now - interval '48 hours'
      and (p_urgent_depositor is null or r.depositor_id = p_urgent_depositor)
    order by deadline_at
    limit 20
  ) u;

  -- Opções do filtro do quadro (sem limite e sem o filtro aplicado)
  select coalesce(jsonb_agg(jsonb_build_object('id', g.depositor_id, 'name', g.razao_social, 'count', g.n)
                            order by g.n desc, g.razao_social), '[]'::jsonb)
  into v_urg_deps
  from (
    select r.depositor_id, d.razao_social, count(*) as n
    from returns r
    join depositors d on d.id = r.depositor_id
    where r.status = 'awaiting_decision'
      and not d.no_decision_deadline
      and not public.is_forever_flow(r.depositor_id, r.received_at)
      and coalesce(r.decision_deadline_from, r.received_at) < v_now - interval '48 hours'
    group by r.depositor_id, d.razao_social
  ) g;

  -- Decididas que ainda não viraram tratativa concluída
  select jsonb_build_object(
    'total',       count(*),
    'oldestHours', round((extract(epoch from v_now - min(decided_at)) / 3600.0)::numeric, 1)
  )
  into v_backlog
  from returns
  where status = 'decided';

  select coalesce(jsonb_agg(jsonb_build_object('decision', b.decision, 'count', b.n) order by b.n desc), '[]'::jsonb)
  into v_back_by
  from (
    select decision, count(*) as n from returns where status = 'decided' group by decision
  ) b;

  -- Sem chave de acesso (mesma divisão de /cliente/notas-pendentes)
  select jsonb_build_object(
    'awaiting', count(*) filter (where status =  'awaiting_decision'),
    'decided',  count(*) filter (where status <> 'awaiting_decision')
  )
  into v_nokey
  from returns
  where access_key is null;

  select count(*) into v_warn
  from returns
  where warning_sent_at >= v_now - interval '24 hours';

  -- ------------------------------------------------------------------
  -- 2. Volume e tempos — recebidas no período e no período anterior
  -- ------------------------------------------------------------------
  select jsonb_object_agg(k.which, k.obj)
  into v_kpis
  from (
    select c.which, jsonb_build_object(
      'received',        count(*),
      'decidedByClient', count(*) filter (where c.decided_by_type = 'client'),
      'decidedAuto',     count(*) filter (where c.decided_by_type = 'auto'),
      'decidedByOperator', count(*) filter (where c.decided_by_type = 'operator'),
      'processed',       count(*) filter (where c.status = 'processed'),
      'medianDecisionHours', round((percentile_cont(0.5) within group (
          order by extract(epoch from c.decided_at - c.received_at) / 3600.0
        ) filter (where c.decided_by_type = 'client'))::numeric, 1),
      'medianProcessHours',  round((percentile_cont(0.5) within group (
          order by extract(epoch from c.processed_at - c.decided_at) / 3600.0
        ) filter (where c.processed_at is not null and c.decided_at is not null))::numeric, 1)
    ) as obj
    from (
      select 'current' as which, r.status, r.decided_by_type, r.received_at, r.decided_at, r.processed_at
      from returns r
      where r.received_at >= p_from and r.received_at < p_to
        and (p_depositor is null or r.depositor_id = p_depositor)
      union all
      select 'previous', r.status, r.decided_by_type, r.received_at, r.decided_at, r.processed_at
      from returns r
      where r.received_at >= p_prev_from and r.received_at < p_prev_to
        and (p_depositor is null or r.depositor_id = p_depositor)
    ) c
    group by c.which
  ) k;

  -- Série: por hora / dia / semana (semanas contadas a partir de p_from),
  -- em hora de São Paulo, só até agora.
  v_step  := case p_bucket when 'hour' then interval '1 hour'
                           when 'day'  then interval '1 day'
                           else             interval '7 days' end;
  v_first := case when p_bucket = 'hour' then date_trunc('hour', p_from at time zone v_tz)
                  else date_trunc('day', p_from at time zone v_tz) end;
  v_last  := (least(p_to, v_now) at time zone v_tz) - interval '1 microsecond';

  select coalesce(jsonb_agg(jsonb_build_object(
           'start',    to_char(s.b_start, 'YYYY-MM-DD"T"HH24:MI'),
           'received', (
             select count(*)
             from returns r
             where r.received_at >= (s.b_start at time zone v_tz)
               and r.received_at <  (least(s.b_start + v_step, p_to at time zone v_tz) at time zone v_tz)
               and (p_depositor is null or r.depositor_id = p_depositor)
           )
         ) order by s.b_start), '[]'::jsonb)
  into v_series
  from generate_series(v_first, v_last, v_step) as s(b_start);

  -- Decisões das recebidas no período
  select coalesce(jsonb_agg(jsonb_build_object('decision', x.decision, 'count', x.n) order by x.n desc), '[]'::jsonb)
  into v_by_dec
  from (
    select r.decision, count(*) as n
    from returns r
    where r.received_at >= p_from and r.received_at < p_to
      and (p_depositor is null or r.depositor_id = p_depositor)
      and r.decision is not null
    group by r.decision
  ) x;

  -- ------------------------------------------------------------------
  -- 3. Qualidade no recebimento
  --    Bom: item_count > 0, damaged = 0, sem "não corresponde"
  --    Avaria: damaged > 0 · Caixa vazia: item_count = 0
  --    Não corresponde: mismatched_item_count não nulo
  --    Não avaliado: recebida antes da 019 (damaged_item_count nulo)
  -- ------------------------------------------------------------------
  select jsonb_build_object(
    'good',       jsonb_build_object(
                    'returns', count(*) filter (where r.item_count > 0 and r.damaged_item_count = 0 and r.mismatched_item_count is null),
                    'items',   coalesce(sum(r.item_count) filter (where r.item_count > 0 and r.damaged_item_count = 0 and r.mismatched_item_count is null), 0)),
    'damaged',    jsonb_build_object(
                    'returns', count(*) filter (where r.damaged_item_count > 0),
                    'items',   coalesce(sum(r.damaged_item_count) filter (where r.damaged_item_count > 0), 0)),
    'empty',      jsonb_build_object(
                    'returns', count(*) filter (where r.item_count = 0),
                    'items',   0),
    'mismatched', jsonb_build_object(
                    'returns', count(*) filter (where r.mismatched_item_count is not null),
                    'items',   coalesce(sum(r.mismatched_item_count), 0)),
    'notEvaluated', count(*) filter (where r.item_count > 0 and r.damaged_item_count is null and r.mismatched_item_count is null),
    'totalItems',   coalesce(sum(r.item_count), 0)
  )
  into v_cond
  from returns r
  where r.received_at >= p_from and r.received_at < p_to
    and (p_depositor is null or r.depositor_id = p_depositor);

  select coalesce(jsonb_agg(jsonb_build_object('type', i.identifier_type, 'count', i.n) order by i.n desc), '[]'::jsonb)
  into v_ident
  from (
    select r.identifier_type, count(*) as n
    from returns r
    where r.received_at >= p_from and r.received_at < p_to
      and (p_depositor is null or r.depositor_id = p_depositor)
    group by r.identifier_type
  ) i;

  -- ------------------------------------------------------------------
  -- 4. Por depositante (recebidas no período) + aguardando agora
  -- ------------------------------------------------------------------
  select coalesce(jsonb_agg(jsonb_build_object(
           'id',                  g.id,
           'name',                g.razao_social,
           'noDeadline',          g.no_decision_deadline,
           'received',            g.received,
           'awaiting',            g.awaiting,
           'autoRate',            case when g.decided > 0 then round(g.auto * 100.0 / g.decided, 1) end,
           'medianDecisionHours', round(g.med::numeric, 1),
           'damagedRate',         case when g.evaluated > 0 then round(g.damaged * 100.0 / g.evaluated, 1) end
         ) order by g.received desc, g.razao_social), '[]'::jsonb)
  into v_deps
  from (
    select d.id, d.razao_social, d.no_decision_deadline,
           count(r.id) as received,
           (select count(*) from returns a
             where a.depositor_id = d.id and a.status = 'awaiting_decision') as awaiting,
           count(r.id) filter (where r.decided_by_type = 'auto')     as auto,
           count(r.id) filter (where r.decided_by_type is not null)  as decided,
           percentile_cont(0.5) within group (
             order by extract(epoch from r.decided_at - r.received_at) / 3600.0
           ) filter (where r.decided_by_type = 'client')             as med,
           count(r.id) filter (where r.damaged_item_count > 0)       as damaged,
           count(r.id) filter (where r.item_count > 0 and r.damaged_item_count is not null) as evaluated
    from depositors d
    join returns r on r.depositor_id = d.id
                  and r.received_at >= p_from and r.received_at < p_to
    where p_depositor is null or d.id = p_depositor
    group by d.id, d.razao_social, d.no_decision_deadline
  ) g;

  -- Equipe: atividade no período, cada uma pela própria data
  select coalesce(jsonb_agg(jsonb_build_object(
           'id', t.id, 'name', t.full_name,
           'received', t.received, 'processed', t.processed, 'edits', t.edits
         ) order by t.received desc, t.processed desc, t.full_name), '[]'::jsonb)
  into v_team
  from (
    select pr.id, pr.full_name,
           sum(a.rec)  as received,
           sum(a.proc) as processed,
           sum(a.ed)   as edits
    from (
      select r.received_by as uid, 1 as rec, 0 as proc, 0 as ed
      from returns r
      where r.received_at >= p_from and r.received_at < p_to
        and (p_depositor is null or r.depositor_id = p_depositor)
      union all
      select r.processed_by, 0, 1, 0
      from returns r
      where r.processed_at >= p_from and r.processed_at < p_to
        and r.processed_by is not null
        and (p_depositor is null or r.depositor_id = p_depositor)
      union all
      select e.edited_by, 0, 0, 1
      from return_edits e
      join returns r on r.id = e.return_id
      where e.edited_at >= p_from and e.edited_at < p_to
        and (p_depositor is null or r.depositor_id = p_depositor)
    ) a
    join profiles pr on pr.id = a.uid
    group by pr.id, pr.full_name
  ) t;

  -- Depositantes para o filtro do período
  select coalesce(jsonb_agg(jsonb_build_object('id', d.id, 'name', d.razao_social) order by d.razao_social), '[]'::jsonb)
  into v_options
  from depositors d
  where d.active or d.id = p_depositor;

  return jsonb_build_object(
    'generatedAt', v_now,
    'attention', jsonb_build_object(
      'awaiting',         v_awaiting,
      'decidedBacklog',   v_backlog || jsonb_build_object('byDecision', v_back_by),
      'withoutKey',       v_nokey,
      'warnings24h',      v_warn,
      'urgent',           v_urgent,
      'urgentDepositors', v_urg_deps
    ),
    'volume', jsonb_build_object(
      'current',    coalesce(v_kpis -> 'current',  '{}'::jsonb),
      'previous',   coalesce(v_kpis -> 'previous', '{}'::jsonb),
      'series',     v_series,
      'byDecision', v_by_dec
    ),
    'quality', jsonb_build_object(
      'conditions',     v_cond,
      'identification', v_ident
    ),
    'depositors',       v_deps,
    'team',             v_team,
    'depositorOptions', v_options
  );
end;
$$;

revoke all on function public.get_admin_dashboard(timestamptz, timestamptz, timestamptz, timestamptz, uuid, uuid, text) from public, anon;
grant execute on function public.get_admin_dashboard(timestamptz, timestamptz, timestamptz, timestamptz, uuid, uuid, text) to authenticated;

comment on function public.get_admin_dashboard(timestamptz, timestamptz, timestamptz, timestamptz, uuid, uuid, text) is
  'Dashboard do admin (/admin): foto atual + recebidas no período [p_from, p_to). Só gerente ativo.';

-- ─── 6. Bloco Forever do /admin ──────────────────────────────────────────
-- Formato lido por lib/forever-dashboard (Fase F do plano).
--   settings — a configuração atual (millenium_settings);
--   health   — millenium_health() (028);
--   now      — foto de AGORA: devoluções por estágio, NF pronta parada,
--              falhas por motivo e fora da automação por motivo;
--   period   — devoluções do fluxo RECEBIDAS em [p_from, p_to) (mesmo
--              critério do dashboard e do relatório mensal).

create or replace function public.get_forever_dashboard(
  p_from timestamptz,
  p_to   timestamptz
)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_now      timestamptz := now();
  v_settings jsonb;
  v_stages   jsonb;
  v_ready    jsonb;
  v_fail     jsonb;
  v_noauto   jsonb;
  v_period   jsonb;
  v_by_dec   jsonb;
begin
  -- Só gerente ativo
  if not exists (
    select 1 from profiles where id = auth.uid() and role = 'manager' and active
  ) then
    raise exception 'Access denied' using errcode = '42501';
  end if;

  if p_to <= p_from or p_to - p_from > interval '367 days' then
    raise exception 'Período inválido' using errcode = '22023';
  end if;

  select jsonb_build_object(
    'active',        s.active,
    'since',         s.since,
    'depositorId',   s.depositor_id,
    'depositorName', d.razao_social,
    'graceMinutes',  s.grace_minutes,
    'maxAttempts',   s.max_attempts,
    'pilotRvs',      to_jsonb(s.pilot_rvs)
  )
  into v_settings
  from millenium_settings s
  left join depositors d on d.id = s.depositor_id
  where s.id;

  -- Agora: o que ainda não terminou (concluídas ficam de fora)
  select jsonb_build_object(
    'carencia',      count(*) filter (where f.flow_stage = 'carencia'),
    'buscando',      count(*) filter (where f.flow_stage = 'buscando'),
    'falha',         count(*) filter (where f.flow_stage = 'falha'),
    'sem_automacao', count(*) filter (where f.flow_stage = 'sem_automacao'),
    'nf_pronta',     count(*) filter (where f.flow_stage = 'nf_pronta'),
    'decidida',      count(*) filter (where f.flow_stage = 'decidida')
  )
  into v_stages
  from returns_forever f
  where f.status <> 'processed';

  -- NF pronta esperando a decisão do operador
  select jsonb_build_object(
    'over24h',     count(*) filter (
                     where coalesce(f.return_invoice_saved_at, f.received_at) < v_now - interval '24 hours'),
    'oldestHours', round((extract(epoch from
                     v_now - min(coalesce(f.return_invoice_saved_at, f.received_at))) / 3600.0)::numeric, 1)
  )
  into v_ready
  from returns_forever f
  where f.flow_stage = 'nf_pronta';

  select coalesce(jsonb_agg(jsonb_build_object('reason', x.reason, 'count', x.n)
                            order by x.n desc, x.reason), '[]'::jsonb)
  into v_fail
  from (
    select coalesce(f.return_invoice_last_error, 'sem motivo registrado') as reason, count(*) as n
    from returns_forever f
    where f.flow_stage = 'falha'
    group by 1
  ) x;

  select coalesce(jsonb_agg(jsonb_build_object('reason', x.nf_reason, 'count', x.n)
                            order by x.n desc, x.nf_reason), '[]'::jsonb)
  into v_noauto
  from (
    select f.nf_reason, count(*) as n
    from returns_forever f
    where f.flow_stage = 'sem_automacao'
    group by f.nf_reason
  ) x;

  -- Período: recebidas em [p_from, p_to)
  select jsonb_build_object(
    'received',          count(*),
    'autoInvoices',      count(*) filter (where f.return_invoice_xml_url like 'millenium/%'),
    'manualInvoices',    count(*) filter (where f.return_invoice_xml_url is not null
                                            and f.return_invoice_xml_url not like 'millenium/%'),
    'withoutInvoice',    count(*) filter (where f.return_invoice_xml_url is null),
    'decided',           count(*) filter (where f.decided_at is not null),
    'decidedByOperator', count(*) filter (where f.decided_by_type = 'operator'),
    'processed',         count(*) filter (where f.status = 'processed'),
    -- recebimento → NF automática gravada
    'medianInvoiceHours',  round((percentile_cont(0.5) within group (
        order by extract(epoch from f.return_invoice_saved_at - f.received_at) / 3600.0
      ) filter (where f.return_invoice_xml_url like 'millenium/%'
                  and f.return_invoice_saved_at is not null))::numeric, 1),
    -- NF automática gravada → decisão (as decididas antes da NF ficam fora)
    'medianDecisionHours', round((percentile_cont(0.5) within group (
        order by extract(epoch from f.decided_at - f.return_invoice_saved_at) / 3600.0
      ) filter (where f.return_invoice_xml_url like 'millenium/%'
                  and f.decided_at >= f.return_invoice_saved_at))::numeric, 1),
    -- decisão → tratativa concluída
    'medianProcessHours',  round((percentile_cont(0.5) within group (
        order by extract(epoch from f.processed_at - f.decided_at) / 3600.0
      ) filter (where f.processed_at is not null and f.decided_at is not null))::numeric, 1)
  )
  into v_period
  from returns_forever f
  where f.received_at >= p_from and f.received_at < p_to;

  select coalesce(jsonb_agg(jsonb_build_object('decision', x.decision, 'count', x.n)
                            order by x.n desc), '[]'::jsonb)
  into v_by_dec
  from (
    select f.decision, count(*) as n
    from returns_forever f
    where f.received_at >= p_from and f.received_at < p_to
      and f.decision is not null
    group by f.decision
  ) x;

  return jsonb_build_object(
    'generatedAt', v_now,
    'settings',    v_settings,
    'health',      millenium_health(),
    'now', jsonb_build_object(
      'stages',       v_stages,
      'ready',        v_ready,
      'failReasons',  v_fail,
      'noAutomation', v_noauto
    ),
    'period', v_period || jsonb_build_object('byDecision', v_by_dec)
  );
end;
$$;

revoke all on function public.get_forever_dashboard(timestamptz, timestamptz) from public, anon;
grant execute on function public.get_forever_dashboard(timestamptz, timestamptz) to authenticated;

comment on function public.get_forever_dashboard(timestamptz, timestamptz) is
  'Bloco Forever do /admin: configuração, saúde da integração, estágios agora e recebidas no período. Só gerente ativo.';

-- ─── 7. Trava da emissão (worker) ────────────────────────────────────────
-- O POST DEVOLUCAOINTEGRAL emite a NF na Sefaz: antes dele o worker trava a
-- devolução AQUI, num update só, que confere no próprio instante que:
--   * a emissão ainda não foi pedida (duas execuções nunca passam juntas: a
--     segunda espera o lock da linha e vê requested_at preenchido);
--   * a chave é a mesma que o worker consultou no ERP (o operador pode tê-la
--     corrigido durante a run);
--   * pela view, a devolução está no fluxo ativo e em `buscando` — elegível,
--     sem NF, abaixo do teto de tentativas e com a carência vencida (que
--     recomeça se chave/depositante/estado mudaram durante a run).
-- O índice único em return_invoice_requested_key ainda barra uma segunda
-- devolução com a mesma chave (erro 23505, tratado pelo worker).
-- true = travada, pode emitir; false = não emitir (nada mudou).

create or replace function public.millenium_claim_issue(p_return_id uuid, p_access_key text)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_id uuid;
begin
  update returns r
  set return_invoice_requested_at  = now(),
      return_invoice_requested_key = r.access_key
  where r.id = p_return_id
    and r.return_invoice_requested_at is null
    and r.access_key = p_access_key
    and exists (
      select 1 from returns_millenium m
      where m.id = r.id
        and m.in_flow
        and m.nf_stage = 'buscando'
    )
  returning r.id into v_id;
  return v_id is not null;
end;
$$;

revoke all on function public.millenium_claim_issue(uuid, text) from public, anon, authenticated;
grant execute on function public.millenium_claim_issue(uuid, text) to service_role;

comment on function public.millenium_claim_issue(uuid, text) is
  'Millenium: trava a emissão da NF de devolução (no máximo uma) se a devolução ainda deve ser emitida agora. Só o worker.';
