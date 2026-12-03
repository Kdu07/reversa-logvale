import { describe, it, expect, vi, beforeEach } from 'vitest'
import { submitDecisionAction } from '@/app/(client)/cliente/actions'

// vi.mock é içado para o topo do arquivo — a const precisa ser içada junto
const { FOREVER_CNPJ } = vi.hoisted(() => ({ FOREVER_CNPJ: '11222333000181' }))

// Integração Millenium ligada (nos demais testes ela fica off por falta da env)
vi.mock('@/lib/env', async (importActual) => {
  const actual = await importActual<typeof import('@/lib/env')>()
  return {
    env: {
      ...actual.env,
      milleniumEnabled:       true,
      milleniumDepositorCnpj: FOREVER_CNPJ,
      milleniumSince:         '2026-12-15T03:00:00.000Z',
    },
  }
})

// Mock supabase server client — from('returns') com update e select encadeados
const mockUpdateEq2 = vi.fn()
const mockUpdateEq1 = vi.fn().mockReturnValue({ eq: mockUpdateEq2 })
const mockUpdate    = vi.fn().mockReturnValue({ eq: mockUpdateEq1 })
const mockSingle    = vi.fn()
const mockSelectEq  = vi.fn().mockReturnValue({ single: mockSingle })
const mockSelect    = vi.fn().mockReturnValue({ eq: mockSelectEq })
const mockFrom      = vi.fn().mockReturnValue({ update: mockUpdate, select: mockSelect })

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(() => ({ from: mockFrom })),
}))

vi.mock('@/lib/supabase/get-current-user', () => ({
  getCurrentUser: vi.fn(),
}))

import { getCurrentUser } from '@/lib/supabase/get-current-user'

function mockClient() {
  vi.mocked(getCurrentUser).mockResolvedValue({
    id:      'user-1',
    email:   'test@test.com',
    profile: { id: 'user-1', role: 'client', active: true, full_name: 'Test', phone: null, terms_accepted_at: null, created_at: '' },
  } as never)
}

interface EligibilityRow {
  rv:                            string
  return_invoice_xml_url:        string | null
  access_key:                    string | null
  received_at:                   string
  item_count:                    number
  mismatched_item_count:         number | null
  return_invoice_fetch_attempts: number
  depositors:                    { cnpj: string; active: boolean } | null
}

const ELIGIBLE: EligibilityRow = {
  rv:                            'RV100',
  return_invoice_xml_url:        null,
  access_key:                    '3'.repeat(44),
  received_at:                   '2026-12-16T12:00:00.000Z',
  item_count:                    2,
  mismatched_item_count:         null,
  return_invoice_fetch_attempts: 0,
  depositors:                    { cnpj: FOREVER_CNPJ, active: true },
}

function mockEligibility(patch: Partial<EligibilityRow> = {}) {
  mockSingle.mockResolvedValue({ data: { ...ELIGIBLE, ...patch }, error: null })
}

beforeEach(() => {
  vi.clearAllMocks()
  mockUpdateEq2.mockResolvedValue({ error: null })
})

describe('submitDecisionAction — NF de devolução automática (Millenium)', () => {
  it('aceita decisão sem anexo quando a devolução é elegível', async () => {
    mockClient()
    mockEligibility()

    const result = await submitDecisionAction({
      returnId:             'ret-1',
      decision:             'return_to_stock',
      returnInvoiceXmlPath: null,
    })

    expect(result).toEqual({ ok: true })
    // Sem anexo, a coluna não entra no update — o worker preenche depois
    expect(mockUpdate.mock.calls[0][0]).not.toHaveProperty('return_invoice_xml_url')
  })

  it('continua exigindo o XML para devolução de outro depositante', async () => {
    mockClient()
    mockEligibility({ depositors: { cnpj: '99888777000166', active: true } })

    const result = await submitDecisionAction({
      returnId:             'ret-1',
      decision:             'discard',
      returnInvoiceXmlPath: null,
    })

    expect((result as { error: string }).error).toContain('XML')
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it('continua exigindo o XML quando a devolução não tem chave de acesso', async () => {
    mockClient()
    mockEligibility({ access_key: null })

    const result = await submitDecisionAction({
      returnId:             'ret-1',
      decision:             'repackage',
      returnInvoiceXmlPath: null,
    })

    expect((result as { error: string }).error).toContain('XML')
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  // O modal não pode prometer uma NF que o worker nunca vai gerar: fora da
  // fila dele (mesma regra — isMilleniumCandidate), o anexo volta a ser exigido.
  it.each([
    ['recebida antes de MILLENIUM_SINCE', { received_at: '2026-12-01T12:00:00.000Z' }],
    ['tentativas esgotadas',              { return_invoice_fetch_attempts: 18 }],
    ['Caixa vazia',                       { item_count: 0 }],
    ['Produto não corresponde',           { mismatched_item_count: 1 }],
    ['depositante inativo',               { depositors: { cnpj: FOREVER_CNPJ, active: false } }],
  ] as [string, Partial<EligibilityRow>][])('exige o XML quando a devolução está fora da fila: %s', async (_label, patch) => {
    mockClient()
    mockEligibility(patch)

    const result = await submitDecisionAction({
      returnId:             'ret-1',
      decision:             'return_to_stock',
      returnInvoiceXmlPath: null,
    })

    expect((result as { error: string }).error).toContain('XML')
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it('dispensa o anexo quando o worker já gravou o XML, mesmo fora da fila', async () => {
    mockClient()
    mockEligibility({ return_invoice_xml_url: 'millenium/ret-1.xml', return_invoice_fetch_attempts: 18 })

    const result = await submitDecisionAction({
      returnId:             'ret-1',
      decision:             'discard',
      returnInvoiceXmlPath: null,
    })

    expect(result).toEqual({ ok: true })
    // Nunca apaga o XML que o worker gravou
    expect(mockUpdate.mock.calls[0][0]).not.toHaveProperty('return_invoice_xml_url')
  })

  it('anexo manual (override) grava return_invoice_xml_url sem consultar elegibilidade', async () => {
    mockClient()

    const result = await submitDecisionAction({
      returnId:             'ret-1',
      decision:             'return_to_stock',
      returnInvoiceXmlPath: 'decisions/ret-1/override.xml',
    })

    expect(result).toEqual({ ok: true })
    expect(mockUpdate.mock.calls[0][0]).toMatchObject({
      return_invoice_xml_url: 'decisions/ret-1/override.xml',
    })
    expect(mockSelect).not.toHaveBeenCalled()
  })

  it('store_for_handling sem anexo não consulta elegibilidade nem grava a coluna', async () => {
    mockClient()

    const result = await submitDecisionAction({
      returnId:             'ret-1',
      decision:             'store_for_handling',
      returnInvoiceXmlPath: null,
    })

    expect(result).toEqual({ ok: true })
    expect(mockSelect).not.toHaveBeenCalled()
    expect(mockUpdate.mock.calls[0][0]).not.toHaveProperty('return_invoice_xml_url')
  })
})
