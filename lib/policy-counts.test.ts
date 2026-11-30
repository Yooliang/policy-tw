import { assert, assertEquals, assertNotEquals } from "jsr:@std/assert@1";
import {
  countsStateFromPoliticians,
  fillCountsFromPolicies,
  pledgeCountOf,
  pledgeCountOfPolitician,
  policyCountOfPeople,
  rawPageHasCounts,
  rawRowsFromPolicies,
  sumCountsOf,
} from "./policy-counts.ts";
import type { Politician } from "../types.ts";

// 2026-11-29：承諾數／政見數存在人物那一屆的參選列上（politician_elections.pledge_count／policy_count，
// 視圖 politicians_with_elections 的 elections[].pledgeCount／policyCount），人物一到數字就在，
// 瀏覽器端不再另撈視圖 politician_election_policy_counts。

type Rec = { electionId: number; pledgeCount?: number; policyCount?: number };
const person = (id: string, ...elections: Rec[]) => ({ id, elections }) as unknown as Politician;

const a = person("a", { electionId: 2026, pledgeCount: 3, policyCount: 4 }, { electionId: 2024, pledgeCount: 1, policyCount: 1 });
const b = person("b", { electionId: 2026, pledgeCount: 0, policyCount: 2 });
const c = person("c", { electionId: 2026, pledgeCount: 5, policyCount: 5 });

Deno.test("卡片數字：直接讀這個人那一屆的參選列；0 是 0；沒有那一屆或沒有數字＝undefined（不是 0）", () => {
  assertEquals(pledgeCountOfPolitician(a, 2026), 3);
  assertEquals(pledgeCountOfPolitician(a, 2024), 1, "別屆的數字不混進來");
  assertEquals(pledgeCountOfPolitician(b, 2026), 0, "0 是真的 0，不能被當成不知道");
  assertEquals(pledgeCountOfPolitician(a, 2022), undefined, "沒有那一屆的參選列");
  assertEquals(pledgeCountOfPolitician(a, undefined), undefined);
  assertEquals(pledgeCountOfPolitician(person("old", { electionId: 2026 }), 2026), undefined, "舊視圖沒有數字＝不知道");
  assertEquals(pledgeCountOfPolitician({ elections: undefined }, 2026), undefined);
});

Deno.test("全域人物 → 每屆對照：排序用的政見數與 SEO 都讀它", () => {
  const state = countsStateFromPoliticians([a, b, c]);
  assertEquals(pledgeCountOf(state, 2026, "a"), 3);
  assertEquals(pledgeCountOf(state, 2024, "a"), 1);
  assertEquals(pledgeCountOf(state, 2026, "b"), 0);
  assertEquals(pledgeCountOf(state, 2026, "nobody"), 0);
  assertEquals(pledgeCountOf(state, 2022, "a"), 0, "沒有那一屆的對照");
  assertEquals(pledgeCountOf(state, undefined, "a"), 0);
  assertEquals(state[2026].map.a, { pledge: 3, policy: 4 });
});

Deno.test("沒帶數字的參選列（舊視圖）不進對照", () => {
  const state = countsStateFromPoliticians([person("old", { electionId: 2026 })]);
  assertEquals(state, {});
  assertEquals(policyCountOfPeople(state, 2026, [{ id: "old" }]), 0);
});

Deno.test("SEO：這批人這一屆的政見總數；同一人重複傳入只算一次；缺的人當 0", () => {
  const state = countsStateFromPoliticians([a, b, c]);
  assertEquals(policyCountOfPeople(state, 2026, [{ id: "a" }, { id: "b" }, { id: "a" }, { id: "zzz" }]), 6);
  assertEquals(policyCountOfPeople(state, 2026, []), 0);
  assertEquals(policyCountOfPeople(state, 2022, [{ id: "a" }]), 0);
});

