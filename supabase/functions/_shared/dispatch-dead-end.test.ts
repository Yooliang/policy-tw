/**
 * 死路任務自動停放（migration 20261130014000）：被領走很多次、0 交件 0 查核的任務進冷卻 7 天。
 * PGlite 用真的 dispatch_dead_end_sweep／dispatch_dead_end_list／refresh_dispatch_blocked／task_queue_key，
 * 階梯函式與分組函式用 stub（本檔只關心「停放」這一條路）。
 *   A 派 25 次 0 交件 → 停放（cool_until＝現在＋7 天、cooling＝true、list 看得到）
 *   B 不停放：派 25 次有 1 件交件（payload.task_id／task_id 欄各一）、有 task_checks、只派 19 次、verify: 列、exempt 型別
 *   C 停放到期後再出現（冷卻解除、不立刻重停放），再多派 20 次零產出才第二次停放
 *   D 開關關閉：不新增停放，既有停放不再生效
 *   E 查核階梯的冷卻比停放晚時取較晚的（GREATEST）
 *   F 還原驗證：把 refresh 裡讀停放的那一處拿掉，A 必須失敗
 */
import { assert, assertEquals } from "jsr:@std/assert@1";
import { PGlite } from "npm:@electric-sql/pglite@0.2.17";

const read = async (prefix: string) => {
  for await (const e of Deno.readDir(new URL("../../migrations/", import.meta.url))) {
    if (e.name.startsWith(prefix)) return (await Deno.readTextFile(new URL(`../../migrations/${e.name}`, import.meta.url))).replace(/\r\n/g, "\n");
  }
  throw new Error(prefix);
};
const SQL = await read("20261130014000");
const QK = await read("20261011320000");
const fn = (sql: string, sig: string) => {
  const at = sql.indexOf(`CREATE OR REPLACE FUNCTION ${sig}`);
  assert(at >= 0, sig);
  const b = sql.slice(at);
  return b.slice(0, b.indexOf("$$;", b.indexOf("$$") + 2) + 3);
};
// migration 的表與設定段（到第一支 CREATE OR REPLACE FUNCTION 之前），REVOKE／GRANT 用的角色 PGlite 沒有，另外建
const TABLES = SQL.slice(SQL.indexOf("CREATE TABLE IF NOT EXISTS dispatch_dead_end_settings"), SQL.indexOf("-- 3. 掃描"));

async function env(mutateRefresh: (s: string) => string = (s) => s): Promise<PGlite> {
  const db = new PGlite();
  await db.exec(`
    CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
    CREATE TABLE queue_settings (id int PRIMARY KEY, dispatch_horizon_seconds bigint);
    INSERT INTO queue_settings VALUES (1, 86400);
    CREATE TABLE contributions (id bigserial PRIMARY KEY, task_id text, status text DEFAULT 'pending', contribution_type text, payload jsonb);
    CREATE TABLE task_checks (id bigserial PRIMARY KEY, task_id text, outcome text, checked_at timestamptz DEFAULT now(), work_key text);
    CREATE TABLE contribution_tasks (id uuid PRIMARY KEY, status text, closed_at timestamptz, target jsonb DEFAULT '{}'::jsonb);
    CREATE TABLE task_dispatches (task_id text PRIMARY KEY, task_type text, what_we_need text, dispatch_count int NOT NULL DEFAULT 0,
      last_dispatched_at timestamptz DEFAULT now(), priority_seconds int DEFAULT 0, boost_seconds bigint DEFAULT 0,
      blocked boolean NOT NULL DEFAULT false, cooling boolean NOT NULL DEFAULT false, cool_until timestamptz, work_key text);
    -- 階梯與分組的 stub：ladder_stub 讓 E 能塞一筆「階梯冷卻到某天」
    CREATE TABLE ladder_stub (work_key text, cool_until timestamptz);
    CREATE FUNCTION work_key_ladder_states() RETURNS TABLE (work_key text, checks bigint, closed boolean, closed_at timestamptz, last_checked_at timestamptz, cool_until timestamptz, check_cool_until timestamptz)
      LANGUAGE sql AS $$ SELECT l.work_key, 1::bigint, false, NULL::timestamptz, NULL::timestamptz, l.cool_until, l.cool_until FROM ladder_stub l $$;
    CREATE FUNCTION roster_group_person_status() RETURNS TABLE (cid text, closed boolean, cool_until timestamptz) LANGUAGE sql AS $$ SELECT NULL::text, false, NULL::timestamptz WHERE false $$;
    CREATE FUNCTION roster_group_check_task_id(a text, b text, c text) RETURNS text LANGUAGE sql AS $$ SELECT NULL::text $$;
    CREATE FUNCTION task_check_ladder_exempt(t text) RETURNS boolean LANGUAGE sql AS $$ SELECT false $$;
    CREATE FUNCTION task_check_prebulletin_cutoff(k text) RETURNS timestamptz LANGUAGE sql AS $$ SELECT NULL::timestamptz $$;
    CREATE FUNCTION task_check_ladder_days(o text, n bigint) RETURNS integer LANGUAGE sql AS $$ SELECT 5 $$;
    ${fn(QK, "task_queue_key(")}
    ${TABLES}
    ${fn(SQL, "dispatch_dead_end_sweep(")}
    ${fn(SQL, "dispatch_dead_end_list(")}
    ${mutateRefresh(fn(SQL, "refresh_dispatch_blocked("))}
  `);
  return db;
}
const add = (db: PGlite, id: string, count: number, type = "roster_check") =>
  db.query(`INSERT INTO task_dispatches (task_id, task_type, what_we_need, dispatch_count) VALUES ($1, $2, '要核對的事', $3)`, [id, type, count]);
