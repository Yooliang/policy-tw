/**
 * 「蒐集當選者官網」派工臂與官網表守門（migration 20261201030000_official_websites_arm.sql）。
 *
 * 環境照 progress-year-arm.test.ts：臂函式是假的、缺口常駐表／對帳／模式表跑真的（phase0／phase0b／diff sample），
 * 人物、任期、地區、交件用最小假表。
 *   A 遷移後：臂是 live、臂名／窗口規則／時間軸段／登記表都在、設定預設關、CHECK 收得進 official_website
 *   B 開關關著：整表版與總表都 0 列；官網表的寫入不入事件
 *   C 開了：只收任期開著、職位在名單、沒有使用中官網的人（併進他的舊人物有官網也算有）；2026 新當選的任期列自動納入
 *   D 每日新開題上限：預設 20；已開著的題不受影響；隔天再補；縣市長先開
 *   E 權限：匿名只讀得到使用中的列、不能寫；同人同網址唯一
 *   F 存證佇列：跟 sources 分開；只領使用中、沒存過的；領了有租約
 *   G 事件：開著時新增官網入該位的事件、存證寫回不入事件；登記官網後該題收回
 */
import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1";
import { PGlite } from "npm:@electric-sql/pglite@0.2.17";

const MIGRATIONS = new URL("../../migrations/", import.meta.url);
const read = async (name: string) => (await Deno.readTextFile(new URL(name, MIGRATIONS))).replace(/\r\n/g, "\n");
const PR1 = await read("20261126170000_dispatch_gaps_phase0.sql");
const PR2 = await read("20261126180000_dispatch_gaps_phase0b.sql");
const SAMPLE = await read("20261127044115_dispatch_gap_compare_diff_sample.sql");
const MIG_NAME = "20261201030000_official_websites_arm.sql";
const mig = await read(MIG_NAME);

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
CREATE TABLE regions (id SERIAL PRIMARY KEY, region TEXT NOT NULL, sub_region TEXT);
CREATE TABLE politicians (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), name TEXT, region TEXT, merged_into UUID);
CREATE TABLE politician_offices (id SERIAL PRIMARY KEY, politician_id UUID, election_type TEXT, region_id INTEGER, election_id INTEGER,
                                 start_date DATE, end_date DATE);
CREATE TABLE politician_elections (id SERIAL PRIMARY KEY, politician_id UUID, election_id INTEGER, election_type TEXT, candidacy_status TEXT);
CREATE TABLE policies (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), politician_id UUID, title TEXT);
CREATE TABLE contributions (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), task_id TEXT, status TEXT, contribution_type TEXT, payload JSONB,
                            source_urls TEXT[], created_at TIMESTAMPTZ DEFAULT now(),
                            CONSTRAINT contributions_contribution_type_check CHECK (contribution_type IN ('politician')));
CREATE TABLE jev_decisions (subject_type TEXT, subject_id TEXT, question TEXT, state JSONB);
CREATE TABLE tracking_logs (id SERIAL PRIMARY KEY, policy_id UUID);
CREATE FUNCTION politician_name_is_placeholder(TEXT) RETURNS BOOLEAN LANGUAGE sql STABLE AS $f$ SELECT false $f$;
CREATE TABLE activity_rules (id SERIAL PRIMARY KEY, activity TEXT, window_kind TEXT, enabled BOOLEAN DEFAULT true, params JSONB DEFAULT '{}', note TEXT,
                             except_election_types TEXT[], election_types TEXT[]);
CREATE TABLE console_arm_stage_map (arm TEXT PRIMARY KEY, stage SMALLINT NOT NULL, note TEXT);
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

async function fresh(): Promise<PGlite> {
  const db = new PGlite();
  await db.exec(ENV);
  await db.exec(PR1);
  await db.exec(PR2);
  await db.exec(SAMPLE);
  await db.exec(mig);
  return db;
}

const one = async <T = unknown>(db: PGlite, sql: string) => (await db.query<{ v: T }>(sql)).rows[0]?.v;
const n = async (db: PGlite, sql: string) => Number(await one(db, sql));

