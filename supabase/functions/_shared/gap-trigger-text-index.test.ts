/**
 * 派工缺口觸發器的「欄位::TEXT = …」比對用得到索引（migration 20261130215800_gap_trigger_text_indexes.sql）守門。
 *
 * 起因：2026-11-30 第三批的 dispatch_gap_on_change_cb() 參選紀錄分支用 pl.politician_id::TEXT 比對 policies，
 * 既有索引都用不到，正式庫唯讀實測單次 43 毫秒（平行循序掃描），每筆參選紀錄的當選／職位／地區變動跑一次；
 * cec-results-auto 一輪 2,000 筆跑了 72 秒。
 * 修法：補運算式索引，函式一字不改（第四、五批也在改同一支函式，這樣不會互相蓋掉）。
 *
 *   A. 文字層：只建索引與 ANALYZE；觸發器函式裡每一個「欄位::TEXT 比對」都有對應索引（之後新增沒索引的會紅）
 *   B. PGlite：拿函式裡的原查詢，建索引前後逐列結果相同、建索引後走索引
 *   C. 回滾檔
 */
import { assert, assertEquals } from "jsr:@std/assert@1";
import { PGlite } from "npm:@electric-sql/pglite@0.2.17";
import { migrationNames, readMig } from "./arms-pglite.ts";

const MIG_NAME = "20261130215800_gap_trigger_text_indexes.sql";
const MIG = await readMig(MIG_NAME);
const ROLLBACK = await Deno.readTextFile(
  new URL("../../../docs/rollback/20261130215800_gap_trigger_text_indexes_rollback.sql", import.meta.url),
);
const strip = (s: string) => s.replace(/\r\n/g, "\n").split("\n").map((l) => l.replace(/--.*$/, "")).join("\n");
const INDEXES = ["idx_policies_politician_id_text", "idx_politician_careers_id_text", "idx_regions_id_text"];

/** 每支 dispatch_gap_on_change* 觸發器函式的最新定義本體（去註解） */
async function latestTriggerBodies(): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const n of [...await migrationNames()].sort()) {
    const sql = (await readMig(n)).replace(/\r\n/g, "\n");
    for (const m of sql.matchAll(/CREATE OR REPLACE FUNCTION (?:public\.)?(dispatch_gap_on_change\w*)\s*\(/g)) {
      const open = sql.indexOf("$$", m.index!);
      out.set(m[1], strip(sql.slice(open + 2, sql.indexOf("$$", open + 2))));
    }
  }
  return out;
}

// ============================================================
// A. 文字層
// ============================================================
Deno.test("A1 只建索引與 ANALYZE，不改函式、觸發器、資料；帶 lock_timeout", () => {
  const code = strip(MIG);
  assert(!/CREATE (OR REPLACE )?(FUNCTION|TRIGGER|VIEW)|DROP |ALTER |INSERT |UPDATE |DELETE /i.test(code));
  assertEquals([...code.matchAll(/CREATE INDEX IF NOT EXISTS (\w+)/g)].map((m) => m[1]), INDEXES);
  assert(/SET LOCAL lock_timeout = '10s';/.test(code));
});

Deno.test("A2 觸發器函式裡每個「欄位::TEXT 比對」都有索引（或只是索引之後的過濾條件）", async () => {
  // 左邊是比對寫法裡的「別名.欄位」；值是理由。新增一種寫法＝先補索引（或改成不轉型比對），再登記在這裡
  const covered: Record<string, string> = {
    "pl.politician_id": "idx_policies_politician_id_text",
    "pl.election_id": "同一組 AND 裡在 politician_id 之後過濾",
    "c.id": "idx_politician_careers_id_text",
    "r.id": "idx_regions_id_text（第五批的脈絡分支）",
  };
  const bodies = await latestTriggerBodies();
  assert(bodies.has("dispatch_gap_on_change_cb") && bodies.has("dispatch_gap_on_change"), "解析不到觸發器函式");
  const found = new Set<string>();
  for (const [fn, body] of bodies) {
    for (const m of body.matchAll(/\b([a-z][a-z0-9_]*\.[a-z_]+)::TEXT\s*(?:=|IN\b)/gi)) {
      assert(m[1] in covered, `${fn} 有沒登記索引的轉型比對：${m[0]}`);
      found.add(m[1]);
    }
  }
  assert(found.has("pl.politician_id") && found.has("c.id"), "掃描器沒抓到已知的兩處，壞了");
});

