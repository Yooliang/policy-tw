import { assert, assertEquals } from "jsr:@std/assert@1";
import { GROUP_MAX, groupVotesProblem, handleVerifyGroup, loadVerifyGroup, pickGroupMembers, registerGroupDispatch, skipGroupSiblings, type GroupRow } from "./verify-group.ts";
import { PROTOCOL_VERSION } from "./protocol.ts";

/**
 * 同公報組票（協議 1.146.0）：
 *   A. 純函式 pickGroupMembers：同人同公報同代理同任務才併；不同公報、不同人、不同代理、爭議、已投過、自己交的、一人一包的都不併；上限
 *   B. loadVerifyGroup／registerGroupDispatch／skipGroupSiblings：用假的 supabase 驗 9 筆併成一張、不足 2 筆維持單張、整組寫派工紀錄、skip 放整組
 *   C. handleVerifyGroup：欄位錯整批 400（一筆都沒投）、逐筆照單筆規則投、部分被退回回 207、單筆格式不受影響
 *   D. 接線與協議文件
 */

const U = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const BULLETIN = "https://eebulletin.cec.gov.tw/111/a/b/0001.pdf";
const OTHER_BULLETIN = "https://eebulletin.cec.gov.tw/111/a/b/0002.pdf";

function row(n: number, o: Partial<GroupRow> & { person?: string } = {}): GroupRow {
  const { person, ...rest } = o;
  return {
    id: U(n), contribution_type: "policy", payload: { politician_id: person ?? "p1", title: `政見${n}`, description: `說明${n}`, category: "交通" },
    source_urls: [BULLETIN], task_id: "auto:term_policy_missing:p1:2022", agent_name: "ren_cc02", actor_id: null, status: "pending",
    bundle_id: null, disagree_count: 0, unsure_count: 0, created_at: `2026-11-30T01:00:${String(n).padStart(2, "0")}Z`,
    ...rest,
  };
}
const nine = Array.from({ length: 9 }, (_, i) => row(i + 1));
const me = { agent_name: "tina", actor_id: null };

// ---------- A ----------
Deno.test("A1 同人同公報同代理同任務的 9 筆 → 載體以外 8 筆", () => {
  const m = pickGroupMembers(nine[0], nine, me, new Set());
  assertEquals(m.map((r) => r.id), nine.slice(1).map((r) => r.id));
});

Deno.test("A2 不同公報不混；不同人、不同代理、不同任務不併", () => {
  const rows = [
    ...nine,
    row(20, { source_urls: [OTHER_BULLETIN] }),
    row(21, { person: "p2" }),
    row(22, { agent_name: "someone_else" }),
    row(23, { task_id: "auto:term_policy_missing:p1:2024" }),
  ];
  const m = pickGroupMembers(nine[0], rows, me, new Set());
  assertEquals(m.length, 8);
  assert(![20, 21, 22, 23].some((n) => m.some((r) => r.id === U(n))));
  // 以另一份公報的那條當載體：沒有同伴
  assertEquals(pickGroupMembers(rows[9], rows, me, new Set()).length, 0);
});

Deno.test("A3 爭議、已在一人一包、已投過都不併；投票人就是提交者本人時不併", () => {
  const rows = [
    nine[0],
    row(2, { disagree_count: 1 }), row(3, { unsure_count: 1 }), row(4, { bundle_id: U(900) }), row(5), row(6),
  ];
  const m = pickGroupMembers(rows[0], rows, me, new Set([U(5)]));
  assertEquals(m.map((r) => r.id), [U(6)]);
  assertEquals(pickGroupMembers(rows[0], rows, { agent_name: "REN_CC02", actor_id: null }, new Set()).length, 0);
});

Deno.test("A4 爭議票或非政見型別當載體時不組", () => {
  assertEquals(pickGroupMembers(row(1, { disagree_count: 2 }), nine, me, new Set()).length, 0);
  assertEquals(pickGroupMembers(row(1, { contribution_type: "profile" }), nine, me, new Set()).length, 0);
});

Deno.test("A5 一張組票最多 GROUP_MAX 條（含載體）", () => {
  const many = Array.from({ length: 40 }, (_, i) => row(i + 1));
  assertEquals(pickGroupMembers(many[0], many, me, new Set()).length, GROUP_MAX - 1);
  assertEquals(GROUP_MAX, 20);
});

