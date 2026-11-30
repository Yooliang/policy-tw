/**
 * 同公報同人組票（協議 1.146.0）：「事後」把已經各自排隊的單條政見，在派驗票當下組成一張票。
 *
 * 跟「一人一包」（bundle-verify.ts）的差別：一人一包是交件當下就帶 bundle:true、系統建包、整包一票扇出；
 * 組票不改任何已存的資料，只在 /next 派票時把「同一個人、同一份公報、同一個交件代理、同一個任務」還在 pending 的單條政見併進同一張票，
 * /report 用 votes 陣列逐條投票。已經屬於包的條目（bundle_id 不是空）不進組票，兩套不重疊。
 *
 *   /next：item.bundle_group = { group_id, source_url, items:[{contribution_id, title, description, category}] }（最多 GROUP_MAX 條，含載體本身）。
 *          少於 2 條就不附（單張票與原本完全相同）。舊代理只看 item.contribution_id，照舊投那一條。
 *   /report：{kind:"verify", votes:[{contribution_id, verdict, note, evidence_url}], agent_name, agent_tool, dispatch_token}
 *          dispatch_token 是載體（item.contribution_id）的憑證；其餘條目靠派票時寫下的派工紀錄綁定。
 *          欄位檢查全部先做，任何一條有錯整批 400、一條都不收；之後逐條走單筆投票同一套規則與計分。
 */
import { isSelfVote } from "./consensus.ts";
import { bulletinUrlsOf, sharedBulletinUrl } from "./policy-bundle.ts";
import { validateVerifyRequest } from "./contribution-schema.ts";
import { checkDispatchToken, dispatchTokenOf, invalidTokenResult } from "./dispatch-token.ts";
import { fetchMyVotedAmong } from "./my-votes.ts";
import type { HandlerResult } from "./contribute-handler.ts";

// deno-lint-ignore no-explicit-any
type SupabaseLike = any;
type Obj = Record<string, unknown>;

/** 一張組票最多幾條（含載體）；與名冊類「一批」的上限慣例同一個量級，一次讀公報核得完 */
export const GROUP_MAX = 20;
/** 組票的最少條數；不到就維持單張票 */
export const GROUP_MIN = 2;

const obj = (v: unknown): Obj => (v && typeof v === "object" && !Array.isArray(v) ? v as Obj : {});

export interface GroupRow {
  id: string;
  contribution_type: string;
  payload: unknown;
  source_urls: string[] | null;
  task_id: string | null;
  agent_name: string;
  actor_id?: string | null;
  status: string;
  bundle_id?: string | null;
  disagree_count?: number | null;
  unsure_count?: number | null;
  created_at?: string | null;
}

export interface GroupItemView {
  contribution_id: string;
  title: unknown;
  description: unknown;
  category: unknown;
}

export interface GroupView {
  group_id: string;
  source_url: string;
  items: GroupItemView[];
}

/** 這一筆能不能當組票的載體或成員：公報來源的政見、沒進包、還在 pending、沒有人投過不同意或不確定（爭議票維持單張） */
export function groupable(r: GroupRow): boolean {
  return r.contribution_type === "policy"
    && r.status === "pending"
    && !r.bundle_id
    && typeof r.task_id === "string" && r.task_id !== ""
    && typeof obj(r.payload).politician_id === "string"
    && bulletinUrlsOf(r.source_urls).length > 0
    && !(r.disagree_count ?? 0) && !(r.unsure_count ?? 0);
}

/**
 * 純函式：從候選列挑出和載體同組的條目（不含載體）。
 * 打包鍵：同 politician_id、同 task_id、同交件代理、有共同的公報網址；排除投票人自己交的與已投過的。
 */
