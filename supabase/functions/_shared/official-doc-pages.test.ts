/**
 * 官方文件逐頁索引表與灌入端（migration 20261130110000_official_document_pages.sql，PGlite 真的跑）。
 *
 * 守什麼：
 *   1. 建表：兩張表、唯一鍵 (source_url, sha256)／(document_id, page_no)、全文 GIN 索引存在，migration 可重套。
 *   2. 灌入函式：新文件 inserted；同 sha256 頁已灌齊 unchanged（不重寫）；頁不足再灌 completed；內容變了（sha256 不同）是新的一份。
 *   3. 字數與 OCR：chars 去空白計算；needs_ocr 沒給就以少於 10 字判斷；readable_level 依需 OCR 的頁數分 full／partial／none。
 *   4. RLS：anon 讀得到、寫不進（即使把寫入權限補回去也被 RLS 擋）；灌入函式 anon／authenticated 不能執行、service_role 可以。
 *   5. 全文：查得到「捷運」這種詞（ILIKE，含 3 字以上詞）。
 *   6. 函式自己的參數檢查（頁碼不缺不重、頁數對得上、單頁 20,000 字、sha256 格式、agency）。
 *   7. 請求驗證 parseIngestBody 與 config.toml 接線、回滾檔。
 */
import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1";
import { PGlite } from "npm:@electric-sql/pglite@0.2.17";
import { pg_trgm } from "npm:@electric-sql/pglite@0.2.17/contrib/pg_trgm";
import {
  COUNTY_NAMES, MAX_DOC_TYPE_CHARS, MAX_LABEL_CHARS, MAX_PAGE_CHARS, MAX_PAGES, MAX_SOURCE_URL_CHARS, parseIngestBody,
} from "./official-doc-ingest.ts";

const MIG_NAME = "20261130110000_official_document_pages.sql";
const read = async (rel: string) => (await Deno.readTextFile(new URL(rel, import.meta.url))).replace(/\r\n/g, "\n");
const MIG = await read(`../../migrations/${MIG_NAME}`);
const GUARD_NAME = "20261130230500_official_doc_ingest_guard.sql";
const GUARD = await read(`../../migrations/${GUARD_NAME}`);

// 模擬 Supabase：public 新表預設把全部權限給 anon／authenticated／service_role（所以 migration 要明寫 REVOKE）
const PRE = `
CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS;
GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO anon, authenticated, service_role;
`;

async function fresh(): Promise<PGlite> {
  const db = new PGlite({ extensions: { pg_trgm } });
  await db.exec(PRE);
  await db.exec(MIG);
  await db.exec(GUARD);
  return db;
}

const SHA_A = "a".repeat(64);
const SHA_B = "b".repeat(64);

function manifest(over: Record<string, unknown> = {}, pageCount = 3) {
  return {
    county: "新北市", agency: "政府", doc_type: "施政報告", doc_id: "t04-s08", label: "第4屆第8次",
    source_url: "https://example.gov.tw/report.pdf", sha256: SHA_A, page_count: pageCount, file_bytes: 1_040_000,
    fetched_at: "2026-11-30T10:00:00+08:00", storage_prefix: "official-docs/新北市/政府/施政報告/t04-s08/",
    ...over,
  };
}
const pagesOf = (...texts: string[]) => texts.map((text, i) => ({ n: i + 1, text }));
const PAGES3 = pagesOf("本市推動捷運三環線與捷運萬大線，預計民國 120 年完工。", "社會福利：擴大托育補助，增設公共托育中心。", "   \n  "); // 第 3 頁只有空白

