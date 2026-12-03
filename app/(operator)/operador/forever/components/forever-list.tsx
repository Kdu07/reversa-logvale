'use client'

import { useEffect, useRef, useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { DecisionPill } from '@/components/shared/decision-pill'
import { DownloadXmlButton } from '@/components/shared/download-xml-button'
import { EditReturnDialog } from '@/components/shared/edit-return-dialog'
import { EmptyState } from '@/components/shared/empty-state'
import { InvoiceNumberCell } from '@/components/shared/invoice-number-cell'
import { useBarcodeScanner } from '@/hooks/use-barcode-scanner'
import { useAudioFeedback } from '@/hooks/use-audio-feedback'
import { formatDate, xmlDownloadName } from '@/lib/format'
import {
  FLOW_STAGES, OPERATOR_STAGE_LABELS, STAGE_BADGE_CLASS, canDecideForever, operatorStageDetail,
  type FlowStage,
} from '@/lib/forever-flow'
import { cn } from '@/lib/utils'
import { ChevronLeft, ChevronRight, RotateCcw, Search, Truck, X } from 'lucide-react'
import { ForeverDecisionModal } from './forever-decision-modal'
import { retryForeverInvoiceAction, type ForeverRow, type ForeverStageFilter } from '../actions'
import type { ReturnDecision } from '@/types'

interface ForeverListProps {
  rows:         ForeverRow[]
  total:        number
  counts:       Record<FlowStage, number>
  currentStage: ForeverStageFilter
  currentRv:    string
  currentPage:  number
}

const PAGE_SIZE = 50

/** Recarrega a lista sozinha: a carência corre e o worker roda a cada 10 min. */
const REFRESH_MS = 60_000

// Mesmos botões (e cores) que o cliente tem; Reenvio é só da Blackskull.
const DECISION_BUTTONS: { decision: ReturnDecision; label: string; className: string }[] = [
  { decision: 'return_to_stock',    label: 'Estoque',   className: 'bg-green-600 hover:bg-green-700 text-white font-semibold shadow-sm' },
  { decision: 'store_for_handling', label: 'Tratativa', className: 'bg-amber-500 hover:bg-amber-600 text-white font-semibold shadow-sm' },
  { decision: 'discard',            label: 'Retirada',  className: 'bg-red-600 hover:bg-red-700 text-white font-semibold shadow-sm' },
]

export function ForeverList({ rows, total, counts, currentStage, currentRv, currentPage }: ForeverListProps) {
  const router   = useRouter()
  const inputRef = useRef<HTMLInputElement>(null)
  const { beep } = useAudioFeedback()
  const [rvInput, setRvInput]   = useState(currentRv)
  const [deciding, setDeciding] = useState<{ row: ForeverRow; decision: ReturnDecision } | null>(null)
  const [editId, setEditId]     = useState<string | null>(null)
  const [retryMsg, setRetryMsg] = useState<{ id: string; text: string; ok: boolean } | null>(null)
  const [retrying, startRetry]  = useTransition()

  useEffect(() => { inputRef.current?.focus() }, [])

  // Atualização periódica, pausada com modal aberto.
  const modalOpen = deciding !== null || editId !== null
  useEffect(() => {
    if (modalOpen) return
    const id = setInterval(() => router.refresh(), REFRESH_MS)
    return () => clearInterval(id)
  }, [modalOpen, router])

  function buildUrl(rv: string, page: number, stage: ForeverStageFilter = currentStage) {
    const params = new URLSearchParams()
    if (stage !== 'awaiting') params.set('stage', stage)
    if (rv)                   params.set('rv', rv)
    if (page > 1)             params.set('page', String(page))
    const qs = params.toString()
    return `/operador/forever${qs ? `?${qs}` : ''}`
  }

  function submitSearch(rv: string) {
    router.push(buildUrl(rv.trim(), 1))
  }

  useBarcodeScanner({
    onScan: (rv) => {
      setRvInput(rv)
      beep('success')
      submitSearch(rv)
    },
    minLength: 2,
  })

  function retry(row: ForeverRow) {
    setRetryMsg(null)
    startRetry(async () => {
      const result = await retryForeverInvoiceAction(row.id)
      if ('error' in result) setRetryMsg({ id: row.id, text: result.error, ok: false })
      else {
        setRetryMsg({ id: row.id, text: 'A busca recomeça na próxima execução (até 10 min).', ok: true })
        router.refresh()
      }
    })
  }

  const totalPages    = Math.ceil(total / PAGE_SIZE)
  const awaitingTotal = FLOW_STAGES.filter((s) => s !== 'decidida' && s !== 'concluida')
    .reduce((n, s) => n + counts[s], 0)
  const now = new Date()

  return (
    <div className="space-y-4">
      {/* Busca + estágio */}
      <div className="flex flex-wrap gap-2">
        <div className="relative flex-1 max-w-sm">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground pointer-events-none" />
          <input
            ref={inputRef}
            type="text"
            value={rvInput}
            onChange={(e) => setRvInput(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') submitSearch(rvInput) }}
            placeholder="Buscar por RV..."
            className="w-full h-9 rounded-md border border-input bg-background pl-9 pr-8 text-sm focus:outline-none focus:ring-2 focus:ring-ring placeholder:text-muted-foreground"
          />
          {rvInput && (
            <button
              type="button"
              aria-label="Limpar busca"
              onClick={() => { setRvInput(''); router.push(buildUrl('', 1)) }}
              className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
        <Button type="button" size="sm" onClick={() => submitSearch(rvInput)}>
          Buscar
        </Button>
        <select
          aria-label="Filtrar por estágio"
          className="h-9 rounded-md border border-input bg-background px-3 text-sm focus:outline-none focus:ring-2 focus:ring-ring"
          value={currentStage}
          onChange={(e) => router.push(buildUrl(currentRv, 1, e.target.value as ForeverStageFilter))}
        >
          <option value="awaiting">Aguardando decisão ({awaitingTotal})</option>
          {FLOW_STAGES.map((s) => (
            <option key={s} value={s}>{OPERATOR_STAGE_LABELS[s]} ({counts[s]})</option>
          ))}
          <option value="all">Todas</option>
        </select>
        {total > 0 && (
          <Badge variant="secondary" className="ml-auto self-center">
            {total} devolu{total !== 1 ? 'ções' : 'ção'}
          </Badge>
        )}
      </div>

      {rows.length === 0 ? (
        <EmptyState
          icon={Truck}
          title="Nenhuma devolução"
          description={currentRv
            ? `Nenhuma devolução Forever encontrada para RV "${currentRv}".`
            : currentStage === 'awaiting'
              ? 'Nenhuma devolução Forever aguardando decisão.'
              : 'Nenhuma devolução Forever neste estágio.'}
        />
      ) : (
        <div className="overflow-x-auto rounded-lg border border-border">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b bg-muted/30">
                <th className="px-3 py-2.5 text-left text-xs font-medium text-muted-foreground uppercase tracking-wider">RV</th>
                <th className="px-3 py-2.5 text-left text-xs font-medium text-muted-foreground uppercase tracking-wider whitespace-nowrap">Nº NF Origem</th>
                <th className="px-3 py-2.5 text-left text-xs font-medium text-muted-foreground uppercase tracking-wider whitespace-nowrap">Recebida em</th>
                <th className="px-3 py-2.5 text-left text-xs font-medium text-muted-foreground uppercase tracking-wider">Estágio</th>
                <th className="px-3 py-2.5 text-left text-xs font-medium text-muted-foreground uppercase tracking-wider">Ações</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {rows.map((row) => {
                const awaiting  = row.status === 'awaiting_decision'
                const decidable = awaiting && canDecideForever(row.nfStage)
                // Depois da emissão o diálogo trava chave/depositante/itens; RV e cliente final seguem editáveis.
                const editable  = awaiting
                const detail    = operatorStageDetail(row, now)
                return (
                  <tr key={row.id} className="align-top hover:bg-muted/30 transition-colors ease-quint">
                    <td className="px-3 py-2.5">
                      <span className="font-mono font-medium text-foreground">{row.rv}</span>
                    </td>
                    <td className="px-3 py-2.5 whitespace-nowrap">
                      <InvoiceNumberCell accessKey={row.accessKey} />
                    </td>
                    <td className="px-3 py-2.5 whitespace-nowrap text-muted-foreground">
                      {formatDate(row.receivedAt)}
                    </td>
                    <td className="px-3 py-2.5 min-w-[12rem]">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className={cn('inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium', STAGE_BADGE_CLASS[row.flowStage])}>
                          {OPERATOR_STAGE_LABELS[row.flowStage]}
                        </span>
                        {row.decision && <DecisionPill decision={row.decision} />}
                      </div>
                      {detail && (
                        // A contagem da carência depende do relógio: servidor e navegador podem divergir em 1 min.
                        <p suppressHydrationWarning className="mt-1 max-w-xs break-words text-xs text-muted-foreground">{detail}</p>
                      )}
                      {/* Decidida sem NF: o worker continua e a NF aparece depois (D7). */}
                      {!awaiting && row.nfStage === 'falha' && (
                        <p className="mt-1 text-xs text-red-700 dark:text-red-400">Falha ao buscar NF{row.lastError ? `: ${row.lastError}` : ''}</p>
                      )}
                    </td>
                    <td className="px-3 py-2.5">
                      <div className="flex flex-wrap items-center gap-1.5">
                        {decidable && DECISION_BUTTONS.map((btn) => (
                          <button
                            key={btn.decision}
                            type="button"
                            onClick={() => setDeciding({ row, decision: btn.decision })}
                            className={`px-2.5 py-1 rounded-md text-xs transition-colors ease-quint ${btn.className}`}
                          >
                            {btn.label}
                          </button>
                        ))}
                        {row.nfStage === 'falha' && (
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            className="h-7 gap-1 text-xs"
                            disabled={retrying}
                            onClick={() => retry(row)}
                          >
                            <RotateCcw className="h-3 w-3" />
                            Tentar de novo
                          </Button>
                        )}
                        {editable && (
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            className="h-7 text-xs"
                            onClick={() => setEditId(row.id)}
                          >
                            {row.nfReason === 'sem_chave' ? 'Informar chave' : 'Editar'}
                          </Button>
                        )}
                        {row.returnInvoiceXmlPath && (
                          <DownloadXmlButton
                            path={row.returnInvoiceXmlPath}
                            filename={xmlDownloadName(row.rv, 'devolucao')}
                            label="NF devolução"
                            className="text-xs font-medium text-primary hover:underline disabled:opacity-50"
                          />
                        )}
                      </div>
                      {retryMsg?.id === row.id && (
                        <p className={cn('mt-1 text-xs', retryMsg.ok ? 'text-emerald-700 dark:text-emerald-400' : 'text-destructive')}>
                          {retryMsg.text}
                        </p>
                      )}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}

      {totalPages > 1 && (
        <div className="flex items-center justify-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={currentPage <= 1}
            onClick={() => router.push(buildUrl(currentRv, currentPage - 1))}
            className="gap-1"
          >
            <ChevronLeft className="h-4 w-4" />
            Anterior
          </Button>
          <span className="text-sm text-muted-foreground px-2">
            {currentPage} / {totalPages}
          </span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={currentPage >= totalPages}
            onClick={() => router.push(buildUrl(currentRv, currentPage + 1))}
            className="gap-1"
          >
            Próxima
            <ChevronRight className="h-4 w-4" />
          </Button>
        </div>
      )}

      {deciding && (
        <ForeverDecisionModal
          row={deciding.row}
          decision={deciding.decision}
          onClose={() => setDeciding(null)}
          onSuccess={() => { setDeciding(null); router.refresh() }}
        />
      )}

      {editId && (
        <EditReturnDialog
          returnId={editId}
          onClose={() => setEditId(null)}
          onSaved={() => router.refresh()}
        />
      )}
    </div>
  )
}