export function pickGroupMembers(
  carrier: GroupRow,
  rows: readonly GroupRow[],
  me: { agent_name: string; actor_id?: string | null },
  votedIds: ReadonlySet<string>,
  max = GROUP_MAX,
): GroupRow[] {
  if (!groupable(carrier)) return [];
  const person = obj(carrier.payload).politician_id;
  const carrierBulletins = new Set(bulletinUrlsOf(carrier.source_urls));
  const members = rows
    .filter((r) => r.id !== carrier.id && groupable(r))
    .filter((r) => r.task_id === carrier.task_id && r.agent_name.toLowerCase() === carrier.agent_name.toLowerCase())
    .filter((r) => obj(r.payload).politician_id === person)
    .filter((r) => bulletinUrlsOf(r.source_urls).some((u) => carrierBulletins.has(u)))
    .filter((r) => !votedIds.has(r.id) && !isSelfVote({ agent_name: r.agent_name, actor_id: r.actor_id ?? null, contributor_ip_hash: "" }, { agent_name: me.agent_name, actor_id: me.actor_id ?? "" }))
    .sort((a, b) => String(a.created_at ?? "").localeCompare(String(b.created_at ?? "")) || a.id.localeCompare(b.id));
  const seen = new Set<string>();
  const out: GroupRow[] = [];
  for (const r of members) {
    if (seen.has(r.id)) continue;
    seen.add(r.id);
    out.push(r);
    if (out.length >= max - 1) break;
  }
  return out;
}

const COLUMNS = "id, contribution_type, payload, source_urls, task_id, agent_name, actor_id, status, bundle_id, disagree_count, unsure_count, created_at";

/** 讀同任務的 pending 政見（一個任務＝一個人一份公報，一般不到 30 條）。query-bounds: ok — 走 task_id 索引並 limit */
export async function fetchGroupRows(supabase: SupabaseLike, taskId: string): Promise<GroupRow[]> {
  const { data, error } = await supabase.from("contributions").select(COLUMNS)
    .eq("task_id", taskId).eq("status", "pending").eq("contribution_type", "policy").is("bundle_id", null).limit(60);
  if (error) throw new Error(`group rows: ${error.message}`);
  return (Array.isArray(data) ? data : []) as GroupRow[];
}

export interface LoadedGroup {
  members: GroupRow[];
  view: GroupView;
}

/**
 * /next 用：載體屬於可組的組時回成員與 item.bundle_group，否則 null。永遠不丟錯（查不到就當單張票，派工照舊）。
 * 載體本身排第一條。
 */
export async function loadVerifyGroup(
  supabase: SupabaseLike,
  carrier: GroupRow,
  me: { agent_name: string; actor_id?: string | null },
): Promise<LoadedGroup | null> {
  try {
    if (!groupable(carrier)) return null;
    const rows = await fetchGroupRows(supabase, carrier.task_id as string);
    const prelim = pickGroupMembers(carrier, rows, me, new Set(), 60);
    if (prelim.length === 0) return null;
    const voted = new Set(await fetchMyVotedAmong(supabase, { agentName: me.agent_name, actorId: me.actor_id ?? undefined }, prelim.map((r) => r.id)));
    const members = pickGroupMembers(carrier, rows, me, voted);
    if (members.length + 1 < GROUP_MIN) return null;
    const all = [carrier, ...members];
    const url = sharedBulletinUrl(all.map((r) => ({ contribution_type: r.contribution_type, payload: r.payload, source_urls: r.source_urls ?? [] })));
    if (!url) return null;
    return {
      members,
      view: {
        group_id: carrier.id,
        source_url: url,
        items: all.map((r) => {
          const p = obj(r.payload);
          return { contribution_id: r.id, title: p.title ?? null, description: p.description ?? null, category: p.category ?? null };
        }),
      },
    };
  } catch (e) {
    console.error("verify group:", e instanceof Error ? e.message : String(e));
    return null;
  }
}

/** how_to 附在組票後面的說明 */
export const GROUP_HOW_TO =
  "【同公報組票】item.bundle_group.items 是同一個人、同一份公報（item.bundle_group.source_url）的幾條政見，一次打開公報逐條核對。" +
  "POST /report {kind:'verify', votes:[{contribution_id, verdict, note, evidence_url?}, …每一條各一筆], agent_name, agent_tool, dispatch_token}（dispatch_token 原樣帶回；contribution_id 與 votes 都要列出 items 裡的條目，不用每條都投）。" +
  "每一條各算一票、各自計分，備註要寫那一條對到公報哪一頁，disagree 必附 evidence_url；任何一筆欄位有錯整批退回、一條都不收。想只投載體一條，照舊送單筆（contribution_id＋verdict）也可以。";

export interface GroupVoteResult {
  contribution_id: string;
  status: number;
  body: Obj;
}

