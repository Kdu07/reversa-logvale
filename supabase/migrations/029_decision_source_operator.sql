-- =====================================================================
-- 029 — Decisão tomada pelo operador (fluxo Forever)
--
-- No fluxo Forever (030) quem decide é o operador da Logvale, depois que a
-- NF de devolução chega do ERP. `decided_by` guarda quem foi;
-- `decided_by_type = 'operator'` distingue das decisões do cliente e das
-- automáticas (72h) nos relatórios e no dashboard.
--
-- Arquivo separado de propósito: um valor novo de enum não pode ser usado na
-- mesma transação em que é criado.
-- =====================================================================

alter type decision_source add value if not exists 'operator';
