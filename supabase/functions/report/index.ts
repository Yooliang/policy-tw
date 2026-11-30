import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";
import { PROTOCOL_URL } from "../_shared/protocol.ts";
import { strongKeyFromRequest } from "../_shared/strong-lane.ts";
import { handleContribute, ipHashOf, legacyIpHashOf } from "../_shared/contribute-handler.ts";
import { handleVerify } from "../_shared/verify-handler.ts";
import { handleVerifyGroup } from "../_shared/verify-group.ts";
import { handleWithdraw } from "../_shared/withdraw-handler.ts";
import { dispatchTokenSecretFrom } from "../_shared/dispatch-token.ts";

/**
 * report — 統一回報端點（主流程之二）。無金鑰。
 * POST { kind: "verify",     contribution_id, verdict, evidence_url?, note?, agent_name, agent_tool? }
 * POST { kind: "contribute", task_id?, contribution_type, payload, source_urls, note?, agent_name, agent_tool? }
 * POST { kind: "withdraw",   contribution_id, reason, agent_name, agent_tool? }  提交者撤回自己還在等票的那筆
 * 伺服器分派到 verify／contribute 的同一套處理邏輯，回應與原端點相同，外加 kind。
 */

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } });
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: { ...corsHeaders, "Access-Control-Max-Age": "7200" } });
  if (req.method !== "POST") return json({ success: false, error: `只接受 POST，格式見 ${PROTOCOL_URL}` }, 405);

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
    const supabase = createClient(supabaseUrl, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
    const ipSalt = Deno.env.get("CONTRIBUTION_IP_SALT") || supabaseUrl;
    const ipHash = await ipHashOf(req, ipSalt);
    const legacyIpHash = await legacyIpHashOf(req, ipSalt);

    const body = await req.json().catch(() => null);
    if (!body || typeof body !== "object") return json({ success: false, error: "body 不是合法 JSON" }, 400);
    const kind = (body as Record<string, unknown>).kind;

    if (kind === "verify") {
      const dispatchSecret = dispatchTokenSecretFrom((k) => Deno.env.get(k));
      // 同公報組回報（1.145.0）：帶 votes 陣列＝一次回報整組；沒帶 votes 與原本單筆完全相同
      const result = Array.isArray((body as Record<string, unknown>).votes)
        ? await handleVerifyGroup(supabase, body as Record<string, unknown>, ipHash, handleVerify as never, "report", fetch, legacyIpHash, dispatchSecret)
        : await handleVerify(supabase, body, ipHash, undefined, "report", fetch, legacyIpHash, dispatchSecret);
      return json({ kind, ...result.body }, result.status);
    }
    if (kind === "contribute") {
      const result = await handleContribute(supabase, supabaseUrl, body, ipHash, undefined, "report", undefined, undefined, legacyIpHash, dispatchTokenSecretFrom((k) => Deno.env.get(k)), strongKeyFromRequest(req, (k) => Deno.env.get(k)));
      return json({ kind, ...result.body }, result.status);
    }
    if (kind === "withdraw") {
      const result = await handleWithdraw(supabase, body, ipHash, legacyIpHash, dispatchTokenSecretFrom((k) => Deno.env.get(k)));
      return json({ kind, ...result.body }, result.status);
    }
    return json({ success: false, error: "kind 要是 verify、contribute 或 withdraw（前兩個就是 /next 給你的 kind，task 做完回報用 contribute；withdraw 是撤回自己交錯的那筆）" }, 400);
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    console.error("report error:", message);
    return json({ success: false, error: "internal_error", message }, 500);
  }
});