async function ingest(db: PGlite, m: unknown, p: unknown) {
  const r = await db.query<{ doc_id: number; pages: number; status: string }>(
    "SELECT * FROM official_document_ingest($1::jsonb, $2::jsonb)",
    [JSON.stringify(m), JSON.stringify(p)],
  );
  const x = r.rows[0];
  return { document_id: x.doc_id, page_count: x.pages, status: x.status };
}
const one = async <T>(db: PGlite, sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows[0];

Deno.test("建表：兩張表、唯一鍵、全文索引存在，migration 可重套", async () => {
  const db = await fresh();
  await db.exec(MIG); // 重套不報錯
  await db.exec(GUARD);
  const t = await db.query<{ table_name: string }>("SELECT table_name FROM information_schema.tables WHERE table_schema='public' ORDER BY 1");
  assertEquals(t.rows.map((r) => r.table_name), ["official_document_pages", "official_documents"]);
  const idx = await db.query<{ indexname: string; indexdef: string }>("SELECT indexname, indexdef FROM pg_indexes WHERE schemaname='public'");
  const trgm = idx.rows.find((r) => r.indexname === "official_document_pages_text_trgm_idx");
  assert(trgm && /USING gin/.test(trgm.indexdef) && /gin_trgm_ops/.test(trgm.indexdef), "頁表要有 trigram GIN 索引");
  const uniq = await db.query<{ conname: string }>("SELECT conname FROM pg_constraint WHERE contype IN ('u','p') AND conrelid::regclass::text LIKE 'official_%' ORDER BY 1");
  assert(uniq.rows.some((r) => r.conname === "official_documents_source_sha_key"));
  assert(uniq.rows.some((r) => r.conname === "official_document_pages_pkey"));
});

Deno.test("灌入：新文件 inserted、同 sha256 不重灌、頁不足補齊、內容變了是新的一份", async () => {
  const db = await fresh();
  const r1 = await ingest(db, manifest(), PAGES3);
  assertEquals([r1.page_count, r1.status], [3, "inserted"]);
  assertEquals((await one<{ n: number }>(db, "SELECT count(*)::int AS n FROM official_document_pages")).n, 3);

  // 再灌同一份（連文字都改了也不重灌：判斷依據是 sha256＋頁數齊全）
  const r2 = await ingest(db, manifest(), pagesOf("改過", "改過", "改過"));
  assertEquals([r2.document_id, r2.status], [r1.document_id, "unchanged"]);
  assertEquals((await one<{ t: string }>(db, "SELECT page_text AS t FROM official_document_pages WHERE page_no = 1")).t, PAGES3[0].text);

  // 灌到一半斷掉：刪掉一頁後再灌 → completed、補齊
  await db.exec("DELETE FROM official_document_pages WHERE page_no = 3");
  const r3 = await ingest(db, manifest(), PAGES3);
  assertEquals([r3.document_id, r3.status], [r1.document_id, "completed"]);
  assertEquals((await one<{ n: number }>(db, "SELECT count(*)::int AS n FROM official_document_pages")).n, 3);

  // 同網址、內容變了（sha256 不同）→ 另一份文件，舊的留著
  const r4 = await ingest(db, manifest({ sha256: SHA_B }), PAGES3);
  assertEquals(r4.status, "inserted");
  assert(r4.document_id !== r1.document_id);
  assertEquals((await one<{ n: number }>(db, "SELECT count(*)::int AS n FROM official_documents")).n, 2);
});

const snapshot = async (db: PGlite) => ({
  docs: (await db.query("SELECT * FROM official_documents ORDER BY id")).rows,
  pages: (await db.query("SELECT * FROM official_document_pages ORDER BY document_id, page_no")).rows,
});

Deno.test("同一文件頁數不同時拒收（少頁、多頁），資料不變；同頁數重送行為照舊", async () => {
  const db = await fresh();
  const r1 = await ingest(db, manifest(), PAGES3);
  for (const missing of [false, true]) { // 頁已灌齊、缺頁兩種狀態都拒收
    if (missing) await db.exec("DELETE FROM official_document_pages WHERE page_no = 3");
    const before = await snapshot(db);
    for (const n of [2, 4]) {
      await assertRejects(() => ingest(db, manifest({}, n), pagesOf(...Array(n).fill("換掉的內容換掉的內容換掉的內容"))), Error, "page_count");
    }
    assertEquals(await snapshot(db), before);
  }
  const code = await ingest(db, manifest({}, 2), pagesOf("a", "b")).then(() => "", (e: { code?: string }) => e.code);
  assertEquals(code, "22023");

  assertEquals((await ingest(db, manifest(), PAGES3)).status, "completed");
  const again = await ingest(db, manifest(), PAGES3);
  assertEquals([again.document_id, again.status], [r1.document_id, "unchanged"]);

  await db.exec("SET ROLE anon");
  await assertRejects(() => ingest(db, manifest(), PAGES3), Error, "permission denied");
  await db.exec("RESET ROLE");
  assert((await one<{ d: boolean }>(db, "SELECT prosecdef AS d FROM pg_proc WHERE proname = 'official_document_ingest'")).d);
});

Deno.test("新 migration：lock_timeout、SECURITY DEFINER、權限照舊、可重套、有回滾", async () => {
  const db = await fresh();
  await db.exec(GUARD);
  assert(/SET lock_timeout = '10s';/.test(GUARD));
  assert(/SECURITY DEFINER SET search_path = public, pg_temp/.test(GUARD));
  assert(/REVOKE ALL ON FUNCTION official_document_ingest\(JSONB, JSONB\) FROM PUBLIC, anon, authenticated;/.test(GUARD));
  assert(/GRANT EXECUTE ON FUNCTION official_document_ingest\(JSONB, JSONB\) TO service_role;/.test(GUARD));
  assert(!/cron\.schedule|CREATE TRIGGER|net\.http_/i.test(GUARD));
  assert(GUARD.includes(`c_max_pages CONSTANT INTEGER := ${MAX_PAGES};`));
  assert(GUARD.includes(`c_max_chars CONSTANT INTEGER := ${MAX_PAGE_CHARS};`));
  await db.exec(await read("../../../docs/rollback/20261130230500_official_doc_ingest_guard_rollback.sql"));
  assertEquals((await ingest(db, manifest(), PAGES3)).status, "inserted");
});

Deno.test("請求驗證：source_url 只收政府網站 https、county 只收 22 縣市、文字欄位有長度上限", () => {
  const parse = (over: Record<string, unknown>) => parseIngestBody(JSON.stringify({ manifest: manifest(over), pages: PAGES3 }));
  for (const url of [
    "https://www.taichung.gov.tw/a.pdf", "https://ws.kcg.gov.tw/Download.ashx?u=a%20b&n=1", "https://WWW.MATSU.GOV.TW:443/a",
    "https://www.gov.taipei/a", "https://www-ws.gov.taipei/Download.ashx?x=1",
  ]) assert(parse({ source_url: url }).ok, url);
  for (const url of [
    "http://www.taichung.gov.tw/a.pdf", "file:///etc/x.gov.tw", "https://example.com/a.pdf", "https://gov.tw.example.com/a",
    "https://examplegov.tw/a", "https://other.gov.taipei/a", "https://example.com/?u=https://a.gov.tw/", "https://a@www.taichung.gov.tw/a",
    "https://example.com\\@a.gov.tw/", "https://www.taichung.gov.tw:8443/a", "https://.gov.tw/a", "https://www.taichung.gov.tw./a",
    " https://www.taichung.gov.tw/a", "https://www.taichung.gov.tw/a b", "https://www.taichung.gov.tw/a\n",
  ]) assert(!parse({ source_url: url }).ok, JSON.stringify(url));

  assertEquals(COUNTY_NAMES.length, 22);
  assertEquals(new Set(COUNTY_NAMES).size, 22);
  for (const county of COUNTY_NAMES) assert(parse({ county }).ok, county);
  for (const county of ["台北市", "台中市", "台南市", "台東縣"]) assert(parse({ county }).ok, county);
  for (const county of ["台中", "臺中", "新北市 ", "測試縣"]) assert(!parse({ county }).ok, county);

  const base = "https://a.gov.tw/";
  const limits: [string, number, (n: number) => string][] = [
    ["doc_type", MAX_DOC_TYPE_CHARS, (n) => "字".repeat(n)],
    ["label", MAX_LABEL_CHARS, (n) => "字".repeat(n)],
    ["source_url", MAX_SOURCE_URL_CHARS, (n) => base + "a".repeat(n - base.length)],
  ];
  for (const [key, max, make] of limits) {
    assert(parse({ [key]: make(max) }).ok, `${key} 剛好上限`);
    const over = parse({ [key]: make(max + 1) });
    assert(!over.ok && over.error.includes(key), `${key} 超過上限`);
  }
  assert(!parse({ label: { a: 1 } }).ok);
});

Deno.test("請求驗證與授權方式無關：兩條授權路走同一個 parseIngestBody", async () => {
  const src = await read("../official-doc-ingest/index.ts");
  assertEquals(src.split("parseIngestBody(await req.text())").length - 1, 1);
  assert(!src.includes("check.via"));
});

Deno.test("字數、needs_ocr 與可讀等級", async () => {
  const db = await fresh();
  const r = await ingest(db, manifest(), PAGES3);
  const pg = await db.query<{ page_no: number; chars: number; needs_ocr: boolean }>(
    "SELECT page_no, chars, needs_ocr FROM official_document_pages WHERE document_id = $1 ORDER BY page_no", [r.document_id]);
  assertEquals(pg.rows[2], { page_no: 3, chars: 0, needs_ocr: true }); // 只有空白＝0 字、需 OCR
  assertEquals(pg.rows[1].needs_ocr, false);
  assertEquals(pg.rows[0].chars, [..."本市推動捷運三環線與捷運萬大線，預計民國120年完工。"].length); // 去空白後的字數
  assertEquals((await one<{ l: string }>(db, "SELECT readable_level AS l FROM official_documents WHERE id = $1", [r.document_id])).l, "partial");

  const full = await ingest(db, manifest({ sha256: SHA_B }, 2), pagesOf("十個字以上的內容在這裡喔喔", "第二頁也有足夠的文字內容啦"));
  assertEquals((await one<{ l: string }>(db, "SELECT readable_level AS l FROM official_documents WHERE id = $1", [full.document_id])).l, "full");

  const none = await ingest(db, manifest({ sha256: "c".repeat(64) }, 1), pagesOf(""));
  assertEquals((await one<{ l: string }>(db, "SELECT readable_level AS l FROM official_documents WHERE id = $1", [none.document_id])).l, "none");

  // 呼叫端明給 needs_ocr 的以它為準
  const given = await ingest(db, manifest({ sha256: "d".repeat(64) }, 1), [{ n: 1, text: "一個很短", needs_ocr: false }]);
  assertEquals((await one<{ o: boolean }>(db, "SELECT needs_ocr AS o FROM official_document_pages WHERE document_id = $1", [given.document_id])).o, false);
});

Deno.test("RLS：anon 讀得到、寫不進；灌入函式只有 service_role 能執行", async () => {
  const db = await fresh();
  const r = await ingest(db, manifest(), PAGES3);

  await db.exec("SET ROLE anon");
  assertEquals((await one<{ n: number }>(db, "SELECT count(*)::int AS n FROM official_document_pages")).n, 3);
  assertEquals((await one<{ n: number }>(db, "SELECT count(*)::int AS n FROM official_documents")).n, 1);
  await assertRejects(() => db.exec("INSERT INTO official_documents (county, organ, doc_kind, source_url, sha256, page_count) VALUES ('x','政府','y','https://a.b','" + SHA_A.replace(/a/g, "e") + "',1)"), Error, "permission denied");
  await assertRejects(() => db.exec("UPDATE official_document_pages SET page_text = 'x'"), Error, "permission denied");
  await assertRejects(() => db.exec("DELETE FROM official_documents"), Error, "permission denied");
  await assertRejects(() => db.query("SELECT * FROM official_document_ingest($1::jsonb, $2::jsonb)", [JSON.stringify(manifest()), JSON.stringify(PAGES3)]), Error, "permission denied");
  await db.exec("RESET ROLE");

  // 就算有人把寫入權限補回去，沒有 INSERT／UPDATE／DELETE policy，RLS 也擋（寫入 0 列或報錯）
  await db.exec("GRANT INSERT, UPDATE, DELETE ON official_document_pages, official_documents TO anon");
  await db.exec("SET ROLE anon");
  await assertRejects(() => db.exec("INSERT INTO official_document_pages (document_id, page_no, chars, page_text) VALUES (" + r.document_id + ", 9, 1, 'x')"), Error, "row-level security");
  await db.exec("UPDATE official_document_pages SET page_text = 'hack'");
  await db.exec("DELETE FROM official_documents");
  await db.exec("RESET ROLE");
  assertEquals((await one<{ n: number }>(db, "SELECT count(*)::int AS n FROM official_document_pages WHERE page_text = 'hack'")).n, 0);
  assertEquals((await one<{ n: number }>(db, "SELECT count(*)::int AS n FROM official_documents")).n, 1);

  await db.exec("SET ROLE service_role");
  const ok = await ingest(db, manifest({ sha256: SHA_B }), PAGES3);
  assertEquals(ok.status, "inserted");
  await db.exec("RESET ROLE");
  await db.exec("SET ROLE authenticated");
  await assertRejects(() => db.query("SELECT * FROM official_document_ingest($1::jsonb, $2::jsonb)", [JSON.stringify(manifest()), JSON.stringify(PAGES3)]), Error, "permission denied");
  await db.exec("RESET ROLE");
});

Deno.test("全文：查得到「捷運」與「捷運三環線」，且回的是對的頁", async () => {
  const db = await fresh();
  const r = await ingest(db, manifest(), PAGES3);
  await ingest(db, manifest({ source_url: "https://example.gov.tw/other.pdf", county: "臺中市" }), pagesOf("臺中市推動捷運綠線延伸", "無關內容的第二頁文字", "又一頁無關的內容文字"));

  const two = await db.query<{ page_no: number }>(
    "SELECT page_no FROM official_document_pages WHERE document_id = $1 AND page_text ILIKE '%' || $2 || '%' ORDER BY page_no", [r.document_id, "捷運"]);
  assertEquals(two.rows.map((x) => x.page_no), [1]);
  const three = await db.query<{ county: string; page_no: number }>(
    `SELECT d.county, p.page_no FROM official_document_pages p JOIN official_documents d ON d.id = p.document_id
      WHERE p.page_text ILIKE '%' || $1 || '%'`, ["捷運三環線"]);
  assertEquals(three.rows, [{ county: "新北市", page_no: 1 }]);
  const all = await db.query("SELECT 1 FROM official_document_pages WHERE page_text ILIKE '%捷運%'");
  assertEquals(all.rows.length, 2); // 兩個縣市各一頁
});

Deno.test("函式自己的參數檢查（直接打 RPC 也擋）", async () => {
  const db = await fresh();
  const bad = (m: unknown, p: unknown, msg: string) => assertRejects(() => ingest(db, m, p), Error, msg);
  await bad(manifest({ sha256: "xyz" }), PAGES3, "sha256");
  await bad(manifest({ agency: "民間" }), PAGES3, "agency");
  await bad(manifest({ source_url: "ftp://x" }), PAGES3, "source_url");
  await bad(manifest({ county: " " }), PAGES3, "county");
  await bad(manifest({}, 4), PAGES3, "pages 有 3 頁");
  await bad(manifest({}, 601), pagesOf(...Array(601).fill("a")), "1～600");
  await bad(manifest({ page_count: undefined }), PAGES3, "page_count");
  await bad(manifest(), [{ n: 1, text: "a" }, { n: 1, text: "b" }, { n: 3, text: "c" }], "不缺不重");
  await bad(manifest(), [{ n: 1, text: "a" }, { n: 2, text: "b" }, { n: 4, text: "c" }], "不缺不重");
  await bad(manifest(), [{ n: 1, text: "a" }, { n: 2, text: "b" }, { n: 3 }], "每頁都要有 text");
  await bad(manifest({}, 1), [{ n: 1, text: "字".repeat(MAX_PAGE_CHARS + 1) }], "單頁文字超過");
  await bad(manifest(), { not: "array" }, "pages 必須是陣列");
  assertEquals((await one<{ n: number }>(db, "SELECT count(*)::int AS n FROM official_documents")).n, 0); // 失敗不留半成品
  // 剛好 20,000 字可以
  const edge = await ingest(db, manifest({}, 1), [{ n: 1, text: "字".repeat(MAX_PAGE_CHARS) }]);
  assertEquals(edge.status, "inserted");
});

Deno.test("請求驗證 parseIngestBody：好的收、壞的給看得懂的錯", () => {
  const ok = parseIngestBody(JSON.stringify({ manifest: manifest(), pages: PAGES3 }));
  assert(ok.ok);
  if (ok.ok) assertEquals(ok.value.pages.length, 3);

  const err = (body: unknown, hint: string) => {
    const r = parseIngestBody(typeof body === "string" ? body : JSON.stringify(body));
    assert(!r.ok, `應該被擋：${hint}`);
    if (!r.ok) assert(r.error.includes(hint), `錯誤訊息要提到「${hint}」，實際：${r.error}`);
  };
  err("not json", "JSON");
  err([], "物件");
  err({ pages: PAGES3 }, "manifest");
  err({ manifest: manifest() }, "pages");
  err({ manifest: manifest({ county: "" }), pages: PAGES3 }, "county");
  err({ manifest: manifest({ agency: "x" }), pages: PAGES3 }, "agency");
  err({ manifest: manifest({ sha256: "abc" }), pages: PAGES3 }, "sha256");
  err({ manifest: manifest({ source_url: "file:///x" }), pages: PAGES3 }, "source_url");
  err({ manifest: manifest({}, 2), pages: PAGES3 }, "page_count");
  err({ manifest: manifest({}, MAX_PAGES + 1), pages: pagesOf(...Array(MAX_PAGES + 1).fill("a")) }, `${MAX_PAGES}`);
  err({ manifest: manifest(), pages: [{ n: 1, text: "a" }, { n: 1, text: "b" }, { n: 3, text: "c" }] }, "重複");
  err({ manifest: manifest(), pages: [{ n: 1, text: "a" }, { n: 2, text: "b" }, { n: 9, text: "c" }] }, "頁碼");
  err({ manifest: manifest(), pages: [{ n: 1, text: "a" }, { n: 2, text: "b" }, { n: 3 }] }, "text");
  err({ manifest: manifest({}, 1), pages: [{ n: 1, text: "字".repeat(MAX_PAGE_CHARS + 1) }] }, `${MAX_PAGE_CHARS}`);
  err({ manifest: manifest({ fetched_at: "昨天" }), pages: PAGES3 }, "fetched_at");
  err({ manifest: manifest(), pages: [{ n: 1, text: "a", needs_ocr: "yes" }, { n: 2, text: "b" }, { n: 3, text: "c" }] }, "needs_ocr");
});

Deno.test("上限數字：TS 與 migration 是同一組", () => {
  assert(MIG.includes(`c_max_pages CONSTANT INTEGER := ${MAX_PAGES};`));
  assert(MIG.includes(`c_max_chars CONSTANT INTEGER := ${MAX_PAGE_CHARS};`));
  assert(MIG.includes(`BETWEEN 1 AND ${MAX_PAGES}`));
  assert(MIG.includes(`length(page_text) <= ${MAX_PAGE_CHARS}`));
});

Deno.test("接線：config.toml 有登記、函式收 service role 與指定的 GitHub OIDC、migration 有 lock_timeout 與回滾", async () => {
  const cfg = await read("../../config.toml");
  const m = /\[functions\.official-doc-ingest\]([\s\S]*?)(?=\n\[|$)/.exec(cfg);
  assert(m, "config.toml 要有 [functions.official-doc-ingest]");
  assert(/verify_jwt\s*=\s*false/.test(m[1]));
  assert(m[1].includes('entrypoint = "./functions/official-doc-ingest/index.ts"'));

  const src = await read("../official-doc-ingest/index.ts");
  assert(src.includes("verifyIngestCaller(req.headers, { serviceRoleKey, getKey: githubKeys })"), "service role 或 GitHub OIDC，不收 cron secret");
  assert(src.indexOf("verifyIngestCaller(") < src.indexOf("req.text()"), "先驗身分才讀 body");
  assert(!src.includes("policy:"), "線上用模組內寫死的放行條件，不從外面帶");
  assert(!src.includes("checkCronSecret"));
  assert(src.includes('rpc("official_document_ingest"'));
  assert(!/setInterval|EventSource|cron\.schedule/.test(src), "沒有排程或輪詢");

  assert(/SET lock_timeout = '10s';/.test(MIG));
  assert(!/cron\.schedule|CREATE TRIGGER|net\.http_/i.test(MIG), "沒有排程、觸發器、對外呼叫");
  assert(/SECURITY DEFINER/.test(MIG));
  assert(/REVOKE ALL ON FUNCTION official_document_ingest\(JSONB, JSONB\) FROM PUBLIC, anon, authenticated;/.test(MIG));
  assert(/GRANT EXECUTE ON FUNCTION official_document_ingest\(JSONB, JSONB\) TO service_role;/.test(MIG));
  const rb = await read("../../../docs/rollback/20261130110000_official_document_pages_rollback.sql");
  for (const s of ["DROP FUNCTION IF EXISTS official_document_ingest", "DROP TABLE IF EXISTS official_document_pages", "DROP TABLE IF EXISTS official_documents"]) {
    assert(rb.includes(s), `回滾檔缺：${s}`);
    assert(MIG.includes(s), `migration 檔尾註解缺：${s}`);
  }
});
