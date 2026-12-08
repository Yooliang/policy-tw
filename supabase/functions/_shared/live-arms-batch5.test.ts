/**
 * 整批臂切 live 第五批（migration 20261201040000_live_arms_batch5.sql）守門。
 * term_policies（任內政見缺口，單位鍵＝人物）／lineage_candidates（脈絡候選，單位鍵＝格）。
 *
 * 「同庫並排比對」：任內政見缺口的整表版是「村里長不限量」的複本、讀取時套限量；脈絡候選的整表版就是臂函式本身。
 * 原臂函式一個字不改（shadow／off 時總表仍呼叫它們，回滾靠它們），這裡拿它們當標準答案。
 *   A 文字層：按鍵版拿掉 [KEY] 行＝整表版／原函式；整表版＝原臂拿掉村里長限量區塊；本支之後的遷移不能單改原函式；
 *     tail 只多兩處；觸發器函式、日期翻轉、單位鍵保留前一版每一行；檔頭有回滾與每日呼叫量；觸發器在自我檢查之後
 *   B 並排比對：按鍵版取任意鍵子集＝整表版同樣過濾
 *   C 村里長限量（本批唯一動到總表的地方）：常駐表套限量＝原臂輸出，限量值、已派工、當選與否空白各種組合
 *   D 遷移：切 live、套限量／常駐表與原臂逐列相同；新舊有任何一列不同整支失敗
 *   E 事件：逐步改資料，每步 drain 之後與整批重跑一致；一次改 500 筆政見
 *   F 日期翻轉　G 還原驗證：拿掉本批觸發器，常駐表落後
 */
import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1";
import { PGlite } from "npm:@electric-sql/pglite@0.2.17";
import { pg_trgm } from "npm:@electric-sql/pglite@0.2.17/contrib/pg_trgm";
import { fnText } from "./arms-pglite.ts";

const MIGRATIONS = new URL("../../migrations/", import.meta.url);
const read = async (name: string) => (await Deno.readTextFile(new URL(name, MIGRATIONS))).replace(/\r\n/g, "\n");
const noComments = (s: string) => s.split("\n").filter((l) => !l.trim().startsWith("--")).join("\n");

const MIG_NAME = "20261201040000_live_arms_batch5.sql";
const MIG = await read(MIG_NAME);
const B1 = await read("20261130105000_live_arms_batch1_candidate_basics.sql");
const B2 = await read("20261130190000_live_arms_batch2.sql");
const B3 = await read("20261130215500_live_arms_batch3.sql");
const B4 = await read("20261201010000_live_arms_batch4.sql");
const PR1 = await read("20261126170000_dispatch_gaps_phase0.sql");
const PR2 = await read("20261126180000_dispatch_gaps_phase0b.sql");
const SAMPLE = await read("20261127044115_dispatch_gap_compare_diff_sample.sql");
const SET_MODE = fnText(await read("20261128070000_roster_helper_live.sql"), "dispatch_gap_set_mode");
const DUP = await read("20261130016000_policy_dup_title_similarity.sql");
const PREV = await read("20261105200000_lineage_status.sql");
const ONE = await read("20261120120000_lineage_stances_events.sql");
const LINEAGES = await read("20261006034900_policy_lineages.sql");
const BULLETIN_VIEW = await read("20261117175429_politician_bulletins_2026.sql");
const BULLETIN_BASE = await read("20261006160000_bulletin_policy_tasks.sql");

/** migrations 裡某支函式在 limitBefore 之前最後一次的定義與所在檔 */
async function latestBefore(name: string, limitBefore: string): Promise<{ file: string; text: string }> {
  const names: string[] = [];
  for await (const e of Deno.readDir(MIGRATIONS)) if (e.isFile && e.name.endsWith(".sql")) names.push(e.name);
  names.sort();
  let found: { file: string; text: string } | null = null;
  for (const n of names) {
    if (n >= limitBefore) break;
    const s = await read(n);
    if (s.includes(`CREATE OR REPLACE FUNCTION ${name}(`)) found = { file: n, text: fnText(s, name) };
  }
  assert(found, `找不到 ${name}`);
  return found;
}
const TERM_ORIG = (await latestBefore("contribution_auto_tasks_term_policies", MIG_NAME)).text;
const CAND_ORIG = (await latestBefore("contribution_auto_tasks_lineage_candidates", MIG_NAME)).text;
const SCOPE_ORIG = (await latestBefore("lineage_candidate_scope", MIG_NAME)).text;

const COLS = "task_id, task_type, target, what_we_need, hint_sources, reward, region";
const TERM = { arm: "term_policies", orig: "contribution_auto_tasks_term_policies", full: "dispatch_gap_full_term_policies", keyed: "dispatch_gap_recompute_term_policies" };
const CAND = { arm: "lineage_candidates", orig: "contribution_auto_tasks_lineage_candidates", full: "contribution_auto_tasks_lineage_candidates", keyed: "dispatch_gap_recompute_lineage_candidates" };
const ARMS5 = [TERM, CAND];

// ───────────────────────── A 文字層 ─────────────────────────
const dropKeyLines = (s: string) => s.split("\n").filter((l) => !l.includes("-- [KEY]")).join("\n");
const keyLines = (s: string) => s.split("-- [KEY]").length - 1;

Deno.test("A1 任內政見缺口：按鍵版拿掉 [KEY] 兩行與 enable_nestloop 設定＝整表版逐字相同", () => {
  const keyed = fnText(MIG, TERM.keyed);
  const full = fnText(MIG, TERM.full);
  assertEquals(keyLines(keyed), 2);
  const stripped = dropKeyLines(keyed).replace(`${TERM.keyed}(p_keys TEXT[])`, `${TERM.full}()`);
  assert(full.includes("\nSET enable_nestloop = off\n"), "整表版照原臂帶 enable_nestloop=off");
  assert(!keyed.includes("\nSET enable_nestloop = off\n"), "按鍵版不帶（正式庫實測：帶了單鍵 88 毫秒、不帶 4 毫秒）");
  assertEquals(stripped, full.replace("\nSET enable_nestloop = off\n", "\n"));
});

Deno.test("A2 任內政見缺口：整表版＝原臂拿掉村里長限量區塊（限量改在讀取時套），村里長的列多帶排名用的鍵，其餘一字不改", () => {
  const full = fnText(MIG, TERM.full);
  const a = TERM_ORIG.indexOf("  village AS (\n");
  const b = TERM_ORIG.indexOf("  picked AS (\n");
  assert(a > 0 && b > a && TERM_ORIG.slice(a, b).includes("term_policy_village_cap()"));
  const expect = (TERM_ORIG.slice(0, a) + TERM_ORIG.slice(b))
    .replace("contribution_auto_tasks_term_policies()", `${TERM.full}()`)
    .replace("is_elected, unit FROM village\n", "is_elected, unit FROM i WHERE election_type = '村里長'\n");
  const added = full.split("\n").filter((l) => l.includes("_cap_elected") || l.includes("村里長限量改在總表讀取時套"));
  assertEquals(added.length, 2);
  const back = full.split("\n").filter((l) => !added.includes(l)).join("\n")
    .replace("                   ELSE '{}'::JSONB END\n", "                   ELSE '{}'::JSONB END,\n");
  assertEquals(back, expect);
  assert(!full.includes("term_policy_village_cap"), "整表版不限量");
});

Deno.test("A3 脈絡候選：按鍵版的範圍與臂函式拿掉 [KEY] 行、換回函式名＝原函式逐字相同", () => {
  const scope = fnText(MIG, "dispatch_gap_lineage_candidate_scope");
  assertEquals(keyLines(scope), 1);
  assertEquals(dropKeyLines(scope).replace("dispatch_gap_lineage_candidate_scope(p_keys TEXT[])", "lineage_candidate_scope()"), SCOPE_ORIG);
  const arm = fnText(MIG, CAND.keyed);
  assertEquals(keyLines(arm), 1);
  assertEquals(
    dropKeyLines(arm).replace(`${CAND.keyed}(p_keys TEXT[])`, `${CAND.orig}()`)
      .replace("dispatch_gap_lineage_candidate_scope(p_keys)", "lineage_candidate_scope()"),
    CAND_ORIG,
  );
});

Deno.test("A4 本支不重寫原函式；之後的遷移改原函式、整表版或範圍函式要紅（得連按鍵版一起改）", async () => {
  const guarded = [TERM.orig, TERM.full, CAND.orig, "lineage_candidate_scope", "lineage_block_key", "term_policy_village_cap"];
  const names: string[] = [];
  for await (const e of Deno.readDir(MIGRATIONS)) if (e.isFile && e.name.endsWith(".sql")) names.push(e.name);
  // 例外：原臂、整表版、按鍵版三支同改說明文字的那一支（pledge-kind-task-text.test.ts 逐字守三支都是前一版換同樣幾句）
  const SYNCED_TEXT_ONLY = "20261208010000_term_policy_slogan_task_text.sql";
  for (const nm of names.sort().filter((x) => x > MIG_NAME && x !== SYNCED_TEXT_ONLY)) {
    const s = await read(nm);
    for (const f of guarded) assert(!s.includes(`CREATE OR REPLACE FUNCTION ${f}(`), `${nm} 改了 ${f}，要連本批的按鍵版、整表版與限量讀取一起改`);
  }
  for (const f of [TERM.orig, CAND.orig, "lineage_candidate_scope"]) {
    assert(!noComments(MIG).includes(`CREATE OR REPLACE FUNCTION ${f}(`), `本支不重寫 ${f}`);
  }
});

