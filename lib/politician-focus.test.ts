/**
 * 人物頁年度分頁：有哪些分頁、一年一種標示、灰卡條件、網址相容、標題與連結。
 */
import { assert, assertEquals } from "jsr:@std/assert@1";
import {
  defaultTabKey, focusEnabled, focusFallbackNotice, focusTitle, parseElectionParam, policiesOfTab,
  officeWord, politicianLink, resolveTabKey, tabOfElectionParam, tabQuery, UNLABELED_KEY, yearTabs,
} from "./politician-focus.ts";

const TODAY = "2026-12-01";
const dates: Record<number, string> = { 4: "2022-12-18", 2018: "2018-11-24", 2022: "2022-11-26", 2024: "2024-01-13", 2026: "2026-11-28" };
const dateOf = (id: number) => dates[id];
const rec = (electionId: number, candidacyStatus: string) => ({ electionId, candidacyStatus });
const tabsOf = (records: Parameters<typeof yearTabs>[0], policies: Parameters<typeof yearTabs>[1] = [], today = TODAY) => yearTabs(records, policies, dateOf, today);
const brief = (records: Parameters<typeof yearTabs>[0], policies: Parameters<typeof yearTabs>[1] = [], today = TODAY) =>
  tabsOf(records, policies, today).map((t) => `${t.label}:${t.word}${t.notElected ? ":灰" : ""}`);

Deno.test("開關：只有 on 才開", () => {
  assertEquals(focusEnabled("on"), true);
  for (const v of [undefined, "", "off", "true", "1", "ON"]) assertEquals(focusEnabled(v), false);
});

Deno.test("參數解析：只收正整數字串，陣列取第一個", () => {
  assertEquals(parseElectionParam("2022"), 2022);
  assertEquals(parseElectionParam(["2026", "2022"]), 2026);
  for (const v of [undefined, null, "", "abc", "-1", "0", "20.5", "2022abc", "99999999999"]) assertEquals(parseElectionParam(v), null);
});

Deno.test("參選幾場就幾頁，舊的在左；當選（含還沒就任）＝政見，不看就任日", () => {
  assertEquals(brief([rec(2026, "elected"), rec(2022, "elected")]), ["2022:政見", "2026:政見"]);
});

Deno.test("還沒投票、投票日當天、結果未出＝承諾不變灰；落選＝承諾而且變灰", () => {
  assertEquals(brief([rec(2026, "filed")], [], "2026-11-20"), ["2026:承諾"]);
  assertEquals(brief([rec(2026, "elected")], [], "2026-11-28"), ["2026:承諾"]);
  assertEquals(brief([rec(2026, "filed")]), ["2026:承諾"]);
  assertEquals(brief([rec(2022, "elected"), rec(2026, "not_elected")]), ["2022:政見", "2026:承諾:灰"]);
});

Deno.test("退選的屆：有內容才列（承諾、灰），沒內容不列", () => {
  const records = [rec(2022, "elected"), rec(2026, "withdrawn")];
  assertEquals(brief(records), ["2022:政見"]);
  assertEquals(brief(records, [{ electionId: 2026 }]), ["2022:政見", "2026:承諾:灰"]);
});

Deno.test("沒有參選紀錄但有內容的屆照列；沒標屆別的另成最後一頁，不當預設", () => {
  const tabs = tabsOf([rec(2022, "elected")], [{ electionId: 2024 }, { electionId: null }, {}]);
  assertEquals(tabs.map((t) => t.label), ["2022", "2024", "未標屆別"]);
  assertEquals(tabs[1].notElected, false);
  assertEquals(defaultTabKey(tabs), "y:2024");
  assertEquals(policiesOfTab([{ id: 1, electionId: null }, { id: 2 }, { id: 3, electionId: 2022 }], tabs[2]).map((p) => p.id), [1, 2]);
  assertEquals(defaultTabKey(tabsOf([], [{ electionId: null }])), UNLABELED_KEY);
  assertEquals(defaultTabKey([]), "profile");
});

Deno.test("同一年兩場才補月份", () => {
  assertEquals(tabsOf([rec(2022, "not_elected"), rec(4, "elected")]).map((t) => t.label), ["2022/11", "2022/12"]);
});

const two = tabsOf([rec(2022, "elected"), rec(2026, "not_elected")]);

