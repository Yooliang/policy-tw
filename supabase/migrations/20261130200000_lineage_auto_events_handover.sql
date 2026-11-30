-- 結果進脈絡頁、連任接任顯示（計畫 v3 第 3 週第 13 項；2026-11-30，做好但兩個開關預設關）
-- ============================================================
--
-- 兩件事，各一個開關，都放在既有的脈絡參數表 lineage_settings（單列，公開讀）：
--
-- 一、進度 → 脈絡事件（開關 lineage_auto_events_enabled，預設 false）
--   「查做了沒」（PR #1114 的判定表 policy_progress_checks）判定「有進度」落庫時，如果這條政見掛在某條脈絡上，
--   就在脈絡事件表 lineage_events 自動補一筆事件：
--     日期    ＝進度年度（精度「年」；日期取該年最後一天，今年則取今天，不會落在未來）
--     說明    ＝「〈政見標題〉有公開進度。〈文件種類與年度〉第 N 頁寫到：〈原句〉」（只寫事實、不評價；總長不超過 300 字）
--     出處    ＝官方文件網址（加 #page=N）＋文件種類、年度、頁碼
--     決定機關＝縣市＋政府（或議會）
--   同一政見同一年度只會有一筆（新欄 auto_policy_id／auto_progress_year＋唯一索引；人工軟刪除過的不會再被補回）。
--   事件表本來就有的守門照舊：決定日要落在當選任期內（不在就安靜略過，不擋進度落庫）、出處網址格式、說明字數。
--   「同脈絡同型態同日同機關只一筆」的唯一索引改成只管人工事件，否則同一脈絡裡兩條政見同年度都有進度會撞鍵、後者被吃掉。事件型別用 other（說明裡寫清楚）。
--   做事的方式：判定表加一個 AFTER 觸發器，函式第一行看開關，關著就離開（一次主鍵查詢）；開著才建事件。事件寫入包在子交易裡，
--   任何失敗只留一則警告、不會讓進度落庫失敗。後來同一題改判成非「有進度」→ 那一筆自動事件軟刪除（removed_at），不是真刪。
--   開關從關打開之前已存在的「有進度」不會自動補：要補，執行 SELECT lineage_auto_events_backfill();（只有 service_role；一次一批、可重跑）。
--   沒有排程、沒有對外呼叫、不整批重算。
--   判定表來自 PR #1114（20261130130000）。本檔在它存在時才掛觸發器；若本檔先上線，#1114 上線後執行 SELECT lineage_auto_events_attach(); 補掛（可重複執行）。
--
-- 二、連任接任顯示（開關 handover_display_enabled，預設 false；前端另有環境變數 VITE_OFFICE_HANDOVER，兩邊都開才顯示）
--   視圖 office_handover：每個首長職位（縣市長、鄉鎮市長、原住民區長）一列，上一任（下一屆投票日之前、最近一場選出來的人，
--   補選與重行選舉的當選者算，罷免不算）→ 下一任（handover_next_election_id 那一屆，預設 2026，當選標記進來就自動有）。
--   relation：re_elected 連任（同一人，合併過的人看保留者）／successor 接任（不同人，或這個職位之前沒人）／pending 待結果（下一屆還沒有當選者）。
--   開關關著時視圖回 0 列；沒有新增表。
--
-- 每日呼叫量：0。沒有排程、沒有 Edge Function、沒有對外呼叫。事件：進度判定表每寫一列多一次開關查詢；開著才多一次建事件。
--
-- 回滾（互不依賴）：
--   停用：UPDATE lineage_settings SET lineage_auto_events_enabled = false, handover_display_enabled = false WHERE id = 1;
--   完整移除：DROP VIEW IF EXISTS office_handover;
--             DROP TRIGGER IF EXISTS trg_policy_progress_checks_lineage_event ON policy_progress_checks;
--             DROP FUNCTION IF EXISTS lineage_auto_events_attach(), lineage_auto_events_backfill(INTEGER), lineage_auto_event_for_check(UUID, INTEGER),
--                                     lineage_auto_event_from_progress();
--             DROP INDEX IF EXISTS lineage_events_one_auto_per_policy_year;
--             （先軟刪除自動事件，再 DROP INDEX lineage_events_one_per_decision; 並照 20261120120000 的定義重建，不帶 auto_policy_id 條件）
--             ALTER TABLE lineage_events DROP COLUMN IF EXISTS auto_policy_id, DROP COLUMN IF EXISTS auto_progress_year;
--             ALTER TABLE lineage_settings DROP COLUMN IF EXISTS lineage_auto_events_enabled, DROP COLUMN IF EXISTS handover_display_enabled,
--                                          DROP COLUMN IF EXISTS handover_next_election_id;
--             （已自動產生的事件：UPDATE lineage_events SET removed_at = now() WHERE auto_policy_id IS NOT NULL; 先軟刪除再丟欄位。）

