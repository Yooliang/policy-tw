/**
 * 人物頁依屆別切換焦點（?election=）：參數有效／無效／不帶、切換列的字（就任前寫「當選」）、主列過濾、連結與標題。
 */
import { assertEquals } from "jsr:@std/assert@1";
import {
  defaultFocusId, focusChips, focusEnabled, focusLabel, focusTitle, isExplicitFocus,
  keepInFocus, focusFallbackNotice, parseElectionParam, politicianLink, resolveFocusId,
} from "./politician-focus.ts";
import { taipeiToday } from "./policy-stage.ts";

// 2022 當選（現任）、2026 參選
const records = [
  { electionId: 2022, electionDate: "2022-11-26", candidacyStatus: "elected" },
  { electionId: 2026, electionDate: "2026-11-28", candidacyStatus: "filed" },
];
const offices = [{ electionId: 2022, electionDate: "2022-11-26" }];

Deno.test("開關：只有 on 才開", () => {
  assertEquals(focusEnabled("on"), true);
  for (const v of [undefined, "", "off", "true", "1", "ON"]) assertEquals(focusEnabled(v), false);
});

Deno.test("參數解析：只收正整數字串，陣列取第一個", () => {
  assertEquals(parseElectionParam("2022"), 2022);
  assertEquals(parseElectionParam(["2026", "2022"]), 2026);
  for (const v of [undefined, null, "", "abc", "-1", "0", "20.5", "2022abc", "99999999999"]) assertEquals(parseElectionParam(v), null);
});

Deno.test("沒帶參數：現職那一屆（有開著任期）", () => {
  assertEquals(resolveFocusId(undefined, records, offices), 2022);
});

Deno.test("沒帶參數、沒有開著的任期：最近一屆", () => {
  assertEquals(resolveFocusId(undefined, records, []), 2026);
  assertEquals(defaultFocusId([], offices), null);
});

Deno.test("參數有效：用參數；參數是沒參選過的屆或亂填：退回預設", () => {
  assertEquals(resolveFocusId("2026", records, offices), 2026);
  assertEquals(resolveFocusId("2018", records, offices), 2022);
  assertEquals(resolveFocusId("abc", records, offices), 2022);
  assertEquals(isExplicitFocus("2026", records), true);
  assertEquals(isExplicitFocus("2018", records), false);
  assertEquals(isExplicitFocus(undefined, records), false);
});

Deno.test("任期的屆別不在參選紀錄裡就不當預設", () => {
  assertEquals(defaultFocusId(records, [{ electionId: 1999 }]), 2026);
});

Deno.test("切換列文字：當選過＝任內、其餘＝競選；舊的在左；預設那屆有任期標現職、不帶參數", () => {
  assertEquals(focusLabel(records[0]), "2022 任內");
  assertEquals(focusLabel(records[1]), "2026 競選");
  const chips = focusChips(records, offices, 2022);
  assertEquals(chips.map((c) => c.label), ["2022 任內", "2026 競選"]);
  assertEquals(chips.map((c) => c.active), [true, false]);
  assertEquals(chips.map((c) => c.current), [true, false]);
  assertEquals(chips.map((c) => c.param), [undefined, "2026"]);
});

Deno.test("切換列：只有一屆不出；沒有任期時最近一屆是預設且不標現職", () => {
  assertEquals(focusChips([records[1]], [], 2026), []);
  const chips = focusChips(records, [], 2026);
  assertEquals(chips.map((c) => c.current), [false, false]);
  assertEquals(chips.map((c) => c.param), ["2022", undefined]);
});

// 2026 當選、任期 12-25 才開始（今天 12-01 的情形）
const won2026 = [records[0], { electionId: 2026, electionDate: "2026-11-28", candidacyStatus: "elected", electionType: "縣市長" }];

Deno.test("當選但任期還沒開始：寫「當選」；就任前一天還是、當天起寫「任內」", () => {
  assertEquals(focusLabel(won2026[1], { today: "2026-12-01" }), "2026 當選");
  assertEquals(focusLabel(won2026[1], { today: "2026-12-24" }), "2026 當選");
  assertEquals(focusLabel(won2026[1], { today: "2026-12-25" }), "2026 任內");
  assertEquals(focusLabel(won2026[0], { today: "2026-12-01" }), "2022 任內");
});

Deno.test("跨日看台北時間：UTC 12-24 16:00 起就是就任日", () => {
  assertEquals(focusLabel(won2026[1], { today: taipeiToday(new Date("2026-12-24T15:59:59Z")) }), "2026 當選");
  assertEquals(focusLabel(won2026[1], { today: taipeiToday(new Date("2026-12-24T16:00:00Z")) }), "2026 任內");
});

Deno.test("任期開始日看選舉別：立委 2/1、總統 5/20；沒有投票日用年份屆別 id 推", () => {
  const legislator = { electionId: 2024, electionDate: "2024-01-13", candidacyStatus: "elected", electionType: "立法委員" };
  assertEquals(focusLabel(legislator, { today: "2024-01-31" }), "2024 當選");
  assertEquals(focusLabel(legislator, { today: "2024-02-01" }), "2024 任內");
  const president = { electionId: 2024, electionDate: "2024-01-13", candidacyStatus: "elected", position: "總統副總統" };
  assertEquals(focusLabel(president, { today: "2024-05-19" }), "2024 當選");
  assertEquals(focusLabel(president, { today: "2024-05-20" }), "2024 任內");
  assertEquals(focusLabel({ electionId: 2022, candidacyStatus: "elected" }, { today: "2026-12-01" }), "2022 任內");
});

