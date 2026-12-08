/**
 * 網站「請 AI 幫忙查」（request-task）的規則：純函式部分可測。
 * kind → task_type／標題／說明；同目標已有同型別 open 任務或對應自動缺口 → already_queued；每 IP 每日 20 次。
 * kind=audit（政見深度分析頁貼文件網址）：同一網址＋同一目標 24 小時內只建一筆。
 *
 * 政見頁與人物頁的按鈕（查進度／查兌現情形／查政見／查簡介／這不是政見？）都走這裡：
 * 按下去就建任務、出現在任務頁（2026-09-18 起是 /tasks），不再跳去公民提問填文字。
 * 2026-09-15：「這些因該出現在 ai-assistant?tab=tasks，我之前提出的講錯了」「不用人填文字」。
 * 公民提問（/community）只留民眾自己打字問的題目。
 */

import { MAX_POLICIES_PER_TASK } from "./dispatch.ts";

/**
 * 每個來源 IP 每日幾次。沿用公民提問放寬後的 20：按鈕原本在 ask 端點上就是 20 次，
 * 搬回這條路不該反而變緊；同目標同型別已有任務會回 already_queued、不佔新的一筆。
 */
export const REQUEST_DAILY_LIMIT_PER_IP = 20;
export const REQUEST_KINDS = ["policy", "profile", "progress", "validity", "audit"] as const;
export type RequestKind = (typeof REQUEST_KINDS)[number];
export const AUDIT_URL_MAX = 500;
export const AUDIT_NOTE_MAX = 500;

export const KIND_TO_TASK_TYPE: Record<RequestKind, string> = {
  policy: "policy_missing",
  profile: "profile_gap",
  progress: "progress_stale",
  validity: "policy_validity",
  audit: "audit",
};

/** 這些 kind 一定要帶 policy_id（其餘的 policy／profile 要帶 politician_id） */
export const POLICY_KINDS: readonly RequestKind[] = ["progress", "validity"];

export function isRequestKind(v: unknown): v is RequestKind {
  return typeof v === "string" && (REQUEST_KINDS as readonly string[]).includes(v);
}

