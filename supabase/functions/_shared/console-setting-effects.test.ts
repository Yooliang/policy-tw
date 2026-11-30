/**
 * 開關落地批 1：從白名單存值 → 讀它的函式結果改變（真的走 console_admin_setting_save，讀者是 migrations 裡的最新定義）。
 * 這裡沒有的欄位，它們的「改值→結果改變」在各臂自己的測試檔，對照表在 settings-writable-readers.test.ts 第 8 組。
 */
import { assert, assertEquals, assertNotEquals } from "jsr:@std/assert@1";
import type { PGlite } from "npm:@electric-sql/pglite@0.2.17";
import { fnText, latestFn, readMig } from "./arms-pglite.ts";
import { saveSetting, settingsDb } from "./console-settings-pglite.ts";
import { DEFAULT_COOLDOWN_CONFIG, groupLadderMessage, ladderMessage } from "./apply-contribution.ts";
import { loadCooldownConfig, resetCooldownConfigCache } from "./cooldown-config.ts";
import { loadBundleSettings } from "./policy-bundle.ts";
import { isScreenDue, remainingCap } from "./news-screen.ts";

const one = async <T = unknown>(db: PGlite, sql: string): Promise<T> => (await db.query<{ v: T }>(sql)).rows[0]?.v;
const row = async (db: PGlite, sql: string) => (await db.query<Record<string, unknown>>(sql)).rows[0];

/** 只支援這個測試用到的 from().select().eq().limit() */
function fakeSupabase(db: PGlite) {
  return {
    from(table: string) {
      return {
        select(columns: string) {
          const run = async () => ({ data: (await db.query(`SELECT ${columns} FROM ${table}`)).rows, error: null });
          const chain = { eq: () => chain, limit: () => run() };
          return chain;
        },
      };
    },
  };
}

Deno.test("待驗上限四欄 → dispatch_backpressure_state", async () => {
  const db = await settingsDb(`CREATE TABLE contributions (agent_name text, status text);
    INSERT INTO contributions SELECT 'a1', 'pending' FROM generate_series(1, 40);`);
  await db.exec(await latestFn("dispatch_backpressure_state"));
  const state = () => row(db, "SELECT * FROM dispatch_backpressure_state('a1')");
  assertEquals([(await state()).blocked, (await state()).retry_after_seconds], [true, 300]);
  await saveSetting(db, "dispatch_backpressure", { max_pending_per_agent: 50 });
  assertEquals((await state()).blocked, false);
  await saveSetting(db, "dispatch_backpressure", { max_pending_per_agent: 10, retry_after_seconds: 600 });
  assertEquals([(await state()).blocked, (await state()).retry_after_seconds], [true, 600]);
  await saveSetting(db, "dispatch_backpressure", { exempt_agents: ["a1"] });
  assertEquals([(await state()).blocked, (await state()).exempt], [false, true]);
  await saveSetting(db, "dispatch_backpressure", { enabled: false });
  assertEquals((await state()).enabled, false);
  await db.close();
});

Deno.test("死路停放四欄 → dispatch_dead_end_sweep", async () => {
  const db = await settingsDb(`
    CREATE TABLE task_dispatches (task_id text PRIMARY KEY, task_type text, dispatch_count int);
    CREATE TABLE dispatch_dead_end_parks (task_id text, task_type text, dispatch_count int, threshold int, park_until timestamptz, UNIQUE (task_id, dispatch_count));
    CREATE TABLE contributions (task_id text, payload jsonb);
    CREATE TABLE task_checks (task_id text);
    INSERT INTO task_dispatches VALUES ('auto:profile_gap:x', 'profile_gap', 10);`);
  await db.exec(await latestFn("dispatch_dead_end_sweep"));
  const sweep = () => one<number>(db, "SELECT dispatch_dead_end_sweep() AS v");
  assertEquals(await sweep(), 0); // 門檻 20
  await saveSetting(db, "dispatch_dead_end", { threshold: 5, enabled: false });
  assertEquals(await sweep(), 0);
  await saveSetting(db, "dispatch_dead_end", { enabled: true, exempt_task_types: ["profile_gap"] });
  assertEquals(await sweep(), 0);
  await saveSetting(db, "dispatch_dead_end", { exempt_task_types: [], park_days: 30 });
  assertEquals(await sweep(), 1);
  assertEquals(await one(db, "SELECT round(extract(epoch FROM park_until - now()) / 86400)::int AS v FROM dispatch_dead_end_parks"), 30);
  await db.close();
});

