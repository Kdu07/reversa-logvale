// =====================================================================
// millenium-return-invoice — NF de devolução automática (Forever)
//
// Roda a cada 10 min via pg_cron (docs/JOBS.md). A fila é a view
// returns_millenium (migration 030): devoluções da Forever recebidas a partir
// da virada, com chave de acesso, sem NF de devolução, em `carencia` ou
// `buscando`. Para cada uma: consulta o XML no ERP via relay de IP fixo
// (também durante a carência — no ERP da Forever a NF costuma existir antes de
// a caixa chegar); se o ERP confirma que não há NF e a carência venceu,
// dispara a emissão — NO MÁXIMO UMA VEZ por chave — e volta a consultar nas
// próximas runs (polling entre runs, sem sleeps). Esgotadas as tentativas
// (millenium_settings.max_attempts), a devolução vai para "Falha ao buscar
// NF" e o operador decide. Ver docs/MILLENIUM.md e docs/PLANO-FLUXO-FOREVER.md.
//
// Configuração: tabela millenium_settings (ativa, depositante, virada,
// carência, teto, piloto). Secrets só para o relay e o ensaio.
//
// A emissão tem efeito fiscal. Por isso a ordem é TRAVAR → POST → (só se
// for certo que o POST não chegou) DESTRAVAR. A trava é a RPC
// millenium_claim_issue, que confere de novo, no instante do update, que a
// devolução ainda deve ser emitida (chave, carência, estágio). Qualquer falha
// no meio deixa a devolução sem emissão automática, nunca com duas NFs.
// As decisões ficam nos helpers puros de ../_shared/millenium.ts (testados).
//
// Cada execução grava uma linha em millenium_runs (início, fim, status,
// motivo de parada, contagens) — é o que o app usa para avisar "integração
// parada", já que relay/ERP fora não consomem tentativas, de propósito.
// =====================================================================
import { createClient } from 'npm:@supabase/supabase-js@2'
import {
  GRACE_REASON,
  MILLENIUM_PATHS,
  RELAY_ERROR_HEADER,
  WAITING_XML_REASON,
  buildRelayRequest,
  classifyRelayResponse,
  erpErrorMessage,
  interpretConsulta,
  interpretIssuance,
  isServiceRoleRequest,
  issuanceFollowUp,
  milleniumInvoicePath,
  planNextStep,
  shortReason,
  type InvoiceMeta,
  type MilleniumRelayConfig,
  type NextStep,
  type RelayOutcome,
} from '../_shared/millenium.ts'

const SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? ''
// Chave que o cron manda (service_role JWT do Vault), quando difere da injetada
const CRON_KEY = Deno.env.get('MILLENIUM_CRON_KEY') ?? ''
const supabase = createClient(Deno.env.get('SUPABASE_URL')!, SERVICE_ROLE_KEY)

const RELAY_URL   = Deno.env.get('MILLENIUM_RELAY_URL') ?? ''
const RELAY_TOKEN = Deno.env.get('MILLENIUM_RELAY_TOKEN') ?? ''
const BASIC_AUTH  = Deno.env.get('MILLENIUM_BASIC_AUTH') ?? ''
// Ensaio: consulta o ERP de verdade (GET, só leitura), mas não emite, não grava
// nas devoluções nem no storage — só loga o que faria. Roda mesmo com a
// integração desligada (millenium_settings.active = false), desde que o
// depositante e a virada estejam configurados. Ver docs/MILLENIUM.md.
const DRY_RUN     = ['1', 'true', 'sim'].includes((Deno.env.get('MILLENIUM_DRY_RUN') ?? '').toLowerCase())

const BATCH_LIMIT      = 200
// O relay desiste da consulta em ~40 s (10 s para conectar + 30 s de
// resposta) e da emissão em ~100 s (10 + 90: o DEVOLUCAOINTEGRAL espera a
// Sefaz e passou dos 30 s em produção). O fetch espera um pouco mais, para o
// relay sempre responder primeiro — um 504 dele é "pode ter chegado".
const FETCH_TIMEOUT_MS = 45_000
const ISSUE_FETCH_TIMEOUT_MS = 105_000
// Nenhuma consulta nova começa depois de RUN_BUDGET_MS, e nenhuma emissão
// depois de ISSUE_BUDGET_MS: a pior run (25 s + uma emissão no limite,
// ~130 s) fica abaixo do limite de 150 s da Edge Function e do timeout do
// cron (150 s, docs/JOBS.md).
const RUN_BUDGET_MS    = 60_000
const ISSUE_BUDGET_MS  = 25_000
// Histórico de runs mantido para o aviso de "integração parada".
const RUNS_RETENTION_DAYS = 7

