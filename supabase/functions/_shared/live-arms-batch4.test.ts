/**
 * 整批臂切 live 第四批（migration 20261201010000_live_arms_batch4.sql）守門。
 * policy_dup（重複政見，鍵＝人物）／lineage_status／lineage_stances／lineage_events（脈絡三支，鍵＝脈絡）。
 *
 * 「同庫並排比對」：重複政見的整表版就是臂函式本身；脈絡三支的整表版是「不分上限」的複本（原臂函式拿掉 ranked 區塊），
 * 原臂函式（有上限）留著給 shadow／off 與雙向差集檢查用。按鍵版與整表版對同一份資料逐列比。
 *   A 文字層：按鍵版拿掉 [KEY] 行後與整表版一字不差；整表版＝原臂拿掉上限區塊；原臂函式沒被後面的遷移蓋掉；
 *     tail 只多兩處；觸發器函式與日期翻轉保留前一版每一行；檔頭有回滾與每日呼叫量；觸發器在自我檢查之後
 *   B 並排比對：按鍵版取任意鍵子集＝整表版同樣過濾
 *   C 上限（本批最大風險）：常駐表存不分上限的全部到期脈絡，讀的當下套上限＝原臂函式（有上限）輸出，逐一相同；上限值、已在派工列、建立時間各種組合
 *   D 遷移：對帳後切 live、開著的列數＝即時筆數；觸發器全掛上
 *   E 事件：逐步改資料，每步 drain 之後常駐表＝整表版逐列相同（事件版與整批重跑一致）；一次改 500 筆政見
 *   F 日期翻轉：投票日、起跑日、查無紀錄冷卻到期、每日整臂（現況與事件）；隔一天現況變過期要被補上
 *   G 還原驗證：拿掉本批的觸發器，對應臂的常駐表會落後於整表版
 */
import { assert, assertEquals } from "jsr:@std/assert@1";
import { PGlite } from "npm:@electric-sql/pglite@0.2.17";
import { pg_trgm } from "npm:@electric-sql/pglite@0.2.17/contrib/pg_trgm";
import { fnText } from "./arms-pglite.ts";

const MIGRATIONS = new URL("../../migrations/", import.meta.url);
const read = async (name: string) => (await Deno.readTextFile(new URL(name, MIGRATIONS))).replace(/\r\n/g, "\n");
const noComments = (s: string) => s.split("\n").filter((l) => !l.trim().startsWith("--")).join("\n");

const MIG_NAME = "20261201010000_live_arms_batch4.sql";
const B1 = await read("20261130105000_live_arms_batch1_candidate_basics.sql");
const B2 = await read("20261130190000_live_arms_batch2.sql");
const B3_NAME = "20261130215500_live_arms_batch3.sql";
const B3 = await read(B3_NAME);
const MIG = await read(MIG_NAME);
const PR1 = await read("20261126170000_dispatch_gaps_phase0.sql");
const PR2 = await read("20261126180000_dispatch_gaps_phase0b.sql");
const SAMPLE = await read("20261127044115_dispatch_gap_compare_diff_sample.sql");
const SET_MODE = fnText(await read("20261128070000_roster_helper_live.sql"), "dispatch_gap_set_mode");
const TAIL_PREV = fnText(await read("20261128070000_roster_helper_live.sql"), "contribution_auto_tasks_arms_tail");
const SCOPE_PREV = fnText(await read("20261127093000_dispatch_gaps_phase2b.sql"), "dispatch_gap_scope_key");
const DUP = await read("20261130016000_policy_dup_title_similarity.sql");
const LIN = await read("20261120170000_lineage_arms_start_date.sql");
const PREV = await read("20261105200000_lineage_status.sql");
const ONE = await read("20261120120000_lineage_stances_events.sql");

// ───────────────────────── 四支臂 ─────────────────────────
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
const LINEAGE = ARMS.filter((a) => a.arm.startsWith("lineage_"));
const B3_ARMS = [
  { arm: "deadline_due", full: "contribution_auto_tasks_deadline_due" },
  { arm: "policy_elements", full: "contribution_auto_tasks_policy_elements" },
  { arm: "regional_stats_missing", full: "contribution_auto_tasks_regional_stats_missing" },
  { arm: "withdrawn_filing", full: "contribution_auto_tasks_withdrawn_filing" },
  { arm: "career_sources", full: "contribution_auto_tasks_career_sources" },
];
const B1_ARMS = ["policy_missing", "profile_gap", "policy_validity", "policy_election_missing"].map((a) => `raw:${a}`);
const B2_ARMS = ["raw:candidacy_source_missing", "raw:candidate_status_stale", "not_running", "mayor_policies"];
const ARM_NAMES = [...B1_ARMS, ...B2_ARMS, ...B3_ARMS.map((a) => a.arm), ...ARMS.map((a) => a.arm)];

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
const ORIG_FNS = new Map<string, string>();
for (const a of ARMS) ORIG_FNS.set(a.arm, (await latestBefore(a.orig, MIG_NAME)).text);
const B3_ARM_FNS = new Map<string, string>();
for (const a of B3_ARMS) B3_ARM_FNS.set(a.arm, (await latestBefore(a.full, MIG_NAME)).text);
const NR_FN = await latestBefore("contribution_auto_tasks_not_running", MIG_NAME);
const MP_FN = await latestBefore("contribution_auto_tasks_mayor_policies", MIG_NAME);

// ───────────────────────── A 文字層 ─────────────────────────
Deno.test("A1 按鍵版拿掉 [KEY] 行、換回函式名＝整表版逐字相同；鍵過濾行數：重複政見 1、現況 1、立場 3、事件 1", () => {
  for (const a of ARMS) {
    const keyed = fnText(MIG, a.keyed);
    assertEquals(keyed.split("-- [KEY]").length - 1, a.keys, `${a.arm} 按鍵版鍵過濾行數`);
    const stripped = keyed.split("\n").filter((l) => !l.includes("-- [KEY]")).join("\n")
      .replace(`${a.keyed}(p_keys TEXT[])`, `${a.full}()`);
    const fullText = a.arm === "policy_dup" ? ORIG_FNS.get(a.arm)! : fnText(MIG, a.full);
    assertEquals(stripped, fullText, `${a.arm} 按鍵版與整表版本體不同`);
  }
});

Deno.test("A2 脈絡三支整表版＝原臂函式拿掉『同時開著的上限』ranked 區塊與最後的上限條件（其餘一字不改）", () => {
  const strip = (orig: string, finalFrom: string, finalTo: string): string => {
    let t = orig;
    if (t.includes("-- >>> 同時開著的上限（二期）")) {
      t = t.replace(/\n {2}\),\n {2}-- >>> 同時開著的上限（二期）[^\n]*\n {2}ranked AS \(.*?\n {2}\)\n {2}-- <<< 同時開著的上限\n/s, "\n  )\n");
    } else {
      t = t.replace(/\n {2}\),\n {2}ranked AS \(.*?\n {2}\)\n {2}SELECT/s, "\n  )\n  SELECT");
    }
    assert(t.includes(finalFrom));
    return t.replace(finalFrom, () => finalTo);
  };
  const cases: [string, string, string, string][] = [
    ["lineage_status", "    FROM ranked d\n   WHERE d.cap IS NULL OR d.rn <= d.cap\n$$;", "    FROM due d\n$$;", "contribution_auto_tasks_lineage_status()"],
    ["lineage_stances", "    FROM ranked x\n   WHERE x.cap IS NULL OR x.rn <= x.cap\n$$;", "    FROM due x\n$$;", "contribution_auto_tasks_lineage_stances()"],
    ["lineage_events", "    FROM ranked x\n   WHERE x.cap IS NULL OR x.rn <= x.cap\n$$;", "    FROM fp x\n$$;", "contribution_auto_tasks_lineage_events()"],
  ];
  for (const [arm, from, to, origName] of cases) {
    const a = ARMS.find((x) => x.arm === arm)!;
    const expect = strip(ORIG_FNS.get(arm)!, from, to).replace(origName, `${a.full}()`);
    assertEquals(fnText(MIG, a.full), expect, `${arm} 整表版與「原臂拿掉上限」不同`);
    assert(!/ranked AS|\.cap IS NULL OR/.test(fnText(MIG, a.full)), `${arm} 整表版不能有上限排名`);
  }
});

