/**
 * 2022 當選者任內政見補抄（migration 20261130010000；維護者 2026-11-30 拍板，更正 2026-11-12 的「2022 屆不再補政見派工」）。
 *
 * 範圍：2022 當選的縣市長／縣市議員／鄉鎮市長／直轄市山地原住民區長，沒有 2022（含重行選舉 4）政見、所在選區有選舉公報的人；
 * 不含村里長、鄉鎮市民代表、直轄市山地原住民區民代表，也不含落選者。
 *
 *   A. 文字層：時間戳、新函式＝前一版（20261011310000）只加三處標記、task_band_seconds 只加 priority_days、快取 epoch 失效
 *   B. PGlite 行為（母體樣本）：議員缺政見者開題、村里長／代表／落選不開、已有政見（含重行選舉別名）不開、沒公報不開、
 *      2024 與 2026 的既有行為不變、被合併的人不開
 *   C. 優先序：2022 補抄排在 2026 人物基本資料之前、2026 縣市議員抄公報之後；其他型別與其他屆不受影響
 *   還原驗證：拿掉任一處標記，B 的對應樣本就會變紅（見最後兩個測試）
 */
import { assert, assertEquals, assertStringIncludes } from "jsr:@std/assert@1";
import { PGlite } from "npm:@electric-sql/pglite@0.2.17";
import { fnText, latestFn, migrationNames, readMig } from "./arms-pglite.ts";

const MIG_NAME = "20261130010000_term_pledge_backfill_2022.sql";
const PREV_NAME = "20261011310000_campaign_election_arms_2.sql";
const MIG = await readMig(MIG_NAME);
const ARM = fnText(MIG, "contribution_auto_tasks_term_policies");
const PREV_ARM = fnText(await readMig(PREV_NAME), "contribution_auto_tasks_term_policies");

/** 去掉註解（整行與行尾的 --；字串裡沒有 --）並壓縮空白 */
const squash = (s: string) => s.split("\n").map((l) => l.replace(/--.*$/, "")).join(" ").replace(/\s+/g, " ").trim();

// ============================================================
// A. 文字層
// ============================================================
Deno.test("A1 前一版臂定義是 20261011310000，時間戳大於 main 上最新一支", async () => {
  const defining: string[] = [];
  for (const n of await migrationNames()) if ((await readMig(n)).includes("CREATE OR REPLACE FUNCTION contribution_auto_tasks_term_policies(")) defining.push(n);
  assertEquals(defining[defining.indexOf(MIG_NAME) - 1], PREV_NAME, "前一版變了：要以最新的為底重做");
  assert(MIG_NAME > "20261129060000_ladder_not_found_30d.sql");
});

Deno.test("A2 臂函式＝前一版加三處標記：拿掉三處後逐字相同（說明文字、去重、村里長限量、task_id 都沒被順手動到）", () => {
  let s = squash(ARM);
  const cut = (needle: string) => {
    const n = squash(needle);
    assertEquals(s.split(n).length - 1, 1, `新函式裡 ${n.slice(0, 60)} 要剛好一處`);
    s = s.replace(n, "");
  };
  cut(`AND (NOT cfg.elected_only
            OR EXISTS (SELECT 1 FROM pb b0 WHERE b0.politician_id = pe.politician_id AND b0.election_id = pe.election_id AND b0.election_type::TEXT = pe.election_type::TEXT))`);
  cut("AND NOT cfg.elected_only");
  cut(`AND NOT EXISTS (SELECT 1 FROM election_task_config c2 JOIN policies pl2 ON pl2.election_id = ANY (c2.alias_election_ids)
                        WHERE c2.election_id = i0.election_id AND pl2.politician_id = i0.politician_id AND pl2.removed_at IS NULL)`);
  assertEquals(s.replace(/\s+/g, " "), squash(PREV_ARM));
});

Deno.test("A3 三處改動都有標記，且不改函式簽名、不動派工總表", () => {
  assertEquals(MIG.split(">>> 2022 補抄").length - 1, 3);
  assertEquals(MIG.split("<<< 2022 補抄").length - 1, 2, "兩個區塊有結尾標記，from_bulletin 那一處是行尾標記");
  assertStringIncludes(ARM, "RETURNS TABLE(task_id text, task_type text, target jsonb, what_we_need text, hint_sources text[], reward integer, region text)");
  assert(!MIG.includes("FUNCTION contribution_auto_tasks_arms"), "不重寫派工總表");
  assert(!/\b(DROP|DELETE)\b/i.test(MIG.split("\n").filter((l) => !l.trim().startsWith("--")).join("\n")), "只加不刪");
});

