/**
 * 整批臂切 live 第一批：候選人基本檢查四支（migration 20261130105000_live_arms_batch1_candidate_basics.sql）守門。
 * raw:profile_gap／raw:policy_missing／raw:policy_validity／raw:policy_election_missing。
 *
 * 「同庫並排比對」：舊版＝20261115010000 的 contribution_auto_tasks_raw() 原文裡那四段 SELECT（測試自己從原文切出來、裝成獨立函式），
 * 新版＝本支的整表版與按鍵版，兩邊對同一份資料逐列比。
 *   A 文字層：新 raw 去掉四個 [LIVE-GUARD] 後與前一版一字不差；按鍵版拿掉 [KEY] 行後與整表版一字不差；檔名最新、不新增排程
 *   B 並排比對：整表版＝舊版逐列相同（含各種情境）；按鍵版取任意鍵子集＝整表版同樣過濾
 *   C 守門真的讓分支不跑：模式 live 時該分支回 0 列且 EXPLAIN 顯示 never executed；非 live 時與舊版相同
 *   D 遷移：對帳後切 live、開著的列數＝即時筆數；觸發器全掛上
 *   E 事件：新增人物、改人物欄位、加／刪政見、加／刪出處、改屆別、改縣市名、換屆、改 mayor_policies 規則，
 *     每一步 drain 之後常駐表＝整表版逐列相同（事件版與整批重跑一致）
 *   F 日期翻轉：投票日隔天補三支整臂事件，不新增排程
 *   G 還原驗證：拿掉一個觸發器，E 的對應步驟會紅
 */
import { assert, assertEquals } from "jsr:@std/assert@1";
import { PGlite } from "npm:@electric-sql/pglite@0.2.17";
import { fnText } from "./arms-pglite.ts";

const MIGRATIONS = new URL("../../migrations/", import.meta.url);
const read = async (name: string) => (await Deno.readTextFile(new URL(name, MIGRATIONS))).replace(/\r\n/g, "\n");
const noComments = (s: string) => s.split("\n").filter((l) => !l.trim().startsWith("--")).join("\n");

const MIG_NAME = "20261130105000_live_arms_batch1_candidate_basics.sql";
const OLD_RAW_FILE = "20261115010000_profile_gap_hint_ipdb.sql";
const PR1 = await read("20261126170000_dispatch_gaps_phase0.sql");
const PR2 = await read("20261126180000_dispatch_gaps_phase0b.sql");
const SAMPLE = await read("20261127044115_dispatch_gap_compare_diff_sample.sql");
const SET_MODE = fnText(await read("20261128070000_roster_helper_live.sql"), "dispatch_gap_set_mode");
const MIG = await read(MIG_NAME);
const OLD_RAW = fnText(await read(OLD_RAW_FILE), "contribution_auto_tasks_raw");
const NEW_RAW = fnText(MIG, "contribution_auto_tasks_raw");

const ARMS = ["policy_missing", "profile_gap", "policy_validity", "policy_election_missing"];
const ARM_NAMES = ARMS.map((a) => `raw:${a}`);

// ───────────────────────── A 文字層 ─────────────────────────
Deno.test("A1 新 raw 拿掉四個 [LIVE-GUARD] 後與前一版逐字相同；守門恰好四個", () => {
  assertEquals(NEW_RAW.split("[LIVE-GUARD]").length - 1, 4);
  let t = NEW_RAW.replace(/  WHERE gap_arm_mode\('raw:[a-z_]+'\) <> 'live'  -- \[LIVE-GUARD\]\n    AND /g, "  WHERE ");
  t = t.replace("WHERE (c.birth_year IS NULL OR current_position_missing(c.current_position) OR c.avatar_url IS NULL)\n",
    "WHERE c.birth_year IS NULL OR current_position_missing(c.current_position) OR c.avatar_url IS NULL\n");
  assertEquals(t, OLD_RAW);
});

