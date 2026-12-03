import { describe, it, expect, vi, beforeEach } from 'vitest'
import { updateReturnAction, getEditReturnDataAction } from '@/lib/actions/edit-return'
import type { ReturnEditInput } from '@/lib/return-edit'

let role: 'operator' | 'manager' | 'client' = 'operator'
vi.mock('@/lib/supabase/get-current-user', () => ({
  getCurrentUser: vi.fn(() => Promise.resolve({ id: 'u-1', email: 'u@test.com', profile: { role } })),
}))

vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: vi.fn(() => ({ from: () => builder('profiles') })),
}))

// Builder encadeável por tabela: registra update/insert e resolve com o
// resultado configurado para a tabela.
let results: Record<string, { data?: unknown; error?: unknown }> = {}
let updates: Record<string, unknown>[] = []
let inserts: Record<string, unknown>[] = []
let updateError: { code?: string; message: string } | null = null
/** Linhas que o update devolve (`.select('id')`); [] = a trava/RLS barrou. */
let updatedRows: { id: string }[] = []
/** Filtros `.is(col, val)` aplicados no update. */
let isFilters: [string, unknown][] = []

function builder(table: string) {
  const b: Record<string, unknown> = {}
  let mode: 'read' | 'update' | 'insert' = 'read'
  for (const m of ['select', 'eq', 'in', 'order']) b[m] = () => b
  b.is = (col: string, val: unknown) => { if (mode === 'update') isFilters.push([col, val]); return b }
  b.update = (v: Record<string, unknown>) => { mode = 'update'; updates.push(v); return b }
  b.insert = (v: Record<string, unknown>) => { mode = 'insert'; inserts.push(v); return b }
  b.single = () => Promise.resolve(results[table] ?? { data: null, error: null })
  b.maybeSingle = () => Promise.resolve(results[table] ?? { data: null, error: null })
  b.then = (ok: (v: unknown) => unknown, ko?: (e: unknown) => unknown) => {
    const r =
      mode === 'update' ? { data: updateError ? null : updatedRows, error: updateError } :
      mode === 'insert' ? { error: null } :
      results[table] ?? { data: [], error: null }
    return Promise.resolve(r).then(ok, ko)
  }
  return b
}

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(() => ({ from: (t: string) => builder(t) })),
}))

const RETURN = {
  id:                  'ret-1',
  status:              'awaiting_decision',
  received_at:         '2026-11-10T12:00:00Z',
  decision_deadline_from: null,
  rv:                  'RV-001',
  identifier_type:     'postal_code',
  access_key:          null,
  postal_code:         '01310100',
  logistics_code:      null,
  illegible_token:     null,
  item_count:          3,
  damaged_item_count:  0,
  depositor_id:        'dep-1',
  final_customer_name: null,
  return_invoice_requested_at: null,
}

const DEPOSITORS = [
  { id: 'dep-1', razao_social: 'ACME',       active: true, cnpj: '1', no_decision_deadline: false },
  {
    id: 'dep-2', razao_social: 'OUTRA', active: true, cnpj: '2', no_decision_deadline: false,
    depositor_cnpjs: [{ cnpj: '2' }, { cnpj: '22' }],
  },
  { id: 'dep-3', razao_social: 'BLACKSKULL', active: true, cnpj: '3', no_decision_deadline: true },
  { id: 'dep-fl', razao_social: 'FOREVER LISS', active: true, cnpj: '4', no_decision_deadline: false },
]

/** millenium_settings com o fluxo Forever ligado para dep-fl (virada antes do recebimento). */
const FOREVER_ON = {
  active: true, grace_minutes: 10, max_attempts: 18, depositor_id: 'dep-fl', since: '2026-11-01T03:00:00Z',
}

/** Chave de 44 dígitos com DV válido. */
async function validKey(nnf = '000001234'): Promise<string> {
  const { accessKeyCheckDigit } = await import('@/lib/access-key')
  const first43 = `352411${'12345678000199'}55001${nnf}1${'12345678'}`
  return first43 + accessKeyCheckDigit(first43)
}

