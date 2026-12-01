/**
 * 中央選舉的選舉頁：層級分頁照那一屆的職位、預設分頁、檢視頁籤、立委選區寫法；地方屆的行為不變。
 */
import { assert, assertEquals } from "jsr:@std/assert@1";
import { activeLevelTab, electionScopeText, LEVEL_TAB_TYPES, levelTypesOfElection } from "./desk-level-groups.ts";
import { VIEW_TABS, viewTabsFor } from "./election-view-tabs.ts";
import { groupByDistrict, isFormalDistrict, UNLABELED_DISTRICT } from "./district-grouping.ts";
import { pkLocationLabel } from "./policy-compare.ts";

const CENTRAL = ["總統副總統", "立法委員"];
const LOCAL = ["縣市長", "縣市議員", "鄉鎮市長", "直轄市山地原住民區長", "鄉鎮市民代表", "直轄市山地原住民區民代表", "村里長"];

Deno.test("中央選舉的預設分頁：全台是總統副總統，縣市頁是立法委員；指定的有效分頁照指定", () => {
  const levels = levelTypesOfElection(CENTRAL);
  assertEquals(activeLevelTab(levels, "", "All"), "總統副總統");
  assertEquals(activeLevelTab(levels, "", "台中市"), "立法委員");
  assertEquals(activeLevelTab(levels, "總統副總統", "台中市"), "總統副總統");
  assertEquals(activeLevelTab(levels, "立法委員", "All"), "立法委員");
});

Deno.test("記住的地方分頁在中央選舉不生效", () => {
  for (const saved of LEVEL_TAB_TYPES) {
    assertEquals(activeLevelTab(levelTypesOfElection(CENTRAL), saved, "All"), "總統副總統");
    assertEquals(activeLevelTab(levelTypesOfElection(CENTRAL), saved, "台中市"), "立法委員");
  }
});

Deno.test("地方屆的預設分頁照舊：指定的有效就用，否則第一個（縣市長）", () => {
  for (const types of [LOCAL, ["縣市長"]]) {
    const levels = levelTypesOfElection(types);
    for (const region of ["All", "台中市"]) {
      assertEquals(activeLevelTab(levels, "", region), "縣市長");
      assertEquals(activeLevelTab(levels, "立法委員", region), "縣市長");
      for (const t of LEVEL_TAB_TYPES) assertEquals(activeLevelTab(levels, t, region), t);
    }
  }
});

Deno.test("檢視頁籤：中央選舉沒有串聯，地方屆四個照舊", () => {
  assertEquals(viewTabsFor(CENTRAL).map((v) => v.key), ["politicians", "pledges", "comparison"]);
  for (const types of [LOCAL, ["縣市長"], [], undefined]) assertEquals(viewTabsFor(types), VIEW_TABS);
});

Deno.test("頁面摘要照那一屆的職位寫", () => {
  assertEquals(electionScopeText(CENTRAL), "總統副總統、立法委員，依縣市與選區查看");
  assertEquals(electionScopeText(["縣市長"]), "縣市長，依縣市查看");
  assert(!/總統|立委|立法委員/.test(electionScopeText(LOCAL)));
});

Deno.test("立委選區：縣市＋第NN選區與單寫第NN選區都認得，其他收進選區待補", () => {
  for (const ok of ["臺北市第01選區", "第07選區", "不分區"]) assert(isFormalDistrict(ok, "立法委員"), ok);
  assertEquals(isFormalDistrict("第01選舉區", "立法委員"), false);
  assertEquals(isFormalDistrict("第01選區", "縣市議員"), false);
  const groups = groupByDistrict([{ subRegion: "臺中市第10選區" }, { subRegion: "臺中市第02選區" }, { subRegion: "大里區" }], "立法委員");
  assertEquals(groups.map((g) => g.district), ["臺中市第02選區", "臺中市第10選區", UNLABELED_DISTRICT]);
});

Deno.test("PK 挑哪一場：總統副總統全國一場，不吃上一個分頁留下的選區；立委照選區晶片", () => {
  const loc = { village: "All", subRegion: "All", districtLabel: "臺中市第07選區" };
  assertEquals(pkLocationLabel("總統副總統", loc), "");
  assertEquals(pkLocationLabel("立法委員", loc), "臺中市第07選區");
});

Deno.test("接線：選舉頁的分頁與頁籤讀那一屆的職位，不寫死地方五個", async () => {
  const read = (rel: string) => Deno.readTextFile(new URL(`../${rel}`, import.meta.url));
  const page = await read("pages/ElectionPage.vue");
  assert(!page.includes("MOBILE_TAB_TYPES") && !page.includes("LEVEL_TAB_TYPES"));
  assert(page.includes("activeLevelTab(levelTabTypes.value, mobileTab.value, selectedRegion.value)"));
  assert(page.includes("viewTabsFor(election.value?.types)"));
  assert((await read("components/ElectionHero.vue")).includes("viewTabsFor(props.election.types)"));
  assert((await read("components/DeskExtNav.vue")).includes("viewTabsFor(e.types)"));
});
