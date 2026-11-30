-- 當選者官網蒐集＋網路時光機存證（2026-12-01，計畫第 17 項；做好但開關預設關，協議 1.150.0）
-- ============================================================
--
-- 一句話：任期中的當選者沒有官網紀錄的，一位開一件「蒐集當選者官網」任務；代理找到交 official_website（同儕驗證通過才落庫），
--   查無用 no_change（not_found，走查無冷卻）。落庫的網址由 source-archive 送 Wayback Machine 存證（名額預設 0＝不送）。
--   只收官網：社群、短網址、新聞、政府網站在交件與落庫兩處擋（清單在 _shared/official-website.ts）。
--
-- 對象：任期表 politician_offices 還開著（end_date 空）而且職位在設定名單裡的人，預設縣市長、縣市議員、鄉鎮市長、
--   直轄市山地原住民區長（村里長、兩種代表不收）。2022 屆在任者現在就在表裡；2026 的參選紀錄一標當選，觸發器就建任期列、自動納入。
--
-- 派工臂「七處落地」（照 20261130215000_progress_year_arm.sql 的只走 live 做法）：
--   ① 總表分支：不用改。tail 函式對所有 mode＝live 的臂有通用分支，讀 dispatch_gaps 開著的列。本臂沒有即時算版本，永遠 live；開關在設定表。
--   ② 臂名清單：activity_arm_names() 加 official_website（以 20261130215000 為底）；activity_rules 一列 always；console_arm_stage_map 登記。
--   ③ 常駐缺口登記：dispatch_gap_arm_keys 一列；缺口鍵＝scope_key＝task_id。
--   ④ 按鍵重算函式：dispatch_gap_recompute_official_website(text[])＝整表版過濾 task_id（每日上限與排名要看全部才一致）。
--   ⑤ 觸發器：設定表（整臂）、官網表（該位）。任期表與人物表不掛，新當選者與人物合併靠每小時比對與每日對帳（最久 1 小時）。
--   ⑥ 模式：遷移內先對帳（關著，0 列）再切 live。
--   ⑦ 日期翻轉：不需要。
--
-- 開關與設定（表 official_website_arm_config，一列 id＝1）：
--   enabled         預設 false。開：UPDATE official_website_arm_config SET enabled = true WHERE id = 1;
--   election_types  收哪些職位
--   daily_cap       每日（台北）新開題上限，預設 20；已開著的題不佔額度，當天開了又關掉的仍算當天額度
--   存證名額不在這張表：Edge secret OFFICIAL_SITE_ARCHIVE_PER_ROUND（source-archive 每輪最多幾個官網，沒設＝0）。
--
-- 存證佇列獨立：狀態欄位在官網表自己身上（official_website_archive_claim），不進 sources，不跟公報積壓混排。沒有新排程。
--
-- 每日呼叫量變化：關著 0（沒有新排程、沒有新對外呼叫；名額 0 時 source-archive 一次也不查官網表）。
--   開臂：每日新開題 ≤ 20，每題約 5 次呼叫（領題 1＋交件 1＋驗票約 3），約 100／天。
--   開存證（名額 N）：source-archive 每天 144 輪，每輪多 1 次領件查詢＝144／天；有待存的才對 Wayback 發請求，每個網址最多 2 次，
--   一天上限 288×N，實際受新增官網數限制（約 20 個／天 → 約 40 次）。
--
-- 回滾：關＝UPDATE official_website_arm_config SET enabled = false WHERE id = 1; 完全移除見
--   docs/rollback/20261130231000_official_websites_arm_rollback.sql。
-- ============================================================

SET lock_timeout = '10s';

-- ① 官網表 --------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS official_websites (
  id               BIGSERIAL PRIMARY KEY,
  politician_id    UUID NOT NULL REFERENCES politicians(id) ON DELETE CASCADE,
  url              TEXT NOT NULL CHECK (url ~* '^https?://[^/[:space:]]+' AND length(url) <= 600),
  source_urls      TEXT[] NOT NULL CHECK (cardinality(source_urls) >= 1),
  status           TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'removed')),
  contribution_id  UUID,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  archive_url      TEXT CHECK (archive_url IS NULL OR archive_url ~* '^https?://'),
  archived_at      TIMESTAMPTZ,
  archive_attempts INTEGER NOT NULL DEFAULT 0,
  archive_next_at  TIMESTAMPTZ,
  archive_error    TEXT,
  CONSTRAINT official_websites_person_url_key UNIQUE (politician_id, url)
);
COMMENT ON TABLE official_websites IS '當選者本人的官方網站（一位一個網址一列）；寫入只走交件落庫（service role）。20261130231000';
COMMENT ON COLUMN official_websites.source_urls IS '認定依據：交件附的來源網址';
COMMENT ON COLUMN official_websites.status IS 'active 使用中／removed 已下架（下架的不自動復原）';
COMMENT ON COLUMN official_websites.archive_url IS 'Wayback Machine 的存檔網址（排程 source-archive 寫入）';
CREATE INDEX IF NOT EXISTS official_websites_archive_backlog_idx ON official_websites (archive_next_at NULLS FIRST, id)
  WHERE status = 'active' AND archive_url IS NULL;