/** 建一位有任期列的人；回傳人物 id */
async function holder(db: PGlite, name: string, opts: { type?: string; election?: number; ended?: boolean; mergedInto?: string; start?: string } = {}): Promise<string> {
  const rid = await n(db, `INSERT INTO regions (region, sub_region) VALUES ('新北市', NULL) RETURNING id AS v`);
  const pid = String(await one(db, `INSERT INTO politicians (name, region, merged_into) VALUES ('${name}', '新北市', ${opts.mergedInto ? `'${opts.mergedInto}'` : "NULL"}) RETURNING id AS v`));
  await db.exec(`INSERT INTO politician_offices (politician_id, election_type, region_id, election_id, start_date, end_date)
                 VALUES ('${pid}', '${opts.type ?? "縣市長"}', ${rid}, ${opts.election ?? 2022}, '${opts.start ?? "2022-12-25"}', ${opts.ended ? "'2026-12-24'" : "NULL"})`);
  return pid;
}
const addSite = (db: PGlite, pid: string, url = "https://a.example.tw/", status = "active") =>
  db.exec(`INSERT INTO official_websites (politician_id, url, source_urls, status) VALUES ('${pid}', '${url}', ARRAY['${url}'], '${status}')`);
const enable = (db: PGlite, extra = "") => db.exec(`UPDATE official_website_arm_config SET enabled = true${extra} WHERE id = 1`);
const tid = (pid: string) => `auto:official_website_missing:${pid}`;
const fullTids = async (db: PGlite) =>
  (await db.query<{ task_id: string }>("SELECT task_id FROM dispatch_gap_full_official_website() ORDER BY 1")).rows.map((r) => r.task_id);
const reconcile = (db: PGlite) => db.exec("SELECT dispatch_gap_reconcile_arm('official_website', true, 'reconcile', '0 seconds')");
const openCount = (db: PGlite) => n(db, "SELECT count(*) AS v FROM dispatch_gaps WHERE arm = 'official_website' AND closed_at IS NULL");

Deno.test("A 遷移後：臂是 live、登記齊、設定預設關（每日 20）、交件型別 CHECK 收得進", async () => {
  const db = await fresh();
  assertEquals(await one(db, "SELECT gap_arm_mode('official_website') AS v"), "live");
  assertEquals(await one(db, "SELECT 'official_website' = ANY (activity_arm_names()) AS v"), true);
  assertEquals(await one(db, "SELECT 'progress_year' = ANY (activity_arm_names()) AS v"), true, "不能弄丟前一版的臂名");
  assertEquals(await n(db, "SELECT count(*) AS v FROM activity_rules WHERE activity = 'official_website' AND window_kind = 'always' AND enabled"), 1);
  assertEquals(await n(db, "SELECT count(*) AS v FROM console_arm_stage_map WHERE arm = 'official_website'"), 1);
  assertEquals(await one(db, "SELECT recompute_fn AS v FROM dispatch_gap_arm_keys WHERE arm = 'official_website'"), "dispatch_gap_recompute_official_website(text[])");
  const cfg = (await db.query<Record<string, unknown>>("SELECT * FROM official_website_arm_config")).rows[0];
  assertEquals(cfg.enabled, false);
  assertEquals(cfg.daily_cap, 20);
  assertEquals(cfg.election_types, ["縣市長", "縣市議員", "鄉鎮市長", "直轄市山地原住民區長"]);
  await db.exec("INSERT INTO contributions (contribution_type) VALUES ('official_website'), ('lineage_event'), ('policy')");
  await assertRejects(() => db.exec("INSERT INTO contributions (contribution_type) VALUES ('no_such_type')"));
});

Deno.test("B 關著：有可開的人也 0 列；官網表寫入不入事件", async () => {
  const db = await fresh();
  const a = await holder(db, "甲");
  assertEquals(await fullTids(db), []);
  await reconcile(db);
  assertEquals(await openCount(db), 0);
  assertEquals(await n(db, "SELECT count(*) AS v FROM contribution_auto_tasks_arms() WHERE arm = 'official_website'"), 0);
  await db.exec("DELETE FROM dispatch_gap_events");
  await addSite(db, a);
  assertEquals(await n(db, "SELECT count(*) AS v FROM dispatch_gap_events WHERE arm = 'official_website'"), 0);
});