const INPUT: ReturnEditInput = {
  rv:                'RV-001',
  identifierType:    'postal_code',
  accessKey:         null,
  postalCode:        '01310100',
  logisticsCode:     null,
  itemCount:         3,
  damagedItemCount:  0,
  depositorId:       'dep-1',
  finalCustomerName: null,
  restartDeadline:   null,
}

beforeEach(() => {
  role        = 'operator'
  updates     = []
  inserts     = []
  updateError = null
  updatedRows = [{ id: 'ret-1' }]
  isFilters   = []
  results = {
    returns:    { data: { ...RETURN }, error: null },
    depositors: { data: DEPOSITORS, error: null },
    profiles:   { data: [], error: null },
  }
})

describe('updateReturnAction', () => {
  it('nega cliente', async () => {
    role = 'client'
    expect(await updateReturnAction('ret-1', INPUT)).toEqual({ error: 'Acesso negado' })
    expect(updates).toHaveLength(0)
  })

  it('operador não edita devolução já decidida', async () => {
    results.returns = { data: { ...RETURN, status: 'decided' }, error: null }
    const res = await updateReturnAction('ret-1', { ...INPUT, rv: 'RV-002' })
    expect(res).toMatchObject({ error: expect.stringMatching(/gerente/) })
    expect(updates).toHaveLength(0)
  })

  it('gerente edita devolução processada', async () => {
    role = 'manager'
    results.returns = { data: { ...RETURN, status: 'processed' }, error: null }
    const res = await updateReturnAction('ret-1', { ...INPUT, rv: 'RV-002' })
    expect(res).toEqual({ ok: true })
    expect(updates[0]).toMatchObject({ rv: 'RV-002' })
  })

  it('sem alteração não grava', async () => {
    expect(await updateReturnAction('ret-1', INPUT)).toEqual({ error: 'Nenhuma alteração para salvar.' })
    expect(updates).toHaveLength(0)
  })

  it('grava a edição e o histórico (antes/depois)', async () => {
    const res = await updateReturnAction('ret-1', { ...INPUT, itemCount: 4, damagedItemCount: 1 })
    expect(res).toEqual({ ok: true })
    expect(updates[0]).toMatchObject({ item_count: 4, damaged_item_count: 1 })
    expect(updates[0]).not.toHaveProperty('decision_deadline_from')
    expect(inserts[0]).toMatchObject({
      return_id:          'ret-1',
      edited_by:          'u-1',
      deadline_restarted: false,
      changes: [{ field: 'items', label: 'Itens / estado', from: '3 itens · Bom', to: '4 itens · Avaria (1 de 4)' }],
    })
  })

  it('troca de depositante aguardando decisão exige a escolha do prazo', async () => {
    const res = await updateReturnAction('ret-1', { ...INPUT, depositorId: 'dep-2' })
    expect(res).toMatchObject({ error: expect.stringMatching(/prazo/) })
    expect(updates).toHaveLength(0)
  })

  it('reinicia o prazo quando escolhido', async () => {
    const res = await updateReturnAction('ret-1', { ...INPUT, depositorId: 'dep-2', restartDeadline: true })
    expect(res).toEqual({ ok: true })
    expect(updates[0]).toMatchObject({ depositor_id: 'dep-2', warning_sent_at: null })
    expect(updates[0].decision_deadline_from).toEqual(expect.any(String))
    expect(inserts[0]).toMatchObject({
      deadline_restarted: true,
      changes: [{ field: 'depositor', from: 'ACME', to: 'OUTRA' }],
    })
  })

  it('mantém o prazo quando escolhido', async () => {
    const res = await updateReturnAction('ret-1', { ...INPUT, depositorId: 'dep-2', restartDeadline: false })
    expect(res).toEqual({ ok: true })
    expect(updates[0]).not.toHaveProperty('decision_deadline_from')
  })

  it('depositante sem prazo (Blackskull) não pergunta', async () => {
    const res = await updateReturnAction('ret-1', { ...INPUT, depositorId: 'dep-3' })
    expect(res).toEqual({ ok: true })
    expect(updates[0]).not.toHaveProperty('decision_deadline_from')
  })

  it('chave alterada pela equipe limpa a procedência "informada pelo cliente"', async () => {
    const key = '35241112345678000199550010000012341123456780'
    const { accessKeyCheckDigit } = await import('@/lib/access-key')
    const valid = key.slice(0, 43) + accessKeyCheckDigit(key.slice(0, 43))
    const res = await updateReturnAction('ret-1', { ...INPUT, accessKey: valid })
    expect(res).toEqual({ ok: true })
    expect(updates[0]).toMatchObject({
      access_key: valid, access_key_informed_by: null, access_key_informed_at: null,
    })
  })

  it('0 linhas no update (decidida no meio do caminho) não grava histórico', async () => {
    updatedRows = []
    const res = await updateReturnAction('ret-1', { ...INPUT, rv: 'RV-002' })
    expect(res).toMatchObject({ error: expect.stringMatching(/mudou enquanto você editava/) })
    expect(inserts).toHaveLength(0)
  })

  it('RV duplicado vira mensagem amigável', async () => {
    updateError = { code: '23505', message: 'duplicate key' }
    const res = await updateReturnAction('ret-1', { ...INPUT, rv: 'RV-999' })
    expect(res).toEqual({ error: 'Já existe outra devolução com o RV "RV-999".' })
    expect(inserts).toHaveLength(0)
  })
})

