// =====================================================================
// millenium-return-invoice — NF de devolução automática (Forever Liss)
//
// Roda a cada 10 min via pg_cron (docs/JOBS.md). Para cada devolução do
// depositante Millenium recebida com chave de acesso e ainda sem NF de
// devolução: consulta o XML no ERP via relay de IP fixo; se o ERP confirma
// que não há NF, passada a carência, dispara a emissão — NO MÁXIMO UMA VEZ
// por chave — e volta a consultar nas próximas runs (polling entre runs,
// sem sleeps). Best-effort: esgotadas as tentativas, a devolução sai da
// automação e o anexo manual volta a ser exigido. Ver docs/MILLENIUM.md.
//
// A emissão tem efeito fiscal. Por isso a ordem é TRAVAR → POST → (só se
// for certo que o POST não chegou) DESTRAVAR: qualquer falha no meio deixa
// a devolução sem emissão automática (anexo manual), nunca com duas NFs.
// As decisões ficam nos helpers puros de ../_shared/millenium.ts (testados).
// =====================================================================
import { createClient } from 'npm:@supabase/supabase-js@2'
import {
  MILLENIUM_MAX_ATTEMPTS,
  MILLENIUM_PATHS,
  RELAY_ERROR_HEADER,
  buildRelayRequest,
  classifyRelayResponse,
  interpretConsulta,
  interpretIssuance,
  isMilleniumCandidate,
  milleniumInvoicePath,
  parseMilleniumSince,
  parseRvList,
  planNextStep,
  type InvoiceMeta,
  type MilleniumConfig,
  type MilleniumRelayConfig,
  type RelayOutcome,
} from '../_shared/millenium.ts'

const supabase = createClient(
  Deno.env.get('SUPABASE_URL')!,
  Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
)

const RELAY_URL      = Deno.env.get('MILLENIUM_RELAY_URL') ?? ''
const RELAY_TOKEN    = Deno.env.get('MILLENIUM_RELAY_TOKEN') ?? ''
const BASIC_AUTH     = Deno.env.get('MILLENIUM_BASIC_AUTH') ?? ''
const DEPOSITOR_CNPJ = (Deno.env.get('MILLENIUM_DEPOSITOR_CNPJ') ?? '').replace(/\D/g, '')
// Data de corte: devoluções recebidas antes dela nunca entram na fila — a
// emissão tem efeito fiscal no ERP e não pode disparar para o histórico.
const SINCE_RAW      = Deno.env.get('MILLENIUM_SINCE') ?? ''
// Piloto: só estas RVs (vírgula). Vazio = todas as elegíveis.
const ONLY_RVS       = parseRvList(Deno.env.get('MILLENIUM_ONLY_RVS'))
// Ensaio: consulta o ERP de verdade (GET, só leitura), mas não emite, não grava
// no banco nem no storage — só loga o que faria. Ver docs/MILLENIUM.md.
const DRY_RUN        = ['1', 'true', 'sim'].includes((Deno.env.get('MILLENIUM_DRY_RUN') ?? '').toLowerCase())

const BATCH_LIMIT      = 200
// O relay desiste em ~40 s (10 s para conectar + 30 s de resposta); o fetch
// espera um pouco mais para o relay sempre responder primeiro.
const FETCH_TIMEOUT_MS = 45_000
// Nenhuma chamada nova ao ERP começa depois disso: a pior run (orçamento +
// uma chamada no limite) fica abaixo do wall-clock limit da Edge Function.
const RUN_BUDGET_MS    = 60_000

interface PendingReturn {
  id:                             string
  rv:                             string
  status:                         string
  access_key:                     string
  received_at:                    string
  item_count:                     number
  mismatched_item_count:          number | null
  return_invoice_requested_at:    string | null
  return_invoice_fetch_attempts:  number
}

interface RelayCall {
  outcome: RelayOutcome
  body:    unknown
  raw:     string
}

