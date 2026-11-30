/**
 * 屆別不符臂收緊（20261130150000）：AI 判斷（by_jev）來源加「主要出處是公報、公報年份＝所掛屆別就不開題」。
 *
 * PGlite 載入真的 migration 本體（舊版 20261011380000 與新版整表函式、按鍵版各取一次）：
 *  - 來源年份＝所掛屆別 → 新版不開題（舊版開題＝重現問題）
 *  - 來源年份不同、來源不是公報、沒有出處 → 仍開題
 *  - 其他四個來源（by_date、by_no_candidacy…）不受影響
 *  - 整表版與按鍵版輸出相同
 * 冷卻設定值由 confirmed-direct.test.ts A1 守門。
 */
import { assert, assertEquals } from "jsr:@std/assert@1";
import { PGlite } from "npm:@electric-sql/pglite@0.2.17";
import { fnText, readMig } from "./arms-pglite.ts";

const OLD_MIG = "20261011380000_mismatch_candidacy_sources.sql";
const NEW_MIG = "20261130150000_mismatch_arm_tighten.sql";

const SCHEMA = `
CREATE TABLE politicians (id UUID PRIMARY KEY, name TEXT, region TEXT, merged_into UUID);
CREATE TABLE elections (id INTEGER PRIMARY KEY, election_date DATE, bulletin_dir TEXT);
CREATE TABLE politician_elections (politician_id UUID, election_id INTEGER, candidacy_status TEXT);
CREATE TABLE policies (id UUID PRIMARY KEY, politician_id UUID, election_id INTEGER, title TEXT, status TEXT, proposed_date DATE, removed_at TIMESTAMPTZ);
CREATE TABLE jev_decisions (subject_type TEXT, subject_id TEXT, question TEXT, choice TEXT, probability NUMERIC, asked_at TIMESTAMPTZ DEFAULT now());
CREATE TABLE sources (id SERIAL PRIMARY KEY, url TEXT);
CREATE TABLE source_refs (source_id INTEGER, target_table TEXT, target_id TEXT, role TEXT);
CREATE FUNCTION activity_today() RETURNS DATE LANGUAGE sql AS $$ SELECT DATE '2026-11-30' $$;
CREATE FUNCTION source_doc_kind(u TEXT) RETURNS TEXT LANGUAGE sql AS $$
  SELECT CASE WHEN u ~* '^https?://(eebulletin|bulletin)\.cec\.gov\.tw/' THEN 'election_bulletin' END $$;
CREATE FUNCTION policy_primary_url(pid UUID) RETURNS TEXT LANGUAGE sql AS $$
  SELECT s.url FROM source_refs r JOIN sources s ON s.id = r.source_id WHERE r.target_table = 'policies' AND r.target_id = pid::TEXT AND r.role = 'primary' LIMIT 1 $$;
INSERT INTO elections VALUES (2022, '2022-11-26', '111'), (2026, '2026-11-28', '115');
`;

let seq = 0;
const uid = () => `00000000-0000-4000-8000-${String(++seq).padStart(12, "0")}`;
const B26 = "https://eebulletin.cec.gov.tw/115/02新北市/03村里長/土城區/115年新北市土城區第5屆里長選舉公報.pdf";
const B22 = "https://bulletin.cec.gov.tw/01選舉公報/06縣市議員/111年/14宜蘭縣/宜蘭縣第12選舉區.pdf";
const B22ENC = "https://bulletin.cec.gov.tw/01%E9%81%B8%E8%88%89%E5%85%AC%E5%A0%B1/06%E7%B8%A3%E5%B8%82%E8%AD%B0%E5%93%A1/111%E5%B9%B4/14.pdf";
const NEWS = "https://news.example.com/115/a";

async function load(which: "old" | "new" | "key"): Promise<PGlite> {
  const db = new PGlite();
  await db.exec(SCHEMA);
  if (which === "old") await db.exec(fnText(await readMig(OLD_MIG), "contribution_auto_tasks_mismatch"));
  else if (which === "new") await db.exec(fnText(await readMig(NEW_MIG), "contribution_auto_tasks_mismatch"));
  else await db.exec(fnText(await readMig(NEW_MIG), "dispatch_gap_recompute_mismatch"));
  return db;
}

