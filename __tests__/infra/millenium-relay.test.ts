// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { createRequire } from 'node:module'

// O relay roda como script CommonJS no Lightsail; aqui só o servidor é montado.
const require = createRequire(import.meta.url)
const { createRelay } = require('../../infra/millenium-relay/relay.js') as {
  createRelay: (opts: {
    token: string
    target: string
    allowedPaths?: string[]
    connectTimeoutMs?: number
    responseTimeoutMs?: number
    postResponseTimeoutMs?: number
    log?: Pick<Console, 'log' | 'error'>
  }) => http.Server
}

const TOKEN = 'tok-relay'
const CONSULTA = '/api/MILLENIUM!TRQ_FACIL.MOVIMENTACAO.CONSULTAXMLDEV'
const EMISSAO = '/api/MILLENIUM!TRQ_FACIL.CHAMADOS.DEVOLUCAOINTEGRAL'
const silent = { log: () => {}, error: () => {} }

interface Received { method: string; url: string; body: string; auth?: string }

function listen(server: http.Server): Promise<number> {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)))
}
function close(server: http.Server): Promise<void> {
  return new Promise((resolve) => {
    server.closeAllConnections?.()
    server.close(() => resolve())
  })
}

/** ERP falso: registra o que recebeu e responde (ou não) conforme o modo. */
function fakeErp(mode: { respond: boolean; delayMs?: number }) {
  const received: Received[] = []
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      received.push({ method: req.method!, url: req.url!, body, auth: req.headers.authorization })
      if (!mode.respond) return // aceita a request e fica mudo
      setTimeout(() => {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ 'odata.count': 0, value: [] }))
      }, mode.delayMs ?? 0)
    })
  })
  return { server, received }
}

async function forward(
  relayPort: number,
  headers: Record<string, string>,
  body = JSON.stringify({ IDNFE: '3'.repeat(44) }),
) {
  const res = await fetch(`http://127.0.0.1:${relayPort}/forward`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Relay-Token': TOKEN, ...headers },
    body,
  })
  return { status: res.status, relayError: res.headers.get('x-relay-error'), body: await res.text() }
}

const servers: http.Server[] = []
async function startRelay(
  target: string,
  opts: { responseTimeoutMs?: number; postResponseTimeoutMs?: number } = {},
) {
  const relay = createRelay({ token: TOKEN, target, log: silent, connectTimeoutMs: 2000, ...opts })
  servers.push(relay)
  return listen(relay)
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map(close))
})

describe('relay Millenium', () => {
  const erp = fakeErp({ respond: true })
  let erpPort = 0

  beforeAll(async () => {
    erpPort = await listen(erp.server)
  })
  afterAll(async () => {
    await close(erp.server)
  })

  it('/healthz responde sem token', async () => {
    const port = await startRelay(`http://127.0.0.1:${erpPort}`)
    const res = await fetch(`http://127.0.0.1:${port}/healthz`)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true })
  })

  it('recusa token errado sem repassar ao ERP', async () => {
    const port = await startRelay(`http://127.0.0.1:${erpPort}`)
    const before = erp.received.length
    const r = await forward(port, { 'X-Relay-Token': 'errado', 'X-Target-Method': 'GET', 'X-Target-Path': CONSULTA })
    expect(r.status).toBe(401)
    expect(r.relayError).toBe('unauthorized')
    expect(erp.received.length).toBe(before)
  })

  it('só aceita os dois endpoints da integração', async () => {
    const port = await startRelay(`http://127.0.0.1:${erpPort}`)
    const r = await forward(port, {
      'X-Target-Method': 'POST',
      'X-Target-Path': '/api/MILLENIUM!TRQ_FACIL.CHAMADOS.OUTRA_COISA',
    })
    expect(r.status).toBe(400)
    expect(r.relayError).toBe('bad_path')
  })

  it('repassa o GET com body e devolve a resposta do ERP sem X-Relay-Error', async () => {
    const port = await startRelay(`http://127.0.0.1:${erpPort}`)
    const r = await forward(port, {
      'X-Target-Method': 'GET',
      'X-Target-Path': CONSULTA,
      Authorization: 'Basic abc',
    })
    expect(r.status).toBe(200)
    expect(r.relayError).toBeNull()
    expect(JSON.parse(r.body)).toEqual({ 'odata.count': 0, value: [] })
    expect(erp.received.at(-1)).toEqual({
      method: 'GET',
      url: CONSULTA,
      body: JSON.stringify({ IDNFE: '3'.repeat(44) }),
      auth: 'Basic abc',
    })
  })

  it('ERP inalcançável: 502 upstream_unreachable (certeza de que não chegou)', async () => {
    const dead = http.createServer()
    const deadPort = await listen(dead)
    await close(dead) // porta fechada → ECONNREFUSED

    const port = await startRelay(`http://127.0.0.1:${deadPort}`)
    const r = await forward(port, { 'X-Target-Method': 'POST', 'X-Target-Path': EMISSAO })
    expect(r.status).toBe(502)
    expect(r.relayError).toBe('upstream_unreachable')
  })

  it('ERP recebeu o POST e não respondeu: 504 upstream_no_response, nunca "unreachable"', async () => {
    const mute = fakeErp({ respond: false })
    const mutePort = await listen(mute.server)
    try {
      const port = await startRelay(`http://127.0.0.1:${mutePort}`, { postResponseTimeoutMs: 300 })
      const r = await forward(port, { 'X-Target-Method': 'POST', 'X-Target-Path': EMISSAO })

      // O ERP recebeu a emissão — se o relay dissesse "não chegou", a Edge
      // Function repetiria o POST e emitiria uma segunda NF.
      expect(mute.received).toHaveLength(1)
      expect(r.status).toBe(504)
      expect(r.relayError).toBe('upstream_no_response')
    } finally {
      await close(mute.server)
    }
  })

  it('a emissão (POST) espera mais que a consulta (GET) antes de desistir', async () => {
    // O DEVOLUCAOINTEGRAL passa dos 30 s em produção (espera a Sefaz): com o
    // mesmo teto da consulta, o relay cortava uma emissão que dava certo.
    const slow = fakeErp({ respond: true, delayMs: 400 })
    const slowPort = await listen(slow.server)
    try {
      const port = await startRelay(`http://127.0.0.1:${slowPort}`, {
        responseTimeoutMs: 150,
        postResponseTimeoutMs: 3000,
      })
      const get = await forward(port, { 'X-Target-Method': 'GET', 'X-Target-Path': CONSULTA })
      expect(get.status).toBe(504)
      expect(get.relayError).toBe('upstream_no_response')

      const post = await forward(port, { 'X-Target-Method': 'POST', 'X-Target-Path': EMISSAO })
      expect(post.status).toBe(200)
      expect(post.relayError).toBeNull()
    } finally {
      await close(slow.server)
    }
  })
})