const row = async (db: PGlite, id: string) =>
  (await db.query<{ cool_until: string | null; cooling: boolean; days: number | null }>(
    `SELECT cool_until, cooling, round(extract(epoch FROM (cool_until - now())) / 86400)::int AS days FROM task_dispatches WHERE task_id = $1`, [id])).rows[0];
const parks = async (db: PGlite, id: string) =>
  Number((await db.query<{ n: string }>(`SELECT count(*)::text n FROM dispatch_dead_end_parks WHERE task_id = $1`, [id])).rows[0].n);
const listed = async (db: PGlite) => (await db.query<{ task_id: string }>(`SELECT task_id FROM dispatch_dead_end_list() ORDER BY 1`)).rows.map((r) => r.task_id);

Deno.test("A 派 25 次、0 交件 0 查核 → 停放 7 天（cool_until、cooling、list）", async () => {
  const db = await env();
  await add(db, "auto:x:dead", 25);
  await db.query(`SELECT refresh_dispatch_blocked()`);
  assertEquals(await parks(db, "auto:x:dead"), 1);
  const r = await row(db, "auto:x:dead");
  assertEquals(r.days, 7);
  assertEquals(r.cooling, true, "冷卻結束晚於現在＋1 天 → cooling");
  assertEquals(await listed(db), ["auto:x:dead"]);
  // 冪等：再跑一輪不會再寫一列
  await db.query(`SELECT refresh_dispatch_blocked()`);
  assertEquals(await parks(db, "auto:x:dead"), 1);
});

Deno.test("B 不停放：有交件（payload／task_id 欄）、有查核、只派 19 次、verify: 列、exempt 型別", async () => {
  const db = await env();
  await add(db, "auto:a:payload", 25);
  await add(db, "auto:a:col", 25);
  await add(db, "auto:a:check", 25);
  await add(db, "auto:a:few", 19);
  await add(db, "verify:abc", 99, "verify");
  await add(db, "auto:a:exempt", 25, "keep_me");
  await db.query(`INSERT INTO contributions (contribution_type, payload, status) VALUES ('no_change', '{"task_id":"auto:a:payload"}', 'rejected')`);
  await db.query(`INSERT INTO contributions (task_id, contribution_type) VALUES ('auto:a:col', 'policy')`);
  await db.query(`INSERT INTO task_checks (task_id, outcome) VALUES ('auto:a:check', 'not_found')`);
  await db.query(`UPDATE dispatch_dead_end_settings SET exempt_task_types = ARRAY['keep_me'] WHERE id = 1`);
  await db.query(`SELECT refresh_dispatch_blocked()`);
  for (const id of ["auto:a:payload", "auto:a:col", "auto:a:check", "auto:a:few", "verify:abc", "auto:a:exempt"]) assertEquals(await parks(db, id), 0, id);
  assertEquals(await listed(db), []);
  assertEquals((await row(db, "auto:a:payload")).cool_until, null);
});