// ============================================================
// B. PGlite
// ============================================================
const SCHEMA = `
CREATE TABLE policies (id UUID PRIMARY KEY, politician_id UUID, election_id INTEGER, removed_at TIMESTAMPTZ, filler TEXT);
CREATE INDEX policies_visible_idx ON policies (politician_id) WHERE removed_at IS NULL;
CREATE TABLE politician_careers (id BIGINT PRIMARY KEY, politician_id UUID NOT NULL);
CREATE TABLE regions (id SERIAL PRIMARY KEY, region TEXT NOT NULL);
INSERT INTO policies
  SELECT md5('p' || g)::UUID,
         CASE WHEN g % 97 = 0 THEN NULL ELSE md5('who' || (g % 4000))::UUID END,
         CASE WHEN g % 53 = 0 THEN NULL WHEN g % 3 = 0 THEN 2022 ELSE 2026 END,
         CASE WHEN g % 11 = 0 THEN now() END,
         repeat('x', 600)
    FROM generate_series(1, 40000) g;
INSERT INTO politician_careers SELECT g, md5('who' || (g % 4000))::UUID FROM generate_series(1, 8000) g;
INSERT INTO regions (region) SELECT '縣' || (g % 22) FROM generate_series(1, 8000) g;
ANALYZE;
`;

const who = (n: number) => `md5('who${n}')::UUID`;
type Side = { pid: number | null; eid: number | null } | null;
const side = (s: Side) =>
  s === null
    ? "NULL::JSONB"
    : `jsonb_build_object('politician_id', ${s.pid === null ? "NULL" : who(s.pid)}, 'election_id', ${s.eid ?? "NULL"})`;
const PE_CASES: [string, Side, Side][] = [
  ["當選改變（同人同屆）", { pid: 5, eid: 2026 }, { pid: 5, eid: 2026 }],
  ["換人", { pid: 6, eid: 2026 }, { pid: 7, eid: 2026 }],
  ["換屆", { pid: 8, eid: 2026 }, { pid: 8, eid: 2022 }],
  ["新增", { pid: 9, eid: 2026 }, null],
  ["刪除", null, { pid: 10, eid: 2022 }],
  ["人物空白", { pid: null, eid: 2026 }, { pid: null, eid: 2026 }],
  ["屆別空白", { pid: 11, eid: null }, { pid: 11, eid: 2026 }],
  ["沒有政見的人", { pid: 999999, eid: 2026 }, null],
];
const careerSide = (t: string | null) => (t === null ? "NULL::JSONB" : `jsonb_build_object('target_id', '${t}')`);
const CAREER_CASES: [string, string | null, string | null][] = [
  ["同一列", "15", "15"],
  ["換列", "16", "17"],
  ["新增", "18", null],
  ["前導零不算同一個", "019", null],
  ["另一邊是政見的 uuid", "20", "0b0f5b0e-0000-4000-8000-000000000000"],
  ["空字串", "", null],
  ["不存在", "999999999", null],
];

/** 把函式裡那兩個查詢原樣取出（plpgsql 的 v_new／v_old 換成參數） */
async function triggerQueries(): Promise<{ pe: string; career: string }> {
  const body = (await latestTriggerBodies()).get("dispatch_gap_on_change_cb")!;
  const take = (head: string) => {
    const a = body.indexOf(head);
    assert(a >= 0, `函式裡找不到查詢：${head}`);
    return body.slice(a, body.indexOf(" LOOP", a)).replace(/\bv_new\b/g, "$1").replace(/\bv_old\b/g, "$2");
  };
  return {
    pe: take("SELECT DISTINCT pl.id::TEXT FROM policies pl"),
    career: take("SELECT DISTINCT c.politician_id::TEXT FROM politician_careers c"),
  };
}

async function run(db: PGlite, name: string, a: string, b: string): Promise<{ rows: string[]; plan: string; ms: number }> {
  const res = await db.query<Record<string, string>>(`EXECUTE ${name}(${a}, ${b})`);
  const ex = await db.query<{ "QUERY PLAN": string }>(`EXPLAIN (ANALYZE) EXECUTE ${name}(${a}, ${b})`);
  const plan = ex.rows.map((r) => r["QUERY PLAN"]).join("\n");
  return {
    rows: res.rows.map((r) => Object.values(r)[0]).sort(),
    plan,
    ms: Number(/Execution Time: ([\d.]+) ms/.exec(plan)![1]),
  };
}

