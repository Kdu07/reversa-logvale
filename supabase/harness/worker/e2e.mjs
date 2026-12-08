// =====================================================================
// Teste ponta a ponta do worker millenium-return-invoice (sem produção).
//
// Roda a Edge Function DE VERDADE (index.ts + _shared/millenium.ts, com um
// shim do Deno no Node 24, que executa TypeScript direto) contra:
//   * Postgres + PostgREST em Docker, com TODAS as migrations (../migrate.sh);
//   * o relay de verdade (infra/millenium-relay/relay.js, em processo);
//   * um ERP Millenium falso (GET com body / POST, estados por chave);
//   * um gateway que junta /rest/v1 (PostgREST) e um storage em memória.
// Ver ../README.md para subir os containers. Uso:
//   node supabase/harness/worker/e2e.mjs        (VERBOSE=1 mostra os logs do worker)
// =====================================================================
import { spawnSync } from 'node:child_process'
import { createHmac } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE      = path.dirname(fileURLToPath(import.meta.url))
const ROOT      = path.resolve(HERE, '../../..')
const require   = createRequire(path.join(ROOT, 'package.json'))
const PG        = process.env.PG_CONTAINER ?? 'forever-pg'
const DB        = process.env.PG_DB ?? 'w'
const REST      = process.env.REST_URL ?? 'http://127.0.0.1:54331'
const JWT_SECRET = process.env.JWT_SECRET ?? 'harness-jwt-secret-com-mais-de-32-caracteres'
const PORTS     = { gateway: 54330, erp: 54340, relay: 54350 }
const VERBOSE   = process.env.VERBOSE === '1'

// ─── utilitários ─────────────────────────────────────────────────────────

