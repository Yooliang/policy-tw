/**
 * 整批臂切 live 第二批（migration 20261130190000_live_arms_batch2.sql）守門。
 * raw:candidate_status_stale／raw:candidacy_source_missing／not_running／mayor_policies。
 *
 * 「同庫並排比對」：raw 兩支的舊版＝20261130105000 的 contribution_auto_tasks_raw() 原文裡那兩段 SELECT（測試自己從原文切出來、裝成獨立函式）；
 * not_running、mayor_policies 的舊版＝臂函式本身（整表版就是它）。新版＝本支的整表版與按鍵版，兩邊對同一份資料逐列比。
 *   A 文字層：新 raw 去掉兩個新 [LIVE-GUARD] 後與前一版一字不差；按鍵版拿掉 [KEY] 行後與整表版（或臂函式）一字不差；tail 對兩支非 raw 臂已有 live 二段式
 *   B 並排比對：整表版＝舊版逐列相同；按鍵版取任意鍵子集＝整表版同樣過濾
 *   C 守門真的讓分支不跑：raw 分支模式 live 時回 0 列且 EXPLAIN 顯示 never executed；非 live 時與舊版相同；非 raw 臂的 tail 寫法同樣不執行臂函式
 *   D 遷移：對帳後切 live、開著的列數＝即時筆數；觸發器全掛上
 *   E 事件：改參選狀態、加刪來源說明、改選舉日期與名單公告日、改規則、改縣市名、換屆、等票交件、退選核對旗標與修改紀錄，
 *     每一步 drain 之後常駐表（八支，含第一批）＝整表版逐列相同（事件版與整批重跑一致）
 *   F 日期翻轉：投票日前後與名單公告日前後補整臂事件，不新增排程
 *   G 還原驗證：拿掉新觸發器，E 的對應步驟會紅
 */
import { assert, assertEquals } from "jsr:@std/assert@1";
import { PGlite } from "npm:@electric-sql/pglite@0.2.17";
import { fnText } from "./arms-pglite.ts";

const MIGRATIONS = new URL("../../migrations/", import.meta.url);
const read = async (name: string) => (await Deno.readTextFile(new URL(name, MIGRATIONS))).replace(/\r\n/g, "\n");
const noComments = (s: string) => s.split("\n").filter((l) => !l.trim().startsWith("--")).join("\n");

const MIG_NAME = "20261130190000_live_arms_batch2.sql";
const B1_NAME = "20261130105000_live_arms_batch1_candidate_basics.sql";
const PR1 = await read("20261126170000_dispatch_gaps_phase0.sql");
const PR2 = await read("20261126180000_dispatch_gaps_phase0b.sql");
const SAMPLE = await read("20261127044115_dispatch_gap_compare_diff_sample.sql");
const SET_MODE = fnText(await read("20261128070000_roster_helper_live.sql"), "dispatch_gap_set_mode");
const B1 = await read(B1_NAME);
const MIG = await read(MIG_NAME);
const OLD_RAW = fnText(B1, "contribution_auto_tasks_raw");
const NEW_RAW = fnText(MIG, "contribution_auto_tasks_raw");

const RAW_ARMS = ["candidacy_source_missing", "candidate_status_stale"];
const B1_ARMS = ["policy_missing", "profile_gap", "policy_validity", "policy_election_missing"];
const ARM_NAMES = [...B1_ARMS, ...RAW_ARMS].map((a) => `raw:${a}`).concat(["not_running", "mayor_policies"]);
/** 八支臂：臂名與「整表版」函式（raw 用整表複本，其餘用臂函式本身） */
const ALL: { arm: string; full: string }[] = [
  ...B1_ARMS.map((a) => ({ arm: `raw:${a}`, full: `dispatch_gap_full_raw_${a}()` })),
  ...RAW_ARMS.map((a) => ({ arm: `raw:${a}`, full: `dispatch_gap_full_raw_${a}()` })),
  { arm: "not_running", full: "contribution_auto_tasks_not_running()" },
  { arm: "mayor_policies", full: "contribution_auto_tasks_mayor_policies()" },
];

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

// ───────────────────────── A 文字層 ─────────────────────────
Deno.test("A1 新 raw 拿掉兩個新 [LIVE-GUARD] 後與前一版（第一批）逐字相同；守門共六個", () => {
  assertEquals(NEW_RAW.split("[LIVE-GUARD]").length - 1, 6);
  let t = NEW_RAW.replace("  WHERE gap_arm_mode('raw:candidacy_source_missing') <> 'live'  -- [LIVE-GUARD]\n    AND (c.source_note IS NULL OR c.source_note !~ 'https?://')\n",
    "  WHERE c.source_note IS NULL OR c.source_note !~ 'https?://'\n");
  t = t.replace("  WHERE gap_arm_mode('raw:candidate_status_stale') <> 'live'  -- [LIVE-GUARD]\n    AND (pe.candidacy_status IS NULL OR pe.candidacy_status = 'considering')\n",
    "  WHERE (pe.candidacy_status IS NULL OR pe.candidacy_status = 'considering')\n");
  assertEquals(t, OLD_RAW);
});

Deno.test("A2 前一版 raw 就是第一批、本支檔名最大；按鍵版拿掉 [KEY] 行＝整表版（raw）或臂函式（not_running、mayor_policies）", async () => {
  assertEquals((await latestBefore("contribution_auto_tasks_raw", MIG_NAME)).file, B1_NAME, "前一版 raw 變了：要以最新的為底重做");
  const names: string[] = [];
  for await (const e of Deno.readDir(MIGRATIONS)) if (e.isFile && e.name.endsWith(".sql")) names.push(e.name);
  // 只算「後來的 migration 有沒有重定義這幾支函式」：無關的新 migration（例如只加視圖）不該讓這條守門變紅
  const later: string[] = [];
  for (const n of names.sort().filter((n) => n > MIG_NAME)) {
    const text = await Deno.readTextFile(new URL(n, MIGRATIONS));
    if (/CREATE OR REPLACE FUNCTION\s+(dispatch_gap_|contribution_auto_tasks_)/.test(text)) later.push(n);
  }
  assertEquals(later.length, 0, "本支不是最新一支重定義這幾支函式的 migration：" + later.join(", "));
  const strip = (keyed: string, from: string, to: string) =>
    keyed.split("\n").filter((l) => !l.includes("-- [KEY]")).join("\n").replace(from, to);
  for (const a of RAW_ARMS) {
    const full = fnText(MIG, `dispatch_gap_full_raw_${a}`);
    const keyed = fnText(MIG, `dispatch_gap_recompute_raw_${a}`);
    assertEquals(keyed.split("-- [KEY]").length - 1, 1, `${a} 按鍵版恰一行鍵過濾`);
    assertEquals(strip(keyed, `dispatch_gap_recompute_raw_${a}(p_keys TEXT[])`, `dispatch_gap_full_raw_${a}()`), full, `${a} 按鍵版與整表版本體不同`);
  }
  const nrKeyed = fnText(MIG, "dispatch_gap_recompute_not_running");
  assertEquals(nrKeyed.split("-- [KEY]").length - 1, 1);
  assertEquals(strip(nrKeyed, "dispatch_gap_recompute_not_running(p_keys TEXT[])", "contribution_auto_tasks_not_running()"), NR_FN.text);
  const mpKeyed = fnText(MIG, "dispatch_gap_recompute_mayor_policies");
  assertEquals(mpKeyed.split("-- [KEY]").length - 1, 1);
  assertEquals(strip(mpKeyed, "dispatch_gap_recompute_mayor_policies(p_keys TEXT[])", "contribution_auto_tasks_mayor_policies()"), MP_FN.text);
});

