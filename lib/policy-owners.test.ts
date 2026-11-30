import { assert, assertEquals } from "jsr:@std/assert@1";
import { POLICY_OWNER_CHUNK, chunkIds, ownersLoaded, pendingOwnerIds } from "./policy-owners.ts";

const read = (rel: string) => Deno.readTextFileSync(new URL(rel, import.meta.url));

Deno.test("pendingOwnerIds：已載、在飛、重複、空值都略過，保留順序", () => {
  assertEquals(pendingOwnerIds(["a", "b", "a", "", "c", "d"], new Set(["b"]), new Set(["d"])), ["a", "c"]);
  assertEquals(pendingOwnerIds(["a"], new Set(["a"]), new Set()), []);
});

Deno.test("chunkIds：依上限切段、順序不變；空清單沒有段", () => {
  const ids = Array.from({ length: POLICY_OWNER_CHUNK * 2 + 1 }, (_, i) => String(i));
  const parts = chunkIds(ids);
  assertEquals(parts.map((p) => p.length), [POLICY_OWNER_CHUNK, POLICY_OWNER_CHUNK, 1]);
  assertEquals(parts.flat(), ids);
  assertEquals(chunkIds([]), []);
});

Deno.test("ownersLoaded：整份載完一律算；缺一個就不算；沒有人物算載完", () => {
  assertEquals(ownersLoaded(["a"], new Set(), true), true);
  assertEquals(ownersLoaded(["a", "b"], new Set(["a"]), false), false);
  assertEquals(ownersLoaded(["a", "b"], new Set(["a", "b"]), false), true);
  assertEquals(ownersLoaded([], new Set(), false), true);
});

Deno.test("選舉頁：承諾／PK 只依畫面上候選人載政見，不再直接呼叫整份載入；載入函式有退路", () => {
  const page = read("../pages/ElectionPage.vue");
  assert(!/\bensurePolicies\(\)/.test(page), "選舉頁不能再直接呼叫整份政見載入");
  assert(page.includes("loadPoliciesOfPoliticians(electionPoliticianIds.value)"), "要依這一屆候選人 id 載政見");
  assert(/watch\(\[needsFullPolicies, electionPoliticianIds\]/.test(page), "多載了候選人要補載他們的政見");
  assert(page.includes("arePoliciesLoadedFor(electionPoliticianIds.value)"), "載入中的判斷要看這批人的政見");
  assert(!/!policiesComplete/.test(page), "載入中／失敗的判斷不能再只看整份是否載完");
  const sb = read("../composables/useSupabase.ts");
  const fn = sb.slice(sb.indexOf("export async function loadPoliciesOfPoliticians"));
  assert(fn.includes("policies_with_logs_by_politicians"), "走依人物撈政見的函式");
  assert(fn.slice(0, fn.indexOf("\n}\n")).includes("await ensurePolicies()"), "失敗要退回整份載入");
});
