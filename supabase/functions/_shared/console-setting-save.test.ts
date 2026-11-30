/**
 * 主控台設定白名單寫入（開關落地批 1，migration 20261201110000_console_setting_save.sql）。
 *   1. 白名單每一欄都存在、型別相符；2. 每一欄存得進去、只動那一欄、有履歷與理由；
 *   3. 非白名單、超出上下限、型別錯、鍵錯一律拒收且不留痕；4. 權限只給 service_role；
 *   5. priority_days 變動讓優先秒數快取失效；6. 上線不改任何值。
 */
import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1";
import type { PGlite } from "npm:@electric-sql/pglite@0.2.17";
import { handleConsoleAdmin } from "./console-admin-handler.ts";
import { SAMPLE_KEYS, saveSetting, SETTING_MIG, settingsDb, settingSpec, type SpecField, type SpecGroup } from "./console-settings-pglite.ts";

const SPEC = settingSpec();

const PG_TYPES: Record<SpecField["type"], string[]> = {
  bool: ["bool"],
  int: ["int2", "int4", "int8"],
  number: ["numeric", "float8", "float4"],
  date: ["date"],
  text: ["text"],
  text_list: ["_text"],
  int_list: ["_int4", "_int2", "_int8"],
};

async function rowOf(db: PGlite, g: SpecGroup): Promise<Record<string, unknown>> {
  const key = g.fixed ?? SAMPLE_KEYS[g.group];
  const r = await db.query<{ v: Record<string, unknown> }>(`SELECT to_jsonb(t) AS v FROM ${g.table} t WHERE to_jsonb(t) @> $1::jsonb`, [JSON.stringify(key)]);
  return r.rows[0].v;
}

/** 跟現值不同、合上下限與資料表 CHECK 的新值 */
function otherValue(f: SpecField, cur: unknown): unknown {
  switch (f.type) {
    case "bool":
      return !cur;
    case "int": {
      if (cur === null) return f.min! + 4;
      const c = cur as number;
      const down = f.name === "bundle_max_items" || f.name === "overvoted_flag_multiplier";
      return !down && c + 1 <= f.max! ? c + 1 : c - 1;
    }
    case "number":
      return Math.round(((cur as number) + 0.1) * 100) / 100;
    case "date":
      return "2027-01-02";
    case "text":
      return `${cur ?? ""}改`;
    case "text_list": {
      const next = f.options ? [f.options[0]] : ["測試值"];
      return JSON.stringify(next) === JSON.stringify(cur) ? [f.options![1]] : next;
    }
    case "int_list": {
      const next = [f.min!];
      return JSON.stringify(next) === JSON.stringify(cur) ? [f.min!, f.min! + 1] : next;
    }
  }
}

Deno.test("1. 白名單每一欄與鍵都在資料表裡、型別相符；表與欄不重複", async () => {
  const db = await settingsDb();
  assertEquals(new Set(SPEC.map((g) => g.group)).size, SPEC.length);
  assertEquals(new Set(SPEC.map((g) => g.table)).size, SPEC.length);
  for (const g of SPEC) {
    const cols = new Map(
      (await db.query<{ column_name: string; udt_name: string }>("SELECT column_name, udt_name FROM information_schema.columns WHERE table_name = $1", [g.table]))
        .rows.map((r) => [r.column_name, r.udt_name]),
    );
    for (const k of g.keys) assert(cols.has(k), `${g.table}.${k} 不存在`);
    for (const f of g.fields) {
      assert(PG_TYPES[f.type].includes(cols.get(f.name) ?? ""), `${g.table}.${f.name} 型別 ${cols.get(f.name)} 對不上 ${f.type}`);
      assert(!g.keys.includes(f.name) && f.name !== "id", `${g.table}.${f.name} 是鍵，不能當可改欄`);
    }
  }
  await db.close();
});

