import { getCurrentUser } from '@/lib/supabase/get-current-user'
import { createClient } from '@/lib/supabase/server'
import { readForeverSettings } from '@/lib/forever-settings'
import { healthAlert, isFlowStage, OPERATOR_STAGE_LABELS, type FlowStage } from '@/lib/forever-flow'
import { PageHeader } from '@/components/shared/page-header'
import { StatCard, type StatAccent } from '@/components/shared/stat-card'
import { EmptyState } from '@/components/shared/empty-state'
import { getForeverReturnsAction, type ForeverStageFilter } from './actions'
import { ForeverList } from './components/forever-list'
import { ForeverHelpDialog } from './components/forever-help-dialog'
import {
  CircleCheck, CircleAlert, FileQuestion, Hourglass, Search, ClipboardList, Truck, TriangleAlert,
  type LucideIcon,
} from 'lucide-react'

interface SearchParams {
  stage?: string
  rv?:    string
  page?:  string
}

function parseStage(value: string | undefined): ForeverStageFilter {
  if (isFlowStage(value)) return value
  return value === 'all' ? 'all' : 'awaiting'
}

/** Contadores do topo: o que pede ação primeiro. Concluídas ficam só no filtro. */
const CARDS: { stage: FlowStage; hint: string; icon: LucideIcon; accent: StatAccent }[] = [
  { stage: 'nf_pronta',     hint: 'prontas para decidir',              icon: CircleCheck,   accent: 'emerald' },
  { stage: 'falha',         hint: 'XML manual ou tentar de novo',      icon: CircleAlert,   accent: 'amber'   },
  { stage: 'sem_automacao', hint: 'fora da NF automática',             icon: FileQuestion,  accent: 'slate'   },
  { stage: 'carencia',      hint: 'conferência antes da emissão',      icon: Hourglass,     accent: 'sky'     },
  { stage: 'buscando',      hint: 'emitindo ou buscando no ERP',       icon: Search,        accent: 'sky'     },
  { stage: 'decidida',      hint: 'aguardando a tratativa',            icon: ClipboardList, accent: 'slate'   },
]

export default async function ForeverPage({ searchParams }: { searchParams: SearchParams }) {
  await getCurrentUser()
  const settings = await readForeverSettings(createClient())

  if (!settings?.active) {
    return (
      <div className="space-y-6">
        <PageHeader title="Forever" />
        <EmptyState
          icon={Truck}
          title="Fluxo Forever desligado"
          description="As devoluções da Forever seguem o fluxo normal: o cliente decide."
        />
      </div>
    )
  }

  const stage = parseStage(searchParams.stage)
  const rv    = searchParams.rv ?? ''
  const page  = Math.max(1, parseInt(searchParams.page ?? '1', 10) || 1)

  const result = await getForeverReturnsAction({ stage, rv: rv || undefined, page })
  const alert  = 'error' in result ? null : healthAlert(result.health)

  return (
    <div className="space-y-6">
      <PageHeader
        title="Forever"
        description={`A NF de devolução é emitida e buscada sozinha no ERP (carência de ${settings.graceMinutes} min para conferir a devolução). Com a NF pronta, a decisão é sua.`}
        actions={
          <ForeverHelpDialog
            graceMinutes={settings.graceMinutes}
            maxAttempts={settings.maxAttempts}
            since={settings.since}
          />
        }
      />

      {alert && (
        <div role="alert" className="flex gap-3 rounded-lg border border-amber-300 bg-amber-50 p-4 text-sm text-amber-900 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-200">
          <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0" />
          <div className="space-y-0.5">
            <p className="font-semibold">{alert.title}</p>
            <p className="break-words">{alert.detail} Avise o gestor: as NFs não chegam enquanto isso.</p>
          </div>
        </div>
      )}

      {'error' in result ? (
        <div className="rounded-lg border bg-destructive/10 border-destructive/30 p-6 text-center text-destructive text-sm">
          Erro ao carregar as devoluções Forever: {result.error}
        </div>
      ) : (
        <>
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
            {CARDS.map((c) => (
              <StatCard
                key={c.stage}
                label={OPERATOR_STAGE_LABELS[c.stage]}
                value={result.counts[c.stage]}
                hint={c.hint}
                icon={c.icon}
                accent={c.accent}
                href={`/operador/forever?stage=${c.stage}`}
              />
            ))}
          </div>
          <ForeverList
            rows={result.rows}
            total={result.total}
            counts={result.counts}
            currentStage={stage}
            currentRv={rv}
            currentPage={page}
          />
        </>
      )}
    </div>
  )
}
