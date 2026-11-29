/**
 * term_policy_missing 臂縮小對象集合（migration 20261130020000，修 #1100 之後 seed 90 秒的事故）。
 *
 *   A. 文字層：前一版是 20261130010000、三處「2022 補抄」標記還在、i 那一段不再連公報視圖、函式帶 enable_nestloop = off
 *   B. 行為：母體樣本（含 2022 補抄全部情境）新舊兩版輸出逐列相同，且等於預期的開題名單
 *   C. 量級樣本：約 1/10 正式量（公報視圖估成 2 列，重現事故的規劃誤差）新舊輸出逐列相同
 *   D. 還原驗證：把公報欄位連回 i（舊寫法）或拿掉 elected_only 判斷，B 的樣本會紅
 *   正式量的耗時對照用 term-policies-arm-perf-bench.ts 量（不進 CI）。
 */
import { assert, assertEquals } from "jsr:@std/assert@1";
import { PGlite } from "npm:@electric-sql/pglite@0.2.17";
import { fnText, migrationNames, readMig } from "./arms-pglite.ts";
import { buildBulkDb, diffArms, FN, legacyArmSql, newArmSql, NEW_MIG, PREV_MIG } from "./term-policies-arm-perf-fixture.ts";

const MIG = await readMig(NEW_MIG);
const ARM = fnText(MIG, FN);
const code = MIG.split("\n").filter((l) => !l.trim().startsWith("--")).join("\n");

// ============================================================
// A. 文字層
// ============================================================
Deno.test("A1 前一版臂定義是 20261130010000，本支時間戳大於它，且是目前最後一支重貼這支函式的 migration", async () => {
  const defining: string[] = [];
  for (const n of await migrationNames()) if ((await readMig(n)).includes(`CREATE OR REPLACE FUNCTION ${FN}(`)) defining.push(n);
  assertEquals(defining[defining.indexOf(NEW_MIG) - 1], PREV_MIG, "前一版變了：要以最新的為底重做");
  assert(NEW_MIG > PREV_MIG);
});

Deno.test("A2 檔頭：開頭 lock_timeout、寫明慢因與回滾、不新增排程／觸發器／索引", () => {
  assert(code.includes("SET LOCAL lock_timeout = '10s';"));
  assert(MIG.includes("回滾：") && MIG.includes("20261130010000"));
  assert(MIG.includes("每日呼叫量變化：0"));
  assert(!/cron\.schedule|CREATE TRIGGER|CREATE (UNIQUE )?INDEX|net\.http_/i.test(code), "不新增排程、觸發器、索引或對外呼叫");
});

Deno.test("A3 三處 2022 補抄語意與標記還在，簽名不變", () => {
  assertEquals(ARM.split(">>> 2022 補抄").length - 1, 3);
  assert(ARM.includes("NOT cfg.elected_only"));
  assert(ARM.includes("alias_election_ids"));
  assert(ARM.includes("RETURNS TABLE(task_id text, task_type text, target jsonb, what_we_need text, hint_sources text[], reward integer, region text)"));
});

Deno.test("A4 公報視圖只在 pb 一處讀取，i 那一段不再連 pb；pb 明寫 MATERIALIZED", () => {
  assertEquals(ARM.split("FROM politician_bulletins").length - 1, 1);
  assert(ARM.includes("pb AS MATERIALIZED"));
  const iStart = ARM.indexOf("  i AS (");
  const iEnd = ARM.indexOf("  village AS (");
  assert(iStart > 0 && iEnd > iStart);
  const iBody = ARM.slice(iStart, iEnd);
  assert(!/\bpb\b/.test(iBody), "i 那一段不能再引用 pb（對 CTE 的連接沒有索引，規劃成巢狀迴圈就是事故）");
});

Deno.test("A5 函式層級 SET enable_nestloop = off（CREATE OR REPLACE 會洗掉設定，之後重貼要帶）", () => {
  assert(/LANGUAGE sql STABLE\s+SET enable_nestloop = off\s+AS \$\$/.test(ARM));
});

