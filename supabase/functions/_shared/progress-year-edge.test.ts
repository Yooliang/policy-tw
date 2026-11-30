/**
 * 「查做了沒」Edge 端守門（2026-11-30）：參數驗證、交件端原句守門、任務與驗票的 current、落庫分流。
 * SQL 端（候選頁、落庫守門、每日上限）在 progress-year-arm.test.ts。
 */
import { assert, assertEquals } from "jsr:@std/assert@1";
import { validateContributionRequest } from "./contribution-schema.ts";
import { progressYearQuoteProblems } from "./progress-year-guard.ts";
import { shapeCandidatePages, shapeTaskCurrent, shapeVerifyCurrent } from "./task-context.ts";
import { SUGGESTED_TYPE } from "./task-types.ts";
import { hasGuidance } from "./task-guidance.ts";

const POLICY = "5f0f2a2e-1c1e-4b3a-9d2c-0a1b2c3d4e5f";
const GOV = "https://www.ntpc.gov.tw/ch/home.jsp?id=1";
const QUOTE = "捷運三環線北環段已於本年度完成綜合規劃並送交通部審議";

const req = (payload: Record<string, unknown>) => ({
  agent_name: "progress-test",
  contribution_type: "policy_progress",
  payload,
  source_urls: [GOV],
});
const base = { policy_id: POLICY, progress_year: 2023, note: "看了第 12、13、40 頁，第 13 頁提到捷運三環線規劃" };
const paths = (r: ReturnType<typeof validateContributionRequest>) => r.errors.map((e) => e.path).sort();

Deno.test("A 參數驗證：三種判定的合法形狀", () => {
  assertEquals(validateContributionRequest(req({ ...base, verdict: "no_public_progress" })).ok, true);
  assertEquals(validateContributionRequest(req({ ...base, verdict: "document_unreadable" })).ok, true);
  assertEquals(validateContributionRequest(req({
    ...base, verdict: "has_progress", document_id: 7, page_no: 13, quote: QUOTE, status: "In Progress", date: "2023-09-01",
  })).ok, true);
});

Deno.test("B 參數驗證：沒有原句的有進度被退；查無不能帶頁與原句；缺年度或判定被退", () => {
  const noQuote = validateContributionRequest(req({ ...base, verdict: "has_progress", document_id: 7, page_no: 13, status: "In Progress", date: "2023-09-01" }));
  assertEquals(noQuote.ok, false);
  assert(paths(noQuote).includes("payload.quote"));
  const shortQuote = validateContributionRequest(req({ ...base, verdict: "has_progress", document_id: 7, page_no: 13, quote: "已完成規劃", status: "In Progress", date: "2023-09-01" }));
  assert(paths(shortQuote).includes("payload.quote"));
  const noDoc = validateContributionRequest(req({ ...base, verdict: "has_progress", quote: QUOTE, status: "In Progress", date: "2023-09-01" }));
  assert(paths(noDoc).includes("payload.document_id") && paths(noDoc).includes("payload.page_no"));
  const noStatus = validateContributionRequest(req({ ...base, verdict: "has_progress", document_id: 7, page_no: 13, quote: QUOTE }));
  assert(paths(noStatus).includes("payload.status") && paths(noStatus).includes("payload.date"));
  const quoteOnNone = validateContributionRequest(req({ ...base, verdict: "no_public_progress", quote: QUOTE }));
  assert(paths(quoteOnNone).includes("payload.quote"));
  const noVerdict = validateContributionRequest(req({ ...base }));
  assert(paths(noVerdict).includes("payload.verdict"));
  const noYear = validateContributionRequest(req({ policy_id: POLICY, verdict: "no_public_progress", note: base.note }));
  assert(paths(noYear).includes("payload.progress_year"));
  const badVerdict = validateContributionRequest(req({ ...base, verdict: "跳票" }));
  assert(paths(badVerdict).includes("payload.verdict"));
  const shortNote = validateContributionRequest(req({ ...base, verdict: "no_public_progress", note: "沒有" }));
  assert(paths(shortNote).includes("payload.note"));
});