Deno.serve(async (_req) => {
  const sinceIso = parseMilleniumSince(SINCE_RAW)
  if (!RELAY_URL || !RELAY_TOKEN || !BASIC_AUTH || !DEPOSITOR_CNPJ || !sinceIso) {
    if (SINCE_RAW && !sinceIso) console.error(`[millenium] MILLENIUM_SINCE inválida: "${SINCE_RAW}"`)
    console.log('[millenium] disabled — faltam secrets MILLENIUM_* (ver docs/MILLENIUM.md)')
    return json({ disabled: true })
  }
  const relay: MilleniumRelayConfig = { relayUrl: RELAY_URL, relayToken: RELAY_TOKEN, basicAuth: BASIC_AUTH }
  const cfg: MilleniumConfig = { depositorCnpj: DEPOSITOR_CNPJ, sinceIso, onlyRvs: ONLY_RVS }
  const tag = DRY_RUN ? '[millenium][ensaio]' : '[millenium]'
  if (DRY_RUN) console.log(`${tag} modo ensaio: nada será emitido nem gravado`)
  if (ONLY_RVS.length > 0) console.log(`${tag} piloto restrito a: ${ONLY_RVS.join(', ')}`)
  const started = Date.now()
  const hasBudget = () => Date.now() - started < RUN_BUDGET_MS

  // Só o depositante ativo: desde a migration 027 o CNPJ de um depositante
  // inativo pode ser reusado, então pode haver mais de uma linha com ele.
  const { data: depositor, error: depErr } = await supabase
    .from('depositors')
    .select('id')
    .eq('cnpj', DEPOSITOR_CNPJ)
    .eq('active', true)
    .single()
  if (depErr || !depositor) {
    console.error(`[millenium] depositante CNPJ ${DEPOSITOR_CNPJ} não encontrado:`, depErr?.message)
    return json({ error: 'depositor_not_found' }, 500)
  }

  // Mesmos critérios de isMilleniumCandidate (aplicado de novo abaixo como
  // guarda). Menos tentativas primeiro: as recém-recebidas não ficam atrás
  // das que já aguardam o XML há horas.
  let query = supabase
    .from('returns')
    .select(
      'id, rv, status, access_key, received_at, item_count, mismatched_item_count, ' +
      'return_invoice_requested_at, return_invoice_fetch_attempts',
    )
    .eq('depositor_id', depositor.id)
    .not('access_key', 'is', null)
    .is('return_invoice_xml_url', null)
    .lt('return_invoice_fetch_attempts', MILLENIUM_MAX_ATTEMPTS)
    .gte('received_at', sinceIso)
    .gt('item_count', 0)
    .is('mismatched_item_count', null)
    .order('return_invoice_fetch_attempts', { ascending: true })
    .order('received_at', { ascending: true })
    .limit(BATCH_LIMIT)
  if (ONLY_RVS.length > 0) query = query.in('rv', ONLY_RVS)
  const { data: rows, error } = await query

  if (error) {
    console.error('[millenium] query error:', error.message)
    return json({ error: error.message }, 500)
  }

  const queue = ((rows ?? []) as unknown as PendingReturn[]).filter((r) =>
    isMilleniumCandidate(
      {
        rv:                  r.rv,
        depositorCnpj:       DEPOSITOR_CNPJ,
        depositorActive:     true,
        accessKey:           r.access_key,
        receivedAt:          r.received_at,
        itemCount:           r.item_count,
        mismatchedItemCount: r.mismatched_item_count,
        fetchAttempts:       r.return_invoice_fetch_attempts,
      },
      cfg,
    ),
  )
  if (queue.length === 0) {
    console.log('[millenium] fila vazia')
    return json({ fetched: 0, requested: 0, waiting: 0, held: 0, failed: 0 })
  }

  const stats = { fetched: 0, requested: 0, waiting: 0, held: 0, failed: 0 }
  let stopped: string | null = null
  let aborted = false

  rows: for (const r of queue) {
    if (!hasBudget()) {
      stopped = 'orçamento de tempo da run esgotado — o resto fica para a próxima'
      break
    }
    try {
      const get = await callRelay(relay, 'GET', MILLENIUM_PATHS.consultaXmlDev, r.access_key)
      const verdict = interpretConsulta(get.outcome, get.body, r.access_key)
      if (verdict.kind === 'abort') {
        stopped = verdict.reason
        aborted = true
        break
      }
      if (verdict.kind === 'erp_error') {
        console.warn(`${tag} ${r.rv}: consulta respondeu ${verdict.status}: ${snippet(get.raw)}`)
      }

      const step = planNextStep({
        verdict,
        requestedAt: r.return_invoice_requested_at,
        receivedAt:  r.received_at,
        now:         new Date(),
      })

      if (DRY_RUN) {
        console.log(`${tag} ${r.rv}: ${describeStep(step)}`)
        if (step.type === 'persist') stats.fetched++
        else if (step.type === 'request') stats.requested++
        else if (step.type === 'hold') stats.held++
        else stats.waiting++
        continue
      }

      switch (step.type) {
        case 'persist':
          await persistXml(r, step.xml, step.meta)
          stats.fetched++
          break
        case 'hold':
          stats.held++
          break
        case 'wait':
          await registerAttempt(r, step.reason)
          stats.waiting++
          break
        case 'request': {
          if (!hasBudget()) {
            stopped = 'orçamento de tempo da run esgotado antes da emissão'
            break rows
          }
          const result = await issueOnce(relay, r)
          if (result === 'requested') {
            stats.requested++
          } else if (result === 'taken') {
            await registerAttempt(r, 'a chave já teve a emissão disparada por outra devolução')
            stats.waiting++
          } else if (result === 'lost') {
            console.log(`${tag} ${r.rv}: outra execução travou esta devolução antes — nada a fazer`)
          } else {
            stopped = result.stop
            aborted = true
            break rows
          }
          break
        }
      }
    } catch (e) {
      console.error(`[millenium] ${r.rv}:`, e instanceof Error ? e.message : e)
      stats.failed++
    }
  }

  if (stopped) console.warn(`${tag} run interrompida: ${stopped}`)
  console.log(
    `${tag} fetched=${stats.fetched} requested=${stats.requested} waiting=${stats.waiting} ` +
    `held=${stats.held} failed=${stats.failed}`,
  )
  return json({ ...stats, ...(DRY_RUN ? { dryRun: true } : {}), ...(stopped ? { stopped } : {}) }, aborted ? 503 : 200)
})

