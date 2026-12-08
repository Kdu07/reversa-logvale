#!/usr/bin/env node
/**
 * Relay de IP fixo para a API Millenium (ERP Forever Liss) — docs/MILLENIUM.md.
 *
 * Roda numa instância AWS Lightsail (Static IP, allowlistado pela TI da
 * Forever Liss) atrás do Caddy (TLS). A Edge Function millenium-return-invoice chama
 * POST /forward e este processo reexecuta a request no ERP com o método
 * real — inclusive o GET **com body** do CONSULTAXMLDEV, que fetch/undici
 * recusam mas o http.request nativo aceita.
 *
 * Não é um proxy aberto: exige X-Relay-Token, só aceita os paths exatos de
 * ALLOWED_PATHS e o destino vem exclusivamente do env MILLENIUM_TARGET. A
 * credencial Basic do ERP não fica aqui — é repassada do chamador.
 *
 * Erros gerados pelo próprio relay levam o header X-Relay-Error (uma resposta
 * sem ele veio do ERP, qualquer que seja o status). O POST de emissão tem
 * efeito fiscal, então o relay distingue:
 *   - 502 upstream_unreachable → a conexão TCP com o ERP NEM abriu: a request
 *     certamente não chegou e a Edge Function pode repetir sem risco;
 *   - 504 upstream_no_response → a conexão abriu e a request foi (ou pode ter
 *     sido) entregue, mas o ERP não respondeu a tempo ou caiu no meio: PODE
 *     ter chegado — nunca repetir uma emissão nesse caso.
 *
 * Env (via /etc/millenium-relay.env): RELAY_TOKEN, MILLENIUM_TARGET
 * (ex.: http://45.189.93.80:6017), PORT (default 8787 — a 8080 costuma
 * estar ocupada por outros serviços). Opcionais: ALLOWED_PATHS (vírgula),
 * CONNECT_TIMEOUT_MS (10 s), RESPONSE_TIMEOUT_MS (30 s, consulta) e
 * POST_RESPONSE_TIMEOUT_MS (90 s, emissão — o DEVOLUCAOINTEGRAL passa dos
 * 30 s em produção, porque espera a autorização da Sefaz). Zero deps.
 *
 * Sintaxe mantida compatível com o Node do apt das imagens Ubuntu.
 */
'use strict'

const http = require('http')
const crypto = require('crypto')

const DEFAULT_ALLOWED_PATHS = [
  '/api/MILLENIUM!TRQ_FACIL.MOVIMENTACAO.CONSULTAXMLDEV',
  '/api/MILLENIUM!TRQ_FACIL.CHAMADOS.DEVOLUCAOINTEGRAL',
]
const MAX_BODY_BYTES = 1024 * 1024

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest()
}

function sendJson(res, status, body, relayError) {
  const payload = JSON.stringify(body)
  const headers = { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }
  if (relayError) headers['X-Relay-Error'] = relayError
  res.writeHead(status, headers)
  res.end(payload)
}

function relayError(res, status, code, detail) {
  const body = { error: code }
  if (detail) body.detail = detail
  sendJson(res, status, body, code)
}

/**
 * Cria o servidor do relay (sem dar listen). Exportado para os testes
 * (__tests__/infra/millenium-relay.test.ts); em produção o arquivo roda como
 * script e o bloco `require.main === module` no fim sobe o servidor.
 */
