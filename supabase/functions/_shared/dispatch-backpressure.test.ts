/**
 * 代理待驗上限（migration 20261130170000_dispatch_backpressure.sql，協議 1.145.0）。
 *
 *   A. 文字層：設定表預設值、回滾註解、日本站同一份、只算 pending、不新增排程／觸發器（除改欄時間的 touch）
 *   B. PGlite 設定表與計數函式：預設值、29 件不擋、31 件擋、豁免代理不擋、enabled=false 不擋、只算 pending 與自己的件
 *   C. 純函式：parseBackpressureState／backpressureFields 的形狀與壞資料退路
 *   D. /next 入口（真的載入入口，件數狀態由 B 的真實 SQL 函式產生）：
 *      29 件派任務照常、31 件有票只派驗票、31 件沒票回 none＋pending_cap、豁免不受限、關掉等於沒這條、函式沒上線不擋、skip 不受影響
 *   E. /jp-next 入口：同樣的擋法
 */
import { assert, assertEquals, assertStringIncludes } from "jsr:@std/assert@1";
import { PGlite } from "npm:@electric-sql/pglite@0.2.17";
import { readMig } from "./arms-pglite.ts";
import { backpressureFields, parseBackpressureState } from "./dispatch-backpressure.ts";
import { loadEntry, type RestCall } from "./entry-harness.ts";

const MIG_NAME = "20261130170000_dispatch_backpressure.sql";
const MIG = await readMig(MIG_NAME);

// ---------------- A. 文字層 ----------------
Deno.test("A1 設定表預設：開、上限 30、豁免空、被擋時 300 秒；正見與日本站各一份", () => {
  assert(MIG.includes("enabled                BOOLEAN NOT NULL DEFAULT true"));
  assert(MIG.includes("max_pending_per_agent  INTEGER NOT NULL DEFAULT 30"));
  assert(MIG.includes("exempt_agents          TEXT[]  NOT NULL DEFAULT '{}'"));
  assert(MIG.includes("retry_after_seconds    INTEGER NOT NULL DEFAULT 300"));
  assert(MIG.includes("CREATE TABLE IF NOT EXISTS dispatch_backpressure_settings"));
  assert(MIG.includes("CREATE TABLE IF NOT EXISTS policy_jp.dispatch_backpressure_settings"));
  assert(MIG.includes("CREATE OR REPLACE FUNCTION policy_jp.dispatch_backpressure_state"));
});

Deno.test("A2 鎖超時 10 秒、有回滾註解（一行停用＋完整回滾）、只算 pending、不新增排程", () => {
  assert(/SET lock_timeout = '10s';/.test(MIG));
  assertStringIncludes(MIG, "UPDATE dispatch_backpressure_settings SET enabled = false WHERE id = 1;");
  assertStringIncludes(MIG, "DROP TABLE dispatch_backpressure_settings");
  assert(MIG.includes("c.status = 'pending'"));
  assert(!/cron\.schedule/i.test(MIG));
  assert(!/net\.http/i.test(MIG));
  assert(!/status\s*=\s*'verified'/.test(MIG), "verified 不算待驗");
});

Deno.test("A3 函式與視圖只給 service_role", () => {
  assert(MIG.includes("REVOKE ALL ON FUNCTION dispatch_backpressure_state(TEXT) FROM PUBLIC, anon, authenticated;"));
  assert(MIG.includes("GRANT EXECUTE ON FUNCTION dispatch_backpressure_state(TEXT) TO service_role;"));
  assert(MIG.includes("REVOKE ALL ON dispatch_backpressure_status FROM PUBLIC, anon, authenticated;"));
});

// ---------------- 共用：PGlite 環境 ----------------
async function build(): Promise<PGlite> {
  const db = new PGlite();
  await db.exec(`
    CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
    CREATE SCHEMA auth;
    CREATE FUNCTION auth.role() RETURNS text LANGUAGE sql AS $$ SELECT 'service_role'::text $$;
    CREATE FUNCTION activity_touch_updated_at() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.updated_at := now(); RETURN NEW; END $$;
    CREATE TABLE contributions (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), agent_name text, status text NOT NULL DEFAULT 'pending', created_at timestamptz NOT NULL DEFAULT now());
    CREATE SCHEMA policy_jp;
    CREATE TABLE policy_jp.contributions (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), agent_name text, status text NOT NULL DEFAULT 'pending', created_at timestamptz NOT NULL DEFAULT now());
  `);
  await db.exec(MIG);
  return db;
}
// deno-lint-ignore no-explicit-any
const q = async (db: PGlite, sql: string, params: unknown[] = []): Promise<any[]> => (await db.query(sql, params)).rows;
const addPending = (db: PGlite, agent: string, n: number, status = "pending", table = "contributions") =>
  db.query(`INSERT INTO ${table} (agent_name, status) SELECT $1, $2 FROM generate_series(1, $3)`, [agent, status, n]);