Deno.test("A4 task_band_seconds＝前一版加 term_policy_missing 的 priority_days，其他型別一字不動；快取 epoch 失效一次", async () => {
  const prev = squash(await latestFn("task_band_seconds", MIG_NAME));
  const neu = squash(fnText(MIG, "task_band_seconds"));
  const added = squash(`+ CASE WHEN p_task_type = 'term_policy_missing'
                 THEN COALESCE((SELECT c.priority_days FROM election_task_config c WHERE c.election_id = election_id_or_null(p_target->>'election_id')), 0)
                 ELSE 0 END`);
  assertEquals(neu.split(added).length - 1, 1);
  assertEquals(neu.replace(added, "").replace(/\s/g, ""), prev.replace(/\s/g, ""));
  assertStringIncludes(MIG, "UPDATE task_priority_cache_state SET epoch = epoch + 1 WHERE id = 1;");
});

Deno.test("A5 遷移：新欄位預設不影響其他屆、2022 那列設定、不新增排程／觸發器／型別／臂", () => {
  const code = MIG.split("\n").filter((l) => !l.trim().startsWith("--")).join("\n");
  assertStringIncludes(code, "ADD COLUMN IF NOT EXISTS elected_only       BOOLEAN NOT NULL DEFAULT false");
  assertStringIncludes(code, "priority_days      INTEGER NOT NULL DEFAULT 0");
  assertStringIncludes(code, "alias_election_ids INTEGER[] NOT NULL DEFAULT '{}'");
  assertStringIncludes(code, "positions = ARRAY['縣市長', '縣市議員', '鄉鎮市長', '直轄市山地原住民區長']");
  assertStringIncludes(code, "WHERE election_id = 2022;");
  assert(!/cron\.schedule|CREATE TRIGGER|net\.http_/i.test(code), "沒有新排程、觸發器或對外呼叫");
});

// ============================================================
// B. PGlite 行為
// ============================================================
const U = (n: number) => `00000000-0000-0000-0000-${String(n).padStart(12, "0")}`;
const P = { A: U(1), B: U(2), C: U(3), D: U(4), E: U(5), F: U(6), G: U(7), H: U(8), I: U(9), J: U(10), K: U(11), L: U(12), M: U(13), N: U(14), O: U(15) };

const SCHEMA = `
CREATE TABLE elections (id integer PRIMARY KEY, election_date date, election_reason text);
INSERT INTO elections VALUES (4, '2022-12-18', 'rerun'), (2022, '2022-11-26', 'regular'), (2024, '2024-01-13', 'regular'), (2026, '2026-11-28', 'regular');
CREATE TABLE politicians (id uuid PRIMARY KEY, name text, party text, region text, merged_into uuid);
CREATE TABLE regions (id integer PRIMARY KEY, region text);
CREATE TABLE politician_elections (id serial PRIMARY KEY, politician_id uuid, election_id integer, election_type text, region_id integer, candidacy_status text);
CREATE TABLE policies (id serial PRIMARY KEY, politician_id uuid, election_id integer, removed_at timestamptz);
CREATE TABLE task_dispatches (task_id text PRIMARY KEY);
CREATE TABLE politician_bulletins (politician_id uuid, election_id integer, election_type text, election_result text, region text, sub_region text, village text,
  cand_no integer, elected boolean, urls text[], match_basis text);
CREATE TABLE election_task_config (election_id integer PRIMARY KEY, positions text[] NOT NULL DEFAULT '{}', bulletin_roc_year integer NOT NULL, bulletin_hint text, scope_note text,
  enabled boolean NOT NULL DEFAULT false, note text, updated_at timestamptz NOT NULL DEFAULT now(),
  elected_only boolean NOT NULL DEFAULT false, priority_days integer NOT NULL DEFAULT 0, alias_election_ids integer[] NOT NULL DEFAULT '{}');
INSERT INTO election_task_config (election_id, positions, bulletin_roc_year, enabled, elected_only, priority_days, alias_election_ids) VALUES
  (2022, ARRAY['縣市長', '縣市議員', '鄉鎮市長', '直轄市山地原住民區長'], 111, true, true, 500, ARRAY[4]),
  (2024, ARRAY['立法委員'], 113, true, false, 0, '{}'),
  (2026, ARRAY['縣市長', '縣市議員', '鄉鎮市長'], 115, true, false, 0, '{}');
CREATE FUNCTION term_policy_village_cap() RETURNS integer LANGUAGE sql AS $$ SELECT 300 $$;
CREATE FUNCTION campaign_election_id() RETURNS integer LANGUAGE sql AS $$ SELECT 2026 $$;
CREATE FUNCTION activity_today() RETURNS date LANGUAGE sql AS $$ SELECT DATE '2026-11-30' $$;
`;

