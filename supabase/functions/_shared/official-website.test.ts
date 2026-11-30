/**
 * 當選者官網（2026-12-01，協議 1.150.0）函式端守門：網址收不收、交件驗證、落庫、併票、任務做法、存證名額。
 * 資料庫端（臂、開關、每日上限、權限、佇列）在 official-websites-arm.test.ts。
 */
import { assert, assertEquals, assertStringIncludes } from "jsr:@std/assert@1";
import { checkOfficialSiteUrl, officialSiteKey } from "./official-website.ts";
import { validateContributionRequest } from "./contribution-schema.ts";
import { applyContribution } from "./apply-contribution.ts";
import { precheckApplyTargets } from "./apply-precheck.ts";
import { claimKey } from "./duplicate-claim.ts";
import { SUGGESTED_TYPE } from "./task-types.ts";
import { buildBranchTemplates, PAYLOAD_SHAPE, TASK_GUIDANCE } from "./task-guidance.ts";
import { shapeTaskCurrent, shapeVerifyCurrent } from "./task-context.ts";
import { typeSpecForTask, typeSpecForVerify } from "./type-spec-for.ts";
import {
  type ArchiveOutcome,
  type ArchivePatch,
  type ClaimedSource,
  officialSiteArchiveQuota,
  runArchiveLanes,
  runArchiveRound,
} from "./source-archive.ts";
import { createFakeSupabase } from "./test-fake-supabase.ts";

const P1 = "00000000-0000-4000-8000-000000000001";
const P2 = "00000000-0000-4000-8000-000000000002";

// ── 網址 ─────────────────────────────────────────────

Deno.test("社群頁、短網址、搜尋、新聞、政府、百科、正見自己一律不收", () => {
  const blocked = [
    "https://www.facebook.com/someone", "https://m.facebook.com/someone", "https://fb.me/x", "https://www.instagram.com/x/", "https://www.threads.net/@x",
    "https://www.threads.com/@x", "https://line.me/R/ti/p/@x", "https://lin.ee/abc", "https://www.youtube.com/@x", "https://youtu.be/x", "https://x.com/x",
    "https://twitter.com/x", "https://www.tiktok.com/@x", "https://t.me/x", "https://www.linkedin.com/in/x", "https://linktr.ee/x", "https://portaly.cc/x",
    "https://reurl.cc/abc", "https://bit.ly/abc", "https://forms.gle/abc", "https://www.google.com/search?q=x", "https://docs.google.com/document/d/x",
    "https://zh.wikipedia.org/wiki/x", "https://news.ltn.com.tw/news/1", "https://udn.com/news/story/1", "https://www.ntpc.gov.tw/mayor",
    "https://www.tcc.gov.tw/x", "https://english.gov.taipei/", "https://web.archive.org/web/2026/https://a.tw/", "https://policy-tw.web.app/politician/1",
  ];
  for (const url of blocked) assertEquals(checkOfficialSiteUrl(url).ok, false, url);
});

Deno.test("格式不對的不收；本人網域、架站服務收", () => {
  for (const url of ["", "ftp://a.example.tw/", "javascript:alert(1)", "not a url", "https://192.168.1.1/", "https://localhost/", "https://user:pw@a.example.tw/", "https://a.example.tw:8443/", "https://a.example.tw/ x"]) {
    assertEquals(checkOfficialSiteUrl(url).ok, false, url);
  }
  for (const url of ["https://wang.tw/", "http://www.wang-councilor.com.tw/about", "https://sites.google.com/view/wang", "https://wang.blogspot.com/", "https://notfacebook.com/"]) {
    assertEquals(checkOfficialSiteUrl(url).ok, true, url);
  }
});

Deno.test("正規化：拿掉片段、追蹤參數、尾端斜線；比對鍵忽略 http／https 與 www", () => {
  assertEquals(checkOfficialSiteUrl("HTTPS://WWW.Wang.TW/About/?utm_source=x&id=1#top"), { ok: true, url: "https://www.wang.tw/About?id=1" });
  assertEquals(checkOfficialSiteUrl("https://wang.tw"), { ok: true, url: "https://wang.tw/" });
  assertEquals(officialSiteKey("http://www.wang.tw/"), officialSiteKey("https://wang.tw"));
  assert(officialSiteKey("https://wang.tw/a") !== officialSiteKey("https://wang.tw/b"));
});

