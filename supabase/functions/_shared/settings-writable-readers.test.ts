/**
 * 守門：每個「主控台寫得進去」的設定欄，都要有一個活著的讀者（開關落地批 0，2026-12-01，
 * migration 20261201100000_retire_dead_knobs.sql，裁決 docs/decisions/2026-11-30-規則參數化成可控開關.md）。
 * 起因：舊排序規則停用後主控台仍能改，改了沒有任何效果。
 *
 * 新增一個可寫欄位而沒在這裡登記讀者 → 紅。讀者必須最新定義提到該欄、而且有呼叫端（settings-readers.ts）。
 * 真的不需要讀者的（例如說明欄）寫 exempt 並附理由。
 */
import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1";
import { PGlite } from "npm:@electric-sql/pglite@0.2.17";
import { fnText, migrationNames, readMig } from "./arms-pglite.ts";
import { QUOTA_FIELDS } from "./console-admin-handler.ts";
import { settingSpec } from "./console-settings-pglite.ts";
import { loadSqlDefs, type Reader, readerProblem, replayDefinitions, reachable } from "./settings-readers.ts";
import { BASE } from "./shared-dispatch-plan-pglite.ts";

const MIG_NAME = "20261201100000_retire_dead_knobs.sql";
const MIG = await readMig(MIG_NAME);

/** 最新一版 console_admin_rule_save 的定義 */
async function latestRuleSave(): Promise<string> {
  let def = "";
  for (const n of await migrationNames()) {
    const sql = await readMig(n);
    if (sql.includes("CREATE OR REPLACE FUNCTION console_admin_rule_save(")) def = fnText(sql, "console_admin_rule_save");
  }
  return def;
}
const textArray = (def: string, name: string) =>
  [...(new RegExp(`${name} CONSTANT TEXT\\[\\] := ARRAY\\[([^\\]]*)\\]`).exec(def)?.[1] ?? "").matchAll(/'([a-z_]+)'/g)].map((m) => m[1]);

const open: Reader = { sql: "activity_open" };
const RULE_READERS: Record<string, Reader> = {
  activity: open,
  window_kind: open,
  from_kind: open,
  from_offset: open,
  until_kind: open,
  until_offset: open,
  min_status: open,
  election_types: open,
  except_election_types: open,
  jurisdictions: open,
  levels: open,
  reasons: open,
  params: open,
  enabled: open,
  after_step: { sql: "policy_jp.contribution_auto_tasks_arms" },
  note: { exempt: "給人看的說明欄，不影響派工" },
};
const QUOTA_READERS: Record<string, Reader> = Object.fromEntries(QUOTA_FIELDS.map((f) => [f.key, { sql: "quota_limits" } as Reader]));

Deno.test("1. 派工規則：可寫欄（扣掉已停用）都有活著的讀者；登記表不留多餘項", async () => {
  const defs = await loadSqlDefs();
  const def = await latestRuleSave();
  const allowed = textArray(def, "allowed");
  const retired = textArray(def, "retired");
  assert(allowed.length > 10 && retired.length === 3, `讀不到欄位清單：${allowed} / ${retired}`);
  const writable = allowed.filter((c) => !retired.includes(c));
  assertEquals(Object.keys(RULE_READERS).sort(), [...writable].sort(), "console_admin_rule_save 的可寫欄與讀者登記表要一一對應");
  const bad = writable.map((c) => [c, readerProblem(defs, c, RULE_READERS[c])]).filter(([, p]) => p);
  assertEquals(bad, []);
});

Deno.test("2. 額度設定：四個可寫欄都有活著的讀者", async () => {
  const defs = await loadSqlDefs();
  const bad = Object.entries(QUOTA_READERS).map(([c, r]) => [c, readerProblem(defs, c, r)]).filter(([, p]) => p);
  assertEquals(bad, []);
});

Deno.test("3. 已停用的欄位確實沒有派工讀者（哪天接回來，要從停用清單拿掉）", async () => {
  const defs = await loadSqlDefs();
  for (const dead of ["activity_priority_seconds", "election_type_priority_seconds", "verify_ticket_defer_seconds"]) {
    assert(!defs.live.has(dead), `${dead} 又有呼叫端了：對應設定欄不能再標停用`);
  }
});

