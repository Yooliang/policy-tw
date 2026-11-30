-- 「查做了沒」派工臂：拿一條 2022 當選者的政見，去對縣市政府的官方文件（2026-11-30，做好但開關預設關）
-- ============================================================
--
-- 一句話：一條政見 × 一個年度（progress_year）是一件任務。程式從該縣市已灌入的官方文件裡挑最多 5 頁候選頁，
--   代理讀這 5 頁，交「有進度（附原句）／查無公開進度／文件讀不到」三種判定之一；沒有原句的「有進度」整筆退。
--   不推論跳票：查無公開進度只是「這 5 頁沒提到」，不是「沒做」。
--
-- 依賴：官方文件索引表 official_documents／official_document_pages（20261130110000，#1112）。
--
-- 設計（對照派工臂「七處落地」，與 20261130070000 的 live 臂同一套）：
--   ① 總表分支：不用改。tail 函式（20261128040000）對所有 mode＝live 的臂有通用分支，改讀 dispatch_gaps 開著的列。
--      本臂沒有「即時算」版本（不是 contribution_auto_tasks_<臂>() 的分支），所以永遠是 live；關掉靠設定表 enabled。
--   ② 臂名清單：activity_arm_names() 加 progress_year（整支重貼，以 20261120170000 為底）；窗口規則 activity_rules 加一列 always
--      （活動窗口永遠開，輸出由設定表決定，同 lineage_stances 的做法）；console_arm_stage_map 登記（任期中）。
--   ③ 常駐缺口登記：dispatch_gap_arm_keys 一列；缺口鍵＝task_id＝scope_key（預設分支）。
--   ④ 按鍵重算函式：dispatch_gap_recompute_progress_year(text[])＝整表版過濾 task_id（整表本來就小：每日上限 × 開著的題數）。
--   ⑤ 觸發器：設定表（整臂）、判定表（該題）、官方文件頁表（語句層級、整臂）、官方文件可讀等級（整臂）。
--      policies／politician_elections 不掛（熱表；2022 屆的政見與當選結果幾乎不動），新政見靠每小時 :42 比對與 03:32 對帳補（最久 1 小時）。
--      設定表 enabled＝false 時其他觸發器函式第一行就 RETURN，關著的成本是 0。
--   ⑥ 模式：遷移內先對帳（關著，0 列）再切 live。
--   ⑦ 日期翻轉：不需要。對象固定是設定表的 election_id（預設 2022 屆），不隨當屆換面。
--
-- 開關與設定（表 progress_year_arm_config，一列 id=1）：
--   enabled                 預設 false。開：UPDATE progress_year_arm_config SET enabled = true WHERE id = 1;（觸發器自動整臂重算）
--   election_id             對象屆別，預設 2022（政見要屬於這一屆、人物在這一屆當選）
--   allowed_election_types  預設 {縣市長}（12-25 前只做縣市長，維護者決定題 4）
--   progress_years          要查的年度（西元），預設 {2023,2024,2025}
--   organs                  用哪種機關的文件，預設 {政府}（議會議事錄量級大，先不開）
--   daily_cap               每日新開題上限，預設 8（台北日界；已開著的題不佔額度，當天關掉的仍算當天額度）
--   max_pages               每題候選頁數，1～5，預設 5
--   excerpt_chars           摘錄字數，預設 300
--   min_score               候選頁最低分數，預設 0.25（word_similarity 加整串出現的 1 分；上線前用實際文件校準）
--
-- 候選頁（程式找，不靠模型）：政見標題去掉縣市名、數字、標點後的字串，與該縣市「年度對得上」的文件逐頁比 pg_trgm 的 word_similarity，
--   整字串出現在頁面的加 1 分，取最高的 max_pages 頁（分數至少 min_score（預設 0.25））；掃描頁（需 OCR）不納入。查詢限定在單一縣市的文件內，
--   所以兩字詞也不會退成全表掃描。
--   年度對得上：文件的 term_label 含民國年或西元年，或 term_label 是空的（抓不到年度的文件各年度都試）。
--
-- 落庫守門（SQL 層，不是只靠交件端）：表 policy_progress_checks 的觸發器——判定「有進度」時，document_id＋page_no 指的那一頁的全文
--   必須逐字含有原句（比對時兩邊都去掉所有空白與換行，原句至少 8 字、至多 400 字）；對不上就拒寫。
--   交件端（/report）與落庫端（apply）各擋一次，直接寫表也擋。
--
-- 每日呼叫量：關著 0（沒有排程、沒有對外呼叫；觸發器第一行就離開）。
--   開了：每日新開題 ≤ daily_cap（8）題，每題約 6 次呼叫（領題 1＋讀頁與交件 1＋驗票 3～4 次），一天約 48 次；
--   事件：判定表每題 1 筆、文件頁表每份文件 1 筆（語句層級）、設定表每次改 1 筆，都走既有 drain，沒有新排程。
--
-- 回滾（互不依賴）：
--   關閉：UPDATE progress_year_arm_config SET enabled = false WHERE id = 1;（下一輪 seed 開著的題全收回）
--   退出：SELECT dispatch_gap_set_mode('progress_year', 'off', '回滾');
--   完全移除：docs/rollback/20261130215000_progress_year_arm_rollback.sql（拿掉觸發器、函式、登記，兩張新表另行決定留不留）。
-- ============================================================

