'use client'

import { useEffect, useId, useState, type ReactNode } from 'react'
import { ChevronDown } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'

const STORAGE_PREFIX = 'admin-dashboard:collapsed:'

/**
 * Seção do dashboard com botão de reduzir/expandir. O estado fica no
 * localStorage por seção, para o gestor não ter de reduzir de novo a cada
 * visita. No servidor (e no 1º render) a seção vem expandida.
 */
export function CollapsibleSection({
  storageKey, title, header, children,
}: {
  /** Chave estável da seção (o estado salvo no navegador usa ela). */
  storageKey: string
  /** Nome da seção, para o rótulo acessível do botão. */
  title: string
  header: ReactNode
  children: ReactNode
}) {
  const [collapsed, setCollapsed] = useState(false)
  const bodyId = useId()

  useEffect(() => {
    try {
      setCollapsed(window.localStorage.getItem(STORAGE_PREFIX + storageKey) === '1')
    } catch {
      // localStorage indisponível (modo privado etc.): fica expandida.
    }
  }, [storageKey])

  function toggle() {
    const next = !collapsed
    setCollapsed(next)
    try {
      if (next) window.localStorage.setItem(STORAGE_PREFIX + storageKey, '1')
      else window.localStorage.removeItem(STORAGE_PREFIX + storageKey)
    } catch {
      // sem persistência: o estado vale só nesta visita.
    }
  }

  const label = `${collapsed ? 'Expandir' : 'Reduzir'} a seção ${title}`

  return (
    <section className="space-y-3">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">{header}</div>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-7 shrink-0 gap-1 px-2 text-xs text-muted-foreground"
          aria-expanded={!collapsed}
          aria-controls={bodyId}
          aria-label={label}
          title={label}
          onClick={toggle}
        >
          {collapsed ? 'Expandir' : 'Reduzir'}
          <ChevronDown className={cn('h-4 w-4 transition-transform', collapsed && '-rotate-90')} />
        </Button>
      </div>
      {!collapsed && (
        <div id={bodyId} className="space-y-3">
          {children}
        </div>
      )}
    </section>
  )
}