Deno.test("4. 掃描器本身：沒呼叫端的函式不算活的、DROP 掉的不算存在", () => {
  const { bodies, roots } = replayDefinitions([
    `CREATE OR REPLACE FUNCTION a() RETURNS int LANGUAGE sql AS $$ SELECT b() $$;
     CREATE OR REPLACE FUNCTION b() RETURNS int LANGUAGE sql AS $$ SELECT knob FROM s $$;
     CREATE OR REPLACE FUNCTION orphan() RETURNS int LANGUAGE sql AS $$ SELECT other FROM s $$;
     CREATE OR REPLACE FUNCTION gone() RETURNS int LANGUAGE sql AS $$ SELECT 1 $$;
     CREATE TRIGGER t AFTER INSERT ON s FOR EACH ROW EXECUTE FUNCTION a();`,
    `DROP FUNCTION IF EXISTS gone();`,
  ]);
  const live = reachable(bodies, roots);
  assertEquals([live.has("a"), live.has("b"), live.has("orphan"), bodies.has("gone")], [true, true, false, false]);
  const defs = { bodies, live, edge: new Map<string, string>() };
  assertEquals(readerProblem(defs, "knob", { sql: "b" }), null);
  assert(readerProblem(defs, "other", { sql: "orphan" })!.includes("沒有任何呼叫端"));
  assert(readerProblem(defs, "missing", { sql: "b" })!.includes("沒有提到"));
});

// ---------------------------------------------------------------- 寫入端拒收

async function db0(): Promise<PGlite> {
  const db = new PGlite();
  await db.exec(BASE);
  await db.exec(`
    CREATE FUNCTION activity_arm_names() RETURNS TEXT[] LANGUAGE sql IMMUTABLE AS $$ SELECT ARRAY['raw:policy_missing', 'deadline_due']::TEXT[] $$;
    CREATE FUNCTION policy_jp.activity_arm_names() RETURNS TEXT[] LANGUAGE sql IMMUTABLE AS $$ SELECT ARRAY['roster_check']::TEXT[] $$;
  `);
  await db.exec("ALTER TABLE activity_rules ADD COLUMN priority_seconds INTEGER; ALTER TABLE policy_jp.activity_rules ADD COLUMN priority_seconds INTEGER;");
  await db.exec(await readMig("20261011270000_shared_dispatch_plan.sql"));
  await db.exec(await readMig("20261011360100_dispatch_plan_jp_priority_seconds.sql"));
  await db.exec(fnText(MIG, "console_admin_rule_save"));
  return db;
}
const save = (db: PGlite, site: string, id: number | null, rule: unknown) =>
  db.query<{ id: number; activity: string; enabled: boolean }>("SELECT * FROM console_admin_rule_save($1,$2,$3,'測試理由','me@example.com')", [site, id, JSON.stringify(rule)]);

Deno.test("5. priority:* 規則：不能新增、不能修改（兩站）", async () => {
  const db = await db0();
  for (const site of ["tw", "jp"]) {
    await assertRejects(() => save(db, site, null, { activity: "priority:*", window_kind: "always" }), Error, "已停用");
    await assertRejects(() => save(db, site, null, { activity: "priority:policy_missing", window_kind: "always", priority: 1 }), Error, "已停用");
  }
  const old = await db.query<{ site: string; id: number }>("SELECT site, id FROM shared.dispatch_plan WHERE activity LIKE 'priority:%' LIMIT 1");
  assert(old.rows.length === 1, "測試資料要有一條舊排序規則");
  await assertRejects(() => save(db, old.rows[0].site, old.rows[0].id, { enabled: false }), Error, "已停用");
  await db.close();
});

