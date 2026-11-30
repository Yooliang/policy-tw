/**
 * 派工缺口事件積壓消化（migration 20261201050000_gap_backlog_drain.sql）守門。
 *
 * 起因：2026-11-30 cec-results-auto 一輪寫 2,000 筆參選紀錄，逐列觸發器同一秒入列 26,860 筆事件；
 * 唯一的消化端是 seed 開頭 dispatch_gap_drain()（每 10 分鐘 500 筆），積到 45,000 筆以上、要約 15 小時才清完。
 * 修法：另一支短交易的積壓消化 dispatch_gap_backlog_drain()，只在積壓超過門檻時做事；seed 與 drain 本體不動。
 *
 *   A. 文字層：只新增函式與設定表、不重定義既有函式、不碰 task_dispatches、排程避開 seed／匯入／每小時比對
 *   B. PGlite 行為：門檻、批次、順序、停用、失敗隔離、結果與 dispatch_gap_drain 相同
 *   C. 排程登記與回滾
 */
import { assert, assertEquals } from "jsr:@std/assert@1";
import { PGlite } from "npm:@electric-sql/pglite@0.2.17";
import { migrationNames, readMig } from "./arms-pglite.ts";

const MIG_NAME = "20261201050000_gap_backlog_drain.sql";
const P0_NAME = "20261126170000_dispatch_gaps_phase0.sql";
const DRAIN_NAME = "20261127120000_gap_drain_batch.sql";
const MIG = await readMig(MIG_NAME);
const P0 = await readMig(P0_NAME);
const DRAIN_SRC = await readMig(DRAIN_NAME);
const ROLLBACK = await Deno.readTextFile(
  new URL("../../../docs/rollback/20261201050000_gap_backlog_drain_rollback.sql", import.meta.url),
);

const code = MIG.split("\n").map((l) => l.replace(/--.*$/, "")).join("\n");
const JOB = "dispatch-gap-backlog-drain";

function scheduleOf(): string {
  const m = new RegExp(`cron\\.schedule\\('${JOB}',\\s*'([^']+)'`).exec(code);
  assert(m, "找不到排程");
  return m[1];
}

