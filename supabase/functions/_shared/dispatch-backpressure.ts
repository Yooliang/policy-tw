/**
 * /next、/jp-next 的「代理待驗上限」（migration 20261130170000，2026-11-30 擁有者裁示「任務跑完，就派它的驗證」）：
 * 一個代理自己交的、還在等票的件數超過上限，就只派驗證票、不再派新任務。
 * 這支只放「把 SQL 結果變成回應欄位」的純函式；件數與開關都在資料庫（dispatch_backpressure_state）。
 * 函式還沒上線、查詢失敗、形狀不對：一律當成沒被擋（呼叫端記 log 後照常派），所以回滾順序不拘。
 */

export type BackpressureState = {
  blocked: boolean;
  pending_count: number;
  max_pending: number;
  retry_after_seconds: number;
};

const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : Number(v) || 0);

/** rpc("dispatch_backpressure_state") 回一列（TABLE 回傳）；不是預期的形狀就回 null（當成沒被擋） */
export function parseBackpressureState(data: unknown): BackpressureState | null {
  const row = Array.isArray(data) ? data[0] : data;
  if (!row || typeof row !== "object") return null;
  const r = row as Record<string, unknown>;
  if (typeof r.blocked !== "boolean") return null;
  return {
    blocked: r.blocked,
    pending_count: Math.max(0, num(r.pending_count)),
    max_pending: Math.max(0, num(r.max_pending)),
    retry_after_seconds: Math.max(30, num(r.retry_after_seconds) || 300),
  };
}

/** 被擋時的回應欄位（接在 base 後面）：沿用 kind:"none"，加 reason／pending_cap／件數／retry_after_seconds */
export function backpressureFields(s: BackpressureState): Record<string, unknown> {
  const minutes = Math.max(1, Math.ceil(s.retry_after_seconds / 60));
  return {
    kind: "none",
    reason: "pending_cap",
    message: `你交出去還沒被驗完的有 ${s.pending_count} 件（上限 ${s.max_pending}），先不派新任務；目前沒有你能驗證的票。等 ${s.retry_after_seconds} 秒再來，別空轉狂打：別人驗完你的件、或有新的待驗證票，就會恢復`,
    pending_cap: true,
    pending_count: s.pending_count,
    max_pending: s.max_pending,
    retry_after_min: minutes,
    retry_after_seconds: s.retry_after_seconds,
  };
}