describe('fluxo Forever na edição (Fase E)', () => {
  async function emitted() {
    const key = await validKey()
    results.returns = {
      data: {
        ...RETURN, depositor_id: 'dep-fl', identifier_type: 'access_key', access_key: key, postal_code: null,
        return_invoice_requested_at: '2026-11-10T12:15:00Z',
      },
      error: null,
    }
    return { ...INPUT, depositorId: 'dep-fl', identifierType: 'access_key' as const, accessKey: key, postalCode: null }
  }

  it('NF já pedida ao ERP: recusa trocar a chave, para operador e gerente', async () => {
    for (const r of ['operator', 'manager'] as const) {
      role = r
      const base = await emitted()
      const res  = await updateReturnAction('ret-1', { ...base, accessKey: await validKey('000009999') })
      expect(res).toEqual({ error: 'A NF de devolução já foi pedida ao ERP: não dá mais para alterar a chave de acesso.' })
    }
    expect(updates).toHaveLength(0)
  })

  it('NF já pedida ao ERP: recusa depositante, nº de itens e Caixa vazia', async () => {
    const base = await emitted()
    expect(await updateReturnAction('ret-1', { ...base, depositorId: 'dep-1', restartDeadline: false }))
      .toMatchObject({ error: expect.stringMatching(/o depositante/) })
    expect(await updateReturnAction('ret-1', { ...base, itemCount: 5 }))
      .toMatchObject({ error: expect.stringMatching(/o nº de itens/) })
    expect(await updateReturnAction('ret-1', { ...base, itemCount: 0, damagedItemCount: 0 }))
      .toMatchObject({ error: expect.stringMatching(/Caixa vazia/) })
    expect(updates).toHaveLength(0)
  })

  it('NF já pedida ao ERP: RV, Bom → Avaria e cliente final seguem editáveis', async () => {
    const base = await emitted()
    const res  = await updateReturnAction('ret-1', { ...base, rv: 'RV-777', damagedItemCount: 1, finalCustomerName: 'BIA' })
    expect(res).toEqual({ ok: true })
    expect(updates[0]).toMatchObject({ rv: 'RV-777', damaged_item_count: 1, final_customer_name: 'BIA' })
    // Nada travado mudou: o update não precisa da condição da emissão.
    expect(isFilters).toEqual([])
  })

  it('antes da emissão, trocar a chave é condicionado a a NF ainda não ter sido pedida', async () => {
    const res = await updateReturnAction('ret-1', { ...INPUT, accessKey: await validKey() })
    expect(res).toEqual({ ok: true })
    expect(isFilters).toEqual([['return_invoice_requested_at', null]])
  })

  it('a emissão pedida entre a leitura e o update barra a troca', async () => {
    updatedRows = []
    const res = await updateReturnAction('ret-1', { ...INPUT, itemCount: 4 })
    expect(res).toMatchObject({ error: expect.stringMatching(/NF de devolução pedida ao ERP/) })
    expect(inserts).toHaveLength(0)
  })

  it('trocar para o depositante do fluxo Forever não pergunta pelo prazo', async () => {
    results.millenium_settings = { data: FOREVER_ON, error: null }
    const res = await updateReturnAction('ret-1', { ...INPUT, depositorId: 'dep-fl' })
    expect(res).toEqual({ ok: true })
    expect(updates[0]).not.toHaveProperty('decision_deadline_from')
    expect(inserts[0]).toMatchObject({ deadline_restarted: false })
  })

  it('mesmo pedindo reinício, o fluxo Forever não ganha prazo', async () => {
    results.millenium_settings = { data: FOREVER_ON, error: null }
    const res = await updateReturnAction('ret-1', { ...INPUT, depositorId: 'dep-fl', restartDeadline: true })
    expect(res).toEqual({ ok: true })
    expect(updates[0]).not.toHaveProperty('decision_deadline_from')
  })

  it('recebida antes da virada: o depositante Forever cai no fluxo do cliente e pergunta', async () => {
    results.millenium_settings = { data: { ...FOREVER_ON, since: '2026-11-20T03:00:00Z' }, error: null }
    const res = await updateReturnAction('ret-1', { ...INPUT, depositorId: 'dep-fl' })
    expect(res).toMatchObject({ error: expect.stringMatching(/prazo/) })
  })

  it('integração desligada: pergunta como qualquer depositante', async () => {
    results.millenium_settings = { data: { ...FOREVER_ON, active: false }, error: null }
    const res = await updateReturnAction('ret-1', { ...INPUT, depositorId: 'dep-fl' })
    expect(res).toMatchObject({ error: expect.stringMatching(/prazo/) })
  })
})

