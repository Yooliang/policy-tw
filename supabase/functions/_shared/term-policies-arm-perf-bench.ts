/**
 * term_policy_missing 臂新舊版耗時對照（PGlite，不進 CI）。
 *   deno run --allow-read supabase/functions/_shared/term-policies-arm-perf-bench.ts [scale=1] [skipLegacy]
 * scale=1 約等於 2026-11-30 正式庫的列數；公報視圖估成 2 列（重現事故的規劃誤差）。
 */
import { buildBulkDb, diffArms, FN, timeMs } from "./term-policies-arm-perf-fixture.ts";

const scale = Number(Deno.args[0] ?? "1");
const skipLegacy = Deno.args[1] === "skipLegacy";
const db = await buildBulkDb(scale);
const sizes = await db.query<{ t: string; n: number }>(
  `SELECT 'politicians' t, count(*)::int n FROM politicians UNION ALL SELECT 'politician_elections', count(*)::int FROM politician_elections
   UNION ALL SELECT 'policies', count(*)::int FROM policies UNION ALL SELECT 'bulletins', count(*)::int FROM pbt`);
console.info(`scale=${scale}`, JSON.stringify(sizes.rows));
const newMs = await timeMs(db, `SELECT count(*) FROM ${FN}()`);
console.info(`新版 ${newMs} ms`);
if (!skipLegacy) {
  const oldMs = await timeMs(db, `SELECT count(*) FROM ${FN}_legacy()`);
  console.info(`舊版 ${oldMs} ms`);
  console.info("輸出差異", JSON.stringify(await diffArms(db)));
}
// 規劃誤差的最壞情況：正式庫的計畫是 Nested Loop＋CTE Scan（見 migration 檔頭），PGlite 的規劃器在這份樣本上沒有選它，
// 所以另外把雜湊與合併連接關掉，量「規劃器選了巢狀迴圈」時兩版各要多久（新版這裡拿掉函式層級 SET，只看結構）
if (!skipLegacy) {
  const newSql = (await import("./term-policies-arm-perf-fixture.ts")).newArmSql;
  const noSet = (await newSql()).replace(`CREATE OR REPLACE FUNCTION ${FN}()`, `CREATE OR REPLACE FUNCTION ${FN}_noset()`).replace("SET enable_nestloop = off\n", "");
  await db.exec(noSet);
  await db.exec("SET enable_hashjoin = off; SET enable_mergejoin = off;");
  console.info(`巢狀迴圈強制：新版（沒有函式 SET）${await timeMs(db, `SELECT count(*) FROM ${FN}_noset()`)} ms`);
  console.info(`巢狀迴圈強制：舊版 ${await timeMs(db, `SELECT count(*) FROM ${FN}_legacy()`)} ms`);
}
await db.close();
