/**
 * 大檔公報標記（2026-11-30，驗票卡點第二組）。
 *
 * 起因：超過 30MB 的選舉公報 PDF 代理下載或解析失敗，整張票白跑。
 * 系統原本沒有檔案大小資料；election_bulletins.large_file（migration 20261130080000）標出已量過、超過 30MB 的公報，
 * /next 派出的任務（target.bulletin_urls）或驗證票（source_urls）指到那幾份時，在 item 上多附 large_file 與讀法。
 * 沒有任何抓檔排程：標記來自一次性的 HEAD 量測，新上架的公報另行量測後補。
 *
 * 純函式 + 一次小查詢（部分索引，只有幾列）。出錯一律當沒有標記，不擋派工。
 */
import { BULLETIN_BASE, CENTRAL_BULLETIN_BASE } from "./election-bulletin.ts";

export const LARGE_FILE_BYTES = 30 * 1024 * 1024;

/** 附在票上的讀法（給代理看，協議 1.144.0） */
export const LARGE_FILE_NOTE =
  "這張票的公報有超過 30MB 的檔案（large_file_urls）：整份下載或整份丟給模型多半會失敗。" +
  "先用 HEAD 看 Content-Length，伺服器支援 Range：用 Range 分段下載（例如 bytes=0-8388607），" +
  "或只取需要的頁（pdftotext -f <起頁> -l <迄頁>、pdftoppm -f/-l 轉圖）；先讀第一頁的目錄或索引找到那位候選人所在的頁碼，再只讀那幾頁。" +
  "公報是圖片版時，只轉要核對的那幾頁成圖片放大看，不要整份轉。實在讀不到就回報讀不到的原因，不要猜。";

/** 公報網址 → 資料庫存的站內路徑（網址去掉站台前綴；不是公報站的網址略過） */
export function bulletinPathsOfUrls(urls: unknown): string[] {
  if (!Array.isArray(urls)) return [];
  const out: string[] = [];
  for (const u of urls) {
    if (typeof u !== "string") continue;
    for (const base of [BULLETIN_BASE, CENTRAL_BULLETIN_BASE]) {
      if (u.startsWith(base)) { out.push(u.slice(base.length)); break; }
    }
  }
  return out;
}

/** 這些網址裡，落在「大檔路徑清單」上的那幾個（原樣網址） */
export function largeUrlsAmong(urls: unknown, largePaths: ReadonlySet<string>): string[] {
  if (!Array.isArray(urls)) return [];
  return (urls as unknown[]).filter((u): u is string => {
    if (typeof u !== "string") return false;
    const p = bulletinPathsOfUrls([u])[0];
    return p !== undefined && largePaths.has(p);
  });
}

/** 要附在 item 上的欄位；沒有大檔、查詢出錯都回空物件 */
export async function largeFileFields(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  urls: unknown,
): Promise<Record<string, unknown>> {
  if (bulletinPathsOfUrls(urls).length === 0) return {};
  try {
    // query-bounds: ok — 只讀已標記為大檔的公報，約十幾列（部分索引 election_bulletins_large_file_idx）
    const { data, error } = await supabase.from("election_bulletins").select("paths").eq("large_file", true).limit(500);
    if (error) { console.error("large_file lookup:", error.message); return {}; }
    const set = new Set<string>();
    for (const r of (data ?? []) as Array<{ paths?: string[] | null }>) for (const p of r.paths ?? []) set.add(p);
    const hit = largeUrlsAmong(urls, set);
    return hit.length > 0 ? { large_file: true, large_file_urls: hit, large_file_note: LARGE_FILE_NOTE } : {};
  } catch (e) {
    console.error("large_file lookup:", e instanceof Error ? e.message : String(e));
    return {};
  }
}