function createRelay(options) {
  const token = options.token
  const target = new URL(options.target)
  const allowedPaths = options.allowedPaths || DEFAULT_ALLOWED_PATHS
  const connectTimeoutMs = options.connectTimeoutMs || 10000
  const responseTimeoutMs = options.responseTimeoutMs || 30000
  const postResponseTimeoutMs = options.postResponseTimeoutMs || 90000
  const log = options.log || console
  const tokenHash = sha256(token)

  function tokenOk(header) {
    if (typeof header !== 'string' || header.length === 0) return false
    // sha256 dos dois lados iguala os tamanhos para o timingSafeEqual
    return crypto.timingSafeEqual(sha256(header), tokenHash)
  }

  return http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/healthz') return sendJson(res, 200, { ok: true })
    if (req.method !== 'POST' || req.url !== '/forward') return relayError(res, 404, 'not_found')
    if (!tokenOk(req.headers['x-relay-token'])) return relayError(res, 401, 'unauthorized')

    const method = String(req.headers['x-target-method'] || '').toUpperCase()
    const path = String(req.headers['x-target-path'] || '')
    if (method !== 'GET' && method !== 'POST') return relayError(res, 400, 'bad_method')
    if (allowedPaths.indexOf(path) === -1) return relayError(res, 400, 'bad_path')

    const chunks = []
    let size = 0
    let rejected = false
    req.on('data', (chunk) => {
      if (rejected) return
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        rejected = true
        relayError(res, 413, 'body_too_large')
        req.destroy()
        return
      }
      chunks.push(chunk)
    })

    req.on('end', () => {
      if (rejected || res.writableEnded) return
      const body = Buffer.concat(chunks)
      const started = Date.now()
      let connected = false
      let connectTimer = null
      let responseTimer = null
      const clearTimers = () => {
        if (connectTimer) clearTimeout(connectTimer)
        if (responseTimer) clearTimeout(responseTimer)
        connectTimer = responseTimer = null
      }

      const upstream = http.request(
        {
          hostname: target.hostname,
          port: target.port || 80,
          path,
          method,
          // Conexão nova a cada chamada: com keep-alive o socket reaproveitado
          // não emite 'connect' e não daria para saber se a request saiu.
          agent: false,
          headers: {
            'Content-Type': req.headers['content-type'] || 'application/json',
            'Content-Length': body.length,
            ...(req.headers.authorization ? { Authorization: req.headers.authorization } : {}),
          },
        },
        (ures) => {
          log.log(`[relay] ${method} ${path} -> ${ures.statusCode} (${Date.now() - started}ms)`)
          res.writeHead(ures.statusCode || 502, {
            'Content-Type': ures.headers['content-type'] || 'application/octet-stream',
          })
          ures.on('end', clearTimers)
          ures.pipe(res)
        },
      )

      connectTimer = setTimeout(() => upstream.destroy(new Error('connect timeout')), connectTimeoutMs)
      upstream.on('socket', (socket) => {
        socket.once('connect', () => {
          connected = true
          clearTimeout(connectTimer)
          connectTimer = null
          const waitMs = method === 'POST' ? postResponseTimeoutMs : responseTimeoutMs
          responseTimer = setTimeout(() => upstream.destroy(new Error('response timeout')), waitMs)
        })
      })

      upstream.on('error', (err) => {
        clearTimers()
        const phase = connected ? 'depois de conectar' : 'sem conectar'
        log.error(`[relay] ${method} ${path} -> upstream error (${phase}): ${err.message}`)
        if (res.headersSent) {
          // O ERP já começou a responder e caiu no meio: corta a resposta
          res.destroy(err)
          return
        }
        if (connected) relayError(res, 504, 'upstream_no_response', err.message)
        else relayError(res, 502, 'upstream_unreachable', err.message)
      })
      upstream.end(body)
    })
  })
}

module.exports = { createRelay, DEFAULT_ALLOWED_PATHS }

if (require.main === module) {
  const token = process.env.RELAY_TOKEN
  const targetUrl = process.env.MILLENIUM_TARGET
  if (!token || !targetUrl) {
    console.error('[relay] RELAY_TOKEN e MILLENIUM_TARGET são obrigatórios (ver /etc/millenium-relay.env)')
    process.exit(1)
  }
  const port = Number(process.env.PORT || 8787)
  const allowedPaths = process.env.ALLOWED_PATHS
    ? process.env.ALLOWED_PATHS.split(',').map((p) => p.trim()).filter(Boolean)
    : DEFAULT_ALLOWED_PATHS
  const server = createRelay({
    token,
    target: targetUrl,
    allowedPaths,
    connectTimeoutMs: Number(process.env.CONNECT_TIMEOUT_MS) || undefined,
    responseTimeoutMs: Number(process.env.RESPONSE_TIMEOUT_MS) || undefined,
    postResponseTimeoutMs: Number(process.env.POST_RESPONSE_TIMEOUT_MS) || undefined,
  })
  // Só localhost: quem expõe é o Caddy (TLS) na frente
  server.listen(port, '127.0.0.1', () => {
    console.log(`[relay] escutando em 127.0.0.1:${port} -> ${targetUrl}`)
  })
}