Deno.test("A2 前一版 raw 就是目前最後一版、本支檔名最大；按鍵版拿掉 [KEY] 行＝整表版", async () => {
  const names: string[] = [];
  for await (const e of Deno.readDir(MIGRATIONS)) if (e.isFile && e.name.endsWith(".sql")) names.push(e.name);
  names.sort();
  let last = "";
  for (const n of names) if (n < MIG_NAME && (await read(n)).includes("CREATE OR REPLACE FUNCTION contribution_auto_tasks_raw(")) last = n;
  assertEquals(last, OLD_RAW_FILE, "前一版 raw 變了：要以最新的為底重做");
  for (const a of ARMS) {
    const full = fnText(MIG, `dispatch_gap_full_raw_${a}`);
    const keyed = fnText(MIG, `dispatch_gap_recompute_raw_${a}`);
    assertEquals(keyed.split("-- [KEY]").length - 1, 1, `${a} 按鍵版恰一行鍵過濾`);
    const stripped = keyed.split("\n").filter((l) => !l.includes("-- [KEY]")).join("\n")
      .replace(`dispatch_gap_recompute_raw_${a}(p_keys TEXT[])`, `dispatch_gap_full_raw_${a}()`);
    assertEquals(stripped, full, `${a} 按鍵版與整表版本體不同`);
  }
});

Deno.test("A3 檔頭：lock_timeout 10s、不新增排程、寫明回滾與每日呼叫量；八支函式登記、觸發器名稱齊全", () => {
  const code = noComments(MIG);
  assert(code.includes("SET LOCAL lock_timeout = '10s';"));
  assert(MIG.includes("回滾（") && MIG.includes("每日呼叫量變化：0"));
  assert(!/cron\.schedule|net\.http_/i.test(code), "不新增排程或對外呼叫");
  for (const a of ARMS) {
    assert(code.includes(`'raw:${a}', 'dispatch_gap_full_raw_${a}()', 'dispatch_gap_recompute_raw_${a}(text[])'`), `${a} 登記`);
    assert(code.includes(`dispatch_gap_set_mode(v_arm, 'live'`));
  }
  for (const t of ["policies", "politician_elections", "politicians", "source_refs_ins", "source_refs_upd", "source_refs_del", "elections", "regions", "activity_rules"]) {
    assert(code.includes(`CREATE TRIGGER trg_dispatch_gap_cb_${t}\n`), `缺觸發器 ${t}`);
  }
  // 觸發器放在自我檢查之後（表鎖到交易結束）
  assert(code.indexOf("CREATE TRIGGER") > code.indexOf("第一批切 live 後總表輸出"));
});

// ───────────────────────── 環境 ─────────────────────────
const RET = "RETURNS TABLE (task_id TEXT, task_type TEXT, target JSONB, what_we_need TEXT, hint_sources TEXT[], reward INTEGER, region TEXT) LANGUAGE sql STABLE";
const ENV = `
CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
CREATE TABLE fake_today (d DATE NOT NULL);
INSERT INTO fake_today VALUES ('2026-10-01');
CREATE FUNCTION activity_today(p_tz TEXT DEFAULT 'Asia/Taipei') RETURNS DATE LANGUAGE sql STABLE AS $$ SELECT d FROM fake_today $$;
CREATE TABLE elections (id INTEGER PRIMARY KEY, election_date DATE, election_reason TEXT);
CREATE TABLE regions (id SERIAL PRIMARY KEY, region TEXT);
CREATE TABLE politicians (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), name TEXT, party TEXT, region TEXT, birth_year INTEGER, current_position TEXT, avatar_url TEXT, merged_into UUID);
CREATE TABLE politician_elections (id SERIAL PRIMARY KEY, politician_id UUID, election_id INTEGER, election_type TEXT, candidacy_status TEXT, region_id INTEGER, source_note TEXT);
CREATE TABLE policies (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), politician_id UUID, title TEXT, status TEXT, origin TEXT, election_id INTEGER, proposed_date DATE, removed_at TIMESTAMPTZ);
CREATE TABLE sources (id SERIAL PRIMARY KEY, url TEXT);
CREATE TABLE source_refs (id SERIAL PRIMARY KEY, target_table TEXT, target_id TEXT, role TEXT, source_id INTEGER, created_at TIMESTAMPTZ DEFAULT now());
CREATE TABLE activity_rules (id SERIAL PRIMARY KEY, activity TEXT, params JSONB, priority INTEGER, enabled BOOLEAN DEFAULT true);
CREATE TABLE roster_check_scope (list_announced_on DATE);
CREATE FUNCTION candidacy_protocol_status(TEXT, BOOLEAN) RETURNS TEXT LANGUAGE sql IMMUTABLE AS $$ SELECT $1 $$;
CREATE FUNCTION candidacy_list_published(INTEGER, TEXT, DATE) RETURNS BOOLEAN LANGUAGE sql STABLE AS $$ SELECT true $$;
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
CREATE FUNCTION contribution_auto_tasks_arms() ${RET} AS $$ SELECT NULL::TEXT, NULL::TEXT, NULL::JSONB, NULL::TEXT, NULL::TEXT[], NULL::INTEGER, NULL::TEXT WHERE false $$;
`;

