/**
 * 整批臂切 live 第三批（migration 20261130210000_live_arms_batch3.sql）守門。
 * deadline_due／policy_elements／regional_stats_missing／withdrawn_filing／career_sources。
 *
 * 「同庫並排比對」：五支的整表版就是臂函式本身（舊版）；按鍵版與整表版對同一份資料逐列比。
 *   A 文字層：按鍵版拿掉 [KEY] 行後與臂函式一字不差；臂函式沒被後面的遷移蓋掉；tail 對五支已有 live 二段式；
 *     觸發器函式保留第一批的所有入列；檔頭有回滾與每日呼叫量；觸發器在自我檢查之後
 *   B 並排比對：按鍵版取任意鍵子集＝整表版同樣過濾
 *   C 守門：非 live 時照算、live 時臂函式不執行（tail 的 NOT EXISTS 寫法）
 *   D 遷移：對帳後切 live、開著的列數＝即時筆數；觸發器全掛上
 *   E 事件：逐步改資料，每步 drain 之後常駐表＝整表版逐列相同（事件版與整批重跑一致）
 *   F 日期翻轉：投票日、公報上架日、達成期限日前後補事件；離得很遠什麼都不補
 *   G 還原驗證：拿掉本批的觸發器，對應臂的常駐表會落後於整表版
 */
import { assert, assertEquals } from "jsr:@std/assert@1";
import { PGlite } from "npm:@electric-sql/pglite@0.2.17";
import { fnText } from "./arms-pglite.ts";

const MIGRATIONS = new URL("../../migrations/", import.meta.url);
const read = async (name: string) => (await Deno.readTextFile(new URL(name, MIGRATIONS))).replace(/\r\n/g, "\n");
const noComments = (s: string) => s.split("\n").filter((l) => !l.trim().startsWith("--")).join("\n");

const MIG_NAME = "20261130210000_live_arms_batch3.sql";
const B1_NAME = "20261130105000_live_arms_batch1_candidate_basics.sql";
const PR1 = await read("20261126170000_dispatch_gaps_phase0.sql");
const PR2 = await read("20261126180000_dispatch_gaps_phase0b.sql");
const SAMPLE = await read("20261127044115_dispatch_gap_compare_diff_sample.sql");
const SET_MODE = fnText(await read("20261128070000_roster_helper_live.sql"), "dispatch_gap_set_mode");
const B1 = await read(B1_NAME);
const B2_NAME = "20261130190000_live_arms_batch2.sql";
const B2 = await read(B2_NAME);
const MIG = await read(MIG_NAME);

/** 五支臂：臂名、臂函式（＝整表版）、按鍵版、鍵前綴 */
const ARMS = [
  { arm: "deadline_due", full: "contribution_auto_tasks_deadline_due", keyed: "dispatch_gap_recompute_deadline_due" },
  { arm: "policy_elements", full: "contribution_auto_tasks_policy_elements", keyed: "dispatch_gap_recompute_policy_elements" },
  { arm: "regional_stats_missing", full: "contribution_auto_tasks_regional_stats_missing", keyed: "dispatch_gap_recompute_regional_stats_missing" },
  { arm: "withdrawn_filing", full: "contribution_auto_tasks_withdrawn_filing", keyed: "dispatch_gap_recompute_withdrawn_filing" },
  { arm: "career_sources", full: "contribution_auto_tasks_career_sources", keyed: "dispatch_gap_recompute_career_sources" },
];
const B1_ARMS = ["policy_missing", "profile_gap", "policy_validity", "policy_election_missing"].map((a) => `raw:${a}`);
const B2_ARMS = ["raw:candidacy_source_missing", "raw:candidate_status_stale", "not_running", "mayor_policies"];
const ARM_NAMES = [...B1_ARMS, ...B2_ARMS, ...ARMS.map((a) => a.arm)];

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
const NR_FN = await latestBefore("contribution_auto_tasks_not_running", MIG_NAME);
const MP_FN = await latestBefore("contribution_auto_tasks_mayor_policies", MIG_NAME);
const ARM_FNS = new Map<string, string>();
for (const a of ARMS) ARM_FNS.set(a.arm, (await latestBefore(a.full, MIG_NAME)).text);

// ───────────────────────── A 文字層 ─────────────────────────
Deno.test("A1 按鍵版拿掉 [KEY] 行、換回函式名＝臂函式最後一版逐字相同；各恰一行鍵過濾", () => {
  for (const a of ARMS) {
    const keyed = fnText(MIG, a.keyed);
    assertEquals(keyed.split("-- [KEY]").length - 1, 1, `${a.arm} 按鍵版恰一行鍵過濾`);
    const stripped = keyed.split("\n").filter((l) => !l.includes("-- [KEY]")).join("\n")
      .replace(`${a.keyed}(p_keys TEXT[])`, `${a.full}()`);
    assertEquals(stripped, ARM_FNS.get(a.arm), `${a.arm} 按鍵版與臂函式本體不同`);
  }
});

Deno.test("A2 本支檔名最大之前沒有別的遷移改過這五支臂；之後的遷移也不能改（改了要連按鍵版一起改）", async () => {
  const names: string[] = [];
  for await (const e of Deno.readDir(MIGRATIONS)) if (e.isFile && e.name.endsWith(".sql")) names.push(e.name);
  for (const n of names.sort().filter((x) => x > MIG_NAME)) {
    const s = await read(n);
    for (const a of ARMS) {
      assert(!s.includes(`CREATE OR REPLACE FUNCTION ${a.full}(`), `${n} 改了 ${a.full}，要連 ${a.keyed} 一起改`);
    }
  }
});

