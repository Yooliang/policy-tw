import { ref } from 'vue'
import { supabasePublic as supabase } from '../lib/supabase'
import { isMissingRelation, withTimeoutAndRetry } from '../lib/retry'
import { regionNameVariants } from '../lib/region-name'
import { mapHandoverRow, type OfficeHandoverRow, type RawOfficeHandoverRow } from '../lib/office-handover'

/**
 * 首長職位的上任／接任（視圖 office_handover，migration 20261130200000）。
 * 前端開關：建置環境變數 VITE_OFFICE_HANDOVER=on 才顯示、才發請求；沒開時整支不碰網路（每日呼叫量 0）。
 * 資料庫那邊另有開關 handover_display_enabled，關著時視圖是空的；兩邊都開才看得到。
 * 只在瀏覽器掛載後撈，預渲染不受影響；失敗或視圖還沒建都當作沒有，不顯示錯誤（這一行不是主要內容）。
 */
export const OFFICE_HANDOVER_ENABLED = import.meta.env.VITE_OFFICE_HANDOVER === 'on'

export function useOfficeHandover() {
  const rows = ref<OfficeHandoverRow[]>([])

  async function run(label: string, build: (signal: AbortSignal) => PromiseLike<{ data: unknown }>): Promise<void> {
    if (!OFFICE_HANDOVER_ENABLED) return
    try {
      const { data } = await withTimeoutAndRetry(label, build)
      rows.value = ((data ?? []) as RawOfficeHandoverRow[]).map(mapHandoverRow).filter((r): r is OfficeHandoverRow => r !== null)
    } catch (err) {
      rows.value = []
      if (!isMissingRelation(err)) console.warn('[office_handover] 載入失敗：', err)
    }
  }

  /** 人物頁：這個人是上一任或下一任的職位 */
  function loadForPolitician(politicianId: string): Promise<void> {
    // query-bounds: ok — 一個人最多幾個職位
    return run(`office handover ${politicianId}`, (signal) =>
      supabase.from('office_handover').select('*')
        .or(`prev_politician_id.eq.${politicianId},next_politician_id.eq.${politicianId}`).limit(10).abortSignal(signal).throwOnError())
  }

  /** 縣市頁：這個縣市的縣市長與底下鄉鎮的首長 */
  function loadForRegion(region: string): Promise<void> {
    // query-bounds: ok — 一個縣市的鄉鎮市區與原住民區，最多幾十列
    return run(`office handover ${region}`, (signal) =>
      supabase.from('office_handover').select('*').in('region', regionNameVariants(region)).limit(200).abortSignal(signal).throwOnError())
  }

  return { rows, loadForPolitician, loadForRegion }
}
