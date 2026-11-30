/**
 * 驗票卡點第二組（20261130080000）：issue_too_broad 一張只列一小批、續拆、大檔公報標記、領票期限欄位。
 *
 * 守住：
 *   A. 開出來的每張票，target.policies 筆數 ≤ chunk_size（預設 25；參數可改、夾在 5～200），total 仍是還沒有細項的全部筆數
 *   B. 續拆：沒超過門檻、但最近兩週有交件落庫、剩 10 筆以上才繼續派；超過兩週或剩不到 10 筆不派（會收斂、不空轉）
 *   C. 按鍵版（派工臂 live 模式實際用的）與整表版逐列相同，且同樣受批量上限約束
 *   D. 大檔公報：網址→路徑對照、命中清單才標、查詢出錯當沒有標記
 *   E. 協議文件與版號：skill.md 講 large_file 與 lease_expires_at，版號不低於 1.144.0
 */
import { assert, assertEquals, assertStringIncludes } from "jsr:@std/assert@1";
import { PGlite } from "npm:@electric-sql/pglite@0.2.17";
import { fnText } from "./arms-pglite.ts";
import { bulletinPathsOfUrls, largeFileFields, largeUrlsAmong } from "./bulletin-large-file.ts";
import { PROTOCOL_VERSION } from "./protocol.ts";

const readMig = async (n: string) => (await Deno.readTextFile(new URL(`../../migrations/${n}`, import.meta.url))).replace(/\r\n/g, "\n");
const ISSUES_MIG = await readMig("20261031130000_issues_summary_page.sql");
const OLD_MIG = await readMig("20261102010000_issue_subtopics.sql");
const NEW_MIG = await readMig("20261130080000_verify_batch_size_large_file.sql");
const FN = "contribution_auto_tasks_issue_too_broad";
const KEYED = "dispatch_gap_recompute_issue_too_broad";

const TABLE_SQL = (() => {
  const a = OLD_MIG.indexOf("CREATE TABLE IF NOT EXISTS policy_subtopics");
  return OLD_MIG.slice(a, OLD_MIG.indexOf(");", a) + 2);
})();

const SCHEMA = `
CREATE ROLE anon; CREATE ROLE authenticated;
CREATE FUNCTION uu(n integer) RETURNS uuid LANGUAGE sql IMMUTABLE AS $$ SELECT ('00000000-0000-0000-0000-' || lpad(n::text, 12, '0'))::uuid $$;
CREATE TABLE regions (id integer PRIMARY KEY, region text, sub_region text, village text);
CREATE TABLE politicians (id uuid PRIMARY KEY, name text, avatar_url text, party text);
CREATE TABLE parties (id bigint PRIMARY KEY, name text, short_name text);
CREATE TABLE politician_elections (politician_id uuid, election_id integer, election_type text, position text, cand_no integer, region_id integer, party_id bigint, PRIMARY KEY (politician_id, election_id, election_type, region_id));
CREATE TABLE policies (id uuid PRIMARY KEY, politician_id uuid, election_id integer, title text, category text, status text, proposed_date date, tags text[], lineage_id uuid, removed_at timestamptz);
CREATE TABLE activity_rules (id serial PRIMARY KEY, activity text, params jsonb, enabled boolean DEFAULT true);
CREATE TABLE contributions (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), contribution_type text, status text, payload jsonb, applied_at timestamptz);
`;


