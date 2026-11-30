/**
 * official-doc-ingest 的請求驗證（純函式，2026-11-30）。
 *
 * body＝{ manifest, pages }：manifest 是 policy-ops 切頁程式（scripts/progress-check）寫的 manifest.json，
 * pages 是 [{ n, text, needs_ocr? }]。這裡先擋一次給呼叫者看得懂的 400；
 * 資料庫函式 official_document_ingest 會再驗一遍（直接打 RPC 也擋）。
 * 上限數字與 migration 20261130110000 的 CHECK 是同一組，測試對齊。
 */

export const MAX_PAGES = 600;
export const MAX_PAGE_CHARS = 20_000;
/** 整份 body 的字元上限：600 頁 × 20,000 字的理論上限太大，實跑最大的一份（高雄總預算 511 頁）約 43 萬字，抓 5 MB 字元當天花板 */
export const MAX_BODY_CHARS = 5_000_000;

export interface IngestPage {
  n: number;
  text: string;
  needs_ocr?: boolean;
}

export interface IngestRequest {
  manifest: Record<string, unknown>;
  pages: IngestPage[];
}

export type ParseResult = { ok: true; value: IngestRequest } | { ok: false; error: string };

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const nonEmpty = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";

export function parseIngestBody(raw: string): ParseResult {
  if (raw.length > MAX_BODY_CHARS) return { ok: false, error: `請求太大（上限 ${MAX_BODY_CHARS} 字元）` };
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return { ok: false, error: "body 不是合法的 JSON" };
  }
  if (!isObj(body)) return { ok: false, error: "body 必須是物件" };
  const { manifest, pages } = body;
  if (!isObj(manifest)) return { ok: false, error: "manifest 必須是物件" };
  if (!Array.isArray(pages)) return { ok: false, error: "pages 必須是陣列" };

  if (!nonEmpty(manifest.county)) return { ok: false, error: "manifest.county 必填" };
  if (manifest.agency !== "政府" && manifest.agency !== "議會") return { ok: false, error: "manifest.agency 只能是「政府」或「議會」" };
  if (!nonEmpty(manifest.doc_type)) return { ok: false, error: "manifest.doc_type 必填" };
  if (!nonEmpty(manifest.source_url) || !/^https?:\/\//.test(manifest.source_url.trim())) {
    return { ok: false, error: "manifest.source_url 必須是 http(s) 網址" };
  }
  if (typeof manifest.sha256 !== "string" || !/^[0-9a-f]{64}$/i.test(manifest.sha256.trim())) {
    return { ok: false, error: "manifest.sha256 必須是 64 位十六進位" };
  }
  const pc = manifest.page_count;
  if (typeof pc !== "number" || !Number.isInteger(pc) || pc < 1 || pc > MAX_PAGES) {
    return { ok: false, error: `manifest.page_count 必須是 1～${MAX_PAGES} 的整數` };
  }
  if (pages.length !== pc) return { ok: false, error: `pages 有 ${pages.length} 頁，manifest.page_count 是 ${pc}` };
  if (manifest.file_bytes != null && (typeof manifest.file_bytes !== "number" || manifest.file_bytes < 0)) {
    return { ok: false, error: "manifest.file_bytes 必須是非負數字" };
  }
  if (manifest.fetched_at != null && (typeof manifest.fetched_at !== "string" || Number.isNaN(Date.parse(manifest.fetched_at)))) {
    return { ok: false, error: "manifest.fetched_at 不是合法時間" };
  }

  const seen = new Set<number>();
  const out: IngestPage[] = [];
  for (const p of pages) {
    if (!isObj(p)) return { ok: false, error: "pages 的每一項必須是物件" };
    const n = p.n;
    if (typeof n !== "number" || !Number.isInteger(n) || n < 1 || n > pc) return { ok: false, error: `頁碼要在 1～${pc}（收到 ${String(n)}）` };
    if (seen.has(n)) return { ok: false, error: `頁碼 ${n} 重複` };
    seen.add(n);
    if (typeof p.text !== "string") return { ok: false, error: `第 ${n} 頁缺 text` };
    if ([...p.text].length > MAX_PAGE_CHARS) return { ok: false, error: `第 ${n} 頁超過 ${MAX_PAGE_CHARS} 字` };
    if (p.needs_ocr != null && typeof p.needs_ocr !== "boolean") return { ok: false, error: `第 ${n} 頁 needs_ocr 必須是布林` };
    out.push({ n, text: p.text, ...(p.needs_ocr != null ? { needs_ocr: p.needs_ocr } : {}) });
  }
  return { ok: true, value: { manifest, pages: out } };
}