/** 舊版：從 20261115010000 的 raw 原文切出四段 SELECT 與它們的 CTE，裝成 oracle 函式（候選人狀態換算欄保留原樣） */
function oracleFns(): string {
  const a = OLD_RAW.indexOf("AS $function$\n") + "AS $function$\n".length;
  const body = OLD_RAW.slice(a, OLD_RAW.lastIndexOf("$function$;"));
  const head = body.slice(0, body.indexOf("  ours AS (")).replace(/\),\n$/, ")\n");
  const slice = (s: string, e: string) => body.slice(body.indexOf(s), body.indexOf(e, body.indexOf(s)));
  const br = {
    policy_missing: slice("  SELECT 'auto:policy_missing:'", "  UNION ALL\n  SELECT 'auto:profile_gap:'"),
    profile_gap: slice("  SELECT 'auto:profile_gap:'", "  UNION ALL\n  SELECT 'auto:policy_validity:'"),
    policy_validity: slice("  SELECT 'auto:policy_validity:'", "  UNION ALL\n  SELECT 'auto:progress_stale:'"),
    policy_election_missing: slice("  SELECT 'auto:policy_election_missing:'", "  UNION ALL\n  -- 登記截止"),
  };
  return Object.entries(br).map(([k, v]) =>
    `CREATE FUNCTION oracle_${k}() ${RET} AS $f$\n${k === "policy_validity" || k === "policy_election_missing" ? "" : head}${v}$f$;`).join("\n");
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

