'use client'

import { useState, type FormEvent } from 'react'
import { useRouter } from 'next/navigation'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { CountdownTimer } from '@/components/shared/countdown-timer'
import { DecisionPill } from '@/components/shared/decision-pill'
import { EmptyState } from '@/components/shared/empty-state'
import { DecisionModal } from './decision-modal'
import { AccessKeyDialog } from './access-key-dialog'
import { PhotoGallery } from '@/components/shared/photo-gallery'
import { PhotoThumbs } from '@/components/shared/photo-thumbs'
import { DownloadXmlButton } from '@/components/shared/download-xml-button'
import { CopyButton } from '@/components/shared/copy-button'
import { ItemConditionBadge } from '@/components/shared/item-condition-badge'
import { formatDate, xmlDownloadName, reshipLabelDownloadName, reshipDanfeDownloadName } from '@/lib/format'
import { InvoiceNumberCell } from '@/components/shared/invoice-number-cell'
import { CLIENT_STAGE_LABELS, STAGE_BADGE_CLASS, type FlowStage } from '@/lib/forever-flow'
import { cn } from '@/lib/utils'
import { Inbox, ChevronLeft, ChevronRight, Search } from 'lucide-react'
import type { ReturnRow, DepositorOption } from '../actions'
import type { ReturnDecision, IdentifierType } from '@/types'

interface ReturnsTableProps {
  rows:             ReturnRow[]
  total:            number
  depositors:       DepositorOption[]
  currentPage:      number
  currentDepositor: string
  currentFrom:      string
  currentTo:        string
  /** Busca por Nº NF Origem — passada só pela tela de pendentes (sem ela o campo some). */
  currentInvoiceNumber?: string
  mode:             'pending' | 'history'
}

const DECISION_BUTTONS: { decision: ReturnDecision; label: string; className: string }[] = [
  { decision: 'return_to_stock',    label: 'Estoque',   className: 'bg-green-600 hover:bg-green-700 text-white font-semibold shadow-sm' },
  { decision: 'store_for_handling', label: 'Tratativa', className: 'bg-amber-500 hover:bg-amber-600 text-white font-semibold shadow-sm' },
  { decision: 'discard',            label: 'Retirada',  className: 'bg-red-600   hover:bg-red-700   text-white font-semibold shadow-sm' },
]

// Exclusivo dos depositantes liberados (row.reshipEnabled — hoje a Blackskull)
const RESHIP_BUTTON = { decision: 'reship' as const, label: 'Reenvio', className: 'bg-blue-600  hover:bg-blue-700  text-white font-semibold shadow-sm' }

function decisionButtonsFor(row: ReturnRow) {
  return row.reshipEnabled ? [...DECISION_BUTTONS, RESHIP_BUTTON] : DECISION_BUTTONS
}

const PAGE_SIZE = 50

const IDENTIFIER_TYPE_LABEL: Record<IdentifierType, string> = {
  access_key:     'Chave NF',
  postal_code:    'CEP',
  logistics_code: 'Cód. Log. Reversa',
  illegible:      'Ilegível',
}

function IdentifierValue({ label, value, display }: { label: string; value: string | null; display?: string }) {
  return (
    <>
      <span className="text-[10px] font-medium text-muted-foreground uppercase tracking-wide">{label}</span>
      <span className="inline-flex items-center gap-1.5">
        <span className="font-mono text-xs break-all">{display ?? value}</span>
        {value && <CopyButton value={value} title={`Copiar ${label}`} className="shrink-0" />}
      </span>
    </>
  )
}

/**
 * NF Origem: a chave de acesso — bipada no recebimento ou informada depois pelo
 * cliente. Recebida sem chave, mostra o identificador usado (CEP, código…) e,
 * enquanto a chave não vem, o atalho "Informar chave".
 */
