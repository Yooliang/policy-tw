/**
 * 篩選狀態 ↔ 網址 query 的純邏輯（composables/useRegionQuerySync.ts 用；不依賴 Vue，可單獨測試）。
 *
 * 欄位分兩種：
 * - 一般欄位（檢視、頁籤、頁碼…）：網址沒帶＝預設值。
 * - shared 欄位（使用者選的地區、分類、層級）：網址沒帶＝沿用目前的選擇，不清掉；網址明確帶了就以網址為準。
 *   2026-12-01 以前沒有這個區分，點「我的關注」（/tracking?view=mine）會把地區與分類清回全部。
 *   某一頁沒有的欄位（例如現任人員頁沒有分類）本來就不在它的清單裡，不會被動到。
 */
export interface QueryField {
  ref: { value: string }
  default: string
  /** 合法值白名單；網址帶了不合法的值就退回預設 */
  allowed?: readonly string[]
  /** 只有在這個條件成立時才寫進網址（例如選舉頁的 type 只在政見 PK 頁籤有意義） */
  when?: () => boolean
  /** 跨頁保留的使用者選擇：網址沒帶這個參數時維持目前值 */
  shared?: boolean
}

export interface ResolvedField extends QueryField {
  key: string
  /** 上層欄位是預設值時，本欄位無意義（沒選縣市就不會有鄉鎮） */
  dependsOn?: string
}

type QueryValue = string | null | (string | null)[]
export type Query = Record<string, QueryValue>

export function first(value: QueryValue | undefined): string {
  const v = Array.isArray(value) ? value[0] : value
  return typeof v === 'string' ? v.trim() : ''
}

/** 網址 query → 每個欄位的目標值。不合法或上層是預設值的退回預設；shared 欄位網址沒帶就維持目前值。 */
export function parseRegionQuery(fields: readonly ResolvedField[], query: Query): Record<string, string> {
  const target: Record<string, string> = {}
  for (const field of fields) {
    const raw = first(query[field.key])
    if (field.shared && raw === '') {
      target[field.key] = field.ref.value
      continue
    }
    const parentIsDefault = field.dependsOn ? target[field.dependsOn] === fields.find((f) => f.key === field.dependsOn)?.default : false
    const valid = raw !== '' && !parentIsDefault && (!field.allowed || field.allowed.includes(raw))
    target[field.key] = valid ? raw : field.default
  }
  return target
}

/** 目前狀態 → 網址 query。預設值不寫；不屬於本頁的參數原樣保留。 */
export function buildRegionQuery(fields: readonly ResolvedField[], base: Query = {}): Query {
  const ownKeys = new Set(fields.map((f) => f.key))
  const query: Query = Object.fromEntries(Object.entries(base).filter(([key]) => !ownKeys.has(key)))
  const written: Record<string, boolean> = {}
  for (const field of fields) {
    const value = field.ref.value
    const parentWritten = field.dependsOn ? written[field.dependsOn] === true : true
    const shouldWrite = value !== field.default && parentWritten && (field.when ? field.when() : true)
    written[field.key] = shouldWrite
    if (shouldWrite) query[field.key] = value
  }
  return query
}

function normalize(query: Query): string {
  return JSON.stringify(Object.entries(query).map(([k, v]) => [k, first(v)]).sort())
}

export function sameQuery(a: Query, b: Query): boolean {
  return normalize(a) === normalize(b)
}
