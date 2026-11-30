-- 派工臂事件驅動化 整批臂切 live 第三批：達成期限已過沒追蹤、政見缺要素、地方統計缺漏、退選前有無登記、學經歷沒出處（2026-11-30）
--   deadline_due（達成期限已過沒追蹤）、policy_elements（當選者政見缺要素）、regional_stats_missing（地方統計缺漏）、
--   withdrawn_filing（退選前有無登記）、career_sources（學經歷沒出處）
--
-- 理由：維護者 11-30 裁示不雙軌、一批合併、跑一輪派工重算確認秒數沒變差再合下一批（第一批 20261130105000 已上線、第二批 20261130190000）。守門同前兩批，
--   用「同庫並排比對」（整表版與按鍵版對同一份資料逐列相同，事件逐步每步與整批重跑一致，見 supabase/functions/_shared/live-arms-batch3.test.ts）。
--
-- 五支的事件來源都能用「鍵＝task_id」表示，沒有需要整單位重算的事件，所以整批切，沒有移出的；deadline_due 與 policy_elements 隨日期翻面的部分
--   （期限日過了、投票日過了、公報上架日到了）由既有的日期翻轉排程補事件（見 ⑦），不新增排程。
--   deadline_due：鍵＝政見（task_id 末段是政見 id）。來源：政見要素（deadline 那一列：有寫、期限日期、原文、出處）、政見（標題、狀態、進度、屆別、人物、移除）、
--     人物（姓名、縣市、是否已併入別人）、追蹤紀錄（有沒有期限日之後的紀錄、最後一筆日期）、參選紀錄（落選或退選者不派）、選舉日期（競選承諾要投完票才問）。
--   policy_elements：鍵＝政見（task_id 末段是政見 id）。來源：政見、政見要素（哪些要素已拆）、人物、參選紀錄（只派當選者、取選舉別與縣市）、縣市名稱、
--     選舉（投票日、公報入口與上架日）、政見的主要出處（target.source_url）、等票的 policy_elements 交件（在途就先不派）、規則 policy_elements 的 params（派哪些要素、哪幾屆）。
--   regional_stats_missing：鍵＝行政區代碼（task_id 末段）。來源：行政區表（縣市與鄉鎮市區）、地方統計（有沒有夠新的年度）、等票的 regional_stat 交件（粒度是行政區加指標）、
--     規則 regional_stats_missing 的 params（各指標最舊年度）。
--   withdrawn_filing：鍵＝參選紀錄（task_id 末段是參選紀錄 id，task_id 本身是 auto:not_running_recheck:filing:<id>，與 not_running 的 auto:not_running_recheck:<id> 不同號）。
--     來源：參選紀錄（退選、登記後才退選旗標還是空的、來源說明、選舉別、縣市）、人物（姓名、縣市、併入）、縣市名稱、選舉（投票日，已投票換一套說明與線索）、
--     官方名冊來源表 verification_sources（登記名冊網址）、等票的 correction 交件（改 withdrawn_after_filing 的）、已核對的 no_change 交件（prior_check）。
--     候選狀態詞對退選者恆為 not_running，所以名單公告日不影響這一支。
--   career_sources：鍵＝人物（task_id 末段是人物 id）。來源：學經歷表、學經歷的出處（source_refs 的 politician_careers）、人物（姓名、政黨、縣市、併入）、
--     等票或重試中的 politician 型別交件（帶 education 或 experience 的才算）。
--
-- 七處落地：
--   ① 總表分支：不用改。五支在總表 tail 都已有 live 二段式（NOT EXISTS live_arms 的一次性條件讓臂函式整支不執行、改讀 dispatch_gaps 開著的列；deadline_due 在它自己的 CTE 做同樣的二選一），
--      所以不需要另加守門。
--   ② 臂名清單：不用改。五支的臂名本來就在 activity_arm_names()；窗口規則（activity_rules）一字不動，窗口仍在總表後段套用
--      （policy_elements 的規則 33 是投票日 +50 起）。
--   ③ 常駐缺口登記：dispatch_gap_arm_keys 登記五列，整表版就是它們自己的臂函式 contribution_auto_tasks_*()。缺口鍵＝task_id、單位鍵＝task_id
--      （dispatch_gap_scope_key 的預設分支，不用改）。
--   ④ 按鍵重算函式：dispatch_gap_recompute_deadline_due／_policy_elements／_regional_stats_missing／_withdrawn_filing／_career_sources(text[])，
--      本體與臂函式逐字相同，只多一行「-- [KEY]」鍵過濾（守門測試拿掉後逐字比對）。
--   ⑤ 觸發器：擴充既有觸發器函式 dispatch_gap_on_change_cb()（不另建）。既有 elections、politicians、politician_elections、policies 四支觸發器重建（欄位清單變寬），
--      新增掛在 policy_elements、tracking_logs、regional_stats、admin_divisions、politician_careers、學經歷的出處（source_refs 的 politician_careers，三支）、
--      verification_sources、contributions（三支：新增、改狀態、刪除，只認這五支用得到的交件型別）。名稱 trg_dispatch_gap_cb_*。
--   ⑥ 模式：遷移內每支先 dispatch_gap_reconcile_arm(臂, true, 'reconcile', '0 seconds') 把常駐表對齊即時輸出，再 dispatch_gap_set_mode(臂, 'live')，
--      並檢查開著的列數等於對帳當下的即時筆數。
--   ⑦ 日期翻轉：dispatch_gap_date_flip_roster()（既有 cron 台北 00:06 與 08:06）多補：投票日前後 policy_elements、deadline_due、withdrawn_filing 整臂事件
--      （當選者與競選承諾要投完票、已投票換說明）；選舉公報上架日前後 policy_elements 整臂；達成期限日前後把那幾條政見的 deadline_due 按鍵事件補進去。
--
-- 事件盲區（由每小時 :42 比對套用與每日 03:32 對帳兜底，最久 1 小時）：
--   · 等票交件的 payload 被改（政見、地區、人物）；只掛了新增、改狀態、刪除
--   · 政見主要出處網址本身被改（sources.url）；出處關聯的新增、改、刪有事件
--   · 中選會候選人名單（cec_candidates，整批灌入）更新後，退選前有無登記那一支已投票者的線索欄（cec_listed_as）；人物與參選紀錄本身的變動有事件
--   · 人物、參選紀錄被硬刪除時 DELETE 事件仍會觸發（這條有事件）
--
-- 每日呼叫量變化：0（沒有新排程、沒有新對外呼叫；事件走既有 drain 與每小時比對）。新增的觸發器只在要素、追蹤紀錄、地方統計、學經歷與相關交件那類少量寫入上入列。
--
-- 效能（正式庫唯讀量測，見 PR 說明）：五支探針單獨約 deadline_due 2 毫秒、policy_elements 205 毫秒、regional_stats_missing 76 毫秒、
--   withdrawn_filing 3 毫秒、career_sources 68 毫秒，合計約 0.35 秒；切 live 後這五段整支不跑。
--
-- 回滾（互不依賴，下一輪 seed 生效；常駐表留著、事件照維護，所以隨時可再切回 live）：
--   SELECT dispatch_gap_set_mode('deadline_due',            'shadow', '回滾');
--   SELECT dispatch_gap_set_mode('policy_elements',         'shadow', '回滾');
--   SELECT dispatch_gap_set_mode('regional_stats_missing',  'shadow', '回滾');
--   SELECT dispatch_gap_set_mode('withdrawn_filing',        'shadow', '回滾');
--   SELECT dispatch_gap_set_mode('career_sources',          'shadow', '回滾');
--   （要完全退回即時算、不再維護常駐表：把 'shadow' 換成 'off'，再拿掉新增的觸發器與函式：）
--   DROP TRIGGER IF EXISTS trg_dispatch_gap_cb_policy_elements ON policy_elements;
--   DROP TRIGGER IF EXISTS trg_dispatch_gap_cb_tracking_logs ON tracking_logs;
--   DROP TRIGGER IF EXISTS trg_dispatch_gap_cb_regional_stats ON regional_stats;
--   DROP TRIGGER IF EXISTS trg_dispatch_gap_cb_admin_divisions ON admin_divisions;
--   DROP TRIGGER IF EXISTS trg_dispatch_gap_cb_politician_careers ON politician_careers;
--   DROP TRIGGER IF EXISTS trg_dispatch_gap_cb_career_refs_ins ON source_refs;（同樣 _upd、_del）
--   DROP TRIGGER IF EXISTS trg_dispatch_gap_cb_verification_sources ON verification_sources;
--   DROP TRIGGER IF EXISTS trg_dispatch_gap_cb_contributions_b3_ins ON contributions;（同樣 _upd、_del）
--   elections、politicians、politician_elections、policies 四支觸發器重貼前一版（20261130105000，或第二批 20261130190000 若已合）的定義；
--   dispatch_gap_on_change_cb() 重貼前一版的版本；
--   DELETE FROM dispatch_gap_arm_keys WHERE arm IN ('deadline_due','policy_elements','regional_stats_missing','withdrawn_filing','career_sources');
--   DROP FUNCTION 五支按鍵版 dispatch_gap_recompute_*(text[])；
--   dispatch_gap_date_flip_roster() 重貼前一版的定義。
--
-- 風險：遷移內對帳每支約 0.01～0.3 秒；第一輪 seed 開頭 drain 會處理補的整臂事件並套用一次（一次性）。
--   CREATE TRIGGER 取表鎖（SHARE ROW EXCLUSIVE）到交易結束，所以觸發器放在最後、自我檢查先做完；contributions、tracking_logs 是寫入頻繁的表，
--   觸發器都帶 WHEN 條件或只認少數欄位（不相干的列連函式都不叫）；lock_timeout 10 秒，拿不到鎖整支失敗（重跑即可）。

SET LOCAL lock_timeout = '10s';
SET LOCAL statement_timeout = '300s';
SET LOCAL work_mem = '16MB';

