import { describe, it, expect, vi, beforeEach } from 'vitest'
import { submitDecisionAction } from '@/app/(client)/cliente/actions'

// vi.mock é içado para o topo do arquivo — a const precisa ser içada junto
const { FOREVER_CNPJ } = vi.hoisted(() => ({ FOREVER_CNPJ: '11222333000181' }))

// Integração Millenium ligada (nos demais testes ela fica off por falta da env)
vi.mock('@/lib/env', async (importActual) => {
  const actual = await importActual<typeof import('@/lib/env')>()
  return {
    env: { ...actual.env, milleniumEnabled: true, milleniumDepositorCnpj: FOREVER_CNPJ },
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

function mockEligibility(data: { access_key: string | null; depositors: { cnpj: string } | null }) {
  mockSingle.mockResolvedValue({ data, error: null })
}

beforeEach(() => {
  vi.clearAllMocks()
  mockUpdateEq2.mockResolvedValue({ error: null })
})

describe('submitDecisionAction — NF de devolução automática (Millenium)', () => {
  it('aceita decisão sem anexo quando a devolução é elegível', async () => {
    mockClient()
    mockEligibility({ access_key: '3'.repeat(44), depositors: { cnpj: FOREVER_CNPJ } })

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
    mockEligibility({ access_key: '3'.repeat(44), depositors: { cnpj: '99888777000166' } })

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
    mockEligibility({ access_key: null, depositors: { cnpj: FOREVER_CNPJ } })

    const result = await submitDecisionAction({
      returnId:             'ret-1',
      decision:             'repackage',
      returnInvoiceXmlPath: null,
    })

    expect((result as { error: string }).error).toContain('XML')
    expect(mockUpdate).not.toHaveBeenCalled()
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
