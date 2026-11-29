/**
 * 承諾數／政見數存到參選紀錄列（migration 20261129040000_policy_counts_on_participation.sql 加欄與刷新函式，
 * 20261129050000_politicians_with_elections_counts.sql 改視圖；2026-11-29 因死鎖拆成兩支）守門。
 *
 *   A. 文字層：欄位、刷新函式同寫兩處且 SKIP LOCKED、視圖 JSON 只在尾端多兩個鍵（既有鍵與順序不變）、
 *      檔頭有每日呼叫量變化
 *   B. PGlite：先套原視圖與快取表 migration（20261118120000、20261128080000）再套本支，
 *      - migration 內已灌滿一次：politician_elections 與快取表數字一致、沒有政見的人是 0
 *      - 刷新同時寫快取與參選紀錄列，只動數字真的變了的列（用列層級觸發器計次）
 *      - 軟移除政見後數字退回 0、改 status 後承諾數跟著變
 *      - 視圖 elections[] 帶 pledgeCount／policyCount，既有鍵仍在
 *      - anon 讀得到、叫不動刷新函式、改不了數字
 *
 * 只要 --allow-read。
 */
import { assert, assertEquals } from "jsr:@std/assert@1";
import { PGlite } from "npm:@electric-sql/pglite@0.2.17";

const MIGRATIONS = new URL("../../migrations/", import.meta.url);
const norm = (s: string) => s.replace(/\r\n/g, "\n");
const read = async (f: string) => norm(await Deno.readTextFile(new URL(f, MIGRATIONS)));
const ORIG = await read("20261118120000_politician_election_policy_counts.sql");
const CACHE = await read("20261128080000_policy_counts_cache.sql");
const PREV_VIEW_MIG = await read("20261111170000_identity_auto_resolve.sql");
const MIG = await read("20261129040000_policy_counts_on_participation.sql");
const VIEW_MIG = await read("20261129050000_politicians_with_elections_counts.sql");
const noComments = (s: string) => s.split("\n").filter((l) => !l.trim().startsWith("--")).join("\n");
const sql = noComments(MIG);
const viewSql = noComments(VIEW_MIG);

Deno.test("A1 欄位：兩個數字 NOT NULL DEFAULT 0、更新時間可空", () => {
  assert(/ADD COLUMN IF NOT EXISTS pledge_count INTEGER NOT NULL DEFAULT 0/.test(sql));
  assert(/ADD COLUMN IF NOT EXISTS policy_count INTEGER NOT NULL DEFAULT 0/.test(sql));
  assert(/ADD COLUMN IF NOT EXISTS counts_updated_at TIMESTAMPTZ;/.test(sql));
});

Deno.test("A2 刷新函式：同一個 statement 寫快取與參選紀錄列、只寫變了的、SKIP LOCKED、授權照舊、migration 內先灌滿一次", () => {
  assert(/CREATE OR REPLACE FUNCTION policy_counts_cache_refresh\(\)/.test(sql));
  assert(/INSERT INTO politician_election_policy_counts_cache AS c/.test(sql), "仍寫快取表");
  assert(/UPDATE politician_elections pe/.test(sql), "也寫參選紀錄列");
  assert(/WHERE p\.pledge_count IS DISTINCT FROM COALESCE\(l\.pledge_count, 0\)\s+OR p\.policy_count IS DISTINCT FROM COALESCE\(l\.policy_count, 0\)/.test(sql), "只寫數字真的變了的列");
  assert(/ORDER BY p\.id\s+FOR UPDATE OF p SKIP LOCKED/.test(sql), "依 id 取鎖、鎖不到的跳過");
  assert(/SECURITY DEFINER/.test(sql));
  assert(/REVOKE ALL ON FUNCTION policy_counts_cache_refresh\(\) FROM PUBLIC, anon, authenticated/.test(sql));
  assert(/GRANT EXECUTE ON FUNCTION policy_counts_cache_refresh\(\) TO service_role/.test(sql));
  assert(/^SELECT policy_counts_cache_refresh\(\);/m.test(sql), "先灌滿一次");
  assert(!/cron\.schedule/.test(sql), "不新增排程，沿用既有每 5 分鐘那一支");
});

