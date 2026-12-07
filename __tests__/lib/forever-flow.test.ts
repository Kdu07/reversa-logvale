import { describe, it, expect } from 'vitest'
import {
  AWAITING_FLOW_STAGES, FLOW_STAGES, FOREVER_DECISIONS, canDecideForever, foreverDepositorFor, foreverXmlRule,
  foreverListFilterLabel, healthAlert, isFlowStage, isForeverDecision, isForeverListFilter, minutesUntil,
  nfReasonLabel, notForeverFlowFilter, operatorStageDetail,
  type ForeverSettings, type MilleniumHealth,
} from '@/lib/forever-flow'
import { readForeverSettings } from '@/lib/forever-settings'
import { DECIDED_BY_LABELS, deciderLabel } from '@/lib/format'

describe('foreverXmlRule (seção 4 do plano)', () => {
  it('carência e busca bloqueiam todas as decisões', () => {
    for (const stage of ['carencia', 'buscando']) {
      for (const d of FOREVER_DECISIONS) expect(foreverXmlRule(stage, null, d)).toBe('blocked')
    }
  })

  it('NF pronta: decide sem anexo', () => {
    for (const d of FOREVER_DECISIONS) expect(foreverXmlRule('nf_ok', null, d)).toBe('none')
  })

  it('falha: XML obrigatório, menos na Tratativa (opcional)', () => {
    expect(foreverXmlRule('falha', null, 'return_to_stock')).toBe('required')
    expect(foreverXmlRule('falha', null, 'discard')).toBe('required')
    expect(foreverXmlRule('falha', null, 'store_for_handling')).toBe('optional')
  })

  it('sem chave / fora do piloto: igual à falha', () => {
    for (const reason of ['sem_chave', 'fora_piloto']) {
      expect(foreverXmlRule('sem_automacao', reason, 'return_to_stock')).toBe('required')
      expect(foreverXmlRule('sem_automacao', reason, 'discard')).toBe('required')
      expect(foreverXmlRule('sem_automacao', reason, 'store_for_handling')).toBe('optional')
    }
  })

  it('Caixa vazia / Produto não corresponde: XML opcional em qualquer decisão', () => {
    for (const reason of ['caixa_vazia', 'nao_corresponde']) {
      for (const d of FOREVER_DECISIONS) expect(foreverXmlRule('sem_automacao', reason, d)).toBe('optional')
    }
  })

  it('Reenvio e Reembalagem não existem no fluxo Forever; estágio desconhecido bloqueia', () => {
    expect(foreverXmlRule('nf_ok', null, 'reship')).toBe('blocked')
    expect(foreverXmlRule('nf_ok', null, 'repackage')).toBe('blocked')
    expect(foreverXmlRule('???', null, 'discard')).toBe('blocked')
    expect(isForeverDecision('reship')).toBe(false)
    expect(isForeverDecision('store_for_handling')).toBe(true)
  })

  it('canDecideForever acompanha a regra', () => {
    expect(canDecideForever('nf_ok')).toBe(true)
    expect(canDecideForever('falha')).toBe(true)
    expect(canDecideForever('sem_automacao')).toBe(true)
    expect(canDecideForever('carencia')).toBe(false)
    expect(canDecideForever('buscando')).toBe(false)
  })
})

describe('estágios', () => {
  it('isFlowStage aceita só os 7 estágios', () => {
    for (const s of FLOW_STAGES) expect(isFlowStage(s)).toBe(true)
    expect(isFlowStage('awaiting')).toBe(false)
    expect(isFlowStage(undefined)).toBe(false)
  })

  it('aguardando decisão = todos menos decidida e concluída', () => {
    expect(AWAITING_FLOW_STAGES).not.toContain('decidida')
    expect(AWAITING_FLOW_STAGES).not.toContain('concluida')
    expect(AWAITING_FLOW_STAGES).toHaveLength(5)
  })

  it('nfReasonLabel', () => {
    expect(nfReasonLabel('caixa_vazia')).toBe('Caixa vazia')
    expect(nfReasonLabel('fora_piloto')).toBe('Fora do piloto')
    expect(nfReasonLabel(null)).toBeNull()
    expect(nfReasonLabel('outra')).toBeNull()
  })
})

