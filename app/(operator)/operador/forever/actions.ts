'use server'

import { revalidatePath } from 'next/cache'
import { createClient } from '@/lib/supabase/server'
import { getCurrentUser } from '@/lib/supabase/get-current-user'
import { isSuperUser } from '@/lib/auth/super'
import { readReturnInvoiceKey } from '@/lib/return-invoice-key'
import {
  FLOW_STAGES, FOREVER_BLOCKED_MESSAGE, foreverXmlRule, isForeverDecision,
  type FlowStage, type MilleniumHealth, type NfReason, type NfStage,
} from '@/lib/forever-flow'
import type { ReturnEditChange } from '@/lib/return-edit'
import type { IdentifierType, ReturnDecision, ReturnStatus } from '@/types'

/**
 * Fluxo Forever — o operador decide as devoluções da Forever recebidas a
 * partir da virada, quando a NF de devolução automática está pronta. Ver
 * docs/PLANO-FLUXO-FOREVER.md. Tudo lê a view `returns_forever` (030), que já
 * traz o estágio calculado e só tem linhas com a integração ativa.
 */

export interface ForeverRow {
  id:                   string
  rv:                   string
  status:               ReturnStatus
  decision:             ReturnDecision | null
  decidedAt:            string | null
  identifierType:       IdentifierType
  accessKey:            string | null
  postalCode:           string | null
  logisticsCode:        string | null
  illegibleToken:       string | null
  itemCount:            number
  damagedItemCount:     number | null
  mismatchedItemCount:  number | null
  mismatchDescription:  string | null
  receivedAt:           string
  finalCustomerName:    string | null
  returnInvoiceXmlPath: string | null
  nfStage:              NfStage
  nfReason:             NfReason | null
  flowStage:            FlowStage
  attempts:             number
  maxAttempts:          number
  lastError:            string | null
  lastCheckedAt:        string | null
  /** Fim da carência (a emissão pode sair a partir daqui). */
  emissionAt:           string | null
  /** Quando a emissão foi pedida ao ERP (null = ainda não). */
  requestedAt:          string | null
}

/** `awaiting` = todas aguardando decisão (padrão) · `all` = sem filtro. */
export type ForeverStageFilter = FlowStage | 'awaiting' | 'all'

export interface ForeverListResult {
  rows:   ForeverRow[]
  total:  number
  counts: Record<FlowStage, number>
  health: MilleniumHealth | null
}

const PAGE_SIZE = 50

const LIST_COLUMNS =
  'id, rv, status, decision, decided_at, identifier_type, access_key, postal_code, logistics_code, ' +
  'illegible_token, item_count, damaged_item_count, mismatched_item_count, mismatch_description, ' +
  'received_at, final_customer_name, return_invoice_xml_url, return_invoice_fetch_attempts, ' +
  'return_invoice_last_error, return_invoice_last_checked_at, return_invoice_requested_at, ' +
  'nf_stage, nf_reason, flow_stage, emission_at, millenium_max_attempts'