Deno.test("A3 視圖：elections[] 只在尾端多 pledgeCount、policyCount，既有鍵名與順序不變；security_invoker 重設", () => {
  const keysOf = (text: string): string[] => {
    const i = text.lastIndexOf("CREATE OR REPLACE VIEW politicians_with_elections");
    const body = text.slice(i, text.indexOf("ALTER VIEW politicians_with_elections", i));
    const start = body.indexOf("json_build_object('electionId'");
    const end = body.indexOf(") AS json_agg", start);
    const obj = body.slice(start, end);
    return [...obj.matchAll(/'([A-Za-z]+)',/g)].map((m) => m[1]);
  };
  const before = keysOf(PREV_VIEW_MIG);
  const after = keysOf(VIEW_MIG);
  assert(before.length >= 12, `抓不到舊的鍵（${before.join(",")}）`);
  assertEquals(after, [...before, "pledgeCount", "policyCount"]);
  assert(/ALTER VIEW politicians_with_elections SET \(security_invoker = on\)/.test(viewSql));
  assert(!/GRANT\b[^;]*politicians_with_elections/.test(viewSql), "權限不動（CREATE OR REPLACE 保留原有 GRANT）");
});

Deno.test("A3b 拆分：040000 不含視圖改建；050000 以 SET LOCAL lock_timeout 開頭、只動視圖", () => {
  assert(!/CREATE OR REPLACE VIEW politicians_with_elections/.test(sql), "040000 不可再改建視圖（與 ALTER TABLE 同事務會死鎖）");
  assert(!/ALTER VIEW politicians_with_elections/.test(sql));
  assert(/^SET LOCAL lock_timeout = '15s';\s*\nALTER TABLE politician_elections ADD COLUMN/m.test(sql), "040000 的 ALTER TABLE 前要有 lock_timeout");
  assert(VIEW_MIG.startsWith("SET LOCAL lock_timeout = '15s';"), "050000 第一行是 lock_timeout");
  assert(/CREATE OR REPLACE VIEW politicians_with_elections/.test(viewSql));
  assert(!/\bALTER TABLE\b/i.test(viewSql), "050000 不碰表結構");
  assert(!/CREATE (OR REPLACE )?FUNCTION|CREATE TRIGGER|cron\.schedule|\bUPDATE\b|\bINSERT\b|\bDELETE\b/i.test(viewSql), "050000 只動視圖");
});

Deno.test("A4 檔頭寫了每日呼叫量變化（含數字）與觸發器影響", () => {
  assert(/每日呼叫量變化：[^\n]*\d/.test(MIG));
  assert(/trg_sync_politician_latest/.test(MIG), "要交代會被連帶觸發的觸發器");
});

const P1 = "00000000-0000-0000-0000-000000000001";
const P2 = "00000000-0000-0000-0000-000000000002";
const P3 = "00000000-0000-0000-0000-000000000003";

async function buildDb(): Promise<PGlite> {
  const db = new PGlite();
  await db.exec(`
    DO $$ BEGIN
      CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN; CREATE ROLE service_role NOLOGIN;
    EXCEPTION WHEN duplicate_object THEN NULL; END $$;
    CREATE TABLE policies (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      politician_id uuid NOT NULL,
      election_id integer,
      status text NOT NULL DEFAULT 'Campaign Pledge',
      removed_at timestamptz
    );
    CREATE TABLE regions (id integer PRIMARY KEY, region text, sub_region text, village text);
    CREATE TABLE elections (id integer PRIMARY KEY, election_date date);
    CREATE TABLE politicians (
      id uuid PRIMARY KEY, name text, party text, status text, election_type text, "position" text, current_position text,
      region text, sub_region text, village text, avatar_url text, slogan text, bio text, education text[], experience text[],
      birth_year integer, education_level text, merged_into uuid, possible_duplicate_of uuid[], region_id integer
    );
    CREATE TABLE politician_elections (
      id serial PRIMARY KEY, politician_id uuid NOT NULL, election_id integer NOT NULL,
      "position" text, slogan text, election_type text, region_id integer, source_note text, cand_no integer,
      candidacy_status text, withdrawn_after_filing boolean,
      UNIQUE (politician_id, election_id)
    );
    CREATE TABLE politician_offices (
      politician_id uuid, election_id integer, election_type text, region_id integer,
      scheduled_end_date date, end_date date, start_date date
    );
    CREATE TABLE politician_pair_resolutions (pair_key text);
    CREATE FUNCTION politician_pair_key(a uuid, b uuid) RETURNS text LANGUAGE sql IMMUTABLE AS $$ SELECT least(a::text, b::text) || '|' || greatest(a::text, b::text) $$;
    GRANT SELECT ON policies, regions, elections, politicians, politician_elections, politician_offices, politician_pair_resolutions TO anon, authenticated;
    INSERT INTO elections VALUES (2022, '2022-11-26'), (2026, '2026-11-28');
    INSERT INTO politicians (id, name) VALUES ('${P1}', '甲'), ('${P2}', '乙'), ('${P3}', '丙');
    INSERT INTO politician_elections (politician_id, election_id, election_type, candidacy_status) VALUES
      ('${P1}', 2026, '縣市長', 'filed'), ('${P1}', 2022, '縣市議員', 'elected'),
      ('${P2}', 2026, '縣市長', 'filed'),
      ('${P3}', 2026, '縣市長', 'filed');
    INSERT INTO policies (politician_id, election_id, status) VALUES
      ('${P1}', 2026, 'Campaign Pledge'), ('${P1}', 2026, 'Campaign Pledge'), ('${P1}', 2026, 'In Progress'),
      ('${P1}', 2022, 'Achieved'),
      ('${P2}', 2026, 'Campaign Pledge');
  `);
  await db.exec(ORIG);
  await db.exec(CACHE);
  await db.exec(MIG);
  await db.exec(VIEW_MIG);
  // 正式庫的視圖權限來自更早的 migration，CREATE OR REPLACE 不會動它（A3 守著本支不碰 GRANT）；測試庫這裡補上
  await db.exec(`GRANT SELECT ON politicians_with_elections TO anon, authenticated`);
  return db;
}

