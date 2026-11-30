/**
 * 現任人員的讀取（瀏覽器端，進頁才讀、不進預渲染）。
 * 視圖 incumbent_cards 約 1,100 列，PostgREST 一次最多 1,000 列，所以是 2 次請求（每次開頁）。
 * 排序鍵 politician_id 在視圖裡唯一（一人一列），分頁才不會重複或漏人；失敗時由 withTimeoutAndRetry 重試，仍失敗就丟出去讓頁面顯示重試。
 */
import { supabasePublic as supabase } from './supabase'
import { withTimeoutAndRetry } from './retry'
import { fetchAllPages } from './fetch-all-pages'
import { mapIncumbentRow, type IncumbentRow, type RawIncumbentRow } from './incumbents'

const COLUMNS = 'politician_id, name, avatar_url, party, election_type, region, sub_region, start_date, election_id'

export async function loadIncumbents(): Promise<IncumbentRow[]> {
  const { rows, truncated } = await fetchAllPages<RawIncumbentRow>('incumbent_cards', async (from, to) => {
    const { data } = await withTimeoutAndRetry(`incumbent_cards ${from}-${to}`, (signal) =>
      supabase.from('incumbent_cards').select(COLUMNS).order('politician_id').range(from, to).abortSignal(signal).throwOnError())
    return { data: (data ?? []) as unknown as RawIncumbentRow[], error: null }
  })
  if (truncated) console.warn('[現任人員] 名單撈到上限仍是滿頁，可能不完整')
  return rows.map(mapIncumbentRow)
}