Deno.test("查核階梯天數 → task_check_ladder_days 與回給代理的說明（不再靠程式常數）", async () => {
  const db = await settingsDb();
  await db.exec(await latestFn("task_check_ladder_days"));
  const days = () => one<number>(db, "SELECT task_check_ladder_days('not_found', 1) AS v");
  resetCooldownConfigCache();
  const before = await loadCooldownConfig(fakeSupabase(db), DEFAULT_COOLDOWN_CONFIG, 0);
  // 上線當下：讀表得到的值＝原本的常數，說明一字不變
  assertEquals(ladderMessage("not_found", before.ladder), ladderMessage("not_found"));
  assertEquals(groupLadderMessage("confirmed", before.ladder), groupLadderMessage("confirmed"));
  assertEquals(await days(), 30);
  await saveSetting(db, "check_ladder", { days: [7, 14] });
  assertEquals(await days(), 7);
  // 60 秒快取內不重讀，過了才換
  assertEquals((await loadCooldownConfig(fakeSupabase(db), DEFAULT_COOLDOWN_CONFIG, 1000)).ladder.not_found, [30, 60, 120]);
  const after = await loadCooldownConfig(fakeSupabase(db), DEFAULT_COOLDOWN_CONFIG, 61_000);
  assertEquals(after.ladder.not_found, [7, 14]);
  assert(ladderMessage("not_found", after.ladder).includes("7 天內"));
  resetCooldownConfigCache();
  await db.close();
});

Deno.test("進度類查無冷卻三欄 → 回給代理的型別清單與天數；讀不到表退回常數", async () => {
  const db = await settingsDb();
  const load = async () => {
    resetCooldownConfigCache();
    return await loadCooldownConfig(fakeSupabase(db), DEFAULT_COOLDOWN_CONFIG);
  };
  assertEquals([(await load()).progressRepeatDays, (await load()).progressTypes], [30, ["progress_stale", "deadline_due"]]);
  await saveSetting(db, "progress_cooldown", { not_found_repeat_days: 45, task_types: ["deadline_due"] });
  assertEquals([(await load()).progressRepeatDays, (await load()).progressTypes], [45, ["deadline_due"]]);
  await saveSetting(db, "progress_cooldown", { enabled: false });
  assertEquals((await load()).progressTypes, []);
  resetCooldownConfigCache();
  assertEquals(await loadCooldownConfig({ from: () => { throw new Error("no table"); } }, DEFAULT_COOLDOWN_CONFIG), DEFAULT_COOLDOWN_CONFIG);
  resetCooldownConfigCache();
  await db.close();
});

Deno.test("優先加天數 → task_band_seconds", async () => {
  const db = await settingsDb(`
    CREATE FUNCTION task_level_days(t text, g jsonb) RETURNS int LANGUAGE sql AS $$ SELECT 100 $$;
    CREATE FUNCTION task_kind_days(t text, g jsonb) RETURNS int LANGUAGE sql AS $$ SELECT 10 $$;`);
  await db.exec(await latestFn("election_id_or_null"));
  await db.exec(await latestFn("task_band_seconds"));
  const band = async () => Number(await one(db, `SELECT task_band_seconds('term_policy_missing', '{"election_id": 2022}') AS v`));
  const before = await band();
  await saveSetting(db, "election_task", { priority_days: 7 });
  assertEquals(await band(), before + 7 * 86400);
  await db.close();
});

Deno.test("驗證票往後三欄 → verify_ticket_step_seconds", async () => {
  const db = await settingsDb("CREATE TABLE contributions (id uuid PRIMARY KEY, contribution_type text);");
  const nc = "00000000-0000-0000-0000-000000000001";
  await db.exec(`INSERT INTO contributions VALUES ('${nc}', 'no_change')`);
  await db.exec(await latestFn("uuid_or_null"));
  await db.exec(fnText(await readMig("20261104120000_verify_ticket_key.sql"), "verify_ticket_step_seconds"));
  await db.exec(await latestFn("verify_ticket_step_seconds"));
  const step = (id: string, voted: boolean) => one<number>(db, `SELECT verify_ticket_step_seconds('verify:${id}', ${voted}) AS v`);
  await saveSetting(db, "queue", { verify_redispatch_seconds: 111, verify_no_change_redispatch_seconds: 222, verify_voted_redispatch_seconds: 333 });
  assertEquals([await step("00000000-0000-0000-0000-000000000002", false), await step(nc, false), await step(nc, true)], [111, 222, 333]);
  await db.close();
});