-- ------------------------------------------------------------
-- 1. 五支臂的按鍵版（整表版就是臂函式本身，最新定義見各段註解所列的檔案）
-- ------------------------------------------------------------
-- deadline_due：本體同 contribution_auto_tasks_deadline_due()（20261006220000_candidacy_read_side.sql），只多一行 [KEY] 鍵過濾
CREATE OR REPLACE FUNCTION dispatch_gap_recompute_deadline_due(p_keys TEXT[])
RETURNS TABLE(task_id text, task_type text, target jsonb, what_we_need text, hint_sources text[], reward integer, region text)
LANGUAGE sql STABLE AS $$
  SELECT 'auto:deadline_due:' || pl.id, 'deadline_due',
         jsonb_build_object('policy_id', pl.id, 'policy_title', pl.title, 'status', pl.status::TEXT, 'progress', pl.progress,
                            'politician_id', p.id, 'name', p.name, 'region', p.region, 'election_id', pl.election_id,
                            'deadline_date', d.deadline_date, 'deadline_text', d.text, 'deadline_source_url', d.source_url,
                            'deadline_source_locator', d.source_locator,
                            'last_log_date', (SELECT max(tl.date) FROM tracking_logs tl WHERE tl.policy_id = pl.id)),
         '「' || pl.title || '」（' || p.name || '）原文寫的達成期限是「' || d.text || '」（換算 ' || d.deadline_date::TEXT || '），已經過了；'
           || '這條政見現在標的是「' || CASE pl.status::TEXT WHEN 'Campaign Pledge' THEN '競選承諾' WHEN 'Proposed' THEN '提出'
                                          WHEN 'In Progress' THEN '進行中' WHEN 'Stalled' THEN '滯後' ELSE pl.status::TEXT END
           || '」，期限之後沒有任何進度紀錄。請查期限到了做到沒有（施政報告、議會或立法院紀錄、預算書、新聞），'
           || '有結果就用 policy_progress 交：date 填事件日期，note 寫清楚跟期限比的結果（例：「原訂 2025 年底完工，2026-03 才通車」）；'
           || '查證後確定期限之後真的沒有任何消息，就用 no_change 回報你查了哪些來源。不要自己判定跳票——要有來源寫出結果。',
         ARRAY['縣市政府或中央機關的施政報告（*.gov.tw）', '議會、立法院的議事錄與質詢紀錄', '預算書與決算書', 'cna.com.tw'],
         1, p.region
    FROM policy_elements d
    JOIN policies pl ON pl.id = d.policy_id AND pl.removed_at IS NULL
    JOIN politicians p ON p.id = pl.politician_id AND p.merged_into IS NULL
    LEFT JOIN elections e ON e.id = pl.election_id
   WHERE d.element = 'deadline' AND d.stated AND d.deadline_date IS NOT NULL
     AND pl.id IN (SELECT substring(k from '[0-9a-fA-F-]{36}$')::UUID FROM unnest(p_keys) k WHERE k ~ '^auto:deadline_due:[0-9a-fA-F-]{36}$')  -- [KEY]
     AND d.deadline_date < CURRENT_DATE
     AND pl.status::TEXT NOT IN ('Achieved', 'Failed')
     AND NOT EXISTS (SELECT 1 FROM tracking_logs tl WHERE tl.policy_id = pl.id AND tl.date > d.deadline_date)
     -- 競選承諾要等那場選舉投完票才問得出「做到沒有」（同 progress_stale）
     AND (pl.status::TEXT <> 'Campaign Pledge' OR (e.election_date IS NOT NULL AND e.election_date < CURRENT_DATE))
     -- 落選／退選者的承諾不會有進度（同 progress_stale）
     AND NOT EXISTS (
       SELECT 1 FROM politician_elections pe
        WHERE pe.politician_id = pl.politician_id AND pe.election_id = pl.election_id
          AND pe.candidacy_status IN ('not_elected', 'withdrawn')
     )
$$;

-- policy_elements：本體同 contribution_auto_tasks_policy_elements()（20261115050000_policy_elements_after_election.sql），只多一行 [KEY] 鍵過濾
CREATE OR REPLACE FUNCTION dispatch_gap_recompute_policy_elements(p_keys TEXT[])
 RETURNS TABLE(task_id text, task_type text, target jsonb, what_we_need text, hint_sources text[], reward integer, region text)
 LANGUAGE sql
 STABLE
AS $function$
  -- 派哪些要素、哪幾屆：讀規則 activity_rules（activity＝policy_elements）的 params（OPS #61，維護者 2026-10-10 各站可設定）；
  -- elements＝要派的要素、election_ids＝要派的屆別（elections.id），沒設＝三個要素、每一屆都派。
  -- 職位用規則本身的 election_types 欄（總表過濾，關掉的收回原因記 window），不在這裡。
  WITH cfg AS MATERIALIZED (
    SELECT COALESCE((SELECT ARRAY(SELECT jsonb_array_elements_text(r.params->'elements'))
                       FROM activity_rules r
                      WHERE r.activity = 'policy_elements' AND r.priority IS NULL AND jsonb_typeof(r.params->'elements') = 'array'
                      ORDER BY r.id LIMIT 1),
                    ARRAY['target', 'deadline', 'funding']) AS elements,
           (SELECT ARRAY(SELECT (jsonb_array_elements_text(r.params->'election_ids'))::INTEGER)
              FROM activity_rules r
             WHERE r.activity = 'policy_elements' AND r.priority IS NULL AND jsonb_typeof(r.params->'election_ids') = 'array'
             ORDER BY r.id LIMIT 1) AS election_ids
  ),
  inflight AS (
    -- 已經有人交了、還在等票或自動重試中：先不派，免得兩個代理拆同一條；被退件就會回來
    SELECT DISTINCT c.payload->>'policy_id' AS policy_id
      FROM contributions c
     WHERE c.contribution_type = 'policy_elements' AND c.status IN ('pending', 'verified', 'apply_failed')
  ),
  cand AS MATERIALIZED (
    SELECT pl.id AS policy_id, pl.title, pl.status::TEXT AS status, pl.election_id, policy_primary_url(pl.id) AS source_url,
           p.id AS politician_id, p.name, p.party, COALESCE(r.region, p.region) AS region,
           x.election_type, e.election_date, e.bulletin_hint, e.bulletin_published_on,
           -- 屆別年份從投票日取，不從 id 推（#344：之後新增的選舉 id 不保證是年份）
           EXTRACT(YEAR FROM e.election_date)::INTEGER AS election_year,
           office_term_end(EXTRACT(YEAR FROM e.election_date)::INTEGER, x.election_type) AS term_end,
           ARRAY(SELECT k FROM unnest(ARRAY['target', 'deadline', 'funding']) WITH ORDINALITY AS u(k, n)
                  WHERE u.k = ANY ((SELECT cfg.elements FROM cfg)::TEXT[])
                    AND NOT EXISTS (SELECT 1 FROM policy_elements pe WHERE pe.policy_id = pl.id AND pe.element = u.k)
                  ORDER BY u.n) AS missing
      FROM policies pl
      JOIN politicians p ON p.id = pl.politician_id AND p.merged_into IS NULL
      JOIN elections e ON e.id = pl.election_id
      -- 這個人那一屆的參選紀錄（同一屆有兩筆時取當選的、在選的那一筆）
      JOIN LATERAL (
        SELECT q.election_type, q.candidacy_status, q.region_id
          FROM politician_elections q
         WHERE q.politician_id = pl.politician_id AND q.election_id = pl.election_id
         ORDER BY (q.candidacy_status = 'elected') DESC NULLS LAST,
                  (q.candidacy_status IS DISTINCT FROM 'withdrawn') DESC NULLS LAST, q.id
         LIMIT 1
      ) x ON true
      LEFT JOIN regions r ON r.id = x.region_id
     WHERE pl.removed_at IS NULL
       AND pl.id IN (SELECT substring(k from '[0-9a-fA-F-]{36}$')::UUID FROM unnest(p_keys) k WHERE k ~ '^auto:policy_elements_missing:[0-9a-fA-F-]{36}$')  -- [KEY]
       AND ((SELECT cfg.election_ids FROM cfg) IS NULL OR pl.election_id = ANY ((SELECT cfg.election_ids FROM cfg)::INTEGER[]))
       -- 只派當選者（維護者 2026-11-15）：投票之後、當選、而且還沒達成也沒跳票（期限要接得上追蹤）；選前在選的人不再派。何時開由規則 33 的窗口決定（投票日 +50）
       AND e.election_date < CURRENT_DATE AND x.candidacy_status = 'elected' AND pl.status::TEXT NOT IN ('Achieved', 'Failed')
  )
  SELECT 'auto:policy_elements_missing:' || c.policy_id, 'policy_elements_missing',
         jsonb_build_object('policy_id', c.policy_id, 'policy_title', c.title, 'status', c.status, 'source_url', c.source_url,
                            'politician_id', c.politician_id, 'name', c.name, 'party', c.party, 'region', c.region,
                            'election_id', c.election_id, 'election_type', c.election_type, 'term_end', c.term_end,
                            'missing', to_jsonb(c.missing)),
         '「' || c.title || '」（' || c.name || '，' || c.election_year || ' ' || COALESCE(c.election_type, '') || '）還沒拆成政見三要素，還缺：'
           || array_to_string(ARRAY(SELECT CASE k WHEN 'target' THEN '數值目標' WHEN 'deadline' THEN '達成期限' ELSE '財源' END
                                      FROM unnest(c.missing) WITH ORDINALITY AS u(k, n) ORDER BY u.n), '、') || '。'
           || '請打開這條政見的**原文**（選舉公報、政見發表會、候選人官網或競選文宣的政見頁；政見上的 source_url 若只是轉述的新聞，先找到原文），'
           || '只看上面列的要素（這一站目前只派這幾個；沒列的不用查、不用交），逐一看原文有沒有寫——數值目標＝做到多少、做到什麼程度；達成期限＝什麼時候之前；財源＝錢從哪裡來。'
           || '有寫的照原文寫進 text（120 字內，不補數字、不換算、不評價）；查過原文沒寫的 stated 填 false——那也是答案，畫面會顯示「未說明」。'
           || '每個要素都要附原句位置（source_locator），沒寫的也要寫你查的是原文哪一段。'
           || '期限換得成日期就填 deadline_date：會計年度是曆年，「2028 年前」填 2028-12-31，「任內」填這一任的卸任日 ' || COALESCE(c.term_end::TEXT, '（target.term_end）') || '。'
           || '用 policy_elements 型別交一筆；找不到原文就用 no_change 回報你查了哪裡，不要拿我們的政見摘要當原文。',
         ARRAY_REMOVE(ARRAY[
           CASE WHEN c.source_url IS NOT NULL THEN c.source_url || ' ← 這條政見現在掛的出處（先看它是不是原文）' END,
           -- 公報入口讀 elections.bulletin_hint（公報上架日 bulletin_published_on 之後才給；沒填或還沒上架就給下面那句）
           CASE WHEN c.bulletin_hint IS NOT NULL AND (c.bulletin_published_on IS NULL OR c.bulletin_published_on <= CURRENT_DATE)
                THEN c.bulletin_hint
                ELSE '中選會選舉公報（投票前約兩週才出版；出版前看候選人官網、競選臉書的政見頁）'
           END,
           '政見發表會影片（各縣市選委會的 YouTube 頻道）',
           'whoareyou.readr.tw READr 政見總覽（個人頁有歷次政見）'
         ], NULL),
         1, c.region
    FROM cand c
   WHERE cardinality(c.missing) > 0
     AND NOT EXISTS (SELECT 1 FROM inflight i WHERE i.policy_id = c.policy_id::TEXT)
$function$
;