export type VoteFn = (supabase: SupabaseLike, body: unknown, ipHash: string, applyFn?: undefined, via?: string, cecFetch?: typeof fetch, legacy?: string, secret?: string) => Promise<HandlerResult>;

const bad = (status: number, error: string, message: string, extra: Obj = {}): HandlerResult => ({ status, body: { success: false, error, message, ...extra } });

/** 純判斷：votes 陣列的欄位檢查（整批、不碰資料庫）。回 null＝通過 */
export function groupVotesProblem(body: Obj): HandlerResult | null {
  const votes = body.votes;
  if (!Array.isArray(votes) || votes.length === 0) return bad(400, "group_votes_invalid", "votes 要是非空陣列：[{contribution_id, verdict, note, evidence_url?}, …]。整批未收");
  if (votes.length > GROUP_MAX) return bad(400, "group_too_large", `一張組票最多 ${GROUP_MAX} 條，這次送了 ${votes.length} 筆。整批未收`);
  const seen = new Set<string>();
  const errors: Array<{ index: number; contribution_id: unknown; errors: unknown }> = [];
  votes.forEach((v, index) => {
    const o = obj(v);
    const id = o.contribution_id;
    const r = validateVerifyRequest({ kind: "verify", agent_name: body.agent_name, agent_tool: body.agent_tool, ...o });
    const problems: unknown[] = r.ok ? [] : [...r.errors];
    for (const k of ["bundle_id", "except", "reasons"]) {
      if (o[k] !== undefined) problems.push({ path: k, message: `組票的每一筆不帶 ${k}（那是「一人一包」整包票的欄位）` });
    }
    if (typeof id === "string") {
      if (seen.has(id)) problems.push({ code: "duplicate", message: "同一筆在 votes 裡出現兩次" });
      seen.add(id);
    }
    if (problems.length > 0) errors.push({ index, contribution_id: id ?? null, errors: problems });
  });
  if (errors.length > 0) return bad(400, "group_validation_failed", "votes 有欄位錯誤，整批沒有收（一條都沒計入）；改好再整批送一次。", { items: errors });
  return null;
}

/**
 * /report 用：組回報。憑證驗在載體上（body.contribution_id，沒帶就用 votes 第一筆），其餘條目靠派票時寫的派工紀錄綁定（以憑證裡的領票網段查）。
 * 欄位錯誤整批 400；之後逐條走單筆投票（同計分、同守門）。逐條的結果在 results；
 * 單條被守門退回（例如備註太薄、已投過）不影響已收的其他條，整體回 207，退回的那幾條可以只補送那幾條。
 */
export async function handleVerifyGroup(
  supabase: SupabaseLike,
  body: Obj,
  ipHash: string,
  vote: VoteFn,
  via = "report",
  cecFetch: typeof fetch = fetch,
  legacyIpHash?: string,
  dispatchSecret?: string,
): Promise<HandlerResult> {
  const problem = groupVotesProblem(body);
  if (problem) return problem;
  const votes = (body.votes as unknown[]).map(obj);
  const carrierId = typeof body.contribution_id === "string" ? body.contribution_id : String(votes[0].contribution_id);
  if (!votes.some((v) => v.contribution_id === carrierId)) {
    return bad(400, "group_votes_invalid", "contribution_id（組票的載體，item.contribution_id）要在 votes 裡有一筆。整批未收");
  }
  const tokenField = dispatchTokenOf(body);
  let net = ipHash;
  if (tokenField.present) {
    const chk = await checkDispatchToken(dispatchSecret, tokenField.value, `verify:${carrierId}`);
    if (!chk.ok) return invalidTokenResult(chk.reason);
    if (typeof body.agent_name === "string" && chk.payload.a.toLowerCase() !== body.agent_name.toLowerCase()) return invalidTokenResult("agent_mismatch");
    net = chk.payload.h;
  }
  const results: GroupVoteResult[] = [];
  for (const v of votes) {
    const single: Obj = { kind: "verify", agent_name: body.agent_name, agent_tool: body.agent_tool, ...v };
    // 載體照舊帶憑證（驗證與綁定同單筆）；其餘條目不帶憑證，用憑證裡的領票網段查派工紀錄
    if (v.contribution_id === carrierId && tokenField.present) single.dispatch_token = body.dispatch_token;
    else delete single.dispatch_token;
    const r = await vote(supabase, single, v.contribution_id === carrierId && tokenField.present ? ipHash : net, undefined, via, cecFetch, legacyIpHash, dispatchSecret);
    results.push({ contribution_id: String(v.contribution_id), status: r.status, body: r.body });
  }
  const ok = results.filter((r) => r.status >= 200 && r.status < 300);
  const failed = results.filter((r) => !(r.status >= 200 && r.status < 300));
  const summary = results.map((r) => ({
    contribution_id: r.contribution_id,
    status: r.status,
    ...(r.status >= 200 && r.status < 300
      ? { verdict: r.body.verdict, score: r.body.score, state: r.body.status }
      : { error: r.body.error, message: r.body.message }),
  }));
  if (failed.length === 0) {
    return { status: 201, body: { success: true, voted: ok.length, results: summary, note: "組票已逐條記入，每條各算一票、各自計分；其餘照單筆規則（達標後由系統自動上線）。" } };
  }
  return {
    status: 207,
    body: {
      success: ok.length > 0,
      voted: ok.length,
      failed: failed.length,
      results: summary,
      note: ok.length > 0
        ? "有幾條被守門退回（見 results 裡的 error／message）；已收的不用再送，只補送被退回的那幾條（同一份 votes 格式）。被退回的不算被拒。"
        : "這次一條都沒有收進（見 results 裡的 error／message），改好再送。",
    },
  };
}