ALTER TABLE official_websites ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS official_websites_public_read ON official_websites;
CREATE POLICY official_websites_public_read ON official_websites FOR SELECT TO anon, authenticated USING (status = 'active');
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON official_websites FROM anon, authenticated;
GRANT SELECT ON official_websites TO anon, authenticated;

-- ② 存證佇列：領一批待存證的官網（先推後 30 分鐘當租約），跟 source_archive_claim 同一套寫法、同一個回傳形狀 ------------
CREATE OR REPLACE FUNCTION official_website_archive_claim(p_limit INTEGER DEFAULT 1)
RETURNS TABLE (id BIGINT, url TEXT, doc_kind TEXT, fetched_at TIMESTAMPTZ, archive_attempts INTEGER)
LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  UPDATE official_websites w
     SET archive_attempts = w.archive_attempts + 1,
         archive_next_at = now() + interval '30 minutes'
   WHERE w.id IN (
     SELECT x.id FROM official_websites x
      WHERE x.status = 'active' AND x.archive_url IS NULL
        AND (x.archive_next_at IS NULL OR x.archive_next_at <= now())
      ORDER BY x.archive_next_at NULLS FIRST, x.id
      LIMIT least(greatest(coalesce(p_limit, 1), 1), 5)
      FOR UPDATE SKIP LOCKED)
  RETURNING w.id, w.url, 'official_website'::TEXT, w.created_at, w.archive_attempts;