-- regional_stats_missing：本體同 contribution_auto_tasks_regional_stats_missing()（20261009240100_regional_stats_arm.sql），只多一行 [KEY] 鍵過濾
CREATE OR REPLACE FUNCTION dispatch_gap_recompute_regional_stats_missing(p_keys TEXT[])
RETURNS TABLE (task_id TEXT, task_type TEXT, target JSONB, what_we_need TEXT, hint_sources TEXT[], reward INTEGER, region TEXT)
LANGUAGE sql STABLE AS $$
  WITH p AS (
    SELECT COALESCE(
      (SELECT r.params -> 'min_year' FROM activity_rules r WHERE r.activity = 'regional_stats_missing' ORDER BY r.id LIMIT 1),
      '{"population":2024,"area_km2":2020,"budget_expenditure":2023,"aging_rate":2024}'::JSONB
    ) AS min_year
  ),
  want AS (
    SELECT k.key AS stat_key, k.value::INTEGER AS min_year FROM p, jsonb_each_text(p.min_year) AS k(key, value)
  ),
  -- 已經有人交了這個地區這個指標的 regional_stat、還在等票的先不派這一項（粒度是 admin_code＋stat_key：
  -- 一個指標在等票，不該連帶擋住同一地區另外三個指標的派工）
  queued AS (
    SELECT DISTINCT c.payload ->> 'admin_code' AS admin_code, c.payload ->> 'stat_key' AS stat_key
      FROM contributions c WHERE c.contribution_type = 'regional_stat' AND c.status IN ('pending', 'verified')
  ),
  cand AS (
    SELECT a.code AS admin_code, a.level, a.county, a.town,
           (SELECT jsonb_agg(jsonb_build_object('stat_key', w.stat_key, 'min_year', w.min_year, 'unit', regional_stat_unit(w.stat_key)) ORDER BY w.stat_key)
              FROM want w
             WHERE NOT EXISTS (SELECT 1 FROM regional_stats s WHERE s.admin_code = a.code AND s.stat_key = w.stat_key AND s.year >= w.min_year)
               AND NOT EXISTS (SELECT 1 FROM queued q WHERE q.admin_code = a.code AND q.stat_key = w.stat_key)) AS missing
      FROM admin_divisions a
     WHERE a.level IN ('county', 'town')
       AND a.code IN (SELECT substring(k from '[0-9]{5,11}$') FROM unnest(p_keys) k WHERE k ~ '^auto:regional_stat_missing:[0-9]{5,11}$')  -- [KEY]
  ),
  gaps AS (
    SELECT c.* FROM cand c WHERE c.missing IS NOT NULL
  )
  SELECT 'auto:regional_stat_missing:' || g.admin_code, 'regional_stat_missing',
         jsonb_build_object('admin_code', g.admin_code, 'level', g.level, 'region', replace(g.county, '臺', '台'),
                            'sub_region', CASE WHEN g.level = 'town' THEN replace(g.town, '臺', '台') END, 'missing', g.missing),
         replace(g.county, '臺', '台') || COALESCE(CASE WHEN g.level = 'town' THEN replace(g.town, '臺', '台') END, '') || ' 缺以下地方統計：'
           || (SELECT string_agg(regional_stat_label(m ->> 'stat_key') || '＝' || (m ->> 'min_year') || ' 年以後的最新值（stat_key=' || (m ->> 'stat_key') || '、單位：' || (m ->> 'unit') || '）', '、' ORDER BY m ->> 'stat_key')
                 FROM jsonb_array_elements(g.missing) m)
           || '。請查內政部戶政司人口統計、內政部國土測繪中心、該縣市主計處總預算書等官方資料，一個數值交一筆 regional_stat'
           || '（payload：admin_code 填「' || g.admin_code || '」、stat_key、year（統計年度，歲出填會計年度）、value、unit、as_of 選填）。'
           || '查不到確切數字就不要推估，用 no_change 說明查了哪些網址。',
         ARRAY['內政部戶政司人口統計（https://www.ris.gov.tw/）', '內政部國土測繪中心 全國土地面積統計', '該縣市政府主計處總預算書', '內政部 65 歲以上人口統計'],
         1, replace(g.county, '臺', '台')
    FROM gaps g
$$;

-- withdrawn_filing：本體同 contribution_auto_tasks_withdrawn_filing()（20261006220000_candidacy_read_side.sql），只多一行 [KEY] 鍵過濾
CREATE OR REPLACE FUNCTION dispatch_gap_recompute_withdrawn_filing(p_keys TEXT[])
RETURNS TABLE(task_id text, task_type text, target jsonb, what_we_need text, hint_sources text[], reward integer, region text)
LANGUAGE sql STABLE AS $$
  WITH w AS (
    -- candidate_status＝交件協議的詞，由 candidacy_status 換算，不是舊欄位（這一支只看退選的，一律 not_running）
    SELECT pe.id AS pe_id, pe.election_id, pe.election_type, candidacy_protocol_status(pe.candidacy_status, candidacy_list_published(pe.election_id, pe.election_type, CURRENT_DATE)) AS candidate_status, pe.source_note,
           p.id AS politician_id, p.name, replace(COALESCE(r.region, p.region), '臺', '台') AS county,
           e.election_date, e.election_date < CURRENT_DATE AS voted
      FROM politician_elections pe
      JOIN politicians p ON p.id = pe.politician_id AND p.merged_into IS NULL
      JOIN elections e ON e.id = pe.election_id
      LEFT JOIN regions r ON r.id = pe.region_id
     WHERE pe.candidacy_status = 'withdrawn' AND pe.withdrawn_after_filing IS NULL
       AND pe.id IN (SELECT substring(k from '[0-9]{1,9}$')::INTEGER FROM unnest(p_keys) k WHERE k ~ '^auto:not_running_recheck:filing:[0-9]{1,9}$')  -- [KEY]
  ),
  -- 已經有人交了這一欄的更正、還在等票的先不派（同一列交一次就夠；退件了就會再派）
  queued AS (
    SELECT DISTINCT c.payload->>'target_id' AS target_id
      FROM contributions c
     WHERE c.contribution_type = 'correction' AND c.status IN ('pending', 'verified')
       AND c.payload->>'target_table' = 'politician_elections'
       AND (c.payload->>'field' = 'withdrawn_after_filing' OR c.payload->'changes' @> '[{"field":"withdrawn_after_filing"}]'::jsonb)
  ),
  x AS (
    SELECT w.*,
           COALESCE(
             (SELECT array_agg(v.list_url ORDER BY v.sort, v.id) FROM verification_sources v
               WHERE v.kind = 'cec' AND v.status = 'ok' AND v.list_url IS NOT NULL AND 'roster' = ANY (v.provides)
                 AND w.election_type = ANY (v.election_types) AND w.county = ANY (v.regions)),
             (SELECT array_agg(v.list_url ORDER BY v.sort, v.id) FROM verification_sources v
               WHERE v.kind = 'cec' AND v.status = 'ok' AND v.list_url IS NOT NULL AND 'roster' = ANY (v.provides)
                 AND w.election_type = ANY (v.election_types))
           ) AS rosters,
           (SELECT jsonb_build_object('checked_at', c.applied_at, 'checked_urls', c.payload->'checked_urls')
              FROM contributions c
             WHERE c.task_id = 'auto:not_running_recheck:' || w.pe_id AND c.contribution_type = 'no_change'
               AND c.status = 'applied' AND c.payload->>'outcome' = 'confirmed'
             ORDER BY c.applied_at DESC NULLS LAST LIMIT 1) AS prior_check
      FROM w
     WHERE NOT EXISTS (SELECT 1 FROM queued q WHERE q.target_id = w.pe_id::TEXT)
  )
  SELECT 'auto:not_running_recheck:filing:' || x.pe_id,
         'not_running_recheck',
         jsonb_build_object('kind', 'withdrawn_filing', 'politician_election_id', x.pe_id,
                            'politician_id', x.politician_id, 'name', x.name, 'region', x.county,
                            'election_id', x.election_id, 'election_type', x.election_type, 'election_date', x.election_date,
                            'candidate_status', x.candidate_status, 'source_note', x.source_note,
                            'rosters', to_jsonb(x.rosters),
                            'cec_listed_as', cec.listed_as,
                            'prior_not_on_roster', x.prior_check),
         x.name || '（' || COALESCE(x.county, '縣市未知') || ' ' || x.election_id || ' ' || x.election_type || '）標成「不參選」，'
           || '但看不出他退選之前有沒有登記過，網站只能寫「不參選」——「登記後退選」跟「從沒登記、只是表態不選」對當事人是兩件很不一樣的事。'
           || '請查證後用 correction 補上：target_table 填 politician_elections、target_id 填 ' || x.pe_id
           || '，changes 改 withdrawn_after_filing，reason 要寫出他的姓名「' || x.name || '」與你核對的名冊。'
           || '**不在登記名冊上（從沒登記過）** → 改成 false，網站會寫「表態不參選」；'
           || '**在登記名冊上、後來宣布退選** → 改成 true，網站會寫「登記後退選」，再附一篇退選的報導；'
           || '**在登記名冊上、而且還在選** → 這一列標錯了，不要改這一欄，改用 correction 把 candidate_status 改成 registered（附名冊）。'
           || CASE WHEN x.voted
                   THEN '這一屆已經投票：' || CASE WHEN cec.listed_as IS NOT NULL
                                                 THEN '中選會選舉資料庫的名單上有同名的「' || cec.listed_as || '」——先確認是同一個人；在選票上就是登記過。'
                                                 ELSE '中選會選舉資料庫的名單上沒有同屆、同選舉別、同縣市、同名的人（打開 db.cec.gov.tw 再確認一次）。' END
                   WHEN x.rosters IS NOT NULL
                   THEN '中選會這一屆的候選人登記彙總表（逐列寫著選舉區、登記日期、姓名、推薦之政黨）：' || array_to_string(x.rosters, '、') || '。'
                   ELSE '登記名冊在中選會 web.cec.gov.tw/central/article/64709（各級選舉的候選人登記彙總表 PDF）。' END
           || CASE WHEN x.prior_check IS NOT NULL
                   THEN '之前不參選重查的代理（' || to_char((x.prior_check->>'checked_at')::timestamptz AT TIME ZONE 'Asia/Taipei', 'YYYY-MM-DD')
                        || '）回報過他「確實不在登記名單上」（target.prior_not_on_roster），可以先打開那份名單核對。'
                   ELSE '' END
           || '找不到名冊就用 no_change（outcome 填 unreachable 或 not_found）回報你查了哪些網址，不要猜。',
         CASE WHEN x.voted
              THEN ARRAY['https://db.cec.gov.tw/query/api/v1/elections/candidates/query?cand_name=' || x.name || ' ← 中選會歷屆參選（在選票上＝登記過）',
                         'POST /functions/v1/fetch-cec-data {"queryName":"' || x.name || '","electionId":' || x.election_id || '}']
              ELSE COALESCE(x.rosters, ARRAY[]::TEXT[])
                   || ARRAY['https://web.cec.gov.tw/central/article/64709 ← 中選會各級選舉候選人登記彙總表',
                            COALESCE(x.county, '') || '選舉委員會官網的登記公告', 'cna.com.tw', 'udn.com'] END,
         2, x.county
    FROM x
    -- 已投票的屆別：中選會名單上同屆、同選舉別、同縣市、同名只有一位時當線索（同名多位不給，免得指錯人）
    LEFT JOIN LATERAL (
      SELECT CASE WHEN count(*) = 1 THEN min(c.region || COALESCE(' ' || c.sub_region, '') || COALESCE(' ' || c.village, '')) END AS listed_as
        FROM cec_candidates c
       WHERE x.voted AND c.election_id = x.election_id AND c.election_type = x.election_type
         AND replace(c.region, '臺', '台') = x.county AND c.name_norm = cec_name_key(x.name)
    ) cec ON true
$$;

