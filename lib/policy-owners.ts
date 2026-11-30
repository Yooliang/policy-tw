/**
 * 「依人物 id 載政見」的純函式（不碰網路，實際查詢在 composables/useSupabase.ts 的 loadPoliciesOfPoliticians）。
 *
 * 選舉頁的承諾／PK 檢視只用到畫面上那批候選人的政見；整份政見 66,029 筆、約 67 頁各自重算，資料庫約 9.9 秒。
 * 依人物 id 載：一次最多帶 POLICY_OWNER_CHUNK 個 id（最重的 100 人 2,697 筆、約 0.5 秒），回單一 json。
 */

/** 一次 RPC 最多帶幾個人物 id：最重的 300 人約 5,600 筆、1.1 秒（匿名 3 秒逾時內），一般一次只有幾百筆 */
export const POLICY_OWNER_CHUNK = 200

/** 還沒載、也沒有請求在飛的人物 id（去重、保留順序、略過空值） */
export function pendingOwnerIds(
  ids: Iterable<string>,
  loaded: ReadonlySet<string>,
  inflight: ReadonlySet<string>,
): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const raw of ids) {
    const id = String(raw ?? '')
    if (!id || seen.has(id)) continue
    seen.add(id)
    if (!loaded.has(id) && !inflight.has(id)) out.push(id)
  }
  return out
}

/** 切成每段最多 size 個 */
export function chunkIds(ids: readonly string[], size = POLICY_OWNER_CHUNK): string[][] {
  const n = Math.max(1, Math.floor(size))
  const out: string[][] = []
  for (let i = 0; i < ids.length; i += n) out.push(ids.slice(i, i + n))
  return out
}

/** 這批人物的政見都載完了嗎（整份清單已載完時一律算載完） */
export function ownersLoaded(ids: Iterable<string>, loaded: ReadonlySet<string>, policiesComplete: boolean): boolean {
  if (policiesComplete) return true
  for (const id of ids) if (!loaded.has(String(id))) return false
  return true
}