type Row = { id: string; election_id: number; pledge_count: number; policy_count: number };
const peRows = async (db: PGlite) =>
  (await db.query<Row>(
    `SELECT politician_id::text AS id, election_id, pledge_count, policy_count FROM politician_elections ORDER BY politician_id, election_id`,
  )).rows;

Deno.test("B1 migration 內已灌滿一次：參選列與快取一致；沒有政見的人是 0；欄位型別與預設", async () => {
  const db = await buildDb();
  assertEquals(await peRows(db), [
    { id: P1, election_id: 2022, pledge_count: 0, policy_count: 1 },
    { id: P1, election_id: 2026, pledge_count: 2, policy_count: 3 },
    { id: P2, election_id: 2026, pledge_count: 1, policy_count: 1 },
    { id: P3, election_id: 2026, pledge_count: 0, policy_count: 0 },
  ]);
  const diff = await db.query<{ c: string }>(`
    SELECT count(*) c FROM (
      SELECT pe.politician_id, pe.election_id, pe.pledge_count, pe.policy_count FROM politician_elections pe
       WHERE pe.politician_id <> '${P3}'
      EXCEPT SELECT politician_id, election_id, pledge_count, policy_count FROM politician_election_policy_counts_cache
    ) t`);
  assertEquals(Number(diff.rows[0].c), 0, "與快取表逐列一致");
  const cols = await db.query<{ column_name: string; is_nullable: string; column_default: string | null }>(
    `SELECT column_name, is_nullable, column_default FROM information_schema.columns
      WHERE table_name = 'politician_elections' AND column_name IN ('pledge_count', 'policy_count', 'counts_updated_at') ORDER BY column_name`,
  );
  assertEquals(cols.rows, [
    { column_name: "counts_updated_at", is_nullable: "YES", column_default: null },
    { column_name: "pledge_count", is_nullable: "NO", column_default: "0" },
    { column_name: "policy_count", is_nullable: "NO", column_default: "0" },
  ]);
  const untouched = await db.query<{ t: string | null }>(`SELECT counts_updated_at::text t FROM politician_elections WHERE politician_id = '${P3}'`);
  assertEquals(untouched.rows[0].t, null, "數字沒變的列沒被改寫（仍是預設 0）");
  await db.close();
});