/** 人物樣本：[代號, 職位, 屆別, 狀態, 有公報, 2022 政見, 重行選舉 4 政見, 被合併] */
type Person = [keyof typeof P, string, number, string, boolean, boolean, boolean, boolean];
const PEOPLE: Person[] = [
  ["A", "縣市議員", 2022, "elected", true, false, false, false], //  開：議員缺政見、有公報
  ["B", "縣市議員", 2022, "elected", true, true, false, false], //   不開：已有 2022 政見
  ["C", "縣市議員", 2022, "elected", false, false, false, false], // 不開：沒公報
  ["D", "鄉鎮市長", 2022, "elected", true, false, false, false], //  開
  ["E", "直轄市山地原住民區長", 2022, "elected", true, false, false, false], // 開
  ["F", "縣市議員", 2022, "not_elected", true, false, false, false], // 不開：落選
  ["G", "村里長", 2022, "elected", true, false, false, false], //     不開：村里長
  ["H", "鄉鎮市民代表", 2022, "elected", true, false, false, false], // 不開：代表會
  ["I", "村里長", 2022, "not_elected", true, false, false, false], // 不開
  ["J", "縣市長", 2022, "elected", true, false, true, false], //     不開：重行選舉（別名屆別 4）已有政見
  ["K", "縣市長", 2022, "elected", true, false, false, false], //    開
  ["L", "縣市議員", 2022, "elected", true, false, false, true], //   不開：被合併
  ["M", "立法委員", 2024, "elected", false, false, false, false], // 開：2024 既有行為（當選人、沒公報也派）
  ["N", "縣市議員", 2026, "not_elected", true, false, false, false], // 開：2026 既有行為（有公報的參選人，落選也派）
  ["O", "直轄市山地原住民區民代表", 2022, "elected", true, false, false, false], // 不開：區民代表
];
const EXPECTED_OPEN = ["A", "D", "E", "K", "M", "N"];

async function buildDb(armSql: string): Promise<PGlite> {
  const db = new PGlite();
  await db.exec(SCHEMA);
  await db.exec(await latestFn("election_id_or_null"));
  for (const [k, type, eid, status, bulletin, pol22, pol4, merged] of PEOPLE) {
    const id = P[k];
    await db.exec(`INSERT INTO politicians VALUES ('${id}', '候選人${k}', '無黨籍', '測試縣', ${merged ? `'${P.A}'` : "NULL"})`);
    await db.exec(`INSERT INTO politician_elections (politician_id, election_id, election_type, candidacy_status) VALUES ('${id}', ${eid}, '${type}', '${status}')`);
    if (bulletin) {
      await db.exec(`INSERT INTO politician_bulletins VALUES ('${id}', ${eid}, '${type}', '${status}', '測試縣', '甲區', NULL, 3, ${status === "elected"},
        ARRAY['https://eebulletin.example/${k}.pdf'], 'x')`);
    }
    if (pol22) await db.exec(`INSERT INTO policies (politician_id, election_id) VALUES ('${id}', 2022)`);
    if (pol4) await db.exec(`INSERT INTO policies (politician_id, election_id) VALUES ('${id}', 4)`);
  }
  await db.exec(armSql);
  return db;
}
const openIds = async (db: PGlite): Promise<string[]> => {
  const r = await db.query<{ task_id: string }>("SELECT task_id FROM contribution_auto_tasks_term_policies() ORDER BY task_id");
  return r.rows.map((x) => x.task_id);
};
const taskOf = (k: keyof typeof P, eid: number) => `auto:term_policy_missing:${P[k]}:${eid}`;
const expectedTasks = () => EXPECTED_OPEN.map((k) => taskOf(k as keyof typeof P, PEOPLE.find((p) => p[0] === k)![2])).sort();

Deno.test("B1 母體樣本：議員缺政見者開題；村里長、代表會、落選、已有政見（含重行選舉）、沒公報、被合併都不開；2024、2026 既有行為不變", async () => {
  const db = await buildDb(ARM);
  assertEquals(await openIds(db), expectedTasks());
  await db.close();
});

