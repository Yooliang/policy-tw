/**
 * 「查做了沒」派工臂（progress_year）守門（migration 20261130215000_progress_year_arm.sql）。
 *
 * 環境與 dispatch-gaps-go-live.test.ts 同一套（臂函式是假的、缺口常駐表／對帳／模式表跑真的），另外用真的官方文件索引表
 * （20261130110000）與 pg_trgm，人物／政見／參選紀錄用最小假表。
 *   A 遷移後：臂是 live、臂名與窗口規則與登記表都在、設定預設關
 *   B 開關關著：整表版與總表都 0 列；觸發器不入任何事件
 *   C 開了：只對「有該年度可讀文件」的縣市開題；只收 2022 當選的縣市長；已有判定的不開；掃描頁文件的縣市不開
 *   D 每日上限：整表版只補到 daily_cap；已開著的題不受影響；對帳套用後隔次重算結果穩定
 *   E 候選頁：最多 5 頁、掃描頁不納入、不相干的頁不納入、摘錄不超過設定字數、驗票者呼叫同一支拿到同樣的頁
 *   F 落庫守門：原句不在那一頁被退、換行空白不影響、太短被退；查無公開進度與文件讀不到可存；存了題就收回
 *   G 事件：開著時判定表與文件頁會入列；關著時不入列
 *   H 涵蓋：有文件／文件讀不到／沒收文件
 */
import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1";
import { PGlite } from "npm:@electric-sql/pglite@0.2.17";
import { pg_trgm } from "npm:@electric-sql/pglite@0.2.17/contrib/pg_trgm";

const MIGRATIONS = new URL("../../migrations/", import.meta.url);
const read = async (name: string) => (await Deno.readTextFile(new URL(name, MIGRATIONS))).replace(/\r\n/g, "\n");
const PR1 = await read("20261126170000_dispatch_gaps_phase0.sql");
const PR2 = await read("20261126180000_dispatch_gaps_phase0b.sql");
const SAMPLE = await read("20261127044115_dispatch_gap_compare_diff_sample.sql");
const DOCS = await read("20261130110000_official_document_pages.sql");
const MIG_NAME = "20261130215000_progress_year_arm.sql";
const mig = await read(MIG_NAME);

// ── 假環境（同 dispatch-gaps-phase0b.test.ts）──
const ARM_FNS = [
  "dup", "legacy", "mismatch", "policy_dup", "not_running", "mayor_policies", "term_policies", "roster_villages", "township_gap",
  "region_gap", "elected_missing", "roster_cec_gap", "district_seats", "policy_elements", "lineage_candidates", "handover_missing",
  "lineage_roles", "lineage_links", "career_sources", "withdrawn_filing", "party_gap", "party_roster", "party_info",
  "placeholder_politicians", "election_results", "owner_mismatch", "ballot_numbers", "regional_stats_missing", "issue_too_broad",
  "lineage_status", "lineage_stances", "lineage_events",
];
const ARM_NAMES = [
  "raw:policy_missing", "raw:profile_gap", "raw:policy_validity", "raw:progress_stale", "raw:candidacy_source_missing", "raw:roster_check",
  "raw:policy_election_missing", "raw:candidate_status_stale", ...ARM_FNS.slice(0, 14), "deadline_due", ...ARM_FNS.slice(14),
  "manual_visitor", "manual_open", "traffic:progress_stale", "traffic:deadline_due", "traffic:term_policies",
];
const RET = "RETURNS TABLE (task_id TEXT, task_type TEXT, target JSONB, what_we_need TEXT, hint_sources TEXT[], reward INTEGER, region TEXT) LANGUAGE sql STABLE";
const SEL = "SELECT task_id, task_type, target, what_we_need, hint_sources, reward, region FROM fake_rows";

