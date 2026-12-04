/**
 * Chave de acesso da NF-e (44 dígitos) — utilitários puros, seguros no client.
 *
 * Layout (1-indexado): cUF(2) AAMM(4) CNPJ(14) mod(2) série(3) nNF(9) tpEmis(1) cNF(8) cDV(1)
 */

/** Mantém só os dígitos — a chave costuma ser colada com espaços ou pontos. */
export function normalizeAccessKey(value: string): string {
  return value.replace(/\D/g, '')
}

/**
 * Dígito verificador (módulo 11) dos 43 primeiros dígitos: pesos 2..9 da
 * direita para a esquerda; resto 0 ou 1 → DV 0, senão 11 − resto.
 */
export function accessKeyCheckDigit(first43: string): number {
  let sum    = 0
  let weight = 2
  for (let i = first43.length - 1; i >= 0; i--) {
    sum += Number(first43[i]) * weight
    weight = weight === 9 ? 2 : weight + 1
  }
  const rest = sum % 11
  return rest < 2 ? 0 : 11 - rest
}

/** 44 dígitos com DV válido — pega erro de digitação antes de gravar. */
export function isValidAccessKey(key: string): boolean {
  if (!/^\d{44}$/.test(key)) return false
  return accessKeyCheckDigit(key.slice(0, 43)) === Number(key[43])
}

/** CNPJ do emitente codificado na chave (posições 7–20). */
export function accessKeyEmitterCnpj(key: string): string {
  return key.slice(6, 20)
}

/**
 * Número da NF (nNF, posições 26–34) sem os zeros à esquerda — o que aparece
 * no DANFE. `null` se não for uma chave de 44 dígitos.
 */
export function accessKeyInvoiceNumber(key: string | null | undefined): string | null {
  if (!key || !/^\d{44}$/.test(key)) return null
  return String(parseInt(key.slice(25, 34), 10))
}

/**
 * Padrões SQL `LIKE` (um por posição possível) que casam as chaves de acesso
 * cujo nNF (posições 26–34, sem os zeros à esquerda) **contém** o número
 * digitado — "234" acha a NF 12345; "000780" e "7.80" valem como "780".
 * Lista vazia quando o texto não tem um número de NF válido (vazio, zero ou > 9 dígitos).
 */
export function invoiceNumberLikePatterns(input: string | null | undefined): string[] {
  const digits = normalizeAccessKey(input ?? '').replace(/^0+/, '')
  if (!digits || digits.length > 9) return []
  const patterns: string[] = []
  for (let offset = 0; offset + digits.length <= 9; offset++) {
    const after = 9 - offset - digits.length
    patterns.push(`${'_'.repeat(25 + offset)}${digits}${'_'.repeat(after)}%`)
  }
  return patterns
}
