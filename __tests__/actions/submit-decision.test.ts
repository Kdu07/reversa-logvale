import { describe, it, expect, vi, beforeEach } from 'vitest'
import { submitDecisionAction } from '@/app/(client)/cliente/actions'

// Mock supabase server client
const mockEq2   = vi.fn()
const mockEq1   = vi.fn().mockReturnValue({ eq: mockEq2 })
const mockUpdate = vi.fn().mockReturnValue({ eq: mockEq1 })
// returns_forever: a devolução está no fluxo Forever? (null = não)
const mockForever = vi.fn()
const mockFrom   = vi.fn((table: string) => table === 'returns_forever'
  ? { select: () => ({ eq: () => ({ maybeSingle: mockForever }) }) }
  : { update: mockUpdate })

const mockDownload = vi.fn()

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(() => ({ from: mockFrom, storage: { from: () => ({ download: mockDownload }) } })),
}))

vi.mock('@/lib/supabase/get-current-user', () => ({
  getCurrentUser: vi.fn(),
}))

import { getCurrentUser } from '@/lib/supabase/get-current-user'

function mockClient(role: string) {
  vi.mocked(getCurrentUser).mockResolvedValue({
    id:      'user-1',
    email:   'test@test.com',
    profile: { id: 'user-1', role, active: true, full_name: 'Test', phone: null, terms_accepted_at: null, created_at: '' },
  } as never)
}

beforeEach(() => {
  vi.clearAllMocks()
  mockEq2.mockResolvedValue({ error: null })
  mockDownload.mockResolvedValue({ data: null, error: { message: 'not found' } })
  mockForever.mockResolvedValue({ data: null, error: null })
})

describe('submitDecisionAction', () => {
  it('retorna {ok:true} para decisão válida com XML', async () => {
    mockClient('client')

    const result = await submitDecisionAction({
      returnId:             'ret-1',
      decision:             'return_to_stock',
      returnInvoiceXmlPath: 'decisions/ret-1/file.xml',
    })

    expect(result).toEqual({ ok: true })
    expect(mockUpdate).toHaveBeenCalled()
  })

  it('grava a chave da NF de devolução lida do XML', async () => {
    mockClient('client')
    const key = '52060433009911002506550120000007800267301615'
    mockDownload.mockResolvedValue({ data: new Blob([`<NFe><infNFe Id="NFe${key}"/></NFe>`]), error: null })

    const result = await submitDecisionAction({
      returnId:             'ret-1',
      decision:             'discard',
      returnInvoiceXmlPath: 'decisions/ret-1/file.xml',
    })

    expect(result).toEqual({ ok: true })
    expect(mockUpdate).toHaveBeenCalledWith(expect.objectContaining({ return_invoice_key: key }))
  })

  it('XML ilegível não bloqueia a decisão — só fica sem a chave', async () => {
    mockClient('client')

    const result = await submitDecisionAction({
      returnId:             'ret-1',
      decision:             'discard',
      returnInvoiceXmlPath: 'decisions/ret-1/file.xml',
    })

    expect(result).toEqual({ ok: true })
    expect(mockUpdate).toHaveBeenCalledWith(expect.not.objectContaining({ return_invoice_key: expect.anything() }))
  })

  it('retorna {ok:true} para store_for_handling sem XML', async () => {
    mockClient('client')

    const result = await submitDecisionAction({
      returnId:             'ret-1',
      decision:             'store_for_handling',
      returnInvoiceXmlPath: null,
    })

    expect(result).toEqual({ ok: true })
    // Sem anexo a coluna não é tocada (nunca grava null por cima de um XML já salvo)
    expect(mockUpdate.mock.calls[0][0]).not.toHaveProperty('return_invoice_xml_url')
  })

  it('retorna erro quando XML é obrigatório e está ausente', async () => {
    mockClient('client')

    const result = await submitDecisionAction({
      returnId:             'ret-1',
      decision:             'discard',
      returnInvoiceXmlPath: null,
    })

    expect(result).toHaveProperty('error')
    expect((result as { error: string }).error).toContain('XML')
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it('recusa devolução do fluxo Forever (quem decide é a Logvale)', async () => {
    mockClient('client')
    mockForever.mockResolvedValue({ data: { id: 'ret-1' }, error: null })

    const result = await submitDecisionAction({
      returnId:             'ret-1',
      decision:             'store_for_handling',
      returnInvoiceXmlPath: null,
    })

    expect(result).toEqual({ error: 'Esta devolução é decidida pela Logvale.' })
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it('retorna erro de acesso negado quando role não é client', async () => {
    mockClient('operator')

    const result = await submitDecisionAction({
      returnId:             'ret-1',
      decision:             'store_for_handling',
      returnInvoiceXmlPath: null,
    })

    expect(result).toEqual({ error: 'Acesso negado' })
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it('retorna erro quando Supabase falha', async () => {
    mockClient('client')
    mockEq2.mockResolvedValue({ error: { message: 'DB error' } })

    const result = await submitDecisionAction({
      returnId:             'ret-1',
      decision:             'store_for_handling',
      returnInvoiceXmlPath: null,
    })

    expect(result).toEqual({ error: 'DB error' })
  })

  it('revalida paths corretos após sucesso', async () => {
    mockClient('client')
    const { revalidatePath } = await import('next/cache')

    await submitDecisionAction({
      returnId:             'ret-1',
      decision:             'store_for_handling',
      returnInvoiceXmlPath: null,
    })

    expect(revalidatePath).toHaveBeenCalledWith('/cliente')
    expect(revalidatePath).toHaveBeenCalledWith('/cliente/historico')
  })
})

describe('submitDecisionAction — Reenvio desligado (RESHIP_DEPOSITOR_CNPJS vazio)', () => {
  it('recusa reenvio sem consultar o banco', async () => {
    mockClient('client')

    const result = await submitDecisionAction({
      returnId:             'ret-1',
      decision:             'reship',
      returnInvoiceXmlPath: null,
      reshipLabelPath:      'ret-1/1700000000000-etiqueta.pdf',
      reshipDanfePath:      'ret-1/1700000000000-danfe.pdf',
    })

    expect((result as { error: string }).error).toContain('Reenvio')
    expect(mockUpdate).not.toHaveBeenCalled()
  })
})
