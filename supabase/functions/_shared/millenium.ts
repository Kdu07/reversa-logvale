// =====================================================================
// Integração Millenium (ERP Forever Liss) — helpers puros.
//
// TS puro, sem APIs Deno/Node nem imports: usado pela Edge Function
// millenium-return-invoice, pelo app (elegibilidade no modal de decisão —
// app/(client)/cliente/actions.ts) e pelos testes Vitest
// (__tests__/lib/millenium.test.ts). Toda a regra que decide se a NF de
// devolução é EMITIDA (efeito fiscal) mora aqui, para ser testada.
//
// A chamada ao ERP nunca é direta — passa pelo relay de IP fixo
// (infra/millenium-relay/), porque a TI da Forever Liss só aceita consultas
// de IP allowlistado. Ver docs/MILLENIUM.md.
// =====================================================================

/** Endpoints do ERP Millenium (repassados ao relay via X-Target-Path). */
export const MILLENIUM_PATHS = {
  /** GET (com body {IDNFE}) — retorna o XML da NF de devolução, se já gerada. */
  consultaXmlDev: '/api/MILLENIUM!TRQ_FACIL.MOVIMENTACAO.CONSULTAXMLDEV',
  /** POST {IDNFE} — manda o ERP EMITIR a NF de devolução integral na Sefaz. */
  devolucaoIntegral: '/api/MILLENIUM!TRQ_FACIL.CHAMADOS.DEVOLUCAOINTEGRAL',
} as const

/** Runs sem XML (~3h com o cron de 10 min) antes de a devolução sair da automação. */
export const MILLENIUM_MAX_ATTEMPTS = 18

/**
 * Carência entre o recebimento e a emissão: dá tempo de o operador corrigir
 * chave/depositante/estado (EditReturnDialog) antes de algo irreversível.
 */
export const MILLENIUM_ISSUE_GRACE_MINUTES = 30

/** Pasta do bucket `invoice-xmls` com os XMLs baixados do ERP. */
export const MILLENIUM_STORAGE_PREFIX = 'millenium/'

/**
 * Caminho do XML de uma devolução. Usa o id (UUID) e não a chave de acesso:
 * o bucket é legível por qualquer usuário autenticado e o XML traz nome, CPF e
 * endereço do consumidor — o caminho não pode ser adivinhável.
 */
export function milleniumInvoicePath(returnId: string): string {
  return `${MILLENIUM_STORAGE_PREFIX}${returnId}.xml`
}

/** XML de devolução gravado pela integração (e não anexado pelo cliente)? */
export function isMilleniumInvoicePath(path: string | null | undefined): boolean {
  return typeof path === 'string' && path.startsWith(MILLENIUM_STORAGE_PREFIX)
}

/**
 * MILLENIUM_SINCE → instante ISO (UTC). Uma data pura (AAAA-MM-DD) vale a
 * partir de 00:00 de São Paulo, como os demais períodos do app. Inválida ou
 * vazia → null (a integração fica desligada).
 */
export function parseMilleniumSince(value: string | null | undefined): string | null {
  const v = (value ?? '').trim()
  if (!v) return null
  const iso = /^\d{4}-\d{2}-\d{2}$/.test(v) ? `${v}T00:00:00-03:00` : v
  const t = Date.parse(iso)
  return Number.isNaN(t) ? null : new Date(t).toISOString()
}

// ─── Elegibilidade ────────────────────────────────────────────────────────

export interface MilleniumConfig {
  /** CNPJ principal (14 dígitos) do depositante Forever Liss. */
  depositorCnpj: string
  /** Data de corte já normalizada por parseMilleniumSince. */
  sinceIso: string
  /**
   * Piloto: só estas RVs (MILLENIUM_ONLY_RVS, já normalizadas por
   * parseRvList). Vazio/ausente = todas as elegíveis.
   */
  onlyRvs?: string[]
}

/** "RV1, rv2 ,,RV3" → ["RV1","RV2","RV3"] (maiúsculas, sem vazios). */
export function parseRvList(value: string | null | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map((v) => v.trim().toUpperCase())
    .filter(Boolean)
}

export interface MilleniumCandidateInput {
  rv?:                 string | null
  depositorCnpj:       string | null | undefined
  depositorActive:     boolean | null | undefined
  accessKey:           string | null | undefined
  receivedAt:          string
  itemCount:           number | null | undefined
  mismatchedItemCount: number | null | undefined
  fetchAttempts:       number | null | undefined
}

