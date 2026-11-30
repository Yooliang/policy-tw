/**
 * 落庫前置檢查：交件時（/contribute、/report）先唯讀查一遍 apply-contribution.ts 實際會查的東西，
 * 查到「這筆一定落不了庫」就整批回 400，不要讓它過了驗證、投票用完、才在落庫時炸。
 *
 * 起因是連續 5 次「驗證通過→落庫才失敗→重試三次退件」，每次都是事後補一條守門（見各函式註解的 issue 編號）：
 *   - #261 任務已被刪（no_change 指向不存在的手動任務）
 *   - #262 task_id 自己編（格式已在 schema 擋，這裡補「存在」）
 *   - #275 人物 uuid 填進參選紀錄 target_id（形狀已在 schema 擋）
 *   - #276 政見只給姓名、同名不只一位（已在 contribute-handler 的 ambiguous_politician_name 擋，這裡不重做）
 *   - #263 同一年已有另一種正式參選紀錄（electionTypeSwitch 會 throw）
 *   - #364 政見三要素指到不存在或已移除的政見
 *
 * 一律唯讀；查詢本身出錯（資料庫錯誤）不擋交件，只 console.error——不能讓系統自己的錯擋掉代理。
 * 查詢批次化：同型別的 id 合成 `.in()`，**每 IN_CHUNK（40）個一查再合併**（in-chunks.ts）——一批可到 MAX_BATCH_ROSTER（80）筆，80 個 uuid 的網址約 5.5 KB 會超過網址長度上限（#455 審查），符合 query-bounds 的「變數 in() 有界」判準。
 */

import { chunksOf, IN_CHUNK } from "./in-chunks.ts";
import { normalizeCorrection } from "./correction.ts";
import { electionTypeSwitch } from "./candidate-import.ts";
import { isSamePersonSameTerm, type LineageOwnedPolicy, lineageSamePersonMessage, linkLevelProblem } from "./lineage.ts";
import { lineageIneligiblePolicies, loadLineageMembers, loadPartyChain, politicianRemovalBlockers, resolveLineagePlace } from "./apply-contribution.ts";
import { partyInfoIds, partyInfoItems, planPartyInfo } from "./party-info.ts";
import { resultItems } from "./election-results.ts";
import { candNoItems } from "./cand-numbers.ts";
import { findMergeCandidacyConflict } from "./merge-candidacy-conflict.ts";
import { loadReassignContext, reassignProblems } from "./reassign-candidacy.ts";

// deno-lint-ignore no-explicit-any
type SupabaseLike = any;
type Obj = Record<string, unknown>;

export interface PrecheckItem {
  contribution_type: string;
  payload: unknown;
}

export type PrecheckCode = "target_not_found" | "apply_would_fail" | "date_outside_elected_term";

export interface PrecheckProblem {
  index: number;
  code: PrecheckCode;
  path: string;
  message: string;
}

const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);
const int = (v: unknown): number | null => (typeof v === "number" && Number.isInteger(v) ? v : null);

interface PoliticianRow { merged_into: string | null }
interface PolicyRow { removed_at: string | null; lineage_id?: string | null; title?: string | null; politician_id?: string | null; election_id?: number | null }
interface LineageRow { id: string; title: string; level: string; region: string | null; sub_region: string | null }

/**
 * `ok: false` 代表這次查詢本身失敗（DB 錯誤／丟例外）——呼叫端要把這批 id 一律當「查不到問題」放行，
 * 不能把「查詢失敗」跟「查了、真的不存在」混成同一種結果，否則系統自己的錯會變成擋代理的理由。
 */
interface LookupResult<T> { rows: T; ok: boolean }

async function lookupPoliticians(supabase: SupabaseLike, ids: readonly string[]): Promise<LookupResult<Map<string, PoliticianRow>>> {
  const rows = new Map<string, PoliticianRow>();
  if (ids.length === 0) return { rows, ok: true };
  try {
    for (const chunk of chunksOf(ids)) {
      // query-bounds: ok — ids 來自這一批交件，每段 IN_CHUNK 個，變數 in()
      const { data, error } = await supabase.from("politicians").select("id, merged_into").in("id", chunk);
      if (error) { console.error("precheck politicians lookup failed:", error.message); return { rows, ok: false }; }
      for (const r of (data ?? []) as Array<{ id: string; merged_into: string | null }>) rows.set(r.id, { merged_into: r.merged_into ?? null });
    }
  } catch (e) {
    console.error("precheck politicians lookup threw:", e instanceof Error ? e.message : String(e));
    return { rows, ok: false };
  }
  return { rows, ok: true };
}