SET lock_timeout = '10s';

CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- ① 設定表 --------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS progress_year_arm_config (
  id                     SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  enabled                BOOLEAN NOT NULL DEFAULT false,
  election_id            INTEGER NOT NULL DEFAULT 2022,
  allowed_election_types TEXT[] NOT NULL DEFAULT ARRAY['縣市長']::TEXT[],
  progress_years         INTEGER[] NOT NULL DEFAULT ARRAY[2023, 2024, 2025]::INTEGER[],
  organs                 TEXT[] NOT NULL DEFAULT ARRAY['政府']::TEXT[],
  daily_cap              INTEGER NOT NULL DEFAULT 8 CHECK (daily_cap BETWEEN 0 AND 200),
  max_pages              INTEGER NOT NULL DEFAULT 5 CHECK (max_pages BETWEEN 1 AND 5),
  excerpt_chars          INTEGER NOT NULL DEFAULT 300 CHECK (excerpt_chars BETWEEN 100 AND 1000),
  min_score              REAL NOT NULL DEFAULT 0.25 CHECK (min_score BETWEEN 0.05 AND 1.5),
  note                   TEXT,
  updated_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT progress_year_arm_config_types_known CHECK (
    allowed_election_types <@ ARRAY['總統副總統', '立法委員', '縣市長', '縣市議員', '鄉鎮市長', '直轄市山地原住民區長', '鄉鎮市民代表', '直轄市山地原住民區民代表', '村里長']::TEXT[]
  ),
  CONSTRAINT progress_year_arm_config_organs_known CHECK (organs <@ ARRAY['政府', '議會']::TEXT[] AND cardinality(organs) >= 1),
  CONSTRAINT progress_year_arm_config_years_sane CHECK (cardinality(progress_years) >= 1 AND 2000 <= ALL (progress_years) AND 2100 >= ALL (progress_years))
);
COMMENT ON TABLE progress_year_arm_config IS
  '「查做了沒」派工臂（progress_year）的設定，一列（id＝1）。enabled 預設 false＝臂不輸出任何任務。20261130215000';
INSERT INTO progress_year_arm_config (id, note) VALUES (1, '2026-11-30 建立，預設關。開：UPDATE progress_year_arm_config SET enabled = true WHERE id = 1')
ON CONFLICT (id) DO NOTHING;
ALTER TABLE progress_year_arm_config ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE progress_year_arm_config FROM PUBLIC, anon, authenticated;