Deno.test("網址：沒帶開最新一屆；?election= 認屆別 id 或年份；亂填落回預設", () => {
  assertEquals(resolveTabKey({}, two, false), "y:2026");
  assertEquals(resolveTabKey({ election: "2022" }, two, false), "y:2022");
  assertEquals(resolveTabKey({ election: "abc" }, two, false), "y:2026");
  const rerun = tabsOf([rec(4, "elected")]);
  assertEquals(tabOfElectionParam("4", rerun)?.key, "y:4");
  assertEquals(tabOfElectionParam("2022", rerun)?.key, "y:4");
});

Deno.test("舊網址相容：?tab=campaign／history／profile／peers 與 #ai-lookup", () => {
  assertEquals(resolveTabKey({ tab: "campaign" }, two, false), "y:2026");
  assertEquals(resolveTabKey({ tab: "history" }, two, false), "y:2022");
  assertEquals(resolveTabKey({ tab: "history", election: "2026" }, two, false), "y:2026");
  assertEquals(resolveTabKey({ tab: "profile", election: "2022" }, two, false), "profile");
  assertEquals(resolveTabKey({ tab: "peers" }, two, true), "peers");
  assertEquals(resolveTabKey({ tab: "peers" }, two, false), "y:2026");
  assertEquals(resolveTabKey({ hash: "#ai-lookup" }, two, false), "profile");
});

Deno.test("換頁寫網址：預設那頁不帶參數；基本資料保留屆別；舊的 source、tab 拿掉", () => {
  const q = { election: "2022", source: "term", tab: "history", x: "1" };
  assertEquals(tabQuery(q, "y:2026", "y:2026"), { x: "1" });
  assertEquals(tabQuery(q, "y:2022", "y:2026"), { x: "1", election: "2022" });
  assertEquals(tabQuery(q, "profile", "y:2026"), { x: "1", election: "2022", tab: "profile" });
  assertEquals(tabQuery({}, "peers", "y:2026"), { tab: "peers" });
  assertEquals(tabQuery({}, UNLABELED_KEY, "y:2026"), { tab: "other" });
});

Deno.test("指定的屆沒有分頁：提示改看哪一頁；有效與沒帶不提示", () => {
  const records = [rec(2022, "elected"), rec(2026, "withdrawn")];
  const tabs = tabsOf(records);
  assertEquals(focusFallbackNotice("2026", tabs, records, dateOf, tabs[0]), "2026 已退選，改顯示 2022 政見");
  assertEquals(focusFallbackNotice("2018", tabs, records, dateOf, tabs[0]), "2018 未參選，改顯示 2022 政見");
  assertEquals(focusFallbackNotice("99", tabs, records, dateOf, tabs[0]), "沒有這一屆的參選紀錄，改顯示 2022 政見");
  assertEquals(focusFallbackNotice("2022", tabs, records, dateOf, tabs[0]), "");
  assertEquals(focusFallbackNotice(undefined, tabs, records, dateOf, tabs[0]), "");
});

Deno.test("標題與連結", () => {
  assertEquals(focusTitle("王小明", two[0]), "王小明（2022 政見）");
  assertEquals(focusTitle("王小明", two[1]), "王小明（2026 承諾）");
  assertEquals(focusTitle("王小明", undefined), "王小明");
  assertEquals(politicianLink("p1", 2022, true), "/politician/p1?election=2022");
  assertEquals(politicianLink("p1", 2022, false), "/politician/p1");
  assertEquals(politicianLink("p1", null, true), "/politician/p1");
});

Deno.test("接線：人物頁年度分頁走開關、卡片帶緞帶與灰卡；其他頁的卡片不帶", async () => {
  const read = (rel: string) => Deno.readTextFile(new URL(`../${rel}`, import.meta.url));
  const panel = await read("components/PoliticianYearPanel.vue");
  assert(/<PolicyCard[^>]*ribbon[^>]*:muted="tab\.notElected"/.test(panel));
  assert(!panel.includes("競選承諾") && !panel.includes("任內提出"), "年度分頁不放小篩選");
  assert(panel.includes('<h3 class="sr-only">{{ heading }}</h3>'), "年度標題只給讀螢幕與搜尋引擎，畫面不顯示");
  const page = await read("pages/PoliticianProfile.vue");
  assert(page.includes("<PoliticianYearPanel"));
  for (const gone of ["PolicyTable", "set-view", "AiLookupInline", "Table2"]) {
    assert(!panel.includes(gone), `年度分頁只有卡片，不放卡片／表格切換：${gone}`);
  }
  const panelUse = page.match(/<PoliticianYearPanel[\s\S]*?\/>/)?.[0] ?? "";
  assert(panelUse.includes(":lookup-state") && !panelUse.includes("campaignView") && !panelUse.includes("set-view"), "人物頁不把檢視方式傳進年度分頁");
  assert(page.includes("<PolicyTable"), "開關關著時的舊分頁仍有表格檢視");
  assert(page.includes("FOCUS_ON && urlReady.value ? focusFallbackNotice("), "開關關著時不出提示");
  assert(!page.includes("focus-bar") && !page.includes("focus-other-terms"));
  for (const f of ["pages/ElectionPage.vue", "pages/Home.vue", "pages/PolicyTracking.vue", "pages/UserProfile.vue"]) {
    assert(!/<PolicyCard[^>]*\s(ribbon|:ribbon|:muted)[\s=>]/.test(await read(f)), f);
  }
});