$$;
REVOKE ALL ON FUNCTION official_website_archive_claim(INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION official_website_archive_claim(INTEGER) TO service_role;
COMMENT ON FUNCTION official_website_archive_claim(INTEGER) IS '排程 source-archive 領待存證的官網（與公報佇列分開），一次最多 5 筆。20261130231000';

-- ③ 設定表 --------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS official_website_arm_config (
  id             SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  enabled        BOOLEAN NOT NULL DEFAULT false,
  election_types TEXT[] NOT NULL DEFAULT ARRAY['縣市長', '縣市議員', '鄉鎮市長', '直轄市山地原住民區長']::TEXT[],
  daily_cap      INTEGER NOT NULL DEFAULT 20 CHECK (daily_cap BETWEEN 0 AND 200),
  note           TEXT,
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT official_website_arm_config_types_known CHECK (
    election_types <@ ARRAY['總統副總統', '立法委員', '縣市長', '縣市議員', '鄉鎮市長', '直轄市山地原住民區長', '鄉鎮市民代表', '直轄市山地原住民區民代表', '村里長']::TEXT[]
  )
);
COMMENT ON TABLE official_website_arm_config IS '「蒐集當選者官網」派工臂（official_website）的設定，一列（id＝1）。enabled 預設 false。20261130231000';
INSERT INTO official_website_arm_config (id, note) VALUES (1, '2026-12-01 建立，預設關。開：UPDATE official_website_arm_config SET enabled = true WHERE id = 1')
ON CONFLICT (id) DO NOTHING;
ALTER TABLE official_website_arm_config ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE official_website_arm_config FROM PUBLIC, anon, authenticated;

-- ④ 派工臂本體 ----------------------------------------------------------------------
-- 關著回 0 列。缺口＝任期開著、職位在名單、本人（含併進他的舊人物）沒有使用中的官網。一人一題。
-- 每日新開題上限：已開著的題照舊留著；新題只在「今天（台北）已開題數 < daily_cap」時補到上限，職位照名單順序（縣市長先）。
CREATE OR REPLACE FUNCTION dispatch_gap_full_official_website()
RETURNS TABLE (task_id TEXT, task_type TEXT, target JSONB, what_we_need TEXT, hint_sources TEXT[], reward INTEGER, region TEXT)
LANGUAGE sql STABLE AS $$
  WITH cfg AS MATERIALIZED (SELECT * FROM official_website_arm_config WHERE id = 1 AND enabled),
  office AS (
    SELECT DISTINCT ON (o.politician_id) o.politician_id, o.election_id, o.election_type, o.region_id, cfg.election_types
      FROM cfg
      JOIN politician_offices o ON o.end_date IS NULL AND o.election_type = ANY (cfg.election_types)
     ORDER BY o.politician_id, o.start_date DESC, o.id DESC
  ),
  has_site AS MATERIALIZED (
    SELECT DISTINCT COALESCE(q.merged_into, q.id) AS politician_id
      FROM cfg
      JOIN official_websites w ON w.status = 'active'
      JOIN politicians q ON q.id = w.politician_id
  ),
  cand AS (
    SELECT o.politician_id, p.name, COALESCE(r.region, p.region) AS county, r.sub_region, o.election_id, o.election_type,
           array_position(o.election_types, o.election_type) AS type_order,
           'auto:official_website_missing:' || o.politician_id AS tid
      FROM office o
      JOIN politicians p ON p.id = o.politician_id AND p.merged_into IS NULL
      LEFT JOIN regions r ON r.id = o.region_id
     WHERE NOT EXISTS (SELECT 1 FROM has_site h WHERE h.politician_id = o.politician_id)
  ),
  open_now AS MATERIALIZED (SELECT g.gap_key FROM dispatch_gaps g WHERE g.arm = 'official_website' AND g.closed_at IS NULL),
  today AS MATERIALIZED (
    SELECT count(*) AS n FROM dispatch_gaps g
     WHERE g.arm = 'official_website'
       AND g.opened_at >= (date_trunc('day', now() AT TIME ZONE 'Asia/Taipei') AT TIME ZONE 'Asia/Taipei')
  ),
  ranked AS (
    SELECT c.*, (c.tid IN (SELECT gap_key FROM open_now)) AS is_open,
           row_number() OVER (PARTITION BY (c.tid IN (SELECT gap_key FROM open_now)) ORDER BY c.type_order, md5(c.tid)) AS rn
      FROM cand c
  )
  SELECT k.tid, 'official_website_missing'::TEXT,
         jsonb_build_object('politician_id', k.politician_id, 'name', k.name, 'region', k.county, 'sub_region', k.sub_region,
                            'election_id', k.election_id, 'election_type', k.election_type),
         k.name || '（' || COALESCE(k.county, '') || COALESCE(k.sub_region, '') || k.election_type || '，' || k.election_id || ' 年當選）：請找本人的**官方網站**。' ||
           '只收本人、服務處或競選辦公室自己經營的網站；臉書、IG、LINE、YouTube 等社群頁、短網址、新聞、政府與議會網站都不收。' ||
           '找到交 official_website（politician_id、url、note：憑什麼認定是本人的官網）；查過沒有就用 no_change（outcome＝not_found，finding 以「查無官網」開頭）。',
         ARRAY['選舉公報（候選人欄常印網址）', '政黨官網的人員名單', '議會的議員名單頁連出去的個人網站']::TEXT[],
         1, k.county
    FROM ranked k CROSS JOIN cfg CROSS JOIN today
   WHERE k.is_open OR k.rn <= GREATEST(cfg.daily_cap - today.n, 0)
$$;
COMMENT ON FUNCTION dispatch_gap_full_official_website() IS
  '20261130231000：「蒐集當選者官網」臂（official_website）的整表版。設定表 enabled＝false 回 0 列；每日新開題受 daily_cap 限制，已開著的題照舊留著。';
REVOKE ALL ON FUNCTION dispatch_gap_full_official_website() FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION dispatch_gap_recompute_official_website(p_keys TEXT[])
RETURNS TABLE (task_id TEXT, task_type TEXT, target JSONB, what_we_need TEXT, hint_sources TEXT[], reward INTEGER, region TEXT)
LANGUAGE sql STABLE AS $$
  SELECT f.* FROM dispatch_gap_full_official_website() f WHERE f.task_id = ANY (p_keys)
$$;
COMMENT ON FUNCTION dispatch_gap_recompute_official_website(TEXT[]) IS '20261130231000：official_website 的按鍵版（鍵＝task_id）；對整表版過濾，登記在 dispatch_gap_arm_keys.recompute_fn。';
REVOKE ALL ON FUNCTION dispatch_gap_recompute_official_website(TEXT[]) FROM PUBLIC, anon, authenticated;

-- ⑤ 登記：臂名、窗口規則、時間軸段、常駐缺口 ------------------------------------------
CREATE OR REPLACE FUNCTION activity_arm_names() RETURNS TEXT[]
LANGUAGE sql IMMUTABLE AS $$
  SELECT ARRAY[
    'raw:policy_missing',
    'raw:profile_gap',
    'raw:policy_validity',
    'raw:progress_stale',
    'raw:candidacy_source_missing',
    'raw:roster_check',
    'raw:policy_election_missing',
    'raw:candidate_status_stale',
    'dup',
    'legacy',
    'mismatch',
    'policy_dup',
    'not_running',
    'mayor_policies',
    'term_policies',
    'roster_villages',
    'township_gap',
    'region_gap',
    'elected_missing',
    'roster_cec_gap',
    'district_seats',
    'policy_elements',
    'deadline_due',
    'lineage_candidates',
    'handover_missing',
    'lineage_roles',
    'lineage_links',
    'career_sources',
    'withdrawn_filing',
    'party_gap',
    'party_roster',
    'party_info',
    'placeholder_politicians',
    'election_results',
    'owner_mismatch',
    'ballot_numbers',
    'manual_visitor',
    'manual_open',
    'regional_stats_missing',
    'traffic:progress_stale',
    'traffic:deadline_due',
    'traffic:term_policies',
    'issue_too_broad',
    'lineage_status',
    'lineage_stances',
    'lineage_events',
    'progress_year',
    'official_website'
  ]::TEXT[]
$$;

INSERT INTO activity_rules (activity, window_kind, enabled, params, note)
SELECT 'official_website', 'always', true, '{}'::JSONB,
       '「蒐集當選者官網」臂（2026-12-01）。規則永遠開，輸出由 official_website_arm_config.enabled 決定（預設關）'
 WHERE NOT EXISTS (SELECT 1 FROM activity_rules r WHERE r.activity = 'official_website');

INSERT INTO console_arm_stage_map (arm, stage, note) VALUES
  ('official_website', 6, '任期中：蒐集當選者官網')
ON CONFLICT (arm) DO UPDATE SET stage = EXCLUDED.stage, note = EXCLUDED.note;

INSERT INTO dispatch_gap_arm_keys (arm, full_fn, recompute_fn, key_expr_desc, key_example) VALUES
  ('official_website', 'dispatch_gap_full_official_website()', 'dispatch_gap_recompute_official_website(text[])',
   '一位當選者一題：gap_key＝scope_key＝task_id（auto:official_website_missing:<人物 id>）。事件來源：設定表（整臂）、官網表 official_websites（該位）；任期表與人物表不掛觸發器，靠每小時比對與每日對帳。',
   'auto:official_website_missing:6f1c… → auto:official_website_missing:6f1c…')
ON CONFLICT (arm) DO UPDATE SET full_fn = EXCLUDED.full_fn, recompute_fn = EXCLUDED.recompute_fn,
  key_expr_desc = EXCLUDED.key_expr_desc, key_example = EXCLUDED.key_example;

-- ⑥ 先對齊（關著，0 列）再切 live ----------------------------------------------------
DO $$
DECLARE
  v_arm  CONSTANT TEXT := 'official_website';
  v_run  dispatch_gap_reconcile_runs;
  v_open BIGINT;
BEGIN
  v_run := dispatch_gap_reconcile_arm(v_arm, true, 'reconcile', '0 seconds');
  PERFORM dispatch_gap_set_mode(v_arm, 'live', '2026-12-01 當選者官網臂；回滾：設定表 enabled＝false 或 dispatch_gap_set_mode(''official_website'',''off'')');
  SELECT count(*) INTO v_open FROM dispatch_gaps g WHERE g.arm = v_arm AND g.closed_at IS NULL;
  IF v_open <> v_run.live_count THEN
    RAISE EXCEPTION '切 live 前對齊失敗：臂 % 常駐表開著 % 列，即時輸出 % 列', v_arm, v_open, v_run.live_count;
  END IF;
  IF v_open <> 0 THEN
    RAISE EXCEPTION '關著的臂不該有輸出：% 列', v_open;
  END IF;
END
$$;

-- ⑦ 觸發器 --------------------------------------------------------------------------
-- 官網表只看新增、刪除與 status／politician_id／url 的改動（存證寫回不入事件）；臂關著時第一行就離開。
CREATE OR REPLACE FUNCTION dispatch_gap_on_change_ow() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME = 'official_website_arm_config' THEN
    -- 設定表變動（含剛打開、剛關掉）：整臂重算
    PERFORM dispatch_gap_enqueue('official_website', '*', 'config');
    RETURN NULL;
  END IF;
  IF NOT COALESCE((SELECT c.enabled FROM official_website_arm_config c WHERE c.id = 1), false) THEN
    RETURN NULL;
  END IF;
  PERFORM dispatch_gap_enqueue('official_website',
    'auto:official_website_missing:' || (to_jsonb(COALESCE(NEW, OLD)) ->> 'politician_id'), lower(TG_OP));
  RETURN NULL;
END;
$$;
COMMENT ON FUNCTION dispatch_gap_on_change_ow() IS '20261130231000：official_website 臂的事件入列函式；臂關著時（除了設定表自己）第一行離開。';
REVOKE ALL ON FUNCTION dispatch_gap_on_change_ow() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_dispatch_gap_ow_config ON official_website_arm_config;
CREATE TRIGGER trg_dispatch_gap_ow_config AFTER INSERT OR UPDATE ON official_website_arm_config
  FOR EACH ROW EXECUTE FUNCTION dispatch_gap_on_change_ow();
DROP TRIGGER IF EXISTS trg_dispatch_gap_ow_sites ON official_websites;
CREATE TRIGGER trg_dispatch_gap_ow_sites AFTER INSERT OR DELETE OR UPDATE OF status, politician_id, url ON official_websites
  FOR EACH ROW EXECUTE FUNCTION dispatch_gap_on_change_ow();

-- ⑧ 開放新交件型別（放最後：這張表寫入頻繁，鎖拿得越晚越短）---------------------------------
-- 以 20261120160000 的清單為底，只多 official_website。漏這個 CHECK 的話代理交件全被擋而測試全綠。
ALTER TABLE contributions DROP CONSTRAINT IF EXISTS contributions_contribution_type_check;
ALTER TABLE contributions ADD CONSTRAINT contributions_contribution_type_check
  CHECK (contribution_type IN ('politician', 'candidacy', 'policy', 'policy_progress', 'correction', 'task_suggestion', 'no_change', 'adjudication', 'question_answer', 'removal', 'roster_check', 'merge_politician', 'district_seats', 'policy_elements', 'lineage', 'lineage_participants', 'lineage_handover', 'lineage_link', 'party_info', 'election_results', 'reassign_candidacy', 'regional_stat', 'cand_numbers', 'policy_subtopics', 'lineage_status', 'lineage_stance', 'lineage_event', 'official_website'));

-- 票數預算影子排程的候選型別清單同步多一個值（以 20261120160000 的定義為底）
CREATE OR REPLACE FUNCTION system_one_vote_budget_candidates(p_limit INTEGER DEFAULT 20)
RETURNS TABLE (id UUID, contribution_type TEXT, payload JSONB, source_urls TEXT[])
LANGUAGE sql STABLE AS $$
  SELECT c.id, c.contribution_type, c.payload, c.source_urls
  FROM contributions c
  WHERE c.status = 'pending'
    AND c.contribution_type IN ('policy', 'candidacy', 'correction', 'no_change', 'politician', 'policy_progress',
                                'removal', 'merge_politician', 'question_answer', 'adjudication', 'roster_check', 'task_suggestion',
                                'district_seats', 'policy_elements', 'lineage', 'lineage_participants', 'lineage_handover', 'lineage_link',
                                'party_info', 'election_results', 'reassign_candidacy', 'regional_stat', 'cand_numbers', 'policy_subtopics', 'lineage_status',
                                'lineage_stance', 'lineage_event', 'official_website')
    AND NOT EXISTS (
      SELECT 1 FROM jev_decisions j
      WHERE j.subject_type = 'contribution' AND j.subject_id = c.id::TEXT AND j.question = 'vote_budget'
        AND (c.contribution_type <> 'no_change' OR j.state->'target' ? 'outcome')
    )
    AND (c.contribution_type <> 'no_change' OR (
      SELECT COUNT(*) FROM jev_decisions j
      WHERE j.subject_type = 'contribution' AND j.subject_id = c.id::TEXT AND j.question = 'vote_budget') < 2)
  -- 新的先：新件的影子結果之後才對得到它的實際結果；舊件一天內也會輪到
  ORDER BY c.created_at DESC
  LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 20), 60));
$$;

DO $$
BEGIN
  IF pg_get_constraintdef((SELECT oid FROM pg_constraint WHERE conname = 'contributions_contribution_type_check' AND conrelid = 'contributions'::regclass)) NOT LIKE '%official_website%' THEN
    RAISE EXCEPTION '貢獻型別 CHECK 漏了 official_website';
  END IF;
END $$;
