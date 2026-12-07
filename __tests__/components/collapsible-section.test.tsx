import { describe, it, expect, beforeEach } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { CollapsibleSection } from '@/app/(manager)/admin/components/dashboard/collapsible-section'

function renderSection(key = 'Volume e tempos') {
  return render(
    <CollapsibleSection storageKey={key} title={key} header={<h2>{key}</h2>}>
      <p>conteúdo da seção</p>
    </CollapsibleSection>,
  )
}

beforeEach(() => window.localStorage.clear())

describe('CollapsibleSection', () => {
  it('começa expandida, reduz e expande pelo botão', async () => {
    renderSection()
    expect(screen.getByText('conteúdo da seção')).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: 'Reduzir a seção Volume e tempos' }))
    expect(screen.queryByText('conteúdo da seção')).toBeNull()
    expect(screen.getByRole('button', { name: 'Expandir a seção Volume e tempos' })).toHaveAttribute('aria-expanded', 'false')
    expect(screen.getByRole('heading', { name: 'Volume e tempos' })).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: 'Expandir a seção Volume e tempos' }))
    expect(screen.getByText('conteúdo da seção')).toBeInTheDocument()
  })

  it('lembra a seção reduzida na próxima visita, só para ela', async () => {
    const first = renderSection()
    await userEvent.click(screen.getByRole('button', { name: 'Reduzir a seção Volume e tempos' }))
    first.unmount()

    renderSection()
    expect(await screen.findByRole('button', { name: 'Expandir a seção Volume e tempos' })).toBeInTheDocument()
    expect(screen.queryByText('conteúdo da seção')).toBeNull()
  })

  it('outra seção não herda o estado', async () => {
    window.localStorage.setItem('admin-dashboard:collapsed:Volume e tempos', '1')
    renderSection('Fluxo Forever')
    expect(screen.getByText('conteúdo da seção')).toBeInTheDocument()
  })
})