-- career_sources：本體同 contribution_auto_tasks_career_sources()（20261006073460_politician_careers.sql），只多一行 [KEY] 鍵過濾
CREATE OR REPLACE FUNCTION dispatch_gap_recompute_career_sources(p_keys TEXT[])
RETURNS TABLE (task_id TEXT, task_type TEXT, target JSONB, what_we_need TEXT, hint_sources TEXT[], reward INTEGER, region TEXT)
LANGUAGE sql STABLE AS $$
  WITH unsourced AS (
    SELECT c.politician_id, c.kind, c.text, c.sort_order
      FROM politician_careers c
     WHERE NOT EXISTS (SELECT 1 FROM source_refs r WHERE r.target_table = 'politician_careers' AND r.target_id = c.id::TEXT)
       AND c.politician_id IN (SELECT substring(k from '[0-9a-fA-F-]{36}$')::UUID FROM unnest(p_keys) k WHERE k ~ '^auto:profile_detail_gap:sources:[0-9a-fA-F-]{36}$')  -- [KEY]
  ),
  per AS (
    SELECT u.politician_id,
           coalesce(array_agg(u.text ORDER BY u.sort_order) FILTER (WHERE u.kind = 'education'), '{}'::TEXT[]) AS edu,
           coalesce(array_agg(u.text ORDER BY u.sort_order) FILTER (WHERE u.kind = 'career'), '{}'::TEXT[]) AS exp
      FROM unsourced u
     GROUP BY u.politician_id
  ),
  inflight AS (
    -- 已經有人交了學經歷、還在等票或自動重試中：先不派（被退件就會回來）
    SELECT DISTINCT coalesce(c.payload ->> 'politician_id', c.applied_politician_id::TEXT) AS pid
      FROM contributions c
     WHERE c.contribution_type = 'politician' AND c.status IN ('pending', 'verified', 'apply_failed')
       AND (c.payload ? 'education' OR c.payload ? 'experience')
  )
  SELECT 'auto:profile_detail_gap:sources:' || p.id, 'profile_detail_gap',
         jsonb_build_object('kind', 'career_sources', 'politician_id', p.id, 'name', p.name, 'party', p.party, 'region', p.region,
                            'unsourced_education', to_jsonb(x.edu), 'unsourced_experience', to_jsonb(x.exp)),
         '「' || p.name || '」的學經歷有 ' || (cardinality(x.edu) + cardinality(x.exp)) || ' 項還沒有出處（網站上標「待補出處」）：'
           || CASE WHEN cardinality(x.edu) > 0 THEN '學歷「' || array_to_string(x.edu, '」「') || '」' ELSE '' END
           || CASE WHEN cardinality(x.edu) > 0 AND cardinality(x.exp) > 0 THEN '；' ELSE '' END
           || CASE WHEN cardinality(x.exp) > 0 THEN '經歷「' || array_to_string(x.exp, '」「') || '」' ELSE '' END
           || '。請找看得到這幾項的頁面（議會、機關的個人介紹頁最常有，其次本人官網、維基百科、新聞報導），'
           || '用 politician 型別交一筆：politician_id 填 ' || p.id || '、education／experience 照上面的原文抄你查得到的那幾項（一條一項，字要一樣），'
           || 'source_urls 放那些頁面。伺服器只會把出處掛到文字相同的項目上；查到的寫法不一樣、或查到這裡沒有的項目，照抄這裡的原文並在 note 說明，不要改字。'
           || '**臉書、IG、Threads 讀不到，不算出處**。查不到就用 no_change 回報你查了哪裡。',
         ARRAY['議會官網的議員個人頁（學歷、經歷欄）', '縣市政府、機關的首長簡介頁（*.gov.tw）', '本人官網', 'zh.wikipedia.org'],
         1, p.region
    FROM per x
    JOIN politicians p ON p.id = x.politician_id AND p.merged_into IS NULL
   WHERE NOT EXISTS (SELECT 1 FROM inflight i WHERE i.pid = p.id::TEXT)
$$;

-- ------------------------------------------------------------
-- 2. 登記五支臂（整表版＝臂函式本身、按鍵版與鍵規則）；單位鍵＝task_id，dispatch_gap_scope_key 預設分支就是它
-- ------------------------------------------------------------
INSERT INTO dispatch_gap_arm_keys (arm, full_fn, recompute_fn, key_expr_desc, key_example) VALUES
  ('deadline_due', 'contribution_auto_tasks_deadline_due()', 'dispatch_gap_recompute_deadline_due(text[])',
   '原文寫的達成期限日已過、政見未達成也未跳票、期限之後沒有追蹤紀錄：gap_key＝task_id（auto:deadline_due:<政見 id>）；scope_key＝task_id。事件來源：policy_elements（deadline 那一列）、policies（標題、狀態、進度、屆別、人物、移除）、politicians（name、region、merged_into）、tracking_logs、politician_elections（落選或退選）、elections（投票日）。日期翻轉：期限日前後由 dispatch_gap_date_flip_roster 補按鍵事件',
   'auto:deadline_due:6f1c… → auto:deadline_due:6f1c…'),
  ('policy_elements', 'contribution_auto_tasks_policy_elements()', 'dispatch_gap_recompute_policy_elements(text[])',
   '當選者的政見還沒拆成三要素（規則 33 決定派哪些要素與哪幾屆，窗口投票日 +50 起）：gap_key＝task_id（auto:policy_elements_missing:<政見 id>）；scope_key＝task_id。事件來源：policies、policy_elements、politicians、politician_elections（當選、選舉別、縣市）、regions.region、elections（投票日、公報入口與上架日）、source_refs（政見主要出處）、contributions（policy_elements 型別在途）、activity_rules（policy_elements 的 params）。日期翻轉：投票日前後與公報上架日前後補整臂',
   'auto:policy_elements_missing:6f1c… → auto:policy_elements_missing:6f1c…'),
  ('regional_stats_missing', 'contribution_auto_tasks_regional_stats_missing()', 'dispatch_gap_recompute_regional_stats_missing(text[])',
   '縣市與鄉鎮市區缺最新年度地方統計：gap_key＝task_id（auto:regional_stat_missing:<行政區代碼>）；scope_key＝task_id。事件來源：admin_divisions、regional_stats、contributions（regional_stat 型別在途，粒度是行政區加指標）、activity_rules（regional_stats_missing 的 min_year）',
   'auto:regional_stat_missing:63000 → auto:regional_stat_missing:63000'),
  ('withdrawn_filing', 'contribution_auto_tasks_withdrawn_filing()', 'dispatch_gap_recompute_withdrawn_filing(text[])',
   '退選、看不出退選前有沒有登記過（withdrawn_after_filing 空的）的參選紀錄：gap_key＝task_id（auto:not_running_recheck:filing:<參選紀錄 id>）；scope_key＝task_id。事件來源：politician_elections（退選、旗標、來源說明、選舉別、縣市）、politicians（name、region、merged_into）、regions.region、elections（投票日）、verification_sources（登記名冊網址）、contributions（改 withdrawn_after_filing 的 correction 在途、已核對的 no_change）。日期翻轉：投票日前後補整臂',
   'auto:not_running_recheck:filing:123 → auto:not_running_recheck:filing:123'),
  ('career_sources', 'contribution_auto_tasks_career_sources()', 'dispatch_gap_recompute_career_sources(text[])',
   '學經歷有項目還沒有出處：gap_key＝task_id（auto:profile_detail_gap:sources:<人物 id>）；scope_key＝task_id。事件來源：politician_careers、source_refs（target_table＝politician_careers）、politicians（name、party、region、merged_into）、contributions（politician 型別且帶 education 或 experience，在途或重試中）',
   'auto:profile_detail_gap:sources:6f1c… → auto:profile_detail_gap:sources:6f1c…')
ON CONFLICT (arm) DO UPDATE SET full_fn = EXCLUDED.full_fn, recompute_fn = EXCLUDED.recompute_fn,
  key_expr_desc = EXCLUDED.key_expr_desc, key_example = EXCLUDED.key_example;

REVOKE ALL ON FUNCTION dispatch_gap_recompute_deadline_due(TEXT[]) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION dispatch_gap_recompute_policy_elements(TEXT[]) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION dispatch_gap_recompute_regional_stats_missing(TEXT[]) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION dispatch_gap_recompute_withdrawn_filing(TEXT[]) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION dispatch_gap_recompute_career_sources(TEXT[]) FROM PUBLIC, anon, authenticated;
COMMENT ON FUNCTION dispatch_gap_recompute_deadline_due(TEXT[]) IS '20261130215500：deadline_due 的按鍵版（鍵＝task_id），本體同 contribution_auto_tasks_deadline_due()、只多一行 [KEY] 鍵過濾。';
COMMENT ON FUNCTION dispatch_gap_recompute_policy_elements(TEXT[]) IS '20261130215500：policy_elements 的按鍵版（鍵＝task_id），本體同 contribution_auto_tasks_policy_elements()、只多一行 [KEY] 鍵過濾。';
COMMENT ON FUNCTION dispatch_gap_recompute_regional_stats_missing(TEXT[]) IS '20261130215500：regional_stats_missing 的按鍵版（鍵＝task_id），本體同 contribution_auto_tasks_regional_stats_missing()、只多一行 [KEY] 鍵過濾。';
COMMENT ON FUNCTION dispatch_gap_recompute_withdrawn_filing(TEXT[]) IS '20261130215500：withdrawn_filing 的按鍵版（鍵＝task_id），本體同 contribution_auto_tasks_withdrawn_filing()、只多一行 [KEY] 鍵過濾。';
COMMENT ON FUNCTION dispatch_gap_recompute_career_sources(TEXT[]) IS '20261130215500：career_sources 的按鍵版（鍵＝task_id），本體同 contribution_auto_tasks_career_sources()、只多一行 [KEY] 鍵過濾。';

-- ------------------------------------------------------------
-- 3. 觸發器函式 dispatch_gap_on_change_cb()：以 20261130190000 版為底（第一批加第二批），擴充五支新臂的來源（不另建函式）
--    入列單位（單位鍵＝task_id）：
--    · policies：原有三支；另外該政見的 policy_elements（標題、狀態、屆別、移除、人物）與 deadline_due（再加進度）
--    · politician_elections：核心欄位變了時，該人該屆每條未移除政見的 policy_elements、deadline_due（當選、落選、退選、選舉別、縣市都會換面）；
--      退選者（新或舊任一邊）入 withdrawn_filing（該筆；核心欄位、來源說明、核對旗標、登記後退選旗標任一變了）
--    · politicians：姓名、政黨、縣市、併入變了：他每條未移除政見的 policy_elements、deadline_due、他的 career_sources、他每筆退選的 withdrawn_filing
--    · policy_elements（政見要素）：該政見的 policy_elements；牽涉 deadline 那一列時再入 deadline_due
--    · tracking_logs：該政見的 deadline_due（有沒有期限日之後的紀錄、最後一筆日期）
--    · regional_stats、admin_divisions：該行政區的 regional_stats_missing
--    · politician_careers、學經歷的出處（source_refs 的 politician_careers，新舊 target_id 都入）：該人的 career_sources
--    · source_refs（政見主要出處，原有）：加該政見的 policy_elements（target.source_url）
--    · elections：加 policy_elements（投票日、公報）、deadline_due（競選承諾要投完票）、withdrawn_filing（已投票換說明）整臂
--    · regions（region 欄改名）：加 policy_elements、withdrawn_filing 整臂（縣市名取自 regions）
--    · activity_rules：policy_elements、regional_stats_missing 各自的規則（params）整臂
--    · verification_sources（官方名冊來源）：withdrawn_filing 整臂（登記名冊網址）
--    · contributions（觸發器 WHEN 已限定型別）：policy_elements 型別→該政見；regional_stat→該行政區；politician（帶學經歷）→該人；
--      correction（對參選紀錄）與已核對的 no_change（task_id 是退選未核對那一號）→該筆參選紀錄的 withdrawn_filing
--    不掛：sources.url、cec_candidates、等票交件的 payload 被改（見檔頭事件盲區）。
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION dispatch_gap_on_change_cb() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
DECLARE
  v_new   JSONB := CASE WHEN TG_OP = 'DELETE' THEN NULL ELSE to_jsonb(NEW) END;
  v_old   JSONB := CASE WHEN TG_OP = 'INSERT' THEN NULL ELSE to_jsonb(OLD) END;
  v_row   JSONB;
  v_kind  TEXT := lower(TG_OP);
  v_pm    BOOLEAN := true;
  v_pv    BOOLEAN := true;
  v_pe    BOOLEAN := true;
  v_mp    BOOLEAN := true;
  v_pl    BOOLEAN := true;
  v_dl    BOOLEAN := true;
  v_core  BOOLEAN := true;
  v_src   BOOLEAN := false;
  v_nr    BOOLEAN := false;
  v_cols  TEXT[];
  v_cur   INTEGER;
  v_t     TEXT;
  v_name  BOOLEAN;
  v_ct    TEXT;
