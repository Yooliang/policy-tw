/// <reference lib="deno.ns" />
import { assertEquals, assertRejects } from "jsr:@std/assert@1";
import { BROWSER_RETRY, isClientError, isMissingFunction, isTransientDbError, setDefaultRetryOptions, SSG_RETRY, withTimeoutAndRetry } from "./retry.ts";

Deno.test("isClientError：SQLSTATE 與 PGRST 請求錯誤算客戶端錯誤；沒 code、PGRST0xx、AbortError 不算", () => {
  assertEquals(isClientError({ code: "22P02", message: "invalid input syntax for type uuid" }), true);
  assertEquals(isClientError({ code: "42501", message: "permission denied" }), true);
  assertEquals(isClientError({ code: "PGRST116", message: "no rows" }), true);
  assertEquals(isClientError({ code: "PGRST001", message: "could not connect" }), false);
  assertEquals(isClientError({ code: "", message: "Gateway Timeout" }), false);
  assertEquals(isClientError(new DOMException("timed out", "TimeoutError")), false);
  assertEquals(isClientError(new TypeError("Failed to fetch")), false);
  assertEquals(isClientError(null), false);
});

Deno.test("客戶端錯誤不重試，直接丟出", async () => {
  let calls = 0;
  await assertRejects(
    () => withTimeoutAndRetry("x", async () => { calls++; throw { code: "22P02", message: "bad uuid" }; }, { delaysMs: [0, 0], timeoutMs: 1000 }),
  );
  assertEquals(calls, 1);
});

const noDelay = { delaysMs: [0, 0], timeoutMs: 1000 };

Deno.test("成功就直接回傳，不重試", async () => {
  let calls = 0;
  const v = await withTimeoutAndRetry("x", async () => { calls++; return 42; }, noDelay);
  assertEquals(v, 42);
  assertEquals(calls, 1);
});

Deno.test("暫時性失敗會重試，第三次成功就回傳", async () => {
  let calls = 0;
  const v = await withTimeoutAndRetry("x", async () => {
    calls++;
    if (calls < 3) throw new Error("Gateway Timeout");
    return "ok";
  }, noDelay);
  assertEquals(v, "ok");
  assertEquals(calls, 3);
});

Deno.test("連續失敗超過次數就丟出最後一個錯誤", async () => {
  let calls = 0;
  await assertRejects(
    () => withTimeoutAndRetry("x", async () => { calls++; throw new Error(`fail ${calls}`); }, noDelay),
    Error,
    "fail 3",
  );
  assertEquals(calls, 3);
});

Deno.test("單次請求超過 timeout 會被 signal 中止，然後重試", async () => {
  let calls = 0;
  const v = await withTimeoutAndRetry("x", (signal) => new Promise<string>((resolve, reject) => {
    calls++;
    if (calls === 1) {
      signal.addEventListener("abort", () => reject(signal.reason));
      return;
    }
    resolve("second");
  }), { delaysMs: [0], timeoutMs: 20 });
  assertEquals(v, "second");
  assertEquals(calls, 2);
});

// 2026-11-28：開票夜資料庫忙，57014（SQLSTATE）被當客戶端錯誤，建置端單頁一次都沒重試
Deno.test("SSG_RETRY：退避 1→2→4→8→16 秒、共 6 次嘗試", () => {
  assertEquals(SSG_RETRY.delaysMs, [1000, 2000, 4000, 8000, 16000]);
});

Deno.test("預設（瀏覽器）57014 仍不重試；帶 retryable 的建置端設定會重試 57014", async () => {
  let calls = 0;
  await assertRejects(() => withTimeoutAndRetry("x", async () => { calls++; throw { code: "57014" }; }, { delaysMs: [0, 0], timeoutMs: 1000 }));
  assertEquals(calls, 1);

  calls = 0;
  const v = await withTimeoutAndRetry("x", async () => {
    calls++;
    if (calls < 4) throw { code: "57014", message: "canceling statement due to statement timeout" };
    return "ok";
  }, { delaysMs: [0, 0, 0, 0, 0], timeoutMs: 1000, retryable: isTransientDbError });
  assertEquals(v, "ok");
  assertEquals(calls, 4);
});

Deno.test("retryable 只放行暫時性錯誤：42501 無權限仍直接丟出", async () => {
  let calls = 0;
  await assertRejects(() => withTimeoutAndRetry("x", async () => { calls++; throw { code: "42501" }; }, { delaysMs: [0, 0], timeoutMs: 1000, retryable: isTransientDbError }));
  assertEquals(calls, 1);
  assertEquals(isTransientDbError({ code: "57014" }), true);
  assertEquals(isTransientDbError({ code: "53300" }), true);
  assertEquals(isTransientDbError({ code: "42501" }), false);
  assertEquals(isTransientDbError(null), false);
});

Deno.test("setDefaultRetryOptions：沒帶 options 的呼叫改用新預設", async () => {
  setDefaultRetryOptions({ delaysMs: [0, 0, 0], timeoutMs: 1000, retryable: isTransientDbError });
  try {
    let calls = 0;
    await withTimeoutAndRetry("x", async () => { if (++calls < 3) throw { code: "57014" }; return 1; });
    assertEquals(calls, 3);
  } finally {
    setDefaultRetryOptions(BROWSER_RETRY);
  }
});

// 2026-10-04：選舉頁分層用的 get_politicians_by_level 跟前端是同一個 PR，但 CI 的
// 部署 job 是並行的，前端會有幾分鐘比 migration 早上線。那幾分鐘要退回舊查詢。
Deno.test("PGRST202 是「函式不存在」，呼叫端要據此退回舊查詢", () => {
  assertEquals(isMissingFunction({ code: "PGRST202" }), true);
  // 不是這個碼的一概不算：退錯了會把真正的錯誤藏起來，變成「畫面有東西但資料是錯的」
  assertEquals(isMissingFunction({ code: "PGRST201" }), false);
  assertEquals(isMissingFunction({ code: "42501" }), false);
  assertEquals(isMissingFunction(new Error("boom")), false);
  assertEquals(isMissingFunction(null), false);
  assertEquals(isMissingFunction(undefined), false);
});

Deno.test("函式不存在屬於 client error，不該被重試——再試幾次還是沒有那支函式", () => {
  assertEquals(isClientError({ code: "PGRST202" }), true);
});
