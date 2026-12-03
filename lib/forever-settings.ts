import type { SupabaseClient } from '@supabase/supabase-js'
import type { ForeverSettings } from '@/lib/forever-flow'

/**
 * Lê `millenium_settings` (linha única, legível por qualquer autenticado).
 * Erro ou tabela ausente (migration 028 ainda não aplicada) → `null`, e a
 * interface do fluxo Forever simplesmente não aparece.
 */
export async function readForeverSettings(
  supabase: Pick<SupabaseClient, 'from'>,
): Promise<ForeverSettings | null> {
  try {
    const { data, error } = await supabase
      .from('millenium_settings')
      .select('active, grace_minutes, max_attempts')
      .maybeSingle()
    if (error || !data) return null
    return {
      active:       data.active === true,
      graceMinutes: Number(data.grace_minutes),
      maxAttempts:  Number(data.max_attempts),
    }
  } catch {
    return null
  }
}