/**
 * A devolução está (ou ainda vai estar) na fila da emissão automática?
 *
 * É a MESMA regra da query da Edge Function — o app usa para decidir se o
 * modal pode dispensar o anexo do XML. Se as duas divergissem, o modal
 * prometeria uma NF que o worker nunca vai gerar.
 */
export function isMilleniumCandidate(input: MilleniumCandidateInput, cfg: MilleniumConfig): boolean {
  if (!cfg.depositorCnpj || !cfg.sinceIso) return false
  if (input.depositorActive !== true) return false
  if ((input.depositorCnpj ?? '').replace(/\D/g, '') !== cfg.depositorCnpj) return false
  if (!input.accessKey) return false
  // Caixa vazia (0 itens) e "Produto não corresponde": uma devolução INTEGRAL
  // declararia mercadoria que não voltou — essas ficam no anexo manual.
  if (!input.itemCount || input.itemCount <= 0) return false
  if (input.mismatchedItemCount != null) return false
  if ((input.fetchAttempts ?? 0) >= MILLENIUM_MAX_ATTEMPTS) return false
  if (cfg.onlyRvs && cfg.onlyRvs.length > 0 && !cfg.onlyRvs.includes((input.rv ?? '').toUpperCase())) {
    return false
  }
  return Date.parse(input.receivedAt) >= Date.parse(cfg.sinceIso)
}

// ─── Resposta do CONSULTAXMLDEV ───────────────────────────────────────────

export interface InvoiceMeta {
  /** Número da NF (<nNF>). */
  nnf: string | null
  /** Data/hora de emissão (<dhEmi>, ISO com offset). */
  emittedAt: string | null
  /** Chave de acesso da própria NF (infNFe@Id sem o prefixo "NFe"). */
  invoiceKey: string | null
  /** Finalidade (<finNFe>): 4 = devolução. */
  finNFe: string | null
  /** Status do protocolo de autorização (<protNFe>…<cStat>): 100/150 = autorizada. */
  cStat: string | null
  /** Chaves referenciadas (<refNFe>) — a da NF original tem de estar aqui. */
  referencedKeys: string[]
}

export function extractInvoiceMeta(xml: string): InvoiceMeta {
  return {
    nnf: xml.match(/<nNF>(.*?)<\/nNF>/)?.[1] ?? null,
    emittedAt: xml.match(/<dhEmi>(.*?)<\/dhEmi>/)?.[1] ?? null,
    invoiceKey: xml.match(/<infNFe\b[^>]*\bId="NFe(\d{44})"/)?.[1] ?? null,
    finNFe: xml.match(/<finNFe>(.*?)<\/finNFe>/)?.[1] ?? null,
    cStat: xml.match(/<protNFe\b[\s\S]*?<cStat>(\d+)<\/cStat>/)?.[1] ?? null,
    referencedKeys: Array.from(xml.matchAll(/<refNFe>(\d{44})<\/refNFe>/g), (m) => m[1]),
  }
}

function looksLikeNfe(s: string): boolean {
  return s.includes('<NFe') || s.includes('<nfeProc')
}

/**
 * Recorta e saneia um XML vindo do ERP. Só desfaz escapes de JSON quando o
 * texto está claramente escapado (atributo com `=\"`): num XML normal, mexer
 * em `\n`/`\"` alteraria o conteúdo assinado.
 */
