/**
 * 人物頁依年度分頁換屆：看哪一屆、左欄清單依該屆職位、地方屆輸出不變、中央選舉的稱呼。
 */
import { assert, assertEquals } from "jsr:@std/assert@1";
import { levelCountyLinkGroups, levelTypesOfElection, pledgeLevelRegion } from "./desk-level-groups.ts";
import { personHighlight, recordOfElection, viewedElection } from "./person-election-view.ts";
import { yearTabs } from "./politician-focus.ts";
import { centralElectionName, termTitle } from "./election-wording.ts";
import { electionPath, TAIWAN_COUNTIES } from "./election-regions.ts";

const LOCAL = ["縣市長", "縣市議員", "鄉鎮市長", "鄉鎮市民代表", "村里長"];
const CENTRAL = ["總統副總統", "立法委員"];
const E2024 = { types: CENTRAL, electionDate: "2024-01-13", electionReason: "regular" };
const E2022 = { types: [...LOCAL, "直轄市山地原住民區長", "直轄市山地原住民區民代表"], electionDate: "2022-11-26" };

const dates: Record<number, string> = { 2022: "2022-11-26", 2024: "2024-01-13", 2026: "2026-11-28" };
const records = [
  { electionId: 2022, electionType: "縣市議員", region: "臺中市", candidacyStatus: "elected" },
  { electionId: 2024, electionType: "立法委員", region: "臺中市", candidacyStatus: "elected" },
  { electionId: 2026, electionType: "縣市長", region: "臺中市", candidacyStatus: "not_elected" },
];
const tabs = yearTabs(records, [{ electionId: null }], (id) => dates[id], "2026-12-01");
const view = (activeKey: string, electionParam?: string, recs = records) =>
  viewedElection({ activeKey, electionParam, tabs, records: recs, latest: records[2] });

Deno.test("年度分頁：看那一屆、用本人那一屆的紀錄", () => {
  assertEquals(view("y:2024")?.electionId, 2024);
  assertEquals(view("y:2024")?.record?.electionType, "立法委員");
  assertEquals(view("y:2022")?.record?.electionType, "縣市議員");
});

Deno.test("退路：基本資料看切過來之前那一屆；同選區、未標屆別、開關關著看最新一屆", () => {
  assertEquals(view("profile", "2024")?.electionId, 2024);
  assertEquals(view("profile")?.electionId, 2026);
  assertEquals(view("profile", "abc")?.electionId, 2026);
  assertEquals(view("peers", "2024")?.electionId, 2026);
  assertEquals(view("y:none", "2024")?.electionId, 2026);
  assertEquals(view("")?.electionId, 2026);
  assertEquals(viewedElection({ activeKey: "profile", electionParam: undefined, tabs: [], records: [], latest: undefined }), null);
});

Deno.test("有內容沒有參選紀錄的那一屆：換屆別，不標職位與縣市", () => {
  const v = view("y:2024", undefined, [records[0]]);
  assertEquals(v, { electionId: 2024, record: undefined });
  assertEquals(personHighlight(v!.record, CENTRAL), { type: "", county: "" });
  const items = levelCountyLinkGroups("2024", "", "", CENTRAL).flatMap((g) => g.blocks.flat());
  assertEquals(items.filter((i) => i.active), []);
});

Deno.test("同一屆多筆紀錄：有在選的優先，只剩退選也算", () => {
  const two = [{ electionId: 1, candidacyStatus: "withdrawn", region: "甲" }, { electionId: 1, candidacyStatus: "filed", region: "乙" }];
  assertEquals(recordOfElection(two, 1)?.region, "乙");
  assertEquals(recordOfElection([two[0]], 1)?.region, "甲");
  assertEquals(recordOfElection(two, 9), undefined);
});

Deno.test("層級清單依該屆職位：中央選舉兩項；地方屆、重行選舉、沒有職位清單維持固定五項", () => {
  assertEquals(levelTypesOfElection(CENTRAL), CENTRAL);
  assertEquals(levelTypesOfElection(["立法委員", "總統副總統"]), CENTRAL);
  assertEquals(levelTypesOfElection(["立法委員"]), ["立法委員"]);
  for (const types of [E2022.types, LOCAL, ["縣市長"], [], undefined]) assertEquals(levelTypesOfElection(types), LOCAL);
});

