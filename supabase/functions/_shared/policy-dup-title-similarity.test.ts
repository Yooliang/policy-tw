/**
 * duplicate_policy 臂收緊（20261130010000）：同人同屆同分類、標題正規化後 trigram >= 0.8 才開題。
 *
 * 起因：11-29 一天 4,269 件 duplicate_policy 回 no_change、91% 第一次查就「不重複」。
 * 舊條件只看「這個人有 2 筆以上政見、清單指紋沒查過」，條數夠多就開題。
 *
 * 這裡用 PGlite 載入真的 migration 本體（舊版與新版各取一次），同一批樣本對跑：
 *  - 誤判樣本：同一人 5 條標題完全不同的政見——舊版開題（重現問題）、新版不開
 *  - 真重複樣本：標題只差地名、數字、標點——新版仍開題
 *  - 還原驗證：把新版的門檻改成 0 或把正規化拿掉，守門測試要變紅
 */
import { assert, assertEquals } from "jsr:@std/assert@1";
import { PGlite } from "npm:@electric-sql/pglite@0.2.17";
import { pg_trgm } from "npm:@electric-sql/pglite@0.2.17/contrib/pg_trgm";
import { fnText, mutate, readMig } from "./arms-pglite.ts";

const OLD_MIG = "20260921000004_duplicate_policy.sql";
const NEW_MIG = "20261130010000_policy_dup_title_similarity.sql";

const SCHEMA = `
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE TABLE politicians (id UUID PRIMARY KEY, name TEXT, region TEXT, merged_into UUID);
CREATE TABLE policies (id UUID PRIMARY KEY, politician_id UUID, title TEXT, description TEXT, category TEXT, election_id INTEGER, removed_at TIMESTAMPTZ);
CREATE TABLE policy_dupe_reviews (politician_id UUID PRIMARY KEY, fingerprint TEXT NOT NULL, reviewed_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE TABLE regions (id SERIAL PRIMARY KEY, region TEXT, sub_region TEXT, village TEXT);
INSERT INTO regions (region, sub_region) VALUES
  ('新北市', NULL), ('新北市', '板橋區'), ('新北市', '新莊區'), ('台北市', NULL), ('台北市', '信義區'), ('臺南市', NULL), ('桃園市', '中壢區');
`;

async function loadFns(withNew: boolean, tweak?: (newSql: string) => string): Promise<PGlite> {
  const db = new PGlite({ extensions: { pg_trgm } });
  await db.exec(SCHEMA);
  const oldSql = await readMig(OLD_MIG);
  await db.exec(fnText(oldSql, "policy_list_fingerprint"));
  if (withNew) {
    const newSql = await readMig(NEW_MIG);
    const norm = fnText(newSql, "policy_title_norm");
    const arm = fnText(newSql, "contribution_auto_tasks_policy_dup");
    await db.exec(norm);
    await db.exec(tweak ? tweak(arm) : arm);
  } else {
    await db.exec(fnText(oldSql, "contribution_auto_tasks_policy_dup"));
  }
  return db;
}

let seq = 0;
const uid = () => `00000000-0000-4000-8000-${String(++seq).padStart(12, "0")}`;

type P = { title: string; category?: string; election?: number | null; removed?: boolean };

async function seed(db: PGlite, name: string, policies: P[]): Promise<string> {
  const pid = uid();
  await db.query("INSERT INTO politicians (id, name, region) VALUES ($1, $2, '新北市')", [pid, name]);
  for (const p of policies) {
    await db.query(
      "INSERT INTO policies (id, politician_id, title, description, category, election_id, removed_at) VALUES ($1, $2, $3, '', $4, $5, $6)",
      [uid(), pid, p.title, p.category ?? "社會福利", p.election === undefined ? 2026 : p.election, p.removed ? new Date().toISOString() : null],
    );
  }
  return pid;
}

async function opened(db: PGlite): Promise<string[]> {
  const r = await db.query<{ target: { politician_id: string } }>("SELECT target FROM contribution_auto_tasks_policy_dup()");
  return r.rows.map((x) => x.target.politician_id);
}

// 同一人 5 條標題完全不同的政見，同屆同分類——舊條件只看條數就開題
const DIFFERENT_FIVE: P[] = [
  { title: "興建淡海新市鎮醫院" },
  { title: "協助恩主公醫院擴建" },
  { title: "擴大長照據點與日間照顧" },
  { title: "托育補助與公共托嬰中心" },
  { title: "銀髮族免費健康檢查" },
];

Deno.test("重現：同一人 5 條標題完全不同的政見，舊條件會開 duplicate_policy", async () => {
  const db = await loadFns(false);
  const pid = await seed(db, "誤判甲", DIFFERENT_FIVE);
  assertEquals(await opened(db), [pid], "前提：舊版只看條數，這個人會被開題（這就是 91% 查無的來源）");
});

Deno.test("守門：同一份誤判樣本，新條件不開題", async () => {
  const db = await loadFns(true);
  await seed(db, "誤判甲", DIFFERENT_FIVE);
  assertEquals(await opened(db), []);
});

