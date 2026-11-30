/**
 * 補掛「進度 → 脈絡事件」觸發器（migration 20261201020000_lineage_auto_events_attach.sql）。
 *
 * 照正式庫的套用順序跑真的兩支舊 migration：20261130200000（#1121，當下判定表不存在 → 沒掛）→
 * 20261130215000（#1114，建判定表，不會自己掛）→ 本支（掛上並檢查）。開關預設關：掛上後落庫仍不產事件。
 *
 * 派工臂的假環境直接取自 progress-year-arm.test.ts（#1114 的遷移要它才跑得起來），這裡只補脈絡側需要的表與欄。
 */
import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1";
import { PGlite } from "npm:@electric-sql/pglite@0.2.17";
import { pg_trgm } from "npm:@electric-sql/pglite@0.2.17/contrib/pg_trgm";
import { fnText, readMig as read } from "./arms-pglite.ts";
import { PROGRESS_ARM_ENV, PROGRESS_ARM_EXTRA } from "./progress-year-pglite.ts";

const PR1 = await read("20261126170000_dispatch_gaps_phase0.sql");
const PR2 = await read("20261126180000_dispatch_gaps_phase0b.sql");
const SAMPLE = await read("20261127044115_dispatch_gap_compare_diff_sample.sql");
const DOCS = await read("20261130110000_official_document_pages.sql");
const HANDOVER = await read("20261130200000_lineage_auto_events_handover.sql");
const PROGRESS = await read("20261130215000_progress_year_arm.sql");
const ATTACH = await read("20261201020000_lineage_auto_events_attach.sql");
const EVENTS_MIG = await read("20261120120000_lineage_stances_events.sql");
const PREV_STATUS = await read("20261105200000_lineage_status.sql");
const PREV_LINEAGE = await read("20261006034900_policy_lineages.sql");
const PREV_OFFICES = await read("20261004000005_politician_offices.sql");
const PREV_ELECTION_READ = await read("20261007030000_election_read_side.sql");

// ── 脈絡側另外需要的表與欄（20261130200000 要用到）──
const tableSql = (sql: string, name: string) => {
  const a = sql.indexOf(`CREATE TABLE IF NOT EXISTS ${name} (`);
  assert(a >= 0, `找不到表 ${name}`);
  return sql.slice(a, sql.indexOf("\n);", a) + 3);
};
const LINEAGE_ENV = `
CREATE SCHEMA auth;
CREATE FUNCTION auth.role() RETURNS text LANGUAGE sql AS $f$ SELECT current_user::text $f$;
CREATE OR REPLACE FUNCTION activity_today() RETURNS date LANGUAGE sql STABLE AS $f$ SELECT '2026-12-01'::date $f$;
CREATE TABLE categories (name text PRIMARY KEY); INSERT INTO categories VALUES ('交通建設');
CREATE TABLE admin_divisions (code text PRIMARY KEY); INSERT INTO admin_divisions VALUES ('64000');
CREATE TABLE elections (id int PRIMARY KEY, election_date date, election_reason text);
INSERT INTO elections VALUES (2022, '2022-11-26', 'regular'), (2026, '2026-11-28', 'regular');
ALTER TABLE regions ADD COLUMN sub_region text;
ALTER TABLE politicians ADD COLUMN party text;
ALTER TABLE policies ADD COLUMN lineage_id uuid;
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
`;

/** 兩支舊 migration 依正式庫順序套完（本支還沒套） */
async function beforeAttach(): Promise<PGlite> {
  const db = new PGlite({ extensions: { pg_trgm } });
  await db.exec(PROGRESS_ARM_ENV);
  await db.exec("CREATE EXTENSION IF NOT EXISTS pg_trgm");
  for (const sql of [PR1, PR2, SAMPLE, PROGRESS_ARM_EXTRA, DOCS, LINEAGE_ENV, HANDOVER, PROGRESS]) await db.exec(sql);
  return db;
}