Deno.test("A3 檔頭：lock_timeout 10s、不新增排程、寫明回滾與每日呼叫量；登記四列、觸發器名稱齊全、觸發器在自我檢查之後", () => {
  const code = noComments(MIG);
  assert(code.includes("SET LOCAL lock_timeout = '10s';"));
  assert(MIG.includes("回滾（") && MIG.includes("每日呼叫量變化：0"));
  assert(!/cron\.schedule|net\.http_/i.test(code), "不新增排程或對外呼叫");
  assert(code.includes("'raw:candidacy_source_missing', 'dispatch_gap_full_raw_candidacy_source_missing()', 'dispatch_gap_recompute_raw_candidacy_source_missing(text[])'"));
  assert(code.includes("'raw:candidate_status_stale', 'dispatch_gap_full_raw_candidate_status_stale()', 'dispatch_gap_recompute_raw_candidate_status_stale(text[])'"));
  assert(code.includes("'not_running', 'contribution_auto_tasks_not_running()', 'dispatch_gap_recompute_not_running(text[])'"));
  assert(code.includes("'mayor_policies', 'contribution_auto_tasks_mayor_policies()', 'dispatch_gap_recompute_mayor_policies(text[])'"));
  assertEquals(code.split("dispatch_gap_set_mode(v_arm, 'live'").length - 1, 4);
  for (const t of ["roster_check_scope", "election_milestones", "politicians", "politician_elections", "policies", "contributions_ins", "contributions_upd", "contributions_del", "edit_history_ins", "edit_history_upd"]) {
    assert(code.includes(`CREATE TRIGGER trg_dispatch_gap_cb_${t}\n`), `缺觸發器 ${t}`);
  }
  assert(code.indexOf("CREATE TRIGGER") > code.indexOf("第二批切 live 後總表輸出"));
  // 擴充第一批的觸發器函式，不另建
  assertEquals(code.split("CREATE OR REPLACE FUNCTION dispatch_gap_on_change_cb()").length - 1, 1);
  assert(!/CREATE OR REPLACE FUNCTION dispatch_gap_on_change_cb2/.test(code));
});

Deno.test("A4 總表 tail 對 not_running、mayor_policies 已有 live 二段式（NOT EXISTS live_arms），所以這兩支不需要在臂函式裡另加守門", async () => {
  const tail = (await latestBefore("contribution_auto_tasks_arms_tail", MIG_NAME)).text;
  for (const a of ["not_running", "mayor_policies"]) {
    assert(tail.includes(`FROM contribution_auto_tasks_${a}() t WHERE NOT EXISTS (SELECT 1 FROM live_arms l WHERE l.arm = '${a}')`), `${a} 的 tail 分支`);
  }
  // live 臂的列由通用分支讀常駐表
  assert(tail.includes("FROM dispatch_gap_rows_all() g"));
});