Deno.test("本人現任公職裡已有那一屆（補選當選即就任）：寫「任內」", () => {
  const byElection = { electionId: 7, electionDate: "2026-03-01", candidacyStatus: "elected", electionType: "鄉鎮市長" };
  assertEquals(focusLabel(byElection, { today: "2026-12-01" }), "2026 當選");
  assertEquals(focusLabel(byElection, { today: "2026-12-01", offices: [{ electionId: 7 }] }), "2026 任內");
});

Deno.test("切換列、提示、標題同一套：就任前寫「當選」、就任當天翻成「任內」", () => {
  assertEquals(focusChips(won2026, offices, 2022, [], "2026-12-24").map((c) => c.label), ["2022 任內", "2026 當選"]);
  assertEquals(focusChips(won2026, offices, 2022, [], "2026-12-25").map((c) => c.label), ["2022 任內", "2026 任內"]);
  assertEquals(focusTitle("王小明", won2026[1], { today: "2026-12-24" }), "王小明（2026 當選）");
  assertEquals(focusTitle("王小明", won2026[1], { today: "2026-12-25" }), "王小明（2026 任內）");
  assertEquals(
    focusFallbackNotice("2018", [won2026[1]], [{ electionId: 2018, electionDate: "2018-11-24" }], 2026, { today: "2026-12-01" }),
    "2018 未參選，改顯示 2026 當選",
  );
});

Deno.test("主列只留焦點屆與沒標屆別的；沒有焦點時全留", () => {
  const ps = [{ id: "a", electionId: 2022 }, { id: "b", electionId: 2026 }, { id: "c", electionId: null }];
  assertEquals(keepInFocus(ps, 2022).map((p) => p.id), ["a", "c"]);
  assertEquals(keepInFocus(ps, null).length, 3);
});

Deno.test("標題與連結", () => {
  assertEquals(focusTitle("王小明", records[0]), "王小明（2022 任內）");
  assertEquals(focusTitle("王小明", undefined), "王小明");
  assertEquals(politicianLink("p1", 2022, true), "/politician/p1?election=2022");
  assertEquals(politicianLink("p1", 2022, false), "/politician/p1");
  assertEquals(politicianLink("p1", null, true), "/politician/p1");
});

// 已知的定期改選：2018、2022、2026；他 2022 當選、2026 沒參選
const known = [
  { electionId: 2018, electionDate: "2018-11-24" },
  { electionId: 2024, electionDate: "2024-01-13" },
  { electionId: 2022, electionDate: "2022-11-26" },
  { electionId: 2026, electionDate: "2026-11-28" },
];
const only2022 = [records[0]];

Deno.test("沒參選那屆：切換列仍佔位，寫「2026 未參選」，灰色不可點；比他最早參選還早、或不同四年週期（2024）的屆不佔位", () => {
  const chips = focusChips(only2022, offices, 2022, known);
  assertEquals(chips.map((c) => c.label), ["2022 任內", "2026 未參選"]);
  assertEquals(chips.map((c) => c.disabled), [false, true]);
  assertEquals(chips[1].param, undefined);
});

Deno.test("退選那屆：寫「2026 已退選」、不可點、不當預設", () => {
  const withdrawn = [records[0], { electionId: 2026, electionDate: "2026-11-28", candidacyStatus: "withdrawn" }];
  const chips = focusChips(withdrawn, offices, 2022, known);
  assertEquals(chips.map((c) => c.label), ["2022 任內", "2026 已退選"]);
  assertEquals(chips.map((c) => c.disabled), [false, true]);
  assertEquals(resolveFocusId("2026", withdrawn, offices), 2022);
  assertEquals(defaultFocusId([withdrawn[1]], []), 2026); // 全都退選才退回看紀錄本身
  assertEquals(isExplicitFocus("2026", withdrawn), false);
});

Deno.test("沒參選那屆帶參數：退回現職並給提示；有效參數與沒帶不出提示", () => {
  assertEquals(resolveFocusId("2026", only2022, offices), 2022);
  assertEquals(focusFallbackNotice("2026", only2022, known, 2022), "2026 未參選，改顯示 2022 任內");
  assertEquals(focusFallbackNotice("2022", only2022, known, 2022), "");
  assertEquals(focusFallbackNotice(undefined, only2022, known, 2022), "");
  assertEquals(focusFallbackNotice("1999", only2022, known, 2022), "沒有這一屆的參選紀錄，改顯示 2022 任內");
  const withdrawn = [records[0], { electionId: 2026, electionDate: "2026-11-28", candidacyStatus: "withdrawn" }];
  assertEquals(focusFallbackNotice("2026", withdrawn, known, 2022), "2026 已退選，改顯示 2022 任內");
});
