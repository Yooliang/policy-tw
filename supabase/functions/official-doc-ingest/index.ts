import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";
import { createJwksKeySource, verifyIngestCaller } from "../_shared/github-oidc-auth.ts";
import { parseIngestBody } from "../_shared/official-doc-ingest.ts";

/**
 * official-doc-ingest — 官方文件（施政報告、總預算、議事錄）逐頁文字灌入端（2026-11-30，「查做了沒」第二支）。
 *
 * 沒有排程、沒有任何派工臂會叫它；之後由 policy-ops 的上傳端（scripts/progress-check）手動或排程送進來。
 * 驗身分（Authorization: Bearer，兩條擇一；沒有 cron，不需要 x-cron-secret）：
 *   1. service role key（比對用恆定時間，同 console-fetch）；
 *   2. GitHub Actions OIDC token（_shared/github-oidc-auth.ts：驗簽章與指定的儲存庫、workflow、main 分支、手動觸發）。
 * 請求 body：{ manifest, pages }，manifest 是切頁程式的 manifest.json（county、agency、doc_type、source_url、sha256、page_count…），
 * pages 是 [{ n, text, needs_ocr? }]。單次上限 600 頁、每頁 20,000 字（_shared/official-doc-ingest.ts，與資料表 CHECK 同一組數字）。
 * 寫入走資料庫的 SECURITY DEFINER 函式 official_document_ingest（只授權 service_role）：同 (source_url, sha256) 頁已灌齊不重灌。
 *
 * 回應：{ success: true, document_id, page_count, status: "inserted" | "completed" | "unchanged", elapsed_ms }；
 * 失敗 { success: false, error }：400 參數錯、401 未授權、405 方法錯、500 資料庫錯（細節只寫日誌、不回給呼叫者）。
 */

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

/** 模組層級：同一個執行個體的多次呼叫共用公鑰快取 */
const githubKeys = createJwksKeySource();

Deno.serve(async (req) => {
  if (req.method !== "POST") return json({ success: false, error: "method not allowed" }, 405);

  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const check = await verifyIngestCaller(req.headers, { serviceRoleKey, getKey: githubKeys });
  if (!check.ok) return json({ success: false, error: check.error }, check.status);
  if (!serviceRoleKey || !supabaseUrl) return json({ success: false, error: "缺少 SUPABASE_URL／SUPABASE_SERVICE_ROLE_KEY" }, 500);

  const started = Date.now();
  const parsed = parseIngestBody(await req.text());
  if (!parsed.ok) return json({ success: false, error: parsed.error }, 400);

  const supabase = createClient(supabaseUrl, serviceRoleKey);
  const { data, error } = await supabase.rpc("official_document_ingest", {
    p_manifest: parsed.value.manifest,
    p_pages: parsed.value.pages,
  });
  if (error) {
    console.error("official-doc-ingest：灌入失敗：", error.code, error.message);
    // 資料庫的參數檢查（22023）是呼叫者的錯，其餘當伺服器錯
    return json({ success: false, error: error.code === "22023" ? error.message : "灌入失敗" }, error.code === "22023" ? 400 : 500);
  }
  const row = (Array.isArray(data) ? data[0] : data) as { doc_id: number; pages: number; status: string } | null;
  if (!row) return json({ success: false, error: "灌入沒有回傳結果" }, 500);
  return json({ success: true, document_id: row.doc_id, page_count: row.pages, status: row.status, elapsed_ms: Date.now() - started });
});