async function snapshot(db: PGlite) {
  const out: { name: string; rows: string[]; plan: string; ms: number }[] = [];
  for (const [name, n, o] of PE_CASES) out.push({ name: `pe:${name}`, ...await run(db, "q_pe", side(n), side(o)) });
  for (const [name, n, o] of CAREER_CASES) out.push({ name: `career:${name}`, ...await run(db, "q_career", careerSide(n), careerSide(o)) });
  return out;
}

Deno.test("B1 函式裡的原查詢：建索引前後逐列結果相同，建索引後走索引", async () => {
  const db = new PGlite();
  await db.exec(SCHEMA);
  const q = await triggerQueries();
  await db.exec("SET plan_cache_mode = force_generic_plan");
  await db.exec(`PREPARE q_pe(JSONB, JSONB) AS ${q.pe}; PREPARE q_career(JSONB, JSONB) AS ${q.career};`);
  const before = await snapshot(db);
  await db.exec(MIG);
  const after = await snapshot(db);
  assertEquals(after.map((x) => [x.name, x.rows]), before.map((x) => [x.name, x.rows]));
  const nonEmpty = after.filter((x) => x.rows.length > 0).map((x) => x.name);
  assert(nonEmpty.includes("pe:當選改變（同人同屆）") && nonEmpty.includes("career:同一列"), "比對到的全是空集合，測不到東西");
  // 建索引前：轉型後的比對只能逐列過濾（循序掃描，或拿部分索引掃整批未下架的列），過濾掉的列數是幾千到幾萬
  for (const x of before) {
    const removed = Math.max(0, ...[...x.plan.matchAll(/Rows Removed by Filter: (\d+)/g)].map((m) => Number(m[1])));
    assert(removed > 5000, `建索引前應該逐列過濾整表：${x.name}\n${x.plan}`);
  }
  for (const x of after) {
    assert(/idx_policies_politician_id_text|idx_politician_careers_id_text/.test(x.plan), `沒走新索引：${x.name}\n${x.plan}`);
    assert(!/Seq Scan on (policies|politician_careers)/.test(x.plan), `還在循序掃描：${x.name}`);
  }
  const avg = (xs: { name: string; ms: number }[], p: string) => {
    const s = xs.filter((x) => x.name.startsWith(p));
    return (s.reduce((a, x) => a + x.ms, 0) / s.length).toFixed(3);
  };
  console.log(`PGlite 40,000 政見：參選紀錄分支 平均 ${avg(before, "pe:")} → ${avg(after, "pe:")} ms；學經歷分支 ${avg(before, "career:")} → ${avg(after, "career:")} ms`);
});

Deno.test("B2 地區的轉型比對（第五批脈絡分支同形）：結果相同、走索引", async () => {
  const db = new PGlite();
  await db.exec(SCHEMA);
  await db.exec("SET plan_cache_mode = force_generic_plan");
  await db.exec(`PREPARE q_r(JSONB, JSONB) AS SELECT r.id::TEXT FROM regions r
    WHERE r.id::TEXT IN (COALESCE($1 ->> 'region_id', ''), COALESCE($2 ->> 'region_id', ''))`);
  const a = "jsonb_build_object('region_id', 12)";
  const b = "jsonb_build_object('region_id', 13)";
  const before = await run(db, "q_r", a, b);
  await db.exec(MIG);
  const after = await run(db, "q_r", a, b);
  assertEquals(after.rows, ["12", "13"]);
  assertEquals(after.rows, before.rows);
  assert(after.plan.includes("idx_regions_id_text"), after.plan);
});

// ============================================================
// C. 回滾
// ============================================================
Deno.test("C1 migration 可重跑；回滾檔拿掉三個索引", async () => {
  const db = new PGlite();
  await db.exec(SCHEMA);
  await db.exec(MIG);
  await db.exec(MIG);
  const count = async () =>
    (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM pg_indexes WHERE indexname IN ('${INDEXES.join("','")}')`)).rows[0].n;
  assertEquals(await count(), 3);
  await db.exec(ROLLBACK);
  assertEquals(await count(), 0);
});