/** 固定母體：當屆 2026（今天 2026-10-01，投票日 2026-11-28）。逐筆註明會不會開哪一支 */
const FIXTURE = `
INSERT INTO elections VALUES (2022, '2022-11-26', 'regular'), (2026, '2026-11-28', 'regular'), (9001, '2026-12-20', 'by');
INSERT INTO regions (region) VALUES ('臺北市'), ('花蓮縣');
INSERT INTO activity_rules (activity, params, priority, enabled) VALUES ('mayor_policies', '{"election_types":["縣市長"],"max_policies":5}', NULL, true);
INSERT INTO sources (url) VALUES ('https://a.example/1'), ('https://a.example/2');
-- 人物
INSERT INTO politicians (id, name, party, region, birth_year, current_position, avatar_url) VALUES
 ('${U(1)}', '甲完整', '無黨', '臺北市', 1970, '市議員', 'https://img/1'),          -- 當屆參選、資料齊、有當屆承諾：什麼都不開
 ('${U(2)}', '乙缺出生', '無黨', '臺北市', NULL, '市議員', 'https://img/2'),         -- profile_gap（缺出生年）；有承諾
 ('${U(3)}', '丙缺全部', '甲黨', '花蓮縣', 1980, NULL, NULL),                        -- profile_gap（缺現職與照片）；沒承諾 → policy_missing
 ('${U(4)}', '丁沒承諾', '乙黨', '花蓮縣', 1975, '鄉長', 'https://img/4'),            -- policy_missing（名下有舊屆政見）
 ('${U(5)}', '戊退選', '無黨', '臺北市', NULL, NULL, NULL),                           -- 退選：都不開
 ('${U(6)}', '己縣市長', '無黨', '臺北市', 1960, '市長', 'https://img/6'),            -- 縣市長宣布參選、名下有舊屆政見：mayor_policies 規則排除 policy_missing
 ('${U(7)}', '庚村長', '無黨', '花蓮縣', NULL, '里長', NULL),                         -- 村里長：profile_gap 帶 ipdb 提示；policy_missing
 ('${U(8)}', '辛非當屆', '無黨', '臺北市', NULL, NULL, NULL);                         -- 只有 2022 參選：都不開（但有政見）
INSERT INTO politician_elections (politician_id, election_id, election_type, candidacy_status, region_id) VALUES
 ('${U(1)}', 2026, '縣市議員', 'filed', 1), ('${U(2)}', 2026, '縣市議員', 'declared', 1), ('${U(3)}', 2026, '縣市議員', 'registered', 2),
 ('${U(4)}', 2026, '鄉鎮市長', 'filed', 2), ('${U(5)}', 2026, '縣市議員', 'withdrawn', 1), ('${U(6)}', 2026, '縣市長', 'declared', 1),
 ('${U(7)}', 2026, '村里長', 'filed', 2), ('${U(8)}', 2022, '縣市議員', 'elected', 1), ('${U(1)}', 2022, '縣市議員', 'elected', 1);
-- 政見：有承諾／舊屆／沒掛屆別／沒出處／已移除
INSERT INTO policies (id, politician_id, title, status, origin, election_id, proposed_date, removed_at) VALUES
 ('${U(101)}', '${U(1)}', '甲的承諾', 'Campaign Pledge', NULL, 2026, '2026-08-01', NULL),
 ('${U(102)}', '${U(2)}', '乙的承諾（沒出處）', 'Campaign Pledge', NULL, 2026, '2026-08-02', NULL),
 ('${U(103)}', '${U(4)}', '丁的舊屆政見', 'In Progress', NULL, 2022, '2022-09-01', NULL),
 ('${U(104)}', '${U(8)}', '辛的政見（沒掛屆別、沒出處）', 'Campaign Pledge', NULL, NULL, '2022-08-01', NULL),
 ('${U(105)}', '${U(6)}', '己的舊屆政見', 'In Progress', NULL, 2022, '2022-01-01', NULL),
 ('${U(106)}', '${U(3)}', '丙的已移除承諾', 'Campaign Pledge', NULL, 2026, '2026-08-03', now()),
 ('${U(107)}', '${U(7)}', '庚的 origin 承諾', 'In Progress', 'pledge', 2026, '2026-08-04', NULL),
 ('${U(108)}', '${U(1)}', '甲的另一條（沒掛屆別，有出處）', 'In Progress', NULL, NULL, NULL, NULL);
INSERT INTO source_refs (target_table, target_id, role, source_id) VALUES
 ('policies', '${U(101)}', 'primary', 1), ('policies', '${U(103)}', 'primary', 2), ('policies', '${U(105)}', 'primary', 1),
 ('policies', '${U(107)}', 'primary', 1), ('policies', '${U(108)}', 'primary', 2), ('policies', '${U(102)}', 'secondary', 2),
 ('politicians', '${U(1)}', 'primary', 1);
`;

const diff = (db: PGlite, a: string, b: string) =>
  n(db, `SELECT count(*) AS v FROM ((SELECT * FROM ${a}) EXCEPT (SELECT * FROM ${b})) x`);