/** 訪客貼的文件網址：只收 http(s)、可被 URL 解析、長度上限 */
export function isAuditUrl(v: unknown): v is string {
  if (typeof v !== "string" || v.length > AUDIT_URL_MAX) return false;
  try {
    const u = new URL(v.trim());
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}

export interface RequestTarget {
  kind: RequestKind;
  politician_id: string | null;
  policy_id: string | null;
  politician_name?: string | null;
  region?: string | null;
  policy_title?: string | null;
  source_url?: string | null;
  note?: string | null;
  /** kind=policy：只查這一屆（人物頁各屆段落尾的卡片）；election_name 是「2022 九合一」這種簡稱 */
  election_id?: number | null;
  election_name?: string | null;
  /** 這個人在這一屆當選了嗎：true＝查任內政見（執行追蹤）、false／null＝查選前承諾 */
  elected?: boolean | null;
  /** 卡片所在的分頁決定查什麼：pledge＝承諾、tenure＝政見；沒給就看當選與否 */
  scope?: "pledge" | "tenure" | null;
}

/** 範圍化的政見請求（帶 election_id）：標題與說明寫明「查某人 2022 九合一（當選）的政見」 */
export function electionScopeLabel(t: Pick<RequestTarget, "election_name" | "election_id" | "elected" | "scope">): { what: "政見" | "承諾"; scope: string } {
  const name = t.election_name || `選舉 ${t.election_id}`;
  const what = t.scope === "tenure" ? "政見" : t.scope === "pledge" ? "承諾" : t.elected ? "政見" : "承諾";
  return { what, scope: `${name}（${t.elected ? "當選" : "未當選或尚未投票"}）` };
}

/** 組給代理看的標題與說明（人話） */
export function buildRequestTaskText(t: RequestTarget): { title: string; description: string; hint_sources: string[] } {
  const who = t.politician_name ? `「${t.politician_name}」` : "這位政治人物";
  switch (t.kind) {
    case "policy":
      if (t.election_id != null) {
        const { what, scope } = electionScopeLabel(t);
        const detail = what === "政見"
          ? `這位人物在${t.election_name || `選舉 ${t.election_id}`}${t.elected ? "當選" : "沒有當選（或這場還沒投票）"}，要找的是他**任內**的具體政見與施政（含該屆選前承諾與任內推動、執行的項目），election_id 填 ${t.election_id}`
          : `這位人物在${t.election_name || `選舉 ${t.election_id}`}沒有當選（或這場還沒投票），要找的是他在這場選舉**選前提出**的具體承諾，election_id 填 ${t.election_id}；不要拿現任任期的施政或其他屆的政見來交`;
        return {
          title: `查${who}${scope}的${what}（網站訪客請求）`,
          description: `有人在人物頁「${t.election_name || `選舉 ${t.election_id}`}」那一段按了「請 AI 補充${what}」。範圍明確只有這一屆：${detail}。請找有出處的具體${what}，最多 ${MAX_POLICIES_PER_TASK} 筆、每筆一個 policy 型別、各附自己的出處；找到幾筆交幾筆，不要為了湊數交口號、願景或個人表態（唯一例外是選舉公報政見欄印的：只有口號也要照原文交，pledge_kind 填 principle）。先看 current.existing_policies（已上線）與 current.queued_policies（別人交了還在等票），講同一件事的不要再交；找不到就用 no_change 回報你查了什麼。`,
          hint_sources: ["候選人官網／官方社群的政見頁", "cec.gov.tw 選舉公報", "cna.com.tw", "pts.org.tw"],
        };
      }
      return {
        title: `補${who}的政見（網站訪客請求）`,
        description: `有人在網站上按了「請 AI 幫忙查政見」。請找${who}有出處的具體政見，最多 ${MAX_POLICIES_PER_TASK} 筆、每筆一個 policy 型別、各附自己的出處；找到幾筆交幾筆，只找到 1 筆就交 1 筆，不要為了湊數交口號、願景或個人表態（唯一例外是選舉公報政見欄印的：只有口號也要照原文交，pledge_kind 填 principle）。先看 current.existing_policies（已上線）與 current.queued_policies（別人交了還在等票），講同一件事的不要再交。**要找的是 2026 這一屆的承諾**（候選人在 2026 選舉前提出的政見，election_id 填 2026）：現任任期的施政、上屆或過去選舉的政見不是這一屆的承諾，不要拿來交；找不到這一屆的就用 no_change 回報你查了什麼。`,
        hint_sources: ["候選人官網／官方社群的政見頁", "cec.gov.tw 選舉公報", "cna.com.tw", "pts.org.tw"],
      };
    case "profile":
      return {
        title: `補${who}的基本資料（網站訪客請求）`,
        description: `有人在網站上按了「請 AI 幫忙查資料」。請補${who}的基本資料，用 politician 型別一次提交：必補出生年、現職、官方照片網址；查得到順便補學歷、簡介。只補查得到的，查不到的欄位不要填。`,
        hint_sources: ["所屬機關官網", "ly.gov.tw 立委個人頁", "cec.gov.tw 選舉公報"],
      };
    case "progress":
      return {
        title: `追蹤政見「${t.policy_title ?? "（見 target）"}」的進度（網站訪客請求）`,
        description: `有人在網站上按了「請 AI 追進度」。先判斷兩件事：這一筆是不是政見（不是的話改走 removal）；如果是還沒投票那場選舉的競選承諾，不會有執行進度，用 no_change 說明即可。確定要追的話，請查${who}政見「${t.policy_title ?? ""}」的最新執行狀況（施政報告、議會／立法院紀錄、新聞），用 policy_progress 型別回報，附日期與出處。`,
        hint_sources: ["縣市政府施政報告（*.gov.tw）", "ly.gov.tw 議事錄", "議會官網", "cna.com.tw"],
      };
    case "validity":
      return {
        title: `查證「${t.policy_title ?? "（見 target）"}」是不是政見（網站訪客請求）`,
        description: `有人在網站上按了「這不是政見？」，覺得${who}的「${t.policy_title ?? ""}」不像政見（比較像個人表態、行程或活動紀錄）。請查證原始出處後三選一：整筆不該存在用 removal／分類或狀態標錯用 correction／其實是有效的承諾用 no_change 並在 note 說明查到什麼。如果這筆政見本身沒有出處網址，而你查到它確實是政見，請用 correction 補上 policies.source_url，不要回 no_change——不然出處永遠是空的。`,
        hint_sources: ["這筆政見自己的 source_url", "候選人官網／官方社群", "cna.com.tw"],
      };
    case "audit": {
      const url = t.source_url ?? "";
      const context = t.policy_title
        ? `，頁面情境是${who}的政見「${t.policy_title}」`
        : t.politician_name ? `，頁面情境是${who}` : "";
      const note = t.note ? `訪客備註：${t.note}。` : "";
      return {
        title: `核對這份文件與相關政見的落差（網站訪客請求）`,
        description: `有人在政見深度分析頁貼了文件網址 ${url}${context}。${note}請打開這份文件，核對其內容與我們資料庫既有的相關政見／進度是否一致；不一致就提 correction 或 policy_progress，一致就用 no_change 回報無異動。`,
        hint_sources: url ? [url] : [],
      };
    }
  }
}

/** 同一個目標、同一類請求，這麼多天內處理過就不再建新任務（維護者 2026-10-28：近期處理過改跳提示） */
export const RECENT_CHECK_DAYS = 5;

export type RecentOutcome = "no_change" | "updated" | "closed";
export interface RecentlyHandled { at: string; outcome: RecentOutcome }

/**
 * 純函式：從「這個目標這一類的任務」與「掛在這些任務（或對應自動缺口）上的貢獻」挑出最近一次處理。
 * 處理＝任務在期限內結束（closed_at），或期限內有人交了還在或已經通過的貢獻（pending／verified／applied；被退回、撤回、被取代的不算）。
 * no_change＝查過、沒有新資料（也算查過，避免查無資料的人被反覆按）。
 */
export function pickRecentlyHandled(
  tasks: ReadonlyArray<{ closed_at: string | null }>,
  contributions: ReadonlyArray<{ created_at: string; contribution_type: string; status: string }>,
  sinceMs: number,
): RecentlyHandled | null {
  const found: RecentlyHandled[] = [];
  for (const t of tasks) if (t.closed_at && Date.parse(t.closed_at) >= sinceMs) found.push({ at: t.closed_at, outcome: "closed" });
  for (const c of contributions) {
    if (!["pending", "verified", "applied"].includes(c.status)) continue;
    if (Date.parse(c.created_at) < sinceMs) continue;
    found.push({ at: c.created_at, outcome: c.contribution_type === "no_change" ? "no_change" : "updated" });
  }
  found.sort((a, b) => b.at.localeCompare(a.at));
  return found[0] ?? null;
}

export interface RequestDecisionInput {
  usedToday: number;
  /** 近 RECENT_CHECK_DAYS 天內處理過（kind=audit 不看） */
  recentlyHandled?: RecentlyHandled | null;
  existingOpenTask: { id: string } | null;
  autoGapTaskId: string | null;
  /** 工作卡（work_key）上已開著的任務（work_card_resolve；工作卡③），在 existingOpenTask／autoGapTaskId 都沒中時才看 */
  workCardTaskId?: string | null;
  /** kind=audit：24 小時內同網址＋同目標已建過的任務 */
  duplicateAuditTask?: { id: string } | null;
}

export type RequestDecision =
  | { action: "rate_limited" }
  | { action: "recently_checked"; at: string; outcome: RecentOutcome }
  | { action: "already_queued"; task_id: string; reason: "open_task" | "auto_gap" | "work_card" | "duplicate_url" }
  | { action: "create" };

/** 純函式：限額 → 近期處理過 → 已有 open 手動任務 → 已有對應自動缺口 → 同一張工作卡已開著 → 同網址重複 → 建立 */
export function decideRequest(input: RequestDecisionInput): RequestDecision {
  if (input.usedToday >= REQUEST_DAILY_LIMIT_PER_IP) return { action: "rate_limited" };
  if (input.recentlyHandled) return { action: "recently_checked", at: input.recentlyHandled.at, outcome: input.recentlyHandled.outcome };
  if (input.existingOpenTask) return { action: "already_queued", task_id: input.existingOpenTask.id, reason: "open_task" };
  if (input.autoGapTaskId) return { action: "already_queued", task_id: input.autoGapTaskId, reason: "auto_gap" };
  if (input.workCardTaskId) return { action: "already_queued", task_id: input.workCardTaskId, reason: "work_card" };
  if (input.duplicateAuditTask) return { action: "already_queued", task_id: input.duplicateAuditTask.id, reason: "duplicate_url" };
  return { action: "create" };
}

/** 保險絲關閉（WORK_CARD_ATTACH=off）時的舊行為：撈全部自動缺口、找對應目標那一筆。尾巴比對補上 term_policy_missing:<人>:<屆> 的形狀 */
export function matchLegacyAutoGap(gaps: Array<{ task_id: string }>, targetId: string): { task_id: string } | null {
  return gaps.find((g) => g.task_id.endsWith(`:${targetId}`) || g.task_id.includes(`:${targetId}:`)) ?? null;
}