describe('minutesUntil / operatorStageDetail', () => {
  const now = new Date('2026-12-03T12:00:00Z')
  const base = { nfReason: null, attempts: 0, maxAttempts: 18, lastError: null, emissionAt: null }

  it('arredonda para cima e nunca fica negativo', () => {
    expect(minutesUntil('2026-12-03T12:04:01Z', now)).toBe(5)
    expect(minutesUntil('2026-12-03T11:59:00Z', now)).toBe(0)
    expect(minutesUntil(null, now)).toBe(0)
    expect(minutesUntil('não é data', now)).toBe(0)
  })

  it('carência: contagem até a emissão', () => {
    expect(operatorStageDetail({ ...base, flowStage: 'carencia', emissionAt: '2026-12-03T12:07:00Z' }, now))
      .toBe('emissão em 7 min')
    expect(operatorStageDetail({ ...base, flowStage: 'carencia', emissionAt: '2026-12-03T11:00:00Z' }, now))
      .toBe('emissão na próxima execução')
  })

  it('buscando: tentativa e último motivo', () => {
    expect(operatorStageDetail({ ...base, flowStage: 'buscando', attempts: 3 }, now)).toBe('tentativa 3/18')
    expect(operatorStageDetail({ ...base, flowStage: 'buscando', attempts: 3, lastError: 'o ERP respondeu 500 na consulta' }, now))
      .toBe('tentativa 3/18 · o ERP respondeu 500 na consulta')
  })

  it('falha mostra o motivo; sem automação, o porquê; o resto nada', () => {
    expect(operatorStageDetail({ ...base, flowStage: 'falha', lastError: 'NF inválida' }, now)).toBe('NF inválida')
    expect(operatorStageDetail({ ...base, flowStage: 'sem_automacao', nfReason: 'sem_chave' }, now)).toBe('Sem chave de acesso')
    expect(operatorStageDetail({ ...base, flowStage: 'nf_pronta' }, now)).toBeNull()
    expect(operatorStageDetail({ ...base, flowStage: 'decidida' }, now)).toBeNull()
  })
})

describe('healthAlert', () => {
  const h = (status: MilleniumHealth['status'], lastStopped: string | null = null): MilleniumHealth => ({
    status, lastStopped, lastRunAt: null, lastStatus: null, lastDryRun: null, lastOkAt: null, failingSince: null,
  })

  it('ok ou sem dado → sem aviso', () => {
    expect(healthAlert(h('ok'))).toBeNull()
    expect(healthAlert(null)).toBeNull()
  })

  it('never / stale / failing → aviso com o motivo', () => {
    expect(healthAlert(h('never'))?.title).toMatch(/ainda não rodou/)
    expect(healthAlert(h('stale'))?.title).toMatch(/parada/)
    expect(healthAlert(h('failing', 'relay: upstream_unreachable'))?.detail).toContain('relay: upstream_unreachable')
    expect(healthAlert(h('failing'))?.detail).toMatch(/não terminou/)
    expect(healthAlert({ ...h('failing'), lastStatus: 500 })?.detail).toBe('A última execução respondeu 500.')
  })
})

describe('quem decidiu', () => {
  it('rótulo do operador nos relatórios e no histórico', () => {
    expect(DECIDED_BY_LABELS.operator).toBe('Operador (Logvale)')
  })

  it('deciderLabel nas telas da equipe', () => {
    expect(deciderLabel({ decidedByType: 'auto', clientName: null, operatorName: null })).toBe('Auto')
    expect(deciderLabel({ decidedByType: 'operator', clientName: null, operatorName: 'Ana' })).toBe('Operador: Ana')
    expect(deciderLabel({ decidedByType: 'operator', clientName: null, operatorName: null })).toBe('Operador: —')
    expect(deciderLabel({ decidedByType: 'client', clientName: 'Bia', operatorName: null })).toBe('Bia')
    expect(deciderLabel({ decidedByType: 'client', clientName: null, operatorName: null })).toBe('—')
  })
})

