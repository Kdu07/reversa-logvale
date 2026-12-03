'use server'

import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { getCurrentUser } from '@/lib/supabase/get-current-user'
import { isSuperUser } from '@/lib/auth/super'
import { buildSignedUrlMap } from '@/lib/supabase/storage'
import { dayBoundaryIso } from '@/lib/reports/period'
import { notForeverFlowFilter } from '@/lib/forever-flow'
import { readForeverSettings } from '@/lib/forever-settings'
import type { ItemConditionFilter } from '@/lib/operator-home'
import type { ReturnStatus, ReturnDecision, IdentifierType, DecisionSource } from '@/types'

export interface MyReturnRow {
  id:                   string
  rv:                   string
  status:               ReturnStatus
  decision:             ReturnDecision | null
  decidedByType:        DecisionSource | null
  /** Operador que decidiu (fluxo Forever, `decidedByType = 'operator'`). */
  deciderName:          string | null
  receivedAt:           string
  decidedAt:            string | null
  processedAt:          string | null
  depositorName:        string | null
  /** Quem recebeu — preenchido só no escopo `pending` (no `mine` é o próprio). */
  operatorName:         string | null
  finalCustomerName:    string | null
  identifierType:       IdentifierType
  accessKey:            string | null
  postalCode:           string | null
  logisticsCode:        string | null
  illegibleToken:       string | null
  itemCount:            number
  /** Estado no recebimento: null = não avaliado, 0 = Bom, >0 = itens avariados. */
  damagedItemCount: number | null
  /** Produto não corresponde à NF (migration 024): quantos itens · o que veio. */
  mismatchedItemCount: number | null
  mismatchDescription: string | null
  returnInvoiceXmlPath: string | null
  /** Etiqueta da decisão Reenvio (PDF em `reship-files`). */
  reshipLabelPath:      string | null
  /** DANFE anexada no Reenvio (PDF em `reship-files`). */
  reshipDanfePath:      string | null
  boxPhotoUrls:         string[]
  itemPhotoUrls:        string[]
}

/**
 * `mine` = recebidas por este operador (padrão); `pending` = todas as que
 * aguardam decisão do cliente, de qualquer operador — para o operador poder
 * editá-las. O fluxo Forever (030) fica fora de `pending`: quem decide é o
 * operador, na aba Forever (que também edita).
 */
export type MyReturnsScope = 'mine' | 'pending'

export interface GetMyReturnsFilters {
  scope?:       MyReturnsScope
  rv?:          string
  depositorId?: string
  from?:        string  // YYYY-MM-DD (início do período, inclusivo)
  to?:          string  // YYYY-MM-DD (fim do período, inclusivo)
  /** Estado no recebimento: Bom / Avaria / Caixa vazia / Produto não corresponde. */
  condition?:   ItemConditionFilter
  /** Só devoluções ainda sem chave de acesso da NF de origem. */
  withoutKey?:  boolean
  page?:        number
}

type RawPhoto = { photo_type: string; storage_path: string; position: number }

const PAGE_SIZE = 50

