// =====================================================================
// Integração Millenium (ERP Forever Liss) — helpers puros.
//
// TS puro, sem APIs Deno/Node nem imports: usado pela Edge Function
// millenium-return-invoice, pelo app e pelos testes Vitest
// (__tests__/lib/millenium.test.ts). A regra que decide se a NF de devolução
// é EMITIDA (efeito fiscal) mora aqui (leitura das respostas do ERP e do
// relay, planNextStep) e no banco (QUEM entra na fila: view returns_millenium
// e a trava millenium_claim_issue, migrations 028/030; configuração em
// millenium_settings).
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
  /**
   * Chaves referenciadas — a da NF original tem de estar aqui. Duas formas:
   *   - `<NFref><refNFe>` no cabeçalho (a clássica);
   *   - `<det>…<DFeReferenciado><chaveAcesso>` por item (NT 2025.002, Reforma
   *     Tributária). É a que o ERP Forever usa hoje: na consulta real de
   *     2026-12-03, 2 de 3 NFs de devolução não traziam NFref nenhum, só esta.
   * Sem repetição (cada item repete a mesma chave).
   */
  referencedKeys: string[]
}

function referencedKeysOf(xml: string): string[] {
  const keys = Array.from(xml.matchAll(/<refNFe>(\d{44})<\/refNFe>/g), (m) => m[1])
  Array.from(xml.matchAll(/<DFeReferenciado\b[^>]*>([\s\S]*?)<\/DFeReferenciado>/g), (block) => {
    const key = block[1].match(/<chaveAcesso>(\d{44})<\/chaveAcesso>/)?.[1]
    if (key) keys.push(key)
  })
  return keys.filter((k, i) => keys.indexOf(k) === i)
}