const stateOf = async (db: PGlite, agent: string, fn = "dispatch_backpressure_state") => (await q(db, `SELECT * FROM ${fn}($1)`, [agent]))[0];

// ---------------- B. PGlite ----------------
Deno.test("B1 設定表預設值：單列、開、30、空名單、300 秒；id 只能是 1", async () => {
  const db = await build();
  const [s] = await q(db, `SELECT * FROM dispatch_backpressure_settings`);
  assertEquals([s.id, s.enabled, s.max_pending_per_agent, s.exempt_agents, s.retry_after_seconds], [1, true, 30, [], 300]);
  let threw = false;
  try { await db.exec(`INSERT INTO dispatch_backpressure_settings (id) VALUES (2)`); } catch { threw = true; }
  assert(threw, "只能單列");
  const [j] = await q(db, `SELECT * FROM policy_jp.dispatch_backpressure_settings`);
  assertEquals([j.enabled, j.max_pending_per_agent, j.retry_after_seconds], [true, 30, 300]);
});

Deno.test("B2 29 件不擋、30 件不擋（超過才擋）、31 件擋；件數照實回報", async () => {
  const db = await build();
  await addPending(db, "ren_cc02", 29);
  let s = await stateOf(db, "ren_cc02");
  assertEquals([s.blocked, s.pending_count, s.max_pending], [false, 29, 30]);
  await addPending(db, "ren_cc02", 1);
  s = await stateOf(db, "ren_cc02");
  assertEquals([s.blocked, s.pending_count], [false, 30]);
  await addPending(db, "ren_cc02", 1);
  s = await stateOf(db, "ren_cc02");
  assertEquals([s.blocked, s.pending_count, s.retry_after_seconds], [true, 31, 300]);
});

Deno.test("B3 只算自己的 pending：別人的件、已過票（verified）、已退件都不計", async () => {
  const db = await build();
  await addPending(db, "ren_cc02", 10);
  await addPending(db, "ren_cc02", 50, "verified");
  await addPending(db, "ren_cc02", 50, "rejected");
  await addPending(db, "tina", 100);
  const s = await stateOf(db, "ren_cc02");
  assertEquals([s.blocked, s.pending_count], [false, 10]);
  assertEquals((await stateOf(db, "tina")).blocked, true);
  assertEquals((await stateOf(db, "nobody")).pending_count, 0);
});

Deno.test("B4 豁免代理不受限（不分大小寫），其他人照擋", async () => {
  const db = await build();
  await addPending(db, "ren_cc02", 99);
  await addPending(db, "tina", 99);
  await db.exec(`UPDATE dispatch_backpressure_settings SET exempt_agents = ARRAY['REN_CC02'] WHERE id = 1`);
  const a = await stateOf(db, "ren_cc02");
  assertEquals([a.exempt, a.blocked], [true, false]);
  assertEquals((await stateOf(db, "tina")).blocked, true);
});

Deno.test("B5 enabled=false 等於沒這條；上限可由一行 UPDATE 調", async () => {
  const db = await build();
  await addPending(db, "ren_cc02", 99);
  await db.exec(`UPDATE dispatch_backpressure_settings SET enabled = false WHERE id = 1`);
  const off = await stateOf(db, "ren_cc02");
  assertEquals([off.enabled, off.blocked], [false, false]);
  await db.exec(`UPDATE dispatch_backpressure_settings SET enabled = true, max_pending_per_agent = 100 WHERE id = 1`);
  assertEquals((await stateOf(db, "ren_cc02")).blocked, false);
  await db.exec(`UPDATE dispatch_backpressure_settings SET max_pending_per_agent = 98 WHERE id = 1`);
  assertEquals((await stateOf(db, "ren_cc02")).blocked, true);
});

Deno.test("B6 視圖列出被擋的代理（件數大到小），豁免與沒超過的不列；日本站同一套", async () => {
  const db = await build();
  await addPending(db, "a", 31);
  await addPending(db, "b", 60);
  await addPending(db, "c", 30);
  await addPending(db, "d", 99);
  await db.exec(`UPDATE dispatch_backpressure_settings SET exempt_agents = ARRAY['d'] WHERE id = 1`);
  const rows = await q(db, `SELECT * FROM dispatch_backpressure_status`);
  assertEquals(rows.map((r) => [r.agent_name, r.pending_count]), [["b", 60], ["a", 31]]);
  await addPending(db, "jp1", 31, "pending", "policy_jp.contributions");
  assertEquals((await stateOf(db, "jp1", "policy_jp.dispatch_backpressure_state")).blocked, true);
  assertEquals((await stateOf(db, "jp1")).blocked, false, "正見與日本站各算各的");
  assertEquals((await q(db, `SELECT * FROM policy_jp.dispatch_backpressure_status`)).length, 1);
});