Deno.test("A3 本支之後的遷移不能改這四支原臂函式與整表版（改了要連按鍵版一起改）；原臂函式在本支之前最後一版就是起點", async () => {
  const names: string[] = [];
  for await (const e of Deno.readDir(MIGRATIONS)) if (e.isFile && e.name.endsWith(".sql")) names.push(e.name);
  for (const n of names.sort().filter((x) => x > MIG_NAME)) {
    const s = await read(n);
    for (const a of ARMS) {
      assert(!s.includes(`CREATE OR REPLACE FUNCTION ${a.orig}(`), `${n} 改了 ${a.orig}，要連 ${a.keyed} 與整表版一起改`);
      assert(!s.includes(`CREATE OR REPLACE FUNCTION ${a.full}(`), `${n} 改了 ${a.full}`);
    }
  }
  assert(!noComments(MIG).includes("CREATE OR REPLACE FUNCTION contribution_auto_tasks_lineage_"), "本支不重寫原臂函式");
  assert(!noComments(MIG).includes("CREATE OR REPLACE FUNCTION contribution_auto_tasks_policy_dup("), "本支不重寫原臂函式");
});

Deno.test("A4 檔頭：lock_timeout 10s、不新增排程、寫明回滾與每日呼叫量；登記四列、觸發器名稱齊全、觸發器在自我檢查之後；觸發器函式只有一份", () => {
  const code = noComments(MIG);
  assert(code.includes("SET LOCAL lock_timeout = '10s';"));
  assert(MIG.includes("回滾（") && MIG.includes("每日呼叫量變化：0"));
  assert(!/cron\.schedule|net\.http_/i.test(code), "不新增排程或對外呼叫");
  for (const a of ARMS) assert(code.includes(`'${a.arm}', '${a.full}()', '${a.keyed}(text[])'`), `${a.arm} 登記`);
  assertEquals(code.split("dispatch_gap_set_mode(v_arm, 'live'").length - 1, 4);
  for (const t of ["lineage_settings", "lineages", "policy_dupe_reviews", "lineage_participants", "lineage_stances", "lineage_events", "lineage_statuses", "policies",
    "task_checks_lineage_ins", "task_checks_lineage_upd", "task_checks_lineage_del", "contributions_b4_ins", "contributions_b4_upd", "contributions_b4_del"]) {
    assert(code.includes(`CREATE TRIGGER trg_dispatch_gap_cb_${t}\n`), `缺觸發器 ${t}`);
  }
  assert(code.indexOf("CREATE TRIGGER") > code.indexOf("第四批切 live 後總表輸出"));
  assertEquals(code.split("CREATE OR REPLACE FUNCTION dispatch_gap_on_change_cb()").length - 1, 1);
  assert(!/CREATE OR REPLACE FUNCTION dispatch_gap_on_change_cb\d/.test(code));
});

Deno.test("A5 擴充後的觸發器函式保留第三批的每一行入列；日期翻轉函式保留前一版的每一行；單位鍵函式保留前一版的每個分支", () => {
  const prevCb = fnText(B3, "dispatch_gap_on_change_cb");
  const newCb = fnText(MIG, "dispatch_gap_on_change_cb");
  for (const l of prevCb.split("\n").filter((x) => x.includes("dispatch_gap_enqueue("))) {
    assert(newCb.includes(l.trim()), `觸發器函式少了第三批的這行：${l.trim()}`);
  }
  const prevFlip = fnText(B3, "dispatch_gap_date_flip_roster");
  const newFlip = fnText(MIG, "dispatch_gap_date_flip_roster");
  for (const l of prevFlip.split("\n").filter((x) => x.includes("dispatch_gap_enqueue_reg("))) {
    assert(newFlip.includes(l.trim()), `日期翻轉少了前一版的這行：${l.trim()}`);
  }
  const newScope = fnText(MIG, "dispatch_gap_scope_key");
  for (const l of SCOPE_PREV.split("\n").filter((x) => x.includes("WHEN '"))) assert(newScope.includes(l), `單位鍵函式少了：${l}`);
  assertEquals(
    newScope.split("\n").filter((x) => !SCOPE_PREV.split("\n").includes(x)).filter((x) => x.includes("WHEN '")).length, 4);
});

Deno.test("A6 總表 tail＝20261128070000 版只改兩處：通用 live 分支排除脈絡三支、多一個讀 dispatch_gap_rows_lineage_capped() 的分支；policy_dup 在 tail 已有 live 二段式", () => {
  const newTail = fnText(MIG, "contribution_auto_tasks_arms_tail");
  const expect = TAIL_PREV
    .replace("AND g.arm NOT IN ('roster_unit_findings', 'roster_gap_units') AND contribution_arm_selected(p_arms, g.arm)",
      "AND g.arm NOT IN ('roster_unit_findings', 'roster_gap_units', 'lineage_status', 'lineage_stances', 'lineage_events') AND contribution_arm_selected(p_arms, g.arm)");
  assert(expect !== TAIL_PREV);
  // 新分支夾在「缺口二段式」結尾標記之前；拿掉它之後兩邊一字不差
  const start = newTail.indexOf("  -- >>> 20261201010000");
  const end = newTail.indexOf("  -- <<< 脈絡三支上限\n") + "  -- <<< 脈絡三支上限\n".length;
  assert(start > 0 && end > start);
  assertEquals(newTail.slice(0, start) + newTail.slice(end), expect);
  const branch = newTail.slice(start, end);
  assert(branch.includes("FROM dispatch_gap_rows_lineage_capped() g"));
  assert(branch.includes("g.arm IN (SELECT l.arm FROM live_arms l)") && branch.includes("contribution_arm_selected(p_arms, g.arm)"));
  assert(newTail.includes("LANGUAGE sql STABLE SET work_mem = '16MB' SET hash_mem_multiplier = '1' AS $$"), "tail 的函式層級設定要保留");
  // 原臂的 tail 分支（shadow、off 時用）沒被動
  for (const a of LINEAGE) {
    assert(newTail.includes(`FROM ${a.orig}() t WHERE NOT EXISTS (SELECT 1 FROM live_arms l WHERE l.arm = '${a.arm}')`), `${a.arm} 的 tail 非 live 分支`);
  }
  assert(newTail.includes("FROM contribution_auto_tasks_policy_dup() t WHERE NOT EXISTS (SELECT 1 FROM live_arms l WHERE l.arm = 'policy_dup')"));
});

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
CREATE TABLE regions (id SERIAL PRIMARY KEY, region TEXT, sub_region TEXT);
CREATE TABLE politicians (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), name TEXT, party TEXT, region TEXT, birth_year INTEGER, current_position TEXT, avatar_url TEXT, merged_into UUID);
CREATE TABLE politician_elections (id SERIAL PRIMARY KEY, politician_id UUID, election_id INTEGER, election_type TEXT, candidacy_status TEXT, region_id INTEGER, source_note TEXT, verified BOOLEAN DEFAULT FALSE, withdrawn_after_filing BOOLEAN);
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
CREATE TABLE cec_candidates (id SERIAL PRIMARY KEY, election_id INTEGER, election_type TEXT, region TEXT, sub_region TEXT, village TEXT, name_norm TEXT);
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
${fnText(PR2, "dispatch_gap_enqueue_reg")}
CREATE FUNCTION contribution_auto_tasks_arms() RETURNS TABLE (task_id TEXT, task_type TEXT, target JSONB, what_we_need TEXT, hint_sources TEXT[], reward INTEGER, region TEXT) LANGUAGE sql STABLE AS $$ SELECT NULL::TEXT, NULL::TEXT, NULL::JSONB, NULL::TEXT, NULL::TEXT[], NULL::INTEGER, NULL::TEXT WHERE false $$;
`;

const ARM_SQL = [...B3_ARMS.map((a) => B3_ARM_FNS.get(a.arm)!), ...ARMS.map((a) => ORIG_FNS.get(a.arm)!)].join("\n");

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
`;

async function loadMigrated(): Promise<PGlite> {
  const db = await freshDb();
  await db.exec(FIXTURE);
  await db.exec("SET check_function_bodies = off");
  await db.exec(B1);
  await db.exec(B2);
  await db.exec(B3);
  await db.exec(MIG);
  return db;
}
const gapsOf = async (db: PGlite, arm: string) =>
  JSON.stringify((await db.query(`SELECT gap_key, scope_key, payload FROM dispatch_gaps WHERE arm = '${arm}' AND closed_at IS NULL ORDER BY gap_key`)).rows);
const fullOf = async (db: PGlite, full: string, arm: string) =>
  JSON.stringify((await db.query(
    `SELECT task_id AS gap_key, dispatch_gap_scope_key('${arm}', task_id) AS scope_key, to_jsonb(t) - 'task_id' - 'arm' - 'opened_by' AS payload FROM ${full}() t ORDER BY task_id`)).rows);
