/** official-doc-ingest 的 GitHub OIDC 授權（2026-11-30）。金鑰在本機現產、JWKS 注入假的，不連網路。 */
import { assert, assertEquals } from "jsr:@std/assert@1";
import {
  createJwksKeySource,
  JWKS_FAILURE_COOLDOWN_MS,
  GITHUB_OIDC_ISSUER,
  JWKS_MIN_REFRESH_MS,
  JWKS_TTL_MS,
  OFFICIAL_DOC_UPLOAD_POLICY,
  verifyIngestCaller,
} from "./github-oidc-auth.ts";

const NOW = 1_800_000_000;
const SERVICE = "service-role-key-value";
const KID = "test-kid-1";
const DENIED = { ok: false, status: 401, error: "unauthorized" } as const;

const RSA = { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" };
const pair = await crypto.subtle.generateKey(RSA, true, ["sign", "verify"]);
const otherPair = await crypto.subtle.generateKey(RSA, true, ["sign", "verify"]);
const publicJwk = { ...await crypto.subtle.exportKey("jwk", pair.publicKey), kid: KID, use: "sig" };

const b64u = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const seg = (v: unknown) => b64u(new TextEncoder().encode(JSON.stringify(v)));

const CLAIMS: Readonly<Record<string, unknown>> = {
  iss: GITHUB_OIDC_ISSUER,
  aud: "policy-tw-official-doc-ingest",
  repository: "Yooliang/policy-ops",
  repository_id: "1407455761",
  repository_owner_id: "169524233",
  ref: "refs/heads/main",
  job_workflow_ref: "Yooliang/policy-ops/.github/workflows/official-docs-upload.yml@refs/heads/main",
  event_name: "workflow_dispatch",
  nbf: NOW - 300,
  iat: NOW,
  exp: NOW + 300,
};

async function sign(claims: unknown, header: unknown = { alg: "RS256", kid: KID, typ: "JWT" }, key = pair.privateKey): Promise<string> {
  const input = `${seg(header)}.${seg(claims)}`;
  const sig = await crypto.subtle.sign(RSA.name, key, new TextEncoder().encode(input));
  return `${input}.${b64u(new Uint8Array(sig))}`;
}

/** 假的 JWKS：記下抓了幾次 */
function fakeJwks(keys: unknown[] = [publicJwk]) {
  const state = { calls: 0, fail: false, keys, ms: NOW * 1000 };
  const getKey = createJwksKeySource({
    fetchJwks: () => {
      state.calls++;
      return state.fail ? Promise.reject(new Error("down")) : Promise.resolve({ keys: state.keys });
    },
    now: () => state.ms,
  });
  return { state, getKey };
}

async function call(token: string | null, jwks = fakeJwks(), serviceRoleKey: string | undefined = SERVICE) {
  const headers = new Headers(token === null ? {} : { authorization: `Bearer ${token}` });
  return await verifyIngestCaller(headers, { serviceRoleKey, getKey: jwks.getKey, nowSeconds: () => NOW });
}

Deno.test("放行條件：寫死的值", () => {
  assertEquals({ ...OFFICIAL_DOC_UPLOAD_POLICY }, {
    audience: "policy-tw-official-doc-ingest",
    repository: "Yooliang/policy-ops",
    repositoryId: "1407455761",
    repositoryOwnerId: "169524233",
    ref: "refs/heads/main",
    jobWorkflowRef: "Yooliang/policy-ops/.github/workflows/official-docs-upload.yml@refs/heads/main",
    eventName: "workflow_dispatch",
  });
});

Deno.test("正常的 OIDC token → 放行", async () => {
  assertEquals(await call(await sign(CLAIMS)), { ok: true, via: "github-oidc" });
});

Deno.test("時鐘誤差 60 秒內放行", async () => {
  assertEquals((await call(await sign({ ...CLAIMS, exp: NOW - 59 }))).ok, true);
  assertEquals((await call(await sign({ ...CLAIMS, nbf: NOW + 60 }))).ok, true);
});

Deno.test("service role 照舊放行，而且不去抓公鑰", async () => {
  const jwks = fakeJwks();
  assertEquals(await call(SERVICE, jwks), { ok: true, via: "service-role" });
  assertEquals(jwks.state.calls, 0);
});

Deno.test("沒帶授權、亂填、不是三段式 → 401，不抓公鑰", async () => {
  const jwks = fakeJwks();
  for (const t of [null, "", "wrong-key", "a.b", "a.b.c.d", "..", "a.b.c", "!!!.???.###"]) {
    assertEquals(await call(t, jwks), DENIED, String(t));
  }
  assertEquals(jwks.state.calls, 0);
});

Deno.test("函式端沒有 service role key：照舊 503，OIDC 也不放行（沒有金鑰寫不了庫）", async () => {
  const r = await call(await sign(CLAIMS), fakeJwks(), "");
  assert(!r.ok && r.status === 503);
});

// 每一列只有那一項不對，簽章與其他 claim 都正確
const ONE_WRONG: [string, Record<string, unknown>][] = [
  ["iss 不同", { iss: "https://token.actions.githubusercontent.com/" }],
  ["iss 缺", { iss: undefined }],
  ["aud 不同", { aud: "policy-tw" }],
  ["aud 是陣列", { aud: ["policy-tw-official-doc-ingest"] }],
  ["aud 缺", { aud: undefined }],
  ["repository 不同", { repository: "Yooliang/policy-tw" }],
  ["repository 缺", { repository: undefined }],
  ["repository_id 不同", { repository_id: "1407455762" }],
  ["repository_id 型別是數字", { repository_id: 1407455761 }],
  ["repository_owner_id 不同", { repository_owner_id: "1" }],
  ["repository_owner_id 型別是數字", { repository_owner_id: 169524233 }],
  ["ref 是別的分支", { ref: "refs/heads/feat/x" }],
  ["ref 缺", { ref: undefined }],
  ["workflow 檔名不同", { job_workflow_ref: "Yooliang/policy-ops/.github/workflows/other.yml@refs/heads/main" }],
  ["workflow 分支不同", { job_workflow_ref: "Yooliang/policy-ops/.github/workflows/official-docs-upload.yml@refs/heads/x" }],
  ["job_workflow_ref 缺", { job_workflow_ref: undefined }],
  ["event_name 是 push", { event_name: "push" }],
  ["event_name 是 pull_request", { event_name: "pull_request" }],
  ["event_name 缺", { event_name: undefined }],
  ["過期", { exp: NOW - 60 }],
  ["exp 缺", { exp: undefined }],
  ["exp 是字串", { exp: String(NOW + 300) }],
  ["nbf 在未來", { nbf: NOW + 61 }],
  ["nbf 缺", { nbf: undefined }],
  ["nbf 是字串", { nbf: String(NOW) }],
];

for (const [name, patch] of ONE_WRONG) {
  Deno.test(`只有一項不對就拒絕：${name}`, async () => {
    assertEquals(await call(await sign({ ...CLAIMS, ...patch })), DENIED);
  });
}

Deno.test("alg=none（有沒有簽章段都一樣）→ 拒絕", async () => {
  const unsigned = `${seg({ alg: "none", kid: KID })}.${seg(CLAIMS)}`;
  assertEquals(await call(`${unsigned}.`), DENIED);
  assertEquals(await call(`${unsigned}.AAAA`), DENIED);
});

Deno.test("HS256 混淆：拿公鑰當 HMAC 密鑰簽 → 拒絕", async () => {
  const input = `${seg({ alg: "HS256", kid: KID })}.${seg(CLAIMS)}`;
  const hmac = await crypto.subtle.importKey("raw", new TextEncoder().encode(JSON.stringify(publicJwk)), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", hmac, new TextEncoder().encode(input));
  assertEquals(await call(`${input}.${b64u(new Uint8Array(sig))}`), DENIED);
});

Deno.test("header 自稱別的演算法、帶 crit、缺 kid、kid 型別不對 → 拒絕（簽章本身是對的）", async () => {
  for (const header of [
    { alg: "RS512", kid: KID }, { alg: "rs256", kid: KID }, { kid: KID }, { alg: "RS256", kid: KID, crit: ["x"] },
    { alg: "RS256" }, { alg: "RS256", kid: "" }, { alg: "RS256", kid: 1 },
  ]) {
    assertEquals(await call(await sign(CLAIMS, header)), DENIED, JSON.stringify(header));
  }
});

Deno.test("未知 kid → 拒絕", async () => {
  assertEquals(await call(await sign(CLAIMS, { alg: "RS256", kid: "nobody" })), DENIED);
});

Deno.test("別人的私鑰簽的、簽完改內容 → 拒絕", async () => {
  assertEquals(await call(await sign(CLAIMS, { alg: "RS256", kid: KID }, otherPair.privateKey)), DENIED);
  const [h, , s] = (await sign(CLAIMS)).split(".");
  assertEquals(await call(`${h}.${seg({ ...CLAIMS, exp: NOW + 9000 })}.${s}`), DENIED);
});

Deno.test("claims 不是物件、不是 JSON → 拒絕", async () => {
  for (const claims of [[], "x", 1, null]) assertEquals(await call(await sign(claims)), DENIED);
  const [h, , s] = (await sign(CLAIMS)).split(".");
  assertEquals(await call(`${h}.${b64u(new TextEncoder().encode("{not json"))}.${s}`), DENIED);
});

Deno.test("過長的 token → 拒絕", async () => {
  assertEquals(await call(await sign({ ...CLAIMS, pad: "x".repeat(9000) })), DENIED);
});

Deno.test("公鑰抓不到、回應格式不對、金鑰型別不對 → 拒絕", async () => {
  const down = fakeJwks();
  down.state.fail = true;
  assertEquals(await call(await sign(CLAIMS), down), DENIED);
  const bad = createJwksKeySource({ fetchJwks: () => Promise.resolve({ nope: true }) });
  assertEquals(await bad(KID), null);
  for (const patch of [{ kty: "oct" }, { use: "enc" }, { alg: "HS256" }]) {
    assertEquals(await call(await sign(CLAIMS), fakeJwks([{ ...publicJwk, ...patch }])), DENIED, JSON.stringify(patch));
  }
});

Deno.test("claim 不對的 token 不會讓函式去抓公鑰", async () => {
  const jwks = fakeJwks();
  await call(await sign({ ...CLAIMS, repository: "someone/else" }), jwks);
  assertEquals(jwks.state.calls, 0);
});

Deno.test("公鑰快取：有效期內不重抓；未知 kid 限頻重抓；過期後抓不到就拒絕", async () => {
  const jwks = fakeJwks();
  assert(await jwks.getKey(KID));
  assert(await jwks.getKey(KID));
  assertEquals(jwks.state.calls, 1);

  assertEquals(await jwks.getKey("new-kid"), null);
  assertEquals(jwks.state.calls, 1, "剛抓過，不因亂填的 kid 重抓");

  jwks.state.ms += JWKS_MIN_REFRESH_MS;
  jwks.state.keys = [publicJwk, { ...publicJwk, kid: "new-kid" }];
  assert(await jwks.getKey("new-kid"), "金鑰輪替：間隔到了就重抓");
  assertEquals(jwks.state.calls, 2);

  jwks.state.ms += JWKS_TTL_MS;
  jwks.state.fail = true;
  assertEquals(await jwks.getKey(KID), null, "過期的快取不沿用");
  jwks.state.fail = false;
  jwks.state.ms += JWKS_FAILURE_COOLDOWN_MS;
  assert(await jwks.getKey(KID), "恢復後、間隔過了就抓得到");
});

Deno.test("公鑰抓取失敗後 10 秒內不再對外抓，期間一律拒絕", async () => {
  assertEquals(JWKS_FAILURE_COOLDOWN_MS, 10_000);
  const jwks = fakeJwks();
  jwks.state.fail = true;
  assertEquals(await jwks.getKey(KID), null);
  assertEquals(jwks.state.calls, 1);

  jwks.state.fail = false; // 來源恢復了，但間隔還沒到
  jwks.state.ms += JWKS_FAILURE_COOLDOWN_MS - 1;
  assertEquals(await jwks.getKey(KID), null);
  assertEquals(await call(await sign(CLAIMS), jwks), DENIED);
  assertEquals(jwks.state.calls, 1, "期間不對外抓");

  jwks.state.ms += 1;
  assert(await jwks.getKey(KID));
  assertEquals(jwks.state.calls, 2);
});

Deno.test("重抓失敗的間隔內，仍在有效期的快取照用，其他一律拒絕", async () => {
  const jwks = fakeJwks();
  assert(await jwks.getKey(KID));
  jwks.state.ms += JWKS_MIN_REFRESH_MS;
  jwks.state.fail = true;
  assertEquals(await jwks.getKey("new-kid"), null);
  assertEquals(jwks.state.calls, 2);
  assert(await jwks.getKey(KID));
  assertEquals(await jwks.getKey("other-kid"), null);
  assertEquals(jwks.state.calls, 2);
});

Deno.test("公鑰快取：同時多個請求只抓一次", async () => {
  const jwks = fakeJwks();
  const got = await Promise.all([jwks.getKey(KID), jwks.getKey(KID), jwks.getKey(KID)]);
  assert(got.every(Boolean));
  assertEquals(jwks.state.calls, 1);
});

Deno.test("日誌只記不符的項目名，不含 token 與 claim 值", async () => {
  const logs: string[] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => void logs.push(args.map(String).join(" "));
  const token = await sign({ ...CLAIMS, repository: "someone/else" });
  try {
    await call(token);
  } finally {
    console.warn = original;
  }
  assertEquals(logs.length, 1);
  assert(logs[0].includes("repository"));
  assert(!logs[0].includes("someone/else") && !token.split(".").some((p) => logs[0].includes(p)));
});
