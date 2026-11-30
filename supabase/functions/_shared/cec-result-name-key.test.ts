/**
 * 中選會結果比對的姓名鍵（migration 20261130215900，2026-11-30）守門。
 *
 * 起因：2026 開票後站上「張啟楷」對不到中選會「張啓楷」、「李光蘭」對不到「李光蘭 Coko'·Ufad」，兩位停在 filed。
 * PGlite 實跑（先載 20261019100000 的舊比對、再套新 migration，前後各看一次計畫）：
 *   1. 鍵：異體字、羅馬拼音、撇號類、插入號、間隔號對得上；不同的字（杰／傑）與全拉丁字母的名字不混
 *   2. 唯一對上才寫：中選會同單位同鍵兩列不寫；我們兩筆參選紀錄對到同一列不寫
 *   3. 不受影響的列逐欄不變
 *   4. migration 不改資料列；部署後不用 force，下一輪排程就重算寫入
 *   5. 「名單當選、我們沒有」那支臂不再把已經有的人當成缺人
 *   6. 比對走運算式索引；索引在受限 search_path（PostgreSQL 17 的維護作業）下建得起來
 *   7. 之後改鍵函式的 migration 必須 REINDEX
 *   8. 還原驗證：任一處換回舊鍵就紅
 */
import { assert, assertEquals, assertNotEquals } from "jsr:@std/assert@1";
import { PGlite } from "npm:@electric-sql/pglite@0.2.17";
import { fnText, latestFn, migrationNames, mutate, readMig } from "./arms-pglite.ts";
import { cecNameNorm } from "./cec-sync.ts";

const BASE_MIG = "20261019100000_cec_results_auto_apply.sql";
const MIG = "20261130215900_cec_result_name_key.sql";
const INDEX = "cec_candidates_result_key_idx";
const U = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const q = (s: string | null) => s === null ? "NULL" : `'${s.replaceAll("'", "''")}'`;

const SCHEMA = `
CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
CREATE TABLE elections (id integer PRIMARY KEY, election_key text, election_date date, election_reason text);
CREATE TABLE politicians (id uuid PRIMARY KEY, name text NOT NULL, birth_year integer, region text, sub_region text, village text, merged_into uuid, party text);
CREATE TABLE regions (id integer PRIMARY KEY, region text, sub_region text, village text);
CREATE TABLE politician_elections (id integer PRIMARY KEY, politician_id uuid NOT NULL, election_id integer NOT NULL, election_type text, region_id integer,
  candidacy_status text, party_id bigint, party_basis text, cand_no integer, source_note text, UNIQUE (politician_id, election_id));
ALTER TABLE politician_elections ADD CONSTRAINT politician_elections_party_basis_check CHECK (party_basis IN ('contribution', 'person_single'));
CREATE TABLE cec_candidates (id bigserial PRIMARY KEY, election_id integer NOT NULL, election_type text NOT NULL, region text NOT NULL, sub_region text, village text,
  name text NOT NULL, name_norm text NOT NULL, birth_year integer, cand_no integer, elected boolean, cec_theme_id text, cec_cand_id integer, party text, synced_at timestamptz DEFAULT now());
CREATE INDEX cec_candidates_name_idx ON cec_candidates (election_id, name_norm);
CREATE TABLE election_districts (id bigserial PRIMARY KEY, election_id integer NOT NULL, election_type text NOT NULL, region text NOT NULL, sub_region text, village text, seats integer);
CREATE TABLE parties (id bigint PRIMARY KEY, name text);
CREATE TABLE party_aliases (alias_key text PRIMARY KEY, party_id bigint, kind text);
CREATE TABLE edit_history (id bigserial PRIMARY KEY, table_name text NOT NULL, record_id text NOT NULL, field text NOT NULL, old_value jsonb, new_value jsonb,
  contribution_id uuid, agent_name text, applied_at timestamptz NOT NULL DEFAULT now(), reverted_at timestamptz, reverted_by text);
CREATE TABLE contributions (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), contribution_type text, status text, payload jsonb, task_id text, created_at timestamptz DEFAULT now());
CREATE TABLE jev_decisions (id bigserial PRIMARY KEY, subject_type text, subject_id text, question text, choice text, probability numeric, confidence numeric,
  probabilities jsonb, model text, state jsonb, cost_usd numeric, asked_at timestamptz NOT NULL DEFAULT now());
CREATE FUNCTION contribution_apply_consensus(p uuid) RETURNS void LANGUAGE plpgsql AS $$ BEGIN END $$;
CREATE FUNCTION candidacy_protocol_status(s text, b boolean) RETURNS text LANGUAGE sql AS $$ SELECT s $$;
CREATE FUNCTION candidacy_list_published(a integer, b text, c date) RETURNS boolean LANGUAGE sql AS $$ SELECT true $$;
-- 按鍵版臂用的三支（p_keys 傳 NULL 時不會用到，只是建函式要找得到）
CREATE FUNCTION roster_key_scopes(p text[]) RETURNS TABLE (election_id integer, election_type text) LANGUAGE sql AS $$ SELECT NULL::integer, NULL::text WHERE false $$;
CREATE FUNCTION roster_diff_result_pe_ids(p text[]) RETURNS TABLE (id integer) LANGUAGE sql AS $$ SELECT NULL::integer WHERE false $$;
CREATE FUNCTION dispatch_gap_roster_unit_key(a integer, b text, c text) RETURNS text LANGUAGE sql AS $$ SELECT NULL::text $$;
`;

