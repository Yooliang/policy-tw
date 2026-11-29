/**
 * term_policy_missing 臂效能守門與量測共用的樣本（migration 20261130020000）。
 *
 * 母體量級（scale=1 約等於 2026-11-30 正式庫）：politicians 約 3.15 萬、politician_elections 約 3 萬（2022 約 1.45 萬、2026 約 1.65 萬）、
 * policies 約 6 萬、公報視圖約 3.1 萬列（2022 14,422、2024 310、2026 16,490）。
 *
 * 公報視圖 politician_bulletins 在正式庫是「視窗函式＋多重連接」的視圖，規劃器把它估成 2 列。
 * 這裡用回傳 SETOF 並宣告 ROWS 2 的函式包一層視圖，重現同樣的估計誤差（事故的觸發條件）。
 */
import { PGlite } from "npm:@electric-sql/pglite@0.2.17";
import { fnText, readMig } from "./arms-pglite.ts";

export const PREV_MIG = "20261130010000_term_pledge_backfill_2022.sql";
export const NEW_MIG = "20261130020000_term_policies_arm_perf.sql";
export const FN = "contribution_auto_tasks_term_policies";

const SCHEMA = `
CREATE TABLE elections (id integer PRIMARY KEY, election_date date, election_reason text);
INSERT INTO elections VALUES (4, '2022-12-18', 'rerun'), (2022, '2022-11-26', 'regular'), (2024, '2024-01-13', 'regular'), (2026, '2026-11-28', 'regular');
CREATE TABLE politicians (id uuid PRIMARY KEY, name text, party text, region text, merged_into uuid);
CREATE TABLE regions (id integer PRIMARY KEY, region text);
CREATE TABLE politician_elections (id serial PRIMARY KEY, politician_id uuid, election_id integer, election_type text, region_id integer, candidacy_status text);
CREATE INDEX idx_pe_election ON politician_elections (election_id);
CREATE INDEX idx_pe_politician ON politician_elections (politician_id);
CREATE TABLE policies (id serial PRIMARY KEY, politician_id uuid, election_id integer, removed_at timestamptz);
CREATE INDEX policies_visible_idx ON policies (politician_id) WHERE removed_at IS NULL;
CREATE TABLE task_dispatches (task_id text PRIMARY KEY);
CREATE TABLE pbt (politician_id uuid, election_id integer, election_type text, election_result text, region text, sub_region text, village text,
  cand_no integer, elected boolean, urls text[], match_basis text);
CREATE FUNCTION pb_rows() RETURNS SETOF pbt LANGUAGE plpgsql STABLE ROWS 2 AS $f$ BEGIN RETURN QUERY SELECT * FROM pbt; END $f$;
CREATE VIEW politician_bulletins AS SELECT * FROM pb_rows();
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

/** 舊版（#1100）函式改名成 _legacy，與新版同庫並排比對 */
export async function legacyArmSql(): Promise<string> {
  const sql = fnText(await readMig(PREV_MIG), FN);
  const renamed = sql.replace(`CREATE OR REPLACE FUNCTION ${FN}()`, `CREATE OR REPLACE FUNCTION ${FN}_legacy()`);
  if (renamed === sql) throw new Error("改名失敗");
  return renamed;
}
export async function newArmSql(): Promise<string> {
  return fnText(await readMig(NEW_MIG), FN);
}

const uid = (col: string) => `('00000000-0000-0000-0000-' || lpad((${col})::text, 12, '0'))::uuid`;

/** scale=1 約正式量；測試用較小的 scale。回傳已建好舊版（_legacy）與新版兩支函式的資料庫 */
export async function buildBulkDb(scale: number): Promise<PGlite> {
  const n = (x: number) => Math.max(20, Math.round(x * scale));
  const nPol = n(31500), n22 = n(14500), n24 = n(310), s26 = n(15000), e26 = n(31500);
  const db = new PGlite();
  await db.exec(SCHEMA);
  await db.exec(`
    INSERT INTO politicians SELECT ${uid("i")}, '候選人' || i, '無黨籍', '測試縣', CASE WHEN i % 97 = 0 THEN ${uid("1")} END FROM generate_series(1, ${nPol}) i;
    -- 2022：每 20 人 1 縣市長、3 縣市議員、1 鄉鎮市長、2 代表、其餘村里長；1/3 落選
    INSERT INTO politician_elections (politician_id, election_id, election_type, candidacy_status)
      SELECT ${uid("i")}, 2022,
             CASE WHEN i % 20 = 0 THEN '縣市長' WHEN i % 20 IN (1, 2, 3) THEN '縣市議員' WHEN i % 20 = 4 THEN '鄉鎮市長' WHEN i % 20 IN (5, 6) THEN '鄉鎮市民代表' ELSE '村里長' END,
             CASE WHEN i % 3 = 0 THEN 'not_elected' ELSE 'elected' END
        FROM generate_series(1, ${n22}) i;
    INSERT INTO politician_elections (politician_id, election_id, election_type, candidacy_status)
      SELECT ${uid("i")}, 2024, '立法委員', 'elected' FROM generate_series(${n(20000)}, ${n(20000) + n24}) i WHERE i <= ${nPol};
    INSERT INTO politician_elections (politician_id, election_id, election_type, candidacy_status)
      SELECT ${uid("i")}, 2026, CASE WHEN i % 8 = 0 THEN '縣市議員' WHEN i % 8 = 1 THEN '鄉鎮市長' ELSE '村里長' END,
             CASE WHEN i % 29 = 0 THEN 'withdrawn' ELSE 'filed' END
        FROM generate_series(${s26}, ${e26}) i WHERE i <= ${nPol};
    -- 公報：2022 全部、2024 四分之三、2026 全部
    INSERT INTO pbt
      SELECT pe.politician_id, pe.election_id, pe.election_type,
             CASE WHEN pe.candidacy_status IN ('elected', 'not_elected') THEN pe.candidacy_status END,
             '測試縣' || (pe.id % 22), '鄉' || (pe.id % 300), CASE WHEN pe.election_type = '村里長' THEN '里' || (pe.id % 50) ELSE '' END,
             (pe.id % 30) + 1, CASE pe.candidacy_status WHEN 'elected' THEN true WHEN 'not_elected' THEN false END,
             ARRAY['https://eebulletin.example/' || pe.id || '.pdf'], 'x'
        FROM politician_elections pe
       WHERE pe.election_id <> 2024 OR pe.id % 4 <> 0;
    -- 政見：2022 一半的人有、重行選舉別名一部分、2026 三分之一、其餘填到約 6 萬筆
    INSERT INTO policies (politician_id, election_id) SELECT ${uid("i")}, 2022 FROM generate_series(1, ${n22}) i WHERE i % 2 = 0;
    INSERT INTO policies (politician_id, election_id) SELECT ${uid("i")}, 4 FROM generate_series(1, ${n22}) i WHERE i % 5 = 0;
    INSERT INTO policies (politician_id, election_id) SELECT ${uid("i")}, 2026 FROM generate_series(${s26}, ${e26}) i WHERE i % 3 = 0 AND i <= ${nPol};
    INSERT INTO policies (politician_id, election_id, removed_at)
      SELECT ${uid("(i % " + nPol + ") + 1")}, 2018, CASE WHEN i % 17 = 0 THEN now() END FROM generate_series(1, ${n(45000)}) i;
    ANALYZE;
  `);
  await db.exec(await legacyArmSql());
  await db.exec(await newArmSql());
  return db;
}

/** 兩版輸出逐列比較：舊有新沒有、新有舊沒有各幾列，與各自總列數 */
export async function diffArms(db: PGlite): Promise<{ legacyOnly: number; newOnly: number; legacyN: number; newN: number }> {
  await db.exec(`DROP TABLE IF EXISTS _l; DROP TABLE IF EXISTS _n;
    CREATE TEMP TABLE _l AS SELECT to_jsonb(x) AS j FROM ${FN}_legacy() x;
    CREATE TEMP TABLE _n AS SELECT to_jsonb(y) AS j FROM ${FN}() y;`);
  const q = async (sql: string) => (await db.query<{ n: number }>(sql)).rows[0].n;
  return {
    legacyOnly: await q("SELECT count(*)::int AS n FROM (SELECT j FROM _l EXCEPT SELECT j FROM _n) d"),
    newOnly: await q("SELECT count(*)::int AS n FROM (SELECT j FROM _n EXCEPT SELECT j FROM _l) d"),
    legacyN: await q("SELECT count(*)::int AS n FROM _l"),
    newN: await q("SELECT count(*)::int AS n FROM _n"),
  };
}

export async function timeMs(db: PGlite, sql: string): Promise<number> {
  const t0 = performance.now();
  await db.query(sql);
  return Math.round(performance.now() - t0);
}
