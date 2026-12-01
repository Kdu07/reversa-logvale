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
 * Não é um proxy aberto: exige X-Relay-Token, só aceita paths
 * /api/MILLENIUM!TRQ_FACIL* e o destino vem exclusivamente do env
 * MILLENIUM_TARGET. A credencial Basic do ERP não fica aqui — é repassada
 * do chamador. O status 502 com {"error":"upstream_unreachable"} é
 * reservado para "não alcancei o ERP" (a EF usa isso para saber que o
 * POST de emissão NÃO chegou e pode repetir com segurança).
 *
 * Env (via /etc/millenium-relay.env): RELAY_TOKEN, MILLENIUM_TARGET
 * (ex.: http://45.189.93.80:6017), PORT (default 8787 — a 8080 costuma
 * estar ocupada por outros serviços). Zero deps.
 */
'use strict'

const http = require('http')
const crypto = require('crypto')

const PORT = Number(process.env.PORT || 8787)
const TOKEN = process.env.RELAY_TOKEN
const TARGET = process.env.MILLENIUM_TARGET
const PATH_PREFIX = process.env.ALLOWED_PATH_PREFIX || '/api/MILLENIUM!TRQ_FACIL'
const UPSTREAM_TIMEOUT_MS = 30_000
const MAX_BODY_BYTES = 1024 * 1024

if (!TOKEN || !TARGET) {
  console.error('[relay] RELAY_TOKEN e MILLENIUM_TARGET são obrigatórios (ver /etc/millenium-relay.env)')
  process.exit(1)
}
const target = new URL(TARGET)

function tokenOk(header) {
  if (typeof header !== 'string' || header.length === 0) return false
  // sha256 dos dois lados iguala os tamanhos para o timingSafeEqual
  const a = crypto.createHash('sha256').update(header).digest()
  const b = crypto.createHash('sha256').update(TOKEN).digest()
  return crypto.timingSafeEqual(a, b)
}

function send(res, status, body) {
  const payload = JSON.stringify(body)
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) })
  res.end(payload)
}

const server = http.createServer((req, res) => {
  if (req.method === 'GET' && req.url === '/healthz') return send(res, 200, { ok: true })
  if (req.method !== 'POST' || req.url !== '/forward') return send(res, 404, { error: 'not_found' })
  if (!tokenOk(req.headers['x-relay-token'])) return send(res, 401, { error: 'unauthorized' })

  const method = String(req.headers['x-target-method'] || '').toUpperCase()
  const path = String(req.headers['x-target-path'] || '')
  if (method !== 'GET' && method !== 'POST') return send(res, 400, { error: 'bad_method' })
  if (!path.startsWith(PATH_PREFIX) || path.includes('..') || /\s/.test(path)) {
    return send(res, 400, { error: 'bad_path' })
  }

  const chunks = []
  let size = 0
  req.on('data', (chunk) => {
    size += chunk.length
    if (size > MAX_BODY_BYTES) {
      send(res, 413, { error: 'body_too_large' })
      req.destroy()
      return
    }
    chunks.push(chunk)
  })

  req.on('end', () => {
    if (res.writableEnded) return
    const body = Buffer.concat(chunks)
    const started = Date.now()

    const upstream = http.request(
      {
        hostname: target.hostname,
        port: target.port || 80,
        path,
        method,
        headers: {
          'Content-Type': req.headers['content-type'] || 'application/json',
          'Content-Length': body.length,
          ...(req.headers.authorization ? { Authorization: req.headers.authorization } : {}),
        },
        timeout: UPSTREAM_TIMEOUT_MS,
      },
      (ures) => {
        console.log(`[relay] ${method} ${path} -> ${ures.statusCode} (${Date.now() - started}ms)`)
        res.writeHead(ures.statusCode || 502, {
          'Content-Type': ures.headers['content-type'] || 'application/octet-stream',
        })
        ures.pipe(res)
      },
    )

    upstream.on('timeout', () => upstream.destroy(new Error('upstream timeout')))
    upstream.on('error', (err) => {
      console.error(`[relay] ${method} ${path} -> upstream error: ${err.message}`)
      if (!res.headersSent) send(res, 502, { error: 'upstream_unreachable', detail: err.message })
    })
    upstream.end(body)
  })
})

// Só localhost: quem expõe é o Caddy (TLS) na frente
server.listen(PORT, '127.0.0.1', () => {
  console.log(`[relay] escutando em 127.0.0.1:${PORT} -> ${TARGET}`)
})