const ENV = `
CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
CREATE TABLE fake_rows (src TEXT, task_id TEXT, task_type TEXT, target JSONB, what_we_need TEXT, hint_sources TEXT[], reward INTEGER, region TEXT);
${ARM_FNS.map((n) => `CREATE FUNCTION contribution_auto_tasks_${n}() ${RET} AS $f$ ${SEL} WHERE src = '${n}' $f$;`).join("\n")}
CREATE FUNCTION contribution_auto_tasks_raw() ${RET} AS $f$ ${SEL} WHERE src = 'raw' $f$;
CREATE FUNCTION contribution_auto_tasks_deadline_due() ${RET} AS $f$ ${SEL} WHERE src = 'deadline_due' $f$;
CREATE FUNCTION contribution_auto_tasks_manual(p_visitor BOOLEAN) ${RET} AS $f$ ${SEL} WHERE src = CASE WHEN p_visitor THEN 'manual_visitor' ELSE 'manual_open' END $f$;
CREATE FUNCTION activity_arm_names() RETURNS TEXT[] LANGUAGE sql IMMUTABLE AS $f$ SELECT ARRAY[${ARM_NAMES.map((n) => `'${n}'`).join(",")}]::TEXT[] $f$;
CREATE TABLE roster_flag (on_ BOOLEAN NOT NULL);
INSERT INTO roster_flag VALUES (false);
CREATE FUNCTION roster_unify_on() RETURNS BOOLEAN LANGUAGE sql STABLE AS $f$ SELECT on_ FROM roster_flag $f$;
CREATE FUNCTION roster_unit_findings() RETURNS TABLE (task_id TEXT, arm TEXT, target JSONB, what_we_need TEXT, hint_sources TEXT[], county TEXT, voted BOOLEAN, items JSONB, items_count INTEGER, kinds JSONB)
  LANGUAGE sql STABLE AS $f$ SELECT NULL::TEXT, NULL::TEXT, NULL::JSONB, NULL::TEXT, NULL::TEXT[], NULL::TEXT, NULL::BOOLEAN, NULL::JSONB, NULL::INTEGER, NULL::JSONB WHERE false $f$;
CREATE FUNCTION roster_gap_units() RETURNS TABLE (task_id TEXT, arm TEXT, target JSONB, what_we_need TEXT, hint_sources TEXT[], county TEXT, items JSONB, items_count INTEGER, kinds JSONB)
  LANGUAGE sql STABLE AS $f$ SELECT NULL::TEXT, NULL::TEXT, NULL::JSONB, NULL::TEXT, NULL::TEXT[], NULL::TEXT, NULL::JSONB, NULL::INTEGER, NULL::JSONB WHERE false $f$;
CREATE FUNCTION roster_gap_fresh_units() RETURNS SETOF TEXT LANGUAGE sql STABLE AS $f$ SELECT NULL::TEXT WHERE false $f$;
CREATE FUNCTION roster_scope_covers(TEXT, TEXT) RETURNS BOOLEAN LANGUAGE sql STABLE AS $f$ SELECT true $f$;
CREATE FUNCTION roster_unify_text(INTEGER, BOOLEAN) RETURNS TEXT LANGUAGE sql STABLE AS $f$ SELECT 'u' $f$;
CREATE FUNCTION roster_unify_attach(JSONB, JSONB, INTEGER, JSONB) RETURNS JSONB LANGUAGE sql STABLE AS $f$ SELECT '{}'::JSONB $f$;
CREATE FUNCTION roster_gap_attach(JSONB, JSONB, INTEGER, JSONB) RETURNS JSONB LANGUAGE sql STABLE AS $f$ SELECT '{}'::JSONB $f$;
CREATE FUNCTION roster_gap_text() RETURNS TEXT LANGUAGE sql STABLE AS $f$ SELECT 'g' $f$;
CREATE FUNCTION roster_gap_tid(TEXT) RETURNS TEXT LANGUAGE sql STABLE AS $f$ SELECT $1 $f$;
CREATE TABLE politicians (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), name TEXT, birth_year INTEGER, status TEXT);
CREATE TABLE politician_elections (id SERIAL PRIMARY KEY, politician_id UUID, election_id INTEGER, election_type TEXT, candidacy_status TEXT);
CREATE TABLE policies (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), politician_id UUID, title TEXT);
CREATE TABLE contributions (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), task_id TEXT, status TEXT, payload JSONB);
CREATE TABLE tracking_logs (id SERIAL PRIMARY KEY, policy_id UUID);
CREATE FUNCTION politician_name_is_placeholder(TEXT) RETURNS BOOLEAN LANGUAGE sql STABLE AS $f$ SELECT false $f$;
CREATE TABLE activity_rules (activity TEXT, enabled BOOLEAN, except_election_types TEXT[], election_types TEXT[]);
CREATE FUNCTION traffic_watch_source_arms() RETURNS TEXT[] LANGUAGE sql IMMUTABLE AS $f$ SELECT ARRAY['raw:progress_stale','deadline_due','term_policies']::TEXT[] $f$;
CREATE TABLE traffic_watch_levels (election_type TEXT, enabled BOOLEAN);
CREATE FUNCTION traffic_watch_arm(TEXT) RETURNS TEXT LANGUAGE sql IMMUTABLE AS $f$ SELECT 'traffic:' || regexp_replace($1, '^raw:', '') $f$;
CREATE FUNCTION election_id_or_null(TEXT) RETURNS INTEGER LANGUAGE sql IMMUTABLE AS $f$ SELECT NULLIF(regexp_replace($1, '\\D', '', 'g'), '')::INTEGER $f$;
CREATE FUNCTION uuid_or_null(TEXT) RETURNS UUID LANGUAGE sql IMMUTABLE AS $f$ SELECT CASE WHEN $1 ~ '^[0-9a-f-]{36}$' THEN $1::UUID END $f$;
CREATE FUNCTION activity_require_rule(TEXT) RETURNS BOOLEAN LANGUAGE sql STABLE AS $f$ SELECT true $f$;
CREATE FUNCTION activity_open(p_arm TEXT, p_eid INTEGER, p_etype TEXT)
  RETURNS TABLE (source TEXT, rule_id BIGINT, override_id BIGINT, milestone_kind TEXT, milestone_on_date DATE, expected_open_on DATE, open_until DATE)
  LANGUAGE sql STABLE AS $f$ SELECT 'rule'::TEXT, 7::BIGINT, NULL::BIGINT, NULL::TEXT, NULL::DATE, NULL::DATE, NULL::DATE $f$;
CREATE TABLE page_traffic_hot (kind TEXT, target_id TEXT);
CREATE TABLE seed_arm_timings (id BIGSERIAL PRIMARY KEY, run_started_at TIMESTAMPTZ NOT NULL, arm TEXT NOT NULL, elapsed_ms INTEGER NOT NULL, row_count INTEGER, ok BOOLEAN NOT NULL DEFAULT true, error TEXT);
`;