const B3_AND_B2 = [
  ...B3_ARMS.map((a) => ({ arm: a.arm, full: a.full })),
  { arm: "raw:candidacy_source_missing", full: "dispatch_gap_full_raw_candidacy_source_missing" },
  { arm: "raw:candidate_status_stale", full: "dispatch_gap_full_raw_candidate_status_stale" },
  { arm: "not_running", full: "contribution_auto_tasks_not_running" },
  { arm: "mayor_policies", full: "contribution_auto_tasks_mayor_policies" },
];
/** drain 之後：本批四支（整表版＝不分上限）與第二、三批共九支的常駐表＝整表版逐列相同（事件版與整批重跑一致） */
async function assertSynced(db: PGlite, step: string, only?: string[]) {
  for (let i = 0; i < 30 && (await n(db, "SELECT count(*) AS v FROM dispatch_gap_events WHERE processed_at IS NULL AND attempts < 5")) > 0; i++) await db.exec("SELECT dispatch_gap_drain(1000)");
  assertEquals(await n(db, "SELECT count(*) AS v FROM dispatch_gap_events WHERE processed_at IS NULL"), 0, `${step}：事件沒消化完`);
  for (const a of ARMS) {
    if (only && !only.includes(a.arm)) continue;
    assertEquals(await gapsOf(db, a.arm), await fullOf(db, a.full, a.arm), `${step}：${a.arm} 事件版與整表版不一致`);
  }
  if (!only) {
    for (const { arm, full } of B3_AND_B2) {
      assertEquals(await gapsOf(db, arm), await fullOf(db, full, arm), `${step}：${arm}（第二、三批）事件版與整表版不一致`);
    }
  }
}
const openN = (db: PGlite, arm: string, key: string) => n(db, `SELECT count(*) AS v FROM dispatch_gaps WHERE arm = '${arm}' AND gap_key = '${key}' AND closed_at IS NULL`);
const openCount = (db: PGlite, arm: string) => n(db, `SELECT count(*) AS v FROM dispatch_gaps WHERE arm = '${arm}' AND closed_at IS NULL`);
const gapIds = async (db: PGlite, arm: string) =>
  (await db.query<{ k: string }>(`SELECT gap_key AS k FROM dispatch_gaps WHERE arm = '${arm}' AND closed_at IS NULL ORDER BY 1`)).rows.map((r) => r.k);
const lineageOf = (key: string) => key.split(":")[2];

// ───────────────────────── A7 單位鍵 ─────────────────────────
Deno.test("A7 單位鍵：四個分支把 task_id 對到單位（重複政見＝人物、脈絡三支＝脈絡）；其他臂維持 task_id", async () => {
  const db = await freshDb();
  await db.exec(fnText(MIG, "dispatch_gap_scope_key"));
  const sk = (arm: string, t: string) => one<string>(db, `SELECT dispatch_gap_scope_key('${arm}', '${t}') AS v`);
  assertEquals(await sk("policy_dup", `auto:duplicate_policy:${U(6)}:ab12cd34`), `politician:${U(6)}`);
  assertEquals(await sk("lineage_status", `auto:lineage_status_stale:${L(2)}:2026-05-01`), `lineage:${L(2)}`);
  assertEquals(await sk("lineage_status", `auto:lineage_status_stale:${L(2)}:none`), `lineage:${L(2)}`);
  assertEquals(await sk("lineage_stances", `auto:lineage_stance_missing:${L(2)}:ab12cd34`), `lineage:${L(2)}`);
  assertEquals(await sk("lineage_events", `auto:lineage_event_missing:${L(2)}:ab12cd34`), `lineage:${L(2)}`);
  assertEquals(await sk("deadline_due", `auto:deadline_due:${U(1)}`), `auto:deadline_due:${U(1)}`);
  assertEquals(await sk("legacy", `auto:legacy:policy:${U(1)}`), `policy:${U(1)}`);
  await db.close();
});

// ───────────────────────── B 並排比對 ─────────────────────────
async function plainDb(): Promise<PGlite> {
  const db = await freshDb();
  await db.exec(FIXTURE);
  await db.exec("SET check_function_bodies = off");
  await db.exec(fnText(MIG, "dispatch_gap_scope_key"));
  for (const a of LINEAGE) await db.exec(fnText(MIG, a.full));
  for (const a of ARMS) await db.exec(fnText(MIG, a.keyed));
  return db;
}

Deno.test("B1 母體固定：四支的開題名單與預期一致（重複政見只有己；現況／事件／立場各有哪幾條脈絡）", async () => {
  const db = await plainDb();
  const ids = async (fn: string) => (await db.query<{ k: string }>(`SELECT task_id AS k FROM ${fn}() ORDER BY 1`)).rows.map((r) => r.k);
  const dup = await ids("contribution_auto_tasks_policy_dup");
  assertEquals(dup.length, 1);
  assert(dup[0].startsWith(`auto:duplicate_policy:${U(6)}:`));
  // 不分上限：合格的七條脈絡（L1、L2、L4～L8）全在；L3 不合格
  const st = (await ids("dispatch_gap_full_lineage_status")).map(lineageOf);
  assertEquals(st.sort(), [L(1), L(2), L(4), L(6), L(7), L(8)].sort(), "現況：L5 剛有現況不派、L3 不合格");
  const ev = (await ids("dispatch_gap_full_lineage_events")).map(lineageOf);
  assertEquals(ev.sort(), [L(1), L(2), L(4), L(6), L(7), L(8)].sort(), "事件：L5 剛有事件不派");
  const sn = (await ids("dispatch_gap_full_lineage_stances")).map(lineageOf);
  assert(sn.includes(L(1)) && sn.includes(L(2)) && !sn.includes(L(3)));
  await db.close();
});

Deno.test("B2 按鍵版：任意鍵子集＝整表版同樣過濾；不認得的鍵與空陣列回 0 列", async () => {
  const db = await plainDb();
  for (const a of ARMS) {
    const full = `${a.full}()`;
    const all = (await db.query<{ k: string }>(`SELECT task_id AS k FROM ${full}`)).rows.map((r) => r.k);
    assert(all.length > 1 || a.arm === "policy_dup", `${a.arm} 母體要有多筆輸出`);
    const scopes = [...new Set((await db.query<{ s: string }>(`SELECT dispatch_gap_scope_key('${a.arm}', task_id) AS s FROM ${full}`)).rows.map((r) => r.s))];
    for (const ks of [scopes, scopes.slice(0, 1), scopes.slice(1), scopes.slice(0, 2)]) {
      const arr = `ARRAY[${ks.map((k) => `'${k}'`).join(",")}]::TEXT[]`;
      const keyedQ = `SELECT * FROM ${a.keyed}(${arr})`;
      const fullQ = `SELECT * FROM ${full} f WHERE dispatch_gap_scope_key('${a.arm}', f.task_id) = ANY (${arr})`;
      assertEquals(await n(db, `SELECT count(*) AS v FROM (${keyedQ} EXCEPT ${fullQ}) x`), 0, `${a.keyed} 多出列`);
      assertEquals(await n(db, `SELECT count(*) AS v FROM (${fullQ} EXCEPT ${keyedQ}) x`), 0, `${a.keyed} 缺列`);
    }
    assertEquals(await n(db, `SELECT count(*) AS v FROM ${a.keyed}(ARRAY['x']::TEXT[])`), 0);
    assertEquals(await n(db, `SELECT count(*) AS v FROM ${a.keyed}(ARRAY[]::TEXT[])`), 0);
    // 脈絡鍵不能撈到別的前綴的鍵（人物鍵與脈絡鍵格式不同）
    const other = a.arm === "policy_dup" ? `lineage:${L(1)}` : `politician:${U(1)}`;
    assertEquals(await n(db, `SELECT count(*) AS v FROM ${a.keyed}(ARRAY['${other}']::TEXT[])`), 0);
  }
  await db.close();
});

