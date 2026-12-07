/**
 * Fluxo Forever — regras puras (sem Supabase), usadas pela tela do operador,
 * pelo modal de decisão e revalidadas no servidor. Ver
 * docs/PLANO-FLUXO-FOREVER.md (seções 3 e 4).
 *
 * O estágio não é gravado: vem calculado da view `returns_forever`
 * (migration 030) em `nf_stage` / `nf_reason` / `flow_stage`.
 */
import type { ReturnDecision } from '@/types'

/** Situação da NF de devolução (independe da decisão). */
export type NfStage = 'nf_ok' | 'sem_automacao' | 'falha' | 'carencia' | 'buscando'

/** Por que a devolução está fora da automação (`nf_stage = 'sem_automacao'`). */
export type NfReason = 'caixa_vazia' | 'nao_corresponde' | 'sem_chave' | 'fora_piloto'

/** O que a tela mostra: concluída / decidida / NF pronta, ou o estágio da NF. */
export type FlowStage = 'nf_pronta' | 'falha' | 'sem_automacao' | 'carencia' | 'buscando' | 'decidida' | 'concluida'

/** Ordem dos contadores e do filtro: o que pede ação primeiro. */
export const FLOW_STAGES: readonly FlowStage[] = [
  'nf_pronta', 'falha', 'sem_automacao', 'carencia', 'buscando', 'decidida', 'concluida',
]

/** Estágios de quem ainda aguarda a decisão do operador. */
export const AWAITING_FLOW_STAGES: readonly FlowStage[] = [
  'nf_pronta', 'falha', 'sem_automacao', 'carencia', 'buscando',
]

export function isFlowStage(value: unknown): value is FlowStage {
  return typeof value === 'string' && (FLOW_STAGES as readonly string[]).includes(value)
}

export const NF_REASON_LABELS: Record<NfReason, string> = {
  caixa_vazia:     'Caixa vazia',
  nao_corresponde: 'Produto não corresponde',
  sem_chave:       'Sem chave de acesso',
  fora_piloto:     'Fora do piloto',
}

export function nfReasonLabel(reason: string | null | undefined): string | null {
  return reason && reason in NF_REASON_LABELS ? NF_REASON_LABELS[reason as NfReason] : null
}

/** Rótulo curto do estágio na tela do operador (contadores, filtro, badge). */
export const OPERATOR_STAGE_LABELS: Record<FlowStage, string> = {
  nf_pronta:     'NF pronta',
  falha:         'Falha ao buscar NF',
  sem_automacao: 'Sem NF automática',
  carencia:      'Em carência',
  buscando:      'Buscando NF',
  decidida:      'Decidida',
  concluida:     'Concluída',
}

/** Rótulo do estágio para o cliente, que só acompanha (sem motivo técnico). */
export const CLIENT_STAGE_LABELS: Record<FlowStage, string> = {
  nf_pronta:     'NF emitida — aguardando decisão',
  falha:         'Falha ao buscar NF',
  sem_automacao: 'Em análise pela Logvale',
  carencia:      'Buscando NF',
  buscando:      'Buscando NF',
  decidida:      'Decidida',
  concluida:     'Concluída',
}

/** Classes do badge de cada estágio (literais, para o Tailwind gerar). */
export const STAGE_BADGE_CLASS: Record<FlowStage, string> = {
  nf_pronta:     'border-emerald-200 bg-emerald-50 text-emerald-800 dark:border-emerald-900 dark:bg-emerald-950/40 dark:text-emerald-300',
  falha:         'border-red-200 bg-red-50 text-red-800 dark:border-red-900 dark:bg-red-950/40 dark:text-red-300',
  sem_automacao: 'border-violet-200 bg-violet-50 text-violet-800 dark:border-violet-900 dark:bg-violet-950/40 dark:text-violet-300',
  carencia:      'border-sky-200 bg-sky-50 text-sky-800 dark:border-sky-900 dark:bg-sky-950/40 dark:text-sky-300',
  buscando:      'border-sky-200 bg-sky-50 text-sky-800 dark:border-sky-900 dark:bg-sky-950/40 dark:text-sky-300',
  decidida:      'border-amber-200 bg-amber-50 text-amber-800 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-300',
  concluida:     'border-slate-200 bg-slate-50 text-slate-700 dark:border-slate-800 dark:bg-slate-900/40 dark:text-slate-300',
}