// ============================================================
// B. 母體樣本：2022 補抄各情境，新舊輸出相同且等於預期名單
// ============================================================
const U = (n: number) => `00000000-0000-0000-0000-${String(n).padStart(12, "0")}`;
const P = { A: U(1), B: U(2), C: U(3), D: U(4), E: U(5), F: U(6), G: U(7), H: U(8), I: U(9), J: U(10), K: U(11), L: U(12), M: U(13), N: U(14), O: U(15) };
type Person = [keyof typeof P, string, number, string, boolean, boolean, boolean, boolean];
const PEOPLE: Person[] = [
  ["A", "縣市議員", 2022, "elected", true, false, false, false], //  開
  ["B", "縣市議員", 2022, "elected", true, true, false, false], //   不開：已有 2022 政見
  ["C", "縣市議員", 2022, "elected", false, false, false, false], // 不開：沒公報
  ["D", "鄉鎮市長", 2022, "elected", true, false, false, false], //  開
  ["E", "直轄市山地原住民區長", 2022, "elected", true, false, false, false], // 開
  ["F", "縣市議員", 2022, "not_elected", true, false, false, false], // 不開：落選
  ["G", "村里長", 2022, "elected", true, false, false, false], //     不開
  ["H", "鄉鎮市民代表", 2022, "elected", true, false, false, false], // 不開
  ["I", "村里長", 2022, "not_elected", true, false, false, false], // 不開
  ["J", "縣市長", 2022, "elected", true, false, true, false], //     不開：重行選舉已有政見
  ["K", "縣市長", 2022, "elected", true, false, false, false], //    開
  ["L", "縣市議員", 2022, "elected", true, false, false, true], //   不開：被合併
  ["M", "立法委員", 2024, "elected", false, false, false, false], // 開：2024 當選人沒公報也派
  ["N", "縣市議員", 2026, "not_elected", true, false, false, false], // 開：2026 有公報的參選人
  ["O", "直轄市山地原住民區民代表", 2022, "elected", true, false, false, false], // 不開
];
const EXPECTED_OPEN = ["A", "D", "E", "K", "M", "N"];

async function buildSampleDb(armSql: string | null): Promise<PGlite> {
  const db = await buildBulkDb(0.001); // 最小量級＋兩版函式；下面再清空補上母體樣本
  await db.exec("TRUNCATE politicians, politician_elections, pbt, policies, task_dispatches RESTART IDENTITY");
  for (const [k, type, eid, status, bulletin, pol22, pol4, merged] of PEOPLE) {
    const id = P[k];
    await db.exec(`INSERT INTO politicians VALUES ('${id}', '候選人${k}', '無黨籍', '測試縣', ${merged ? `'${P.A}'` : "NULL"})`);
    await db.exec(`INSERT INTO politician_elections (politician_id, election_id, election_type, candidacy_status) VALUES ('${id}', ${eid}, '${type}', '${status}')`);
    if (bulletin) {
      await db.exec(`INSERT INTO pbt VALUES ('${id}', ${eid}, '${type}', '${status}', '測試縣', '甲區', NULL, 3, ${status === "elected"}, ARRAY['https://eebulletin.example/${k}.pdf'], 'x')`);
    }
    if (pol22) await db.exec(`INSERT INTO policies (politician_id, election_id) VALUES ('${id}', 2022)`);
    if (pol4) await db.exec(`INSERT INTO policies (politician_id, election_id) VALUES ('${id}', 4)`);
  }
  if (armSql) await db.exec(armSql);
  return db;
}
const openIds = async (db: PGlite, fn = FN): Promise<string[]> =>
  (await db.query<{ task_id: string }>(`SELECT task_id FROM ${fn}() ORDER BY task_id`)).rows.map((x) => x.task_id);
const taskOf = (k: keyof typeof P) => `auto:term_policy_missing:${P[k]}:${PEOPLE.find((p) => p[0] === k)![2]}`;
const expectedTasks = () => EXPECTED_OPEN.map((k) => taskOf(k as keyof typeof P)).sort();

Deno.test("B1 母體樣本：新版開題名單＝預期，且與舊版逐列相同（含 target、說明文字、提示來源）", async () => {
  const db = await buildSampleDb(null);
  assertEquals(await openIds(db), expectedTasks());
  assertEquals(await openIds(db, `${FN}_legacy`), expectedTasks());
  assertEquals(await diffArms(db), { legacyOnly: 0, newOnly: 0, legacyN: EXPECTED_OPEN.length, newN: EXPECTED_OPEN.length });
  await db.close();
});

