/**
 * refresh_dispatch_blocked() 對 task_dispatches 的 UPDATE 改 FOR UPDATE SKIP LOCKED
 * （migration 20261129020000_refresh_blocked_skip_locked.sql，2026-11-29）守門。
 *
 * 起因：2026-11-29 05:10 seed 仍死在 deadlock（while locking tuple in relation task_dispatches，
 *   鎖點是 refresh_dispatch_blocked 末尾那句 UPDATE blocked／cool_until／cooling，對手是 /next 領單或 verify）。
 *   A. 文字層：新 UPDATE 帶 ORDER BY d2.task_id FOR UPDATE OF d2 SKIP LOCKED；註解寫了為什麼、代價、回滾；
 *      只重定義 refresh_dispatch_blocked，前一版是 20261118110000
 *   B. 與前一版比：拿掉標記區塊（新）與原 UPDATE（舊）之後函式本文逐字相同；原條件保留、子查詢條件與外層一致
 *   C. PGlite：新函式能跑；飽和的派工列被標 blocked、不飽和的不動；第二次呼叫不再寫（IS DISTINCT FROM 守衛仍生效）
 *      PGlite 單連線，無法製造真的鎖衝突，「被別人鎖住的列跳過」只能靠文字層（A、B）守門
 *   D. 還原驗證：拿掉 SKIP LOCKED、拿掉守衛，對應判斷要紅
 */
import { assert, assertEquals } from "jsr:@std/assert@1";
import { PGlite } from "npm:@electric-sql/pglite@0.2.17";
import { fnText, latestFn, migrationNames, readMig } from "./arms-pglite.ts";

const MIG_NAME = "20261129020000_refresh_blocked_skip_locked.sql";
const PREV_NAME = "20261118110000_ladder_ignore_prebulletin_v2.sql";
const WK_NAME = "20261111100000_work_key.sql";
const MIG = await readMig(MIG_NAME);
const PREV = await readMig(PREV_NAME);

function fnBody(src: string): string {
  const start = src.lastIndexOf("FUNCTION refresh_dispatch_blocked()");
  assert(start >= 0, "找不到 refresh_dispatch_blocked 定義");
  const open = src.indexOf("$$", start);
  const close = src.indexOf("$$", open + 2);
  return src.slice(open + 2, close);
}
const squash = (s: string | undefined) => (s ?? "").split("\n").map((l) => l.replace(/--.*$/, "")).join(" ").replace(/\s+/g, " ").trim();

const MARK = "不等列鎖（20261129020000）";
const BLOCK_RE = new RegExp(`  -- >>> ${MARK}[^\\n]*\\n[\\s\\S]*?  -- <<< 不等列鎖\\n`, "g");
const OLD_UPDATE_RE = /  UPDATE task_dispatches d\n[^;]*;\n/g;

// ============================================================
// A. 文字層
// ============================================================
Deno.test("A1 UPDATE 帶 FOR UPDATE OF d2 SKIP LOCKED，並按 task_id 排序取鎖，函式裡只有這一句 UPDATE task_dispatches", () => {
  const body = fnBody(MIG);
  const blocks = body.match(BLOCK_RE) ?? [];
  assertEquals(blocks.length, 1, "一個標記區塊");
  const s = squash(blocks[0]);
  assert(s.startsWith("UPDATE task_dispatches d SET"), s.slice(0, 60));
  assert(/ORDER BY d2\.task_id FOR UPDATE OF d2 SKIP LOCKED\);$/.test(s), `缺 SKIP LOCKED：${s.slice(-120)}`);
  const all = squash(body).match(/UPDATE task_dispatches d SET/g) ?? [];
  assertEquals(all.length, 1, "沒有漏網的 UPDATE task_dispatches");
});