export async function getMyReturnsAction(
  filters: GetMyReturnsFilters = {},
): Promise<{ rows: MyReturnRow[]; total: number } | { error: string }> {
  try {
    const user = await getCurrentUser()
    if (user.profile.role !== 'operator' && !isSuperUser(user)) return { error: 'Acesso negado' }

    const supabase = createClient()
    const page     = Math.max(1, filters.page ?? 1)
    const offset   = (page - 1) * PAGE_SIZE

    let query = supabase
      .from('returns')
      .select(
        `id, rv, status, decision, decided_by_type, decided_by, received_at, decided_at, processed_at,
         received_by, identifier_type, access_key, postal_code, logistics_code, illegible_token, item_count, damaged_item_count, mismatched_item_count, mismatch_description,
         return_invoice_xml_url, reship_label_url, reship_danfe_url, final_customer_name,
         depositors!depositor_id(razao_social),
         return_photos(photo_type, storage_path, position)`,
        { count: 'exact' },
      )
      .order('received_at', { ascending: false })
      .range(offset, offset + PAGE_SIZE - 1)

    const pendingScope = filters.scope === 'pending'
    if (pendingScope) {
      query = query.eq('status', 'awaiting_decision')
      const notForever = notForeverFlowFilter(await readForeverSettings(supabase))
      if (notForever) query = query.or(notForever)
    } else {
      query = query.eq('received_by', user.id)
    }

    if (filters.rv)          query = query.ilike('rv', `%${filters.rv}%`)
    if (filters.depositorId) query = query.eq('depositor_id', filters.depositorId)

    // Produto não corresponde também grava damaged_item_count = 0 — fora de "Bom".
    if (filters.condition === 'good') {
      query = query.eq('damaged_item_count', 0).gt('item_count', 0).is('mismatched_item_count', null)
    }
    if (filters.condition === 'damaged')    query = query.gt('damaged_item_count', 0)
    if (filters.condition === 'empty')      query = query.eq('item_count', 0)
    if (filters.condition === 'mismatched') query = query.gt('mismatched_item_count', 0)
    if (filters.withoutKey)              query = query.is('access_key', null)

    // Dias civis de São Paulo — os mesmos períodos dos contadores da visão geral.
    const fromIso = filters.from ? dayBoundaryIso(filters.from, 'start') : null
    const toIso   = filters.to   ? dayBoundaryIso(filters.to,   'end')   : null
    if (fromIso) query = query.gte('received_at', fromIso)
    if (toIso)   query = query.lte('received_at', toIso)

    const { data, count, error } = await query
    if (error) return { error: error.message }

    const boxPaths:  string[] = []
    const itemPaths: string[] = []
    const photosByReturn = new Map<string, { box: RawPhoto[]; item: RawPhoto[] }>()
    for (const r of data ?? []) {
      const photos = (r.return_photos as unknown as RawPhoto[]) ?? []
      const box  = photos.filter((p) => p.photo_type === 'box').sort((a, b) => a.position - b.position)
      const item = photos.filter((p) => p.photo_type === 'item').sort((a, b) => a.position - b.position)
      photosByReturn.set(r.id, { box, item })
      box.forEach((p)  => boxPaths.push(p.storage_path))
      item.forEach((p) => itemPaths.push(p.storage_path))
    }

    // XMLs/DANFEs são assinados on-click pelo DownloadXmlButton; só as fotos entram no batch.
    const [boxMap, itemMap] = await Promise.all([
      buildSignedUrlMap(supabase, 'box-photos',  boxPaths),
      buildSignedUrlMap(supabase, 'item-photos', itemPaths),
    ])

    // Operador não lê o profile dos colegas (RLS) — nomes via service role:
    // quem recebeu (escopo `pending`) e o operador que decidiu (fluxo Forever).
    const operatorNames = new Map<string, string>()
    const nameIds = new Set<string>()
    for (const r of data ?? []) {
      if (pendingScope && r.received_by) nameIds.add(r.received_by as string)
      if (r.decided_by_type === 'operator' && r.decided_by) nameIds.add(r.decided_by as string)
    }
    if (nameIds.size > 0) {
      const ids = Array.from(nameIds)
      const { data: profiles } = await createAdminClient()
        .from('profiles')
        .select('id, full_name')
        .in('id', ids)
      for (const p of (profiles ?? []) as { id: string; full_name: string }[]) operatorNames.set(p.id, p.full_name)
    }

    const rows: MyReturnRow[] = (data ?? []).map((r) => {
      const photos = photosByReturn.get(r.id) ?? { box: [], item: [] }
      return {
        id:                   r.id,
        rv:                   r.rv,
        status:               r.status as ReturnStatus,
        decision:             r.decision as ReturnDecision | null,
        decidedByType:        r.decided_by_type as DecisionSource | null,
        deciderName:          r.decided_by_type === 'operator' ? operatorNames.get(r.decided_by as string) ?? null : null,
        receivedAt:           r.received_at,
        decidedAt:            r.decided_at,
        processedAt:          r.processed_at,
        depositorName:        (r.depositors as unknown as { razao_social: string } | null)?.razao_social ?? null,
        operatorName:         pendingScope ? operatorNames.get(r.received_by as string) ?? null : null,
        finalCustomerName:    r.final_customer_name ?? null,
        identifierType:       r.identifier_type as IdentifierType,
        accessKey:            r.access_key,
        postalCode:           r.postal_code,
        logisticsCode:        r.logistics_code,
        illegibleToken:       r.illegible_token,
        itemCount:            r.item_count,
        damagedItemCount: r.damaged_item_count ?? null,
        mismatchedItemCount: r.mismatched_item_count ?? null,
        mismatchDescription: r.mismatch_description ?? null,
        returnInvoiceXmlPath: r.return_invoice_xml_url ?? null,
        reshipLabelPath:      r.reship_label_url       ?? null,
        reshipDanfePath:      r.reship_danfe_url       ?? null,
        boxPhotoUrls:         photos.box.map((p)  => boxMap.get(p.storage_path)  ?? '').filter(Boolean),
        itemPhotoUrls:        photos.item.map((p) => itemMap.get(p.storage_path) ?? '').filter(Boolean),
      }
    })

    return { rows, total: count ?? 0 }
  } catch (err) {
    return { error: err instanceof Error ? err.message : 'Erro interno' }
  }
}

export interface MyReturnDepositor {
  id:   string
  name: string
}

/** Depositantes distintos das devoluções do escopo (para o filtro). */
export async function getMyReturnDepositorsAction(
  scope: MyReturnsScope = 'mine',
): Promise<MyReturnDepositor[]> {
  try {
    const user = await getCurrentUser()
    if (user.profile.role !== 'operator' && !isSuperUser(user)) return []

    const supabase = createClient()
    let query = supabase
      .from('returns')
      .select('depositor_id, depositors!depositor_id(razao_social)')
      .not('depositor_id', 'is', null)
    if (scope === 'pending') {
      query = query.eq('status', 'awaiting_decision')
      const notForever = notForeverFlowFilter(await readForeverSettings(supabase))
      if (notForever) query = query.or(notForever)
    } else {
      query = query.eq('received_by', user.id)
    }
    const { data, error } = await query
    if (error) return []

    const byId = new Map<string, string>()
    for (const r of data ?? []) {
      const id   = r.depositor_id as string | null
      const name = (r.depositors as unknown as { razao_social: string } | null)?.razao_social
      if (id && name && !byId.has(id)) byId.set(id, name)
    }

    return Array.from(byId, ([id, name]) => ({ id, name })).sort((a, b) =>
      a.name.localeCompare(b.name, 'pt-BR'),
    )
  } catch {
    return []
  }
}
