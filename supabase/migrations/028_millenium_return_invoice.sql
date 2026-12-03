-- =====================================================================
-- Integração Millenium (Forever Liss) — NF de devolução automática
--
-- A Edge Function millenium-return-invoice (cron a cada 10 min) busca no
-- ERP Millenium o XML da NF de devolução das devoluções desse depositante
-- recebidas com chave de acesso, e o grava em return_invoice_xml_url —
-- dispensando o anexo manual do cliente na decisão. Ver docs/MILLENIUM.md.
--
-- return_invoice_requested_at / return_invoice_requested_key: a TRAVA da
--   emissão (o POST DEVOLUCAOINTEGRAL EMITE a NF na Sefaz — efeito fiscal).
--   A function grava as duas ANTES do POST, num update condicional
--   (`requested_at is null`), e só as limpa quando tem certeza de que o POST
--   não chegou ao ERP. requested_key guarda a chave emitida: o índice único
--   abaixo impede duas devoluções com a mesma chave (ex.: dois volumes da
--   mesma NF) de dispararem duas emissões para o mesmo IDNFE.
-- return_invoice_fetch_attempts: runs sem XML. Ao atingir o teto da
--   function, a devolução sai da automação e o anexo volta a ser exigido.
-- =====================================================================

alter table returns add column if not exists return_invoice_requested_at timestamptz;
alter table returns add column if not exists return_invoice_requested_key text;
alter table returns add column if not exists return_invoice_fetch_attempts int not null default 0;

-- Uma emissão por chave de acesso, no máximo.
create unique index if not exists uq_returns_millenium_requested_key
  on returns (return_invoice_requested_key)
  where return_invoice_requested_key is not null;

-- Fila da integração: com chave de acesso e ainda sem NF de devolução.
create index if not exists idx_returns_millenium_pending
  on returns (received_at)
  where return_invoice_xml_url is null
    and access_key is not null;
