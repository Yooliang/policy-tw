import { assert, assertEquals } from "jsr:@std/assert@1";
import { RIBBON_BACKGROUNDS, RIBBON_MUTED, RIBBON_NO_TERM, ribbonAssignments, ribbonStyle, ribbonYearOf } from "./ribbon-colors.ts";

const ids = Array.from({ length: 1800 }, (_, i) => `${i.toString(16).padStart(8, "0")}-1111-4222-8333-${(i * 7919).toString(16).padStart(12, "0")}`);

Deno.test("緞帶 18 款，彼此不同、每款底層不透明", () => {
  assertEquals(RIBBON_BACKGROUNDS.length, 18);
  assertEquals(new Set(RIBBON_BACKGROUNDS).size, 18);
  for (const bg of RIBBON_BACKGROUNDS) {
    assert(bg.startsWith("linear-gradient(") || /,#[0-9a-f]{6}$/.test(bg), bg);
    assert(!bg.includes(";"), bg);
  }
});

Deno.test("用 in oklab 的款式先給一般漸變再覆蓋；其餘只宣告一次", () => {
  for (const bg of RIBBON_BACKGROUNDS) {
    const declared = ribbonStyle(bg).split(";");
    assertEquals(declared.at(-1), `background:${bg}`);
    assertEquals(declared.length, bg.includes(" in oklab") ? 2 : 1);
    assert(!declared[0].includes("oklab"), declared[0]);
  }
  assertEquals(ribbonStyle(RIBBON_MUTED), "background:#475569");
});

Deno.test("分頁年份：投票日優先；舊三屆用 id；其他不猜；沒標屆別另一個", () => {
  assertEquals(ribbonYearOf(4, "2022-12-18"), "2022");
  assertEquals(ribbonYearOf(2026, undefined), "2026");
  assertEquals(ribbonYearOf(4, null), "e4");
  assertEquals(ribbonYearOf(null), RIBBON_NO_TERM);
});

Deno.test("穩定：固定的人與年份永遠同一款（改雜湊會讓全站換色，要刻意改這裡）", () => {
  const got = [...ribbonAssignments("00000000-0000-4000-8000-000000000001", ["2022", "2026"])];
  assertEquals(got, [...ribbonAssignments("00000000-0000-4000-8000-000000000001", ["2022", "2026"])]);
  for (const [, v] of got) assert(Number.isInteger(v) && v >= 0 && v < 18);
});

Deno.test("同人同年一致：傳入順序、重複年份（同年兩場）不影響", () => {
  for (const id of ids.slice(0, 200)) {
    const a = ribbonAssignments(id, ["2022", "2024", "2026"]);
    const b = ribbonAssignments(id, ["2026", "2022", "2024", "2022"]);
    assertEquals([...a], [...b]);
  }
});

Deno.test("同人不同年份一定不同款；之後多出新年度或未標屆別，舊年度不換", () => {
  const years = ["2014", "2016", "2018", "2020", "2022", "2024", "2026"];
  for (const id of ids) {
    const all = ribbonAssignments(id, [...years, "e4", RIBBON_NO_TERM]);
    assertEquals(new Set(all.values()).size, all.size, id);
    const before = ribbonAssignments(id, years.slice(0, 5));
    for (const [year, v] of before) assertEquals(all.get(year), v, `${id} ${year}`);
  }
});

Deno.test("撞款往後挪一款", () => {
  const alone = (id: string, y: string) => ribbonAssignments(id, [y]).get(y)!;
  const clash = ids.find((id) => alone(id, "2022") === alone(id, "2026"));
  assert(clash, "樣本裡要有撞款的人");
  const both = ribbonAssignments(clash, ["2022", "2026"]);
  assertEquals(both.get("2026"), (both.get("2022")! + 1) % 18);
});

Deno.test("分佈：每一款在大量人物間用量相近", () => {
  for (const year of ["2022", "2026"]) {
    const count = ids.reduce<number[]>((acc, id) => {
      const v = ribbonAssignments(id, [year]).get(year)!;
      return acc.map((n, i) => (i === v ? n + 1 : n));
    }, Array(18).fill(0));
    // 平均每款 100 人
    for (const n of count) assert(n > 65 && n < 135, `${year} ${count.join(",")}`);
  }
});