Deno.test("真重複：標題只差地名、數字、標點，新條件仍開題", async () => {
  const db = await loadFns(true);
  const byPlace = await seed(db, "地名差", [
    { title: "新北市板橋區增設公共托嬰中心" },
    { title: "新北市新莊區增設公共托嬰中心" },
    { title: "擴大長照據點" },
  ]);
  const byNumber = await seed(db, "數字差", [
    { title: "興建社會住宅3萬戶" },
    { title: "興建社會住宅5萬戶" },
  ]);
  const byPunct = await seed(db, "標點差", [
    { title: "推動綠能，設置太陽光電" },
    { title: "推動綠能 設置太陽光電！" },
  ]);
  const byTai = await seed(db, "臺台差", [
    { title: "臺南市推動智慧交通" },
    { title: "台北市推動智慧交通" },
  ]);
  const got = new Set(await opened(db));
  for (const [label, pid] of [["地名", byPlace], ["數字", byNumber], ["標點", byPunct], ["臺/台與縣市", byTai]] as const) {
    assert(got.has(pid), `標題只差${label}的重複沒開題`);
  }
  assertEquals(got.size, 4);
});

Deno.test("同人但不同屆或不同分類的相似標題不開題；NULL 屆與 NULL 屆算同一組", async () => {
  const db = await loadFns(true);
  await seed(db, "不同屆", [{ title: "興建社會住宅", election: 2022 }, { title: "興建社會住宅", election: 2026 }]);
  await seed(db, "不同類", [{ title: "興建社會住宅", category: "住宅" }, { title: "興建社會住宅", category: "交通" }]);
  const nullBoth = await seed(db, "雙 NULL 屆", [{ title: "興建社會住宅", election: null }, { title: "興建社會住宅", election: null }]);
  assertEquals(await opened(db), [nullBoth]);
});

Deno.test("已移除的政見不算；地名與數字吃光後太短的不比", async () => {
  const db = await loadFns(true);
  await seed(db, "已移除", [{ title: "興建社會住宅" }, { title: "興建社會住宅", removed: true }, { title: "擴大長照據點" }]);
  await seed(db, "吃光", [{ title: "新北市板橋區3號" }, { title: "新北市新莊區5號" }]);
  assertEquals(await opened(db), []);
});

Deno.test("已逐組比對過（清單指紋相同）不再開題；清單一變又出現", async () => {
  const db = await loadFns(true);
  const pid = await seed(db, "已查", [{ title: "興建社會住宅3萬戶" }, { title: "興建社會住宅5萬戶" }]);
  assertEquals(await opened(db), [pid]);
  const fp = (await db.query<{ f: string }>("SELECT policy_list_fingerprint($1::uuid) AS f", [pid])).rows[0].f;
  await db.query("INSERT INTO policy_dupe_reviews (politician_id, fingerprint) VALUES ($1, $2)", [pid, fp]);
  assertEquals(await opened(db), [], "指紋相同＝查過了，不能再派");
  await db.query("UPDATE policies SET title = '興建社會住宅8萬戶' WHERE politician_id = $1 AND title LIKE '%5萬戶'", [pid]);
  assertEquals(await opened(db), [pid], "清單變了指紋就變，重新出現");
});

Deno.test("輸出欄位與舊版一致：task_id 帶指紋、target 欄位不變", async () => {
  const dbNew = await loadFns(true);
  const dbOld = await loadFns(false);
  for (const db of [dbNew, dbOld]) {
    seq = 1000; // 兩邊用同樣的 uuid
    await seed(db, "對照", [{ title: "興建社會住宅3萬戶" }, { title: "興建社會住宅5萬戶" }]);
  }
  const a = (await dbNew.query("SELECT * FROM contribution_auto_tasks_policy_dup()")).rows;
  const b = (await dbOld.query("SELECT * FROM contribution_auto_tasks_policy_dup()")).rows;
  assertEquals(a, b, "只改開題條件，輸出（task_id、target、說明、reward、region）逐欄相同");
});

Deno.test("還原驗證：門檻改 0、或拿掉標題正規化，守門樣本要變紅", async () => {
  // 門檻 0：誤判樣本開題
  const loose = await loadFns(true, (arm) => mutate(arm, "similarity(a.t, b.t) >= 0.8", "similarity(a.t, b.t) >= 0.0"));
  await seed(loose, "誤判甲", DIFFERENT_FIVE);
  assertEquals((await opened(loose)).length, 1, "門檻放寬後誤判樣本會開題，所以上面的守門測試真的在守門檻");

  // 拿掉正規化（直接比原標題）：只差地名與數字的真重複開不了題
  const raw = await loadFns(true, (arm) => mutate(arm, "policy_title_norm(pl.title, (SELECT re FROM place))", "pl.title"));
  await seed(raw, "數字差", [{ title: "興建社會住宅3萬戶" }, { title: "興建社會住宅5萬戶" }, { title: "新北市板橋區增設公共托嬰中心" }, { title: "新北市新莊區增設公共托嬰中心" }]);
  assertEquals((await opened(raw)).length, 0, "沒有正規化時，原標題的相似度都不到 0.8、數字與地名一差就漏");
  // 對照：有正規化的版本，同一批樣本一定開題
  const withNorm = await loadFns(true);
  await seed(withNorm, "數字差", [{ title: "興建社會住宅3萬戶" }, { title: "興建社會住宅5萬戶" }]);
  assertEquals((await opened(withNorm)).length, 1);
});

Deno.test("migration 檔：沿用既有 extension、不引入新的，task_id 與落庫端正則不動", async () => {
  const sql = await readMig(NEW_MIG);
  const exts = [...sql.matchAll(/CREATE EXTENSION IF NOT EXISTS (\w+)/g)].map((m) => m[1]);
  assertEquals(exts, ["pg_trgm"], "只准用 20260912000004 已經啟用的 pg_trgm");
  assert(/'auto:duplicate_policy:' \|\| o\.id \|\| ':' \|\| o\.fp/.test(sql), "task_id 要照舊帶清單指紋");
  assert(!/CREATE TRIGGER|cron\.schedule|net\.http/i.test(sql), "只改臂的篩選，不新增排程、觸發器或對外呼叫");
});