// ── 合成資料：每個單位應選 1 席、開完 ─────────────────────────────
type Unit = { type: string; county: string; sub: string | null; ours: Array<[number, string]>; cec: Array<[string, boolean]> };
const MAYOR = "縣市長", TOWN = "鄉鎮市長", REP = "鄉鎮市民代表";
const UNITS: Unit[] = [
  { type: MAYOR, county: "嘉義市", sub: null, ours: [[1, "張啟楷"], [2, "王美惠"]], cec: [["張啓楷", false], ["王美惠", true]] },
  { type: TOWN, county: "台東縣", sub: "長濱鄉", ours: [[3, "李光蘭"]], cec: [["李光蘭 Coko'·Ufad", true], ["甲一", false]] },
  { type: REP, county: "花蓮縣", sub: "鳳林鎮第01選舉區", ours: [[4, "黃新德"]], cec: [["黃新德Amid．^Apak", true]] },
  { type: REP, county: "台東縣", sub: "太麻里鄉第03選舉區", ours: [[5, "李宗達"]], cec: [["李宗達 druadruatj∙tjautjau", true]] },
  { type: REP, county: "花蓮縣", sub: "新城鄉第03選舉區", ours: [[6, "郭元勳"]], cec: [["郭元勲", false], ["乙一", true]] },
  // 中選會同單位兩列同一把鍵（舊鍵只對到一列、會寫；新鍵兩列、不寫）
  { type: MAYOR, county: "屏東縣", sub: null, ours: [[7, "陳啟明"]], cec: [["陳啟明", true], ["陳啓明", false]] },
  // 我們兩筆參選紀錄對到中選會同一列（舊鍵只有一筆對得到、會寫；新鍵兩筆、都不寫）
  { type: MAYOR, county: "澎湖縣", sub: null, ours: [[8, "林啟文"], [9, "林啓文"]], cec: [["林啟文", true]] },
  { type: MAYOR, county: "宜蘭縣", sub: null, ours: [[10, "丙一"]], cec: [["丙一", true], ["丙二", false]] },
];