Deno.test("2. 每一欄存得進去：只動那一欄、履歷記改前改後與理由", async () => {
  const db = await settingsDb();
  let n = 0;
  for (const g of SPEC) {
    for (const f of g.fields) {
      const before = await rowOf(db, g);
      const next = otherValue(f, before[f.name]);
      await db.exec("DELETE FROM edit_history");
      const out = await saveSetting(db, g.group, { [f.name]: next });
      assertEquals(out.changed, [f.name], `${g.group}.${f.name}`);
      assertEquals(out.row[f.name], next, `${g.group}.${f.name}`);
      const after = await rowOf(db, g);
      const diff = Object.keys(after).filter((k) => k !== "updated_at" && JSON.stringify(after[k]) !== JSON.stringify(before[k]));
      assertEquals(diff, [f.name], `${g.group}.${f.name} 只能動這一欄`);
      const h = (await db.query<{ field: string; table_name: string; old_value: unknown; new_value: unknown; agent_name: string }>("SELECT * FROM edit_history ORDER BY id")).rows;
      assertEquals(h.map((x) => x.field), [f.name, "reason"]);
      assertEquals([h[0].table_name, h[0].old_value, h[0].new_value, h[0].agent_name], [g.table, before[f.name], next, "console:me@example.com"]);
      assertEquals(h[1].new_value, "測試理由");
      n++;
    }
  }
  assertEquals(n, SPEC.reduce((s, g) => s + g.fields.length, 0));
  await db.close();
});

Deno.test("3. 拒收：理由、組名、非白名單欄、上下限、型別、鍵、沒改變；拒收後資料與履歷不變", async () => {
  const db = await settingsDb();
  const snapshot = async () => JSON.stringify([...await Promise.all(SPEC.map((g) => rowOf(db, g))), (await db.query("SELECT * FROM edit_history")).rows]);
  const start = await snapshot();
  const bad = (group: string, values: unknown, msg: string, key?: unknown, reason?: string) =>
    assertRejects(() => saveSetting(db, group, values, key === undefined ? SAMPLE_KEYS[group] ?? null : key, reason), Error, msg, `${group} ${JSON.stringify(values)}`);

  await bad("news", { enabled: false }, "reason 必填", null, "  ");
  await bad("nope", { enabled: false }, "不認得的設定");
  await bad("news", {}, "values 要是一個物件");
  for (const [group, col] of [["queue", "note"], ["queue", "election_type_priority_days"], ["queue", "no_change_verify_defer_seconds"], ["queue", "id"],
    ["progress_cooldown", "not_found_first_days"], ["lineage", "expand_term_df_cap"], ["roster_scope", "list_announced_on"], ["news", "last_screen_at"]]) {
    await bad(group, { [col]: 1 }, "不能從主控台改");
  }
  for (const g of SPEC) {
    for (const f of g.fields) {
      const wrong = f.type === "bool" ? "yes" : f.type === "int" || f.type === "number" ? "3" : f.type.endsWith("list") ? "a" : 5;
      await bad(g.group, { [f.name]: wrong }, f.name);
      if (!f.nullable) await bad(g.group, { [f.name]: null }, "不能留空");
      if (f.type === "int" || f.type === "number") {
        await bad(g.group, { [f.name]: f.min! - 1 }, "之間");
        await bad(g.group, { [f.name]: f.max! + 1 }, "之間");
        if (f.type === "int") await bad(g.group, { [f.name]: f.min! + 0.5 }, "整數");
      }
      if (f.type === "int_list") await bad(g.group, { [f.name]: [f.max! + 1] }, "整數");
      if (f.type === "text_list" && f.options) await bad(g.group, { [f.name]: ["不存在的值"] }, "不收");
    }
  }
  await bad("check_ladder", { days: [] }, "至少");
  await bad("check_ladder", { days: [1] }, "key 要剛好是", null);
  await bad("check_ladder", { days: [1] }, "找不到要改的那一列", { outcome: "unreachable" });
  await bad("news", { enabled: false }, "key 要剛好是", { id: 1 });
  await bad("roster_scope", { enabled: false }, "key 要剛好是", { election_id: 2026 });
  await bad("queue", { bundle_max_items: 2, bundle_min_items: 5 }, "一包最少幾條");
  await bad("queue", { overvoted_flag_multiplier: 10 }, "overvoted"); // 資料表 CHECK：停派倍數不能小於標示倍數
  await bad("news", { enabled: true }, "沒有任何值改變");
  // 一個合法＋一個不合法：整筆不寫
  await bad("news", { enabled: false, daily_task_cap: 9999 }, "之間");
  assertEquals(await snapshot(), start);
  await db.close();
});