// ---------- B ----------
function fakeDb(rows: GroupRow[], voted: string[] = []) {
  const upserts: Array<{ table: string; rows: unknown }> = [];
  const db = {
    upserts,
    from(table: string) {
      const q = {
        select: () => q, eq: () => q, is: () => q, in: () => q, ilike: () => q, limit: () => q, order: () => q,
        maybeSingle: () => Promise.resolve({ data: rows[0] ?? null, error: null }),
        upsert: (r: unknown) => { upserts.push({ table, rows: r }); return Promise.resolve({ error: null }); },
        then: (res: (v: unknown) => unknown) => res({
          data: table === "contribution_votes" ? voted.map((contribution_id) => ({ contribution_id })) : rows, error: null,
        }),
      };
      return q;
    },
  };
  return db;
}

Deno.test("B1 9 筆同人同公報 pending → 一張組票 9 筆，載體排第一、帶共用公報網址", async () => {
  const g = await loadVerifyGroup(fakeDb(nine), nine[0], me);
  assert(g);
  assertEquals(g!.view.items.length, 9);
  assertEquals(g!.view.items[0].contribution_id, nine[0].id);
  assertEquals(g!.view.source_url, BULLETIN);
  assertEquals(g!.view.group_id, nine[0].id);
  assertEquals(g!.view.items[1].title, "政見2");
});

Deno.test("B2 只剩載體自己，或同伴都投過了 → null，維持單張票", async () => {
  assertEquals(await loadVerifyGroup(fakeDb([nine[0]]), nine[0], me), null);
  const allVoted = await loadVerifyGroup(fakeDb(nine, nine.slice(1).map((r) => r.id)), nine[0], me);
  assertEquals(allVoted, null);
});

Deno.test("B3 查詢出錯不丟錯、當單張票", async () => {
  const broken = { from: () => { throw new Error("boom"); } };
  assertEquals(await loadVerifyGroup(broken, nine[0], me), null);
});

Deno.test("B4 整組租約：其餘條目一次 upsert 派工紀錄", async () => {
  const db = fakeDb(nine);
  await registerGroupDispatch(db, nine.slice(1).map((r) => r.id), { ipHash: "net-1", agentName: "tina" });
  assertEquals(db.upserts.length, 1);
  assertEquals(db.upserts[0].table, "verify_dispatches");
  const rows = db.upserts[0].rows as Array<{ contribution_id: string; ip_hash: string; agent_name: string }>;
  assertEquals(rows.length, 8);
  assertEquals(rows[0].ip_hash, "net-1");
  assertEquals(rows[0].agent_name, "tina");
  await registerGroupDispatch(db, [], { ipHash: "net-1", agentName: "tina" });
  assertEquals(db.upserts.length, 1);
});

Deno.test("B5 skip 組內任一條 → 回其餘條目（放整組）", async () => {
  const ids = await skipGroupSiblings(fakeDb(nine), nine[3].id, me);
  assertEquals(ids.length, 8);
});

// ---------- C ----------
const NOTE = (n: number) => `公報第${n}頁第二欄逐字對上標題與內容`;
const vote = (n: number, extra: Record<string, unknown> = {}) => ({ contribution_id: U(n), verdict: "agree", note: NOTE(n), ...extra });
const groupBody = (votes: unknown[]) => ({
  kind: "verify", contribution_id: U(1), votes, agent_name: "tina", agent_tool: "claude-test",
});

function recorder(failIds: string[] = []) {
  const calls: Array<{ body: Record<string, unknown>; ip: string }> = [];
  const fn = (_s: unknown, body: unknown, ip: string) => {
    const b = body as Record<string, unknown>;
    calls.push({ body: b, ip });
    return Promise.resolve(failIds.includes(String(b.contribution_id))
      ? { status: 400, body: { success: false, error: "note_too_thin", message: "備註太薄" } }
      : { status: 201, body: { success: true, contribution_id: b.contribution_id, verdict: b.verdict, score: { before: 0, after: 1, target: 2 }, status: "pending" } });
  };
  return { calls, fn: fn as never };
}

