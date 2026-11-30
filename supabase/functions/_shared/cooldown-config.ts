/**
 * 回給代理的冷卻說明用的天數，從資料庫讀（開關落地批 1，2026-12-01）。
 *
 * 天數的真相在 task_check_ladder_settings 與 task_cooldown_settings（主控台「設定」頁可改），資料庫自己照表算冷卻；
 * 這裡只是讓回給代理的那句話跟著表走，不再靠程式裡的第二份常數。
 * 模組級快取 60 秒；查不到、丟錯、值不合法的部分一律退回呼叫端給的常數（行為與以前一樣）。永遠不丟錯。
 */

export interface CooldownConfig {
  /** 查核階梯：第 n 次的冷卻天數 */
  ladder: Readonly<Record<"not_found" | "confirmed", readonly number[]>>;
  /** 進度類「第二次起拉長」適用的任務型別（開關關著＝空清單） */
  progressTypes: readonly string[];
  progressRepeatDays: number;
}

export const COOLDOWN_CACHE_MS = 60_000;

// deno-lint-ignore no-explicit-any
type SupabaseLike = any;

let cache: { at: number; value: CooldownConfig } | null = null;

/** 測試用：清掉快取 */
export function resetCooldownConfigCache(): void {
  cache = null;
}

const isDays = (v: unknown): v is number[] => Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === "number" && Number.isInteger(x) && x > 0);

async function readRows(supabase: SupabaseLike, table: string, columns: string): Promise<Record<string, unknown>[]> {
  try {
    const { data, error } = await supabase.from(table).select(columns).limit(10);
    return !error && Array.isArray(data) ? data.filter((r: unknown) => r && typeof r === "object") : [];
  } catch {
    return []; // 表不存在、網路錯、假 client 不支援
  }
}

export async function loadCooldownConfig(supabase: SupabaseLike, defaults: CooldownConfig, now: number = Date.now()): Promise<CooldownConfig> {
  if (cache && now - cache.at < COOLDOWN_CACHE_MS && now >= cache.at) return cache.value;
  const [ladderRows, cooldownRows] = await Promise.all([
    readRows(supabase, "task_check_ladder_settings", "outcome,days"),
    readRows(supabase, "task_cooldown_settings", "enabled,task_types,not_found_repeat_days"),
  ]);
  const days = (outcome: "not_found" | "confirmed") => {
    const v = ladderRows.find((r) => r.outcome === outcome)?.days;
    return isDays(v) ? v : defaults.ladder[outcome];
  };
  const c = cooldownRows[0];
  const types = c && Array.isArray(c.task_types) && c.task_types.every((t) => typeof t === "string") ? c.task_types as string[] : defaults.progressTypes;
  const repeat = c?.not_found_repeat_days;
  const value: CooldownConfig = {
    ladder: { not_found: days("not_found"), confirmed: days("confirmed") },
    progressTypes: c?.enabled === false ? [] : types,
    progressRepeatDays: typeof repeat === "number" && Number.isInteger(repeat) && repeat > 0 ? repeat : defaults.progressRepeatDays,
  };
  cache = { at: now, value };
  return value;
}