-- ② 判定表：一條政見 × 一個年度一列 ---------------------------------------------------
CREATE TABLE IF NOT EXISTS policy_progress_checks (
  policy_id       UUID NOT NULL REFERENCES policies(id) ON DELETE CASCADE,
  progress_year   INTEGER NOT NULL CHECK (progress_year BETWEEN 2000 AND 2100),
  verdict         TEXT NOT NULL CHECK (verdict IN ('has_progress', 'no_public_progress', 'document_unreadable')),
  document_id     BIGINT REFERENCES official_documents(id),
  page_no         INTEGER CHECK (page_no IS NULL OR page_no >= 1),
  quote           TEXT CHECK (quote IS NULL OR length(btrim(quote)) BETWEEN 1 AND 400),
  contribution_id UUID,
  checked_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (policy_id, progress_year),
  -- 有進度一定要有出處頁與原句；另外兩種不帶原句（查無就是沒有可引的句子）
  CONSTRAINT policy_progress_checks_shape CHECK (
    (verdict = 'has_progress' AND document_id IS NOT NULL AND page_no IS NOT NULL AND quote IS NOT NULL)
    OR (verdict <> 'has_progress' AND quote IS NULL)
  )
);
COMMENT ON TABLE policy_progress_checks IS
  '「查做了沒」的判定結果：一條政見一個年度一列。has_progress＝官方文件某頁有原句（落庫時逐字比對過）；no_public_progress＝候選頁沒提到（不是沒做）；document_unreadable＝文件讀不到（不算沒做）。20261130215000';
CREATE INDEX IF NOT EXISTS policy_progress_checks_checked_idx ON policy_progress_checks (checked_at);
ALTER TABLE policy_progress_checks ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS policy_progress_checks_public_read ON policy_progress_checks;
CREATE POLICY policy_progress_checks_public_read ON policy_progress_checks FOR SELECT TO anon, authenticated USING (true);
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON policy_progress_checks FROM anon, authenticated;

-- ③ 原句比對與落庫守門 --------------------------------------------------------------------
-- 兩邊都去掉所有空白、換行（PDF 切頁常在句中斷行）再逐字比對；原句至少 8 字，免得「已完成」這種短詞到處對得上。
CREATE OR REPLACE FUNCTION progress_year_quote_ok(p_doc BIGINT, p_page INTEGER, p_quote TEXT) RETURNS BOOLEAN
LANGUAGE sql STABLE AS $$
  SELECT COALESCE((
    SELECT length(x.q) BETWEEN 8 AND 400 AND strpos(regexp_replace(pg.page_text, '[\s　]', '', 'g'), x.q) > 0
      FROM (SELECT regexp_replace(COALESCE(p_quote, ''), '[\s　]', '', 'g') AS q) x
      JOIN official_document_pages pg ON pg.document_id = p_doc AND pg.page_no = p_page
  ), false)
$$;
COMMENT ON FUNCTION progress_year_quote_ok(BIGINT, INTEGER, TEXT) IS
  '原句是否逐字出現在指定文件的指定頁（兩邊去空白）；原句 8～400 字；頁不存在回 false。「有進度」落庫守門與交件端共用。';
