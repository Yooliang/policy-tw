/**
 * 黃敏惠拆分 migration（20261130040000）的守門：只鎖「改掉就會出事、又不會報錯」的幾條。
 * 資料更正本身用正式庫唯讀快照核對過（見 PR 說明），這裡守 migration 的形狀。
 */
import { assert, assertMatch } from "jsr:@std/assert@1";

const MIGRATIONS = new URL("../../migrations/", import.meta.url);
const sql = await Deno.readTextFile(new URL("20261130040000_split_huang_minhui_chiayi_mayor.sql", MIGRATIONS));
const code = sql.split(/\r?\n/).map((l) => l.replace(/--.*$/, "")).join("\n");

Deno.test("固定 id、不用 gen_random_uuid", () => {
  assertMatch(code, /v_new CONSTANT UUID := '37c8aa3c-5358-4a70-a0b4-a1d42235e3ed'/);
  assert(!/gen_random_uuid|uuid_generate/i.test(code));
});

Deno.test("先守門現況、不一致就中止", () => {
  assertMatch(code, /RAISE EXCEPTION '黃敏惠 % 現況跟預期不同/);
});

Deno.test("任期交給觸發器建，不直接 INSERT politician_offices", () => {
  assert(!/INSERT INTO politician_offices/i.test(code));
  assertMatch(code, /觸發器沒有替新人物建出/);
});

Deno.test("不動既有參選紀錄與任期", () => {
  assert(!/UPDATE\s+politician_elections/i.test(code));
  assert(!/UPDATE\s+politician_offices/i.test(code));
  assert(!/DELETE\s+FROM\s+politician_(elections|offices)/i.test(code));
});

Deno.test("兩位的生年不同（1957／1959），並寫 edit_history", () => {
  assertMatch(code, /birth_year = 1957/);
  assertMatch(code, /1959, 3003/);
  assertMatch(code, /split-huang-minhui/);
});

Deno.test("檔尾有反向 SQL", () => {
  assertMatch(sql, /反向 SQL/);
  assertMatch(sql, /-- DELETE FROM politician_offices WHERE politician_id = '37c8aa3c/);
});