// ── 本檔另外需要的假表與函式（換掉上面 ENV 裡太簡化的版本）──
const EXTRA = `
DROP TABLE policies; DROP TABLE politician_elections; DROP TABLE politicians; DROP TABLE activity_rules;
CREATE TABLE regions (id SERIAL PRIMARY KEY, region TEXT NOT NULL);
CREATE TABLE politicians (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), name TEXT, region TEXT, merged_into UUID);
CREATE TABLE politician_elections (id SERIAL PRIMARY KEY, politician_id UUID, election_id INTEGER, election_type TEXT, candidacy_status TEXT, region_id INTEGER);
CREATE TABLE policies (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), politician_id UUID, title TEXT, status TEXT DEFAULT 'Campaign Pledge', origin TEXT,
                       election_id INTEGER, removed_at TIMESTAMPTZ);
CREATE TABLE activity_rules (id SERIAL PRIMARY KEY, activity TEXT, window_kind TEXT, enabled BOOLEAN DEFAULT true, params JSONB DEFAULT '{}', note TEXT,
                             except_election_types TEXT[], election_types TEXT[]);
CREATE TABLE console_arm_stage_map (arm TEXT PRIMARY KEY, stage SMALLINT NOT NULL, note TEXT);
CREATE FUNCTION is_campaign_pledge(TEXT, TEXT) RETURNS BOOLEAN LANGUAGE sql IMMUTABLE AS $f$ SELECT $1 = 'Campaign Pledge' $f$;
`;

async function fresh(): Promise<PGlite> {
  const db = new PGlite({ extensions: { pg_trgm } });
  await db.exec(ENV);
  await db.exec("CREATE EXTENSION IF NOT EXISTS pg_trgm");
  await db.exec(PR1);
  await db.exec(PR2);
  await db.exec(SAMPLE);
  await db.exec(EXTRA);
  await db.exec(DOCS);
  await db.exec(mig);
  return db;
}

const one = async <T = unknown>(db: PGlite, sql: string) => (await db.query<{ v: T }>(sql)).rows[0]?.v;
const n = async (db: PGlite, sql: string) => Number(await one(db, sql));
const SHA = "a".repeat(64);