// ───────────────────────── 環境 ─────────────────────────
const RET = "RETURNS TABLE (task_id TEXT, task_type TEXT, target JSONB, what_we_need TEXT, hint_sources TEXT[], reward INTEGER, region TEXT) LANGUAGE sql STABLE";
const CANDIDACY_READ = await read("20261006220000_candidacy_read_side.sql");
const ROSTER_MS = await read("20261008160000_roster_milestones.sql");
const ENV = `
CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
CREATE TABLE fake_today (d DATE NOT NULL);
INSERT INTO fake_today VALUES ('2026-10-01');
CREATE FUNCTION activity_today(p_tz TEXT DEFAULT 'Asia/Taipei') RETURNS DATE LANGUAGE sql STABLE AS $$ SELECT d FROM fake_today $$;
CREATE TABLE elections (id INTEGER PRIMARY KEY, election_date DATE, election_reason TEXT);
CREATE TABLE regions (id SERIAL PRIMARY KEY, region TEXT);
CREATE TABLE politicians (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), name TEXT, party TEXT, region TEXT, birth_year INTEGER, current_position TEXT, avatar_url TEXT, merged_into UUID);
CREATE TABLE politician_elections (id SERIAL PRIMARY KEY, politician_id UUID, election_id INTEGER, election_type TEXT, candidacy_status TEXT, region_id INTEGER, source_note TEXT, verified BOOLEAN DEFAULT FALSE, withdrawn_after_filing BOOLEAN);
CREATE TABLE policies (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), politician_id UUID, title TEXT, status TEXT, origin TEXT, election_id INTEGER, proposed_date DATE, removed_at TIMESTAMPTZ, category TEXT);
CREATE TABLE sources (id SERIAL PRIMARY KEY, url TEXT);
CREATE TABLE source_refs (id SERIAL PRIMARY KEY, target_table TEXT, target_id TEXT, role TEXT, source_id INTEGER, created_at TIMESTAMPTZ DEFAULT now());
CREATE TABLE activity_rules (id SERIAL PRIMARY KEY, activity TEXT, params JSONB, priority INTEGER, enabled BOOLEAN DEFAULT true);
CREATE TABLE roster_check_scope (election_id INTEGER, election_type TEXT, registration_closed_on DATE, list_announced_on DATE);
CREATE TABLE election_milestones (id SERIAL PRIMARY KEY, election_id INTEGER, kind TEXT, election_type TEXT, on_date DATE);
CREATE VIEW election_milestones_all AS SELECT election_id, kind, election_type, on_date FROM election_milestones;
CREATE TABLE edit_history (id BIGSERIAL PRIMARY KEY, table_name TEXT, record_id TEXT, field TEXT, reverted_at TIMESTAMPTZ);
CREATE TABLE contributions (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), contribution_type TEXT, status TEXT, payload JSONB, applied_policy_id UUID);
${fnText(CANDIDACY_READ, "candidacy_protocol_status")}
${fnText(ROSTER_MS, "candidacy_list_published")}
${fnText(await read("20261011300000_campaign_election_arms.sql"), "campaign_election_id")}
${fnText(await read("20261011300000_campaign_election_arms.sql"), "election_year_text")}
${fnText(await read("20261011300000_campaign_election_arms.sql"), "regular_election_years_text")}
${fnText(await read("20261019110000_pledge_gap_2026.sql"), "is_campaign_pledge")}
${fnText(await read("20260925000003_current_position_election_name.sql"), "current_position_missing")}
${fnText(await read("20261007110000_sources_stage2b_read_side.sql"), "policy_primary_url")}
CREATE TABLE dispatch_gap_arms (arm TEXT PRIMARY KEY, mode TEXT NOT NULL DEFAULT 'off', updated_at TIMESTAMPTZ DEFAULT now(), note TEXT);
INSERT INTO dispatch_gap_arms (arm, mode) SELECT unnest(ARRAY[${ARM_NAMES.map((n) => `'${n}'`).join(",")}]), 'off';
CREATE FUNCTION activity_arm_names() RETURNS TEXT[] LANGUAGE sql IMMUTABLE AS $$ SELECT ARRAY[${ARM_NAMES.map((n) => `'${n}'`).join(",")}]::TEXT[] $$;
CREATE FUNCTION gap_arm_mode(p_arm TEXT) RETURNS TEXT LANGUAGE sql STABLE AS $$ SELECT COALESCE((SELECT a.mode FROM dispatch_gap_arms a WHERE a.arm = p_arm), 'off') $$;
CREATE FUNCTION dispatch_gap_seed_drain_enabled() RETURNS BOOLEAN LANGUAGE sql STABLE AS $$ SELECT true $$;
${SET_MODE}
${fnText(PR2, "dispatch_gap_enqueue_reg")}
${NR_FN.text}
${MP_FN.text}
CREATE FUNCTION contribution_auto_tasks_arms() ${RET} AS $$ SELECT NULL::TEXT, NULL::TEXT, NULL::JSONB, NULL::TEXT, NULL::TEXT[], NULL::INTEGER, NULL::TEXT WHERE false $$;
`;

/** 舊版：從第一批 raw 原文切出兩段 SELECT 與它們的 CTE，裝成 oracle 函式（候選人狀態換算欄保留原樣） */
function oracleFns(): string {
  const a = OLD_RAW.indexOf("AS $function$\n") + "AS $function$\n".length;
  const body = OLD_RAW.slice(a, OLD_RAW.lastIndexOf("$function$;"));
  const head = body.slice(0, body.indexOf("  ours AS (")).replace(/\),\n$/, ")\n");
  const cs = body.slice(body.indexOf("  SELECT 'auto:candidacy_source_missing:'"), body.indexOf("  UNION ALL\n  SELECT 'auto:roster_check:'"));
  const st = body.slice(body.indexOf("  SELECT 'auto:candidate_status_stale:'"));
  return `CREATE FUNCTION oracle_candidacy_source_missing() ${RET} AS $f$\n${head}${cs}$f$;\n`
    + `CREATE FUNCTION oracle_candidate_status_stale() ${RET} AS $f$\n${st}$f$;`;
}

async function freshDb(): Promise<PGlite> {
  const db = new PGlite();
  await db.exec(ENV);
  await db.exec(PR1);
  await db.exec(SAMPLE);
  await db.exec(oracleFns());
  return db;
}

const one = async <T = unknown>(db: PGlite, sql: string) => (await db.query<{ v: T }>(sql)).rows[0]?.v;
const n = async (db: PGlite, sql: string) => Number(await one(db, sql));
const U = (k: number) => `00000000-0000-0000-0000-${String(k).padStart(12, "0")}`;

/**
 * 固定母體：當屆 2026（今天 2026-10-01；投票日設 2099 年，讓候選狀態詞不受機器時鐘影響，名單公告日由里程碑決定）。
 * 逐筆註明會不會開哪一支
 */