function seedSql(): string {
  const out = [`INSERT INTO elections VALUES (2026, '2026-local', '2026-11-28', 'regular');`];
  UNITS.forEach((u, i) => {
    out.push(`INSERT INTO regions VALUES (${i + 1}, ${q(u.county)}, ${q(u.sub)}, NULL);`);
    out.push(`INSERT INTO election_districts (election_id, election_type, region, sub_region, village, seats) VALUES (2026, ${q(u.type)}, ${q(u.county)}, ${q(u.sub)}, NULL, 1);`);
    for (const [id, name] of u.ours) {
      out.push(`INSERT INTO politicians (id, name, region) VALUES ('${U(id)}', ${q(name)}, ${q(u.county)});`);
      out.push(`INSERT INTO politician_elections (id, politician_id, election_id, election_type, region_id, candidacy_status) VALUES (${id}, '${U(id)}', 2026, ${q(u.type)}, ${i + 1}, 'filed');`);
    }
    u.cec.forEach(([name, elected], n) => {
      out.push(`INSERT INTO cec_candidates (election_id, election_type, region, sub_region, village, name, name_norm, elected, cec_theme_id, cec_cand_id)
        VALUES (2026, ${q(u.type)}, ${q(u.county)}, ${q(u.sub)}, NULL, ${q(name)}, ${q(cecNameNorm(name))}, ${elected}, 'theme-${i}', ${n + 1});`);
    });
  });
  return out.join("\n");
}

const rows = async <T = Record<string, unknown>>(db: PGlite, sql: string) => (await db.query<T>(sql)).rows;
const dataSnapshot = async (db: PGlite) =>
  JSON.stringify(await rows(db, `SELECT * FROM politician_elections ORDER BY id`))
  + JSON.stringify(await rows(db, `SELECT * FROM cec_candidates ORDER BY id`))
  + JSON.stringify(await rows(db, `SELECT * FROM politicians ORDER BY id`))
  + JSON.stringify(await rows(db, `SELECT count(*)::int AS n FROM edit_history WHERE table_name = 'politician_elections'`));

/** 舊比對（正式庫套新 migration 之前的樣子），快取已算好 */
async function buildOld(): Promise<PGlite> {
  const db = new PGlite();
  await db.exec(SCHEMA);
  for (const n of ["activity_today", "activity_touch_updated_at", "activity_audit"]) await db.exec(await latestFn(n));
  for (const n of ["politician_name_is_placeholder", "cec_name_norm", "cec_name_key", "party_alias_key", "election_result_cec_matches"]) {
    await db.exec(await latestFn(n, BASE_MIG));
  }
  await db.exec(await latestFn("roster_name_fold", MIG));
  await db.exec(fnText(await readMig("20261006141500_election_results_batch.sql"), "election_results_system_check"));
  await db.exec(fnText(await readMig("20261006100000_withdrawn_filing_qualified_wording.sql"), "contribution_auto_tasks_elected_missing"));
  await db.exec(seedSql());
  await db.exec(await readMig(BASE_MIG));
  await db.exec(`UPDATE cec_results_auto_settings SET enabled = true WHERE id = 1; SET app.activity_today = '2026-11-30'; SELECT cec_results_auto_refresh();`);
  return db;
}

type PlanRow = { politician_election_id: number; write_result: boolean };
const plan = (db: PGlite) => rows<PlanRow>(db, `SELECT * FROM cec_results_auto_plan() ORDER BY politician_election_id`);
const writable = (p: PlanRow[]) => p.filter((r) => r.write_result).map((r) => Number(r.politician_election_id));
const missingNames = async (db: PGlite, fn = "contribution_auto_tasks_elected_missing()") =>
  (await rows<{ n: string }>(db, `SELECT target->>'name' AS n FROM ${fn} ORDER BY 1`)).map((r) => r.n);

const OLD_WRITES = [2, 7, 8, 10];
const NEW_WRITES = [1, 2, 3, 4, 5, 6, 10];

async function keyDb(): Promise<PGlite> {
  const db = new PGlite();
  for (const n of ["cec_name_norm", "roster_name_fold"]) await db.exec(await latestFn(n));
  await db.exec(fnText(await readMig(MIG), "cec_result_name_key"));
  return db;
}

