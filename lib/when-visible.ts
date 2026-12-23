/**
 * 元素捲到畫面附近才做一次事（查核履歷延後載入，2026-12-21）。
 *
 * 為什麼：Supabase 11-21 通知 Yooliang 組織的 Edge Function 呼叫超過方案額度（232 萬／月，門檻 220 萬），
 * 12-22 起適用合理使用規範。`history` 是推估呼叫量最大的一支（docs/function-rest-slim-plan.md §3.3，約 2.3 萬／天），
 * 而政見頁、人物頁、分析頁一打開就打它一次，履歷區塊卻在頁面最下面，很多人根本沒捲到。改成捲到附近（預設提前 600px）才打。
 *
 * - 沒有 IntersectionObserver 的環境（SSR、很舊的瀏覽器）直接做，行為跟以前一樣。
 * - 只做一次；回傳的函式可在元件卸載時取消。
 * - 元素是 display:none（例如人物頁沒切到的分頁，v-show）時不會觸發，切到那一頁才載入。
 */
// 型別用 object 而不是 DOM 的 Element：lib/ 的測試在 deno 跑，沒有 DOM 型別。
export type ObserverLike = { observe(el: object): void; disconnect(): void }
export type ObserverFactory = (
  cb: (entries: { isIntersecting: boolean }[]) => void,
  opts: { rootMargin: string },
) => ObserverLike

function defaultFactory(): ObserverFactory | null {
  const IO = (globalThis as { IntersectionObserver?: new (cb: (entries: { isIntersecting: boolean }[]) => void, opts: { rootMargin: string }) => ObserverLike }).IntersectionObserver
  return IO ? (cb, opts) => new IO(cb, opts) : null
}

export function whenVisible(
  el: object | null | undefined,
  run: () => void,
  opts: { rootMargin?: string; factory?: ObserverFactory | null } = {},
): () => void {
  const factory = opts.factory === undefined ? defaultFactory() : opts.factory
  if (!el || !factory) {
    run()
    return () => {}
  }
  let done = false
  const io = factory((entries) => {
    if (done || !entries.some((e) => e.isIntersecting)) return
    done = true
    io.disconnect()
    run()
  }, { rootMargin: opts.rootMargin ?? '600px 0px' })
  io.observe(el)
  return () => {
    done = true
    io.disconnect()
  }
}