Deno.test("B2 題目內容：沿用既有格式，帶該屆公報網址、號次、選舉區與 election_id", async () => {
  const db = await buildDb(ARM);
  const r = await db.query<{ target: Record<string, unknown>; what_we_need: string; hint_sources: string[]; task_type: string }>(
    `SELECT task_type, target, what_we_need, hint_sources FROM contribution_auto_tasks_term_policies() WHERE task_id = '${taskOf("A", 2022)}'`);
  const row = r.rows[0];
  assertEquals(row.task_type, "term_policy_missing");
  assertEquals(row.target.election_id, 2022);
  assertEquals(row.target.election_type, "縣市議員");
  assertEquals(row.target.election_result, "elected");
  assertEquals(row.target.bulletin_urls, ["https://eebulletin.example/A.pdf"]);
  assertEquals(row.target.cand_no, 3);
  assertStringIncludes(row.what_we_need, "沒有任何 2022 這一屆的政見");
  assertStringIncludes(row.what_we_need, "https://eebulletin.example/A.pdf");
  assertStringIncludes(row.what_we_need, "Campaign Pledge");
  assert(row.hint_sources[0].startsWith("https://eebulletin.example/A.pdf"));
  await db.close();
});

Deno.test("B3 補上一筆 2022 政見後那件任務消失（缺口收回）；補在重行選舉別名屆別也算有", async () => {
  const db = await buildDb(ARM);
  await db.exec(`INSERT INTO policies (politician_id, election_id) VALUES ('${P.A}', 2022)`);
  await db.exec(`INSERT INTO policies (politician_id, election_id) VALUES ('${P.K}', 4)`);
  const ids = await openIds(db);
  assert(!ids.includes(taskOf("A", 2022)));
  assert(!ids.includes(taskOf("K", 2022)));
  assert(ids.includes(taskOf("D", 2022)));
  await db.close();
});

Deno.test("B4 已移除的政見不算有", async () => {
  const db = await buildDb(ARM);
  await db.exec(`UPDATE policies SET removed_at = now() WHERE politician_id = '${P.B}'`);
  assert((await openIds(db)).includes(taskOf("B", 2022)));
  await db.close();
});

Deno.test("B5 關掉 2022（enabled=false）就整屆不派；elected_only 關掉就回到舊行為（落選、村里長、代表都派）", async () => {
  const db = await buildDb(ARM);
  await db.exec("UPDATE election_task_config SET enabled = false WHERE election_id = 2022");
  assertEquals((await openIds(db)).filter((t) => t.endsWith(":2022")), []);
  await db.exec("UPDATE election_task_config SET enabled = true, elected_only = false WHERE election_id = 2022");
  const ids = await openIds(db);
  for (const k of ["F", "G", "H", "I", "O"] as const) assert(ids.includes(taskOf(k, 2022)), `elected_only 關掉時 ${k} 應被派（舊行為）`);
  await db.close();
});

Deno.test("B6 還原驗證：from_bulletin 不排除 elected_only，落選者與村里長、代表會就被派出（樣本會紅）", async () => {
  const broken = ARM.replace("AND cfg.enabled AND NOT cfg.elected_only", "AND cfg.enabled");
  assert(broken !== ARM);
  const db = await buildDb(broken);
  const ids = await openIds(db);
  assert(ids.includes(taskOf("F", 2022)) && ids.includes(taskOf("G", 2022)), "改壞後落選者、村里長會被派出，B1 才守得住");
  assert(JSON.stringify(ids) !== JSON.stringify(expectedTasks()));
  await db.close();
});

Deno.test("B7 還原驗證：拿掉別名屆別判斷，重行選舉已有政見的人又被派出；拿掉公報要求，沒公報的人被派出", async () => {
  const noAlias = ARM.replace(/-- >>> 2022 補抄：別名屆別[\s\S]*?-- <<< 2022 補抄\n/, "");
  assert(noAlias !== ARM);
  let db = await buildDb(noAlias);
  assert((await openIds(db)).includes(taskOf("J", 2022)));
  await db.close();

  const noBulletin = ARM.replace(/-- >>> 2022 補抄：elected_only 的屆別，所在選區要有公報[\s\S]*?-- <<< 2022 補抄\n/, "");
  assert(noBulletin !== ARM);
  db = await buildDb(noBulletin);
  assert((await openIds(db)).includes(taskOf("C", 2022)));
  await db.close();
});

