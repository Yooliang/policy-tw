-- 驗票卡點第二組（2026-11-30）：議題拆分任務一張只列一小批、大檔公報標記
-- ============================================================
--
-- 起因（驗證車隊代理的實際回報）：
--   1. 「議題過寬」（issue_too_broad，交件型別 policy_subtopics）一張票列 150～200 筆承諾，小模型一輪核不完，領了也做不完就放掉。
--      正式庫實數（唯讀，2026-11-30）：歷來 policy_subtopics 交件 252 份，每份歸類 12～199 筆（平均約 134）；
--      依每份筆數看退件率：50 筆以內 9%（2／23）、101～150 筆 34%（19／56）、超過 150 筆 42%（59／142）。
--      現行 20 個縣市×議題待拆，合計 7,173 筆承諾，每張都列 153～200 筆。
--   2. 選舉公報 PDF 超過 30MB 的，代理下載或解析失敗，整張票白跑。系統原本完全沒有檔案大小資料。
--
-- 三件各自獨立（回滾檔 docs/rollback/20261130080000_verify_batch_size_large_file_rollback.sql 分三段，可只還原其中一段）：
--
--   件一（批量）：issue_too_broad 每張只列前 chunk_size（預設 25）筆還沒有細項的承諾，一批通過後才派下一批。
--     · task_id 不變（仍是一個縣市×議題一個，缺口登記、鍵、對帳全都照舊），內容隨「還沒有細項的承諾」縮小自然換批。
--     · 門檻 150 的意思不變：還沒有細項的承諾超過 150 才開始拆。新增一條「續拆」：最近 continue_days（預設 14）天內
--       這個縣市×議題有 policy_subtopics 交件已落庫，而且還剩 continue_min（預設 10）筆以上沒有細項，就繼續派，
--       不然一批 25 筆就會把剩下的壓到門檻以下、停在半套。每批至少落庫 1 筆，所以一定會收斂；兩週沒有新落庫就停。
--     · 參數放 activity_rules.params（chunk_size、continue_days、continue_min），改一行 UPDATE，不用改函式。
--     · 整表函式與按鍵版（派工臂是 live 模式，實際派工走按鍵版）兩支一起改，內容保持一致。
--   件二（大檔）：election_bulletins 加 large_file 欄（>30MB 的公報為 true），並標記這次實測到的 7 份；
--     /next 在票上附 large_file 與讀法（程式端，不在這支 migration）。沒有新增任何抓檔排程：
--     標記來自一次性的 HEAD 請求（266 份 2022 與 2024 公報，無失敗，伺服器支援 Range），結果就寫在下面。
--   件三（領票期限）：純程式端，/next 回應多帶 lease_expires_at；沒有 migration 內容。
--
-- 每日呼叫量：本檔不新增排程、輪詢、觸發器、對外呼叫。派工臂函式的計算量幾乎不變
--   （只多一個 14 天內 applied 交件的小查詢）。拆票會增加領票次數，估算見 PR 說明。

SET lock_timeout = '10s';

-- ------------------------------------------------------------
-- 件一：參數與續拆判斷
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION issue_too_broad_param(p_key TEXT, p_default INTEGER) RETURNS INTEGER
LANGUAGE sql STABLE AS $$
  SELECT COALESCE((SELECT (r.params ->> p_key)::INTEGER FROM activity_rules r WHERE r.activity = 'issue_too_broad' ORDER BY r.id LIMIT 1), p_default)
$$;

-- 一張票最多列幾筆承諾（預設 25；夾在 5～200，寫錯值也不會讓臂癱瘓或又變回大批）
CREATE OR REPLACE FUNCTION issue_too_broad_chunk_size() RETURNS INTEGER
LANGUAGE sql STABLE AS $$
  SELECT GREATEST(5, LEAST(200, issue_too_broad_param('chunk_size', 25)))
$$;

-- 已經開始拆的縣市×議題：最近 continue_days 天內有 policy_subtopics 交件落庫
CREATE OR REPLACE FUNCTION issue_too_broad_in_progress() RETURNS TABLE (region TEXT, issue TEXT)
LANGUAGE sql STABLE AS $$
  SELECT DISTINCT c.payload ->> 'region', c.payload ->> 'issue'
    FROM contributions c
   WHERE c.contribution_type = 'policy_subtopics' AND c.status = 'applied'
     AND c.applied_at > now() - make_interval(days => GREATEST(1, issue_too_broad_param('continue_days', 14)))