SET lock_timeout = '10s';

-- ① 開關與參數 --------------------------------------------------------------------------------
ALTER TABLE lineage_settings ADD COLUMN IF NOT EXISTS lineage_auto_events_enabled BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE lineage_settings ADD COLUMN IF NOT EXISTS handover_display_enabled    BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE lineage_settings ADD COLUMN IF NOT EXISTS handover_next_election_id   INTEGER NOT NULL DEFAULT 2026;
COMMENT ON COLUMN lineage_settings.lineage_auto_events_enabled IS '進度判定「有進度」時自動在脈絡產生事件；預設 false（20261130200000）';
COMMENT ON COLUMN lineage_settings.handover_display_enabled IS '首長職位的上一任→下一任視圖 office_handover 是否有資料；預設 false（20261130200000）';
COMMENT ON COLUMN lineage_settings.handover_next_election_id IS '連任接任顯示的「下一屆」（elections.id，預設 2026）；上一任＝這一屆投票日之前最近一場選出來的人';

-- ② 事件表：自動事件的來源鍵（同一政見同一年度一筆）---------------------------------------------
ALTER TABLE lineage_events ADD COLUMN IF NOT EXISTS auto_policy_id     UUID REFERENCES policies(id) ON DELETE CASCADE;
ALTER TABLE lineage_events ADD COLUMN IF NOT EXISTS auto_progress_year INTEGER;
ALTER TABLE lineage_events DROP CONSTRAINT IF EXISTS lineage_events_auto_key_pair;
ALTER TABLE lineage_events ADD CONSTRAINT lineage_events_auto_key_pair CHECK ((auto_policy_id IS NULL) = (auto_progress_year IS NULL));
COMMENT ON COLUMN lineage_events.auto_policy_id IS '自動事件的來源政見（進度判定「有進度」產生的才有值；人工事件為空）';
COMMENT ON COLUMN lineage_events.auto_progress_year IS '自動事件的進度年度（西元）；與 auto_policy_id 同有同無';
-- 不加 removed_at 條件：人工軟刪除過的自動事件不會被同一題再補回來
CREATE UNIQUE INDEX IF NOT EXISTS lineage_events_one_auto_per_policy_year ON lineage_events (auto_policy_id, auto_progress_year) WHERE auto_policy_id IS NOT NULL;
-- 既有的「同脈絡同型態同日同機關只一筆」唯一索引改成只管人工事件：同一條脈絡裡不同政見在同一年都有進度（同一縣府同一份報告），
-- 各自要有一筆，不能撞鍵被吃掉。自動事件的重複由上面那個索引（政見×年度）擋。索引名不變，表是空的或很小，重建很快。
DROP INDEX IF EXISTS lineage_events_one_per_decision;
CREATE UNIQUE INDEX lineage_events_one_per_decision ON lineage_events (lineage_id, event_type, occurred_on, decided_by) WHERE removed_at IS NULL AND auto_policy_id IS NULL;