Deno.test("4. 權限：只有 service_role 能叫讀、寫與白名單函式", async () => {
  const db = await settingsDb("GRANT ALL ON ALL TABLES IN SCHEMA public TO service_role;");
  for (const role of ["anon", "authenticated"]) {
    for (const sql of ["SELECT console_admin_settings()", "SELECT console_setting_spec()", "SELECT console_admin_setting_save('news', NULL, '{\"enabled\":false}', 'x')"]) {
      await db.exec(`SET ROLE ${role}`);
      await assertRejects(() => db.query(sql), Error, "permission denied");
      await db.exec("RESET ROLE");
    }
  }
  await db.exec("SET ROLE service_role");
  await saveSetting(db, "news", { enabled: false });
  const v = (await db.query<{ v: { groups: Array<SpecGroup & { rows: Record<string, unknown>[] }> } }>("SELECT console_admin_settings() AS v")).rows[0].v;
  await db.exec("RESET ROLE");
  assertEquals(v.groups.map((g) => g.group), SPEC.map((g) => g.group));
  for (const g of v.groups) {
    assert(g.rows.length >= 1, g.group);
    const allowed = new Set([...g.keys, ...g.fields.map((f) => f.name)]);
    for (const row of g.rows) assertEquals(new Set(Object.keys(row)), allowed, `${g.group} 只回鍵與白名單欄`);
  }
  await db.close();
});

Deno.test("5. 優先加天數一變就讓優先秒數快取失效；改別欄不失效", async () => {
  const db = await settingsDb();
  const epoch = async () => Number((await db.query<{ epoch: string }>("SELECT epoch FROM task_priority_cache_state WHERE id = 1")).rows[0].epoch);
  const e0 = await epoch();
  await saveSetting(db, "election_task", { enabled: true, scope_note: "x" });
  assertEquals(await epoch(), e0);
  await saveSetting(db, "election_task", { priority_days: 500 });
  assertEquals(await epoch(), e0 + 1);
  await db.exec("UPDATE election_task_config SET priority_days = priority_days WHERE election_id = 2022");
  assertEquals(await epoch(), e0 + 1);
  await db.exec("INSERT INTO election_task_config (election_id, bulletin_roc_year) VALUES (2030, 119)");
  assertEquals(await epoch(), e0 + 2);
  await db.close();
});

Deno.test("6. 上線不改任何設定值：migration 沒有對設定表的寫入敘述", async () => {
  const outside = SETTING_MIG.replace(/\$(spec|)\$[\s\S]*?\$\1\$/g, "").replace(/--[^\n]*/g, "");
  assertEquals(outside.match(/\b(UPDATE\s+\w+\s+SET|INSERT\s+INTO|DELETE\s+FROM|ALTER\s+TABLE|DROP\s+(TABLE|COLUMN))\b/gi), null);
  assert(!/CREATE OR REPLACE FUNCTION (contribution_auto_tasks|seed_auto_task_queue|dispatch_gap)/.test(SETTING_MIG), "不得改派工總表／seed／臂函式");
});

Deno.test("7. console-admin：settings_list 不用理由、setting_save 原樣轉給 RPC；jp 與缺欄位擋下", async () => {
  const calls: Array<[string, Record<string, unknown>]> = [];
  const deps = {
    projectId: "p",
    ownerEmail: "owner@example.com",
    verifyToken: async () => ({ ok: true as const, claims: { sub: "u", aud: "p", iss: "i", exp: 9e9, iat: 0, email: "owner@example.com", email_verified: true } }),
    rpc: async (fn: string, args: Record<string, unknown>) => {
      calls.push([fn, args]);
      return { data: { ok: 1 }, error: null };
    },
    rpcJp: async () => ({ data: null, error: null }),
  };
  const call = async (body: unknown) => {
    const req = new Request("http://x", { method: "POST", headers: { authorization: "Bearer t" }, body: JSON.stringify(body) });
    return (await handleConsoleAdmin(req, deps)).status;
  };
  assertEquals(await call({ action: "settings_list" }), 200);
  assertEquals(await call({ action: "setting_save", group: "news", values: { enabled: false }, reason: "停一天" }), 200);
  assertEquals(calls, [
    ["console_admin_settings", {}],
    ["console_admin_setting_save", { p_group: "news", p_key: null, p_values: { enabled: false }, p_reason: "停一天", p_set_by: "owner@example.com" }],
  ]);
  for (const bad of [
    { action: "setting_save", group: "news", values: { enabled: false } },
    { action: "setting_save", values: { enabled: false }, reason: "x" },
    { action: "setting_save", group: "news", reason: "x" },
    { action: "setting_save", group: "news", values: [1], reason: "x" },
    { action: "setting_save", group: "news", key: "1", values: { enabled: false }, reason: "x" },
    { action: "settings_list", site: "jp" },
  ]) assertEquals(await call(bad), 400, JSON.stringify(bad));
  assertEquals(calls.length, 2);
});