Deno.test("鍵：異體字、羅馬拼音、撇號類、插入號、間隔號都收成同一把；不同的字與全拉丁字母的名字不混", async () => {
  const db = await keyDb();
  const key = async (s: string | null) => (await db.query<{ k: string | null }>(`SELECT cec_result_name_key($1) AS k`, [s])).rows[0].k;
  const same: Array<[string, string]> = [
    ["張啓楷", "張啟楷"],
    ["李光蘭 Coko'·Ufad", "李光蘭"],
    ["李光蘭 Coko’．Ufad", "李光蘭"],
    ["李光蘭Coko’", "李光蘭"],
    ["黃新德Amid．^Apak", "黃新德"],
    ["黃新德 Amid‧ ˆApak", "黃新德"],
    ["黃月娥 Yuma’Baysu’", "黃月娥"],
    ["許凱文 Aziman˙Takisdahuan", "許凱文"],
    ["李宗達 druadruatj∙tjautjau", "李宗達"],
    ["高德生 Yapasuyongʉ", "高德生"],
    ["鄭萬正Ipay-Kaeti", "鄭萬正"],
    ["林錫輝`", "林錫輝"],
    ["步拉路揚∙篤禮福萬", "步拉路揚·篤禮福萬"],
    ["郭元勲", "郭元勳"],
    ["張鳯修", "張鳳修"],
    ["松爲山", "松為山"],
    ["黄臺生", "黃台生"],
  ];
  for (const [a, b] of same) assertEquals(await key(a), await key(b), `${a} ／ ${b}`);
  assertEquals(await key("李光蘭 Coko'·Ufad"), "李光蘭");
  assertEquals(await key("Kolas Yotaka"), "KolasYotaka", "全是拉丁字母的保留");
  assertNotEquals(await key("Kolas Yotaka"), await key("Kolas"));
  assertNotEquals(await key("王杰"), await key("王傑"));
  assertNotEquals(await key("王大明"), await key("王大名"));
  assertEquals(await key(""), null);
  assertEquals(await key(null), null);
  await db.close();
});

Deno.test("寫入名單：套新鍵後多寫異體字與拼音的幾位；同單位同鍵兩人以上不寫；其他列逐欄不變；migration 不改資料", async () => {
  const db = await buildOld();
  const before = await plan(db);
  assertEquals(writable(before), OLD_WRITES, "舊比對");
  const data = await dataSnapshot(db);
  await db.exec(await readMig(MIG));
  assertEquals(await dataSnapshot(db), data, "migration 不改任何資料列");

  // 不 force：規則版號在快取鍵裡，下一輪排程就重算
  assertEquals((await rows<{ r: boolean }>(db, `SELECT cec_results_auto_refresh() AS r`))[0].r, true);
  const after = await plan(db);
  assertEquals(writable(after), NEW_WRITES);
  for (const id of [2, 10]) {
    assertEquals(after.find((r) => Number(r.politician_election_id) === id), before.find((r) => Number(r.politician_election_id) === id), `pe${id} 逐欄不變`);
  }

  const arm = await rows<{ task_id: string; target: Record<string, unknown> }>(db, `SELECT task_id, target FROM contribution_auto_tasks_election_results() ORDER BY 1`);
  const keyed = await rows<{ task_id: string; target: Record<string, unknown> }>(db, `SELECT task_id, target FROM contribution_auto_tasks_election_results_keyed(NULL) ORDER BY 1`);
  assertEquals(keyed, arm, "整表版與按鍵版同一批");
  // 中選會兩列同鍵 → 逐位件，兩列都附上
  const dup = arm.find((a) => a.task_id === "auto:election_result_missing:7")!;
  assertEquals(dup.target.cec_hits, 2);
  assertEquals((dup.target.cec_same_name as unknown[]).length, 2);
  // 我們兩筆對到同一列 → 系統不寫、留在批次給代理
  const batches = arm.filter((a) => a.task_id.startsWith("auto:election_results_missing:"));
  // 批次裡照姓名排序（啓在啟之前），比集合
  assertEquals(batches.map((b) => [...b.target.politician_election_ids as number[]].sort((x, y) => x - y)), [[8, 9]]);
  assertEquals(arm.length, 2, "寫得了的不派");

  const res = (await rows<{ r: Record<string, unknown> }>(db, `SELECT cec_results_auto_apply() AS r`))[0].r;
  assertEquals(res.results_written, NEW_WRITES.length);
  const st = await rows<{ id: number; s: string }>(db, `SELECT id, candidacy_status AS s FROM politician_elections ORDER BY id`);
  assertEquals(st.map((r) => r.s), ["not_elected", "elected", "elected", "elected", "elected", "not_elected", "filed", "filed", "filed", "elected"]);
  await db.close();
});

