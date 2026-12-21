import { assertEquals } from "jsr:@std/assert@1";
import { type ObserverFactory, whenVisible } from "./when-visible.ts";

function fakeFactory() {
  const state = { cb: null as null | ((e: { isIntersecting: boolean }[]) => void), observed: 0, disconnected: 0, rootMargin: "" };
  const factory: ObserverFactory = (cb, opts) => {
    state.cb = cb;
    state.rootMargin = opts.rootMargin;
    return { observe: () => { state.observed++; }, disconnect: () => { state.disconnected++; } };
  };
  return { state, factory };
}

const el = {} as Element;

Deno.test("whenVisible：沒有 IntersectionObserver 就立刻做（SSR、舊瀏覽器行為不變）", () => {
  let n = 0;
  whenVisible(el, () => n++, { factory: null });
  assertEquals(n, 1);
});

Deno.test("whenVisible：沒有元素就立刻做", () => {
  let n = 0;
  whenVisible(null, () => n++, { factory: fakeFactory().factory });
  assertEquals(n, 1);
});

Deno.test("whenVisible：還沒捲到不做，捲到才做，而且只做一次", () => {
  const { state, factory } = fakeFactory();
  let n = 0;
  whenVisible(el, () => n++, { factory });
  assertEquals(state.observed, 1);
  assertEquals(state.rootMargin, "600px 0px");
  state.cb!([{ isIntersecting: false }]);
  assertEquals(n, 0);
  state.cb!([{ isIntersecting: true }]);
  state.cb!([{ isIntersecting: true }]);
  assertEquals(n, 1);
  assertEquals(state.disconnected, 1);
});

Deno.test("whenVisible：取消之後捲到也不做", () => {
  const { state, factory } = fakeFactory();
  let n = 0;
  const stop = whenVisible(el, () => n++, { factory });
  stop();
  state.cb!([{ isIntersecting: true }]);
  assertEquals(n, 0);
  assertEquals(state.disconnected, 1);
});
