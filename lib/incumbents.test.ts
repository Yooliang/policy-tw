import { assertEquals } from "jsr:@std/assert@1";
import {
  filterIncumbents, groupByLevel, incumbentsEnabled, incumbentsNavItem, incumbentsRouteMode, incumbentTitle,
  levelLabelOf, mapIncumbentRow, parseLevel, sortIncumbents, toPoliticianCard, countIncumbents,
  incumbentRowsToShow, incumbentLinkQuery, INCUMBENT_LEVELS, INCUMBENT_PREVIEW_TYPES,
  type IncumbentRow, type RawIncumbentRow,
} from "./incumbents.ts";
import { sectionTabsFor, MOBILE_SECTION_TABS, policyExtraTabs } from "./mobile-section-tabs.ts";
import { officeTitles } from "./politician-office.ts";

const row = (o: Partial<IncumbentRow> & { name: string }): IncumbentRow => ({
  politicianId: `id-${o.name}`, party: "無", electionType: "縣市長", region: "台北市", startDate: "2022-12-25", ...o,
});
const ROWS: IncumbentRow[] = [
  row({ name: "甲", electionType: "縣市議員", region: "高雄市" }),
  row({ name: "乙", electionType: "縣市長", region: "高雄市" }),
  row({ name: "丙", electionType: "縣市長", region: "台北市" }),
  row({ name: "丁", electionType: "鄉鎮市長", region: "嘉義縣", subRegion: "大林鎮" }),
  row({ name: "戊", electionType: "直轄市山地原住民區長", region: "高雄市", subRegion: "桃源區" }),
  row({ name: "己", electionType: "村里長", region: "台北市" }), // 這一頁不列
  row({ name: "庚", electionType: "縣市議員", region: "台北市" }),
];

Deno.test("開關：只有 on 才開，預設（沒設、空字串、其他字）都是關", () => {
  assertEquals(incumbentsEnabled("on"), true);
  assertEquals(incumbentsEnabled(" ON "), true);
  assertEquals(incumbentsEnabled(undefined), false);
  assertEquals(incumbentsEnabled(""), false);
  assertEquals(incumbentsEnabled("off"), false);
  assertEquals(incumbentsEnabled("true"), false);
});

Deno.test("開關關時：路由導回政見頁、選單與頁籤都不出現", () => {
  assertEquals(incumbentsRouteMode(false), "redirect");
  assertEquals(incumbentsRouteMode(true), "page");
  assertEquals(incumbentsNavItem(false), null);
  assertEquals(incumbentsNavItem(true)?.to, "/incumbents");
  assertEquals(policyExtraTabs(false), []);
  // 測試環境沒有建置變數＝關：政見頁籤維持原樣，/incumbents 不在任何頁籤上
  assertEquals(MOBILE_SECTION_TABS[0].map((t) => t.key), ["tracking", "analysis", "mine", "regional-data"]);
  assertEquals(sectionTabsFor("/incumbents", {}), null);
});

Deno.test("開關開時：頁籤在「我的關注」之後、「數據分佈」之前", () => {
  assertEquals(policyExtraTabs(true).map((t) => t.label), ["現任人員"]);
});

Deno.test("層級對照：六種收、村里長與民代表不收", () => {
  assertEquals(levelLabelOf("總統副總統"), "總統副總統");
  assertEquals(levelLabelOf("立法委員"), "立法委員");
  assertEquals(levelLabelOf("縣市長"), "縣市長");
  assertEquals(levelLabelOf("縣市議員"), "議員");
  assertEquals(levelLabelOf("鄉鎮市長"), "鄉鎮市長");
  assertEquals(levelLabelOf("直轄市山地原住民區長"), "區長");
  assertEquals(levelLabelOf("村里長"), undefined);
  assertEquals(levelLabelOf("鄉鎮市民代表"), undefined);
  assertEquals(levelLabelOf("直轄市山地原住民區民代表"), undefined);
  assertEquals(levelLabelOf(undefined), undefined);
});

Deno.test("篩選：縣市、層級、兩者疊加；村里長永遠不留", () => {
  const names = (rs: IncumbentRow[]) => rs.map((r) => r.name);
  assertEquals(names(filterIncumbents(ROWS, { region: "All", level: "All" })), ["甲", "乙", "丙", "丁", "戊", "庚"]);
  assertEquals(names(filterIncumbents(ROWS, { region: "高雄市", level: "All" })), ["甲", "乙", "戊"]);
  assertEquals(names(filterIncumbents(ROWS, { region: "All", level: "縣市長" })), ["乙", "丙"]);
  assertEquals(names(filterIncumbents(ROWS, { region: "台北市", level: "議員" })), ["庚"]);
  assertEquals(names(filterIncumbents(ROWS, { region: "高雄市", level: "區長" })), ["戊"]);
  // 「臺」「台」寫法都認
  assertEquals(names(filterIncumbents(ROWS, { region: "臺北市", level: "縣市長" })), ["丙"]);
  // 不認得的層級＝沒有結果，不是悄悄變全部
  assertEquals(filterIncumbents(ROWS, { region: "All", level: "不存在" }), []);
});

