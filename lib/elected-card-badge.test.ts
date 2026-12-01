/**
 * 候選人卡片照片右上角的「當選」標籤：只有「這一頁所指那一屆」當選才顯示；現任人員頁不顯示。
 */
import { assert, assertEquals, assertStringIncludes } from "jsr:@std/assert@1";
import { isElectedInElection } from "./candidate-status.ts";
import { toPoliticianCard } from "./incumbents.ts";

const read = (rel: string) => Deno.readTextFileSync(new URL(rel, import.meta.url));

Deno.test("只認指定那一屆的當選", () => {
  const records = [
    { electionId: 2022, candidacyStatus: "elected" as const },
    { electionId: 2026, candidacyStatus: "filed" as const },
  ];
  assertEquals(isElectedInElection(records, 2022), true);
  assertEquals(isElectedInElection(records, 2026), false, "上一屆當選不算這一屆");
  assertEquals(isElectedInElection(records, 2024), false, "沒有那一屆的紀錄");
});

Deno.test("落選、未開票、退選、空值都不算當選", () => {
  for (const candidacyStatus of ["not_elected", "filed", "declared", "considering", "withdrawn", undefined] as const) {
    assertEquals(isElectedInElection([{ electionId: 2026, candidacyStatus }], 2026), false, String(candidacyStatus));
  }
});

Deno.test("沒給屆別或沒有參選紀錄：不顯示", () => {
  assertEquals(isElectedInElection([{ electionId: 2022, candidacyStatus: "elected" }], undefined), false);
  assertEquals(isElectedInElection(undefined, 2022), false);
  assertEquals(isElectedInElection([], 2022), false);
});

Deno.test("現任人員頁：卡片不帶屆別也不帶參選紀錄，所以沒有標籤", () => {
  const card = toPoliticianCard({
    politicianId: "p1", name: "甲", party: "無黨籍", electionType: "縣市長", region: "台中市", electionId: 2022,
  } as Parameters<typeof toPoliticianCard>[0]);
  assertEquals(card.elections, undefined);
  const grid = read("../pages/Incumbents.vue").match(/<PoliticianGrid\b[^>]*>/)?.[0] ?? "";
  assert(grid.length > 0, "找不到 PoliticianGrid");
  assertEquals(grid.includes("election-id"), false);
});

Deno.test("守門：卡片照片右上角用這支判斷畫標籤，名字下方不重複標「當選」", () => {
  const grid = read("../pages/election/PoliticianGrid.vue");
  assertStringIncludes(grid, 'v-if="isElectedInElection(politician.elections, electionId)"');
  assertStringIncludes(grid, 'data-testid="elected-badge"');
  assertStringIncludes(grid, "case 'elected': return null");
});