// ───────────────────────── B 並排比對 ─────────────────────────
Deno.test("B1 整表版＝舊版（raw 原文那段 SELECT）逐列相同，且各臂都有輸出", async () => {
  const db = await freshDb();
  await db.exec(FIXTURE);
  await db.exec(await migFns());
  const expected: Record<string, number> = { policy_missing: 2, profile_gap: 3, policy_validity: 2, policy_election_missing: 2 };
  for (const a of ARMS) {
    const old = `oracle_${a}()`, neu = `dispatch_gap_full_raw_${a}()`;
    assertEquals(await diff(db, old, neu), 0, `${a} 舊有新無`);
    assertEquals(await diff(db, neu, old), 0, `${a} 新有舊無`);
    assertEquals(await n(db, `SELECT count(*) AS v FROM ${old}`), await n(db, `SELECT count(*) AS v FROM ${neu}`));
    assertEquals(await n(db, `SELECT count(*) AS v FROM ${neu}`), expected[a], `${a} 預期開題數（母體固定）`);
  }
  await db.close();
});

/** 把遷移的函式段（八支函式）取出來：只跑函式，不跑對帳與觸發器 */
async function migFns(): Promise<string> {
  let s = "";
  for (const a of ARMS) s += fnText(MIG, `dispatch_gap_full_raw_${a}`) + "\n" + fnText(MIG, `dispatch_gap_recompute_raw_${a}`) + "\n";
  return s;
}

Deno.test("B2 具體開題名單（母體固定）", async () => {
  const db = await freshDb();
  await db.exec(FIXTURE);
  await db.exec(await migFns());
  const ids = async (a: string) => (await db.query<{ k: string }>(`SELECT task_id AS k FROM dispatch_gap_full_raw_${a}() ORDER BY 1`)).rows.map((r) => r.k.split(":").pop()!);
  // 丙、丁、庚：甲有承諾、乙有承諾、戊退選、己縣市長有舊政見被規則排除、庚的 origin=pledge 算承諾所以不開 → 丙、丁
  assertEquals(await ids("policy_missing"), [U(3), U(4)]);
  assertEquals(await ids("profile_gap"), [U(2), U(3), U(7)]);
  assertEquals(await ids("policy_validity"), [U(102), U(104)].sort());
  assertEquals(await ids("policy_election_missing"), [U(104), U(108)].sort());
  await db.close();
});

Deno.test("B3 按鍵版：任意鍵子集＝整表版同樣過濾；不認得的鍵與空陣列回 0 列", async () => {
  const db = await freshDb();
  await db.exec(FIXTURE);
  await db.exec(await migFns());
  for (const a of ARMS) {
    const all = (await db.query<{ k: string }>(`SELECT task_id AS k FROM dispatch_gap_full_raw_${a}()`)).rows.map((r) => r.k);
    for (const ks of [all, all.slice(0, 1), all.slice(1)]) {
      const arr = `ARRAY[${ks.map((k) => `'${k}'`).join(",")}]::TEXT[]`;
      const keyedQ = `SELECT * FROM dispatch_gap_recompute_raw_${a}(${arr})`;
      const fullQ = `SELECT * FROM dispatch_gap_full_raw_${a}() f WHERE f.task_id = ANY (${arr})`;
      assertEquals(await n(db, `SELECT count(*) AS v FROM (${keyedQ} EXCEPT ${fullQ}) x`), 0, `${a} 多出列`);
      assertEquals(await n(db, `SELECT count(*) AS v FROM (${fullQ} EXCEPT ${keyedQ}) x`), 0, `${a} 缺列`);
    }
    assertEquals(await n(db, `SELECT count(*) AS v FROM dispatch_gap_recompute_raw_${a}(ARRAY['x']::TEXT[])`), 0);
    assertEquals(await n(db, `SELECT count(*) AS v FROM dispatch_gap_recompute_raw_${a}(ARRAY[]::TEXT[])`), 0);
  }
  await db.close();
});

