/**
 * 事件化收尾 ①：drain 直接套用 live 臂到 task_dispatches（migration 20261129030000_drain_apply_live.sql）守門。
 *
 * 這支加的是 dispatch_gap_apply_live(p_arms, p_keys)（對這批臂與鍵取 contribution_auto_tasks_arms_tail 的輸出，
 * 以與 seed 相同的語意收回、更新、新增 task_dispatches），並讓 dispatch_gap_drain 在同步完 dispatch_gaps 之後、只對 mode＝live 的臂呼叫它。
 * seed 本體一字不改，仍每輪全量覆蓋，當 oracle 兜底。
 *
 *   A. 文字層：前一版 drain 與 seed 是誰；drain 拿掉標記區塊後與前一版逐字相同；apply 的 SQL 與 seed 的對應語句逐字相同
 *      （內容 UPDATE、優先秒數 UPDATE、新增 INSERT，換名後比）；所有 UPDATE／DELETE 都有 FOR UPDATE SKIP LOCKED；取同一把 advisory lock；
 *      只對 live 臂、'*' 走整臂、套用失敗不擋事件處理；SET 與 REVOKE；開頭註解
 *   B. 行為（PGlite）：兩個一模一樣的世界——A 用新 drain（含套用），B 用前一版 drain 加真的 seed 當 oracle——
 *      跑同一組事件序列，比 task_dispatches 的業務欄位逐列相同（時間戳與排隊位置欄除外）；A 再跑一次真的 seed，
 *      整張表（含 refreshed_at）一個字都不能變（seed 下一輪對同列不會再改）
 *      情境：新缺口開、缺口填補收回（filled）、target 變更更新、窗口關閉收回（window）、換號沿用排隊位置、整批混合、
 *      '*' 整臂事件、需求疊加、流量提層（真的 traffic_boost_apply 當 oracle）
 *   C. shadow／off 臂的事件不套用（dispatch_gaps 照常維護，task_dispatches 不動）
 *   D. 還原驗證：拿掉 live 判斷、拿掉 filled 收回、拿掉 SKIP LOCKED，對應判斷必須變紅
 *
 * PGlite 單連線無法製造真的鎖衝突，SKIP LOCKED 只能靠文字層守門；seed 的相依（流量、需求、排隊位置、阻擋標記…）
 * 換成最小假物件，但 seed_auto_task_queue、seed_priority_year_band、task_rekey_stable_key、traffic_boost_apply 與 dispatch_gaps 那一整套
 * （phase0 的函式）都是 migration 的真本體。總表 tail 換成讀假來源表的替身（tail 本身有 arms-tail-function.test.ts）。
 */
import { assert, assertEquals } from "jsr:@std/assert@1";
import { PGlite } from "npm:@electric-sql/pglite@0.2.17";
import { fnText, latestFn, migrationNames, mutate, readMig } from "./arms-pglite.ts";

const MIG_NAME = "20261129030000_drain_apply_live.sql";
const SEED_NAME = "20261129010000_seed_delete_skip_locked.sql";
const REFRESH_NAME = "20261129020000_refresh_blocked_skip_locked.sql";
const PREV_DRAIN_NAME = "20261127120000_gap_drain_batch.sql";
const P0_NAME = "20261126170000_dispatch_gaps_phase0.sql";
const P0B_NAME = "20261126180000_dispatch_gaps_phase0b.sql";
const CACHE_NAME = "20261128020000_seed_priority_cache.sql";
const MIG = await readMig(MIG_NAME);
const SEED = await readMig(SEED_NAME);
const PREV_DRAIN = await readMig(PREV_DRAIN_NAME);
const P0 = await readMig(P0_NAME);
const P0B = await readMig(P0B_NAME);
const CACHE = await readMig(CACHE_NAME);

const squash = (s: string) => s.split("\n").map((l) => l.replace(/--.*$/, "")).join(" ").replace(/\s+/g, " ").trim();

function seedBody(src: string): string {
  const start = src.lastIndexOf("FUNCTION seed_auto_task_queue()");
  assert(start >= 0, "找不到 seed_auto_task_queue 定義");
  const open = src.indexOf("$$", start);
  const close = src.indexOf("$$", open + 2);
  return src.slice(open + 2, close);
}

/** dispatch_gap_drain 的完整定義（CREATE 到第一個 $$;） */
function drainDef(src: string): string {
  const start = src.indexOf("CREATE OR REPLACE FUNCTION dispatch_gap_drain(");
  assert(start >= 0, "找不到 dispatch_gap_drain 定義");
  const open = src.indexOf("$$", start);
  const close = src.indexOf("$$;", open + 2);
  return src.slice(start, close + 3);
}

const MARK_RE = /^[ \t]*-- >>> drain 套用 live 臂（20261129030000）[^\n]*\n[\s\S]*?^[ \t]*-- <<< drain 套用 live 臂\n/gm;
const applyText = fnText(MIG, "dispatch_gap_apply_live");