// ───────────────────────── C 同時開著的上限 ─────────────────────────
/** 讀取時套上限＝原臂函式（有上限）輸出，雙向差集 0、筆數相同 */
async function assertCapMatches(db: PGlite, step: string) {
  for (const a of LINEAGE) {
    const cols = "task_id, task_type, target, what_we_need, hint_sources, reward, region";
    const capped = `SELECT ${cols} FROM dispatch_gap_rows_lineage_capped() WHERE arm = '${a.arm}'`;
    const orig = `SELECT ${cols} FROM ${a.orig}()`;
    assertEquals(await n(db, `SELECT count(*) AS v FROM (${capped} EXCEPT ${orig}) x`), 0, `${step}：${a.arm} 套上限後多出原臂沒有的列`);
    assertEquals(await n(db, `SELECT count(*) AS v FROM (${orig} EXCEPT ${capped}) x`), 0, `${step}：${a.arm} 套上限後少了原臂有的列`);
    assertEquals(await n(db, `SELECT count(*) AS v FROM (${capped}) x`), await n(db, `SELECT count(*) AS v FROM (${orig}) x`), `${step}：${a.arm} 筆數`);
  }
}

Deno.test("C1 上限：常駐表存全部、讀的當下套上限＝原臂函式輸出；上限 NULL、1、2、3、20 各一輪，選出的脈絡逐一相同", async () => {
  const db = await loadMigrated();
  await assertSynced(db, "遷移後");
  const total = await openCount(db, "lineage_status");
  assertEquals(total, 6, "常駐表存不分上限的全部到期脈絡");
  for (const cap of ["NULL", "1", "2", "3", "20"]) {
    await db.exec(`UPDATE lineage_settings SET open_cap_per_arm = ${cap}`);
    await db.exec("SELECT dispatch_gap_drain(1000)");
    assertEquals(await openCount(db, "lineage_status"), total, `上限 ${cap}：常駐表不因上限變動`);
    await assertCapMatches(db, `上限 ${cap}`);
    if (cap !== "NULL") {
      for (const a of LINEAGE) {
        const rows = await n(db, `SELECT count(*) AS v FROM dispatch_gap_rows_lineage_capped() WHERE arm = '${a.arm}'`);
        assert(rows <= Number(cap), `${a.arm} 上限 ${cap} 時輸出 ${rows} 件`);
      }
    }
  }
  await db.close();
});

Deno.test("C2 上限：已在派工列的先留（不論建立時間），再依建立時間補；派工列變動馬上反映在讀取結果，不用事件", async () => {
  const db = await loadMigrated();
  await db.exec("UPDATE lineage_settings SET open_cap_per_arm = 2");
  await assertCapMatches(db, "沒有任何派工列");
  const pick = async (arm: string) =>
    (await db.query<{ k: string }>(`SELECT task_id AS k FROM dispatch_gap_rows_lineage_capped() WHERE arm = '${arm}' ORDER BY 1`)).rows.map((r) => lineageOf(r.k)).sort();
  // 沒有派工列：建立時間最早的兩條（L1、L2）
  assertEquals(await pick("lineage_status"), [L(1), L(2)]);
  // 最晚建立的 L8 已在派工列：先留 L8，再補最早的 L1
  const l8 = (await db.query<{ k: string }>(`SELECT gap_key AS k FROM dispatch_gaps WHERE arm = 'lineage_status' AND closed_at IS NULL AND scope_key = 'lineage:${L(8)}'`)).rows[0].k;
  await db.exec(`INSERT INTO task_dispatches (task_id) VALUES ('${l8}')`);
  assertEquals(await pick("lineage_status"), [L(1), L(8)]);
  await assertCapMatches(db, "L8 已派工");
  // 兩條都已派工：L7、L8 留下，建立時間早的 L1、L2 被擠掉
  const l7 = (await db.query<{ k: string }>(`SELECT gap_key AS k FROM dispatch_gaps WHERE arm = 'lineage_status' AND closed_at IS NULL AND scope_key = 'lineage:${L(7)}'`)).rows[0].k;
  await db.exec(`INSERT INTO task_dispatches (task_id) VALUES ('${l7}')`);
  assertEquals(await pick("lineage_status"), [L(7), L(8)]);
  await assertCapMatches(db, "L7、L8 已派工");
  // 三條已派工、上限 2：已派工的裡面再依建立時間，L6 最早
  const l6 = (await db.query<{ k: string }>(`SELECT gap_key AS k FROM dispatch_gaps WHERE arm = 'lineage_status' AND closed_at IS NULL AND scope_key = 'lineage:${L(6)}'`)).rows[0].k;
  await db.exec(`INSERT INTO task_dispatches (task_id) VALUES ('${l6}')`);
  assertEquals(await pick("lineage_status"), [L(6), L(7)]);
  await assertCapMatches(db, "三條已派工");
  await db.close();
});

Deno.test("C3 上限：起跑日前、總開關關著，讀取結果為空（與原臂函式一致）；常駐表不受影響", async () => {
  const db = await loadMigrated();
  await db.exec("SELECT dispatch_gap_drain(1000)");
  await db.exec("UPDATE lineage_settings SET enabled = false");
  await assertSynced(db, "總開關關掉", ["lineage_status", "lineage_stances", "lineage_events"]);
  assertEquals(await n(db, "SELECT count(*) AS v FROM dispatch_gap_rows_lineage_capped()"), 0);
  assertEquals(await openCount(db, "lineage_status"), 0, "總開關關著時整表版輸出為空，事件讓常駐表同步清空");
  await assertCapMatches(db, "總開關關掉");
  await db.exec("UPDATE lineage_settings SET enabled = true");
  await assertSynced(db, "總開關打開", ["lineage_status", "lineage_stances", "lineage_events"]);
  await assertCapMatches(db, "總開關打開");
  await db.exec("UPDATE lineage_settings SET dispatch_start_on = CURRENT_DATE + 3");
  await assertSynced(db, "起跑日改到未來", ["lineage_status", "lineage_stances", "lineage_events"]);
  assertEquals(await n(db, "SELECT count(*) AS v FROM dispatch_gap_rows_lineage_capped()"), 0);
  await assertCapMatches(db, "起跑日改到未來");
  await db.close();
});

Deno.test("C4 tail 新分支：脈絡三支 live 時讀上限函式的列、非 live 時整支不出列（SQL 片段原文執行）", async () => {
  const db = await loadMigrated();
  const tail = fnText(MIG, "contribution_auto_tasks_arms_tail");
  const a = tail.indexOf("  UNION ALL SELECT g.arm, g.task_id, g.task_type, g.target, g.what_we_need, g.hint_sources, g.reward, g.region\n    FROM dispatch_gap_rows_lineage_capped() g");
  const b = tail.indexOf("  -- <<< 脈絡三支上限");
  assert(a > 0 && b > a);
  const frag = tail.slice(a, b);
  await db.exec(`CREATE FUNCTION contribution_arm_selected(p_arms TEXT[], p_arm TEXT) RETURNS BOOLEAN LANGUAGE sql IMMUTABLE AS $$ SELECT p_arms IS NULL OR p_arm = ANY (p_arms) $$`);
  const q = (p_arms: string) => `WITH live_arms AS MATERIALIZED (SELECT x.arm FROM dispatch_gap_arms x WHERE x.mode = 'live')
    SELECT count(*) AS v FROM (SELECT NULL::TEXT AS arm, NULL::TEXT AS task_id, NULL::TEXT AS task_type, NULL::JSONB AS target, NULL::TEXT AS what_we_need, NULL::TEXT[] AS hint_sources, NULL::INTEGER AS reward, NULL::TEXT AS region WHERE false
    ${frag.replaceAll("p_arms", p_arms)}) z`;
  await db.exec("UPDATE lineage_settings SET open_cap_per_arm = 2");
  assertEquals(await n(db, q("NULL::TEXT[]")), 6, "三支各最多 2 件；L1、L2 兩條脈絡 × 三支（立場有的脈絡不到兩條也算）");
  assertEquals(await n(db, q("ARRAY['lineage_status']::TEXT[]")), 2);
  await db.exec("UPDATE dispatch_gap_arms SET mode = 'shadow' WHERE arm = 'lineage_status'");
  assertEquals(await n(db, q("ARRAY['lineage_status']::TEXT[]")), 0, "shadow 時這個分支不出列（原臂函式分支接手）");
  await db.close();
});

