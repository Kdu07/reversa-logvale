// =====================================================================
// Integração Millenium (ERP Forever Liss) — helpers puros.
//
// TS puro, sem APIs Deno/Node: importado pela Edge Function
// millenium-return-invoice E pelos testes Vitest (__tests__/lib/
// millenium.test.ts). A chamada ao ERP nunca é direta — passa pelo
// relay de IP fixo (infra/millenium-relay/), porque a TI da Forever
// Liss só aceita consultas de IP allowlistado. Ver docs/MILLENIUM.md.
// =====================================================================

/** Endpoints do ERP Millenium (repassados ao relay via X-Target-Path). */
export const MILLENIUM_PATHS = {
  /** GET (com body {IDNFE}) — retorna o XML da NF de devolução, se já gerada. */
  consultaXmlDev: '/api/MILLENIUM!TRQ_FACIL.MOVIMENTACAO.CONSULTAXMLDEV',
  /** POST {IDNFE} — manda o ERP EMITIR a NF de devolução integral na Sefaz. */
  devolucaoIntegral: '/api/MILLENIUM!TRQ_FACIL.CHAMADOS.DEVOLUCAOINTEGRAL',
} as const

/**
 * Extrai e saneia o XML da resposta do CONSULTAXMLDEV (port do robô
 * SCRIPT_REVERSA_FOREVER validado em produção): a API devolve ora um
 * array [{ xml }], ora o XML cru, ora JSON — muitas vezes com aspas e
 * quebras de linha escapadas. Retorna null quando a resposta não é uma
 * NF-e utilizável (curta demais ou mensagem de erro).
 */
export function extractXmlFromResponse(body: unknown): string | null {
  let xml = ''
  if (Array.isArray(body) && body.length > 0 && typeof (body[0] as { xml?: unknown })?.xml === 'string') {
    xml = (body[0] as { xml: string }).xml
  } else if (typeof body === 'string') {
    xml = body
  } else {
    xml = JSON.stringify(body ?? '')
  }

  if (xml.length <= 150) return null
  // O robô original descarta qualquer resposta contendo "erro". Aqui o filtro
  // só vale quando o corpo não é claramente uma NF-e — senão um XML legítimo
  // com "erro" no conteúdo (ex.: cidade "Bezerros") seria descartado.
  const looksLikeNfe = xml.includes('<NFe') || xml.includes('<nfeProc')
  if (!looksLikeNfe && xml.toLowerCase().includes('erro')) return null

  xml = xml.replace(/\\"/g, '"').replace(/\\r/g, '').replace(/\\n/g, '')
  const first = xml.indexOf('<')
  const last = xml.lastIndexOf('>')
  if (first === -1 || last === -1 || last <= first) return null
  return xml.substring(first, last + 1).trim()
}

export interface InvoiceMeta {
  /** Número da NF (<nNF>). */
  nnf: string | null
  /** Data/hora de emissão (<dhEmi>, ISO com offset). */
  emittedAt: string | null
}

export function extractInvoiceMeta(xml: string): InvoiceMeta {
  return {
    nnf: xml.match(/<nNF>(.*?)<\/nNF>/)?.[1] ?? null,
    emittedAt: xml.match(/<dhEmi>(.*?)<\/dhEmi>/)?.[1] ?? null,
  }
}

export interface MilleniumRelayConfig {
  /** URL base do relay (ex.: https://relay.logvale.com.br). */
  relayUrl: string
  /** Token do relay (RELAY_TOKEN em /etc/millenium-relay.env no VPS). */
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