async function lookupPolicies(supabase: SupabaseLike, ids: readonly string[]): Promise<LookupResult<Map<string, PolicyRow>>> {
  const rows = new Map<string, PolicyRow>();
  if (ids.length === 0) return { rows, ok: true };
  try {
    // 脈絡一筆最多 60 個政見 id（#349），整批 20 筆可到上千個：切成 IN_CHUNK 個一段，網址才不會超長
    for (const chunk of chunksOf(ids)) {
      // query-bounds: ok — ids 來自這一批交件、每段 IN_CHUNK 個，變數 in()
      const { data, error } = await supabase.from("policies").select("id, removed_at, lineage_id, title, politician_id, election_id").in("id", chunk);
      if (error) { console.error("precheck policies lookup failed:", error.message); return { rows, ok: false }; }
      for (const r of (data ?? []) as Array<{ id: string; removed_at: string | null; lineage_id?: string | null; title?: string | null; politician_id?: string | null; election_id?: number | null }>) {
        rows.set(String(r.id).toLowerCase(), {
          removed_at: r.removed_at ?? null, lineage_id: r.lineage_id ?? null, title: r.title ?? null,
          politician_id: r.politician_id ?? null, election_id: typeof r.election_id === "number" ? r.election_id : null,
        });
      }
    }
  } catch (e) {
    console.error("precheck policies lookup threw:", e instanceof Error ? e.message : String(e));
    return { rows, ok: false };
  }
  return { rows, ok: true };
}

async function lookupLineages(supabase: SupabaseLike, ids: readonly string[]): Promise<LookupResult<Map<string, LineageRow>>> {
  const rows = new Map<string, LineageRow>();
  if (ids.length === 0) return { rows, ok: true };
  try {
    for (const chunk of chunksOf(ids)) {
      // query-bounds: ok — ids 來自這一批交件（每筆最多兩條脈絡），每段 IN_CHUNK 個，變數 in()
      const { data, error } = await supabase.from("lineages").select("id, title, level, region, sub_region").in("id", chunk);
      if (error) { console.error("precheck lineages lookup failed:", error.message); return { rows, ok: false }; }
      for (const r of (data ?? []) as LineageRow[]) rows.set(String(r.id).toLowerCase(), r);
    }
  } catch (e) {
    console.error("precheck lineages lookup threw:", e instanceof Error ? e.message : String(e));
    return { rows, ok: false };
  }
  return { rows, ok: true };
}

/** 現況的撤回／取代指到的那一列（脈絡＋截至日）存不存在：回「脈絡 id|截至日」的集合 */
async function lookupStatusDates(supabase: SupabaseLike, ids: readonly string[]): Promise<LookupResult<Set<string>>> {
  const rows = new Set<string>();
  if (ids.length === 0) return { rows, ok: true };
  try {
    for (const chunk of chunksOf(ids)) {
      // query-bounds: ok — ids 來自這一批交件（每筆一條脈絡），每段 IN_CHUNK 個；一條脈絡的現況歷史最多幾十列
      const { data, error } = await supabase.from("lineage_statuses").select("lineage_id, as_of").in("lineage_id", chunk).limit(1000);
      if (error) { console.error("precheck lineage_statuses lookup failed:", error.message); return { rows, ok: false }; }
      for (const r of (data ?? []) as Array<{ lineage_id: string; as_of: string }>) rows.add(`${String(r.lineage_id).toLowerCase()}|${String(r.as_of).slice(0, 10)}`);
    }
  } catch (e) {
    console.error("precheck lineage_statuses lookup threw:", e instanceof Error ? e.message : String(e));
    return { rows, ok: false };
  }
  return { rows, ok: true };
}

async function lookupElectionRows(supabase: SupabaseLike, ids: readonly number[]): Promise<LookupResult<Set<number>>> {
  const rows = new Set<number>();
  if (ids.length === 0) return { rows, ok: true };
  try {
    for (const chunk of chunksOf(ids)) {
      // query-bounds: ok — ids 來自這一批交件，每段 IN_CHUNK 個，變數 in()
      const { data, error } = await supabase.from("politician_elections").select("id").in("id", chunk);
      if (error) { console.error("precheck politician_elections lookup failed:", error.message); return { rows, ok: false }; }
      for (const r of (data ?? []) as Array<{ id: number }>) rows.add(r.id);
    }
  } catch (e) {
    console.error("precheck politician_elections lookup threw:", e instanceof Error ? e.message : String(e));
    return { rows, ok: false };
  }
  return { rows, ok: true };
}

async function lookupTasks(supabase: SupabaseLike, ids: readonly string[]): Promise<LookupResult<Set<string>>> {
  const rows = new Set<string>();
  if (ids.length === 0) return { rows, ok: true };
  try {
    for (const chunk of chunksOf(ids)) {
      // query-bounds: ok — ids 來自這一批交件，每段 IN_CHUNK 個，變數 in()
      const { data, error } = await supabase.from("contribution_tasks").select("id").in("id", chunk);
      if (error) { console.error("precheck contribution_tasks lookup failed:", error.message); return { rows, ok: false }; }
      for (const r of (data ?? []) as Array<{ id: string }>) rows.add(r.id);
    }
  } catch (e) {
    console.error("precheck contribution_tasks lookup threw:", e instanceof Error ? e.message : String(e));
    return { rows, ok: false };
  }
  return { rows, ok: true };
}

interface ResultCandidacy { election_id: number; election_type: string | null; county: string | null; name: string | null }

