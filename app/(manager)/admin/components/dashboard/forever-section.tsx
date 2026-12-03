import Link from 'next/link'
import { Card } from '@/components/ui/card'
import { StatCard, type StatAccent } from '@/components/shared/stat-card'
import { DECISION_LABELS } from '@/lib/decisions'
import { formatDate } from '@/lib/format'
import { adminReturnsHref } from '@/lib/admin-returns-filters'
import { OPERATOR_STAGE_LABELS, healthAlert, nfReasonLabel } from '@/lib/forever-flow'
import { FOREVER_BOARD_STAGES, type ForeverBoardStage, type ForeverDashboardData } from '@/lib/admin-dashboard/forever'
import { cn } from '@/lib/utils'
import type { ReturnDecision } from '@/types'
import { Section, Panel, BarList, formatHours, fmtInt } from './dashboard-ui'
import {
  CircleAlert, CircleCheck, ClipboardList, FileQuestion, Hourglass, Search, TriangleAlert, Truck,
  type LucideIcon,
} from 'lucide-react'

/** Mesmos cartões da aba Forever do operador. */
const STAGE_CARD: Record<ForeverBoardStage, { hint: string; icon: LucideIcon; accent: StatAccent }> = {
  nf_pronta:     { hint: 'aguardando a decisão do operador', icon: CircleCheck,   accent: 'emerald' },
  falha:         { hint: 'anexar a NF à mão',                icon: CircleAlert,   accent: 'amber'   },
  sem_automacao: { hint: 'fora da NF automática',            icon: FileQuestion,  accent: 'slate'   },
  carencia:      { hint: 'conferência antes da emissão',     icon: Hourglass,     accent: 'sky'     },
  buscando:      { hint: 'emitindo ou buscando no ERP',      icon: Search,        accent: 'sky'     },
  decidida:      { hint: 'aguardando a tratativa',           icon: ClipboardList, accent: 'slate'   },
}

// Mesmos tons das decisões no resto do dashboard.
const DECISION_BAR: Partial<Record<ReturnDecision, string>> = {
  return_to_stock:    'bg-emerald-400',
  store_for_handling: 'bg-amber-400',
  discard:            'bg-red-400',
}

/**
 * Aviso no topo do dashboard quando a busca automática da NF está parada ou
 * falhando — sem ele, as devoluções ficariam "Buscando NF" em silêncio.
 */
export function ForeverHealthBanner({ data }: { data: ForeverDashboardData | { error: string } | null }) {
  if (!data || 'error' in data) return null
  const alert = healthAlert(data.health)
  if (!alert) return null
  return (
    <div role="alert" className="flex gap-3 rounded-lg border border-amber-300 bg-amber-50 p-4 text-sm text-amber-900 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-200">
      <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0" />
      <div className="space-y-0.5">
        <p className="font-semibold">Fluxo Forever: {alert.title.charAt(0).toLowerCase() + alert.title.slice(1)}</p>
        <p className="break-words">
          {alert.detail} As NFs de devolução não chegam enquanto isso.{' '}
          <a href="#forever" className="font-medium underline underline-offset-2">Ver o bloco Forever</a>
        </p>
      </div>
    </div>
  )
}