// ───────────────────────── C 守門讓分支不跑 ─────────────────────────
Deno.test("C1 新 raw 的四個分支：模式非 live 時輸出＝舊版；live 時該臂 0 列，EXPLAIN 顯示 never executed", async () => {
  const db = await freshDb();
  await db.exec(FIXTURE);
  // 取新 raw 裡的四個分支（含 CTE）當獨立查詢
  const a = NEW_RAW.indexOf("AS $function$\n") + "AS $function$\n".length;
  const body = NEW_RAW.slice(a, NEW_RAW.lastIndexOf("$function$;"));
  const head = body.slice(0, body.indexOf("  ours AS (")).replace(/\),\n$/, ")\n");
  const sl = (s: string, e: string) => body.slice(body.indexOf(s), body.indexOf(e, body.indexOf(s)));
  const branches = [
    sl("  SELECT 'auto:policy_missing:'", "  UNION ALL\n  SELECT 'auto:profile_gap:'"),
    sl("  SELECT 'auto:profile_gap:'", "  UNION ALL\n  SELECT 'auto:policy_validity:'"),
    sl("  SELECT 'auto:policy_validity:'", "  UNION ALL\n  SELECT 'auto:progress_stale:'"),
    sl("  SELECT 'auto:policy_election_missing:'", "  UNION ALL\n  -- 登記截止"),
  ];
  const q = `${head}${branches.join("  UNION ALL\n")}`;
  await db.exec(`CREATE FUNCTION new_four() ${RET} AS $f$ ${q} $f$;`);
  await db.exec(`CREATE FUNCTION old_four() ${RET} AS $f$ SELECT * FROM oracle_policy_missing() UNION ALL SELECT * FROM oracle_profile_gap() UNION ALL SELECT * FROM oracle_policy_validity() UNION ALL SELECT * FROM oracle_policy_election_missing() $f$;`);
  await db.exec(`INSERT INTO dispatch_gap_arms (arm, mode) VALUES ${ARM_NAMES.map((x) => `('${x}','off')`).join(",")} ON CONFLICT DO NOTHING`);
  assertEquals(await diff(db, "new_four()", "old_four()"), 0);
  assertEquals(await diff(db, "old_four()", "new_four()"), 0);
  const total = await n(db, "SELECT count(*) AS v FROM new_four()");
  assert(total > 0);
  for (const arm of ARM_NAMES) {
    await db.exec(`UPDATE dispatch_gap_arms SET mode = 'live' WHERE arm = '${arm}'`);
    const left = await n(db, `SELECT count(*) AS v FROM new_four() WHERE 'raw:' || task_type = '${arm}'`);
    assertEquals(left, 0, `${arm} live 後該分支還在輸出`);
    await db.exec(`UPDATE dispatch_gap_arms SET mode = 'off' WHERE arm = '${arm}'`);
  }
  await db.exec("UPDATE dispatch_gap_arms SET mode = 'live'");
  assertEquals(await n(db, "SELECT count(*) AS v FROM new_four()"), 0);
  const planOf = async () => (await db.query<Record<string, string>>(`EXPLAIN (ANALYZE, COSTS OFF, TIMING OFF) ${q}`)).rows.map((r) => Object.values(r)[0]).join("\n");
  const live = await planOf();
  assert(/never executed/.test(live), `live 時應有 never executed：\n${live}`);
  await db.exec("UPDATE dispatch_gap_arms SET mode = 'off'");
  assert(!/never executed/.test(await planOf()), "非 live 時分支都要執行");
  await db.close();
});

// ───────────────────────── D 遷移與 E 事件 ─────────────────────────
async function migratedDb(): Promise<PGlite> {
  const db = await freshDb();
  await db.exec(FIXTURE);
  await db.exec("SET check_function_bodies = off");
  await db.exec(MIG);
  return db;
}
const gapsOf = async (db: PGlite, arm: string) =>
  JSON.stringify((await db.query(`SELECT gap_key, payload FROM dispatch_gaps WHERE arm = 'raw:${arm}' AND closed_at IS NULL ORDER BY gap_key`)).rows);
const fullOf = async (db: PGlite, arm: string) =>
  JSON.stringify((await db.query(`SELECT task_id AS gap_key, to_jsonb(t) - 'task_id' - 'arm' - 'opened_by' AS payload FROM dispatch_gap_full_raw_${arm}() t ORDER BY task_id`)).rows);
