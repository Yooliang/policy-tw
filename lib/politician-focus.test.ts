/**
 * 人物頁依屆別切換焦點（?election=）：參數有效／無效／不帶、切換列的字、其他屆收成一行、連結與標題。
 */
import { assertEquals } from "jsr:@std/assert@1";
import {
  defaultFocusId, focusChips, focusEnabled, focusLabel, focusTitle, foldedFromFocus, isExplicitFocus,
  keepInFocus, otherTermSummaries, parseElectionParam, politicianLink, resolveFocusId,
} from "./politician-focus.ts";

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

Deno.test("其他屆摘要：只收有標屆別且不是焦點的；任內講政見、競選講承諾；沒標屆別的不收", () => {
  const ps = [
    { electionId: 2026 }, { electionId: 2026 }, { electionId: 2022 }, { electionId: null }, {},
  ];
  assertEquals(otherTermSummaries(ps, 2022, records), [{ electionId: 2026, count: 2, text: "另有 2026 競選承諾 2 條" }]);
  assertEquals(otherTermSummaries(ps, 2026, records), [{ electionId: 2022, count: 1, text: "另有 2022 任內政見 1 條" }]);
  assertEquals(otherTermSummaries([], 2022, records), []);
});

Deno.test("主列與收起的互補；沒有焦點時全留", () => {
  const ps = [{ id: "a", electionId: 2022 }, { id: "b", electionId: 2026 }, { id: "c", electionId: null }];
  assertEquals(keepInFocus(ps, 2022).map((p) => p.id), ["a", "c"]);
  assertEquals(foldedFromFocus(ps, 2022).map((p) => p.id), ["b"]);
  assertEquals(keepInFocus(ps, null).length, 3);
  assertEquals(foldedFromFocus(ps, null), []);
});

Deno.test("標題與連結", () => {
  assertEquals(focusTitle("王小明", records[0]), "王小明（2022 任內）");
  assertEquals(focusTitle("王小明", undefined), "王小明");
  assertEquals(politicianLink("p1", 2022, true), "/politician/p1?election=2022");
  assertEquals(politicianLink("p1", 2022, false), "/politician/p1");
  assertEquals(politicianLink("p1", null, true), "/politician/p1");
});