const k = (n) => String(n).padStart(44, '0')
const returnKeyOf = (key) => `9${key.slice(1)}`
let failures = 0
function check(label, got, expected) {
  const ok = JSON.stringify(got) === JSON.stringify(expected)
  if (!ok) failures++
  console.log(`${ok ? 'ok    ' : 'FALHOU'} ${label}${ok ? '' : `: obtido=${JSON.stringify(got)} esperado=${JSON.stringify(expected)}`}`)
}
function psql(sql) {
  const r = spawnSync('docker', ['exec', '-i', PG, 'psql', '-q', '-U', 'postgres', '-d', DB, '-v', 'ON_ERROR_STOP=1', '-tA'], {
    input: sql, encoding: 'utf8',
  })
  if (r.status !== 0) throw new Error(`psql: ${r.stderr}`)
  return r.stdout.trim()
}
function jwt(payload) {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url')
  const head = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64(payload)}`
  return `${head}.${createHmac('sha256', JWT_SECRET).update(head).digest('base64url')}`
}
const SERVICE_KEY = jwt({ role: 'service_role', iss: 'supabase', iat: 1700000000, exp: 4100000000 })
function listen(server, port) {
  return new Promise((resolve) => server.listen(port, '127.0.0.1', resolve))
}
function readBody(req) {
  return new Promise((resolve) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => resolve(Buffer.concat(chunks)))
  })
}

// ─── ERP Millenium falso ─────────────────────────────────────────────────
// Estado por chave: 'has_nf' (NF já existe), 'absent' (sem NF até o POST),
// 'erp500', 'invalid' (NF com finNFe 1), 'post_hang' (sem NF; o POST chega
// mas nunca responde). A NF pedida por um POST só aparece na run SEGUINTE
// (a emissão na Sefaz leva tempo): flush() roda no início de cada run.

const erp = {
  mode: new Map(), rekey: new Map(), pending: new Set(), emitted: new Set(), posts: new Map(), auth: new Set(),
  flush() { for (const key of this.pending) this.emitted.add(key); this.pending.clear() },
}
function nfXml(key, finNFe = '4') {
  return '<?xml version="1.0" encoding="UTF-8"?><nfeProc versao="4.00" xmlns="http://www.portalfiscal.inf.br/nfe">' +
    `<NFe><infNFe Id="NFe${returnKeyOf(key)}" versao="4.00"><ide><nNF>${Number(key.slice(-6))}</nNF>` +
    `<dhEmi>2026-12-03T10:00:00-03:00</dhEmi><finNFe>${finNFe}</finNFe></ide>` +
    '<dest><xNome>CONSUMIDOR</xNome></dest>' +
    `<det nItem="1"><prod><cProd>1</cProd></prod><DFeReferenciado><chaveAcesso>${key}</chaveAcesso></DFeReferenciado></det>` +
    '</infNFe></NFe><protNFe versao="4.00"><infProt><cStat>100</cStat><xMotivo>Autorizado</xMotivo></infProt></protNFe></nfeProc>'
}
const erpServer = http.createServer(async (req, res) => {
  const body = JSON.parse((await readBody(req)).toString() || '{}')
  const key = body.IDNFE
  erp.auth.add(req.headers.authorization ?? '')
  const mode = erp.mode.get(key) ?? 'absent'
  const json = (status, obj) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)) }
  // 'rekey' / 'rekey_wait': a chave é corrigida no app enquanto o worker
  // consulta o ERP (a resposta é da chave ANTIGA e não pode ser aplicada)
  if (req.method === 'GET' && erp.rekey.has(key)) {
    psql(`update returns set access_key = '${erp.rekey.get(key)}' where access_key = '${key}'`)
    if (mode === 'rekey_wait') return json(500, { erro: 'falha interna' })
    return json(200, { 'odata.count': 1, value: [{ xml: nfXml(key) }] })
  }
  if (req.method === 'GET' && req.url.endsWith('CONSULTAXMLDEV')) {
    if (mode === 'erp500') return json(500, { erro: 'falha interna' })
    if (mode === 'invalid') return json(200, { 'odata.count': 1, value: [{ xml: nfXml(key, '1') }] })
    if (mode === 'has_nf' || erp.emitted.has(key)) return json(200, { 'odata.count': 1, value: [{ xml: nfXml(key) }] })
    return json(200, { 'odata.count': 0, value: [] })
  }
  if (req.method === 'POST' && req.url.endsWith('DEVOLUCAOINTEGRAL')) {
    erp.posts.set(key, (erp.posts.get(key) ?? 0) + 1)
    // 'sac_race': o SAC pediu a NFd à mão entre a consulta e o POST — o ERP
    // recusa com 400 e a NF já existe. 'post400': 400 sem NF nenhuma, com o
    // envelope de erro real do Millenium (RV21290, 2026-12-08: troca vinculada).
    if (mode === 'sac_race') { erp.emitted.add(key); return json(400, { erro: 'já existe devolução' }) }
    if (mode === 'post400') {
      return json(400, { error: { code: 400, message: { lang: 'en-us', value:
        'Remote Call Error:(MILLENIUM!TRQ_FACIL.CHAMADOS.DEVOLUCAOINTEGRAL) (EValidationError) \r\n' +
        'Nessa nota já está vinculada uma troca\\devolução para o produto selecionado!' } } })
    }
    erp.pending.add(key)
    if (mode === 'post_hang') return // chegou, mas nunca responde
    return json(200, { ok: true })
  }
  json(404, { erro: 'rota' })
})
const posts = (key) => erp.posts.get(key) ?? 0

// ─── Relay de verdade ────────────────────────────────────────────────────

const { createRelay } = require(path.join(ROOT, 'infra/millenium-relay/relay.js'))
const relayServer = createRelay({
  token: 'token-do-relay',
  target: `http://127.0.0.1:${PORTS.erp}`,
  responseTimeoutMs: 1500,
  postResponseTimeoutMs: 1500,
  connectTimeoutMs: 1000,
  log: { log() {}, warn() {}, error() {}, info() {} },
})

// ─── Gateway: PostgREST + storage em memória ─────────────────────────────

