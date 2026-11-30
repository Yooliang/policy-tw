/**
 * 查做了沒（2026-11-30）：交件端的原句守門。
 * 「有進度」一定要帶文件 id、頁碼與原句，而且原句要逐字出現在那一頁（兩邊去空白）。
 * 比對在資料庫（progress_year_quote_ok），落庫端的觸發器再擋一次。
 * 沒有原句的「有進度」整批退（400，不算被拒）；查詢出錯不擋，交給落庫端。
 */
type RpcClient = {
  rpc: (fn: string, args: Record<string, unknown>) => PromiseLike<{ data: unknown; error: unknown }>;
};

export interface QuoteProblem {
  index: number;
  message: string;
}

export function isProgressYearHasProgress(item: { contribution_type: string; payload: unknown }): boolean {
  if (item.contribution_type !== "policy_progress") return false;
  const p = (item.payload ?? {}) as Record<string, unknown>;
  return p.verdict === "has_progress";
}

export async function progressYearQuoteProblems(
  supabase: RpcClient,
  items: ReadonlyArray<{ contribution_type: string; payload: unknown }>,
): Promise<QuoteProblem[]> {
  const out: QuoteProblem[] = [];
  for (let index = 0; index < items.length; index++) {
    if (!isProgressYearHasProgress(items[index])) continue;
    const p = items[index].payload as Record<string, unknown>;
    const { data, error } = await supabase.rpc("progress_year_quote_ok", {
      p_doc: p.document_id, p_page: p.page_no, p_quote: p.quote,
    });
    if (error) {
      console.warn("[progress-year] quote check failed, leaving to apply", error);
      continue;
    }
    if (data !== true) {
      out.push({
        index,
        message: "無官方出處不收：quote 沒有逐字出現在 document_id／page_no 指的那一頁。請從候選頁全文原樣抄一句（8～400 字，不改寫、不拼接）；找不到原句就改交 no_public_progress",
      });
    }
  }
  return out;
}