/** 整批補選舉結果的參選紀錄（含所在縣市：參選紀錄的地區，沒有才看人物的） */
async function lookupResultCandidacies(supabase: SupabaseLike, ids: readonly number[]): Promise<LookupResult<Map<number, ResultCandidacy>>> {
  const rows = new Map<number, ResultCandidacy>();
  if (ids.length === 0) return { rows, ok: true };
  try {
    // 一批 20 筆、每筆最多 120 位：切成 IN_CHUNK 個一段，網址才不會超長
    for (const chunk of chunksOf(ids)) {
      // query-bounds: ok — ids 來自這一批交件、每段 IN_CHUNK 個，按主鍵取
      const { data, error } = await supabase.from("politician_elections")
        .select("id, election_id, election_type, regions(region), politicians(name, region)").in("id", chunk).limit(IN_CHUNK);
      if (error) { console.error("precheck result candidacies lookup failed:", error.message); return { rows, ok: false }; }
      for (const r of (data ?? []) as Array<{ id: number; election_id: number; election_type: string | null; regions?: { region?: string | null } | null; politicians?: { name?: string | null; region?: string | null } | null }>) {
        rows.set(Number(r.id), { election_id: r.election_id, election_type: r.election_type, county: r.regions?.region ?? r.politicians?.region ?? null, name: r.politicians?.name ?? null });
      }
    }
  } catch (e) {
    console.error("precheck result candidacies lookup threw:", e instanceof Error ? e.message : String(e));
    return { rows, ok: false };
  }
  return { rows, ok: true };
}

interface ExistingParticipation { politician_id: string; election_id: number; election_type: string | null; candidacy_status: string | null }

async function lookupParticipations(supabase: SupabaseLike, politicianIds: readonly string[], electionIds: readonly number[]): Promise<LookupResult<ExistingParticipation[]>> {
  if (politicianIds.length === 0 || electionIds.length === 0) return { rows: [], ok: true };
  try {
    const all: ExistingParticipation[] = [];
    for (const chunk of chunksOf(politicianIds)) {
      // query-bounds: ok — 兩邊 id 都來自這一批交件，人物 id 每段 IN_CHUNK 個、屆別最多幾個，變數 in()
      const { data, error } = await supabase.from("politician_elections")
        .select("politician_id, election_id, election_type, candidacy_status")
        .in("politician_id", chunk).in("election_id", electionIds);
      if (error) { console.error("precheck candidacy lookup failed:", error.message); return { rows: [], ok: false }; }
      all.push(...((data ?? []) as ExistingParticipation[]));
    }
    return { rows: all, ok: true };
  } catch (e) {
    console.error("precheck candidacy lookup threw:", e instanceof Error ? e.message : String(e));
    return { rows: [], ok: false };
  }
}

/**
 * 逐型別查落庫會用到的對象，回這一批裡查到的問題（唯讀，出錯就放行）。
 * `skip`：已經被其他守門處理過（併成同意票、already_submitted 等）的索引，不用再查。
 */
