/**
 * 「整份有政見的人物」預產檔的讀取規則（純函式，不碰網路）。
 *
 * 預產檔由 .github/workflows/politicians-bundle.yml 每小時上傳到公開儲存桶 bundles，
 * 前端先讀它（走儲存體的 CDN），讀不到、太舊或格式不對才打資料庫 RPC，再不行才退回分頁。
 * 開關：建置時環境變數 VITE_POLITICIANS_BUNDLE_STATIC=on（預設關）。
 */

/** 預產檔最多可以多舊：排程每小時一次，容許連續兩次失敗再加一點餘裕 */
export const BUNDLE_MAX_AGE_MS = 3 * 60 * 60 * 1000
/** 少於這個人數就當作預產出了問題（現況約 14,800 人） */
export const BUNDLE_MIN_COUNT = 1000
export const BUNDLE_PATH = 'storage/v1/object/public/bundles/politicians-with-policies.json'

export type BundleReject = 'bad_shape' | 'bad_time' | 'stale' | 'too_few'

export interface BundleEnvelope<T> {
  generated_at: string
  count: number
  data: T[]
}

/** 開關：只有明寫 on（不分大小寫、可有空白）才開 */
export function bundleStaticEnabled(flag: unknown): boolean {
  return typeof flag === 'string' && flag.trim().toLowerCase() === 'on'
}

/** 網址帶「小時戳」：同一小時內瀏覽器與 CDN 都可以重用，跨小時就換新網址，避開舊的瀏覽器快取 */
export function bundleUrl(supabaseUrl: string, nowMs: number): string {
  const base = supabaseUrl.replace(/\/+$/, '')
  return `${base}/${BUNDLE_PATH}?v=${Math.floor(nowMs / 3_600_000)}`
}

/** 檢查預產檔，可用就回資料，不可用回原因（給 console 看，畫面上不顯示） */
export function parseBundle<T>(raw: unknown, nowMs: number): { ok: true; data: T[]; generatedAt: number } | { ok: false; reason: BundleReject } {
  if (!raw || typeof raw !== 'object') return { ok: false, reason: 'bad_shape' }
  const env = raw as Partial<BundleEnvelope<T>>
  if (!Array.isArray(env.data) || typeof env.generated_at !== 'string') return { ok: false, reason: 'bad_shape' }
  const t = Date.parse(env.generated_at)
  if (!Number.isFinite(t)) return { ok: false, reason: 'bad_time' }
  // 時間在未來超過 5 分鐘（時鐘不準或檔案有誤）也不用
  if (t > nowMs + 5 * 60_000) return { ok: false, reason: 'bad_time' }
  if (nowMs - t > BUNDLE_MAX_AGE_MS) return { ok: false, reason: 'stale' }
  if (env.data.length < BUNDLE_MIN_COUNT) return { ok: false, reason: 'too_few' }
  return { ok: true, data: env.data, generatedAt: t }
}

/**
 * 依序嘗試各來源，第一個回傳非空陣列的就用；來源丟錯或回 null 就換下一個。
 * 順序由呼叫端決定：預產檔 → 整批 RPC → 分頁。最後一個來源的錯誤不吞（讓上層記進全域錯誤）。
 */
export async function firstAvailable<T>(sources: ReadonlyArray<() => Promise<T[] | null>>, onSkip?: (index: number, err: unknown) => void): Promise<T[]> {
  for (let i = 0; i < sources.length; i++) {
    const last = i === sources.length - 1
    try {
      const out = await sources[i]()
      if (out) return out
      onSkip?.(i, null)
    } catch (err) {
      if (last) throw err
      onSkip?.(i, err)
    }
  }
  return []
}