Deno.test("C 停放到期後再出現；再多派 20 次零產出才第二次停放", async () => {
  const db = await env();
  await add(db, "auto:c:t", 25);
  await db.query(`SELECT refresh_dispatch_blocked()`);
  assertEquals(await parks(db, "auto:c:t"), 1);
  // 停放中派工數不會漲；到期
  await db.query(`UPDATE dispatch_dead_end_parks SET park_until = now() - interval '1 second' WHERE task_id = 'auto:c:t'`);
  await db.query(`SELECT refresh_dispatch_blocked()`);
  const back = await row(db, "auto:c:t");
  assertEquals(back.cool_until, null, "到期後冷卻解除，任務再出現");
  assertEquals(back.cooling, false);
  assertEquals(await parks(db, "auto:c:t"), 1, "基準＝上次停放當下的 25，只多 0 次不重停");
  assertEquals(await listed(db), []);
  // 再被領走 19 次（共 44）：還不到
  await db.query(`UPDATE task_dispatches SET dispatch_count = 44 WHERE task_id = 'auto:c:t'`);
  await db.query(`SELECT refresh_dispatch_blocked()`);
  assertEquals(await parks(db, "auto:c:t"), 1);
  // 再一次（共 45）：第二次停放
  await db.query(`UPDATE task_dispatches SET dispatch_count = 45 WHERE task_id = 'auto:c:t'`);
  await db.query(`SELECT refresh_dispatch_blocked()`);
  assertEquals(await parks(db, "auto:c:t"), 2);
  assertEquals((await row(db, "auto:c:t")).days, 7);
  assertEquals((await db.query<{ t: string }>(`SELECT times_parked::text t FROM dispatch_dead_end_list()`)).rows[0].t, "2");
});

Deno.test("D 開關關閉：不新增停放、既有停放不再生效；打開後恢復", async () => {
  const db = await env();
  await add(db, "auto:d:t", 25);
  await db.query(`UPDATE dispatch_dead_end_settings SET enabled = false WHERE id = 1`);
  await db.query(`SELECT refresh_dispatch_blocked()`);
  assertEquals(await parks(db, "auto:d:t"), 0);
  await db.query(`UPDATE dispatch_dead_end_settings SET enabled = true WHERE id = 1`);
  await db.query(`SELECT refresh_dispatch_blocked()`);
  assertEquals((await row(db, "auto:d:t")).days, 7);
  await db.query(`UPDATE dispatch_dead_end_settings SET enabled = false WHERE id = 1`);
  await db.query(`SELECT refresh_dispatch_blocked()`);
  assertEquals((await row(db, "auto:d:t")).cool_until, null, "關掉後下一輪冷卻解除");
  assertEquals(await listed(db), []);
});

Deno.test("E 階梯冷卻比停放晚時取較晚的", async () => {
  const db = await env();
  await add(db, "auto:e:t", 25);
  await db.query(`UPDATE task_dispatches SET work_key = 'k:e' WHERE task_id = 'auto:e:t'`);
  await db.query(`INSERT INTO ladder_stub VALUES ('k:e', now() + interval '30 days')`);
  await db.query(`SELECT refresh_dispatch_blocked()`);
  assertEquals((await row(db, "auto:e:t")).days, 30);
});

Deno.test("F 還原驗證：refresh 不讀停放表，A 的情境就不會冷卻", async () => {
  const db = await env((s) => {
    const m = s.replace("GREATEST(CASE WHEN g.task_id IS NOT NULL THEN g.until ELSE c.until END, dep.until)", "CASE WHEN g.task_id IS NOT NULL THEN g.until ELSE c.until END");
    assert(m !== s, "替換沒生效");
    return m;
  });
  await add(db, "auto:x:dead", 25);
  await db.query(`SELECT refresh_dispatch_blocked()`);
  assertEquals((await row(db, "auto:x:dead")).cool_until, null);
});

Deno.test("G 原始碼：refresh 開頭有掃描、保留 _skip locked_ 區塊與三個既有標記", () => {
  const f = fn(SQL, "refresh_dispatch_blocked(");
  assert(f.indexOf("PERFORM dispatch_dead_end_sweep()") < f.indexOf("UPDATE contribution_tasks"));
  for (const m of ["FOR UPDATE OF d2 SKIP LOCKED", ">>> 查核階梯", ">>> #981", ">>> 多人分組任務", ">>> 不等列鎖（20261129020000）"]) assert(f.includes(m), m);
});