const storage = new Map()
const gateway = http.createServer(async (req, res) => {
  const body = await readBody(req)
  if (req.url.startsWith('/rest/v1/')) {
    const headers = { ...req.headers }
    delete headers.host
    delete headers['content-length']
    const up = await fetch(`${REST}${req.url.slice('/rest/v1'.length)}`, {
      method: req.method, headers, body: ['GET', 'HEAD'].includes(req.method) ? undefined : body,
    })
    const out = Buffer.from(await up.arrayBuffer())
    const h = {}
    up.headers.forEach((v, name) => { if (!['content-encoding', 'transfer-encoding', 'content-length'].includes(name)) h[name] = v })
    res.writeHead(up.status, h)
    return res.end(out)
  }
  const m = req.url.match(/^\/storage\/v1\/object\/([^/?]+)\/?([^?]*)/)
  if (m && (req.method === 'POST' || req.method === 'PUT')) {
    storage.set(`${m[1]}/${decodeURIComponent(m[2])}`, body.toString('utf8'))
    res.writeHead(200, { 'Content-Type': 'application/json' })
    return res.end(JSON.stringify({ Id: 'x', Key: `${m[1]}/${m[2]}` }))
  }
  if (m && req.method === 'DELETE') {
    for (const p of JSON.parse(body.toString() || '{}').prefixes ?? []) storage.delete(`${m[1]}/${p}`)
    res.writeHead(200, { 'Content-Type': 'application/json' })
    return res.end('[]')
  }
  res.writeHead(404)
  res.end()
})

// ─── Worker de verdade, com o shim do Deno ───────────────────────────────

const shimDir = fs.mkdtempSync(path.join(os.tmpdir(), 'millenium-worker-'))
fs.mkdirSync(path.join(shimDir, 'fn'))
fs.mkdirSync(path.join(shimDir, '_shared'))
fs.writeFileSync(path.join(shimDir, 'package.json'), '{"type":"module"}')
fs.copyFileSync(path.join(ROOT, 'supabase/functions/_shared/millenium.ts'), path.join(shimDir, '_shared/millenium.ts'))
const supabaseJs = pathToFileURL(require.resolve('@supabase/supabase-js').replace(/index\.cjs$/, 'index.mjs')).href
const source = fs.readFileSync(path.join(ROOT, 'supabase/functions/millenium-return-invoice/index.ts'), 'utf8')
if (!source.includes("'npm:@supabase/supabase-js@2'")) throw new Error('import do supabase-js mudou no index.ts')
fs.writeFileSync(path.join(shimDir, 'fn/index.ts'), source.replace("'npm:@supabase/supabase-js@2'", `'${supabaseJs}'`))

const logs = []
for (const level of ['log', 'warn', 'error']) {
  const orig = console[level].bind(console)
  console[level] = (...args) => {
    const line = args.map(String).join(' ')
    if (line.startsWith('[millenium]')) {
      logs.push(line)
      if (VERBOSE) orig(`      · ${line}`)
    } else orig(...args)
  }
}
let loads = 0
/** Carrega uma instância nova do worker (as envs são lidas no import). */
async function loadWorker(env) {
  Object.assign(process.env, {
    SUPABASE_URL:              `http://127.0.0.1:${PORTS.gateway}`,
    SUPABASE_SERVICE_ROLE_KEY: SERVICE_KEY,
    MILLENIUM_RELAY_URL:       `http://127.0.0.1:${PORTS.relay}`,
    MILLENIUM_RELAY_TOKEN:     'token-do-relay',
    MILLENIUM_BASIC_AUTH:      'dXN1YXJpby10ZXN0ZTpzZW5oYS1mYWxzYQ==',
    MILLENIUM_DRY_RUN:         '',
    ...env,
  })
  let handler
  globalThis.Deno = { env: { get: (name) => process.env[name] }, serve: (h) => { handler = h } }
  await import(`${pathToFileURL(path.join(shimDir, 'fn/index.ts')).href}?v=${++loads}`)
  return async (authorization = `Bearer ${SERVICE_KEY}`) => {
    erp.flush()
    const headers = authorization ? { Authorization: authorization } : {}
    const res = await handler(new Request('http://worker/', { headers }))
    return { status: res.status, body: await res.json() }
  }
}

// ─── Banco ───────────────────────────────────────────────────────────────