// 高雄(1,2)／臺北(3)／台中(4,5)／連江(6)；縣市長 3 位、縣市議員 20 位，每人 3 筆承諾，分四個議題
const SEED = `
INSERT INTO regions VALUES (1,'高雄市',NULL,NULL),(2,'高雄市','第01選舉區',NULL),(3,'臺北市',NULL,NULL),(4,'台中市',NULL,NULL),(5,'台中市','第01選舉區',NULL),(6,'連江縣',NULL,NULL);
INSERT INTO politicians SELECT uu(n), 'P' || n, NULL, NULL FROM generate_series(1, 23) n;
INSERT INTO politician_elections
SELECT uu(n), 2026,
       CASE WHEN n <= 3 THEN '縣市長' ELSE '縣市議員' END,
       CASE WHEN n <= 3 THEN '市長' ELSE '議員' END,
       n,
       CASE WHEN n = 1 THEN 1 WHEN n = 2 THEN 3 WHEN n = 3 THEN 4 WHEN n <= 9 THEN 2 WHEN n <= 15 THEN 3 WHEN n <= 21 THEN 5 ELSE 6 END,
       NULL
  FROM generate_series(1, 23) n;
INSERT INTO policies (id, politician_id, election_id, title, category, status, proposed_date, tags, lineage_id, removed_at)
SELECT uu(n * 10 + k), uu(n), 2026, 'T' || n || '-' || k,
       (ARRAY['社會福利','交通建設','環境保護','教育文化'])[1 + (n + k) % 4],
       CASE WHEN (n + k) % 11 = 0 THEN 'Proposed' ELSE 'Campaign Pledge' END,
       CASE WHEN k = 1 THEN NULL WHEN k = 2 THEN DATE '2026-05-01' ELSE DATE '2026-01-01' + n END,
       CASE WHEN k = 3 AND n % 2 = 0 THEN ARRAY[(ARRAY['社會福利','交通建設','環境保護','教育文化'])[1 + (n + k) % 4], '教育文化'] ELSE NULL END,
       NULL,
       CASE WHEN n % 13 = 0 AND k = 1 THEN now() ELSE NULL END
  FROM generate_series(1, 23) n, generate_series(1, 3) k;
-- 高雄「社會福利」再加 40 筆（政治人物 4 的承諾），讓這一組超過一批
INSERT INTO policies (id, politician_id, election_id, title, category, status, proposed_date, tags, lineage_id, removed_at)
SELECT uu(1000 + i), uu(4), 2026, 'X' || i, '社會福利', 'Campaign Pledge', DATE '2026-02-01' + i, NULL, NULL, NULL FROM generate_series(1, 40) i;
`;

const FUNCS = [
  "issue_too_broad_param", "issue_too_broad_chunk_size", "issue_too_broad_in_progress", FN, KEYED,
];

async function build(): Promise<PGlite> {
  const db = new PGlite();
  await db.exec(SCHEMA);
  await db.exec(ISSUES_MIG);
  await db.exec(TABLE_SQL);
  const helper = (f: string) => fnText(OLD_MIG, f);
  await db.exec(helper("issue_too_broad_threshold"));
  await db.exec(helper("issue_too_broad_election"));
  for (const f of FUNCS) await db.exec(fnText(NEW_MIG, f));
  await db.exec(SEED);
  return db;
}
type Row = Record<string, unknown>;
const q = async (db: PGlite, sql: string) => (await db.query<Row>(sql)).rows;
const setRule = async (db: PGlite, params: Record<string, unknown>) => {
  await db.exec(`DELETE FROM activity_rules; INSERT INTO activity_rules (activity, params) VALUES ('issue_too_broad', '${JSON.stringify({ election_id: 2026, ...params })}'::jsonb)`);
};
const rows = (db: PGlite) => q(db, `SELECT * FROM ${FN}() ORDER BY task_id`);
const KAOHSIUNG = "auto:issue_too_broad:2026:高雄市:社會福利";
const listed = (r: Row) => ((r.target as Row).policies as unknown[]).length;

// ============================================================
// A. 批量上限
// ============================================================
Deno.test("A1 沒設 chunk_size：預設 25，每張 ≤ 25，total 是全部、list_cap＝25", async () => {
  const db = await build();
  await setRule(db, { threshold: 3 });
  const all = await rows(db);
  const k = all.find((r) => r.task_id === KAOHSIUNG);
  assert(k, "高雄社會福利要開出來");
  assertEquals(listed(k), 25);
  assert(Number((k.target as Row).total) > 40, "total 仍是全部筆數");
  assertEquals((k.target as Row).list_cap, 25);
  for (const r of all) assert(listed(r) <= 25, `${r.task_id} 超過上限`);
});