const FIXTURE = `
INSERT INTO elections VALUES (2022, '2022-11-26', 'regular'), (2026, '2099-11-28', 'regular');
INSERT INTO regions (region) VALUES ('臺北市'), ('花蓮縣');
INSERT INTO activity_rules (activity, params, priority, enabled) VALUES ('mayor_policies', '{"election_types":["縣市長"],"max_policies":5}', NULL, true);
INSERT INTO roster_check_scope VALUES (2026, '縣市議員', '2026-09-01', '2099-11-01'), (2026, '縣市長', '2026-09-01', '2099-11-01');
INSERT INTO election_milestones (election_id, kind, election_type, on_date) VALUES (2026, 'list_published', NULL, '2099-11-01');
INSERT INTO politicians (id, name, party, region, birth_year, current_position, avatar_url) VALUES
 ('${U(1)}', '甲缺來源', '無黨', '臺北市', 1970, '市議員', 'https://img/1'),
 ('${U(2)}', '乙有來源', '無黨', '臺北市', 1971, '市議員', 'https://img/2'),
 ('${U(3)}', '丙縣市長缺來源', '甲黨', '花蓮縣', 1960, '縣長', 'https://img/3'),
 ('${U(4)}', '丁縣市長夠了', '乙黨', '花蓮縣', 1961, '市長', 'https://img/4'),
 ('${U(5)}', '戊可能參選', '無黨', '花蓮縣', 1975, '鄉長', 'https://img/5'),
 ('${U(6)}', '己傳聞', '無黨', '臺北市', 1976, '里長', 'https://img/6'),
 ('${U(7)}', '庚退選待核', '無黨', '臺北市', 1977, '里長', 'https://img/7'),
 ('${U(8)}', '辛退選不明', '無黨', '花蓮縣', 1978, '里長', 'https://img/8'),
 ('${U(9)}', '壬退選已核過', '無黨', '花蓮縣', 1979, '里長', 'https://img/9');
INSERT INTO politician_elections (politician_id, election_id, election_type, candidacy_status, region_id, source_note, verified, withdrawn_after_filing) VALUES
 ('${U(1)}', 2026, '縣市議員', 'filed', 1, NULL, false, NULL),                            -- csm 開（registered）
 ('${U(2)}', 2026, '縣市議員', 'declared', 1, 'https://src/2', false, NULL),               -- 都不開
 ('${U(3)}', 2026, '縣市長', 'declared', 2, 'not a url', false, NULL),                     -- csm 開（confirmed）；mayor_policies 開（舊屆有政見、當屆 0）
 ('${U(4)}', 2026, '縣市長', 'filed', 2, 'https://src/4', false, NULL),                    -- 當屆 5 筆承諾：mayor 不開
 ('${U(5)}', 2026, '縣市議員', 'considering', 2, 'https://src/5', false, NULL),            -- stale 開（likely）
 ('${U(6)}', 2026, '縣市議員', NULL, 1, 'https://src/6', false, NULL),                     -- stale 開（rumored）
 ('${U(7)}', 2026, '縣市議員', 'withdrawn', 1, 'https://src/7', false, false),             -- not_running 開
 ('${U(8)}', 2026, '縣市議員', 'withdrawn', 2, 'https://src/8', false, NULL),              -- 登記前後不明：由 withdrawn_filing 派，不開
 ('${U(9)}', 2026, '縣市議員', 'withdrawn', 2, 'https://src/9', false, false),             -- 有人補過旗標（edit_history）：不開
 ('${U(1)}', 2022, '縣市議員', 'elected', 1, NULL, false, NULL);                           -- 舊屆：都不算
INSERT INTO edit_history (table_name, record_id, field) SELECT 'politician_elections', pe.id::TEXT, 'withdrawn_after_filing'
  FROM politician_elections pe WHERE pe.politician_id = '${U(9)}' AND pe.election_id = 2026;
INSERT INTO policies (id, politician_id, title, status, origin, election_id, category) VALUES
 ('${U(101)}', '${U(3)}', '丙的舊屆政見', 'In Progress', NULL, 2022, '交通'),
 ('${U(111)}', '${U(4)}', '丁承諾一', 'Campaign Pledge', NULL, 2026, '交通'),
 ('${U(112)}', '${U(4)}', '丁承諾二', 'Campaign Pledge', NULL, 2026, '教育'),
 ('${U(113)}', '${U(4)}', '丁承諾三', 'Campaign Pledge', NULL, 2026, '教育'),
 ('${U(114)}', '${U(4)}', '丁承諾四', 'Campaign Pledge', NULL, 2026, '產業'),
 ('${U(115)}', '${U(4)}', '丁承諾五', 'Campaign Pledge', NULL, 2026, '產業');
INSERT INTO contributions (contribution_type, status, payload) VALUES
 ('policy', 'pending', '{"politician_id": "${U(3)}", "election_id": 2026, "title": "丙等票一"}'),
 ('policy', 'rejected', '{"politician_id": "${U(3)}", "election_id": 2026, "title": "丙被退"}'),
 ('candidacy', 'pending', '{"politician_id": "${U(3)}"}');
`;

const diff = (db: PGlite, a: string, b: string) =>
  n(db, `SELECT count(*) AS v FROM ((SELECT * FROM ${a}) EXCEPT (SELECT * FROM ${b})) x`);

/** 把遷移的新函式取出來：只跑函式，不跑對帳與觸發器 */
function migFns(): string {
  let s = "";
  for (const a of RAW_ARMS) s += fnText(MIG, `dispatch_gap_full_raw_${a}`) + "\n" + fnText(MIG, `dispatch_gap_recompute_raw_${a}`) + "\n";
  s += fnText(MIG, "dispatch_gap_recompute_not_running") + "\n" + fnText(MIG, "dispatch_gap_recompute_mayor_policies") + "\n";
  return s;
}

// ───────────────────────── B 並排比對 ─────────────────────────
Deno.test("B1 整表版＝舊版逐列相同，且各臂都有輸出；具體開題名單（母體固定）", async () => {
  const db = await freshDb();
  await db.exec(FIXTURE);
  await db.exec(migFns());
  for (const [a, old] of [["candidacy_source_missing", "oracle_candidacy_source_missing()"], ["candidate_status_stale", "oracle_candidate_status_stale()"]]) {
    const neu = `dispatch_gap_full_raw_${a}()`;
    assertEquals(await diff(db, old, neu), 0, `${a} 舊有新無`);
    assertEquals(await diff(db, neu, old), 0, `${a} 新有舊無`);
    assert(await n(db, `SELECT count(*) AS v FROM ${neu}`) > 0, `${a} 母體要有輸出`);
  }
  const ids = async (fn: string) => (await db.query<{ k: string }>(`SELECT task_id AS k FROM ${fn} ORDER BY 1`)).rows.map((r) => r.k.split(":").pop()!);
  assertEquals(await ids("dispatch_gap_full_raw_candidacy_source_missing()"), [U(1), U(3)]);
  assertEquals((await ids("dispatch_gap_full_raw_candidate_status_stale()")).length, 2);
  assertEquals((await ids("contribution_auto_tasks_not_running()")).length, 1);
  assertEquals(await ids("contribution_auto_tasks_mayor_policies()"), [U(3)]);
  assertEquals(await one(db, "SELECT target->>'candidate_status' AS v FROM dispatch_gap_full_raw_candidacy_source_missing() WHERE task_id LIKE '%0001'"), "registered");
  await db.close();
});