BEGIN
  IF NOT dispatch_gap_events_enabled() THEN
    RETURN NULL;
  END IF;
  v_row := COALESCE(v_new, v_old);

  IF TG_TABLE_NAME = 'policies' THEN
    IF TG_OP = 'UPDATE' THEN
      v_cols := ARRAY['politician_id', 'removed_at', 'election_id', 'status', 'origin'];
      SELECT EXISTS (SELECT 1 FROM unnest(v_cols) c WHERE v_old -> c IS DISTINCT FROM v_new -> c) INTO v_pm;
      v_cols := ARRAY['title', 'removed_at', 'politician_id'];
      SELECT EXISTS (SELECT 1 FROM unnest(v_cols) c WHERE v_old -> c IS DISTINCT FROM v_new -> c) INTO v_pv;
      v_cols := ARRAY['title', 'status', 'proposed_date', 'election_id', 'removed_at', 'politician_id'];
      SELECT EXISTS (SELECT 1 FROM unnest(v_cols) c WHERE v_old -> c IS DISTINCT FROM v_new -> c) INTO v_pe;
      v_cols := ARRAY['politician_id', 'removed_at', 'election_id', 'status', 'origin', 'category'];
      SELECT EXISTS (SELECT 1 FROM unnest(v_cols) c WHERE v_old -> c IS DISTINCT FROM v_new -> c) INTO v_mp;
      v_cols := ARRAY['title', 'status', 'election_id', 'removed_at', 'politician_id'];
      SELECT EXISTS (SELECT 1 FROM unnest(v_cols) c WHERE v_old -> c IS DISTINCT FROM v_new -> c) INTO v_pl;
      v_cols := ARRAY['title', 'status', 'progress', 'election_id', 'removed_at', 'politician_id'];
      SELECT EXISTS (SELECT 1 FROM unnest(v_cols) c WHERE v_old -> c IS DISTINCT FROM v_new -> c) INTO v_dl;
      IF NOT (v_pm OR v_pv OR v_pe OR v_mp OR v_pl OR v_dl) THEN
        RETURN NULL;
      END IF;
    END IF;
    IF v_pm THEN
      FOR v_t IN SELECT DISTINCT x FROM unnest(ARRAY[v_new ->> 'politician_id', v_old ->> 'politician_id']) x WHERE x IS NOT NULL LOOP
        PERFORM dispatch_gap_enqueue('raw:policy_missing', 'auto:policy_missing:' || v_t, v_kind);
      END LOOP;
    END IF;
    IF v_mp THEN
      FOR v_t IN SELECT DISTINCT x FROM unnest(ARRAY[v_new ->> 'politician_id', v_old ->> 'politician_id']) x WHERE x IS NOT NULL LOOP
        PERFORM dispatch_gap_enqueue('mayor_policies', 'auto:policy_missing:' || v_t, v_kind);
      END LOOP;
    END IF;
    IF v_pv THEN
      PERFORM dispatch_gap_enqueue('raw:policy_validity', 'auto:policy_validity:' || (v_row ->> 'id'), v_kind);
    END IF;
    IF v_pe THEN
      PERFORM dispatch_gap_enqueue('raw:policy_election_missing', 'auto:policy_election_missing:' || (v_row ->> 'id'), v_kind);
    END IF;
    IF v_pl THEN
      PERFORM dispatch_gap_enqueue('policy_elements', 'auto:policy_elements_missing:' || (v_row ->> 'id'), v_kind);
    END IF;
    IF v_dl THEN
      PERFORM dispatch_gap_enqueue('deadline_due', 'auto:deadline_due:' || (v_row ->> 'id'), v_kind);
    END IF;

  ELSIF TG_TABLE_NAME = 'politician_elections' THEN
    IF TG_OP = 'UPDATE' THEN
      v_cols := ARRAY['candidacy_status', 'election_id', 'politician_id', 'region_id', 'election_type'];
      SELECT EXISTS (SELECT 1 FROM unnest(v_cols) c WHERE v_old -> c IS DISTINCT FROM v_new -> c) INTO v_core;
      v_src := v_old -> 'source_note' IS DISTINCT FROM v_new -> 'source_note';
      v_nr := (v_old -> 'verified' IS DISTINCT FROM v_new -> 'verified') OR (v_old -> 'withdrawn_after_filing' IS DISTINCT FROM v_new -> 'withdrawn_after_filing');
      IF NOT (v_core OR v_src OR v_nr) THEN
        RETURN NULL;
      END IF;
    END IF;
    v_cur := campaign_election_id();
    IF (v_new ->> 'election_id')::INTEGER IS NOT DISTINCT FROM v_cur OR (v_old ->> 'election_id')::INTEGER IS NOT DISTINCT FROM v_cur THEN
      FOR v_t IN SELECT DISTINCT x FROM unnest(ARRAY[v_new ->> 'politician_id', v_old ->> 'politician_id']) x WHERE x IS NOT NULL LOOP
        IF v_core THEN
          PERFORM dispatch_gap_enqueue('raw:profile_gap', 'auto:profile_gap:' || v_t, v_kind);
          PERFORM dispatch_gap_enqueue('raw:policy_missing', 'auto:policy_missing:' || v_t, v_kind);
          PERFORM dispatch_gap_enqueue('mayor_policies', 'auto:policy_missing:' || v_t, v_kind);
        END IF;
        IF v_core OR v_src THEN
          PERFORM dispatch_gap_enqueue('raw:candidacy_source_missing', 'auto:candidacy_source_missing:' || v_t, v_kind);
        END IF;
      END LOOP;
    END IF;
    -- 空白或可能參選（新或舊任一邊）：candidate_status_stale 這一筆
    IF v_core AND ((v_new IS NOT NULL AND ((v_new ->> 'candidacy_status') IS NULL OR (v_new ->> 'candidacy_status') = 'considering'))
                   OR (v_old IS NOT NULL AND ((v_old ->> 'candidacy_status') IS NULL OR (v_old ->> 'candidacy_status') = 'considering'))) THEN
      PERFORM dispatch_gap_enqueue('raw:candidate_status_stale', 'auto:candidate_status_stale:' || (v_row ->> 'id'), v_kind);
    END IF;
    -- 退選（新或舊任一邊）：not_running 這一筆
    IF (v_core OR v_src OR v_nr) AND ((v_new ->> 'candidacy_status') = 'withdrawn' OR (v_old ->> 'candidacy_status') = 'withdrawn') THEN
      PERFORM dispatch_gap_enqueue('not_running', 'auto:not_running_recheck:' || (v_row ->> 'id'), v_kind);
    END IF;
    -- 這人這一屆的每條未移除政見：當選、落選、退選、選舉別、縣市換了，政見要素與期限的列都會換面（新舊兩組人與屆都看）
    IF v_core THEN
      FOR v_t IN SELECT DISTINCT pl.id::TEXT FROM policies pl
                  WHERE pl.removed_at IS NULL
                    AND ((pl.politician_id::TEXT = v_new ->> 'politician_id' AND pl.election_id::TEXT = v_new ->> 'election_id')
                         OR (pl.politician_id::TEXT = v_old ->> 'politician_id' AND pl.election_id::TEXT = v_old ->> 'election_id')) LOOP
        PERFORM dispatch_gap_enqueue('policy_elements', 'auto:policy_elements_missing:' || v_t, v_kind);
        PERFORM dispatch_gap_enqueue('deadline_due', 'auto:deadline_due:' || v_t, v_kind);
      END LOOP;
    END IF;
    -- 退選（新或舊任一邊）：withdrawn_filing 這一筆
    IF (v_core OR v_src OR v_nr) AND ((v_new ->> 'candidacy_status') = 'withdrawn' OR (v_old ->> 'candidacy_status') = 'withdrawn') THEN
      PERFORM dispatch_gap_enqueue('withdrawn_filing', 'auto:not_running_recheck:filing:' || (v_row ->> 'id'), v_kind);
    END IF;

  ELSIF TG_TABLE_NAME = 'politicians' THEN
    -- 觸發器的 WHEN 已限定八個欄位真的變了；這裡只決定入哪些
    v_cur := campaign_election_id();
    IF EXISTS (SELECT 1 FROM politician_elections pe WHERE pe.politician_id = (v_row ->> 'id')::UUID AND pe.election_id = v_cur) THEN
      PERFORM dispatch_gap_enqueue('raw:profile_gap', 'auto:profile_gap:' || (v_row ->> 'id'), v_kind);
      PERFORM dispatch_gap_enqueue('raw:policy_missing', 'auto:policy_missing:' || (v_row ->> 'id'), v_kind);
      PERFORM dispatch_gap_enqueue('raw:candidacy_source_missing', 'auto:candidacy_source_missing:' || (v_row ->> 'id'), v_kind);
      PERFORM dispatch_gap_enqueue('mayor_policies', 'auto:policy_missing:' || (v_row ->> 'id'), v_kind);
    END IF;
    v_name := (v_old -> 'name' IS DISTINCT FROM v_new -> 'name') OR (v_old -> 'region' IS DISTINCT FROM v_new -> 'region');
    IF v_name THEN
      FOR v_t IN SELECT p.id::TEXT FROM policies p WHERE p.politician_id = (v_row ->> 'id')::UUID AND p.removed_at IS NULL LOOP
        PERFORM dispatch_gap_enqueue('raw:policy_validity', 'auto:policy_validity:' || v_t, v_kind);
        PERFORM dispatch_gap_enqueue('raw:policy_election_missing', 'auto:policy_election_missing:' || v_t, v_kind);
      END LOOP;
      FOR v_t IN SELECT pe.id::TEXT FROM politician_elections pe
                  WHERE pe.politician_id = (v_row ->> 'id')::UUID AND (pe.candidacy_status IS NULL OR pe.candidacy_status = 'considering') LOOP
        PERFORM dispatch_gap_enqueue('raw:candidate_status_stale', 'auto:candidate_status_stale:' || v_t, v_kind);
      END LOOP;
    END IF;
    -- 第二批：姓名、縣市或併入別人變了，他每一筆退選的 not_running
    IF v_name OR (v_old -> 'merged_into' IS DISTINCT FROM v_new -> 'merged_into') THEN
      FOR v_t IN SELECT pe.id::TEXT FROM politician_elections pe
                  WHERE pe.politician_id = (v_row ->> 'id')::UUID AND pe.candidacy_status = 'withdrawn' LOOP
        PERFORM dispatch_gap_enqueue('not_running', 'auto:not_running_recheck:' || v_t, v_kind);
      END LOOP;
    END IF;
    -- 第三批：姓名、政黨、縣市、併入別人，會改這人每條政見、學經歷與退選紀錄的列
    IF v_name OR (v_old -> 'party' IS DISTINCT FROM v_new -> 'party') OR (v_old -> 'merged_into' IS DISTINCT FROM v_new -> 'merged_into') THEN
      FOR v_t IN SELECT p.id::TEXT FROM policies p WHERE p.politician_id = (v_row ->> 'id')::UUID AND p.removed_at IS NULL LOOP
        PERFORM dispatch_gap_enqueue('policy_elements', 'auto:policy_elements_missing:' || v_t, v_kind);
        PERFORM dispatch_gap_enqueue('deadline_due', 'auto:deadline_due:' || v_t, v_kind);
      END LOOP;
      PERFORM dispatch_gap_enqueue('career_sources', 'auto:profile_detail_gap:sources:' || (v_row ->> 'id'), v_kind);
      FOR v_t IN SELECT pe.id::TEXT FROM politician_elections pe
                  WHERE pe.politician_id = (v_row ->> 'id')::UUID AND pe.candidacy_status = 'withdrawn' LOOP
        PERFORM dispatch_gap_enqueue('withdrawn_filing', 'auto:not_running_recheck:filing:' || v_t, v_kind);
      END LOOP;
    END IF;

  ELSIF TG_TABLE_NAME = 'source_refs' THEN
    IF (v_new ->> 'target_table') = 'politician_careers' OR (v_old ->> 'target_table') = 'politician_careers' THEN
      -- 學經歷的出處：target_id 是學經歷 id，反查是哪個人（更新時新舊兩邊都看）
      FOR v_t IN SELECT DISTINCT c.politician_id::TEXT FROM politician_careers c
                  WHERE c.id::TEXT IN (COALESCE(v_new ->> 'target_id', ''), COALESCE(v_old ->> 'target_id', '')) LOOP
        PERFORM dispatch_gap_enqueue('career_sources', 'auto:profile_detail_gap:sources:' || v_t, v_kind);
      END LOOP;
    ELSE
      -- 觸發器的 WHEN 已限定政見的主要出處；更新時新舊兩邊的 target_id 都入
      FOR v_t IN SELECT DISTINCT x FROM unnest(ARRAY[v_new ->> 'target_id', v_old ->> 'target_id']) x
                  WHERE x ~ '^[0-9a-fA-F-]{36}$' LOOP
        PERFORM dispatch_gap_enqueue('raw:policy_validity', 'auto:policy_validity:' || v_t, v_kind);
        PERFORM dispatch_gap_enqueue('raw:policy_election_missing', 'auto:policy_election_missing:' || v_t, v_kind);
        PERFORM dispatch_gap_enqueue('policy_elements', 'auto:policy_elements_missing:' || v_t, v_kind);
      END LOOP;
    END IF;

  ELSIF TG_TABLE_NAME = 'policy_elements' THEN
    FOR v_t IN SELECT DISTINCT x FROM unnest(ARRAY[v_new ->> 'policy_id', v_old ->> 'policy_id']) x WHERE x IS NOT NULL LOOP
      PERFORM dispatch_gap_enqueue('policy_elements', 'auto:policy_elements_missing:' || v_t, v_kind);
      IF (v_new ->> 'element') = 'deadline' OR (v_old ->> 'element') = 'deadline' THEN
        PERFORM dispatch_gap_enqueue('deadline_due', 'auto:deadline_due:' || v_t, v_kind);
      END IF;
    END LOOP;

  ELSIF TG_TABLE_NAME = 'tracking_logs' THEN
    FOR v_t IN SELECT DISTINCT x FROM unnest(ARRAY[v_new ->> 'policy_id', v_old ->> 'policy_id']) x WHERE x IS NOT NULL LOOP
      PERFORM dispatch_gap_enqueue('deadline_due', 'auto:deadline_due:' || v_t, v_kind);
    END LOOP;

  ELSIF TG_TABLE_NAME = 'regional_stats' THEN
    FOR v_t IN SELECT DISTINCT x FROM unnest(ARRAY[v_new ->> 'admin_code', v_old ->> 'admin_code']) x WHERE x IS NOT NULL LOOP
      PERFORM dispatch_gap_enqueue('regional_stats_missing', 'auto:regional_stat_missing:' || v_t, v_kind);
    END LOOP;

  ELSIF TG_TABLE_NAME = 'admin_divisions' THEN
    FOR v_t IN SELECT DISTINCT x FROM unnest(ARRAY[v_new ->> 'code', v_old ->> 'code']) x WHERE x IS NOT NULL LOOP
      PERFORM dispatch_gap_enqueue('regional_stats_missing', 'auto:regional_stat_missing:' || v_t, v_kind);
    END LOOP;

  ELSIF TG_TABLE_NAME = 'politician_careers' THEN
    FOR v_t IN SELECT DISTINCT x FROM unnest(ARRAY[v_new ->> 'politician_id', v_old ->> 'politician_id']) x WHERE x IS NOT NULL LOOP
      PERFORM dispatch_gap_enqueue('career_sources', 'auto:profile_detail_gap:sources:' || v_t, v_kind);
    END LOOP;

  ELSIF TG_TABLE_NAME = 'elections' THEN
    PERFORM dispatch_gap_enqueue('raw:profile_gap', '*', v_kind);
    PERFORM dispatch_gap_enqueue('raw:policy_missing', '*', v_kind);
    PERFORM dispatch_gap_enqueue('raw:policy_election_missing', '*', v_kind);
    PERFORM dispatch_gap_enqueue('raw:candidacy_source_missing', '*', v_kind);
    PERFORM dispatch_gap_enqueue('mayor_policies', '*', v_kind);
    PERFORM dispatch_gap_enqueue('policy_elements', '*', v_kind);
    PERFORM dispatch_gap_enqueue('deadline_due', '*', v_kind);
    PERFORM dispatch_gap_enqueue('withdrawn_filing', '*', v_kind);

  ELSIF TG_TABLE_NAME = 'regions' THEN
    PERFORM dispatch_gap_enqueue('raw:profile_gap', '*', v_kind);
    PERFORM dispatch_gap_enqueue('raw:policy_missing', '*', v_kind);
    PERFORM dispatch_gap_enqueue('raw:candidacy_source_missing', '*', v_kind);
    PERFORM dispatch_gap_enqueue('raw:candidate_status_stale', '*', v_kind);
    PERFORM dispatch_gap_enqueue('not_running', '*', v_kind);
    PERFORM dispatch_gap_enqueue('policy_elements', '*', v_kind);
    PERFORM dispatch_gap_enqueue('withdrawn_filing', '*', v_kind);

  ELSIF TG_TABLE_NAME = 'activity_rules' THEN
    IF COALESCE(v_new ->> 'activity', '') = 'mayor_policies' OR COALESCE(v_old ->> 'activity', '') = 'mayor_policies' THEN
      PERFORM dispatch_gap_enqueue('raw:policy_missing', '*', 'config');
      PERFORM dispatch_gap_enqueue('mayor_policies', '*', 'config');
    END IF;
    IF COALESCE(v_new ->> 'activity', '') = 'policy_elements' OR COALESCE(v_old ->> 'activity', '') = 'policy_elements' THEN
      PERFORM dispatch_gap_enqueue('policy_elements', '*', 'config');
    END IF;
    IF COALESCE(v_new ->> 'activity', '') = 'regional_stats_missing' OR COALESCE(v_old ->> 'activity', '') = 'regional_stats_missing' THEN
      PERFORM dispatch_gap_enqueue('regional_stats_missing', '*', 'config');
    END IF;

  ELSIF TG_TABLE_NAME = 'roster_check_scope' THEN
    PERFORM dispatch_gap_enqueue('raw:candidate_status_stale', '*', v_kind);
    PERFORM dispatch_gap_enqueue('not_running', '*', v_kind);

  ELSIF TG_TABLE_NAME = 'election_milestones' THEN
    IF COALESCE(v_new ->> 'kind', '') = 'list_published' OR COALESCE(v_old ->> 'kind', '') = 'list_published' THEN
      PERFORM dispatch_gap_enqueue('raw:candidacy_source_missing', '*', v_kind);
    END IF;

  ELSIF TG_TABLE_NAME = 'edit_history' THEN
    -- 觸發器的 WHEN 已限定參選紀錄的 withdrawn_after_filing 欄
    IF (v_row ->> 'record_id') ~ '^[0-9]+$' THEN
      PERFORM dispatch_gap_enqueue('not_running', 'auto:not_running_recheck:' || (v_row ->> 'record_id'), v_kind);
    END IF;

  ELSIF TG_TABLE_NAME = 'verification_sources' THEN
    PERFORM dispatch_gap_enqueue('withdrawn_filing', '*', v_kind);

  ELSIF TG_TABLE_NAME = 'contributions' THEN
    -- 觸發器的 WHEN 已限定五支臂用得到的型別；更新時新舊兩邊的鍵都入
    v_ct := v_row ->> 'contribution_type';
    IF v_ct = 'policy' THEN
      -- 第二批：等票的政見交件，更新時新舊兩邊的人物都入
      FOR v_t IN SELECT DISTINCT x FROM unnest(ARRAY[v_new -> 'payload' ->> 'politician_id', v_old -> 'payload' ->> 'politician_id']) x
                  WHERE x ~ '^[0-9a-fA-F-]{36}$' LOOP
        PERFORM dispatch_gap_enqueue('mayor_policies', 'auto:policy_missing:' || v_t, v_kind);
      END LOOP;
    ELSIF v_ct = 'policy_elements' THEN
      FOR v_t IN SELECT DISTINCT x FROM unnest(ARRAY[v_new -> 'payload' ->> 'policy_id', v_old -> 'payload' ->> 'policy_id']) x
                  WHERE x ~ '^[0-9a-fA-F-]{36}$' LOOP
        PERFORM dispatch_gap_enqueue('policy_elements', 'auto:policy_elements_missing:' || v_t, v_kind);
      END LOOP;
    ELSIF v_ct = 'regional_stat' THEN
      FOR v_t IN SELECT DISTINCT x FROM unnest(ARRAY[v_new -> 'payload' ->> 'admin_code', v_old -> 'payload' ->> 'admin_code']) x
                  WHERE x ~ '^[0-9]{5,11}$' LOOP
        PERFORM dispatch_gap_enqueue('regional_stats_missing', 'auto:regional_stat_missing:' || v_t, v_kind);
      END LOOP;
    ELSIF v_ct = 'politician' THEN
      FOR v_t IN SELECT DISTINCT x FROM unnest(ARRAY[v_new -> 'payload' ->> 'politician_id', v_new ->> 'applied_politician_id',
                                                     v_old -> 'payload' ->> 'politician_id', v_old ->> 'applied_politician_id']) x
                  WHERE x ~ '^[0-9a-fA-F-]{36}$' LOOP
        PERFORM dispatch_gap_enqueue('career_sources', 'auto:profile_detail_gap:sources:' || v_t, v_kind);
      END LOOP;
    ELSIF v_ct = 'correction' THEN
      FOR v_t IN SELECT DISTINCT x FROM unnest(ARRAY[v_new -> 'payload' ->> 'target_id', v_old -> 'payload' ->> 'target_id']) x
                  WHERE x ~ '^[0-9]{1,9}$' LOOP
        PERFORM dispatch_gap_enqueue('withdrawn_filing', 'auto:not_running_recheck:filing:' || v_t, v_kind);
      END LOOP;
    ELSIF v_ct = 'no_change' THEN
      v_t := substring(v_row ->> 'task_id' from '^auto:not_running_recheck:([0-9]{1,9})$');
      IF v_t IS NOT NULL THEN
        PERFORM dispatch_gap_enqueue('withdrawn_filing', 'auto:not_running_recheck:filing:' || v_t, v_kind);
      END IF;
    END IF;
  END IF;
  RETURN NULL;