export async function precheckApplyTargets(
  supabase: SupabaseLike,
  items: ReadonlyArray<PrecheckItem>,
  skip: ReadonlySet<number>,
): Promise<PrecheckProblem[]> {
  const entries = items.map((item, i) => ({ item, i })).filter(({ i }) => !skip.has(i));
  if (entries.length === 0) return [];

  const politicianIds = new Set<string>();
  const policyIds = new Set<string>();
  const electionRowIds = new Set<number>();
  const taskIds = new Set<string>();
  const lineageIds = new Set<string>();
  const statusLookupIds = new Set<string>();
  interface CandidacyCheck { index: number; politicianId: string; electionId: number; electionType: string; position: string | null }
  const candidacyChecks: CandidacyCheck[] = [];

  for (const { item, i } of entries) {
    const p = (item.payload && typeof item.payload === "object" ? item.payload : {}) as Obj;
    switch (item.contribution_type) {
      case "correction": {
        const { target_table, target_id } = normalizeCorrection(p);
        if (!target_table || !target_id) break; // schema 已擋，這裡不重複報
        if (target_table === "politicians") politicianIds.add(target_id);
        else if (target_table === "policies") policyIds.add(target_id);
        else if (target_table === "politician_elections") {
          const n = Number(target_id);
          if (Number.isInteger(n)) electionRowIds.add(n);
        }
        break;
      }
      case "removal": {
        const id = str(p.target_id);
        if (id && p.target_table === "politicians") politicianIds.add(id);
        else if (id) policyIds.add(id);
        break;
      }
      case "merge_politician": {
        const keep = str(p.keep_id), remove = str(p.remove_id);
        if (keep) politicianIds.add(keep);
        if (remove) politicianIds.add(remove);
        break;
      }
      case "policy": {
        const pid = str(p.politician_id);
        if (pid) politicianIds.add(pid);
        break;
      }
      case "policy_progress": {
        const pid = str(p.politician_id);
        if (pid) politicianIds.add(pid);
        const polId = str(p.policy_id);
        if (polId) policyIds.add(polId);
        break;
      }
      case "policy_elements": {
        const polId = str(p.policy_id);
        if (polId) policyIds.add(polId);
        break;
      }
      case "candidacy": {
        const pid = str(p.politician_id);
        if (pid) {
          politicianIds.add(pid);
          const electionId = int(p.election_id);
          const electionType = str(p.election_type);
          if (electionId !== null && electionType) {
            candidacyChecks.push({ index: i, politicianId: pid, electionId, electionType, position: str(p.position) });
          }
        }
        break;
      }
      case "no_change": {
        const taskId = str(p.task_id);
        if (taskId && !taskId.startsWith("auto:")) taskIds.add(taskId);
        break;
      }
      // 政策脈絡（#349）：政見、人物、脈絡都要在；歸入的政見不能已經在別條脈絡；新脈絡的地方要對得到內政部行政區
      case "lineage": {
        const lid = str(p.lineage_id);
        if (lid) lineageIds.add(lid.toLowerCase());
        for (const k of ["policy_ids", "detach_policy_ids"]) {
          for (const id of Array.isArray(p[k]) ? p[k] as unknown[] : []) if (typeof id === "string" && id.trim()) policyIds.add(id.trim().toLowerCase());
        }
        break;
      }
      case "lineage_participants": {
        const lid = str(p.lineage_id);
        if (lid) lineageIds.add(lid.toLowerCase());
        for (const it of Array.isArray(p.participants) ? p.participants as unknown[] : []) {
          const pid = it && typeof it === "object" ? str((it as Obj).politician_id) : null;
          if (pid) politicianIds.add(pid);
        }
        break;
      }
      case "lineage_handover": {
        const lid = str(p.lineage_id);
        if (lid) lineageIds.add(lid.toLowerCase());
        for (const k of ["from_politician_id", "to_politician_id"]) { const pid = str(p[k]); if (pid) politicianIds.add(pid); }
        break;
      }
      case "lineage_link": {
        for (const k of ["upper_lineage_id", "lower_lineage_id"]) { const lid = str(p[k]); if (lid) lineageIds.add(lid.toLowerCase()); }
        break;
      }
      // 立場、事件：脈絡、表態者（或推動者）、掛的政見都要在
      case "lineage_stance":
      case "lineage_event": {
        const lid = str(p.lineage_id);
        if (lid) lineageIds.add(lid.toLowerCase());
        for (const it of Array.isArray(p[item.contribution_type === "lineage_stance" ? "stances" : "events"]) ? p[item.contribution_type === "lineage_stance" ? "stances" : "events"] as unknown[] : []) {
          if (!it || typeof it !== "object" || (it as Obj).remove === true) continue;
          const pid = str((it as Obj)[item.contribution_type === "lineage_stance" ? "politician_id" : "initiator_politician_id"]);
          if (pid) politicianIds.add(pid);
          const pol = str((it as Obj).policy_id);
          if (pol) policyIds.add(pol.toLowerCase());
        }
        break;
      }
      case "official_website": {
        const pid = str(p.politician_id);
        if (pid) politicianIds.add(pid);
        break;
      }
      // 現況：脈絡要在；撤回、取代指到的那一列也要在（只有這兩種才多查一次現況表）
      case "lineage_status": {
        const lid = str(p.lineage_id);
        if (lid) {
          lineageIds.add(lid.toLowerCase());
          if (p.remove === true || str(p.replace_as_of)) statusLookupIds.add(lid.toLowerCase());
        }
        break;
      }
    }
  }

  // 整批補選舉結果（2026-10-06）：每一位的參選紀錄要在、而且是這一屆這種選舉這個縣市的
  const resultIds = new Set<number>();
  for (const { item } of entries) {
    if (item.contribution_type !== "election_results" && item.contribution_type !== "cand_numbers") continue;
    for (const it of (item.contribution_type === "cand_numbers" ? candNoItems(item.payload) : resultItems(item.payload))) resultIds.add(it.politician_election_id);
  }

  const [politicians, policies, electionRows, tasks, participations, lineages, resultRows, statusDates] = await Promise.all([
    lookupPoliticians(supabase, [...politicianIds]),
    lookupPolicies(supabase, [...policyIds]),
    lookupElectionRows(supabase, [...electionRowIds]),
    lookupTasks(supabase, [...taskIds]),
    lookupParticipations(supabase, [...new Set(candidacyChecks.map((c) => c.politicianId))], [...new Set(candidacyChecks.map((c) => c.electionId))]),
    lookupLineages(supabase, [...lineageIds]),
    lookupResultCandidacies(supabase, [...resultIds]),
    lookupStatusDates(supabase, [...statusLookupIds]),
  ]);
  const politicianRows = politicians.rows, policyRows = policies.rows, electionRowExists = electionRows.rows, taskRows = tasks.rows;
  const lineageRows = lineages.rows;

  const problems: PrecheckProblem[] = [];
  /** 移除人物（2026-10-06）：人在不在由 checkPolitician 看，身上有沒有真的內容另外查（politicianRemovalBlockers） */
  const personRemovals: Array<{ index: number; id: string }> = [];
  // 查詢本身失敗（DB 錯誤／丟例外）：這批 id 一律當「查不到問題」放行，不能把系統的錯當成擋代理的理由
  const checkPolitician = (i: number, id: string, path: string, verb: string): boolean => {
    if (!politicians.ok) return true;
    const row = politicianRows.get(id);
    if (!row) { problems.push({ index: i, code: "target_not_found", path, message: `找不到人物 ${id}，${verb}` }); return false; }
    if (row.merged_into) { problems.push({ index: i, code: "apply_would_fail", path, message: `人物 ${id} 已被合併到 ${row.merged_into}，請改帶 ${row.merged_into}` }); return false; }
    return true;
  };
  const checkPolicy = (i: number, id: string, path: string, verb: string, removedVerb: string): boolean => {
    if (!policies.ok) return true;
    const row = policyRows.get(id.toLowerCase());
    if (!row) { problems.push({ index: i, code: "target_not_found", path, message: `找不到政見 ${id}，${verb}` }); return false; }
    if (row.removed_at) { problems.push({ index: i, code: "apply_would_fail", path, message: `政見 ${id} 已被移除，${removedVerb}` }); return false; }
    return true;
  };
  const checkLineage = (i: number, id: string, path: string): LineageRow | null => {
    if (!lineages.ok) return null;
    const row = lineageRows.get(id.toLowerCase());
    if (!row) problems.push({ index: i, code: "target_not_found", path, message: `找不到脈絡 ${id}：請照任務 target 裡的 lineage_id 帶，或用 new_lineage 建一條新的` });
    return row ?? null;
  };

  for (const { item, i } of entries) {
    const p = (item.payload && typeof item.payload === "object" ? item.payload : {}) as Obj;
    switch (item.contribution_type) {
      case "correction": {
        const { target_table, target_id } = normalizeCorrection(p);
        if (!target_table || !target_id) break;
        if (target_table === "politicians") checkPolitician(i, target_id, "payload.target_id", "這筆更正無法落庫：請重新確認 target_id（任務 current 裡的 id）");
        else if (target_table === "policies") checkPolicy(i, target_id, "payload.target_id", "這筆更正無法落庫：請重新確認 target_id", "更正它落不到現在的頁面上；如果認為不該移除，請在 note 說明理由請維護者還原");
        else if (target_table === "politician_elections" && electionRows.ok) {
          const n = Number(target_id);
          if (Number.isInteger(n) && !electionRowExists.has(n)) {
            problems.push({ index: i, code: "target_not_found", path: "payload.target_id", message: `找不到參選紀錄 ${target_id}，這筆更正無法落庫：請重新確認 target_id（是整數 id，不是人物 uuid）` });
          }
        }
        break;
      }
      case "removal": {
        const id = str(p.target_id);
        if (id && p.target_table === "politicians") {
          if (checkPolitician(i, id, "payload.target_id", "無法移除：請重新確認 target_id（人物的 uuid）")) personRemovals.push({ index: i, id });
        } else if (id) checkPolicy(i, id, "payload.target_id", "無法移除：請重新確認 target_id", "先前已經移除過了，不用再交一次");
        break;
      }
      case "merge_politician": {
        const keep = str(p.keep_id), remove = str(p.remove_id);
        if (keep) checkPolitician(i, keep, "payload.keep_id", "無法合併（keep_id）");
        if (remove) checkPolitician(i, remove, "payload.remove_id", "無法合併（remove_id）");
        // 判為同一人時，兩位在同一屆的參選紀錄不能對不起來（號次／選區／選舉別）；判為不同人（same_person=false）照常放行
        if (keep && remove && p.same_person !== false && politicians.ok && politicianRows.get(keep) && politicianRows.get(remove)) {
          try {
            const conflict = await findMergeCandidacyConflict(supabase, keep, remove);
            if (conflict) problems.push({ index: i, code: "apply_would_fail", path: "payload.remove_id", message: conflict });
          } catch (e) {
            console.error("precheck merge conflict lookup failed:", e instanceof Error ? e.message : String(e));
          }
        }
        break;
      }
      case "policy": {
        const pid = str(p.politician_id);
        if (pid) checkPolitician(i, pid, "payload.politician_id", "這筆政見無法落庫（不會為了一條政見建新人物）");
        break;
      }
      case "policy_progress": {
        const pid = str(p.politician_id);
        if (pid) checkPolitician(i, pid, "payload.politician_id", "這筆進度更新無法落庫");
        const polId = str(p.policy_id);
        if (polId) checkPolicy(i, polId, "payload.policy_id", "這筆進度更新無法落庫", "不接受進度更新");
        break;
      }
      case "policy_elements": {
        const polId = str(p.policy_id);
        if (polId) checkPolicy(i, polId, "payload.policy_id", "這筆三要素無法落庫：請確認 policy_id（任務的 target.policy_id）", "不接受三要素");
        break;
      }
      case "candidacy": {
        const pid = str(p.politician_id);
        if (pid) checkPolitician(i, pid, "payload.politician_id", "這筆參選紀錄無法落庫");
        break;
      }
      case "no_change": {
        const taskId = str(p.task_id);
        if (taskId && !taskId.startsWith("auto:") && tasks.ok && !taskRows.has(taskId)) {
          problems.push({ index: i, code: "target_not_found", path: "payload.task_id", message: `找不到任務 ${taskId}，可能已被刪除或關閉，沒有可關的任務；請用 GET /next 領新任務` });
        }
        break;
      }
      case "lineage": {
        const lid = str(p.lineage_id)?.toLowerCase() ?? null;
        if (lid) checkLineage(i, lid, "payload.lineage_id");
        const attach = Array.isArray(p.policy_ids) ? (p.policy_ids as unknown[]).filter((x): x is string => typeof x === "string") : [];
        const detach = Array.isArray(p.detach_policy_ids) ? (p.detach_policy_ids as unknown[]).filter((x): x is string => typeof x === "string") : [];
        attach.forEach((id, k) => {
          if (!checkPolicy(i, id, `payload.policy_ids[${k}]`, "歸入不了脈絡：請照任務 target.policies 裡的 policy_id 帶", "不歸入脈絡")) return;
          const cur = policyRows.get(id.toLowerCase())?.lineage_id;
          if (policies.ok && cur && String(cur).toLowerCase() !== lid) {
            problems.push({
              index: i, code: "apply_would_fail", path: `payload.policy_ids[${k}]`,
              message: `政見「${policyRows.get(id.toLowerCase())?.title ?? id}」已經在脈絡 ${cur}：同一件事就帶那條的 lineage_id 歸入；要改歸屬，先對那條用 detach_policy_ids 拿掉`,
            });
          }
        });
        // 脈絡只收那一屆已投票且當選的政見（維護者 2026-10-19，協議 1.99.0）：歸入的逐條判，落庫當下 applyLineage 用同一支
        // （lineageIneligiblePolicies）再判一次。已經在這條脈絡裡的不再問（落庫本來就不動它）；detach_policy_ids 不受限——拿掉不合格的
        // 政見正是這條規則要的動作。查詢本身出錯放行。
        if (policies.ok && attach.length > 0) {
          const toCheck = attach
            .map((id) => ({ id, row: policyRows.get(id.toLowerCase()) }))
            .filter((x): x is { id: string; row: PolicyRow } => !!x.row && !x.row.removed_at && String(x.row.lineage_id ?? "").toLowerCase() !== lid)
            .map((x) => ({ id: x.id, ...x.row }));
          try {
            const bad = await lineageIneligiblePolicies(supabase, toCheck);
            attach.forEach((id, k) => {
              const b = bad.get(id.toLowerCase());
              if (b) problems.push({ index: i, code: "apply_would_fail", path: `payload.policy_ids[${k}]`, message: b.message });
            });
          } catch (e) {
            console.error("precheck lineage eligibility lookup failed:", e instanceof Error ? e.message : String(e));
          }
          // 同一人同一屆的多條政見不是脈絡（同一個協議版 1.99.0）：建新脈絡全都是同一人同一屆 → 擋；歸入既有脈絡，加入、拿掉之後整條不能只剩同一人同一屆
          // （純函式 isSamePersonSameTerm；落庫當下 applyLineage 用同一支再判一次；只拿掉不歸入的不查）。查詢出錯放行
          try {
            const detachSet = new Set(detach.map((x) => x.toLowerCase()));
            const after = new Map<string, LineageOwnedPolicy>();
            for (const m of lid ? await loadLineageMembers(supabase, lid) : []) if (!detachSet.has(String(m.id).toLowerCase())) after.set(String(m.id).toLowerCase(), m);
            for (const id of attach) {
              const row = policyRows.get(id.toLowerCase());
              if (row && !row.removed_at) after.set(id.toLowerCase(), { id, title: row.title, politician_id: row.politician_id, election_id: row.election_id });
            }
            if (isSamePersonSameTerm([...after.values()])) {
              problems.push({ index: i, code: "apply_would_fail", path: "payload.policy_ids", message: lineageSamePersonMessage([...after.values()]) });
            }
          } catch (e) {
            console.error("precheck lineage same-person lookup failed:", e instanceof Error ? e.message : String(e));
          }
        }
        detach.forEach((id, k) => { checkPolicy(i, id, `payload.detach_policy_ids[${k}]`, "拿不掉：請確認 policy_id", "不用拿掉"); });
        const nl = p.new_lineage && typeof p.new_lineage === "object" ? p.new_lineage as Obj : null;
        if (nl && nl.level !== "national") {
          // 地方要對得到內政部行政區（落庫會用同一支函式查官方代碼）；查詢本身出錯不擋
          try {
            const place = await resolveLineagePlace(supabase, nl.level, nl.region, nl.sub_region);
            if ("error" in place) problems.push({ index: i, code: "target_not_found", path: "payload.new_lineage.region", message: place.error });
          } catch (e) {
            console.error("precheck lineage place lookup failed:", e instanceof Error ? e.message : String(e));
          }
        }
        break;
      }
      case "lineage_participants": {
        const lid = str(p.lineage_id);
        if (lid) checkLineage(i, lid, "payload.lineage_id");
        (Array.isArray(p.participants) ? p.participants as unknown[] : []).forEach((it, k) => {
          const pid = it && typeof it === "object" ? str((it as Obj).politician_id) : null;
          if (pid) checkPolitician(i, pid, `payload.participants[${k}].politician_id`, "這個人還不在網站上，先不要標他的角色");
        });
        break;
      }
      case "lineage_handover": {
        const lid = str(p.lineage_id);
        if (lid) checkLineage(i, lid, "payload.lineage_id");
        for (const k of ["from_politician_id", "to_politician_id"]) {
          const pid = str(p[k]);
          if (pid) checkPolitician(i, pid, `payload.${k}`, "記不了交接");
        }
        break;
      }
      // 立場：人要在、掛的政見要在；表態日要落在這個人的當選任期內（承諾防線，跟落庫的觸發器同一支 SQL 函式；選前的主張是承諾，不是立場）
      case "lineage_stance": {
        const lid = str(p.lineage_id);
        if (lid) checkLineage(i, lid, "payload.lineage_id");
        const list = Array.isArray(p.stances) ? p.stances as unknown[] : [];
        for (let k = 0; k < list.length; k++) {
          const it = list[k];
          if (!it || typeof it !== "object") continue;
          const o = it as Obj;
          if (o.remove === true) continue; // 拿掉一項不需要在任期內（要拿掉的可能本來就是不該在的）
          const pid = str(o.politician_id), at = `payload.stances[${k}]`;
          if (!pid) continue; // 形狀問題 schema 已擋
          const okPerson = checkPolitician(i, pid, `${at}.politician_id`, "這個人還不在網站上，先不要標他的立場");
          const pol = str(o.policy_id);
          if (pol) checkPolicy(i, pol, `${at}.policy_id`, "這句話掛不上去：請確認 policy_id", "不要掛這條政見");
          const date = str(o.stated_on);
          if (okPerson && date) {
            try {
              const { data, error } = await supabase.rpc("lineage_stance_within_elected_term", { p_politician_id: pid, p_date: date });
              if (error) console.error("precheck stance term lookup failed:", error.message);
              else if (data === false) {
                problems.push({ index: i, code: "date_outside_elected_term", path: `${at}.stated_on`, message: `表態日 ${date} 不在這個人的任何一個當選任期內：選前的主張是承諾、不是立場，不收；請改附他當選上任之後的表態（任期內的議事錄、質詢、記者會）` });
              }
            } catch (e) {
              console.error("precheck stance term lookup threw:", e instanceof Error ? e.message : String(e));
            }
          }
        }
        break;
      }
      // 事件：推動者要在；決定日要落在推動者（沒填推動者就是這條脈絡涉及的人）的當選任期內；地方要對得到內政部行政區
      case "lineage_event": {
        const lid = str(p.lineage_id)?.toLowerCase() ?? null;
        if (lid) checkLineage(i, lid, "payload.lineage_id");
        const list = Array.isArray(p.events) ? p.events as unknown[] : [];
        for (let k = 0; k < list.length; k++) {
          const it = list[k];
          if (!it || typeof it !== "object") continue;
          const o = it as Obj;
          if (o.remove === true) continue;
          const at = `payload.events[${k}]`;
          const ini = str(o.initiator_politician_id);
          const okPerson = ini ? checkPolitician(i, ini, `${at}.initiator_politician_id`, "這個人還不在網站上，先不要標他是推動者") : true;
          if (o.level === "county" || o.level === "township") {
            try {
              const place = await resolveLineagePlace(supabase, o.level, o.region, o.sub_region);
              if ("error" in place) problems.push({ index: i, code: "target_not_found", path: `${at}.region`, message: place.error });
            } catch (e) {
              console.error("precheck event place lookup failed:", e instanceof Error ? e.message : String(e));
            }
          }
          const date = str(o.occurred_on);
          if (okPerson && date && lid && lineages.ok && lineageRows.has(lid)) {
            try {
              const { data, error } = await supabase.rpc("lineage_event_within_elected_term", { p_lineage_id: lid, p_initiator_politician_id: ini, p_date: date });
              if (error) console.error("precheck event term lookup failed:", error.message);
              else if (data === false) {
                problems.push({ index: i, code: "date_outside_elected_term", path: `${at}.occurred_on`, message: ini
                  ? `決定日 ${date} 不在推動者的任何一個當選任期內：選前的主張是承諾、不是事件；請確認日期，或不填推動者`
                  : `決定日 ${date} 不在這條脈絡涉及的人（政見持有人、交接雙方）的任何一個當選任期內：選前的主張是承諾、不是事件；請確認日期，或填 initiator_politician_id 指出是誰推動的` });
              }
            } catch (e) {
              console.error("precheck event term lookup threw:", e instanceof Error ? e.message : String(e));
            }
          }
        }
        break;
      }
      case "lineage_status": {
        const lid = str(p.lineage_id)?.toLowerCase() ?? null;
        const row = lid ? checkLineage(i, lid, "payload.lineage_id") : null;
        // 撤回（remove）指 as_of 那一列、取代指 replace_as_of 那一列：要真的存在，不然落庫時沒有東西可拿掉
        const remove = p.remove === true;
        const target = remove ? str(p.as_of) : str(p.replace_as_of);
        if (lid && row && target && statusDates.ok && !statusDates.rows.has(`${lid}|${target}`)) {
          problems.push({
            index: i, code: "target_not_found", path: remove ? "payload.as_of" : "payload.replace_as_of",
            message: `脈絡「${row.title}」沒有截至 ${target} 的現況，${remove ? "沒有東西可以撤回" : "沒有東西可以取代"}：請照任務 target.current（或脈絡頁）的截至日帶`,
          });
        }
        break;
      }
      case "reassign_candidacy": {
        // 同名人物接錯（2026-10-06）：跟落庫同一份檢查（reassign-candidacy.ts）。查詢本身出錯不擋
        try {
          for (const pr of reassignProblems(await loadReassignContext(supabase, p), p)) problems.push({ index: i, ...pr });
        } catch (e) {
          console.error("precheck reassign lookup failed:", e instanceof Error ? e.message : String(e));
        }
        break;
      }
      case "cand_numbers":
      case "election_results": {
        if (!resultRows.ok) break;
        const electionId = int(p.election_id), electionType = str(p.election_type);
        const county = (str(p.region) ?? "").replace(/臺/g, "台");
        const missing: number[] = [], stray: string[] = [];
        for (const it of (item.contribution_type === "cand_numbers" ? candNoItems(p) : resultItems(p))) {
          const row = resultRows.rows.get(it.politician_election_id);
          if (!row) { missing.push(it.politician_election_id); continue; }
          const rowCounty = (row.county ?? "").replace(/臺/g, "台");
          if (row.election_id !== electionId || row.election_type !== electionType || (rowCounty && county && rowCounty !== county)) {
            stray.push(`${it.politician_election_id}（${row.name ?? "?"}：${row.election_id} ${row.election_type ?? ""} ${rowCounty}）`);
          }
        }
        if (missing.length > 0) problems.push({ index: i, code: "target_not_found", path: "payload.items", message: `找不到這些參選紀錄：${missing.join("、")}——請照 current.items 的 politician_election_id 帶` });
        if (stray.length > 0) problems.push({ index: i, code: "apply_would_fail", path: "payload.items", message: `這些參選紀錄不是 ${electionId} ${electionType ?? ""} ${county} 的，這一筆只收同一個單位的人：${stray.join("、")}` });
        break;
      }
      case "official_website": {
        const pid = str(p.politician_id);
        if (pid) checkPolitician(i, pid, "payload.politician_id", "無法登記官網：請照任務 target.politician_id 帶");
        break;
      }
      case "lineage_link": {
        const up = str(p.upper_lineage_id), down = str(p.lower_lineage_id);
        const upper = up ? checkLineage(i, up, "payload.upper_lineage_id") : null;
        const lower = down ? checkLineage(i, down, "payload.lower_lineage_id") : null;
        if (upper && lower) {
          const problem = linkLevelProblem(upper, lower);
          if (problem) problems.push({ index: i, code: "apply_would_fail", path: "payload.upper_lineage_id", message: problem });
        }
        break;
      }
    }
  }

  // 候選人同一年換選舉別：跟 apply-contribution.ts 的 upsertParticipation 同一套判準（candidate-import.ts 的 electionTypeSwitch）
  for (const c of candidacyChecks) {
    if (!participations.ok) continue;
    const existing = participations.rows.find((e) => e.politician_id === c.politicianId && e.election_id === c.electionId);
    if (!existing) continue;
    try {
      electionTypeSwitch({ election_type: existing.election_type, candidacy_status: existing.candidacy_status }, { election_type: c.electionType, position: c.position });
    } catch (e) {
      problems.push({ index: c.index, code: "apply_would_fail", path: "payload.election_type", message: e instanceof Error ? e.message : String(e) });
    }
  }

  for (const r of personRemovals) {
    try {
      const blockers = await politicianRemovalBlockers(supabase, r.id);
      if (blockers.length > 0) {
        problems.push({ index: r.index, code: "apply_would_fail", path: "payload.target_id",
          message: `這位人物身上還有${blockers.join("、")}，不是查無此人的資料，不能整個移除；同一人重複請用 merge_politician，資料錯請用 correction` });
      }
    } catch (e) {
      console.error("precheck removal blockers failed:", e instanceof Error ? e.message : String(e));
    }
  }

  // 政黨資訊（#346 第二階段）：找不到政黨或前身、前身往上追會繞回自己、改完起訖顛倒——跟落庫同一份計畫（party-info.ts 的 planPartyInfo）
  for (const { item, i } of entries) {
    if (item.contribution_type !== "party_info") continue;
    const items = partyInfoItems((item.payload && typeof item.payload === "object" ? item.payload : {}) as Obj);
    if (items.length === 0) continue; // 格式問題 schema 已擋
    try {
      const plan = planPartyInfo(await loadPartyChain(supabase, partyInfoIds(items)), items);
      for (const message of plan.problems) {
        problems.push({ index: i, code: message.startsWith("找不到") ? "target_not_found" : "apply_would_fail", path: "payload.parties", message });
      }
    } catch (e) {
      // 查詢本身失敗不擋交件
      console.error("precheck parties lookup failed:", e instanceof Error ? e.message : String(e));
    }
  }

  return problems;
}