/** drain 之後常駐表＝整表版逐列相同（事件版與整批重跑一致） */
async function assertSynced(db: PGlite, step: string) {
  await db.exec("SELECT dispatch_gap_drain(1000)");
  assertEquals(await n(db, "SELECT count(*) AS v FROM dispatch_gap_events WHERE processed_at IS NULL"), 0, `${step}：事件沒消化完`);
  for (const a of ARMS) assertEquals(await gapsOf(db, a), await fullOf(db, a), `${step}：${a} 事件版與整表版不一致`);
}
const openN = (db: PGlite, key: string) => n(db, `SELECT count(*) AS v FROM dispatch_gaps WHERE gap_key = '${key}' AND closed_at IS NULL`);

Deno.test("D1 遷移：四支切 live、開著的列數＝即時筆數、九個觸發器齊全", async () => {
  const db = await migratedDb();
  for (const a of ARM_NAMES) assertEquals(await one(db, `SELECT mode AS v FROM dispatch_gap_arms WHERE arm = '${a}'`), "live");
  await assertSynced(db, "遷移後");
  const trg = (await db.query<{ t: string }>("SELECT tgname AS t FROM pg_trigger WHERE tgname LIKE 'trg_dispatch_gap_cb_%' ORDER BY 1")).rows.map((r) => r.t);
  assertEquals(trg.length, 9);
  await db.close();
});

Deno.test("E1 事件逐步：新增人物、改欄位、加刪政見、加刪出處、改屆別、改縣市名、換屆、改規則；每步 drain 後與整批重跑一致", async () => {
  const db = await migratedDb();
  await db.exec(`INSERT INTO politicians (id, name, party, region) VALUES ('${U(20)}', '新人', '無黨', '花蓮縣')`);
  await db.exec(`INSERT INTO politician_elections (politician_id, election_id, election_type, candidacy_status, region_id) VALUES ('${U(20)}', 2026, '縣市議員', 'declared', 2)`);
  await assertSynced(db, "新增人物");
  assertEquals(await openN(db, `auto:profile_gap:${U(20)}`), 1);
  assertEquals(await openN(db, `auto:policy_missing:${U(20)}`), 1);
  await db.exec(`UPDATE politicians SET birth_year = 1990, current_position = '議員', avatar_url = 'https://i/20' WHERE id = '${U(20)}'`);
  await assertSynced(db, "補人物欄位");
  assertEquals(await openN(db, `auto:profile_gap:${U(20)}`), 0);
  await db.exec(`INSERT INTO policies (id, politician_id, title, status, election_id) VALUES ('${U(120)}', '${U(20)}', '新承諾', 'Campaign Pledge', 2026)`);
  await assertSynced(db, "加政見");
  assertEquals(await openN(db, `auto:policy_missing:${U(20)}`), 0);
  assertEquals(await openN(db, `auto:policy_validity:${U(120)}`), 1);
  await db.exec(`INSERT INTO source_refs (target_table, target_id, role, source_id) VALUES ('policies', '${U(120)}', 'primary', 1)`);
  await assertSynced(db, "加出處");
  assertEquals(await openN(db, `auto:policy_validity:${U(120)}`), 0);
  await db.exec(`DELETE FROM source_refs WHERE target_id = '${U(120)}'`);
  await assertSynced(db, "刪出處");
  assertEquals(await openN(db, `auto:policy_validity:${U(120)}`), 1);
  await db.exec(`UPDATE policies SET election_id = NULL WHERE id = '${U(120)}'`);
  await assertSynced(db, "清屆別");
  assertEquals(await openN(db, `auto:policy_election_missing:${U(120)}`), 1);
  await db.exec(`UPDATE policies SET election_id = 2026 WHERE id = '${U(120)}'`);
  await assertSynced(db, "補屆別");
  await db.exec(`UPDATE policies SET removed_at = now() WHERE id = '${U(120)}'`);
  await assertSynced(db, "移除政見");
  assertEquals(await openN(db, `auto:policy_missing:${U(20)}`), 1);
  await db.exec(`UPDATE politicians SET name = '辛改名', region = '花蓮縣' WHERE id = '${U(8)}'`);
  await assertSynced(db, "人物改名");
  assert((await gapsOf(db, "policy_validity")).includes("辛改名"));
  await db.exec("UPDATE regions SET region = '台北市' WHERE id = 1");
  await assertSynced(db, "縣市改名");
  assert((await gapsOf(db, "profile_gap")).includes("台北市"));
  await db.exec(`UPDATE politician_elections SET candidacy_status = 'withdrawn' WHERE politician_id = '${U(2)}' AND election_id = 2026`);
  await assertSynced(db, "退選");
  await db.exec(`DELETE FROM politician_elections WHERE politician_id = '${U(3)}' AND election_id = 2026`);
  await assertSynced(db, "刪參選紀錄");
  await db.exec(`UPDATE activity_rules SET params = '{"election_types":["縣市長","鄉鎮市長"],"max_policies":5}' WHERE activity = 'mayor_policies'`);
  await assertSynced(db, "改 mayor_policies");
  // 換屆：今天跨過 2026 投票日、2030 是下一場；換屆不是任何一筆資料的變更，由日期翻轉補整臂事件
  await db.exec("INSERT INTO elections VALUES (2030, '2030-11-30', 'regular')");
  await db.exec("UPDATE fake_today SET d = '2026-11-29'");
  for (const a of ["raw:profile_gap", "raw:policy_missing", "raw:policy_election_missing"]) await db.exec(`SELECT dispatch_gap_enqueue('${a}', '*', 'date_flip')`);
  await assertSynced(db, "換屆");
  assertEquals(await n(db, "SELECT count(*) AS v FROM dispatch_gap_full_raw_profile_gap()"), 0, "換屆後沒人在 2030 參選");
  await db.close();
});