Deno.test("網站請求插隊兩欄 → visitor_front_seconds_for", async () => {
  const db = await settingsDb(`CREATE TABLE elections (id int, election_date date);
    INSERT INTO elections VALUES (2022, '2022-11-26'), (2030, '2030-11-30');
    CREATE FUNCTION activity_today() RETURNS date LANGUAGE sql AS $$ SELECT '2026-12-01'::date $$;`);
  await db.exec(await latestFn("election_id_or_null"));
  await db.exec(await latestFn("visitor_front_seconds_for"));
  const at = async (e: number) => Number(await one(db, `SELECT visitor_front_seconds_for('{"election_id": ${e}}') AS v`));
  await saveSetting(db, "queue", { visitor_front_seconds: 1000, visitor_front_pre_election_seconds: 2000 });
  assertEquals([await at(2022), await at(2030)], [1000, 2000]);
  await db.close();
});

Deno.test("需求加權五欄 → work_card_demand_seconds", async () => {
  const db = await settingsDb(`
    CREATE TABLE work_card_signals (work_key text, kind text, actor text, created_at timestamptz DEFAULT now());
    CREATE TABLE contribution_tasks (id uuid, source text, status text, requester_ip_hash text, created_at timestamptz);
    CREATE TABLE task_dispatches (task_id text, work_key text);
    CREATE TABLE work_cards (work_key text, no_output_dispatches int);
    CREATE FUNCTION work_key_ladder_state(k text) RETURNS TABLE (closed boolean, check_cool_until timestamptz) LANGUAGE sql AS $$ SELECT false, NULL::timestamptz $$;
    INSERT INTO work_card_signals (work_key, kind) SELECT 'k', 'view' FROM generate_series(1, 20);
    INSERT INTO work_card_signals (work_key, kind, actor, created_at) VALUES ('k', 'request', 'r1', now()), ('k', 'request', 'r2', now() - interval '10 days');
    INSERT INTO work_cards VALUES ('k', 1);`);
  await db.exec(await latestFn("work_card_demand_seconds"));
  const demand = async () => Number(await one(db, "SELECT work_card_demand_seconds('k') AS v"));
  const changes = async (values: Record<string, number>) => {
    const before = await demand();
    await saveSetting(db, "queue", values);
    assertNotEquals(await demand(), before, JSON.stringify(values));
  };
  await saveSetting(db, "queue", { demand_cap_seconds: 7000000 });
  await changes({ demand_unit_seconds: 1000 });
  await changes({ demand_view_unit: 2 });
  await changes({ demand_signal_days: 5 });
  await changes({ demand_cap_seconds: 100 });
  await changes({ demand_halving_max: 1 }); // 已經查無 1 次 → 歸零
  assertEquals(await demand(), 0);
  await db.close();
});

Deno.test("一人一包三欄 → loadBundleSettings", async () => {
  const db = await settingsDb();
  await saveSetting(db, "queue", { bundle_enabled: true, bundle_max_items: 12, bundle_min_items: 3 });
  assertEquals(await loadBundleSettings(fakeSupabase(db)), { enabled: true, maxItems: 12, minItems: 3 });
  await saveSetting(db, "queue", { bundle_enabled: false });
  assertEquals((await loadBundleSettings(fakeSupabase(db))).enabled, false);
  await db.close();
});

Deno.test("新聞篩選頻率與每日上限 → isScreenDue／remainingCap", async () => {
  const db = await settingsDb();
  const read = () => row(db, "SELECT * FROM news_settings WHERE id = 1");
  const now = new Date("2026-12-01T12:00:00Z");
  const due = async () => isScreenDue("2026-12-01T09:00:00Z", (await read()).screen_every_hours as number, now);
  assertEquals(await due(), true);
  await saveSetting(db, "news", { screen_every_hours: 6, daily_task_cap: 5 });
  assertEquals(await due(), false);
  assertEquals(remainingCap((await read()).daily_task_cap as number, 4), 1);
  await db.close();
});

Deno.test("名冊清查範圍的縣市 → roster_scope_covers", async () => {
  const db = await settingsDb();
  await db.exec(await latestFn("roster_scope_covers"));
  const covers = (r: string) => one<boolean>(db, `SELECT roster_scope_covers('村里長', '${r}') AS v`);
  const before = [await covers("臺北市"), await covers("高雄市")];
  await saveSetting(db, "roster_scope", { regions: ["高雄市"] });
  assertEquals([await covers("臺北市"), await covers("高雄市")], [false, true]);
  assertNotEquals([await covers("臺北市"), await covers("高雄市")], before);
  await db.close();
});

