import { isConsoleOwner, verifyFirebaseIdToken, type FirebaseIdTokenClaims } from "./firebase-id-token.ts";

/**
 * console-admin 的業務邏輯（抽出來跟 Deno.serve 分開，才能在不打真的網路／資料庫的情況下單元測試——
 * 2026-10-09 agy 審查第 8 點：index.ts 本身完全沒有自動化測試，問題 2（錯誤訊息被轉成 "[object Object]"）、
 * 問題 3（空字串沒正規化成 null）、問題 5（簽名解碼例外沒攔）都是因此在測試階段漏掉的。
 *
 * index.ts 只負責：讀環境變數組出 RpcClient、呼叫 handleConsoleAdmin()、把 Response 原樣送出去。
 */

export interface RpcResult {
  data: unknown;
  error: unknown;
}
/** 呼叫一支 RPC（single row）；真正的實作在 index.ts 用 supabase-js 的 .rpc(fn, args).single() 包一層 */
export type RpcClient = (fn: string, args: Record<string, unknown>) => Promise<RpcResult>;

/**
 * 額度設定四個數字的欄位與上下限（#769；照 migration 20261029080000_quota_settings.sql 的 CHECK）。
 * 前端 src/lib/quota.ts 有一份同樣的表，改這裡要一起改。
 */
export const QUOTA_FIELDS = [
  { key: "per_ip_submit", min: 10, max: 2000 },
  { key: "per_ip_verify", min: 10, max: 5000 },
  { key: "per_ditrust_submit", min: 10, max: 5000 },
  { key: "per_ditrust_verify", min: 10, max: 10000 },
] as const;

/** 站台白名單（2026-10-10 日本站）：body.site 只收這兩個字面值，永遠不接受 schema 名稱。 */
export const CONSOLE_SITES = ["tw", "jp"] as const;
export type ConsoleSite = typeof CONSOLE_SITES[number];

export interface ConsoleAdminDeps {
  /** 台灣站（public schema）的 RPC */
  rpc: RpcClient;
  /** 日本站（policy_jp schema）的 RPC；沒給就拒絕 site=jp（500） */
  rpcJp?: RpcClient;
  /** 這個 Firebase 專案的 id（aud／iss 都要對得上） */
  projectId: string;
  /** 主控台擁有者信箱 */
  ownerEmail: string;
  /** 可注入（測試用自己簽的金鑰）；不給就用真的 Google JWKS */
  verifyToken?: typeof verifyFirebaseIdToken;
}

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } });
}
export function corsPreflight(): Response {
  return new Response("ok", { headers: { ...corsHeaders, "Access-Control-Max-Age": "7200" } });
}

function bearerOf(headers: Headers): string | null {
  const h = headers.get("authorization") ?? "";
  return h.toLowerCase().startsWith("bearer ") ? h.slice(7).trim() : null;
}
function nonEmpty(v: unknown): v is string {
  return typeof v === "string" && v.trim().length > 0;
}
function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * 空字串正規化成 null（agy 審查第 3 點）：前端 `<input type="date">`／下拉選單留空常送出 ""，直接當參數傳給 SQL 函式會撞
 * `invalid input syntax for type date: ""` 或 CHECK 約束違反（election_type 既不是 NULL 也不是合法值）。這裡統一在送進 RPC
 * 之前把空字串（trim 後長度 0）變成 null；非字串（例如已經是 null、或打錯型別送數字）原樣放行，讓 RPC／資料庫自己的檢查處理。
 */
export function blank<T>(v: T): T | null {
  return typeof v === "string" && v.trim().length === 0 ? null : v;
}

/**
 * 從 catch 到的值安全取出錯誤訊息（agy 審查第 2 點）：supabase-js 的 RPC 錯誤是 PostgrestError
 * （`{ message, details, hint, code }`，不是 `Error` 實例），`e instanceof Error` 為 false 時原本會整個物件
 * 丟給 `String(e)` 變成 `"[object Object]"`，使用者看不到真正的失敗原因（reason 必填、CHECK 違反訊息等）。
 */
export function errorMessage(e: unknown): string {
  if (e instanceof Error) return e.message;
  if (e && typeof e === "object" && "message" in e && typeof (e as { message: unknown }).message === "string") {
    return (e as { message: string }).message;
  }
  return String(e);
}