$$;

-- ------------------------------------------------------------
-- 件一：整表函式（以 20261127160000 為底，只改：承諾清單上限、續拆條件、說明文字）
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION contribution_auto_tasks_issue_too_broad()
RETURNS TABLE (task_id TEXT, task_type TEXT, target JSONB, what_we_need TEXT, hint_sources TEXT[], reward INTEGER, region TEXT)
LANGUAGE sql STABLE AS $$
  WITH p AS (SELECT issue_too_broad_threshold() AS threshold, issue_too_broad_election() AS eid,
                    issue_too_broad_chunk_size() AS chunk, GREATEST(2, issue_too_broad_param('continue_min', 10)) AS cont_min),
  -- 預篩縣市：一個議題底下的承諾必然是該縣市的承諾，縣市的承諾總數沒超過門檻，底下任何議題都不可能超過，
  -- 所以只對超過的縣市呼叫 issues_scoped（避免每次 seed 把 22 個縣市都算一遍）
  big AS (
    SELECT replace(r.region, '臺', '台') AS county
      FROM p
      JOIN policies po ON po.election_id = p.eid AND po.status = 'Campaign Pledge' AND po.removed_at IS NULL
      JOIN politician_elections pe ON pe.politician_id = po.politician_id AND pe.election_id = p.eid
      JOIN regions r ON r.id = pe.region_id
     WHERE issue_level_of(pe.election_type) IS NOT NULL
     GROUP BY replace(r.region, '臺', '台'), p.threshold
    HAVING count(DISTINCT po.id) > p.threshold
  ),
  -- 還沒有細項的 縣市×議題×承諾（拆分通過的承諾不再算）
  sc AS MATERIALIZED (
    SELECT b.county, s.*
      FROM p CROSS JOIN big b
      CROSS JOIN LATERAL issues_scoped(p.eid, b.county) s
     WHERE NOT EXISTS (SELECT 1 FROM policy_subtopics t WHERE t.policy_id = s.policy_id AND t.issue = s.issue)
  ),
  -- 超過門檻才開始拆；已經開始拆的（兩週內有落庫）剩 cont_min 筆以上就拆到完
  grp AS (
    SELECT x.county, x.issue, x.n
      FROM (SELECT sc.county, sc.issue, count(DISTINCT sc.policy_id) AS n FROM sc GROUP BY sc.county, sc.issue) x
      CROSS JOIN p
     WHERE x.n > p.threshold
        OR (x.n >= p.cont_min AND EXISTS (SELECT 1 FROM issue_too_broad_in_progress() ip WHERE ip.region = x.county AND ip.issue = x.issue))
  ),
  -- 每個縣市×議題的承諾清單：sc 掃一遍就聚合完；先依承諾去重，再依層級→日期（新到舊、空的排最後）→policy_id 取前 chunk 筆。
  pol AS (
    SELECT x.county, x.issue,
           jsonb_agg(jsonb_build_object('policy_id', x.policy_id, 'title', x.title, 'level', x.level)
                     ORDER BY x.level_rank, x.proposed_date DESC NULLS LAST, x.policy_id) AS policies
      FROM (
        SELECT d.*,
               row_number() OVER (PARTITION BY d.county, d.issue
                                  ORDER BY d.level_rank, d.proposed_date DESC NULLS LAST, d.policy_id) AS rn
          FROM (
            SELECT DISTINCT ON (s.county, s.issue, s.policy_id)
                   s.county, s.issue, s.policy_id, s.title, s.level, s.level_rank, s.proposed_date
              FROM sc s
             ORDER BY s.county, s.issue, s.policy_id, s.level_rank, s.proposed_date DESC NULLS LAST, s.title
          ) d
      ) x
      CROSS JOIN p
     WHERE x.rn <= p.chunk
     GROUP BY x.county, x.issue
  ),
  -- 已經有人交了這個縣市×議題的拆分、還在等票的先不派
  queued AS (
    SELECT DISTINCT c.payload ->> 'region' AS region, c.payload ->> 'issue' AS issue
      FROM contributions c WHERE c.contribution_type = 'policy_subtopics' AND c.status IN ('pending', 'verified')
  )
  SELECT 'auto:issue_too_broad:' || p.eid || ':' || g.county || ':' || regexp_replace(g.issue, '\s+', '_', 'g'),
         'issue_too_broad',
         jsonb_build_object(
           'election_id', p.eid, 'region', g.county, 'issue', g.issue, 'total', g.n, 'threshold', p.threshold, 'list_cap', p.chunk,
           'policies', COALESCE(pl.policies, '[]'::JSONB),
           'existing_subtopics', (SELECT COALESCE(jsonb_agg(q.subtopic ORDER BY q.cnt DESC, q.subtopic), '[]'::JSONB)
                                    FROM (SELECT t.subtopic, count(*) AS cnt FROM policy_subtopics t WHERE t.issue = g.issue GROUP BY t.subtopic) q),
           'source_url', 'https://policy-tw.web.app/election/' || p.eid || '/' || g.county || '?view=issues'),
         g.county || '的「' || g.issue || '」議題在 ' || p.eid || ' 年還有 ' || g.n || ' 筆承諾沒有細項，一個大類太寬、各級承諾很難比到同一件事。'
           || '這一張分批處理：只列前 ' || LEAST(g.n, p.chunk) || ' 筆（target.policies），這批通過後才派下一批，不必一次做完整個議題。'
           || '請讀 target.policies 的承諾，提出 2～6 個細項標籤（每個 2～12 字，例如「托育」「敬老津貼」），'
           || '並逐筆歸類：**優先沿用 target.existing_subtopics 已存在的細項名**，真的沒有合適的才新取名；一筆承諾歸進最貼切的一個細項，'
           || '實在歸不進去的就不要放進 assignments（不要硬塞）。用 policy_subtopics 交一份：election_id、region、issue 照 target 原樣帶回，'
           || 'subtopics 是你用到的細項名（每個都要有承諾歸進去），assignments 是 [{policy_id, subtopic}]（subtopic 必須在 subtopics 裡）；'
           || '大類議題不會被改掉，細項只是在大類底下再分一層。source_urls 放 target.source_url。',
         ARRAY['https://policy-tw.web.app/election/' || p.eid || '/' || g.county || '?view=issues'],
         1, g.county
    FROM grp g CROSS JOIN p
    LEFT JOIN pol pl ON pl.county = g.county AND pl.issue = g.issue
   WHERE NOT EXISTS (SELECT 1 FROM queued q WHERE q.region = g.county AND q.issue = g.issue)
