// =====================================================================
// millenium-return-invoice — NF de devolução automática (Forever Liss)
//
// Roda a cada 10 min via pg_cron (docs/JOBS.md). Para cada devolução do
// depositante Millenium recebida com chave de acesso e ainda sem NF de
// devolução: consulta o XML no ERP via relay de IP fixo; se ainda não
// existe, dispara a emissão UMA única vez (return_invoice_requested_at)
// e volta a consultar nas próximas runs — o polling é entre runs, sem
// sleeps. Best-effort: esgotadas as tentativas, a devolução volta ao
// fluxo de anexo manual. Ver docs/MILLENIUM.md.
// =====================================================================
import { createClient } from 'npm:@supabase/supabase-js@2'
import {
  MILLENIUM_PATHS,
  buildRelayRequest,
  extractXmlFromResponse,
  extractInvoiceMeta,
  type MilleniumRelayConfig,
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
const SINCE          = Deno.env.get('MILLENIUM_SINCE') ?? ''

const MAX_ATTEMPTS = 18 // ~3h de janela com o cron de 10 min; depois fica para o anexo manual
const BATCH_SIZE   = 10 // mantém cada run bem abaixo do wall-clock limit da function

interface PendingReturn {
  id:                             string
  rv:                             string
  access_key:                     string
  return_invoice_requested_at:    string | null
  return_invoice_fetch_attempts:  number
}

Deno.serve(async (_req) => {
  if (!RELAY_URL || !RELAY_TOKEN || !BASIC_AUTH || !DEPOSITOR_CNPJ || !SINCE) {
    console.log('[millenium] disabled — faltam secrets MILLENIUM_* (ver docs/MILLENIUM.md)')
    return json({ disabled: true })
  }
  const cfg: MilleniumRelayConfig = { relayUrl: RELAY_URL, relayToken: RELAY_TOKEN, basicAuth: BASIC_AUTH }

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

  const { data: rows, error } = await supabase
    .from('returns')
    .select('id, rv, access_key, return_invoice_requested_at, return_invoice_fetch_attempts')
    .eq('depositor_id', depositor.id)
    .not('access_key', 'is', null)
    .is('return_invoice_xml_url', null)
    .lt('return_invoice_fetch_attempts', MAX_ATTEMPTS)
    .gte('received_at', SINCE)
    .order('received_at', { ascending: true })
    .limit(BATCH_SIZE)

  if (error) {
    console.error('[millenium] query error:', error.message)
    return json({ error: error.message }, 500)
  }
  if (!rows || rows.length === 0) {
    console.log('[millenium] fila vazia')
    return json({ fetched: 0, requested: 0, waiting: 0, failed: 0 })
  }

  let fetched = 0
  let requested = 0
  let waiting = 0
  let failed = 0

  for (const r of rows as PendingReturn[]) {
    try {
      const xml = await fetchReturnInvoiceXml(cfg, r.access_key)

      if (xml) {
        await persistXml(r, xml)
        fetched++
        continue
      }

      if (!r.return_invoice_requested_at) {
        // Emite a NF de devolução na Sefaz. requestIssuance lança quando o
        // relay não alcançou o ERP — nesse caso NÃO marcamos requested_at e a
        // próxima run tenta de novo. Marcado, o POST nunca se repete.
        await requestIssuance(cfg, r.access_key)
        await supabase
          .from('returns')
          .update({ return_invoice_requested_at: new Date().toISOString() })
          .eq('id', r.id)
        console.log(`[millenium] ${r.rv}: emissão disparada, XML na próxima run`)
        requested++
      } else {
        const attempts = r.return_invoice_fetch_attempts + 1
        await supabase
          .from('returns')
          .update({ return_invoice_fetch_attempts: attempts })
          .eq('id', r.id)
        if (attempts >= MAX_ATTEMPTS) {
          console.warn(`[millenium] ${r.rv}: ${attempts} tentativas esgotadas — fica para anexo manual`)
        }
        waiting++
      }
    } catch (e) {
      console.error(`[millenium] ${r.rv}:`, e instanceof Error ? e.message : e)
      failed++
    }
  }

  console.log(`[millenium] fetched=${fetched} requested=${requested} waiting=${waiting} failed=${failed}`)
  return json({ fetched, requested, waiting, failed })
})

async function callRelay(
  cfg: MilleniumRelayConfig,
  method: 'GET' | 'POST',
  path: string,
  idnfe: string,
): Promise<Response> {
  const req = buildRelayRequest(cfg, { method, path, idnfe })
  const res = await fetch(req.url, { method: req.method, headers: req.headers, body: req.body })
  if (res.status === 401 || res.status === 403) {
    throw new Error(`relay recusou o token (${res.status}) — conferir MILLENIUM_RELAY_TOKEN`)
  }
  return res
}

async function fetchReturnInvoiceXml(cfg: MilleniumRelayConfig, accessKey: string): Promise<string | null> {
  const res = await callRelay(cfg, 'GET', MILLENIUM_PATHS.consultaXmlDev, accessKey)
  const raw = await res.text()
  if (!res.ok) return null // upstream fora/erro do ERP: trata como "ainda sem XML"
  let body: unknown = raw
  try {
    body = JSON.parse(raw)
  } catch {
    // corpo já é texto/XML cru
  }
  return extractXmlFromResponse(body)
}

async function requestIssuance(cfg: MilleniumRelayConfig, accessKey: string): Promise<void> {
  const res = await callRelay(cfg, 'POST', MILLENIUM_PATHS.devolucaoIntegral, accessKey)
  // 502/504 do relay = o POST não chegou ao ERP (IP ainda não liberado, ERP
  // fora do ar) — lança para não marcar requested_at. Qualquer outro status
  // significa que o ERP recebeu o chamado; o robô original ignora a resposta.
  if (res.status === 502 || res.status === 504) {
    throw new Error(`ERP inacessível via relay (${res.status}) — emissão não disparada`)
  }
}

async function persistXml(r: PendingReturn, xml: string): Promise<void> {
  const path = `millenium/${r.access_key}.xml`
  const { error: upErr } = await supabase.storage
    .from('invoice-xmls')
    .upload(path, new Blob([xml], { type: 'text/xml' }), { contentType: 'text/xml', upsert: true })
  if (upErr) throw new Error(`storage: ${upErr.message}`)

  const { error: updErr } = await supabase
    .from('returns')
    .update({ return_invoice_xml_url: path })
    .eq('id', r.id)
  if (updErr) throw new Error(`update: ${updErr.message}`)

  const meta = extractInvoiceMeta(xml)
  console.log(`[millenium] ${r.rv}: XML salvo (NF ${meta.nnf ?? '?'})`)
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}