function describeStep(step: ReturnType<typeof planNextStep>): string {
  switch (step.type) {
    case 'persist': return `GRAVARIA o XML (NF ${step.meta.nnf ?? '?'}, chave ${step.meta.invoiceKey ?? '?'})`
    case 'request': return 'EMITIRIA a NF de devolução (POST DEVOLUCAOINTEGRAL)'
    case 'hold':    return `seguraria (${step.reason})`
    case 'wait':    return `contaria uma tentativa (${step.reason})`
  }
}

async function callRelay(
  cfg: MilleniumRelayConfig,
  method: 'GET' | 'POST',
  path: string,
  idnfe: string,
): Promise<RelayCall> {
  const req = buildRelayRequest(cfg, { method, path, idnfe })
  let res: Response
  try {
    res = await fetch(req.url, {
      method:  req.method,
      headers: req.headers,
      body:    req.body,
      signal:  AbortSignal.timeout(FETCH_TIMEOUT_MS),
    })
  } catch (e) {
    // Timeout ou falha de rede: não dá para saber se o relay repassou
    return { outcome: { kind: 'unknown', reason: `falha ao chamar o relay: ${errMsg(e)}` }, body: null, raw: '' }
  }
  let raw: string
  try {
    raw = await res.text()
  } catch (e) {
    // Resposta cortada no meio: um corpo vazio seria lido como "sem NF" e
    // levaria a uma emissão — trata como incerto.
    return { outcome: { kind: 'unknown', reason: `resposta interrompida: ${errMsg(e)}` }, body: null, raw: '' }
  }
  let body: unknown = raw
  try {
    body = JSON.parse(raw)
  } catch {
    // corpo já é texto/XML cru
  }
  return { outcome: classifyRelayResponse(res.status, res.headers.get(RELAY_ERROR_HEADER)), body, raw }
}

/**
 * Trava a devolução e dispara a emissão. Retorna:
 *   'requested' — o ERP recebeu o POST;
 *   'taken'     — outra devolução com a mesma chave já disparou a emissão;
 *   'lost'      — outra execução travou esta devolução antes;
 *   { stop }    — relay/ERP com problema: encerrar a run.
 */