// ============================================================
// A. 文字層
// ============================================================
Deno.test("A1 時間戳大於 seed 與 refresh_blocked 的最新版，且是現有 migration；只定義 apply 與 drain", async () => {
  assert(MIG_NAME > SEED_NAME && MIG_NAME > REFRESH_NAME);
  assert((await migrationNames()).includes(MIG_NAME));
  const defs = [...MIG.matchAll(/CREATE OR REPLACE FUNCTION ([a-z_]+)\(/g)].map((m) => m[1]);
  assertEquals(defs, ["dispatch_gap_apply_live", "dispatch_gap_drain"]);
});

Deno.test("A2 drain 的定義只出現在 phase0、gap_drain_batch 與本檔（之後沒人再改，改了要以最新的為底並更新本測試）", async () => {
  const drains: string[] = [];
  for (const n of await migrationNames()) if ((await readMig(n)).includes("CREATE OR REPLACE FUNCTION dispatch_gap_drain(")) drains.push(n);
  assertEquals(drains, [P0_NAME, PREV_DRAIN_NAME, MIG_NAME]);
});

Deno.test("A3 seed 本體沒動：最新的 seed 定義仍是 20261129010000（本測試拿它當 oracle，seed 改了要重新對齊）", async () => {
  const defining: string[] = [];
  for (const n of await migrationNames()) if ((await readMig(n)).includes("CREATE OR REPLACE FUNCTION seed_auto_task_queue(")) defining.push(n);
  assertEquals(defining[defining.length - 1], SEED_NAME, "seed 被改了：要檢查套用函式與新版 seed 的語意是否仍一致，再更新 SEED_NAME");
  assert(!MIG.includes("CREATE OR REPLACE FUNCTION seed_auto_task_queue"), "本檔不能重定義 seed");
});

Deno.test("A4 drain：拿掉標記區塊後與 20261127120000 版逐字相同", () => {
  const stripped = drainDef(MIG).replace(MARK_RE, "");
  assertEquals((drainDef(MIG).match(MARK_RE) ?? []).length, 3, "三個標記區塊（宣告、每臂記錄、迴圈後套用）");
  assertEquals(squash(stripped), squash(drainDef(PREV_DRAIN)));
});

Deno.test("A5 drain 的套用只對 live 臂、'*' 走整臂（鍵集合 NULL）、失敗不擋事件處理、有計時", () => {
  const d = drainDef(MIG);
  assert(d.includes("IF gap_arm_mode(a.arm) = 'live' THEN"), "只對 live 臂");
  assert(d.includes("IF '*' = ANY (a.keys) THEN v_ap_star := true;"), "'*' 事件");
  assert(d.includes("CASE WHEN v_ap_star THEN NULL ELSE v_ap_keys END"), "'*' 走整臂");
  assert(/EXCEPTION WHEN OTHERS THEN\s+RAISE WARNING 'dispatch_gap_apply_live/.test(d), "套用失敗只丟 WARNING");
  assert(d.includes("'gap_apply:' || v_ap_arm") && d.includes("'gap_apply:_all'"), "套用計時");
  // 套用在事件已標 processed 之後才呼叫（先 sync、再套用）
  assert(d.indexOf("PERFORM dispatch_gap_sync") < d.indexOf("dispatch_gap_apply_live("));
});

Deno.test("A6 apply：取 dispatch_gap_writer 同一把鎖、呼叫 tail、gap.arms_all 開再還原", () => {
  assert(applyText.includes("pg_try_advisory_xact_lock(hashtext('dispatch_gap_writer'))"));
  assert(applyText.includes("contribution_auto_tasks_arms_tail(v_tail_arms, CASE WHEN v_whole THEN NULL ELSE p_keys END)"));
  assert(applyText.includes("set_config('gap.arms_all', 'on', true)"));
  assert(applyText.includes("set_config('gap.arms_all', COALESCE(v_prev_all, ''), true)"));
  for (const arm of ["raw:roster_check", "roster_cec_gap", "roster_villages", "roster_unit_findings", "roster_gap_units"]) assert(applyText.includes(`'${arm}'`), `名單族臂 ${arm}`);
});

Deno.test("A7 apply 的所有 UPDATE／DELETE task_dispatches 都是 FOR UPDATE OF d2 SKIP LOCKED，按 task_id 排序取鎖；INSERT 是 ON CONFLICT DO NOTHING", () => {
  const body = squash(applyText);
  const writes = body.match(/(UPDATE task_dispatches d SET|DELETE FROM task_dispatches d)/g) ?? [];
  const locks = body.match(/ORDER BY d2\.task_id FOR UPDATE OF d2 SKIP LOCKED/g) ?? [];
  assertEquals(writes.length, 4, "兩句 DELETE（window、filled）加兩句 UPDATE（內容、優先秒數）");
  assertEquals(locks.length, writes.length);
  assert(/INSERT INTO task_dispatches[\s\S]*ON CONFLICT \(task_id\) DO NOTHING/.test(body));
  assert(/set_config\('gap\.close_reason', 'window', true\)/.test(body) && /set_config\('gap\.close_reason', '', true\)/.test(body));
});

/** 把 apply 的暫存表名換成 seed 的，好逐字比對語句 */
const toSeedNames = (s: string) => s.replaceAll("_ap_gaps", "_gaps").replaceAll("_ap_all", "_gaps_all").replaceAll("_ap_rekey", "_rekey_prev");
function stmt(src: string, startRe: RegExp): string {
  const m = startRe.exec(squash(src));
  assert(m, `找不到語句 ${startRe}`);
  return m![0];
}

Deno.test("A8 apply 的內容 UPDATE、優先秒數 UPDATE、新增 INSERT 與 seed 的對應語句逐字相同（換暫存表名後）", () => {
  const seed = seedBody(SEED);
  const a = toSeedNames(applyText);
  for (const re of [
    /UPDATE task_dispatches d SET task_type = a\.task_type.*?SKIP LOCKED\);/,
    /UPDATE task_dispatches d SET priority_seconds = COALESCE\(g\.priority_seconds, 0\) FROM _gaps g.*?SKIP LOCKED\);/,
    /INSERT INTO task_dispatches \(task_id, last_dispatched_at.*?ON CONFLICT \(task_id\) DO NOTHING;/,
  ]) {
    assertEquals(stmt(a, re), stmt(seed, re), `語句不同：${re}`);
  }
});

Deno.test("A9 apply 的優先秒數：三段（流量唯讀版、需求、靜態）與 seed 相同的運算式", () => {
  const seed = squash(seedBody(SEED));
  const a = squash(toSeedNames(applyText));
  const traffic = "UPDATE _gaps g SET priority_seconds = CASE WHEN s.enabled AND g.opened_by->>'traffic_boost' = 'true' THEN COALESCE(NULLIF(g.opened_by->>'traffic_users', '')::BIGINT, 0) * s.per_user_seconds ELSE 0 END FROM traffic_boost_settings s WHERE s.id = 1;";
  const demand = "UPDATE _gaps g SET priority_seconds = COALESCE(g.priority_seconds, 0) + c.demand_seconds::INTEGER FROM task_dispatches t JOIN work_cards c ON c.work_key = t.work_key AND c.demand_seconds > 0 WHERE t.task_id = g.task_id;";
  for (const piece of [traffic, demand]) {
    assert(seed.includes(piece), `seed 沒有這段（測試的字串要跟 seed 同步）：${piece.slice(0, 60)}`);
    assert(a.includes(piece), `apply 沒有這段：${piece.slice(0, 60)}`);
  }
  // 靜態部分：seed 現在走 seed_priority_year_band（快取），apply 直接算；兩邊的「插隊旗標」運算式與兩支函式呼叫要相同
  const cacheFn = squash(fnText(CACHE, "seed_priority_year_band"));
  const boosted = "COALESCE((SELECT d.boost_seconds > 0 FROM task_dispatches d WHERE d.task_id = g.task_id), g.arm LIKE 'manual\\_%' AND COALESCE(manual_front_seconds(g.task_id), 0) > 0)";
  assert(cacheFn.includes(boosted), "快取函式的插隊旗標運算式變了：apply 要同步");
  assert(a.includes(boosted), "apply 的插隊旗標運算式與 seed 不同");
  assert(cacheFn.includes("task_year_priority_seconds(i.target, i.boosted) + task_band_seconds(i.task_type, i.target)"));
  assert(a.includes("task_year_priority_seconds(g.target, " + boosted + ") + task_band_seconds(g.task_type, g.target)"));
  assert(!/task_priority_cache|seed_priority_year_band/.test(applyText.replace(/--.*$/gm, "")), "apply 不碰優先秒數快取（快取表由 seed 維護）");
  assert(!/INSERT INTO page_traffic_boosts|UPDATE page_traffic_boosts|DELETE FROM page_traffic_boosts/.test(applyText), "apply 不動流量提層狀態機");
});

Deno.test("A10 函式層級 SET、REVOKE、自我檢查在；開頭註解寫了為什麼、不一致處、單獨不減尖峰、每日呼叫量、回滾；沒有新排程或物件", () => {
  const pre = applyText.slice(0, applyText.indexOf("$$"));
  assert(/SET work_mem = '16MB'/.test(pre) && /SET hash_mem_multiplier = '1'/.test(pre));
  assert(MIG.includes("REVOKE ALL ON FUNCTION dispatch_gap_apply_live(TEXT[], TEXT[]) FROM PUBLIC, anon, authenticated;"));
  assert(MIG.includes("REVOKE ALL ON FUNCTION dispatch_gap_drain(INTEGER) FROM PUBLIC, anon, authenticated;"));
  assert(MIG.includes("函式層級 SET 沒帶全"));
  const head = MIG.slice(0, MIG.indexOf("CREATE OR REPLACE FUNCTION"));
  for (const must of ["3-F", "單獨做不減尖峰", "每日呼叫量變化：0", "回滾", "oracle", "SKIP LOCKED", "dispatch_gap_writer", "window", "filled", PREV_DRAIN_NAME.slice(0, 14), "完全一致"]) {
    assert(head.includes(must), `註解缺「${must}」`);
  }
  const sql = MIG.split("\n").filter((l) => !l.trim().startsWith("--")).join("\n");
  assert(!/cron\.schedule\(|CREATE TRIGGER|CREATE TABLE [^_]|net\.http_|CREATE VIEW/i.test(sql), "不新增排程、觸發器、永久表或對外呼叫");
});

// ============================================================
// B／C／D 的世界
// ============================================================
type World = { db: PGlite };
const P_A = "00000000-0000-0000-0000-00000000000a";
const FAKE_ARMS = [
  { arm: "legacy", fn: "fake_legacy", mode: "live" },
  { arm: "mismatch", fn: "fake_mismatch", mode: "live" },
  { arm: "lineage_candidates", fn: "fake_lineage", mode: "live" },
  { arm: "ballot_numbers", fn: "fake_ballot", mode: "shadow" },
  { arm: "issue_too_broad", fn: "fake_itb", mode: "off" },
] as const;
const RET = "task_id text, task_type text, target jsonb, what_we_need text, hint_sources text[], reward integer, region text";

function fakeArmSql(): string {
  const parts: string[] = [];
  for (const a of FAKE_ARMS) {
    parts.push(`
CREATE FUNCTION ${a.fn}() RETURNS TABLE (${RET}) LANGUAGE sql STABLE AS $$
  SELECT s.task_id, s.task_type, s.target, s.what_we_need, s.hint_sources, s.reward, s.region FROM src_gaps s WHERE s.arm = '${a.arm}' $$;
CREATE FUNCTION ${a.fn}_keyed(p_keys text[]) RETURNS TABLE (${RET}) LANGUAGE sql STABLE AS $$
  SELECT * FROM ${a.fn}() f WHERE dispatch_gap_scope_key('${a.arm}', f.task_id) = ANY (p_keys) $$;
INSERT INTO dispatch_gap_arm_keys (arm, full_fn, recompute_fn, key_expr_desc) VALUES ('${a.arm}', '${a.fn}()', '${a.fn}_keyed(text[])', 'test')
  ON CONFLICT (arm) DO UPDATE SET full_fn = EXCLUDED.full_fn, recompute_fn = EXCLUDED.recompute_fn;
INSERT INTO dispatch_gap_arms (arm, mode) VALUES ('${a.arm}', '${a.mode}');`);
  }
  return parts.join("\n");
}

const FAKES = `
CREATE TABLE seed_arm_timings (id SERIAL PRIMARY KEY, run_started_at TIMESTAMPTZ, arm TEXT, elapsed_ms INTEGER, row_count INTEGER, ok BOOLEAN, error TEXT);
CREATE FUNCTION seed_arm_timing_log(p_run TIMESTAMPTZ, p_arm TEXT, p_started TIMESTAMPTZ, p_rows INTEGER DEFAULT NULL, p_ok BOOLEAN DEFAULT true, p_error TEXT DEFAULT NULL)
RETURNS VOID LANGUAGE plpgsql AS $$ BEGIN
  INSERT INTO seed_arm_timings (run_started_at, arm, elapsed_ms, row_count, ok, error) VALUES (p_run, p_arm, 0, p_rows, p_ok, p_error);
END $$;
CREATE TABLE dispatch_gap_arms (arm text PRIMARY KEY, mode text NOT NULL DEFAULT 'off');
CREATE FUNCTION gap_arm_mode(p_arm text) RETURNS text LANGUAGE sql STABLE AS $$ SELECT COALESCE((SELECT a.mode FROM dispatch_gap_arms a WHERE a.arm = p_arm), 'off') $$;
CREATE TABLE src_gaps (arm text NOT NULL, task_id text NOT NULL, task_type text, target jsonb, what_we_need text, hint_sources text[], reward integer, region text, PRIMARY KEY (arm, task_id));
CREATE TABLE win_state (arm text PRIMARY KEY, open boolean NOT NULL);
CREATE TABLE task_dispatches (task_id text PRIMARY KEY, last_dispatched_at timestamptz NOT NULL DEFAULT now(), queue_at timestamptz NOT NULL DEFAULT now(),
  dispatch_count integer NOT NULL DEFAULT 0, task_type text, target jsonb, what_we_need text, hint_sources text[], reward integer, region text,
  refreshed_at timestamptz, opened_at timestamptz, opened_by jsonb, priority_seconds integer NOT NULL DEFAULT 0, boost_seconds integer NOT NULL DEFAULT 0, work_key text);
CREATE TABLE gap_events (task_id text, reason text, via text);
CREATE FUNCTION td_closed() RETURNS trigger LANGUAGE plpgsql AS $f$
BEGIN
  INSERT INTO gap_events VALUES (OLD.task_id, COALESCE(NULLIF(current_setting('gap.close_reason', true), ''), 'filled'), current_setting('gap.close_detail', true));
  RETURN OLD;
END $f$;
CREATE TRIGGER td_closed_t AFTER DELETE ON task_dispatches FOR EACH ROW EXECUTE FUNCTION td_closed();
CREATE TABLE queue_settings (id integer PRIMARY KEY, demand_enabled boolean NOT NULL DEFAULT false, rekey_keep_position boolean NOT NULL DEFAULT true);
INSERT INTO queue_settings (id) VALUES (1);
CREATE TABLE traffic_boost_settings (id integer PRIMARY KEY, enabled boolean NOT NULL DEFAULT true, no_yield_days integer NOT NULL DEFAULT 14, pause_days integer NOT NULL DEFAULT 14, per_user_seconds integer NOT NULL DEFAULT 1000);
INSERT INTO traffic_boost_settings (id) VALUES (1);
CREATE TABLE work_cards (work_key text PRIMARY KEY, demand_seconds integer NOT NULL DEFAULT 0);
CREATE TABLE contributions (id text PRIMARY KEY, status text, bundle_id text, bundle_released_at timestamptz, task_id text, created_at timestamptz, contribution_type text);
CREATE TABLE page_traffic_hot (kind text, target_id text, users integer);
CREATE TABLE page_traffic_boosts (kind text NOT NULL, target_id text NOT NULL, boosted_since timestamptz, last_hot_at timestamptz, last_yield_at timestamptz,
  lifted_task_ids text[] NOT NULL DEFAULT '{}', paused_until timestamptz, updated_at timestamptz, PRIMARY KEY (kind, target_id));
CREATE TABLE policies (id uuid PRIMARY KEY, politician_id uuid);
CREATE TABLE politician_elections (id integer PRIMARY KEY, politician_id uuid);
CREATE FUNCTION dispatch_gap_seed_drain_enabled() RETURNS boolean LANGUAGE sql AS $$ SELECT false $$;
CREATE FUNCTION queue_slot(p text) RETURNS timestamptz LANGUAGE sql AS $$ SELECT timestamptz '2026-11-29 00:00:00+00' $$;
CREATE FUNCTION manual_front_seconds(p_task_id text) RETURNS bigint LANGUAGE sql STABLE AS $$ SELECT 0::bigint $$;
CREATE FUNCTION refresh_dispatch_blocked() RETURNS integer LANGUAGE sql AS $$ SELECT 0 $$;
CREATE FUNCTION refresh_verify_targets() RETURNS integer LANGUAGE sql AS $$ SELECT 0 $$;
CREATE FUNCTION manual_front_pull() RETURNS integer LANGUAGE sql AS $$ SELECT 0 $$;
CREATE FUNCTION refresh_verify_ticket_keys() RETURNS integer LANGUAGE sql AS $$ SELECT 0 $$;
CREATE FUNCTION work_card_demand_refresh() RETURNS integer LANGUAGE sql AS $$ SELECT 0 $$;
CREATE FUNCTION bundle_carrier_id(p text) RETURNS text LANGUAGE sql AS $$ SELECT p $$;
CREATE FUNCTION task_year_priority_seconds(p_target jsonb, p_boosted boolean) RETURNS bigint LANGUAGE sql STABLE
  AS $$ SELECT COALESCE((p_target->>'election_id')::int, 2026)::bigint * 10 + CASE WHEN p_boosted THEN 5 ELSE 0 END $$;
CREATE FUNCTION task_band_seconds(p_type text, p_target jsonb) RETURNS bigint LANGUAGE sql STABLE
  AS $$ SELECT length(COALESCE(p_type, ''))::bigint * 3 + COALESCE((p_target->>'lvl')::int, 0) $$;
CREATE FUNCTION contribution_auto_tasks_arms_tail(p_arms text[] DEFAULT NULL, p_keys text[] DEFAULT NULL)
RETURNS TABLE (task_id text, task_type text, target jsonb, what_we_need text, hint_sources text[], reward integer, region text, arm text, opened_by jsonb)
LANGUAGE sql STABLE AS $$
  WITH base AS (
    SELECT s.arm, s.task_id, s.task_type, s.target, s.what_we_need, s.hint_sources, s.reward, s.region FROM src_gaps s WHERE gap_arm_mode(s.arm) <> 'live'
    UNION ALL
    SELECT g.arm, g.task_id, g.task_type, g.target, g.what_we_need, g.hint_sources, g.reward, g.region FROM dispatch_gap_rows_all() g WHERE gap_arm_mode(g.arm) = 'live'
  )
  SELECT b.task_id, b.task_type, b.target, b.what_we_need, b.hint_sources, b.reward, b.region, b.arm,
         CASE WHEN COALESCE(w.open, true) THEN jsonb_build_object('basis', 'rule', 'arm', b.arm) END
    FROM base b LEFT JOIN win_state w ON w.arm = b.arm
   WHERE (COALESCE(w.open, true) OR current_setting('gap.arms_all', true) = 'on')
     AND (p_arms IS NULL OR b.arm = ANY (p_arms))
     AND (p_keys IS NULL OR '*' = ANY (p_keys) OR dispatch_gap_scope_key(b.arm, b.task_id) = ANY (p_keys))
$$;
CREATE FUNCTION contribution_auto_tasks_arms() RETURNS TABLE (task_id text, task_type text, target jsonb, what_we_need text, hint_sources text[], reward integer, region text, arm text, opened_by jsonb)
LANGUAGE sql STABLE AS $$ SELECT * FROM contribution_auto_tasks_arms_tail(NULL, NULL) $$;
`;

const cacheTables = CACHE.slice(CACHE.indexOf("CREATE TABLE IF NOT EXISTS task_priority_cache ("), CACHE.indexOf("-- ------------------------------------------------------------\n-- 失效觸發器"));
const seedFn = SEED.slice(SEED.indexOf("CREATE OR REPLACE FUNCTION seed_auto_task_queue()"), SEED.indexOf("DO $$"));

const L = (n: number, extra: Record<string, unknown> = {}) => ({ arm: "legacy", id: `auto:legacy_audit:p${n}`, type: "legacy_audit", target: { election_id: 2026, politician_id: n === 1 ? P_A : `00000000-0000-0000-0000-0000000001${String(n).padStart(2, "0")}`, ...extra } });
const M = (n: number, extra: Record<string, unknown> = {}) => ({ arm: "mismatch", id: `auto:policy_election_mismatch:q${n}`, type: "policy_election_mismatch", target: { election_id: 2026, ...extra } });
const LN = (fp: string, extra: Record<string, unknown> = {}) => ({ arm: "lineage_candidates", id: `auto:lineage_candidate:c1:${fp}`, type: "lineage_candidate", target: { level: "county", ...extra } });
const B1 = { arm: "ballot_numbers", id: "auto:ballot_numbers:b1", type: "candidacy_source_missing", target: { election_id: 2026 } };
const I1 = { arm: "issue_too_broad", id: "auto:issue_too_broad:2026:x:y", type: "issue_too_broad", target: { election_id: 2022 } };

type Src = { arm: string; id: string; type: string; target: Record<string, unknown> };
async function putSrc(db: PGlite, s: Src) {
  await db.query(
    `INSERT INTO src_gaps (arm, task_id, task_type, target, what_we_need, hint_sources, reward, region) VALUES ($1, $2, $3, $4::jsonb, $5, ARRAY['h']::text[], 1, NULL)
     ON CONFLICT (arm, task_id) DO UPDATE SET task_type = EXCLUDED.task_type, target = EXCLUDED.target, what_we_need = EXCLUDED.what_we_need`,
    [s.arm, s.id, s.type, JSON.stringify(s.target), `w:${s.id}`],
  );
}
const delSrc = (db: PGlite, id: string) => db.query("DELETE FROM src_gaps WHERE task_id = $1", [id]);
const enqueue = (db: PGlite, arm: string, key: string) => db.query("SELECT dispatch_gap_enqueue($1, $2, 'update')", [arm, key]);
const scalar = async (db: PGlite, sql: string) => Object.values((await db.query<Record<string, unknown>>(sql)).rows[0])[0];
const rows = async <T = Record<string, unknown>>(db: PGlite, sql: string) => (await db.query<T>(sql)).rows;

/** 一個世界：假相依＋真的 phase0 函式、真的 seed、真的 seed_priority_year_band、真的 task_rekey_stable_key；drainSql 決定是新 drain（含套用）還是前一版 */
async function buildWorld(drainSql: string, o: { traffic?: boolean; noBoostState?: boolean } = {}): Promise<World> {
  const db = new PGlite();
  await db.exec("CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;");
  await db.exec(P0);
  await db.exec(fnText(P0B, "dispatch_gap_rows_all"));  // 假 tail 要引用它（SQL 函式建立時就驗證參照），也要先有 gap_arm_mode 之前不需要
  await db.exec(FAKES);
  await db.exec(fakeArmSql());
  await db.exec(await latestFn("uuid_or_null"));
  await db.exec(await latestFn("task_rekey_arms"));
  await db.exec(await latestFn("task_rekey_stable_key"));
  await db.exec(cacheTables);
  await db.exec(fnText(CACHE, "seed_priority_year_band"));
  await db.exec(o.traffic ? await latestFn("traffic_boost_apply") : "CREATE FUNCTION traffic_boost_apply() RETURNS integer LANGUAGE sql AS $$ SELECT 0 $$;");
  await db.exec(seedFn);
  await db.exec(drainSql);
  if (o.traffic) {
    await db.exec(`INSERT INTO page_traffic_hot VALUES ('politician', '${P_A}', 7)`);
    // 熱頁的狀態列（真的 traffic_boost_apply 第一輪就會建）：先建好，兩個世界的起點才相同；沒有狀態列的情況另有 B10b
    if (!o.noBoostState) await db.exec(`INSERT INTO page_traffic_boosts (kind, target_id, boosted_since, last_hot_at, updated_at) VALUES ('politician', '${P_A}', now(), now(), now())`);
  }
  for (const s of [L(1), L(2), L(3), M(1), M(2), LN("aaaaaaaa"), B1, I1]) await putSrc(db, s);
  // 初始：live 臂整臂入列、drain 一次；再跑真的 seed 把 shadow／off 臂補進去，兩個世界的起點相同
  for (const arm of ["legacy", "mismatch", "lineage_candidates"]) await enqueue(db, arm, "*");
  await db.exec("SELECT dispatch_gap_drain()");
  await db.exec("SELECT seed_auto_task_queue()");
  return { db };
}

const NEW_SQL = MIG;
const OLD_SQL = drainDef(PREV_DRAIN);

// 業務欄位：時間戳（refreshed_at、opened_at、last_dispatched_at）與排隊位置（queue_at）除外；opened_by 去掉 chain_opened_at（由舊列的 opened_at 推出，是時間戳）
const BUSINESS = "task_id, task_type, target, what_we_need, hint_sources, reward, region, priority_seconds, boost_seconds, dispatch_count, opened_by - 'chain_opened_at' AS opened_by";
const snap = (db: PGlite, extra = "", where = "true") => rows(db, `SELECT ${BUSINESS}${extra} FROM task_dispatches WHERE ${where} ORDER BY task_id`);
const LIVE_ONLY = "task_id NOT LIKE 'auto:ballot_numbers:%' AND task_id NOT LIKE 'auto:issue_too_broad:%'";
const fullTable = (db: PGlite) => rows(db, "SELECT to_jsonb(t) AS j FROM task_dispatches t ORDER BY task_id");

type Case = {
  prep?: (db: PGlite) => Promise<void>;  // 兩個世界都做（資料前置，不是事件）
  mutate: (db: PGlite) => Promise<void>;  // 來源資料變動＋入列事件
  extra?: string;                          // 額外比對的欄位（例：last_dispatched_at）
  traffic?: boolean;
  noBoostState?: boolean;
};
/** 只比換號臂（auto:lineage_candidate:）的進隊時間：其他列的 last_dispatched_at 是各世界的 now()，不是業務欄位 */
const LDA = ", CASE WHEN task_id LIKE 'auto:lineage_candidate:%' THEN last_dispatched_at END AS last_dispatched_at";

/** A（新 drain，含套用）vs B（前一版 drain＋真的 seed）：同一組事件，task_dispatches 的業務欄位逐列相同；A 再跑真的 seed 不能改任何一列 */
async function compare(c: Case, newSql = NEW_SQL): Promise<{ a: World; b: World; pre: Record<string, unknown>[] }> {
  const a = await buildWorld(newSql, { traffic: c.traffic, noBoostState: c.noBoostState });
  const b = await buildWorld(OLD_SQL, { traffic: c.traffic, noBoostState: c.noBoostState });
  for (const w of [a, b]) if (c.prep) await c.prep(w.db);
  const pre = await snap(a.db, c.extra);
  for (const w of [a, b]) {
    await c.mutate(w.db);
    await w.db.exec("SELECT set_config('dispatch_gap.run_id', '', false)");
    await w.db.exec("SELECT dispatch_gap_drain()");
  }
  await b.db.exec("SELECT seed_auto_task_queue()");
  assertEquals(await snap(a.db, c.extra, LIVE_ONLY), await snap(b.db, c.extra, LIVE_ONLY), "新 drain 套用後的 task_dispatches 與 seed oracle 不同");
  return { a, b, pre };
}
/** A 再跑一次真的 seed：live 臂的列整列（含 refreshed_at、排隊欄）一個字都不能變——seed 下一輪對套用過的列不再改，refreshed_at 才不會每輪跳 */
async function seedNoChangeAfterApply(w: World) {
  const before = await fullTable(w.db);
  await w.db.exec("SELECT seed_auto_task_queue()");
  const after = await fullTable(w.db);
  const live = (rs: { j: Record<string, unknown> }[]) => rs.filter((r) => !/^auto:(ballot_numbers|issue_too_broad):/.test(String(r.j.task_id)));
  assertEquals(live(after as never), live(before as never), "seed 下一輪改動了套用過的列（refreshed_at 會每輪跳）");
}
const ids = (rs: Record<string, unknown>[]) => rs.map((r) => String(r.task_id));

// ============================================================
// B. 行為：與 seed oracle 逐列相同
// ============================================================
Deno.test("B0 起點：新舊 drain 的初始狀態（整臂入列、drain、seed）相同", async () => {
  const a = await buildWorld(NEW_SQL);
  const b = await buildWorld(OLD_SQL);
  assertEquals(await snap(a.db), await snap(b.db));
  assertEquals((await snap(a.db)).length, 8);
});

Deno.test("B1 新缺口開：套用後該列已在 task_dispatches，且 seed 下一輪不再改它", async () => {
  const { a, pre } = await compare({ mutate: async (db) => { await putSrc(db, L(9)); await enqueue(db, "legacy", "policy:p9"); } });
  const post = await snap(a.db);
  assertEquals(ids(post).length, ids(pre).length + 1);
  assert(ids(post).includes("auto:legacy_audit:p9"));
  await seedNoChangeAfterApply(a);
});

Deno.test("B2 缺口填補收回：套用後該列已刪、gap_events 記 filled；seed 沒有再動別的列", async () => {
  const { a, pre } = await compare({ mutate: async (db) => { await delSrc(db, "auto:legacy_audit:p2"); await enqueue(db, "legacy", "policy:p2"); } });
  assert(!ids(await snap(a.db)).includes("auto:legacy_audit:p2"));
  assertEquals(ids(await snap(a.db)).length, ids(pre).length - 1);
  assertEquals(await rows(a.db, "SELECT task_id, reason FROM gap_events"), [{ task_id: "auto:legacy_audit:p2", reason: "filled" }]);
  await seedNoChangeAfterApply(a);
});

Deno.test("B3 target 變更：內容與優先秒數（靜態部分吃 target）一起更新，refreshed_at 只有變的那一列動", async () => {
  const { a, pre } = await compare({ mutate: async (db) => { await putSrc(db, M(1, { election_id: 2022, lvl: 4 })); await enqueue(db, "mismatch", "policy:q1"); } });
  const post = await snap(a.db);
  const q1 = (rs: Record<string, unknown>[]) => rs.find((r) => r.task_id === "auto:policy_election_mismatch:q1")!;
  assert(JSON.stringify(q1(post)) !== JSON.stringify(q1(pre)), "q1 應該變了");
  assertEquals(q1(post).priority_seconds, 2022 * 10 + length("policy_election_mismatch") * 3 + 4);
  await seedNoChangeAfterApply(a);
});

Deno.test("B4 窗口關閉（'*' 整臂事件）：mismatch 的列全數收回，原因記 window（drain_apply）；與 seed 相同", async () => {
  const { a } = await compare({ mutate: async (db) => { await db.exec("INSERT INTO win_state VALUES ('mismatch', false)"); await enqueue(db, "mismatch", "*"); } });
  assertEquals(ids(await snap(a.db, "", "task_id LIKE 'auto:policy_election_mismatch:%'")), []);
  const ev = await rows<{ task_id: string; reason: string; via: string }>(a.db, "SELECT task_id, reason, via FROM gap_events ORDER BY task_id");
  assertEquals(ev.map((e) => [e.task_id, e.reason]), [["auto:policy_election_mismatch:q1", "window"], ["auto:policy_election_mismatch:q2", "window"]]);
  assert(ev.every((e) => e.via.includes("drain_apply")));
  await seedNoChangeAfterApply(a);
});

Deno.test("B5 窗口又開起來（'*'）：收回的列再開，與 seed 相同", async () => {
  const { a } = await compare({
    prep: async (db) => { await db.exec("INSERT INTO win_state VALUES ('mismatch', false)"); await enqueue(db, "mismatch", "*"); await db.exec("SELECT dispatch_gap_drain()"); await db.exec("SELECT seed_auto_task_queue()"); },
    mutate: async (db) => { await db.exec("UPDATE win_state SET open = true WHERE arm = 'mismatch'"); await enqueue(db, "mismatch", "*"); },
  });
  assertEquals(ids(await snap(a.db, "", "task_id LIKE 'auto:policy_election_mismatch:%'")).length, 2);
  await seedNoChangeAfterApply(a);
});

Deno.test("B6 換號沿用排隊位置：舊指紋列收回、新指紋列沿用進隊時間、派出次數、插隊秒數，opened_by 記 rekey_of", async () => {
  const OLD = "auto:lineage_candidate:c1:aaaaaaaa";
  const NEW = "auto:lineage_candidate:c1:bbbbbbbb";
  const { a, b } = await compare({
    extra: LDA,
    prep: async (db) => { await db.exec(`UPDATE task_dispatches SET last_dispatched_at = '2026-11-20 00:00:00+00', dispatch_count = 4, boost_seconds = 77 WHERE task_id = '${OLD}'`); },
    mutate: async (db) => { await delSrc(db, OLD); await putSrc(db, LN("bbbbbbbb")); await enqueue(db, "lineage_candidates", OLD); await enqueue(db, "lineage_candidates", NEW); },
  });
  const r = (await snap(a.db, ", last_dispatched_at", `task_id = '${NEW}'`))[0] as Record<string, unknown>;
  assertEquals(r.dispatch_count, 4);
  assertEquals(r.boost_seconds, 77);
  assert(String(r.last_dispatched_at).includes("2026") && new Date(String(r.last_dispatched_at)).toISOString() === "2026-11-20T00:00:00.000Z");
  assertEquals((r.opened_by as Record<string, unknown>).rekey_of, OLD);
  assertEquals((await snap(a.db, "", `task_id = '${OLD}'`)).length, 0);
  // 沿用了插隊秒數（boost_seconds＞0）的新列：seed 自己第二輪會把屆基準改用「最新一屆」（插隊旗標），priority_seconds 再跳一次——
  // 這是 seed 的既有行為（seed 單獨跑也是），所以這裡不比「不再改」，改比「兩邊各再跑一輪 seed 之後仍逐列相同」
  await a.db.exec("SELECT seed_auto_task_queue()");
  await b.db.exec("SELECT seed_auto_task_queue()");
  assertEquals(await snap(a.db, LDA, LIVE_ONLY), await snap(b.db, LDA, LIVE_ONLY));
});

Deno.test("B7 整批混合（開、關、改、窗口、換號）一次 drain，一次 tail", async () => {
  const OLD = "auto:lineage_candidate:c1:aaaaaaaa";
  const { a } = await compare({
    extra: LDA,
    prep: async (db) => { await db.exec(`UPDATE task_dispatches SET last_dispatched_at = '2026-11-20 00:00:00+00', dispatch_count = 2 WHERE task_id = '${OLD}'`); },
    mutate: async (db) => {
      await putSrc(db, L(8)); await enqueue(db, "legacy", "policy:p8");
      await delSrc(db, "auto:legacy_audit:p3"); await enqueue(db, "legacy", "policy:p3");
      await putSrc(db, M(2, { election_id: 2024 })); await enqueue(db, "mismatch", "policy:q2");
      await delSrc(db, OLD); await putSrc(db, LN("cccccccc")); await enqueue(db, "lineage_candidates", OLD); await enqueue(db, "lineage_candidates", `auto:lineage_candidate:c1:cccccccc`);
    },
  });
  await seedNoChangeAfterApply(a);
});

Deno.test("B8 '*' 與按鍵事件同一批：整批走整臂，結果仍與 seed 相同", async () => {
  const { a } = await compare({
    mutate: async (db) => {
      await putSrc(db, L(7)); await enqueue(db, "legacy", "policy:p7");
      await putSrc(db, M(1, { election_id: 2020 })); await enqueue(db, "mismatch", "*");
    },
  });
  await seedNoChangeAfterApply(a);
});

Deno.test("B9 需求疊加（demand_enabled＋既有列有工作卡）：套用後的優先秒數與 seed 相同", async () => {
  const { a } = await compare({
    prep: async (db) => {
      await db.exec("UPDATE queue_settings SET demand_enabled = true");
      await db.exec("INSERT INTO work_cards VALUES ('wk1', 500)");
      await db.exec("UPDATE task_dispatches SET work_key = 'wk1' WHERE task_id = 'auto:legacy_audit:p2'");
    },
    mutate: async (db) => { await enqueue(db, "legacy", "policy:p2"); },
  });
  const p2 = (await snap(a.db, "", "task_id = 'auto:legacy_audit:p2'"))[0] as Record<string, unknown>;
  assertEquals(p2.priority_seconds, 2026 * 10 + length("legacy_audit") * 3 + 500);
  await seedNoChangeAfterApply(a);
});

Deno.test("B10 流量提層（真的 traffic_boost_apply 當 oracle）：熱頁名下的新缺口標 traffic_boost、秒數＝訪客數×比例，與 seed 相同", async () => {
  const { a } = await compare({
    traffic: true,
    mutate: async (db) => { await putSrc(db, L(5, { politician_id: P_A })); await enqueue(db, "legacy", "policy:p5"); },
  });
  const p5 = (await snap(a.db, "", "task_id = 'auto:legacy_audit:p5'"))[0] as Record<string, unknown>;
  assertEquals((p5.opened_by as Record<string, unknown>).traffic_boost, true);
  assertEquals((p5.opened_by as Record<string, unknown>).traffic_users, 7);
  assertEquals(p5.priority_seconds, 7 * 1000 + 2026 * 10 + length("legacy_audit") * 3);
  await seedNoChangeAfterApply(a);
});

Deno.test("B11 計時：有批次時每個 live 臂各寫 gap_apply:<臂>，另有 gap_apply:_all；沒批次不寫", async () => {
  const w = await buildWorld(NEW_SQL);
  await putSrc(w.db, L(9)); await enqueue(w.db, "legacy", "policy:p9");
  await putSrc(w.db, M(2, { election_id: 2024 })); await enqueue(w.db, "mismatch", "policy:q2");
  await w.db.exec("DELETE FROM seed_arm_timings");
  await w.db.exec("SELECT set_config('dispatch_gap.run_id', '', false)");
  await w.db.exec("SELECT dispatch_gap_drain()");
  assertEquals(await scalar(w.db, "SELECT count(*)::int FROM seed_arm_timings"), 0);
  await putSrc(w.db, L(10)); await enqueue(w.db, "legacy", "policy:p10");
  await putSrc(w.db, M(2, { election_id: 2025 })); await enqueue(w.db, "mismatch", "policy:q2");
  await w.db.exec("SELECT set_config('dispatch_gap.run_id', '2026-11-29 12:00:00+00', false)");
  await w.db.exec("SELECT dispatch_gap_drain()");
  const t = await rows<{ arm: string; row_count: number; ok: boolean }>(w.db, "SELECT arm, row_count, ok FROM seed_arm_timings WHERE arm LIKE 'gap_apply:%' ORDER BY arm");
  // _all 的 row_count＝收回＋更新＋新增的寫入列數：legacy 新增 1、mismatch 內容 UPDATE 1 與優先秒數 UPDATE 1（兩句各算一次）
  assertEquals(t.map((r) => [r.arm, r.row_count, r.ok]), [["gap_apply:_all", 3, true], ["gap_apply:legacy", 1, true], ["gap_apply:mismatch", 1, true]]);
});

Deno.test("B10b 熱頁還沒有狀態列時：新缺口 opened_by 沒有流量標記、優先秒數不含流量（登記的不一致處）；seed 下一輪補上秒數", async () => {
  const w = await buildWorld(NEW_SQL, { traffic: true, noBoostState: true });
  await w.db.exec("DELETE FROM page_traffic_boosts");  // 初始那輪 seed 已替 p1 建了狀態列；清掉，模擬「這頁第一次出現缺口」
  await putSrc(w.db, L(5, { politician_id: P_A })); await enqueue(w.db, "legacy", "policy:p5");
  await w.db.exec("SELECT dispatch_gap_drain()");
  const r = (await snap(w.db, "", "task_id = 'auto:legacy_audit:p5'"))[0] as Record<string, unknown>;
  assertEquals((r.opened_by as Record<string, unknown>).traffic_boost, undefined);
  assertEquals(r.priority_seconds, 2026 * 10 + length("legacy_audit") * 3);
  await w.db.exec("SELECT seed_auto_task_queue()");
  const r2 = (await snap(w.db, "", "task_id = 'auto:legacy_audit:p5'"))[0] as Record<string, unknown>;
  assertEquals(r2.priority_seconds, 7 * 1000 + 2026 * 10 + length("legacy_audit") * 3, "seed 下一輪修正秒數");
});

Deno.test("B12 套用失敗不擋事件處理：事件照標 processed、dispatch_gaps 照維護，只丟 WARNING 並記 ok=false", async () => {
  const w = await buildWorld(NEW_SQL);
  await putSrc(w.db, L(9)); await enqueue(w.db, "legacy", "policy:p9");
  await w.db.exec("CREATE OR REPLACE FUNCTION queue_slot(p text) RETURNS timestamptz LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION '假的套用失敗'; END $$");
  await w.db.exec("SELECT set_config('dispatch_gap.run_id', '2026-11-29 12:00:00+00', false)");
  await w.db.exec("SELECT dispatch_gap_drain()");
  assertEquals(await scalar(w.db, "SELECT count(*)::int FROM dispatch_gap_events WHERE processed_at IS NULL"), 0);
  assertEquals(await scalar(w.db, "SELECT count(*)::int FROM dispatch_gaps WHERE gap_key = 'auto:legacy_audit:p9' AND closed_at IS NULL"), 1);
  assertEquals(await scalar(w.db, "SELECT count(*)::int FROM task_dispatches WHERE task_id = 'auto:legacy_audit:p9'"), 0, "套用整段回滾，不留半套");
  const f = await rows<{ ok: boolean; error: string }>(w.db, "SELECT ok, error FROM seed_arm_timings WHERE arm = 'gap_apply:_all'");
  assertEquals(f.length, 1);
  assertEquals(f[0].ok, false);
  assert(f[0].error.includes("假的套用失敗"));
  // seed 當 oracle 兜底：下一輪 seed 補進來
  await w.db.exec("CREATE OR REPLACE FUNCTION queue_slot(p text) RETURNS timestamptz LANGUAGE sql AS $$ SELECT timestamptz '2026-11-29 00:00:00+00' $$");
  await w.db.exec("SELECT seed_auto_task_queue()");
  assertEquals(await scalar(w.db, "SELECT count(*)::int FROM task_dispatches WHERE task_id = 'auto:legacy_audit:p9'"), 1);
});

Deno.test("B13 apply 單獨呼叫（不經 drain）：整臂與按鍵都能跑，回傳收回、更新、新增列數", async () => {
  const w = await buildWorld(NEW_SQL);
  await putSrc(w.db, L(9));
  await delSrc(w.db, "auto:legacy_audit:p1");
  await w.db.exec("SELECT dispatch_gap_sync('legacy', ARRAY['policy:p9', 'policy:p1'], 'filled')");
  const r = (await rows<{ closed: number; updated: number; inserted: number }>(w.db, "SELECT * FROM dispatch_gap_apply_live(ARRAY['legacy'], ARRAY['policy:p9', 'policy:p1'])"))[0];
  assertEquals([r.closed, r.updated, r.inserted], [1, 0, 1]);
  // 沒有任何變動：再套一次什麼都不做
  const r2 = (await rows<{ closed: number; updated: number; inserted: number }>(w.db, "SELECT * FROM dispatch_gap_apply_live(ARRAY['legacy'], NULL)"))[0];
  assertEquals([r2.closed, r2.updated, r2.inserted], [0, 0, 0]);
});

// ============================================================
// C. shadow／off 臂不套用
// ============================================================
Deno.test("C1 shadow、off 臂的事件：dispatch_gaps 照維護，task_dispatches 不動（seed 下一輪才補）", async () => {
  const w = await buildWorld(NEW_SQL);
  const before = await fullTable(w.db);
  await putSrc(w.db, { arm: "ballot_numbers", id: "auto:ballot_numbers:b2", type: "candidacy_source_missing", target: { election_id: 2026 } });
  await putSrc(w.db, { arm: "issue_too_broad", id: "auto:issue_too_broad:2026:z:w", type: "issue_too_broad", target: { election_id: 2022 } });
  await delSrc(w.db, B1.id);
  await enqueue(w.db, "ballot_numbers", "auto:ballot_numbers:b2");
  await enqueue(w.db, "ballot_numbers", B1.id);
  await enqueue(w.db, "issue_too_broad", "issue:2026:z:w");
  await w.db.exec("SELECT dispatch_gap_drain()");
  assertEquals(await fullTable(w.db), before, "shadow／off 的事件不該動 task_dispatches");
  assertEquals(await scalar(w.db, "SELECT count(*)::int FROM dispatch_gaps WHERE arm = 'ballot_numbers' AND closed_at IS NULL"), 1, "dispatch_gaps 照常維護");
  assertEquals(await scalar(w.db, "SELECT count(*)::int FROM dispatch_gap_events WHERE processed_at IS NULL"), 0);
  await w.db.exec("SELECT seed_auto_task_queue()");
  assertEquals(await scalar(w.db, "SELECT count(*)::int FROM task_dispatches WHERE task_id = 'auto:ballot_numbers:b2'"), 1, "seed 當 oracle 補進去");
});

Deno.test("C2 同一批 live 臂與 shadow 臂：只套用 live 臂", async () => {
  const w = await buildWorld(NEW_SQL);
  await putSrc(w.db, L(9)); await enqueue(w.db, "legacy", "policy:p9");
  await putSrc(w.db, { arm: "ballot_numbers", id: "auto:ballot_numbers:b3", type: "candidacy_source_missing", target: { election_id: 2026 } });
  await enqueue(w.db, "ballot_numbers", "auto:ballot_numbers:b3");
  await w.db.exec("SELECT dispatch_gap_drain()");
  assertEquals(await scalar(w.db, "SELECT count(*)::int FROM task_dispatches WHERE task_id = 'auto:legacy_audit:p9'"), 1);
  assertEquals(await scalar(w.db, "SELECT count(*)::int FROM task_dispatches WHERE task_id = 'auto:ballot_numbers:b3'"), 0);
});

// ============================================================
// D. 還原驗證
// ============================================================
Deno.test("D1 拿掉 SKIP LOCKED，A7 的判斷會紅", () => {
  const broken = squash(applyText.replaceAll(" SKIP LOCKED", ""));
  assertEquals((broken.match(/FOR UPDATE OF d2 SKIP LOCKED/g) ?? []).length, 0);
  assert((squash(applyText).match(/FOR UPDATE OF d2 SKIP LOCKED/g) ?? []).length === 4);
});

Deno.test("D2 拿掉 drain 的 live 判斷：shadow 臂的列會被套用進 task_dispatches（C2 會紅）", async () => {
  const broken = mutate(MIG, "IF gap_arm_mode(a.arm) = 'live' THEN", "IF true THEN");
  const w = await buildWorld(broken);
  await putSrc(w.db, { arm: "ballot_numbers", id: "auto:ballot_numbers:b3", type: "candidacy_source_missing", target: { election_id: 2026 } });
  await enqueue(w.db, "ballot_numbers", "auto:ballot_numbers:b3");
  await w.db.exec("SELECT dispatch_gap_drain()");
  assertEquals(await scalar(w.db, "SELECT count(*)::int FROM task_dispatches WHERE task_id = 'auto:ballot_numbers:b3'"), 1, "還原後 shadow 臂被套用，C2 的斷言會紅");
});

Deno.test("D3 拿掉 filled 收回：缺口補上後列還留在 task_dispatches（B2 會紅）", async () => {
  const broken = mutate(MIG, "AND NOT EXISTS (SELECT 1 FROM _ap_all a WHERE a.task_id = d.task_id)\n     AND d.task_id IN (", "AND false\n     AND d.task_id IN (");
  const w = await buildWorld(broken);
  await delSrc(w.db, "auto:legacy_audit:p2");
  await enqueue(w.db, "legacy", "policy:p2");
  await w.db.exec("SELECT dispatch_gap_drain()");
  assertEquals(await scalar(w.db, "SELECT count(*)::int FROM task_dispatches WHERE task_id = 'auto:legacy_audit:p2'"), 1, "還原後該列沒被收回，B2 的斷言會紅");
});

Deno.test("D4 拿掉優先秒數的靜態部分：target 變更後秒數不更新（B3 會紅）", async () => {
  const broken = mutate(MIG, "+ task_band_seconds(g.task_type, g.target);\n  -- <<< 優先秒數", ";\n  -- <<< 優先秒數");
  const w = await buildWorld(broken);
  await putSrc(w.db, M(1, { election_id: 2022, lvl: 4 }));
  await enqueue(w.db, "mismatch", "policy:q1");
  await w.db.exec("SELECT dispatch_gap_drain()");
  const p = Number(await scalar(w.db, "SELECT priority_seconds FROM task_dispatches WHERE task_id = 'auto:policy_election_mismatch:q1'"));
  assert(p !== 2022 * 10 + length("policy_election_mismatch") * 3 + 4, "還原後秒數與 seed 不同，B3 的斷言會紅");
});

Deno.test("D5 拿掉換號沿用：新指紋列不繼承舊位置（B6 會紅）", async () => {
  const broken = mutate(MIG, "LEFT JOIN _ap_rekey r ON r.skey = task_rekey_stable_key(g.task_id)", "LEFT JOIN _ap_rekey r ON false");
  const w = await buildWorld(broken);
  const OLD = "auto:lineage_candidate:c1:aaaaaaaa";
  await w.db.exec(`UPDATE task_dispatches SET dispatch_count = 4 WHERE task_id = '${OLD}'`);
  await delSrc(w.db, OLD); await putSrc(w.db, LN("bbbbbbbb"));
  await enqueue(w.db, "lineage_candidates", OLD); await enqueue(w.db, "lineage_candidates", "auto:lineage_candidate:c1:bbbbbbbb");
  await w.db.exec("SELECT dispatch_gap_drain()");
  assertEquals(await scalar(w.db, "SELECT dispatch_count FROM task_dispatches WHERE task_id = 'auto:lineage_candidate:c1:bbbbbbbb'"), 0, "還原後沒有沿用，B6 的斷言會紅");
});

// 小工具：JS 的 length（字數）
function length(s: string): number {
  return s.length;
}