export async function handleConsoleAdmin(req: Request, deps: ConsoleAdminDeps): Promise<Response> {
  if (req.method === "OPTIONS") return corsPreflight();
  if (req.method !== "POST") return json({ success: false, error: "method not allowed" }, 405);

  const token = bearerOf(req.headers);
  if (!token) return json({ success: false, error: "缺少 Authorization: Bearer <Firebase ID token>" }, 401);

  const verify = deps.verifyToken ?? verifyFirebaseIdToken;
  const verified = await verify(token, { projectId: deps.projectId });
  if (!verified.ok) return json({ success: false, error: `驗證失敗：${verified.reason}` }, verified.reason === "jwks_unavailable" ? 503 : 401);
  const claims: FirebaseIdTokenClaims = verified.claims;
  if (!isConsoleOwner(claims, deps.ownerEmail)) return json({ success: false, error: "此帳號沒有權限" }, 403);
  const agentEmail = claims.email!;

  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return json({ success: false, error: "body 不是合法的 JSON" }, 400);
  }
  const action = body.action;

  // site 白名單：只認 "tw"／"jp"（沒給＝tw，維持舊呼叫端相容）；其他任何值（含 schema 名稱、大小寫變體、非字串）一律 400
  const site = body.site === undefined || body.site === null ? "tw" : body.site;
  if (site !== "tw" && site !== "jp") return json({ success: false, error: "site 只能是 tw 或 jp" }, 400);
  const rpc = site === "jp" ? deps.rpcJp : deps.rpc;
  if (!rpc) return json({ success: false, error: "日本站尚未設定" }, 500);
  // 選舉 id：台灣站是整數，日本站是 election_key 字串
  const electionIdOk = (v: unknown) => (site === "jp" ? nonEmpty(v) : typeof v === "number");
  const electionIdOrNull = (v: unknown) => (site === "jp" ? (nonEmpty(v) ? v.trim() : null) : typeof v === "number" ? v : null);

  // 讀設定頁（開關落地批 1）：白名單與現值，唯讀、不用理由；目前只有台灣站
  if (action === "settings_list" || action === "setting_save") {
    if (site !== "tw") return json({ success: false, error: "設定頁目前只支援台灣站" }, 400);
  }
  if (action !== "settings_list" && !nonEmpty(body.reason)) return json({ success: false, error: "reason 必填" }, 400);

  try {
    if (action === "settings_list") {
      const { data, error } = await deps.rpc("console_admin_settings", {});
      if (error) throw error;
      return json({ success: true, row: data });
    }

    if (action === "setting_save") {
      // 白名單、型別、上下限都由 RPC 判（console_setting_spec 是唯一真相），這裡只擋形狀
      if (!nonEmpty(body.group)) return json({ success: false, error: "group 必填" }, 400);
      if (!isObject(body.values)) return json({ success: false, error: "values 必填（要改的欄位：值）" }, 400);
      if (body.key !== undefined && body.key !== null && !isObject(body.key)) return json({ success: false, error: "key 要是物件" }, 400);
      const { data, error } = await deps.rpc("console_admin_setting_save", {
        p_group: body.group,
        p_key: body.key ?? null,
        p_values: body.values,
        p_reason: body.reason,
        p_set_by: agentEmail,
      });
      if (error) throw error;
      return json({ success: true, row: data });
    }

    if (action === "override_create") {
      if (!nonEmpty(body.activity)) return json({ success: false, error: "activity 必填" }, 400);
      if (!["open", "closed", "window"].includes(String(body.force))) return json({ success: false, error: "force 必須是 open／closed／window" }, 400);
      const { data, error } = await rpc("console_admin_override_create", {
        p_activity: body.activity,
        p_election_id: electionIdOrNull(body.election_id),
        p_election_type: blank(body.election_type ?? null),
        p_force: body.force,
        p_open_from: blank(body.open_from ?? null),
        p_open_until: blank(body.open_until ?? null),
        p_reason: body.reason,
        p_expires_at: blank(body.expires_at ?? null),
        p_created_by: agentEmail,
      });
      if (error) throw error;
      return json({ success: true, row: data });
    }

    if (action === "override_revoke") {
      if (typeof body.id !== "number") return json({ success: false, error: "id 必填（覆寫的 id）" }, 400);
      const { data, error } = await rpc("console_admin_override_revoke", {
        p_id: body.id, p_reason: body.reason, p_revoked_by: agentEmail,
      });
      if (error) throw error;
      return json({ success: true, row: data });
    }

    if (action === "milestone_set") {
      if (!electionIdOk(body.election_id)) return json({ success: false, error: "election_id 必填" }, 400);
      if (!nonEmpty(body.kind)) return json({ success: false, error: "kind 必填" }, 400);
      if (!nonEmpty(body.on_date)) return json({ success: false, error: "on_date 必填" }, 400);
      if (!nonEmpty(body.status)) return json({ success: false, error: "status 必填" }, 400);
      const { data, error } = await rpc("console_admin_milestone_set", {
        p_election_id: site === "jp" ? String(body.election_id).trim() : body.election_id,
        p_kind: body.kind,
        p_election_type: blank(body.election_type ?? null),
        p_on_date: body.on_date,
        p_status: body.status,
        p_reason: body.reason,
        p_set_by: agentEmail,
      });
      if (error) throw error;
      return json({ success: true, row: data });
    }

    if (action === "rule_save") {
      // 派工規則（2026-10-13 維護者裁決：規則的值可從主控台改）：兩站的規則都在 shared.dispatch_plan，
      // 寫入的 RPC 在 public、用 p_site 分站，所以不管 site 都走台灣站的 client（日本站 client 固定 policy_jp schema，叫不到它）
      const id = body.id === undefined || body.id === null ? null : body.id;
      if (id !== null && (typeof id !== "number" || !Number.isInteger(id))) return json({ success: false, error: "id 要是規則的整數 id（新增就不給或給 null）" }, 400);
      if (!body.rule || typeof body.rule !== "object" || Array.isArray(body.rule)) return json({ success: false, error: "rule 必填（要改的欄位：值）" }, 400);
      const { data, error } = await deps.rpc("console_admin_rule_save", {
        p_site: site,
        p_id: id,
        p_rule: body.rule,
        p_reason: body.reason,
        p_set_by: agentEmail,
      });
      if (error) throw error;
      return json({ success: true, row: data });
    }

    if (action === "quota_settings_save") {
      // 額度設定（#769）：RPC 在 public、用 p_site 分站（同 rule_save，不管 site 都走台灣站 client）；
      // 這裡先擋整數與上下限，資料庫 CHECK 是第二道
      for (const f of QUOTA_FIELDS) {
        const v = body[f.key];
        if (typeof v !== "number" || !Number.isInteger(v)) return json({ success: false, error: `${f.key} 要是整數` }, 400);
        if (v < f.min || v > f.max) return json({ success: false, error: `${f.key} 要在 ${f.min}～${f.max} 之間` }, 400);
      }
      const { data, error } = await deps.rpc("console_admin_quota_settings_save", {
        p_site: site,
        p_per_ip_submit: body.per_ip_submit,
        p_per_ip_verify: body.per_ip_verify,
        p_per_ditrust_submit: body.per_ditrust_submit,
        p_per_ditrust_verify: body.per_ditrust_verify,
        p_reason: body.reason,
        p_set_by: agentEmail,
      });
      if (error) throw error;
      return json({ success: true, row: data });
    }

    return json({ success: false, error: `不認得的 action：${String(action)}（要是 override_create／override_revoke／milestone_set／rule_save／quota_settings_save／settings_list／setting_save）` }, 400);
  } catch (e) {
    // RPC 的 RAISE EXCEPTION（reason 必填、找不到可撤銷的覆寫、kind 不合法）與 CHECK 違反都是使用者端的輸入問題，回 400；
    // 其他（連線失敗等）才是伺服器端的問題。supabase-js 把 RPC 的錯誤都包成同一種形狀，這裡沒辦法細分，一律 400
    // ——寧可讓使用者看到「反正是輸入錯了」，也不要把真的系統錯誤誤判成使用者的錯被吞掉（這裡還是會把 message 原文帶出去，使用者看得出差異）。
    return json({ success: false, error: errorMessage(e) }, 400);
  }
}