async function issueOnce(
  cfg: MilleniumRelayConfig,
  r: PendingReturn,
): Promise<'requested' | 'taken' | 'lost' | { stop: string }> {
  // 1. TRAVA antes do POST — condicional, então duas execuções simultâneas
  //    não passam juntas; o índice único em requested_key barra a mesma chave
  //    em outra devolução (23505).
  const { data: claimed, error: claimErr } = await supabase
    .from('returns')
    .update({
      return_invoice_requested_at:  new Date().toISOString(),
      return_invoice_requested_key: r.access_key,
    })
    .eq('id', r.id)
    .is('return_invoice_requested_at', null)
    .select('id')
  if (claimErr) {
    if (claimErr.code === '23505') return 'taken'
    throw new Error(`trava da emissão: ${claimErr.message}`)
  }
  if (!claimed || claimed.length === 0) return 'lost'

  // 2. POST
  const post = await callRelay(cfg, 'POST', MILLENIUM_PATHS.devolucaoIntegral, r.access_key)
  const verdict = interpretIssuance(post.outcome)

  if (verdict.kind === 'not_delivered') {
    await releaseClaim(r)
    return { stop: `emissão de ${r.rv} não chegou ao ERP (${verdict.reason}) — trava liberada, tenta na próxima run` }
  }
  if (verdict.kind === 'unknown') {
    console.error(
      `[millenium] ${r.rv}: a emissão PODE ter chegado ao ERP (${verdict.reason}) — ` +
      'trava mantida (nunca repetir); o XML segue sendo consultado nas próximas runs',
    )
    return { stop: verdict.reason }
  }
  console.log(`[millenium] ${r.rv}: emissão disparada — ERP respondeu ${verdict.status}: ${snippet(post.raw)}`)
  return 'requested'
}

async function releaseClaim(r: PendingReturn): Promise<void> {
  const { error } = await supabase
    .from('returns')
    .update({ return_invoice_requested_at: null, return_invoice_requested_key: null })
    .eq('id', r.id)
  if (error) {
    // A trava fica: sem emissão automática para esta devolução (anexo manual)
    console.error(`[millenium] ${r.rv}: não consegui liberar a trava (${error.message}) — fica sem emissão automática`)
  }
}

async function registerAttempt(r: PendingReturn, reason: string): Promise<void> {
  const attempts = r.return_invoice_fetch_attempts + 1
  const { error } = await supabase
    .from('returns')
    .update({ return_invoice_fetch_attempts: attempts })
    .eq('id', r.id)
  if (error) throw new Error(`tentativas: ${error.message}`)

  if (attempts >= MILLENIUM_MAX_ATTEMPTS) {
    const where = r.status === 'awaiting_decision'
      ? 'o cliente terá de anexar o XML na decisão'
      : 'JÁ DECIDIDA sem NF de devolução — tratar manualmente'
    console.warn(`[millenium] ${r.rv}: ${attempts} tentativas esgotadas (${reason}) — sai da automação; ${where}`)
  } else if (reason !== 'emissão já disparada, aguardando o XML') {
    console.warn(`[millenium] ${r.rv}: sem XML nesta run (${reason})`)
  }
}

async function persistXml(r: PendingReturn, xml: string, meta: InvoiceMeta): Promise<void> {
  const path = milleniumInvoicePath(r.id)
  const { error: upErr } = await supabase.storage
    .from('invoice-xmls')
    .upload(path, new Blob([xml], { type: 'text/xml' }), { contentType: 'text/xml', upsert: true })
  if (upErr) throw new Error(`storage: ${upErr.message}`)

  const update: Record<string, unknown> = { return_invoice_xml_url: path }
  // Chave da NF de devolução para os relatórios (sem esperar o backfill)
  if (meta.invoiceKey) update.return_invoice_key = meta.invoiceKey

  // Condicional: se o cliente anexou um XML entre a consulta e agora, o dele vale
  const { data: updated, error: updErr } = await supabase
    .from('returns')
    .update(update)
    .eq('id', r.id)
    .is('return_invoice_xml_url', null)
    .select('id')
  if (updErr) throw new Error(`update: ${updErr.message}`)
  if (!updated || updated.length === 0) {
    await supabase.storage.from('invoice-xmls').remove([path])
    console.log(`[millenium] ${r.rv}: o cliente anexou um XML nesse meio-tempo — o automático foi descartado`)
    return
  }
  console.log(`[millenium] ${r.rv}: XML salvo (NF ${meta.nnf ?? '?'})`)
}

function snippet(raw: string): string {
  const s = raw.replace(/\s+/g, ' ').trim()
  return s.length > 300 ? `${s.slice(0, 300)}…` : s || '(corpo vazio)'
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}