Deno.test("B2 按鍵版：任意鍵子集＝整表版同樣過濾；不認得的鍵與空陣列回 0 列", async () => {
  const db = await freshDb();
  await db.exec(FIXTURE);
  await db.exec(migFns());
  const pairs: [string, string][] = [
    ["dispatch_gap_full_raw_candidacy_source_missing()", "dispatch_gap_recompute_raw_candidacy_source_missing"],
    ["dispatch_gap_full_raw_candidate_status_stale()", "dispatch_gap_recompute_raw_candidate_status_stale"],
    ["contribution_auto_tasks_not_running()", "dispatch_gap_recompute_not_running"],
    ["contribution_auto_tasks_mayor_policies()", "dispatch_gap_recompute_mayor_policies"],
  ];
  for (const [full, keyedFn] of pairs) {
    const all = (await db.query<{ k: string }>(`SELECT task_id AS k FROM ${full}`)).rows.map((r) => r.k);
    assert(all.length > 0, `${full} 母體要有輸出`);
    for (const ks of [all, all.slice(0, 1), all.slice(1)]) {
      const arr = `ARRAY[${ks.map((k) => `'${k}'`).join(",")}]::TEXT[]`;
      const keyedQ = `SELECT * FROM ${keyedFn}(${arr})`;
      const fullQ = `SELECT * FROM ${full} f WHERE f.task_id = ANY (${arr})`;
      assertEquals(await n(db, `SELECT count(*) AS v FROM (${keyedQ} EXCEPT ${fullQ}) x`), 0, `${keyedFn} 多出列`);
      assertEquals(await n(db, `SELECT count(*) AS v FROM (${fullQ} EXCEPT ${keyedQ}) x`), 0, `${keyedFn} 缺列`);
    }
    assertEquals(await n(db, `SELECT count(*) AS v FROM ${keyedFn}(ARRAY['x']::TEXT[])`), 0);
    assertEquals(await n(db, `SELECT count(*) AS v FROM ${keyedFn}(ARRAY[]::TEXT[])`), 0);
  }
  await db.close();
});

// ───────────────────────── C 守門讓分支不跑 ─────────────────────────
Deno.test("C1 新 raw 的兩個分支：模式非 live 時輸出＝舊版；live 時該臂 0 列，EXPLAIN 顯示 never executed", async () => {
  const db = await freshDb();
  await db.exec(FIXTURE);
  const a = NEW_RAW.indexOf("AS $function$\n") + "AS $function$\n".length;
  const body = NEW_RAW.slice(a, NEW_RAW.lastIndexOf("$function$;"));
  const head = body.slice(0, body.indexOf("  ours AS (")).replace(/\),\n$/, ")\n");
  const cs = body.slice(body.indexOf("  SELECT 'auto:candidacy_source_missing:'"), body.indexOf("  UNION ALL\n  SELECT 'auto:roster_check:'"));
  const st = body.slice(body.indexOf("  SELECT 'auto:candidate_status_stale:'"));
  const q = `${head}${cs}  UNION ALL\n${st}`;
  await db.exec(`CREATE FUNCTION new_two() ${RET} AS $f$ ${q} $f$;`);
  await db.exec(`CREATE FUNCTION old_two() ${RET} AS $f$ SELECT * FROM oracle_candidacy_source_missing() UNION ALL SELECT * FROM oracle_candidate_status_stale() $f$;`);
  assertEquals(await diff(db, "new_two()", "old_two()"), 0);
  assertEquals(await diff(db, "old_two()", "new_two()"), 0);
  assert(await n(db, "SELECT count(*) AS v FROM new_two()") > 0);
  for (const arm of ["raw:candidacy_source_missing", "raw:candidate_status_stale"]) {
    await db.exec(`UPDATE dispatch_gap_arms SET mode = 'live' WHERE arm = '${arm}'`);
    assertEquals(await n(db, `SELECT count(*) AS v FROM new_two() WHERE 'raw:' || task_type = '${arm}'`), 0, `${arm} live 後該分支還在輸出`);
    await db.exec(`UPDATE dispatch_gap_arms SET mode = 'off' WHERE arm = '${arm}'`);
  }
  await db.exec("UPDATE dispatch_gap_arms SET mode = 'live'");
  assertEquals(await n(db, "SELECT count(*) AS v FROM new_two()"), 0);
  const planOf = async () => (await db.query<Record<string, string>>(`EXPLAIN (ANALYZE, COSTS OFF, TIMING OFF) ${q}`)).rows.map((r) => Object.values(r)[0]).join("\n");
  assert(/never executed/.test(await planOf()), "live 時應有 never executed");
  await db.exec("UPDATE dispatch_gap_arms SET mode = 'off'");
  assert(!/never executed/.test(await planOf()), "非 live 時分支都要執行");
  await db.close();
});

Deno.test("C2 非 raw 臂：tail 的 NOT EXISTS live 寫法在 live 時不執行臂函式，非 live 時照算", async () => {
  const db = await freshDb();
  await db.exec(FIXTURE);
  for (const [arm, fn] of [["not_running", "contribution_auto_tasks_not_running"], ["mayor_policies", "contribution_auto_tasks_mayor_policies"]]) {
    const q = `SELECT t.* FROM ${fn}() t WHERE NOT EXISTS (SELECT 1 FROM dispatch_gap_arms l WHERE l.arm = '${arm}' AND l.mode = 'live')`;
    const planOf = async () => (await db.query<Record<string, string>>(`EXPLAIN (ANALYZE, COSTS OFF, TIMING OFF) ${q}`)).rows.map((r) => Object.values(r)[0]).join("\n");
    assert((await db.query(q)).rows.length > 0, `${arm} 非 live 要有輸出`);
    await db.exec(`UPDATE dispatch_gap_arms SET mode = 'live' WHERE arm = '${arm}'`);
    assertEquals((await db.query(q)).rows.length, 0);
    assert(/never executed|One-Time Filter/.test(await planOf()), `${arm} live 時臂函式不該執行`);
    await db.exec(`UPDATE dispatch_gap_arms SET mode = 'off' WHERE arm = '${arm}'`);
  }
  await db.close();
});

// ───────────────────────── D 遷移與 E 事件 ─────────────────────────
async function migratedDb(): Promise<PGlite> {
  const db = await freshDb();
  await db.exec(FIXTURE);
  await db.exec("SET check_function_bodies = off");
  await db.exec(B1);
  await db.exec(MIG);
  return db;
}
const gapsOf = async (db: PGlite, arm: string) =>
  JSON.stringify((await db.query(`SELECT gap_key, payload FROM dispatch_gaps WHERE arm = '${arm}' AND closed_at IS NULL ORDER BY gap_key`)).rows);
const fullOf = async (db: PGlite, full: string) =>
  JSON.stringify((await db.query(`SELECT task_id AS gap_key, to_jsonb(t) - 'task_id' - 'arm' - 'opened_by' AS payload FROM ${full} t ORDER BY task_id`)).rows);