// ───────────────────────── D 遷移 ─────────────────────────
Deno.test("D1 遷移：四支切 live、開著的列數＝即時筆數、觸發器共 41 支（第一批 9、第二批 7、第三批 12、本批 13）", async () => {
  const db = await loadMigrated();
  for (const a of ARMS) assertEquals(await one(db, `SELECT mode AS v FROM dispatch_gap_arms WHERE arm = '${a.arm}'`), "live");
  await assertSynced(db, "遷移後");
  const trg = (await db.query<{ t: string }>("SELECT DISTINCT tgname AS t FROM pg_trigger WHERE tgname LIKE 'trg_dispatch_gap_cb_%' ORDER BY 1")).rows.map((r) => r.t);
  assertEquals(trg.length, 41);
  assertEquals(await openCount(db, "policy_dup"), 1);
  assertEquals(await openCount(db, "lineage_status"), 6);
  // 常駐表的單位鍵：脈絡鍵、人物鍵
  assertEquals(await n(db, "SELECT count(*) AS v FROM dispatch_gaps WHERE arm = 'policy_dup' AND closed_at IS NULL AND scope_key = 'politician:" + U(6) + "'"), 1);
  assertEquals(await n(db, "SELECT count(*) AS v FROM dispatch_gaps WHERE arm LIKE 'lineage_%' AND closed_at IS NULL AND scope_key NOT LIKE 'lineage:%'"), 0);
  await db.close();
});

// ───────────────────────── E 事件逐步 ─────────────────────────
const pdKey = async (db: PGlite, pol: number) =>
  (await db.query<{ k: string }>(`SELECT task_id AS k FROM contribution_auto_tasks_policy_dup() WHERE target->>'politician_id' = '${U(pol)}'`)).rows[0]?.k;

Deno.test("E1 事件逐步（policy_dup）：政見標題、說明、分類、屆別、移除、人物、人物改名併入、清查結論、縣市名；每步 drain 後與整批重跑一致", async () => {
  const db = await loadMigrated();
  assertEquals(await openCount(db, "policy_dup"), 1);
  // 庚（兩條不同主題）把標題改成幾乎一樣 → 開題
  await db.exec(`UPDATE policies SET title = '庚的捷運延伸計畫案二期' WHERE id = '${U(124)}'`);
  await db.exec(`UPDATE policies SET title = '庚的捷運延伸計畫案三期' WHERE id = '${U(123)}'`);
  await assertSynced(db, "庚的兩條改成相似標題");
  assert(await pdKey(db, 7), "庚應該開題");
  // 說明改了 → 清單指紋變 → 換號（同一單位）
  const k0 = (await pdKey(db, 7))!;
  await db.exec(`UPDATE policies SET description = '補了一段說明' WHERE id = '${U(123)}'`);
  await assertSynced(db, "改說明（指紋變）");
  const k1 = (await pdKey(db, 7))!;
  assert(k0 !== k1, "指紋變了要換號");
  assertEquals(await openN(db, "policy_dup", k0), 0);
  assertEquals(await openN(db, "policy_dup", k1), 1);
  // 清查結論：指紋對得上就不再派；指紋不同不算
  await db.exec(`INSERT INTO policy_dupe_reviews (politician_id, fingerprint) VALUES ('${U(7)}', 'deadbeef')`);
  await assertSynced(db, "舊指紋的清查結論（不算）");
  assertEquals(await openN(db, "policy_dup", k1), 1);
  await db.exec(`UPDATE policy_dupe_reviews SET fingerprint = '${k1.split(":").pop()}' WHERE politician_id = '${U(7)}'`);
  await assertSynced(db, "清查結論的指紋對上");
  assertEquals(await openN(db, "policy_dup", k1), 0);
  await db.exec(`DELETE FROM policy_dupe_reviews WHERE politician_id = '${U(7)}'`);
  await assertSynced(db, "刪清查結論");
  assertEquals(await openN(db, "policy_dup", k1), 1);
  // 分類、屆別
  await db.exec(`UPDATE policies SET category = '教育' WHERE id = '${U(124)}'`);
  await assertSynced(db, "一條改分類（不同組）");
  assertEquals(await openN(db, "policy_dup", k1), 0);
  await db.exec(`UPDATE policies SET category = '交通' WHERE id = '${U(124)}'`);
  await assertSynced(db, "分類改回");
  await db.exec(`UPDATE policies SET election_id = 2022 WHERE id = '${U(124)}'`);
  await assertSynced(db, "一條改屆別");
  await db.exec(`UPDATE policies SET election_id = 2026 WHERE id = '${U(124)}'`);
  await assertSynced(db, "屆別改回");
  // 移除、取消移除
  await db.exec(`UPDATE policies SET removed_at = now() WHERE id = '${U(124)}'`);
  await assertSynced(db, "移除一條");
  await db.exec(`UPDATE policies SET removed_at = NULL WHERE id = '${U(124)}'`);
  await assertSynced(db, "取消移除");
  // 政見換人：新舊兩個人都要重算
  await db.exec(`UPDATE policies SET politician_id = '${U(8)}' WHERE id = '${U(124)}'`);
  await assertSynced(db, "一條換給別人");
  assert(!(await pdKey(db, 7)) && !(await pdKey(db, 8)));
  await db.exec(`UPDATE policies SET politician_id = '${U(7)}' WHERE id = '${U(124)}'`);
  await assertSynced(db, "換回");
  // 新增、刪除
  await db.exec(`INSERT INTO policies (id, politician_id, title, status, election_id, category) VALUES ('${U(131)}', '${U(7)}', '庚的捷運延伸計畫案四期', 'Proposed', 2026, '交通')`);
  await assertSynced(db, "新增一條");
  await db.exec(`DELETE FROM policies WHERE id = '${U(131)}'`);
  await assertSynced(db, "刪一條");
  // 人物：改名、縣市、併入別人、取消
  await db.exec(`UPDATE politicians SET name = '庚改名', region = '花蓮縣' WHERE id = '${U(7)}'`);
  await assertSynced(db, "人物改名與縣市");
  assert((await gapsOf(db, "policy_dup")).includes("庚改名"));
  await db.exec(`UPDATE politicians SET merged_into = '${U(2)}' WHERE id = '${U(7)}'`);
  await assertSynced(db, "人物併入別人");
  assert(!(await pdKey(db, 7)));
  await db.exec(`UPDATE politicians SET merged_into = NULL WHERE id = '${U(7)}'`);
  await assertSynced(db, "取消併入");
  // 縣市名：標題只差縣市名的兩條，縣市名表多一個名字之前不算相似（<0.8）、之後去掉地名就相同
  await db.exec(`INSERT INTO policies (id, politician_id, title, status, election_id, category) VALUES
    ('${U(141)}', '${U(8)}', '暫名縣長照加碼方案', 'Proposed', 2026, '醫療'), ('${U(142)}', '${U(8)}', '長照加碼方案', 'Proposed', 2026, '醫療')`);
  await assertSynced(db, "辛兩條標題差一個縣市名");
  const before = await openCount(db, "policy_dup");
  await db.exec(`UPDATE regions SET region = '長照縣' WHERE region = '暫名縣'`);
  await assertSynced(db, "縣市名改了（整臂重算）");
  assert(before >= 1);
  await db.close();
});

