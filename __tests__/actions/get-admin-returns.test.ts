import { describe, it, expect, vi, beforeEach } from 'vitest'
import { getAdminReturnsAction } from '@/app/(manager)/admin/devolucoes/actions'

// ── assertManager → getCurrentUser ───────────────────────────────────
const getCurrentUser = vi.fn()
vi.mock('@/lib/supabase/get-current-user', () => ({
  getCurrentUser: () => getCurrentUser(),
}))
vi.mock('@/lib/auth/super', () => ({ isSuperUser: vi.fn().mockReturnValue(false) }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn() }))

vi.mock('@/lib/supabase/storage', () => ({
  buildSignedUrlMap: vi.fn((_c: unknown, _bucket: string, paths: string[]) =>
    Promise.resolve(new Map(paths.map((p) => [p, `signed:${p}`]))),
  ),
}))

// ── Supabase server client (thenable builder) ────────────────────────
let returnsResult: { data: unknown; count?: number; error: unknown }
const ilikeCalls: unknown[][] = []
const eqCalls:    unknown[][] = []
const calls:      unknown[][] = []
let depositorsResult: { data: unknown; error: unknown } = { data: [], error: null }
/** Tabelas/views consultadas, em ordem. */
const tables:     string[] = []
/** Linha de millenium_settings (null = fluxo Forever sem configuração). */
let settingsRow: Record<string, unknown> | null = null

function builder() {
  const b: Record<string, unknown> = {}
  const chain = () => b
  for (const m of ['select', 'order', 'range']) b[m] = vi.fn(chain)
  b.ilike = vi.fn((c: string, v: unknown) => { ilikeCalls.push([c, v]); return b })
  b.eq    = vi.fn((c: string, v: unknown) => { eqCalls.push([c, v]); return b })
  for (const m of ['gt', 'is', 'gte', 'lte', 'or', 'in']) {
    b[m] = vi.fn((...args: unknown[]) => { calls.push([m, ...args]); return b })
  }
  b.then  = (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) =>
    Promise.resolve(returnsResult).then(resolve, reject)
  return b
}

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(() => ({
    from: (table: string) => {
      tables.push(table)
      if (table === 'millenium_settings') {
        return { select: () => ({ maybeSingle: () => Promise.resolve({ data: settingsRow, error: null }) }) }
      }
      if (table !== 'depositors') return builder()
      const d: Record<string, unknown> = {}
      d.select = vi.fn(() => d)
      d.eq     = vi.fn(() => d)
      d.then   = (resolve: (v: unknown) => unknown) => Promise.resolve(depositorsResult).then(resolve)
      return d
    },
  })),
}))