// ── 交件驗證與併票 ─────────────────────────────────────

const body = (payload: Record<string, unknown>, sources = ["https://wang.tw/"]) => ({
  agent_name: "tester-1",
  contribution_type: "official_website",
  payload,
  source_urls: sources,
});
const good = { politician_id: P1, url: "https://wang.tw/", note: "選舉公報印的網址，首頁寫著王小明服務處。" };

Deno.test("交件：合格的收；社群網址、社群出處、缺說明、缺人物 id 被擋", () => {
  assertEquals(validateContributionRequest(body(good)).errors, []);
  const social = validateContributionRequest(body({ ...good, url: "https://www.facebook.com/wang" }));
  assertEquals(social.ok, false);
  assert(social.errors.some((e) => e.path === "payload.url" && e.message.includes("社群")));
  assert(validateContributionRequest(body(good, ["https://www.facebook.com/wang"])).errors.some((e) => e.path === "source_urls[0]"));
  assert(validateContributionRequest(body({ ...good, note: "官網" })).errors.some((e) => e.path === "payload.note"));
  assert(validateContributionRequest(body({ ...good, politician_id: "x" })).errors.some((e) => e.path === "payload.politician_id"));
});

Deno.test("併票：同一位同一網址算同一個宣稱；不同網址或不同人各自成案", () => {
  const k = (p: Record<string, unknown>) => claimKey("official_website", p);
  assertEquals(k(good), k({ ...good, url: "http://www.wang.tw", note: "另一個代理的說法，一樣的網站。" }));
  assert(k(good) !== k({ ...good, url: "https://wang2.tw/" }));
  assert(k(good) !== k({ ...good, politician_id: P2 }));
});

// ── 交件前檢查 ─────────────────────────────────────────

Deno.test("交件前檢查：人在就放行；查無人物、已併走的擋下", async () => {
  const fake = createFakeSupabase({ politicians: [{ id: P1, name: "王小明", merged_into: null }, { id: P2, name: "舊紀錄", merged_into: P1 }] });
  const check = (id: string) => precheckApplyTargets(fake.client, [{ contribution_type: "official_website", payload: { ...good, politician_id: id } }], new Set());
  assertEquals(await check(P1), []);
  assertEquals((await check(P2)).map((x) => x.code), ["apply_would_fail"]);
  assertEquals((await check("00000000-0000-4000-8000-000000000009")).map((x) => x.code), ["target_not_found"]);
});

// ── 落庫 ─────────────────────────────────────────────

const row = (payload: Record<string, unknown>) => ({
  id: "c-1", contribution_type: "official_website", payload, source_urls: ["https://wang.tw/"], agent_name: "tester-1", status: "verified",
});
const apply = (db: Parameters<typeof createFakeSupabase>[0], payload: Record<string, unknown> = good) => {
  const fake = createFakeSupabase(db);
  // deno-lint-ignore no-explicit-any
  return applyContribution(fake.client, row(payload) as any).then((outcome) => ({ outcome, fake }));
};
const people = [{ id: P1, name: "王小明", merged_into: null }, { id: P2, name: "舊紀錄", merged_into: P1 }];

Deno.test("落庫：寫一列官網（正規化網址、帶出處）並記修改紀錄", async () => {
  const { outcome, fake } = await apply({ politicians: people, official_websites: [] }, { ...good, url: "https://Wang.tw/?fbclid=1" });
  assertEquals(outcome.status, "applied", outcome.message);
  assertEquals(fake.db.official_websites.length, 1);
  assertEquals(fake.db.official_websites[0].url, "https://wang.tw/");
  assertEquals(fake.db.official_websites[0].source_urls, ["https://wang.tw/"]);
  assert((fake.db.edit_history ?? []).some((e) => e.table_name === "official_websites"));
});

