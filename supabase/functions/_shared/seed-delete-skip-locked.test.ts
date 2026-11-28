/**
 * seed_auto_task_queue 三句 DELETE FROM task_dispatches 改 FOR UPDATE SKIP LOCKED
 * （migration 20261129010000_seed_delete_skip_locked.sql，2026-11-29）守門。
 *
 * 起因：2026-11-28 seed 四次死在 deadlock（close_gaps 段，while deleting tuple in relation "task_dispatches"）。
 *   A. 文字層：三句 DELETE 都帶 ORDER BY d2.task_id FOR UPDATE OF d2 SKIP LOCKED；三個函式層級 SET 與結尾自我檢查；
 *      前一版是 20261128030000；開頭註解寫了為什麼、取捨、reason 判讀、每日呼叫量、回滾
 *   B. 與前一版比：拿掉標記區塊（新）與三句原 DELETE（舊）之後本體逐字相同；
 *      每句新 DELETE 保留原條件（filled 只多一個「不在 _gaps_all」守衛），子查詢條件與外層條件一致
 *   C. PGlite：語法能跑；window／filled／驗證列三句的結果與 gap_events.reason 正確；
 *      window 句跳過某列（模擬被鎖）時，filled 句不會在同輪把它改記成 filled
 *      （PGlite 單連線，無法製造真的鎖衝突，所以「被鎖」用「這句沒刪到它」模擬；真正的 SKIP LOCKED 行為只能靠文字層守門）
 *   D. 還原驗證：拿掉 SKIP LOCKED、拿掉守衛，對應判斷要紅
 */
import { assert, assertEquals } from "jsr:@std/assert@1";
import { PGlite } from "npm:@electric-sql/pglite@0.2.17";
import { migrationNames, readMig } from "./arms-pglite.ts";

const MIG_NAME = "20261129010000_seed_delete_skip_locked.sql";
const PREV_NAME = "20261128030000_seed_priority_substage_timing.sql";
const MIG = await readMig(MIG_NAME);
const PREV = await readMig(PREV_NAME);

function seedBody(src: string): string {
  const start = src.lastIndexOf("FUNCTION seed_auto_task_queue()");
  assert(start >= 0, "找不到 seed_auto_task_queue 定義");
  const open = src.indexOf("$$", start);
  const close = src.indexOf("$$", open + 2);
  return src.slice(open + 2, close);
}
const squash = (s: string) => s.split("\n").map((l) => l.replace(/--.*$/, "")).join(" ").replace(/\s+/g, " ").trim();

const MARK = "刪除不等列鎖（20261129010000）";
const BLOCK_RE = new RegExp(`  -- >>> ${MARK}[^\\n]*\\n[\\s\\S]*?  -- <<< ${MARK}\\n`, "g");
const OLD_DELETE_RE = /  DELETE FROM task_dispatches d\n[^;]*;\n/g;

/** 新版三個標記區塊裡的 DELETE（去註解、壓空白） */
function newDeletes(body: string): string[] {
  return (body.match(BLOCK_RE) ?? []).map((b) => squash(b));
}
const oldDeletes = (body: string) => (body.match(OLD_DELETE_RE) ?? []).map((b) => squash(b));

// ============================================================
// A. 文字層
// ============================================================
Deno.test("A1 三句 DELETE 都帶 FOR UPDATE OF d2 SKIP LOCKED，並按 task_id 排序取鎖", () => {
  const body = seedBody(MIG);
  const dels = newDeletes(body);
  assertEquals(dels.length, 3, "三個標記區塊（window、filled、驗證列）");
  for (const d of dels) {
    assert(d.startsWith("DELETE FROM task_dispatches d WHERE"), d.slice(0, 60));
    assert(/ORDER BY d2\.task_id FOR UPDATE OF d2 SKIP LOCKED\);$/.test(d), `缺 SKIP LOCKED：${d.slice(0, 80)}`);
  }
  // seed 裡所有 DELETE FROM task_dispatches 都在標記區塊內（沒有漏網的）
  const all = squash(body).match(/DELETE FROM task_dispatches d WHERE/g) ?? [];
  assertEquals(all.length, 3);
});

Deno.test("A2 三個函式層級 SET 都在，而且本檔結尾自我檢查它們", () => {
  const head = MIG.slice(MIG.lastIndexOf("FUNCTION seed_auto_task_queue()"));
  const pre = head.slice(0, head.indexOf("$$"));
  assert(/SET statement_timeout = '280s'/.test(pre));
  assert(/SET work_mem = '16MB'/.test(pre));
  assert(/SET hash_mem_multiplier = '1'/.test(pre));
  assert(MIG.includes("seed 函式層級 SET 沒帶全"));
});