END;
$$;

COMMENT ON FUNCTION dispatch_gap_on_change_cb() IS '20261130215500：候選人基本檢查四支（第一批）加達成期限已過、政見缺要素、地方統計缺漏、退選前有無登記、學經歷沒出處（第三批）的事件入列函式；鍵＝task_id。觸發器名稱 trg_dispatch_gap_cb_*。';
REVOKE ALL ON FUNCTION dispatch_gap_on_change_cb() FROM PUBLIC, anon, authenticated;

-- ------------------------------------------------------------
-- 4. 日期翻轉（以 20261130190000 版為底，多補三處）：不新增排程，沿用既有 cron
--    · 投票日前後：當選者的政見要素要投完票才派、競選承諾的期限要投完票才問、退選者已投票換一套說明——都不是任何一筆資料的變更
--    · 選舉公報上架日前後：政見要素的線索網址從「公報出版前」換成公報入口
--    · 達成期限日前後：期限日過了的那幾條政見才進 deadline_due，用按鍵事件補（不必整臂）
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION dispatch_gap_date_flip_roster() RETURNS INTEGER
LANGUAGE plpgsql AS $$
DECLARE
  v_n INTEGER := 0;
  v_t TEXT;
BEGIN
  IF EXISTS (SELECT 1 FROM elections e
              WHERE e.election_date BETWEEN LEAST(CURRENT_DATE, activity_today()) - 3 AND GREATEST(CURRENT_DATE, activity_today()) + 1) THEN
    PERFORM dispatch_gap_enqueue_reg('roster_unit_findings', '*', 'date_flip');
    PERFORM dispatch_gap_enqueue_reg('ballot_numbers', '*', 'date_flip');
    PERFORM dispatch_gap_enqueue_reg('district_seats', '*', 'date_flip');
    -- >>> 候選人基本檢查（20261130070000）：當屆換屆
    PERFORM dispatch_gap_enqueue_reg('raw:profile_gap', '*', 'date_flip');
    PERFORM dispatch_gap_enqueue_reg('raw:policy_missing', '*', 'date_flip');
    PERFORM dispatch_gap_enqueue_reg('raw:policy_election_missing', '*', 'date_flip');
    -- <<< 候選人基本檢查
    -- >>> 第二批（20261130190000）：當屆換屆，參選紀錄缺來源（候選狀態詞）與縣市長政見件數整個換面
    PERFORM dispatch_gap_enqueue_reg('raw:candidacy_source_missing', '*', 'date_flip');
    PERFORM dispatch_gap_enqueue_reg('mayor_policies', '*', 'date_flip');
    -- <<< 第二批
    -- >>> 第三批（20261130215500）：投票日前後換面
    PERFORM dispatch_gap_enqueue_reg('policy_elements', '*', 'date_flip');
    PERFORM dispatch_gap_enqueue_reg('deadline_due', '*', 'date_flip');
    PERFORM dispatch_gap_enqueue_reg('withdrawn_filing', '*', 'date_flip');
    -- <<< 第三批
    v_n := 1;
  END IF;
  IF EXISTS (SELECT 1 FROM roster_check_scope s WHERE s.list_announced_on BETWEEN CURRENT_DATE - 2 AND CURRENT_DATE + 1) THEN
    PERFORM dispatch_gap_enqueue_reg('raw:roster_check', '*', 'date_flip');
    PERFORM dispatch_gap_enqueue_reg('roster_villages', '*', 'date_flip');
    v_n := 1;
  END IF;
  -- >>> 第二批（20261130190000）：名單公告日（list_published 里程碑）前後，已登記的人的候選狀態詞翻面
  IF EXISTS (SELECT 1 FROM election_milestones_all m WHERE m.kind = 'list_published' AND m.on_date BETWEEN CURRENT_DATE - 2 AND CURRENT_DATE + 1) THEN
    PERFORM dispatch_gap_enqueue_reg('raw:candidacy_source_missing', '*', 'date_flip');
    v_n := 1;
  END IF;
  -- <<< 第二批
  -- >>> 第三批（20261130215500）：公報上架日前後，政見要素的線索網址換面
  IF EXISTS (SELECT 1 FROM elections e
              WHERE e.bulletin_published_on BETWEEN LEAST(CURRENT_DATE, activity_today()) - 2 AND GREATEST(CURRENT_DATE, activity_today()) + 1) THEN
    PERFORM dispatch_gap_enqueue_reg('policy_elements', '*', 'date_flip');
    v_n := 1;
  END IF;
  -- 達成期限日前後：這幾條政見的 deadline_due 按鍵補事件
  FOR v_t IN SELECT DISTINCT d.policy_id::TEXT FROM policy_elements d
              WHERE d.element = 'deadline' AND d.stated
                AND d.deadline_date BETWEEN LEAST(CURRENT_DATE, activity_today()) - 2 AND GREATEST(CURRENT_DATE, activity_today()) + 1 LOOP
    PERFORM dispatch_gap_enqueue_reg('deadline_due', 'auto:deadline_due:' || v_t, 'date_flip');
    v_n := 1;
  END LOOP;
  -- <<< 第三批
  RETURN v_n;