Deno.test("人數：方塊格上的數字跟篩選一致", () => {
  assertEquals(countIncumbents(ROWS, { region: "All", level: "All" }), 6);
  assertEquals(countIncumbents(ROWS, { region: "高雄市", level: "議員" }), 1);
});

Deno.test("排序與分組：層級由上到下、縣市六都在前、同層按鄉鎮與姓名；不改原陣列", () => {
  const before = ROWS.map((r) => r.name).join();
  const sorted = sortIncumbents(ROWS);
  assertEquals(ROWS.map((r) => r.name).join(), before);
  assertEquals(sorted.map((r) => r.name), ["丙", "乙", "庚", "甲", "丁", "戊", "己"]);
  assertEquals(groupByLevel(sortIncumbents(filterIncumbents(ROWS, { region: "All", level: "All" }))).map((g) => `${g.label}:${g.rows.length}`), ["縣市長:2", "議員:2", "鄉鎮市長:1", "區長:1"]);
});

Deno.test("職稱：沿用全站組法", () => {
  assertEquals(incumbentTitle(row({ name: "x", electionType: "縣市長", region: "台北市" })), "台北市長");
  assertEquals(incumbentTitle(row({ name: "x", electionType: "縣市議員", region: "高雄市" })), "高雄市議員");
  assertEquals(incumbentTitle(row({ name: "x", electionType: "鄉鎮市長", region: "嘉義縣", subRegion: "大林鎮" })), "大林鎮長");
  assertEquals(incumbentTitle(row({ name: "x", electionType: "直轄市山地原住民區長", region: "高雄市", subRegion: "桃源區" })), "桃源區長");
});

Deno.test("轉成人物卡：卡片上的「現任 …」職稱讀得出來", () => {
  const card = toPoliticianCard(row({ name: "丁", electionType: "鄉鎮市長", region: "嘉義縣", subRegion: "大林鎮", avatarUrl: "https://x/y.jpg", electionId: 2022 }));
  assertEquals(card.id, "id-丁");
  assertEquals(card.avatarUrl, "https://x/y.jpg");
  assertEquals(officeTitles(card.offices), ["大林鎮長"]);
  const noPhoto = toPoliticianCard(row({ name: "乙" }));
  assertEquals("avatarUrl" in noPhoto, false);
});

Deno.test("資料列轉換：空值不長出空欄位、地名正規化", () => {
  const raw: RawIncumbentRow = { politician_id: "u1", name: "某人", avatar_url: null, party: null, election_type: "縣市長", region: "臺南市", sub_region: null, start_date: "2022-12-25", election_id: null };
  const m = mapIncumbentRow(raw);
  assertEquals(m.region, "台南市");
  assertEquals(m.party, "");
  assertEquals("avatarUrl" in m, false);
  assertEquals("subRegion" in m, false);
  assertEquals("electionId" in m, false);
});

Deno.test("預渲染帶的是畫面最上面連續的幾組（總統副總統、立委、縣市長）", () => {
  assertEquals([...INCUMBENT_PREVIEW_TYPES], ["總統副總統", "立法委員", "縣市長"]);
  assertEquals(INCUMBENT_LEVELS.slice(0, INCUMBENT_PREVIEW_TYPES.length).map((l) => l.electionType), [...INCUMBENT_PREVIEW_TYPES]);
});

Deno.test("畫哪些列：整份讀到前畫預渲染那一組（照畫面順序），讀到後換整份；整份是空的就是空的", () => {
  const preview = [row({ name: "乙", region: "高雄市" }), row({ name: "丙", region: "台北市" })];
  assertEquals(incumbentRowsToShow(null, preview).map((r) => r.name), ["丙", "乙"]);
  assertEquals(preview.map((r) => r.name), ["乙", "丙"]); // 不改傳入的陣列
  assertEquals(incumbentRowsToShow(null, null), []); // 站內換頁進來沒有快照＝照舊只有骨架
  assertEquals(incumbentRowsToShow(ROWS, preview).length, ROWS.length);
  assertEquals(incumbentRowsToShow([], preview), []);
});

Deno.test("預渲染接線：開關開著才撈首屏名單、/incumbents 的切片帶它、頁面讀它", () => {
  const read = (p: string) => Deno.readTextFileSync(new URL(p, import.meta.url));
  const server = read("./ssg/server-data.ts");
  assertEquals(server.includes("INCUMBENTS_ON ? await loadIncumbentsForPrerender() : null"), true);
  assertEquals(/case 'incumbents':[\s\S]{0,200}incumbentsPreview: full\.incumbentsPreview/.test(read("./ssg/page-data.ts")), true);
  assertEquals(read("../composables/useSupabase.ts").includes("incumbentsPreview.value = snapshot.incumbentsPreview ?? null"), true);
  assertEquals(read("../pages/Incumbents.vue").includes("incumbentRowsToShow(rows.value, incumbentsPreview.value)"), true);
});