Deno.test("A3 只重定義 seed_auto_task_queue；前一版 seed 定義是 20261128030000", async () => {
  const defs = [...MIG.matchAll(/CREATE OR REPLACE FUNCTION ([a-z_]+)\(/g)].map((m) => m[1]);
  assertEquals(defs, ["seed_auto_task_queue"]);
  assert(MIG_NAME > PREV_NAME);
  const defining: string[] = [];
  for (const n of await migrationNames()) if ((await readMig(n)).includes("CREATE OR REPLACE FUNCTION seed_auto_task_queue(")) defining.push(n);
  assertEquals(defining[defining.indexOf(MIG_NAME) - 1], PREV_NAME, "前一版變了：要以最新的為底重做，並更新各 seed 守門測試的版本清單");
});

Deno.test("A4 開頭註解寫了為什麼、reason 判讀、方案取捨、每日呼叫量、回滾，沒有新排程或物件", () => {
  const head = MIG.slice(0, MIG.indexOf("CREATE OR REPLACE FUNCTION seed_auto_task_queue()"));
  for (const must of ["deadlock detected", "SKIP LOCKED", "gap_events.reason", "_gaps_all", "(A)", "(B)", "(C)", "每日呼叫量變化：0", "回滾", PREV_NAME.slice(0, 14)]) {
    assert(head.includes(must), `註解缺「${must}」`);
  }
  const sql = MIG.split("\n").filter((l) => !l.trim().startsWith("--")).join("\n");
  assert(!/cron\.schedule\(|CREATE TRIGGER|net\.http_|CREATE TABLE|CREATE (UNIQUE )?INDEX (?!ON _gaps_all)|CREATE VIEW/i.test(sql), "不新增排程、觸發器、表、索引或對外呼叫");
});

// ============================================================
// B. 與前一版相比只有三句 DELETE 不同
// ============================================================
Deno.test("B1 拿掉標記區塊（新）與三句原 DELETE（舊）之後，兩版函式本文逐字相同", () => {
  const cur = seedBody(MIG);
  const old = seedBody(PREV);
  assertEquals((old.match(OLD_DELETE_RE) ?? []).length, 3, "前一版有三句 DELETE FROM task_dispatches");
  const strippedNew = cur.replace(BLOCK_RE, "");
  assertEquals((strippedNew.match(OLD_DELETE_RE) ?? []).length, 0, "新版拿掉區塊後不該還有 DELETE");
  assertEquals(strippedNew, old.replace(OLD_DELETE_RE, ""));
  // 還原驗證
  const same = (b: string) => b.replace(BLOCK_RE, "") === old.replace(OLD_DELETE_RE, "");
  assert(same(cur));
  assert(!same(cur.replace("PERFORM refresh_dispatch_blocked();", "")), "少一句卻沒被抓到");
  assert(!same(cur.replace("RETURN v_new + v_verify;", "RETURN v_new;")), "改了回傳值卻沒被抓到");
  assert(!same(cur.replace("PERFORM set_config('gap.close_reason', 'window', true);", "PERFORM set_config('gap.close_reason', 'filled', true);")), "改了收回原因卻沒被抓到");
});

Deno.test("B2 每句新 DELETE 保留原條件（filled 只多一個不在 _gaps_all 的守衛），子查詢條件與外層一致", () => {
  const news = newDeletes(seedBody(MIG));
  const olds = oldDeletes(seedBody(PREV));
  assertEquals(news.length, olds.length);
  const GUARD = " AND NOT EXISTS (SELECT 1 FROM _gaps_all a WHERE a.task_id = d.task_id)";
  const re = /^(DELETE FROM task_dispatches d WHERE .*?) AND d\.task_id IN \( SELECT d2\.task_id FROM task_dispatches d2 WHERE (.*?) ORDER BY d2\.task_id FOR UPDATE OF d2 SKIP LOCKED\);$/;
  for (let i = 0; i < 3; i++) {
    const m = re.exec(news[i]);
    assert(m, `第 ${i} 句格式不對：${news[i].slice(0, 80)}`);
    const outer = m![1];
    const inner = m![2];
    // 外層：window、驗證列兩句與舊句相同；filled（第 1 句）多一個守衛
    const expectOuter = i === 1 ? olds[i].replace(/;$/, "") + GUARD : olds[i].replace(/;$/, "");
    assertEquals(outer, expectOuter);
    // 子查詢條件＝外層條件把別名加 2
    const renamed = outer.replace(/^DELETE FROM task_dispatches d WHERE /, "")
      .replace(/\b([dgac])\./g, (_x, a) => `${a}2.`)
      .replace(/(_gaps|_gaps_all|contributions) ([gac]) WHERE/g, (_x, t, a) => `${t} ${a}2 WHERE`);
    assertEquals(inner, renamed);
  }
  assert(news[1].includes(GUARD.trim()), "filled 句要有不在 _gaps_all 的守衛");
});

// ============================================================
// C. PGlite
// ============================================================
function blocks(): string[] {
  return (seedBody(MIG).match(BLOCK_RE) ?? []).map((b) => b.split("\n").filter((l) => !l.trim().startsWith("--")).join("\n"));
}

async function freshDb(): Promise<PGlite> {
  const db = new PGlite();
  await db.exec(`
    CREATE TABLE task_dispatches (task_id text PRIMARY KEY);
    CREATE TABLE contributions (id text PRIMARY KEY, status text);
    CREATE TABLE _gaps (task_id text);
    CREATE TABLE _gaps_all (task_id text);
    CREATE TABLE gap_events (task_id text, reason text);
    CREATE FUNCTION td_closed() RETURNS trigger LANGUAGE plpgsql AS $f$
    BEGIN
      INSERT INTO gap_events VALUES (OLD.task_id, COALESCE(NULLIF(current_setting('gap.close_reason', true), ''), 'filled'));
      RETURN OLD;
    END $f$;
    CREATE TRIGGER td_closed_t AFTER DELETE ON task_dispatches FOR EACH ROW EXECUTE FUNCTION td_closed();
    INSERT INTO task_dispatches VALUES ('auto:keep'), ('auto:win'), ('auto:fill'), ('verify:1'), ('verify:2'), ('verify:3');
    INSERT INTO _gaps VALUES ('auto:keep');
    INSERT INTO _gaps_all VALUES ('auto:keep'), ('auto:win');
    INSERT INTO contributions VALUES ('1', 'pending'), ('2', 'accepted');
  `);
  return db;
}

/** 照 seed 的順序跑：window（帶 window 原因）→ filled → 驗證列；skipWindow 模擬 window 句沒刪到那一列 */
async function runRound(db: PGlite, o: { skipWindow?: boolean } = {}) {
  const [win, filled, ver] = blocks();
  await db.exec(`
    BEGIN;
    SELECT set_config('gap.close_reason', 'window', true);
    ${o.skipWindow ? "" : win}
    SELECT set_config('gap.close_reason', '', true);
    ${filled}
    ${ver}
    COMMIT;
  `);
}
const remaining = async (db: PGlite) => (await db.query<{ task_id: string }>("SELECT task_id FROM task_dispatches ORDER BY task_id")).rows.map((r) => r.task_id);
const events = async (db: PGlite) => (await db.query<{ task_id: string; reason: string }>("SELECT task_id, reason FROM gap_events WHERE task_id LIKE 'auto:%' ORDER BY task_id")).rows;

Deno.test("C1 一輪：window 列記 window、補上的列記 filled、不再 pending 的驗證列被清掉", async () => {
  const db = await freshDb();
  await runRound(db);
  assertEquals(await remaining(db), ["auto:keep", "verify:1"]);
  assertEquals(await events(db), [{ task_id: "auto:fill", reason: "filled" }, { task_id: "auto:win", reason: "window" }]);
});

Deno.test("C2 window 句沒刪到某列（模擬被鎖）時，filled 句同輪不會把它改記成 filled；下一輪照實記 window", async () => {
  const db = await freshDb();
  await runRound(db, { skipWindow: true });
  assertEquals(await remaining(db), ["auto:keep", "auto:win", "verify:1"], "被跳過的列留到下一輪");
  assertEquals(await events(db), [{ task_id: "auto:fill", reason: "filled" }]);
  await runRound(db);
  assertEquals(await remaining(db), ["auto:keep", "verify:1"]);
  assertEquals(await events(db), [{ task_id: "auto:fill", reason: "filled" }, { task_id: "auto:win", reason: "window" }]);
});

Deno.test("C3 跨輪狀態真的變了（被跳過的列之後連總表都算不出來）→ 下一輪記 filled，那是當時實況", async () => {
  const db = await freshDb();
  await runRound(db, { skipWindow: true });
  await db.exec("DELETE FROM _gaps_all WHERE task_id = 'auto:win'");
  await runRound(db);
  assertEquals(await events(db), [{ task_id: "auto:fill", reason: "filled" }, { task_id: "auto:win", reason: "filled" }]);
});

// ============================================================
// D. 還原驗證
// ============================================================
Deno.test("D1 拿掉 SKIP LOCKED，A1 的判斷會紅", () => {
  const broken = seedBody(MIG).replace(/ FOR UPDATE OF d2 SKIP LOCKED/g, "");
  assert(newDeletes(broken).some((d) => !/SKIP LOCKED/.test(d)));
});

Deno.test("D2 拿掉 filled 句的 _gaps_all 守衛，C2 會紅（同輪被改記成 filled）", async () => {
  const guard = "     AND NOT EXISTS (SELECT 1 FROM _gaps_all a WHERE a.task_id = d.task_id)\n";
  const [win, filled, ver] = blocks();
  const broken = filled.replace(/ +AND NOT EXISTS \(SELECT 1 FROM _gaps_all a WHERE a\.task_id = d\.task_id\)\n/, "").replace(/ +AND NOT EXISTS \(SELECT 1 FROM _gaps_all a2 WHERE a2\.task_id = d2\.task_id\)\n/, "");
  assert(broken !== filled, guard);
  void win;
  const db = await freshDb();
  await db.exec(`BEGIN; SELECT set_config('gap.close_reason', '', true); ${broken} ${ver} COMMIT;`);
  const ev = await events(db);
  assert(ev.some((e) => e.task_id === "auto:win" && e.reason === "filled"), "拿掉守衛後 window 該收的列會被改記成 filled");
});