Deno.test("F1 日期翻轉：投票日前後補三支整臂事件；離選舉很遠什麼都不補", async () => {
  const db = await migratedDb();
  await db.exec("SELECT dispatch_gap_drain(1000)");
  // 全部選舉都推到很遠：日期翻轉的窗口是 [假時鐘, 真今天+1]，只推 2022、2026 兩場的話，
  // 別的選舉（補選、重行選舉等）日期一旦落進這個窗口（真今天一天天往後走）就會讓「什麼都不補」變成補了 1 筆，測試隨日期自己變紅。
  await db.exec("UPDATE elections SET election_date = '2035-01-01'");
  await db.exec("DELETE FROM dispatch_gap_events");
  assertEquals(await n(db, "SELECT dispatch_gap_date_flip_roster() AS v"), 0);
  assertEquals(await n(db, "SELECT count(*) AS v FROM dispatch_gap_events"), 0);
  await db.exec("UPDATE elections SET election_date = CURRENT_DATE - 1 WHERE id = 2026");
  await db.exec("DELETE FROM dispatch_gap_events");
  assertEquals(await n(db, "SELECT dispatch_gap_date_flip_roster() AS v"), 1);
  const arms = (await db.query<{ a: string }>("SELECT arm AS a FROM dispatch_gap_events WHERE scope_key = '*' AND kind = 'date_flip' ORDER BY 1")).rows.map((r) => r.a);
  for (const a of ["raw:profile_gap", "raw:policy_missing", "raw:policy_election_missing"]) assert(arms.includes(a), `缺 ${a}`);
  assert(!arms.includes("raw:policy_validity"), "validity 與屆別無關，不補");
  await db.close();
});

Deno.test("G1 還原驗證：拿掉政見觸發器，常駐表會落後於整表版", async () => {
  const db = await migratedDb();
  await db.exec("SELECT dispatch_gap_drain(1000)");
  await db.exec("DROP TRIGGER trg_dispatch_gap_cb_policies ON policies");
  await db.exec(`INSERT INTO policies (id, politician_id, title, status, election_id) VALUES ('${U(121)}', '${U(3)}', '無事件承諾', 'Campaign Pledge', 2026)`);
  await db.exec("SELECT dispatch_gap_drain(1000)");
  assert((await gapsOf(db, "policy_missing")) !== (await fullOf(db, "policy_missing")), "沒有觸發器時常駐表應落後於整表版");
  await db.close();
});
