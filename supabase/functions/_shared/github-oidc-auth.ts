/**
 * official-doc-ingest 的第二條授權：GitHub Actions OIDC token（2026-11-30）。
 *
 * 讓指定儲存庫的指定 workflow 直接用 GitHub 當場簽發的短效 token 灌文件，兩邊都不用建、存、輪替任何金鑰。
 * 閘道不驗 JWT（config.toml verify_jwt = false），所以簽章與每一個 claim 都在這裡驗；任何一項缺欄位、型別不對、
 * 解析失敗、公鑰抓不到，一律不放行（fail closed）。對呼叫者只回同一句 unauthorized；哪一項不符只進日誌（只記項目名，不記 token 與內容）。
 * 原本的 service role bearer 那條路不變，仍走 console-fetch-auth.ts 的 verifyCaller。
 */
import { bearerOf, type CallerCheck, verifyCaller } from "./console-fetch-auth.ts";

export const GITHUB_OIDC_ISSUER = "https://token.actions.githubusercontent.com";
export const GITHUB_OIDC_JWKS_URL = `${GITHUB_OIDC_ISSUER}/.well-known/jwks`;

/** 時鐘誤差容許值（exp 與 nbf） */
export const CLOCK_SKEW_SECONDS = 60;
/** 公鑰快取多久；過期後抓不到新的就拒絕，不沿用舊的 */
export const JWKS_TTL_MS = 10 * 60_000;
/** 快取還有效時遇到沒見過的 kid，最快多久才重抓一次（避免亂填 kid 讓函式一直對外抓） */
export const JWKS_MIN_REFRESH_MS = 60_000;
/** 公鑰抓取失敗後，這段時間內不再對外抓，需要抓公鑰的請求一律拒絕 */
export const JWKS_FAILURE_COOLDOWN_MS = 10_000;
const JWKS_TIMEOUT_MS = 5_000;
const MAX_TOKEN_CHARS = 8_192;

export interface GithubOidcPolicy {
  audience: string;
  repository: string;
  repositoryId: string;
  repositoryOwnerId: string;
  ref: string;
  jobWorkflowRef: string;
  eventName: string;
}

/** 唯一放行的來源。改 workflow 檔名、儲存庫或分支，這裡要一起改。 */
export const OFFICIAL_DOC_UPLOAD_POLICY: Readonly<GithubOidcPolicy> = Object.freeze({
  audience: "policy-tw-official-doc-ingest",
  repository: "Yooliang/policy-ops",
  repositoryId: "1407455761",
  repositoryOwnerId: "169524233",
  ref: "refs/heads/main",
  jobWorkflowRef: "Yooliang/policy-ops/.github/workflows/official-docs-upload.yml@refs/heads/main",
  eventName: "workflow_dispatch",
});

/** 依 kid 取公鑰；沒有或抓不到回 null */
export type KeySource = (kid: string) => Promise<JsonWebKey | null>;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

async function fetchGithubJwks(): Promise<unknown> {
  const res = await fetch(GITHUB_OIDC_JWKS_URL, { redirect: "error", signal: AbortSignal.timeout(JWKS_TIMEOUT_MS) });
  if (!res.ok) {
    await res.body?.cancel();
    throw new Error(`JWKS HTTP ${res.status}`);
  }
  return await res.json();
}

function parseJwks(body: unknown): ReadonlyMap<string, JsonWebKey> {
  if (!isObj(body) || !Array.isArray(body.keys)) throw new Error("JWKS 格式不對");
  const entries = body.keys.flatMap((k): [string, JsonWebKey][] => {
    if (!isObj(k) || k.kty !== "RSA" || typeof k.kid !== "string" || typeof k.n !== "string" || typeof k.e !== "string") return [];
    if ((k.use !== undefined && k.use !== "sig") || (k.alg !== undefined && k.alg !== "RS256")) return [];
    return [[k.kid, { kty: "RSA", n: k.n, e: k.e, alg: "RS256" }]];
  });
  return new Map(entries);
}

export function createJwksKeySource(
  opts: { fetchJwks?: () => Promise<unknown>; now?: () => number } = {},
): KeySource {
  const fetchJwks = opts.fetchJwks ?? fetchGithubJwks;
  const now = opts.now ?? Date.now;
  let cache: { keys: ReadonlyMap<string, JsonWebKey>; fetchedAt: number } | null = null;
  let lastAttempt = Number.NEGATIVE_INFINITY;
  let lastFailure = Number.NEGATIVE_INFINITY;
  let inflight: Promise<void> | null = null;

  const refresh = (): Promise<void> => {
    if (inflight) return inflight;
    lastAttempt = now();
    inflight = (async () => {
      try {
        cache = { keys: parseJwks(await fetchJwks()), fetchedAt: now() };
      } catch (e) {
        lastFailure = now();
        console.warn("GitHub OIDC：公鑰抓取失敗：", e instanceof Error ? e.message : "未知錯誤");
      } finally {
        inflight = null;
      }
    })();
    return inflight;
  };
  const freshKey = (kid: string) => (cache && now() - cache.fetchedAt < JWKS_TTL_MS ? cache.keys.get(kid) ?? null : null);

  return async (kid) => {
    const hit = freshKey(kid);
    if (hit) return hit;
    const isFresh = cache !== null && now() - cache.fetchedAt < JWKS_TTL_MS;
    if (isFresh && !inflight && now() - lastAttempt < JWKS_MIN_REFRESH_MS) return null;
    if (!inflight && now() - lastFailure < JWKS_FAILURE_COOLDOWN_MS) return null;
    await refresh();
    return freshKey(kid);
  };
}