function asManager() {
  getCurrentUser.mockResolvedValue({
    id: 'm-1', email: 'm@logvale.com',
    profile: { id: 'm-1', role: 'manager', active: true, full_name: 'M', phone: null, terms_accepted_at: '2024-01-01', created_at: '' },
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  ilikeCalls.length = 0
  eqCalls.length = 0
  calls.length = 0
  tables.length = 0
  settingsRow = null
  depositorsResult = { data: [], error: null }
  asManager()
  returnsResult = { data: [], count: 0, error: null }
})

describe('getAdminReturnsAction', () => {
  it('mapeia linhas com fotos, depositante e operador', async () => {
    returnsResult = {
      data: [{
        id: 'r-1', rv: 'RV-1', status: 'decided', decision: 'discard', decided_by_type: 'client',
        received_at: '2025-01-01', decided_at: '2025-01-02', processed_at: null,
        identifier_type: 'access_key', access_key: '4'.repeat(44), postal_code: null, illegible_token: null,
        item_count: 2, damaged_item_count: 1, return_invoice_xml_url: 'xml/ret.xml',
        depositors: { razao_social: 'Acme' }, profiles: { full_name: 'Operador X' },
        return_photos: [
          { photo_type: 'box',  storage_path: 'box/b.jpg',  position: 1 },
          { photo_type: 'box',  storage_path: 'box/a.jpg',  position: 0 },
          { photo_type: 'item', storage_path: 'item/i.jpg', position: 0 },
        ],
      }],
      count: 1, error: null,
    }

    const result = await getAdminReturnsAction()

    expect(result).not.toHaveProperty('error')
    const ok = result as unknown as { rows: Record<string, unknown>[]; total: number }
    expect(ok.total).toBe(1)
    expect(ok.rows[0]).toMatchObject({
      id: 'r-1', depositorName: 'Acme', operatorName: 'Operador X',
      itemCount: 2, damagedItemCount: 1,
      // XMLs saem como path cru (assinados on-click pelo DownloadXmlButton), não como signed URL
      returnInvoiceXmlPath: 'xml/ret.xml',
      boxPhotoUrls:  ['signed:box/a.jpg', 'signed:box/b.jpg'], // ordenado por position
      itemPhotoUrls: ['signed:item/i.jpg'],
    })
  })

  it('aplica filtros de rv e status', async () => {
    await getAdminReturnsAction({ rv: 'RV-9', status: 'processed' })

    expect(ilikeCalls).toContainEqual(['rv', '%RV-9%'])
    expect(eqCalls).toContainEqual(['status', 'processed'])
  })

  it('aplica os filtros vindos do dashboard', async () => {
    await getAdminReturnsAction({
      depositorId: 'dep-1', decision: 'discard', condition: 'good', noKey: true,
      from: '2026-11-01', to: '2026-11-17',
    })

    expect(eqCalls).toContainEqual(['depositor_id', 'dep-1'])
    expect(eqCalls).toContainEqual(['decision', 'discard'])
    expect(eqCalls).toContainEqual(['damaged_item_count', 0])
    expect(calls).toContainEqual(['gt', 'item_count', 0])
    expect(calls).toContainEqual(['is', 'mismatched_item_count', null])
    expect(calls).toContainEqual(['is', 'access_key', null])
    expect(calls).toContainEqual(['gte', 'received_at', '2026-11-01T03:00:00.000Z'])
    expect(calls).toContainEqual(['lte', 'received_at', '2026-11-18T02:59:59.999Z'])
  })

  it.each([
    ['damaged',    ['gt', 'damaged_item_count', 0]],
    ['mismatched', ['gt', 'mismatched_item_count', 0]],
  ] as const)('estado %s', async (condition, expected) => {
    await getAdminReturnsAction({ condition })
    expect(calls).toContainEqual(expected)
  })

  it('estado caixa vazia', async () => {
    await getAdminReturnsAction({ condition: 'empty' })
    expect(eqCalls).toContainEqual(['item_count', 0])
  })

  it('filtro de prazo: só aguardando e sem os depositantes sem prazo', async () => {
    depositorsResult = { data: [{ id: 'bsk' }], error: null }

    await getAdminReturnsAction({ deadline: 'urgent' })

    expect(eqCalls).toContainEqual(['status', 'awaiting_decision'])
    const or = calls.find((c) => c[0] === 'or')
    expect(or?.[1]).toMatch(/^and\(or\(and\(decision_deadline_from\.is\.null,received_at\.lt\./)
    expect(or?.[1]).toContain('depositor_id.not.in.(bsk)')
  })

  it('erro ao buscar depositantes sem prazo vira erro da action', async () => {
    depositorsResult = { data: null, error: new Error('dep down') }
    expect(await getAdminReturnsAction({ deadline: 'overdue' })).toEqual({ error: 'dep down' })
  })

  it('propaga erro do banco', async () => {
    returnsResult = { data: null, count: 0, error: new Error('db down') }

    const result = await getAdminReturnsAction()

    expect(result).toEqual({ error: 'db down' })
  })

  it('nega acesso a quem não é manager', async () => {
    getCurrentUser.mockResolvedValue({
      id: 'op-1', email: 'op@test.com',
      profile: { id: 'op-1', role: 'operator', active: true, full_name: 'Op', phone: null, terms_accepted_at: null, created_at: '' },
    })

    const result = await getAdminReturnsAction()

    expect(result).toEqual({ error: 'Acesso negado' })
  })
})

describe('fluxo Forever na lista do admin', () => {
  it('forever=<estágio> lê a view returns_forever filtrando o estágio', async () => {
    await getAdminReturnsAction({ forever: 'nf_pronta' })
    expect(tables).toContain('returns_forever')
    expect(tables).not.toContain('returns')
    expect(eqCalls).toContainEqual(['flow_stage', 'nf_pronta'])
  })

  it('forever=awaiting pega os estágios de quem aguarda decisão; all não filtra estágio', async () => {
    await getAdminReturnsAction({ forever: 'awaiting' })
    const inCall = calls.find((c) => c[0] === 'in')
    expect(inCall?.[1]).toBe('flow_stage')
    expect(inCall?.[2]).toEqual(['nf_pronta', 'falha', 'sem_automacao', 'carencia', 'buscando'])

    calls.length = 0
    eqCalls.length = 0
    await getAdminReturnsAction({ forever: 'all' })
    expect(calls.find((c) => c[0] === 'in')).toBeUndefined()
    expect(eqCalls.find((c) => c[0] === 'flow_stage')).toBeUndefined()
  })

  it('sem o filtro, continua lendo returns', async () => {
    await getAdminReturnsAction({ status: 'decided' })
    expect(tables).toEqual(['returns'])
  })

  it('prazo com o fluxo ligado deixa as devoluções Forever de fora', async () => {
    settingsRow = { active: true, grace_minutes: 10, max_attempts: 18, depositor_id: 'dep-fl', since: '2026-11-01T03:00:00Z' }
    await getAdminReturnsAction({ deadline: 'overdue' })
    const or = calls.find((c) => c[0] === 'or')
    expect(or?.[1]).toContain('or(depositor_id.is.null,depositor_id.neq.dep-fl,received_at.lt."2026-11-01T03:00:00.000Z")')
  })

  it('prazo com o fluxo desligado: sem exclusão do Forever', async () => {
    await getAdminReturnsAction({ deadline: 'overdue' })
    const or = calls.find((c) => c[0] === 'or')
    expect(or?.[1]).not.toContain('neq')
  })
})
