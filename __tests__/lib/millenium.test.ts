import { describe, it, expect } from 'vitest'
import {
  GRACE_REASON,
  MILLENIUM_PATHS,
  WAITING_XML_REASON,
  buildRelayRequest,
  classifyRelayResponse,
  erpErrorMessage,
  extractInvoiceMeta,
  extractXmlCandidates,
  interpretConsulta,
  ALREADY_ISSUED_REASON,
  interpretIssuance,
  isMilleniumInvoicePath,
  issuanceFollowUp,
  isServiceRoleRequest,
  milleniumInvoicePath,
  parseConsultaResponse,
  planNextStep,
  shortReason,
} from '@/supabase/functions/_shared/millenium'

const ORIGIN_KEY = '35260807731253000180550010001234561000123456'
const RETURN_KEY = '35260907731253000180550020000098761000098765'

/**
 * nfeProc de devolução (finNFe 4) autorizada, referenciando a NF original —
 * por padrão no cabeçalho (<NFref><refNFe>); com `itemRefs`, sem NFref e com a
 * chave em cada item (<det><DFeReferenciado><chaveAcesso>), como o ERP Forever
 * emite hoje (NT 2025.002).
 */
function nfeProc(opts: {
  key?: string; nnf?: string; finNFe?: string; cStat?: string | null; ref?: string; itemRefs?: string[]
} = {}) {
  const nfref = opts.itemRefs ? '' : `<NFref><refNFe>${opts.ref ?? ORIGIN_KEY}</refNFe></NFref>`
  const dets = (opts.itemRefs ?? []).map((k, i) =>
    `<det nItem="${i + 1}"><prod><cProd>P${i + 1}</cProd></prod>` +
    `<DFeReferenciado><chaveAcesso>${k}</chaveAcesso><nItem>${i + 1}</nItem></DFeReferenciado></det>`,
  ).join('')
  const prot = opts.cStat === null
    ? ''
    : `<protNFe versao="4.00"><infProt><chNFe>${opts.key ?? RETURN_KEY}</chNFe><cStat>${opts.cStat ?? '100'}</cStat></infProt></protNFe>`
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<nfeProc versao="4.00" xmlns="http://www.portalfiscal.inf.br/nfe">',
    `<NFe><infNFe Id="NFe${opts.key ?? RETURN_KEY}" versao="4.00">`,
    `<ide><nNF>${opts.nnf ?? '9876'}</nNF><dhEmi>2026-12-10T14:30:00-03:00</dhEmi>`,
    `<finNFe>${opts.finNFe ?? '4'}</finNFe>${nfref}</ide>`,
    '<emit><xNome>FOREVER LISS COSMETICOS</xNome></emit>',
    '<dest><xNome>CLIENTE DE BEZERROS - PE</xNome></dest>',
    dets,
    '</infNFe></NFe>',
    prot,
    '</nfeProc>',
  ].join('')
}
const XML = nfeProc()

