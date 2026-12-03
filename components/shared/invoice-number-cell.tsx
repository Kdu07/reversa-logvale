'use client'

import { CopyButton } from '@/components/shared/copy-button'
import { accessKeyInvoiceNumber } from '@/lib/access-key'

/**
 * Nº NF Origem (nNF extraído da chave de acesso) para as tabelas de devoluções.
 *
 * Os usuários leem esse número para localizar a devolução, então ele aparece
 * sempre inteiro: sem `truncate`, sem quebra de linha (`whitespace-nowrap`) e
 * sem encolher (`shrink-0`) — a tabela rola na horizontal se faltar espaço.
 * Sem chave (CEP / código logístico / ilegível ainda sem chave informada) → "—".
 */
export function InvoiceNumberCell({ accessKey }: { accessKey: string | null }) {
  const number = accessKeyInvoiceNumber(accessKey)
  if (!number) return <span className="text-muted-foreground">—</span>
  return (
    <span className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap">
      <span className="font-mono text-xs">{number}</span>
      <CopyButton value={number} title="Copiar Nº NF Origem" className="shrink-0" />
    </span>
  )
}