/** 建一位 2022 當選的縣市長與他的政見；回傳政見 id */
async function mayor(db: PGlite, county: string, titles: string[], opts: { status?: string; type?: string; election?: number } = {}): Promise<string[]> {
  const rid = await n(db, `INSERT INTO regions (region) VALUES ('${county}') RETURNING id AS v`);
  const pid = String(await one(db, `INSERT INTO politicians (name, region) VALUES ('${county}市長', '${county}') RETURNING id AS v`));
  await db.exec(`INSERT INTO politician_elections (politician_id, election_id, election_type, candidacy_status, region_id)
                 VALUES ('${pid}', ${opts.election ?? 2022}, '${opts.type ?? "縣市長"}', '${opts.status ?? "elected"}', ${rid})`);
  const ids: string[] = [];
  for (const t of titles) {
    ids.push(String(await one(db, `INSERT INTO policies (politician_id, title, election_id) VALUES ('${pid}', '${t}', 2022) RETURNING id AS v`)));
  }
  return ids;
}

/** 灌一份文件與它的頁（pages：每頁文字；ocr：需 OCR 的頁碼） */
async function doc(db: PGlite, county: string, label: string | null, pages: string[], opts: { ocr?: number[]; organ?: string; url?: string } = {}): Promise<number> {
  const id = await n(db, `INSERT INTO official_documents (county, organ, doc_kind, term_label, source_url, sha256, page_count, readable_level)
    VALUES ('${county}', '${opts.organ ?? "政府"}', '施政報告', ${label ? `'${label}'` : "NULL"}, '${opts.url ?? `https://example.test/${county}-${label}-${pages.length}`}', '${SHA}', ${pages.length},
            '${(opts.ocr?.length ?? 0) === 0 ? "full" : opts.ocr!.length >= pages.length ? "none" : "partial"}') RETURNING id AS v`);
  for (let i = 0; i < pages.length; i++) {
    const ocr = opts.ocr?.includes(i + 1) ?? false;
    await db.query(`INSERT INTO official_document_pages (document_id, page_no, chars, needs_ocr, page_text) VALUES ($1, $2, $3, $4, $5)`,
      [id, i + 1, pages[i].length, ocr, pages[i]]);
  }
  return id;
}

const enable = (db: PGlite, set = "") => db.exec(`UPDATE progress_year_arm_config SET enabled = true ${set} WHERE id = 1`);
const fullTids = async (db: PGlite) => (await db.query<{ task_id: string }>("SELECT task_id FROM dispatch_gap_full_progress_year() ORDER BY 1")).rows.map((r) => r.task_id);

// ───────────────────────── A 遷移後 ─────────────────────────
Deno.test("A 遷移後：臂是 live、臂名／窗口規則／時間軸段／登記表都在、設定預設關", async () => {
  const db = await fresh();
  assertEquals(await one(db, "SELECT gap_arm_mode('progress_year') AS v"), "live");
  assertEquals(await one(db, "SELECT 'progress_year' = ANY (activity_arm_names()) AS v"), true);
  assertEquals(await n(db, "SELECT count(*) AS v FROM activity_rules WHERE activity = 'progress_year' AND window_kind = 'always' AND enabled"), 1);
  assertEquals(await n(db, "SELECT count(*) AS v FROM console_arm_stage_map WHERE arm = 'progress_year'"), 1);
  assertEquals(await one(db, "SELECT recompute_fn AS v FROM dispatch_gap_arm_keys WHERE arm = 'progress_year'"), "dispatch_gap_recompute_progress_year(text[])");
  const cfg = (await db.query<Record<string, unknown>>("SELECT * FROM progress_year_arm_config")).rows[0];
  assertEquals(cfg.enabled, false);
  assertEquals(cfg.election_id, 2022);
  assertEquals(cfg.allowed_election_types, ["縣市長"]);
  assertEquals(cfg.daily_cap, 8);
  assertEquals(cfg.max_pages, 5);
  assertEquals(await n(db, "SELECT count(*) AS v FROM dispatch_gaps WHERE arm = 'progress_year'"), 0);
});

// ───────────────────────── B 關著 ─────────────────────────
Deno.test("B 關著：有可開的題也 0 列；觸發器不入事件", async () => {
  const db = await fresh();
  await mayor(db, "新北市", ["推動捷運三環線"]);
  await doc(db, "新北市", "112年度", ["推動捷運三環線完成規劃"]);
  assertEquals((await fullTids(db)).length, 0);
  assertEquals(await n(db, "SELECT count(*) AS v FROM contribution_auto_tasks_arms() WHERE arm = 'progress_year'"), 0);
  await db.exec("DELETE FROM dispatch_gap_events");
  await doc(db, "新北市", "113年度", ["第二份文件"]);
  assertEquals(await n(db, "SELECT count(*) AS v FROM dispatch_gap_events WHERE arm = 'progress_year'"), 0, "關著時文件頁不該入事件");
});

// ───────────────────────── C 開了 ─────────────────────────
Deno.test("C 開了：只對有該年度可讀文件的縣市、2022 當選的縣市長開題；已有判定的不開", async () => {
  const db = await fresh();
  const [a1, a2] = await mayor(db, "新北市", ["推動捷運三環線", "增設公共托育 100 處"]);
  await mayor(db, "臺中市", ["興建大台中山海線"]);                       // 沒有任何文件
  await mayor(db, "高雄市", ["港區再造"]);                                 // 文件全是掃描頁
  await mayor(db, "基隆市", ["基隆輕軌"], { status: "not_elected" });       // 落選
  await mayor(db, "宜蘭縣", ["宜蘭幸福市集"], { type: "縣市議員" });       // 不是縣市長
  await mayor(db, "花蓮縣", ["花蓮觀光"], { election: 2018 });              // 不是 2022 屆
  await doc(db, "新北市", "112年度", ["推動捷運三環線完成規劃"]);          // 民國 112＝西元 2023
  await doc(db, "高雄市", "112年度", ["掃描頁"], { ocr: [1] });
  await doc(db, "基隆市", "112年度", ["基隆輕軌"]);
  await doc(db, "宜蘭縣", "112年度", ["宜蘭幸福市集"]);
  await doc(db, "花蓮縣", "112年度", ["花蓮觀光"]);
  await enable(db, ", progress_years = ARRAY[2023, 2024]");
  // 2023 對得上 112年度；2024 沒有 113 年度文件 → 只開 2023
  assertEquals(await fullTids(db), [`auto:progress_year_check:${a1}:2023`, `auto:progress_year_check:${a2}:2023`].sort());
  const row = (await db.query<{ task_type: string; target: Record<string, unknown>; region: string; what_we_need: string }>(
    `SELECT * FROM dispatch_gap_full_progress_year() WHERE task_id = 'auto:progress_year_check:${a1}:2023'`)).rows[0];
  assertEquals(row.task_type, "progress_year_check");
  assertEquals(row.region, "新北市");
  assertEquals(row.target.progress_year, 2023);
  assertEquals(row.target.policy_id, a1);
  assertEquals(row.target.election_id, 2022);
  assert(row.what_we_need.includes("不是沒做"), "任務說明要寫明查無不是沒做");
  assert(row.what_we_need.includes("逐字"), "任務說明要寫明原句要逐字");
  // 年度對得上：113 年度文件進來後 2024 也開
  await doc(db, "新北市", "113年度", ["推動捷運三環線第二年"]);
  assertEquals((await fullTids(db)).length, 4);
  // 已有判定的題不再開
  await db.query(`SELECT progress_year_record_check($1, 2023, 'no_public_progress', NULL, NULL, NULL, NULL)`, [a1]);
  assertEquals((await fullTids(db)).length, 3);
  // term_label 空的文件各年度都試
  await doc(db, "臺中市", null, ["大台中山海線"]);
  assertEquals((await fullTids(db)).filter((t) => t.includes(":2023") || t.includes(":2024")).length, 3 + 2);
});

Deno.test("C2 議會文件預設不用；organs 設了議會才算", async () => {
  const db = await fresh();
  await mayor(db, "新北市", ["推動捷運三環線"]);
  await doc(db, "新北市", "112年度", ["推動捷運三環線質詢"], { organ: "議會" });
  await enable(db);
  assertEquals((await fullTids(db)).length, 0);
  await db.exec("UPDATE progress_year_arm_config SET organs = ARRAY['政府','議會']");
  assertEquals((await fullTids(db)).length, 1);
});

// ───────────────────────── D 每日上限 ─────────────────────────
Deno.test("D 每日新開題上限：補到上限為止；已開著的題不受影響；對帳套用後重算穩定；隔天再補", async () => {
  const db = await fresh();
  await mayor(db, "新北市", ["政見一", "政見二", "政見三", "政見四", "政見五"]);
  await doc(db, "新北市", null, ["政見一政見二政見三政見四政見五"]);
  await enable(db, ", progress_years = ARRAY[2023], daily_cap = 2");
  assertEquals((await fullTids(db)).length, 2);
  await db.exec("SELECT dispatch_gap_reconcile_arm('progress_year', true, 'reconcile', '0 seconds')");
  const open1 = (await db.query<{ gap_key: string }>("SELECT gap_key FROM dispatch_gaps WHERE arm = 'progress_year' AND closed_at IS NULL ORDER BY 1")).rows.map((r) => r.gap_key);
  assertEquals(open1.length, 2);
  assertEquals(await fullTids(db), open1, "已開著的兩題照舊、不再新增（今天額度用完）");
  // 把已開的題視為昨天開的：今天額度回來，再補 2 題，已開的 2 題仍在
  await db.exec("UPDATE dispatch_gaps SET opened_at = opened_at - interval '2 days' WHERE arm = 'progress_year'");
  const next = await fullTids(db);
  assertEquals(next.length, 4);
  for (const k of open1) assert(next.includes(k), "昨天開的題不能因為補新題被擠掉");
  // 上限 0＝只留已開著的
  await db.exec("UPDATE progress_year_arm_config SET daily_cap = 0");
  assertEquals(await fullTids(db), open1);
  // 按鍵版＝整表版過濾
  const keyed = (await db.query<{ task_id: string }>("SELECT task_id FROM dispatch_gap_recompute_progress_year(ARRAY['" + open1[0] + "'])")).rows.map((r) => r.task_id);
  assertEquals(keyed, [open1[0]]);
});

// ───────────────────────── E 候選頁 ─────────────────────────
Deno.test("E 候選頁：最多 5 頁、掃描頁與不相干的頁不納入、摘錄不超過設定字數、分數由高到低", async () => {
  const db = await fresh();
  const [p] = await mayor(db, "新北市", ["新北市推動捷運三環線 2025 年完工"]);
  const pages = [
    "本府推動捷運三環線，今年完成綜合規劃並送交通部審議。",   // 1 整串出現
    "與本題無關的觀光行銷與活動經費。",                          // 2 不相干
    "捷運三環線北環段工程進度：路線規劃完成，用地取得中。",     // 3 部分相似
    "掃描頁捷運三環線",                                         // 4 需 OCR
    "三環線",                                                     // 5 過短相似
    "捷運三環線預算編列新臺幣 12 億元。",                       // 6
    "捷運三環線工程招標公告與決標。",                           // 7
    "捷運三環線用地徵收協議價購說明。",                         // 8
    "捷運三環線環評審查通過。",                                 // 9
  ];
  const id = await doc(db, "新北市", "112年度", pages, { ocr: [4] });
  await enable(db);
  const rows = (await db.query<{ document_id: string; page_no: number; score: number; excerpt: string }>(
    `SELECT * FROM progress_year_candidate_pages('${p}', 2023)`)).rows;
  assert(rows.length > 0 && rows.length <= 5, `候選頁要在 1～5 頁，實際 ${rows.length}`);
  assertEquals(rows.length, 5);
  assert(!rows.some((r) => r.page_no === 4), "掃描頁不能納入");
  assert(!rows.some((r) => r.page_no === 2), "不相干的頁不能納入");
  assert(rows.every((r) => Number(r.document_id) === id));
  for (let i = 1; i < rows.length; i++) assert(rows[i - 1].score >= rows[i].score, "分數由高到低");
  assert(rows.every((r) => r.excerpt.length <= 300 && r.excerpt.length > 0));
  // min_score 調高：只剩整串出現的那一頁
  await db.exec("UPDATE progress_year_arm_config SET min_score = 0.4");
  assertEquals(await n(db, `SELECT count(*) AS v FROM progress_year_candidate_pages('${p}', 2023)`), 1);
  await db.exec("UPDATE progress_year_arm_config SET min_score = 0.25");
  // max_pages 調小
  await db.exec("UPDATE progress_year_arm_config SET max_pages = 2");
  assertEquals(await n(db, `SELECT count(*) AS v FROM progress_year_candidate_pages('${p}', 2023)`), 2);
  // 年度對不上的文件不給頁
  assertEquals(await n(db, `SELECT count(*) AS v FROM progress_year_candidate_pages('${p}', 2024)`), 0);
  // 關鍵字串去地名、數字、標點
  assertEquals(await one(db, "SELECT progress_year_title_key('新北市推動捷運三環線 2025 年完工！', '新北市') AS v"), "推動捷運三環線年完工");
  assertEquals(await one(db, "SELECT progress_year_title_key('臺北市 大安區 公托', '臺北市') AS v"), "大安區公托");
});

// ───────────────────────── F 落庫守門 ─────────────────────────
Deno.test("F 落庫守門：原句不在那一頁被退；換行空白不影響；太短被退；查無與文件讀不到可存；存了題就收回", async () => {
  const db = await fresh();
  const [p] = await mayor(db, "新北市", ["推動捷運三環線"]);
  const id = await doc(db, "新北市", "112年度", [
    "第一頁：觀光局本年度辦理活動三十場。",
    "捷運三環線北環段已於本年度\n完成綜合規劃，並送交通部審議。",
  ]);
  await enable(db, ", progress_years = ARRAY[2023]");
  const rec = (verdict: string, doc: number | null, page: number | null, quote: string | null) =>
    db.query(`SELECT progress_year_record_check($1, 2023, $2, $3, $4, $5, NULL)`, [p, verdict, doc, page, quote]);
  // 原句在別頁
  await assertRejects(() => rec("has_progress", id, 1, "捷運三環線北環段已於本年度完成綜合規劃"), Error, "無官方出處不收");
  // 原句根本不存在
  await assertRejects(() => rec("has_progress", id, 2, "捷運三環線南環段已經通車營運"), Error, "無官方出處不收");
  // 頁不存在
  await assertRejects(() => rec("has_progress", id, 9, "捷運三環線北環段已於本年度完成綜合規劃"), Error, "無官方出處不收");
  // 太短
  await assertRejects(() => rec("has_progress", id, 2, "完成規劃"), Error, "無官方出處不收");
  // 有進度卻不帶原句／頁：表的形狀擋
  await assertRejects(() => rec("has_progress", null, null, null));
  assertEquals(await n(db, "SELECT count(*) AS v FROM policy_progress_checks"), 0);
  // 原句跨換行與空白也算逐字
  assertEquals((await rec("has_progress", id, 2, "捷運三環線北環段已於本年度完成綜合規劃，並送交通部審議。")).rows.length, 1);
  assertEquals(await one(db, "SELECT verdict AS v FROM policy_progress_checks"), "has_progress");
  assertEquals((await fullTids(db)).length, 0, "存了判定，這題收回");
  // 重判成查無：覆蓋，原句與頁清掉
  assertEquals((await db.query<{ v: string }>(`SELECT progress_year_record_check('${p}', 2023, 'no_public_progress', 1, 1, '被忽略的原句', NULL) AS v`)).rows[0].v, "replaced");
  const after = (await db.query<Record<string, unknown>>("SELECT * FROM policy_progress_checks")).rows[0];
  assertEquals(after.verdict, "no_public_progress");
  assertEquals(after.quote, null);
  assertEquals(after.document_id, null);
  // 文件讀不到也能存
  await db.query(`SELECT progress_year_record_check($1, 2024, 'document_unreadable', NULL, NULL, NULL, NULL)`, [p]);
  assertEquals(await n(db, "SELECT count(*) AS v FROM policy_progress_checks WHERE verdict = 'document_unreadable'"), 1);
  // 判定值不合法
  await assertRejects(() => db.query(`SELECT progress_year_record_check($1, 2023, '跳票', NULL, NULL, NULL, NULL)`, [p]), Error, "判定只能是");
  // 直接寫表也擋（觸發器）
  await assertRejects(() => db.query(`INSERT INTO policy_progress_checks (policy_id, progress_year, verdict, document_id, page_no, quote)
                                      VALUES ($1, 2025, 'has_progress', $2, 1, '捷運三環線北環段已完成通車運轉')`, [p, id]), Error, "無官方出處不收");
  // 匿名只讀
  assertEquals(await one(db, "SELECT has_table_privilege('anon', 'policy_progress_checks', 'INSERT') AS v"), false);
  assertEquals(await one(db, "SELECT has_table_privilege('anon', 'progress_year_arm_config', 'SELECT') AS v"), false);
});

// ───────────────────────── G 事件 ─────────────────────────
Deno.test("G 事件：開著時判定表與文件頁會入列；設定表任何時候都入列", async () => {
  const db = await fresh();
  const [p] = await mayor(db, "新北市", ["推動捷運三環線"]);
  await db.exec("DELETE FROM dispatch_gap_events");
  await enable(db);
  assertEquals(await n(db, "SELECT count(*) AS v FROM dispatch_gap_events WHERE arm = 'progress_year' AND scope_key = '*'"), 1, "改設定入整臂事件");
  await db.exec("DELETE FROM dispatch_gap_events");
  await db.query(`SELECT progress_year_record_check($1, 2023, 'no_public_progress', NULL, NULL, NULL, NULL)`, [p]);
  assertEquals(await n(db, `SELECT count(*) AS v FROM dispatch_gap_events WHERE arm = 'progress_year' AND scope_key = 'auto:progress_year_check:${p}:2023'`), 1);
  await db.exec("DELETE FROM dispatch_gap_events");
  await doc(db, "新北市", "112年度", ["推動捷運三環線", "第二頁"]);
  assertEquals(await n(db, "SELECT count(*) AS v FROM dispatch_gap_events WHERE arm = 'progress_year' AND scope_key = '*'"), 1, "一份文件灌多頁只入一筆整臂事件");
  // 關掉設定也要入列（把開著的題收回）
  await db.exec("DELETE FROM dispatch_gap_events");
  await db.exec("UPDATE progress_year_arm_config SET enabled = false WHERE id = 1");
  assertEquals(await n(db, "SELECT count(*) AS v FROM dispatch_gap_events WHERE arm = 'progress_year' AND scope_key = '*'"), 1);
});

// ───────────────────────── H 涵蓋 ─────────────────────────
Deno.test("H 涵蓋：有文件／文件讀不到／沒收文件", async () => {
  const db = await fresh();
  await mayor(db, "新北市", ["甲"]);
  await mayor(db, "高雄市", ["乙"]);
  await mayor(db, "臺中市", ["丙"]);
  await doc(db, "新北市", "112年度", ["甲"]);
  await doc(db, "高雄市", "112年度", ["掃描"], { ocr: [1] });
  const rows = (await db.query<{ county: string; status: string }>("SELECT county, status FROM progress_year_coverage()")).rows;
  const by = Object.fromEntries(rows.map((r) => [r.county, r.status]));
  assertEquals(by["新北市"], "有文件");
  assertEquals(by["高雄市"], "文件讀不到");
  assertEquals(by["臺中市"], "沒收文件");
});

// ───────────────────────── I 文字層 ─────────────────────────
Deno.test("I 文字層：遷移檔名最新、回滾註解與開關說明在、沒有排程", () => {
  assert(MIG_NAME.startsWith("20261130215000"));
  assert(mig.includes("回滾"));
  assert(mig.includes("UPDATE progress_year_arm_config SET enabled = true"));
  assert(!/cron\.schedule/i.test(mig), "這支不新增排程");
  assert(mig.includes("每日呼叫量"));
});

// ───── 開關落地批 1（20261201110000）：主控台可改的設定「改值→結果改變」 ─────
Deno.test("E2 election_id、allowed_election_types、excerpt_chars 改了，開題與摘錄跟著變", async () => {
  const db = await fresh();
  const [p] = await mayor(db, "新北市", ["推動捷運三環線"]);
  const [c] = await mayor(db, "宜蘭縣", ["宜蘭幸福市集"], { type: "縣市議員" });
  const [old] = await mayor(db, "花蓮縣", ["花蓮觀光"], { election: 2018 });
  await db.exec(`UPDATE policies SET election_id = 2018 WHERE id = '${old}'`);
  await doc(db, "新北市", "112年度", ["推動捷運三環線" + "，工程持續辦理".repeat(40)]);
  await doc(db, "宜蘭縣", "112年度", ["宜蘭幸福市集"]);
  await doc(db, "花蓮縣", "112年度", ["花蓮觀光"]);
  await enable(db, ", progress_years = ARRAY[2023]");
  const tid = (id: string) => `auto:progress_year_check:${id}:2023`;
  assertEquals(await fullTids(db), [tid(p)]);
  await db.exec("UPDATE progress_year_arm_config SET allowed_election_types = ARRAY['縣市長', '縣市議員']");
  assertEquals(await fullTids(db), [tid(p), tid(c)].sort());
  await db.exec("UPDATE progress_year_arm_config SET election_id = 2018");
  assertEquals(await fullTids(db), [tid(old)]);
  const len = async () => (await db.query<{ excerpt: string }>(`SELECT * FROM progress_year_candidate_pages('${p}', 2023)`)).rows[0].excerpt.length;
  assert(await len() > 100);
  await db.exec("UPDATE progress_year_arm_config SET excerpt_chars = 100");
  assert(await len() <= 100);
});
