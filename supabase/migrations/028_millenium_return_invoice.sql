-- =====================================================================
-- Integração Millenium (Forever Liss) — NF de devolução automática
--
-- A Edge Function millenium-return-invoice (cron a cada 10 min) busca no
-- ERP Millenium o XML da NF de devolução das devoluções desse depositante
-- recebidas com chave de acesso, e o grava em return_invoice_xml_url —
-- dispensando o anexo manual do cliente na decisão. Ver docs/MILLENIUM.md.
--
-- return_invoice_requested_at: quando o POST DEVOLUCAOINTEGRAL (que EMITE
--   a NF na Sefaz via ERP) foi disparado. Preenchido uma única vez — é a
--   trava de idempotência para nunca emitir em duplicidade.
-- return_invoice_fetch_attempts: tentativas de busca do XML após a
--   emissão. Ao atingir o teto da function, a devolução sai da fila e
--   fica para o anexo manual (fallback que já existe).
-- =====================================================================

alter table returns add column if not exists return_invoice_requested_at timestamptz;
alter table returns add column if not exists return_invoice_fetch_attempts int not null default 0;

-- Fila da integração: com chave de acesso e ainda sem NF de devolução.
create index if not exists idx_returns_millenium_pending
  on returns (received_at)
  where return_invoice_xml_url is null
    and access_key is not null;