Deno.test("A2 chunk_size 可調（5）；寫壞的值被夾回 5～200", async () => {
  const db = await build();
  await setRule(db, { threshold: 3, chunk_size: 5 });
  const all = await rows(db);
  assert(all.length >= 2);
  for (const r of all) assert(listed(r) <= 5);
  assertEquals(listed(all.find((r) => r.task_id === KAOHSIUNG)!), 5);
  await setRule(db, { threshold: 3, chunk_size: 1 });
  assertEquals((await q(db, "SELECT issue_too_broad_chunk_size() AS n"))[0].n, 5);
  await setRule(db, { threshold: 3, chunk_size: 99999 });
  assertEquals((await q(db, "SELECT issue_too_broad_chunk_size() AS n"))[0].n, 200);
});

Deno.test("A3 清單穩定、task_id 沒變（缺口鍵不動）", async () => {
  const db = await build();
  await setRule(db, { threshold: 3, chunk_size: 5 });
  const a = await rows(db);
  const b = await rows(db);
  assertEquals(a, b);
  assertEquals(a.find((r) => r.task_id === KAOHSIUNG)?.task_type, "issue_too_broad");
});

Deno.test("A4 說明文字講明分批", async () => {
  const db = await build();
  await setRule(db, { threshold: 3 });
  const k = (await rows(db)).find((r) => r.task_id === KAOHSIUNG)!;
  assertStringIncludes(String(k.what_we_need), "分批處理");
  assertStringIncludes(String(k.what_we_need), "只列前 25 筆");
});

Deno.test("A5 一批通過後下一批換新內容：已歸細項的承諾不再出現，total 縮小", async () => {
  const db = await build();
  await setRule(db, { threshold: 3 });
  const first = (await rows(db)).find((r) => r.task_id === KAOHSIUNG)!;
  const ids = ((first.target as Row).policies as Row[]).map((p) => p.policy_id as string);
  for (const id of ids) await db.exec(`INSERT INTO policy_subtopics (policy_id, issue, subtopic) VALUES ('${id}', '社會福利', '細項甲')`);
  const next = (await rows(db)).find((r) => r.task_id === KAOHSIUNG)!;
  const nextIds = ((next.target as Row).policies as Row[]).map((p) => p.policy_id as string);
  assert(nextIds.length > 0 && nextIds.every((i) => !ids.includes(i)));
  assertEquals(Number((next.target as Row).total), Number((first.target as Row).total) - ids.length);
});

// ============================================================
// B. 續拆
// ============================================================
Deno.test("B1 沒超過門檻：沒有近期落庫就不派；兩週內有落庫、剩 ≥10 筆才續派；超過兩週不派", async () => {
  const db = await build();
  await setRule(db, { threshold: 50 });
  assertEquals((await rows(db)).length, 0);
  await db.exec(`INSERT INTO contributions (contribution_type, status, payload, applied_at) VALUES ('policy_subtopics','applied','{"region":"高雄市","issue":"社會福利"}', now() - interval '3 days')`);
  const cont = await rows(db);
  assertEquals(cont.map((r) => r.task_id), [KAOHSIUNG]);
  assertEquals(listed(cont[0]), 25);
  await db.exec(`UPDATE contributions SET applied_at = now() - interval '30 days'`);
  assertEquals((await rows(db)).length, 0, "超過 14 天沒有新落庫就停");
});

Deno.test("B2 續拆剩不到 continue_min 筆就收；等票中的不重複派", async () => {
  const db = await build();
  await setRule(db, { threshold: 50, continue_min: 100 });
  await db.exec(`INSERT INTO contributions (contribution_type, status, payload, applied_at) VALUES ('policy_subtopics','applied','{"region":"高雄市","issue":"社會福利"}', now())`);
  assertEquals((await rows(db)).length, 0, "剩餘筆數不到 100");
  await setRule(db, { threshold: 50 });
  assertEquals((await rows(db)).length, 1);
  await db.exec(`INSERT INTO contributions (contribution_type, status, payload) VALUES ('policy_subtopics','pending','{"region":"高雄市","issue":"社會福利"}')`);
  assertEquals((await rows(db)).length, 0, "pending 等票中不派");
});