interface Settings {
  active:       boolean
  depositor_id: string | null
  since:        string | null
}

/** Linha da view returns_millenium (só as colunas usadas aqui). */
interface PendingReturn {
  id:                            string
  rv:                            string
  status:                        string
  access_key:                    string
  return_invoice_requested_at:   string | null
  return_invoice_fetch_attempts: number
  return_invoice_last_error:     string | null
  emission_at:                   string
  millenium_max_attempts:        number
}

interface Stats {
  fetched:   number
  requested: number
  waiting:   number
  held:      number
  failed:    number
}

interface RunResult {
  status:   number
  body:     Record<string, unknown>
  stopped?: string
  stats?:   Stats
}

interface RelayCall {
  outcome: RelayOutcome
  body:    unknown
  raw:     string
}

Deno.serve(async (req) => {
  // Só o cron (service_role): verify_jwt aceita também a anon key, que é pública
  if (!isServiceRoleRequest(req.headers.get('Authorization'), SERVICE_ROLE_KEY, CRON_KEY)) {
    return json({ error: 'unauthorized' }, 401)
  }

  const { data: settings, error: setErr } = await supabase
    .from('millenium_settings')
    .select('active, depositor_id, since')
    .eq('id', true)
    .maybeSingle<Settings>()
  if (setErr || !settings) {
    console.error('[millenium] não consegui ler millenium_settings:', setErr?.message ?? 'linha ausente')
    return json({ error: 'settings_unavailable' }, 500)
  }
  if (!settings.depositor_id || !settings.since) {
    console.log('[millenium] disabled — depositante/virada não configurados em millenium_settings')
    return json({ disabled: true })
  }
  if (!settings.active && !DRY_RUN) {
    console.log('[millenium] disabled — millenium_settings.active = false')
    return json({ disabled: true })
  }

  const runId = await startRun()
  let result: RunResult
  try {
    result = await processQueue()
  } catch (e) {
    console.error('[millenium] erro interno:', errMsg(e))
    result = { status: 500, body: { error: errMsg(e) }, stopped: shortReason(`erro interno: ${errMsg(e)}`) }
  }
  await finishRun(runId, result)
  return json(result.body, result.status)
})