type C = { election?: number; guess?: string; url?: string | null; role?: string; status?: string; proposed?: string | null; candidacy?: string | null };
async function seed(db: PGlite, c: C): Promise<string> {
  const pid = uid(), pol = uid();
  const election = c.election ?? 2026;
  await db.query("INSERT INTO politicians (id, name, region) VALUES ($1, '甲', '新北市')", [pol]);
  if (c.candidacy !== null) await db.query("INSERT INTO politician_elections VALUES ($1, $2, $3)", [pol, election, c.candidacy ?? "filed"]);
  await db.query("INSERT INTO policies VALUES ($1, $2, $3, 't', $4, $5, NULL)", [pid, pol, election, c.status ?? "Campaign Pledge", c.proposed ?? null]);
  if (c.guess) await db.query("INSERT INTO jev_decisions VALUES ('policy', $1, 'election', $2, 0.9)", [pid, c.guess]);
  if (c.url) {
    const s = await db.query<{ id: number }>("INSERT INTO sources (url) VALUES ($1) RETURNING id", [c.url]);
    await db.query("INSERT INTO source_refs VALUES ($1, 'policies', $2, $3)", [s.rows[0].id, pid, c.role ?? "primary"]);
  }
  return pid;
}

async function opened(db: PGlite, which: "old" | "new" | "key", ids?: string[]): Promise<string[]> {
  const q = which === "key"
    ? await db.query<{ target: { policy_id: string } }>("SELECT target FROM dispatch_gap_recompute_mismatch($1)", [ids!.map((i) => `policy:${i}`)])
    : await db.query<{ target: { policy_id: string } }>("SELECT target FROM contribution_auto_tasks_mismatch()");
  return q.rows.map((r) => r.target.policy_id).sort();
}

for (const which of ["new", "key"] as const) {
  Deno.test(`mismatch 收緊（${which === "new" ? "整表版" : "按鍵版"}）：公報年份＝所掛屆別不開題，其餘仍開`, async () => {
    const db = await load(which);
    const same = await seed(db, { guess: "2022", url: B26 });                       // 公報 115＝掛 2026：不開
    const sameEnc = await seed(db, { election: 2022, guess: "2026", url: B22ENC });  // 公報 111（百分比編碼的年）＝掛 2022：不開
    const diff = await seed(db, { guess: "2022", url: B22 });                       // 公報 111、掛 2026：開
    const news = await seed(db, { guess: "2022", url: NEWS });                      // 主要出處不是公報：開
    const none = await seed(db, { guess: "2022" });                                 // 沒有出處：開
    const supporting = await seed(db, { guess: "2022", url: B26, role: "supporting" }); // 公報只是輔助出處：開
    const byDate = await seed(db, { election: 2022, guess: "2026", url: B22, status: "Proposed", proposed: "2023-03-01", candidacy: "not_elected" }); // by_date／by_not_elected＋公報同年：仍開
    const noCand = await seed(db, { guess: "2022", url: B26, candidacy: null });      // by_no_candidacy＋公報同年：仍開
    const all = [same, sameEnc, diff, news, none, supporting, byDate, noCand];
    const got = await opened(db, which, all);
    assert(!got.includes(same), "公報年份＝所掛屆別不該開題");
    assert(!got.includes(sameEnc), "編碼過的年份資料夾也要認得");
    for (const id of [diff, news, none, supporting, byDate, noCand]) assert(got.includes(id), `應仍開題：${id}`);
    assertEquals(got.length, 6);
  });
}

Deno.test("mismatch 收緊：舊版對同一批樣本會開「公報年份＝屆別」的題（重現問題）", async () => {
  const db = await load("old");
  const same = await seed(db, { guess: "2022", url: B26 });
  assert((await opened(db, "old")).includes(same));
});

Deno.test("mismatch 收緊：整表版與按鍵版對同一批資料輸出相同", async () => {
  const a = await load("new"), b = await load("key");
  const ids: string[] = [];
  for (const db of [a, b]) {
    seq = 0;
    ids.length = 0;
    for (const c of [{ guess: "2022", url: B26 }, { guess: "2022", url: B22 }, { guess: "2022" }, { candidacy: null, url: B26 }] as C[]) ids.push(await seed(db, c));
  }
  assertEquals(await opened(a, "new"), await opened(b, "key", ids));
});

Deno.test("mismatch 收緊：migration 有對齊 live 臂、回滾註解、lock_timeout", async () => {
  const sql = await readMig(NEW_MIG);
  assert(sql.includes("SET LOCAL lock_timeout = '10s'"));
  assert(sql.includes("dispatch_gap_reconcile_arm('mismatch', true, 'reconcile', '0 seconds')"));
  assert(sql.includes("回滾"));
  assert(sql.includes("WHERE outcome = 'confirmed'"));
});
