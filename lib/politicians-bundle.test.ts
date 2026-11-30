import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1";
import { BUNDLE_MAX_AGE_MS, bundleStaticEnabled, bundleUrl, firstAvailable, parseBundle } from "./politicians-bundle.ts";

const NOW = Date.parse("2026-11-30T12:30:00Z");
const rows = (n: number) => Array.from({ length: n }, (_, i) => ({ id: String(i) }));
const env = (generatedAt: string, n = 2000) => ({ generated_at: generatedAt, count: n, data: rows(n) });

Deno.test("開關：只有 on 才開，預設關", () => {
  assertEquals(bundleStaticEnabled("on"), true);
  assertEquals(bundleStaticEnabled(" ON "), true);
  for (const v of [undefined, "", "off", "true", "1", null, 1]) assertEquals(bundleStaticEnabled(v), false);
});

Deno.test("網址帶小時戳：同小時相同、跨小時不同；網址尾端斜線不重複", () => {
  const a = bundleUrl("https://x.supabase.co/", NOW);
  assertEquals(a, bundleUrl("https://x.supabase.co", NOW + 20 * 60_000));
  assert(a.startsWith("https://x.supabase.co/storage/v1/object/public/bundles/politicians-with-policies.json?v="));
  assert(a !== bundleUrl("https://x.supabase.co", NOW + 3_600_000));
});

Deno.test("新鮮度：3 小時內可用，剛好超過就不用", () => {
  const fresh = new Date(NOW - BUNDLE_MAX_AGE_MS).toISOString();
  assertEquals(parseBundle(env(fresh), NOW).ok, true);
  const stale = new Date(NOW - BUNDLE_MAX_AGE_MS - 1000).toISOString();
  assertEquals(parseBundle(env(stale), NOW), { ok: false, reason: "stale" });
});

Deno.test("不可用的預產檔：格式錯、時間錯、未來時間、人數太少", () => {
  assertEquals(parseBundle(null, NOW), { ok: false, reason: "bad_shape" });
  assertEquals(parseBundle([], NOW), { ok: false, reason: "bad_shape" });
  assertEquals(parseBundle({ data: rows(2000) }, NOW), { ok: false, reason: "bad_shape" });
  assertEquals(parseBundle(env("not-a-date"), NOW), { ok: false, reason: "bad_time" });
  assertEquals(parseBundle(env(new Date(NOW + 3_600_000).toISOString()), NOW), { ok: false, reason: "bad_time" });
  assertEquals(parseBundle(env(new Date(NOW).toISOString(), 10), NOW), { ok: false, reason: "too_few" });
});

Deno.test("退回順序：預產檔 → RPC → 分頁；前面可用就不碰後面", async () => {
  const calls: string[] = [];
  const mk = (name: string, out: number[] | null | Error) => async () => {
    calls.push(name);
    if (out instanceof Error) throw out;
    return out;
  };
  assertEquals(await firstAvailable([mk("static", [1]), mk("rpc", [2]), mk("pages", [3])]), [1]);
  assertEquals(calls, ["static"]);

  calls.length = 0;
  assertEquals(await firstAvailable([mk("static", null), mk("rpc", [2]), mk("pages", [3])]), [2]);
  assertEquals(calls, ["static", "rpc"]);

  calls.length = 0;
  assertEquals(await firstAvailable([mk("static", new Error("x")), mk("rpc", new Error("y")), mk("pages", [3])]), [3]);
  assertEquals(calls, ["static", "rpc", "pages"]);
});

Deno.test("最後一個來源失敗要丟出去，不吞", async () => {
  await assertRejects(() => firstAvailable([async () => null, async () => { throw new Error("pages down"); }]), Error, "pages down");
});