/**
 * Decisões que o operador pode tomar no fluxo Forever — os mesmos botões que
 * o cliente tem. Reenvio é só da Blackskull.
 */
export const FOREVER_DECISIONS: readonly ReturnDecision[] = ['return_to_stock', 'store_for_handling', 'discard']

export function isForeverDecision(value: unknown): value is ReturnDecision {
  return typeof value === 'string' && (FOREVER_DECISIONS as readonly string[]).includes(value)
}

/**
 * O que a decisão pede de XML da NF de devolução:
 *   blocked  — ainda não dá para decidir (NF em carência ou sendo buscada);
 *   none     — a NF automática já está gravada: decide sem anexo;
 *   optional — pode anexar, não precisa;
 *   required — só decide anexando o XML.
 */
export type XmlRule = 'blocked' | 'none' | 'optional' | 'required'

/** Seção 4 do plano. Usada pelo modal e revalidada em `decideForeverReturnAction`. */
export function foreverXmlRule(
  nfStage:  NfStage | string,
  nfReason: NfReason | string | null,
  decision: ReturnDecision,
): XmlRule {
  if (!isForeverDecision(decision)) return 'blocked'
  switch (nfStage) {
    case 'nf_ok':
      return 'none'
    case 'carencia':
    case 'buscando':
      return 'blocked'
    case 'sem_automacao':
      // Caixa vazia / não corresponde: não há NF de devolução a emitir.
      if (nfReason === 'caixa_vazia' || nfReason === 'nao_corresponde') return 'optional'
      return decision === 'store_for_handling' ? 'optional' : 'required'
    case 'falha':
      return decision === 'store_for_handling' ? 'optional' : 'required'
    default:
      return 'blocked'
  }
}

/** Se algum botão de decisão fica liberado neste estágio. */
export function canDecideForever(nfStage: NfStage | string): boolean {
  return nfStage === 'nf_ok' || nfStage === 'sem_automacao' || nfStage === 'falha'
}

/** Mensagem do servidor quando a decisão ainda está bloqueada. */
export const FOREVER_BLOCKED_MESSAGE =
  'A NF de devolução ainda está sendo emitida/buscada no ERP. Aguarde ela ficar pronta para decidir.'

/** Configuração do fluxo lida de `millenium_settings` (migration 028). */
export interface ForeverSettings {
  active:       boolean
  graceMinutes: number
  maxAttempts:  number
  /** Depositante do fluxo (Forever Liss); null enquanto não configurado. */
  depositorId:  string | null
  /** Data de virada: só devoluções recebidas a partir dela entram no fluxo. */
  since:        string | null
}

/**
 * Depositante que põe no fluxo Forever uma devolução recebida em `receivedAt`
 * — a mesma regra de `is_forever_flow()` (030): integração ativa e recebida a
 * partir da virada. `null` = nenhum depositante a tira do fluxo do cliente.
 */
export function foreverDepositorFor(settings: ForeverSettings | null, receivedAt: string): string | null {
  if (!settings?.active || !settings.depositorId || !settings.since) return null
  const received = new Date(receivedAt).getTime()
  const since    = new Date(settings.since).getTime()
  if (Number.isNaN(received) || Number.isNaN(since)) return null
  return received >= since ? settings.depositorId : null
}

/**
 * Filtro PostgREST (conteúdo de `.or()`) que deixa FORA as devoluções do
 * fluxo Forever — o contrário de `is_forever_flow()`: sem depositante, de
 * outro depositante ou recebida antes da virada. `null` = fluxo desligado ou
 * incompleto (nada a excluir).
 */