// ============================================================
// A. 文字層
// ============================================================
Deno.test("A1 migration 存在，只定義 dispatch_gap_backlog_drain，不重定義 drain／seed／enqueue", async () => {
  assert((await migrationNames()).includes(MIG_NAME));
  const defs = [...code.matchAll(/CREATE (?:OR REPLACE )?FUNCTION ([a-z_]+)\s*\(/g)].map((m) => m[1]);
  assertEquals(defs, ["dispatch_gap_backlog_drain"]);
  assert(!/CREATE (OR REPLACE )?TRIGGER|ALTER TABLE (dispatch_gap_events|dispatch_gap_settings|dispatch_gaps)\b/.test(code));
});

Deno.test("A2 只動常駐缺口表：不碰 task_dispatches、不呼叫套用函式、不改 attempts", () => {
  const body = code.slice(code.indexOf("FUNCTION dispatch_gap_backlog_drain"), code.indexOf("REVOKE ALL ON FUNCTION"));
  assert(!body.includes("task_dispatches"));
  assert(!body.includes("dispatch_gap_apply_live"));
  assert(!/attempts\s*=\s*attempts/.test(body));
  assert(body.includes("hashtext('dispatch_gap_writer')"), "要與 drain、對帳同一把鎖");
});

Deno.test("A3 函式帶記憶體上限、只給 service_role／postgres", () => {
  assert(/SET work_mem = '16MB'/.test(code));
  assert(/SET hash_mem_multiplier = '1'/.test(code));
  assert(/REVOKE ALL ON FUNCTION dispatch_gap_backlog_drain\(\) FROM PUBLIC, anon, authenticated;/.test(code));
  assert(/ALTER TABLE dispatch_gap_backlog_settings ENABLE ROW LEVEL SECURITY;/.test(code));
});

Deno.test("A4 排程避開 seed（:x0/:x1）、中選會匯入（:x7、:x8）、:32 每日對帳、:35 探針、:42 每小時比對", () => {
  const f = scheduleOf().split(" ");
  assertEquals(f.slice(1), ["*", "*", "*", "*"]);
  const minutes = f[0].split(",").map(Number);
  assert(minutes.every((m) => Number.isInteger(m) && m >= 0 && m < 60));
  for (const m of minutes) {
    assert(![0, 1, 7, 8].includes(m % 10), `:${m} 與 seed 或中選會匯入重疊`);
    assert(![32, 35, 42].includes(m), `:${m} 與對帳／探針／比對重疊`);
  }
  assertEquals(minutes.length, 8, "每天 192 次；改分鐘數要同步改 migration 開頭與 PR 的每日呼叫量");
  assert(MIG.includes("每日呼叫量變化：+192／天"));
});

Deno.test("A5 開頭註解寫了起因、實測、回滾", () => {
  const head = MIG.slice(0, MIG.indexOf("CREATE TABLE"));
  for (const must of ["cec-results-auto", "26,860", "seed", "回滾", "每日呼叫量變化"]) assert(head.includes(must), `註解缺「${must}」`);
});

// ============================================================
// B. PGlite 行為
// ============================================================
const FAKES = `
CREATE TABLE seed_arm_timings (id SERIAL PRIMARY KEY, run_started_at TIMESTAMPTZ, arm TEXT, elapsed_ms INTEGER, row_count INTEGER, ok BOOLEAN, error TEXT);
CREATE FUNCTION seed_arm_timing_log(p_run TIMESTAMPTZ, p_arm TEXT, p_started TIMESTAMPTZ, p_rows INTEGER DEFAULT NULL, p_ok BOOLEAN DEFAULT true, p_error TEXT DEFAULT NULL)
RETURNS VOID LANGUAGE plpgsql AS $$ BEGIN
  INSERT INTO seed_arm_timings (run_started_at, arm, elapsed_ms, row_count, ok, error) VALUES (p_run, p_arm, 0, p_rows, p_ok, p_error);
END $$;
CREATE TABLE legacy_src (task_id TEXT PRIMARY KEY);
CREATE FUNCTION fake_legacy() RETURNS TABLE (task_id TEXT, task_type TEXT, target JSONB, what_we_need TEXT, hint_sources TEXT[], reward INTEGER, region TEXT)
  LANGUAGE sql STABLE AS $$ SELECT s.task_id, 'legacy_audit', '{}'::JSONB, 'w', ARRAY[]::TEXT[], 1, NULL FROM legacy_src s $$;
CREATE FUNCTION fake_boom() RETURNS TABLE (task_id TEXT, task_type TEXT, target JSONB, what_we_need TEXT, hint_sources TEXT[], reward INTEGER, region TEXT)
  LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION '假臂故意失敗'; END $$;
UPDATE dispatch_gap_arm_keys SET full_fn = 'fake_legacy()', recompute_fn = NULL WHERE arm = 'legacy';
DELETE FROM dispatch_gap_arm_keys WHERE arm <> 'legacy';
INSERT INTO dispatch_gap_arm_keys (arm, full_fn, key_expr_desc) VALUES ('boom', 'fake_boom()', 'test');
`;

function drainDef(src: string): string {
  const start = src.indexOf("CREATE OR REPLACE FUNCTION dispatch_gap_drain(");
  const open = src.indexOf("$$", start);
  return src.slice(start, src.indexOf("$$;", open + 2) + 3);
}

async function freshDb(opts: { cron?: boolean } = {}): Promise<PGlite> {
  const db = new PGlite();
  await db.exec("CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;");
  await db.exec(P0);
  await db.exec(FAKES);
  await db.exec(drainDef(DRAIN_SRC));
  if (opts.cron) {
    await db.exec(`CREATE SCHEMA cron;
      CREATE TABLE cron.job (jobid SERIAL PRIMARY KEY, jobname TEXT, schedule TEXT, command TEXT);
      CREATE FUNCTION cron.schedule(n TEXT, s TEXT, c TEXT) RETURNS BIGINT LANGUAGE sql AS $$ INSERT INTO cron.job (jobname, schedule, command) VALUES (n, s, c) RETURNING jobid::BIGINT $$;
      CREATE FUNCTION cron.unschedule(i BIGINT) RETURNS BOOLEAN LANGUAGE sql AS $$ DELETE FROM cron.job WHERE jobid = i; SELECT true $$;
      CREATE FUNCTION cron.unschedule(n TEXT) RETURNS BOOLEAN LANGUAGE sql AS $$ DELETE FROM cron.job WHERE jobname = n; SELECT true $$;`);
  }
  await db.exec(MIG);
  return db;
}
const rows = async <T = Record<string, unknown>>(db: PGlite, sql: string) => (await db.query<T>(sql)).rows;
const scalar = async (db: PGlite, sql: string) => Object.values((await db.query<Record<string, unknown>>(sql)).rows[0])[0];
const pending = (db: PGlite) => scalar(db, "SELECT count(*)::int FROM dispatch_gap_events WHERE processed_at IS NULL");
const run = (db: PGlite) => scalar(db, "SELECT dispatch_gap_backlog_drain()");
const settings = (db: PGlite, min: number, batch: number) =>
  db.exec(`UPDATE dispatch_gap_backlog_settings SET min_pending = ${min}, batch_size = ${batch} WHERE id = 1`);
/** 直接塞 n 筆事件（鍵 policy:p1…pn），同一個 enqueued_at，順序靠 id */
const seedEvents = (db: PGlite, n: number, arm = "legacy") =>
  db.exec(`INSERT INTO dispatch_gap_events (arm, scope_key, kind) SELECT '${arm}', 'policy:p' || g, 'update' FROM generate_series(1, ${n}) g`);

Deno.test("B1 預設值：啟用、門檻 500、每批 3000", async () => {
  const db = await freshDb();
  assertEquals(await rows(db, "SELECT enabled, min_pending, batch_size FROM dispatch_gap_backlog_settings"), [
    { enabled: true, min_pending: 500, batch_size: 3000 },
  ]);
});

Deno.test("B2 積壓沒超過門檻：什麼都不做（留給 seed 的 drain，那條路會套用到派工列）", async () => {
  const db = await freshDb();
  await settings(db, 5, 100);
  await seedEvents(db, 5);
  assertEquals(await run(db), 0);
  assertEquals(await pending(db), 5);
  assertEquals(await scalar(db, "SELECT count(*)::int FROM seed_arm_timings"), 0);
});

Deno.test("B3 超過門檻：一次只拿一批、最舊的先，重複呼叫清到門檻以下", async () => {
  const db = await freshDb();
  await settings(db, 3, 4);
  await seedEvents(db, 10);
  assertEquals(await run(db), 4);
  const done = await rows<{ scope_key: string }>(db, "SELECT scope_key FROM dispatch_gap_events WHERE processed_at IS NOT NULL ORDER BY id");
  assertEquals(done.map((r) => r.scope_key), ["policy:p1", "policy:p2", "policy:p3", "policy:p4"]);
  assertEquals(await run(db), 4);
  assertEquals(await pending(db), 2);
  assertEquals(await run(db), 0, "剩 2 筆低於門檻，交給 seed");
});

Deno.test("B4 enabled＝false 立刻停用", async () => {
  const db = await freshDb();
  await settings(db, 0, 100);
  await db.exec("UPDATE dispatch_gap_backlog_settings SET enabled = false");
  await seedEvents(db, 10);
  assertEquals(await run(db), 0);
  assertEquals(await pending(db), 10);
});

Deno.test("B5 常駐缺口表的結果與 dispatch_gap_drain 處理同一批事件相同", async () => {
  const snapshot = async (drainSql: string) => {
    const db = await freshDb();
    await settings(db, 0, 100);
    await db.exec("INSERT INTO legacy_src SELECT 'auto:legacy_audit:p' || g FROM generate_series(1, 6) g");
    await seedEvents(db, 8);
    assertEquals(await scalar(db, drainSql), 8);
    // 第二批：兩個缺口消失
    await db.exec("DELETE FROM legacy_src WHERE task_id IN ('auto:legacy_audit:p1', 'auto:legacy_audit:p2')");
    await seedEvents(db, 2);
    assertEquals(await scalar(db, drainSql), 2);
    return await rows(db, "SELECT arm, gap_key, scope_key, payload, closed_reason, (closed_at IS NULL) AS open FROM dispatch_gaps ORDER BY arm, gap_key");
  };
  const viaBacklog = await snapshot("SELECT dispatch_gap_backlog_drain()");
  assertEquals(viaBacklog.filter((r) => r.open).length, 4);
  assertEquals(viaBacklog, await snapshot("SELECT dispatch_gap_drain()"));
});

Deno.test("B6 一支臂失敗：事件留著、attempts 不動，其他臂照常，計時記 ok＝false", async () => {
  const db = await freshDb();
  await settings(db, 0, 100);
  await seedEvents(db, 2, "boom");
  await seedEvents(db, 3, "legacy");
  assertEquals(await run(db), 3);
  assertEquals(await rows(db, "SELECT arm, count(*)::int AS n, max(attempts)::int AS a FROM dispatch_gap_events WHERE processed_at IS NULL GROUP BY arm"), [
    { arm: "boom", n: 2, a: 0 },
  ]);
  const t = await rows<{ arm: string; row_count: number; ok: boolean }>(db, "SELECT arm, row_count, ok FROM seed_arm_timings ORDER BY arm");
  assertEquals(t, [
    { arm: "gap_backlog:_all", row_count: 3, ok: true },
    { arm: "gap_backlog:boom", row_count: 2, ok: false },
    { arm: "gap_backlog:legacy", row_count: 3, ok: true },
  ]);
});

Deno.test("B7 已超過重試上限的事件不算進積壓、也不取", async () => {
  const db = await freshDb();
  await settings(db, 2, 100);
  await seedEvents(db, 5);
  await db.exec("UPDATE dispatch_gap_events SET attempts = 5 WHERE scope_key IN ('policy:p1', 'policy:p2', 'policy:p3')");
  assertEquals(await run(db), 0);
  assertEquals(await pending(db), 5);
});

// ============================================================
// C. 排程與回滾
// ============================================================
Deno.test("C1 有 pg_cron 時登記一支排程（重跑不重複），指令帶 statement_timeout", async () => {
  const db = await freshDb({ cron: true });
  await db.exec(MIG);
  assertEquals(await rows(db, "SELECT jobname, schedule, command FROM cron.job"), [
    { jobname: JOB, schedule: scheduleOf(), command: "SET statement_timeout TO '60s'; SELECT dispatch_gap_backlog_drain();" },
  ]);
});

Deno.test("C2 回滾檔：撤排程、刪函式與設定表，之後 drain 照常可用", async () => {
  const db = await freshDb({ cron: true });
  await db.exec(ROLLBACK);
  assertEquals(await scalar(db, "SELECT count(*)::int FROM cron.job"), 0);
  assertEquals(await scalar(db, "SELECT to_regprocedure('dispatch_gap_backlog_drain()') IS NULL"), true);
  assertEquals(await scalar(db, "SELECT to_regclass('dispatch_gap_backlog_settings') IS NULL"), true);
  await seedEvents(db, 1);
  assertEquals(await scalar(db, "SELECT dispatch_gap_drain()"), 1);
});