$$;
COMMENT ON FUNCTION contribution_auto_tasks_issue_too_broad IS
  '2026 縣市×議題還沒有細項的承諾超過門檻（activity_rules.params.threshold，預設 150）→ issue_too_broad 任務，一個縣市×議題一張；一張只列前 chunk_size（預設 25）筆，通過後下一批才派；已開始拆的剩 continue_min 筆以上續拆到完（20261130080000，舊版一張列到 200 筆）。';

-- ------------------------------------------------------------
-- 件一：按鍵版（派工臂 live 模式實際用的；本體同上、只多鍵過濾）
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION dispatch_gap_recompute_issue_too_broad(p_keys TEXT[])
RETURNS TABLE (task_id TEXT, task_type TEXT, target JSONB, what_we_need TEXT, hint_sources TEXT[], reward INTEGER, region TEXT)
LANGUAGE sql STABLE AS $$
  WITH p AS (SELECT issue_too_broad_threshold() AS threshold, issue_too_broad_election() AS eid,
                    issue_too_broad_chunk_size() AS chunk, GREATEST(2, issue_too_broad_param('continue_min', 10)) AS cont_min),
  kc AS MATERIALIZED (
    -- 鍵過濾用：這批鍵涉及的縣市
    SELECT DISTINCT split_part(k, ':', 3) AS county FROM unnest(p_keys) k WHERE k LIKE 'issue:%'
  ),
  big AS (
    SELECT replace(r.region, '臺', '台') AS county
      FROM p
      JOIN policies po ON po.election_id = p.eid AND po.status = 'Campaign Pledge' AND po.removed_at IS NULL
      JOIN politician_elections pe ON pe.politician_id = po.politician_id AND pe.election_id = p.eid
      JOIN regions r ON r.id = pe.region_id
     WHERE issue_level_of(pe.election_type) IS NOT NULL
       AND replace(r.region, '臺', '台') IN (SELECT kc.county FROM kc)
     GROUP BY replace(r.region, '臺', '台'), p.threshold
    HAVING count(DISTINCT po.id) > p.threshold
  ),
  sc AS MATERIALIZED (
    SELECT b.county, s.*
      FROM p CROSS JOIN big b
      CROSS JOIN LATERAL issues_scoped(p.eid, b.county) s
     WHERE NOT EXISTS (SELECT 1 FROM policy_subtopics t WHERE t.policy_id = s.policy_id AND t.issue = s.issue)
       AND 'issue:' || p.eid || ':' || b.county || ':' || regexp_replace(s.issue, '\s+', '_', 'g') = ANY (p_keys)
  ),
  grp AS (
    SELECT x.county, x.issue, x.n
      FROM (SELECT sc.county, sc.issue, count(DISTINCT sc.policy_id) AS n FROM sc GROUP BY sc.county, sc.issue) x
      CROSS JOIN p
     WHERE x.n > p.threshold
        OR (x.n >= p.cont_min AND EXISTS (SELECT 1 FROM issue_too_broad_in_progress() ip WHERE ip.region = x.county AND ip.issue = x.issue))
  ),
  queued AS (
    SELECT DISTINCT c.payload ->> 'region' AS region, c.payload ->> 'issue' AS issue
      FROM contributions c WHERE c.contribution_type = 'policy_subtopics' AND c.status IN ('pending', 'verified')
  )
  SELECT 'auto:issue_too_broad:' || p.eid || ':' || g.county || ':' || regexp_replace(g.issue, '\s+', '_', 'g'),
         'issue_too_broad',
         jsonb_build_object(
           'election_id', p.eid, 'region', g.county, 'issue', g.issue, 'total', g.n, 'threshold', p.threshold, 'list_cap', p.chunk,
           'policies', (SELECT COALESCE(jsonb_agg(jsonb_build_object('policy_id', x.policy_id, 'title', x.title, 'level', x.level)
                                                  ORDER BY x.level_rank, x.proposed_date DESC NULLS LAST, x.policy_id), '[]'::JSONB)
                          FROM (SELECT d.* FROM (SELECT DISTINCT ON (s.policy_id) s.policy_id, s.title, s.level, s.level_rank, s.proposed_date
                                                   FROM sc s WHERE s.county = g.county AND s.issue = g.issue
                                                  ORDER BY s.policy_id) d
                                 ORDER BY d.level_rank, d.proposed_date DESC NULLS LAST, d.policy_id LIMIT p.chunk) x),
           'existing_subtopics', (SELECT COALESCE(jsonb_agg(q.subtopic ORDER BY q.cnt DESC, q.subtopic), '[]'::JSONB)
                                    FROM (SELECT t.subtopic, count(*) AS cnt FROM policy_subtopics t WHERE t.issue = g.issue GROUP BY t.subtopic) q),
           'source_url', 'https://policy-tw.web.app/election/' || p.eid || '/' || g.county || '?view=issues'),
         g.county || '的「' || g.issue || '」議題在 ' || p.eid || ' 年還有 ' || g.n || ' 筆承諾沒有細項，一個大類太寬、各級承諾很難比到同一件事。'
           || '這一張分批處理：只列前 ' || LEAST(g.n, p.chunk) || ' 筆（target.policies），這批通過後才派下一批，不必一次做完整個議題。'
           || '請讀 target.policies 的承諾，提出 2～6 個細項標籤（每個 2～12 字，例如「托育」「敬老津貼」），'
           || '並逐筆歸類：**優先沿用 target.existing_subtopics 已存在的細項名**，真的沒有合適的才新取名；一筆承諾歸進最貼切的一個細項，'
           || '實在歸不進去的就不要放進 assignments（不要硬塞）。用 policy_subtopics 交一份：election_id、region、issue 照 target 原樣帶回，'
           || 'subtopics 是你用到的細項名（每個都要有承諾歸進去），assignments 是 [{policy_id, subtopic}]（subtopic 必須在 subtopics 裡）；'
           || '大類議題不會被改掉，細項只是在大類底下再分一層。source_urls 放 target.source_url。',
         ARRAY['https://policy-tw.web.app/election/' || p.eid || '/' || g.county || '?view=issues'],
         1, g.county
    FROM grp g CROSS JOIN p
   WHERE NOT EXISTS (SELECT 1 FROM queued q WHERE q.region = g.county AND q.issue = g.issue)