// ---------------- C. 純函式 ----------------
Deno.test("C1 parseBackpressureState：列／陣列都收，壞資料回 null（當成沒被擋）", () => {
  const row = { blocked: true, pending_count: 31, max_pending: 30, retry_after_seconds: 300 };
  assertEquals(parseBackpressureState([row]), row);
  assertEquals(parseBackpressureState(row), row);
  assertEquals(parseBackpressureState(null), null);
  assertEquals(parseBackpressureState([]), null);
  assertEquals(parseBackpressureState({ code: "PGRST202" }), null);
  assertEquals(parseBackpressureState({ blocked: "yes" }), null);
});

Deno.test("C2 backpressureFields：kind none、reason pending_cap、帶件數與等待秒數", () => {
  const f = backpressureFields({ blocked: true, pending_count: 31, max_pending: 30, retry_after_seconds: 300 });
  assertEquals(f.kind, "none");
  assertEquals(f.reason, "pending_cap");
  assertEquals([f.pending_cap, f.pending_count, f.max_pending, f.retry_after_seconds, f.retry_after_min], [true, 31, 30, 300, 5]);
  assertStringIncludes(String(f.message), "300 秒");
});

// ---------------- D. /next 入口 ----------------
const env = { SUPABASE_URL: "https://fake.supabase.co", SUPABASE_SERVICE_ROLE_KEY: "service-role-key-0123456789", CONTRIBUTION_IP_SALT: "salt" };
const CID = "11111111-2222-3333-4444-555555555555";
const TASK = "auto:profile_gap:abc123";
const taskRow = { task_id: TASK, task_type: "profile_gap", target: {}, what_we_need: "補基本資料", hint_sources: [], reward: 1, queue_at: "2026-09-01T00:00:00Z" };
const candidate = {
  id: CID, contribution_type: "policy", payload: { title: "測試政見" }, source_urls: ["https://example.test/a"], note: null, task_id: null,
  agent_name: "someone", contributor_ip_hash: "someone-else", status: "pending", agree_count: 0, disagree_count: 0, unsure_count: 0,
  created_at: "2026-10-01T00:00:00Z", queue_at: "2026-10-01T00:00:00Z", score: 0, target_score: 3, effective_required: 3,
};

interface Scenario { pending: number; pool: boolean; queue?: boolean; settings?: string; missingFn?: boolean; query?: string }

async function runNext(s: Scenario): Promise<{ body: Record<string, unknown>; calls: RestCall[] }> {
  const db = await build();
  if (s.pending > 0) await addPending(db, "dave", s.pending);
  if (s.settings) await db.exec(s.settings);
  const row = await stateOf(db, "dave");
  const router = (c: RestCall): unknown => {
    if (c.target === "rpc/dispatch_backpressure_state") return s.missingFn ? { code: "PGRST202", message: "function not found", details: "", hint: null } : [row];
    if (c.method === "HEAD") return { __count: 0 };
    if (c.target === "rpc/contribution_verify_pool") return s.pool ? [candidate] : [];
    if (c.target === "rpc/contribution_queue_tasks") return s.queue === false ? [] : [taskRow];
    if (c.target === "rpc/contribution_effective_agree") return 3;
    if (c.target === "contributions" && c.url.searchParams.get("id") === `eq.${CID}`) return [candidate];
    return undefined;
  };
  const entry = await loadEntry("../next/index.ts", env, router);
  try {
    const res = await entry.call(new Request(`https://x/next?agent_name=dave&agent_tool=claude-code/claude-sonnet-5${s.query ?? ""}`, { headers: { "x-forwarded-for": "10.1.1.5" } }));
    assertEquals(res.status, 200);
    return { body: await res.json(), calls: entry.calls };
  } finally {
    entry.restore();
  }
}
const leased = (calls: RestCall[]) => calls.filter((c) => c.target === "contribution_task_leases" && c.method !== "GET");

Deno.test("D1 29 件待驗、沒票可驗：照常派任務（行為與今天相同）", async () => {
  const r = await runNext({ pending: 29, pool: false });
  assertEquals(r.body.kind, "task");
  assertEquals((r.body.item as { task_id: string }).task_id, TASK);
  assertEquals(r.body.pending_cap, undefined);
});