Deno.test("落庫：併走的人寫到保留者；已有同網址＝superseded；下架過的不復原；社群網址再擋一次", async () => {
  const merged = await apply({ politicians: people, official_websites: [] }, { ...good, politician_id: P2 });
  assertEquals(merged.fake.db.official_websites[0].politician_id, P1);
  const dup = await apply({ politicians: people, official_websites: [{ id: 1, politician_id: P1, url: "http://www.wang.tw/", status: "active" }] });
  assertEquals(dup.outcome.status, "superseded");
  const gone = await apply({ politicians: people, official_websites: [{ id: 1, politician_id: P1, url: "https://wang.tw/", status: "removed" }] });
  assertEquals(gone.outcome.status, "disputed");
  assertEquals(gone.fake.db.official_websites.length, 1);
  const social = await apply({ politicians: people, official_websites: [] }, { ...good, url: "https://instagram.com/wang" });
  assertEquals(social.outcome.status, "failed");
  assertEquals(social.fake.db.official_websites.length, 0);
});

// ── 派工做法 ───────────────────────────────────────────

Deno.test("任務做法：交 official_website 或 no_change（查無官網）；說明與型別規格都附得到", () => {
  assertEquals(SUGGESTED_TYPE.official_website_missing, "official_website");
  const branches = buildBranchTemplates("official_website_missing", { politician_id: P1 }, `auto:official_website_missing:${P1}`)!;
  assertEquals(Object.keys(branches).sort(), ["no_change", "official_website"]);
  assertEquals((branches.official_website.payload as Record<string, unknown>).politician_id, P1);
  assertStringIncludes(TASK_GUIDANCE.official_website_missing!, "查無官網");
  assertStringIncludes(TASK_GUIDANCE.official_website_missing!, "outcome=not_found");
  assertStringIncludes(PAYLOAD_SHAPE.official_website!, "url");
  assertStringIncludes(typeSpecForTask("official_website_missing")!, "official_website");
  assertStringIncludes(typeSpecForVerify("official_website")!, "查無官網");
  const task = shapeTaskCurrent("official_website_missing", { politician: { id: P1, name: "王小明" }, websites: [] }, { task_id: `auto:official_website_missing:${P1}`, target: { politician_id: P1 } });
  assertEquals(task.registered_websites, []);
  const verify = shapeVerifyCurrent("official_website", good, { politicians: [{ id: P1, name: "王小明" }], websites: [] });
  assertEquals(verify.claimed_url, "https://wang.tw/");
  assertStringIncludes(String(verify.hint), "本人");
});

// ── 存證名額 ───────────────────────────────────────────

Deno.test("名額：沒設或亂填＝0；上限 3", () => {
  for (const raw of [undefined, null, "", "0", "-1", "1.5", "abc"]) assertEquals(officialSiteArchiveQuota(raw), 0, String(raw));
  assertEquals(officialSiteArchiveQuota("2"), 2);
  assertEquals(officialSiteArchiveQuota(" 99 "), 3);
});

function lane(name: string, count: number, maxItems: number, outcome: (url: string) => ArchiveOutcome, calls: string[]) {
  let next = 0;
  const patches: ArchivePatch[] = [];
  return {
    patches,
    deps: {
      claim: (): Promise<ClaimedSource | null> => {
        calls.push(`${name}:claim`);
        if (next >= count) return Promise.resolve(null);
        next++;
        return Promise.resolve({ id: next, url: `https://bulletin.cec.gov.tw/${name}-${next}.pdf`, doc_kind: name, fetched_at: null, archive_attempts: 1 });
      },
      update: (_id: number, patch: ArchivePatch) => {
        patches.push(patch);
        return Promise.resolve();
      },
      archive: (url: string) => Promise.resolve(outcome(url)),
      now: () => new Date("2026-12-01T00:00:00Z"),
      maxItems,
      timeBudgetMs: 45_000,
    },
  };
}
const ok = (url: string): ArchiveOutcome => ({ ok: true, archiveUrl: `https://web.archive.org/web/20261201000000/${url}`, method: "saved" });
const limited = (): ArchiveOutcome => ({ ok: false, error: "Wayback 429", rateLimited: true });