Deno.test("E2 事件逐步（脈絡三支：脈絡、政見、現況、事件、參與者、立場）；每步 drain 後與整批重跑一致，上限讀取結果＝原臂", async () => {
  const db = await loadMigrated();
  const statusOpen = async (l: number) => n(db, `SELECT count(*) AS v FROM dispatch_gaps WHERE arm = 'lineage_status' AND scope_key = 'lineage:${L(l)}' AND closed_at IS NULL`);
  const stanceOpen = async (l: number) => n(db, `SELECT count(*) AS v FROM dispatch_gaps WHERE arm = 'lineage_stances' AND scope_key = 'lineage:${L(l)}' AND closed_at IS NULL`);
  const eventOpen = async (l: number) => n(db, `SELECT count(*) AS v FROM dispatch_gaps WHERE arm = 'lineage_events' AND scope_key = 'lineage:${L(l)}' AND closed_at IS NULL`);
  const step = async (s: string) => { await assertSynced(db, s); await assertCapMatches(db, s); };
  // 現況：新增（剛更新）→ 不派；改過期；階段換
  await db.exec(`INSERT INTO lineage_statuses (lineage_id, phase, text, as_of, source_url) VALUES ('${L(1)}', 'in_progress', '臺北市脈絡一剛更新的現況文字', CURRENT_DATE - 1, 'https://st/1')`);
  await step("L1 新增現況");
  assertEquals(await statusOpen(1), 0);
  await db.exec(`UPDATE lineage_statuses SET as_of = CURRENT_DATE - 100 WHERE lineage_id = '${L(1)}'`);
  await step("L1 現況改成 100 天前（進行中超過 90 天）");
  assertEquals(await statusOpen(1), 1);
  await db.exec(`UPDATE lineage_statuses SET phase = 'completed' WHERE lineage_id = '${L(1)}'`);
  await step("L1 現況改成已完成");
  assertEquals(await statusOpen(1), 0);
  await db.exec(`DELETE FROM lineage_statuses WHERE lineage_id = '${L(1)}'`);
  await step("L1 刪現況");
  assertEquals(await statusOpen(1), 1);
  // 事件：加、移除、改日期；現況階段影響是否重查
  await db.exec(`INSERT INTO lineage_events (lineage_id, occurred_on) VALUES ('${L(1)}', CURRENT_DATE - 2)`);
  await step("L1 新增事件");
  assertEquals(await eventOpen(1), 0);
  await db.exec(`UPDATE lineage_events SET removed_at = now() WHERE lineage_id = '${L(1)}'`);
  await step("L1 事件被移除");
  assertEquals(await eventOpen(1), 1);
  await db.exec(`UPDATE lineage_events SET removed_at = NULL, occurred_on = CURRENT_DATE - 400 WHERE lineage_id = '${L(1)}'`);
  await step("L1 事件取消移除、改成很久以前（現況沒有→只要有事件就不算「沒事件」）");
  await db.exec(`INSERT INTO lineage_statuses (lineage_id, phase, text, as_of, source_url) VALUES ('${L(1)}', 'approved', '臺北市脈絡一核定的現況文字', CURRENT_DATE - 1, 'https://st/1')`);
  await step("L1 有現況（已核定）：事件超過 180 天要重查");
  assertEquals(await eventOpen(1), 1);
  await db.exec(`DELETE FROM lineage_events WHERE lineage_id = '${L(1)}'`);
  await step("L1 刪事件");
  // 政見掛脈絡、移除、屆別、人物
  await db.exec(`UPDATE policies SET lineage_id = '${L(3)}' WHERE id = '${U(204)}'`);
  await step("L4 的政見改掛 L3（L4 沒有合格政見、L3 有了）");
  assertEquals(await statusOpen(4), 0);
  assertEquals(await statusOpen(3), 1);
  await db.exec(`UPDATE policies SET lineage_id = '${L(4)}' WHERE id = '${U(204)}'`);
  await step("掛回 L4");
  await db.exec(`UPDATE policies SET removed_at = now() WHERE id = '${U(206)}'`);
  await step("L6 的政見被移除");
  assertEquals(await statusOpen(6), 0);
  await db.exec(`UPDATE policies SET removed_at = NULL WHERE id = '${U(206)}'`);
  await step("取消移除");
  await db.exec(`UPDATE policies SET election_id = 2022 WHERE id = '${U(207)}'`);
  await step("L7 的政見改屆別 2022（沒有當選紀錄＝不合格）");
  assertEquals(await statusOpen(7), 0);
  await db.exec(`UPDATE policies SET election_id = 2026 WHERE id = '${U(207)}'`);
  await step("改回");
  await db.exec(`UPDATE policies SET politician_id = '${U(2)}' WHERE id = '${U(208)}'`);
  await step("L8 的政見換成落選的乙");
  assertEquals(await statusOpen(8), 0);
  await db.exec(`UPDATE policies SET politician_id = '${U(1)}' WHERE id = '${U(208)}'`);
  await step("換回甲");
  await db.exec(`INSERT INTO policies (id, politician_id, title, status, election_id, category, lineage_id) VALUES ('${U(251)}', '${U(3)}', '丙的新政見乙', 'Proposed', 2026, '醫療', '${L(5)}')`);
  await step("L5 新增丙的政見");
  await db.exec(`DELETE FROM policies WHERE id = '${U(251)}'`);
  await step("刪掉");
  // 脈絡本身：改名、改縣市、建立時間、新增、刪除
  await db.exec(`UPDATE lineages SET title = '臺北市脈絡一改名', region = '花蓮縣' WHERE id = '${L(1)}'`);
  await step("L1 改名並改縣市（首長名單跟著變）");
  await db.exec(`UPDATE lineages SET region = '臺北市' WHERE id = '${L(1)}'`);
  await step("改回");
  await db.exec(`INSERT INTO lineages (id, title, summary, level, region, created_at) VALUES ('${L(9)}', '新的脈絡九', 'S9', 'county', '臺北市', now() - interval '99 days')`);
  await db.exec(`UPDATE policies SET lineage_id = '${L(9)}' WHERE id = '${U(204)}'`);
  await step("新增一條最早建立的脈絡 L9 並掛上政見");
  assertEquals(await statusOpen(9), 1);
  await db.exec(`UPDATE policies SET lineage_id = '${L(4)}' WHERE id = '${U(204)}'`);
  await db.exec(`DELETE FROM lineages WHERE id = '${L(9)}'`);
  await step("刪除 L9");
  // 參與者與立場
  await db.exec(`INSERT INTO lineage_participants (lineage_id, politician_id) VALUES ('${L(1)}', '${U(3)}')`);
  await step("L1 新增參與者（丙，當選過）");
  assert((await gapsOf(db, "lineage_stances")).includes("丙當選有紀錄"));
  await db.exec(`INSERT INTO lineage_stances (lineage_id, politician_id) VALUES ('${L(1)}', '${U(3)}'), ('${L(1)}', '${U(1)}')`);
  await step("L1 的甲、丙都有立場");
  assertEquals(await stanceOpen(1), 0);
  await db.exec(`UPDATE lineage_stances SET removed_at = now() WHERE lineage_id = '${L(1)}' AND politician_id = '${U(3)}'`);
  await step("丙的立場被下架");
  assertEquals(await stanceOpen(1), 1);
  await db.exec(`DELETE FROM lineage_stances WHERE lineage_id = '${L(1)}'`);
  await db.exec(`DELETE FROM lineage_participants WHERE lineage_id = '${L(1)}'`);
  await step("清掉立場與參與者");
  // 人物：改名、併入別人
  await db.exec(`UPDATE politicians SET name = '甲改過名' WHERE id = '${U(1)}'`);
  await step("甲改名（立場名單的名字）");
  assert((await gapsOf(db, "lineage_stances")).includes("甲改過名"));
  await db.exec(`UPDATE politicians SET merged_into = '${U(3)}' WHERE id = '${U(8)}'`);
  await step("辛（L2 的參與者）併入丙");
  await db.exec(`UPDATE politicians SET merged_into = NULL WHERE id = '${U(8)}'`);
  await step("取消併入");
  await db.close();
});

