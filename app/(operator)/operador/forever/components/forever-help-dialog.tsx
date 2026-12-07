'use client'

import type { ReactNode } from 'react'
import { HelpCircle } from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
  Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger,
} from '@/components/ui/dialog'
import { OPERATOR_STAGE_LABELS, STAGE_BADGE_CLASS, type FlowStage } from '@/lib/forever-flow'
import { cn } from '@/lib/utils'

interface Props {
  graceMinutes: number
  maxAttempts:  number
  /** Data de virada (ISO): só devoluções recebidas a partir dela entram no fluxo. */
  since:        string | null
}

function sinceLabel(since: string | null): string | null {
  if (!since) return null
  const d = new Date(since)
  return Number.isNaN(d.getTime())
    ? null
    : d.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit', year: 'numeric', timeZone: 'America/Sao_Paulo' })
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="space-y-2">
      <h3 className="text-sm font-semibold text-foreground">{title}</h3>
      {children}
    </section>
  )
}

/**
 * Botão "?" da aba Forever: explica o fluxo deste depositante, o que difere
 * do resto do sistema, a carência e cada estágio. Os números (carência,
 * tentativas, virada) vêm de `millenium_settings`, para o texto não envelhecer.
 */
export function ForeverHelpDialog({ graceMinutes, maxAttempts, since }: Props) {
  const sinceText = sinceLabel(since)

  const stages: { stage: FlowStage; text: ReactNode }[] = [
    {
      stage: 'carencia',
      text: (
        <>
          Os primeiros {graceMinutes} min depois do recebimento. O sistema ainda não pede a emissão da NF: é o
          tempo de conferir e corrigir a devolução. Ainda não dá para decidir.
        </>
      ),
    },
    {
      stage: 'buscando',
      text: (
        <>
          O sistema pediu a emissão da NF ao ERP ou está buscando o XML. A linha mostra a tentativa atual. É só
          aguardar: ainda não dá para decidir.
        </>
      ),
    },
    {
      stage: 'nf_pronta',
      text: <>A NF de devolução já está gravada. Escolha a decisão; não precisa anexar nada.</>,
    },
    {
      stage: 'falha',
      text: (
        <>
          O sistema tentou {maxAttempts} vezes e não achou a NF. Use <strong>Tentar de novo</strong> ou decida
          anexando o XML à mão (obrigatório para Estoque e Retirada; opcional para Tratativa).
        </>
      ),
    },
    {
      stage: 'sem_automacao',
      text: (
        <>
          A devolução fica fora da NF automática quando é <strong>Caixa vazia</strong> ou{' '}
          <strong>Produto não corresponde</strong> (decida direto; XML opcional), quando chegou{' '}
          <strong>sem chave de acesso</strong> ou está <strong>fora do piloto</strong> (XML obrigatório para Estoque
          e Retirada). Se a chave for informada depois, pelo cliente ou numa edição, a devolução volta para a
          carência.
        </>
      ),
    },
    {
      stage: 'decidida',
      text: <>Decisão registrada. Segue para a tratativa, igual às outras devoluções.</>,
    },
    {
      stage: 'concluida',
      text: <>Tratativa concluída.</>,
    },
  ]

  return (
    <Dialog>
      <DialogTrigger asChild>
        <Button
          type="button"
          variant="outline"
          size="icon"
          className="h-8 w-8 rounded-full"
          aria-label="Como funciona o fluxo Forever"
          title="Como funciona o fluxo Forever"
        >
          <HelpCircle className="h-4 w-4" />
        </Button>
      </DialogTrigger>
      <DialogContent className="max-w-2xl max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Como funciona o fluxo Forever</DialogTitle>
          <DialogDescription>
            Nas devoluções da Forever Liss, a NF de devolução vem sozinha do ERP da Forever e quem decide é a
            Logvale.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-6 text-sm text-muted-foreground">
          <Section title="O que muda em relação às outras devoluções">
            <ul className="list-disc space-y-1.5 pl-5">
              <li>
                <strong className="text-foreground">Quem decide é o operador</strong>, não o cliente. O cliente só
                acompanha e vê &ldquo;Decisão feita pela Logvale&rdquo;.
              </li>
              <li>
                <strong className="text-foreground">Sem prazo de 72h:</strong> não há decisão automática nem o
                e-mail de aviso de 48h.
              </li>
              <li>
                <strong className="text-foreground">A NF de devolução vem do ERP:</strong> o sistema busca a NF
                que o SAC da Forever já emitiu ou pede a emissão. Com a NF pronta, não precisa anexar XML.
              </li>
              <li>
                <strong className="text-foreground">Decisões:</strong> Estoque, Tratativa e Retirada (não há
                Reenvio).
              </li>
              <li>
                <strong className="text-foreground">Edição limitada depois do pedido da NF:</strong> a chave, o
                depositante, o nº de itens e os estados Caixa vazia / Produto não corresponde não mudam mais. RV,
                Bom/Avaria e cliente final continuam editáveis.
              </li>
              <li>
                {sinceText ? (
                  <>Vale para as devoluções recebidas a partir de <strong className="text-foreground">{sinceText}</strong>. </>
                ) : (
                  <>Vale só para as devoluções recebidas depois que o fluxo foi ligado. </>
                )}
                As anteriores seguem o fluxo normal: o cliente decide.
              </li>
              <li>Depois da decisão, tudo segue igual: a tratativa é feita em Tratativas.</li>
            </ul>
          </Section>

          <Section title={`Carência (${graceMinutes} min)`}>
            <p>
              Assim que a devolução é recebida, começa uma carência de {graceMinutes} min. Nesse tempo o sistema{' '}
              <strong className="text-foreground">não pede a emissão</strong> da NF, para dar tempo de conferir e
              corrigir a chave, o depositante, o nº de itens e o estado dos produtos. Uma NF emitida com dado errado
              não tem volta.
            </p>
            <p>
              Mesmo na carência, o sistema já procura no ERP uma NF que o SAC da Forever tenha emitido. Se achar,
              a devolução vai direto para <strong className="text-foreground">NF pronta</strong>.
            </p>
            <p>
              Corrigir a chave, o depositante ou o nº de itens{' '}
              <strong className="text-foreground">reinicia a carência</strong>, desde que a emissão ainda não tenha
              sido pedida. Ao fim da carência, se a NF não existe, o sistema pede a emissão ao ERP.
            </p>
          </Section>

          <Section title="Estágios">
            <ul className="space-y-3">
              {stages.map(({ stage, text }) => (
                <li key={stage} className="flex flex-col gap-1 sm:flex-row sm:gap-3">
                  <span
                    className={cn(
                      'inline-flex h-6 w-fit shrink-0 items-center rounded-full border px-2.5 text-xs font-medium sm:w-40 sm:justify-center',
                      STAGE_BADGE_CLASS[stage],
                    )}
                  >
                    {OPERATOR_STAGE_LABELS[stage]}
                  </span>
                  <span>{text}</span>
                </li>
              ))}
            </ul>
          </Section>

          <Section title="Se a integração parar">
            <p>
              Um aviso amarelo aparece no topo desta página. Enquanto ele estiver lá, as NFs não chegam:
              avise o gestor.
            </p>
          </Section>
        </div>
      </DialogContent>
    </Dialog>
  )
}