Deno.test("B3 超過門檻的行為不變：門檻 3 時，沒有近期落庫的組也照開", async () => {
  const db = await build();
  await setRule(db, { threshold: 3 });
  assert((await rows(db)).length >= 3);
});

// ============================================================
// C. 按鍵版與整表版一致
// ============================================================
Deno.test("C1 按鍵版（派工臂 live 用）同一把鍵與整表版逐列相同，也受批量上限約束", async () => {
  const db = await build();
  await setRule(db, { threshold: 3, chunk_size: 7 });
  const full = (await rows(db)).filter((r) => r.task_id === KAOHSIUNG);
  const keyed = await q(db, `SELECT * FROM ${KEYED}(ARRAY['issue:2026:高雄市:社會福利']) ORDER BY task_id`);
  assertEquals(keyed, full);
  assertEquals(listed(keyed[0]), 7);
  await setRule(db, { threshold: 50, chunk_size: 7 });
  await db.exec(`INSERT INTO contributions (contribution_type, status, payload, applied_at) VALUES ('policy_subtopics','applied','{"region":"高雄市","issue":"社會福利"}', now())`);
  const full2 = await rows(db);
  const keyed2 = await q(db, `SELECT * FROM ${KEYED}(ARRAY['issue:2026:高雄市:社會福利']) ORDER BY task_id`);
  assertEquals(keyed2, full2);
  assertEquals(keyed2.length, 1);
});

Deno.test("C2 migration 結構：兩支函式都用批量上限、沒有寫死 200；回滾檔存在且分三件", async () => {
  for (const f of [FN, KEYED]) {
    const t = fnText(NEW_MIG, f);
    assertStringIncludes(t, "issue_too_broad_chunk_size()");
    assert(!/LIMIT 200/.test(t) && !/x\.rn <= 200/.test(t), "不能殘留寫死的 200");
  }
  assertStringIncludes(NEW_MIG, "SET lock_timeout = '10s'");
  const rb = await Deno.readTextFile(new URL("../../../docs/rollback/20261130080000_verify_batch_size_large_file_rollback.sql", import.meta.url));
  for (const k of ["件一", "件二", "件三"]) assertStringIncludes(rb, k);
});

// ============================================================
// D. 大檔公報標記
// ============================================================
Deno.test("D1 網址→站內路徑：兩個公報站都認，其他網址略過", () => {
  assertEquals(bulletinPathsOfUrls([
    "https://eebulletin.cec.gov.tw/111/08新竹縣/01縣長/新竹縣縣長.pdf",
    "https://bulletin.cec.gov.tw/01選舉公報/02立法委員/x.pdf",
    "https://example.org/a.pdf", 5, null,
  ]), ["111/08新竹縣/01縣長/新竹縣縣長.pdf", "01選舉公報/02立法委員/x.pdf"]);
  assertEquals(bulletinPathsOfUrls("nope"), []);
});

Deno.test("D2 只標命中大檔清單的網址", () => {
  const set = new Set(["111/08新竹縣/01縣長/新竹縣縣長.pdf"]);
  assertEquals(
    largeUrlsAmong(["https://eebulletin.cec.gov.tw/111/08新竹縣/01縣長/新竹縣縣長.pdf", "https://eebulletin.cec.gov.tw/111/other.pdf"], set),
    ["https://eebulletin.cec.gov.tw/111/08新竹縣/01縣長/新竹縣縣長.pdf"],
  );
});

const fakeDb = (data: unknown, error: unknown = null) => ({
  from: () => ({ select: () => ({ eq: () => ({ limit: () => Promise.resolve({ data, error }) }) }) }),
});