function base64UrlBytes(s: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]+$/.test(s)) throw new Error("不是 base64url");
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (s.length % 4)) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

function decodeSegment(s: string): Record<string, unknown> {
  const v: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(base64UrlBytes(s)));
  if (!isObj(v)) throw new Error("不是物件");
  return v;
}

/** 回第一個不符的項目名；全部符合回 null */
function claimMismatch(c: Record<string, unknown>, p: GithubOidcPolicy, nowSeconds: number): string | null {
  const expected: [string, string][] = [
    ["iss", GITHUB_OIDC_ISSUER],
    ["aud", p.audience],
    ["repository", p.repository],
    ["repository_id", p.repositoryId],
    ["repository_owner_id", p.repositoryOwnerId],
    ["ref", p.ref],
    ["job_workflow_ref", p.jobWorkflowRef],
    ["event_name", p.eventName],
  ];
  const bad = expected.find(([name, value]) => c[name] !== value);
  if (bad) return bad[0];
  const { exp, nbf } = c;
  if (typeof exp !== "number" || !Number.isFinite(exp) || nowSeconds >= exp + CLOCK_SKEW_SECONDS) return "exp";
  if (typeof nbf !== "number" || !Number.isFinite(nbf) || nowSeconds + CLOCK_SKEW_SECONDS < nbf) return "nbf";
  return null;
}

export type OidcCheck = { ok: true } | { ok: false; reason: string };

export interface OidcDeps {
  getKey: KeySource;
  policy?: GithubOidcPolicy;
  nowSeconds?: () => number;
}

export async function verifyGithubOidcToken(token: string, deps: OidcDeps): Promise<OidcCheck> {
  const policy = deps.policy ?? OFFICIAL_DOC_UPLOAD_POLICY;
  const nowSeconds = deps.nowSeconds?.() ?? Math.floor(Date.now() / 1000);
  try {
    if (token.length > MAX_TOKEN_CHARS) return { ok: false, reason: "format" };
    const parts = token.split(".");
    if (parts.length !== 3) return { ok: false, reason: "format" };
    const header = decodeSegment(parts[0]);
    // 演算法寫死 RS256：不看 token 自稱什麼來挑演算法（擋 alg=none 與 HS256 混淆）
    if (header.alg !== "RS256" || header.crit !== undefined) return { ok: false, reason: "alg" };
    const kid = header.kid;
    if (typeof kid !== "string" || kid === "") return { ok: false, reason: "kid" };
    const claims = decodeSegment(parts[1]);
    const signature = base64UrlBytes(parts[2]);
    // 先比 claim 再抓公鑰：明顯不對的 token 不必讓函式對外連線。放行仍然一定要過下面的簽章。
    const mismatch = claimMismatch(claims, policy, nowSeconds);
    if (mismatch) return { ok: false, reason: mismatch };
    const jwk = await deps.getKey(kid);
    if (!jwk) return { ok: false, reason: "key" };
    const algorithm = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };
    const key = await crypto.subtle.importKey("jwk", jwk, algorithm, false, ["verify"]);
    const signed = new TextEncoder().encode(`${parts[0]}.${parts[1]}`);
    const ok = await crypto.subtle.verify(algorithm, key, signature, signed);
    return ok ? { ok: true } : { ok: false, reason: "signature" };
  } catch {
    return { ok: false, reason: "parse" };
  }
}

export type IngestCallerCheck = CallerCheck | { ok: true; via: "github-oidc" };

/** 先照舊驗 service role；沒過而且帶的是三段式 token，才試 GitHub OIDC。失敗的回應與原本完全相同。 */
export async function verifyIngestCaller(
  headers: Headers,
  deps: OidcDeps & { serviceRoleKey?: string },
): Promise<IngestCallerCheck> {
  const check = await verifyCaller(headers, { serviceRoleKey: deps.serviceRoleKey });
  if (check.ok || check.status !== 401) return check;
  const bearer = bearerOf(headers);
  if (!bearer || bearer.split(".").length !== 3) return check;
  const oidc = await verifyGithubOidcToken(bearer, deps);
  if (oidc.ok) return { ok: true, via: "github-oidc" };
  console.warn("GitHub OIDC：拒絕，不符項目：", oidc.reason);
  return check;
}