Deno.test("A3 檔頭：lock_timeout 10s、不新增排程、寫明回滾與每日呼叫量；登記五列、觸發器名稱齊全、觸發器在自我檢查之後", () => {
  const code = noComments(MIG);
  assert(code.includes("SET LOCAL lock_timeout = '10s';"));
  assert(MIG.includes("回滾（") && MIG.includes("每日呼叫量變化：0"));
  assert(!/cron\.schedule|net\.http_/i.test(code), "不新增排程或對外呼叫");
  for (const a of ARMS) {
    assert(code.includes(`'${a.arm}', '${a.full}()', '${a.keyed}(text[])'`), `${a.arm} 登記`);
  }
  assertEquals(code.split("dispatch_gap_set_mode(v_arm, 'live'").length - 1, 5);
  for (const t of ["elections", "verification_sources", "admin_divisions", "regional_stats", "politician_careers", "career_refs_ins", "career_refs_upd",
    "career_refs_del", "politicians", "politician_elections", "policies", "policy_elements", "tracking_logs", "contributions_b3_ins",
    "contributions_b3_upd", "contributions_b3_del"]) {
    assert(code.includes(`CREATE TRIGGER trg_dispatch_gap_cb_${t}\n`), `缺觸發器 ${t}`);
  }
  assert(code.indexOf("CREATE TRIGGER") > code.indexOf("第三批切 live 後總表輸出"));
  assertEquals(code.split("CREATE OR REPLACE FUNCTION dispatch_gap_on_change_cb()").length - 1, 1);
  assert(!/CREATE OR REPLACE FUNCTION dispatch_gap_on_change_cb\d/.test(code));
});

Deno.test("A4 擴充後的觸發器函式保留第一批的每一行入列；日期翻轉函式保留前一版的每一行", () => {
  const b1cb = fnText(B2, "dispatch_gap_on_change_cb");
  const newCb = fnText(MIG, "dispatch_gap_on_change_cb");
  for (const l of b1cb.split("\n").filter((x) => x.includes("dispatch_gap_enqueue("))) {
    assert(newCb.includes(l.trim()), `觸發器函式少了第一批的這行：${l.trim()}`);
  }
  const b1flip = fnText(B2, "dispatch_gap_date_flip_roster");
  const newFlip = fnText(MIG, "dispatch_gap_date_flip_roster");
  for (const l of b1flip.split("\n").filter((x) => x.includes("dispatch_gap_enqueue_reg("))) {
    assert(newFlip.includes(l.trim()), `日期翻轉少了前一版的這行：${l.trim()}`);
  }
});

Deno.test("A5 總表 tail 對五支已有 live 二段式（臂函式在 live 時整支不執行、改讀常駐表）", async () => {
  const tail = (await latestBefore("contribution_auto_tasks_arms_tail", MIG_NAME)).text;
  for (const a of ["policy_elements", "career_sources", "withdrawn_filing", "regional_stats_missing"]) {
    assert(tail.includes(`FROM contribution_auto_tasks_${a}() t WHERE NOT EXISTS (SELECT 1 FROM live_arms l WHERE l.arm = '${a}')`), `${a} 的 tail 分支`);
  }
  assert(tail.includes("WHERE NOT EXISTS (SELECT 1 FROM live_arms l WHERE l.arm = 'deadline_due')"), "deadline_due 的 CTE 二段式");
  assert(tail.includes("FROM dispatch_gap_rows_all() g"));
});