async function processQueue(): Promise<RunResult> {
  const tag = DRY_RUN ? '[millenium][ensaio]' : '[millenium]'
  if (!RELAY_URL || !RELAY_TOKEN || !BASIC_AUTH) {
    const stopped = 'faltam os secrets MILLENIUM_RELAY_URL / MILLENIUM_RELAY_TOKEN / MILLENIUM_BASIC_AUTH'
    console.error(`${tag} ${stopped}`)
    return { status: 500, body: { error: 'missing_secrets' }, stopped }
  }
  const relay: MilleniumRelayConfig = { relayUrl: RELAY_URL, relayToken: RELAY_TOKEN, basicAuth: BASIC_AUTH }
  if (DRY_RUN) console.log(`${tag} modo ensaio: nada será emitido nem gravado nas devoluções`)

  const started = Date.now()
  const hasBudget = () => Date.now() - started < RUN_BUDGET_MS
  const hasIssueBudget = () => Date.now() - started < ISSUE_BUDGET_MS

  // A regra de quem entra na fila mora na view (migration 030) — a mesma que
  // o app usa para mostrar os estágios. Menos tentativas primeiro: as
  // recém-recebidas não ficam atrás das que aguardam o XML há horas.
  const { data: rows, error } = await supabase
    .from('returns_millenium')
    .select(
      'id, rv, status, access_key, return_invoice_requested_at, return_invoice_fetch_attempts, ' +
      'return_invoice_last_error, emission_at, millenium_max_attempts',
    )
    .in('nf_stage', ['carencia', 'buscando'])
    .order('return_invoice_fetch_attempts', { ascending: true })
    .order('received_at', { ascending: true })
    .limit(BATCH_LIMIT)
  if (error) throw new Error(`fila: ${error.message}`)

  const queue = (rows ?? []) as unknown as PendingReturn[]
  const stats: Stats = { fetched: 0, requested: 0, waiting: 0, held: 0, failed: 0 }
  if (queue.length === 0) {
    console.log(`${tag} fila vazia`)
    return { status: 200, body: { ...stats, ...(DRY_RUN ? { dryRun: true } : {}) }, stats }
  }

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
        emissionAt:  r.emission_at,
        now:         new Date(),
      })

      if (DRY_RUN) {
        console.log(`${tag} ${r.rv}: ${describeStep(step)}`)
        countStep(stats, step)
        continue
      }

      switch (step.type) {
        case 'persist':
          await persistXml(r, step.xml, step.meta)
          stats.fetched++
          break
        case 'hold':
          await touchChecked(r)
          stats.held++
          break
        case 'wait':
          await registerAttempt(r, step.reason)
          stats.waiting++
          break
        case 'request': {
          if (!hasIssueBudget()) {
            stopped = 'orçamento de tempo da run esgotado antes da emissão'
            break rows
          }
          const outcome = await issueOnce(relay, r)
          if (outcome === 'requested' || outcome === 'already_issued') {
            stats.requested++
            // 400 = a NF de devolução já existe (o SAC a pediu nesse meio-tempo):
            // consulta de novo agora, sem esperar a próxima run
            if (outcome === 'already_issued' && hasBudget()) {
              const again = await callRelay(relay, 'GET', MILLENIUM_PATHS.consultaXmlDev, r.access_key)
              const verdict2 = interpretConsulta(again.outcome, again.body, r.access_key)
              if (verdict2.kind === 'abort') {
                stopped = verdict2.reason
                aborted = true
                break rows
              }
              if (verdict2.kind === 'found') {
                await persistXml(r, verdict2.xml, verdict2.meta)
                stats.fetched++
              }
            }
          } else if (outcome === 'taken') {
            await registerAttempt(r, 'a chave já teve a emissão pedida por outra devolução')
            stats.waiting++
          } else if (outcome === 'skipped') {
            // Editada durante a run (chave, carência reiniciada…) ou travada
            // por outra execução: nada a fazer agora, a próxima run reavalia.
            console.log(`${tag} ${r.rv}: não é mais para emitir agora — nada feito`)
            stats.held++
          } else {
            stopped = outcome.stop
            aborted = true
            break rows
          }
          break
        }
      }
    } catch (e) {
      console.error(`${tag} ${r.rv}:`, errMsg(e))
      stats.failed++
    }
  }

  if (stopped) console.warn(`${tag} run interrompida: ${stopped}`)
  console.log(
    `${tag} fetched=${stats.fetched} requested=${stats.requested} waiting=${stats.waiting} ` +
    `held=${stats.held} failed=${stats.failed}`,
  )
  return {
    status: aborted ? 503 : 200,
    body: { ...stats, ...(DRY_RUN ? { dryRun: true } : {}), ...(stopped ? { stopped } : {}) },
    stopped: stopped ?? undefined,
    stats,
  }
}

function countStep(stats: Stats, step: NextStep) {
  if (step.type === 'persist') stats.fetched++
  else if (step.type === 'request') stats.requested++
  else if (step.type === 'hold') stats.held++
  else stats.waiting++
}

function describeStep(step: NextStep): string {
  switch (step.type) {
    case 'persist': return `GRAVARIA o XML (NF ${step.meta.nnf ?? '?'}, chave ${step.meta.invoiceKey ?? '?'})`
    case 'request': return 'EMITIRIA a NF de devolução (POST DEVOLUCAOINTEGRAL)'
    case 'hold':    return `seguraria (${step.reason})`
    case 'wait':    return `contaria uma tentativa (${step.reason})`
  }
}

// ─── Runs ────────────────────────────────────────────────────────────────

