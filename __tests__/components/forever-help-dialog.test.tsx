import { describe, it, expect } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { ForeverHelpDialog } from '@/app/(operator)/operador/forever/components/forever-help-dialog'
import { OPERATOR_STAGE_LABELS } from '@/lib/forever-flow'

describe('ForeverHelpDialog', () => {
  it('abre pelo botão ? e explica diferenças, carência e todos os estágios', async () => {
    render(<ForeverHelpDialog graceMinutes={10} maxAttempts={18} since="2026-12-04T03:00:00.000Z" />)

    expect(screen.queryByRole('dialog')).toBeNull()
    await userEvent.click(screen.getByRole('button', { name: 'Como funciona o fluxo Forever' }))

    const dialog = screen.getByRole('dialog')
    expect(dialog).toHaveTextContent('Quem decide é o operador')
    expect(dialog).toHaveTextContent('Sem prazo de 72h')
    expect(dialog).toHaveTextContent('Carência (10 min)')
    expect(dialog).toHaveTextContent('tentou 18 vezes')
    expect(dialog).toHaveTextContent('04/12/2026')
    for (const label of Object.values(OPERATOR_STAGE_LABELS)) {
      expect(dialog).toHaveTextContent(label)
    }
  })

  it('sem data de virada, explica sem inventar uma data', async () => {
    render(<ForeverHelpDialog graceMinutes={15} maxAttempts={12} since={null} />)
    await userEvent.click(screen.getByRole('button', { name: 'Como funciona o fluxo Forever' }))

    expect(screen.getByRole('dialog')).toHaveTextContent('depois que o fluxo foi ligado')
    expect(screen.getByRole('dialog')).toHaveTextContent('Carência (15 min)')
  })
})