Deno.test("6. 停用欄位：改值拒收；舊表單原值回送照收；其他欄位照常能改", async () => {
  const db = await db0();
  const r = (await db.query<{ id: number; activity: string }>("SELECT id, activity FROM shared.dispatch_plan WHERE site='tw' AND activity NOT LIKE 'priority:%' ORDER BY id LIMIT 1")).rows[0];
  for (const rule of [{ priority: 3 }, { priority_seconds: 86400 }, { requires_traffic: true }]) {
    await assertRejects(() => save(db, "tw", r.id, rule), Error, "已停用");
    await assertRejects(() => save(db, "tw", null, { activity: r.activity, window_kind: "always", ...rule }), Error, "已停用");
  }
  const same = (await db.query<{ v: Record<string, unknown> }>("SELECT to_jsonb(p) AS v FROM shared.dispatch_plan p WHERE site='tw' AND id=$1", [r.id])).rows[0].v;
  const ok = await save(db, "tw", r.id, { priority: same.priority, priority_seconds: same.priority_seconds, requires_traffic: same.requires_traffic, enabled: false });
  assertEquals(ok.rows[0].enabled, false);
  await db.close();
});

// ---------------------------------------------------------------- 批 1：主控台「設定」白名單

/** 每一欄：讀它的地方，與證明「改值→結果改變」的測試檔（都在 _shared/；沒有的寫理由） */
type Entry = [Reader, string];
const sql = (fn: string): Reader => ({ sql: fn });
const edge = (file: string): Reader => ({ edge: file });
const EFFECTS = "console-setting-effects.test.ts";
const all = (reader: Reader, proof: string, cols: string): Record<string, Entry> => Object.fromEntries(cols.split(" ").map((c) => [c, [reader, proof] as Entry]));

const SETTING_READERS: Record<string, Record<string, Entry>> = {
  dispatch_backpressure: all(sql("dispatch_backpressure_state"), EFFECTS, "enabled max_pending_per_agent exempt_agents retry_after_seconds"),
  dispatch_dead_end: all(sql("dispatch_dead_end_sweep"), EFFECTS, "enabled threshold park_days exempt_task_types"),
  check_ladder: all(sql("task_check_ladder_days"), EFFECTS, "days"),
  progress_cooldown: all(sql("task_check_cooldown_days_for"), EFFECTS, "enabled not_found_repeat_days task_types"),
  queue: {
    ...all(sql("task_boost"), "boost-days-level.test.ts", "boost_seconds"),
    ...all(sql("manual_front_seconds"), "boost-days-level.test.ts", "manual_front_seconds"),
    ...all(sql("visitor_front_seconds_for"), EFFECTS, "visitor_front_seconds visitor_front_pre_election_seconds"),
    ...all(sql("verify_ticket_key"), "verify-base-rescale.test.ts", "verify_priority_seconds"),
    ...all(sql("refresh_dispatch_blocked"), "refresh-blocked-skip-locked.test.ts", "dispatch_horizon_seconds"),
    ...all(sql("verify_inherited_priority_seconds"), "verify-ticket-follows-task.test.ts", "verify_inherit_negative"),
    ...all(sql("verify_ticket_step_seconds"), EFFECTS, "verify_redispatch_seconds verify_no_change_redispatch_seconds verify_voted_redispatch_seconds"),
    ...all(sql("contribution_verify_pool"), "agent-breaker-skip-cooldown.test.ts", "redispatch_cooldown_seconds"),
    ...all(sql("agent_breaker_state"), "agent-breaker-skip-cooldown.test.ts", "breaker_enabled breaker_window_seconds breaker_min_leases breaker_pause_seconds"),
    ...all(sql("contribution_overvoted_flag_votes"), "overvoted-votes.test.ts", "overvoted_flag_multiplier"),
    ...all(sql("contribution_overvoted_stop_votes"), "overvoted-votes.test.ts", "overvoted_stop_multiplier"),
    ...all(sql("seed_auto_task_queue"), "rekey-keeps-queue-position.test.ts", "rekey_keep_position"),
    ...all(sql("dispatch_chronic_stall"), "rekey-keeps-queue-position.test.ts", "stall_window_days stall_min_closed stall_max_contributions"),
    ...all(sql("strong_lane_sweep"), "identity-auto-resolve.test.ts", "identity_pick_timeout_days"),
    ...all(sql("seed_auto_task_queue"), "work-card-demand.test.ts", "demand_enabled"),
    ...all(sql("work_card_demand_seconds"), EFFECTS, "demand_unit_seconds demand_cap_seconds demand_signal_days demand_halving_max demand_view_unit"),
    ...all(edge("_shared/policy-bundle.ts"), EFFECTS, "bundle_enabled bundle_max_items bundle_min_items"),
  },
  election_task: {
    ...all(sql("contribution_auto_tasks_term_policies"), "term-pledge-backfill-2022.test.ts", "enabled positions elected_only bulletin_roc_year bulletin_hint scope_note alias_election_ids"),
    ...all(sql("task_band_seconds"), EFFECTS, "priority_days"),
  },
  traffic_watch: all(sql("contribution_auto_tasks_arms_tail"), "traffic-watch-arms.test.ts", "enabled"),
  lineage: {
    ...all(sql("contribution_auto_tasks_lineage_status"), "lineage-status.test.ts", "enabled dispatch_start_on open_cap_per_arm status_stale_days_active status_stale_days_idle gap_not_found_days"),
    ...all(sql("contribution_auto_tasks_lineage_events"), "lineage-arms-start-date.test.ts", "event_recheck_days"),
    ...all(sql("lineage_auto_event_from_progress"), "lineage-auto-events-handover.test.ts", "lineage_auto_events_enabled"),
    ...all(sql("office_handover"), "lineage-auto-events-handover.test.ts", "handover_display_enabled handover_next_election_id"),
  },
  news: {
    ...all(edge("system-one/index.ts"), "總開關在 system-one 入口直接判斷，沒有可單獨呼叫的函式", "enabled"),
    ...all(edge("system-one/index.ts"), EFFECTS, "screen_every_hours daily_task_cap"),
  },
  progress_year: {
    ...all(sql("dispatch_gap_full_progress_year"), "progress-year-arm.test.ts", "enabled daily_cap election_id progress_years allowed_election_types"),
    ...all(sql("progress_year_docs"), "progress-year-arm.test.ts", "organs"),
    ...all(sql("progress_year_candidate_pages"), "progress-year-arm.test.ts", "min_score max_pages excerpt_chars"),
  },
  strong_lane: {
    ...all(sql("strong_lane_sweep"), "strong-lane.test.ts", "enabled stale_dispute_days"),
    ...all(sql("strong_adjudications_auto_enqueue"), "strong-auto-enqueue.test.ts", "auto_enqueue_enabled auto_enqueue_limit"),
  },
  roster_scope: {
    ...all(sql("contribution_auto_tasks_roster_villages"), "roster-check-gap.test.ts", "enabled recheck_days"),
    ...all(sql("roster_scope_covers"), EFFECTS, "regions"),
  },
};

