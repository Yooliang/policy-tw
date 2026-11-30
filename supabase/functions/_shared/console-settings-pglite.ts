/**
 * 主控台設定白名單的 PGlite 環境（console-setting-save.test.ts、console-setting-effects.test.ts 共用）。
 * 設定表的 DDL 直接從 migrations 抽（CREATE TABLE＋之後的 ALTER TABLE ADD），所以欄位型別與 CHECK 是真的；
 * 只拿掉外鍵（不建被參照的表）。不是測試檔，deno test 不會單獨跑它。
 */
import { assert } from "jsr:@std/assert@1";
import { PGlite } from "npm:@electric-sql/pglite@0.2.17";
import { migrationNames, readMig } from "./arms-pglite.ts";

export const SETTING_MIG_NAME = "20261201110000_console_setting_save.sql";
export const SETTING_MIG = await readMig(SETTING_MIG_NAME);

export type FieldType = "bool" | "int" | "number" | "date" | "text" | "text_list" | "int_list";
export interface SpecField {
  name: string;
  type: FieldType;
  label: string;
  min?: number;
  max?: number;
  nullable?: boolean;
  options?: string[];
  min_items?: number;
  max_items?: number;
  max_length?: number;
}
export interface SpecGroup {
  group: string;
  table: string;
  label: string;
  keys: string[];
  fixed?: Record<string, number>;
  fields: SpecField[];
}

/** 白名單本體（直接從 migration 的 JSON 抽，不用開資料庫） */
export function settingSpec(): SpecGroup[] {
  const m = /\$json\$([\s\S]*?)\$json\$/.exec(SETTING_MIG);
  assert(m, "migration 裡找不到白名單 JSON");
  return JSON.parse(m[1]) as SpecGroup[];
}

/** 從 open（指向左括號）找到對應右括號的位置，略過字串裡的括號 */
function closingParen(sql: string, open: number): number {
  let depth = 0, quoted = false;
  for (let i = open; i < sql.length; i++) {
    const c = sql[i];
    if (quoted) quoted = c !== "'";
    else if (c === "'") quoted = true;
    else if (c === "(") depth++;
    else if (c === ")" && --depth === 0) return i;
  }
  throw new Error("括號沒有收尾");
}

const noForeignKeys = (s: string) => s.replace(/\s+REFERENCES\s+[a-z_.]+\s*\([a-z_, ]+\)(\s+ON\s+(DELETE|UPDATE)\s+(CASCADE|SET NULL|RESTRICT))*/gi, "");

export async function tableDdl(table: string): Promise<string[]> {
  const out: string[] = [];
  const create = new RegExp(`CREATE TABLE (?:IF NOT EXISTS )?(?:public\\.)?${table}\\s*\\(`, "i");
  const alter = new RegExp(`ALTER TABLE (?:IF EXISTS )?(?:ONLY )?(?:public\\.)?${table}\\s+(?:ADD|DROP CONSTRAINT)[^;]*;`, "gi");
  for (const n of await migrationNames()) {
    if (n >= SETTING_MIG_NAME) break;
    const sql = (await readMig(n)).replace(/--[^\n]*/g, "");
    const m = create.exec(sql);
    if (m && out.length === 0) {
      const open = m.index + m[0].length - 1;
      out.push(noForeignKeys(sql.slice(m.index, closingParen(sql, open) + 1)) + ";");
    }
    if (out.length) for (const a of sql.matchAll(alter)) out.push(noForeignKeys(a[0]));
  }
  assert(out.length, `找不到 ${table} 的 CREATE TABLE`);
  return out;
}

const SEED: Record<string, string> = {
  task_check_ladder_settings: "INSERT INTO task_check_ladder_settings (outcome, days) VALUES ('not_found', '{30,60,120}'), ('confirmed', '{30,60,120}')",
  election_task_config: "INSERT INTO election_task_config (election_id, bulletin_roc_year) VALUES (2022, 111), (2026, 115)",
  traffic_watch_levels: "INSERT INTO traffic_watch_levels (election_type, enabled) VALUES ('村里長', true), ('縣市長', false)",
  roster_check_scope: "INSERT INTO roster_check_scope (election_id, election_type, list_announced_on, registration_closed_on) VALUES (2026, '村里長', '2026-11-17', '2026-09-04')",
};

/** 全部白名單表＋白名單 migration；extra 在 migration 之前跑 */
export async function settingsDb(extra = ""): Promise<PGlite> {
  const db = new PGlite();
  await db.exec(`
    CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN; CREATE ROLE service_role NOLOGIN BYPASSRLS;
    CREATE TABLE edit_history (id BIGSERIAL PRIMARY KEY, table_name TEXT NOT NULL, record_id TEXT NOT NULL, field TEXT NOT NULL,
      old_value JSONB, new_value JSONB, agent_name TEXT);
    CREATE TABLE task_priority_cache_state (id INTEGER PRIMARY KEY, epoch BIGINT NOT NULL DEFAULT 1);
    INSERT INTO task_priority_cache_state (id) VALUES (1);
  `);
  for (const g of settingSpec()) {
    for (const stmt of await tableDdl(g.table)) await db.exec(stmt);
    await db.exec(SEED[g.table] ?? `INSERT INTO ${g.table} (id) VALUES (1)`);
  }
  if (extra) await db.exec(extra);
  await db.exec(SETTING_MIG);
  return db;
}

/** 每組拿哪一列來改（單列表不用鍵） */
export const SAMPLE_KEYS: Record<string, Record<string, string | number>> = {
  check_ladder: { outcome: "not_found" },
  election_task: { election_id: 2022 },
  traffic_watch: { election_type: "村里長" },
  roster_scope: { election_id: 2026, election_type: "村里長" },
};

export async function saveSetting(db: PGlite, group: string, values: unknown, key: unknown = SAMPLE_KEYS[group] ?? null, reason = "測試理由") {
  const r = await db.query<{ v: { changed: string[]; row: Record<string, unknown> } }>(
    "SELECT console_admin_setting_save($1, $2::jsonb, $3::jsonb, $4, 'me@example.com') AS v",
    [group, key === null ? null : JSON.stringify(key), JSON.stringify(values), reason],
  );
  return r.rows[0].v;
}