// ============================================================
// C. 優先序
// ============================================================
const DAY = 86400;
async function priorityDb(): Promise<PGlite> {
  const db = new PGlite();
  await db.exec(`
    CREATE TABLE elections (id integer PRIMARY KEY, election_date date NOT NULL, election_reason text);
    INSERT INTO elections VALUES (4, '2022-12-18', 'rerun'), (2022, '2022-11-26', 'regular'), (2024, '2024-01-13', 'regular'), (2026, '2026-11-28', 'regular');
    CREATE TABLE politician_elections (id serial PRIMARY KEY, politician_id uuid NOT NULL, election_id integer, election_type text);
    CREATE TABLE election_task_config (election_id integer PRIMARY KEY, priority_days integer NOT NULL DEFAULT 0);
    INSERT INTO election_task_config VALUES (2022, 500), (2024, 0), (2026, 0);
    CREATE FUNCTION contribution_level_text(p uuid) RETURNS text LANGUAGE sql STABLE AS $$ SELECT NULL::text $$;
  `);
  for (const f of ["uuid_or_null", "election_id_or_null", "election_level_days", "task_kind_days_by_type", "task_has_level", "task_target_level_text", "task_level_text",
    "task_level_days", "task_kind_days", "task_band_seconds", "election_year_priority_seconds", "latest_election_base_seconds", "task_year_priority_seconds"]) {
    await db.exec(await latestFn(f));
  }
  return db;
}
const lit = (o: unknown) => `'${JSON.stringify(o).replaceAll("'", "''")}'::jsonb`;
const days = async (db: PGlite, type: string, target: Record<string, unknown>): Promise<number> => {
  const r = await db.query<{ v: string }>(`SELECT (task_year_priority_seconds(${lit(target)}, false) + task_band_seconds('${type}', ${lit(target)}))::text AS v`);
  return Number(r.rows[0].v) / DAY;
};

Deno.test("C1 2022 補抄＝屆基準 2200 ＋ 層級 ＋ 任內政見 13 ＋ 500 天；2024 與 2026 的任內政見不加", async () => {
  const db = await priorityDb();
  assertEquals(await days(db, "term_policy_missing", { election_id: 2022, election_type: "縣市議員" }), 2200 + 130 + 13 + 500);
  assertEquals(await days(db, "term_policy_missing", { election_id: 2022, election_type: "鄉鎮市長" }), 2200 + 110 + 13 + 500);
  assertEquals(await days(db, "term_policy_missing", { election_id: 2022, election_type: "縣市長" }), 2200 + 170 + 13 + 500);
  assertEquals(await days(db, "term_policy_missing", { election_id: 2024, election_type: "立法委員" }), 2400 + 130 + 13);
  assertEquals(await days(db, "term_policy_missing", { election_id: 2026, election_type: "縣市議員" }), 2600 + 130 + 13);
  await db.close();
});

Deno.test("C2 其他型別不受 priority_days 影響（2022 的 policy_missing、profile_gap 照舊）", async () => {
  const db = await priorityDb();
  assertEquals(await days(db, "policy_missing", { election_id: 2022, election_type: "縣市議員" }), 2200 + 130 + 175);
  assertEquals(await days(db, "profile_gap", { election_id: 2022, election_type: "縣市議員" }), 2200 + 130 + 8);
  await db.close();
});

Deno.test("C3 排序位置：2022 補抄在 2026 人物基本資料與 2026 村里長抄公報之前、2026 縣市議員抄公報之後（越大越先派）", async () => {
  const db = await priorityDb();
  const backfill = await days(db, "term_policy_missing", { election_id: 2022, election_type: "縣市議員" });
  const profile2026 = await days(db, "profile_gap", { election_id: 2026, election_type: "縣市長" }); // 2026 最高層級的基本資料缺口
  const village2026 = await days(db, "policy_missing", { election_id: 2026, election_type: "村里長" });
  const council2026 = await days(db, "policy_missing", { election_id: 2026, election_type: "縣市議員" });
  assert(backfill > profile2026, `${backfill} > ${profile2026}`);
  assert(backfill > village2026, `${backfill} > ${village2026}`);
  assert(backfill < council2026, `${backfill} < ${council2026}`);
  await db.close();
});

// ───── 開關落地批 1（20261201110000）：主控台可改的設定「改值→結果改變」 ─────
Deno.test("B5b 公報提示、範圍說明、公報民國年改了，題目跟著變", async () => {
  const db = await buildDb(ARM);
  const all = async () => JSON.stringify((await db.query("SELECT * FROM contribution_auto_tasks_term_policies() ORDER BY task_id")).rows);
  await db.exec("UPDATE election_task_config SET bulletin_hint = NULL"); // 沒寫提示時才用民國年組出提示
  for (const set of ["bulletin_roc_year = 99", "bulletin_hint = '改過的公報提示'", "scope_note = '改過的範圍說明'"]) {
    const before = await all();
    await db.exec(`UPDATE election_task_config SET ${set}`);
    assert((await all()) !== before, set);
  }
  await db.close();
});