Deno.test("C 一般的 policy_progress 不受影響（沒帶年度與判定照舊規則）", () => {
  assertEquals(validateContributionRequest(req({ policy_id: POLICY, status: "Achieved", note: "施政報告第 3 頁寫已完工通車", date: "2025-01-02" })).ok, true);
  assertEquals(validateContributionRequest(req({ policy_id: POLICY, note: "缺狀態" })).ok, false);
});

type Rpc = { rpc: (fn: string, args: Record<string, unknown>) => Promise<{ data: unknown; error: unknown }> };
const fakeRpc = (answers: Record<string, boolean | "error">): Rpc => ({
  rpc: (_fn, args) => {
    const a = answers[String(args.p_quote)];
    return Promise.resolve(a === "error" ? { data: null, error: new Error("down") } : { data: a ?? false, error: null });
  },
});

Deno.test("D 交件端守門：原句不在那一頁就回問題；對得上與別種判定放行；查詢出錯不擋（交給落庫端）", async () => {
  const item = (verdict: string, quote: string) => ({ contribution_type: "policy_progress", payload: { verdict, quote, document_id: 7, page_no: 13 } });
  const rpc = fakeRpc({ [QUOTE]: true, "別頁的句子別頁的句子": false, "查詢失敗的句子查詢失敗": "error" });
  assertEquals(await progressYearQuoteProblems(rpc, [item("has_progress", QUOTE)]), []);
  const bad = await progressYearQuoteProblems(rpc, [item("has_progress", QUOTE), item("has_progress", "別頁的句子別頁的句子")]);
  assertEquals(bad.map((b) => b.index), [1]);
  assert(bad[0].message.includes("無官方出處不收"));
  assertEquals(await progressYearQuoteProblems(rpc, [item("no_public_progress", "別頁的句子別頁的句子")]), []);
  assertEquals(await progressYearQuoteProblems(rpc, [{ contribution_type: "policy", payload: { verdict: "has_progress" } }]), []);
  assertEquals(await progressYearQuoteProblems(rpc, [item("has_progress", "查詢失敗的句子查詢失敗")]), []);
});

Deno.test("E 任務與驗票的 current：候選頁最多 5 頁、帶做法；驗票多給被引用那頁全文", () => {
  const pages = Array.from({ length: 8 }, (_, i) => ({ document_id: 7, page_no: i + 1, doc_kind: "施政報告", term_label: "112年度", source_url: "https://x.test/a.pdf", excerpt: `第${i + 1}頁摘錄`, score: 0.9, junk: "不該出現" }));
  const cur = shapeTaskCurrent("progress_year_check", {
    policy: { id: POLICY, title: "捷運三環線", description: "x" }, politician: { id: "p", name: "侯友宜" }, candidate_pages: pages, progress_year: 2023,
  });
  assertEquals((cur.candidate_pages as unknown[]).length, 5);
  assertEquals(cur.progress_year, 2023);
  assert(!("junk" in (cur.candidate_pages as Record<string, unknown>[])[0]));
  assert(String(cur.hint).includes("不推論跳票"));
  assertEquals(shapeCandidatePages(undefined), []);

  const verify = shapeVerifyCurrent("policy_progress", { policy_id: POLICY, progress_year: 2023, verdict: "has_progress", document_id: 7, page_no: 13, quote: QUOTE }, {
    policy: { id: POLICY, title: "捷運三環線" }, candidate_pages: pages, claimed_page_text: "整頁全文",
  });
  assertEquals(verify.claimed_page_text, "整頁全文");
  assertEquals((verify.candidate_pages as unknown[]).length, 5);
  assert(String(verify.hint).includes("逐字"));
  // 沒帶年度的一般進度驗票照舊
  const plain = shapeVerifyCurrent("policy_progress", { policy_id: POLICY }, { policy: { id: POLICY, title: "捷運三環線" }, tracking_logs: [] });
  assert(!("candidate_pages" in plain));
});

Deno.test("F 任務型別登記：建議用 policy_progress、有做法", () => {
  assertEquals(SUGGESTED_TYPE["progress_year_check"], "policy_progress");
  assert(hasGuidance("progress_year_check"));
});
