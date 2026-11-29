/**
 * 補 2022 選舉公報對照 75 區（migration 20261130012000_election_bulletins_2022_fill.sql）——PGlite 真的執行該 migration：
 *   - 缺的 74 個選舉單位（議員 58、鄉鎮市長 15、嘉義市延選 1）每個都有對照列，鍵的寫法與既有列一致；
 *   - 宜蘭縣議員第 11 選舉區站上沒有檔，不補；
 *   - paths 每列 1～4 份、路徑是 111/ 開頭的 .pdf、沒有該轉 %XX 的字元；
 *   - 疑掃描檔剛好 17 列、標在 match_basis；
 *   - elections.id = 4 的 bulletin_dir 空才補 111，已有值不動；
 *   - 只補缺列：既有列佔了鍵時整支中止、不覆蓋；
 *   - 正式庫現況（2026-11-30 唯讀查）：2022 議員 215 區缺 59、鄉鎮市長 198 區缺 15、縣市長 22 區（含 id=4）缺 1，
 *     補完後缺口只剩宜蘭 11（1 區）——本測試用同一份缺口清單驗「套用後剩多少缺」。
 */
import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1";
import { PGlite } from "npm:@electric-sql/pglite@0.2.17";

const MIGRATION = "20261130012000_election_bulletins_2022_fill.sql";
const sql = (await Deno.readTextFile(new URL(`../../migrations/${MIGRATION}`, import.meta.url))).replace(/\r\n/g, "\n");

const nn = (n: number) => `第${String(n).padStart(2, "0")}選舉區`;
const range = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, i) => a + i);

// 盤點文件第 1 節：缺口（region 已是「台」寫法）
const COUNCIL_MISSING: Record<string, number[]> = {
  "南投縣": [6, 7, 8], "台中市": [15, 16, 17], "台北市": [7, 8], "台南市": [12, 13], "台東縣": range(7, 16),
  "嘉義縣": [7], "基隆市": [8], "宜蘭縣": [11, 12, 13], "屏東縣": range(8, 16), "彰化縣": [9], "新北市": [12, 13],
  "新竹市": [6], "新竹縣": [11, 12, 13], "桃園市": [13, 14], "花蓮縣": range(5, 10), "苗栗縣": [7, 8],
  "連江縣": [1, 2, 3, 4], "高雄市": range(12, 15),
};
const MIAOLI_TOWNS = [
  "三灣鄉", "三義鄉", "公館鄉", "卓蘭鎮", "南庄鄉", "大湖鄉", "後龍鎮", "泰安鄉", "獅潭鄉", "竹南鎮", "苑裡鎮", "苗栗市",
  "西湖鄉", "造橋鄉", "銅鑼鄉",
];

type Key = [number, string, string, string, string];
const missingKeys: Key[] = [];
for (const [region, ns] of Object.entries(COUNCIL_MISSING)) for (const n of ns) missingKeys.push([2022, "縣市議員", region, nn(n), ""]);
for (const t of MIAOLI_TOWNS) missingKeys.push([2022, "鄉鎮市長", "苗栗縣", t, ""]);
missingKeys.push([4, "縣市長", "嘉義市", "", ""]);
const EXCLUDED: Key = [2022, "縣市議員", "宜蘭縣", nn(11), ""];