function sanitizeXml(raw: string): string | null {
  let xml = raw
  if (xml.includes('=\\"')) {
    xml = xml.replace(/\\"/g, '"').replace(/\\r/g, '').replace(/\\n/g, '')
  }
  const first = xml.indexOf('<')
  const last = xml.lastIndexOf('>')
  if (first === -1 || last <= first) return null
  xml = xml.substring(first, last + 1).trim()
  return looksLikeNfe(xml) ? xml : null
}

/** O campo `xml` de um item da resposta (aceita `xml`/`XML`/`Xml`). */
function itemXml(item: unknown): string | null {
  if (!item || typeof item !== 'object') return null
  for (const [k, v] of Object.entries(item as Record<string, unknown>)) {
    if (k.toLowerCase() === 'xml' && typeof v === 'string') return v
  }
  return null
}

/**
 * Lista os XMLs de NF-e de uma resposta do CONSULTAXMLDEV. Formatos:
 *   - OData `{ "odata.count": N, "value": [{ "xml": "…" }] }` — o real,
 *     confirmado em 2026-12-02;
 *   - array `[{ xml }]` e texto cru — o que o robô antigo esperava;
 *   - qualquer outro objeto: serializa e procura o XML no texto (fallback
 *     do robô).
 * Resposta sem NF-e (lista vazia, mensagem de erro) → lista vazia.
 */
export function extractXmlCandidates(body: unknown): string[] {
  let raws: string[]
  if (typeof body === 'string') {
    raws = [body]
  } else if (Array.isArray(body)) {
    raws = body.map(itemXml).filter((x): x is string => x !== null)
  } else if (body && typeof body === 'object' && Array.isArray((body as { value?: unknown }).value)) {
    raws = ((body as { value: unknown[] }).value).map(itemXml).filter((x): x is string => x !== null)
  } else if (body != null) {
    raws = [JSON.stringify(body)]
  } else {
    raws = []
  }
  return raws.map(sanitizeXml).filter((x): x is string => x !== null)
}

/** Motivo para NÃO aceitar o XML como a NF de devolução da chave; null = ok. */
export function returnInvoiceProblem(xml: string, meta: InvoiceMeta, originKey: string): string | null {
  if ((xml.match(/<infNFe\b/g) ?? []).length !== 1) return 'resposta com mais de uma NF-e no mesmo bloco'
  if (meta.finNFe !== '4') return `finNFe=${meta.finNFe ?? '?'} (esperado 4, devolução)`
  if (meta.cStat !== '100' && meta.cStat !== '150') {
    return `NF ainda não autorizada (cStat=${meta.cStat ?? 'sem protocolo'})`
  }
  if (!meta.referencedKeys.includes(originKey)) return 'a NF não referencia a chave de acesso da devolução'
  return null
}

export type ConsultaResult =
  | { kind: 'found'; xml: string; meta: InvoiceMeta }
  /** O ERP respondeu sem nenhuma NF-e para a chave. */
  | { kind: 'absent' }
  /** Veio NF-e, mas nenhuma serve (ou mais de uma serve): existe algo no ERP. */
  | { kind: 'invalid'; reason: string }

export function parseConsultaResponse(body: unknown, originKey: string): ConsultaResult {
  const candidates = extractXmlCandidates(body)
  if (candidates.length === 0) return { kind: 'absent' }

  const valid: { xml: string; meta: InvoiceMeta }[] = []
  const problems: string[] = []
  for (const xml of candidates) {
    const meta = extractInvoiceMeta(xml)
    const problem = returnInvoiceProblem(xml, meta, originKey)
    if (problem) problems.push(problem)
    else valid.push({ xml, meta })
  }
  if (valid.length === 1) return { kind: 'found', ...valid[0] }
  if (valid.length > 1) {
    return {
      kind: 'invalid',
      reason: `${valid.length} NFs de devolução autorizadas para a mesma chave — conferir no ERP`,
    }
  }
  return { kind: 'invalid', reason: problems.join('; ') }
}

// ─── Relay ────────────────────────────────────────────────────────────────

export interface MilleniumRelayConfig {
  /** URL base do relay (ex.: https://relay.logvalebr.com.br). */
  relayUrl: string
  /** Token do relay (RELAY_TOKEN em /etc/millenium-relay.env na instância). */
  relayToken: string
  /** Credencial do ERP: o base64 de "usuario:senha" ou o header "Basic …" completo. */
  basicAuth: string
}

export interface RelayRequest {
  url: string
  method: 'POST'
  headers: Record<string, string>
  body: string
}

/**
 * Monta a chamada ao relay. O relay é sempre POST /forward; o método real
 * (o CONSULTAXMLDEV é um GET **com body**, que fetch/undici recusam) e o
 * path do ERP seguem em headers, e o relay reexecuta a request no destino
 * travado em MILLENIUM_TARGET.
 */
export function buildRelayRequest(
  cfg: MilleniumRelayConfig,
  target: { method: 'GET' | 'POST'; path: string; idnfe: string },
): RelayRequest {
  const auth = cfg.basicAuth.startsWith('Basic ') ? cfg.basicAuth : `Basic ${cfg.basicAuth}`
  return {
    url: `${cfg.relayUrl.replace(/\/+$/, '')}/forward`,
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Relay-Token': cfg.relayToken,
      'X-Target-Method': target.method,
      'X-Target-Path': target.path,
      Authorization: auth,
    },
    body: JSON.stringify({ IDNFE: target.idnfe }),
  }
}

/** Header que marca erro gerado pelo próprio relay (ausente = resposta do ERP). */
export const RELAY_ERROR_HEADER = 'x-relay-error'