Deno.test("C 開了：任期開著、職位在名單、沒有使用中官網的人才開；2026 新當選自動納入", async () => {
  const db = await fresh();
  const mayor = await holder(db, "在任市長");
  const councilor = await holder(db, "在任議員", { type: "縣市議員" });
  const town = await holder(db, "在任鄉長", { type: "鄉鎮市長" });
  const district = await holder(db, "在任區長", { type: "直轄市山地原住民區長" });
  const fresh2026 = await holder(db, "新當選", { election: 2026, start: "2026-12-25" });
  await holder(db, "村里長", { type: "村里長" });
  await holder(db, "代表", { type: "鄉鎮市民代表" });
  await holder(db, "區代表", { type: "直轄市山地原住民區民代表" });
  await holder(db, "立委", { type: "立法委員", election: 2024 });
  await holder(db, "卸任市長", { ended: true });
  await holder(db, "被併走", { mergedInto: mayor });
  const hasSite = await holder(db, "已有官網");
  await addSite(db, hasSite);
  const viaOld = await holder(db, "官網掛舊人物");
  const old = await holder(db, "舊人物", { mergedInto: viaOld, ended: true });
  await addSite(db, old, "https://old.example.tw/");
  const removed = await holder(db, "官網已下架");
  await addSite(db, removed, "https://gone.example.tw/", "removed");
  // 同一人兩個開著的任期（2022 在任、2026 又當選）只開一題，帶最新那一屆
  await db.exec(`INSERT INTO politician_offices (politician_id, election_type, election_id, start_date) VALUES ('${councilor}', '縣市長', 2026, '2026-12-25')`);
  await enable(db);
  assertEquals(await fullTids(db), [mayor, councilor, town, district, fresh2026, removed].map(tid).sort());
  const row = (await db.query<{ task_type: string; target: Record<string, unknown>; what_we_need: string; region: string }>(
    `SELECT task_type, target, what_we_need, region FROM dispatch_gap_full_official_website() WHERE task_id = '${tid(councilor)}'`)).rows[0];
  assertEquals(row.task_type, "official_website_missing");
  assertEquals(row.target.politician_id, councilor);
  assertEquals(row.target.election_id, 2026);
  assertEquals(row.target.election_type, "縣市長");
  assertEquals(row.region, "新北市");
  assert(row.what_we_need.includes("查無官網"));
  await reconcile(db);
  assertEquals(await n(db, "SELECT count(*) AS v FROM contribution_auto_tasks_arms() WHERE arm = 'official_website'"), 6, "總表讀常駐表");
  // 關掉：開著的全收回
  await db.exec("UPDATE official_website_arm_config SET enabled = false");
  await reconcile(db);
  assertEquals(await openCount(db), 0);
});

Deno.test("D 每日新開題上限：預設 20、縣市長先；已開著的照舊；隔天再補；上限 0 只留已開著的", async () => {
  const db = await fresh();
  for (let i = 0; i < 24; i++) await holder(db, `議員${i}`, { type: "縣市議員" });
  const mayors = [await holder(db, "市長一"), await holder(db, "市長二")];
  await enable(db);
  const first = await fullTids(db);
  assertEquals(first.length, 20);
  for (const m of mayors) assert(first.includes(tid(m)), "縣市長排在議員前面");
  await reconcile(db);
  assertEquals(await openCount(db), 20);
  assertEquals(await fullTids(db), first, "今天額度用完，已開著的照舊");
  await reconcile(db);
  assertEquals(await openCount(db), 20, "重跑不會多開");
  await db.exec("UPDATE dispatch_gaps SET opened_at = opened_at - interval '2 days' WHERE arm = 'official_website'");
  const next = await fullTids(db);
  assertEquals(next.length, 26, "隔天補剩下 6 位");
  for (const k of first) assert(next.includes(k));
  await db.exec("UPDATE official_website_arm_config SET daily_cap = 0");
  assertEquals(await fullTids(db), first);
  const keyed = (await db.query<{ task_id: string }>(`SELECT task_id FROM dispatch_gap_recompute_official_website(ARRAY['${first[0]}'])`)).rows.map((r) => r.task_id);
  assertEquals(keyed, [first[0]]);
});