// ───────────────────────── 環境 ─────────────────────────
const CANDIDACY_READ = await read("20261006220000_candidacy_read_side.sql");
const ROSTER_MS = await read("20261008160000_roster_milestones.sql");
const REGSTAT = await read("20261009240000_regional_stats.sql");
const ENV = `
CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
CREATE TABLE fake_today (d DATE NOT NULL);
INSERT INTO fake_today VALUES ('2026-10-01');
CREATE FUNCTION activity_today(p_tz TEXT DEFAULT 'Asia/Taipei') RETURNS DATE LANGUAGE sql STABLE AS $$ SELECT d FROM fake_today $$;
CREATE TABLE elections (id INTEGER PRIMARY KEY, election_date DATE, election_reason TEXT, bulletin_hint TEXT, bulletin_published_on DATE);
CREATE TABLE regions (id SERIAL PRIMARY KEY, region TEXT);
CREATE TABLE politicians (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), name TEXT, party TEXT, region TEXT, birth_year INTEGER, current_position TEXT, avatar_url TEXT, merged_into UUID);
CREATE TABLE politician_elections (id SERIAL PRIMARY KEY, politician_id UUID, election_id INTEGER, election_type TEXT, candidacy_status TEXT, region_id INTEGER, source_note TEXT, verified BOOLEAN DEFAULT FALSE, withdrawn_after_filing BOOLEAN);
CREATE TABLE policies (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), politician_id UUID, title TEXT, status TEXT, origin TEXT, election_id INTEGER, proposed_date DATE, removed_at TIMESTAMPTZ, category TEXT, progress INTEGER NOT NULL DEFAULT 0);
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

/** 五支的臂函式（最後一版原文）：只在需要它們的測試裡裝進去 */
const ARM_SQL = ARMS.map((a) => ARM_FNS.get(a.arm)!).join("\n");
const KEYED_SQL = ARMS.map((a) => fnText(MIG, a.keyed)).join("\n");

async function freshDb(): Promise<PGlite> {
  const db = new PGlite();
  await db.exec(ENV);
  await db.exec(PR1);
  await db.exec(SAMPLE);
  await db.exec(ARM_SQL);
  return db;
}

const one = async <T = unknown>(db: PGlite, sql: string) => (await db.query<{ v: T }>(sql)).rows[0]?.v;
const n = async (db: PGlite, sql: string) => Number(await one(db, sql));
const U = (k: number) => `00000000-0000-0000-0000-${String(k).padStart(12, "0")}`;

/**
 * 固定母體（日期都相對於資料庫的今天，因為五支臂讀 CURRENT_DATE）。2026 這一屆兩天前投完。
 * 逐筆註明會開哪一支
 */
const FIXTURE = `
INSERT INTO elections (id, election_date, election_reason) VALUES (2022, '2022-11-26', 'regular'), (2026, CURRENT_DATE - 2, 'regular');
INSERT INTO regions (region) VALUES ('臺北市'), ('花蓮縣');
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
INSERT INTO policies (id, politician_id, title, status, election_id, category) VALUES
 ('${U(101)}', '${U(1)}', '甲的政見', 'In Progress', 2026, '交通'),
 ('${U(102)}', '${U(2)}', '乙的政見', 'In Progress', 2026, '教育'),
 ('${U(103)}', '${U(3)}', '丙的政見', 'In Progress', 2026, '產業');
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
`;

const migFns = () => KEYED_SQL;

// ───────────────────────── B 並排比對 ─────────────────────────
Deno.test("B1 母體固定：各臂的開題名單與預期一致", async () => {
  const db = await freshDb();
  await db.exec(FIXTURE);
  const ids = async (fn: string) => (await db.query<{ k: string }>(`SELECT task_id AS k FROM ${fn}() ORDER BY 1`)).rows.map((r) => r.k.split(":").pop()!);
  assertEquals(await ids("contribution_auto_tasks_deadline_due"), [U(101)]);
  assertEquals(await ids("contribution_auto_tasks_policy_elements"), [U(101)]);
  assertEquals((await ids("contribution_auto_tasks_regional_stats_missing")).sort(), ["10015", "63000010"]);
  assertEquals((await ids("contribution_auto_tasks_withdrawn_filing")).length, 1);
  assertEquals(await ids("contribution_auto_tasks_career_sources"), [U(6)]);
  await db.close();
});

Deno.test("B2 按鍵版：任意鍵子集＝整表版同樣過濾；不認得的鍵與空陣列回 0 列", async () => {
  const db = await freshDb();
  await db.exec(FIXTURE);
  await db.exec(migFns());
  for (const a of ARMS) {
    const full = `${a.full}()`;
    const all = (await db.query<{ k: string }>(`SELECT task_id AS k FROM ${full}`)).rows.map((r) => r.k);
    assert(all.length > 0, `${a.arm} 母體要有輸出`);
    const subsets = all.length > 1 ? [all, all.slice(0, 1), all.slice(1)] : [all];
    for (const ks of subsets) {
      const arr = `ARRAY[${ks.map((k) => `'${k}'`).join(",")}]::TEXT[]`;
      const keyedQ = `SELECT * FROM ${a.keyed}(${arr})`;
      const fullQ = `SELECT * FROM ${full} f WHERE f.task_id = ANY (${arr})`;
      assertEquals(await n(db, `SELECT count(*) AS v FROM (${keyedQ} EXCEPT ${fullQ}) x`), 0, `${a.keyed} 多出列`);
      assertEquals(await n(db, `SELECT count(*) AS v FROM (${fullQ} EXCEPT ${keyedQ}) x`), 0, `${a.keyed} 缺列`);
    }
    assertEquals(await n(db, `SELECT count(*) AS v FROM ${a.keyed}(ARRAY['x']::TEXT[])`), 0);
    assertEquals(await n(db, `SELECT count(*) AS v FROM ${a.keyed}(ARRAY[]::TEXT[])`), 0);
  }
  await db.close();
});

// ───────────────────────── C 守門讓臂函式不跑 ─────────────────────────
Deno.test("C1 tail 的 NOT EXISTS live 寫法：live 時臂函式不執行，非 live 時照算", async () => {
  const db = await freshDb();
  await db.exec(FIXTURE);
  for (const a of ARMS) {
    const q = `SELECT t.* FROM ${a.full}() t WHERE NOT EXISTS (SELECT 1 FROM dispatch_gap_arms l WHERE l.arm = '${a.arm}' AND l.mode = 'live')`;
    const planOf = async () => (await db.query<Record<string, string>>(`EXPLAIN (ANALYZE, COSTS OFF, TIMING OFF) ${q}`)).rows.map((r) => Object.values(r)[0]).join("\n");
    assert((await db.query(q)).rows.length > 0, `${a.arm} 非 live 要有輸出`);
    await db.exec(`UPDATE dispatch_gap_arms SET mode = 'live' WHERE arm = '${a.arm}'`);
    assertEquals((await db.query(q)).rows.length, 0);
    assert(/never executed|One-Time Filter/.test(await planOf()), `${a.arm} live 時臂函式不該執行`);
    await db.exec(`UPDATE dispatch_gap_arms SET mode = 'off' WHERE arm = '${a.arm}'`);
  }
  await db.close();
});

// ───────────────────────── D 遷移與 E 事件 ─────────────────────────
async function migratedDb(): Promise<PGlite> {
  const db = await freshDb();
  await db.exec(FIXTURE);
  await db.exec("SET check_function_bodies = off");
  await db.exec(B1);
  await db.exec(B2);
  await db.exec(MIG);
  return db;
}
const gapsOf = async (db: PGlite, arm: string) =>
  JSON.stringify((await db.query(`SELECT gap_key, payload FROM dispatch_gaps WHERE arm = '${arm}' AND closed_at IS NULL ORDER BY gap_key`)).rows);
const fullOf = async (db: PGlite, full: string) =>
  JSON.stringify((await db.query(`SELECT task_id AS gap_key, to_jsonb(t) - 'task_id' - 'arm' - 'opened_by' AS payload FROM ${full} t ORDER BY task_id`)).rows);
/** drain 之後五支臂的常駐表＝整表版逐列相同（事件版與整批重跑一致） */
async function assertSynced(db: PGlite, step: string) {
  await db.exec("SELECT dispatch_gap_drain(1000)");
  assertEquals(await n(db, "SELECT count(*) AS v FROM dispatch_gap_events WHERE processed_at IS NULL"), 0, `${step}：事件沒消化完`);
  for (const a of ARMS) assertEquals(await gapsOf(db, a.arm), await fullOf(db, `${a.full}()`), `${step}：${a.arm} 事件版與整表版不一致`);
  // 第二批四支臂也要維持同步（本批重寫了兩批共用的觸發器函式，不能把第二批的入列弄丟）
  for (const [arm, full] of [["raw:candidacy_source_missing", "dispatch_gap_full_raw_candidacy_source_missing()"], ["raw:candidate_status_stale", "dispatch_gap_full_raw_candidate_status_stale()"],
    ["not_running", "contribution_auto_tasks_not_running()"], ["mayor_policies", "contribution_auto_tasks_mayor_policies()"]]) {
    assertEquals(await gapsOf(db, arm), await fullOf(db, full), `${step}：${arm}（第二批）事件版與整表版不一致`);
  }
}
const openN = (db: PGlite, arm: string, key: string) => n(db, `SELECT count(*) AS v FROM dispatch_gaps WHERE arm = '${arm}' AND gap_key = '${key}' AND closed_at IS NULL`);
const peId = (db: PGlite, pol: number) => n(db, `SELECT id AS v FROM politician_elections WHERE politician_id = '${U(pol)}' AND election_id = 2026 ORDER BY id LIMIT 1`);
const ddKey = (k: number) => `auto:deadline_due:${U(k)}`;
const peKey = (k: number) => `auto:policy_elements_missing:${U(k)}`;
const wfKey = (id: number) => `auto:not_running_recheck:filing:${id}`;
const csKey = (k: number) => `auto:profile_detail_gap:sources:${U(k)}`;

Deno.test("D1 遷移：五支切 live、開著的列數＝即時筆數、觸發器共 28 支（第一批 9 支、第二批 7 支、本批 12 支）", async () => {
  const db = await migratedDb();
  for (const a of ARMS) assertEquals(await one(db, `SELECT mode AS v FROM dispatch_gap_arms WHERE arm = '${a.arm}'`), "live");
  await assertSynced(db, "遷移後");
  const trg = (await db.query<{ t: string }>("SELECT DISTINCT tgname AS t FROM pg_trigger WHERE tgname LIKE 'trg_dispatch_gap_cb_%' ORDER BY 1")).rows.map((r) => r.t);
  assertEquals(trg.length, 28);
  assertEquals(await n(db, "SELECT count(*) AS v FROM dispatch_gaps WHERE arm = 'regional_stats_missing' AND closed_at IS NULL"), 2);
  assertEquals(await n(db, "SELECT count(*) AS v FROM dispatch_gaps WHERE arm = 'career_sources' AND closed_at IS NULL"), 1);
  await db.close();
});

Deno.test("E1 事件逐步（deadline_due、policy_elements）：政見、要素、追蹤紀錄、人物、參選結果、等票交件、出處、規則、選舉日期；每步 drain 後與整批重跑一致", async () => {
  const db = await migratedDb();
  // 新政見加期限要素
  await db.exec(`INSERT INTO policies (id, politician_id, title, status, election_id, category) VALUES ('${U(111)}', '${U(1)}', '甲第二條', 'Proposed', 2026, '教育')`);
  await assertSynced(db, "新增政見");
  assertEquals(await openN(db, "policy_elements", peKey(111)), 1);
  await db.exec(`INSERT INTO policy_elements (policy_id, element, stated, text, deadline_date, source_url, source_locator) VALUES ('${U(111)}', 'deadline', true, '到期', CURRENT_DATE - 3, 'https://d/111', 'p1')`);
  await assertSynced(db, "加期限要素");
  assertEquals(await openN(db, "deadline_due", ddKey(111)), 1);
  // 追蹤紀錄：期限日之後有紀錄就不問
  await db.exec(`INSERT INTO tracking_logs (policy_id, date) VALUES ('${U(111)}', CURRENT_DATE - 1)`);
  await assertSynced(db, "加追蹤紀錄");
  assertEquals(await openN(db, "deadline_due", ddKey(111)), 0);
  await db.exec(`DELETE FROM tracking_logs WHERE policy_id = '${U(111)}'`);
  await assertSynced(db, "刪追蹤紀錄");
  assertEquals(await openN(db, "deadline_due", ddKey(111)), 1);
  await db.exec(`INSERT INTO tracking_logs (policy_id, date) VALUES ('${U(111)}', CURRENT_DATE - 9)`);
  await assertSynced(db, "加期限日之前的追蹤紀錄（不算）");
  assertEquals(await openN(db, "deadline_due", ddKey(111)), 1);
  await db.exec(`UPDATE tracking_logs SET date = CURRENT_DATE - 1 WHERE policy_id = '${U(111)}'`);
  await assertSynced(db, "追蹤紀錄改日期");
  assertEquals(await openN(db, "deadline_due", ddKey(111)), 0);
  await db.exec(`DELETE FROM tracking_logs WHERE policy_id = '${U(111)}'`);
  // 狀態、進度、移除
  await db.exec(`UPDATE policies SET status = 'Achieved' WHERE id = '${U(111)}'`);
  await assertSynced(db, "政見達成");
  assertEquals(await openN(db, "deadline_due", ddKey(111)), 0);
  await db.exec(`UPDATE policies SET status = 'In Progress', progress = 40 WHERE id = '${U(111)}'`);
  await assertSynced(db, "改回進行中並改進度");
  assert((await gapsOf(db, "deadline_due")).includes('"progress":40'));
  await db.exec(`UPDATE policies SET removed_at = now() WHERE id = '${U(111)}'`);
  await assertSynced(db, "移除政見");
  await db.exec(`UPDATE policies SET removed_at = NULL WHERE id = '${U(111)}'`);
  await assertSynced(db, "取消移除");
  // 要素：期限日改到未來、改文字、改成沒寫
  await db.exec(`UPDATE policy_elements SET deadline_date = CURRENT_DATE + 30 WHERE policy_id = '${U(111)}'`);
  await assertSynced(db, "期限改到未來");
  assertEquals(await openN(db, "deadline_due", ddKey(111)), 0);
  await db.exec(`UPDATE policy_elements SET deadline_date = CURRENT_DATE - 3, text = '改過的期限' WHERE policy_id = '${U(111)}'`);
  await assertSynced(db, "期限改回並改文字");
  assert((await gapsOf(db, "deadline_due")).includes("改過的期限"));
  await db.exec(`INSERT INTO policy_elements (policy_id, element, stated, text, deadline_date, source_url, source_locator) VALUES ('${U(101)}', 'target', true, '目標', NULL, 'https://t/101', 'p1')`);
  await assertSynced(db, "補數值目標要素");
  assert(!(await gapsOf(db, "policy_elements")).includes('"target"]'));
  await db.exec(`DELETE FROM policy_elements WHERE policy_id = '${U(103)}' AND element = 'funding'`);
  await assertSynced(db, "刪財源要素");
  assertEquals(await openN(db, "policy_elements", peKey(103)), 1);
  // 人物：改名、政黨、縣市、併入
  await db.exec(`UPDATE politicians SET name = '甲改名', party = '乙黨', region = '花蓮縣' WHERE id = '${U(1)}'`);
  await assertSynced(db, "人物改名、政黨、縣市");
  assert((await gapsOf(db, "deadline_due")).includes("甲改名") && (await gapsOf(db, "policy_elements")).includes("乙黨"));
  await db.exec(`UPDATE politicians SET merged_into = '${U(2)}' WHERE id = '${U(1)}'`);
  await assertSynced(db, "人物併入別人");
  assertEquals(await openN(db, "deadline_due", ddKey(101)), 0);
  await db.exec(`UPDATE politicians SET merged_into = NULL WHERE id = '${U(1)}'`);
  await assertSynced(db, "取消併入");
  // 參選結果：落選／當選
  const p1 = await peId(db, 1);
  await db.exec(`UPDATE politician_elections SET candidacy_status = 'not_elected' WHERE id = ${p1}`);
  await assertSynced(db, "甲改成落選");
  assertEquals(await openN(db, "policy_elements", peKey(101)), 0);
  assertEquals(await openN(db, "deadline_due", ddKey(101)), 0);
  await db.exec(`UPDATE politician_elections SET candidacy_status = 'elected', election_type = '縣市議員', region_id = 2 WHERE id = ${p1}`);
  await assertSynced(db, "甲改回當選、換選舉別與縣市");
  assert((await gapsOf(db, "policy_elements")).includes("縣市議員"));
  await db.exec(`UPDATE politician_elections SET candidacy_status = 'withdrawn' WHERE politician_id = '${U(3)}'`);
  await assertSynced(db, "丙退選");
  assertEquals(await openN(db, "deadline_due", ddKey(103)), 0);
  await db.exec(`UPDATE politician_elections SET candidacy_status = 'elected' WHERE politician_id = '${U(3)}'`);
  await assertSynced(db, "丙當選");
  // 等票的 policy_elements 交件：新增、改狀態、刪除
  await db.exec(`INSERT INTO contributions (id, contribution_type, status, payload) VALUES ('${U(901)}', 'policy_elements', 'pending', '{"policy_id": "${U(101)}"}')`);
  await assertSynced(db, "新增等票交件");
  assertEquals(await openN(db, "policy_elements", peKey(101)), 0);
  await db.exec(`UPDATE contributions SET status = 'rejected' WHERE id = '${U(901)}'`);
  await assertSynced(db, "交件被退");
  assertEquals(await openN(db, "policy_elements", peKey(101)), 1);
  await db.exec(`UPDATE contributions SET status = 'apply_failed' WHERE id = '${U(901)}'`);
  await assertSynced(db, "交件套用失敗重試中");
  assertEquals(await openN(db, "policy_elements", peKey(101)), 0);
  await db.exec(`DELETE FROM contributions WHERE id = '${U(901)}'`);
  await assertSynced(db, "刪交件");
  // 主要出處
  await db.exec(`INSERT INTO sources (url) VALUES ('https://primary/101')`);
  await db.exec(`INSERT INTO source_refs (target_table, target_id, role, source_id) VALUES ('policies', '${U(101)}', 'primary', 2)`);
  await assertSynced(db, "掛主要出處");
  assert((await gapsOf(db, "policy_elements")).includes("https://primary/101"));
  await db.exec(`DELETE FROM source_refs WHERE target_table = 'policies'`);
  await assertSynced(db, "拿掉主要出處");
  // 規則 params
  await db.exec(`INSERT INTO activity_rules (activity, params) VALUES ('policy_elements', '{"elements":["target"],"election_ids":[2026]}')`);
  await assertSynced(db, "規則只派數值目標");
  await db.exec(`UPDATE activity_rules SET params = '{"elements":["target","deadline","funding"],"election_ids":[2022]}' WHERE activity = 'policy_elements'`);
  await assertSynced(db, "規則改只派 2022");
  assertEquals(await n(db, "SELECT count(*) AS v FROM dispatch_gaps WHERE arm = 'policy_elements' AND closed_at IS NULL"), 0);
  await db.exec(`DELETE FROM activity_rules WHERE activity = 'policy_elements'`);
  await assertSynced(db, "刪規則");
  // 縣市改名、公報、選舉日期
  await db.exec("UPDATE regions SET region = '台北市' WHERE id = 1");
  await assertSynced(db, "縣市改名");
  await db.exec("UPDATE elections SET bulletin_hint = 'https://bulletin/hint', bulletin_published_on = CURRENT_DATE - 1 WHERE id = 2026");
  await assertSynced(db, "公報入口上架");
  assert((await gapsOf(db, "policy_elements")).includes("https://bulletin/hint"));
  await db.exec("UPDATE elections SET election_date = CURRENT_DATE + 5 WHERE id = 2026");
  await assertSynced(db, "投票日改到未來");
  assertEquals(await n(db, "SELECT count(*) AS v FROM dispatch_gaps WHERE arm = 'policy_elements' AND closed_at IS NULL"), 0);
  await db.exec("UPDATE elections SET election_date = CURRENT_DATE - 2 WHERE id = 2026");
  await assertSynced(db, "投票日改回");
  await db.exec(`DELETE FROM policies WHERE id = '${U(111)}'`);
  await assertSynced(db, "刪政見");
  await db.close();
});

Deno.test("E2 事件逐步（regional_stats_missing）：統計、行政區、等票交件、規則；每步 drain 後與整批重跑一致", async () => {
  const db = await migratedDb();
  const k = (c: string) => `auto:regional_stat_missing:${c}`;
  await db.exec(`INSERT INTO regional_stats (admin_code, stat_key, year, value) VALUES ('10015', 'population', 2024, 1)`);
  await assertSynced(db, "補一個指標");
  for (const [key, y] of [["area_km2", 2020], ["budget_expenditure", 2023], ["aging_rate", 2024]] as const) {
    await db.exec(`INSERT INTO regional_stats (admin_code, stat_key, year, value) VALUES ('10015', '${key}', ${y}, 1)`);
    await assertSynced(db, `補 ${key}`);
  }
  assertEquals(await openN(db, "regional_stats_missing", k("10015")), 0);
  await db.exec(`UPDATE regional_stats SET year = 2019 WHERE admin_code = '10015' AND stat_key = 'area_km2'`);
  await assertSynced(db, "面積年度太舊");
  assertEquals(await openN(db, "regional_stats_missing", k("10015")), 1);
  await db.exec(`DELETE FROM regional_stats WHERE admin_code = '10015' AND stat_key = 'area_km2'`);
  await assertSynced(db, "刪面積");
  // 等票交件（粒度是行政區加指標）
  await db.exec(`INSERT INTO contributions (id, contribution_type, status, payload) VALUES ('${U(902)}', 'regional_stat', 'pending', '{"admin_code": "10015", "stat_key": "area_km2"}')`);
  await assertSynced(db, "新增等票交件");
  assertEquals(await openN(db, "regional_stats_missing", k("10015")), 0);
  await db.exec(`UPDATE contributions SET status = 'rejected' WHERE id = '${U(902)}'`);
  await assertSynced(db, "交件被退");
  assertEquals(await openN(db, "regional_stats_missing", k("10015")), 1);
  await db.exec(`UPDATE contributions SET status = 'verified' WHERE id = '${U(902)}'`);
  await assertSynced(db, "交件改已驗證");
  await db.exec(`DELETE FROM contributions WHERE id = '${U(902)}'`);
  await assertSynced(db, "刪交件");
  // 行政區
  await db.exec(`INSERT INTO admin_divisions (code, level, county, town) VALUES ('10015020', 'town', '花蓮縣', '新城鄉')`);
  await assertSynced(db, "新增鄉鎮");
  assertEquals(await openN(db, "regional_stats_missing", k("10015020")), 1);
  await db.exec(`UPDATE admin_divisions SET town = '新城鄉改名' WHERE code = '10015020'`);
  await assertSynced(db, "鄉鎮改名");
  assert((await gapsOf(db, "regional_stats_missing")).includes("新城鄉改名"));
  await db.exec(`INSERT INTO admin_divisions (code, level, county, town) VALUES ('10015999', 'village', '花蓮縣', '某村')`);
  await assertSynced(db, "新增村里（不派）");
  await db.exec(`DELETE FROM admin_divisions WHERE code = '10015020'`);
  await assertSynced(db, "刪鄉鎮");
  // 規則
  await db.exec(`INSERT INTO activity_rules (activity, params) VALUES ('regional_stats_missing', '{"min_year":{"population":2030}}')`);
  await assertSynced(db, "規則只看人口且年度很新");
  await db.exec(`UPDATE activity_rules SET params = '{"min_year":{"population":2010}}' WHERE activity = 'regional_stats_missing'`);
  await assertSynced(db, "規則年度放寬");
  await db.exec(`DELETE FROM activity_rules WHERE activity = 'regional_stats_missing'`);
  await assertSynced(db, "刪規則");
  await db.close();
});

Deno.test("E3 事件逐步（withdrawn_filing）：旗標、來源說明、人物、縣市名、投票日、名冊來源、等票更正與已核對回報；每步 drain 後與整批重跑一致", async () => {
  const db = await migratedDb();
  const p4 = await peId(db, 4);
  const p5 = await peId(db, 5);
  assertEquals(await openN(db, "withdrawn_filing", wfKey(p4)), 1);
  await db.exec(`UPDATE politician_elections SET withdrawn_after_filing = true WHERE id = ${p4}`);
  await assertSynced(db, "補旗標");
  assertEquals(await openN(db, "withdrawn_filing", wfKey(p4)), 0);
  await db.exec(`UPDATE politician_elections SET withdrawn_after_filing = NULL WHERE id = ${p4}`);
  await assertSynced(db, "旗標清空");
  assertEquals(await openN(db, "withdrawn_filing", wfKey(p4)), 1);
  await db.exec(`UPDATE politician_elections SET withdrawn_after_filing = NULL WHERE id = ${p5}`);
  await assertSynced(db, "戊旗標清空");
  assertEquals(await openN(db, "withdrawn_filing", wfKey(p5)), 1);
  await db.exec(`UPDATE politician_elections SET source_note = 'https://changed/5' WHERE id = ${p5}`);
  await assertSynced(db, "來源說明改了");
  assert((await gapsOf(db, "withdrawn_filing")).includes("https://changed/5"));
  await db.exec(`UPDATE politician_elections SET candidacy_status = 'filed' WHERE id = ${p5}`);
  await assertSynced(db, "戊不再退選");
  assertEquals(await openN(db, "withdrawn_filing", wfKey(p5)), 0);
  await db.exec(`UPDATE politician_elections SET candidacy_status = 'withdrawn', election_type = '縣市議員', region_id = 1 WHERE id = ${p5}`);
  await assertSynced(db, "戊又退選並改縣市");
  // 新的退選紀錄
  await db.exec(`INSERT INTO politician_elections (politician_id, election_id, election_type, candidacy_status, region_id) VALUES ('${U(8)}', 2026, '縣市議員', 'withdrawn', 2)`);
  await assertSynced(db, "新增退選紀錄");
  const p8 = await peId(db, 8);
  assertEquals(await openN(db, "withdrawn_filing", wfKey(p8)), 1);
  // 人物與縣市名
  await db.exec(`UPDATE politicians SET name = '丁改名', region = '花蓮縣' WHERE id = '${U(4)}'`);
  await assertSynced(db, "人物改名");
  assert((await gapsOf(db, "withdrawn_filing")).includes("丁改名"));
  await db.exec(`UPDATE politicians SET merged_into = '${U(2)}' WHERE id = '${U(4)}'`);
  await assertSynced(db, "人物併入");
  assertEquals(await openN(db, "withdrawn_filing", wfKey(p4)), 0);
  await db.exec(`UPDATE politicians SET merged_into = NULL WHERE id = '${U(4)}'`);
  await assertSynced(db, "取消併入");
  await db.exec("UPDATE regions SET region = '台北市' WHERE id = 1");
  await assertSynced(db, "縣市改名");
  // 官方名冊來源
  await db.exec(`INSERT INTO verification_sources (kind, status, list_url, provides, election_types, regions) VALUES ('cec', 'ok', 'https://roster/2', ARRAY['roster'], ARRAY['縣市議員'], ARRAY['台北市'])`);
  await assertSynced(db, "新增名冊來源");
  assert((await gapsOf(db, "withdrawn_filing")).includes("https://roster/2"));
  await db.exec(`UPDATE verification_sources SET status = 'broken' WHERE list_url = 'https://roster/2'`);
  await assertSynced(db, "名冊來源壞了");
  await db.exec(`DELETE FROM verification_sources WHERE list_url = 'https://roster/2'`);
  await assertSynced(db, "刪名冊來源");
  // 等票的更正
  await db.exec(`INSERT INTO contributions (id, contribution_type, status, payload) VALUES ('${U(903)}', 'correction', 'pending',
    '{"target_table": "politician_elections", "target_id": "${p4}", "field": "withdrawn_after_filing"}')`);
  await assertSynced(db, "新增等票更正");
  assertEquals(await openN(db, "withdrawn_filing", wfKey(p4)), 0);
  await db.exec(`UPDATE contributions SET status = 'rejected' WHERE id = '${U(903)}'`);
  await assertSynced(db, "更正被退");
  assertEquals(await openN(db, "withdrawn_filing", wfKey(p4)), 1);
  await db.exec(`DELETE FROM contributions WHERE id = '${U(903)}'`);
  await assertSynced(db, "刪更正");
  // 不重複查：已核對的 no_change 回報
  await db.exec(`INSERT INTO contributions (id, contribution_type, status, payload, task_id, applied_at) VALUES ('${U(904)}', 'no_change', 'pending',
    '{"outcome": "confirmed", "checked_urls": ["https://x"]}', 'auto:not_running_recheck:${p4}', now())`);
  await assertSynced(db, "新增 no_change（還沒套用）");
  await db.exec(`UPDATE contributions SET status = 'applied' WHERE id = '${U(904)}'`);
  await assertSynced(db, "no_change 套用");
  assert((await gapsOf(db, "withdrawn_filing")).includes("prior_not_on_roster"));
  assert((await gapsOf(db, "withdrawn_filing")).includes("https://x"));
  // 投票日
  await db.exec("UPDATE elections SET election_date = CURRENT_DATE + 7 WHERE id = 2026");
  await assertSynced(db, "投票日改到未來（換成沒投票的說明）");
  await db.exec("UPDATE elections SET election_date = CURRENT_DATE - 2 WHERE id = 2026");
  await assertSynced(db, "投票日改回");
  await db.exec(`DELETE FROM politician_elections WHERE id = ${p4}`);
  await assertSynced(db, "刪退選紀錄");
  assertEquals(await openN(db, "withdrawn_filing", wfKey(p4)), 0);
  await db.close();
});

Deno.test("E4 事件逐步（career_sources）：學經歷、出處、人物、等票交件；每步 drain 後與整批重跑一致", async () => {
  const db = await migratedDb();
  assertEquals(await openN(db, "career_sources", csKey(6)), 1);
  const careerId = (text: string) => n(db, `SELECT id AS v FROM politician_careers WHERE text = '${text}'`);
  // 補出處：經歷
  await db.exec(`INSERT INTO source_refs (target_table, target_id, role, source_id) VALUES ('politician_careers', '${await careerId("己的經歷")}', 'primary', 1)`);
  await assertSynced(db, "經歷補出處");
  assertEquals(await openN(db, "career_sources", csKey(6)), 0);
  await db.exec(`DELETE FROM source_refs WHERE target_table = 'politician_careers' AND target_id = '${await careerId("己的經歷")}'`);
  await assertSynced(db, "刪經歷的出處");
  assertEquals(await openN(db, "career_sources", csKey(6)), 1);
  // 更新出處指向別的學經歷
  await db.exec(`UPDATE source_refs SET target_id = '${await careerId("己的經歷")}' WHERE target_id = '${await careerId("己的學歷")}'`);
  await assertSynced(db, "出處改指到別項");
  assert((await gapsOf(db, "career_sources")).includes("己的學歷"));
  // 新增、改文字、換人、刪
  await db.exec(`INSERT INTO politician_careers (politician_id, kind, text, sort_order) VALUES ('${U(8)}', 'career', '辛的經歷', 1)`);
  await assertSynced(db, "辛新增經歷");
  assertEquals(await openN(db, "career_sources", csKey(8)), 1);
  await db.exec(`UPDATE politician_careers SET text = '辛改過的經歷' WHERE text = '辛的經歷'`);
  await assertSynced(db, "改經歷文字");
  assert((await gapsOf(db, "career_sources")).includes("辛改過的經歷"));
  await db.exec(`UPDATE politician_careers SET politician_id = '${U(7)}' WHERE text = '辛改過的經歷'`);
  await assertSynced(db, "經歷換人");
  assertEquals(await openN(db, "career_sources", csKey(8)), 0);
  assertEquals(await openN(db, "career_sources", csKey(7)), 1);
  await db.exec(`DELETE FROM politician_careers WHERE text = '辛改過的經歷'`);
  await assertSynced(db, "刪經歷");
  // 人物
  await db.exec(`UPDATE politicians SET name = '己改名', party = '丙黨', region = '花蓮縣' WHERE id = '${U(6)}'`);
  await assertSynced(db, "人物改名");
  assert((await gapsOf(db, "career_sources")).includes("己改名"));
  await db.exec(`UPDATE politicians SET merged_into = '${U(2)}' WHERE id = '${U(6)}'`);
  await assertSynced(db, "人物併入");
  assertEquals(await openN(db, "career_sources", csKey(6)), 0);
  await db.exec(`UPDATE politicians SET merged_into = NULL WHERE id = '${U(6)}'`);
  await assertSynced(db, "取消併入");
  // 等票的學經歷交件（帶 education 或 experience 才算）：用 payload 的人物、用套用後的人物各一次
  await db.exec(`INSERT INTO contributions (id, contribution_type, status, payload) VALUES ('${U(905)}', 'politician', 'pending', '{"politician_id": "${U(6)}", "education": ["x"]}')`);
  await assertSynced(db, "新增等票學經歷交件");
  assertEquals(await openN(db, "career_sources", csKey(6)), 0);
  await db.exec(`UPDATE contributions SET status = 'rejected' WHERE id = '${U(905)}'`);
  await assertSynced(db, "交件被退");
  assertEquals(await openN(db, "career_sources", csKey(6)), 1);
  await db.exec(`INSERT INTO contributions (id, contribution_type, status, payload) VALUES ('${U(906)}', 'politician', 'pending', '{"name": "新人", "experience": ["y"]}')`);
  await assertSynced(db, "交件還沒對到人");
  await db.exec(`UPDATE contributions SET applied_politician_id = '${U(6)}' WHERE id = '${U(906)}'`);
  await assertSynced(db, "交件套用後對到人");
  assertEquals(await openN(db, "career_sources", csKey(6)), 0);
  await db.exec(`DELETE FROM contributions WHERE id IN ('${U(905)}', '${U(906)}')`);
  await assertSynced(db, "刪交件");
  await db.close();
});

Deno.test("F1 日期翻轉：投票日前後補三支整臂事件、公報上架日前後補 policy_elements、達成期限日前後補那幾條政見的 deadline_due；離得很遠什麼都不補", async () => {
  const db = await migratedDb();
  await db.exec("SELECT dispatch_gap_drain(1000)");
  const flip = async () => {
    await db.exec("DELETE FROM dispatch_gap_events");
    const v = await n(db, "SELECT dispatch_gap_date_flip_roster() AS v");
    const ev = (await db.query<{ a: string; s: string }>("SELECT arm AS a, scope_key AS s FROM dispatch_gap_events WHERE kind = 'date_flip' ORDER BY 1, 2")).rows;
    return { v, ev };
  };
  await db.exec("UPDATE elections SET election_date = '2035-01-01' WHERE id IN (2022, 2026)");
  await db.exec("UPDATE roster_check_scope SET list_announced_on = '2035-01-01'");
  await db.exec("UPDATE policy_elements SET deadline_date = CURRENT_DATE - 100 WHERE element = 'deadline'");
  assertEquals(await flip(), { v: 0, ev: [] });
  // 投票日前後
  await db.exec("UPDATE elections SET election_date = CURRENT_DATE - 1 WHERE id = 2026");
  let r = await flip();
  assertEquals(r.v, 1);
  for (const a of ["policy_elements", "deadline_due", "withdrawn_filing", "raw:profile_gap", "raw:policy_missing", "raw:policy_election_missing"]) {
    assert(r.ev.some((e) => e.a === a && e.s === "*"), `缺 ${a}`);
  }
  assert(!r.ev.some((e) => e.a === "regional_stats_missing" || e.a === "career_sources"), "這兩支沒有時間翻轉，不補");
  // 公報上架日前後（投票日很遠）
  await db.exec("UPDATE elections SET election_date = '2035-01-01', bulletin_published_on = CURRENT_DATE WHERE id = 2026");
  r = await flip();
  assertEquals(r, { v: 1, ev: [{ a: "policy_elements", s: "*" }] });
  await db.exec("UPDATE elections SET bulletin_published_on = NULL");
  // 達成期限日前後：只補那幾條政見，按鍵
  await db.exec(`UPDATE policy_elements SET deadline_date = CURRENT_DATE - 1 WHERE policy_id = '${U(102)}' AND element = 'deadline'`);
  r = await flip();
  assertEquals(r, { v: 1, ev: [{ a: "deadline_due", s: ddKey(102) }] });
  await db.exec(`UPDATE policy_elements SET deadline_date = CURRENT_DATE + 1 WHERE policy_id = '${U(102)}' AND element = 'deadline'`);
  r = await flip();
  assertEquals(r.ev, [{ a: "deadline_due", s: ddKey(102) }]);
  await db.exec(`UPDATE policy_elements SET deadline_date = CURRENT_DATE + 30 WHERE policy_id = '${U(102)}' AND element = 'deadline'`);
  assertEquals(await flip(), { v: 0, ev: [] });
  await db.close();
});

Deno.test("G1 還原驗證：拿掉本批的觸發器，對應臂的常駐表會落後於整表版", async () => {
  const cases: { drop: string; on: string; act: string; arm: string; full: string }[] = [
    { drop: "trg_dispatch_gap_cb_policy_elements", on: "policy_elements", arm: "policy_elements", full: "contribution_auto_tasks_policy_elements()",
      act: `INSERT INTO policy_elements (policy_id, element, stated, text, source_url, source_locator) VALUES ('${U(101)}', 'target', true, '目標', 'https://t', 'p')` },
    { drop: "trg_dispatch_gap_cb_tracking_logs", on: "tracking_logs", arm: "deadline_due", full: "contribution_auto_tasks_deadline_due()",
      act: `INSERT INTO tracking_logs (policy_id, date) VALUES ('${U(101)}', CURRENT_DATE - 1)` },
    { drop: "trg_dispatch_gap_cb_regional_stats", on: "regional_stats", arm: "regional_stats_missing", full: "contribution_auto_tasks_regional_stats_missing()",
      act: `INSERT INTO regional_stats (admin_code, stat_key, year, value) VALUES ('10015', 'population', 2024, 1)` },
    { drop: "trg_dispatch_gap_cb_admin_divisions", on: "admin_divisions", arm: "regional_stats_missing", full: "contribution_auto_tasks_regional_stats_missing()",
      act: `INSERT INTO admin_divisions (code, level, county, town) VALUES ('10015020', 'town', '花蓮縣', '新城鄉')` },
    { drop: "trg_dispatch_gap_cb_politician_careers", on: "politician_careers", arm: "career_sources", full: "contribution_auto_tasks_career_sources()",
      act: `INSERT INTO politician_careers (politician_id, kind, text) VALUES ('${U(8)}', 'career', '辛的經歷')` },
    { drop: "trg_dispatch_gap_cb_career_refs_ins", on: "source_refs", arm: "career_sources", full: "contribution_auto_tasks_career_sources()",
      act: `INSERT INTO source_refs (target_table, target_id, role, source_id) SELECT 'politician_careers', c.id::TEXT, 'primary', 1 FROM politician_careers c WHERE c.text = '己的經歷'` },
    { drop: "trg_dispatch_gap_cb_contributions_b3_ins", on: "contributions", arm: "withdrawn_filing", full: "contribution_auto_tasks_withdrawn_filing()",
      act: `INSERT INTO contributions (contribution_type, status, payload) SELECT 'correction', 'pending', jsonb_build_object('target_table', 'politician_elections', 'target_id', id::TEXT, 'field', 'withdrawn_after_filing') FROM politician_elections WHERE politician_id = '${U(4)}'` },
    { drop: "trg_dispatch_gap_cb_verification_sources", on: "verification_sources", arm: "withdrawn_filing", full: "contribution_auto_tasks_withdrawn_filing()",
      act: `UPDATE verification_sources SET list_url = 'https://roster/changed'` },
    { drop: "trg_dispatch_gap_cb_elections", on: "elections", arm: "policy_elements", full: "contribution_auto_tasks_policy_elements()",
      act: `UPDATE elections SET election_date = CURRENT_DATE + 5 WHERE id = 2026` },
  ];
  for (const c of cases) {
    const db = await migratedDb();
    await db.exec("SELECT dispatch_gap_drain(1000)");
    await db.exec(`DROP TRIGGER ${c.drop} ON ${c.on}`);
    await db.exec(c.act);
    await db.exec("SELECT dispatch_gap_drain(1000)");
    // 觸發器是 cb 家族，舊的 dispatch_gap_on_change 不在這個測試環境，所以拿掉就落後
    assert((await gapsOf(db, c.arm)) !== (await fullOf(db, c.full)), `${c.drop} 拿掉後 ${c.arm} 應落後`);
    await db.close();
  }
});