END;
$$;
COMMENT ON FUNCTION dispatch_gap_date_flip_roster() IS '20261130215500：投票日前後補名冊差異、補號次、應選名額、候選人基本檢查三支與第三批 policy_elements、deadline_due、withdrawn_filing 的整臂事件；名單公告日前後補 raw:roster_check、roster_villages；公報上架日前後補 policy_elements 整臂；達成期限日前後補那幾條政見的 deadline_due 按鍵事件。pg_cron dispatch-gap-date-flip-roster UTC 00:06 與 16:06 呼叫。';
REVOKE ALL ON FUNCTION dispatch_gap_date_flip_roster() FROM PUBLIC, anon, authenticated;

-- ------------------------------------------------------------
-- 5. 先對齊、再切 live、再檢查開著的列數＝對帳當下即時筆數（每支臂各自一段，不堆成一個大查詢）
-- ------------------------------------------------------------

DO $$
DECLARE
  v_arm  CONSTANT TEXT := 'deadline_due';
  v_run  dispatch_gap_reconcile_runs;
  v_open BIGINT;
BEGIN
  v_run := dispatch_gap_reconcile_arm(v_arm, true, 'reconcile', '0 seconds');
  PERFORM dispatch_gap_set_mode(v_arm, 'live', '2026-11-30 整批臂切 live 第三批；回滾：dispatch_gap_set_mode(''deadline_due'',''shadow'')');
  SELECT count(*) INTO v_open FROM dispatch_gaps g WHERE g.arm = v_arm AND g.closed_at IS NULL;
  IF v_open <> v_run.live_count THEN
    RAISE EXCEPTION '切 live 前對齊失敗：臂 % 常駐表開著 % 列，即時輸出 % 列', v_arm, v_open, v_run.live_count;
  END IF;
  RAISE NOTICE '切 live：臂 % 對齊前 missing=% extra=% changed=%，切換後開著 % 列', v_arm, v_run.missing, v_run.extra, v_run.changed, v_open;
END
$$;

DO $$
DECLARE
  v_arm  CONSTANT TEXT := 'policy_elements';
  v_run  dispatch_gap_reconcile_runs;
  v_open BIGINT;
BEGIN
  v_run := dispatch_gap_reconcile_arm(v_arm, true, 'reconcile', '0 seconds');
  PERFORM dispatch_gap_set_mode(v_arm, 'live', '2026-11-30 整批臂切 live 第三批；回滾：dispatch_gap_set_mode(''policy_elements'',''shadow'')');
  SELECT count(*) INTO v_open FROM dispatch_gaps g WHERE g.arm = v_arm AND g.closed_at IS NULL;
  IF v_open <> v_run.live_count THEN
    RAISE EXCEPTION '切 live 前對齊失敗：臂 % 常駐表開著 % 列，即時輸出 % 列', v_arm, v_open, v_run.live_count;
  END IF;
  RAISE NOTICE '切 live：臂 % 對齊前 missing=% extra=% changed=%，切換後開著 % 列', v_arm, v_run.missing, v_run.extra, v_run.changed, v_open;
END
$$;

DO $$
DECLARE
  v_arm  CONSTANT TEXT := 'regional_stats_missing';
  v_run  dispatch_gap_reconcile_runs;
  v_open BIGINT;
BEGIN
  v_run := dispatch_gap_reconcile_arm(v_arm, true, 'reconcile', '0 seconds');
  PERFORM dispatch_gap_set_mode(v_arm, 'live', '2026-11-30 整批臂切 live 第三批；回滾：dispatch_gap_set_mode(''regional_stats_missing'',''shadow'')');
  SELECT count(*) INTO v_open FROM dispatch_gaps g WHERE g.arm = v_arm AND g.closed_at IS NULL;
  IF v_open <> v_run.live_count THEN
    RAISE EXCEPTION '切 live 前對齊失敗：臂 % 常駐表開著 % 列，即時輸出 % 列', v_arm, v_open, v_run.live_count;
  END IF;
  RAISE NOTICE '切 live：臂 % 對齊前 missing=% extra=% changed=%，切換後開著 % 列', v_arm, v_run.missing, v_run.extra, v_run.changed, v_open;
END
$$;

DO $$
DECLARE
  v_arm  CONSTANT TEXT := 'withdrawn_filing';
  v_run  dispatch_gap_reconcile_runs;
  v_open BIGINT;
BEGIN
  v_run := dispatch_gap_reconcile_arm(v_arm, true, 'reconcile', '0 seconds');
  PERFORM dispatch_gap_set_mode(v_arm, 'live', '2026-11-30 整批臂切 live 第三批；回滾：dispatch_gap_set_mode(''withdrawn_filing'',''shadow'')');
  SELECT count(*) INTO v_open FROM dispatch_gaps g WHERE g.arm = v_arm AND g.closed_at IS NULL;
  IF v_open <> v_run.live_count THEN
    RAISE EXCEPTION '切 live 前對齊失敗：臂 % 常駐表開著 % 列，即時輸出 % 列', v_arm, v_open, v_run.live_count;
  END IF;
  RAISE NOTICE '切 live：臂 % 對齊前 missing=% extra=% changed=%，切換後開著 % 列', v_arm, v_run.missing, v_run.extra, v_run.changed, v_open;
END
$$;

DO $$
DECLARE
  v_arm  CONSTANT TEXT := 'career_sources';
  v_run  dispatch_gap_reconcile_runs;
  v_open BIGINT;
BEGIN
  v_run := dispatch_gap_reconcile_arm(v_arm, true, 'reconcile', '0 seconds');
  PERFORM dispatch_gap_set_mode(v_arm, 'live', '2026-11-30 整批臂切 live 第三批；回滾：dispatch_gap_set_mode(''career_sources'',''shadow'')');
  SELECT count(*) INTO v_open FROM dispatch_gaps g WHERE g.arm = v_arm AND g.closed_at IS NULL;
  IF v_open <> v_run.live_count THEN
    RAISE EXCEPTION '切 live 前對齊失敗：臂 % 常駐表開著 % 列，即時輸出 % 列', v_arm, v_open, v_run.live_count;
  END IF;
  RAISE NOTICE '切 live：臂 % 對齊前 missing=% extra=% changed=%，切換後開著 % 列', v_arm, v_run.missing, v_run.extra, v_run.changed, v_open;
END
$$;

-- ------------------------------------------------------------
-- 6. 自我檢查（觸發器之前做完，DDL 的表鎖到交易結束才放）：五支 live、函式在且登記、總表在 live 下跑得動
-- ------------------------------------------------------------
DO $$
DECLARE
  v_arm  TEXT;
  v_rows BIGINT;
