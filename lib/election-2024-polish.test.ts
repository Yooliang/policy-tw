/**
 * 總統副總統＋立法委員那一屆（2024）的顯示（2026-12-01）：
 *   1. 屆別簡稱叫「2024 總統立委選舉」，只在讀取端轉、不動資料庫；
 *   2. 副總統的現任職稱是「副總統」（任期列分不出正副，從同一屆參選紀錄補）；
 *   3. 總統副總統清單同組相鄰、號次小的在前、正位在副位前；
 *   4. 立委卡的地區行不重複印縣市；
 *   5. 卡片照片載入失敗退回預設圖。
 */
import { assert, assertEquals, assertStringIncludes } from "jsr:@std/assert@1";
import { displayElectionShortName } from "./election-wording.ts";
import { participationLabel } from "./participation-label.ts";
import { officeTitles, withOfficePosition } from "./politician-office.ts";
import { orderPresidentTickets } from "./ballot-number.ts";
import { cardAreaText } from "./election-area.ts";

const read = (rel: string) => Deno.readTextFileSync(new URL(rel, import.meta.url));

const JOINT = { types: ["總統副總統", "立法委員"], electionDate: "2024-01-13", electionReason: "regular" };

Deno.test("合辦總統副總統與立委的定期選舉叫「總統立委選舉」", () => {
  assertEquals(displayElectionShortName(JOINT, "2024 總統大選"), "2024 總統立委選舉");
  assertEquals(displayElectionShortName({ ...JOINT, electionReason: undefined }, "2024 總統大選"), "2024 總統立委選舉");
});

Deno.test("地方屆、只選一種中央職位、補選與重行選舉照用原簡稱", () => {
  const local = { types: ["縣市長", "縣市議員"], electionDate: "2026-11-28", electionReason: "regular" };
  assertEquals(displayElectionShortName(local, "2026 九合一選舉"), "2026 九合一選舉");
  assertEquals(displayElectionShortName({ ...JOINT, types: ["立法委員"] }, "某立委選舉"), "某立委選舉");
  assertEquals(displayElectionShortName({ ...JOINT, electionReason: "rerun" }, "某重行選舉"), "某重行選舉");
  assertEquals(displayElectionShortName({ ...JOINT, electionReason: "by_election" }, "某補選"), "某補選");
  assertEquals(displayElectionShortName({ ...JOINT, electionDate: undefined }, "2024 總統大選"), "2024 總統大選");
});

Deno.test("正副總統的稱呼組兩次也不會把副總統變回總統", () => {
  for (const position of ["副總統候選人", "副總統"]) {
    assertEquals(participationLabel({ electionType: "總統副總統", position }), "副總統");
  }
  for (const position of ["總統候選人", "總統", undefined]) {
    assertEquals(participationLabel({ electionType: "總統副總統", position }), "總統");
  }
});

Deno.test("現任職稱：任期列照同一屆的參選紀錄分正副", () => {
  const office = { electionId: 2024, electionType: "總統副總統", region: "全國" };
  const vice = [{ electionId: 2024, electionType: "總統副總統", position: "副總統" }];
  const head = [{ electionId: 2024, electionType: "總統副總統", position: "總統" }];
  assertEquals(officeTitles([withOfficePosition(office, vice)]), ["副總統"]);
  assertEquals(officeTitles([withOfficePosition(office, head)]), ["總統"]);
});

Deno.test("現任職稱：別屆、別的職位的紀錄不拿來補；其他任期列原樣回傳", () => {
  const office = { electionId: 2024, electionType: "總統副總統" };
  assertEquals(withOfficePosition(office, [{ electionId: 2020, electionType: "總統副總統", position: "副總統" }]), office);
  assertEquals(withOfficePosition(office, [{ electionId: 2024, electionType: "立法委員", position: "台南市立委" }]), office);
  const mayor = { electionId: 2022, electionType: "縣市長", region: "台南市" };
  assertEquals(withOfficePosition(mayor, [{ electionId: 2022, electionType: "縣市長", position: "台南市長" }]), mayor);
});

Deno.test("總統副總統清單：同組相鄰、號次小的在前、正位在副位前", () => {
  const input = [
    { n: "2正", candNo: 2, position: "總統" },
    { n: "3副", candNo: 3, position: "副總統" },
    { n: "1副", candNo: 1, position: "副總統" },
    { n: "3正", candNo: 3, position: "總統" },
    { n: "2副", candNo: 2, position: "副總統" },
    { n: "1正", candNo: 1, position: "總統" },
  ];
  const before = input.map((p) => p.n);
  assertEquals(orderPresidentTickets(input).map((p) => p.n), ["1正", "1副", "2正", "2副", "3正", "3副"]);
  assertEquals(input.map((p) => p.n), before, "不改傳進來的清單");
});

Deno.test("總統副總統清單：沒有號次的排後面，仍是正位在前", () => {
  const input = [
    { n: "無號副", position: "副總統" },
    { n: "無號正", position: "總統" },
    { n: "1副", candNo: 1, position: "副總統" },
  ];
  assertEquals(orderPresidentTickets(input).map((p) => p.n), ["1副", "無號正", "無號副"]);
});

Deno.test("立委卡的地區行只印選區（臺台視為同字）", () => {
  assertEquals(cardAreaText("立法委員", "台中市", "臺中市第01選區"), "臺中市第01選區");
  assertEquals(cardAreaText("立法委員", "新北市", "新北市第02選區"), "新北市第02選區");
  assertEquals(cardAreaText("立法委員", "台中市", undefined), "台中市");
  assertEquals(cardAreaText("立法委員", "台中市", "第01選區"), "台中市 第01選區");
  assertEquals(cardAreaText("立法委員", "", "臺中市第01選區"), "臺中市第01選區");
});

Deno.test("其他職位的地區行照舊", () => {
  assertEquals(cardAreaText("縣市議員", "台中市", "第01選舉區"), "台中市 第01選舉區");
  assertEquals(cardAreaText("縣市議員", "台中市", "臺中市第01選區"), "台中市 臺中市第01選區");
  assertEquals(cardAreaText("村里長", "台中市", "大雅區 上雅里"), "台中市 大雅區 上雅里");
  assertEquals(cardAreaText("縣市長", "台中市", undefined), "台中市");
  assertEquals(cardAreaText("縣市長", "", undefined), null);
});

Deno.test("守門：讀取端、選舉頁與卡片接上這幾支函式", () => {
  const data = read("../composables/useSupabase.ts");
  assertStringIncludes(data, "displayElectionShortName(");
  assertStringIncludes(data, "withOfficePosition(");
  assertStringIncludes(read("../pages/ElectionPage.vue"), "orderPresidentTickets(sortPoliticians(");
  const grid = read("../pages/election/PoliticianGrid.vue");
  assertStringIncludes(grid, "cardAreaText(");
  assertStringIncludes(grid, "brokenPhotos");
  assert(/onMounted\([\s\S]*naturalWidth === 0/.test(grid), "掛載前就壞掉的圖要補處理");
});