Deno.test("B2 題目內容：公報網址、號次、選區單位從 elected 帶過來，與舊版相同", async () => {
  const db = await buildSampleDb(null);
  const r = await db.query<{ target: Record<string, unknown>; what_we_need: string }>(
    `SELECT target, what_we_need FROM ${FN}() WHERE task_id = '${taskOf("A")}'`);
  assertEquals(r.rows[0].target.bulletin_urls, ["https://eebulletin.example/A.pdf"]);
  assertEquals(r.rows[0].target.cand_no, 3);
  assertEquals(r.rows[0].target.bulletin_unit, "測試縣 甲區");
  assert(r.rows[0].what_we_need.includes("號次 3"));
  // 2024 當選人沒有公報：照舊派、沒有公報欄位
  const m = await db.query<{ target: Record<string, unknown> }>(`SELECT target FROM ${FN}() WHERE task_id = '${taskOf("M")}'`);
  assertEquals(m.rows[0].target.bulletin_urls, undefined);
  await db.close();
});

Deno.test("B3 缺口收回與別名屆別：補上政見後兩版同步消失", async () => {
  const db = await buildSampleDb(null);
  await db.exec(`INSERT INTO policies (politician_id, election_id) VALUES ('${P.A}', 2022)`);
  await db.exec(`INSERT INTO policies (politician_id, election_id) VALUES ('${P.K}', 4)`);
  const ids = await openIds(db);
  assert(!ids.includes(taskOf("A")) && !ids.includes(taskOf("K")) && ids.includes(taskOf("D")));
  assertEquals(ids, await openIds(db, `${FN}_legacy`));
  await db.close();
});

Deno.test("B4 設定變動：關掉 2022、elected_only 關掉（回到舊行為）兩版輸出仍逐列相同", async () => {
  const db = await buildSampleDb(null);
  await db.exec("UPDATE election_task_config SET enabled = false WHERE election_id = 2022");
  assertEquals((await diffArms(db)).legacyOnly + (await diffArms(db)).newOnly, 0);
  await db.exec("UPDATE election_task_config SET enabled = true, elected_only = false WHERE election_id = 2022");
  const d = await diffArms(db);
  assertEquals([d.legacyOnly, d.newOnly], [0, 0]);
  assert(d.newN > EXPECTED_OPEN.length, "elected_only 關掉後落選者、村里長、代表也會派");
  await db.close();
});

// ============================================================
// C. 量級樣本（約 1/10 正式量，公報視圖估成 2 列）
// ============================================================
Deno.test("C1 量級樣本：新舊兩版輸出逐列相同（含 2022 當選補抄、2026 公報參選人、村里長限量）", async () => {
  const db = await buildBulkDb(0.1);
  const d = await diffArms(db);
  assertEquals([d.legacyOnly, d.newOnly], [0, 0]);
  assert(d.newN > 200, `樣本要有足夠列數才有意義：${d.newN}`);
  await db.close();
});

// ============================================================
// D. 還原驗證
// ============================================================
Deno.test("D1 還原驗證：拿掉 elected_only 的公報要求，沒公報的人被派出（B1 會紅）", async () => {
  const broken = ARM.replace("AND (NOT cfg.elected_only OR bb.politician_id IS NOT NULL)", "");
  assert(broken !== ARM);
  const db = await buildSampleDb(broken.replace(`CREATE OR REPLACE FUNCTION ${FN}()`, `CREATE OR REPLACE FUNCTION ${FN}()`));
  assert((await openIds(db)).includes(taskOf("C")));
  assert(JSON.stringify(await openIds(db)) !== JSON.stringify(expectedTasks()));
  await db.close();
});

Deno.test("D2 還原驗證：從 elected 少帶公報網址，2022 補抄題目就沒有公報欄位（B2 會紅）", async () => {
  const broken = ARM.replace("bb.urls AS urls, bb.cand_no AS cand_no, bb.elected AS b_elected", "NULL::text[] AS urls, NULL::integer AS cand_no, NULL::boolean AS b_elected");
  assert(broken !== ARM);
  const db = await buildSampleDb(broken);
  const r = await db.query<{ target: Record<string, unknown> }>(`SELECT target FROM ${FN}() WHERE task_id = '${taskOf("A")}'`);
  assertEquals(r.rows[0]?.target.bulletin_urls, undefined, "改壞後 A 的公報欄位消失，B2 才守得住");
  await db.close();
});

Deno.test("D3 舊版函式文字能被改名重建（比對基準本身可用）", async () => {
  assert((await legacyArmSql()).includes(`${FN}_legacy()`));
  assert((await newArmSql()).includes("enable_nestloop"));
});