-- ③ 建事件：一題（政見×年度）一次。回傳 created／exists／skipped_* 讓測試與回補看得到發生什麼 ----------
CREATE OR REPLACE FUNCTION lineage_auto_event_for_check(p_policy UUID, p_year INTEGER) RETURNS TEXT
LANGUAGE plpgsql AS $$
DECLARE
  c   RECORD;      -- 判定列
  pol RECORD;      -- 政見＋脈絡
  doc RECORD;      -- 文件
  v_date DATE;
  v_desc TEXT;
  v_new  UUID;
BEGIN
  SELECT * INTO c FROM policy_progress_checks WHERE policy_id = p_policy AND progress_year = p_year AND verdict = 'has_progress';
  IF NOT FOUND THEN RETURN 'skipped_not_progress'; END IF;

  SELECT pl.title, l.id AS lineage_id, l.level, l.region, l.sub_region, l.admin_code
    INTO pol
    FROM policies pl JOIN lineages l ON l.id = pl.lineage_id
   WHERE pl.id = p_policy AND pl.removed_at IS NULL;
  IF NOT FOUND THEN RETURN 'skipped_no_lineage'; END IF;

  SELECT d.county, d.organ, d.doc_kind, d.term_label, d.source_url INTO doc FROM official_documents d WHERE d.id = c.document_id;
  IF NOT FOUND THEN RETURN 'skipped_no_document'; END IF;

  v_date := LEAST(make_date(p_year, 12, 31), activity_today());
  IF EXTRACT(YEAR FROM v_date)::INTEGER < p_year THEN RETURN 'skipped_future_year'; END IF;
  -- 事件表本來就要求決定日落在當選任期內（觸發器會拋錯）；先問一次，不在就安靜略過，不靠拋錯
  IF NOT lineage_event_within_elected_term(pol.lineage_id, NULL, v_date) THEN RETURN 'skipped_outside_term'; END IF;

  v_desc := '「' || left(btrim(pol.title), 60) || '」有公開進度。'
         || left(COALESCE(NULLIF(btrim(doc.term_label), ''), p_year::TEXT || '年') || btrim(doc.doc_kind), 40)
         || '第 ' || c.page_no || ' 頁寫到：「' || left(regexp_replace(btrim(c.quote), '\s+', ' ', 'g'), 120) || '」';
  v_desc := left(v_desc, 300);

  INSERT INTO lineage_events (lineage_id, event_type, occurred_on, date_precision, level, region, sub_region, admin_code,
                              decided_by, description, source_url, source_locator, auto_policy_id, auto_progress_year)
  VALUES (pol.lineage_id, 'other', v_date, 'year', pol.level, pol.region, pol.sub_region, pol.admin_code,
          left(doc.county || CASE doc.organ WHEN '議會' THEN '議會' ELSE '政府' END, 40), v_desc,
          CASE WHEN doc.source_url LIKE '%#%' THEN doc.source_url ELSE doc.source_url || '#page=' || c.page_no END,
          left(COALESCE(NULLIF(btrim(doc.term_label), ''), p_year::TEXT || '年') || btrim(doc.doc_kind) || ' 第 ' || c.page_no || ' 頁', 200),
          p_policy, p_year)
  ON CONFLICT DO NOTHING
  RETURNING id INTO v_new;
  RETURN CASE WHEN v_new IS NULL THEN 'exists' ELSE 'created' END;
END;
$$;
COMMENT ON FUNCTION lineage_auto_event_for_check(UUID, INTEGER) IS
  '一條政見一個年度：判定為「有進度」且政見掛在脈絡上，就在脈絡補一筆事件（同題只一筆）。不看開關（開關由觸發器與回補函式看）。20261130200000';