Deno.test("7. 設定白名單：每一欄都登記了活著的讀者（讀者本體提到該表與該欄），登記表與白名單一一對應", async () => {
  const defs = await loadSqlDefs();
  const spec = settingSpec();
  assertEquals(Object.keys(SETTING_READERS).sort(), spec.map((g) => g.group).sort());
  const bad: string[] = [];
  for (const g of spec) {
    assertEquals(Object.keys(SETTING_READERS[g.group]).sort(), g.fields.map((f) => f.name).sort(), g.group);
    for (const f of g.fields) {
      const [reader] = SETTING_READERS[g.group][f.name];
      const problem = readerProblem(defs, f.name, reader);
      if (problem) bad.push(`${g.group}.${f.name}：${problem}`);
      else if ("sql" in reader && !defs.bodies.get(reader.sql)!.includes(g.table)) bad.push(`${g.group}.${f.name}：${reader.sql} 沒有讀 ${g.table}`);
    }
  }
  assertEquals(bad, []);
});

Deno.test("8. 設定白名單：「改值→結果改變」的測試檔存在而且提到該欄（只有 news.enabled 沒有）", async () => {
  const unproven: string[] = [];
  for (const [group, cols] of Object.entries(SETTING_READERS)) {
    for (const [col, [, proof]] of Object.entries(cols)) {
      if (!proof.endsWith(".test.ts")) {
        unproven.push(`${group}.${col}`);
        continue;
      }
      const src = await Deno.readTextFile(new URL(proof, import.meta.url));
      const camel = col.replace(/_([a-z])/g, (_, c) => c.toUpperCase());
      assert(src.includes(col) || src.includes(camel), `${proof} 沒有提到 ${group}.${col}`);
    }
  }
  assertEquals(unproven, ["news.enabled"]);
});