Deno.test("分頁名＝年份＋那一屆本人參選的職位；沒有參選紀錄只寫年份", () => {
  const tabs = tabsOf([
    { electionId: 2022, electionType: "縣市議員", region: "台中市", candidacyStatus: "elected" },
    { electionId: 2026, electionType: "縣市長", region: "台中市", candidacyStatus: "filed" },
  ], [{ electionId: 2024 }, { electionId: null }]);
  assertEquals(tabs.map((t) => t.label), ["2022 議員", "2024", "2026 市長", "未標屆別"]);
  assertEquals(tabs.map((t) => t.year), ["2022", "2024", "2026", "未標屆別"]);
  // 標題、提示、年份參數都只看年份
  assertEquals(focusTitle("王小明", tabs[2]), "王小明（2026 承諾）");
  assertEquals(focusFallbackNotice("2018", tabs, [], dateOf, tabs[0]), "2018 未參選，改顯示 2022 政見");
  assertEquals(tabOfElectionParam("2026", tabs)?.key, "y:2026");
});

Deno.test("分頁名：同一屆有在選的那一筆決定職位；同一年兩場照樣補月份", () => {
  const same = tabsOf([
    { electionId: 2026, electionType: "縣市長", region: "新竹縣", candidacyStatus: "withdrawn" },
    { electionId: 2026, electionType: "縣市議員", region: "新竹縣", candidacyStatus: "filed" },
  ]);
  assertEquals(same.map((t) => t.label), ["2026 議員"]);
  const rerun = tabsOf([
    { electionId: 2022, electionType: "縣市議員", region: "嘉義市", candidacyStatus: "not_elected" },
    { electionId: 4, electionType: "縣市長", region: "嘉義市", candidacyStatus: "elected" },
  ]);
  assertEquals(rerun.map((t) => t.label), ["2022/11 議員", "2022/12 市長"]);
  // 屆別 id 先比，現任人員頁帶 election=4 就停在重行選舉那一頁
  assertEquals(tabOfElectionParam("4", rerun)?.key, "y:4");
});

Deno.test("職位短稱", () => {
  const cases: Array<[Parameters<typeof officeWord>[0], string]> = [
    [{ electionType: "總統副總統", position: "總統" }, "總統"],
    [{ electionType: "總統副總統", position: "副總統" }, "副總統"],
    [{ electionType: "立法委員", region: "全國" }, "立委"],
    [{ electionType: "縣市長", region: "台南市" }, "市長"],
    [{ electionType: "縣市長", region: "屏東縣" }, "縣長"],
    [{ electionType: "縣市長" }, "縣市長"],
    [{ electionType: "縣市議員", region: "屏東縣" }, "議員"],
    [{ electionType: "鄉鎮市長", subRegion: "大林鎮" }, "鎮長"],
    [{ electionType: "鄉鎮市長", subRegion: "竹田鄉" }, "鄉長"],
    [{ electionType: "鄉鎮市長", subRegion: "屏東市" }, "市長"],
    [{ electionType: "鄉鎮市長" }, "鄉鎮市長"],
    [{ electionType: "直轄市山地原住民區長", subRegion: "桃源區" }, "區長"],
    [{ electionType: "鄉鎮市民代表" }, "代表"],
    [{ electionType: "直轄市山地原住民區民代表" }, "代表"],
    [{ electionType: "村里長", village: "本福村" }, "村長"],
    [{ electionType: "村里長", village: "上雅里" }, "里長"],
    [{ electionType: "村里長" }, "村里長"],
    [{}, ""],
  ];
  for (const [rec, want] of cases) assertEquals(officeWord(rec), want, JSON.stringify(rec));
});