/** drain 之後八支臂的常駐表＝整表版逐列相同（事件版與整批重跑一致） */
async function assertSynced(db: PGlite, step: string) {
  await db.exec("SELECT dispatch_gap_drain(1000)");
  assertEquals(await n(db, "SELECT count(*) AS v FROM dispatch_gap_events WHERE processed_at IS NULL"), 0, `${step}：事件沒消化完`);
  for (const { arm, full } of ALL) assertEquals(await gapsOf(db, arm), await fullOf(db, full), `${step}：${arm} 事件版與整表版不一致`);
}
const openN = (db: PGlite, arm: string, key: string) => n(db, `SELECT count(*) AS v FROM dispatch_gaps WHERE arm = '${arm}' AND gap_key = '${key}' AND closed_at IS NULL`);
const peId = (db: PGlite, pol: number, extra = "") => n(db, `SELECT id AS v FROM politician_elections WHERE politician_id = '${U(pol)}' AND election_id = 2026 ${extra} ORDER BY id LIMIT 1`);

Deno.test("D1 遷移：四支切 live、開著的列數＝即時筆數、觸發器共 16 支（第一批 9 支加本批 7 支）", async () => {
  const db = await migratedDb();
  for (const a of ARM_NAMES) assertEquals(await one(db, `SELECT mode AS v FROM dispatch_gap_arms WHERE arm = '${a}'`), "live");
  await assertSynced(db, "遷移後");
  const trg = (await db.query<{ t: string }>("SELECT DISTINCT tgname AS t FROM pg_trigger WHERE tgname LIKE 'trg_dispatch_gap_cb_%' ORDER BY 1")).rows.map((r) => r.t);
  assertEquals(trg.length, 16);
  assertEquals(await n(db, "SELECT count(*) AS v FROM dispatch_gaps WHERE arm = 'mayor_policies' AND closed_at IS NULL"), 1);
  assertEquals(await n(db, "SELECT count(*) AS v FROM dispatch_gaps WHERE arm = 'not_running' AND closed_at IS NULL"), 1);
  await db.close();
});

Deno.test("E1 事件逐步（四支新臂）：參選狀態、來源說明、名單公告日、縣市名、清查範圍、核對旗標與修改紀錄、等票交件、政見、規則、換屆；每步 drain 後與整批重跑一致", async () => {
  const db = await migratedDb();
  // 新增人物與參選紀錄
  await db.exec(`INSERT INTO politicians (id, name, party, region, birth_year, current_position, avatar_url) VALUES ('${U(20)}', '新人', '無黨', '花蓮縣', 1990, '縣長', 'https://i/20')`);
  await db.exec(`INSERT INTO politician_elections (politician_id, election_id, election_type, candidacy_status, region_id) VALUES ('${U(20)}', 2026, '縣市長', 'declared', 2)`);
  await db.exec(`INSERT INTO policies (id, politician_id, title, status, election_id, category) VALUES ('${U(120)}', '${U(20)}', '舊屆', 'In Progress', 2022, '交通')`);
  await assertSynced(db, "新增人物");
  assertEquals(await openN(db, "raw:candidacy_source_missing", `auto:candidacy_source_missing:${U(20)}`), 1);
  assertEquals(await openN(db, "mayor_policies", `auto:policy_missing:${U(20)}`), 1);
  // 補來源說明 → csm 關
  await db.exec(`UPDATE politician_elections SET source_note = 'https://ok/20' WHERE politician_id = '${U(20)}' AND election_id = 2026`);
  await assertSynced(db, "補來源說明");
  assertEquals(await openN(db, "raw:candidacy_source_missing", `auto:candidacy_source_missing:${U(20)}`), 0);
  await db.exec(`UPDATE politician_elections SET source_note = NULL, candidacy_status = 'filed' WHERE politician_id = '${U(20)}' AND election_id = 2026`);
  await assertSynced(db, "清來源說明並改已登記");
  // 名單公告日：里程碑改成已過 → 候選狀態詞 registered → qualified
  await db.exec("UPDATE election_milestones SET on_date = '2000-01-01' WHERE election_id = 2026");
  await assertSynced(db, "名單公告日改成已過");
  assert((await gapsOf(db, "raw:candidacy_source_missing")).includes("qualified"));
  await db.exec("DELETE FROM election_milestones WHERE election_id = 2026");
  await assertSynced(db, "刪名單公告日");
  await db.exec("INSERT INTO election_milestones (election_id, kind, election_type, on_date) VALUES (2026, 'list_published', '縣市長', '2000-01-01')");
  await assertSynced(db, "加縣市長的名單公告日");
  // 參選狀態：considering ↔ filed（stale）
  const p5 = await peId(db, 5);
  await db.exec(`UPDATE politician_elections SET candidacy_status = 'filed' WHERE id = ${p5}`);
  await assertSynced(db, "可能參選改已登記");
  assertEquals(await openN(db, "raw:candidate_status_stale", `auto:candidate_status_stale:${p5}`), 0);
  await db.exec(`UPDATE politician_elections SET candidacy_status = NULL WHERE id = ${p5}`);
  await assertSynced(db, "改回空白");
  assertEquals(await openN(db, "raw:candidate_status_stale", `auto:candidate_status_stale:${p5}`), 1);
  await db.exec(`UPDATE politician_elections SET election_type = '鄉鎮市長' WHERE id = ${p5}`);
  await assertSynced(db, "職位改成清查範圍外");
  assertEquals(await openN(db, "raw:candidate_status_stale", `auto:candidate_status_stale:${p5}`), 0);
  await db.exec(`UPDATE politician_elections SET election_type = '縣市議員' WHERE id = ${p5}`);
  // 人物改名、改縣市、併入
  await db.exec(`UPDATE politicians SET name = '庚改名', region = '花蓮縣' WHERE id = '${U(7)}'`);
  await assertSynced(db, "退選者改名");
  assert((await gapsOf(db, "not_running")).includes("庚改名"));
  await db.exec(`UPDATE politicians SET name = '己改名', region = '花蓮縣' WHERE id = '${U(6)}'`);
  await assertSynced(db, "傳聞者改名");
  assert((await gapsOf(db, "raw:candidate_status_stale")).includes("己改名"));
  await db.exec(`UPDATE politicians SET merged_into = '${U(2)}' WHERE id = '${U(7)}'`);
  await assertSynced(db, "退選者併入別人");
  assertEquals(await n(db, "SELECT count(*) AS v FROM dispatch_gaps WHERE arm = 'not_running' AND closed_at IS NULL"), 0);
  await db.exec(`UPDATE politicians SET merged_into = NULL WHERE id = '${U(7)}'`);
  await assertSynced(db, "取消併入");
  // 縣市改名
  await db.exec("UPDATE regions SET region = '台北市' WHERE id = 1");
  await assertSynced(db, "縣市改名");
  assert((await gapsOf(db, "raw:candidate_status_stale")).includes("台北市") || (await gapsOf(db, "not_running")).includes("台北市"));
  // 清查範圍
  await db.exec("UPDATE roster_check_scope SET registration_closed_on = '2026-09-15' WHERE election_type = '縣市議員'");
  await assertSynced(db, "登記截止日改期");
  assert((await gapsOf(db, "not_running")).includes("2026-09-15"));
  await db.exec("DELETE FROM roster_check_scope WHERE election_type = '縣市議員'");
  await assertSynced(db, "刪清查範圍");
  assertEquals(await n(db, "SELECT count(*) AS v FROM dispatch_gaps WHERE arm = 'not_running' AND closed_at IS NULL"), 0);
  await db.exec("INSERT INTO roster_check_scope VALUES (2026, '縣市議員', '2026-09-01', '2099-11-01')");
  await assertSynced(db, "補回清查範圍");
  // 退選核對旗標與修改紀錄
  const p7 = await peId(db, 7);
  await db.exec(`UPDATE politician_elections SET withdrawn_after_filing = NULL WHERE id = ${p7}`);
  await assertSynced(db, "旗標變不明");
  assertEquals(await openN(db, "not_running", `auto:not_running_recheck:${p7}`), 0);
  await db.exec(`UPDATE politician_elections SET withdrawn_after_filing = false WHERE id = ${p7}`);
  await assertSynced(db, "旗標變否");
  assertEquals(await openN(db, "not_running", `auto:not_running_recheck:${p7}`), 1);
  await db.exec(`UPDATE politician_elections SET verified = true WHERE id = ${p7}`);
  await assertSynced(db, "標成已核對");
  assertEquals(await openN(db, "not_running", `auto:not_running_recheck:${p7}`), 0);
  await db.exec(`UPDATE politician_elections SET verified = false WHERE id = ${p7}`);
  await db.exec(`INSERT INTO edit_history (table_name, record_id, field) VALUES ('politician_elections', '${p7}', 'withdrawn_after_filing')`);
  await assertSynced(db, "有人補過旗標");
  assertEquals(await openN(db, "not_running", `auto:not_running_recheck:${p7}`), 0);
  await db.exec(`UPDATE edit_history SET reverted_at = now() WHERE record_id = '${p7}'`);
  await assertSynced(db, "還原補旗標");
  assertEquals(await openN(db, "not_running", `auto:not_running_recheck:${p7}`), 1);
  await db.exec(`UPDATE politician_elections SET source_note = 'https://changed' WHERE id = ${p7}`);
  await assertSynced(db, "退選者來源說明改了");
  assert((await gapsOf(db, "not_running")).includes("https://changed"));
  await db.exec(`DELETE FROM politician_elections WHERE id = ${p7}`);
  await assertSynced(db, "刪退選的參選紀錄");
  assertEquals(await openN(db, "not_running", `auto:not_running_recheck:${p7}`), 0);
  await db.close();
});

