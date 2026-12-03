'use client'

import { useEffect, useState } from 'react'
import { createClient } from '@/lib/supabase/client'
import { Button } from '@/components/ui/button'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { DECISION_META } from '@/lib/decisions'
import { formatDate, identifierLabel, itemConditionLabel } from '@/lib/format'
import { foreverXmlRule, nfReasonLabel } from '@/lib/forever-flow'
import { decideForeverReturnAction, type ForeverRow } from '../actions'
import type { ReturnDecision } from '@/types'

interface ForeverDecisionModalProps {
  row:       ForeverRow
  decision:  ReturnDecision
  onClose:   () => void
  onSuccess: () => void
}

/**
 * Confirmação da decisão do operador no fluxo Forever. O XML da NF de
 * devolução segue `foreverXmlRule` (seção 4 do plano): sem anexo quando a NF
 * automática está pronta, obrigatório em falha / sem chave / fora do piloto
 * (menos Tratativa) e opcional em Caixa vazia / Produto não corresponde.
 * O servidor revalida a mesma regra.
 */
export function ForeverDecisionModal({ row, decision, onClose, onSuccess }: ForeverDecisionModalProps) {
  const [countdown, setCountdown]     = useState(2)
  const [xmlFile, setXmlFile]         = useState<File | null>(null)
  const [isSubmitting, setSubmitting] = useState(false)
  const [error, setError]             = useState<string | null>(null)

  const meta = DECISION_META[decision]
  const rule = foreverXmlRule(row.nfStage, row.nfReason, decision)

  useEffect(() => {
    if (countdown <= 0) return
    const id = setTimeout(() => setCountdown((c) => c - 1), 1000)
    return () => clearTimeout(id)
  }, [countdown])

  const canConfirm = countdown === 0 && !isSubmitting && rule !== 'blocked'
    && (rule !== 'required' || xmlFile !== null)

  async function handleConfirm() {
    setError(null)
    setSubmitting(true)

    let xmlPath: string | null = null
    if (xmlFile && (rule === 'required' || rule === 'optional')) {
      const path = `decisions/${row.id}/${Date.now()}.xml`
      const { error: uploadError } = await createClient().storage
        .from('invoice-xmls')
        .upload(path, xmlFile, { contentType: 'text/xml' })
      if (uploadError) {
        setError(`Erro ao enviar XML: ${uploadError.message}`)
        setSubmitting(false)
        return
      }
      xmlPath = path
    }

    const result = await decideForeverReturnAction({ returnId: row.id, decision, returnInvoiceXmlPath: xmlPath })
    if ('error' in result) {
      setError(result.error)
      setSubmitting(false)
      return
    }
    onSuccess()
  }

  const reason = nfReasonLabel(row.nfReason)

  return (
    <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 px-4">
      <div className="bg-white dark:bg-card rounded-xl p-6 max-w-md w-full space-y-4 shadow-xl">
        <div className="flex items-center justify-between">
          <h2 className="text-base font-semibold text-foreground">Confirmar decisão · <span className="font-mono">{row.rv}</span></h2>
          <button type="button" onClick={onClose} className="text-muted-foreground hover:text-foreground text-lg leading-none">✕</button>
        </div>

        <div className={`inline-flex items-center gap-2 px-3 py-1.5 rounded-full border ${meta.badge} text-sm font-semibold`}>
          {meta.label}
        </div>

        <p className="text-sm font-medium text-destructive">
          Esta decisão é irreversível. O cliente vê a decisão como tomada pela Logvale.
        </p>

        <div className="rounded-lg border bg-muted/30 p-3 space-y-1 text-sm">
          <p className="text-xs font-medium text-muted-foreground mb-1">Resumo da devolução</p>
          <p><span className="text-muted-foreground">Recebida em:</span> {formatDate(row.receivedAt)}</p>
          <p>
            <span className="text-muted-foreground">Itens:</span> {row.itemCount}
            {(row.itemCount === 0 || row.damagedItemCount !== null) && (
              <span className="font-medium">
                {' · '}{itemConditionLabel(row.itemCount, row.damagedItemCount, row.mismatchedItemCount)}
              </span>
            )}
          </p>
          {row.mismatchDescription && (
            <p className="break-words">
              <span className="text-muted-foreground">O que veio na caixa:</span> {row.mismatchDescription}
            </p>
          )}
          <p><span className="text-muted-foreground">Identificador:</span> <span className="font-mono text-xs break-all">{identifierLabel(row)}</span></p>
          {row.finalCustomerName && (
            <p><span className="text-muted-foreground">Cliente final:</span> {row.finalCustomerName}</p>
          )}
          <p>
            <span className="text-muted-foreground">NF de devolução:</span>{' '}
            {rule === 'none'
              ? <span className="font-medium text-emerald-700 dark:text-emerald-400">pronta (automática)</span>
              : row.nfStage === 'falha'
                ? <span className="font-medium text-red-700 dark:text-red-400">falha ao buscar no ERP</span>
                : <span className="font-medium">sem NF automática{reason ? ` (${reason})` : ''}</span>}
          </p>
        </div>

        {rule === 'blocked' && (
          <Alert>
            <AlertDescription>
              A NF de devolução ainda está sendo emitida/buscada no ERP. Aguarde ela ficar pronta para decidir.
            </AlertDescription>
          </Alert>
        )}

        {(rule === 'required' || rule === 'optional') && (
          <div className="space-y-1">
            <label className="text-sm font-medium text-foreground">
              XML da NF de devolução{' '}
              {rule === 'required'
                ? <span className="text-destructive">*</span>
                : <span className="font-normal text-muted-foreground">(opcional)</span>}
            </label>
            <input
              type="file"
              accept=".xml,text/xml,application/xml"
              onChange={(e) => setXmlFile(e.target.files?.[0] ?? null)}
              className="block w-full text-sm text-muted-foreground file:mr-3 file:py-1.5 file:px-3 file:rounded file:border-0 file:text-sm file:bg-primary file:text-white cursor-pointer"
            />
            {xmlFile && <p className="text-xs text-muted-foreground">{xmlFile.name}</p>}
          </div>
        )}

        {error && (
          <Alert variant="destructive">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}

        <div className="flex gap-3 pt-1">
          <Button type="button" variant="ghost" className="flex-1" onClick={onClose} disabled={isSubmitting}>
            Cancelar
          </Button>
          <Button
            type="button"
            onClick={handleConfirm}
            disabled={!canConfirm}
            className="flex-1 bg-primary hover:bg-primary/90 text-primary-foreground"
          >
            {isSubmitting ? 'Confirmando...' : countdown > 0 ? `Confirmar (${countdown}s)` : 'Confirmar'}
          </Button>
        </div>
      </div>
    </div>
  )
}