REVOKE ALL ON FUNCTION progress_year_quote_ok(BIGINT, INTEGER, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION progress_year_quote_ok(BIGINT, INTEGER, TEXT) TO service_role;

CREATE OR REPLACE FUNCTION policy_progress_checks_guard() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.verdict = 'has_progress' AND NOT progress_year_quote_ok(NEW.document_id, NEW.page_no, NEW.quote) THEN
    RAISE EXCEPTION '無官方出處不收：原句沒有逐字出現在文件 % 第 % 頁', NEW.document_id, NEW.page_no USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS trg_policy_progress_checks_guard ON policy_progress_checks;
CREATE TRIGGER trg_policy_progress_checks_guard BEFORE INSERT OR UPDATE ON policy_progress_checks
  FOR EACH ROW EXECUTE FUNCTION policy_progress_checks_guard();

-- 落庫函式：交件落庫端呼叫（service role）；同一題重判就覆蓋
CREATE OR REPLACE FUNCTION progress_year_record_check(
  p_policy UUID, p_year INTEGER, p_verdict TEXT, p_doc BIGINT, p_page INTEGER, p_quote TEXT, p_contribution UUID
) RETURNS TEXT
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_prev TEXT;
BEGIN
  IF p_verdict NOT IN ('has_progress', 'no_public_progress', 'document_unreadable') THEN
    RAISE EXCEPTION '判定只能是 has_progress／no_public_progress／document_unreadable' USING ERRCODE = '22023';
  END IF;
  SELECT c.verdict INTO v_prev FROM policy_progress_checks c WHERE c.policy_id = p_policy AND c.progress_year = p_year;
  INSERT INTO policy_progress_checks (policy_id, progress_year, verdict, document_id, page_no, quote, contribution_id, checked_at)
  VALUES (p_policy, p_year, p_verdict,
          CASE WHEN p_verdict = 'has_progress' THEN p_doc END, CASE WHEN p_verdict = 'has_progress' THEN p_page END,
          CASE WHEN p_verdict = 'has_progress' THEN btrim(p_quote) END, p_contribution, now())
  ON CONFLICT (policy_id, progress_year) DO UPDATE
    SET verdict = EXCLUDED.verdict, document_id = EXCLUDED.document_id, page_no = EXCLUDED.page_no, quote = EXCLUDED.quote,
        contribution_id = EXCLUDED.contribution_id, checked_at = now();
  RETURN CASE WHEN v_prev IS NULL THEN 'inserted' WHEN v_prev = p_verdict THEN 'unchanged' ELSE 'replaced' END;
END;
$$;
REVOKE ALL ON FUNCTION progress_year_record_check(UUID, INTEGER, TEXT, BIGINT, INTEGER, TEXT, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION progress_year_record_check(UUID, INTEGER, TEXT, BIGINT, INTEGER, TEXT, UUID) TO service_role;

-- ④ 候選頁 --------------------------------------------------------------------------------
-- 該縣市、該年度對得上、而且有可讀文字頁的文件
CREATE OR REPLACE FUNCTION progress_year_docs(p_county TEXT, p_year INTEGER) RETURNS SETOF BIGINT
LANGUAGE sql STABLE AS $$
  SELECT d.id
    FROM official_documents d
    JOIN progress_year_arm_config c ON c.id = 1
   WHERE d.county = p_county
     AND d.organ = ANY (c.organs)
     AND d.readable_level IN ('full', 'partial')
     AND (d.term_label IS NULL OR d.term_label LIKE '%' || (p_year - 1911)::TEXT || '%' OR d.term_label LIKE '%' || p_year::TEXT || '%')
$$;
REVOKE ALL ON FUNCTION progress_year_docs(TEXT, INTEGER) FROM PUBLIC, anon, authenticated;

-- 政見標題去掉縣市名（含沒有市縣字尾的簡稱）、數字、標點與空白後的關鍵字串
CREATE OR REPLACE FUNCTION progress_year_title_key(p_title TEXT, p_county TEXT) RETURNS TEXT
LANGUAGE sql IMMUTABLE AS $$
  SELECT regexp_replace(
           regexp_replace(
             replace(replace(replace(COALESCE(p_title, ''), COALESCE(p_county, ''), ''),
                     regexp_replace(COALESCE(p_county, ''), '[市縣]$', ''), ''),
                     replace(regexp_replace(COALESCE(p_county, ''), '[市縣]$', ''), '臺', '台'), ''),
             '[0-9０-９]+', '', 'g'),
           '[[:space:][:punct:]　、，。；：！？「」『』（）《》〈〉．·…—－～％﹪%]+', '', 'g')
$$;
COMMENT ON FUNCTION progress_year_title_key(TEXT, TEXT) IS '政見標題去地名、數字、標點後的字串，候選頁比對用（20261130215000）';

-- 候選頁：政見 × 年度 → 最多 max_pages 頁（文件 id、頁碼、分數、摘錄）。驗票者也呼叫同一支，所以拿到的是同樣那幾頁。
CREATE OR REPLACE FUNCTION progress_year_candidate_pages(p_policy UUID, p_year INTEGER)
RETURNS TABLE (document_id BIGINT, page_no INTEGER, score REAL, doc_kind TEXT, term_label TEXT, source_url TEXT, excerpt TEXT)
LANGUAGE plpgsql STABLE AS $$
DECLARE
  v_cfg    progress_year_arm_config%ROWTYPE;
  v_title  TEXT;
  v_county TEXT;
  v_key    TEXT;
BEGIN
  SELECT * INTO v_cfg FROM progress_year_arm_config WHERE id = 1;
  SELECT pol.title, COALESCE(r.region, p.region) INTO v_title, v_county
    FROM policies pol
    JOIN politicians p ON p.id = pol.politician_id
    LEFT JOIN politician_elections pe ON pe.politician_id = p.id AND pe.election_id = v_cfg.election_id AND pe.candidacy_status = 'elected'
    LEFT JOIN regions r ON r.id = pe.region_id
   WHERE pol.id = p_policy
   ORDER BY pe.id NULLS LAST LIMIT 1;
  IF v_title IS NULL THEN RETURN; END IF;
  v_key := progress_year_title_key(v_title, v_county);
  IF char_length(v_key) < 2 THEN RETURN; END IF;
  RETURN QUERY
    SELECT s.document_id, s.page_no, s.score, d.doc_kind, d.term_label, d.source_url,
           substr(s.page_text, GREATEST(COALESCE(NULLIF(strpos(s.page_text, v_key), 0), 1) - 100, 1), v_cfg.excerpt_chars)
      FROM (SELECT pg.document_id, pg.page_no, pg.page_text,
                   (word_similarity(v_key, pg.page_text) + CASE WHEN strpos(pg.page_text, v_key) > 0 THEN 1 ELSE 0 END)::REAL AS score
              FROM official_document_pages pg
             WHERE pg.document_id IN (SELECT progress_year_docs(v_county, p_year))
               AND NOT pg.needs_ocr) s
      JOIN official_documents d ON d.id = s.document_id
     WHERE s.score >= v_cfg.min_score
     ORDER BY s.score DESC, s.document_id, s.page_no
     LIMIT v_cfg.max_pages;
END;
$$;
COMMENT ON FUNCTION progress_year_candidate_pages(UUID, INTEGER) IS
  '「查做了沒」候選頁（程式找頁，不靠模型）：政見標題關鍵字串 × 該縣市年度對得上的文件逐頁 word_similarity，整串出現加 1 分，≥ min_score（預設 0.25，可調）、取前 max_pages 頁（≤5）；掃描頁不納入。';
REVOKE ALL ON FUNCTION progress_year_candidate_pages(UUID, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION progress_year_candidate_pages(UUID, INTEGER) TO service_role;

-- 各縣市文件涵蓋：有文件／文件讀不到（文件在、但全是掃描頁）／沒收文件；巡檢與回報用
CREATE OR REPLACE FUNCTION progress_year_coverage() RETURNS TABLE (county TEXT, docs BIGINT, readable_docs BIGINT, status TEXT)
LANGUAGE sql STABLE AS $$
  SELECT r.county, count(d.id), count(d.id) FILTER (WHERE d.readable_level IN ('full', 'partial')),
         CASE WHEN count(d.id) = 0 THEN '沒收文件'
              WHEN count(d.id) FILTER (WHERE d.readable_level IN ('full', 'partial')) = 0 THEN '文件讀不到'
              ELSE '有文件' END
    FROM (SELECT DISTINCT COALESCE(rg.region, p.region) AS county
            FROM progress_year_arm_config c
            JOIN politician_elections pe ON pe.election_id = c.election_id AND pe.candidacy_status = 'elected' AND pe.election_type = ANY (c.allowed_election_types)
            JOIN politicians p ON p.id = pe.politician_id
            LEFT JOIN regions rg ON rg.id = pe.region_id
           WHERE c.id = 1) r
    LEFT JOIN official_documents d ON d.county = r.county AND d.organ IN (SELECT unnest(o.organs) FROM progress_year_arm_config o WHERE o.id = 1)
   WHERE r.county IS NOT NULL
   GROUP BY r.county
   ORDER BY r.county
$$;
REVOKE ALL ON FUNCTION progress_year_coverage() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION progress_year_coverage() TO service_role;

-- ⑤ 派工臂本體 --------------------------------------------------------------------------------
-- 整表版：關著（enabled＝false）回 0 列。缺口＝這條政見這個年度還沒有判定，而且該縣市有這個年度對得上的可讀文件。
-- 每日新開題上限：已開著的題照舊留著；新題只在「今天（台北）已開題數 < daily_cap」時補到上限為止（以任務 id 的雜湊排序，分散到各縣市）。
CREATE OR REPLACE FUNCTION dispatch_gap_full_progress_year()
RETURNS TABLE (task_id TEXT, task_type TEXT, target JSONB, what_we_need TEXT, hint_sources TEXT[], reward INTEGER, region TEXT)
LANGUAGE sql STABLE AS $$
  WITH cfg AS MATERIALIZED (SELECT * FROM progress_year_arm_config WHERE id = 1 AND enabled),
  cand AS (
    SELECT pol.id AS policy_id, pol.title, p.id AS politician_id, p.name, COALESCE(r.region, p.region) AS county,
           pe.election_type, cfg.election_id, y.year,
           'auto:progress_year_check:' || pol.id || ':' || y.year AS tid
      FROM cfg
      JOIN politician_elections pe ON pe.election_id = cfg.election_id AND pe.candidacy_status = 'elected' AND pe.election_type = ANY (cfg.allowed_election_types)
      JOIN politicians p ON p.id = pe.politician_id AND p.merged_into IS NULL
      LEFT JOIN regions r ON r.id = pe.region_id
      JOIN policies pol ON pol.politician_id = p.id AND pol.removed_at IS NULL AND pol.election_id = cfg.election_id
                       AND is_campaign_pledge(pol.status::TEXT, pol.origin)
      CROSS JOIN LATERAL unnest(cfg.progress_years) AS y(year)
     WHERE COALESCE(r.region, p.region) IS NOT NULL
       AND EXISTS (SELECT 1 FROM progress_year_docs(COALESCE(r.region, p.region), y.year))
       AND NOT EXISTS (SELECT 1 FROM policy_progress_checks c WHERE c.policy_id = pol.id AND c.progress_year = y.year)
  ),
  open_now AS MATERIALIZED (SELECT g.gap_key FROM dispatch_gaps g WHERE g.arm = 'progress_year' AND g.closed_at IS NULL),
  today AS MATERIALIZED (
    SELECT count(*) AS n FROM dispatch_gaps g
     WHERE g.arm = 'progress_year'
       AND g.opened_at >= (date_trunc('day', now() AT TIME ZONE 'Asia/Taipei') AT TIME ZONE 'Asia/Taipei')
  ),
  ranked AS (
    SELECT c.*, (c.tid IN (SELECT gap_key FROM open_now)) AS is_open,
           row_number() OVER (PARTITION BY (c.tid IN (SELECT gap_key FROM open_now)) ORDER BY md5(c.tid)) AS rn
      FROM cand c
  )
  SELECT k.tid, 'progress_year_check'::TEXT,
         jsonb_build_object('policy_id', k.policy_id, 'politician_id', k.politician_id, 'name', k.name, 'region', k.county,
                            'election_id', k.election_id, 'election_type', k.election_type, 'progress_year', k.year,
                            'policy_title', k.title),
         k.name || '（' || k.county || k.election_type || '，' || k.election_id || ' 年當選）的政見「' || k.title || '」：請查縣市政府官方文件，' ||
           k.year || ' 年度有沒有提到這件事的進度。**做法**：系統已從該縣市 ' || k.year || ' 年度的官方文件挑出最多 5 頁候選頁（領題後 current.candidate_pages，含文件 id、頁碼與摘錄），' ||
           '只讀這幾頁。**三種判定，交 policy_progress**：' ||
           '①某頁寫到這件事做了什麼 → verdict＝has_progress，附 document_id、page_no、quote（那一頁裡**逐字**抄下的原句，8～400 字，不改寫、不拼接，系統會拿原句去比那一頁的全文，對不上整筆退），再填 status／progress／date／note；' ||
           '②候選頁都沒提到 → verdict＝no_public_progress（只說「這幾頁沒提到」，**不是沒做、不要推論跳票**，note 寫你看了哪幾頁）；' ||
           '③候選頁打不開、是空白或亂碼 → verdict＝document_unreadable（不算沒做）。' ||
           '一題交一筆，progress_year 填 ' || k.year || '。沒有原句的「有進度」會被整筆退。',
         ARRAY[]::TEXT[], 2, k.county
    FROM ranked k CROSS JOIN cfg CROSS JOIN today
   WHERE k.is_open OR k.rn <= GREATEST(cfg.daily_cap - today.n, 0)
$$;
COMMENT ON FUNCTION dispatch_gap_full_progress_year() IS
  '20261130215000：「查做了沒」臂（progress_year）的整表版。設定表 enabled＝false 回 0 列；每日新開題受 daily_cap 限制，已開著的題照舊留著。';
REVOKE ALL ON FUNCTION dispatch_gap_full_progress_year() FROM PUBLIC, anon, authenticated;

-- 按鍵版：鍵＝task_id；整表本來就小（每日上限 × 開著的題），直接過濾整表版，不另寫一份（上限與排名要看全部才一致）
CREATE OR REPLACE FUNCTION dispatch_gap_recompute_progress_year(p_keys TEXT[])
RETURNS TABLE (task_id TEXT, task_type TEXT, target JSONB, what_we_need TEXT, hint_sources TEXT[], reward INTEGER, region TEXT)
LANGUAGE sql STABLE AS $$
  SELECT f.* FROM dispatch_gap_full_progress_year() f WHERE f.task_id = ANY (p_keys)
$$;
COMMENT ON FUNCTION dispatch_gap_recompute_progress_year(TEXT[]) IS '20261130215000：progress_year 的按鍵版（鍵＝task_id）；對整表版過濾，登記在 dispatch_gap_arm_keys.recompute_fn。';
REVOKE ALL ON FUNCTION dispatch_gap_recompute_progress_year(TEXT[]) FROM PUBLIC, anon, authenticated;

-- ⑥ 登記：臂名、窗口規則、時間軸段、常駐缺口 ------------------------------------------------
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
    'progress_year'
  ]::TEXT[]
$$;

INSERT INTO activity_rules (activity, window_kind, enabled, params, note)
SELECT 'progress_year', 'always', true, '{}'::JSONB,
       '「查做了沒」臂（2026-11-30）。規則永遠開，輸出由 progress_year_arm_config.enabled 決定（預設關）'
 WHERE NOT EXISTS (SELECT 1 FROM activity_rules r WHERE r.activity = 'progress_year');

INSERT INTO console_arm_stage_map (arm, stage, note) VALUES
  ('progress_year', 6, '任期中：查做了沒')
ON CONFLICT (arm) DO UPDATE SET stage = EXCLUDED.stage, note = EXCLUDED.note;

INSERT INTO dispatch_gap_arm_keys (arm, full_fn, recompute_fn, key_expr_desc, key_example) VALUES
  ('progress_year', 'dispatch_gap_full_progress_year()', 'dispatch_gap_recompute_progress_year(text[])',
   '一條政見×一個年度：gap_key＝task_id（auto:progress_year_check:<政見 id>:<年度>）；scope_key＝task_id。事件來源：設定表（整臂）、判定表 policy_progress_checks（該題）、官方文件頁表與可讀等級（整臂）；政見與當選結果不掛觸發器，靠每小時比對與每日對帳。',
   'auto:progress_year_check:6f1c…:2024 → auto:progress_year_check:6f1c…:2024')
ON CONFLICT (arm) DO UPDATE SET full_fn = EXCLUDED.full_fn, recompute_fn = EXCLUDED.recompute_fn,
  key_expr_desc = EXCLUDED.key_expr_desc, key_example = EXCLUDED.key_example;

-- ⑦ 先對齊（關著，0 列）再切 live ----------------------------------------------------------------
DO $$
DECLARE
  v_arm  CONSTANT TEXT := 'progress_year';
  v_run  dispatch_gap_reconcile_runs;
  v_open BIGINT;
BEGIN
  v_run := dispatch_gap_reconcile_arm(v_arm, true, 'reconcile', '0 seconds');
  PERFORM dispatch_gap_set_mode(v_arm, 'live', '2026-11-30 查做了沒臂；回滾：設定表 enabled＝false 或 dispatch_gap_set_mode(''progress_year'',''off'')');
  SELECT count(*) INTO v_open FROM dispatch_gaps g WHERE g.arm = v_arm AND g.closed_at IS NULL;
  IF v_open <> v_run.live_count THEN
    RAISE EXCEPTION '切 live 前對齊失敗：臂 % 常駐表開著 % 列，即時輸出 % 列', v_arm, v_open, v_run.live_count;
  END IF;
  IF v_open <> 0 THEN
    RAISE EXCEPTION '關著的臂不該有輸出：% 列', v_open;
  END IF;
END
$$;

-- ⑧ 觸發器（最後才掛）-------------------------------------------------------------------------
-- 關著（設定表 enabled＝false）時第一行就離開，成本 0；事件緊急開關 events_enabled 由 dispatch_gap_enqueue 尊重。
CREATE OR REPLACE FUNCTION dispatch_gap_on_change_py() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
DECLARE
  v_row JSONB;
BEGIN
  IF TG_TABLE_NAME = 'progress_year_arm_config' THEN
    -- 設定表變動（含剛打開）：整臂重算；這裡不看 enabled，因為「關掉」也要把開著的題收回
    PERFORM dispatch_gap_enqueue('progress_year', '*', 'config');
    RETURN NULL;
  END IF;
  IF NOT COALESCE((SELECT c.enabled FROM progress_year_arm_config c WHERE c.id = 1), false) THEN
    RETURN NULL;
  END IF;
  IF TG_TABLE_NAME = 'policy_progress_checks' THEN
    v_row := to_jsonb(COALESCE(NEW, OLD));
    PERFORM dispatch_gap_enqueue('progress_year', 'auto:progress_year_check:' || (v_row ->> 'policy_id') || ':' || (v_row ->> 'progress_year'), lower(TG_OP));
  ELSE
    -- official_document_pages（語句層級）、official_documents 可讀等級變了：哪個縣市的題受影響要查文件，直接整臂
    PERFORM dispatch_gap_enqueue('progress_year', '*', lower(TG_OP));
  END IF;
  RETURN NULL;
END;
$$;
COMMENT ON FUNCTION dispatch_gap_on_change_py() IS '20261130215000：progress_year 臂的事件入列函式；設定表關著時（除了設定表自己）第一行離開。';
REVOKE ALL ON FUNCTION dispatch_gap_on_change_py() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_dispatch_gap_py_config ON progress_year_arm_config;
CREATE TRIGGER trg_dispatch_gap_py_config AFTER INSERT OR UPDATE ON progress_year_arm_config
  FOR EACH ROW EXECUTE FUNCTION dispatch_gap_on_change_py();
DROP TRIGGER IF EXISTS trg_dispatch_gap_py_checks ON policy_progress_checks;
CREATE TRIGGER trg_dispatch_gap_py_checks AFTER INSERT OR UPDATE OR DELETE ON policy_progress_checks
  FOR EACH ROW EXECUTE FUNCTION dispatch_gap_on_change_py();
DROP TRIGGER IF EXISTS trg_dispatch_gap_py_doc_pages ON official_document_pages;
CREATE TRIGGER trg_dispatch_gap_py_doc_pages AFTER INSERT ON official_document_pages
  FOR EACH STATEMENT EXECUTE FUNCTION dispatch_gap_on_change_py();
DROP TRIGGER IF EXISTS trg_dispatch_gap_py_doc_readable ON official_documents;
CREATE TRIGGER trg_dispatch_gap_py_doc_readable AFTER UPDATE OF readable_level ON official_documents
  FOR EACH ROW WHEN (OLD.readable_level IS DISTINCT FROM NEW.readable_level) EXECUTE FUNCTION dispatch_gap_on_change_py();