Deno.test("E2 事件逐步（mayor_policies）：等票交件、承諾增減、類別、規則、選舉日期、換屆；每步 drain 後與整批重跑一致", async () => {
  const db = await migratedDb();
  const k3 = `auto:policy_missing:${U(3)}`;
  // 等票交件：新增、改狀態、刪除
  await db.exec(`INSERT INTO contributions (id, contribution_type, status, payload) VALUES ('${U(901)}', 'policy', 'pending', '{"politician_id": "${U(3)}", "election_id": 2026}')`);
  await assertSynced(db, "新增等票交件");
  assert((await gapsOf(db, "mayor_policies")).includes('"queued":2'));
  await db.exec(`UPDATE contributions SET status = 'rejected' WHERE id = '${U(901)}'`);
  await assertSynced(db, "交件被退");
  assert((await gapsOf(db, "mayor_policies")).includes('"queued":1'));
  await db.exec(`UPDATE contributions SET status = 'verified' WHERE id = '${U(901)}'`);
  await assertSynced(db, "交件改已驗證");
  assert((await gapsOf(db, "mayor_policies")).includes('"queued":2'));
  await db.exec(`DELETE FROM contributions WHERE id = '${U(901)}'`);
  await assertSynced(db, "刪交件");
  // 當屆承諾增減與類別
  for (let i = 0; i < 4; i++) {
    await db.exec(`INSERT INTO policies (id, politician_id, title, status, election_id, category) VALUES ('${U(130 + i)}', '${U(3)}', '丙承諾${i}', 'Campaign Pledge', 2026, '類別${i}')`);
    await assertSynced(db, `丙加第 ${i + 1} 筆承諾`);
  }
  assertEquals(await openN(db, "mayor_policies", k3), 0); // 4 筆承諾 + 1 筆等票 = 5，不再少於 5
  await db.exec(`UPDATE policies SET removed_at = now() WHERE id = '${U(130)}'`);
  await assertSynced(db, "移除一筆承諾");
  assertEquals(await openN(db, "mayor_policies", k3), 1);
  await db.exec(`UPDATE policies SET category = '改類別' WHERE id = '${U(131)}'`);
  await assertSynced(db, "改類別");
  assert((await gapsOf(db, "mayor_policies")).includes("改類別"));
  // 丁少一筆
  await db.exec(`DELETE FROM policies WHERE id = '${U(115)}'`);
  await assertSynced(db, "丁少一筆");
  assertEquals(await openN(db, "mayor_policies", `auto:policy_missing:${U(4)}`), 1);
  // 規則：幾筆算夠、職位
  await db.exec(`UPDATE activity_rules SET params = '{"election_types":["縣市長"],"max_policies":2}' WHERE activity = 'mayor_policies'`);
  await assertSynced(db, "改 max_policies");
  assertEquals(await n(db, "SELECT count(*) AS v FROM dispatch_gaps WHERE arm = 'mayor_policies' AND closed_at IS NULL"), 0);
  await db.exec(`UPDATE activity_rules SET params = '{"election_types":["縣市長","縣市議員"],"max_policies":9}' WHERE activity = 'mayor_policies'`);
  await db.exec(`INSERT INTO policies (id, politician_id, title, status, election_id, category) VALUES ('${U(140)}', '${U(2)}', '乙的舊屆', 'In Progress', 2022, '交通')`);
  await db.exec(`UPDATE politician_elections SET candidacy_status = 'filed' WHERE politician_id = '${U(2)}' AND election_id = 2026`);
  await assertSynced(db, "規則改成含縣市議員");
  // 人物縣市（mayor_policies 用人物縣市）
  await db.exec(`UPDATE politicians SET region = '臺北市', party = '丙黨' WHERE id = '${U(3)}'`);
  await assertSynced(db, "丙改縣市與政黨");
  // 退選：不再是候選人
  await db.exec(`UPDATE politician_elections SET candidacy_status = 'withdrawn' WHERE politician_id = '${U(3)}' AND election_id = 2026`);
  await assertSynced(db, "丙退選");
  assertEquals(await openN(db, "mayor_policies", k3), 0);
  // 換屆：2030 是下一場；換屆不是任何一筆資料的變更，由日期翻轉補整臂事件
  await db.exec("INSERT INTO elections VALUES (2030, '2100-11-30', 'regular')");
  await db.exec("UPDATE elections SET election_date = '2020-11-28' WHERE id = 2026");
  await assertSynced(db, "改選舉日期");
  await db.exec("UPDATE fake_today SET d = '2026-11-29'");
  for (const a of ["raw:candidacy_source_missing", "mayor_policies"]) await db.exec(`SELECT dispatch_gap_enqueue('${a}', '*', 'date_flip')`);
  await assertSynced(db, "換屆");
  assertEquals(await n(db, "SELECT count(*) AS v FROM dispatch_gap_full_raw_candidacy_source_missing()"), 0, "換屆後沒人在 2030 參選");
  await db.close();
});