Deno.test("B2 刷新同時寫兩處、只動變了的列；改 status、軟移除、整屆消失都跟上", async () => {
  const db = await buildDb();
  // 計次：每一列被 UPDATE 就記一筆（模擬 politician_elections 上掛的列層級觸發器，例如 trg_sync_politician_latest）
  await db.exec(`
    CREATE TABLE touched (pe_id integer);
    CREATE FUNCTION count_touch() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO touched VALUES (NEW.id); RETURN NEW; END $$;
    CREATE TRIGGER trg_touch AFTER UPDATE ON politician_elections FOR EACH ROW EXECUTE FUNCTION count_touch();
  `);
  const n0 = await db.query<{ n: number }>(`SELECT policy_counts_cache_refresh() n`);
  assertEquals(n0.rows[0].n, 0, "沒有變動時兩處都不寫");
  assertEquals((await db.query(`SELECT * FROM touched`)).rows.length, 0, "沒變的列一個都沒被碰");

  const stampBefore = await db.query<{ t: string }>(`SELECT counts_updated_at::text t FROM politician_elections WHERE politician_id = '${P1}' AND election_id = 2022`);
  await db.exec(`
    UPDATE policies SET status = 'Campaign Pledge' WHERE politician_id = '${P1}' AND status = 'In Progress';
    UPDATE policies SET removed_at = now() WHERE politician_id = '${P2}';
    INSERT INTO policies (politician_id, election_id, status) VALUES ('${P3}', 2026, 'Campaign Pledge');
  `);
  // 刷新前：參選列仍是舊值（最晚 5 分鐘更新）
  assertEquals((await peRows(db)).find((r) => r.id === P1 && r.election_id === 2026)?.pledge_count, 2);
  await db.exec(`SELECT policy_counts_cache_refresh()`);
  assertEquals(await peRows(db), [
    { id: P1, election_id: 2022, pledge_count: 0, policy_count: 1 },
    { id: P1, election_id: 2026, pledge_count: 3, policy_count: 3 },
    { id: P2, election_id: 2026, pledge_count: 0, policy_count: 0 },
    { id: P3, election_id: 2026, pledge_count: 1, policy_count: 1 },
  ]);
  const touched = await db.query<{ c: string }>(`SELECT count(DISTINCT pe_id) c FROM touched`);
  assertEquals(Number(touched.rows[0].c), 3, "只有數字真的變了的三列被改寫（P1 2022 沒動）");
  const stampAfter = await db.query<{ t: string }>(`SELECT counts_updated_at::text t FROM politician_elections WHERE politician_id = '${P1}' AND election_id = 2022`);
  assertEquals(stampAfter.rows[0].t, stampBefore.rows[0].t, "沒變的列不重蓋更新時間");

  // 快取表同一輪也跟上（P2 沒有任何未移除政見，鍵被刪掉）
  const cache = await db.query<{ p: number; n: number }>(
    `SELECT pledge_count p, policy_count n FROM politician_election_policy_counts WHERE politician_id = '${P1}' AND election_id = 2026`,
  );
  assertEquals(cache.rows, [{ p: 3, n: 3 }]);
  assertEquals((await db.query(`SELECT 1 FROM politician_election_policy_counts WHERE politician_id = '${P2}'`)).rows.length, 0);

  // 再刷新一次冪等
  const again = await db.query<{ n: number }>(`SELECT policy_counts_cache_refresh() n`);
  assertEquals(again.rows[0].n, 0);
  await db.close();
});

Deno.test("B3 視圖 elections[] 帶 pledgeCount／policyCount，既有鍵仍在；get_politicians_by_* 回傳同一個列型所以自動帶出", async () => {
  const db = await buildDb();
  const r = await db.query<{ elections: Array<Record<string, unknown>> }>(
    `SELECT elections FROM politicians_with_elections WHERE id = '${P1}'`,
  );
  const els = r.rows[0].elections;
  assertEquals(els.length, 2);
  const e26 = els.find((e) => e.electionId === 2026)!;
  assertEquals(e26.pledgeCount, 2);
  assertEquals(e26.policyCount, 3);
  for (const k of ["electionId", "position", "slogan", "electionType", "regionId", "region", "subRegion", "village", "sourceNote", "candNo", "candidacyStatus", "withdrawnAfterFiling", "electionDate"]) {
    assert(k in e26, `既有鍵 ${k} 不見了`);
  }
  assertEquals(e26.candidacyStatus, "filed");
  assertEquals(e26.electionDate, "2026-11-28");
  const e22 = els.find((e) => e.electionId === 2022)!;
  assertEquals([e22.pledgeCount, e22.policyCount], [0, 1]);
  // 沒有政見的人：0，不是 null（前端 0 與「不知道」要分得開）
  const p3 = await db.query<{ elections: Array<Record<string, unknown>> }>(`SELECT elections FROM politicians_with_elections WHERE id = '${P3}'`);
  assertEquals([p3.rows[0].elections[0].pledgeCount, p3.rows[0].elections[0].policyCount], [0, 0]);
  const opts = await db.query<{ reloptions: string[] | null }>(`SELECT reloptions FROM pg_class WHERE relname = 'politicians_with_elections'`);
  assert((opts.rows[0].reloptions ?? []).includes("security_invoker=on"), "security_invoker 要保留");
  await db.close();
});

Deno.test("B4 anon 讀得到視圖與數字、叫不動刷新函式、改不了數字", async () => {
  const db = await buildDb();
  await db.exec(`SET ROLE anon`);
  const rows = await db.query<{ elections: Array<{ pledgeCount: number }> }>(`SELECT elections FROM politicians_with_elections WHERE id = '${P1}'`);
  assertEquals(rows.rows.length, 1);
  assert(rows.rows[0].elections.some((e) => e.pledgeCount === 2));
  const direct = await db.query(`SELECT pledge_count FROM politician_elections`);
  assert(direct.rows.length > 0);
  for (const stmt of [
    `SELECT policy_counts_cache_refresh()`,
    `UPDATE politician_elections SET pledge_count = 99`,
    `SELECT * FROM politician_election_policy_counts_live`,
  ]) {
    let failed = false;
    try {
      await db.exec(stmt);
    } catch {
      failed = true;
    }
    assert(failed, `anon 不該能執行：${stmt}`);
  }
  await db.exec(`RESET ROLE`);
  await db.close();
});