function IdentifierTag({ row }: { row: ReturnRow }) {
  const keyDisplay = row.accessKey ? `${row.accessKey.slice(0, 20)}…` : undefined
  const fallbackValue = row.identifierType === 'postal_code'
    ? row.postalCode
    : row.identifierType === 'logistics_code'
    ? row.logisticsCode
    : row.illegibleToken

  return (
    <span className="inline-flex flex-col items-start gap-0.5">
      {row.accessKey && (
        <IdentifierValue label={IDENTIFIER_TYPE_LABEL.access_key} value={row.accessKey} display={keyDisplay} />
      )}
      {row.identifierType !== 'access_key' && (
        <IdentifierValue label={IDENTIFIER_TYPE_LABEL[row.identifierType]} value={fallbackValue} />
      )}
      {!row.accessKey && (
        <span className="mt-0.5">
          <AccessKeyDialog returnId={row.id} rv={row.rv} />
        </span>
      )}
      {row.finalCustomerName && (
        <span className="text-[11px] text-muted-foreground truncate max-w-[200px]" title={row.finalCustomerName}>
          Cliente: {row.finalCustomerName}
        </span>
      )}
    </span>
  )
}

/**
 * Fluxo Forever: a Logvale decide (operador, com a NF de devolução automática).
 * No lugar dos botões, o cliente acompanha o estágio e baixa a NF assim que
 * ela existe. Sem motivo técnico: isso fica para a equipe.
 */
function ForeverStageCell({ row, stage }: { row: ReturnRow; stage: FlowStage }) {
  return (
    <div className="flex flex-col items-start gap-1">
      <span className={cn('inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium whitespace-nowrap', STAGE_BADGE_CLASS[stage])}>
        {CLIENT_STAGE_LABELS[stage]}
      </span>
      <span className="text-[11px] text-muted-foreground">Decisão feita pela Logvale</span>
      {row.returnInvoiceXmlPath && (
        <DownloadXmlButton
          path={row.returnInvoiceXmlPath}
          filename={xmlDownloadName(row.rv, 'devolucao')}
          label="NF de devolução"
          className="text-primary hover:underline text-xs font-medium disabled:opacity-50"
        />
      )}
    </div>
  )
}

