/**
 * 結果進脈絡頁、連任接任顯示（migration 20261130200000_lineage_auto_events_handover.sql，兩個開關預設關）。
 *
 *   A. 文字層：開關預設關、只加不刪、回滾寫在檔頭、不新增排程
 *   B. 進度 → 脈絡事件（PGlite 實跑）：關著不產事件、開著產一筆且不重複、非「有進度」不產、改判軟刪除、
 *      任期外安靜略過不擋進度落庫、沒掛脈絡的政見不產、回補
 *   C. 連任接任視圖（PGlite 實跑）：關著 0 列；連任／接任／待結果三態；合併過的人看保留者；補選當選者算上一任
 */
import { assert, assertEquals, assertFalse, assertStringIncludes } from "jsr:@std/assert@1";
import { PGlite } from "npm:@electric-sql/pglite@0.2.17";
import { fnText, migrationNames, readMig } from "./arms-pglite.ts";

const MIG_NAME = "20261130200000_lineage_auto_events_handover.sql";
const MIG = await readMig(MIG_NAME);
const EVENTS_MIG = await readMig("20261120120000_lineage_stances_events.sql");
const PREV_STATUS = await readMig("20261105200000_lineage_status.sql");
const PREV_LINEAGE = await readMig("20261006034900_policy_lineages.sql");
const PREV_OFFICES = await readMig("20261004000005_politician_offices.sql");
const PREV_ELECTION_READ = await readMig("20261007030000_election_read_side.sql");
const u = (n: number) => `00000000-0000-0000-0000-${String(n).padStart(12, "0")}`;
const code = (sql: string) => sql.split("\n").filter((l) => !l.trim().startsWith("--")).join("\n");
const rows = async <T = Record<string, unknown>>(db: PGlite, sql: string, params: unknown[] = []): Promise<T[]> => (await db.query<T>(sql, params)).rows;

const tableSql = (sql: string, name: string) => {
  const a = sql.indexOf(`CREATE TABLE IF NOT EXISTS ${name} (`);
  assert(a >= 0, `找不到表 ${name}`);
  return sql.slice(a, sql.indexOf("\n);", a) + 3);
};

// ============================================================
// A. 文字層
// ============================================================
Deno.test("A1 時間戳在 main 最後一支之後；只加不刪、不新增排程、不碰既有資料列", async () => {
  const names = await migrationNames();
  assertEquals(names[names.length - 1] >= MIG_NAME, true);
  const c = code(MIG).replace(/'[^']*'/g, "''");
  assertFalse(/cron\.schedule/i.test(c), "沒有排程");
  assertFalse(/net\.http/i.test(c), "沒有對外呼叫");
  assertFalse(/\bDROP\s+TABLE\b/i.test(c));
  assertFalse(/\bTRUNCATE\b/i.test(c));
  assertFalse(/^DELETE\s+FROM\s/im.test(c));
  assertFalse(/^UPDATE\s/im.test(c), "頂層沒有 UPDATE（函式本體裡的軟刪除不算）");
  assertStringIncludes(MIG, "SET lock_timeout = '10s';");
});

Deno.test("A2 兩個開關預設 false；回滾寫在檔頭", () => {
  assertStringIncludes(MIG, "lineage_auto_events_enabled BOOLEAN NOT NULL DEFAULT false");
  assertStringIncludes(MIG, "handover_display_enabled    BOOLEAN NOT NULL DEFAULT false");
  assertStringIncludes(MIG, "回滾（互不依賴）");
  assertStringIncludes(MIG, "DROP VIEW IF EXISTS office_handover;");
  assertStringIncludes(MIG, "每日呼叫量：0");
});

Deno.test("A3 觸發器函式第一行看開關", () => {
  const body = fnText(MIG, "lineage_auto_event_from_progress");
  const first = body.slice(body.indexOf("BEGIN") + 5).trim();
  assert(first.startsWith("IF NOT COALESCE((SELECT s.lineage_auto_events_enabled"), "開關要在函式最前面");
});