BEGIN
  IF (SELECT count(*) FROM dispatch_gap_arms a
       WHERE a.mode = 'live' AND a.arm IN ('deadline_due', 'policy_elements', 'regional_stats_missing', 'withdrawn_filing', 'career_sources')) <> 5 THEN
    RAISE EXCEPTION '第三批：deadline_due／policy_elements／regional_stats_missing／withdrawn_filing／career_sources 沒有全部切成 live';
  END IF;
  FOREACH v_arm IN ARRAY ARRAY['deadline_due', 'policy_elements', 'regional_stats_missing', 'withdrawn_filing', 'career_sources'] LOOP
    IF EXISTS (SELECT 1 FROM dispatch_gap_arm_keys k
                WHERE k.arm = v_arm AND (k.recompute_fn IS NULL OR to_regprocedure(k.recompute_fn) IS NULL OR to_regprocedure(k.full_fn) IS NULL)) THEN
      RAISE EXCEPTION '第三批：臂 % 的按鍵版或整表版沒有登記或函式不存在', v_arm;
    END IF;
    IF NOT (v_arm = ANY (activity_arm_names())) THEN
      RAISE EXCEPTION '第三批：臂 % 不在 activity_arm_names()', v_arm;
    END IF;
  END LOOP;
  IF NOT dispatch_gap_events_enabled() OR NOT dispatch_gap_seed_drain_enabled() THEN
    RAISE EXCEPTION '第三批：事件與 seed drain 兩個開關都要是開';
  END IF;
  SELECT count(*) INTO v_rows FROM contribution_auto_tasks_arms();
  RAISE NOTICE '第三批切 live 後總表輸出 % 列', v_rows;
END
$$;

-- ------------------------------------------------------------
-- 7. 補整臂事件：對帳（上面）到掛上觸發器之間的變更會漏掉；第一輪 seed 開頭的 drain 整臂重算一次補齊（一次性）
-- ------------------------------------------------------------
SELECT dispatch_gap_enqueue('deadline_due', '*', 'migration');
SELECT dispatch_gap_enqueue('policy_elements', '*', 'migration');
SELECT dispatch_gap_enqueue('regional_stats_missing', '*', 'migration');
SELECT dispatch_gap_enqueue('withdrawn_filing', '*', 'migration');
SELECT dispatch_gap_enqueue('career_sources', '*', 'migration');

-- ------------------------------------------------------------
-- 8. 觸發器（最後才掛；表鎖到交易結束）：低頻表先掛，寫入頻繁的表最後
--    既有四支（elections、politicians、politician_elections、policies）重建：欄位清單變寬
--    （bulletin_hint、bulletin_published_on；merged_into；source_note、verified、withdrawn_after_filing；category、progress）
-- ------------------------------------------------------------
DROP TRIGGER IF EXISTS trg_dispatch_gap_cb_elections ON elections;
CREATE TRIGGER trg_dispatch_gap_cb_elections
  AFTER INSERT OR UPDATE OF election_date, election_reason, bulletin_hint, bulletin_published_on OR DELETE
  ON elections FOR EACH ROW EXECUTE FUNCTION dispatch_gap_on_change_cb();

DROP TRIGGER IF EXISTS trg_dispatch_gap_cb_verification_sources ON verification_sources;
CREATE TRIGGER trg_dispatch_gap_cb_verification_sources
  AFTER INSERT OR UPDATE OF kind, status, list_url, provides, election_types, regions, sort OR DELETE
  ON verification_sources FOR EACH ROW EXECUTE FUNCTION dispatch_gap_on_change_cb();

DROP TRIGGER IF EXISTS trg_dispatch_gap_cb_admin_divisions ON admin_divisions;
CREATE TRIGGER trg_dispatch_gap_cb_admin_divisions
  AFTER INSERT OR UPDATE OF code, level, county, town OR DELETE
  ON admin_divisions FOR EACH ROW EXECUTE FUNCTION dispatch_gap_on_change_cb();

DROP TRIGGER IF EXISTS trg_dispatch_gap_cb_regional_stats ON regional_stats;
CREATE TRIGGER trg_dispatch_gap_cb_regional_stats
  AFTER INSERT OR UPDATE OF admin_code, stat_key, year OR DELETE
  ON regional_stats FOR EACH ROW EXECUTE FUNCTION dispatch_gap_on_change_cb();

DROP TRIGGER IF EXISTS trg_dispatch_gap_cb_politician_careers ON politician_careers;
CREATE TRIGGER trg_dispatch_gap_cb_politician_careers
  AFTER INSERT OR UPDATE OF politician_id, kind, text, sort_order OR DELETE
  ON politician_careers FOR EACH ROW EXECUTE FUNCTION dispatch_gap_on_change_cb();

DROP TRIGGER IF EXISTS trg_dispatch_gap_cb_career_refs_ins ON source_refs;
CREATE TRIGGER trg_dispatch_gap_cb_career_refs_ins
  AFTER INSERT
  ON source_refs FOR EACH ROW WHEN (NEW.target_table = 'politician_careers')
  EXECUTE FUNCTION dispatch_gap_on_change_cb();
DROP TRIGGER IF EXISTS trg_dispatch_gap_cb_career_refs_upd ON source_refs;
CREATE TRIGGER trg_dispatch_gap_cb_career_refs_upd
  AFTER UPDATE OF target_table, target_id
  ON source_refs FOR EACH ROW WHEN (NEW.target_table = 'politician_careers' OR OLD.target_table = 'politician_careers')
  EXECUTE FUNCTION dispatch_gap_on_change_cb();
DROP TRIGGER IF EXISTS trg_dispatch_gap_cb_career_refs_del ON source_refs;
CREATE TRIGGER trg_dispatch_gap_cb_career_refs_del
  AFTER DELETE
  ON source_refs FOR EACH ROW WHEN (OLD.target_table = 'politician_careers')
  EXECUTE FUNCTION dispatch_gap_on_change_cb();

DROP TRIGGER IF EXISTS trg_dispatch_gap_cb_politicians ON politicians;
CREATE TRIGGER trg_dispatch_gap_cb_politicians
  AFTER UPDATE OF name, party, region, birth_year, current_position, avatar_url, merged_into
  ON politicians FOR EACH ROW
  WHEN (OLD.name IS DISTINCT FROM NEW.name OR OLD.party IS DISTINCT FROM NEW.party OR OLD.region IS DISTINCT FROM NEW.region
        OR OLD.birth_year IS DISTINCT FROM NEW.birth_year OR OLD.current_position IS DISTINCT FROM NEW.current_position
        OR OLD.avatar_url IS DISTINCT FROM NEW.avatar_url OR OLD.merged_into IS DISTINCT FROM NEW.merged_into)
  EXECUTE FUNCTION dispatch_gap_on_change_cb();

DROP TRIGGER IF EXISTS trg_dispatch_gap_cb_politician_elections ON politician_elections;
CREATE TRIGGER trg_dispatch_gap_cb_politician_elections
  AFTER INSERT OR UPDATE OF candidacy_status, election_id, politician_id, region_id, election_type, source_note, verified, withdrawn_after_filing OR DELETE
  ON politician_elections FOR EACH ROW EXECUTE FUNCTION dispatch_gap_on_change_cb();

DROP TRIGGER IF EXISTS trg_dispatch_gap_cb_policies ON policies;
CREATE TRIGGER trg_dispatch_gap_cb_policies
  AFTER INSERT OR UPDATE OF title, status, origin, proposed_date, election_id, politician_id, removed_at, category, progress OR DELETE
  ON policies FOR EACH ROW EXECUTE FUNCTION dispatch_gap_on_change_cb();

DROP TRIGGER IF EXISTS trg_dispatch_gap_cb_policy_elements ON policy_elements;
CREATE TRIGGER trg_dispatch_gap_cb_policy_elements
  AFTER INSERT OR UPDATE OF policy_id, element, stated, text, deadline_date, source_url, source_locator OR DELETE
  ON policy_elements FOR EACH ROW EXECUTE FUNCTION dispatch_gap_on_change_cb();

DROP TRIGGER IF EXISTS trg_dispatch_gap_cb_tracking_logs ON tracking_logs;
CREATE TRIGGER trg_dispatch_gap_cb_tracking_logs
  AFTER INSERT OR UPDATE OF policy_id, date OR DELETE
  ON tracking_logs FOR EACH ROW EXECUTE FUNCTION dispatch_gap_on_change_cb();

-- 交件：只認五支臂用得到的型別（policy_elements、regional_stat、帶學經歷的 politician、對參選紀錄的 correction、退選未核對那一號的 no_change）；
-- 與第二批同名的 trg_dispatch_gap_cb_contributions_ins／_upd／_del 分開（名稱帶 b3），兩批的觸發器各自存在
DROP TRIGGER IF EXISTS trg_dispatch_gap_cb_contributions_b3_ins ON contributions;
CREATE TRIGGER trg_dispatch_gap_cb_contributions_b3_ins
  AFTER INSERT
  ON contributions FOR EACH ROW
  WHEN (NEW.contribution_type IN ('policy_elements', 'regional_stat')
        OR (NEW.contribution_type = 'politician' AND (NEW.payload -> 'education' IS NOT NULL OR NEW.payload -> 'experience' IS NOT NULL))
        OR (NEW.contribution_type = 'correction' AND NEW.payload ->> 'target_table' = 'politician_elections')
        OR (NEW.contribution_type = 'no_change' AND NEW.task_id LIKE 'auto:not_running_recheck:%'))
  EXECUTE FUNCTION dispatch_gap_on_change_cb();
DROP TRIGGER IF EXISTS trg_dispatch_gap_cb_contributions_b3_upd ON contributions;
CREATE TRIGGER trg_dispatch_gap_cb_contributions_b3_upd
  AFTER UPDATE OF status, applied_politician_id
  ON contributions FOR EACH ROW
  WHEN ((OLD.status IS DISTINCT FROM NEW.status OR OLD.applied_politician_id IS DISTINCT FROM NEW.applied_politician_id)
        AND (NEW.contribution_type IN ('policy_elements', 'regional_stat')
             OR (NEW.contribution_type = 'politician' AND (NEW.payload -> 'education' IS NOT NULL OR NEW.payload -> 'experience' IS NOT NULL))
             OR (NEW.contribution_type = 'correction' AND NEW.payload ->> 'target_table' = 'politician_elections')
             OR (NEW.contribution_type = 'no_change' AND NEW.task_id LIKE 'auto:not_running_recheck:%')))
  EXECUTE FUNCTION dispatch_gap_on_change_cb();
DROP TRIGGER IF EXISTS trg_dispatch_gap_cb_contributions_b3_del ON contributions;
CREATE TRIGGER trg_dispatch_gap_cb_contributions_b3_del
  AFTER DELETE
  ON contributions FOR EACH ROW
  WHEN (OLD.contribution_type IN ('policy_elements', 'regional_stat')
        OR (OLD.contribution_type = 'politician' AND (OLD.payload -> 'education' IS NOT NULL OR OLD.payload -> 'experience' IS NOT NULL))
        OR (OLD.contribution_type = 'correction' AND OLD.payload ->> 'target_table' = 'politician_elections')
        OR (OLD.contribution_type = 'no_change' AND OLD.task_id LIKE 'auto:not_running_recheck:%'))
  EXECUTE FUNCTION dispatch_gap_on_change_cb();
