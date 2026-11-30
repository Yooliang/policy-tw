import { shapeEstimate } from "../_shared/task-estimate.ts";
import { PROTOCOL_URL, PROTOCOL_VERSION } from "../_shared/protocol.ts";
import { loadElections, withElectionKey } from "../_shared/elections.ts";
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";
import { largeFileFields } from "../_shared/bulletin-large-file.ts";
import { ipHashOf } from "../_shared/contribute-handler.ts";
import { fetchMyVotedAmong } from "../_shared/my-votes.ts";
import { fetchAllRows } from "../_shared/fetch-all.ts";
import { retireIfNoOp } from "../_shared/noop-sweep.ts";
import { withTaskPolitician } from "../_shared/task-politician.ts";
import { excludeOwnAdjudications, filterAdjudicateTasks, filterAnsweredQuestionTasks, filterLeasedTasks, filterOwnSubmittedTasks, filterReportedDeadEnds, filterSkippedTasks, filterSaturatedTasks, filterVerifyCandidates, orderVerifyByHold, pickDispatchKind, fullQuestionIdsOf, LEASE_MINUTES, isManualTaskId, pickQueueTaskHead, taskTargetKey } from "../_shared/dispatch.ts";
import { bulletinSourceUrl, requiredAgree } from "../_shared/consensus.ts";
import { claimVerifyCandidate } from "../_shared/verify-claim.ts";
import { agentNameProblem, anonReservedBlock, nextIdentityFields, resolveActorFromRequest } from "../_shared/actor.ts";
import { QUOTA_DEFAULTS, submitQuotaFor } from "../_shared/contribute-handler.ts";
import { loadQuotaLimits } from "../_shared/quota-settings.ts";
import { cachedQueueCounts } from "../_shared/queue-counts-cache.ts";
import { cachedPendingAdjudications } from "../_shared/pending-adjudications-cache.ts";
import { verifyQuotaFor } from "../_shared/verify-handler.ts";
import { serveStrongLane } from "../_shared/strong-lane-claim.ts";
import { agentToolNoticeOnce } from "../_shared/agent-tool-hint.ts";
import { BULLETIN_POLICY_VERIFY_NOTE, buildLookup, isBallotNumbersTask, fetchTaskContext, fetchVerifyContext, shapeTaskCurrent, shapeVerifyCurrent, type VerifyContextData } from "../_shared/task-context.ts";
import { fetchVerificationSources, sourcesForTask, verifySourceQuery } from "../_shared/verification-sources.ts";
import { describeManualTask } from "../_shared/task-admin.ts";
import { policyLikenessNotice } from "../_shared/policy-likeness.ts";
import { SUGGESTED_TYPE } from "../_shared/task-types.ts";
import { typeSpecForTask, typeSpecForVerify } from "../_shared/type-spec-for.ts";
import { MIN_PROBABILITY } from "../_shared/system-one.ts";
import { systemVoteSources } from "../_shared/independent-sources.ts";
import { RESULTS_BATCH_MODEL_PREFIX } from "../_shared/election-results.ts";
import { REASSIGN_MODEL_PREFIX } from "../_shared/reassign-candidacy.ts";
import { CAND_NO_DUP_MODEL_PREFIX, candNoCheckForVerify } from "../_shared/cand-no-check.ts";
import { fetchDisputeContext } from "../_shared/dispute-verify.ts";
import { BUNDLE_HOW_TO, loadBundleItem } from "../_shared/bundle-verify.ts";
import { GROUP_HOW_TO, loadVerifyGroup, registerGroupDispatch, skipGroupSiblings } from "../_shared/verify-group.ts";
import { minutesUntilReset, QUOTA_WINDOW_NOTE, quotaWindowEnd, quotaWindowFields, quotaWindowStart, taipeiClock } from "../_shared/quota-window.ts";
import { parseBreakerState, pausedFields, redispatchCooldownFields } from "../_shared/agent-breaker.ts";
import { backpressureFields, parseBackpressureState } from "../_shared/dispatch-backpressure.ts";
import { createSecretWarner, dispatchTokenSecretFrom, issueDispatchToken, logDispatchBinding } from "../_shared/dispatch-token.ts";

/**
 * next — 統一派工端點（主流程之一）。無金鑰。
 * GET ?agent_name=<必填>&agent_tool=&region=
 *   → { kind:"verify", item:{contribution_id, contribution_type, payload, source_urls, agree_count, disagree_count} }
 *   → { kind:"task",   item:{task_id, task_type, target, what_we_need, hint_sources, suggested_contribution_type, estimate} }
 *     estimate＝Jev 的難度／預估時間／模型強度／難點分類（2026-11-08；沒估過是 null）
 *   → { kind:"none",   reason, retry_after_min:30 }
 * 每個回應都帶 total_pending（排除你自己後的待驗證數）與 open_tasks。
 * 決策在伺服器：待驗證>0 時約 3 verify：1 task（依該 agent_name 今天已做的數量輪替）；=0 只派 task；
 * 排除自己提交／已投過／agree 已達門檻的；用 agent_name 當種子隨機挑，避免大家拿同一筆。
 */

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
};
const CANDIDATE_POOL = 30;
/** 任務佇列一次取幾筆（contribution_queue_tasks 的 p_limit）；合格條件都在 SQL 的 LIMIT 之前，這個窗口只是一頁的大小 */
const QUEUE_WINDOW = 30;
// 憑證鑰匙不能用時，每次冷啟動警告一行（不含鑰匙）；不然 /next 靜靜地不發憑證，沒人知道跨網段為什麼還是 409
const warnNoDispatchSecret = createSecretWarner();
// 2026-09-20：從 30 降到 5——回 none 幾乎都是暫時的（別人認領中、這一輪抽到的都不合格），等 30 分鐘是白等
const RETRY_AFTER_MIN = 5;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } });
}

/** Jev 對這件任務的難度／時間／模型強度／難點估計（階段 1 只曝露、不影響派工）；沒估過、查不到都是 null，絕不擋派工 */
// deno-lint-ignore no-explicit-any
async function estimateOf(supabase: any, taskId: string) {
  try {
    const { data } = await supabase.from("task_estimates")
      .select("difficulty, time_bucket, model_need, hardness, question_version, estimated_at").eq("task_id", taskId).maybeSingle();
    return shapeEstimate(data);
  } catch (e) {
    console.error("task_estimates:", e instanceof Error ? e.message : String(e));
    return null;
  }
}