Deno.test("E 權限：匿名只讀使用中的列、不能寫、讀不到設定與領件；同人同網址唯一", async () => {
  const db = await fresh();
  const a = await holder(db, "甲");
  await addSite(db, a, "https://a.example.tw/");
  await addSite(db, a, "https://gone.example.tw/", "removed");
  await assertRejects(() => addSite(db, a, "https://a.example.tw/"), Error, "official_websites_person_url_key");
  await assertRejects(() => addSite(db, a, "ftp://x.example.tw/"));
  await assertRejects(() => db.exec(`INSERT INTO official_websites (politician_id, url, source_urls) VALUES ('${a}', 'https://b.example.tw/', ARRAY[]::TEXT[])`));
  await db.exec("GRANT USAGE ON SCHEMA public TO anon");
  await db.exec("SET ROLE anon");
  assertEquals((await db.query<{ url: string }>("SELECT url FROM official_websites")).rows.map((r) => r.url), ["https://a.example.tw/"]);
  await assertRejects(() => addSite(db, a, "https://c.example.tw/"), Error, "permission denied");
  await assertRejects(() => db.exec("UPDATE official_websites SET url = 'https://d.example.tw/'"), Error, "permission denied");
  await assertRejects(() => db.exec("SELECT * FROM official_website_arm_config"), Error, "permission denied");
  await assertRejects(() => db.exec("SELECT * FROM official_website_archive_claim(1)"), Error, "permission denied");
  await db.exec("RESET ROLE");
});

Deno.test("F 存證佇列：只領使用中、沒存過的；領了有 30 分鐘租約；回傳形狀跟公報佇列一樣", async () => {
  const db = await fresh();
  const a = await holder(db, "甲");
  await addSite(db, a, "https://a.example.tw/");
  await addSite(db, a, "https://done.example.tw/");
  await addSite(db, a, "https://gone.example.tw/", "removed");
  await db.exec("UPDATE official_websites SET archive_url = 'https://web.archive.org/web/20261201000000/https://done.example.tw/' WHERE url = 'https://done.example.tw/'");
  const got = (await db.query<Record<string, unknown>>("SELECT * FROM official_website_archive_claim(5)")).rows;
  assertEquals(got.map((r) => r.url), ["https://a.example.tw/"]);
  assertEquals(Object.keys(got[0]).sort(), ["archive_attempts", "doc_kind", "fetched_at", "id", "url"]);
  assertEquals(got[0].doc_kind, "official_website");
  assertEquals(got[0].archive_attempts, 1);
  assertEquals((await db.query("SELECT * FROM official_website_archive_claim(5)")).rows.length, 0, "租約中");
  assert(!/INSERT INTO sources|source_upsert\(/.test(mig), "官網不進公報的出處佇列");
});

Deno.test("G 事件：開著時新增官網入該位的事件並收回該題；存證寫回不入事件", async () => {
  const db = await fresh();
  const a = await holder(db, "甲");
  await enable(db);
  assertEquals(await n(db, "SELECT count(*) AS v FROM dispatch_gap_events WHERE arm = 'official_website' AND scope_key = '*'"), 1);
  await reconcile(db);
  assertEquals(await openCount(db), 1);
  await db.exec("DELETE FROM dispatch_gap_events");
  await addSite(db, a);
  assertEquals((await db.query<{ scope_key: string }>("SELECT scope_key FROM dispatch_gap_events WHERE arm = 'official_website'")).rows.map((r) => r.scope_key), [tid(a)]);
  await db.exec(`SELECT dispatch_gap_sync('official_website', ARRAY['${tid(a)}'], 'filled')`);
  assertEquals(await openCount(db), 0);
  await db.exec("DELETE FROM dispatch_gap_events");
  await db.exec("SELECT * FROM official_website_archive_claim(1)");
  await db.exec("UPDATE official_websites SET archive_error = 'x', archived_at = now()");
  assertEquals(await n(db, "SELECT count(*) AS v FROM dispatch_gap_events WHERE arm = 'official_website'"), 0);
});

Deno.test("H 文字層：鎖等待上限、沒有排程、回滾檔與開關說明在", async () => {
  assert(mig.includes("SET lock_timeout = '10s';"));
  assert(!/cron\.schedule/i.test(mig), "這支不新增排程");
  assert(mig.includes("每日呼叫量變化"));
  assert(mig.includes("UPDATE official_website_arm_config SET enabled = true"));
  const rollback = await Deno.readTextFile(new URL("../../../docs/rollback/20261201030000_official_websites_arm_rollback.sql", import.meta.url));
  assert(rollback.includes("dispatch_gap_set_mode('official_website', 'off'"));
});