/** Erros do relay em que a request certamente NÃO foi entregue ao ERP. */
const RELAY_NOT_DELIVERED = new Set([
  'not_found',
  'unauthorized',
  'bad_method',
  'bad_path',
  'body_too_large',
  'upstream_unreachable',
])

export type RelayOutcome =
  /** O ERP respondeu (qualquer status). */
  | { kind: 'response'; status: number }
  /** Certeza de que a request não chegou ao ERP. */
  | { kind: 'not_delivered'; reason: string }
  /** Pode ter chegado (timeout depois de conectar, falha de rede no caminho…). */
  | { kind: 'unknown'; reason: string }

export function classifyRelayResponse(status: number, relayError: string | null): RelayOutcome {
  if (!relayError) return { kind: 'response', status }
  const reason = `relay: ${relayError} (${status})`
  return RELAY_NOT_DELIVERED.has(relayError) ? { kind: 'not_delivered', reason } : { kind: 'unknown', reason }
}

// ─── Decisão do worker ────────────────────────────────────────────────────

export type ConsultaVerdict =
  /** Problema geral (relay, ERP fora, credencial): encerra a run sem mexer em nada. */
  | { kind: 'abort'; reason: string }
  /** O ERP respondeu erro para esta chave. */
  | { kind: 'erp_error'; status: number }
  | ConsultaResult

export function interpretConsulta(outcome: RelayOutcome, body: unknown, originKey: string): ConsultaVerdict {
  if (outcome.kind !== 'response') return { kind: 'abort', reason: outcome.reason }
  const s = outcome.status
  if (s === 401 || s === 403) {
    return { kind: 'abort', reason: `ERP recusou a credencial (${s}) — conferir MILLENIUM_BASIC_AUTH` }
  }
  if (s === 502 || s === 503 || s === 504) return { kind: 'abort', reason: `ERP indisponível (${s})` }
  if (s < 200 || s >= 300) return { kind: 'erp_error', status: s }
  return parseConsultaResponse(body, originKey)
}

export type NextStep =
  | { type: 'persist'; xml: string; meta: InvoiceMeta }
  /** Travar a devolução e disparar a emissão (POST). */
  | { type: 'request' }
  /** Sem XML nesta run: conta uma tentativa. */
  | { type: 'wait'; reason: string }
  /** Dentro da carência: nem emite nem conta tentativa. */
  | { type: 'hold'; reason: string }

/**
 * O que fazer com uma devolução depois da consulta. O POST só sai quando o
 * ERP respondeu 2xx SEM nenhuma NF-e, a devolução nunca foi travada e já
 * passou a carência — qualquer dúvida vira espera, nunca emissão.
 */
export function planNextStep(input: {
  verdict: Exclude<ConsultaVerdict, { kind: 'abort' }>
  requestedAt: string | null
  receivedAt: string
  now: Date
}): NextStep {
  const v = input.verdict
  switch (v.kind) {
    case 'found':
      return { type: 'persist', xml: v.xml, meta: v.meta }
    case 'erp_error':
      return { type: 'wait', reason: `o ERP respondeu ${v.status} na consulta` }
    case 'invalid':
      return { type: 'wait', reason: v.reason }
    case 'absent': {
      if (input.requestedAt) return { type: 'wait', reason: 'emissão já disparada, aguardando o XML' }
      const ageMinutes = (input.now.getTime() - Date.parse(input.receivedAt)) / 60_000
      if (ageMinutes < MILLENIUM_ISSUE_GRACE_MINUTES) {
        return { type: 'hold', reason: `carência de ${MILLENIUM_ISSUE_GRACE_MINUTES} min após o recebimento` }
      }
      return { type: 'request' }
    }
  }
}

export type IssuanceVerdict =
  /** O ERP recebeu o POST: a trava fica. */
  | { kind: 'delivered'; status: number }
  /** Certeza de que não chegou: a trava pode ser liberada. */
  | { kind: 'not_delivered'; reason: string }
  /** Pode ter chegado: a trava fica e a emissão nunca é repetida. */
  | { kind: 'unknown'; reason: string }

export function interpretIssuance(outcome: RelayOutcome): IssuanceVerdict {
  if (outcome.kind !== 'response') return outcome
  if (outcome.status === 401 || outcome.status === 403) {
    // Basic recusado: o ERP rejeita antes de executar o método
    return { kind: 'not_delivered', reason: `ERP recusou a credencial (${outcome.status})` }
  }
  return { kind: 'delivered', status: outcome.status }
}