Deno.test("網址 ?level=：只收四種層級，其他退回全部", () => {
  assertEquals(parseLevel("議員"), "議員");
  assertEquals(parseLevel("All"), "All");
  assertEquals(parseLevel("村里長"), "All");
  assertEquals(parseLevel(undefined), "All");
});

const central: IncumbentRow[] = [
  row({ name: "蕭副", electionType: "總統副總統", region: "全國", position: "副總統候選人", electionId: 2024 }),
  row({ name: "賴正", electionType: "總統副總統", region: "全國", position: "總統候選人", electionId: 2024 }),
  row({ name: "原", electionType: "立法委員", region: "全國", subRegion: "平地原住民", electionId: 2024 }),
  row({ name: "中二", electionType: "立法委員", region: "台中市", subRegion: "臺中市第02選區", electionId: 2024 }),
  row({ name: "中一", electionType: "立法委員", region: "台中市", subRegion: "臺中市第01選區", electionId: 2024 }),
  row({ name: "市長", electionType: "縣市長", region: "台中市", electionId: 2022 }),
];

Deno.test("中央兩層：排在縣市長之前、正位在副位前、全國的立委排在各縣市之後", () => {
  assertEquals(sortIncumbents([...central].reverse()).map((r) => r.name), ["賴正", "蕭副", "中一", "中二", "原", "市長"]);
  assertEquals(groupByLevel(sortIncumbents(central)).map((g) => g.label), ["總統副總統", "立法委員", "縣市長"]);
  assertEquals(parseLevel("立法委員"), "立法委員");
  assertEquals(parseLevel("總統副總統"), "總統副總統");
});

Deno.test("中央兩層：選了縣市只列該縣市的區域立委，總統副總統與全國的立委不列", () => {
  assertEquals(filterIncumbents(central, { region: "台中市", level: "立法委員" }).map((r) => r.name), ["中二", "中一"]);
  assertEquals(filterIncumbents(central, { region: "台中市", level: "總統副總統" }), []);
  assertEquals(countIncumbents(central, { region: "All", level: "立法委員" }), 3);
});

Deno.test("中央兩層的職稱：副總統不寫成總統、原住民立委不寫成不分區", () => {
  const title = (name: string) => officeTitles(toPoliticianCard(central.find((r) => r.name === name)!).offices);
  assertEquals(title("賴正"), ["總統"]);
  assertEquals(title("蕭副"), ["副總統"]);
  assertEquals(title("中一"), ["台中市立委"]);
  assertEquals(title("原"), ["平地原住民立委"]);
  assertEquals(incumbentTitle(central[0]), "副總統");
  assertEquals(incumbentTitle(row({ name: "x", electionType: "立法委員", region: "全國", subRegion: "不分區" })), "不分區立委");
});

Deno.test("點進人物頁：帶他現任任期那一屆；不知道哪一屆就不帶", () => {
  assertEquals(incumbentLinkQuery(toPoliticianCard(central[0])), "election=2024");
  assertEquals(incumbentLinkQuery(toPoliticianCard(row({ name: "x", electionId: 4 }))), "election=4");
  assertEquals(incumbentLinkQuery(toPoliticianCard(row({ name: "x" }))), "");
  const page = Deno.readTextFileSync(new URL("../pages/Incumbents.vue", import.meta.url));
  assertEquals(page.includes(':link-query="incumbentLinkQuery"'), true);
});

Deno.test("舊視圖（沒有 position 欄）也讀得動", () => {
  const raw: RawIncumbentRow = { politician_id: "u1", name: "某人", avatar_url: null, party: "無", election_type: "縣市長", region: "台南市", sub_region: null, start_date: "2022-12-25", election_id: 2022 };
  assertEquals("position" in mapIncumbentRow(raw), false);
  assertEquals(mapIncumbentRow({ ...raw, position: "副總統候選人" }).position, "副總統候選人");
  assertEquals(Deno.readTextFileSync(new URL("./incumbents-load.ts", import.meta.url)).includes("const COLUMNS = '*'"), true);
});

Deno.test("視圖收的職位跟前端層級一致，security_invoker 照舊", () => {
  const sql = Deno.readTextFileSync(new URL("../supabase/migrations/20261201060000_incumbents_central.sql", import.meta.url));
  const list = sql.match(/o\.election_type IN \(([^)]*)\)/)?.[1] ?? "";
  assertEquals([...list.matchAll(/'([^']+)'/g)].map((m) => m[1]), INCUMBENT_LEVELS.map((l) => l.electionType));
  assertEquals(sql.includes("ALTER VIEW incumbent_cards SET (security_invoker = on);"), true);
  assertEquals(sql.includes("GRANT SELECT ON incumbent_cards TO anon, authenticated;"), true);
});