Deno.test("rawRowsFromPolicies：規則同資料庫（有屆別才算、承諾只算 Campaign Pledge）", () => {
  const rows = rawRowsFromPolicies([
    { politicianId: "a", electionId: 2026, status: "Campaign Pledge" },
    { politicianId: "a", electionId: 2026, status: "In Progress" },
    { politicianId: "a", electionId: 2024, status: "Campaign Pledge" },
    { politicianId: "a", electionId: undefined, status: "Campaign Pledge" },
  ]);
  const byKey = new Map(rows.map((r) => [`${r.election_id}|${r.politician_id}`, r]));
  assertEquals(rows.length, 2, "沒標屆別的不進對照");
  assertEquals(byKey.get("2026|a"), { politician_id: "a", election_id: 2026, pledge_count: 1, policy_count: 2 });
  assertEquals(byKey.get("2024|a")?.pledge_count, 1);
});

Deno.test("預渲染退路：資料庫還沒帶數字的參選列用政見清單補；已有數字的一個字不動；不改傳進來的物件", () => {
  const old = person("a", { electionId: 2026 }, { electionId: 2024, pledgeCount: 9, policyCount: 9 });
  const none = person("n", { electionId: 2026 });
  const { politicians, filled } = fillCountsFromPolicies([old, none], [
    { politicianId: "a", electionId: 2026, status: "Campaign Pledge" },
    { politicianId: "a", electionId: 2026, status: "In Progress" },
    { politicianId: "a", electionId: 2024, status: "Campaign Pledge" }, // 該列已有數字，不蓋
  ]);
  assertEquals(filled, 2);
  assertEquals(pledgeCountOfPolitician(politicians[0], 2026), 1);
  assertEquals(politicians[0].elections?.[0].policyCount, 2);
  assertEquals(pledgeCountOfPolitician(politicians[0], 2024), 9, "已有數字的列不被政見清單蓋掉");
  assertEquals(pledgeCountOfPolitician(politicians[1], 2026), 0, "沒有政見的人那一屆＝真的 0");
  assertEquals(pledgeCountOfPolitician(old, 2026), undefined, "傳進來的物件不被修改");
  assertNotEquals(politicians[0], old);
  // 全部都有數字：同一批物件原樣回來
  const full = fillCountsFromPolicies([a, b], []);
  assertEquals(full.filled, 0);
  assert(full.politicians[0] === a && full.politicians[1] === b);
});

Deno.test("sumCountsOf：參選列上的數字合計（對帳用）", () => {
  assertEquals(sumCountsOf([a, b, c]), { pledge: 9, policy: 12 });
  assertEquals(sumCountsOf([person("old", { electionId: 2026 })]), { pledge: 0, policy: 0 });
});

Deno.test("rawPageHasCounts：IndexedDB 裡數字上線之前的舊快取要被識別出來", () => {
  assertEquals(rawPageHasCounts([{ elections: [{ pledgeCount: 0, policyCount: 0 }] }]), true);
  assertEquals(rawPageHasCounts([{ elections: [{ pledgeCount: 1, policyCount: 2 }] }, { elections: [{}] }]), false, "任何一列沒有數字就當舊快取");
  assertEquals(rawPageHasCounts([{ elections: [{ pledgeCount: null, policyCount: 1 }] }]), false);
  assertEquals(rawPageHasCounts([]), true);
  assertEquals(rawPageHasCounts(null), true);
});

// ── 守門：瀏覽器端不再有第二趟承諾數請求 ──

const read = (rel: string) => Deno.readTextFileSync(new URL(rel, import.meta.url));
const scriptOf = (vue: string) => vue.slice(0, vue.indexOf("</script>"));