/** Bloco "Fluxo Forever": agora (estágios e saúde) + recebidas no período. */
export function ForeverSection({
  data, period,
}: {
  data:   ForeverDashboardData | { error: string }
  period: { from: string; to: string; label: string }
}) {
  if ('error' in data) {
    return (
      <Section icon={Truck} title="Fluxo Forever">
        <div id="forever" className="rounded-lg border border-destructive/30 bg-destructive/10 p-6 text-center text-sm text-destructive">
          Erro ao carregar o bloco Forever: {data.error}
        </div>
      </Section>
    )
  }

  const { settings, now, period: p } = data
  const periodLink = { from: period.from, to: period.to }
  const description = [
    settings.depositorName,
    settings.since ? `desde ${formatDate(settings.since).slice(0, 10)}` : null,
    `carência de ${settings.graceMinutes} min`,
    settings.pilotRvs.length > 0 ? `piloto: ${settings.pilotRvs.length} RV${settings.pilotRvs.length === 1 ? '' : 's'}` : null,
  ].filter(Boolean).join(' · ')

  return (
    <div id="forever" className="scroll-mt-6">
      <Section icon={Truck} title="Fluxo Forever" description={description}>
        {/* Agora — independe do período */}
        <div className="grid gap-4 lg:grid-cols-3">
          <HealthPanel data={data} />
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:col-span-2">
            {FOREVER_BOARD_STAGES.map((stage) => (
              <StatCard
                key={stage}
                label={OPERATOR_STAGE_LABELS[stage]}
                value={now.stages[stage]}
                hint={STAGE_CARD[stage].hint}
                icon={STAGE_CARD[stage].icon}
                accent={STAGE_CARD[stage].accent}
                href={adminReturnsHref({ forever: stage })}
              />
            ))}
          </div>
        </div>

        {now.ready.over24h > 0 && (
          <Link
            href={adminReturnsHref({ forever: 'nf_pronta' })}
            className="flex items-center gap-2 rounded-lg border border-amber-300 bg-amber-50 px-4 py-2.5 text-sm text-amber-900 transition-colors hover:bg-amber-100 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-200 dark:hover:bg-amber-950/60"
          >
            <Hourglass className="h-4 w-4 shrink-0" />
            <span>
              <span className="font-semibold">{fmtInt(now.ready.over24h)}</span>
              {now.ready.over24h === 1 ? ' devolução está' : ' devoluções estão'} com a NF pronta há mais de 24h sem decisão
              {now.ready.oldestHours !== null && <> (a mais antiga há {formatHours(now.ready.oldestHours)})</>}.
            </span>
          </Link>
        )}

        {(now.failReasons.length > 0 || now.noAutomation.length > 0) && (
          <div className="grid gap-4 lg:grid-cols-2">
            <Panel title="Falhas por motivo" description="Tentativas esgotadas — a NF vai à mão" href={adminReturnsHref({ forever: 'falha' })}>
              {now.failReasons.length === 0 ? <Empty>Nenhuma falha agora.</Empty> : <BarList
                rows={now.failReasons.map((f) => ({ key: f.reason, label: f.reason, value: f.count, color: 'bg-red-400' }))}
              />}
            </Panel>
            <Panel title="Sem NF automática" description="Fora da automação, por motivo" href={adminReturnsHref({ forever: 'sem_automacao' })}>
              {now.noAutomation.length === 0 ? <Empty>Nenhuma agora.</Empty> : <BarList
                rows={now.noAutomation.map((f) => ({
                  key: f.reason, label: nfReasonLabel(f.reason) ?? f.reason, value: f.count, color: 'bg-slate-400',
                }))}
              />}
            </Panel>
          </div>
        )}

        {/* No período — recebidas em [from, to) */}
        <p className="pt-2 text-xs font-medium uppercase tracking-wider text-muted-foreground">
          Recebidas de {period.label}
        </p>
        <div className="grid grid-cols-2 gap-3 md:grid-cols-4 xl:grid-cols-7">
          <MiniStat label="Recebidas"        value={fmtInt(p.received)} href={adminReturnsHref({ forever: 'all', ...periodLink })} />
          <MiniStat label="NF automática"    value={fmtInt(p.autoInvoices)}   hint="emitida ou achada no ERP" />
          <MiniStat label="NF anexada à mão" value={fmtInt(p.manualInvoices)} hint="pelo operador" />
          <MiniStat label="Sem NF"           value={fmtInt(p.withoutInvoice)} hint="ainda" />
          <MiniStat label="Recebimento → NF" value={formatHours(p.medianInvoiceHours)}  hint="mediana · automática" />
          <MiniStat label="NF → decisão"     value={formatHours(p.medianDecisionHours)} hint="mediana" />
          <MiniStat label="Decisão → tratativa" value={formatHours(p.medianProcessHours)} hint="mediana" />
        </div>

        <Panel
          title="Decisões do operador"
          description={`${fmtInt(p.decidedByOperator)} pelo operador · ${fmtInt(p.processed)} com tratativa concluída`}
        >
          {p.byDecision.length === 0 ? <Empty>Nenhuma decisão ainda.</Empty> : <BarList
            rows={p.byDecision.map((d) => ({
              key:   d.decision,
              label: DECISION_LABELS[d.decision],
              value: d.count,
              color: DECISION_BAR[d.decision],
              href:  adminReturnsHref({ forever: 'all', decision: d.decision, ...periodLink }),
            }))}
          />}
        </Panel>
      </Section>
    </div>
  )
}

function HealthPanel({ data }: { data: ForeverDashboardData }) {
  const { health } = data
  const alert = healthAlert(health)
  const ok    = !!health && !alert
  return (
    <Panel title="Integração com o ERP" description="Busca e emissão automática da NF de devolução">
      <div className="space-y-2 text-sm">
        <span
          className={cn(
            'inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-xs font-medium',
            ok
              ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-400'
              : 'bg-amber-50 text-amber-800 dark:bg-amber-950/40 dark:text-amber-300',
          )}
        >
          {ok ? <CircleCheck className="h-3.5 w-3.5" /> : <TriangleAlert className="h-3.5 w-3.5" />}
          {ok ? 'Funcionando' : alert?.title ?? 'Sem informação'}
        </span>
        {alert && <p className="break-words text-xs text-muted-foreground">{alert.detail}</p>}
        <dl className="grid grid-cols-[auto,1fr] gap-x-3 gap-y-1 text-xs">
          <dt className="text-muted-foreground">Última execução</dt>
          <dd className="text-foreground">
            {health?.lastRunAt ? formatDate(health.lastRunAt) : '—'}
            {health?.lastDryRun && <span className="text-muted-foreground"> · ensaio (sem emissão)</span>}
          </dd>
          <dt className="text-muted-foreground">Último sucesso</dt>
          <dd className="text-foreground">{health?.lastOkAt ? formatDate(health.lastOkAt) : '—'}</dd>
          {health?.failingSince && (
            <>
              <dt className="text-muted-foreground">Falhando desde</dt>
              <dd className="text-foreground">{formatDate(health.failingSince)}</dd>
            </>
          )}
        </dl>
      </div>
    </Panel>
  )
}

/** KPI simples do bloco (sem variação: o fluxo não tem período anterior comparável). */
function MiniStat({ label, value, hint, href }: { label: string; value: string; hint?: string; href?: string }) {
  const body = (
    <>
      <p className="text-xs font-medium uppercase tracking-wider text-muted-foreground">{label}</p>
      <p className="text-2xl font-semibold tabular-nums tracking-tight text-foreground">{value}</p>
      {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
    </>
  )
  return href ? (
    <Link href={href} className="block">
      <Card className="h-full space-y-1.5 p-4 transition-colors hover:border-primary/40 hover:bg-muted/30">{body}</Card>
    </Link>
  ) : (
    <Card className="h-full space-y-1.5 p-4">{body}</Card>
  )
}

function Empty({ children }: { children: React.ReactNode }) {
  return <p className="text-sm text-muted-foreground">{children}</p>
}