const F = 'dddddddd-0000-0000-0000-00000000000f'
const X = 'dddddddd-0000-0000-0000-0000000000aa'
const OP = 'aaaaaaaa-0000-0000-0000-000000000002'
function insertReturn(rv, dep, age, key, { items = 1, attempts = 0 } = {}) {
  psql(`insert into returns (identifier_type, access_key, rv, item_count, damaged_item_count, depositor_id,
          received_at, received_by, return_invoice_fetch_attempts)
        values ('access_key', '${key}', '${rv}', ${items}, 0, '${dep}', now() - interval '${age}', '${OP}', ${attempts})`)
}
function row(rv) {
  const out = psql(`select row_to_json(x) from (
      select r.return_invoice_xml_url as xml, r.return_invoice_key as rkey, r.return_invoice_saved_at is not null as saved,
             r.return_invoice_requested_at is not null as requested, r.return_invoice_requested_key as reqkey,
             r.return_invoice_fetch_attempts as attempts, r.return_invoice_last_error as err,
             r.return_invoice_last_checked_at is not null as checked, r.id,
             (select f.flow_stage from returns_forever f where f.id = r.id) as stage
      from returns r where r.rv = '${rv}') x`)
  return JSON.parse(out)
}
const lastRun = () => JSON.parse(psql('select row_to_json(x) from (select http_status, stopped, stats, dry_run from millenium_runs order by id desc limit 1) x') || 'null')
const runCount = () => Number(psql('select count(*) from millenium_runs'))

// ─── Cenários ────────────────────────────────────────────────────────────