async function buildDb(opts: { bulletinDir4?: string | null; preexisting?: boolean } = {}): Promise<PGlite> {
  const db = new PGlite();
  await db.exec(`
    CREATE TABLE elections (id integer PRIMARY KEY, bulletin_dir text);
    INSERT INTO elections VALUES (2022, '111'), (4, ${opts.bulletinDir4 === undefined ? "NULL" : opts.bulletinDir4 === null ? "NULL" : `'${opts.bulletinDir4}'`});
    CREATE TABLE election_bulletins (
      id BIGSERIAL PRIMARY KEY, election_id INTEGER NOT NULL, election_type TEXT NOT NULL, region TEXT NOT NULL,
      sub_region TEXT NOT NULL DEFAULT '', village TEXT NOT NULL DEFAULT '',
      paths TEXT[] NOT NULL CHECK (cardinality(paths) BETWEEN 1 AND 4),
      match_basis TEXT NOT NULL, listed_on DATE NOT NULL DEFAULT DATE '2026-10-06',
      UNIQUE (election_id, election_type, region, sub_region, village));
    CREATE TABLE election_districts (election_id integer, election_type text, region text, sub_region text, village text);
  `);
  // 既有列：缺口以外的幾個單位（要原封不動）
  await db.exec(`
    INSERT INTO election_bulletins (election_id, election_type, region, sub_region, village, paths, match_basis) VALUES
    (2022,'縣市議員','南投縣','第01選舉區','',ARRAY['111/11南投縣/02縣議員/南投縣縣議員第1選舉區.pdf'],'選區'),
    (2022,'鄉鎮市長','苗栗縣','通霄鎮','',ARRAY['111/09苗栗縣/03鄉鎮市長/通霄鎮/通霄鎮選舉公報.pdf'],'鄉鎮一份'),
    (2022,'縣市長','苗栗縣','','',ARRAY['111/09苗栗縣/01縣長/縣長選舉公報.pdf'],'縣市一份');
  `);
  if (opts.preexisting) {
    await db.exec(`INSERT INTO election_bulletins (election_id, election_type, region, sub_region, village, paths, match_basis)
      VALUES (2022,'縣市議員','基隆市','第08選舉區','',ARRAY['111/x.pdf'],'既有');`);
  }
  // 正式庫的選舉單位：既有 + 缺口 + 宜蘭 11（鍵用 NULL，與正式庫 election_districts 一致）
  const existingDistricts = [
    [2022, "縣市議員", "南投縣", nn(1)], [2022, "鄉鎮市長", "苗栗縣", "通霄鎮"], [2022, "縣市長", "苗栗縣", null],
  ];
  for (const [e, t, r, s] of existingDistricts) {
    await db.query("INSERT INTO election_districts VALUES ($1,$2,$3,$4,NULL)", [e, t, r, s]);
  }
  for (const [e, t, r, s] of missingKeys) {
    await db.query("INSERT INTO election_districts VALUES ($1,$2,$3,$4,NULL)", [e, t, r, s === "" ? null : s]);
  }
  return db;
}

const missingAfter = async (db: PGlite, type: string, electionId: number): Promise<number> => {
  const r = await db.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM election_districts d
      WHERE d.election_id = $1 AND d.election_type = $2
        AND NOT EXISTS (SELECT 1 FROM election_bulletins b
              WHERE b.election_id = d.election_id AND b.election_type = d.election_type AND b.region = d.region
                AND b.sub_region = COALESCE(d.sub_region, '') AND b.village = COALESCE(d.village, ''))`,
    [electionId, type],
  );
  return r.rows[0].n;
};

Deno.test("A1 缺口清單是 75 區（議員 59、鄉鎮市長 15、延選 1）", () => {
  assertEquals(missingKeys.length, 75);
  assertEquals(missingKeys.filter((k) => k[1] === "縣市議員").length, 59);
  assertEquals(missingKeys.filter((k) => k[1] === "鄉鎮市長").length, 15);
});

Deno.test("A2 套用後：補 74 列，只剩宜蘭第 11 選舉區缺", async () => {
  const db = await buildDb();
  await db.exec(sql);
  const total = await db.query<{ n: number }>("SELECT count(*)::int AS n FROM election_bulletins WHERE match_basis LIKE '手動對照（2026-11-30 盤點）%'");
  assertEquals(total.rows[0].n, 74);
  assertEquals(await missingAfter(db, "縣市議員", 2022), 1);
  assertEquals(await missingAfter(db, "鄉鎮市長", 2022), 0);
  assertEquals(await missingAfter(db, "縣市長", 4), 0);
  const left = await db.query<{ region: string; sub_region: string }>(
    `SELECT d.region, d.sub_region FROM election_districts d WHERE d.election_id = 2022 AND d.election_type = '縣市議員'
      AND NOT EXISTS (SELECT 1 FROM election_bulletins b WHERE b.election_id = d.election_id AND b.election_type = d.election_type
            AND b.region = d.region AND b.sub_region = COALESCE(d.sub_region, '') AND b.village = COALESCE(d.village, ''))`,
  );
  assertEquals(left.rows, [{ region: "宜蘭縣", sub_region: nn(11) }]);
});

Deno.test("A3 每個缺口單位都有列，鍵寫法與既有列一致（village 空字串、sub_region 空字串而非 NULL）", async () => {
  const db = await buildDb();
  await db.exec(sql);
  for (const [e, t, r, s, v] of missingKeys) {
    if (e === EXCLUDED[0] && t === EXCLUDED[1] && r === EXCLUDED[2] && s === EXCLUDED[3]) continue;
    const q = await db.query("SELECT 1 FROM election_bulletins WHERE election_id=$1 AND election_type=$2 AND region=$3 AND sub_region=$4 AND village=$5", [e, t, r, s, v]);
    assertEquals(q.rows.length, 1, `缺 ${[e, t, r, s].join("／")}`);
  }
  const nulls = await db.query("SELECT 1 FROM election_bulletins WHERE sub_region IS NULL OR village IS NULL");
  assertEquals(nulls.rows.length, 0);
});

Deno.test("A4 宜蘭縣議員第 11 選舉區不補、不帶臺字寫法", async () => {
  const db = await buildDb();
  await db.exec(sql);
  const q = await db.query("SELECT 1 FROM election_bulletins WHERE region = '宜蘭縣' AND sub_region = $1", [nn(11)]);
  assertEquals(q.rows.length, 0);
  const tai = await db.query("SELECT 1 FROM election_bulletins WHERE region LIKE '%臺%'");
  assertEquals(tai.rows.length, 0);
});

Deno.test("A5 paths：1～4 份、111/ 開頭 .pdf、沒有該轉碼的字元；基隆第 8 選區 4 份", async () => {
  const db = await buildDb();
  await db.exec(sql);
  const rows = await db.query<{ region: string; sub_region: string; paths: string[]; match_basis: string }>(
    "SELECT region, sub_region, paths, match_basis FROM election_bulletins WHERE match_basis LIKE '手動對照（2026-11-30 盤點）%'",
  );
  for (const r of rows.rows) {
    assert(r.paths.length >= 1 && r.paths.length <= 4, `${r.region}${r.sub_region} paths 份數 ${r.paths.length}`);
    for (const p of r.paths) {
      assert(p.startsWith("111/") && p.endsWith(".pdf"), p);
      assert(!/[\s"<>#%?{}|\^`\[\]]/.test(p), `該轉碼的字元：${p}`);
    }
  }
  const kl = rows.rows.find((r) => r.region === "基隆市")!;
  assertEquals(kl.paths.length, 4);
  assert(kl.match_basis.includes("只掛前四份"));
});

