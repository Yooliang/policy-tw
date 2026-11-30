import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";
import { archiveOne, type ArchivePatch, type ClaimedSource, officialSiteArchiveQuota, runArchiveLanes } from "../_shared/source-archive.ts";
import { checkOfficialSiteUrl } from "../_shared/official-website.ts";

/**
 * source-archive — 選舉公報、選委會公告類的出處送 Wayback Machine 存檔（issue #347 第一階段，2026-10-05）。
 *
 * 待存檔的清單是 sources 裡 doc_kind 有值、archive_url 還空著的列；交件當下就由觸發器登記進來，
 * 不必等投票（公報投票後下架，等驗證通過才存可能來不及）。為什麼做成排程而不是交件時同步存、
 * 或派任務給代理，見 _shared/source-archive.ts 檔頭與 docs/DECISIONS.md 2026-10-05。
 *
 * 比照 news-fetch／cec-sync：不驗 JWT（讓 pg_cron 打得到），函式內用 service role 寫。
 * 外人重複打只會提早做排程本來就要做的事：每筆一領就有 30 分鐘租約、失敗依次數退避，
 * 不會對 Wayback 連續送同一個網址。
 *
 * 當選者官網（2026-12-01）：另一條佇列（official_websites），每輪最多 N 個，N＝secret OFFICIAL_SITE_ARCHIVE_PER_ROUND（沒設＝0，
 * 完全不查那張表、回應跟以前一樣）。公報每輪筆數照舊；任一條撞 429 兩條都停。
 *
 * 回應：{ success, archived, failed, stopped_by, items: [{id, url, ok, archive_url?, method?, error?}], elapsed_ms }
 * 名額 > 0 時多一欄 official_websites: { archived, failed, stopped_by, items, error? }
 */

/** 一輪最多存幾筆：Wayback 匿名存檔每分鐘只收幾次，貪多只會撞 429 */
const MAX_ITEMS = 4;
/** 整輪的時間預算（Edge Function 上限約 150 秒）：單筆最多「查既有存檔 20 秒＋現在存 60 秒」，45 秒後不再領新的，最壞約 125 秒 */
const TIME_BUDGET_MS = 45_000;
const SAVE_TIMEOUT_MS = 60_000;

Deno.serve(async (req) => {
  if (req.method !== "POST" && req.method !== "GET") return new Response("method not allowed", { status: 405 });
  const supabase = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
  const started = Date.now();

  try {
    /** 一條佇列：用哪支函式領、寫回哪張表、這一輪幾個 */
    const lane = (claimRpc: string, table: string, maxItems: number) => ({
      claim: async () => {
        const { data, error } = await supabase.rpc(claimRpc, { p_limit: 1 });
        if (error) throw new Error(`${claimRpc}: ${error.message}`);
        const rows = (data ?? []) as ClaimedSource[];
        return rows[0] ?? null;
      },
      update: async (id: number, patch: ArchivePatch) => {
        const { error } = await supabase.from(table).update(patch).eq("id", id);
        if (error) throw new Error(`${table} ${id}: ${error.message}`);
      },
      archive: (url: string, fetchedAt: Date | null) => archiveOne(url, fetchedAt, { saveTimeoutMs: SAVE_TIMEOUT_MS }),
      now: () => new Date(),
      maxItems,
      timeBudgetMs: TIME_BUDGET_MS,
    });
    const officialMax = officialSiteArchiveQuota(Deno.env.get("OFFICIAL_SITE_ARCHIVE_PER_ROUND"));
    const { bulletin, official } = await runArchiveLanes(
      lane("source_archive_claim", "sources", MAX_ITEMS),
      officialMax > 0
        ? {
          ...lane("official_website_archive_claim", "official_websites", officialMax),
          accepts: (url: string) => checkOfficialSiteUrl(url).ok,
          rejectMessage: "網址屬於不收的類別（社群、入口、政府網站等），未送存檔",
        }
        : null,
    );
    const summary = ({ reports, stoppedBy }: typeof bulletin) => ({
      archived: reports.filter((r) => r.ok).length,
      failed: reports.filter((r) => !r.ok).length,
      stopped_by: stoppedBy,
      items: reports,
    });
    return json({
      success: true,
      ...summary(bulletin),
      ...(official ? { official_websites: { ...summary(official), ...(official.error ? { error: official.error } : {}) } } : {}),
      elapsed_ms: Date.now() - started,
    });
  } catch (e) {
    return json({ success: false, error: e instanceof Error ? e.message : String(e), elapsed_ms: Date.now() - started }, 500);
  }
});

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}