export function ReturnsTable({
  rows,
  total,
  depositors,
  currentPage,
  currentDepositor,
  currentFrom,
  currentTo,
  currentInvoiceNumber,
  mode,
}: ReturnsTableProps) {
  const router = useRouter()
  const searchEnabled = currentInvoiceNumber !== undefined
  const [nfQuery, setNfQuery] = useState(currentInvoiceNumber ?? '')
  // Mantém o campo em sincronia ao navegar (voltar/limpar filtros)
  const [lastNf, setLastNf] = useState(currentInvoiceNumber)
  if (lastNf !== currentInvoiceNumber) {
    setLastNf(currentInvoiceNumber)
    setNfQuery(currentInvoiceNumber ?? '')
  }
  const [selectedDecision, setSelectedDecision] = useState<{ row: ReturnRow; decision: ReturnDecision } | null>(null)
  const [gallery, setGallery] = useState<{ urls: string[]; index: number; prefix?: string } | null>(null)

  const totalPages = Math.ceil(total / PAGE_SIZE)

  function buildUrl(overrides: Record<string, string | number>) {
    const params  = new URLSearchParams()
    const merged  = { depositorId: currentDepositor, from: currentFrom, to: currentTo, nf: currentInvoiceNumber ?? '', page: currentPage, ...overrides }
    if (merged.depositorId)          params.set('depositorId', String(merged.depositorId))
    if (merged.from)                 params.set('from',        String(merged.from))
    if (merged.to)                   params.set('to',          String(merged.to))
    if (merged.nf)                   params.set('nf',          String(merged.nf))
    if (Number(merged.page) > 1)     params.set('page',        String(merged.page))
    const qs = params.toString()
    return qs ? `?${qs}` : ''
  }

  function applyFilter(key: string, value: string) {
    router.push(buildUrl({ [key]: value, page: 1 }))
  }

  function submitNfSearch(e: FormEvent) {
    e.preventDefault()
    applyFilter('nf', nfQuery.replace(/\D/g, ''))
  }

  const hasFilters = currentDepositor || currentFrom || currentTo || currentInvoiceNumber

  return (
    <div className="space-y-4">
      {mode === 'pending' && !(rows.length > 0 && rows.every((r) => r.noDecisionDeadline || r.foreverStage)) && (
        <div className="flex items-start gap-2.5 rounded-lg border border-info/30 bg-info/10 px-4 py-3 text-sm text-info">
          <span className="mt-0.5 shrink-0 text-base">ℹ</span>
          <span>Devoluções sem decisão em 72h são automaticamente armazenadas para tratativas.</span>
        </div>
      )}

      {/* Filtros */}
      <div className="flex flex-wrap items-end gap-3">
        {searchEnabled && (
          <form onSubmit={submitNfSearch} className="flex flex-col gap-1" role="search">
            <label htmlFor="nf-search" className="text-xs font-medium text-muted-foreground">Nº NF Origem</label>
            <div className="flex items-center gap-1.5">
              <div className="relative">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
                <input
                  id="nf-search"
                  type="search"
                  inputMode="numeric"
                  autoComplete="off"
                  placeholder="Ex.: 12345"
                  value={nfQuery}
                  onChange={(e) => setNfQuery(e.target.value)}
                  className="h-9 w-44 rounded-md border border-input bg-background pl-8 pr-3 text-sm focus:outline-none focus:ring-2 focus:ring-ring"
                />
              </div>
              <Button type="submit" variant="outline" size="sm" className="h-9">Buscar</Button>
            </div>
          </form>
        )}
        {depositors.length > 1 && (
          <div className="flex flex-col gap-1">
            <label className="text-xs font-medium text-muted-foreground">Depositante</label>
            <select
              value={currentDepositor}
              onChange={(e) => applyFilter('depositorId', e.target.value)}
              className="h-9 rounded-md border border-input bg-background px-3 text-sm focus:outline-none focus:ring-2 focus:ring-ring"
            >
              <option value="">Todos</option>
              {depositors.map((d) => (
                <option key={d.id} value={d.id}>{d.name}</option>
              ))}
            </select>
          </div>
        )}
        <div className="flex flex-col gap-1">
          <label className="text-xs font-medium text-muted-foreground">De</label>
          <input
            type="date"
            value={currentFrom}
            onChange={(e) => applyFilter('from', e.target.value)}
            className="h-9 rounded-md border border-input bg-background px-3 text-sm focus:outline-none focus:ring-2 focus:ring-ring"
          />
        </div>
        <div className="flex flex-col gap-1">
          <label className="text-xs font-medium text-muted-foreground">Até</label>
          <input
            type="date"
            value={currentTo}
            onChange={(e) => applyFilter('to', e.target.value)}
            className="h-9 rounded-md border border-input bg-background px-3 text-sm focus:outline-none focus:ring-2 focus:ring-ring"
          />
        </div>
        {hasFilters && (
          <Button type="button" variant="ghost" size="sm" onClick={() => router.push('')} className="text-muted-foreground">
            Limpar filtros
          </Button>
        )}
        <Badge variant="secondary" className="ml-auto self-end mb-0.5">
          {total} {total === 1 ? 'devolução' : 'devoluções'}
        </Badge>
      </div>

      {/* Tabela */}
      {rows.length === 0 ? (
        <EmptyState
          icon={Inbox}
          title={currentInvoiceNumber
            ? `Nenhuma devolução pendente com Nº NF Origem contendo ${currentInvoiceNumber}`
            : mode === 'pending' ? 'Nenhuma devolução pendente' : 'Nenhuma decisão registrada'}
          description={currentInvoiceNumber
            ? 'Confira o número ou limpe a busca. Devoluções recebidas sem chave de acesso não têm Nº NF Origem até a chave ser informada.'
            : mode === 'pending'
            ? 'Quando houver devoluções aguardando sua decisão, elas aparecerão aqui.'
            : 'O histórico de decisões aparecerá aqui.'}
        />
      ) : (
        <div className="overflow-x-auto rounded-lg border border-border">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b bg-muted/30">
                <th className="px-3 py-2.5 text-left text-xs font-medium text-muted-foreground uppercase tracking-wider">RV</th>
                <th className="px-3 py-2.5 text-left text-xs font-medium text-muted-foreground uppercase tracking-wider whitespace-nowrap">Data</th>
                <th className="px-3 py-2.5 text-left text-xs font-medium text-muted-foreground uppercase tracking-wider whitespace-nowrap">NF Origem</th>
                <th className="px-3 py-2.5 text-left text-xs font-medium text-muted-foreground uppercase tracking-wider whitespace-nowrap">Nº NF Origem</th>
                {mode === 'history' && (
                  <th className="px-3 py-2.5 text-left text-xs font-medium text-muted-foreground uppercase tracking-wider whitespace-nowrap">NF Devolução</th>
                )}
                <th className="px-3 py-2.5 text-left text-xs font-medium text-muted-foreground uppercase tracking-wider">Itens</th>
                <th className="px-3 py-2.5 text-left text-xs font-medium text-muted-foreground uppercase tracking-wider whitespace-nowrap">Fotos Caixa</th>
                <th className="px-3 py-2.5 text-left text-xs font-medium text-muted-foreground uppercase tracking-wider whitespace-nowrap">Fotos Itens</th>
                {mode === 'pending' && (
                  <>
                    <th className="px-3 py-2.5 text-left text-xs font-medium text-muted-foreground uppercase tracking-wider">Decisão</th>
                    <th className="px-3 py-2.5 text-left text-xs font-medium text-muted-foreground uppercase tracking-wider whitespace-nowrap">Tempo Restante</th>
                  </>
                )}
                {mode === 'history' && (
                  <>
                    <th className="px-3 py-2.5 text-left text-xs font-medium text-muted-foreground uppercase tracking-wider">Decisão</th>
                    <th className="px-3 py-2.5 text-left text-xs font-medium text-muted-foreground uppercase tracking-wider whitespace-nowrap">Decidido em</th>
                  </>
                )}
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {rows.map((row) => (
                <tr key={row.id} className="hover:bg-muted/30 transition-colors ease-quint">
                  <td className="px-3 py-2.5 whitespace-nowrap font-mono font-medium text-foreground">
                    {row.rv}
                  </td>
                  <td className="px-3 py-2.5 whitespace-nowrap text-muted-foreground text-xs">
                    {formatDate(row.receivedAt)}
                  </td>
                  {/* NF Origem: só a chave de acesso — o arquivo da NF original
                      não é mais necessário. */}
                  <td className="px-3 py-2.5">
                    <IdentifierTag row={row} />
                  </td>
                  {/* Nº NF Origem: extraído da chave (nNF) — sem chave, "—" até
                      o cliente informá-la. */}
                  <td className="px-3 py-2.5 whitespace-nowrap">
                    <InvoiceNumberCell accessKey={row.accessKey} />
                  </td>
                  {/* NF Devolução: só existe depois da decisão (XML enviado no
                      DecisionModal, ou etiqueta + DANFE do Reenvio) — por isso
                      a coluna aparece só no histórico. */}
                  {mode === 'history' && (
                    <td className="px-3 py-2.5">
                      <div className="flex flex-col items-start gap-1">
                        {row.returnInvoiceXmlPath && (
                          <DownloadXmlButton
                            path={row.returnInvoiceXmlPath}
                            filename={xmlDownloadName(row.rv, 'devolucao')}
                            label="Devolução"
                            className="text-primary hover:underline text-xs font-medium disabled:opacity-50"
                          />
                        )}
                        {row.reshipLabelPath && (
                          <DownloadXmlButton
                            path={row.reshipLabelPath}
                            filename={reshipLabelDownloadName(row.rv)}
                            bucket="reship-files"
                            label="Etiqueta"
                            className="text-primary hover:underline text-xs font-medium disabled:opacity-50"
                          />
                        )}
                        {row.reshipDanfePath && (
                          <DownloadXmlButton
                            path={row.reshipDanfePath}
                            filename={reshipDanfeDownloadName(row.rv)}
                            bucket="reship-files"
                            label="DANFE reenvio"
                            className="text-primary hover:underline text-xs font-medium disabled:opacity-50"
                          />
                        )}
                        {!row.returnInvoiceXmlPath && !row.reshipLabelPath && !row.reshipDanfePath && (
                          <span className="text-xs text-muted-foreground">—</span>
                        )}
                      </div>
                    </td>
                  )}
                  <td className="px-3 py-2.5 text-center text-muted-foreground">
                    <div className="flex flex-col items-center gap-1">
                      {row.itemCount}
                      <ItemConditionBadge
                        itemCount={row.itemCount}
                        damagedItemCount={row.damagedItemCount}
                        mismatchedItemCount={row.mismatchedItemCount}
                        mismatchDescription={row.mismatchDescription}
                      />
                    </div>
                  </td>
                  <td className="px-3 py-2.5">
                    <PhotoThumbs
                      urls={row.boxPhotoUrls}
                      onOpen={(i) => setGallery({ urls: row.boxPhotoUrls, index: i, prefix: `${row.rv}-caixa` })}
                      size="sm"
                      maxVisible={3}
                      emptyText="—"
                    />
                  </td>
                  <td className="px-3 py-2.5">
                    <PhotoThumbs
                      urls={row.itemPhotoUrls}
                      onOpen={(i) => setGallery({ urls: row.itemPhotoUrls, index: i, prefix: `${row.rv}-item` })}
                      size="sm"
                      maxVisible={3}
                      emptyText="—"
                    />
                  </td>
                  {mode === 'pending' && (
                    <>
                      <td className="px-3 py-2.5">
                        {row.foreverStage ? (
                          <ForeverStageCell row={row} stage={row.foreverStage} />
                        ) : (
                          <div className="flex flex-wrap gap-1">
                            {decisionButtonsFor(row).map((btn) => (
                              <button
                                key={btn.decision}
                                type="button"
                                onClick={() => setSelectedDecision({ row, decision: btn.decision })}
                                className={`px-2.5 py-1 rounded-md text-xs transition-colors ease-quint ${btn.className}`}
                              >
                                {btn.label}
                              </button>
                            ))}
                          </div>
                        )}
                      </td>
                      <td className="px-3 py-2.5 whitespace-nowrap">
                        {row.noDecisionDeadline || row.foreverStage ? (
                          <span className="text-xs text-muted-foreground">Sem prazo</span>
                        ) : (
                          <CountdownTimer receivedAt={row.deadlineFrom ?? row.receivedAt} />
                        )}
                      </td>
                    </>
                  )}
                  {mode === 'history' && (
                    <>
                      <td className="px-3 py-2.5">
                        {row.decision ? (
                          <div className="flex items-center gap-1.5">
                            <DecisionPill decision={row.decision} />
                            {row.decidedByType === 'auto' && (
                              <Badge variant="secondary" className="text-[10px] px-1.5 py-0">Auto</Badge>
                            )}
                            {row.decidedByType === 'operator' && (
                              <Badge variant="secondary" className="text-[10px] px-1.5 py-0">Logvale</Badge>
                            )}
                          </div>
                        ) : '—'}
                      </td>
                      <td className="px-3 py-2.5 whitespace-nowrap text-muted-foreground text-xs">
                        {row.decidedAt ? formatDate(row.decidedAt) : '—'}
                      </td>
                    </>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* Paginação */}
      {totalPages > 1 && (
        <div className="flex items-center justify-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={currentPage <= 1}
            onClick={() => router.push(buildUrl({ page: currentPage - 1 }))}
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
            onClick={() => router.push(buildUrl({ page: currentPage + 1 }))}
            className="gap-1"
          >
            Próxima
            <ChevronRight className="h-4 w-4" />
          </Button>
        </div>
      )}

      {selectedDecision && (
        <DecisionModal
          row={selectedDecision.row}
          decision={selectedDecision.decision}
          onClose={() => setSelectedDecision(null)}
          onSuccess={() => {
            setSelectedDecision(null)
            router.refresh()
          }}
        />
      )}

      {gallery && (
        <PhotoGallery
          urls={gallery.urls}
          currentIndex={gallery.index}
          downloadPrefix={gallery.prefix}
          onNavigate={(i) => setGallery({ ...gallery, index: i })}
          onClose={() => setGallery(null)}
        />
      )}
    </div>
  )
}