describe('extractXmlCandidates', () => {
  it('lê o formato OData real ({ odata.count, value: [{ xml }] }) sem alterar o XML', () => {
    expect(extractXmlCandidates({ 'odata.count': 1, value: [{ xml: XML }] })).toEqual([XML])
  })

  it('devolve um candidato por NF quando o OData traz mais de uma (nunca cola as duas)', () => {
    const other = nfeProc({ key: RETURN_KEY.replace(/5$/, '6'), nnf: '9877' })
    expect(extractXmlCandidates({ 'odata.count': 2, value: [{ xml: XML }, { xml: other }] })).toEqual([XML, other])
  })

  it('OData vazio = nenhuma NF', () => {
    expect(extractXmlCandidates({ 'odata.count': 0, value: [] })).toEqual([])
  })

  it('aceita a chave "XML" em maiúsculas', () => {
    expect(extractXmlCandidates({ value: [{ XML }] })).toEqual([XML])
  })

  it('desfaz escapes de JSON quando o XML veio escapado (formato do robô antigo)', () => {
    const escaped = XML.replace(/"/g, '\\"') + '\\r\\n'
    expect(extractXmlCandidates([{ xml: escaped }])).toEqual([XML])
  })

  it('não mexe em barras invertidas de um XML normal (conteúdo assinado)', () => {
    const withBackslash = XML.replace('BEZERROS', 'BEZERROS \\n BLOCO B')
    expect(extractXmlCandidates({ value: [{ xml: withBackslash }] })).toEqual([withBackslash])
  })

  it('recorta lixo antes e depois do XML em resposta texto', () => {
    expect(extractXmlCandidates(`ok: ${XML} --fim--`)).toEqual([XML])
  })

  it('mensagem de erro, texto sem tags e respostas curtas não são NF', () => {
    expect(extractXmlCandidates('{"message":"Erro ao consultar o documento"}')).toEqual([])
    expect(extractXmlCandidates('a'.repeat(200))).toEqual([])
    expect(extractXmlCandidates('<ok/>')).toEqual([])
    expect(extractXmlCandidates(null)).toEqual([])
    expect(extractXmlCandidates({ status: 'pending' })).toEqual([])
  })
})

describe('extractInvoiceMeta', () => {
  it('extrai número, emissão, chave, finalidade, protocolo e referências', () => {
    expect(extractInvoiceMeta(XML)).toEqual({
      nnf: '9876',
      emittedAt: '2026-12-10T14:30:00-03:00',
      invoiceKey: RETURN_KEY,
      finNFe: '4',
      cStat: '100',
      referencedKeys: [ORIGIN_KEY],
    })
  })

  it('lê a referência por item (DFeReferenciado), sem repetir a chave de cada item', () => {
    const xml = nfeProc({ itemRefs: [ORIGIN_KEY, ORIGIN_KEY, ORIGIN_KEY, ORIGIN_KEY] })
    expect(xml).not.toContain('<NFref>')
    expect(extractInvoiceMeta(xml).referencedKeys).toEqual([ORIGIN_KEY])
  })

  it('junta as duas formas de referência', () => {
    const xml = nfeProc({ itemRefs: [RETURN_KEY] }).replace('</finNFe>', `</finNFe><NFref><refNFe>${ORIGIN_KEY}</refNFe></NFref>`)
    expect(extractInvoiceMeta(xml).referencedKeys).toEqual([ORIGIN_KEY, RETURN_KEY])
  })

  it('chaveAcesso fora de DFeReferenciado não conta como referência', () => {
    const xml = nfeProc({ itemRefs: [] }).replace('</infNFe>', `<outro><chaveAcesso>${ORIGIN_KEY}</chaveAcesso></outro></infNFe>`)
    expect(extractInvoiceMeta(xml).referencedKeys).toEqual([])
  })

  it('retorna vazios quando as tags não existem', () => {
    expect(extractInvoiceMeta('<NFe></NFe>')).toEqual({
      nnf: null, emittedAt: null, invoiceKey: null, finNFe: null, cStat: null, referencedKeys: [],
    })
  })
})

describe('parseConsultaResponse', () => {
  it('found: devolução autorizada que referencia a chave', () => {
    const r = parseConsultaResponse({ value: [{ xml: XML }] }, ORIGIN_KEY)
    expect(r).toMatchObject({ kind: 'found', xml: XML, meta: { invoiceKey: RETURN_KEY } })
  })

  it('found: NF que referencia a chave só nos itens (formato real do ERP Forever)', () => {
    const xml = nfeProc({ itemRefs: [ORIGIN_KEY, ORIGIN_KEY] })
    expect(parseConsultaResponse({ 'odata.count': 1, value: [{ xml }] }, ORIGIN_KEY)).toMatchObject({ kind: 'found', xml })
  })

  it('absent: a resposta real do ERP para chave sem NFd (count 1 com xml null, 2026-12-07)', () => {
    // Se isto deixar de ser "absent", o worker nunca mais emite — nem avisa
    expect(parseConsultaResponse({ 'odata.count': 1, value: [{ xml: null }] }, ORIGIN_KEY)).toEqual({ kind: 'absent' })
  })

  it('invalid: itens que referenciam outra NF', () => {
    const xml = nfeProc({ itemRefs: ['1'.repeat(44)] })
    expect(parseConsultaResponse({ value: [{ xml }] }, ORIGIN_KEY).kind).toBe('invalid')
  })

  it('absent: o ERP respondeu sem NF', () => {
    expect(parseConsultaResponse({ 'odata.count': 0, value: [] }, ORIGIN_KEY)).toEqual({ kind: 'absent' })
  })

  it('invalid: NF de outra chave original', () => {
    const r = parseConsultaResponse({ value: [{ xml: XML }] }, '1'.repeat(44))
    expect(r).toEqual({ kind: 'invalid', reason: 'a NF não referencia a chave de acesso da devolução' })
  })

  it('invalid: não é devolução (finNFe != 4)', () => {
    const r = parseConsultaResponse(nfeProc({ finNFe: '1' }), ORIGIN_KEY)
    expect(r.kind).toBe('invalid')
  })

  it('invalid: ainda sem protocolo ou rejeitada', () => {
    expect(parseConsultaResponse(nfeProc({ cStat: null }), ORIGIN_KEY).kind).toBe('invalid')
    expect(parseConsultaResponse(nfeProc({ cStat: '204' }), ORIGIN_KEY).kind).toBe('invalid')
  })

  it('aceita autorização fora de prazo (cStat 150)', () => {
    expect(parseConsultaResponse(nfeProc({ cStat: '150' }), ORIGIN_KEY).kind).toBe('found')
  })

  it('invalid: duas devoluções autorizadas para a mesma chave — não escolhe sozinho', () => {
    const other = nfeProc({ key: RETURN_KEY.replace(/5$/, '6'), nnf: '9877' })
    const r = parseConsultaResponse({ value: [{ xml: XML }, { xml: other }] }, ORIGIN_KEY)
    expect(r.kind).toBe('invalid')
  })

  it('fica com a única válida quando a outra não serve', () => {
    const rejected = nfeProc({ key: RETURN_KEY.replace(/5$/, '6'), cStat: '204' })
    const r = parseConsultaResponse({ value: [{ xml: rejected }, { xml: XML }] }, ORIGIN_KEY)
    expect(r).toMatchObject({ kind: 'found', xml: XML })
  })

  it('invalid: duas NF-e coladas num bloco só (fallback de texto)', () => {
    const r = parseConsultaResponse(`${XML}${nfeProc({ nnf: '1' })}`, ORIGIN_KEY)
    expect(r).toEqual({ kind: 'invalid', reason: 'resposta com mais de uma NF-e no mesmo bloco' })
  })
})

describe('caminho do XML no storage', () => {
  it('usa o id da devolução, não a chave de acesso (não adivinhável)', () => {
    expect(milleniumInvoicePath('5f0c6a8e-1111-4222-8333-944455556666')).toBe(
      'millenium/5f0c6a8e-1111-4222-8333-944455556666.xml',
    )
  })

  it('distingue o XML da integração do anexado pelo cliente', () => {
    expect(isMilleniumInvoicePath('millenium/abc.xml')).toBe(true)
    expect(isMilleniumInvoicePath('decisions/abc/1.xml')).toBe(false)
    expect(isMilleniumInvoicePath(null)).toBe(false)
  })
})

describe('classifyRelayResponse', () => {
  it('sem X-Relay-Error a resposta é do ERP, qualquer que seja o status', () => {
    expect(classifyRelayResponse(502, null)).toEqual({ kind: 'response', status: 502 })
    expect(classifyRelayResponse(200, null)).toEqual({ kind: 'response', status: 200 })
  })

  it.each(['upstream_unreachable', 'unauthorized', 'bad_path', 'bad_method', 'body_too_large'])(
    '%s: certeza de que não chegou ao ERP',
    (code) => {
      expect(classifyRelayResponse(502, code).kind).toBe('not_delivered')
    },
  )

  it('upstream_no_response (e erro desconhecido): pode ter chegado', () => {
    expect(classifyRelayResponse(504, 'upstream_no_response').kind).toBe('unknown')
    expect(classifyRelayResponse(500, 'algo_novo').kind).toBe('unknown')
  })
})

describe('interpretConsulta', () => {
  const ok = { kind: 'response', status: 200 } as const

  it('relay/ERP fora ou credencial recusada encerram a run', () => {
    expect(interpretConsulta({ kind: 'unknown', reason: 'x' }, null, ORIGIN_KEY).kind).toBe('abort')
    expect(interpretConsulta({ kind: 'not_delivered', reason: 'x' }, null, ORIGIN_KEY).kind).toBe('abort')
    for (const status of [401, 403, 502, 503, 504]) {
      expect(interpretConsulta({ kind: 'response', status }, '', ORIGIN_KEY).kind).toBe('abort')
    }
  })

  it('outros erros do ERP valem só para esta chave', () => {
    expect(interpretConsulta({ kind: 'response', status: 500 }, 'falhou', ORIGIN_KEY)).toEqual({
      kind: 'erp_error', status: 500,
    })
  })

  it('2xx é lido como resposta da consulta', () => {
    expect(interpretConsulta(ok, { value: [] }, ORIGIN_KEY)).toEqual({ kind: 'absent' })
    expect(interpretConsulta(ok, { value: [{ xml: XML }] }, ORIGIN_KEY).kind).toBe('found')
  })
})

describe('planNextStep', () => {
  // emissionAt vem da view returns_millenium (carência configurada no banco)
  const emissionAt = '2026-12-16T12:10:00.000Z'
  const afterGrace = new Date(Date.parse(emissionAt) + 60_000)
  const inGrace = new Date(Date.parse(emissionAt) - 60_000)
  const plan = (
    verdict: Parameters<typeof planNextStep>[0]['verdict'],
    requestedAt: string | null,
    now = afterGrace,
    at = emissionAt,
  ) => planNextStep({ verdict, requestedAt, emissionAt: at, now })

  it('XML encontrado → grava, mesmo dentro da carência (no ERP da Forever a NF já existe)', () => {
    const found = parseConsultaResponse(XML, ORIGIN_KEY)
    expect(plan(found, null).type).toBe('persist')
    expect(plan(found, null, inGrace).type).toBe('persist')
  })

  it('ERP confirmou que não há NF, nunca travada, carência vencida → emite', () => {
    expect(plan({ kind: 'absent' }, null)).toEqual({ type: 'request' })
    expect(plan({ kind: 'absent' }, null, new Date(emissionAt))).toEqual({ type: 'request' })
  })

  it('dentro da carência → segura, sem emitir nem contar tentativa', () => {
    expect(plan({ kind: 'absent' }, null, inGrace)).toEqual({ type: 'hold', reason: GRACE_REASON })
  })

  it('fim da carência ilegível → segura (nunca libera a emissão)', () => {
    expect(plan({ kind: 'absent' }, null, afterGrace, 'não é data').type).toBe('hold')
  })

  it('já travada → só espera o XML (nunca emite de novo)', () => {
    expect(plan({ kind: 'absent' }, '2026-12-16T12:40:00.000Z')).toEqual({ type: 'wait', reason: WAITING_XML_REASON })
  })

  it('consulta com erro do ERP → espera, sem emitir', () => {
    expect(plan({ kind: 'erp_error', status: 500 }, null).type).toBe('wait')
  })

  it('NF inválida no ERP → espera, sem emitir por cima', () => {
    expect(plan({ kind: 'invalid', reason: 'cStat=204' }, null).type).toBe('wait')
  })
})

describe('shortReason', () => {
  it('uma linha só, sem espaços sobrando', () => {
    expect(shortReason('  o ERP\n respondeu   500  ')).toBe('o ERP respondeu 500')
  })

  it('corta no teto, com reticências', () => {
    const r = shortReason('x'.repeat(250))
    expect(r).toHaveLength(200)
    expect(r.endsWith('…')).toBe(true)
  })
})

describe('issuanceFollowUp', () => {
  it('2xx: emissão aceita, sem motivo; espera a próxima run (a NF ainda vai à Sefaz)', () => {
    expect(issuanceFollowUp(200)).toEqual({ reason: null, consultNow: false })
    expect(issuanceFollowUp(202)).toEqual({ reason: null, consultNow: false })
  })

  it('400: a NF de devolução já existe — consulta o XML na hora', () => {
    expect(issuanceFollowUp(400)).toEqual({ reason: ALREADY_ISSUED_REASON, consultNow: true })
  })

  it('outros status ficam como motivo e esperam a próxima run', () => {
    expect(issuanceFollowUp(500)).toEqual({ reason: 'o ERP respondeu 500 ao pedido de emissão', consultNow: false })
    expect(issuanceFollowUp(422)).toEqual({ reason: 'o ERP respondeu 422 ao pedido de emissão', consultNow: false })
  })

  it('com a mensagem do ERP, o motivo mostra o que ele respondeu', () => {
    expect(issuanceFollowUp(400, 'Nessa nota já está vinculada uma troca')).toEqual({
      reason: 'o ERP recusou a emissão: "Nessa nota já está vinculada uma troca"; buscando o XML',
      consultNow: true,
    })
    expect(issuanceFollowUp(500, 'Access violation')).toEqual({
      reason: 'o ERP respondeu 500 ao pedido de emissão: "Access violation"',
      consultNow: false,
    })
    expect(issuanceFollowUp(200, 'ignorada')).toEqual({ reason: null, consultNow: false })
  })
})

describe('erpErrorMessage', () => {
  // Corpo real do 400 de 2026-12-08 (RV21290), depois do JSON.parse
  const REAL_400 = {
    error: {
      code: 400,
      message: {
        lang: 'en-us',
        value:
          'Remote Call Error:(MILLENIUM!TRQ_FACIL.CHAMADOS.DEVOLUCAOINTEGRAL) (EValidationError) \r\n' +
          'Nessa nota já está vinculada uma troca\\devolução para o produto selecionado!',
      },
    },
  }

  it('tira o prefixo técnico e deixa só a mensagem', () => {
    expect(erpErrorMessage(REAL_400)).toBe(
      'Nessa nota já está vinculada uma troca\\devolução para o produto selecionado!',
    )
  })

  it('aceita message como texto direto', () => {
    expect(erpErrorMessage({ error: { code: 500, message: 'Erro interno' } })).toBe('Erro interno')
  })

  it('esconde CPF, chave, telefone e e-mail', () => {
    const msg = erpErrorMessage({
      error: { message: { value: 'Cliente 123.456.789-09 (ana@x.com) chave 35260807731253000180550010001234561000123456 item 12' } },
    })
    expect(msg).toBe('Cliente … … chave … item 12')
  })

  it('corpo fora do envelope, vazio ou sem mensagem → null', () => {
    expect(erpErrorMessage(null)).toBeNull()
    expect(erpErrorMessage('texto cru')).toBeNull()
    expect(erpErrorMessage({ 'odata.count': 1, value: [] })).toBeNull()
    expect(erpErrorMessage({ error: { code: 400 } })).toBeNull()
    expect(erpErrorMessage({ error: { message: { value: 'Remote Call Error:(X) (EValidationError)  ' } } })).toBeNull()
  })

  it('mensagem longa é cortada', () => {
    const msg = erpErrorMessage({ error: { message: 'a'.repeat(300) } })!
    expect(msg).toHaveLength(140)
    expect(msg.endsWith('…')).toBe(true)
  })
})

describe('interpretIssuance', () => {
  it('ERP respondeu (qualquer status, exceto credencial) → entregue, trava fica', () => {
    expect(interpretIssuance({ kind: 'response', status: 200 })).toEqual({ kind: 'delivered', status: 200 })
    expect(interpretIssuance({ kind: 'response', status: 500 })).toEqual({ kind: 'delivered', status: 500 })
  })

  it('credencial recusada pelo ERP → não entregue', () => {
    expect(interpretIssuance({ kind: 'response', status: 401 }).kind).toBe('not_delivered')
  })

  it('repassa o "não chegou" e o "pode ter chegado" do relay', () => {
    expect(interpretIssuance({ kind: 'not_delivered', reason: 'x' }).kind).toBe('not_delivered')
    expect(interpretIssuance({ kind: 'unknown', reason: 'x' }).kind).toBe('unknown')
  })
})

describe('buildRelayRequest', () => {
  const cfg = {
    relayUrl: 'https://relay.logvale.com.br/',
    relayToken: 'tok-123',
    basicAuth: 'dXNlcjpwYXNz',
  }

  it('monta a chamada ao relay com método/path do ERP em headers', () => {
    const req = buildRelayRequest(cfg, {
      method: 'GET',
      path: MILLENIUM_PATHS.consultaXmlDev,
      idnfe: '3'.repeat(44),
    })
    expect(req.url).toBe('https://relay.logvale.com.br/forward')
    expect(req.method).toBe('POST')
    expect(req.headers['X-Relay-Token']).toBe('tok-123')
    expect(req.headers['X-Target-Method']).toBe('GET')
    expect(req.headers['X-Target-Path']).toBe('/api/MILLENIUM!TRQ_FACIL.MOVIMENTACAO.CONSULTAXMLDEV')
    expect(req.body).toBe(JSON.stringify({ IDNFE: '3'.repeat(44) }))
  })

  it('prefixa "Basic " quando a credencial é só o base64', () => {
    const req = buildRelayRequest(cfg, { method: 'POST', path: MILLENIUM_PATHS.devolucaoIntegral, idnfe: 'x' })
    expect(req.headers.Authorization).toBe('Basic dXNlcjpwYXNz')
  })

  it('mantém o header completo quando já vem com "Basic "', () => {
    const req = buildRelayRequest(
      { ...cfg, basicAuth: 'Basic abc123' },
      { method: 'POST', path: MILLENIUM_PATHS.devolucaoIntegral, idnfe: 'x' },
    )
    expect(req.headers.Authorization).toBe('Basic abc123')
  })
})

describe('isServiceRoleRequest', () => {
  const KEY = 'eyJhbGciOiJIUzI1NiJ9.service.role'

  it('aceita só o Bearer com a service role', () => {
    expect(isServiceRoleRequest(`Bearer ${KEY}`, KEY)).toBe(true)
    expect(isServiceRoleRequest(`bearer ${KEY}`, KEY)).toBe(true)
  })

  it('recusa a anon key, outro token, prefixo ou sufixo da chave', () => {
    expect(isServiceRoleRequest('Bearer eyJhbGciOiJIUzI1NiJ9.anon.key', KEY)).toBe(false)
    expect(isServiceRoleRequest(`Bearer ${KEY.slice(0, -1)}`, KEY)).toBe(false)
    expect(isServiceRoleRequest(`Bearer ${KEY}x`, KEY)).toBe(false)
    expect(isServiceRoleRequest(KEY, KEY)).toBe(false)
  })

  it('recusa sem header ou sem a chave configurada', () => {
    expect(isServiceRoleRequest(null, KEY)).toBe(false)
    expect(isServiceRoleRequest('', KEY)).toBe(false)
    expect(isServiceRoleRequest('Bearer ', '')).toBe(false)
    expect(isServiceRoleRequest('Bearer x', '')).toBe(false)
    expect(isServiceRoleRequest('Bearer x', '', '')).toBe(false)
  })

  it('aceita a chave do cron (MILLENIUM_CRON_KEY) quando difere da injetada', () => {
    const CRON = 'eyJhbGciOiJIUzI1NiJ9.legacy.service'
    expect(isServiceRoleRequest(`Bearer ${CRON}`, KEY, CRON)).toBe(true)
    expect(isServiceRoleRequest(`Bearer ${KEY}`, KEY, CRON)).toBe(true)
    expect(isServiceRoleRequest(`Bearer ${CRON}`, KEY, '')).toBe(false)
    expect(isServiceRoleRequest('Bearer eyJhbGciOiJIUzI1NiJ9.anon.key', KEY, CRON)).toBe(false)
  })
})
