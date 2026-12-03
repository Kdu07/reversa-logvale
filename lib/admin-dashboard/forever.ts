/**
 * Bloco "Fluxo Forever" do dashboard do admin (/admin).
 *
 * Preenchido pela RPC `get_forever_dashboard` (migration 030) via
 * `getForeverDashboardAction` → `mapForeverDashboard`. Função pura — sem
 * Supabase — como `mapAdminDashboard`.
 *
 * - `now` é a foto de agora (independe do período): devoluções do fluxo por
 *   estágio (concluídas fora), NF pronta parada e motivos de falha / de estar
 *   fora da automação.
 * - `period` = devoluções do fluxo RECEBIDAS em [from, to) — o mesmo critério
 *   do resto do dashboard e do relatório mensal. O filtro de depositante do
 *   período não se aplica (o fluxo é de um depositante só).
 */
import { isReturnDecision } from '@/lib/decisions'
import type { MilleniumHealth } from '@/lib/forever-flow'
import type { ReturnDecision } from '@/types'
import { int, numOrNull, type Num } from './rpc'

/** Estágios mostrados no quadro "agora" (concluídas ficam de fora). */
export const FOREVER_BOARD_STAGES = [
  'nf_pronta', 'falha', 'sem_automacao', 'carencia', 'buscando', 'decidida',
] as const
export type ForeverBoardStage = (typeof FOREVER_BOARD_STAGES)[number]

export interface ForeverDashboardData {
  settings: {
    active:        boolean
    since:         string | null
    depositorId:   string | null
    depositorName: string | null
    graceMinutes:  number
    maxAttempts:   number
    pilotRvs:      string[]
  }
  health: MilleniumHealth | null
  now: {
    stages:       Record<ForeverBoardStage, number>
    /** NF pronta esperando a decisão do operador. */
    ready:        { over24h: number; oldestHours: number | null }
    failReasons:  { reason: string; count: number }[]
    /** Motivo de estar fora da automação (`nf_reason`). */
    noAutomation: { reason: string; count: number }[]
  }
  period: {
    received:            number
    /** NF emitida/buscada pelo worker (`millenium/…`). */
    autoInvoices:        number
    /** XML anexado à mão pelo operador. */
    manualInvoices:      number
    withoutInvoice:      number
    decided:             number
    decidedByOperator:   number
    processed:           number
    /** Medianas, em horas: recebimento → NF automática, NF → decisão, decisão → tratativa. */
    medianInvoiceHours:  number | null
    medianDecisionHours: number | null
    medianProcessHours:  number | null
    byDecision:          { decision: ReturnDecision; count: number }[]
  }
}

export interface ForeverDashboardRpc {
  settings?: {
    active?: boolean; since?: string | null; depositorId?: string | null; depositorName?: string | null
    graceMinutes?: Num; maxAttempts?: Num; pilotRvs?: string[] | null
  } | null
  health?: MilleniumHealth | null
  now?: {
    stages?:       Partial<Record<ForeverBoardStage, Num>>
    ready?:        { over24h?: Num; oldestHours?: Num }
    failReasons?:  { reason: string; count: Num }[]
    noAutomation?: { reason: string | null; count: Num }[]
  }
  period?: {
    received?: Num; autoInvoices?: Num; manualInvoices?: Num; withoutInvoice?: Num
    decided?: Num; decidedByOperator?: Num; processed?: Num
    medianInvoiceHours?: Num; medianDecisionHours?: Num; medianProcessHours?: Num
    byDecision?: { decision: string; count: Num }[]
  }
}

export function mapForeverDashboard(raw: ForeverDashboardRpc): ForeverDashboardData {
  const s   = raw.settings ?? {}
  const now = raw.now ?? {}
  const p   = raw.period ?? {}

  const stages = {} as Record<ForeverBoardStage, number>
  for (const st of FOREVER_BOARD_STAGES) stages[st] = int(now.stages?.[st])

  return {
    settings: {
      active:        s.active === true,
      since:         s.since ?? null,
      depositorId:   s.depositorId ?? null,
      depositorName: s.depositorName ?? null,
      graceMinutes:  int(s.graceMinutes),
      maxAttempts:   int(s.maxAttempts),
      pilotRvs:      Array.isArray(s.pilotRvs) ? s.pilotRvs : [],
    },
    health: raw.health ?? null,
    now: {
      stages,
      ready: { over24h: int(now.ready?.over24h), oldestHours: numOrNull(now.ready?.oldestHours) },
      failReasons:  (now.failReasons ?? []).map((f) => ({ reason: f.reason, count: int(f.count) })),
      noAutomation: (now.noAutomation ?? []).map((f) => ({ reason: f.reason ?? '—', count: int(f.count) })),
    },
    period: {
      received:            int(p.received),
      autoInvoices:        int(p.autoInvoices),
      manualInvoices:      int(p.manualInvoices),
      withoutInvoice:      int(p.withoutInvoice),
      decided:             int(p.decided),
      decidedByOperator:   int(p.decidedByOperator),
      processed:           int(p.processed),
      medianInvoiceHours:  numOrNull(p.medianInvoiceHours),
      medianDecisionHours: numOrNull(p.medianDecisionHours),
      medianProcessHours:  numOrNull(p.medianProcessHours),
      byDecision: (p.byDecision ?? [])
        .filter((b) => isReturnDecision(b.decision))
        .map((b) => ({ decision: b.decision as ReturnDecision, count: int(b.count) })),
    },
  }
}