export function extractInvoiceMeta(xml: string): InvoiceMeta {
  return {
    nnf: xml.match(/<nNF>(.*?)<\/nNF>/)?.[1] ?? null,
    emittedAt: xml.match(/<dhEmi>(.*?)<\/dhEmi>/)?.[1] ?? null,
    invoiceKey: xml.match(/<infNFe\b[^>]*\bId="NFe(\d{44})"/)?.[1] ?? null,
    finNFe: xml.match(/<finNFe>(.*?)<\/finNFe>/)?.[1] ?? null,
    cStat: xml.match(/<protNFe\b[\s\S]*?<cStat>(\d+)<\/cStat>/)?.[1] ?? null,
    referencedKeys: referencedKeysOf(xml),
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

// ─── Quem pode chamar a function ──────────────────────────────────────────

/**
 * A chamada veio com a chave service_role (o cron)? `verify_jwt` só confere
 * a assinatura: a anon key — pública, vai no bundle do app — também passa
 * por ele. Sem esta checagem qualquer pessoa poderia disparar runs e martelar
 * o ERP. Comparação em tempo constante.
 *
 * Aceita qualquer uma das chaves dadas (vazias são ignoradas): em projetos
 * com as chaves novas de API, a `SUPABASE_SERVICE_ROLE_KEY` injetada na
 * function não é a service_role JWT (legacy) que o cron manda do Vault — essa
 * vai no secret `MILLENIUM_CRON_KEY`.
 */
export function isServiceRoleRequest(authorization: string | null, ...keys: string[]): boolean {
  if (!authorization) return false
  const m = authorization.match(/^Bearer\s+(\S+)\s*$/i)
  if (!m) return false
  const a = m[1]
  let ok = false
  for (const b of keys) {
    if (!b) continue
    let diff = a.length ^ b.length
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
      diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0)
    }
    if (diff === 0) ok = true
  }
  return ok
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

/** Motivo da espera depois que a emissão foi pedida (não é um erro). */
export const WAITING_XML_REASON = 'emissão pedida ao ERP; aguardando o XML'

/** Carência ainda correndo: não emite nem conta tentativa. */
export const GRACE_REASON = 'carência antes da emissão'

/**
 * Motivo curto para `returns.return_invoice_last_error` — aparece para o
 * operador e o admin. Texto nosso, numa linha, com teto de tamanho; do ERP
 * entra só a mensagem de erro já limpa por `erpErrorMessage` (nunca o corpo
 * da resposta, que traz dados do consumidor).
 */
export function shortReason(reason: string, max = 200): string {
  const s = reason.replace(/\s+/g, ' ').trim()
  return s.length > max ? `${s.slice(0, max - 1)}…` : s
}

/**
 * O que fazer com uma devolução depois da consulta. O POST só sai quando o
 * ERP respondeu 2xx SEM nenhuma NF-e, a devolução nunca foi travada e a
 * carência já venceu (`emissionAt`, calculado pela view returns_millenium a
 * partir de millenium_settings.grace_minutes) — qualquer dúvida vira espera,
 * nunca emissão. A consulta acontece também durante a carência: no ERP da
 * Forever a NF de devolução costuma existir antes de a caixa chegar, e então
 * ela é gravada já na primeira run, sem emissão nenhuma.
 */
export function planNextStep(input: {
  verdict: Exclude<ConsultaVerdict, { kind: 'abort' }>
  requestedAt: string | null
  emissionAt: string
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
      if (input.requestedAt) return { type: 'wait', reason: WAITING_XML_REASON }
      const emissionAt = Date.parse(input.emissionAt)
      // Data ilegível nunca libera a emissão
      if (Number.isNaN(emissionAt) || input.now.getTime() < emissionAt) {
        return { type: 'hold', reason: GRACE_REASON }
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

/**
 * Status com que o ERP recusa o DEVOLUCAOINTEGRAL quando a NF de saída JÁ tem
 * NF de devolução (TI da Forever, 2026-12-07: a API nunca emite duas NFd para
 * a mesma NF de saída; "dá 400 e você pula para a consulta do XML"). Acontece
 * quando o SAC pediu a emissão à mão entre a nossa consulta e o nosso POST.
 */
export const ALREADY_ISSUED_STATUS = 400

/** Motivo mostrado quando o ERP respondeu que a NF de devolução já existe. */
export const ALREADY_ISSUED_REASON = 'o ERP informou que a NF de devolução já existe; buscando o XML'

/** Teto da mensagem do ERP dentro do motivo (o motivo inteiro tem 200). */
const ERP_MESSAGE_MAX = 140

/**
 * A mensagem de erro que o ERP devolveu, pronta para o operador ler — ou null.
 * O Millenium responde erros no envelope OData
 * `{"error":{"code":400,"message":{"lang":"en-us","value":"Remote Call Error:(MILLENIUM!…) (EValidationError) <CR><LF>Nessa nota já está vinculada uma troca\devolução para o produto selecionado!"}}}`;
 * fica só o texto depois do prefixo técnico. Por cautela (LGPD), sequências
 * de 5+ dígitos (CPF, chave, telefone) e e-mails viram "…".
 */
export function erpErrorMessage(body: unknown): string | null {
  if (!body || typeof body !== 'object') return null
  const error = (body as { error?: unknown }).error
  if (!error || typeof error !== 'object') return null
  const message = (error as { message?: unknown }).message
  const raw =
    typeof message === 'string'
      ? message
      : message && typeof message === 'object' && typeof (message as { value?: unknown }).value === 'string'
        ? (message as { value: string }).value
        : null
  if (!raw) return null
  const text = raw
    .replace(/^\s*Remote Call Error:\s*\([^)]*\)\s*(\(\w+\))?/i, '')
    .replace(/\S+@\S+/g, '…')
    .replace(/\d[\d.\-/]{3,}\d/g, (m) => (m.replace(/\D/g, '').length >= 5 ? '…' : m))
    .replace(/\s+/g, ' ')
    .trim()
  if (!text) return null
  return text.length > ERP_MESSAGE_MAX ? `${text.slice(0, ERP_MESSAGE_MAX - 1)}…` : text
}

/**
 * O que gravar como motivo depois que o ERP RESPONDEU ao pedido de emissão
 * (`delivered`): null quando aceitou (2xx); no 400, "já existe" — com a
 * mensagem do ERP, quando veio, para o operador ver o motivo real (ex.: a NF
 * de saída tem uma troca vinculada e nunca terá NFd); nos demais, o status
 * (+ mensagem). `consultNow` = vale consultar o XML na mesma run — só no 400,
 * em que a NF já está autorizada; depois de um 2xx ela ainda vai à Sefaz.
 */
export function issuanceFollowUp(
  status: number,
  erpMessage: string | null = null,
): { reason: string | null; consultNow: boolean } {
  if (status >= 200 && status < 300) return { reason: null, consultNow: false }
  if (status === ALREADY_ISSUED_STATUS) {
    return {
      reason: erpMessage ? `o ERP recusou a emissão: "${erpMessage}"; buscando o XML` : ALREADY_ISSUED_REASON,
      consultNow: true,
    }
  }
  const base = `o ERP respondeu ${status} ao pedido de emissão`
  return { reason: erpMessage ? `${base}: "${erpMessage}"` : base, consultNow: false }
}

export function interpretIssuance(outcome: RelayOutcome): IssuanceVerdict {
  if (outcome.kind !== 'response') return outcome
  if (outcome.status === 401 || outcome.status === 403) {
    // Basic recusado: o ERP rejeita antes de executar o método
    return { kind: 'not_delivered', reason: `ERP recusou a credencial (${outcome.status})` }
  }
  return { kind: 'delivered', status: outcome.status }
}