describe('foreverDepositorFor (mesma regra de is_forever_flow)', () => {
  const on: ForeverSettings = {
    active: true, graceMinutes: 10, maxAttempts: 18, depositorId: 'dep-fl', since: '2026-12-10T03:00:00Z',
  }

  it('recebida a partir da virada → o depositante do fluxo', () => {
    expect(foreverDepositorFor(on, '2026-12-10T03:00:00Z')).toBe('dep-fl')
    expect(foreverDepositorFor(on, '2026-12-11T15:00:00Z')).toBe('dep-fl')
  })

  it('antes da virada, desligado, incompleto ou sem config → null', () => {
    expect(foreverDepositorFor(on, '2026-12-10T02:59:59Z')).toBeNull()
    expect(foreverDepositorFor({ ...on, active: false }, '2026-12-11T15:00:00Z')).toBeNull()
    expect(foreverDepositorFor({ ...on, since: null }, '2026-12-11T15:00:00Z')).toBeNull()
    expect(foreverDepositorFor({ ...on, depositorId: null }, '2026-12-11T15:00:00Z')).toBeNull()
    expect(foreverDepositorFor(null, '2026-12-11T15:00:00Z')).toBeNull()
    expect(foreverDepositorFor(on, 'não é data')).toBeNull()
  })
})

describe('readForeverSettings', () => {
  const client = (result: { data: unknown; error: unknown }) => ({
    from: () => ({ select: () => ({ maybeSingle: () => Promise.resolve(result) }) }),
  })

  it('lê a linha de millenium_settings', async () => {
    const s = await readForeverSettings(client({
      data: { active: true, grace_minutes: 10, max_attempts: 18, depositor_id: 'dep-fl', since: '2026-12-10T03:00:00+00:00' },
      error: null,
    }) as never)
    expect(s).toEqual({
      active: true, graceMinutes: 10, maxAttempts: 18, depositorId: 'dep-fl', since: '2026-12-10T03:00:00+00:00',
    })
  })

  it('sem depositante/virada configurados → null nos dois', async () => {
    const s = await readForeverSettings(client({ data: { active: false, grace_minutes: 10, max_attempts: 18 }, error: null }) as never)
    expect(s).toMatchObject({ depositorId: null, since: null })
  })

  it('erro (ex.: migration ainda não aplicada) → null, e a aba some', async () => {
    expect(await readForeverSettings(client({ data: null, error: { message: 'relation does not exist' } }) as never)).toBeNull()
    expect(await readForeverSettings({ from: () => { throw new Error('boom') } } as never)).toBeNull()
  })
})

describe('notForeverFlowFilter (o contrário de is_forever_flow, para o PostgREST)', () => {
  const on: ForeverSettings = {
    active: true, graceMinutes: 10, maxAttempts: 18, depositorId: 'dep-fl', since: '2026-12-10T00:00:00-03:00',
  }

  it('sem depositante, outro depositante ou recebida antes da virada', () => {
    expect(notForeverFlowFilter(on)).toBe(
      'depositor_id.is.null,depositor_id.neq.dep-fl,received_at.lt."2026-12-10T03:00:00.000Z"',
    )
  })

  it('fluxo desligado ou incompleto → nada a excluir', () => {
    expect(notForeverFlowFilter(null)).toBeNull()
    expect(notForeverFlowFilter({ ...on, active: false })).toBeNull()
    expect(notForeverFlowFilter({ ...on, since: null })).toBeNull()
    expect(notForeverFlowFilter({ ...on, depositorId: null })).toBeNull()
    expect(notForeverFlowFilter({ ...on, since: 'não é data' })).toBeNull()
  })
})

describe('filtro de lista do fluxo Forever', () => {
  it('aceita estágios, awaiting e all', () => {
    for (const v of [...FLOW_STAGES, 'awaiting', 'all']) expect(isForeverListFilter(v)).toBe(true)
    expect(isForeverListFilter('x')).toBe(false)
    expect(isForeverListFilter(undefined)).toBe(false)
  })

  it('rótulos', () => {
    expect(foreverListFilterLabel('all')).toBe('Fluxo Forever')
    expect(foreverListFilterLabel('awaiting')).toBe('Forever: aguardando decisão')
    expect(foreverListFilterLabel('falha')).toBe('Forever: Falha ao buscar NF')
  })
})