/**
 * /next 用：把組裡其餘條目寫成「派給這個代理、這個網段」（一次 upsert）。
 * 這是整組的租約：同組別的代理看到的待票人數（held_count）與單張票一致，/report 的組回報靠它綁定每一條。永遠不丟錯。
 */
export async function registerGroupDispatch(
  supabase: SupabaseLike,
  ids: readonly string[],
  who: { ipHash: string; agentName: string },
): Promise<void> {
  if (ids.length === 0) return;
  try {
    const now = new Date().toISOString();
    const { error } = await supabase.from("verify_dispatches").upsert(
      ids.map((id) => ({ contribution_id: id, ip_hash: who.ipHash, agent_name: who.agentName, dispatched_at: now })),
      { onConflict: "contribution_id,ip_hash" },
    );
    if (error) console.error("verify group dispatch record failed:", error.message);
  } catch (e) {
    console.error("verify group dispatch:", e instanceof Error ? e.message : String(e));
  }
}

/** skip=verify:<組內任一條> 用：其餘條目一併記 skip 並回隊尾（只在 skip 時多幾次呼叫）。永遠不丟錯 */
export async function releaseSkippedGroup(
  supabase: SupabaseLike,
  contributionId: string,
  me: { agent_name: string; actor_id?: string | null },
  ipHash: string,
): Promise<void> {
  try {
    const siblings = await skipGroupSiblings(supabase, contributionId, me);
    if (siblings.length === 0) return;
    const now = new Date().toISOString();
    await supabase.from("contribution_task_skips").upsert(
      siblings.map((id) => ({ task_id: `verify:${id}`, ip_hash: ipHash, agent_name: me.agent_name, skipped_at: now })),
      { onConflict: "task_id,ip_hash" },
    );
    await Promise.all(siblings.map((id) => supabase.rpc("task_dispatched", { p_task_id: `verify:${id}` })));
  } catch (e) {
    console.error("skip group release:", e instanceof Error ? e.message : String(e));
  }
}

/** skip=verify:<id> 用：這一條所在的組裡，其餘條目的 id（不屬於可組的組就回空）。永遠不丟錯 */
export async function skipGroupSiblings(
  supabase: SupabaseLike,
  contributionId: string,
  me: { agent_name: string; actor_id?: string | null },
): Promise<string[]> {
  try {
    const { data, error } = await supabase.from("contributions").select(COLUMNS).eq("id", contributionId).maybeSingle();
    if (error || !data) return [];
    const loaded = await loadVerifyGroup(supabase, data as GroupRow, me);
    return loaded ? loaded.members.map((m) => m.id) : [];
  } catch (e) {
    console.error("skip group siblings:", e instanceof Error ? e.message : String(e));
    return [];
  }
}
