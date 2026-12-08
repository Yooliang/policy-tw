/**
 * 守門：任務說明文字要跟上「公報口號型政見收為原則宣示」（2026-11-22 維護者裁示，協議 1.142.0）。
 * 20261122200000 只加了欄位，派工函式的說明仍叫代理「只有口號的不交」，所以這裡看每一支函式「最後一次的定義」，
 * 之後重貼舊本體把舊句帶回來會紅。公報以外來源的口號照舊不收。日本站 policy_jp 不跟。
 */
import { assert, assertEquals, assertStringIncludes } from "jsr:@std/assert@1";
import { fnText, latestFn, migrationNames, mutate, readMig } from "./arms-pglite.ts";
import { buildRequestTaskText } from "./request-task.ts";
import { TASK_GUIDANCE } from "./task-guidance.ts";

const OLD_PHRASES = ["這種沒有具體內容的不交", "那一欄真的是空白或只有口號"];
const PADDING = "不要為了湊數交";
const EXCEPTION = "唯一例外是選舉公報政見欄印的";

const TERM_FNS = ["contribution_auto_tasks_term_policies", "dispatch_gap_full_term_policies", "dispatch_gap_recompute_term_policies"];
const POLICY_MISSING_FNS = [
  "contribution_auto_tasks_raw",
  "dispatch_gap_full_raw_policy_missing",
  "dispatch_gap_recompute_raw_policy_missing",
  "contribution_auto_tasks_mayor_policies",
  "dispatch_gap_recompute_mayor_policies",
];

/** public schema 每支函式最後一次的定義（照檔名排序，後蓋前） */
async function latestDefinitions(): Promise<Map<string, string>> {
  const wanted = new Set([...TERM_FNS, ...POLICY_MISSING_FNS]);
  const prefix = "CREATE OR REPLACE FUNCTION ";
  const defs = new Map<string, string>();
  for (const file of await migrationNames()) {
    const sql = await readMig(file);
    for (const m of sql.matchAll(/CREATE OR REPLACE FUNCTION (?:public\.)?([a-z0-9_]+)\(/g)) {
      if (wanted.has(m[1])) defs.set(m[1], fnText(sql.slice(m.index), m[0].slice(prefix.length, -1)));
    }
  }
  return defs;
}

const DEFS = await latestDefinitions();

Deno.test("term_policy_missing 三支：公報政見欄一律要交、口號標 principle、確實空白才回查無", () => {
  for (const name of TERM_FNS) {
    const def = DEFS.get(name);
    assert(def, `找不到 ${name}`);
    for (const old of OLD_PHRASES) assert(!def.includes(old), `${name} 還有舊句「${old}」`);
    assertStringIncludes(def, "公報政見欄的內容一律要交", name);
    assertStringIncludes(def, "pledge_kind 填 principle（原則宣示）", name);
    assertStringIncludes(def, "那一欄確實是空白（連口號都沒有）才回 no_change＋outcome=not_found", name);
    // 沒推出公報的分支：代理自己找到公報時同樣適用
    assertStringIncludes(def, EXCEPTION, name);
  }
});

Deno.test("policy_missing 五支：「不要為了湊數交口號」都帶公報例外", () => {
  for (const name of POLICY_MISSING_FNS) {
    const def = DEFS.get(name);
    assert(def, `找不到 ${name}`);
    const lines = def.split("\n").filter((l) => l.includes(`${PADDING}口號`));
    assert(lines.length > 0, `${name} 沒有那一句`);
    for (const l of lines) assertStringIncludes(l, EXCEPTION, name);
  }
});

Deno.test("Edge Function 的說明：網站請求與 term_policy_missing 做法同樣帶公報例外", () => {
  const base = { kind: "policy" as const, politician_name: "王小明" };
  for (const t of [base, { ...base, election_id: 2022, election_name: "2022 九合一", elected: false }]) {
    const { description } = buildRequestTaskText(t as Parameters<typeof buildRequestTaskText>[0]);
    assertStringIncludes(description, EXCEPTION);
  }
  assertStringIncludes(TASK_GUIDANCE.term_policy_missing, EXCEPTION);
  assertStringIncludes(TASK_GUIDANCE.policy_missing, "公報上印的口號也要交");
});

/** 本支換掉的句子（前一版 → 新版）。新版句子以常值寫在這裡，改回舊句應該逐字等於前一版 */
const MIG = "20261208010000_term_policy_slogan_task_text.sql";
const TERM_EDITS: [string, string][] = [
  [
    "'公報上列幾條就交幾條，一次交完（第一筆上線後這個任務就會關）；只有口號、標語或「為民服務」這種沒有具體內容的不交。'",
    "'公報上列幾條就交幾條，一次交完（第一筆上線後這個任務就會關）。**公報政見欄的內容一律要交**：有具體標的、做法或數字的逐條交（pledge_kind 不填＝specific 具體承諾）；'\n" +
    "                || '只有口號、原則、態度表述的（例：「理性問政、強力監督、熱誠服務」）照原文交，pledge_kind 填 principle（原則宣示）；兩種混著寫的，具體做法逐條交、剩下的口號併成一條 principle。'",
  ],
  [
    "'那一欄真的是空白或只有口號，回 no_change＋outcome=not_found，checked_urls 附這份公報與你另外查過的頁面，finding 寫公報那一欄寫了什麼。'",
    "'那一欄確實是空白（連口號都沒有）才回 no_change＋outcome=not_found，checked_urls 附這份公報與你另外查過的頁面，finding 寫公報那一欄寫了什麼。'",
  ],
  [
    "'找到幾筆交幾筆，不要為了湊數交標語、口號、願景或個人表態——那些不是政見。'",
    "'找到幾筆交幾筆，不要為了湊數交標語、口號、願景或個人表態——那些不是政見（唯一例外是選舉公報政見欄印的：只有口號也要照原文交，pledge_kind 填 principle）。'",
  ],
];
const PADDING_EDITS: [string, string][] = [
  ["不要為了湊數交口號、願景或個人表態。", "不要為了湊數交口號、願景或個人表態（唯一例外是選舉公報政見欄印的：只有口號也要照原文交，pledge_kind 填 principle）。"],
];

Deno.test("只改文字：八支的新定義＝前一版換掉固定幾句，簽名、屬性、其他本體一字不差（沒有把後來的修改蓋掉）", async () => {
  const sql = await readMig(MIG);
  for (const [names, edits] of [[TERM_FNS, TERM_EDITS], [POLICY_MISSING_FNS, PADDING_EDITS]] as const) {
    for (const name of names) {
      const prev = await latestFn(name, MIG);
      const expected = edits.reduce((s, [from, to]) => mutate(s, from, to), prev);
      assertEquals(fnText(sql, name), expected, name);
    }
  }
});

Deno.test("對齊：新 migration 重算三支 live 臂的常駐缺口，說明文字才會換掉", async () => {
  const sql = await readMig(MIG);
  assertStringIncludes(sql, "ARRAY['term_policies', 'raw:policy_missing', 'mayor_policies']");
  assertStringIncludes(sql, "dispatch_gap_reconcile_arm(v_arm, true, 'reconcile', '0 seconds')");
  assertStringIncludes(sql, "pg_advisory_xact_lock(hashtext('dispatch_gap_writer'))");
  assertEquals([...sql.matchAll(/^CREATE OR REPLACE FUNCTION /gm)].length, TERM_FNS.length + POLICY_MISSING_FNS.length);
});