Deno.test("名單當選、我們沒有：已經有的人（只差拼音）不再當成缺人；整表版與按鍵版一致", async () => {
  const db = await buildOld();
  assert((await missingNames(db)).includes("李光蘭 Coko'·Ufad"), "舊比對把已經有的人當缺人");
  await db.exec(await readMig(MIG));
  const now = await missingNames(db);
  assertEquals(now, [], "合成資料裡每位當選人我們都有紀錄");
  assertEquals(await missingNames(db, "contribution_auto_tasks_elected_missing_keyed(NULL)"), now);
  // 真的沒有的照派
  await db.exec(`INSERT INTO cec_candidates (election_id, election_type, region, name, name_norm, elected, cec_theme_id, cec_cand_id)
    VALUES (2026, '縣市長', '花蓮縣', '丁一 Abus', '丁一', true, 'theme-x', 1)`);
  assertEquals(await missingNames(db), ["丁一 Abus"]);
  await db.close();
});

Deno.test("索引：受限 search_path 下重建得起來（PostgreSQL 17 維護作業），比對走得到", async () => {
  const db = await buildOld();
  await db.exec(await readMig(MIG));
  await db.exec(`SET search_path = pg_catalog; REINDEX INDEX public.${INDEX}; ANALYZE public.cec_candidates; SET search_path = public;`);
  await db.exec(`SET enable_seqscan = off`);
  const explain = (await rows<{ "QUERY PLAN": string }>(db, `EXPLAIN SELECT * FROM election_result_cec_matches(ARRAY[3])`)).map((r) => r["QUERY PLAN"]).join("\n");
  assert(explain.includes(INDEX), explain);
  await db.close();
});

Deno.test("之後改鍵函式的 migration 必須同檔 REINDEX；換過鍵的函式最新定義不得退回舊鍵", async () => {
  for (const n of await migrationNames()) {
    if (n <= MIG) continue;
    const sql = await readMig(n);
    if (/CREATE OR REPLACE FUNCTION (public\.)?(cec_result_name_key|roster_name_fold|cec_name_norm)\s*\(/i.test(sql)) {
      assert(sql.includes(`REINDEX INDEX ${INDEX}`) || sql.includes(`REINDEX INDEX public.${INDEX}`), `${n} 改了鍵函式卻沒有 REINDEX INDEX ${INDEX}`);
    }
  }
  for (const f of ["election_result_cec_matches", "cec_results_auto_compute", "contribution_auto_tasks_election_results",
    "contribution_auto_tasks_election_results_keyed", "contribution_auto_tasks_elected_missing", "contribution_auto_tasks_elected_missing_keyed"]) {
    const body = await latestFn(f);
    assert(body.includes("cec_result_name_key("), `${f} 最新定義沒用 cec_result_name_key`);
    assert(!body.includes("cec_name_key("), `${f} 最新定義退回 cec_name_key`);
  }
});

Deno.test("還原驗證：比對、重複目標判斷任一處換回舊鍵，寫入名單就不一樣", async () => {
  const mutations: Array<[string, string, string]> = [
    ["比對", "cec_result_name_key(cc.name) = x.nn", "cc.name_norm = x.nn"],
    ["重複目標", "m.cec_village, m.result_key)", "m.cec_village, cec_name_key(m.name))"],
  ];
  for (const [label, from, to] of mutations) {
    const db = await buildOld();
    await db.exec(mutate(await readMig(MIG), from, to));
    await db.exec(`SELECT cec_results_auto_refresh()`);
    assertNotEquals(writable(await plan(db)), NEW_WRITES, label);
    await db.close();
  }
});