export function notForeverFlowFilter(settings: ForeverSettings | null): string | null {
  if (!settings?.active || !settings.depositorId || !settings.since) return null
  const since = new Date(settings.since)
  if (Number.isNaN(since.getTime())) return null
  return `depositor_id.is.null,depositor_id.neq.${settings.depositorId},received_at.lt."${since.toISOString()}"`
}

/** Recorte do fluxo Forever numa lista: um estágio, as que aguardam decisão ou todas. */
export type ForeverListFilter = FlowStage | 'awaiting' | 'all'

export function isForeverListFilter(v: unknown): v is ForeverListFilter {
  return v === 'awaiting' || v === 'all' || isFlowStage(v)
}

/** "Forever: NF pronta", "Forever: aguardando decisão", "Fluxo Forever". */
export function foreverListFilterLabel(f: ForeverListFilter): string {
  if (f === 'all')      return 'Fluxo Forever'
  if (f === 'awaiting') return 'Forever: aguardando decisão'
  return `Forever: ${OPERATOR_STAGE_LABELS[f]}`
}

/** Retorno de `millenium_health()` (migration 028). */
export interface MilleniumHealth {
  status:       'never' | 'stale' | 'failing' | 'ok'
  lastRunAt:    string | null
  lastStatus:   number | null
  lastStopped:  string | null
  lastDryRun:   boolean | null
  lastOkAt:     string | null
  failingSince: string | null
}

/**
 * Aviso de "integração parada" para o topo da tela. `null` = tudo certo.
 * Relay ou ERP fora do ar não consomem tentativas (de propósito), então sem
 * este aviso as devoluções ficariam "Buscando NF" para sempre em silêncio.
 */
export function healthAlert(health: MilleniumHealth | null): { title: string; detail: string } | null {
  if (!health || health.status === 'ok') return null
  switch (health.status) {
    case 'never':
      return {
        title:  'A busca automática da NF ainda não rodou',
        detail: 'Nenhuma execução registrada. Confira se o agendamento (cron) da integração está ligado.',
      }
    case 'stale':
      return {
        title:  'A busca automática da NF está parada',
        detail: 'Nenhuma execução há mais de 30 min. Confira o agendamento (cron) da integração.',
      }
    case 'failing':
      return {
        title:  'A busca automática da NF está falhando',
        detail: health.lastStopped
          ? `Última execução interrompida: ${health.lastStopped}`
          : health.lastStatus != null
            ? `A última execução respondeu ${health.lastStatus}.`
            : 'A última execução não terminou.',
      }
  }
}

/** Minutos que faltam para o fim da carência (0 = já pode emitir). */
export function minutesUntil(iso: string | null | undefined, now: Date = new Date()): number {
  if (!iso) return 0
  const ms = new Date(iso).getTime() - now.getTime()
  return Number.isFinite(ms) && ms > 0 ? Math.ceil(ms / 60_000) : 0
}

/**
 * Detalhe do estágio na linha do operador: contagem da carência, tentativa
 * atual ou o motivo. O `lastError` só aparece para operador e admin — é curto
 * e nunca leva trecho da resposta do ERP.
 */
export function operatorStageDetail(
  row: {
    flowStage:   FlowStage
    nfReason:    string | null
    attempts:    number
    maxAttempts: number
    lastError:   string | null
    emissionAt:  string | null
  },
  now: Date = new Date(),
): string | null {
  switch (row.flowStage) {
    case 'carencia': {
      const min = minutesUntil(row.emissionAt, now)
      return min > 0 ? `emissão em ${min} min` : 'emissão na próxima execução'
    }
    case 'buscando': {
      const attempt = `tentativa ${Math.min(row.attempts, row.maxAttempts)}/${row.maxAttempts}`
      return row.lastError ? `${attempt} · ${row.lastError}` : attempt
    }
    case 'falha':
      return row.lastError
    case 'sem_automacao':
      return nfReasonLabel(row.nfReason)
    default:
      return null
  }
}
