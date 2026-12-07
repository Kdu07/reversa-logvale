-- =====================================================================
-- 031 — Trava da emissão Forever protegida no banco
--
-- A policy "operators update returns at handling" (000) deixa o operador
-- alterar QUALQUER coluna de returns direto pela API (anon key + JWT), e o
-- gerente tem acesso total. As regras da emissão (028/030) estavam só no app
-- (updateReturnAction / emissionLockedChanges): pela API, um usuário podia
--   * limpar return_invoice_requested_at/_key — o que liberaria uma SEGUNDA
--     emissão da NF de devolução (efeito fiscal);
--   * trocar a chave, o depositante, o nº de itens ou o "não corresponde"
--     depois que a NF foi pedida ao ERP.
--
-- Este trigger vale para quem chega pelo PostgREST como usuário do app
-- (papéis `authenticated` e `anon`): operador, gerente e cliente.
-- O worker (service_role), os jobs e o SQL Editor (postgres) e as RPCs
-- security definer (millenium_claim_issue) não passam por ele. Correção
-- manual de uma trava, se um dia for preciso, é pelo SQL Editor.
--
-- As colunas travadas são as mesmas de emissionLockedChanges
-- (lib/return-edit.ts) e da trigger returns_millenium_tracking (028).
-- Roda antes dela (ordem alfabética: guard < tracking).
-- =====================================================================

create or replace function returns_millenium_guard()
returns trigger
language plpgsql
as $$
begin
  if current_user not in ('authenticated', 'anon') then
    return new;
  end if;

  if tg_op = 'INSERT' then
    if new.return_invoice_requested_at is not null or new.return_invoice_requested_key is not null then
      raise exception 'A trava da emissão da NF de devolução só é gravada pela integração.'
        using errcode = '42501';
    end if;
    return new;
  end if;

  if new.return_invoice_requested_at  is distinct from old.return_invoice_requested_at
  or new.return_invoice_requested_key is distinct from old.return_invoice_requested_key then
    raise exception 'A trava da emissão da NF de devolução só é alterada pela integração.'
      using errcode = '42501';
  end if;

  if old.return_invoice_requested_at is not null and (
       new.identifier_type       is distinct from old.identifier_type
    or new.access_key            is distinct from old.access_key
    or new.depositor_id          is distinct from old.depositor_id
    or new.item_count            is distinct from old.item_count
    or new.mismatched_item_count is distinct from old.mismatched_item_count
  ) then
    raise exception 'A NF de devolução já foi pedida ao ERP: a identificação, o depositante e os itens não mudam mais.'
      using errcode = '42501';
  end if;

  return new;
end;
$$;

drop trigger if exists returns_millenium_guard on returns;
create trigger returns_millenium_guard
  before insert or update on returns
  for each row execute function returns_millenium_guard();