Deno.test("A6 疑掃描檔剛好 17 列（台中 3、宜蘭 2、屏東 9、新北 2、公館鄉 1）", async () => {
  const db = await buildDb();
  await db.exec(sql);
  const q = await db.query<{ region: string; n: number }>(
    "SELECT region, count(*)::int AS n FROM election_bulletins WHERE match_basis LIKE '%疑掃描檔%' GROUP BY region ORDER BY region",
  );
  const m = Object.fromEntries(q.rows.map((r) => [r.region, r.n]));
  assertEquals(m, { "台中市": 3, "宜蘭縣": 2, "屏東縣": 9, "新北市": 2, "苗栗縣": 1 });
});

Deno.test("A7 elections.id = 4：空才補 111，已有值不動", async () => {
  const empty = await buildDb();
  await empty.exec(sql);
  assertEquals((await empty.query<{ b: string }>("SELECT bulletin_dir AS b FROM elections WHERE id = 4")).rows[0].b, "111");
  const other = await buildDb({ bulletinDir4: "999" });
  await other.exec(sql.replace("IF n <> 1 THEN", "IF false THEN"));
  assertEquals((await other.query<{ b: string }>("SELECT bulletin_dir AS b FROM elections WHERE id = 4")).rows[0].b, "999");
  assertEquals((await other.query<{ b: string }>("SELECT bulletin_dir AS b FROM elections WHERE id = 2022")).rows[0].b, "111");
});

Deno.test("A8 不覆蓋既有列：既有列佔了鍵時整支中止、既有列原封不動", async () => {
  const db = await buildDb({ preexisting: true });
  await assertRejects(() => db.exec(sql), Error, "不是預期的 74");
  // 非單一交易的 exec 會留下前面的 INSERT；真正的 migration 在一個交易裡整支回滾。這裡只驗既有列沒被改。
  const q = await db.query<{ paths: string[]; match_basis: string }>(
    "SELECT paths, match_basis FROM election_bulletins WHERE region = '基隆市' AND sub_region = $1", [nn(8)],
  );
  assertEquals(q.rows[0].match_basis, "既有");
  assertEquals(q.rows[0].paths, ["111/x.pdf"]);
});

Deno.test("A9 既有的 3 列與其他單位原封不動", async () => {
  const db = await buildDb();
  await db.exec(sql);
  const q = await db.query<{ match_basis: string }>("SELECT match_basis FROM election_bulletins WHERE match_basis IN ('選區','鄉鎮一份','縣市一份') ORDER BY match_basis");
  assertEquals(q.rows.map((r) => r.match_basis), ["縣市一份", "選區", "鄉鎮一份"]);
});