Deno.test("A5 檔頭：lock_timeout、不新增排程、寫明回滾（每支一行）與每日呼叫量；登記兩列；觸發器在自我檢查之後；觸發器函式只有一份", () => {
  const code = noComments(MIG);
  assert(code.includes("SET LOCAL lock_timeout = '10s';"));
  assert(MIG.includes("回滾（") && MIG.includes("每日呼叫量變化：0"));
  for (const a of ARMS5) assert(MIG.includes(`--   SELECT dispatch_gap_set_mode('${a.arm}',`), `${a.arm} 回滾一行`);
  assert(!/cron\.schedule|net\.http_/i.test(code), "不新增排程或對外呼叫");
  for (const a of ARMS5) assert(code.includes(`'${a.arm}', '${a.full}()', '${a.keyed}(text[])'`), `${a.arm} 登記`);
  assertEquals(code.split("dispatch_gap_set_mode(v_arm, 'live'").length - 1, 2);
  for (const t of ["election_task_config", "election_bulletins", "lineage_candidate_reviews", "contributions_b5_ins", "contributions_b5_upd", "contributions_b5_del", "politicians", "politician_elections"]) {
    assert(code.includes(`CREATE TRIGGER trg_dispatch_gap_cb_${t}\n`), `缺觸發器 ${t}`);
  }
  assert(code.indexOf("CREATE TRIGGER") > code.indexOf("第五批切 live 後總表輸出"));
  assertEquals(code.split("CREATE OR REPLACE FUNCTION dispatch_gap_on_change_cb()").length - 1, 1);
});