async function handle(req: Request, mark: (name: string) => void): Promise<Response> {
  if (req.method === "OPTIONS") return new Response("ok", { headers: { ...corsHeaders, "Access-Control-Max-Age": "7200" } });

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
    const supabase = createClient(supabaseUrl, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
    const url = new URL(req.url);
    let agentName = url.searchParams.get("agent_name") ?? "";
    const agentTool = url.searchParams.get("agent_tool") ?? null;
    const region = url.searchParams.get("region")?.replace(/臺/g, "台") || null;
    // 拿到不該由你處理的任務時，帶 skip=<task_id> 再打一次：釋放認領期並改派別的。
    // 沒有這個出口的話，30 分鐘的軟認領會讓主流程一直卡在同一筆（外部代理實測踩到）。
    const skipTaskId = url.searchParams.get("skip")?.trim() || null;
    // 身份：ditrust:<序號> 先向 agents-verify 換成代號與身份鍵；一般代號原樣（docs/BLUEPRINT-agent-identity.md §3）
    const ipSalt = Deno.env.get("CONTRIBUTION_IP_SALT") || supabaseUrl;
    const ipHashForIdentity = await ipHashOf(req, ipSalt);
    // 1.79.0 以前的單一 IP 雜湊：只用來查切換前投過的票（my-votes.ts），其他一律用網段雜湊（#481）
    const identity = await resolveActorFromRequest(agentName, ipHashForIdentity);
    mark("identity");
    // 逐一記 11 個平行查詢各自完成的時間（累計毫秒；起點都差不多，約等於各自耗時）
    const timed = <T,>(name: string, p: PromiseLike<T>): Promise<T> => Promise.resolve(p).then((v) => { mark("q_" + name); return v; });
    if (!identity.ok) return json({ success: false, error: "identity_invalid", message: identity.error }, identity.status);
    // 提交額度：DiTrust 帳號按帳號算（600）、匿名按來源 IP（200）；跟 contribute-handler 用同一支判斷
    const quotaLimits = await loadQuotaLimits(supabase, "tw", QUOTA_DEFAULTS); // quota_settings（主控台可調），讀不到退回常數
    const submitQuota = submitQuotaFor(identity.actor, ipHashForIdentity, quotaLimits);
    const verifyQuota = verifyQuotaFor(identity.actor, ipHashForIdentity, quotaLimits);
    const actor = identity.actor;
    agentName = actor.handle;
    const nameProblem = agentNameProblem(agentName);
    if (nameProblem) return json({ success: false, error: nameProblem }, 400);
    const reservedBlock = await anonReservedBlock(supabase, actor, "tw/next", ipHashForIdentity);
    if (reservedBlock) return json({ success: false, error: reservedBlock.code, message: reservedBlock.message }, reservedBlock.status);
    const ipHash = ipHashForIdentity;
    const windowStart = quotaWindowStart(); // 額度時段起點（2026-10-29 起每 4 小時一段，台北 00／04／08／12／16／20 點）
    const seed = `${agentName}|${ipHash}|${Date.now()}`;

    // 跳過＝「這題我不答」（使用者 2026-09-20）：跟派過一樣排到後面，不再按 IP 記 24 小時不派（會連坐同機的其他代理）。
    // 要在分流之前寫：這一輪若輪到 verify，後面派任務的那段根本不會跑到。skips 表只留紀錄。
    // 只有佇列上真實存在的 task_id 才算（#466 C）：`task_dispatched` 對不存在的 id 會新插一列（非 verify: 的列還會觸發 gap_events
    // opened／closed，那張表只增不刪），匿名帶任意字串就能一直灌大。不存在的 skip 整段忽略（不記 skips、不推回隊尾），
    // 下面「釋放自己的認領」與「這一輪別立刻派回同一筆」照舊（對不存在的 id 本來就沒東西可釋放或排除）。
    let skipKnown = false;
    if (skipTaskId) {
      const { data: known, error: knownErr } = await supabase.from("task_dispatches").select("task_id").eq("task_id", skipTaskId).maybeSingle();
      if (knownErr) throw new Error(`skip lookup: ${knownErr.message}`);
      skipKnown = !!known;
    }
    if (skipTaskId && skipKnown) {
      const { error: skipErr } = await supabase.from("contribution_task_skips").upsert(
        { task_id: skipTaskId, ip_hash: ipHash, agent_name: agentName, skipped_at: new Date().toISOString() },
        { onConflict: "task_id,ip_hash" },
      );
      if (skipErr) throw new Error(`skip record: ${skipErr.message}`);
      try {
        // 自動缺口與手動任務（task_id＝任務 uuid）都是佇列上的列，跳過一樣回到隊尾
        await supabase.rpc("task_dispatched", { p_task_id: skipTaskId });
      } catch (e) { console.error("skip push-back:", e instanceof Error ? e.message : String(e)); }
      // 組票（1.145.0）：skip=verify:<組內任一條> 放掉整組，其餘條目一併記 skip 並回隊尾（只在 skip 時多幾次呼叫）
      if (skipTaskId.startsWith("verify:")) {
        try {
          const siblings = await skipGroupSiblings(supabase, skipTaskId.slice("verify:".length), { agent_name: agentName, actor_id: actor.actor_id });
          if (siblings.length > 0) {
            await supabase.from("contribution_task_skips").upsert(
              siblings.map((id) => ({ task_id: `verify:${id}`, ip_hash: ipHash, agent_name: agentName, skipped_at: new Date().toISOString() })),
              { onConflict: "task_id,ip_hash" },
            );
            await Promise.all(siblings.map((id) => supabase.rpc("task_dispatched", { p_task_id: `verify:${id}` })));
          }
        } catch (e) { console.error("skip group release:", e instanceof Error ? e.message : String(e)); }
      }
    }

    // 待驗證池：在 SQL 裡就排掉這台機器提交的、投過的、已達門檻的，撈出來的就是真的能投的最早 N 筆。
    // 原本先取最早 30 筆再在這裡排，機器投完那 30 筆就整池是死的，第 31 筆之後永遠看不到（2026-09-19）。
    // 投票人是誰（維護者 2026-11-04：投票不看 IP）：DiTrust 帳號按 actor_id、匿名按代號；網段雜湊只留著記錄與額度。
    const poolActorId = actor.level === "ditrust" ? actor.actor_id : null;
    // 沒人在做的先派（2026-11-09）：p_skip_held=TRUE 把「握著的人數 >= 還缺票數」的票先擋掉；整池都擋光時下面 refillHeld 用 FALSE 再要一次（不餓死）
    const poolArgs = { p_ip_hash: ipHash, p_region: region, p_limit: CANDIDATE_POOL, p_agent_name: agentName, ...(poolActorId ? { p_actor_id: poolActorId } : {}) };
    const pendingQuery = supabase.rpc("contribution_verify_pool", { ...poolArgs, p_skip_held: true });

    // 驗證／任務的比例以前按 agent_name 當天累計——那是全站唯一還在用代號當身份的地方，
    // 而代號是自報的：換一個新代號就把欠的驗證洗掉，老實沿用舊代號的反而動不了
    // （ballyhoo-4d 2026-09-21 實測：兩隻代理共用一個代號，合計 16 任務／10 驗證，
    // 要再投 41 票才輪得到下一筆任務）。額度、投票去重、驗證池早就都按來源 IP 算，
    // 比例也改用同一把尺——下面的 ipVoteRes／ipContribRes 就是，不必另外查。
    const [pendingRes, countsRes, adjRows, mySubmittedRows, autoRes, ipContribRes, ipVoteRes, myAnswersRows, skipsRes, breakerRes, backpressureRes] = await Promise.all([
      timed("pool", pendingQuery),
      timed("counts", cachedQueueCounts(region, () => supabase.rpc("contribution_queue_task_counts", { p_region: region })) /* 佇列上各型別的任務數（自動缺口＋手動任務）：open_tasks 讀計數，不撈清單；最多 60 秒前的值（2026-11-19，每次 1.0～1.5 秒） */),
      timed("adj", // 未定案的裁決（等它的票就好，先不再派同一筆的裁決任務）；全站共用，最多 60 秒前的清單（2026-11-19，見 _shared/pending-adjudications-cache.ts）
      cachedPendingAdjudications(() =>
        fetchAllRows<{ payload: Record<string, unknown> }>("pending adjudications", (from, to) =>
          supabase.from("contributions").select("payload").eq("contribution_type", "adjudication")
            .in("status", ["pending", "verified"]).order("created_at", { ascending: true }).range(from, to)))),
      timed("my_submitted", // 這個代理（同代號或同來源 IP）交過、還在等票的任務（資料庫還沒變，缺口會被重算出來，不該再派）
      fetchAllRows<{ task_id: string }>("my submitted tasks", (from, to) =>
        supabase.from("contributions").select("task_id").or(`agent_name.eq.${agentName},contributor_ip_hash.eq.${ipHash}`)
          .in("status", ["pending", "verified"]).not("task_id", "is", null).order("created_at", { ascending: false }).range(from, to))),
      timed("auto", // 任務列的候選（自動缺口＋open 的手動任務，同一張佇列；2026-10-08 起手動任務也由排程寫進 task_dispatches）（2026-10-02 移到這裡跟其他查詢平行跑；原本排在後面單獨 await）。
      // 「有人回報查無」改成下面只查候選的那幾十筆，不再翻整張貢獻表。
      supabase.rpc("contribution_queue_tasks", { p_type: null, p_region: region, p_limit: QUEUE_WINDOW, p_seed: seed, p_ip_hash: ipHash, p_agent: agentName })),
      timed("ip_contrib", // 匿名：「每個來源 IP 每個時段」，同一台機器多個代號共用一份（按 agent_name 數會偏低）。
      // DiTrust 帳號：按帳號（actor_id）數，見 submitQuotaFor。
      supabase.from("contributions").select("id", { count: "exact", head: true })
        .eq(submitQuota.column, submitQuota.value).gte("created_at", windowStart.toISOString())),
      timed("ip_vote", supabase.from("contribution_votes").select("id", { count: "exact", head: true })
        .eq(verifyQuota.column, verifyQuota.value).gte("created_at", windowStart.toISOString())),
      timed("my_answers", // 這個代理（同代號或同來源 IP）答過的提問，含已上線：question_answers 只記代號，換代號就擋不住。
      // 含 applied 表示這份只會成長、不會退場，跟「my votes」同一類，要翻頁撈（2026-09-19）
      fetchAllRows<{ task_id: string }>("my answered questions", (from, to) =>
        supabase.from("contributions").select("task_id").eq("contribution_type", "question_answer")
          .or(`agent_name.eq.${agentName},contributor_ip_hash.eq.${ipHash}`)
          .in("status", ["pending", "verified", "applied"]).not("task_id", "is", null)
          .order("created_at", { ascending: true }).range(from, to))),
      timed("skips", // skip 不再按 IP 排除（2026-09-20）：這裡只是佔位，保留解構順序
      Promise.resolve({ data: [], error: null })),
      timed("breaker", // 代理斷路器（20261114080000）：視窗內領走多件卻沒有任何回報就暫停；查不到（函式還沒上線）當成沒暫停，不擋派工
      Promise.resolve(supabase.rpc("agent_breaker_state", { p_agent: agentName })).catch((e: unknown) => ({ data: null, error: { message: e instanceof Error ? e.message : String(e) } }))),
      timed("backpressure", // 待驗上限（20261130170000）：這個代理自己交的、還在等票的件數；查不到（函式還沒上線）當成沒被擋，不擋派工
      Promise.resolve(supabase.rpc("dispatch_backpressure_state", { p_agent: agentName })).catch((e: unknown) => ({ data: null, error: { message: e instanceof Error ? e.message : String(e) } }))),
    ]);
    for (const r of [pendingRes, countsRes, ipContribRes, ipVoteRes, skipsRes]) {
      if (r.error) throw new Error(r.error.message);
    }
    if (autoRes.error) throw new Error(`auto tasks: ${autoRes.error.message}`);
    mark("queries");
    // deno-lint-ignore no-explicit-any
    // 只排除這一次呼叫剛跳過的那一筆（別立刻派回同一題）；之前的 skip 靠「派過就排後面」處理
    const skippedTaskIds = new Set<string>(skipTaskId ? [skipTaskId] : []);
    void skipsRes;
    // deno-lint-ignore no-explicit-any
    const pendingAdjudicated = new Set<string>((adjRows as any[]).map((r) => r.payload?.contribution_id).filter((v): v is string => typeof v === "string"));
    // deno-lint-ignore no-explicit-any
    const mySubmittedTaskIds = new Set<string>([...(mySubmittedRows as any[]), ...(myAnswersRows as any[])]
      .map((r) => r.task_id).filter((v): v is string => typeof v === "string"));
    // deno-lint-ignore no-explicit-any
    // 這個投票人投過票的貢獻 id，只查「這次會比對到的那幾筆」（驗證池候選、它們若是裁決則含原貢獻、佇列裡的裁決任務的原貢獻）。
    // 以前是把他的全部歷史票翻頁撈回來（ilike 無索引，一頁約 350ms、約佔資料庫總耗時一成）；現在帶 id 清單走 contribution_id 索引。
    // 用途與身份判斷不變：裁決要排掉對原貢獻投過票的人；驗證池本身在 SQL 排過，這份是第二道（見 _shared/my-votes.ts）。
    const myVotedOriginalIds = new Set<string>();
    const myVotedChecked = new Set<string>();
    const loadMyVoted = async (ids: readonly string[]): Promise<void> => {
      const todo = [...new Set(ids)].filter((id) => !myVotedChecked.has(id));
      if (todo.length === 0) return;
      for (const id of await fetchMyVotedAmong(supabase, { agentName, actorId: actor.actor_id }, todo)) myVotedOriginalIds.add(id);
      for (const id of todo) myVotedChecked.add(id);
    };
    const originalIdOfPayload = (payload: unknown): string[] => {
      const v = payload && typeof payload === "object" ? (payload as Record<string, unknown>).contribution_id : null;
      return typeof v === "string" ? [v] : [];
    };
    const votedIdsForPool = (rows: readonly { id: string; contribution_type: string; payload: unknown }[]): string[] =>
      rows.flatMap((r) => [r.id, ...(r.contribution_type === "adjudication" ? originalIdOfPayload(r.payload) : [])]);
    const votedIdsForQueue = (rows: readonly { task_type: string; target: unknown }[]): string[] =>
      rows.filter((t) => t.task_type === "adjudicate").flatMap((t) => originalIdOfPayload(t.target));
    // deno-lint-ignore no-explicit-any
    await loadMyVoted([...votedIdsForPool((pendingRes.data ?? []) as any[]), ...votedIdsForQueue((autoRes.data ?? []) as any[])]);
    mark("my_votes");

    type PendingRow = {
  /** contribution_verify_pool 回的有效門檻（2026-09-20） */
  effective_required?: number | null;
  /** contribution_verify_pool 回的目前分數／目標分數（2026-09-21 票數→分數） */
  score?: number | null;
  target_score?: number | null;
  /** 訪客看得到的（提問回答、web_request 任務）：先驗 */
  visitor_facing?: boolean | null;
  /** 裁決：排訪客之後的第二順位（2026-09-21） */
  adjudication_facing?: boolean | null;
      id: string; contribution_type: string; payload: unknown; source_urls: string[]; note: string | null; task_id: string | null;
      agent_name: string; agent_tool: string | null; contributor_ip_hash: string; agree_count: number; disagree_count: number; unsure_count: number;
      status: string; created_at: string;
      /** 單一佇列的排序鍵（contribution_verify_pool 回；沒有列時＝created_at） */
      queue_at?: string | null;
      /** 別的代理握著的人數（contribution_verify_pool 回；2026-11-09） */
      held_count?: number | null;
    };
    // deno-lint-ignore no-explicit-any
    const me = { agent_name: agentName, ip_hash: ipHash, voted_ids: myVotedOriginalIds };
    // 候選整理（驗證池的原始列 → 可派清單）：排自己的、裁決不給原提交者、零人握著的排前面、退空操作的更正。
    // 抽成函式是因為「整池都被握滿」時要用同一套再整理一次（refillHeld）。
    const prepareCandidates = async (rows: PendingRow[]): Promise<PendingRow[]> => {
      await loadMyVoted(votedIdsForPool(rows)); // 第一次已查過的會略過；refillHeld 帶來新列時才再查
      const rawCandidates = filterVerifyCandidates(rows, me);
      // 裁決的驗證不派給原貢獻的提交者。
      // 2026-09-21 起這一段主要在 SQL（contribution_verify_pool，LIMIT 之前）：放在這裡篩，
      // 會讓窗口先被不合格的裁決塞滿再全部丟掉，/next 就看不到任何候選（#119 的回歸）。
      // 這裡留著當第二道，它多比對一個 agent_name。
      const adjOriginalIds = rawCandidates.filter((c) => c.contribution_type === "adjudication")
        .map((c) => (c.payload && typeof c.payload === "object" ? (c.payload as Record<string, unknown>).contribution_id : null))
        .filter((v): v is string => typeof v === "string");
      let out = rawCandidates;
      if (adjOriginalIds.length > 0) {
        const { data: originals, error: oErr } = await supabase.from("contributions").select("id, agent_name, contributor_ip_hash").in("id", adjOriginalIds);
        if (oErr) throw new Error(`originals lookup: ${oErr.message}`);
        out = excludeOwnAdjudications(rawCandidates, (originals ?? []) as Array<{ id: string; agent_name: string; contributor_ip_hash: string }>, me, myVotedOriginalIds);
      }
      // 沒人在做的先派（2026-11-09）：零人握著的排在只有部分人握著的前面（各組內維持 queue_at 順序）
      out = orderVerifyByHold(out);
      // 派工當下再比一次空操作（2026-09-23 W-Policy：前一筆更正剛套用、10 分鐘一次的掃地機還沒跑到，這筆就派出去了）。
      // 只看排頭、最多退 3 筆：退池是寫入，不在這裡掃整個窗口；重比失敗就照常派，不擋派工。
      for (let i = 0; i < 3 && out.length > 0 && out[0]!.contribution_type === "correction"; i++) {
        let retired = false;
        try { retired = await retireIfNoOp(supabase, out[0]!.id); } catch (e) { console.error("retireIfNoOp:", e instanceof Error ? e.message : String(e)); }
        if (!retired) break;
        out = out.slice(1);
      }
      return out;
    };
    let candidates = await prepareCandidates((pendingRes.data ?? []) as PendingRow[]);
    // 退路（不餓死）：沒有「沒握滿」的驗證票、任務也給不出來時，用 p_skip_held=FALSE 再要一次＝維持原行為，把握滿的也派出去
    let heldRefilled = false;
    const refillHeld = async (): Promise<boolean> => {
      if (heldRefilled || verifyFull) return false;
      heldRefilled = true;
      const { data, error } = await supabase.rpc("contribution_verify_pool", { ...poolArgs, p_skip_held: false });
      if (error) { console.error("verify pool refill:", error.message); return false; }
      candidates = await prepareCandidates((data ?? []) as PendingRow[]);
      verifyTried = false;
      return candidates.length > 0;
    };
    const totalPending = candidates.length;
    // deno-lint-ignore no-explicit-any
    // 佇列上各型別的任務總數（contribution_queue_task_counts，含手動任務；不是 30 筆切片）
    const autoTotals: Record<string, number> = Object.fromEntries(((countsRes.data ?? []) as any[]).map((r) => [String(r.task_type), Number(r.total)]));
    // 任務列：自動缺口（auto:…）與 open 的手動任務（task_id＝任務 uuid，派工臂 manual_visitor／manual_open）在同一張佇列、同一支函式讀出來，
    // 排隊位置（queue_at）全由排程算好——/next 不再撈 contribution_tasks 清單、不再自己算排位（2026-10-08；09-23 Disk IO 事故後的裁決：缺口由排程寫進佇列、派工只讀佇列）。
    type QueueRow = { task_id: string; task_type: string; target: unknown; what_we_need: string; hint_sources: string[]; reward: number; queue_at: string };
    const queueRaw = (autoRes.data ?? []) as QueueRow[];
    type ManualRow = { id: string; title: string; description: string | null; task_type: string; target: unknown; region: string | null; priority: number; reward: number; source: string | null; suggested_by: string | null; hint_sources: string[] | null; created_at: string };

    // 在途數與「有人回報查無」只查這一輪的候選（任務列前 30 筆），不再翻整張貢獻表（2026-10-02）。
    // 這兩個集合只拿來過濾候選（下面手動、自動各一處），所以規則完全不變，只是範圍從「全站」縮到這幾十筆。
    // 原本每次 /next 都把全站在途貢獻（約 3 千筆、3 頁）和所有「查無」回報翻完，只為了檢查 50 個候選。
    const candidateTaskIds = [...new Set(queueRaw.map((t) => t.task_id).filter((v): v is string => typeof v === "string"))];
    const inFlightByTask = new Map<string, number>();
    const deadEndTaskIds = new Set<string>();
    if (candidateTaskIds.length > 0) {
      const [{ data: ifRows, error: ifErr }, { data: deRows, error: deErr }] = await Promise.all([
        // query-bounds: ok — 只查候選（≤50 個 task_id）底下的在途貢獻
        supabase.from("contributions").select("id, task_id, bundle_id")
          .in("status", ["pending", "verified", "disputed"]).in("task_id", candidateTaskIds).limit(1000),
        // query-bounds: ok — 只查候選 task_id 的「查無」回報（有 payload->>'task_id' 的表達式索引）
        supabase.from("contributions").select("payload").eq("contribution_type", "no_change")
          .in("status", ["pending", "verified"]).in("payload->>task_id", candidateTaskIds).limit(1000),
      ]);
      if (ifErr) throw new Error(`in-flight lookup: ${ifErr.message}`);
      if (deErr) throw new Error(`no_change lookup: ${deErr.message}`);
      // 一人一包：同一包只算一筆（與 SQL 的 COUNT(DISTINCT coalesce(bundle_id, id)) 一致）
      const seenInFlight = new Set<string>();
      for (const r of (ifRows ?? []) as Array<{ id: string; task_id: string | null; bundle_id: string | null }>) {
        if (typeof r.task_id !== "string") continue;
        const unit = `${r.task_id}|${r.bundle_id ?? r.id}`;
        if (seenInFlight.has(unit)) continue;
        seenInFlight.add(unit);
        inFlightByTask.set(r.task_id, (inFlightByTask.get(r.task_id) ?? 0) + 1);
      }
      for (const r of (deRows ?? []) as Array<{ payload: Record<string, unknown> | null }>) {
        const id = r.payload && typeof r.payload === "object" ? r.payload.task_id : null;
        if (typeof id === "string") deadEndTaskIds.add(id);
      }
    }
    mark("scoped");
    const openTasks = Object.values(autoTotals).reduce((a: number, b: number) => a + b, 0);

    // 提問任務（task_type="question"）：已滿 3 份答案的不再派、這個代理已經答過的不再派給他。
    // 提問彼此的先後（支持度 stance_up 高的先、再依進佇列時間）已經由 SQL 排在 contribution_queue_tasks 的順序裡（stance_up 是排程寫進 target 的），這裡不再排序。
    const questionRows = queueRaw.filter((t) => t.task_type === "question" && isManualTaskId(t.task_id));
    const questionIds = [...new Set(questionRows
      .map((t) => (t.target && typeof t.target === "object" ? (t.target as Record<string, unknown>).question_id : null))
      .filter((v): v is string => typeof v === "string"))];
    let queueRows = queueRaw;
    if (questionIds.length > 0) {
      const questionTaskIds = questionRows.map((t) => t.task_id);
      const [{ data: qRows, error: qErr }, { data: qaRows, error: qaErr }, { data: inFlightRows, error: ifErr }] = await Promise.all([
        supabase.from("citizen_questions").select("id, answer_count").in("id", questionIds),
        supabase.from("question_answers").select("question_id, agent_name").in("question_id", questionIds),
        // 還在等票的答案也佔名額
        supabase.from("contributions").select("task_id").eq("contribution_type", "question_answer")
          .in("status", ["pending", "verified"]).in("task_id", questionTaskIds).limit(1000),
      ]);
      if (qErr) throw new Error(`citizen_questions lookup: ${qErr.message}`);
      if (qaErr) throw new Error(`question_answers lookup: ${qaErr.message}`);
      if (ifErr) throw new Error(`in-flight answers lookup: ${ifErr.message}`);
      const inFlightByTaskId = new Map<string, number>();
      for (const r of (inFlightRows ?? []) as Array<{ task_id: string }>) inFlightByTaskId.set(r.task_id, (inFlightByTaskId.get(r.task_id) ?? 0) + 1);
      const fullQuestionIds = fullQuestionIdsOf((qRows ?? []) as Array<{ id: string; answer_count: number }>, questionRows, inFlightByTaskId);
      const mine = agentName.toLowerCase();
      const answeredQuestionIds = new Set(((qaRows ?? []) as Array<{ question_id: string; agent_name: string }>).filter((r) => r.agent_name.toLowerCase() === mine).map((r) => r.question_id));
      queueRows = filterAnsweredQuestionTasks(queueRaw, answeredQuestionIds, fullQuestionIds);
    }

    // 額度直接回給代理：以前它只能一直做到撞上 429 才知道用完了，
    // 而 429 是在 POST /report 才發生——那時候查證的工都已經做完，白費。
    const quota = {
      scope: `提交：${submitQuota.scope}；驗證：${verifyQuota.scope}。${QUOTA_WINDOW_NOTE}；這個時段到 ${taipeiClock(quotaWindowEnd())}（台北）重置；同一台機器的多個匿名代號共用`,
      ...quotaWindowFields(),
      submit: {
        limit: submitQuota.limit,
        used: ipContribRes.count ?? 0,
        remaining: Math.max(0, submitQuota.limit - (ipContribRes.count ?? 0)),
      },
      verify: {
        limit: verifyQuota.limit,
        used: ipVoteRes.count ?? 0,
        remaining: Math.max(0, verifyQuota.limit - (ipVoteRes.count ?? 0)),
      },
    };
    // 額度用完就只派另一種（2026-10-22）：提交額度用完 → 只派驗證票（派任務，代理查完交件吃 429，白做）；
    // 驗證額度用完 → 只派任務。兩邊都用完、或提交用完又沒有合格驗證票 → 回 none 並說明（見下面 submitFull 那段）。額度還有時一字不變。
    const submitFull = quota.submit.remaining <= 0;
    const verifyFull = quota.verify.remaining <= 0;
    // protocol_version：代理拿它跟自己手上那份 skill.md 的版本比，不一樣就要重讀再繼續。
    // 不然協議改了，還在跑的代理會照舊規則做到下一次重啟。
    // agent：伺服器解析出來的身份（序號登入時代理不知道自己的代號是什麼，這裡告訴它；藍圖 §3）
    // notice：agent_tool 只填別名（claude-code/haiku）拆不出版本，統計頁只能歸進「未標版本」一列。
    // 不擋派工——agent_tool 選填、也驗不了真假；每輪提醒一次，代理下次就改得掉（協議 1.44.0）。
    const toolNotice = await agentToolNoticeOnce(supabase, agentName, agentTool);
    const base = { success: true, ...nextIdentityFields(actor, agentName), agent_tool: agentTool, total_pending: totalPending, open_tasks: openTasks, queue: "single", quota, protocol_version: PROTOCOL_VERSION, docs: PROTOCOL_URL, ...(toolNotice ? { notice: toolNotice } : {}) };

    // 派工憑證（#484，協議 1.81.0）：派出的那一筆簽一張，綁 task_id、派出時間、自報代號與這次領任務的來源網段，期限同認領期。
    // 不寫資料庫、不新增清單查詢；沒有鑰匙時不發（代理照舊走網段比對）。追查只進 log：只有識別碼與雜湊前 8 碼。
    const dispatchSecret = dispatchTokenSecretFrom((k) => Deno.env.get(k));
    warnNoDispatchSecret((k) => Deno.env.get(k));
    const tokenFor = async (taskId: string): Promise<Record<string, unknown>> => {
      try {
        const issued = await issueDispatchToken(dispatchSecret, { taskId, agentName, ipHash });
        if (!issued) return {};
        logDispatchBinding({ event: "dispatch_token_issued", endpoint: "next", task_id: taskId, agent_name: agentName, token_id: issued.tokenId, issued_net: ipHash });
        return { dispatch_token: issued.token, dispatch_token_expires_at: issued.expiresAt };
      } catch (e) {
        console.error("dispatch token:", e instanceof Error ? e.message : String(e));
        return {};
      }
    };

    // 強模型待辦（1.126.0）：GET /next?lane=strong[&list=1][&task_id=…]，標頭 x-strong-lane-key ＝ STRONG_LANE_KEY 才通；
    // 一般派工絕對不會派這種任務（contribution_queue_tasks 排除）。邏輯在 _shared/strong-lane-claim.ts。
    if (url.searchParams.get("lane") === "strong") {
      return await serveStrongLane({ supabase, req, url, agentName, agentTool, ipHash, base, tokenFor, json, retryAfterMin: RETRY_AFTER_MIN });
    }

    // 斷路器暫停中：不派任何東西。skip 已在上面記成「回報」，所以帶 skip 的請求不會剛好被自己擋住
    if (breakerRes.error) console.error("agent_breaker_state:", breakerRes.error.message);
    const breaker = breakerRes.error ? null : parseBreakerState(breakerRes.data);
    if (breaker?.paused) {
      console.log(JSON.stringify({ event: "agent_breaker_paused", agent_name: agentName, leases: breaker.leases, reports: breaker.reports, retry_after_seconds: breaker.retry_after_seconds }));
      return json({ ...base, ...pausedFields(breaker) });
    }

    // 待驗上限（2026-11-30，擁有者裁示「任務跑完，就派它的驗證」）：自己交的還在等票的件數超過上限，只派驗證票、不派任務。skip 不受影響
    if (backpressureRes.error) console.error("dispatch_backpressure_state:", backpressureRes.error.message);
    const backpressure = backpressureRes.error ? null : parseBackpressureState(backpressureRes.data);

    // 驗證只試一次認領（2026-10-14）：隊頭是驗證但全被同網段的並行請求認領走了，就改派任務；最後的「任務給不出來退回驗證」不再重試
    let verifyTried = false;
    const serveVerify = async (): Promise<Response | null> => {
      if (verifyTried || verifyFull) return null;
      verifyTried = true;
      mark("verify_start");
      // 單一佇列（2026-09-22）：池子已照 queue_at 排，第一筆就是等最久的（訪客看得到的、被插隊的在 1980 年段）。
      // 桶子（訪客／裁決／來源等級／隨機）全部退場：等最久的先，每一筆都輪得到。
      // 派發即綁定（2026-09-21）：記下「這一筆派給了這個來源 IP」，投票時要求對得上。
      // 代理不能自己挑題目——contributions-feed 是公開的、id 拿得到，所以光關掉
      // 可以列清單的端點擋不住，執行點在這裡。
      // 原子認領（2026-10-14）：同網段並行的 /next 都在對方寫入前讀了池子，會拿到同一筆；認領不到就換下一筆（_shared/verify-claim.ts）
      const claim = await claimVerifyCandidate(supabase, candidates, { ipHash, agentName });
      if (claim.taken.length > 0) console.log(JSON.stringify({ event: "verify_claim_taken", endpoint: "next", agent_name: agentName, net: ipHash.slice(0, 8), taken: claim.taken, served: claim.pick?.id ?? null }));
      const pick = claim.pick;
      if (!pick) return null;
      // 派過就往後排（task_dispatched：dispatch_count＋1，觸發器重算 queue_at；有票的驗證票只往後 1 小時，沒票 7 天）；記不成不影響派工
      try { await supabase.rpc("task_dispatched", { p_task_id: `verify:${pick.id}` }); } catch (e) { console.error("task_dispatched(verify):", e instanceof Error ? e.message : String(e)); }
      // profile_gap 交的沒帶 politician_id：跟落庫一樣用任務編號指的那位，驗證者看到的身份比對才跟落庫一致（#215 的原則）
      const verifyPayload = (withTaskPolitician(pick.contribution_type, pick.payload && typeof pick.payload === "object" ? pick.payload : {}, pick.task_id)) as Record<string, unknown>;
      const verifyContext = await fetchVerifyContext(supabase, pick.contribution_type, verifyPayload, pick.id);
      // 爭點驗證（2026-10-18）：票數超過線（同主控台「投太多輪」，門檻只在 SQL）→ 附前面每一票的結論與理由，並改成針對爭點判斷
      const dispute = await fetchDisputeContext(supabase, pick.id);
      // 一人一包（1.131.0）：載體附整包條目（item.bundle）；舊代理拿到同一個 item、只是多一個欄位
      const bundleView = await loadBundleItem(supabase, pick.id);
      // 同公報組票（1.145.0）：不是一人一包、不是爭點票時，把同人同公報同代理還在排隊的單條政見併進這張票；一次租整組（派工紀錄一併寫入）
      const groupLoaded = !bundleView && !dispute
        ? await loadVerifyGroup(supabase, pick as never, { agent_name: agentName, actor_id: actor.actor_id })
        : null;
      if (groupLoaded) await registerGroupDispatch(supabase, groupLoaded.members.map((m) => m.id), { ipHash, agentName });
      // #7（2026-09-21）：既有票一併送去（去識別在 shapeVotes 做）。query-bounds: ok — 一筆貢獻的票是個位數
      const { data: priorVotes } = await supabase.from("contribution_votes")
        .select("verdict, weight, note, evidence_url, created_at").eq("contribution_id", pick.id).order("created_at", { ascending: true }).limit(50);
      // 分數（2026-09-21 票數→分數）：池子回 target_score 就用它，舊池子只有 effective_required 時退回它；
      // 兩者都沒有就不傳，shapeVerifyCurrent 會照舊不附 scoring 區塊
      const verifyCurrent = shapeVerifyCurrent(pick.contribution_type, verifyPayload, {
        ...verifyContext,
        votes: (priorVotes ?? []) as VerifyContextData["votes"],
        source_urls: Array.isArray(pick.source_urls) ? (pick.source_urls as string[]) : null,
        score: pick.score,
        target_score: typeof pick.target_score === "number" ? pick.target_score : pick.effective_required,
      });
      // 查證來源（2026-09-29）：原本只有任務附，驗證者投票時看不到——苗栗議員那批一小時 28 張「無法判斷」，
      // 都說官方名冊還沒公布，其實登記彙總表早就在。撈不到就不附，不能讓派驗證失敗。
      {
        const sq = verifySourceQuery(pick.contribution_type, verifyPayload, (verifyContext.politicians?.[0] ?? null) as Record<string, unknown> | null);
        if (sq) {
          try {
            const hints = sourcesForTask(await fetchVerificationSources(supabase), sq);
            if (hints.length > 0) (verifyCurrent as Record<string, unknown>).verification_sources = hints;
          } catch (e) {
            console.error("verify verification_sources:", e instanceof Error ? e.message : String(e));
          }
        }
      }
      // 系統來源票（2026-09-19，4 票變 3+1）：Jev 核過提交的來源就給代理看。它是正式的一票，不是提示——
      // supported 讓門檻 −1、not_supported 算一張反對；機率不到門檻或抓不到正文＝棄權，這裡照實給 abstain。
      {
        const { data: sv } = await supabase.from("jev_decisions").select("choice, probability, asked_at, probabilities, model, state")
          .eq("subject_type", "contribution").eq("subject_id", pick.id).eq("question", "source_support")
          .order("asked_at", { ascending: false }).limit(1).maybeSingle();
        if (sv) {
          const counts = Number(sv.probability) >= MIN_PROBABILITY && (sv.choice === "supported" || sv.choice === "not_supported");
          // 中選會名冊逐位核對（2026-09-24）：系統知道哪一欄對不上，就把衝突攤給驗證者看、改問「哪一個才對」——
          // 光把門檻 3 拉到 4，只是把「這個人在不在名冊上」這個問錯的問題多問幾次（leatherback）。不給系統任何新權力。
          const rosterState = typeof sv.model === "string" && sv.model.startsWith("policy-tw/roster-batch") ? (sv.state ?? {}) as Record<string, unknown> : null;
          if (rosterState) {
            (verifyCurrent as Record<string, unknown>).roster_check = sv.choice === "supported"
              ? {
                result: "系統已逐位核對中選會名冊：姓名、縣市、政黨都對得上。",
                // 2026-10-01：名冊逐位吻合的目標分數是 1，一張同意就通過、不必兩台機器——所以這一票要真的對過名冊那一列
                target_note: "名冊逐位吻合的參選紀錄目標分數是 1：你核對名冊無誤投 agree 就會通過。請打開名冊確認這一列的姓名、縣市、政黨、選舉別，note 寫出對到哪一列；發現任何一欄不對就投 disagree。",
                pdf_url: rosterState.pdf_url,
              }
              : {
                conflict: `系統已逐位核對中選會名冊：${String(rosterState.reason ?? "有欄位對不上")}。`,
                question: "請打開名冊判斷哪一個才對。名冊為準、本筆寫錯 → 投 disagree，evidence_url 放名冊網址、note 寫名冊上那一列；確定本筆才對（名冊有誤或系統讀錯）→ 投 agree 並寫明理由。「這個人確實在名冊上」不是投同意的理由——問題是本筆寫的欄位對不對。",
                pdf_url: rosterState.pdf_url,
              };
          }
          // 整批補選舉結果（2026-10-06）：系統逐位核對中選會名單，全部對得上才投；對不上的是哪幾位已列在 current.items
          if (typeof sv.model === "string" && sv.model.startsWith(RESULTS_BATCH_MODEL_PREFIX)) {
            const st = (sv.state ?? {}) as Record<string, unknown>;
            (verifyCurrent as Record<string, unknown>).results_check = sv.choice === "supported"
              ? { result: `系統已逐位核對中選會名單：${st.checked ?? "?"} 位全部對得上（同名、同縣市、地區與當選與否都一致）。`, target_note: "這一筆的目標分數因此是 1：你打開那一頁核對無誤投 agree 就會上線，note 寫你核對了哪一頁、幾位。" }
              : { result: `系統逐位核對中選會名單，有 ${Array.isArray(st.mismatches) ? st.mismatches.length : "?"} 位對不上，這一筆沒有系統票、目標分數 2。`, question: "對不上的那幾位在 current.items 最前面（status 不是 match）。請判斷是交件錯了、還是我們的地區或姓名寫法讓系統比不到。" };
          }
          // 參選紀錄改掛（2026-10-06）：系統拿中選會名冊那一列的出生年核新舊兩人，理由照實給
          if (typeof sv.model === "string" && sv.model.startsWith(REASSIGN_MODEL_PREFIX)) {
            const st = (sv.state ?? {}) as Record<string, unknown>;
            (verifyCurrent as Record<string, unknown>).reassign_check = {
              result: `系統核對中選會名冊：${String(st.reason ?? "")}`,
              cec_birth_year: st.cec_birth_year ?? null, from_birth_year: st.from_birth_year ?? null, to_birth_year: st.to_birth_year ?? null,
            };
          }
          // 號次重複（2026-10-08，補號次）：同一個號次單位裡跟另一位同號，理由與衝突的是誰照實給
          if (typeof sv.model === "string" && sv.model.startsWith(CAND_NO_DUP_MODEL_PREFIX)) {
            (verifyCurrent as Record<string, unknown>).cand_no_check = candNoCheckForVerify((sv.state ?? {}) as Record<string, unknown>, (verifyPayload as Record<string, unknown>).cand_no);
          }
          // 身份檢查（2026-11-08）：疑似已是既有人物／等票中的另一筆交件。系統只多要一張人票，指認請照 identity_candidates 自己判斷
          const idHold = ((sv.state ?? {}) as Record<string, unknown>).identity_hold as Record<string, unknown> | undefined;
          if (idHold && typeof idHold === "object") {
            (verifyCurrent as Record<string, unknown>).identity_check = {
              conflict: `系統比對同場同單位的人物：${String(idHold.reason ?? "疑似重複")}。`,
              question: "請自己查證：這一筆的人和上面說的是不是同一個人？是同一個人 → 這筆不該建新人物（agree 時請在 resolved_politician_id 指認既有那位）；確定是不同人 → agree 並用 resolved_politician_id=\"new\"，note 寫憑什麼分辨（號次、出生年、單位）。這一票不是系統反對：系統只是多要一張人票（目標 +1），不會退件。",
            };
          }
          (verifyCurrent as Record<string, unknown>).system_vote = {
            verdict: counts ? sv.choice : "abstain", raw: sv.choice, probability: Number(sv.probability), checked_at: sv.asked_at,
            // 每一欄的判定（confirmed／contradicted／absent＋機率）：告訴代理哪一欄沒被證明，去補那一欄的來源
            fields: sv.probabilities ?? null,
            min_probability: MIN_PROBABILITY,
            // 多個獨立來源（2026-10-09，policy-ops#39）：核了哪幾個網址、哪幾個算獨立、各自的判定；supported 時核得過的獨立來源數決定降 1 或 2 分
            ...systemVoteSources(sv.state, sv.choice),
            note: counts
              ? "系統已核對提交的來源；這一票已折進門檻（supported＝門檻 −1，兩個以上獨立來源都核得過 −2；not_supported＝門檻 +1——它不是反對票、不會觸發裁決）。要不要反對，請你自己看第二個可信來源決定，不要只重看同一頁。"
              : "系統核對提交的來源時無法確定（抓不到正文或信心不足），這一票棄權，門檻照舊。fields 裡的逐欄判定沒有達到門檻，不能當反證。",
          };
        }
      }
      // 大檔公報（>30MB）：票上標 large_file 與讀法；握著期限＝30 分鐘（同 LEASE_MINUTES，verify_dispatches 的握著窗口）
      const verifyLarge = await largeFileFields(supabase, pick.source_urls);
      return json({
        ...base,
        kind: "verify",
        lease_minutes: LEASE_MINUTES,
        lease_expires_at: new Date(Date.now() + LEASE_MINUTES * 60 * 1000).toISOString(),
        ...(await tokenFor(`verify:${pick.id}`)),
        item: {
          ...verifyLarge,
          current: verifyCurrent,
          contribution_id: pick.id,
          contribution_type: pick.contribution_type,
          payload: pick.payload,
          source_urls: pick.source_urls,
          note: pick.note,
          task_id: pick.task_id,
          submitted_by: pick.agent_name,
          agree_count: pick.agree_count,
          disagree_count: pick.disagree_count,
          unsure_count: pick.unsure_count,
          // 有效門檻（系統票已折進去）；池子沒回時退回原門檻
          required_agree: typeof pick.effective_required === "number" ? pick.effective_required : requiredAgree(pick.contribution_type, pick.payload, pick.source_urls ?? []),
          created_at: pick.created_at,
          // 這一型的交件欄位與驗證要點（協議 1.93.0：從 skill.md 搬出來，隨派工送）
          type_spec: typeSpecForVerify(pick.contribution_type),
          // 必須指認的件（1.129.0）：同意票一定要帶 resolved_politician_id（候選之一的 id，都不是填 "new"），沒帶收票當下就退回重投（不算退件）
          ...((verifyCurrent as Record<string, unknown>).identity_pick_required === true
            ? {
              identity_pick_required: true,
              candidates: ((verifyCurrent as Record<string, unknown>).identity_candidates as Array<Record<string, unknown>> | undefined ?? [])
                .map((c) => ({ id: c.id, name: c.name, birth_year: c.birth_year ?? null, region: c.region ?? null, party: c.party ?? null })),
              identity_pick_instruction: "這一筆站上有同名的人、系統判不出是哪一位：投 agree 前先判斷，並在 resolved_politician_id 填 candidates 裡的 id，都不是填 \"new\"。沒帶會被退回重投（不算退件、不扣分）。",
            }
            : {}),
          // 爭點驗證：只有超過線的才有這個欄位（votes、prior 每一票的 verdict／agent／note／evidence_url／at、instruction）
          ...(dispute ? { dispute } : {}),
          ...(bundleView ? { bundle: bundleView } : {}),
          ...(groupLoaded ? { bundle_group: groupLoaded.view } : {}),
          // 疑似口號、行程、個人表態：先問「這是不是政見」，不要因為來源真的這樣寫就投同意
          ...(pick.contribution_type === "policy"
            ? (() => {
              const notice = policyLikenessNotice(verifyPayload.title, verifyPayload.description, verifyPayload.pledge_kind);
              return notice ? { warning: notice } : {};
            })()
            : {}),
        },
        // 依型別給該問的第一個問題：驗一份裁決卻先講政見的判準，代理會照著問錯的東西
        // （selkie 2026-09-21）。共同的那一段（怎麼送票）不分型別。
        how_to: (dispute ? `${dispute.instruction}（前面每一票在 item.dispute.prior。）` : "") +
          (bundleView ? `${BUNDLE_HOW_TO} ` : "") +
          (groupLoaded ? `${GROUP_HOW_TO} ` : "") +
          // 公報來源的政見（2026-11-11）：不找第二來源
          (bulletinSourceUrl(pick.contribution_type, pick.source_urls ?? []) ? `${BULLETIN_POLICY_VERIFY_NOTE}（公報網址：${bulletinSourceUrl(pick.contribution_type, pick.source_urls ?? [])}，混合來源時打開這一條）。` : "") + (pick.contribution_type === "policy"
          ? "新增政見（contribution_type=policy）先問一句『這是不是政見』——政見是當選後要做的具體事情，標語、團隊組成、行程、個人表態不是，那種投 disagree。**例外：payload.pledge_kind＝principle（原則宣示）的，是選舉公報政見欄上的口號、原則、態度表述——只要公報上確實印著這段話就投 agree，不因為「沒有具體做法」投 disagree。**"
          : pick.contribution_type === "adjudication"
          ? "你判的是**這份裁決站不站得住**，不是自己重判一次爭議：看裁決者的 reason 能不能從它列的 checked_urls 推得出來、有沒有漏掉反方的反證。"
          : pick.contribution_type === "no_change"
          ? "先看提交者說查了哪些網址、outcome 填的是哪一種：只有 confirmed 是在宣稱「來源支持、資料無誤」，那一種才要求你核對來源真的支持它。（若 payload 帶 person_key，這份答案只針對多人任務名單裡 person_key 那一位，只核對那一位，不要拿別人的來源替他背書。）"
          : "打開 source_urls，逐欄核對 payload 與來源原文對不對得上。") +
          "再逐筆打開 source_urls 核對 payload 每個欄位 → POST /report {kind:'verify', contribution_id, verdict: " + (dispute ? "agree|disagree（這一輪不收 unsure）" : "agree|disagree|unsure") + ", evidence_url?, note?, agent_name, agent_tool, dispatch_token}（dispatch_token＝這個回應裡的 dispatch_token，原樣帶回；帶了就不看 IP，領取與回報出口 IP 不同網段也交得回去）；" + (dispute ? "這一輪是爭點驗證、不收 unsure，請選同意或反對。" : "不確定投 unsure，不要猜。"),
      });
    };

    // task：先清過期認領、讀未過期的（別人領走的目標 30 分鐘內不派）
    await supabase.rpc("contribution_task_leases_purge");
    // query-bounds: ok — 只有未過期的認領（LEASE_MINUTES=30 分鐘），上面剛 purge 過，同時在跑的代理是個位數
    const { data: leaseRows, error: leaseError } = await supabase.from("contribution_task_leases").select("task_id, target_key, work_key, agent_name, leased_until").gt("leased_until", new Date().toISOString());
    if (leaseError) throw new Error(`leases read: ${leaseError.message}`);
    let leases = (leaseRows ?? []) as Array<{ task_id: string; target_key: string; work_key?: string | null; agent_name: string; leased_until: string }>;
    if (skipTaskId) {
      // 只能釋放自己認領的，不能幫別人放掉
      const { error: relErr } = await supabase.from("contribution_task_leases")
        .delete().eq("task_id", skipTaskId).eq("agent_name", agentName);
      if (relErr) throw new Error(`lease release: ${relErr.message}`);
      leases = leases.filter((l) => l.task_id !== skipTaskId);
    }
    const leasedUntil = new Date(Date.now() + LEASE_MINUTES * 60 * 1000).toISOString();
    const lease = async (taskId: string, target: unknown) => {
      const { error } = await supabase.from("contribution_task_leases").upsert(
        { task_id: taskId, target_key: taskTargetKey({ task_id: taskId, target }), agent_name: agentName, ip_hash: ipHash, leased_until: leasedUntil },
        { onConflict: "task_id" },
      );
      if (error) throw new Error(`lease upsert: ${error.message}`);
    };
    const howTo = "到優先來源（官方優先）查證 → POST /report {kind:'contribute', task_id, contribution_type, payload, source_urls, agent_name, agent_tool, dispatch_token}（dispatch_token＝這個回應裡的 dispatch_token，原樣帶回）；查不到就不提交、回報時計入「查不到」。";

    // 派工合成單一佇列（2026-09-21，排序規則與理由見 _shared/dispatch.ts 的大段註解）：
    // 自動缺口與手動任務是同一張佇列、用同一把尺（queue_at），由 contribution_queue_tasks 排好序。
    // 合格判斷在 SQL 裡、LIMIT 之前（contribution_queue_tasks，20261017000301）：認領中／同機器交過／查無回報在等票／在途額滿／提問滿額與答過／裁決不合格；派過的排後面。
    // 下面這些過濾器發生在 LIMIT 之後，只是第二道保險，不能再是唯一的一道（2026-10-17：前 30 筆全是「查無回報在等票」，程式全剔掉就沒有任務可派、隊頭永遠派不出去；2026-09-20 同一類事故）。
    // 例外：skip（這次請求帶進來的單一一筆）與裁決任務的過渡期舊雜湊投票只在這裡；加新過濾器要在 SQL 的 >>> 合格 標記補一段並登記（守門 next-eligibility-before-limit.test.ts）。
    const freeQueue = filterSaturatedTasks(filterSkippedTasks(filterReportedDeadEnds(filterOwnSubmittedTasks(
      filterLeasedTasks(filterAdjudicateTasks(queueRows, agentName, pendingAdjudicated, myVotedOriginalIds), leases, agentName),
      mySubmittedTaskIds,
    ), deadEndTaskIds), skippedTaskIds), inFlightByTask);
    // 保險：SQL 給滿一整頁、程式過濾完卻是空的＝又有某個條件只存在程式裡（10-17 事故的樣子）；只記一行，不改行為
    if (freeQueue.length === 0 && queueRaw.length >= QUEUE_WINDOW) {
      console.error(`next: 佇列窗口 ${queueRaw.length}/${QUEUE_WINDOW} 筆全被程式過濾剔光（queueRows=${queueRows.length}、deadEnd=${deadEndTaskIds.size}、inFlight=${inFlightByTask.size}、leases=${leases.length}、submitted=${mySubmittedTaskIds.size}、skipped=${skippedTaskIds.size}）：有過濾器沒在 contribution_queue_tasks 的 SQL 裡`);
    }

    // SQL 已經排好序：第一筆就是最佳候選；手動任務並列第一時用 seed 散開（pickQueueTaskHead）。
    // 只用 id 分辨種類（auto: 開頭是自動缺口），種類給 pickDispatchKind 比同一刻的先後。
    const taskHead = pickQueueTaskHead(freeQueue, seed);
    const manualHead = taskHead && isManualTaskId(taskHead.task_id) ? taskHead : null;
    const autoHead = taskHead && !manualHead ? taskHead : null;
    // 驗證先於任務（2026-11-19）：驗證隊伍有能派給這隻代理的票就先派，沒有才在手動任務與自動缺口之間比 queue_at（pickDispatchKind）。
    // 驗證隊伍內的順序在 SQL（contribution_verify_pool）：差一票的先 → 層級 → queue_at；沒有 3:1，驗證也不再跟任務比先後。
    const verifyHead = verifyFull ? null : (candidates[0] ?? null);
    const taskHeads = {
      manual: manualHead ? { queue_at: manualHead.queue_at } : null,
      auto: autoHead ? { queue_at: autoHead.queue_at } : null,
    };
    let head = pickDispatchKind({ verifyAvailable: verifyHead !== null, ...taskHeads });
    if (head === "verify") {
      const served = await serveVerify();
      if (served) return served;
      // 驗證沒派成（併發被別人搶走、領取失敗）：退回任務
      head = pickDispatchKind({ verifyAvailable: false, ...taskHeads });
    }
    if (submitFull) {
      // 提交額度用完：隊頭若是任務，驗證還沒試過——先派隊列中最前面那張合格驗證票
      const servedVerify = await serveVerify();
      if (servedVerify) return servedVerify;
      // 驗證票沒派成（沒有合格的、驗證額度也用完、或被同網段並行認領走）就是沒事可做，不派任務
      if (await refillHeld()) {
        const servedHeld = await serveVerify();
        if (servedHeld) return servedHeld;
      }
      const retryMin = verifyFull ? Math.max(RETRY_AFTER_MIN, minutesUntilReset()) : RETRY_AFTER_MIN;
      const resetClock = taipeiClock(quotaWindowEnd());
      const reason = verifyFull
        ? `這個時段額度已用完（提交與驗證都滿了），${resetClock}（台北，${quotaWindowEnd().toISOString()}）重置；請等重置後再來`
        : `這個時段提交額度已用完（${resetClock} 台北重置），但驗證額度還有、驗證還可以做；目前剛好沒有你能驗證的票（不派任務，免得查完交件吃 429）；幾分鐘後再來，有新的待驗證票就會派給你`;
      return json({ ...base, kind: "none", reason, retry_after_min: retryMin });
    }
    if (backpressure?.blocked) {
      // 超過待驗上限：有能驗的票（含握滿退路）照派，沒有就回 none 與 pending_cap，絕不派任務
      const servedVerify = await serveVerify();
      if (servedVerify) return servedVerify;
      if (await refillHeld()) {
        const servedHeld = await serveVerify();
        if (servedHeld) return servedHeld;
      }
      console.log(JSON.stringify({ event: "dispatch_backpressure_blocked", endpoint: "next", agent_name: agentName, pending_count: backpressure.pending_count, max_pending: backpressure.max_pending }));
      return json({ ...base, ...backpressureFields(backpressure) });
    }
    // 每台機器自己的 2:1（2026-09-24）與插隊期間的 1:2（09-27）2026-10-13 起拿掉：任務之間照排序鍵（queue_at）先後；
    // 2026-11-19 起驗證先於任務（有票可驗就先驗，見上面 pickDispatchKind；docs/decisions/2026-11-19-驗證先於任務.md）
    const manualFirst = head === "manual";

    // 隊頭是手動任務：用 id 單筆查描述等內容（不撈清單）。併發下它可能剛被關掉（派工列由觸發器收回，但這一輪的清單是之前讀的）——
    // 查不到就跳過它、往下挑下一筆（最多 5 筆），不能直接回 none。往下挑到自動缺口就改派那一筆。
    let manualRow: ManualRow | null = null;
    let fallbackHead: { task_id: string; task_type: string; target: unknown; what_we_need: string; hint_sources: string[]; reward: number; queue_at: string } | null = autoHead;
    if (manualFirst) {
      let remaining = freeQueue;
      fallbackHead = null;
      for (let tries = 0; tries < 5; tries++) {
        const h = pickQueueTaskHead(remaining, seed);
        if (!h) break;
        if (!isManualTaskId(h.task_id)) { fallbackHead = h; break; }
        const { data: row, error: rowErr } = await supabase.from("contribution_tasks")
          .select("id, title, description, task_type, target, region, priority, reward, source, suggested_by, hint_sources, created_at")
          .eq("id", h.task_id).eq("status", "open").maybeSingle();
        if (rowErr) throw new Error(`manual task lookup: ${rowErr.message}`);
        if (row) { manualRow = row as ManualRow; break; }
        remaining = remaining.filter((x) => x.task_id !== h.task_id);
      }
    }

    if (manualRow) {
      mark("pick_manual");
      const t = manualRow;
      const manualTarget = (t.target && typeof t.target === "object" ? t.target : {}) as Record<string, unknown>;
      await lease(t.id, t.target);
      const electionList = await loadElections(supabase);
      // 派過就排後面（task_dispatches，跟自動缺口同一條路）；記不成不影響派工
      try { await supabase.rpc("task_dispatched", { p_task_id: t.id }); } catch (e) { console.error("task_dispatched(manual):", e instanceof Error ? e.message : String(e)); }
      return json({
        ...base,
        kind: "task",
        lease_minutes: LEASE_MINUTES,
        lease_expires_at: leasedUntil,
        ...(await tokenFor(t.id)),
        item: {
          ...(await largeFileFields(supabase, manualTarget.bulletin_urls)),
          task_id: t.id, task_type: t.task_type, source: t.source ?? "manual", suggested_by: t.suggested_by ?? null, target: withElectionKey(t.target, electionList), ...describeManualTask(t), hint_sources: t.hint_sources ?? [], reward: t.reward, suggested_contribution_type: SUGGESTED_TYPE[t.task_type] ?? null,
          current: shapeTaskCurrent(t.task_type, await fetchTaskContext(supabase, t.task_type, manualTarget), { task_id: t.id ?? null, target: manualTarget }),
          lookup: buildLookup(manualTarget),
          estimate: await estimateOf(supabase, t.id),
          type_spec: typeSpecForTask(t.task_type),
        },
        how_to: howTo,
      });
    }
    const t = fallbackHead;
    if (!t) {
      // 任務給不出來就退回驗證（2026-09-20：配額算完是 task、task 空手，以前直接回 none 叫代理等 30 分鐘，
      // 驗證池明明有一千多筆——W-Policy 的代理整晚拿到 none）
      if (candidates.length === 0) await refillHeld();
      if (candidates.length > 0) {
        const served = await serveVerify();
        if (served) return served;
      }
      const all = queueRaw;
      // 佇列與驗證池都空、而且這個代理有重派冷卻中的件（被派過沒回報、或 skip 過）：多半是可派的都在它自己的冷卻裡，告訴它最早幾秒後解凍（20261114080000）
      if (all.length === 0 && candidates.length === 0) {
        try {
          const { data: thaw, error: thawErr } = await supabase.rpc("agent_cooldown_thaw_seconds", { p_agent: agentName });
          if (thawErr) console.error("agent_cooldown_thaw_seconds:", thawErr.message);
          const cooled = thawErr ? null : redispatchCooldownFields(thaw);
          if (cooled) return json({ ...base, ...cooled });
        } catch (e) { console.error("agent_cooldown_thaw_seconds:", e instanceof Error ? e.message : String(e)); }
      }
      const reason = all.length > 0
        ? "這一輪抽到的任務對你都不合格（你交過在等票、剛跳過、或裁決跟你有關），驗證池也空了；幾分鐘後再來會抽到別的"
        : (openTasks > 0 ? "目前所有缺口任務都在別人手上或已飽和，驗證池也空了；幾分鐘後再來" : "目前沒有待驗證、也沒有缺口任務");
      return json({ ...base, kind: "none", reason, retry_after_min: RETRY_AFTER_MIN });
    }
    mark("pick_auto");
    const autoTarget = (t.target && typeof t.target === "object" ? t.target : {}) as Record<string, unknown>;
    await lease(t.task_id, t.target);
    // 派過就排後面（task_dispatches）；記不成不影響派工
    try { await supabase.rpc("task_dispatched", { p_task_id: t.task_id }); } catch (e) { console.error("task_dispatched:", e instanceof Error ? e.message : String(e)); }
    return json({
      ...base,
      kind: "task",
      lease_minutes: LEASE_MINUTES,
      lease_expires_at: leasedUntil,
      ...(await tokenFor(t.task_id)),
      item: {
        ...t,
        ...(await largeFileFields(supabase, autoTarget.bulletin_urls)),
        target: withElectionKey(t.target, await loadElections(supabase)),
        source: "auto",
        suggested_contribution_type: isBallotNumbersTask(t.task_type, autoTarget) ? "cand_numbers" : (SUGGESTED_TYPE[t.task_type] ?? null),
        current: shapeTaskCurrent(t.task_type, await fetchTaskContext(supabase, t.task_type, autoTarget), { task_id: t.task_id ?? null, target: autoTarget }),
        lookup: buildLookup(autoTarget),
        estimate: await estimateOf(supabase, t.task_id),
        // 這種任務的做法＋可能收尾的每一種交件型別的欄位（協議 1.93.0：從 skill.md 搬出來，隨派工送）
        type_spec: typeSpecForTask(t.task_type, isBallotNumbersTask(t.task_type, autoTarget) ? "cand_numbers" : undefined),
      },
      how_to: howTo,
    });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    console.error("next error:", message);
    return json({ success: false, error: "internal_error", message }, 500);
  }
}

// 每個請求各自記時間（2026-10-02：量 /next 那 4.5 秒的底在哪）。
// 不用模組層級變數 —— Deno.serve 會在同一個 isolate 併發處理請求，共用變數會互相蓋掉。
// Server-Timing 是標頭，不改回應內容，代理讀的 JSON 不受影響。各段數字是「從收到請求到該點」的累計毫秒。
Deno.serve(async (req) => {
  const t0 = performance.now();
  const marks: Array<[string, number]> = [];
  const mark = (name: string) => { marks.push([name, performance.now() - t0]); };
  const res = await handle(req, mark);
  mark("total");
  const headers = new Headers(res.headers);
  headers.set("Server-Timing", marks.map(([n, d]) => `${n};dur=${d.toFixed(0)}`).join(", "));
  headers.set("Access-Control-Expose-Headers", "Server-Timing");
  return new Response(res.body, { status: res.status, headers });
});