const count = async (db: PGlite, sql: string) => Number((await db.query<{ v: number }>(sql)).rows[0].v);
const attached = (db: PGlite) => count(db, `SELECT count(*) AS v FROM pg_trigger
  WHERE tgrelid = 'policy_progress_checks'::regclass AND tgname = 'trg_policy_progress_checks_lineage_event' AND tgenabled <> 'D'`);
const events = (db: PGlite) => count(db, `SELECT count(*) AS v FROM lineage_events`);

const u = (n: number) => `00000000-0000-0000-0000-${String(n).padStart(12, "0")}`;
const QUOTE = "本年度完成黃線可行性研究並送中央審議";

/** 一位 2022 當選的高雄市長、一條掛脈絡的政見、一份含原句的官方文件；回傳「記一筆有進度」的函式 */
async function seed(db: PGlite) {
  await db.exec(`
    INSERT INTO regions (id, region) VALUES (1, '高雄市');
    INSERT INTO politicians (id, name, region) VALUES ('${u(100)}', '甲市長', '高雄市');
    INSERT INTO politician_elections (politician_id, election_id, election_type, candidacy_status, region_id) VALUES ('${u(100)}', 2022, '縣市長', 'elected', 1);
    INSERT INTO lineages (id, title, level, region, admin_code, category) VALUES ('${u(50)}', '高雄捷運延伸脈絡', 'county', '高雄市', '64000', '交通建設');
    INSERT INTO policies (id, lineage_id, politician_id, election_id, title) VALUES ('${u(200)}', '${u(50)}', '${u(100)}', 2022, '高雄捷運黃線');
  `);
  const docId = await count(db, `INSERT INTO official_documents (county, organ, doc_kind, term_label, source_url, sha256, page_count)
    VALUES ('高雄市', '政府', '施政報告', '113年度', 'https://kcg.example.gov.tw/doc.pdf', '${"a".repeat(64)}', 1) RETURNING id AS v`);
  await db.query(`INSERT INTO official_document_pages (document_id, page_no, chars, needs_ocr, page_text) VALUES ($1, 1, $2, false, $3)`,
    [docId, QUOTE.length, QUOTE]);
  return (year: number) => db.query(`SELECT progress_year_record_check($1, $2, 'has_progress', $3, 1, $4, NULL)`, [u(200), year, docId, QUOTE]);
}

Deno.test("兩支舊 migration 依序套完觸發器沒掛；套本支後掛上；重跑仍只有一個", async () => {
  const db = await beforeAttach();
  assertEquals(await attached(db), 0);
  await db.exec(ATTACH);
  assertEquals(await attached(db), 1);
  await db.exec(ATTACH);
  assertEquals(await attached(db), 1);
});

Deno.test("掛上後開關仍是關的、落庫不產事件；打開開關才產（掛上的觸發器在真判定表上會動）", async () => {
  const db = await beforeAttach();
  await db.exec(ATTACH);
  assertEquals(await count(db, `SELECT count(*) AS v FROM lineage_settings WHERE lineage_auto_events_enabled`), 0);
  const record = await seed(db);
  await record(2024);
  assertEquals(await count(db, `SELECT count(*) AS v FROM policy_progress_checks`), 1);
  assertEquals(await events(db), 0);
  await db.exec(`UPDATE lineage_settings SET lineage_auto_events_enabled = true WHERE id = 1`);
  await record(2025);
  assertEquals(await events(db), 1);
});

Deno.test("跑完檢查：觸發器沒掛上就整支失敗", async () => {
  const db = await beforeAttach();
  await db.exec(`CREATE OR REPLACE FUNCTION lineage_auto_events_attach() RETURNS TEXT LANGUAGE sql AS $f$ SELECT 'table_missing'::text $f$`);
  await assertRejects(() => db.exec(ATTACH), Error, "沒掛上");
  assertEquals(await attached(db), 0);
});