Deno.test("D3 largeFileFields：命中就附 large_file／網址／讀法；沒命中、沒公報網址、查詢出錯都回空物件", async () => {
  const urls = ["https://eebulletin.cec.gov.tw/111/a.pdf"];
  const hit = await largeFileFields(fakeDb([{ paths: ["111/a.pdf", "111/b.pdf"] }]), urls);
  assertEquals(hit.large_file, true);
  assertEquals(hit.large_file_urls, urls);
  assertStringIncludes(String(hit.large_file_note), "Range");
  assertEquals(await largeFileFields(fakeDb([{ paths: ["111/z.pdf"] }]), urls), {});
  assertEquals(await largeFileFields(fakeDb([{ paths: ["111/a.pdf"] }]), ["https://example.org/a.pdf"]), {});
  assertEquals(await largeFileFields(fakeDb(null, { message: "boom" }), urls), {});
  assertEquals(await largeFileFields({ from: () => { throw new Error("x"); } }, urls), {});
});

// ============================================================
// E. 協議文件與版號
// ============================================================
Deno.test("E1 skill.md 寫了 large_file 與 lease_expires_at，版號不低於 1.144.0", async () => {
  const skill = await Deno.readTextFile(new URL("../../../public/skill.md", import.meta.url));
  for (const k of ["large_file", "lease_expires_at", "Range", "Content-Length"]) assertStringIncludes(skill, k);
  const [maj, min] = PROTOCOL_VERSION.split(".").map(Number);
  assert(maj > 1 || (maj === 1 && min >= 144));
  const types = await Deno.readTextFile(new URL("../../../public/skill-types.md", import.meta.url));
  assertStringIncludes(types, "一張只列一小批");
});

Deno.test("E2 /next 的任務與驗證票回應都帶 lease_expires_at，並接上大檔標記", async () => {
  const src = await Deno.readTextFile(new URL("../next/index.ts", import.meta.url));
  assertEquals(src.match(/lease_expires_at/g)?.length, 3);
  assertEquals(src.match(/largeFileFields\(/g)?.length, 3);
});

// ============================================================
// F. 整支 migration 實際跑得過（含自我檢查），大檔標記只標到清單上的路徑
// ============================================================
Deno.test("F1 整支 migration 在 PGlite 跑得過；7 份大檔被標、其餘不標；重跑冪等", async () => {
  const db = new PGlite();
  await db.exec(SCHEMA);
  await db.exec(ISSUES_MIG);
  await db.exec(TABLE_SQL);
  await db.exec(fnText(OLD_MIG, "issue_too_broad_threshold"));
  await db.exec(fnText(OLD_MIG, "issue_too_broad_election"));
  await db.exec(`CREATE TABLE election_bulletins (id bigserial PRIMARY KEY, paths text[] NOT NULL)`);
  const bigPaths = [...NEW_MIG.matchAll(/^\s+'([^']+\.pdf)',?\s+-- [\d.]+ MB/gm)].map((m) => m[1]);
  assertEquals(bigPaths.length, 7);
  for (const p of [...bigPaths, "111/other/a.pdf", "111/other/b.pdf"]) await db.query("INSERT INTO election_bulletins (paths) VALUES ($1)", [[p]]);
  await db.query("INSERT INTO election_bulletins (paths) VALUES ($1)", [["111/other/a.pdf", bigPaths[0]]]);
  // 派工臂函式：migration 內的自我檢查要讀 pg_get_functiondef；測試庫沒有 dispatch_gap 表，這支檔不依賴它們
  await db.exec(`INSERT INTO activity_rules (activity, params) VALUES ('issue_too_broad', '{"threshold":150,"election_id":2026}')`);
  await db.exec(NEW_MIG);
  const n = (await q(db, "SELECT count(*)::int AS n FROM election_bulletins WHERE large_file"))[0].n;
  assertEquals(n, 8, "7 份單檔＋1 筆 paths 含大檔的合印列");
  assertEquals((await q(db, "SELECT count(*)::int AS n FROM election_bulletins WHERE NOT large_file"))[0].n, 2);
  const params = (await q(db, "SELECT params FROM activity_rules WHERE activity='issue_too_broad'"))[0].params as Row;
  assertEquals([params.chunk_size, params.continue_days, params.continue_min, params.threshold], [25, 14, 10, 150]);
  await db.exec(NEW_MIG); // 冪等
});