// ============================================================
// 環境
// ============================================================
async function buildDb(opts: { progressTable?: boolean; migrate?: boolean } = {}): Promise<PGlite> {
  const { progressTable = true, migrate = true } = opts;
  const db = new PGlite();
  await db.exec(`
    CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
    CREATE SCHEMA auth;
    CREATE FUNCTION auth.role() RETURNS text LANGUAGE sql AS $$ SELECT current_user::text $$;
    CREATE FUNCTION activity_today() RETURNS date LANGUAGE sql STABLE AS $$ SELECT '2026-11-30'::date $$;
    CREATE TABLE categories (name text PRIMARY KEY); INSERT INTO categories VALUES ('交通建設');
    CREATE TABLE admin_divisions (code text PRIMARY KEY); INSERT INTO admin_divisions VALUES ('64000'), ('63000');
    CREATE TABLE politicians (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name text, region text, party text, merged_into uuid);
    CREATE TABLE contributions (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
    CREATE TABLE elections (id int PRIMARY KEY, election_date date, election_reason text);
    INSERT INTO elections VALUES (2022, '2022-11-26', 'regular'), (4, '2022-12-18', 'rerun'), (2026, '2026-11-28', 'regular'), (9, '2024-06-01', 'by_election');
    CREATE TABLE regions (id int PRIMARY KEY, region text, sub_region text);
    INSERT INTO regions VALUES (1, '高雄市', NULL), (2, '高雄市', '鳳山區'), (3, '臺南市', NULL), (4, '嘉義市', NULL), (5, '臺中市', NULL);
    CREATE TABLE politician_elections (id serial PRIMARY KEY, politician_id uuid, election_id int, election_type text, candidacy_status text, region_id int);
    CREATE TABLE policies (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), lineage_id uuid, politician_id uuid, election_id int, title text, removed_at timestamptz);
    CREATE TABLE handovers (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), lineage_id uuid, from_politician_id uuid, to_politician_id uuid);
    ${fnText(PREV_OFFICES, "office_term_start")}
    ${fnText(PREV_OFFICES, "office_term_end")}
    ${fnText(PREV_ELECTION_READ, "election_term_start")}
    ${fnText(PREV_ELECTION_READ, "election_term_end")}
    ${tableSql(PREV_LINEAGE, "lineages")}
    ${fnText(PREV_LINEAGE, "lineage_touch_updated_at")}
    ${tableSql(PREV_STATUS, "lineage_settings")}
    INSERT INTO lineage_settings (id) VALUES (1);
    ${tableSql(EVENTS_MIG, "lineage_events")}
    CREATE UNIQUE INDEX lineage_events_one_per_decision ON lineage_events (lineage_id, event_type, occurred_on, decided_by) WHERE removed_at IS NULL;
    ${fnText(EVENTS_MIG, "lineage_stance_within_elected_term")}
    ${fnText(EVENTS_MIG, "lineage_event_within_elected_term")}
    ${fnText(EVENTS_MIG, "lineage_events_check_term")}
    CREATE TRIGGER trg_lineage_events_check_term BEFORE INSERT OR UPDATE OF occurred_on, lineage_id ON lineage_events
      FOR EACH ROW EXECUTE FUNCTION lineage_events_check_term();
    CREATE TABLE official_documents (id bigint PRIMARY KEY, county text, organ text, doc_kind text, term_label text, source_url text);
    INSERT INTO official_documents VALUES (1, '高雄市', '政府', '施政報告', '113年度', 'https://kcg.example.gov.tw/doc.pdf'),
                                          (2, '高雄市', '議會', '議事錄', NULL, 'https://kcg.example.gov.tw/c#x');
  `);
  if (progressTable) {
    // PR #1114 的判定表（只留本支用到的欄位）
    await db.exec(`CREATE TABLE policy_progress_checks (policy_id uuid NOT NULL REFERENCES policies(id) ON DELETE CASCADE, progress_year int NOT NULL,
      verdict text NOT NULL, document_id bigint, page_no int, quote text, contribution_id uuid, checked_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (policy_id, progress_year))`);
  }
  if (migrate) await db.exec(MIG);
  return db;
}