/** 改動前的輸出（層級固定五項、層級連到目前縣市、縣市帶目前層級），逐項寫出來當基準 */
function before(seg: string, type: string, county: string) {
  const labels: Record<string, string> = { 鄉鎮市長: "鄉鎮市區長", 鄉鎮市民代表: "鄉鎮市區民代表" };
  const special = ["台北市", "臺北市", "新北市", "桃園市", "台中市", "臺中市", "台南市", "臺南市", "高雄市"];
  const to = (region: string, tab: string) => electionPath(seg, region === "All" ? null : region) + (tab ? `?tab=${encodeURIComponent(tab)}` : "");
  const label = (t: string) => special.includes(county) && t === "縣市長" ? "直轄市長" : special.includes(county) && t === "縣市議員" ? "直轄市議員" : labels[t] ?? t;
  return [
    { key: "levels", title: "層級", blocks: [LOCAL.map((t) => ({ key: t, label: label(t), active: t === type, dim: false, to: to(county, t) }))] },
    { key: "county", title: "縣市", blocks: [["All", ...TAIWAN_COUNTIES].map((c) => ({ key: c, label: c === "All" ? "全台" : c, active: c === county, dim: undefined, to: to(c, type) }))] },
  ];
}

Deno.test("地方屆（2022、2026、重行選舉）的左欄跟改動前逐項相同", () => {
  const segs = ["2022", "2026", "2022-12-18_rerun_10020"];
  for (const seg of segs) {
    for (const type of ["", ...LOCAL]) {
      for (const county of ["All", ...TAIWAN_COUNTIES]) {
        assertEquals(levelCountyLinkGroups(seg, type, county, levelTypesOfElection(E2022.types)), before(seg, type, county), `${seg} ${type} ${county}`);
        assertEquals(levelCountyLinkGroups(seg, type, county), before(seg, type, county));
      }
    }
  }
});

Deno.test("中央選舉的連結：總統固定全台，停在總統時點縣市改帶立委", () => {
  const items = (type: string, county: string) => levelCountyLinkGroups("2024", type, county, CENTRAL).flatMap((g) => g.blocks.flat());
  const href = (list: ReturnType<typeof items>, key: string) => decodeURIComponent(list.find((i) => i.key === key)!.to!);
  const president = items("總統副總統", "All");
  assertEquals(president.filter((i) => i.active).map((i) => i.key), ["總統副總統", "All"]);
  assertEquals(href(president, "All"), "/election/2024?tab=總統副總統");
  assertEquals(href(president, "高雄市"), "/election/2024/高雄市?tab=立法委員");
  const legislator = items("立法委員", "臺中市".replace("臺", "台"));
  assertEquals(href(legislator, "總統副總統"), "/election/2024?tab=總統副總統");
  assert(href(legislator, "立法委員").endsWith("?tab=立法委員"));
});

Deno.test("承諾頁推層級也吃該屆清單", () => {
  assertEquals(pledgeLevelRegion(records, 2024, null, CENTRAL).type, "立法委員");
  assertEquals(pledgeLevelRegion(records, 2022, null).type, "縣市議員");
});

Deno.test("中央選舉照職位稱呼；地方屆、補選照舊用簡稱", () => {
  assertEquals(termTitle(E2024, "立法委員", "政見", "2024 總統大選"), "2024 立委政見");
  assertEquals(termTitle(E2024, "立法委員", "承諾", "2024 總統大選"), "2024 立委選舉承諾");
  assertEquals(termTitle(E2024, "總統副總統", "政見", "2024 總統大選"), "2024 總統副總統政見");
  assertEquals(termTitle(E2024, "總統副總統", "承諾", "2024 總統大選"), "2024 總統副總統選舉承諾");
  assertEquals(termTitle(E2024, undefined, "政見", "2024 總統大選"), "2024 中央選舉政見");
  assertEquals(termTitle(E2022, "縣市議員", "政見", "2022 九合一選舉"), "2022 九合一選舉政見");
  assertEquals(termTitle({ ...E2024, electionReason: "by_election" }, "立法委員", "承諾", "某補選"), "某補選承諾");
  assertEquals(centralElectionName(undefined, "立法委員"), null);
});

Deno.test("接線：人物頁左欄與頁首麵包屑讀同一個目前屆別，不再固定最新一屆", async () => {
  const page = await Deno.readTextFile(new URL("../pages/PoliticianProfile.vue", import.meta.url));
  assert(page.includes("activeKey: FOCUS_ON ? activeTab.value : ''"));
  assert(/const deskPersonNav = computed\(\(\) => \{\s*const v = viewed\.value/.test(page));
  assert(page.includes("watch([viewCrumbs, villageCrumb, crumbLevelTab]"));
  const nav = await Deno.readTextFile(new URL("../components/DeskExtNav.vue", import.meta.url));
  assert(nav.includes("pledgeElection.value ?? personElection.value ?? routeElection.value ?? getActiveElection()"));
});
