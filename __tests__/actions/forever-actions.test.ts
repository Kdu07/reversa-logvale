import { describe, it, expect, vi, beforeEach } from 'vitest'
import {
  decideForeverReturnAction, getForeverReturnsAction, retryForeverInvoiceAction,
} from '@/app/(operator)/operador/forever/actions'
import { FOREVER_BLOCKED_MESSAGE } from '@/lib/forever-flow'

// ── auth ─────────────────────────────────────────────────────────────
const getCurrentUser = vi.fn()
vi.mock('@/lib/supabase/get-current-user', () => ({ getCurrentUser: () => getCurrentUser() }))
const isSuperUser = vi.fn()
vi.mock('@/lib/auth/super', () => ({ isSuperUser: (u: unknown) => isSuperUser(u) }))

const readReturnInvoiceKey = vi.fn()
vi.mock('@/lib/return-invoice-key', () => ({
  readReturnInvoiceKey: (...args: unknown[]) => readReturnInvoiceKey(...args),
}))

// ── Supabase (builder encadeável que registra as chamadas) ───────────
type Call = { table: string; method: string; args: unknown[] }
let calls: Call[] = []
let viewRow: Record<string, unknown> | null = null
let listResult: { data: unknown; count?: number; error: unknown } = { data: [], count: 0, error: null }
let updateResult: { data: unknown; error: unknown } = { data: [{ id: 'r-1' }], error: null }
let insertResult: { error: unknown } = { error: null }
let health: unknown = { status: 'ok' }

function builder(table: string) {
  const b: Record<string, unknown> = {}
  let mode: 'read' | 'update' | 'insert' = 'read'
  for (const m of ['select', 'eq', 'is', 'not', 'in', 'ilike', 'order', 'range', 'update', 'insert']) {
    b[m] = vi.fn((...args: unknown[]) => {
      calls.push({ table, method: m, args })
      if (m === 'update') mode = 'update'
      if (m === 'insert') mode = 'insert'
      return b
    })
  }
  b.maybeSingle = vi.fn(() => Promise.resolve({ data: viewRow, error: null }))
  b.then = (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) =>
    Promise.resolve(mode === 'update' ? updateResult : mode === 'insert' ? insertResult : listResult)
      .then(resolve, reject)
  return b
}

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(() => ({
    from: (table: string) => builder(table),
    rpc:  (name: string) => { calls.push({ table: 'rpc', method: name, args: [] }); return Promise.resolve({ data: health, error: null }) },
  })),
}))

const callsOf = (table: string, method: string) => calls.filter((c) => c.table === table && c.method === method)