function isStaff(user: Awaited<ReturnType<typeof getCurrentUser>>): boolean {
  return user.profile.role === 'operator' || isSuperUser(user)
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function toRow(r: any): ForeverRow {
  return {
    id:                   r.id,
    rv:                   r.rv,
    status:               r.status,
    decision:             r.decision ?? null,
    decidedAt:            r.decided_at ?? null,
    identifierType:       r.identifier_type,
    accessKey:            r.access_key ?? null,
    postalCode:           r.postal_code ?? null,
    logisticsCode:        r.logistics_code ?? null,
    illegibleToken:       r.illegible_token ?? null,
    itemCount:            r.item_count,
    damagedItemCount:     r.damaged_item_count ?? null,
    mismatchedItemCount:  r.mismatched_item_count ?? null,
    mismatchDescription:  r.mismatch_description ?? null,
    receivedAt:           r.received_at,
    finalCustomerName:    r.final_customer_name ?? null,
    returnInvoiceXmlPath: r.return_invoice_xml_url ?? null,
    nfStage:              r.nf_stage,
    nfReason:             r.nf_reason ?? null,
    flowStage:            r.flow_stage,
    attempts:             r.return_invoice_fetch_attempts ?? 0,
    maxAttempts:          r.millenium_max_attempts ?? 0,
    lastError:            r.return_invoice_last_error ?? null,
    lastCheckedAt:        r.return_invoice_last_checked_at ?? null,
    emissionAt:           r.emission_at ?? null,
    requestedAt:          r.return_invoice_requested_at ?? null,
  }
}

export async function getForeverReturnsAction(
  filters: { stage?: ForeverStageFilter; rv?: string; page?: number } = {},
): Promise<ForeverListResult | { error: string }> {
  try {
    const user = await getCurrentUser()
    if (!isStaff(user)) return { error: 'Acesso negado' }

    const supabase = createClient()
    const stage    = filters.stage ?? 'awaiting'
    const page     = Math.max(1, filters.page ?? 1)
    const offset   = (page - 1) * PAGE_SIZE

    let query = supabase
      .from('returns_forever')
      .select(LIST_COLUMNS, { count: 'exact' })

    if (stage === 'awaiting')    query = query.eq('status', 'awaiting_decision')
    else if (stage !== 'all')    query = query.eq('flow_stage', stage)
    if (filters.rv)              query = query.ilike('rv', `%${filters.rv}%`)

    // Fila de trabalho: as mais antigas primeiro. Decididas/concluídas: as
    // mais recentes primeiro.
    if (stage === 'decidida')       query = query.order('decided_at',   { ascending: false })
    else if (stage === 'concluida') query = query.order('processed_at', { ascending: false })
    else if (stage === 'all')       query = query.order('received_at',  { ascending: false })
    else                            query = query.order('received_at',  { ascending: true })

    const countOf = (s: FlowStage) => supabase
      .from('returns_forever')
      .select('id', { count: 'exact', head: true })
      .eq('flow_stage', s)

    const [list, healthRes, ...counted] = await Promise.all([
      query.range(offset, offset + PAGE_SIZE - 1),
      supabase.rpc('millenium_health'),
      ...FLOW_STAGES.map(countOf),
    ])
    if (list.error) return { error: list.error.message }

    const counts = Object.fromEntries(
      FLOW_STAGES.map((s, i) => [s, counted[i]?.count ?? 0]),
    ) as Record<FlowStage, number>

    return {
      rows:   (list.data ?? []).map(toRow),
      total:  list.count ?? 0,
      counts,
      health: healthRes.error ? null : (healthRes.data as MilleniumHealth | null),
    }
  } catch (err) {
    return { error: err instanceof Error ? err.message : 'Erro interno' }
  }
}

/** XML enviado pelo modal para a pasta desta devolução em `invoice-xmls`. */
function isDecisionXmlPath(path: string, returnId: string): boolean {
  return path.startsWith(`decisions/${returnId}/`) && path.toLowerCase().endsWith('.xml')
}

const CHANGED_MESSAGE =
  'A devolução mudou enquanto você decidia (outra pessoa decidiu ou a NF automática chegou). Atualize a página e confira.'

export interface ForeverDecisionPayload {
  returnId:             string
  decision:             ReturnDecision
  /** XML anexado pelo operador (`decisions/<id>/…`), quando a regra pede ou aceita. */
  returnInvoiceXmlPath: string | null
}

/**
 * Decisão do operador no fluxo Forever. Revalida tudo no servidor: papel,
 * devolução no fluxo, ainda aguardando, estágio da NF e a regra do XML
 * (`foreverXmlRule`). Nunca grava por cima de um XML que já existe.
 */
export async function decideForeverReturnAction(
  payload: ForeverDecisionPayload,
): Promise<{ ok: true } | { error: string }> {
  try {
    const user = await getCurrentUser()
    if (!isStaff(user)) return { error: 'Acesso negado' }
    if (!isForeverDecision(payload.decision)) return { error: 'Decisão inválida para o fluxo Forever.' }

    const supabase = createClient()
    const { data: current, error: readErr } = await supabase
      .from('returns_forever')
      .select('id, status, nf_stage, nf_reason')
      .eq('id', payload.returnId)
      .maybeSingle()
    if (readErr) return { error: readErr.message }
    if (!current) return { error: 'Esta devolução não está no fluxo Forever.' }
    if (current.status !== 'awaiting_decision') return { error: 'Esta devolução já foi decidida.' }

    const rule = foreverXmlRule(current.nf_stage, current.nf_reason, payload.decision)
    if (rule === 'blocked') return { error: FOREVER_BLOCKED_MESSAGE }

    const xmlPath = rule === 'required' || rule === 'optional' ? payload.returnInvoiceXmlPath : null
    if (xmlPath && !isDecisionXmlPath(xmlPath, payload.returnId)) {
      return { error: 'Arquivo XML inválido para esta devolução.' }
    }
    if (rule === 'required' && !xmlPath) {
      return { error: 'XML da NF de devolução é obrigatório para esta decisão.' }
    }

    const update: Record<string, unknown> = {
      status:          'decided',
      decision:        payload.decision,
      decided_at:      new Date().toISOString(),
      decided_by:      user.id,
      decided_by_type: 'operator',
    }
    if (xmlPath) {
      update.return_invoice_xml_url = xmlPath
      // Best-effort: XML ilegível não bloqueia a decisão, fica só sem a chave.
      const key = await readReturnInvoiceKey(supabase, xmlPath)
      if (key) update.return_invoice_key = key
    }

    let query = supabase
      .from('returns')
      .update(update)
      .eq('id', payload.returnId)
      .eq('status', 'awaiting_decision')
    // Anexo manual só onde não há NF; "NF pronta" só enquanto a NF existir.
    if (xmlPath)             query = query.is('return_invoice_xml_url', null)
    else if (rule === 'none') query = query.not('return_invoice_xml_url', 'is', null)

    const { data: updated, error } = await query.select('id')
    if (error) return { error: error.message }
    if (!updated || updated.length === 0) return { error: CHANGED_MESSAGE }

    revalidatePath('/operador/forever')
    revalidatePath('/operador/tratativas')
    revalidatePath('/operador')
    return { ok: true }
  } catch (err) {
    return { error: err instanceof Error ? err.message : 'Erro interno' }
  }
}

/**
 * "Tentar de novo" de uma devolução em "Falha ao buscar NF": zera as
 * tentativas e o motivo, e o worker volta a consultar na próxima execução.
 * Seguro mesmo se a emissão já foi pedida: a trava continua e o worker só
 * consulta (nunca emite duas vezes). Fica registrado no histórico de edições.
 */
export async function retryForeverInvoiceAction(
  returnId: string,
): Promise<{ ok: true } | { error: string }> {
  try {
    const user = await getCurrentUser()
    if (!isStaff(user)) return { error: 'Acesso negado' }

    const supabase = createClient()
    const { data: current, error: readErr } = await supabase
      .from('returns_forever')
      .select('id, nf_stage, return_invoice_fetch_attempts')
      .eq('id', returnId)
      .maybeSingle()
    if (readErr) return { error: readErr.message }
    if (!current) return { error: 'Esta devolução não está no fluxo Forever.' }
    if (current.nf_stage !== 'falha') {
      return { error: 'Só dá para tentar de novo quando a busca da NF falhou.' }
    }

    const attempts = Number(current.return_invoice_fetch_attempts ?? 0)
    const { data: updated, error } = await supabase
      .from('returns')
      .update({ return_invoice_fetch_attempts: 0, return_invoice_last_error: null })
      .eq('id', returnId)
      .eq('return_invoice_fetch_attempts', attempts)
      .select('id')
    if (error) return { error: error.message }
    if (!updated || updated.length === 0) return { error: 'A devolução mudou. Atualize a página e confira.' }

    const changes: ReturnEditChange[] = [
      { field: 'invoice_attempts', label: 'Tentativas da NF', from: String(attempts), to: '0' },
    ]
    const { error: logErr } = await supabase.from('return_edits').insert({
      return_id: returnId,
      edited_by: user.id,
      changes,
    })
    if (logErr) console.error('[retryForeverInvoiceAction] histórico não gravado:', logErr.message)

    revalidatePath('/operador/forever')
    return { ok: true }
  } catch (err) {
    return { error: err instanceof Error ? err.message : 'Erro interno' }
  }
}