async function startRun(): Promise<number | null> {
  const cutoff = new Date(Date.now() - RUNS_RETENTION_DAYS * 86_400_000).toISOString()
  await supabase.from('millenium_runs').delete().lt('started_at', cutoff)
  const { data, error } = await supabase
    .from('millenium_runs')
    .insert({ dry_run: DRY_RUN })
    .select('id')
    .single()
  if (error) {
    // Sem o registro a run segue: só o aviso de "integração parada" perde esta linha
    console.error('[millenium] não consegui registrar a run:', error.message)
    return null
  }
  return data.id as number
}

async function finishRun(runId: number | null, result: RunResult): Promise<void> {
  if (runId === null) return
  const { error } = await supabase
    .from('millenium_runs')
    .update({
      finished_at: new Date().toISOString(),
      http_status: result.status,
      stopped:     result.stopped ? shortReason(result.stopped, 300) : null,
      stats:       result.stats ?? {},
    })
    .eq('id', runId)
  if (error) console.error('[millenium] não consegui fechar a run:', error.message)
}

// ─── Relay ───────────────────────────────────────────────────────────────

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
      signal:  AbortSignal.timeout(method === 'POST' ? ISSUE_FETCH_TIMEOUT_MS : FETCH_TIMEOUT_MS),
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

// ─── Emissão ─────────────────────────────────────────────────────────────

/**
 * Trava a devolução e dispara a emissão. Retorna:
 *   'requested' — o ERP recebeu o POST;
 *   'already_issued' — o ERP respondeu 400: a NF de devolução já existe (a
 *                 trava fica e o XML é consultado);
 *   'taken'     — outra devolução com a mesma chave já pediu a emissão;
 *   'skipped'   — a trava recusou: a devolução mudou durante a run (chave,
 *                 carência reiniciada, saiu da fila) ou outra execução travou;
 *   { stop }    — relay/ERP com problema: encerrar a run.
 */
async function issueOnce(
  cfg: MilleniumRelayConfig,
  r: PendingReturn,
): Promise<'requested' | 'already_issued' | 'taken' | 'skipped' | { stop: string }> {
  // 1. TRAVA antes do POST, conferida no banco contra a regra da view
  const { data: claimed, error: claimErr } = await supabase.rpc('millenium_claim_issue', {
    p_return_id:  r.id,
    p_access_key: r.access_key,
  })
  if (claimErr) {
    if (claimErr.code === '23505') return 'taken'
    throw new Error(`trava da emissão: ${claimErr.message}`)
  }
  if (claimed !== true) return 'skipped'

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
    await markChecked(r, 'o pedido de emissão pode ter chegado ao ERP sem resposta; aguardando o XML')
    return { stop: verdict.reason }
  }
  console.log(`[millenium] ${r.rv}: emissão pedida — ERP respondeu ${verdict.status}: ${snippet(post.raw)}`)
  // Motivo (as esperas seguintes o preservam): nada no 2xx; no 400 e nos
  // demais, a mensagem de erro do ERP (para o operador ver na aba Forever)
  const followUp = issuanceFollowUp(verdict.status, erpErrorMessage(post.body))
  await markChecked(r, followUp.reason)
  return followUp.consultNow ? 'already_issued' : 'requested'
}

async function releaseClaim(r: PendingReturn): Promise<void> {
  const { error } = await supabase
    .from('returns')
    .update({ return_invoice_requested_at: null, return_invoice_requested_key: null })
    .eq('id', r.id)
  if (error) {
    // A trava fica: sem emissão automática para esta devolução (vai a falha)
    console.error(`[millenium] ${r.rv}: não consegui liberar a trava (${error.message}) — fica sem emissão automática`)
  }
}

// ─── Gravações nas devoluções ────────────────────────────────────────────

/** Consulta feita, sem tentativa contada (carência). */
async function touchChecked(r: PendingReturn): Promise<void> {
  const { error } = await supabase
    .from('returns')
    .update({ return_invoice_last_checked_at: new Date().toISOString() })
    .eq('id', r.id)
    .eq('access_key', r.access_key)
  if (error) throw new Error(`última consulta: ${error.message}`)
}