async function main() {
  await listen(erpServer, PORTS.erp)
  await listen(relayServer, PORTS.relay)
  await listen(gateway, PORTS.gateway)

  psql(`
    insert into auth.users (id) values ('${OP}');
    insert into profiles (id, role, full_name) values ('${OP}', 'operator', 'Operador');
    insert into depositors (id, cnpj, razao_social) values ('${F}', '11111111000111', 'FOREVER'), ('${X}', '22222222000122', 'OUTRO');
    update millenium_settings set active = true, depositor_id = '${F}', since = now() - interval '1 day';
  `)
  const modes = {
    [k(101)]: 'has_nf', [k(102)]: 'absent', [k(103)]: 'absent', [k(104)]: 'erp500', [k(105)]: 'invalid',
    [k(106)]: 'absent', [k(107)]: 'has_nf', [k(108)]: 'erp500', [k(109)]: 'post_hang', [k(110)]: 'has_nf',
    [k(111)]: 'has_nf', [k(112)]: 'absent', [k(113)]: 'absent', [k(114)]: 'has_nf', [k(115)]: 'has_nf',
  }
  for (const [key, mode] of Object.entries(modes)) erp.mode.set(key, mode)

  insertReturn('RV-HAS',   F, '0',       k(101))
  insertReturn('RV-EMIT',  F, '1 hour',  k(102))
  insertReturn('RV-GRACE', F, '0',       k(103))
  insertReturn('RV-500',   F, '1 hour',  k(104))
  insertReturn('RV-INV',   F, '1 hour',  k(105))
  insertReturn('RV-DUP1',  F, '2 hours', k(106))
  insertReturn('RV-DUP2',  F, '1 hour',  k(106))
  insertReturn('RV-EMPTY', F, '1 hour',  k(107), { items: 0 })
  insertReturn('RV-MAX',   F, '5 hours', k(108), { attempts: 17 })
  insertReturn('RV-OLD',   F, '2 days',  k(110))
  insertReturn('RV-X',     X, '1 hour',  k(111))

  const live = await loadWorker({})

  console.log('\n— quem chama')
  const runsBeforeAuth = runCount()
  let a = await live('')
  check('sem Authorization: 401', a.status, 401)
  const ANON_KEY = jwt({ role: 'anon', iss: 'supabase', iat: 1700000000, exp: 4100000000 })
  a = await live(`Bearer ${ANON_KEY}`)
  check('com a anon key: 401', a.status, 401)
  check('chamadas recusadas não registram run', runCount(), runsBeforeAuth)

  console.log('\n— run 1')
  let r = await live()
  check('R1 run ok (200)', r.status, 200)
  check('R1 contagens', [r.body.fetched, r.body.requested, r.body.waiting, r.body.held], [1, 2, 4, 1])
  check('R1 run registrada', [lastRun().http_status, lastRun().stopped], [200, null])
  let x = row('RV-HAS')
  check('NF já existente gravada na carência, sem emitir', [x.xml === `millenium/${x.id}.xml`, x.rkey, x.saved, x.err, posts(k(101))],
    [true, returnKeyOf(k(101)), true, null, 0])
  check('XML no storage', (storage.get(`invoice-xmls/millenium/${x.id}.xml`) ?? '').includes(`<chaveAcesso>${k(101)}</chaveAcesso>`), true)
  check('stage nf_pronta', x.stage, 'nf_pronta')
  x = row('RV-EMIT')
  check('sem NF, carência vencida: trava + 1 POST', [x.requested, x.reqkey, x.xml, posts(k(102))], [true, k(102), null, 1])
  x = row('RV-GRACE')
  check('carência: consulta sem emitir nem contar', [x.requested, x.attempts, x.checked, posts(k(103)), x.stage], [false, 0, true, 0, 'carencia'])
  x = row('RV-500')
  check('erro do ERP na consulta: 1 tentativa + motivo', [x.attempts, x.err], [1, 'o ERP respondeu 500 na consulta'])
  x = row('RV-INV')
  check('NF inválida: espera com motivo', [x.attempts, /finNFe=1/.test(x.err ?? '')], [1, true])
  check('mesma chave em 2 devoluções: 1 POST só', posts(k(106)), 1)
  check('a 1ª trava', row('RV-DUP1').requested, true)
  x = row('RV-DUP2')
  check('a 2ª espera', [x.requested, x.attempts, x.err], [false, 1, 'a chave já teve a emissão pedida por outra devolução'])
  x = row('RV-MAX')
  check('teto de tentativas → falha', [x.attempts, x.stage], [18, 'falha'])
  for (const rv of ['RV-EMPTY', 'RV-OLD', 'RV-X']) {
    x = row(rv)
    check(`${rv} fora da fila: intocada`, [x.xml, x.checked, x.attempts], [null, false, 0])
  }
  check('ERP recebeu o Basic repassado', [...erp.auth], ['Basic dXN1YXJpby10ZXN0ZTpzZW5oYS1mYWxzYQ=='])

  console.log('\n— run 2 (carência de RV-GRACE vencida)')
  psql(`update returns set return_invoice_grace_from = now() - interval '11 min' where rv = 'RV-GRACE'`)
  r = await live()
  check('R2 run ok', r.status, 200)
  x = row('RV-EMIT')
  check('XML da emissão achado na run seguinte; sem 2º POST', [x.xml === `millenium/${x.id}.xml`, x.err, posts(k(102))], [true, null, 1])
  check('as 2 devoluções da mesma chave ganham a NF', [row('RV-DUP1').stage, row('RV-DUP2').stage, posts(k(106))], ['nf_pronta', 'nf_pronta', 1])
  x = row('RV-GRACE')
  check('carência vencida: emite', [x.requested, posts(k(103))], [true, 1])
  check('em falha: sai da fila', row('RV-MAX').attempts, 18)
  check('erro do ERP: 2ª tentativa', row('RV-500').attempts, 2)

  console.log('\n— piloto')
  insertReturn('RV-PILOT', F, '0', k(114))
  insertReturn('RV-NOPILOT', F, '0', k(115))
  psql(`update millenium_settings set pilot_rvs = '{RV-PILOT}'`)
  await live()
  check('RV do piloto atendida', row('RV-PILOT').stage, 'nf_pronta')
  x = row('RV-NOPILOT')
  check('RV fora do piloto: intocada', [x.xml, x.checked, x.stage], [null, false, 'sem_automacao'])
  psql(`update millenium_settings set pilot_rvs = '{}'`)

  console.log('\n— duas execuções ao mesmo tempo')
  insertReturn('RV-CONC', F, '1 hour', k(112))
  const live2 = await loadWorker({})
  await Promise.all([live(), live2()])
  check('uma emissão só', posts(k(112)), 1)
  check('travada', row('RV-CONC').requested, true)

  console.log('\n— chave corrigida durante a run')
  erp.mode.set(k(116), 'rekey')
  erp.rekey.set(k(116), k(117))
  erp.mode.set(k(118), 'rekey_wait')
  erp.rekey.set(k(118), k(119))
  insertReturn('RV-REKEY', F, '0', k(116))
  insertReturn('RV-REKEY2', F, '1 hour', k(118))
  await live()
  x = row('RV-REKEY')
  check('XML da chave antiga não é gravado', [x.xml, x.attempts], [null, 0])
  check('o arquivo da chave antiga sai do storage', storage.has(`invoice-xmls/millenium/${x.id}.xml`), false)
  x = row('RV-REKEY2')
  check('tentativa da chave antiga não é contada', [x.attempts, x.err], [0, null])
  erp.rekey.clear()

  console.log('\n— emissão recusada com 400 (a NF de devolução já existe)')
  erp.mode.set(k(120), 'sac_race')
  erp.mode.set(k(121), 'post400')
  insertReturn('RV-SAC', F, '1 hour', k(120))
  insertReturn('RV-400', F, '1 hour', k(121))
  await live()
  x = row('RV-SAC')
  check('SAC emitiu no meio: XML gravado na mesma run, 1 POST', [x.stage, x.requested, x.err, posts(k(120))], ['nf_pronta', true, null, 1])
  x = row('RV-400')
  const MSG_400 = 'o ERP recusou a emissão: "Nessa nota já está vinculada uma troca\\devolução para o produto selecionado!"; buscando o XML'
  check('400 sem NF: trava mantida + mensagem do ERP no motivo', [x.requested, x.xml, x.attempts, x.err, posts(k(121))],
    [true, null, 0, MSG_400, 1])
  await live()
  x = row('RV-400')
  check('run seguinte: só consulta, conta tentativa e mantém a mensagem', [x.attempts, x.err, posts(k(121))],
    [1, MSG_400, 1])

  console.log('\n— POST chega e o ERP não responde')
  insertReturn('RV-HANG', F, '1 hour', k(109))
  r = await live()
  x = row('RV-HANG')
  check('run interrompida (503)', [r.status, lastRun().http_status, /upstream_no_response/.test(lastRun().stopped ?? '')], [503, 503, true])
  check('trava mantida + motivo', [x.requested, /pode ter chegado/.test(x.err ?? ''), posts(k(109))], [true, true, 1])
  r = await live()
  x = row('RV-HANG')
  check('na run seguinte o GET acha a NF; nunca repete o POST', [x.stage, posts(k(109))], ['nf_pronta', 1])

  console.log('\n— ERP fora do ar')
  const before = row('RV-500').attempts
  await new Promise((resolve) => erpServer.close(resolve))
  erpServer.closeAllConnections?.()
  r = await live()
  check('run interrompida sem mexer nas devoluções', [r.status, row('RV-500').attempts], [503, before])
  check('motivo da parada', /upstream_unreachable/.test(lastRun().stopped ?? ''), true)
  check('saúde = failing', JSON.parse(psql('select millenium_health()')).status, 'failing')
  await listen(erpServer, PORTS.erp)

  console.log('\n— ensaio (MILLENIUM_DRY_RUN=1)')
  insertReturn('RV-DRY', F, '1 hour', k(113))
  const dry = await loadWorker({ MILLENIUM_DRY_RUN: '1' })
  r = await dry()
  x = row('RV-DRY')
  check('ensaio não emite nem grava', [r.body.dryRun, x.requested, x.checked, posts(k(113))], [true, false, false, 0])
  check('run de ensaio registrada', lastRun().dry_run, true)
  check('ensaio loga o que faria', logs.some((l) => l.includes('[ensaio] RV-DRY: EMITIRIA')), true)

  console.log('\n— desligada')
  psql('update millenium_settings set active = false')
  const runsBefore = runCount()
  r = await live()
  check('desligada não faz nada', [r.body.disabled, runCount()], [true, runsBefore])
  r = await dry()
  check('ensaio roda com a integração desligada', [r.body.dryRun, runCount()], [true, runsBefore + 1])
  check('ensaio desligado também não grava', [row('RV-DRY').requested, posts(k(113))], [false, 0])

  console.log(failures === 0 ? '\nTODOS OS CENÁRIOS DO WORKER PASSARAM' : `\n${failures} cenário(s) falharam`)
  if (failures > 0 && !VERBOSE) console.log(logs.join('\n'))
}

try {
  await main()
} catch (e) {
  failures++
  console.error('ERRO:', e)
  console.error(logs.join('\n'))
} finally {
  for (const s of [erpServer, relayServer, gateway]) { s.closeAllConnections?.(); s.close() }
  fs.rmSync(shimDir, { recursive: true, force: true })
  process.exit(failures === 0 ? 0 : 1)
}