Deno.test("C1 9 筆組回報 → 逐筆呼叫單筆投票，body 與單筆格式一致，回 201", async () => {
  const r = recorder();
  const res = await handleVerifyGroup({}, groupBody(Array.from({ length: 9 }, (_, i) => vote(i + 1))), "net", r.fn);
  assertEquals(res.status, 201);
  assertEquals(res.body.voted, 9);
  assertEquals(r.calls.length, 9);
  assertEquals(r.calls[2].body, { kind: "verify", agent_name: "tina", agent_tool: "claude-test", contribution_id: U(3), verdict: "agree", note: NOTE(3) });
});

Deno.test("C2 任一筆欄位錯（disagree 沒附證據）→ 整批 400，一筆都沒投", async () => {
  const r = recorder();
  const votes = [vote(1), vote(2), { contribution_id: U(3), verdict: "disagree", note: "公報沒有這一條" }];
  const res = await handleVerifyGroup({}, groupBody(votes), "net", r.fn);
  assertEquals(res.status, 400);
  assertEquals(res.body.error, "group_validation_failed");
  assertEquals((res.body.items as Array<{ index: number }>)[0].index, 2);
  assertEquals(r.calls.length, 0);
});

Deno.test("C3 缺 verdict、重複 id、夾 bundle_id、votes 為空、超過上限、載體不在 votes → 都整批 400", async () => {
  const cases: Array<[unknown[], string]> = [
    [[vote(1), { contribution_id: U(2), note: "x" }], "group_validation_failed"],
    [[vote(1), vote(2), vote(2)], "group_validation_failed"],
    [[vote(1, { bundle_id: U(77) }), vote(2)], "group_validation_failed"],
    [[], "group_votes_invalid"],
    [Array.from({ length: 21 }, (_, i) => vote(i + 1)), "group_too_large"],
    [[vote(2), vote(3)], "group_votes_invalid"],
  ];
  for (const [votes, code] of cases) {
    const r = recorder();
    const res = await handleVerifyGroup({}, groupBody(votes), "net", r.fn);
    assertEquals(res.status, 400, code);
    assertEquals(res.body.error, code);
    assertEquals(r.calls.length, 0);
  }
});

Deno.test("C4 欄位都對、其中兩條被守門退回 → 其餘照收，207，results 逐條列出", async () => {
  const r = recorder([U(2), U(4)]);
  const res = await handleVerifyGroup({}, groupBody([vote(1), vote(2), vote(3), vote(4)]), "net", r.fn);
  assertEquals(res.status, 207);
  assertEquals(res.body.voted, 2);
  assertEquals(res.body.failed, 2);
  const results = res.body.results as Array<{ contribution_id: string; status: number; error?: string }>;
  assertEquals(results.map((x) => x.status), [201, 400, 201, 400]);
  assertEquals(results[1].error, "note_too_thin");
});

Deno.test("C5 groupVotesProblem 是純判斷：全對回 null", () => {
  assertEquals(groupVotesProblem(groupBody([vote(1), vote(2)])), null);
});

// ---------- D ----------
Deno.test("D1 接線：/next 派票時組票、skip 放整組；/report 有 votes 才走組回報；舊代理讀的 contribution_id 不動", async () => {
  const next = await Deno.readTextFile(new URL("../next/index.ts", import.meta.url));
  assert(next.includes("loadVerifyGroup(") && next.includes("registerGroupDispatch(") && next.includes("releaseSkippedGroup("));
  assert(next.includes("bundle_group: groupLoaded.view"));
  assert(next.includes("contribution_id: pick.id,"), "舊代理讀的 item.contribution_id 要還在");
  assert(/!bundleView && !dispute/.test(next), "一人一包的票與爭點票不組");
  const report = await Deno.readTextFile(new URL("../report/index.ts", import.meta.url));
  assert(report.includes("handleVerifyGroup(") && report.includes("Array.isArray((body as Record<string, unknown>).votes)"));
});

Deno.test("D2 協議版號不低於 1.146.0，skill.md 與 skill-types.md 寫了組票", async () => {
  const [maj, min] = PROTOCOL_VERSION.split(".").map(Number);
  assert(maj > 1 || min >= 146);
  const skill = await Deno.readTextFile(new URL("../../../public/skill.md", import.meta.url));
  const types = await Deno.readTextFile(new URL("../../../public/skill-types.md", import.meta.url));
  assert(skill.includes(`**版本**：${PROTOCOL_VERSION}`));
  assert(skill.includes("item.bundle_group") && skill.includes("group_validation_failed"));
  assert(types.includes("item.bundle_group") && types.includes("一次核對下列各條"));
});