Deno.test("候選人卡片：數字讀自己的參選列，不撈、不載整份政見清單、不再有掛載後補撈與「載入中」", () => {
  const grid = read("../pages/election/PoliticianGrid.vue");
  assert(grid.includes("pledgeCountOfPolitician("), "要讀參選列上的數字");
  assert(!grid.includes("ensurePolicyCounts"), "卡片不能觸發補撈");
  assert(!grid.includes("policyCountsFailed") && !grid.includes("pledgeCountKnown"), "沒有補撈就沒有失敗與未知狀態");
  assert(!grid.includes("承諾數載入中"), "數字隨人物一起到，沒有載入中");
  assert(!grid.includes("ensurePolicies"), "卡片不能觸發整份政見載入");
  assert(!/\bpolicies\b\s*[,}]/.test(scriptOf(grid)), "script 不再取 policies");
  assert(!grid.includes("PolicyStatus.CAMPAIGN"), "不再自己掃政見算承諾");
  // 不再有任何對資料庫的請求
  assert(!/supabase|fetch\(|\.from\(/.test(scriptOf(grid)), "卡片 script 不發任何請求");
});

Deno.test("選舉頁：預設檢視不載整份政見；承諾數不再補撈；排序與 SEO 讀由人物現算的對照", () => {
  const page = read("../pages/ElectionPage.vue");
  assert(page.includes("const needsFullPolicies = computed("), "要有「什麼時候才需要整份政見」的單一判斷");
  assert(!/^\s*(void )?ensurePolicies\(\)\s*$/m.test(page), "不能在 onMounted 無條件呼叫");
  assert(/if \(needsFullPolicies\.value\) ensureElectionPolicies\(\)/.test(page), "掛載時要先看 needsFullPolicies");
  assert(/watch\(\[needsFullPolicies, electionPoliticianIds\], \(\[need\]\) => \{ if \(need[^}]*ensureElectionPolicies\(\)/.test(page));
  assert(page.includes("policyCountOfPeople(policyCountsByElection.value"), "SEO 政見數讀對照");
  assert(!page.includes("ensurePolicyCounts") && !page.includes("policyCountsFailed"), "選舉頁不再補撈承諾數");
  assert(!page.includes("pledge-counts-error"), "沒有補撈就沒有補撈失敗的重試入口");
});

Deno.test("全域狀態：對照由已載入的人物現算；不再撈視圖 politician_election_policy_counts", () => {
  const sup = read("../composables/useSupabase.ts");
  assert(sup.includes("computed(() => countsStateFromPoliticians(politicians.value))"), "對照由人物現算");
  assert(!sup.includes("ensurePolicyCounts") && !sup.includes("fetchPolicyCountRows"), "沒有補撈函式");
  assert(!sup.includes("from('politician_election_policy_counts')"), "瀏覽器端不讀對照視圖");
  assert(/typeof e\.pledgeCount === 'number'/.test(sup) && /typeof e\.policyCount === 'number'/.test(sup), "mapPolitician 要帶數字");
  assert(sup.includes("rawPageHasCounts(hit.data)"), "舊快取（沒有數字）不能拿來用");
});

Deno.test("預渲染：選舉頁三種切片只帶人物（數字在參選列上），不再嵌政見列也不另嵌對照", () => {
  const src = read("./ssg/page-data.ts");
  for (const name of ["case 'election':", "case 'election-region':", "case 'election-township':"]) {
    const start = src.indexOf(name);
    assert(start > 0, name);
    const next = src.indexOf("\n    case ", start + 10);
    const body = src.slice(start, next);
    assert(!body.includes("policyCounts"), `${name} 不再嵌對照`);
    assert(!body.includes("full.policies"), `${name} 不能再嵌政見列`);
  }
  const server = read("./ssg/server-data.ts");
  assert(!server.includes("fetchPolicyCountRows"), "建置端不再另撈視圖");
  assert(server.includes("fillCountsFromPolicies("), "資料庫還沒帶數字的空窗要有退路");
});

Deno.test("migration：人物視圖的 elections[] 帶 pledgeCount／policyCount，刷新函式同時寫兩處", () => {
  const sql = read("../supabase/migrations/20261129040000_policy_counts_on_participation.sql");
  const view = read("../supabase/migrations/20261129050000_politicians_with_elections_counts.sql");
  assert(view.includes("'pledgeCount', pe.pledge_count, 'policyCount', pe.policy_count"));
  assert(view.includes("ALTER VIEW politicians_with_elections SET (security_invoker = on)"));
  assert(sql.includes("UPDATE politician_elections pe"));
  // 舊的對照視圖與快取表仍在（預渲染對帳與其他讀者）
  const old = read("../supabase/migrations/20261118120000_politician_election_policy_counts.sql");
  assert(old.includes("CREATE OR REPLACE VIEW politician_election_policy_counts"));
  assert(old.includes("security_invoker = on"));
  assert(old.includes("removed_at IS NULL"));
  assert(old.includes("'Campaign Pledge'"));
});