Deno.test("E3 事件逐步（參選結果與選舉）：當選、落選、職位、縣市、屆別、投票日；縣市名；等票交件；查無紀錄冷卻；設定表", async () => {
  const db = await loadMigrated();
  const step = async (s: string) => { await assertSynced(db, s); await assertCapMatches(db, s); };
  const stanceOpen = async (l: number) => n(db, `SELECT count(*) AS v FROM dispatch_gaps WHERE arm = 'lineage_stances' AND scope_key = 'lineage:${L(l)}' AND closed_at IS NULL`);
  const statusOpen = async (l: number) => n(db, `SELECT count(*) AS v FROM dispatch_gaps WHERE arm = 'lineage_status' AND scope_key = 'lineage:${L(l)}' AND closed_at IS NULL`);
  const p1 = await n(db, `SELECT id AS v FROM politician_elections WHERE politician_id = '${U(1)}' AND election_id = 2026`);
  // 甲不再當選：政見持有人的資格沒了，整組脈絡（L1、L4～L8）跟著消失
  await db.exec(`UPDATE politician_elections SET candidacy_status = 'not_elected' WHERE id = ${p1}`);
  await step("甲改成落選");
  assertEquals(await statusOpen(1), 0);
  assertEquals(await statusOpen(4), 0);
  await db.exec(`UPDATE politician_elections SET candidacy_status = 'elected' WHERE id = ${p1}`);
  await step("甲改回當選");
  assertEquals(await statusOpen(4), 1);
  // 首長：職位與縣市影響「首長名單」，只影響立場
  await db.exec(`UPDATE politician_elections SET election_type = '縣市議員' WHERE id = ${p1}`);
  await step("甲的職位改成議員（不再是首長）");
  await db.exec(`UPDATE politician_elections SET election_type = '縣市長', region_id = 2 WHERE id = ${p1}`);
  await step("甲改成花蓮縣縣市長");
  assert((await stanceOpen(2)) === 1);
  await db.exec(`UPDATE politician_elections SET region_id = 1 WHERE id = ${p1}`);
  await step("改回臺北市");
  // 新增當選紀錄：丙也當選臺北市長（補選）
  await db.exec(`INSERT INTO politician_elections (politician_id, election_id, election_type, candidacy_status, region_id) VALUES ('${U(8)}', 2026, '縣市長', 'elected', 2)`);
  await step("辛當選花蓮縣長（新增紀錄）");
  await db.exec(`DELETE FROM politician_elections WHERE politician_id = '${U(8)}'`);
  await step("刪掉");
  // 只當首長、沒有政見也不是參與者的人：改名、併入、取消併入，同縣市脈絡的立場名單要跟著換
  await db.exec(`INSERT INTO politician_elections (politician_id, election_id, election_type, candidacy_status, region_id) VALUES ('${U(5)}', 2026, '縣市長', 'elected', 2)`);
  await step("戊當選花蓮縣長（只當首長）");
  assert((await gapsOf(db, "lineage_stances")).includes("戊退選已知"));
  await db.exec(`UPDATE politicians SET name = '戊首長改名' WHERE id = '${U(5)}'`);
  await step("只當首長的人改名");
  assert((await gapsOf(db, "lineage_stances")).includes("戊首長改名"));
  await db.exec(`UPDATE politicians SET merged_into = '${U(4)}' WHERE id = '${U(5)}'`);
  await step("只當首長的人併入別人");
  await db.exec(`UPDATE politicians SET merged_into = NULL WHERE id = '${U(5)}'`);
  await step("取消併入（首長）");
  await db.exec(`DELETE FROM politician_elections WHERE politician_id = '${U(5)}' AND candidacy_status = 'elected'`);
  await step("刪掉戊的當選紀錄");
  // 選舉：投票日改到未來（還沒投票＝全部不合格）、選舉原因
  await db.exec("UPDATE elections SET election_date = CURRENT_DATE + 5 WHERE id = 2026");
  await step("投票日改到未來");
  assertEquals(await openCount(db, "lineage_status"), 0);
  await db.exec("UPDATE elections SET election_date = CURRENT_DATE - 2 WHERE id = 2026");
  await step("投票日改回");
  await db.exec("UPDATE elections SET election_reason = 'by_election' WHERE id = 2026");
  await step("選舉原因改成補選");
  await db.exec("UPDATE elections SET election_reason = 'regular' WHERE id = 2026");
  await step("改回");
  // 縣市名：脈絡的縣市要和縣市名表對得上才找得到首長
  await db.exec("UPDATE regions SET region = '台北市' WHERE id = 1");
  await step("縣市名改成台北市（臺→台）");
  await db.exec("UPDATE regions SET region = '臺北市' WHERE id = 1");
  await step("改回");
  // 等票的現況、立場、事件交件
  for (const [type, arm, pay] of [["lineage_status", "lineage_status", L(2)], ["lineage_stance", "lineage_stances", L(2)], ["lineage_event", "lineage_events", L(2)]] as const) {
    const id = U(900 + ["lineage_status", "lineage_stance", "lineage_event"].indexOf(type));
    await db.exec(`INSERT INTO contributions (id, contribution_type, status, payload) VALUES ('${id}', '${type}', 'pending', '{"lineage_id": "${pay}"}')`);
    await step(`新增等票 ${type} 交件`);
    assertEquals(await n(db, `SELECT count(*) AS v FROM dispatch_gaps WHERE arm = '${arm}' AND scope_key = 'lineage:${pay}' AND closed_at IS NULL`), 0, `${type} 在途就不派`);
    await db.exec(`UPDATE contributions SET status = 'rejected' WHERE id = '${id}'`);
    await step(`${type} 交件被退`);
    assertEquals(await n(db, `SELECT count(*) AS v FROM dispatch_gaps WHERE arm = '${arm}' AND scope_key = 'lineage:${pay}' AND closed_at IS NULL`), 1);
    await db.exec(`UPDATE contributions SET status = 'apply_failed' WHERE id = '${id}'`);
    await step(`${type} 交件套用失敗重試中`);
    await db.exec(`DELETE FROM contributions WHERE id = '${id}'`);
    await step(`刪 ${type} 交件`);
  }
  // 查無紀錄冷卻（60 天內不派）：現在這個脈絡的任務編號
  const sKey = (await db.query<{ k: string }>(`SELECT gap_key AS k FROM dispatch_gaps WHERE arm = 'lineage_status' AND scope_key = 'lineage:${L(2)}' AND closed_at IS NULL`)).rows[0].k;
  await db.exec(`INSERT INTO task_checks (task_id, outcome) VALUES ('${sKey}', 'not_found')`);
  await step("現況任務回報查無紀錄（冷卻）");
  assertEquals(await statusOpen(2), 0);
  await db.exec(`UPDATE task_checks SET checked_at = now() - interval '61 days'`);
  await step("冷卻過了（紀錄改成 61 天前）");
  assertEquals(await statusOpen(2), 1);
  await db.exec(`UPDATE task_checks SET outcome = 'confirmed'`);
  await step("結論不是查無");
  await db.exec(`DELETE FROM task_checks`);
  await step("刪檢查紀錄");
  // 與脈絡無關的檢查紀錄不入列
  await db.exec("DELETE FROM dispatch_gap_events");
  await db.exec(`INSERT INTO task_checks (task_id, outcome) VALUES ('auto:other:xyz', 'not_found')`);
  assertEquals(await n(db, "SELECT count(*) AS v FROM dispatch_gap_events"), 0, "與脈絡無關的檢查紀錄連函式都不叫");
  // 設定表：天數、起跑日、總開關
  await db.exec("UPDATE lineage_settings SET status_stale_days_active = 3");
  await step("現況過期天數改成 3");
  await db.exec("UPDATE lineage_settings SET status_stale_days_active = 90, event_recheck_days = 1");
  await step("事件重查天數改成 1");
  await db.exec("UPDATE lineage_settings SET event_recheck_days = 180, gap_not_found_days = 1");
  await step("查無紀錄冷卻改成 1 天");
  await db.exec("UPDATE lineage_settings SET gap_not_found_days = 60");
  await step("改回");
  // 上限不是事件：改上限不入列
  await db.exec("DELETE FROM dispatch_gap_events");
  await db.exec("UPDATE lineage_settings SET open_cap_per_arm = 5");
  assertEquals(await n(db, "SELECT count(*) AS v FROM dispatch_gap_events"), 0, "改上限不用重算");
  await db.close();
});

Deno.test("E4 一次改 500 筆政見：新增、改標題、搬人、移除；事件版與整批重跑一致（含脈絡與重複政見）", async () => {
  const db = await loadMigrated();
  await db.exec("SELECT dispatch_gap_drain(1000)");
  await db.exec(`INSERT INTO policies (id, politician_id, title, status, election_id, category, lineage_id)
    SELECT ('22222222-0000-0000-0000-' || lpad(g::TEXT, 12, '0'))::UUID, '${U(1)}', '甲批量政見' || g, 'Proposed', 2026, '批量' || (g % 7),
           CASE WHEN g % 50 = 0 THEN (ARRAY[${[1,2,3,4,5,6,7,8].map((k) => `'${L(k)}'::UUID`).join(",")}])[1 + (g / 50) % 8] END
      FROM generate_series(1, 500) g`);
  await assertSynced(db, "一次新增 500 筆");
  await db.exec("UPDATE policies SET title = title || '修', description = 'x' WHERE title LIKE '甲批量政見%'");
  await assertSynced(db, "一次改 500 筆標題");
  await db.exec(`UPDATE policies SET politician_id = '${U(3)}' WHERE title LIKE '甲批量政見%' AND category IN ('批量1', '批量2')`);
  await assertSynced(db, "一部分搬給丙");
  await db.exec("UPDATE policies SET removed_at = now() WHERE title LIKE '甲批量政見%'");
  await assertSynced(db, "全部移除");
  await db.close();
});

