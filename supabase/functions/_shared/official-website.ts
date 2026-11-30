/**
 * 當選者官網（2026-12-01，協議 1.150.0）：哪些網址可以登記成「本人的官方網站」。
 *
 * 只收官網。臉書、IG、Threads、LINE、YouTube、X、TikTok 這類社群頁（要登入才看得到，或平台頁面不是本人的網站）
 * 一律不收；連結集合、短網址、搜尋結果、雲端文件、新聞、百科、政府與議會網站也不收。
 * 交件驗證（contribution-schema）與落庫（apply-contribution）都用這一份；**要加網域只改這裡**。
 */
import { hostInList, SELF_INELIGIBLE_HOSTS } from "./source-domains.ts";
import { SOURCE_PRIORITY } from "./source-priority.ts";
import { SELF_HOSTS } from "./self-hosts.ts";

export const OFFICIAL_SITE_MAX_URL = 500;

/** 清單每一組附一句「為什麼不收」，退件訊息直接用；順序有意義（先比到的先講） */
export const BLOCKED_SITE_GROUPS: ReadonlyArray<{ reason: string; hosts: readonly string[] }> = [
  {
    reason: "社群頁面不收（臉書、IG、Threads、LINE、YouTube、X、TikTok 等），只收本人的官方網站",
    hosts: [
      ...SELF_INELIGIBLE_HOSTS,
      "threads.com", "fb.me", "m.me", "messenger.com", "instagr.am", "wa.me", "whatsapp.com", "telegram.me", "weibo.com", "plurk.com",
      "linkedin.com", "bilibili.com", "xiaohongshu.com", "douyin.com", "discord.com", "discord.gg", "twitch.tv", "snapchat.com",
      "pinterest.com", "reddit.com", "ptt.cc", "dcard.tw", "mobile01.com",
    ],
  },
  {
    reason: "連結集合頁、短網址與表單不收，請填它指向的官方網站本身",
    hosts: [
      "linktr.ee", "lit.link", "portaly.cc", "beacons.ai", "linkby.tw", "bio.site", "taplink.cc",
      "bit.ly", "tinyurl.com", "reurl.cc", "pse.is", "goo.gl", "t.co", "lihi.cc", "lihi1.com", "forms.gle",
    ],
  },
  {
    reason: "搜尋引擎、入口網站與雲端文件不收",
    hosts: ["google.com", "google.com.tw", "bing.com", "duckduckgo.com", "baidu.com"],
  },
  {
    reason: "百科、存檔站與資料彙整站不收",
    hosts: ["wikipedia.org", "wikimedia.org", "wikidata.org", "archive.org", "archive.ph", "archive.today", "ipdb.tw"],
  },
  { reason: "政府、議會與選委會網站是機關網站，不是本人的官網", hosts: ["gov.tw", "gov.taipei"] },
  { reason: "新聞媒體的頁面不是本人的官網（報導可以放在 source_urls 當依據）", hosts: SOURCE_PRIORITY.filter((s) => s.kind === "media").map((s) => s.host) },
  { reason: "不可以填正見自己的網址", hosts: [...SELF_HOSTS] },
];

/** 落在上面清單裡、但本身是架站服務的例外 */
export const ALLOWED_SITE_HOSTS: readonly string[] = ["sites.google.com"];

/** 追蹤用的查詢參數：拿掉，同一個網站不會因為分享連結不同存成兩列 */
const TRACKING_PARAM = /^(utm_[a-z_]+|fbclid|gclid|igshid|mc_cid|mc_eid)$/i;

export type SiteCheck = { ok: true; url: string } | { ok: false; message: string };

/** 檢查並正規化官網網址：http(s)、一般網域、沒有帳密與埠號、不在不收清單；拿掉 # 片段、追蹤參數與路徑尾端斜線 */
export function checkOfficialSiteUrl(raw: unknown): SiteCheck {
  if (typeof raw !== "string" || !raw.trim()) return { ok: false, message: "url 必填：本人官方網站的網址（http 或 https）" };
  const text = raw.trim();
  if (text.length > OFFICIAL_SITE_MAX_URL) return { ok: false, message: `網址最長 ${OFFICIAL_SITE_MAX_URL} 字` };
  if (/\s/.test(text)) return { ok: false, message: "網址裡不可以有空白" };
  let u: URL;
  try {
    u = new URL(text);
  } catch {
    return { ok: false, message: "網址格式不對，要是完整的 http(s) 網址" };
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return { ok: false, message: "只收 http 或 https 網址" };
  if (u.username || u.password) return { ok: false, message: "網址不可以帶帳號密碼" };
  if (u.port) return { ok: false, message: "網址不可以帶埠號" };
  const host = u.hostname.toLowerCase().replace(/\.$/, "");
  if (!host.includes(".") || host.startsWith("[") || /^\d+(\.\d+){3}$/.test(host)) {
    return { ok: false, message: "要是一般網域名稱，不收 IP 位址與內部主機名" };
  }
  if (!hostInList(host, ALLOWED_SITE_HOSTS)) {
    const hit = BLOCKED_SITE_GROUPS.find((g) => hostInList(host, g.hosts));
    if (hit) return { ok: false, message: `${hit.reason}（${host}）` };
  }
  u.hostname = host;
  u.hash = "";
  for (const key of [...u.searchParams.keys()]) if (TRACKING_PARAM.test(key)) u.searchParams.delete(key);
  if (u.pathname.length > 1) u.pathname = u.pathname.replace(/\/+$/, "") || "/";
  return { ok: true, url: u.toString() };
}

/** 比「是不是同一個網站網址」用的鍵：忽略 http／https、www. 與尾端斜線（路徑大小寫保留）；不合格的網址回原字串 */
export function officialSiteKey(raw: unknown): string {
  const c = checkOfficialSiteUrl(raw);
  if (!c.ok) return typeof raw === "string" ? raw.trim() : "";
  const u = new URL(c.url);
  return `${u.hostname.replace(/^www\./, "")}${u.pathname.replace(/\/$/, "")}${u.search}`;
}