Deno.test("D2 31 件待驗、有票可驗：只派驗證票，不認領任何任務", async () => {
  const r = await runNext({ pending: 31, pool: true });
  assertEquals(r.body.kind, "verify");
  assertEquals((r.body.item as { contribution_id: string }).contribution_id, CID);
  assertEquals(leased(r.calls).length, 0);
});

Deno.test("D3 31 件待驗、沒票可驗：回 none＋pending_cap，帶件數與 300 秒，不認領、不記派工", async () => {
  const r = await runNext({ pending: 31, pool: false });
  assertEquals(r.body.kind, "none");
  assertEquals(r.body.reason, "pending_cap");
  assertEquals([r.body.pending_cap, r.body.pending_count, r.body.max_pending, r.body.retry_after_seconds], [true, 31, 30, 300]);
  assertEquals(r.body.item, undefined);
  assertEquals(leased(r.calls).length, 0, "不該認領任務");
  assert(!r.calls.some((c) => c.target === "rpc/task_dispatched"), "不該記派工");
  assertEquals(r.body.protocol_version !== undefined, true);
});

Deno.test("D4 豁免代理 31 件也照派任務", async () => {
  const r = await runNext({ pending: 31, pool: false, settings: `UPDATE dispatch_backpressure_settings SET exempt_agents = ARRAY['dave'] WHERE id = 1` });
  assertEquals(r.body.kind, "task");
});

Deno.test("D5 enabled=false：31 件也照派任務（等於沒這條）", async () => {
  const r = await runNext({ pending: 31, pool: false, settings: `UPDATE dispatch_backpressure_settings SET enabled = false WHERE id = 1` });
  assertEquals(r.body.kind, "task");
});

Deno.test("D6 函式還沒上線（PGRST202）：不擋派工", async () => {
  const r = await runNext({ pending: 31, pool: false, missingFn: true });
  assertEquals(r.body.kind, "task");
});

Deno.test("D7 帶 skip 的請求不受影響：被擋時一樣回 pending_cap，不因為 skip 派任務", async () => {
  const r = await runNext({ pending: 31, pool: false, query: "&skip=auto:something-unknown" });
  assertEquals(r.body.kind, "none");
  assertEquals(r.body.reason, "pending_cap");
});

// ---------------- E. /jp-next 入口 ----------------
Deno.test("E1 jp-next 原始碼：接了待驗上限、擋在派任務之前（驗證票照派）", async () => {
  const src = await Deno.readTextFile(new URL("../jp-next/index.ts", import.meta.url));
  assert(src.includes('rpc("dispatch_backpressure_state"'));
  const blockAt = src.indexOf("backpressure?.blocked");
  assert(blockAt > 0);
  const serveAt = src.indexOf("serveVerify()", blockAt);
  const returnAt = src.indexOf("backpressureFields(backpressure)", blockAt);
  assert(serveAt > blockAt && serveAt < returnAt, "被擋時先試派驗證票，再回 none");
  assert(blockAt < src.indexOf("const manualFirst") || src.indexOf("const manualFirst") < 0 || blockAt < src.indexOf("kind: \"task\""), "在派任務之前");
});

Deno.test("E2 jp-next 入口：被擋且沒票回 none＋pending_cap；有票派驗證；沒被擋照派任務", async () => {
  const db = await build();
  await addPending(db, "dave", 31, "pending", "policy_jp.contributions");
  const blockedRow = await stateOf(db, "dave", "policy_jp.dispatch_backpressure_state");
  const freeRow = { ...blockedRow, blocked: false, pending_count: 3 };
  const run = async (row: unknown, pool: boolean) => {
    const router = (c: RestCall): unknown => {
      if (c.target === "rpc/dispatch_backpressure_state") return [row];
      if (c.method === "HEAD") return { __count: 0 };
      if (c.target === "rpc/contribution_verify_pool") return pool ? [candidate] : [];
      if (c.target === "rpc/contribution_queue_tasks") return [taskRow];
      return undefined;
    };
    const entry = await loadEntry("../jp-next/index.ts", env, router);
    try {
      const res = await entry.call(new Request("https://x/jp-next?agent_name=dave&agent_tool=claude-code/claude-sonnet-5", { headers: { "x-forwarded-for": "10.1.1.5" } }));
      return { status: res.status, body: await res.json(), calls: entry.calls };
    } finally {
      entry.restore();
    }
  };
  const none = await run(blockedRow, false);
  assertEquals(none.status, 200);
  assertEquals([none.body.kind, none.body.reason, none.body.pending_count], ["none", "pending_cap", 31]);
  assertEquals(leased(none.calls).length, 0);
  const ver = await run(blockedRow, true);
  assertEquals(ver.body.kind, "verify");
  const free = await run(freeRow, false);
  assertEquals(free.body.kind, "task");
});