// ───────────────────────── F 日期翻轉 ─────────────────────────
Deno.test("F1 日期翻轉：每日整臂（現況、事件）；投票日、起跑日前後補；查無紀錄冷卻到期前後按鍵補；離得很遠只剩每日那兩支", async () => {
  const db = await loadMigrated();
  await db.exec("SELECT dispatch_gap_drain(1000)");
  const flip = async () => {
    await db.exec("DELETE FROM dispatch_gap_events");
    const v = await n(db, "SELECT dispatch_gap_date_flip_roster() AS v");
    const ev = (await db.query<{ a: string; s: string }>("SELECT arm AS a, scope_key AS s FROM dispatch_gap_events WHERE kind = 'date_flip' ORDER BY 1, 2")).rows;
    return { v, ev };
  };
  const DAILY = [{ a: "lineage_events", s: "*" }, { a: "lineage_status", s: "*" }];
  await db.exec("UPDATE elections SET election_date = '2035-01-01' WHERE id IN (2022, 2026)");
  await db.exec("UPDATE roster_check_scope SET list_announced_on = '2035-01-01'");
  await db.exec("UPDATE policy_elements SET deadline_date = CURRENT_DATE - 100 WHERE element = 'deadline'");
  await db.exec("UPDATE lineage_settings SET dispatch_start_on = '2026-01-01'");
  assertEquals(await flip(), { v: 0, ev: DAILY });
  // 投票日前後
  await db.exec("UPDATE elections SET election_date = CURRENT_DATE - 1 WHERE id = 2026");
  let r = await flip();
  assertEquals(r.v, 1);
  for (const a of ["lineage_status", "lineage_stances", "lineage_events", "policy_elements", "deadline_due", "withdrawn_filing"]) {
    assert(r.ev.some((e) => e.a === a && e.s === "*"), `缺 ${a}`);
  }
  assert(!r.ev.some((e) => e.a === "policy_dup"), "重複政見沒有時間翻轉");
  await db.exec("UPDATE elections SET election_date = '2035-01-01' WHERE id = 2026");
  // 起跑日前後：立場整臂（另兩支每日本來就補）
  await db.exec("UPDATE lineage_settings SET dispatch_start_on = CURRENT_DATE");
  r = await flip();
  assertEquals(r, { v: 1, ev: [...DAILY.slice(0, 1), { a: "lineage_stances", s: "*" }, DAILY[1]].sort((x, y) => (x.a + x.s).localeCompare(y.a + y.s)) });
  await db.exec("UPDATE lineage_settings SET dispatch_start_on = '2026-01-01'");
  // 查無紀錄冷卻到期前後：只補那一條脈絡、那一支
  await db.exec(`INSERT INTO task_checks (task_id, outcome, checked_at) VALUES
    ('auto:lineage_stance_missing:${L(2)}:ab12cd34', 'not_found', now() - interval '59 days'),
    ('auto:lineage_event_missing:${L(4)}:ab12cd34', 'not_found', now() - interval '10 days'),
    ('auto:lineage_status_stale:${L(5)}:none', 'confirmed', now() - interval '59 days')`);
  r = await flip();
  assertEquals(r.v, 1);
  assertEquals(r.ev.filter((e) => e.s !== "*"), [{ a: "lineage_stances", s: `lineage:${L(2)}` }], "只有快到期的、結論是查無的那一條");
  await db.close();
});

Deno.test("F2 隔一天現況變過期、起跑日到了：沒有任何資料變更，日期翻轉補事件之後常駐表追上整表版", async () => {
  const db = await loadMigrated();
  // L2 現況（進行中）剛好 89 天前＝還沒過期；L1 沒現況（已開題）
  await db.exec(`UPDATE lineage_statuses SET as_of = CURRENT_DATE - 89 WHERE lineage_id = '${L(2)}'`);
  await assertSynced(db, "現況 89 天前", ["lineage_status", "lineage_events"]);
  assertEquals(await n(db, `SELECT count(*) AS v FROM dispatch_gaps WHERE arm = 'lineage_status' AND scope_key = 'lineage:${L(2)}' AND closed_at IS NULL`), 0);
  // 假時鐘往後兩天：進行中的現況超過 90 天才算過期（89＋2＝91）
  await db.exec("UPDATE fake_today SET d = d + 2");
  assertEquals((await db.query("SELECT 1 FROM contribution_auto_tasks_lineage_status() WHERE task_id LIKE '%" + L(2) + "%'")).rows.length, 1, "整表版已經看到過期");
  assertEquals(await n(db, `SELECT count(*) AS v FROM dispatch_gaps WHERE arm = 'lineage_status' AND scope_key = 'lineage:${L(2)}' AND closed_at IS NULL`), 0, "沒有事件之前常駐表還沒追上");
  await db.exec("SELECT dispatch_gap_date_flip_roster()");
  await assertSynced(db, "日期翻轉之後", ["lineage_status", "lineage_events"]);
  assertEquals(await n(db, `SELECT count(*) AS v FROM dispatch_gaps WHERE arm = 'lineage_status' AND scope_key = 'lineage:${L(2)}' AND closed_at IS NULL`), 1);
  // payload 的 today 也跟著換
  assert((await gapsOf(db, "lineage_status")).includes(await one<string>(db, "SELECT (d)::TEXT AS v FROM fake_today")));
  await db.close();
});

// ───────────────────────── G 還原驗證 ─────────────────────────
Deno.test("G1 還原驗證：拿掉本批的觸發器，對應臂的常駐表會落後於整表版", async () => {
  const cases: { drop: string; on: string; act: string; arm: string }[] = [
    { drop: "trg_dispatch_gap_cb_policy_dupe_reviews", on: "policy_dupe_reviews", arm: "policy_dup",
      act: `INSERT INTO policy_dupe_reviews (politician_id, fingerprint) SELECT (target->>'politician_id')::UUID, target->>'fingerprint' FROM contribution_auto_tasks_policy_dup()` },
    { drop: "trg_dispatch_gap_cb_lineage_statuses", on: "lineage_statuses", arm: "lineage_status",
      act: `INSERT INTO lineage_statuses (lineage_id, phase, text, as_of, source_url) VALUES ('${L(1)}', 'completed', '臺北市脈絡一完成的現況', CURRENT_DATE - 1, 'https://s')` },
    { drop: "trg_dispatch_gap_cb_lineage_events", on: "lineage_events", arm: "lineage_events",
      act: `INSERT INTO lineage_events (lineage_id, occurred_on) VALUES ('${L(1)}', CURRENT_DATE - 1)` },
    { drop: "trg_dispatch_gap_cb_lineage_stances", on: "lineage_stances", arm: "lineage_stances",
      act: `INSERT INTO lineage_stances (lineage_id, politician_id) VALUES ('${L(1)}', '${U(1)}')` },
    { drop: "trg_dispatch_gap_cb_lineage_participants", on: "lineage_participants", arm: "lineage_stances",
      act: `INSERT INTO lineage_participants (lineage_id, politician_id) VALUES ('${L(1)}', '${U(3)}')` },
    { drop: "trg_dispatch_gap_cb_lineages", on: "lineages", arm: "lineage_status",
      act: `UPDATE lineages SET title = '臺北市脈絡一改名' WHERE id = '${L(1)}'` },
    { drop: "trg_dispatch_gap_cb_lineage_settings", on: "lineage_settings", arm: "lineage_events",
      act: `UPDATE lineage_settings SET dispatch_start_on = CURRENT_DATE + 3` },
    { drop: "trg_dispatch_gap_cb_task_checks_lineage_ins", on: "task_checks", arm: "lineage_events",
      act: `INSERT INTO task_checks (task_id, outcome) SELECT task_id, 'not_found' FROM contribution_auto_tasks_lineage_events() LIMIT 1` },
    { drop: "trg_dispatch_gap_cb_contributions_b4_ins", on: "contributions", arm: "lineage_stances",
      act: `INSERT INTO contributions (contribution_type, status, payload) VALUES ('lineage_stance', 'pending', '{"lineage_id": "${L(1)}"}')` },
    { drop: "trg_dispatch_gap_cb_policies", on: "policies", arm: "lineage_status",
      act: `UPDATE policies SET removed_at = now() WHERE id = '${U(204)}'` },
    { drop: "trg_dispatch_gap_cb_politician_elections", on: "politician_elections", arm: "lineage_stances",
      act: `UPDATE politician_elections SET candidacy_status = 'not_elected' WHERE politician_id = '${U(1)}'` },
    { drop: "trg_dispatch_gap_cb_elections", on: "elections", arm: "lineage_status",
      act: `UPDATE elections SET election_date = CURRENT_DATE + 5 WHERE id = 2026` },
  ];
  for (const c of cases) {
    const db = await loadMigrated();
    await db.exec("SELECT dispatch_gap_drain(1000)");
    await db.exec(`DROP TRIGGER ${c.drop} ON ${c.on}`);
    await db.exec(c.act);
    await db.exec("SELECT dispatch_gap_drain(1000)");
    const a = ARMS.find((x) => x.arm === c.arm)!;
    assert((await gapsOf(db, c.arm)) !== (await fullOf(db, a.full, c.arm)), `${c.drop} 拿掉後 ${c.arm} 應落後`);
    await db.close();
  }
});