Deno.test("A6 觸發器函式、日期翻轉、單位鍵保留第四批的每一行（順序不變）；單位鍵只多兩個分支", () => {
  const kept = (fn: string) => {
    const prev = fnText(B4, fn).split("\n");
    const next = fnText(MIG, fn).split("\n");
    // 唯一允許改寫的是觸發器函式裡兩個「相關欄位都沒變就早退」的條件
    let j = 0;
    for (const l of prev) {
      if (/^ +IF NOT \(v_pm OR|^ +IF NOT \(v_core OR v_src OR v_nr\) THEN/.test(l)) continue;
      const at = next.indexOf(l, j);
      assert(at >= 0, `${fn} 少了或改了前一版的這行（或順序變了）：${l}`);
      j = at + 1;
    }
  };
  for (const fn of ["dispatch_gap_on_change_cb", "dispatch_gap_date_flip_roster", "dispatch_gap_scope_key"]) kept(fn);
  const prevScope = fnText(B4, "dispatch_gap_scope_key").split("\n");
  assertEquals(fnText(MIG, "dispatch_gap_scope_key").split("\n").filter((x) => !prevScope.includes(x) && x.includes("WHEN '")).length, 2);
});

Deno.test("A7 總表 tail＝第四批版只改兩處：通用 live 分支排除任內政見缺口、多一個讀限量函式的分支", () => {
  const prev = fnText(B4, "contribution_auto_tasks_arms_tail");
  const next = fnText(MIG, "contribution_auto_tasks_arms_tail");
  const expect = prev.replace("'lineage_status', 'lineage_stances', 'lineage_events') AND contribution_arm_selected(p_arms, g.arm)",
    "'lineage_status', 'lineage_stances', 'lineage_events', 'term_policies') AND contribution_arm_selected(p_arms, g.arm)");
  assert(expect !== prev);
  const start = next.indexOf("  -- >>> 20261201040000");
  const endMark = "  -- <<< 村里長限量\n";
  const end = next.indexOf(endMark) + endMark.length;
  assert(start > 0 && end > start);
  assertEquals(next.slice(0, start) + next.slice(end), expect);
  const branch = next.slice(start, end);
  assert(branch.includes("FROM dispatch_gap_rows_term_capped() g"));
  assert(branch.includes("g.arm IN (SELECT l.arm FROM live_arms l)") && branch.includes("contribution_arm_selected(p_arms, g.arm)"));
  for (const a of ARMS5) assert(next.includes(`FROM ${a.orig}() t WHERE NOT EXISTS (SELECT 1 FROM live_arms l WHERE l.arm = '${a.arm}')`), `${a.arm} 的非 live 分支`);
});

// ───────────────────────── 前四批的臂（環境與同步檢查用） ─────────────────────────
type Arm4 = { arm: string; orig: string; full: string; keyed: string; keys: number; taskType: string; prefix: string; scope: string };
const ARMS: Arm4[] = [
  { arm: "policy_dup", orig: "contribution_auto_tasks_policy_dup", full: "contribution_auto_tasks_policy_dup", keyed: "dispatch_gap_recompute_policy_dup", keys: 1,
    taskType: "duplicate_policy", prefix: "auto:duplicate_policy:", scope: "politician:" },
  { arm: "lineage_status", orig: "contribution_auto_tasks_lineage_status", full: "dispatch_gap_full_lineage_status", keyed: "dispatch_gap_recompute_lineage_status", keys: 1,
    taskType: "lineage_status_stale", prefix: "auto:lineage_status_stale:", scope: "lineage:" },
  { arm: "lineage_stances", orig: "contribution_auto_tasks_lineage_stances", full: "dispatch_gap_full_lineage_stances", keyed: "dispatch_gap_recompute_lineage_stances", keys: 3,
    taskType: "lineage_stance_missing", prefix: "auto:lineage_stance_missing:", scope: "lineage:" },
  { arm: "lineage_events", orig: "contribution_auto_tasks_lineage_events", full: "dispatch_gap_full_lineage_events", keyed: "dispatch_gap_recompute_lineage_events", keys: 1,
    taskType: "lineage_event_missing", prefix: "auto:lineage_event_missing:", scope: "lineage:" },
];
const B3_ARMS = [
  { arm: "deadline_due", full: "contribution_auto_tasks_deadline_due" },
  { arm: "policy_elements", full: "contribution_auto_tasks_policy_elements" },
  { arm: "regional_stats_missing", full: "contribution_auto_tasks_regional_stats_missing" },
  { arm: "withdrawn_filing", full: "contribution_auto_tasks_withdrawn_filing" },
  { arm: "career_sources", full: "contribution_auto_tasks_career_sources" },
];
const B1_ARMS = ["policy_missing", "profile_gap", "policy_validity", "policy_election_missing"].map((a) => `raw:${a}`);
const B2_ARMS = ["raw:candidacy_source_missing", "raw:candidate_status_stale", "not_running", "mayor_policies"];
const ARM_NAMES = [...B1_ARMS, ...B2_ARMS, ...B3_ARMS.map((a) => a.arm), ...ARMS.map((a) => a.arm), "term_policies", "lineage_candidates"];

const ORIG_FNS = new Map<string, string>();
for (const a of ARMS) ORIG_FNS.set(a.arm, (await latestBefore(a.orig, "20261201010000")).text);
const B3_ARM_FNS = new Map<string, string>();
for (const a of B3_ARMS) B3_ARM_FNS.set(a.arm, (await latestBefore(a.full, MIG_NAME)).text);
const NR_FN = await latestBefore("contribution_auto_tasks_not_running", MIG_NAME);
const MP_FN = await latestBefore("contribution_auto_tasks_mayor_policies", MIG_NAME);

const B4_ORIG = ARMS.map((a) => ORIG_FNS.get(a.arm)!);

// ───────────────────────── 環境 ─────────────────────────
const CANDIDACY_READ = await read("20261006220000_candidacy_read_side.sql");
const ROSTER_MS = await read("20261008160000_roster_milestones.sql");
const REGSTAT = await read("20261009240000_regional_stats.sql");
const SETTINGS_COLS = [...ONE.matchAll(/^ALTER TABLE lineage_settings ADD COLUMN IF NOT EXISTS [^\n]*;$/gm)].map((m) => m[0]);
const tableSqlOf = (sql: string, name: string): string => {
  const a = sql.indexOf(`CREATE TABLE IF NOT EXISTS ${name} (`);
  return sql.slice(a, sql.indexOf("\n);", a) + 3);
};
const ENV = `
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
CREATE TABLE fake_today (d DATE NOT NULL);
INSERT INTO fake_today VALUES (CURRENT_DATE);
CREATE FUNCTION activity_today(p_tz TEXT DEFAULT 'Asia/Taipei') RETURNS DATE LANGUAGE sql STABLE AS $$ SELECT d FROM fake_today $$;
CREATE TABLE elections (id INTEGER PRIMARY KEY, election_date DATE, election_reason TEXT, bulletin_hint TEXT, bulletin_published_on DATE);
CREATE TABLE regions (id SERIAL PRIMARY KEY, region TEXT, sub_region TEXT, village TEXT);
CREATE TABLE politicians (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), name TEXT, party TEXT, region TEXT, birth_year INTEGER, current_position TEXT, avatar_url TEXT, merged_into UUID, sub_region TEXT, village TEXT);
CREATE TABLE politician_elections (id SERIAL PRIMARY KEY, politician_id UUID, election_id INTEGER, election_type TEXT, candidacy_status TEXT, region_id INTEGER, source_note TEXT, verified BOOLEAN DEFAULT FALSE, withdrawn_after_filing BOOLEAN, cand_no INTEGER);
CREATE TABLE policies (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), politician_id UUID, title TEXT, description TEXT, status TEXT, origin TEXT, election_id INTEGER, proposed_date DATE, removed_at TIMESTAMPTZ, category TEXT, progress INTEGER NOT NULL DEFAULT 0, lineage_id UUID);
CREATE TABLE sources (id SERIAL PRIMARY KEY, url TEXT);
CREATE TABLE source_refs (id SERIAL PRIMARY KEY, target_table TEXT, target_id TEXT, role TEXT, source_id INTEGER, created_at TIMESTAMPTZ DEFAULT now());
CREATE TABLE activity_rules (id SERIAL PRIMARY KEY, activity TEXT, params JSONB, priority INTEGER, enabled BOOLEAN DEFAULT true);
CREATE TABLE roster_check_scope (election_id INTEGER, election_type TEXT, registration_closed_on DATE, list_announced_on DATE);
CREATE TABLE election_milestones (id SERIAL PRIMARY KEY, election_id INTEGER, kind TEXT, election_type TEXT, on_date DATE);
CREATE VIEW election_milestones_all AS SELECT election_id, kind, election_type, on_date FROM election_milestones;
CREATE TABLE edit_history (id BIGSERIAL PRIMARY KEY, table_name TEXT, record_id TEXT, field TEXT, reverted_at TIMESTAMPTZ);
CREATE TABLE contributions (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), contribution_type TEXT, status TEXT, payload JSONB, applied_policy_id UUID, task_id TEXT, applied_politician_id UUID, applied_at TIMESTAMPTZ);
CREATE TABLE policy_elements (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), policy_id UUID NOT NULL, element TEXT NOT NULL, stated BOOLEAN NOT NULL, text TEXT, deadline_date DATE, source_url TEXT, source_locator TEXT, UNIQUE (policy_id, element));
CREATE TABLE tracking_logs (id SERIAL PRIMARY KEY, policy_id UUID NOT NULL, date DATE NOT NULL);
CREATE TABLE admin_divisions (code TEXT PRIMARY KEY, level TEXT NOT NULL, county TEXT NOT NULL, town TEXT);
CREATE TABLE regional_stats (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), admin_code TEXT NOT NULL, stat_key TEXT NOT NULL, year INTEGER NOT NULL, value NUMERIC, UNIQUE (admin_code, stat_key, year));
CREATE TABLE politician_careers (id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY, politician_id UUID NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL, sort_order INTEGER NOT NULL DEFAULT 0);
CREATE TABLE verification_sources (id SERIAL PRIMARY KEY, kind TEXT, status TEXT, list_url TEXT, provides TEXT[], election_types TEXT[], regions TEXT[], sort INTEGER NOT NULL DEFAULT 100);
CREATE TABLE cec_candidates (id SERIAL PRIMARY KEY, election_id INTEGER, election_type TEXT, region TEXT, sub_region TEXT, village TEXT, name_norm TEXT, cand_no INTEGER, elected BOOLEAN);
CREATE FUNCTION cec_name_key(p TEXT) RETURNS TEXT LANGUAGE sql IMMUTABLE AS $$ SELECT p $$;
CREATE FUNCTION office_term_end(p_election_id INTEGER, p_election_type TEXT) RETURNS DATE LANGUAGE sql IMMUTABLE AS $$ SELECT DATE '2030-12-31' $$;
CREATE FUNCTION election_term_end(p_election_id INTEGER, p_election_type TEXT) RETURNS DATE LANGUAGE sql IMMUTABLE AS $$ SELECT DATE '2030-12-31' $$;
CREATE TABLE lineages (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), title TEXT, summary TEXT, level TEXT, region TEXT, sub_region TEXT, category TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE TABLE lineage_statuses (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), lineage_id UUID NOT NULL, phase TEXT NOT NULL, text TEXT NOT NULL, as_of DATE NOT NULL, source_url TEXT, UNIQUE (lineage_id, as_of));
CREATE TABLE lineage_stances (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), lineage_id UUID NOT NULL, politician_id UUID NOT NULL, removed_at TIMESTAMPTZ);
CREATE TABLE lineage_events (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), lineage_id UUID NOT NULL, occurred_on DATE NOT NULL, removed_at TIMESTAMPTZ);
CREATE TABLE lineage_participants (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), lineage_id UUID NOT NULL, politician_id UUID NOT NULL);
CREATE TABLE task_checks (id BIGSERIAL PRIMARY KEY, task_id TEXT NOT NULL, checked_at TIMESTAMPTZ NOT NULL DEFAULT now(), outcome TEXT);
CREATE TABLE task_dispatches (task_id TEXT PRIMARY KEY);
CREATE TABLE policy_dupe_reviews (politician_id UUID PRIMARY KEY, fingerprint TEXT NOT NULL);
${tableSqlOf(PREV, "lineage_settings")}
INSERT INTO lineage_settings (id) VALUES (1);
${SETTINGS_COLS.join("\n")}
UPDATE lineage_settings SET open_cap_per_arm = 20, dispatch_start_on = CURRENT_DATE - 10;
CREATE FUNCTION dispatch_gap_roster_scope(t TEXT) RETURNS TEXT LANGUAGE sql IMMUTABLE AS $$ SELECT t $$;
CREATE FUNCTION dispatch_gap_ballot_scope(t TEXT) RETURNS TEXT LANGUAGE sql IMMUTABLE AS $$ SELECT t $$;
CREATE FUNCTION dispatch_gap_seats_scope(t TEXT) RETURNS TEXT LANGUAGE sql IMMUTABLE AS $$ SELECT t $$;
${fnText(REGSTAT, "regional_stat_unit")}
${fnText(REGSTAT, "regional_stat_label")}
${fnText(CANDIDACY_READ, "candidacy_protocol_status")}
${fnText(ROSTER_MS, "candidacy_list_published")}
${fnText(await read("20261011300000_campaign_election_arms.sql"), "campaign_election_id")}
${fnText(await read("20261011300000_campaign_election_arms.sql"), "election_year_text")}
${fnText(await read("20261011300000_campaign_election_arms.sql"), "regular_election_years_text")}
${fnText(await read("20261019110000_pledge_gap_2026.sql"), "is_campaign_pledge")}
${fnText(await read("20260925000003_current_position_election_name.sql"), "current_position_missing")}
${fnText(await read("20261007110000_sources_stage2b_read_side.sql"), "policy_primary_url")}
${fnText(await read("20261019020000_lineage_elected_only.sql"), "policy_is_elected_term")}
${fnText(await read("20260921000004_duplicate_policy.sql"), "policy_list_fingerprint")}
${fnText(DUP, "policy_title_norm")}
${NR_FN.text}
${MP_FN.text}
CREATE TABLE dispatch_gap_arms (arm TEXT PRIMARY KEY, mode TEXT NOT NULL DEFAULT 'off', updated_at TIMESTAMPTZ DEFAULT now(), note TEXT);
INSERT INTO dispatch_gap_arms (arm, mode) SELECT unnest(ARRAY[${ARM_NAMES.map((n) => `'${n}'`).join(",")}]), 'off';
CREATE FUNCTION activity_arm_names() RETURNS TEXT[] LANGUAGE sql IMMUTABLE AS $$ SELECT ARRAY[${ARM_NAMES.map((n) => `'${n}'`).join(",")}]::TEXT[] $$;
CREATE FUNCTION gap_arm_mode(p_arm TEXT) RETURNS TEXT LANGUAGE sql STABLE AS $$ SELECT COALESCE((SELECT a.mode FROM dispatch_gap_arms a WHERE a.arm = p_arm), 'off') $$;
CREATE FUNCTION dispatch_gap_seed_drain_enabled() RETURNS BOOLEAN LANGUAGE sql STABLE AS $$ SELECT true $$;
${SET_MODE}
CREATE TABLE election_bulletins (id BIGSERIAL PRIMARY KEY, election_id INTEGER NOT NULL, election_type TEXT NOT NULL, region TEXT NOT NULL,
  sub_region TEXT NOT NULL DEFAULT '', village TEXT NOT NULL DEFAULT '', paths TEXT[] NOT NULL, match_basis TEXT NOT NULL DEFAULT 'x',
  UNIQUE (election_id, election_type, region, sub_region, village));
CREATE TABLE election_task_config (election_id INTEGER PRIMARY KEY, positions TEXT[] NOT NULL DEFAULT '{}', bulletin_roc_year INTEGER NOT NULL,
  bulletin_hint TEXT, scope_note TEXT, enabled BOOLEAN NOT NULL DEFAULT false, note TEXT, updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  elected_only BOOLEAN NOT NULL DEFAULT false, priority_days INTEGER NOT NULL DEFAULT 0, alias_election_ids INTEGER[] NOT NULL DEFAULT '{}');
CREATE TABLE lineage_candidate_reviews (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), review_key TEXT NOT NULL UNIQUE, fingerprint TEXT NOT NULL);
${BULLETIN_VIEW.slice(BULLETIN_VIEW.indexOf("CREATE OR REPLACE VIEW politician_bulletins"))}
${fnText(BULLETIN_BASE, "term_policy_village_cap")}
${SCOPE_ORIG}
${fnText(LINEAGES, "lineage_block_key")}
${fnText(PR2, "dispatch_gap_enqueue_reg")}
CREATE FUNCTION contribution_auto_tasks_arms() RETURNS TABLE (task_id TEXT, task_type TEXT, target JSONB, what_we_need TEXT, hint_sources TEXT[], reward INTEGER, region TEXT) LANGUAGE sql STABLE AS $$ SELECT NULL::TEXT, NULL::TEXT, NULL::JSONB, NULL::TEXT, NULL::TEXT[], NULL::INTEGER, NULL::TEXT WHERE false $$;
`;

const ARM_SQL = [...B3_ARMS.map((a) => B3_ARM_FNS.get(a.arm)!), ...B4_ORIG, TERM_ORIG, CAND_ORIG].join("\n");

async function freshDb(): Promise<PGlite> {
  const db = new PGlite({ extensions: { pg_trgm } });
  await db.exec(ENV);
  await db.exec(PR1);
  await db.exec(SAMPLE);
  await db.exec(fnText(PR2, "dispatch_gap_rows_all"));
  await db.exec(ARM_SQL);
  return db;
}

const one = async <T = unknown>(db: PGlite, sql: string) => (await db.query<{ v: T }>(sql)).rows[0]?.v;
const n = async (db: PGlite, sql: string) => Number(await one(db, sql));
const U = (k: number) => `00000000-0000-0000-0000-${String(k).padStart(12, "0")}`;
const L = (k: number) => `11111111-0000-0000-0000-${String(k).padStart(12, "0")}`;

/**
 * 固定母體。日期都相對於資料庫的今天（假時鐘＝今天）。2026 這一屆兩天前投完，甲（縣市長，臺北市）、丙（縣市長，花蓮縣）當選，乙落選。
 * 第三批的母體照用（五支臂要有輸出，確保本批重寫的觸發器沒弄丟第三批的入列），再加：
 *   重複政見：己（U6）有兩條同屆同分類、標題只差地名的政見 → 開題；庚（U7）兩條不同主題 → 不開
 *   脈絡：L1（臺北市縣市層級，掛甲的政見 101）、L2（花蓮縣，掛丙的政見 103，有舊現況與事件）、L3（只掛落選的乙的政見 102＝不合格）、
 *         L4～L8（臺北市，各掛甲的一條政見，用來測上限；建立時間依序遞增）
 */
const FIXTURE = `
INSERT INTO elections (id, election_date, election_reason) VALUES (2022, '2022-11-26', 'regular'), (2026, CURRENT_DATE - 2, 'regular');
INSERT INTO regions (region, sub_region) VALUES ('臺北市', NULL), ('花蓮縣', NULL), ('暫名縣', NULL), ('新北市', '板橋區');
INSERT INTO roster_check_scope VALUES (2026, '縣市議員', '2026-09-01', '2026-11-01');
INSERT INTO verification_sources (kind, status, list_url, provides, election_types, regions) VALUES
  ('cec', 'ok', 'https://roster/1', ARRAY['roster'], ARRAY['縣市議員'], ARRAY['台北市']);
INSERT INTO politicians (id, name, party, region, birth_year, current_position, avatar_url) VALUES
 ('${U(1)}', '甲當選', '無黨', '臺北市', 1970, '市長', 'https://img/1'),
 ('${U(2)}', '乙落選', '無黨', '臺北市', 1971, '市議員', 'https://img/2'),
 ('${U(3)}', '丙當選有紀錄', '甲黨', '花蓮縣', 1960, '縣長', 'https://img/3'),
 ('${U(4)}', '丁退選待查', '無黨', '臺北市', 1961, '市議員', 'https://img/4'),
 ('${U(5)}', '戊退選已知', '無黨', '花蓮縣', 1975, '市議員', 'https://img/5'),
 ('${U(6)}', '己學經歷缺出處', '無黨', '臺北市', 1976, '里長', 'https://img/6'),
 ('${U(7)}', '庚學經歷齊', '無黨', '臺北市', 1977, '里長', 'https://img/7'),
 ('${U(8)}', '辛沒學經歷', '無黨', '花蓮縣', 1978, '里長', 'https://img/8');
INSERT INTO politician_elections (politician_id, election_id, election_type, candidacy_status, region_id, source_note, verified, withdrawn_after_filing) VALUES
 ('${U(1)}', 2026, '縣市長', 'elected', 1, 'https://src/1', false, NULL),
 ('${U(2)}', 2026, '縣市議員', 'not_elected', 1, 'https://src/2', false, NULL),
 ('${U(3)}', 2026, '縣市長', 'elected', 2, 'https://src/3', false, NULL),
 ('${U(4)}', 2026, '縣市議員', 'withdrawn', 1, 'https://src/4', false, NULL),
 ('${U(5)}', 2026, '縣市議員', 'withdrawn', 2, 'https://src/5', false, false);
INSERT INTO policies (id, politician_id, title, status, election_id, category, lineage_id) VALUES
 ('${U(101)}', '${U(1)}', '甲的政見', 'In Progress', 2026, '交通', '${L(1)}'),
 ('${U(102)}', '${U(2)}', '乙的政見', 'In Progress', 2026, '教育', '${L(3)}'),
 ('${U(103)}', '${U(3)}', '丙的政見', 'In Progress', 2026, '產業', '${L(2)}'),
 ('${U(121)}', '${U(6)}', '己的新北市托育補助加碼', 'Proposed', 2026, '社會福利', NULL),
 ('${U(122)}', '${U(6)}', '己的板橋區托育補助加碼', 'Proposed', 2026, '社會福利', NULL),
 ('${U(123)}', '${U(7)}', '庚的捷運延伸計畫案', 'Proposed', 2026, '交通', NULL),
 ('${U(124)}', '${U(7)}', '庚的長照據點擴充方案', 'Proposed', 2026, '交通', NULL);
INSERT INTO policy_elements (policy_id, element, stated, text, deadline_date, source_url, source_locator) VALUES
 ('${U(101)}', 'deadline', true, '十天前到期', CURRENT_DATE - 10, 'https://doc/1', 'p1'),
 ('${U(102)}', 'deadline', true, '十天前到期', CURRENT_DATE - 10, 'https://doc/2', 'p1'),
 ('${U(103)}', 'deadline', true, '十天前到期', CURRENT_DATE - 10, 'https://doc/3', 'p1'),
 ('${U(103)}', 'target', true, '目標', NULL, 'https://doc/3', 'p2'),
 ('${U(103)}', 'funding', false, NULL, NULL, 'https://doc/3', 'p3');
INSERT INTO tracking_logs (policy_id, date) VALUES ('${U(103)}', CURRENT_DATE - 5);
INSERT INTO admin_divisions (code, level, county, town) VALUES
 ('63000', 'county', '臺北市', NULL), ('63000010', 'town', '臺北市', '中正區'), ('10015', 'county', '花蓮縣', NULL);
INSERT INTO regional_stats (admin_code, stat_key, year, value) VALUES
 ('63000', 'population', 2024, 1), ('63000', 'area_km2', 2024, 1), ('63000', 'budget_expenditure', 2024, 1), ('63000', 'aging_rate', 2024, 1);
INSERT INTO politician_careers (politician_id, kind, text, sort_order) VALUES
 ('${U(6)}', 'education', '己的學歷', 1), ('${U(6)}', 'career', '己的經歷', 2), ('${U(7)}', 'career', '庚的經歷', 1);
INSERT INTO sources (url) VALUES ('https://career/src');
INSERT INTO source_refs (target_table, target_id, role, source_id)
  SELECT 'politician_careers', c.id::TEXT, 'primary', 1 FROM politician_careers c WHERE c.text IN ('己的學歷', '庚的經歷');
-- 脈絡
INSERT INTO lineages (id, title, summary, level, region, sub_region, category, created_at) VALUES
 ('${L(1)}', '臺北市脈絡一', 'S1', 'county', '臺北市', NULL, '交通', now() - interval '30 days'),
 ('${L(2)}', '花蓮縣脈絡二', 'S2', 'county', '花蓮縣', NULL, '產業', now() - interval '29 days'),
 ('${L(3)}', '不合格脈絡三', 'S3', 'county', '臺北市', NULL, '教育', now() - interval '28 days'),
 ('${L(4)}', '臺北市脈絡四', 'S4', 'county', '臺北市', NULL, '交通', now() - interval '27 days'),
 ('${L(5)}', '臺北市脈絡五', 'S5', 'county', '臺北市', NULL, '交通', now() - interval '26 days'),
 ('${L(6)}', '臺北市脈絡六', 'S6', 'county', '臺北市', NULL, '交通', now() - interval '25 days'),
 ('${L(7)}', '臺北市脈絡七', 'S7', 'county', '臺北市', NULL, '交通', now() - interval '24 days'),
 ('${L(8)}', '臺北市脈絡八', 'S8', 'county', '臺北市', NULL, '交通', now() - interval '23 days');
INSERT INTO policies (id, politician_id, title, status, election_id, category, lineage_id) VALUES
 ('${U(204)}', '${U(1)}', '甲脈絡四政見甲', 'Proposed', 2026, '環保', '${L(4)}'),
 ('${U(205)}', '${U(1)}', '甲脈絡五政見乙', 'Proposed', 2026, '勞工', '${L(5)}'),
 ('${U(206)}', '${U(1)}', '甲脈絡六政見丙', 'Proposed', 2026, '住宅', '${L(6)}'),
 ('${U(207)}', '${U(1)}', '甲脈絡七政見丁', 'Proposed', 2026, '文化', '${L(7)}'),
 ('${U(208)}', '${U(1)}', '甲脈絡八政見戊', 'Proposed', 2026, '農業', '${L(8)}');
INSERT INTO lineage_statuses (lineage_id, phase, text, as_of, source_url) VALUES
 ('${L(2)}', 'in_progress', '花蓮縣脈絡二的舊現況說明文字', CURRENT_DATE - 200, 'https://st/2'),
 ('${L(5)}', 'completed', '臺北市脈絡五已經完成的現況文字', CURRENT_DATE - 5, 'https://st/5');
INSERT INTO lineage_events (lineage_id, occurred_on) VALUES ('${L(2)}', CURRENT_DATE - 400), ('${L(5)}', CURRENT_DATE - 3);
INSERT INTO lineage_participants (lineage_id, politician_id) VALUES ('${L(2)}', '${U(8)}');
-- 第五批母體
INSERT INTO elections (id, election_date, election_reason) VALUES (4, '2022-12-18', 'rerun'), (2024, '2024-01-13', 'regular');
INSERT INTO regions (id, region, sub_region, village) VALUES
 (11, '臺北市', '大安區', '甲里'), (12, '臺北市', '大安區', '乙里'), (13, '臺北市', '大安區', '丙里'), (14, '臺北市', '大安區', '丁里'),
 (15, '臺北市', '大安區', '戊里'), (16, '臺北市', '大安區', '己里'), (21, '花蓮縣', '花蓮市', NULL), (22, '花蓮縣', NULL, NULL), (23, '臺中市', NULL, NULL);
SELECT setval('regions_id_seq', 100);
INSERT INTO election_task_config (election_id, positions, bulletin_roc_year, enabled, elected_only, alias_election_ids) VALUES
 (2022, ARRAY['縣市長'], 111, true, true, ARRAY[4]),
 (2024, ARRAY['立法委員'], 113, true, false, '{}'),
 (2026, ARRAY['縣市長', '縣市議員', '鄉鎮市長'], 115, true, false, '{}');
INSERT INTO election_bulletins (election_id, election_type, region, sub_region, village, paths)
 SELECT 2026, '村里長', r.region, r.sub_region, r.village, ARRAY['115/' || r.village || '.pdf'] FROM regions r WHERE r.id BETWEEN 11 AND 16;
INSERT INTO election_bulletins (election_id, election_type, region, paths) VALUES (2022, '縣市長', '花蓮縣', ARRAY['111/hl.pdf']);
-- 村里長六人（同一鄉鎮六個里）：一人當選、一人落選、四人結果空白
INSERT INTO politicians (id, name, party, region) SELECT ('00000000-0000-0000-0000-' || lpad(g::TEXT, 12, '0'))::UUID, '里長' || g, '無黨', '臺北市' FROM generate_series(31, 36) g;
INSERT INTO politician_elections (politician_id, election_id, election_type, candidacy_status, region_id, cand_no)
 SELECT ('00000000-0000-0000-0000-' || lpad(g::TEXT, 12, '0'))::UUID, 2026, '村里長',
        CASE g WHEN 33 THEN 'elected' WHEN 31 THEN 'not_elected' ELSE 'filed' END, g - 20, g - 30 FROM generate_series(31, 36) g;
-- 2022 花蓮縣長（只收當選且推得出公報）；沒有任何 2022 政見
INSERT INTO cec_candidates (election_id, election_type, region, name_norm, cand_no, elected) VALUES (2022, '縣市長', '花蓮縣', '丙當選有紀錄', 2, true);
INSERT INTO politician_elections (politician_id, election_id, election_type, candidacy_status, region_id) VALUES ('${U(3)}', 2022, '縣市長', 'elected', 22);
-- 脈絡候選：臺北市「交通」格（甲＋議員壬）、花蓮市「教育」格（鎮長癸、子）、中央「經濟」格（立委丑、寅）
INSERT INTO politicians (id, name, party, region) VALUES ('${U(41)}', '壬議員', '無黨', '臺北市'), ('${U(42)}', '癸鎮長', '無黨', '花蓮縣'),
 ('${U(43)}', '子鎮長', '無黨', '花蓮縣'), ('${U(44)}', '丑立委', '無黨', '臺中市'), ('${U(45)}', '寅立委', '無黨', '臺中市');
INSERT INTO politician_elections (politician_id, election_id, election_type, candidacy_status, region_id) VALUES
 ('${U(41)}', 2026, '縣市議員', 'elected', 1), ('${U(42)}', 2026, '鄉鎮市長', 'elected', 21), ('${U(43)}', 2022, '鄉鎮市長', 'elected', 21),
 ('${U(44)}', 2024, '立法委員', 'elected', 23), ('${U(45)}', 2024, '立法委員', 'elected', 23);
INSERT INTO policies (id, politician_id, title, status, election_id, category) VALUES
 ('${U(301)}', '${U(41)}', '壬的公車路網', 'Proposed', 2026, '交通'),
 ('${U(302)}', '${U(42)}', '癸的學校午餐', 'Proposed', 2026, '教育'),
 ('${U(303)}', '${U(43)}', '子的學校午餐', 'Proposed', 2022, '教育'),
 ('${U(304)}', '${U(44)}', '丑的產業法案', 'Proposed', 2024, '經濟'),
 ('${U(305)}', '${U(45)}', '寅的產業法案', 'Proposed', 2024, '經濟');
`;

async function loadMigrated(mig: string = MIG, before = ""): Promise<PGlite> {
  const db = await freshDb();
  await db.exec(FIXTURE);
  await db.exec("SET check_function_bodies = off");
  await db.exec(B1);
  await db.exec(B2);
  await db.exec(B3);
  await db.exec(B4);
  if (before) await db.exec(before);
  await db.exec(mig);
  return db;
}
const cap = (db: PGlite, v: number) =>
  db.exec(`CREATE OR REPLACE FUNCTION term_policy_village_cap() RETURNS INTEGER LANGUAGE sql IMMUTABLE AS $$ SELECT ${v} $$`);

/** 讀取端（總表在 live 時看到的列）與原臂函式雙向差集 0、筆數相同 */
async function assertMatchesOrig(db: PGlite, step: string) {
  const readers: [string, string][] = [
    [TERM.orig, `SELECT ${COLS} FROM dispatch_gap_rows_term_capped()`],
    [CAND.orig, `SELECT ${COLS} FROM dispatch_gap_rows_all() WHERE arm = '${CAND.arm}'`],
  ];
  for (const [orig, live] of readers) {
    const old = `SELECT ${COLS} FROM ${orig}()`;
    const diff = async (a: string, b: string) => (await db.query<{ k: string }>(`SELECT task_id AS k FROM (${a} EXCEPT ${b}) x ORDER BY 1`)).rows.map((r) => r.k);
    assertEquals(await diff(live, old), [], `${step}：讀取端多出 ${orig} 沒有的列`);
    assertEquals(await diff(old, live), [], `${step}：讀取端少了 ${orig} 有的列`);
    assertEquals(await n(db, `SELECT count(*) AS v FROM (${live}) x`), await n(db, `SELECT count(*) AS v FROM (${old}) x`), `${step}：${orig} 筆數`);
  }
}

const gapsOf = async (db: PGlite, arm: string) =>
  JSON.stringify((await db.query(`SELECT gap_key, scope_key, payload FROM dispatch_gaps WHERE arm = '${arm}' AND closed_at IS NULL ORDER BY gap_key`)).rows);
const fullOf = async (db: PGlite, full: string, arm: string) =>
  JSON.stringify((await db.query(
    `SELECT task_id AS gap_key, dispatch_gap_scope_key('${arm}', task_id) AS scope_key, to_jsonb(t) - 'task_id' - 'arm' - 'opened_by' AS payload FROM ${full}() t ORDER BY task_id`)).rows);
const OTHERS = [
  ...B3_ARMS.map((a) => ({ arm: a.arm, full: a.full })),
  { arm: "raw:candidacy_source_missing", full: "dispatch_gap_full_raw_candidacy_source_missing" },
  { arm: "raw:candidate_status_stale", full: "dispatch_gap_full_raw_candidate_status_stale" },
  { arm: "not_running", full: "contribution_auto_tasks_not_running" },
  { arm: "mayor_policies", full: "contribution_auto_tasks_mayor_policies" },
  { arm: "policy_dup", full: "contribution_auto_tasks_policy_dup" },
  { arm: "lineage_status", full: "dispatch_gap_full_lineage_status" },
  { arm: "lineage_stances", full: "dispatch_gap_full_lineage_stances" },
  { arm: "lineage_events", full: "dispatch_gap_full_lineage_events" },
];
const drain = async (db: PGlite) => {
  for (let i = 0; i < 60 && (await n(db, "SELECT count(*) AS v FROM dispatch_gap_events WHERE processed_at IS NULL AND attempts < 5")) > 0; i++) await db.exec("SELECT dispatch_gap_drain(1000)");
};
/** drain 之後：本批兩支常駐表＝整表版逐列相同、讀取端＝原臂；第二到第四批各臂也仍同步（本批重寫了它們的觸發器函式） */
async function assertSynced(db: PGlite, step: string) {
  await drain(db);
  assertEquals(await n(db, "SELECT count(*) AS v FROM dispatch_gap_events WHERE processed_at IS NULL"), 0, `${step}：事件沒消化完`);
  for (const a of ARMS5) assertEquals(await gapsOf(db, a.arm), await fullOf(db, a.full, a.arm), `${step}：${a.arm} 事件版與整表版不一致`);
  await assertMatchesOrig(db, step);
  for (const { arm, full } of OTHERS) assertEquals(await gapsOf(db, arm), await fullOf(db, full, arm), `${step}：${arm}（前幾批）事件版與整表版不一致`);
}
const open = (db: PGlite, arm: string, scope: string) =>
  n(db, `SELECT count(*) AS v FROM dispatch_gaps WHERE arm = '${arm}' AND scope_key = '${scope}' AND closed_at IS NULL`);
const termOpen = (db: PGlite, k: number) => open(db, TERM.arm, `politician:${U(k)}`);
const block = async (db: PGlite, level: string, county: string | null, sub: string | null, cat: string) => {
  const q = (v: string | null) => (v === null ? "NULL" : `'${v}'`);
  return `block:${await one<string>(db, `SELECT lineage_block_key('${level}', ${q(county)}, ${q(sub)}, '${cat}') AS v`)}`;
};

// ───────────────────────── A8 單位鍵 ─────────────────────────
Deno.test("A8 單位鍵：任內政見缺口＝人物、脈絡候選＝格；其他臂照舊", async () => {
  const db = await freshDb();
  await db.exec(fnText(MIG, "dispatch_gap_scope_key"));
  const sk = (arm: string, t: string) => one<string>(db, `SELECT dispatch_gap_scope_key('${arm}', '${t}') AS v`);
  assertEquals(await sk("term_policies", `auto:term_policy_missing:${U(6)}:2022`), `politician:${U(6)}`);
  assertEquals(await sk("lineage_candidates", "auto:lineage_candidate:0123456789ab:ab12cd34"), "block:0123456789ab");
  assertEquals(await sk("policy_dup", `auto:duplicate_policy:${U(6)}:ab12cd34`), `politician:${U(6)}`);
  assertEquals(await sk("deadline_due", `auto:deadline_due:${U(1)}`), `auto:deadline_due:${U(1)}`);
  await db.close();
});

// ───────────────────────── B 並排比對 ─────────────────────────
async function plainDb(): Promise<PGlite> {
  const db = await freshDb();
  await db.exec(FIXTURE);
  await db.exec("SET check_function_bodies = off");
  await db.exec(fnText(MIG, "dispatch_gap_scope_key"));
  for (const f of [TERM.full, TERM.keyed, "dispatch_gap_lineage_block_filter", "dispatch_gap_lineage_candidate_scope", CAND.keyed]) await db.exec(fnText(MIG, f));
  return db;
}

Deno.test("B0 兩支按鍵版要能被內嵌進呼叫端（drain 帶實際鍵做計畫）：計畫裡不能是 Function Scan", async () => {
  const db = await loadMigrated();
  for (const a of ARMS5) {
    const plan = (await db.query<Record<string, string>>(`EXPLAIN SELECT * FROM ${a.keyed}(ARRAY['x']::TEXT[])`)).rows.map((r) => r["QUERY PLAN"]).join("\n");
    assert(!plan.includes(`Function Scan on ${a.keyed}`), `${a.keyed} 沒有被內嵌：\n${plan.slice(0, 400)}`);
  }
  await db.close();
});

Deno.test("B1 母體固定：村里長、2022 補抄、脈絡候選三種層級都有輸出", async () => {
  const db = await plainDb();
  const rows = (await db.query<{ e: string; t: string }>(`SELECT target->>'election_id' AS e, target->>'election_type' AS t FROM ${TERM.full}()`)).rows;
  assertEquals(rows.filter((r) => r.t === "村里長").length, 6);
  assert(rows.some((r) => r.e === "2022"), "2022 花蓮縣長補抄");
  const levels = (await db.query<{ l: string }>(`SELECT DISTINCT target->>'level' AS l FROM ${CAND.orig}() ORDER BY 1`)).rows.map((r) => r.l);
  assertEquals(levels, ["county", "national", "township"]);
  await db.close();
});

Deno.test("B2 按鍵版：任意鍵子集＝整表版同樣過濾；不認得的鍵與空陣列回 0 列", async () => {
  const db = await plainDb();
  for (const a of ARMS5) {
    const scopes = (await db.query<{ s: string }>(`SELECT DISTINCT dispatch_gap_scope_key('${a.arm}', task_id) AS s FROM ${a.full}() ORDER BY 1`)).rows.map((r) => r.s);
    assert(scopes.length >= 3, `${a.arm} 母體要有多個單位`);
    const sets = [scopes, scopes.slice(1), scopes.slice(0, 2), ...scopes.map((s) => [s])];
    for (const ks of sets) {
      const arr = `ARRAY[${ks.map((k) => `'${k}'`).join(",")}]::TEXT[]`;
      const keyedQ = `SELECT * FROM ${a.keyed}(${arr})`;
      const fullQ = `SELECT * FROM ${a.full}() f WHERE dispatch_gap_scope_key('${a.arm}', f.task_id) = ANY (${arr})`;
      assertEquals(await n(db, `SELECT count(*) AS v FROM (${keyedQ} EXCEPT ${fullQ}) x`), 0, `${a.keyed} 多出列 ${arr}`);
      assertEquals(await n(db, `SELECT count(*) AS v FROM (${fullQ} EXCEPT ${keyedQ}) x`), 0, `${a.keyed} 缺列 ${arr}`);
    }
    assertEquals(await n(db, `SELECT count(*) AS v FROM ${a.keyed}(ARRAY['x']::TEXT[])`), 0);
    assertEquals(await n(db, `SELECT count(*) AS v FROM ${a.keyed}(ARRAY[]::TEXT[])`), 0);
  }
  await db.close();
});

// ───────────────────────── C 村里長限量 ─────────────────────────
Deno.test("C1 限量 0、1、2、3、300：常駐表存全部，讀取時套限量＝原臂輸出；改限量不用事件", async () => {
  const db = await loadMigrated();
  await assertSynced(db, "遷移後");
  const total = await n(db, `SELECT count(*) AS v FROM dispatch_gaps WHERE arm = '${TERM.arm}' AND closed_at IS NULL AND payload->'target'->>'election_type' = '村里長'`);
  assertEquals(total, 6);
  for (const v of [0, 1, 2, 3, 300]) {
    await cap(db, v);
    await assertMatchesOrig(db, `限量 ${v}`);
    assertEquals(await n(db, "SELECT count(*) AS v FROM dispatch_gap_rows_term_capped() WHERE target->>'election_type' = '村里長'"), Math.min(v, 6));
  }
  assertEquals(await n(db, "SELECT count(*) AS v FROM dispatch_gap_rows_term_capped() WHERE target ? '_cap_elected'"), 0, "排名用的鍵不外流");
  assert((await n(db, "SELECT count(*) AS v FROM dispatch_gap_rows_term_capped() WHERE target->>'election_type' <> '村里長'")) >= 1, "非村里長不限量");
  await db.close();
});

Deno.test("C2 限量：已在派工列的先留，空位依原臂的順序補；超過限量的派工列全留；每種組合與原臂相同", async () => {
  const db = await loadMigrated();
  await cap(db, 2);
  const keys = (await db.query<{ k: string }>(`SELECT gap_key AS k FROM dispatch_gaps WHERE arm = '${TERM.arm}' AND closed_at IS NULL AND payload->'target'->>'election_type' = '村里長' ORDER BY 1`)).rows.map((r) => r.k);
  await assertMatchesOrig(db, "沒有派工列");
  for (const [i, k] of [...keys].reverse().entries()) {
    await db.exec(`INSERT INTO task_dispatches (task_id) VALUES ('${k}')`);
    await assertMatchesOrig(db, `已派 ${i + 1} 件、限量 2`);
  }
  await db.exec("DELETE FROM task_dispatches");
  await assertMatchesOrig(db, "清掉派工列");
  await db.close();
});

Deno.test("C3 tail 新分支：live 時讀限量函式的列、非 live 時不出列（SQL 片段原文執行）", async () => {
  const db = await loadMigrated();
  const tail = fnText(MIG, "contribution_auto_tasks_arms_tail");
  const a = tail.indexOf("  UNION ALL SELECT g.arm, g.task_id, g.task_type, g.target, g.what_we_need, g.hint_sources, g.reward, g.region\n    FROM dispatch_gap_rows_term_capped() g");
  const b = tail.indexOf("  -- <<< 村里長限量");
  assert(a > 0 && b > a);
  await db.exec(`CREATE FUNCTION contribution_arm_selected(p_arms TEXT[], p_arm TEXT) RETURNS BOOLEAN LANGUAGE sql IMMUTABLE AS $$ SELECT p_arms IS NULL OR p_arm = ANY (p_arms) $$`);
  await cap(db, 2);
  const q = (arms: string) => `WITH live_arms AS MATERIALIZED (SELECT x.arm FROM dispatch_gap_arms x WHERE x.mode = 'live')
    SELECT count(*) AS v FROM (SELECT NULL::TEXT AS arm, NULL::TEXT AS task_id, NULL::TEXT AS task_type, NULL::JSONB AS target, NULL::TEXT AS what_we_need, NULL::TEXT[] AS hint_sources, NULL::INTEGER AS reward, NULL::TEXT AS region WHERE false
    ${tail.slice(a, b).replaceAll("p_arms", arms)}) z`;
  const expect = await n(db, `SELECT count(*) AS v FROM ${TERM.orig}()`);
  assertEquals(await n(db, q("NULL::TEXT[]")), expect);
  assertEquals(await n(db, q("ARRAY['legacy']::TEXT[]")), 0);
  await db.exec(`UPDATE dispatch_gap_arms SET mode = 'shadow' WHERE arm = '${TERM.arm}'`);
  assertEquals(await n(db, q("NULL::TEXT[]")), 0);
  await db.close();
});

// ───────────────────────── D 遷移 ─────────────────────────
Deno.test("D1 遷移：兩支切 live、前幾批仍 live、新舊逐列相同；觸發器共 47 支（前四批 41、本批新增 6）", async () => {
  const db = await loadMigrated();
  for (const a of [...ARMS5.map((x) => x.arm), ...OTHERS.map((x) => x.arm)]) {
    assertEquals(await one(db, `SELECT mode AS v FROM dispatch_gap_arms WHERE arm = '${a}'`), "live", a);
  }
  await assertSynced(db, "遷移後");
  assertEquals(await n(db, "SELECT count(DISTINCT tgname) AS v FROM pg_trigger WHERE tgname LIKE 'trg_dispatch_gap_cb_%'"), 47);
  await db.close();
});

Deno.test("D2 新舊結果有任何一列不同，上線腳本整支失敗：限量排序寫反、脈絡候選常駐表被改一列", async () => {
  const wrongOrder = MIG.replace("ORDER BY (v.t ->> '_cap_elected')::BOOLEAN DESC,", "ORDER BY (v.t ->> '_cap_elected')::BOOLEAN ASC,");
  assert(wrongOrder !== MIG);
  const smallCap = "CREATE OR REPLACE FUNCTION term_policy_village_cap() RETURNS INTEGER LANGUAGE sql IMMUTABLE AS $$ SELECT 1 $$";
  await assertRejects(() => loadMigrated(wrongOrder, smallCap), Error, "第五批：term_policies");
  const tampered = MIG.replace("-- 10. 自我檢查", "-- 10. 自我檢查\nUPDATE dispatch_gaps SET payload = jsonb_set(payload, '{reward}', '9') WHERE arm = 'lineage_candidates';\n-- ");
  assert(tampered !== MIG);
  await assertRejects(() => loadMigrated(tampered), Error, "第五批：lineage_candidates");
  await (await loadMigrated(MIG, smallCap)).close();
});

// ───────────────────────── E 事件逐步 ─────────────────────────
Deno.test("E1 任內政見缺口：政見、參選紀錄（含號次）、人物、屆別設定、公報、縣市名、投票日；每步 drain 後與整批重跑一致", async () => {
  const db = await loadMigrated();
  await cap(db, 3);
  const step = (s: string) => assertSynced(db, s);
  const exec = async (sql: string, s: string) => { await db.exec(sql); await step(s); };
  assertEquals(await termOpen(db, 31), 1);
  await exec(`INSERT INTO policies (id, politician_id, title, status, election_id, category) VALUES ('${U(401)}', '${U(31)}', '里長的政見', 'Proposed', 2026, '交通')`, "里長有政見了");
  assertEquals(await termOpen(db, 31), 0);
  await exec(`UPDATE policies SET removed_at = now() WHERE id = '${U(401)}'`, "移除");
  assertEquals(await termOpen(db, 31), 1);
  await exec(`UPDATE policies SET removed_at = NULL, politician_id = '${U(32)}' WHERE id = '${U(401)}'`, "政見換人");
  assertEquals([await termOpen(db, 31), await termOpen(db, 32)], [1, 0]);
  await exec(`DELETE FROM policies WHERE id = '${U(401)}'`, "刪政見");
  // 別名屆別：2022 缺口因重行選舉（4）的政見而收
  assertEquals(await termOpen(db, 3), 1);
  await exec(`INSERT INTO policies (id, politician_id, title, status, election_id, category) VALUES ('${U(402)}', '${U(3)}', '重行選舉政見', 'Proposed', 4, '交通')`, "別名屆別有政見");
  await exec(`UPDATE policies SET election_id = 2024 WHERE id = '${U(402)}'`, "政見改屆別");
  await exec(`DELETE FROM policies WHERE id = '${U(402)}'`, "刪掉");
  // 參選紀錄
  await exec(`UPDATE politician_elections SET cand_no = 99 WHERE politician_id = '${U(32)}'`, "只改號次");
  assert((await gapsOf(db, TERM.arm)).includes('"cand_no":99'));
  await exec(`UPDATE politician_elections SET candidacy_status = 'elected' WHERE politician_id = '${U(35)}'`, "開票當選");
  await exec(`UPDATE politician_elections SET candidacy_status = 'withdrawn' WHERE politician_id = '${U(36)}'`, "退選");
  assertEquals(await termOpen(db, 36), 0);
  await exec(`UPDATE politician_elections SET candidacy_status = 'filed', region_id = 11 WHERE politician_id = '${U(36)}'`, "回登記並換里");
  await exec(`UPDATE politician_elections SET election_type = '鄉鎮市民代表' WHERE politician_id = '${U(36)}'`, "改職位（沒有公報）");
  await exec(`DELETE FROM politician_elections WHERE politician_id = '${U(34)}'`, "刪參選紀錄");
  assertEquals(await termOpen(db, 34), 0);
  await exec(`INSERT INTO politician_elections (politician_id, election_id, election_type, candidacy_status, region_id, cand_no) VALUES ('${U(34)}', 2026, '村里長', 'filed', 14, 4)`, "加回");
  // 人物
  await exec(`UPDATE politicians SET name = '里長改名', party = '甲黨' WHERE id = '${U(32)}'`, "改名與政黨");
  assert((await gapsOf(db, TERM.arm)).includes("里長改名"));
  await exec(`UPDATE politicians SET region = '花蓮縣' WHERE id = '${U(32)}'`, "人物縣市");
  await exec(`UPDATE politicians SET sub_region = '不存在的區' WHERE id = '${U(3)}'`, "人物鄉鎮（2022 名冊比對用）");
  assertEquals(await termOpen(db, 3), 1, "縣市長不看鄉鎮");
  await exec(`UPDATE politicians SET sub_region = NULL, village = '某里' WHERE id = '${U(3)}'`, "人物村里");
  await exec(`UPDATE politicians SET merged_into = '${U(1)}' WHERE id = '${U(32)}'`, "併入別人");
  assertEquals(await termOpen(db, 32), 0);
  await exec(`UPDATE politicians SET merged_into = NULL WHERE id = '${U(32)}'`, "取消併入");
  // 設定、公報、選舉、縣市名
  await exec("UPDATE election_task_config SET enabled = false WHERE election_id = 2022", "2022 關掉");
  assertEquals(await termOpen(db, 3), 0);
  await exec("UPDATE election_task_config SET enabled = true, scope_note = '新的範圍說明' WHERE election_id = 2022", "2022 打開並改說明");
  await exec("UPDATE election_task_config SET alias_election_ids = '{}', positions = ARRAY['縣市議員'] WHERE election_id = 2022", "改職位清單");
  await exec("UPDATE election_task_config SET alias_election_ids = ARRAY[4], positions = ARRAY['縣市長'] WHERE election_id = 2022", "改回");
  await exec("DELETE FROM election_bulletins WHERE village = '甲里'", "刪一份公報");
  await exec("INSERT INTO election_bulletins (election_id, election_type, region, sub_region, village, paths) VALUES (2026, '村里長', '臺北市', '大安區', '甲里', ARRAY['115/new.pdf'])", "新公報");
  await exec("UPDATE election_bulletins SET paths = ARRAY['115/new2.pdf'] WHERE village = '甲里'", "公報網址換了");
  await exec("UPDATE elections SET election_date = CURRENT_DATE + 5 WHERE id = 2026", "投票日改到未來（零政見的當屆參選人不歸這支）");
  assertEquals(await termOpen(db, 31), 0);
  await exec("UPDATE elections SET election_date = CURRENT_DATE - 2 WHERE id = 2026", "投票日改回");
  await exec("UPDATE regions SET region = '台北市' WHERE id BETWEEN 11 AND 16", "縣市名改了（公報鍵對不上）");
  await exec("UPDATE regions SET region = '臺北市' WHERE id BETWEEN 11 AND 16", "改回");
  await db.close();
});

Deno.test("E2 脈絡候選：政見、參選紀錄、人物、脈絡、清查結論、等票交件、選舉、縣市名；每步 drain 後與整批重跑一致", async () => {
  const db = await loadMigrated();
  const step = (s: string) => assertSynced(db, s);
  const exec = async (sql: string, s: string) => { await db.exec(sql); await step(s); };
  // 格的縣市一律是「台」寫法（範圍函式把「臺」換掉），脈絡的 region 也是同一套寫法才對得上
  const county = await block(db, "county", "台北市", null, "交通");
  const town = await block(db, "township", "花蓮縣", "花蓮市", "教育");
  const nat = await block(db, "national", null, null, "經濟");
  const isOpen = (k: string) => open(db, CAND.arm, k);
  assertEquals([await isOpen(county), await isOpen(town), await isOpen(nat)], [1, 1, 1]);
  const gap = async (k: string) => (await db.query<{ k: string }>(`SELECT gap_key AS k FROM dispatch_gaps WHERE arm = '${CAND.arm}' AND scope_key = '${k}' AND closed_at IS NULL`)).rows[0]?.k;
  // 政見內容換號
  const k0 = await gap(county);
  await exec(`UPDATE policies SET description = '補充說明' WHERE id = '${U(301)}'`, "改說明");
  assert((await gap(county)) !== k0, "指紋變了要換號");
  await exec(`UPDATE policies SET title = '壬的公車路網二', status = 'In Progress' WHERE id = '${U(301)}'`, "改標題與狀態");
  await exec(`UPDATE policies SET category = '教育' WHERE id = '${U(301)}'`, "改類別（舊格收、新格看條件）");
  await exec(`UPDATE policies SET category = '交通' WHERE id = '${U(301)}'`, "改回");
  await exec(`UPDATE policies SET removed_at = now() WHERE id = '${U(303)}'`, "移除鎮長政見");
  assertEquals(await isOpen(town), 0);
  await exec(`UPDATE policies SET removed_at = NULL WHERE id = '${U(303)}'`, "取消移除");
  await exec(`UPDATE policies SET election_id = 2026 WHERE id = '${U(303)}'`, "改屆別（那一屆沒當選）");
  await exec(`UPDATE policies SET election_id = 2022 WHERE id = '${U(303)}'`, "改回");
  await exec(`UPDATE policies SET politician_id = '${U(2)}' WHERE id = '${U(305)}'`, "換成落選的人");
  assertEquals(await isOpen(nat), 0);
  await exec(`UPDATE policies SET politician_id = '${U(45)}' WHERE id = '${U(305)}'`, "換回");
  await exec(`INSERT INTO policies (id, politician_id, title, status, election_id, category) VALUES ('${U(311)}', '${U(44)}', '丑的第二案', 'Proposed', 2024, '經濟')`, "新增政見");
  await exec(`DELETE FROM policies WHERE id = '${U(311)}'`, "刪政見");
  // 脈絡：掛上、改名、刪除（existing_lineages）
  await exec(`UPDATE lineages SET region = '台北市' WHERE id = '${L(1)}'`, "脈絡的縣市改成同一套寫法");
  await exec(`UPDATE lineages SET title = '交通脈絡改名' WHERE id = '${L(1)}'`, "同地脈絡改名");
  assert((await gapsOf(db, CAND.arm)).includes("交通脈絡改名"));
  await exec(`UPDATE policies SET lineage_id = '${L(1)}' WHERE id = '${U(301)}'`, "掛脈絡");
  assertEquals(await isOpen(county), 0, "整格的政見都歸入脈絡就收");
  await exec(`UPDATE policies SET lineage_id = NULL WHERE id = '${U(301)}'`, "拿掉脈絡");
  assertEquals(await isOpen(county), 1);
  await exec(`INSERT INTO lineages (id, title, summary, level, region, sub_region, category) VALUES ('${L(20)}', '花蓮市的脈絡', 'S', 'township', '花蓮縣', '花蓮市', '教育')`, "鄉鎮新脈絡");
  assert((await gapsOf(db, CAND.arm)).includes("花蓮市的脈絡"));
  await exec(`UPDATE lineages SET level = 'national', region = NULL, sub_region = NULL WHERE id = '${L(20)}'`, "脈絡搬到中央");
  await exec(`DELETE FROM lineages WHERE id = '${L(20)}'`, "刪脈絡");
  // 清查結論
  const parts = (await gap(town))!.split(":");
  await exec(`INSERT INTO lineage_candidate_reviews (review_key, fingerprint) VALUES ('${town}', 'deadbeef')`, "舊指紋結論（不算）");
  assertEquals(await isOpen(town), 1);
  await exec(`UPDATE lineage_candidate_reviews SET fingerprint = '${parts[3]}' WHERE review_key = '${town}'`, "指紋對上");
  assertEquals(await isOpen(town), 0);
  await exec(`DELETE FROM lineage_candidate_reviews WHERE review_key = '${town}'`, "刪結論");
  assertEquals(await isOpen(town), 1);
  // 等票交件
  const tid = (await gap(town))!;
  await exec(`INSERT INTO contributions (id, contribution_type, status, payload, task_id) VALUES ('${U(950)}', 'lineage', 'pending', '{}', '${tid}')`, "新增等票交件");
  assertEquals(await isOpen(town), 0);
  await exec(`UPDATE contributions SET status = 'rejected' WHERE id = '${U(950)}'`, "被退");
  assertEquals(await isOpen(town), 1);
  await exec(`UPDATE contributions SET status = 'apply_failed' WHERE id = '${U(950)}'`, "套用失敗重試");
  await exec(`DELETE FROM contributions WHERE id = '${U(950)}'`, "刪交件");
  // 參選紀錄與人物
  await exec(`UPDATE politician_elections SET candidacy_status = 'not_elected' WHERE politician_id = '${U(43)}'`, "鎮長改落選");
  assertEquals(await isOpen(town), 0);
  await exec(`UPDATE politician_elections SET candidacy_status = 'elected' WHERE politician_id = '${U(43)}'`, "改回當選");
  await exec(`UPDATE politician_elections SET region_id = 22 WHERE politician_id = '${U(43)}'`, "鄉鎮清空");
  await exec(`UPDATE politician_elections SET region_id = 21 WHERE politician_id = '${U(43)}'`, "改回");
  await exec(`UPDATE politician_elections SET election_type = '縣市議員' WHERE politician_id = '${U(43)}'`, "職位換層級");
  await exec(`UPDATE politician_elections SET election_type = '鄉鎮市長' WHERE politician_id = '${U(43)}'`, "改回");
  await exec(`DELETE FROM politician_elections WHERE politician_id = '${U(45)}'`, "刪立委當選紀錄");
  assertEquals(await isOpen(nat), 0);
  await exec(`INSERT INTO politician_elections (politician_id, election_id, election_type, candidacy_status, region_id) VALUES ('${U(45)}', 2024, '立法委員', 'elected', 23)`, "加回");
  await exec(`UPDATE politicians SET name = '子鎮長改名' WHERE id = '${U(43)}'`, "改名");
  assert((await gapsOf(db, CAND.arm)).includes("子鎮長改名"));
  await exec(`UPDATE politicians SET merged_into = '${U(42)}' WHERE id = '${U(43)}'`, "併入別人");
  await exec(`UPDATE politicians SET merged_into = NULL WHERE id = '${U(43)}'`, "取消併入");
  // 選舉與縣市名
  await exec("UPDATE elections SET election_date = CURRENT_DATE + 5 WHERE id = 2026", "2026 改回未投票");
  assertEquals(await isOpen(town), 0);
  await exec("UPDATE elections SET election_date = CURRENT_DATE - 2 WHERE id = 2026", "改回");
  await exec("UPDATE regions SET region = '花蓮縣(舊)' WHERE id = 21", "縣市名改");
  await exec("UPDATE regions SET region = '花蓮縣' WHERE id = 21", "改回");
  await db.close();
});

Deno.test("E3 一次改 500 筆政見：新增、改標題、搬人、移除；事件版與整批重跑一致", async () => {
  const db = await loadMigrated();
  await drain(db);
  await db.exec(`INSERT INTO policies (id, politician_id, title, status, election_id, category)
    SELECT ('22222222-0000-0000-0000-' || lpad(g::TEXT, 12, '0'))::UUID, CASE WHEN g % 2 = 0 THEN '${U(41)}'::UUID ELSE '${U(1)}'::UUID END,
           '批量政見' || g, 'Proposed', 2026, '批量' || (g % 7) FROM generate_series(1, 500) g`);
  await assertSynced(db, "一次新增 500 筆");
  await db.exec("UPDATE policies SET title = title || '修', description = 'x' WHERE title LIKE '批量政見%'");
  await assertSynced(db, "一次改 500 筆");
  await db.exec(`UPDATE policies SET politician_id = '${U(31)}' WHERE title LIKE '批量政見%' AND category = '批量1'`);
  await assertSynced(db, "一部分搬給里長");
  await db.exec("UPDATE policies SET removed_at = now() WHERE title LIKE '批量政見%'");
  await assertSynced(db, "全部移除");
  await db.close();
});

// ───────────────────────── F 日期翻轉 ─────────────────────────
Deno.test("F1 日期翻轉：投票日前後兩支各補一筆整臂；離得很遠不補", async () => {
  const db = await loadMigrated();
  await drain(db);
  const flip = async () => {
    await db.exec("DELETE FROM dispatch_gap_events");
    await db.exec("SELECT dispatch_gap_date_flip_roster()");
    return (await db.query<{ a: string; s: string }>(`SELECT arm AS a, scope_key AS s FROM dispatch_gap_events WHERE arm IN ('term_policies', 'lineage_candidates') ORDER BY 1`)).rows;
  };
  await db.exec("UPDATE elections SET election_date = '2035-01-01'");
  assertEquals(await flip(), []);
  await db.exec("UPDATE elections SET election_date = CURRENT_DATE - 1 WHERE id = 2026");
  assertEquals(await flip(), [{ a: "lineage_candidates", s: "*" }, { a: "term_policies", s: "*" }]);
  await db.close();
});

Deno.test("F2 投票日當天過去：沒有資料變更，日期翻轉補事件之後常駐表追上", async () => {
  const db = await loadMigrated();
  await db.exec("UPDATE elections SET election_date = CURRENT_DATE WHERE id = 2026");
  await assertSynced(db, "投票日當天");
  await db.exec("UPDATE fake_today SET d = d + 1");
  assert((await gapsOf(db, TERM.arm)) !== (await fullOf(db, TERM.full, TERM.arm)), "沒有事件之前落後");
  await db.exec("SELECT dispatch_gap_date_flip_roster()");
  await assertSynced(db, "日期翻轉之後");
  await db.close();
});

// ───────────────────────── G 還原驗證 ─────────────────────────
Deno.test("G1 還原驗證：拿掉本批新增或重建的觸發器，對應臂的常駐表會落後於整表版", async () => {
  const cases: { drop: string; on: string; arm: typeof TERM; act: string }[] = [
    { drop: "election_task_config", on: "election_task_config", arm: TERM, act: "UPDATE election_task_config SET enabled = false WHERE election_id = 2022" },
    { drop: "election_bulletins", on: "election_bulletins", arm: TERM, act: "DELETE FROM election_bulletins WHERE village = '甲里'" },
    { drop: "politician_elections", on: "politician_elections", arm: TERM, act: `UPDATE politician_elections SET cand_no = 77 WHERE politician_id = '${U(32)}'` },
    { drop: "politicians", on: "politicians", arm: TERM, act: `UPDATE politicians SET name = '改名了' WHERE id = '${U(32)}'` },
    { drop: "policies", on: "policies", arm: TERM, act: `INSERT INTO policies (politician_id, title, status, election_id, category) VALUES ('${U(31)}', 'x', 'Proposed', 2026, '交通')` },
    { drop: "lineage_candidate_reviews", on: "lineage_candidate_reviews", arm: CAND, act: `INSERT INTO lineage_candidate_reviews (review_key, fingerprint) SELECT 'block:' || (target->>'block_key'), target->>'fingerprint' FROM ${CAND.orig}() LIMIT 1` },
    { drop: "contributions_b5_ins", on: "contributions", arm: CAND, act: `INSERT INTO contributions (contribution_type, status, payload, task_id) SELECT 'lineage', 'pending', '{}', task_id FROM ${CAND.orig}() LIMIT 1` },
    { drop: "lineages", on: "lineages", arm: CAND, act: `INSERT INTO lineages (title, summary, level, region, category) VALUES ('台北市新脈絡', 'S', 'county', '台北市', '交通')` },
    { drop: "policies", on: "policies", arm: CAND, act: `UPDATE policies SET removed_at = now() WHERE id = '${U(305)}'` },
  ];
  for (const c of cases) {
    const db = await loadMigrated();
    await drain(db);
    await db.exec(`DROP TRIGGER trg_dispatch_gap_cb_${c.drop} ON ${c.on}`);
    await db.exec(c.act);
    await drain(db);
    assert((await gapsOf(db, c.arm.arm)) !== (await fullOf(db, c.arm.full, c.arm.arm)), `${c.drop} 拿掉後 ${c.arm.arm} 應落後`);
    await db.close();
  }
});