Deno.test("F1 日期翻轉：投票日前後補兩支整臂事件、名單公告日前後補 candidacy_source_missing；離得很遠什麼都不補", async () => {
  const db = await migratedDb();
  await db.exec("SELECT dispatch_gap_drain(1000)");
  const flip = async () => {
    await db.exec("DELETE FROM dispatch_gap_events");
    const v = await n(db, "SELECT dispatch_gap_date_flip_roster() AS v");
    const arms = (await db.query<{ a: string }>("SELECT arm AS a FROM dispatch_gap_events WHERE scope_key = '*' AND kind = 'date_flip' ORDER BY 1")).rows.map((r) => r.a);
    return { v, arms };
  };
  await db.exec("UPDATE elections SET election_date = '2035-01-01' WHERE id IN (2022, 2026)");
  await db.exec("UPDATE election_milestones SET on_date = '2035-01-01'");
  await db.exec("UPDATE roster_check_scope SET list_announced_on = '2035-01-01'");
  assertEquals(await flip(), { v: 0, arms: [] });
  // 投票日前後
  await db.exec("UPDATE elections SET election_date = CURRENT_DATE - 1 WHERE id = 2026");
  let r = await flip();
  assertEquals(r.v, 1);
  for (const a of ["raw:candidacy_source_missing", "mayor_policies", "raw:profile_gap", "raw:policy_missing", "raw:policy_election_missing"]) assert(r.arms.includes(a), `缺 ${a}`);
  assert(!r.arms.includes("raw:candidate_status_stale") && !r.arms.includes("not_running"), "這兩支沒有時間翻轉，不補");
  // 名單公告日前後（投票日很遠）
  await db.exec("UPDATE elections SET election_date = '2035-01-01' WHERE id = 2026");
  await db.exec("UPDATE election_milestones SET on_date = CURRENT_DATE");
  r = await flip();
  assertEquals(r.v, 1);
  assertEquals(r.arms, ["raw:candidacy_source_missing"]);
  await db.close();
});

Deno.test("G1 還原驗證：拿掉本批的觸發器，對應臂的常駐表會落後於整表版", async () => {
  // 修改紀錄觸發器 → not_running
  let db = await migratedDb();
  await db.exec("SELECT dispatch_gap_drain(1000)");
  await db.exec("DROP TRIGGER trg_dispatch_gap_cb_edit_history_ins ON edit_history");
  const p7 = await peId(db, 7);
  await db.exec(`INSERT INTO edit_history (table_name, record_id, field) VALUES ('politician_elections', '${p7}', 'withdrawn_after_filing')`);
  await db.exec("SELECT dispatch_gap_drain(1000)");
  assert((await gapsOf(db, "not_running")) !== (await fullOf(db, "contribution_auto_tasks_not_running()")), "沒有觸發器時 not_running 應落後");
  await db.close();
  // 等票交件觸發器 → mayor_policies
  db = await migratedDb();
  await db.exec("SELECT dispatch_gap_drain(1000)");
  await db.exec("DROP TRIGGER trg_dispatch_gap_cb_contributions_ins ON contributions");
  await db.exec(`INSERT INTO contributions (contribution_type, status, payload) VALUES ('policy', 'pending', '{"politician_id": "${U(3)}", "election_id": 2026}')`);
  await db.exec("SELECT dispatch_gap_drain(1000)");
  assert((await gapsOf(db, "mayor_policies")) !== (await fullOf(db, "contribution_auto_tasks_mayor_policies()")), "沒有觸發器時 mayor_policies 應落後");
  await db.close();
  // 參選紀錄觸發器（欄位清單含 source_note）→ candidacy_source_missing、candidate_status_stale
  db = await migratedDb();
  await db.exec("SELECT dispatch_gap_drain(1000)");
  await db.exec("DROP TRIGGER trg_dispatch_gap_cb_politician_elections ON politician_elections");
  await db.exec(`UPDATE politician_elections SET source_note = 'https://x' WHERE politician_id = '${U(1)}' AND election_id = 2026`);
  await db.exec(`UPDATE politician_elections SET candidacy_status = 'filed' WHERE politician_id = '${U(5)}' AND election_id = 2026`);
  await db.exec("SELECT dispatch_gap_drain(1000)");
  assert((await gapsOf(db, "raw:candidacy_source_missing")) !== (await fullOf(db, "dispatch_gap_full_raw_candidacy_source_missing()")));
  assert((await gapsOf(db, "raw:candidate_status_stale")) !== (await fullOf(db, "dispatch_gap_full_raw_candidate_status_stale()")));
  await db.close();
  // 清查範圍觸發器 → candidate_status_stale
  db = await migratedDb();
  await db.exec("SELECT dispatch_gap_drain(1000)");
  await db.exec("DROP TRIGGER trg_dispatch_gap_cb_roster_check_scope ON roster_check_scope");
  await db.exec("DELETE FROM roster_check_scope WHERE election_type = '縣市議員'");
  await db.exec("SELECT dispatch_gap_drain(1000)");
  assert((await gapsOf(db, "raw:candidate_status_stale")) !== (await fullOf(db, "dispatch_gap_full_raw_candidate_status_stale()")));
  await db.close();
});