Deno.test("名額 0：只跑公報那一條，呼叫次序與結果跟原本一模一樣", async () => {
  const before: string[] = [], after: string[] = [];
  const plain = await runArchiveRound(lane("bulletin", 10, 4, ok, before).deps);
  const lanes = await runArchiveLanes(lane("bulletin", 10, 4, ok, after).deps, null);
  assertEquals(lanes.bulletin, plain);
  assertEquals(lanes.official, null);
  assertEquals(after, before);
  const zero: string[] = [];
  await runArchiveLanes(lane("bulletin", 1, 4, ok, []).deps, lane("official", 5, 0, ok, zero).deps);
  assertEquals(zero, [], "名額 0 不領件");
});

Deno.test("有名額：公報照舊 4 個，官網另外最多 N 個", async () => {
  const calls: string[] = [];
  const r = await runArchiveLanes(lane("bulletin", 10, 4, ok, calls).deps, lane("official", 10, 2, ok, calls).deps);
  assertEquals(r.bulletin.reports.length, 4);
  assertEquals(r.official!.reports.length, 2);
  assertEquals(r.official!.stoppedBy, "max_items");
});

Deno.test("撞 429 整輪停：任一條撞到，兩條都不再領新的", async () => {
  const calls: string[] = [];
  const r = await runArchiveLanes(lane("bulletin", 10, 4, ok, calls).deps, lane("official", 10, 3, limited, calls).deps);
  assertEquals(r.official!.stoppedBy, "rate_limited");
  assertEquals(r.official!.reports.length, 1);
  assertEquals(r.bulletin.stoppedBy, "rate_limited");
  assert(r.bulletin.reports.length < 4);
  const other: string[] = [];
  const r2 = await runArchiveLanes(lane("bulletin", 10, 4, limited, other).deps, lane("official", 10, 3, ok, other).deps);
  assertEquals(r2.bulletin.reports.length, 1);
  assertEquals(r2.official!.stoppedBy, "rate_limited");
  assert(r2.official!.reports.length < 3);
});

Deno.test("官網那一條壞掉不影響公報；官網用自己的網址判斷", async () => {
  const broken = { ...lane("official", 1, 2, ok, []).deps, claim: () => Promise.reject(new Error("official_website_archive_claim: boom")) };
  const r = await runArchiveLanes(lane("bulletin", 10, 4, ok, []).deps, broken);
  assertEquals(r.bulletin.reports.length, 4);
  assertStringIncludes(r.official!.error!, "boom");
  const site = lane("official", 1, 1, ok, []);
  const deps = {
    ...site.deps,
    claim: (() => {
      let done = false;
      return () => {
        if (done) return Promise.resolve(null);
        done = true;
        return Promise.resolve({ id: 1, url: "https://wang.tw/", doc_kind: "official_website", fetched_at: null, archive_attempts: 1 });
      };
    })(),
    accepts: (url: string) => checkOfficialSiteUrl(url).ok,
  };
  const r2 = await runArchiveLanes(lane("bulletin", 0, 4, ok, []).deps, deps);
  assertEquals(r2.official!.reports.map((x) => x.ok), [true], "官網網址不是公報網域也要能送存");
});

Deno.test("排程入口：名額 > 0 才建官網那一條", async () => {
  const src = await Deno.readTextFile(new URL("../source-archive/index.ts", import.meta.url));
  assertStringIncludes(src, 'officialSiteArchiveQuota(Deno.env.get("OFFICIAL_SITE_ARCHIVE_PER_ROUND"))');
  assertStringIncludes(src, "officialMax > 0");
  assertStringIncludes(src, 'lane("source_archive_claim", "sources", MAX_ITEMS)');
  assert(/const MAX_ITEMS = 4;/.test(src), "公報每輪筆數照舊");
});
