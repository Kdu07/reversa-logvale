import { describe, it, expect } from 'vitest'
import {
  MILLENIUM_PATHS,
  extractXmlFromResponse,
  extractInvoiceMeta,
  buildRelayRequest,
} from '@/supabase/functions/_shared/millenium'

// XML de NF-e mínimo, longo o suficiente (>150 chars) para passar no filtro
const XML = [
  '<nfeProc versao="4.00" xmlns="http://www.portalfiscal.inf.br/nfe">',
  '<NFe><infNFe Id="NFe35260807731253000180550010001234561000123456">',
  '<ide><nNF>123456</nNF><dhEmi>2026-08-10T14:30:00-03:00</dhEmi></ide>',
  '<emit><xNome>FOREVER LISS COSMETICOS</xNome></emit>',
  '<dest><xNome>CLIENTE DE BEZERROS - PE</xNome></dest>',
  '</infNFe></NFe></nfeProc>',
].join('')

describe('extractXmlFromResponse', () => {
  it('extrai o XML do formato array [{ xml }] com escapes de JSON', () => {
    const escaped = XML.replace(/"/g, '\\"') + '\\r\\n'
    const result = extractXmlFromResponse([{ xml: escaped }])
    expect(result).toBe(XML)
  })

  it('recorta lixo antes e depois do XML em resposta string', () => {
    const result = extractXmlFromResponse(`ok: ${XML} --fim--`)
    expect(result).toBe(XML)
  })

  it('não descarta XML legítimo contendo "erro" no conteúdo (ex.: Bezerros)', () => {
    // O robô original descartava qualquer resposta com "erro"; aqui o filtro
    // só vale quando o corpo não parece uma NF-e.
    expect(XML.toLowerCase()).toContain('erro')
    expect(extractXmlFromResponse(XML)).toBe(XML)
  })

  it('retorna null para mensagem de erro sem cara de NF-e', () => {
    const body = `{"message":"Erro ao consultar o documento solicitado. ${'x'.repeat(150)}"}`
    expect(extractXmlFromResponse(body)).toBeNull()
  })

  it('retorna null para respostas curtas', () => {
    expect(extractXmlFromResponse('<ok/>')).toBeNull()
  })

  it('retorna null para corpo sem tags', () => {
    expect(extractXmlFromResponse('a'.repeat(200))).toBeNull()
  })

  it('retorna null para null/objeto sem xml', () => {
    expect(extractXmlFromResponse(null)).toBeNull()
    expect(extractXmlFromResponse({ status: 'pending' })).toBeNull()
  })
})

describe('extractInvoiceMeta', () => {
  it('extrai nNF e dhEmi', () => {
    expect(extractInvoiceMeta(XML)).toEqual({
      nnf: '123456',
      emittedAt: '2026-08-10T14:30:00-03:00',
    })
  })

  it('retorna nulls quando as tags não existem', () => {
    expect(extractInvoiceMeta('<NFe></NFe>')).toEqual({ nnf: null, emittedAt: null })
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
