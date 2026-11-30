/**
 * 驗票的相似政見帶屆別（migration 20261130220000）。
 *
 * 案例：林俊雄 2022 補抄「籌建東石鄉第三納骨堂」被驗票人以「站上已有同標題（屬 2026 屆）」投反對，
 * 因為 current.similar_policies 沒標屆別。這裡驗兩件事：
 *  - SQL：find_similar_policies 回傳多一欄 election_id，其餘欄位與命中條件不變
 *  - 票面：similar_policies、existing_policy_titles 每筆有 election_id 與 election_label
 */
import { assert, assertEquals, assertStringIncludes } from "jsr:@std/assert@1";
import { PGlite } from "npm:@electric-sql/pglite@0.2.17";
import { pg_trgm } from "npm:@electric-sql/pglite@0.2.17/contrib/pg_trgm";
import { fnText, readMig } from "./arms-pglite.ts";
import { shapeVerifyCurrent } from "./task-context.ts";

const OLD_MIG = "20260912000004_edit_history_autoapply.sql";
const NEW_MIG = "20261130220000_similar_policies_election.sql";
const TITLE = "籌建東石鄉第三納骨堂";
const PID = "00000000-0000-4000-8000-000000000001";

async function load(withNew: boolean): Promise<PGlite> {
  const db = new PGlite({ extensions: { pg_trgm } });
  await db.exec(`CREATE EXTENSION IF NOT EXISTS pg_trgm;
    CREATE TABLE policies (id UUID PRIMARY KEY, politician_id UUID, title TEXT, category TEXT, status TEXT, election_id INTEGER);
    INSERT INTO policies VALUES
      ('00000000-0000-4000-8000-0000000000a1', '${PID}', '${TITLE}', '社會福利', 'Campaign Pledge', 2026),
      ('00000000-0000-4000-8000-0000000000a2', '${PID}', '${TITLE}', '社會福利', 'Proposed', NULL),
      ('00000000-0000-4000-8000-0000000000a3', '${PID}', '完全不相干的政見', '教育文化', 'Campaign Pledge', 2022);`);
  await db.exec(fnText(await readMig(OLD_MIG), "find_similar_policies"));
  if (withNew) {
    const sql = await readMig(NEW_MIG);
    await db.exec("DROP FUNCTION IF EXISTS find_similar_policies(UUID, TEXT, REAL);");
    await db.exec(fnText(sql, "find_similar_policies"));
  }
  return db;
}

Deno.test("find_similar_policies：新版多回 election_id，命中條件不變；舊版沒有這欄", async () => {
  const old = await load(false);
  const oldRows = (await old.query<Record<string, unknown>>("SELECT * FROM find_similar_policies($1, $2)", [PID, TITLE])).rows;
  assertEquals(oldRows.length, 2);
  assert(!("election_id" in oldRows[0]), "舊版沒有 election_id（重現問題）");

  const db = await load(true);
  const rows = (await db.query<Record<string, unknown>>("SELECT * FROM find_similar_policies($1, $2)", [PID, TITLE])).rows;
  assertEquals(rows.length, 2, "不相干的那條仍不命中");
  assertEquals(rows.map((r) => r.election_id).sort(), [2026, null].sort());
  const a1 = rows.find((r) => r.id === "00000000-0000-4000-8000-0000000000a1")!;
  assertEquals(a1.election_id, 2026);
  assertEquals(a1.status, "Campaign Pledge");
  assertEquals(Object.keys(a1).sort(), ["category", "election_id", "id", "similarity", "status", "title"]);
});

Deno.test("驗票項：相似政見與既有政見標題每筆帶屆別", () => {
  const cur = shapeVerifyCurrent("policy", { name: "林俊雄", title: TITLE }, {
    politicians: [{ id: "p", name: "林俊雄", party: "無黨籍", region: "嘉義縣", election_type: "鄉鎮市長", current_position: "鄉長", birth_year: 1960 }],
    policies: [
      { id: "3d14181b", title: TITLE, category: "社會福利", status: "Campaign Pledge", election_id: 2026 },
      { id: "old", title: "舊政見", category: "教育文化", status: "Proposed", election_id: null },
    ],
    similar_policies: [{ id: "3d14181b", title: TITLE, similarity: 1, election_id: 2026 }],
    election_labels: [{ id: 2026, short_name: "2026 地方選舉" }],
  });
  const sim = cur.similar_policies as Array<Record<string, unknown>>;
  assertEquals(sim[0].election_id, 2026);
  assertEquals(sim[0].election_label, "2026 地方選舉");
  const ex = cur.existing_policy_titles as Array<Record<string, unknown>>;
  assertEquals(ex[0].election_label, "2026 地方選舉");
  assertEquals(ex[1].election_id, null);
  assertEquals(ex[1].election_label, null, "沒有屆別就是 null，不編造");
  assertStringIncludes(String(cur.hint), "不同屆");
});

Deno.test("驗票項：選舉名稱查不到時仍帶 election_id", () => {
  const cur = shapeVerifyCurrent("policy", { name: "甲", title: "t" }, {
    similar_policies: [{ id: "x", title: "t", similarity: 0.9, election_id: 2022 }],
  });
  const sim = cur.similar_policies as Array<Record<string, unknown>>;
  assertEquals(sim[0].election_id, 2022);
  assertEquals(sim[0].election_label, null);
});
