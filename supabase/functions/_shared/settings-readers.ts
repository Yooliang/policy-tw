/**
 * 靜態掃描「哪個設定欄有人讀」——settings-writable-readers.test.ts 用（開關落地批 0，2026-12-01）。
 *
 * 做法：照檔名順序重放 migrations 的函式／視圖定義（後蓋前、DROP 拿掉），去掉 SQL 註解；
 * 「活著的讀者」＝從根（Edge Function 原始碼、觸發器、視圖、cron 排程字串）沿函式名走得到的定義。
 * 限制：動態組字串呼叫看不到；真的遇到就在登記表寫豁免理由。
 *
 * 不是測試檔（沒有 .test.ts），deno test 不會單獨跑它。
 */
import { MIGRATIONS, migrationNames, readMig } from "./arms-pglite.ts";

const FUNCTIONS_DIR = new URL("../", import.meta.url);

export interface SqlDefs {
  /** 函式與視圖的最新本體；鍵是不含 public. 的名字（其他 schema 保留前綴） */
  bodies: Map<string, string>;
  /** 走得到的名字 */
  live: Set<string>;
  /** Edge Function 原始碼（不含測試）：相對 functions/ 的路徑 → 內容 */
  edge: Map<string, string>;
}

const norm = (n: string) => n.toLowerCase().replace(/^public\./, "");
const stripComments = (s: string) => s.replace(/--[^\n]*/g, "");

const DEF_RE = /\b(CREATE\s+(?:OR\s+REPLACE\s+)?(FUNCTION|VIEW|MATERIALIZED\s+VIEW)\s+(?:IF\s+NOT\s+EXISTS\s+)?|DROP\s+(FUNCTION|VIEW|MATERIALIZED\s+VIEW)\s+(?:IF\s+EXISTS\s+)?)((?:[a-z_]+\.)?[a-z0-9_]+)/gi;

export function replayDefinitions(sqls: readonly string[]): { bodies: Map<string, string>; roots: string[] } {
  const bodies = new Map<string, string>();
  const overloads = new Map<string, Map<string, string>>(); // 同名不同參數的函式各留最新一版，本體合在一起看
  const views = new Set<string>();
  const roots: string[] = [];
  for (const raw of sqls) {
    const sql = stripComments(raw.replace(/\r\n/g, "\n"));
    for (const m of sql.matchAll(DEF_RE)) {
      const name = norm(m[4]);
      if (m[3]) {
        bodies.delete(name);
        overloads.delete(name);
        views.delete(name);
        continue;
      }
      const rest = sql.slice(m.index! + m[0].length);
      if (m[2].toUpperCase() === "FUNCTION") {
        const tag = /\$[a-z_]*\$/i.exec(rest);
        if (!tag) continue;
        const start = tag.index + tag[0].length;
        const params = rest.slice(rest.indexOf("(") + 1, rest.indexOf(")")).replace(/\s+DEFAULT\s+[^,]+/gi, "").replace(/\s+/g, " ").trim().toLowerCase();
        const versions = overloads.get(name) ?? new Map<string, string>();
        versions.set(params, rest.slice(start, rest.indexOf(tag[0], start)));
        overloads.set(name, versions);
        bodies.set(name, [...versions.values()].join("\n"));
      } else {
        bodies.set(name, rest.slice(0, rest.search(/;\s*\n|;\s*$/)));
        views.add(name);
      }
    }
    // 缺口臂的按鍵／整表函式是用字串登記、動態呼叫的（dispatch_gap_arm_keys）
    for (const d of sql.matchAll(/'(dispatch_gap_[a-z0-9_]+)(?:\([^')]*\))?'/g)) roots.push(d[1]);
    // 觸發器與 cron 排程是根：沒有人「呼叫」它們也會跑
    for (const t of sql.matchAll(/EXECUTE\s+(?:FUNCTION|PROCEDURE)\s+((?:[a-z_]+\.)?[a-z0-9_]+)/gi)) roots.push(norm(t[1]));
    for (const c of sql.matchAll(/cron\.schedule\s*\(([\s\S]*?)\)\s*;/gi)) {
      for (const f of c[1].matchAll(/((?:[a-z_]+\.)?[a-z0-9_]+)\s*\(/gi)) roots.push(norm(f[1]));
    }
  }
  return { bodies, roots: [...roots, ...views] };
}

async function edgeSources(): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  async function walk(dir: URL, prefix: string) {
    for await (const e of Deno.readDir(dir)) {
      if (e.isDirectory) await walk(new URL(`${e.name}/`, dir), `${prefix}${e.name}/`);
      else if (e.name.endsWith(".ts") && !e.name.endsWith(".test.ts") && !e.name.includes("pglite") && e.name !== "settings-readers.ts") {
        out.set(prefix + e.name, await Deno.readTextFile(new URL(e.name, dir)));
      }
    }
  }
  await walk(FUNCTIONS_DIR, "");
  return out;
}

export function reachable(bodies: Map<string, string>, roots: readonly string[]): Set<string> {
  const names = [...bodies.keys()];
  const seen = new Set<string>();
  const queue = roots.filter((r) => bodies.has(r));
  while (queue.length) {
    const cur = queue.pop()!;
    if (seen.has(cur)) continue;
    seen.add(cur);
    const words = new Set([...bodies.get(cur)!.matchAll(/(?:[a-z_]+\.)?[a-z0-9_]+/gi)].map((m) => norm(m[0])));
    for (const n of names) if (!seen.has(n) && words.has(n)) queue.push(n);
  }
  return seen;
}

export async function loadSqlDefs(): Promise<SqlDefs> {
  const sqls: string[] = [];
  for (const n of await migrationNames()) sqls.push(await readMig(n));
  const { bodies, roots } = replayDefinitions(sqls);
  const edge = await edgeSources();
  const edgeWords = new Set<string>();
  for (const src of edge.values()) for (const m of src.matchAll(/[a-z0-9_]+/g)) edgeWords.add(m[0]);
  const edgeRoots = [...bodies.keys()].filter((n) => edgeWords.has(n.replace(/^[a-z_]+\./, "")));
  return { bodies, live: reachable(bodies, [...roots, ...edgeRoots]), edge };
}

export { MIGRATIONS };

/** 一個欄位的讀者登記：SQL 函式名、或 Edge 檔（相對 functions/）、或豁免理由 */
export type Reader = { sql: string } | { edge: string } | { exempt: string };

/** 回 null＝這個讀者成立；否則回哪裡不成立 */
export function readerProblem(defs: SqlDefs, column: string, r: Reader): string | null {
  if ("exempt" in r) return r.exempt.trim().length >= 8 ? null : "豁免理由太短";
  const word = new RegExp(`(?<![a-zA-Z0-9_])${column}(?![a-zA-Z0-9_])`);
  if ("edge" in r) {
    const src = defs.edge.get(r.edge);
    if (src === undefined) return `Edge 檔 ${r.edge} 不存在`;
    return word.test(src) ? null : `${r.edge} 沒有提到 ${column}`;
  }
  const body = defs.bodies.get(r.sql);
  if (body === undefined) return `函式 ${r.sql} 不存在`;
  if (!word.test(body)) return `${r.sql} 的最新定義沒有提到 ${column}`;
  return defs.live.has(r.sql) ? null : `${r.sql} 沒有任何呼叫端`;
}