/** 一位 2022 當選的高雄市長＋一條掛脈絡的政見 */
async function seedPolicy(db: PGlite, n = 1, withLineage = true) {
  await db.query(`INSERT INTO politicians (id, name) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [u(100), "甲市長"]);
  await db.query(`INSERT INTO politician_elections (politician_id, election_id, election_type, candidacy_status, region_id)
                  SELECT $1, 2022, '縣市長', 'elected', 1 WHERE NOT EXISTS (SELECT 1 FROM politician_elections WHERE politician_id = $1)`, [u(100)]);
  if (withLineage) {
    await db.query(`INSERT INTO lineages (id, title, level, region, admin_code, category) VALUES ($1, $2, 'county', '高雄市', '64000', '交通建設') ON CONFLICT DO NOTHING`, [u(50), "高雄捷運延伸脈絡"]);
  }
  await db.query(`INSERT INTO policies (id, lineage_id, politician_id, election_id, title) VALUES ($1, $2, $3, 2022, $4)`,
    [u(200 + n), withLineage ? u(50) : null, u(100), `高雄捷運黃線第${n}期`]);
  return u(200 + n);
}
const QUOTE = "本年度完成黃線可行性研究並送中央審議";
const progress = (db: PGlite, policy: string, year: number, verdict = "has_progress", doc: number | null = 1, page: number | null = 3) =>
  db.query(`INSERT INTO policy_progress_checks (policy_id, progress_year, verdict, document_id, page_no, quote)
            VALUES ($1, $2, $3, $4, $5, $6)
            ON CONFLICT (policy_id, progress_year) DO UPDATE SET verdict = EXCLUDED.verdict, document_id = EXCLUDED.document_id,
              page_no = EXCLUDED.page_no, quote = EXCLUDED.quote`,
    [policy, year, verdict, verdict === "has_progress" ? doc : null, verdict === "has_progress" ? page : null, verdict === "has_progress" ? QUOTE : null]);
const turnOn = (db: PGlite) => db.exec(`UPDATE lineage_settings SET lineage_auto_events_enabled = true WHERE id = 1`);
const events = (db: PGlite) => rows<Record<string, unknown>>(db, `SELECT * FROM lineage_events ORDER BY created_at, id`);

// ============================================================
// B. 進度 → 脈絡事件
// ============================================================
Deno.test("B0 整支 migration 跑得過；開關預設關；觸發器已掛", async () => {
  const db = await buildDb();
  const s = await rows<{ a: boolean; b: boolean; c: number }>(db, `SELECT lineage_auto_events_enabled a, handover_display_enabled b, handover_next_election_id c FROM lineage_settings`);
  assertEquals(s[0], { a: false, b: false, c: 2026 });
  const t = await rows(db, `SELECT 1 FROM pg_trigger WHERE tgname = 'trg_policy_progress_checks_lineage_event'`);
  assertEquals(t.length, 1);
});

Deno.test("B0b 判定表還不存在時 migration 照跑、attach 回 table_missing；表出現後再 attach 就掛上", async () => {
  const db = await buildDb({ progressTable: false });
  assertEquals((await rows<{ r: string }>(db, `SELECT lineage_auto_events_attach() r`))[0].r, "table_missing");
  await db.exec(`CREATE TABLE policy_progress_checks (policy_id uuid, progress_year int, verdict text, document_id bigint, page_no int, quote text, PRIMARY KEY (policy_id, progress_year))`);
  assertEquals((await rows<{ r: string }>(db, `SELECT lineage_auto_events_attach() r`))[0].r, "attached");
  assertEquals((await rows(db, `SELECT 1 FROM pg_trigger WHERE tgname = 'trg_policy_progress_checks_lineage_event'`)).length, 1);
});

Deno.test("B1 開關關著：有進度落庫也不產事件", async () => {
  const db = await buildDb();
  const p = await seedPolicy(db);
  await progress(db, p, 2024);
  assertEquals((await events(db)).length, 0);
});

Deno.test("B2 開關打開：產一筆事件、欄位對得上；同題重判不重複；另一年度是另一筆", async () => {
  const db = await buildDb();
  const p = await seedPolicy(db);
  await turnOn(db);
  await progress(db, p, 2024);
  let ev = await events(db);
  assertEquals(ev.length, 1);
  const e = ev[0];
  assertEquals(e.lineage_id, u(50));
  assertEquals(e.event_type, "other");
  assertEquals(e.date_precision, "year");
  assertEquals(String((await rows<{d:string}>(db, `SELECT occurred_on::text d FROM lineage_events`))[0].d), "2024-12-31");
  assertEquals(e.level, "county");
  assertEquals(e.admin_code, "64000");
  assertEquals(e.decided_by, "高雄市政府");
  assertEquals(e.source_url, "https://kcg.example.gov.tw/doc.pdf#page=3");
  assertEquals(e.auto_policy_id, p);
  assertEquals(e.auto_progress_year, 2024);
  const d = String(e.description);
  assertStringIncludes(d, "高雄捷運黃線第1期");
  assertStringIncludes(d, "有公開進度");
  assertStringIncludes(d, QUOTE);
  assert(d.length >= 10 && d.length <= 300);
  assertFalse(/lineage_|policy_id|document_id/.test(d), "說明裡沒有技術名詞");
  assertStringIncludes(String(e.source_locator), "第 3 頁");

  await progress(db, p, 2024); // 同題重判（UPDATE）
  assertEquals((await events(db)).length, 1, "同一政見同年度不重複");
  await progress(db, p, 2025);
  ev = await events(db);
  assertEquals(ev.length, 2, "另一個年度是另一筆");
  assertEquals(String((await rows<{d:string}>(db, `SELECT occurred_on::text d FROM lineage_events ORDER BY created_at, id`))[1].d), "2025-12-31");
});

Deno.test("B3 今年的進度日期不會落在未來（取今天）", async () => {
  const db = await buildDb();
  const p = await seedPolicy(db);
  await turnOn(db);
  await progress(db, p, 2026);
  assertEquals(String((await rows<{d:string}>(db, `SELECT occurred_on::text d FROM lineage_events ORDER BY created_at, id`))[0].d), "2026-11-30");
  const p2 = await seedPolicy(db, 2);
  await progress(db, p2, 2027);
  assertEquals((await events(db)).length, 1, "明年的年度不產事件（不落在未來）");
});

Deno.test("B4 非「有進度」不產事件；後來改判成非有進度 → 自動事件軟刪除，再改回來也不補回", async () => {
  const db = await buildDb();
  const p = await seedPolicy(db);
  await turnOn(db);
  await progress(db, p, 2023, "no_public_progress");
  await progress(db, p, 2024, "document_unreadable");
  assertEquals((await events(db)).length, 0);
  await progress(db, p, 2025);
  assertEquals((await events(db)).length, 1);
  await progress(db, p, 2025, "no_public_progress");
  const ev = await events(db);
  assertEquals(ev.length, 1);
  assert(ev[0].removed_at !== null, "軟刪除");
  await progress(db, p, 2025);
  const after = await events(db);
  assertEquals(after.length, 1, "人工或改判下架過的不會被補回");
  assert(after[0].removed_at !== null);
});

Deno.test("B5 政見沒掛脈絡、或決定日不在當選任期內：不產事件，也不擋進度落庫", async () => {
  const db = await buildDb();
  const noLin = await seedPolicy(db, 1, false);
  const p = await seedPolicy(db, 2);
  await turnOn(db);
  await progress(db, noLin, 2024);
  assertEquals((await events(db)).length, 0);
  await progress(db, p, 2021); // 2021 年尾不在 2022-12-25 起的任期內
  assertEquals((await events(db)).length, 0);
  assertEquals((await rows(db, `SELECT 1 FROM policy_progress_checks`)).length, 2, "進度照常落庫");
  assertEquals((await rows<{ r: string }>(db, `SELECT lineage_auto_event_for_check($1, 2021) r`, [p]))[0].r, "skipped_outside_term");
});

Deno.test("B6 回補：開關關著不能回補；打開後補上先前沒產生的，重跑不重複", async () => {
  const db = await buildDb();
  const p1 = await seedPolicy(db, 1);
  const p2 = await seedPolicy(db, 2);
  await progress(db, p1, 2024);
  await progress(db, p2, 2024);
  let err = "";
  try { await db.query(`SELECT * FROM lineage_auto_events_backfill()`); } catch (e) { err = String(e); }
  assertStringIncludes(err, "還是關的");
  await turnOn(db);
  const r = await rows<{ result: string; n: string }>(db, `SELECT * FROM lineage_auto_events_backfill()`);
  assertEquals(r.map((x) => [x.result, Number(x.n)]), [["created", 2]]);
  assertEquals((await events(db)).length, 2);
  assertEquals((await rows(db, `SELECT * FROM lineage_auto_events_backfill()`)).length, 0);
});

Deno.test("B7 還原驗證：觸發器拿掉，開著也不產事件", async () => {
  const db = await buildDb();
  const p = await seedPolicy(db);
  await turnOn(db);
  await db.exec(`DROP TRIGGER trg_policy_progress_checks_lineage_event ON policy_progress_checks`);
  await progress(db, p, 2024);
  assertEquals((await events(db)).length, 0);
});

// ============================================================
// C. 連任接任視圖
// ============================================================
async function seedSeats(db: PGlite) {
  const pol = async (n: number, name: string, merged: string | null = null) =>
    await db.query(`INSERT INTO politicians (id, name, merged_into) VALUES ($1, $2, $3)`, [u(n), name, merged]);
  const pe = async (n: number, election: number, type: string, status: string, region: number) =>
    await db.query(`INSERT INTO politician_elections (politician_id, election_id, election_type, candidacy_status, region_id) VALUES ($1, $2, $3, $4, $5)`, [u(n), election, type, status, region]);
  await pol(1, "連任者"); await pol(2, "前任乙"); await pol(3, "新人丙"); await pol(4, "前任丁"); await pol(5, "候選戊");
  await pol(7, "保留者"); await pol(6, "舊檔", u(7)); await pol(8, "補選當選者"); await pol(9, "更早的人");
  // 高雄市長：連任（2022 與 2026 同一人）
  await pe(1, 2022, "縣市長", "elected", 1); await pe(1, 2026, "縣市長", "elected", 1);
  // 臺南市長：接任（不同人）
  await pe(2, 2022, "縣市長", "elected", 3); await pe(3, 2026, "縣市長", "elected", 3);
  // 嘉義市長：待結果（2026 只有登記）
  await pe(4, 2022, "縣市長", "elected", 4); await pe(5, 2026, "縣市長", "filed", 4);
  // 鳳山區（鄉鎮市長）：上一任是舊檔案、2026 是保留者 → 連任
  await pe(6, 2022, "鄉鎮市長", "elected", 2); await pe(7, 2026, "鄉鎮市長", "elected", 2);
  // 臺中市長：2022 當選者之後有補選當選者（2024）→ 上一任是補選當選者；2026 同一人 → 連任
  await pe(9, 2022, "縣市長", "elected", 5); await pe(8, 9, "縣市長", "elected", 5); await pe(8, 2026, "縣市長", "elected", 5);
}
const handover = (db: PGlite) => rows<Record<string, unknown>>(db, `SELECT *, prev_start_date::text AS prev_start_date, next_start_date::text AS next_start_date FROM office_handover ORDER BY region, sub_region NULLS FIRST`);
const byRegion = (rs: Record<string, unknown>[], region: string, sub: string | null = null) => rs.find((r) => r.region === region && r.sub_region === sub)!;

Deno.test("C1 開關關著：視圖 0 列", async () => {
  const db = await buildDb();
  await seedSeats(db);
  assertEquals((await handover(db)).length, 0);
});

Deno.test("C2 三態：連任／接任／待結果；合併過的人看保留者；補選當選者算上一任", async () => {
  const db = await buildDb();
  await seedSeats(db);
  await db.exec(`UPDATE lineage_settings SET handover_display_enabled = true WHERE id = 1`);
  const rs = await handover(db);
  assertEquals(rs.length, 5);

  const kh = byRegion(rs, "高雄市");
  assertEquals([kh.relation, kh.prev_name, kh.next_name], ["re_elected", "連任者", "連任者"]);
  assertEquals(String(kh.prev_start_date), "2022-12-25");
  assertEquals(String(kh.next_start_date), "2026-12-25");

  const tn = byRegion(rs, "臺南市");
  assertEquals([tn.relation, tn.prev_name, tn.next_name], ["successor", "前任乙", "新人丙"]);

  const cy = byRegion(rs, "嘉義市");
  assertEquals([cy.relation, cy.prev_name, cy.next_name, cy.next_politician_id], ["pending", "前任丁", null, null]);

  const fs = byRegion(rs, "高雄市", "鳳山區");
  assertEquals([fs.relation, fs.prev_name], ["re_elected", "保留者"], "合併過的人看保留者");

  const tc = byRegion(rs, "臺中市");
  assertEquals([tc.relation, tc.prev_name], ["re_elected", "補選當選者"], "補選當選者是現任，算上一任");
  assertEquals(String(tc.prev_start_date), "2024-06-01");
});

Deno.test("C3 新增的職位（上一屆沒人）：有當選者算接任、沒有算待結果；沒有新增表", async () => {
  const db = await buildDb();
  await db.exec(`INSERT INTO politicians (id, name) VALUES ('${u(1)}', '新人')`);
  await db.exec(`INSERT INTO politician_elections (politician_id, election_id, election_type, candidacy_status, region_id) VALUES ('${u(1)}', 2026, '縣市長', 'elected', 1)`);
  await db.exec(`UPDATE lineage_settings SET handover_display_enabled = true WHERE id = 1`);
  const rs = await handover(db);
  assertEquals(rs.length, 1);
  assertEquals([rs[0].relation, rs[0].prev_name, rs[0].next_name], ["successor", null, "新人"]);
  assertFalse(/CREATE\s+TABLE/i.test(code(MIG)), "沒有新增表");
});

// ───── 開關落地批 1（20261201110000）：主控台可改的設定「改值→結果改變」 ─────
Deno.test("C1b handover_next_election_id 換一場，接任列跟著變", async () => {
  const db = await buildDb();
  await seedSeats(db);
  await db.exec("UPDATE lineage_settings SET handover_display_enabled = true");
  const before = await handover(db);
  assert(before.length > 0);
  await db.exec("UPDATE lineage_settings SET handover_next_election_id = 2022");
  assert(JSON.stringify(await handover(db)) !== JSON.stringify(before));
});
