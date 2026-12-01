/**
 * 現任人員的讀取。整份名單是瀏覽器端進頁才讀；預渲染只讀首屏那一組（loadIncumbentPreview）。
 * 視圖 incumbent_cards 約 1,140 列，PostgREST 一次最多 1,000 列，所以整份是 2 次請求（每次開頁）。
 * 排序鍵 politician_id 在視圖裡唯一（一人一列），分頁才不會重複或漏人；失敗時由 withTimeoutAndRetry 重試，仍失敗就丟出去讓頁面顯示重試。
 */
import { supabasePublic as supabase } from './supabase'
import { withTimeoutAndRetry } from './retry'
import { fetchAllPages } from './fetch-all-pages'
import { INCUMBENT_PREVIEW_TYPES, mapIncumbentRow, type IncumbentRow, type RawIncumbentRow } from './incumbents'

/**
 * 整張視圖的欄位都要（它本來就只有人物卡用的欄）。用 * 而不是列欄名：新欄位（position）的 migration 還沒套上時，
 * 列欄名會讓整個查詢失敗，用 * 讀舊視圖照樣能畫。
 */
const COLUMNS = '*'

/** 建置端用：預渲染那一頁的首屏名單（最上面幾個層級，一次請求）。 */
export async function loadIncumbentPreview(): Promise<IncumbentRow[]> {
  const { data } = await withTimeoutAndRetry('incumbent_cards preview', (signal) =>
    // query-bounds: ok — 總統副總統 2＋立委最多 113＋縣市長 22，一百多列
    supabase.from('incumbent_cards').select(COLUMNS).in('election_type', [...INCUMBENT_PREVIEW_TYPES]).order('politician_id').limit(200).abortSignal(signal).throwOnError())
  return ((data ?? []) as unknown as RawIncumbentRow[]).map(mapIncumbentRow)
}

export async function loadIncumbents(): Promise<IncumbentRow[]> {
  const { rows, truncated } = await fetchAllPages<RawIncumbentRow>('incumbent_cards', async (from, to) => {
    const { data } = await withTimeoutAndRetry(`incumbent_cards ${from}-${to}`, (signal) =>
      supabase.from('incumbent_cards').select(COLUMNS).order('politician_id').range(from, to).abortSignal(signal).throwOnError())
    return { data: (data ?? []) as unknown as RawIncumbentRow[], error: null }
  })
  if (truncated) console.warn('[現任人員] 名單撈到上限仍是滿頁，可能不完整')
  return rows.map(mapIncumbentRow)
}