function as(role: string) {
  getCurrentUser.mockResolvedValue({
    id: 'op-1', email: 'op@test.com',
    profile: { id: 'op-1', role, active: true, full_name: 'Op', phone: null, terms_accepted_at: null, created_at: '' },
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  calls        = []
  viewRow      = null
  listResult   = { data: [], count: 0, error: null }
  updateResult = { data: [{ id: 'r-1' }], error: null }
  insertResult = { error: null }
  health       = { status: 'ok' }
  isSuperUser.mockReturnValue(false)
  readReturnInvoiceKey.mockResolvedValue(null)
  as('operator')
})

describe('decideForeverReturnAction', () => {
  const decide = (decision: string, xml: string | null = null) =>
    decideForeverReturnAction({ returnId: 'r-1', decision: decision as never, returnInvoiceXmlPath: xml })

  it('nega acesso a quem não é operador nem super', async () => {
    as('client')
    expect(await decide('return_to_stock')).toEqual({ error: 'Acesso negado' })
    expect(calls).toHaveLength(0)
  })

  it('recusa Reenvio/Reembalagem sem consultar o banco', async () => {
    expect((await decide('reship')) as { error: string }).toHaveProperty('error')
    expect((await decide('repackage')) as { error: string }).toHaveProperty('error')
    expect(calls).toHaveLength(0)
  })

  it('devolução fora do fluxo Forever', async () => {
    viewRow = null
    expect(await decide('return_to_stock')).toEqual({ error: 'Esta devolução não está no fluxo Forever.' })
    expect(callsOf('returns', 'update')).toHaveLength(0)
  })

  it('devolução já decidida', async () => {
    viewRow = { id: 'r-1', status: 'decided', nf_stage: 'nf_ok', nf_reason: null }
    expect(await decide('return_to_stock')).toEqual({ error: 'Esta devolução já foi decidida.' })
  })

  it('carência / busca: bloqueado no servidor', async () => {
    for (const stage of ['carencia', 'buscando']) {
      viewRow = { id: 'r-1', status: 'awaiting_decision', nf_stage: stage, nf_reason: null }
      expect(await decide('store_for_handling')).toEqual({ error: FOREVER_BLOCKED_MESSAGE })
    }
    expect(callsOf('returns', 'update')).toHaveLength(0)
  })

  it('NF pronta: decide sem anexo, como operador, só se a NF ainda existir', async () => {
    viewRow = { id: 'r-1', status: 'awaiting_decision', nf_stage: 'nf_ok', nf_reason: null }

    // Um XML mandado mesmo assim é ignorado: nunca grava por cima da NF automática.
    expect(await decide('return_to_stock', 'decisions/r-1/1.xml')).toEqual({ ok: true })

    const [update] = callsOf('returns', 'update')
    expect(update.args[0]).toMatchObject({
      status: 'decided', decision: 'return_to_stock', decided_by: 'op-1', decided_by_type: 'operator',
    })
    expect(update.args[0]).not.toHaveProperty('return_invoice_xml_url')
    expect(callsOf('returns', 'eq')).toContainEqual({ table: 'returns', method: 'eq', args: ['status', 'awaiting_decision'] })
    expect(callsOf('returns', 'not')).toContainEqual({ table: 'returns', method: 'not', args: ['return_invoice_xml_url', 'is', null] })
    expect(readReturnInvoiceKey).not.toHaveBeenCalled()
  })

  it('falha: Estoque exige o XML; Tratativa não', async () => {
    viewRow = { id: 'r-1', status: 'awaiting_decision', nf_stage: 'falha', nf_reason: null }
    expect(await decide('return_to_stock')).toEqual({ error: 'XML da NF de devolução é obrigatório para esta decisão.' })
    expect(await decide('store_for_handling')).toEqual({ ok: true })
    expect(callsOf('returns', 'update')[0].args[0]).not.toHaveProperty('return_invoice_xml_url')
  })

  it('XML anexado grava o caminho e a chave, só onde não há NF', async () => {
    viewRow = { id: 'r-1', status: 'awaiting_decision', nf_stage: 'sem_automacao', nf_reason: 'sem_chave' }
    readReturnInvoiceKey.mockResolvedValue('9'.repeat(44))

    expect(await decide('discard', 'decisions/r-1/123.xml')).toEqual({ ok: true })

    expect(callsOf('returns', 'update')[0].args[0]).toMatchObject({
      return_invoice_xml_url: 'decisions/r-1/123.xml', return_invoice_key: '9'.repeat(44),
    })
    expect(callsOf('returns', 'is')).toContainEqual({ table: 'returns', method: 'is', args: ['return_invoice_xml_url', null] })
  })

  it('recusa XML de outra devolução', async () => {
    viewRow = { id: 'r-1', status: 'awaiting_decision', nf_stage: 'falha', nf_reason: null }
    expect(await decide('discard', 'decisions/r-2/1.xml')).toEqual({ error: 'Arquivo XML inválido para esta devolução.' })
    expect(callsOf('returns', 'update')).toHaveLength(0)
  })

  it('Caixa vazia: decide sem XML', async () => {
    viewRow = { id: 'r-1', status: 'awaiting_decision', nf_stage: 'sem_automacao', nf_reason: 'caixa_vazia' }
    expect(await decide('return_to_stock')).toEqual({ ok: true })
  })

  it('nenhuma linha atualizada (decidida por outro / NF chegou) → pede para conferir', async () => {
    viewRow = { id: 'r-1', status: 'awaiting_decision', nf_stage: 'nf_ok', nf_reason: null }
    updateResult = { data: [], error: null }
    const result = await decide('return_to_stock')
    expect((result as { error: string }).error).toMatch(/mudou enquanto você decidia/)
  })

  it('revalida a tela Forever e as Tratativas', async () => {
    viewRow = { id: 'r-1', status: 'awaiting_decision', nf_stage: 'nf_ok', nf_reason: null }
    const { revalidatePath } = await import('next/cache')
    await decide('store_for_handling')
    expect(revalidatePath).toHaveBeenCalledWith('/operador/forever')
    expect(revalidatePath).toHaveBeenCalledWith('/operador/tratativas')
  })
})

describe('retryForeverInvoiceAction', () => {
  it('só em "Falha ao buscar NF"', async () => {
    viewRow = { id: 'r-1', nf_stage: 'buscando', return_invoice_fetch_attempts: 4 }
    expect(await retryForeverInvoiceAction('r-1')).toEqual({ error: 'Só dá para tentar de novo quando a busca da NF falhou.' })
    expect(callsOf('returns', 'update')).toHaveLength(0)
  })

  it('zera tentativas e motivo (condicional) e registra no histórico', async () => {
    viewRow = { id: 'r-1', nf_stage: 'falha', return_invoice_fetch_attempts: 18 }

    expect(await retryForeverInvoiceAction('r-1')).toEqual({ ok: true })

    expect(callsOf('returns', 'update')[0].args[0]).toEqual({ return_invoice_fetch_attempts: 0, return_invoice_last_error: null })
    expect(callsOf('returns', 'eq')).toContainEqual({ table: 'returns', method: 'eq', args: ['return_invoice_fetch_attempts', 18] })
    expect(callsOf('return_edits', 'insert')[0].args[0]).toEqual({
      return_id: 'r-1', edited_by: 'op-1',
      changes: [{ field: 'invoice_attempts', label: 'Tentativas da NF', from: '18', to: '0' }],
    })
  })

  it('devolução mudou no meio → erro, sem histórico', async () => {
    viewRow = { id: 'r-1', nf_stage: 'falha', return_invoice_fetch_attempts: 18 }
    updateResult = { data: [], error: null }
    expect(await retryForeverInvoiceAction('r-1')).toHaveProperty('error')
    expect(callsOf('return_edits', 'insert')).toHaveLength(0)
  })
})

describe('getForeverReturnsAction', () => {
  const raw = {
    id: 'r-1', rv: 'RV-1', status: 'awaiting_decision', decision: null, decided_at: null,
    identifier_type: 'access_key', access_key: '4'.repeat(44), postal_code: null, logistics_code: null,
    illegible_token: null, item_count: 2, damaged_item_count: 0, mismatched_item_count: null,
    mismatch_description: null, received_at: '2026-12-03T12:00:00Z', final_customer_name: null,
    return_invoice_xml_url: null, return_invoice_fetch_attempts: 2, return_invoice_last_error: 'x',
    return_invoice_last_checked_at: null, return_invoice_requested_at: '2026-12-03T12:11:00Z',
    nf_stage: 'buscando', nf_reason: null, flow_stage: 'buscando', emission_at: '2026-12-03T12:10:00Z',
    millenium_max_attempts: 18,
  }

  it('padrão: aguardando decisão, mais antigas primeiro, com contadores e saúde', async () => {
    listResult = { data: [raw], count: 1, error: null }
    health = { status: 'failing', lastStopped: 'relay fora' }

    const result = await getForeverReturnsAction()

    expect(result).not.toHaveProperty('error')
    const ok = result as Exclude<typeof result, { error: string }>
    expect(ok.rows[0]).toMatchObject({
      id: 'r-1', flowStage: 'buscando', nfStage: 'buscando', attempts: 2, maxAttempts: 18,
      lastError: 'x', requestedAt: '2026-12-03T12:11:00Z', emissionAt: '2026-12-03T12:10:00Z',
    })
    expect(ok.counts.nf_pronta).toBe(1)
    expect(ok.health).toEqual({ status: 'failing', lastStopped: 'relay fora' })
    expect(callsOf('returns_forever', 'eq')).toContainEqual({ table: 'returns_forever', method: 'eq', args: ['status', 'awaiting_decision'] })
    expect(callsOf('returns_forever', 'order')).toContainEqual({ table: 'returns_forever', method: 'order', args: ['received_at', { ascending: true }] })
  })

  it('decididas: filtra o estágio e ordena pela decisão mais recente', async () => {
    await getForeverReturnsAction({ stage: 'decidida', rv: 'RV-9' })
    expect(callsOf('returns_forever', 'eq')).toContainEqual({ table: 'returns_forever', method: 'eq', args: ['flow_stage', 'decidida'] })
    expect(callsOf('returns_forever', 'order')).toContainEqual({ table: 'returns_forever', method: 'order', args: ['decided_at', { ascending: false }] })
    expect(callsOf('returns_forever', 'ilike')).toContainEqual({ table: 'returns_forever', method: 'ilike', args: ['rv', '%RV-9%'] })
  })

  it('nega acesso ao cliente', async () => {
    as('client')
    expect(await getForeverReturnsAction()).toEqual({ error: 'Acesso negado' })
  })
})