describe('getEditReturnDataAction', () => {
  it('devolve o estado atual e a base do prazo', async () => {
    const res = await getEditReturnDataAction('ret-1')
    if ('error' in res) throw new Error(res.error)
    expect(res.data).toMatchObject({
      rv: 'RV-001', depositorId: 'dep-1', deadlineFrom: RETURN.received_at, status: 'awaiting_decision',
    })
    expect(res.data.depositors.map((d) => d.id)).toEqual(['dep-1', 'dep-2', 'dep-3', 'dep-fl'])
    // Todos os CNPJs do depositante (principal primeiro); sem o embed, só o principal.
    expect(res.data.depositors.map((d) => d.cnpjs)).toEqual([['1'], ['2', '22'], ['3'], ['4']])
    // Sem millenium_settings (migration ausente / fluxo desligado): nada de Forever.
    expect(res.data).toMatchObject({ invoiceRequestedAt: null, foreverDepositorId: null })
  })

  it('expõe a emissão pedida e o depositante do fluxo Forever', async () => {
    results.millenium_settings = { data: FOREVER_ON, error: null }
    results.returns = { data: { ...RETURN, return_invoice_requested_at: '2026-11-10T12:15:00Z' }, error: null }
    const res = await getEditReturnDataAction('ret-1')
    if ('error' in res) throw new Error(res.error)
    expect(res.data).toMatchObject({ invoiceRequestedAt: '2026-11-10T12:15:00Z', foreverDepositorId: 'dep-fl' })
  })

  it('operador não abre a edição de uma decidida', async () => {
    results.returns = { data: { ...RETURN, status: 'decided' }, error: null }
    expect(await getEditReturnDataAction('ret-1')).toMatchObject({ error: expect.stringMatching(/gerente/) })
  })
})