$$;

-- 預設參數寫進規則（不覆蓋已經有的值；這三個鍵之前沒人用）
UPDATE activity_rules r
   SET params = jsonb_build_object('chunk_size', 25, 'continue_days', 14, 'continue_min', 10) || COALESCE(r.params, '{}'::JSONB)
 WHERE r.activity = 'issue_too_broad';

-- ------------------------------------------------------------
-- 件二：大檔公報標記
-- ------------------------------------------------------------
ALTER TABLE election_bulletins ADD COLUMN IF NOT EXISTS large_file BOOLEAN NOT NULL DEFAULT false;
COMMENT ON COLUMN election_bulletins.large_file IS
  '公報檔案超過 30MB（用 HEAD 的 Content-Length 量，伺服器支援 Range）。標記為 true 的，/next 在票上附 large_file 與分段讀法；paths 任一份超過就標。20261130080000 先標 2022 與 2024 實測到的 7 份，新上架的公報另行量測後補。';
CREATE INDEX IF NOT EXISTS election_bulletins_large_file_idx ON election_bulletins (id) WHERE large_file;

-- 2026-11-30 對 266 份 2022 與 2024 公報（縣市長、縣市議員、立法委員）逐份 HEAD，超過 30MB 的 7 份
UPDATE election_bulletins b
   SET large_file = true
 WHERE b.paths && ARRAY[
    '111/04桃園市/02市議員/桃園市議會第3屆議員選舉第7選舉區選舉公報.pdf',  -- 61.0 MB 縣市議員
    '111/14屏東縣/02縣議員/第1選區2(背面8、10選區).pdf',  -- 60.0 MB 縣市議員
    '111/14屏東縣/02縣議員/第1選區1.pdf',  -- 52.7 MB 縣市議員
    '111/04桃園市/02市議員/桃園市議會第3屆議員選舉第8選舉區選舉公報.pdf',  -- 43.5 MB 縣市議員
    '01選舉公報/02立法委員/113年第11屆/02區域立法委員/17臺東縣/臺東縣區域立法委員選舉公報.pdf',  -- 39.1 MB 立法委員
    '111/08新竹縣/01縣長/新竹縣縣長.pdf',  -- 32.4 MB 縣市長
    '111/07高雄市/02直轄市議員/高雄市第4選區.pdf'  -- 30.7 MB 縣市議員
 ]::TEXT[];

-- ------------------------------------------------------------
-- 自我檢查
-- ------------------------------------------------------------
DO $$
BEGIN
  IF issue_too_broad_chunk_size() NOT BETWEEN 5 AND 200 THEN
    RAISE EXCEPTION 'issue_too_broad 的 chunk_size 要在 5～200';
  END IF;
  IF strpos(pg_get_functiondef('contribution_auto_tasks_issue_too_broad()'::regprocedure), 'issue_too_broad_chunk_size()') = 0 THEN
    RAISE EXCEPTION '整表函式沒有套上批量上限';
  END IF;
  IF strpos(pg_get_functiondef('dispatch_gap_recompute_issue_too_broad(text[])'::regprocedure), 'issue_too_broad_chunk_size()') = 0 THEN
    RAISE EXCEPTION '按鍵版沒有套上批量上限';
  END IF;
  IF (SELECT count(DISTINCT b.paths[1]) FROM election_bulletins b WHERE b.large_file) < 1 THEN
    RAISE EXCEPTION '大檔公報一份都沒標到（路徑寫法對不上）';
  END IF;
END $$;

NOTIFY pgrst, 'reload schema';