/** Consulta feita + motivo (null = sem problema). */
async function markChecked(r: PendingReturn, lastError: string | null): Promise<void> {
  const { error } = await supabase
    .from('returns')
    .update({
      return_invoice_last_checked_at: new Date().toISOString(),
      return_invoice_last_error:      lastError ? shortReason(lastError) : null,
    })
    .eq('id', r.id)
    .eq('access_key', r.access_key)
  if (error) console.error(`[millenium] ${r.rv}: não consegui gravar a última consulta (${error.message})`)
}

async function registerAttempt(r: PendingReturn, reason: string): Promise<void> {
  const attempts = r.return_invoice_fetch_attempts + 1
  // "Aguardando o XML" não é erro: se já havia um motivo real (ex.: o ERP
  // respondeu 500 ao pedido de emissão), ele é o que o operador precisa ver.
  const lastError = reason === WAITING_XML_REASON && r.return_invoice_last_error
    ? r.return_invoice_last_error
    : shortReason(reason)
  // Só com a chave que foi consultada: se ela mudou durante a run, o trigger
  // da 028 já zerou as tentativas e o motivo — não sobrescrever com os da
  // chave antiga.
  const { data: updated, error } = await supabase
    .from('returns')
    .update({
      return_invoice_fetch_attempts:  attempts,
      return_invoice_last_checked_at: new Date().toISOString(),
      return_invoice_last_error:      lastError,
    })
    .eq('id', r.id)
    .eq('access_key', r.access_key)
    .select('id')
  if (error) throw new Error(`tentativas: ${error.message}`)
  if (!updated || updated.length === 0) {
    console.log(`[millenium] ${r.rv}: a chave mudou durante a run — tentativa não contada`)
    return
  }

  if (attempts >= r.millenium_max_attempts) {
    const where = r.status === 'awaiting_decision'
      ? 'vai para "Falha ao buscar NF" — o operador decide (anexo manual ou Tentar de novo)'
      : 'JÁ DECIDIDA sem NF de devolução — tratar manualmente'
    console.warn(`[millenium] ${r.rv}: ${attempts} tentativas esgotadas (${lastError}) — ${where}`)
  } else if (reason !== WAITING_XML_REASON && reason !== GRACE_REASON) {
    console.warn(`[millenium] ${r.rv}: sem XML nesta run (${reason})`)
  }
}

async function persistXml(r: PendingReturn, xml: string, meta: InvoiceMeta): Promise<void> {
  const path = milleniumInvoicePath(r.id)
  const { error: upErr } = await supabase.storage
    .from('invoice-xmls')
    .upload(path, new Blob([xml], { type: 'text/xml' }), { contentType: 'text/xml', upsert: true })
  if (upErr) throw new Error(`storage: ${upErr.message}`)

  const update: Record<string, unknown> = {
    return_invoice_xml_url:         path,
    return_invoice_last_checked_at: new Date().toISOString(),
    return_invoice_last_error:      null,
  }
  // Chave da NF de devolução para os relatórios (sem esperar o backfill)
  if (meta.invoiceKey) update.return_invoice_key = meta.invoiceKey

  // Condicional: se alguém anexou um XML entre a consulta e agora, o dele
  // vale; e se a chave foi corrigida, este XML é da chave ANTIGA — não serve.
  const { data: updated, error: updErr } = await supabase
    .from('returns')
    .update(update)
    .eq('id', r.id)
    .eq('access_key', r.access_key)
    .is('return_invoice_xml_url', null)
    .select('id')
  if (updErr) throw new Error(`update: ${updErr.message}`)
  if (!updated || updated.length === 0) {
    // Só apaga o arquivo se ele não for o vinculado: numa execução simultânea
    // a outra run pode ter acabado de gravar ESTE mesmo caminho na devolução.
    const { data: current } = await supabase
      .from('returns')
      .select('return_invoice_xml_url')
      .eq('id', r.id)
      .maybeSingle()
    if (current && current.return_invoice_xml_url !== path) {
      await supabase.storage.from('invoice-xmls').remove([path])
    }
    console.log(
      `[millenium] ${r.rv}: um XML foi anexado ou a chave mudou nesse meio-tempo — o automático foi descartado`,
    )
    return
  }
  console.log(`[millenium] ${r.rv}: XML salvo (NF ${meta.nnf ?? '?'})`)
}

// ─── Utilitários ─────────────────────────────────────────────────────────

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
