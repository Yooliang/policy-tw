export interface RetryOptions {
  /** 每次重試前等多久；長度就是重試次數。 */
  delaysMs: number[]
  /** 單次嘗試的上限，超過就用 AbortSignal 中止再重試。 */
  timeoutMs: number
  /**
   * 預設遇到 isClientError（SQLSTATE／PGRST1xx～3xx）就不重試。
   * 回 true 的錯誤例外照樣重試：資料庫忙的時候 57014（statement timeout）是暫時性的，不是「請求本身有問題」。
   */
  retryable?: (err: unknown) => boolean
}

/** 資料庫忙到的暫時性錯誤：statement timeout（57014）、連線數滿（53300）。再等一下通常就過了。 */
export function isTransientDbError(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code
  return code === '57014' || code === '53300'
}

/**
 * 建置端（vite-ssg 預渲染）的預設：5 次重試，退避 1→2→4→8→16 秒，57014 也重試。
 * 2026-11-28 開票夜資料庫 CPU 吃滿，匿名角色 3 秒的 statement_timeout 連三次撞到，
 * 而 57014 屬 SQLSTATE、被 isClientError 當成「再試也一樣」，單頁層級一次都沒重試，建置失敗擋住整條部署。
 */
export const SSG_RETRY: RetryOptions = {
  delaysMs: [1000, 2000, 4000, 8000, 16000],
  timeoutMs: 20_000,
  retryable: isTransientDbError,
}

/**
 * 瀏覽器端 Supabase 請求的預設：15 秒沒回就中止，最多再試兩次（0.5s、2s 後）。
 * supabase-js 自己沒有 timeout，一個掛住的請求會讓整個 Promise.all 永遠不回來，
 * 使用者看到的就是永遠的轉圈或「找不到」。
 */
export const BROWSER_RETRY: RetryOptions = { delaysMs: [500, 2000], timeoutMs: 15_000 }

let defaultOptions: RetryOptions = BROWSER_RETRY

/**
 * 換掉 withTimeoutAndRetry 沒帶 options 時用的預設。只給建置端的進入點呼叫一次（lib/ssg/server-data.ts），
 * 瀏覽器端永遠是 BROWSER_RETRY。
 */
export function setDefaultRetryOptions(options: RetryOptions): void {
  defaultOptions = options
}

/**
 * 伺服器「有回、而且回的是這個請求本身有問題」：PostgreSQL SQLSTATE（如 22P02 uuid 格式錯、42501 無權限）
 * 或 PostgREST 的請求層錯誤（PGRST1xx／2xx／3xx）。這種再試幾次也是同一個答案，不重試；
 * 網路斷、timeout、Gateway Timeout 這類沒有 code 或 PGRST0xx 連線錯誤才重試。
 */
export function isClientError(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code
  if (typeof code !== 'string' || code === '') return false
  return /^\d{2}[0-9A-Z]{3}$/.test(code) || /^PGRST[123]\d\d$/.test(code)
}

/**
 * PostgREST 在 schema 裡找不到這支函式（PGRST202）。
 *
 * 會發生是因為 CI 的「部署 Supabase（migrations）」與「部署 Firebase Hosting」兩個 job
 * 都掛在 needs: [typecheck, edge-tests] 底下，是並行的——前端有機會比 migration 早幾分鐘
 * 上線。那幾分鐘裡新函式還不存在，呼叫端要自己接住退回舊查詢，不然畫面整頁空白。
 *
 * 這是 isClientError 的一種（PGRST2xx），所以不會被重試——再試幾次也還是沒有那支函式。
 */
export function isMissingFunction(err: unknown): boolean {
  return (err as { code?: unknown } | null)?.code === 'PGRST202'
}

/**
 * PostgREST 在 schema 裡找不到這張表或視圖（PGRST205；直連 Postgres 是 42P01）。同上：前端比 migration 早上線的那幾分鐘，
 * 新視圖（例：政策脈絡的 lineages_full，#349）還不存在——當成「還沒有資料」，不要讓整頁變成載入失敗。
 */
export function isMissingRelation(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code
  return code === 'PGRST205' || code === '42P01'
}

export async function withTimeoutAndRetry<T>(
  label: string,
  // PromiseLike：supabase-js 的 query builder 是 thenable，不是真的 Promise
  run: (signal: AbortSignal) => PromiseLike<T>,
  options: RetryOptions = defaultOptions,
): Promise<T> {
  let last: unknown
  for (let attempt = 0; attempt <= options.delaysMs.length; attempt++) {
    if (attempt > 0) {
      const delay = options.delaysMs[attempt - 1]
      console.warn(`[retry] ${label} 第 ${attempt} 次沒成功，${delay} ms 後重試`, last)
      if (delay > 0) await new Promise((r) => setTimeout(r, delay))
    }
    try {
      return await run(AbortSignal.timeout(options.timeoutMs))
    } catch (err) {
      if (isClientError(err) && !options.retryable?.(err)) throw err
      last = err
    }
  }
  throw last
}