REVOKE ALL ON FUNCTION lineage_auto_event_for_check(UUID, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION lineage_auto_event_for_check(UUID, INTEGER) TO service_role;

-- ④ 觸發器函式：第一行看開關；事件失敗不連累進度落庫 ----------------------------------------------
CREATE OR REPLACE FUNCTION lineage_auto_event_from_progress() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
BEGIN
  IF NOT COALESCE((SELECT s.lineage_auto_events_enabled FROM lineage_settings s WHERE s.id = 1), false) THEN
    RETURN NEW;
  END IF;
  BEGIN
    IF NEW.verdict = 'has_progress' THEN
      PERFORM lineage_auto_event_for_check(NEW.policy_id, NEW.progress_year);
    ELSE
      -- 同一題後來改判：之前自動補的那一筆軟刪除（不真刪、留履歷）
      UPDATE lineage_events SET removed_at = now()
       WHERE auto_policy_id = NEW.policy_id AND auto_progress_year = NEW.progress_year AND removed_at IS NULL;
    END IF;
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'lineage_auto_event_from_progress：政見 % 年度 % 沒能產生脈絡事件：%', NEW.policy_id, NEW.progress_year, SQLERRM;
  END;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION lineage_auto_event_from_progress() FROM PUBLIC, anon, authenticated;

-- 掛觸發器：判定表存在才掛（#1114 先上線時一次到位；本檔先上線就等它出現後再執行這支）
CREATE OR REPLACE FUNCTION lineage_auto_events_attach() RETURNS TEXT
LANGUAGE plpgsql AS $$
BEGIN
  IF to_regclass('public.policy_progress_checks') IS NULL THEN RETURN 'table_missing'; END IF;
  EXECUTE 'DROP TRIGGER IF EXISTS trg_policy_progress_checks_lineage_event ON policy_progress_checks';
  EXECUTE 'CREATE TRIGGER trg_policy_progress_checks_lineage_event AFTER INSERT OR UPDATE ON policy_progress_checks
             FOR EACH ROW EXECUTE FUNCTION lineage_auto_event_from_progress()';
  RETURN 'attached';
END;
$$;
REVOKE ALL ON FUNCTION lineage_auto_events_attach() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION lineage_auto_events_attach() TO service_role;

-- 回補：開關打開後，把之前已存在的「有進度」補成事件。一次最多 p_limit 題（預設 500），可重跑（已有的回 exists）
CREATE OR REPLACE FUNCTION lineage_auto_events_backfill(p_limit INTEGER DEFAULT 500) RETURNS TABLE (result TEXT, n BIGINT)
LANGUAGE plpgsql AS $$
BEGIN
  IF NOT COALESCE((SELECT s.lineage_auto_events_enabled FROM lineage_settings s WHERE s.id = 1), false) THEN
    RAISE EXCEPTION 'lineage_auto_events_enabled 還是關的，先打開再回補' USING ERRCODE = '55000';
  END IF;
  IF to_regclass('public.policy_progress_checks') IS NULL THEN
    RAISE EXCEPTION '進度判定表還不存在' USING ERRCODE = '42P01';
  END IF;
  RETURN QUERY EXECUTE $q$
    SELECT lineage_auto_event_for_check(k.policy_id, k.progress_year) AS result, count(*) AS n
      FROM (SELECT c.policy_id, c.progress_year
              FROM policy_progress_checks c
             WHERE c.verdict = 'has_progress'
               AND NOT EXISTS (SELECT 1 FROM lineage_events e WHERE e.auto_policy_id = c.policy_id AND e.auto_progress_year = c.progress_year)
             ORDER BY c.checked_at
             LIMIT GREATEST(1, LEAST($1, 2000))) k
     GROUP BY 1
  $q$ USING p_limit;
END;
$$;
REVOKE ALL ON FUNCTION lineage_auto_events_backfill(INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION lineage_auto_events_backfill(INTEGER) TO service_role;

SELECT lineage_auto_events_attach();

-- ⑤ 連任接任視圖 ------------------------------------------------------------------------------
-- 上一任：下一屆投票日之前、五年內，這個職位（職位種類＋選區）最近一場選出來的人（補選、重行選舉的當選者算；罷免投票不選人）。
-- 下一任：handover_next_election_id 那一屆的當選者。兩邊的人都換算成保留者（merged_into）再比。
-- 開關關著，s 沒有列，整張視圖 0 列。
CREATE OR REPLACE VIEW office_handover AS
WITH s AS (
  SELECT ls.handover_next_election_id AS next_e, ne.election_date AS next_date
    FROM lineage_settings ls JOIN elections ne ON ne.id = ls.handover_next_election_id
   WHERE ls.id = 1 AND ls.handover_display_enabled
),
prev AS (
  SELECT DISTINCT ON (pe.election_type, pe.region_id)
         pe.election_type, pe.region_id, COALESCE(pp.merged_into, pp.id) AS pid, pe.election_id,
         election_term_start(pe.election_id, pe.election_type) AS start_date
    FROM s
    JOIN elections e ON e.election_date < s.next_date AND e.election_date >= s.next_date - INTERVAL '5 years' AND e.election_reason <> 'recall'
    JOIN politician_elections pe ON pe.election_id = e.id AND pe.candidacy_status = 'elected'
                                AND pe.election_type IN ('縣市長', '鄉鎮市長', '直轄市山地原住民區長') AND pe.region_id IS NOT NULL
    JOIN politicians pp ON pp.id = pe.politician_id
   ORDER BY pe.election_type, pe.region_id, e.election_date DESC, pe.id DESC
),
nxt AS (
  SELECT DISTINCT ON (pe.election_type, pe.region_id)
         pe.election_type, pe.region_id, COALESCE(pp.merged_into, pp.id) AS pid,
         election_term_start(pe.election_id, pe.election_type) AS start_date
    FROM s
    JOIN politician_elections pe ON pe.election_id = s.next_e AND pe.candidacy_status = 'elected'
                                AND pe.election_type IN ('縣市長', '鄉鎮市長', '直轄市山地原住民區長') AND pe.region_id IS NOT NULL
    JOIN politicians pp ON pp.id = pe.politician_id
   ORDER BY pe.election_type, pe.region_id, pe.id DESC
),
seats AS (
  SELECT election_type, region_id FROM prev
  UNION
  SELECT pe.election_type, pe.region_id
    FROM s JOIN politician_elections pe ON pe.election_id = s.next_e
   WHERE pe.election_type IN ('縣市長', '鄉鎮市長', '直轄市山地原住民區長') AND pe.region_id IS NOT NULL
)
SELECT st.election_type,
       st.region_id,
       r.region,
       r.sub_region,
       prev.pid        AS prev_politician_id,
       pv.name         AS prev_name,
       prev.start_date AS prev_start_date,
       nxt.pid         AS next_politician_id,
       nx.name         AS next_name,
       nxt.start_date  AS next_start_date,
       CASE WHEN nxt.pid IS NULL THEN 'pending'
            WHEN prev.pid = nxt.pid THEN 're_elected'
            ELSE 'successor' END AS relation
  FROM seats st
  JOIN regions r ON r.id = st.region_id
  LEFT JOIN prev ON prev.election_type = st.election_type AND prev.region_id = st.region_id
  LEFT JOIN nxt  ON nxt.election_type  = st.election_type AND nxt.region_id  = st.region_id
  LEFT JOIN politicians pv ON pv.id = prev.pid
  LEFT JOIN politicians nx ON nx.id = nxt.pid;
ALTER VIEW office_handover SET (security_invoker = on);
COMMENT ON VIEW office_handover IS
  '首長職位（縣市長、鄉鎮市長、原住民區長）的上一任→下一任；relation：re_elected 連任／successor 接任／pending 待結果。handover_display_enabled 關著回 0 列。20261130200000';
REVOKE ALL ON office_handover FROM PUBLIC, anon, authenticated;
GRANT SELECT ON office_handover TO anon, authenticated, service_role;