Deno.test("A2 只重定義 refresh_dispatch_blocked；前一版定義是 20261118110000；函式沒有 SET／proconfig 要帶", async () => {
  const defs = [...MIG.matchAll(/CREATE OR REPLACE FUNCTION ([a-z_]+)\(/g)].map((m) => m[1]);
  assertEquals(defs, ["refresh_dispatch_blocked"]);
  assert(MIG_NAME > PREV_NAME);
  const defining: string[] = [];
  for (const n of await migrationNames()) if ((await readMig(n)).includes("CREATE OR REPLACE FUNCTION refresh_dispatch_blocked(")) defining.push(n);
  assertEquals(defining[defining.indexOf(MIG_NAME) - 1], PREV_NAME, "前一版變了：要以最新的為底重做，並更新版本清單");
  const head = MIG.slice(MIG.indexOf("CREATE OR REPLACE FUNCTION refresh_dispatch_blocked()"), MIG.indexOf("$$"));
  assert(!/\bSET\b/.test(head), "原函式沒有 SET／proconfig；若之後有，這支要帶著走");
  const sql = MIG.split("\n").filter((l) => !l.trim().startsWith("--")).join("\n");
  assert(!/ALTER FUNCTION/i.test(sql));
});

Deno.test("A3 開頭註解寫了為什麼、代價、每日呼叫量、回滾，沒有新排程或物件", () => {
  const head = MIG.slice(0, MIG.indexOf("CREATE OR REPLACE FUNCTION refresh_dispatch_blocked()"));
  for (const must of ["deadlock", "SKIP LOCKED", "while locking tuple", "晚一輪", "10 分鐘", "每日呼叫量變化：0", "回滾", PREV_NAME.slice(0, 14)]) {
    assert(head.includes(must), `註解缺「${must}」`);
  }
  const sql = MIG.split("\n").filter((l) => !l.trim().startsWith("--")).join("\n");
  assert(!/cron\.schedule\(|CREATE TRIGGER|net\.http_|CREATE TABLE|CREATE (UNIQUE )?INDEX|CREATE VIEW/i.test(sql), "不新增排程、觸發器、表、索引或對外呼叫");
});

// ============================================================
// B. 與前一版相比只有那句 UPDATE 不同
// ============================================================
Deno.test("B1 拿掉標記區塊（新）與原 UPDATE（舊）之後，兩版函式本文逐字相同", () => {
  const cur = fnBody(MIG);
  const old = fnBody(PREV);
  assertEquals((old.match(OLD_UPDATE_RE) ?? []).length, 1, "前一版有一句 UPDATE task_dispatches");
  const strippedNew = cur.replace(BLOCK_RE, "");
  assertEquals((strippedNew.match(OLD_UPDATE_RE) ?? []).length, 0);
  assertEquals(strippedNew, old.replace(OLD_UPDATE_RE, ""));
  const same = (b: string) => b.replace(BLOCK_RE, "") === old.replace(OLD_UPDATE_RE, "");
  assert(same(cur));
  assert(!same(cur.replace("GET DIAGNOSTICS n = ROW_COUNT;", "")), "少一句卻沒被抓到");
  assert(!same(cur.replace("WHERE d.task_id NOT LIKE 'verify:%'", "WHERE true")), "改了 x 的範圍卻沒被抓到");
});

Deno.test("B2 新 UPDATE 保留原條件，子查詢條件與外層一致", () => {
  const news = squash((fnBody(MIG).match(BLOCK_RE) ?? [])[0]);
  const olds = squash((fnBody(PREV).match(OLD_UPDATE_RE) ?? [])[0]).replace(/;$/, "");
  const m = /^(.*?) AND d\.task_id IN \( SELECT d2\.task_id FROM task_dispatches d2 JOIN x x2 ON x2\.task_id = d2\.task_id WHERE (.*?) ORDER BY d2\.task_id FOR UPDATE OF d2 SKIP LOCKED\);$/.exec(news);
  assert(m, news.slice(0, 100));
  assertEquals(m![1], olds, "外層＝原 UPDATE 逐字");
  const cond = "(d.blocked, d.cool_until, d.cooling) IS DISTINCT FROM (x.blocked, x.until, COALESCE(x.cooling, false))";
  assert(olds.endsWith(cond));
  assertEquals(m![2], cond.replace(/\bd\./g, "d2.").replace(/\bx\./g, "x2."), "子查詢條件＝外層條件把別名加 2");
});

// ============================================================
// C. PGlite
// ============================================================
async function buildDb(): Promise<PGlite> {
  const db = new PGlite();
  const before = (n: string) => latestFn(n, WK_NAME);
  const MIGWK = await readMig(WK_NAME);
  await db.exec(`
    CREATE TABLE task_check_ladder_settings (outcome text PRIMARY KEY, days integer[] NOT NULL);
    INSERT INTO task_check_ladder_settings VALUES ('not_found', ARRAY[5, 10, 20]), ('confirmed', ARRAY[5, 10]);
    CREATE TABLE task_cooldown_settings (id smallint PRIMARY KEY, enabled boolean NOT NULL DEFAULT true, not_found_first_days integer NOT NULL DEFAULT 14,
      not_found_repeat_days integer NOT NULL DEFAULT 30, task_types text[] NOT NULL DEFAULT ARRAY['progress_stale', 'deadline_due']);
    INSERT INTO task_cooldown_settings (id) VALUES (1);
    CREATE TABLE elections (id integer PRIMARY KEY, election_date date, election_reason text);
    CREATE FUNCTION activity_today() RETURNS date LANGUAGE sql STABLE AS $$ SELECT current_date $$;
    ${await before("uuid_or_null")}
    ${await before("election_id_or_null")}
    ${await before("campaign_election_id")}
    ${await before("task_rekey_arms")}
    ${await before("task_check_cooldown_days")}
    ${await before("task_unreachable_cooldown_days")}
    ${await before("task_not_found_cooldown_days")}
    ${await before("task_check_ladder_days")}
    ${await before("task_check_ladder_exempt")}
    ${await before("task_cooldown_max_days")}
    ${await before("task_queue_key")}
    CREATE TABLE queue_settings (id smallint PRIMARY KEY, dispatch_horizon_seconds integer NOT NULL DEFAULT 86400);
    INSERT INTO queue_settings (id) VALUES (1);
    CREATE TABLE contribution_tasks (id uuid PRIMARY KEY, task_type text, target jsonb, status text NOT NULL DEFAULT 'open', closed_at timestamptz);
    CREATE TABLE contributions (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), task_id text, contribution_type text, status text, payload jsonb NOT NULL DEFAULT '{}'::jsonb);
    CREATE TABLE task_dispatches (task_id text PRIMARY KEY, target jsonb NOT NULL DEFAULT '{}'::jsonb, work_key text, blocked boolean NOT NULL DEFAULT false,
      cooling boolean NOT NULL DEFAULT false, cool_until timestamptz, last_dispatched_at timestamptz NOT NULL DEFAULT now(), priority_seconds integer NOT NULL DEFAULT 0,
      boost_seconds bigint NOT NULL DEFAULT 0);
    CREATE FUNCTION roster_group_person_status() RETURNS TABLE (cid text, closed boolean, cool_until timestamptz) LANGUAGE sql AS $$ SELECT NULL::text, NULL::boolean, NULL::timestamptz WHERE false $$;
    CREATE FUNCTION roster_group_check_task_id(a text, b text, c text) RETURNS text LANGUAGE sql AS $$ SELECT 'x:' || a $$;
    CREATE TABLE task_checks (id bigserial PRIMARY KEY, task_id text NOT NULL, outcome text NOT NULL, checked_at timestamptz NOT NULL DEFAULT now(), work_key text);
    ${fnText(MIGWK, "task_work_key_fp_arms")}
    ${fnText(MIGWK, "task_work_key")}
    ${fnText(MIGWK, "work_key_fill")}
    CREATE TRIGGER trg_task_checks_work_key BEFORE INSERT OR UPDATE OF task_id ON task_checks FOR EACH ROW EXECUTE FUNCTION work_key_fill();
    CREATE TABLE politicians (id uuid PRIMARY KEY, merged_into uuid);
    CREATE TABLE regions (id integer PRIMARY KEY, region text, sub_region text, village text);
    CREATE TABLE politician_elections (politician_id uuid, election_id integer, election_type text, region_id integer, candidacy_status text, PRIMARY KEY (politician_id, election_id));
    CREATE TABLE election_bulletins (election_id integer, election_type text, region text, sub_region text NOT NULL DEFAULT '', village text NOT NULL DEFAULT '', listed_on date NOT NULL);
    ${fnText(PREV, "task_prebulletin_cutoffs")}
    ${fnText(PREV, "task_check_prebulletin_cutoff")}
    ${fnText(PREV, "task_check_cooldown_days_for")}
    ${fnText(PREV, "work_key_ladder_state")}
    ${fnText(PREV, "work_key_ladder_states")}
  `);
  return db;
}

const dispatch = async (db: PGlite, id: string) =>
  (await db.query<{ blocked: boolean; cooling: boolean }>("SELECT blocked, cooling FROM task_dispatches WHERE task_id = $1", [id])).rows[0];

Deno.test("C1 新函式能跑：飽和的 auto 列被標 blocked、不飽和與非 auto 列不動；第二次呼叫不再寫（守衛仍生效）", async () => {
  const db = await buildDb();
  await db.exec(fnText(MIG, "refresh_dispatch_blocked"));
  await db.exec(`
    INSERT INTO task_dispatches (task_id) VALUES ('auto:sat'), ('auto:free'), ('plain:1');
    UPDATE task_dispatches SET blocked = true WHERE task_id = 'plain:1';
  `);
  for (let i = 0; i < 5; i++) await db.exec("INSERT INTO contributions (task_id, contribution_type, status) VALUES ('auto:sat', 'policy', 'pending')");
  await db.exec("INSERT INTO contributions (task_id, contribution_type, status) VALUES ('auto:free', 'policy', 'pending')");

  const n1 = (await db.query<{ n: number }>("SELECT refresh_dispatch_blocked() AS n")).rows[0].n;
  assertEquals(n1, 1, "只有飽和的那一列真的被寫");
  assertEquals((await dispatch(db, "auto:sat")).blocked, true);
  assertEquals((await dispatch(db, "auto:free")).blocked, false);
  assertEquals((await dispatch(db, "plain:1")).blocked, true, "非 auto 列維持原值");

  const n2 = (await db.query<{ n: number }>("SELECT refresh_dispatch_blocked() AS n")).rows[0].n;
  assertEquals(n2, 0, "沒變的列不重寫");
});

Deno.test("C2 結果與前一版逐列相同（同樣資料各跑一次）", async () => {
  const seedData = async (db: PGlite) => {
    await db.exec("INSERT INTO task_dispatches (task_id) VALUES ('auto:sat'), ('auto:free'), ('auto:nc'), ('plain:1')");
    for (let i = 0; i < 5; i++) await db.exec("INSERT INTO contributions (task_id, contribution_type, status) VALUES ('auto:sat', 'policy', 'verified')");
    await db.exec(`INSERT INTO contributions (task_id, contribution_type, status, payload) VALUES (NULL, 'no_change', 'pending', '{"task_id":"auto:nc"}')`);
  };
  const dump = async (db: PGlite) => (await db.query("SELECT task_id, blocked, cooling, cool_until FROM task_dispatches ORDER BY task_id")).rows;
  const a = await buildDb();
  await a.exec(fnText(PREV, "refresh_dispatch_blocked"));
  await seedData(a);
  await a.query("SELECT refresh_dispatch_blocked()");
  const b = await buildDb();
  await b.exec(fnText(MIG, "refresh_dispatch_blocked"));
  await seedData(b);
  await b.query("SELECT refresh_dispatch_blocked()");
  assertEquals(await dump(b), await dump(a));
  assert((await dump(b)).filter((r) => (r as { blocked: boolean }).blocked).length >= 2, "資料覆蓋不足");
});

// ============================================================
// D. 還原驗證
// ============================================================
Deno.test("D1 拿掉 SKIP LOCKED，A1 的判斷會紅", () => {
  const broken = fnBody(MIG).replace(/ FOR UPDATE OF d2 SKIP LOCKED/g, "");
  const s = squash((broken.match(BLOCK_RE) ?? [])[0]);
  assert(!/FOR UPDATE OF d2 SKIP LOCKED\);$/.test(s));
});

Deno.test("D2 拿掉子查詢裡的條件，B2 的判斷會紅", () => {
  const broken = fnBody(MIG).replace("WHERE (d2.blocked, d2.cool_until, d2.cooling) IS DISTINCT FROM (x2.blocked, x2.until, COALESCE(x2.cooling, false))", "WHERE true");
  const s = squash((broken.match(BLOCK_RE) ?? [])[0]);
  assert(!s.includes("(d2.blocked, d2.cool_until, d2.cooling) IS DISTINCT FROM"));
});

// ───── 開關落地批 1（20261201110000）：主控台可改的設定「改值→結果改變」 ─────
Deno.test("C3 dispatch_horizon_seconds：看得比較遠，原本冷卻中的列變成可派", async () => {
  const db = await buildDb();
  await db.exec(fnText(MIG, "refresh_dispatch_blocked"));
  await db.exec("INSERT INTO task_dispatches (task_id, priority_seconds) VALUES ('auto:later', -172800)"); // 排在兩天後
  await db.exec("SELECT refresh_dispatch_blocked()");
  assertEquals((await dispatch(db, "auto:later")).cooling, true);
  await db.exec("UPDATE queue_settings SET dispatch_horizon_seconds = 604800");
  await db.exec("SELECT refresh_dispatch_blocked()");
  assertEquals((await dispatch(db, "auto:later")).cooling, false);
});
