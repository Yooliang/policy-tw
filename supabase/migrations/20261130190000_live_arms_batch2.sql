-- 派工臂事件驅動化 整批臂切 live 第二批：參選狀態過期、參選紀錄缺來源、退選未核對、縣市長政見件數偏少（2026-11-30）
--   raw:candidate_status_stale（參選狀態過期）、raw:candidacy_source_missing（參選紀錄缺來源）、
--   not_running（退選未核對）、mayor_policies（縣市長政見件數偏少）
--
-- 理由：維護者 11-30 裁示不雙軌、一批合併、跑一輪派工重算確認秒數沒變差再合下一批（第一批 20261130105000 已上線）。守門同第一批，
--   用「同庫並排比對」（新舊兩版對同一份資料逐列相同，見 supabase/functions/_shared/live-arms-batch2.test.ts）。
--
-- 四支的事件來源都單純（鍵是人物或參選紀錄，沒有「要整單位重算」的事件），所以整批切，沒有移出的：
--   raw:candidacy_source_missing：鍵＝人物（task_id 末段是人物 id）。來源：參選紀錄（當屆、參選狀態、職位、縣市、來源說明）、人物（姓名、政黨、縣市）、
--     縣市名稱（regions.region）、選舉日期、名單公告日（election_milestones 的 list_published，說明裡的「已登記／已審定」詞靠它換算）。
--   raw:candidate_status_stale：鍵＝參選紀錄（task_id 末段是參選紀錄 id）。來源：參選紀錄（參選狀態還是空白或「可能參選」、職位、縣市）、人物（姓名、縣市）、
--     縣市名稱、清查範圍（roster_check_scope，登記截止日在 target 裡，也決定有沒有這個職位）。
--   not_running：鍵＝參選紀錄（task_id 末段是參選紀錄 id）。來源：參選紀錄（退選、已核對旗標、登記後才退選旗標、來源說明、職位、縣市）、
--     人物（姓名、縣市、是否已併入別人）、縣市名稱、清查範圍、修改紀錄（欄位 withdrawn_after_filing 有沒有被補過、有沒有被還原）。
--   mayor_policies：鍵＝人物（task_id 與 raw:policy_missing 同一個 auto:policy_missing:<人物 id>，兩臂各自在常駐表登記）。來源：政見（該人名下，
--     含屆別、狀態、origin、類別、移除）、等票中的政見交件（contributions，型別 policy、狀態 pending／verified，payload 的人物）、參選紀錄（當屆縣市長類）、
--     人物（姓名、政黨、縣市、併入）、選舉日期、規則 mayor_policies（職位與幾筆算夠）。
--
-- 七處落地：
--   ① 總表分支：不用改。raw:* 的總表分支本來就依 'raw:' || task_type 判 live；not_running、mayor_policies 是總表的一般分支，
--      20261128040000 的 tail 已有 live 二段式（NOT EXISTS live_arms 的一次性條件讓臂函式整支不執行、改讀 dispatch_gaps 開著的列），所以這兩支不需要另加守門。
--   ② 臂名清單：不用改。四支的臂名本來就在 activity_arm_names()；窗口規則（activity_rules）一字不動，窗口仍在總表後段套用
--      （not_running：登記截止 +0 起、投票日 +0 止；raw:candidate_status_stale：登記截止 +0 起；其餘永遠開或各自的規則）。
--   ③ 常駐缺口登記：dispatch_gap_arm_keys 登記四列。raw 兩支的整表版是獨立複本 dispatch_gap_full_raw_*()（輸出與 raw 該段 SELECT 逐列相同）；
--      not_running、mayor_policies 的整表版就是它們自己的臂函式 contribution_auto_tasks_not_running()／contribution_auto_tasks_mayor_policies()。
--      缺口鍵＝task_id、單位鍵＝task_id（dispatch_gap_scope_key 的預設分支，不用改）。
--   ④ 按鍵重算函式：dispatch_gap_recompute_raw_candidacy_source_missing／_raw_candidate_status_stale／_not_running／_mayor_policies(text[])，
--      本體與整表版逐字相同，只多一行「-- [KEY]」鍵過濾（守門測試拿掉後逐字比對）。
--   ⑤ 觸發器：擴充第一批的 dispatch_gap_on_change_cb()（不另建），既有觸發器 policies、politicians、politician_elections 重建（欄位清單變寬），
--      新增掛在 roster_check_scope、election_milestones、contributions（三支：新增、改狀態、刪除，只認政見型別與等票狀態）、edit_history（兩支，只認參選紀錄的
--      withdrawn_after_filing 欄）。名稱 trg_dispatch_gap_cb_*。
--   ⑥ 模式：遷移內每支先 dispatch_gap_reconcile_arm(臂, true, 'reconcile', '0 seconds') 把常駐表對齊即時輸出，再 dispatch_gap_set_mode(臂, 'live')，
--      並檢查開著的列數等於對帳當下的即時筆數。
--   ⑦ 日期翻轉：當屆選舉換屆時 raw:candidacy_source_missing、mayor_policies 整個換面；名單公告日前後「已登記」與「已審定」的詞翻面，
--      只影響 raw:candidacy_source_missing。不新增排程：dispatch_gap_date_flip_roster()（既有 cron 台北 00:06 與 08:06）多補這兩支。
--      raw:candidate_status_stale、not_running 沒有時間翻轉（窗口在總表後段由規則套用，臂內不比日期）。
--
-- 另外：contribution_auto_tasks_raw() 兩個分支（raw:candidacy_source_missing、raw:candidate_status_stale）各加一個守門
--   gap_arm_mode('raw:<臂>') <> 'live'（標 [LIVE-GUARD]），理由同第一批：不加守門 raw() 照算，切 live 省不到秒數。
--   模式不是 live（shadow、off、回滾）時守門恆真，輸出與 20261130105000 版逐列相同。
--
-- 事件盲區（由每小時 :42 比對套用與每日 03:32 對帳兜底，最久 1 小時）：
--   · 等票政見交件的 payload 被改（人物或屆別）；只掛了新增、改狀態、刪除
--   · 參選紀錄所屬選舉被刪除的級聯；人物或參選紀錄被硬刪除時 DELETE 事件仍會觸發（這條有事件）
--   · 名單公告日（list_published）當天凌晨的翻面：由日期翻轉在台北 00:06 補整臂事件（上面 ⑦）
--
-- 每日呼叫量變化：0（沒有新排程、沒有新對外呼叫；事件走既有 drain 與每小時比對）。新增的觸發器只在政見型別交件與參選紀錄退選旗標那類
--   少量寫入上入列。
--
-- 效能（正式庫唯讀量測，見 PR 說明）：raw() 整支目前探針約 0.6～1.5 秒（196 列），其中參選紀錄缺來源分支約 0.43 秒（來源當屆參選人逐列算候選狀態詞），
--   mayor_policies 近 24 小時平均約 48 毫秒、not_running 約 24 毫秒。切 live 後 raw() 只剩 roster_check 與 progress_stale 兩段。
--
-- 回滾（互不依賴，下一輪 seed 生效；常駐表留著、事件照維護，所以隨時可再切回 live）：
--   SELECT dispatch_gap_set_mode('raw:candidate_status_stale',  'shadow', '回滾');
--   SELECT dispatch_gap_set_mode('raw:candidacy_source_missing','shadow', '回滾');
--   SELECT dispatch_gap_set_mode('not_running',                 'shadow', '回滾');
--   SELECT dispatch_gap_set_mode('mayor_policies',              'shadow', '回滾');
--   （要完全退回即時算、不再維護常駐表：把 'shadow' 換成 'off'，再拿掉新增的觸發器與函式：）
--   DROP TRIGGER IF EXISTS trg_dispatch_gap_cb_roster_check_scope ON roster_check_scope;
--   DROP TRIGGER IF EXISTS trg_dispatch_gap_cb_election_milestones ON election_milestones;
--   DROP TRIGGER IF EXISTS trg_dispatch_gap_cb_contributions_ins ON contributions;（同樣 _upd、_del）
--   DROP TRIGGER IF EXISTS trg_dispatch_gap_cb_edit_history_ins ON edit_history;（同樣 _upd）
--   policies、politicians、politician_elections 三支觸發器重貼 20261130105000 的定義；dispatch_gap_on_change_cb() 重貼 20261130105000 的版本；
--   DELETE FROM dispatch_gap_arm_keys WHERE arm IN ('raw:candidate_status_stale','raw:candidacy_source_missing','not_running','mayor_policies');
--   DROP FUNCTION 四支按鍵版 dispatch_gap_recompute_*(text[])，以及 dispatch_gap_full_raw_candidacy_source_missing()、dispatch_gap_full_raw_candidate_status_stale()；
--   contribution_auto_tasks_raw() 重貼 20261130105000 的定義（拿掉兩個 [LIVE-GUARD]；留著也無害，守門在非 live 時恆真）；
--   dispatch_gap_date_flip_roster() 重貼 20261130105000 的定義。
--
-- 風險：遷移內對帳每支約 0.05～0.5 秒；第一輪 seed 開頭 drain 會處理補的整臂事件並套用一次（一次性）。
--   CREATE TRIGGER 取表鎖（SHARE ROW EXCLUSIVE）到交易結束，所以觸發器放在最後、自我檢查先做完；contributions、edit_history 是寫入頻繁的表，
--   觸發器都帶 WHEN 條件（不相干的列連函式都不叫）；lock_timeout 10 秒，拿不到鎖整支失敗（重跑即可）。

SET LOCAL lock_timeout = '10s';
SET LOCAL statement_timeout = '300s';
SET LOCAL work_mem = '16MB';

-- ------------------------------------------------------------
-- 1. 四支臂的整表版與按鍵版
--    raw 兩支：本體取自 20261130105000 的 contribution_auto_tasks_raw 該段 SELECT（c_cur 保留 source_note 與 candidate_status 兩欄）；
--    not_running、mayor_policies：整表版就是臂函式本身（最新定義 20261008161000／20261019110000），按鍵版＝同本體加一行 [KEY]
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION dispatch_gap_full_raw_candidacy_source_missing() RETURNS TABLE(task_id text, task_type text, target jsonb, what_we_need text, hint_sources text[], reward integer, region text)
 LANGUAGE sql
 STABLE
AS $function$
  WITH cur AS MATERIALIZED (
    -- 當屆＝下一場還沒投票的定期選舉（都投完了就是最近投完的那一場）；由 elections 決定（campaign_election_id），不再寫死年份
    SELECT ce.id, election_year_text(ce.id) AS year FROM (SELECT campaign_election_id() AS id) ce
  ),
  c_cur AS (
    SELECT cur.id AS eid, cur.year AS eyear, p.id, p.name, p.party, p.birth_year, p.current_position, p.avatar_url,
           COALESCE(r.region, p.region) AS region, pe.election_type, pe.candidacy_status AS cs, pe.source_note,
           -- candidate_status＝交件協議的詞（下面的任務說明與 target 用），由 candidacy_status 換算，不是舊欄位
           candidacy_protocol_status(pe.candidacy_status, candidacy_list_published(pe.election_id, pe.election_type, CURRENT_DATE)) AS candidate_status
    FROM politician_elections pe
    JOIN politicians p ON p.id = pe.politician_id
    LEFT JOIN regions r ON r.id = pe.region_id
    JOIN cur ON cur.id = pe.election_id
    WHERE pe.candidacy_status IS DISTINCT FROM 'withdrawn'
  )
  SELECT 'auto:candidacy_source_missing:' || c.id, 'candidacy_source_missing',
         jsonb_build_object('politician_id', c.id, 'name', c.name, 'party', c.party, 'region', c.region, 'election_id', c.eid, 'election_type', c.election_type, 'candidate_status', c.candidate_status),
         c.name || '（' || COALESCE(c.region, '') || ' ' || c.eyear || ' ' || COALESCE(c.election_type, '') || '，' || c.candidate_status || '）的參選紀錄沒有可查證的網址，請用 candidacy 型別附上中選會或媒體來源重送',
         ARRAY['POST /functions/v1/fetch-cec-data {"queryName":"姓名"} ← 已投票的屆別查得到；' || c.eyear || ' 尚未公告',
               '該縣市選舉委員會官網（' || c.eyear || ' 登記名單）', 'cna.com.tw 登記參選名單'], 1, c.region
  FROM c_cur c
  WHERE c.source_note IS NULL OR c.source_note !~ 'https?://'
$function$;

CREATE OR REPLACE FUNCTION dispatch_gap_recompute_raw_candidacy_source_missing(p_keys TEXT[]) RETURNS TABLE(task_id text, task_type text, target jsonb, what_we_need text, hint_sources text[], reward integer, region text)
 LANGUAGE sql
 STABLE
AS $function$
  WITH cur AS MATERIALIZED (
    -- 當屆＝下一場還沒投票的定期選舉（都投完了就是最近投完的那一場）；由 elections 決定（campaign_election_id），不再寫死年份
    SELECT ce.id, election_year_text(ce.id) AS year FROM (SELECT campaign_election_id() AS id) ce
  ),
  c_cur AS (
    SELECT cur.id AS eid, cur.year AS eyear, p.id, p.name, p.party, p.birth_year, p.current_position, p.avatar_url,
           COALESCE(r.region, p.region) AS region, pe.election_type, pe.candidacy_status AS cs, pe.source_note,
           -- candidate_status＝交件協議的詞（下面的任務說明與 target 用），由 candidacy_status 換算，不是舊欄位
           candidacy_protocol_status(pe.candidacy_status, candidacy_list_published(pe.election_id, pe.election_type, CURRENT_DATE)) AS candidate_status
    FROM politician_elections pe
    JOIN politicians p ON p.id = pe.politician_id
    LEFT JOIN regions r ON r.id = pe.region_id
    JOIN cur ON cur.id = pe.election_id
    WHERE pe.candidacy_status IS DISTINCT FROM 'withdrawn'
      AND p.id IN (SELECT substring(k from '[0-9a-fA-F-]{36}$')::UUID FROM unnest(p_keys) k WHERE k ~ '^auto:candidacy_source_missing:[0-9a-fA-F-]{36}$')  -- [KEY]
  )
  SELECT 'auto:candidacy_source_missing:' || c.id, 'candidacy_source_missing',
         jsonb_build_object('politician_id', c.id, 'name', c.name, 'party', c.party, 'region', c.region, 'election_id', c.eid, 'election_type', c.election_type, 'candidate_status', c.candidate_status),
         c.name || '（' || COALESCE(c.region, '') || ' ' || c.eyear || ' ' || COALESCE(c.election_type, '') || '，' || c.candidate_status || '）的參選紀錄沒有可查證的網址，請用 candidacy 型別附上中選會或媒體來源重送',
         ARRAY['POST /functions/v1/fetch-cec-data {"queryName":"姓名"} ← 已投票的屆別查得到；' || c.eyear || ' 尚未公告',
               '該縣市選舉委員會官網（' || c.eyear || ' 登記名單）', 'cna.com.tw 登記參選名單'], 1, c.region
  FROM c_cur c
  WHERE c.source_note IS NULL OR c.source_note !~ 'https?://'
$function$;

CREATE OR REPLACE FUNCTION dispatch_gap_full_raw_candidate_status_stale() RETURNS TABLE(task_id text, task_type text, target jsonb, what_we_need text, hint_sources text[], reward integer, region text)
 LANGUAGE sql
 STABLE
AS $function$
  SELECT 'auto:candidate_status_stale:' || pe.id, 'candidate_status_stale',
         jsonb_build_object('politician_id', p.id, 'name', p.name, 'election_id', pe.election_id,
                            'election_type', pe.election_type, 'candidate_status', CASE WHEN pe.candidacy_status = 'considering' THEN 'likely' ELSE 'rumored' END,
                             'region', COALESCE(r.region, p.region), 'registration_closed_on', s.registration_closed_on),
         p.name || '（' || COALESCE(r.region, p.region, '') || ' ' || pe.election_id || ' ' || COALESCE(pe.election_type, '') || '）'
           || '還標著「' || CASE WHEN pe.candidacy_status = 'considering' THEN '可能參選' ELSE '傳聞參選' END || '」，'
           || '但登記已經在 ' || s.registration_closed_on::TEXT || ' 截止，這時候只有兩種可能：'
           || '**在登記名單上** → 用 correction 把 politician_elections.candidate_status 改成 registered（附登記名單網址）；'
           || '**不在名單上** → 改成 not_running（一樣附你查的那份名單，說明找過了沒有他）。'
           || '兩者都要附得出那份名單；查不到該縣市的登記名單就用 no_change 回報，不要用猜的把人留在「傳聞」。',
         ARRAY['該縣市選舉委員會官網的登記公告', 'cna.com.tw 登記參選名單', 'ltn.com.tw', 'udn.com'], 1, COALESCE(r.region, p.region)
  FROM politician_elections pe
  JOIN politicians p ON p.id = pe.politician_id
  LEFT JOIN regions r ON r.id = pe.region_id
  JOIN roster_check_scope s ON s.election_id = pe.election_id AND s.election_type = pe.election_type
  WHERE (pe.candidacy_status IS NULL OR pe.candidacy_status = 'considering')
    -- 登記截止之後才派：移到規則（activity_rules「raw:candidate_status_stale」：登記截止 +0 起，P2 20261008162000）；這裡不再比日期
$function$;

CREATE OR REPLACE FUNCTION dispatch_gap_recompute_raw_candidate_status_stale(p_keys TEXT[]) RETURNS TABLE(task_id text, task_type text, target jsonb, what_we_need text, hint_sources text[], reward integer, region text)
 LANGUAGE sql
 STABLE
AS $function$
  SELECT 'auto:candidate_status_stale:' || pe.id, 'candidate_status_stale',
         jsonb_build_object('politician_id', p.id, 'name', p.name, 'election_id', pe.election_id,
                            'election_type', pe.election_type, 'candidate_status', CASE WHEN pe.candidacy_status = 'considering' THEN 'likely' ELSE 'rumored' END,
                             'region', COALESCE(r.region, p.region), 'registration_closed_on', s.registration_closed_on),
         p.name || '（' || COALESCE(r.region, p.region, '') || ' ' || pe.election_id || ' ' || COALESCE(pe.election_type, '') || '）'
           || '還標著「' || CASE WHEN pe.candidacy_status = 'considering' THEN '可能參選' ELSE '傳聞參選' END || '」，'
           || '但登記已經在 ' || s.registration_closed_on::TEXT || ' 截止，這時候只有兩種可能：'
           || '**在登記名單上** → 用 correction 把 politician_elections.candidate_status 改成 registered（附登記名單網址）；'
           || '**不在名單上** → 改成 not_running（一樣附你查的那份名單，說明找過了沒有他）。'
           || '兩者都要附得出那份名單；查不到該縣市的登記名單就用 no_change 回報，不要用猜的把人留在「傳聞」。',
         ARRAY['該縣市選舉委員會官網的登記公告', 'cna.com.tw 登記參選名單', 'ltn.com.tw', 'udn.com'], 1, COALESCE(r.region, p.region)
  FROM politician_elections pe
  JOIN politicians p ON p.id = pe.politician_id
  LEFT JOIN regions r ON r.id = pe.region_id
  JOIN roster_check_scope s ON s.election_id = pe.election_id AND s.election_type = pe.election_type
  WHERE (pe.candidacy_status IS NULL OR pe.candidacy_status = 'considering')
    AND pe.id IN (SELECT substring(k from '[0-9]+$')::INTEGER FROM unnest(p_keys) k WHERE k ~ '^auto:candidate_status_stale:[0-9]+$')  -- [KEY]
    -- 登記截止之後才派：移到規則（activity_rules「raw:candidate_status_stale」：登記截止 +0 起，P2 20261008162000）；這裡不再比日期
$function$;

CREATE OR REPLACE FUNCTION dispatch_gap_recompute_not_running(p_keys TEXT[])
RETURNS TABLE(task_id text, task_type text, target jsonb, what_we_need text, hint_sources text[], reward integer, region text)
LANGUAGE sql STABLE AS $$
  SELECT 'auto:not_running_recheck:' || pe.id, 'not_running_recheck',
         jsonb_build_object('politician_election_id', pe.id, 'politician_id', p.id, 'name', p.name,
                            'election_id', pe.election_id, 'election_type', pe.election_type,
                            'region', COALESCE(r.region, p.region), 'source_note', pe.source_note,
                            'registration_closed_on', s.registration_closed_on),
         p.name || '（' || COALESCE(r.region, p.region, '') || ' ' || pe.election_id || ' ' || COALESCE(pe.election_type, '') || '）'
           || '被標成「不參選」，但沒有任何人對過官方登記名單——這一列多半是早期匯入時就這樣寫的。'
           || '**這個標記的代價很大**：標成不參選之後，這個人的政見、基本資料、參選來源、選舉結果四種缺口都不會再被派給任何人，所以它值得被核對一次。'
           || '登記已經在 ' || s.registration_closed_on::TEXT || ' 截止，名單現在查得到。請打開該縣市選舉委員會的登記公告（或媒體整理的完整登記名單）核對：'
           || '**他在名單上** → 用 correction 把 politician_elections.candidate_status 改成 registered，附那份名單；'
           || '**確實不在名單上** → 用 no_change 回報、outcome 填 confirmed，checked_urls 放你核對的那份名單（這時系統才會把這一列標成已核對，不再重派）；'
           || '**找不到該縣市的名單** → no_change 但 outcome 填 unreachable 或 not_found，那不會把它標成已核對，過幾天換人再試。'
           || 'target.source_note 是這一列的匯入來歷，僅供參考——實測很多寫著「可能再次挑戰」卻被標成不參選，不要拿它當證據。',
         ARRAY['該縣市選舉委員會官網的登記公告', 'cna.com.tw 登記參選名單', 'ltn.com.tw', 'udn.com'],
         2, COALESCE(r.region, p.region)
  FROM politician_elections pe
  JOIN politicians p ON p.id = pe.politician_id AND p.merged_into IS NULL
  LEFT JOIN regions r ON r.id = pe.region_id
  JOIN roster_check_scope s ON s.election_id = pe.election_id AND s.election_type = pe.election_type
  JOIN elections e ON e.id = pe.election_id
  WHERE pe.candidacy_status = 'withdrawn'
    AND pe.id IN (SELECT substring(k from '[0-9]+$')::INTEGER FROM unnest(p_keys) k WHERE k ~ '^auto:not_running_recheck:[0-9]+$')  -- [KEY]
    -- 登記截止之後、投票日當天（含）之前才派：移到規則（activity_rules「not_running」：登記截止 +0 起、投票日 +0 止，P2 20261008161000）；這裡不再比日期
    AND pe.verified IS NOT TRUE
    -- 退選前有沒有登記（#345 後續，2026-10-06）：看不出來的由 contribution_auto_tasks_withdrawn_filing 派（同一份名冊一起問）；
    -- 登記後退選的本來就在名冊上，再問「在不在名冊上」會把退選改回已登記；代理照名冊查過、交更正補上這一欄的，等於核對過名冊
    AND NOT (pe.candidacy_status = 'withdrawn' AND pe.withdrawn_after_filing IS NULL)
    AND pe.withdrawn_after_filing IS NOT TRUE
    AND NOT EXISTS (SELECT 1 FROM edit_history h
                     WHERE h.table_name = 'politician_elections' AND h.record_id = pe.id::TEXT
                       AND h.field = 'withdrawn_after_filing' AND h.reverted_at IS NULL)
$$;

CREATE OR REPLACE FUNCTION dispatch_gap_recompute_mayor_policies(p_keys TEXT[])
RETURNS TABLE (task_id TEXT, task_type TEXT, target JSONB, what_we_need TEXT, hint_sources TEXT[], reward INTEGER, region TEXT)
LANGUAGE sql STABLE AS $$
  -- 等票中的當屆政見提交數：整張 contributions 掃一次、依人物分組；原本每位候選人各掃一次（payload 沒有索引，每次約 3 毫秒）
  WITH cur AS MATERIALIZED (
    -- 當屆＝下一場還沒投票的定期選舉（都投完了就是最近投完的那一場）；由 elections 決定（campaign_election_id），不再寫死年份
    SELECT ce.id, election_year_text(ce.id) AS year FROM (SELECT campaign_election_id() AS id) ce
  ),
  -- 職位與「幾筆算夠」讀規則 mayor_policies 的 params（election_types、max_policies；跟日本站同名），主控台可改
  cfg AS MATERIALIZED (
    SELECT (r.params->>'max_policies')::INTEGER AS max_policies,
           ARRAY(SELECT jsonb_array_elements_text(r.params->'election_types')) AS election_types
      FROM activity_rules r
     WHERE r.activity = 'mayor_policies' AND r.priority IS NULL
     ORDER BY r.enabled DESC, r.id LIMIT 1  -- 停用了也照算（窗口由總表關，缺口收回記 window）
  ),
  queued_by AS MATERIALIZED (
    SELECT c.payload->>'politician_id' AS pid, COUNT(*) AS n FROM contributions c
     WHERE c.contribution_type = 'policy' AND c.status IN ('pending', 'verified')
       AND c.payload->>'politician_id' IS NOT NULL
       AND COALESCE(NULLIF(c.payload->>'election_id', ''), (SELECT cur.id::TEXT FROM cur)) = (SELECT cur.id::TEXT FROM cur)
     GROUP BY 1
  ),
  m AS MATERIALIZED (
    SELECT p.id, p.name, p.party, p.region,
           (SELECT pe.election_type FROM politician_elections pe
             WHERE pe.politician_id = p.id AND pe.election_id = (SELECT cur.id FROM cur)
               AND pe.election_type = ANY ((SELECT cfg.election_types FROM cfg)::TEXT[]) AND pe.candidacy_status IN ('declared', 'filed')
             ORDER BY pe.id LIMIT 1) AS etype,
           (SELECT COUNT(*) FROM policies pl WHERE pl.politician_id = p.id AND pl.removed_at IS NULL) AS n_all,
           (SELECT COUNT(*) FROM policies pl WHERE pl.politician_id = p.id AND pl.removed_at IS NULL AND pl.election_id = (SELECT cur.id FROM cur) AND is_campaign_pledge(pl.status::TEXT, pl.origin)) AS n_cur,
           COALESCE((SELECT qb.n FROM queued_by qb WHERE qb.pid = p.id::TEXT), 0) AS queued,
           (SELECT string_agg(DISTINCT pl.category, '、') FROM policies pl
             WHERE pl.politician_id = p.id AND pl.removed_at IS NULL AND pl.election_id = (SELECT cur.id FROM cur) AND pl.category IS NOT NULL) AS cats
    FROM politicians p
    WHERE p.merged_into IS NULL
      AND p.id IN (SELECT substring(k from '[0-9a-fA-F-]{36}$')::UUID FROM unnest(p_keys) k WHERE k ~ '^auto:policy_missing:[0-9a-fA-F-]{36}$')  -- [KEY]
      -- is_2026_mayor_candidate(p.id) 的本體原樣寫在這裡：當純量函式逐人呼叫要掃全部人物（約 1.6 萬次），寫成 EXISTS 才會變成半連接
      AND EXISTS (SELECT 1 FROM politician_elections pe
                   WHERE pe.politician_id = p.id
                     AND pe.election_id = (SELECT cur.id FROM cur) AND pe.election_type = ANY ((SELECT cfg.election_types FROM cfg)::TEXT[])
                     AND pe.candidacy_status IN ('declared', 'filed'))
  )
  SELECT 'auto:policy_missing:' || m.id, 'policy_missing',
         jsonb_build_object('politician_id', m.id, 'name', m.name, 'party', m.party, 'region', m.region,
                            'election_id', cur.id, 'election_type', m.etype,
                            'policies_now', m.n_cur, 'policies_other_terms', m.n_all - m.n_cur, 'queued', m.queued,
                            'categories_now', m.cats),
         m.name || '（' || COALESCE(m.region, '') || ' ' || cur.year || ' ' || m.etype || '候選人）**' || cur.year || ' 這一屆**的政見只有 ' || m.n_cur || ' 筆' ||
           CASE WHEN m.queued > 0 THEN '（另有 ' || m.queued || ' 筆還在等票）' ELSE '' END ||
           CASE WHEN m.n_all - m.n_cur > 0 THEN '；另外 ' || (m.n_all - m.n_cur) || ' 筆是過去任期或上屆的，不算這屆' ELSE '' END ||
           CASE WHEN m.cats IS NOT NULL THEN '。這屆已有的類別：' || m.cats ELSE '' END ||
           '。' || array_to_string(cfg.election_types, '、') || '是網站的主要內容，請補這一屆的政見：找有出處的具體 ' || cur.year || ' 競選政見，最多 ' || cfg.max_policies || ' 筆、每筆一個 policy 型別、各附自己的出處，election_id 填 ' || cur.id || '，優先補還沒有的類別。' ||
           '先看 current.queued_policies 與既有政見，已經有的不要重複交；現任者任內的施政、上屆的承諾不是這屆的政見，不要當 ' || cur.year || ' 交。' ||
           '找到幾筆交幾筆，不要為了湊數交口號、願景或個人表態。',
         ARRAY['候選人官網／官方社群的政見頁', 'cec.gov.tw 選舉公報', 'cna.com.tw', 'pts.org.tw'], 2, m.region
  FROM m CROSS JOIN cur CROSS JOIN cfg
  WHERE m.n_all > 0                 -- 總數 0 筆的由 raw 臂派，不重複
    AND m.n_cur + m.queued < cfg.max_policies
$$;

-- ------------------------------------------------------------
-- 2. contribution_auto_tasks_raw()：以 20261130105000 版為底，再加兩個 live 守門（[LIVE-GUARD]，現共六個）
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION contribution_auto_tasks_raw()
 RETURNS TABLE(task_id text, task_type text, target jsonb, what_we_need text, hint_sources text[], reward integer, region text)
 LANGUAGE sql
 STABLE
AS $function$
  WITH cur AS MATERIALIZED (
    -- 當屆＝下一場還沒投票的定期選舉（都投完了就是最近投完的那一場）；由 elections 決定（campaign_election_id），不再寫死年份
    SELECT ce.id, election_year_text(ce.id) AS year FROM (SELECT campaign_election_id() AS id) ce
  ),
  -- 規則 mayor_policies 的職位（縣市長）已有政見的人由 mayor_policies 臂派（同一個 task_id），這裡不重複（原本靠「名下 0 筆政見」自然分開）
  mcfg AS MATERIALIZED (
    SELECT ARRAY(SELECT jsonb_array_elements_text(r.params->'election_types')) AS election_types
      FROM activity_rules r
     WHERE r.activity = 'mayor_policies' AND r.priority IS NULL
     ORDER BY r.enabled DESC, r.id LIMIT 1
  ),
  c_cur AS (
    SELECT cur.id AS eid, cur.year AS eyear, p.id, p.name, p.party, p.birth_year, p.current_position, p.avatar_url,
           COALESCE(r.region, p.region) AS region, pe.election_type, pe.candidacy_status AS cs, pe.source_note,
           -- candidate_status＝交件協議的詞（下面的任務說明與 target 用），由 candidacy_status 換算，不是舊欄位
           candidacy_protocol_status(pe.candidacy_status, candidacy_list_published(pe.election_id, pe.election_type, CURRENT_DATE)) AS candidate_status
    FROM politician_elections pe
    JOIN politicians p ON p.id = pe.politician_id
    LEFT JOIN regions r ON r.id = pe.region_id
    JOIN cur ON cur.id = pe.election_id
    WHERE pe.candidacy_status IS DISTINCT FROM 'withdrawn'
  ),
  ours AS (
    SELECT pe.election_id, pe.election_type, COALESCE(r.region, p.region) AS region, COUNT(*) AS n,
           -- 名單缺口用：名冊內人數＝排除 considering（可能參選）與 withdrawn（退選），其餘都算——已登記、已表態，選後的當選／落選也算（只算 filed、declared 的話，選後人數歸零、缺口永遠成立）
           COUNT(*) FILTER (WHERE COALESCE(pe.candidacy_status, '') NOT IN ('considering', 'withdrawn')) AS n_listed
    FROM politician_elections pe
    JOIN politicians p ON p.id = pe.politician_id
    LEFT JOIN regions r ON r.id = pe.region_id
    WHERE pe.candidacy_status IS DISTINCT FROM 'withdrawn'
    GROUP BY 1, 2, 3
  ),
  -- 登記後才退選的人（withdrawn_after_filing 為真）：他們在中選會登記名冊上，但 ours 不收退選的，名冊人數比我們的名冊內人數多出這幾位
  filed_out AS (
    SELECT pe.election_id, pe.election_type, COALESCE(r.region, p.region) AS region, COUNT(*) AS n_filed_out
    FROM politician_elections pe
    JOIN politicians p ON p.id = pe.politician_id
    LEFT JOIN regions r ON r.id = pe.region_id
    WHERE pe.candidacy_status = 'withdrawn' AND pe.withdrawn_after_filing IS TRUE
    GROUP BY 1, 2, 3
  )
  SELECT 'auto:policy_missing:' || c.id, 'policy_missing',
         jsonb_build_object('politician_id', c.id, 'name', c.name, 'party', c.party, 'region', c.region, 'election_id', c.eid, 'election_type', c.election_type),
         c.name || '（' || COALESCE(c.region, '') || ' ' || c.eyear || ' ' || COALESCE(c.election_type, '') || '候選人）目前沒有 ' || c.eyear || ' 這一屆的承諾（候選人在 ' || c.eyear || ' 選舉前提出的政見）' ||
           CASE WHEN EXISTS (SELECT 1 FROM policies pl WHERE pl.politician_id = c.id AND pl.removed_at IS NULL)
                THEN '；名下另有 ' || (SELECT COUNT(*) FROM policies pl WHERE pl.politician_id = c.id AND pl.removed_at IS NULL) || ' 筆過去任期或上屆的政見，不算這一屆'
                ELSE '，名下目前 0 筆政見' END ||
           '。請找該候選人有出處的 ' || c.eyear || ' 競選承諾，最多 5 筆、每筆一個 policy 型別、各附自己的出處，election_id 填 ' || c.eid || '；找到幾筆交幾筆，只找到 1 筆就交 1 筆，不要為了湊數交口號、願景或個人表態。先看 current.queued_policies，別人交了還在等票的不要再交。' ||
           '**這件任務只收 ' || c.eyear || ' 這一屆的承諾**：現任任期的施政、上屆或過去選舉的政見不是這一屆的承諾，不要拿來交（交了這件任務也不會結束）；找不到這一屆的承諾就用 no_change 回報你查了什麼',
         ARRAY['候選人官網／官方社群的政見頁', 'cec.gov.tw 選舉公報', 'cna.com.tw', 'pts.org.tw'], 1, c.region
  FROM c_cur c
  -- 缺口＝這個人沒有當屆（c.eid）的承諾（is_campaign_pledge）；原本是「名下完全沒有任何政見」，舊屆政見一進來缺口就消失（2026-10-19，#679）
  WHERE gap_arm_mode('raw:policy_missing') <> 'live'  -- [LIVE-GUARD]
    AND NOT EXISTS (SELECT 1 FROM policies pl WHERE pl.politician_id = c.id AND pl.removed_at IS NULL
                      AND pl.election_id = c.eid AND is_campaign_pledge(pl.status::TEXT, pl.origin))
    AND NOT (c.cs IN ('declared', 'filed') AND c.election_type = ANY ((SELECT mcfg.election_types FROM mcfg)::TEXT[])
             AND EXISTS (SELECT 1 FROM policies pl WHERE pl.politician_id = c.id AND pl.removed_at IS NULL))
  UNION ALL
  SELECT 'auto:profile_gap:' || c.id, 'profile_gap',
         jsonb_build_object('politician_id', c.id, 'name', c.name, 'party', c.party, 'region', c.region, 'election_id', c.eid,
           'missing', ARRAY_REMOVE(ARRAY[CASE WHEN c.birth_year IS NULL THEN 'birth_year' END, CASE WHEN current_position_missing(c.current_position) THEN 'current_position' END, CASE WHEN c.avatar_url IS NULL THEN 'avatar_url' END], NULL)),
         c.name || '（' || COALESCE(c.region, '') || '）缺 ' || array_to_string(ARRAY_REMOVE(ARRAY[CASE WHEN c.birth_year IS NULL THEN '出生年' END, CASE WHEN current_position_missing(c.current_position) THEN '現職' END, CASE WHEN c.avatar_url IS NULL THEN '官方照片網址' END], NULL), '、') || '，請用 politician 型別補（只補查得到的）',
         ARRAY['POST /functions/v1/fetch-cec-data {"queryName":"姓名"} ← 回歷屆參選，含出生年與政黨',
               '所屬機關官網（現職、官方照片）', 'ly.gov.tw 立委個人頁']
         -- ★ ipdb.tw：只在當屆（2026）村里長、鄉鎮市民代表、直轄市山地原住民區民代表多給一條（只給網域，不給路徑）
         || CASE WHEN c.eid = 2026 AND c.election_type IN ('村里長', '鄉鎮市民代表', '直轄市山地原住民區民代表')
                 THEN ARRAY['ipdb.tw（政精選，2026 候選人照片／號次）'] ELSE ARRAY[]::TEXT[] END, 1, c.region
  FROM c_cur c
  WHERE gap_arm_mode('raw:profile_gap') <> 'live'  -- [LIVE-GUARD]
    AND (c.birth_year IS NULL OR current_position_missing(c.current_position) OR c.avatar_url IS NULL)
  UNION ALL
  SELECT 'auto:policy_validity:' || pl.id, 'policy_validity',
         jsonb_build_object('policy_id', pl.id, 'policy_title', pl.title, 'politician_id', p.id, 'name', p.name, 'region', p.region),
         '「' || pl.title || '」（' || p.name || '）掛在政見底下，但我們沒有任何出處。'
           || '**先判斷它是不是政見**：政見是「當選後要做的具體事情」，看得出做什麼、給誰、做到什麼程度。'
           || '競選標語、團隊組成、行程、個人表態、選戰口號都不是政見（例如「母雞帶小雞」「溫暖創新的某某市」）。'
           || '不是政見就用 removal 型別回報（payload 帶 target_table: "policies"、target_id: 這筆政見的 id、reason ≥20 字寫清楚它是哪一類；需 3 票）；'
           || '是政見就找到原始出處，用 correction 型別補 policies.source_url。'
           || '兩邊都查不出來（找不到出處，也無法判定不是政見）就用 no_change 回報你查了什麼。',
         ARRAY['候選人官網政見頁', 'cna.com.tw', 'ltn.com.tw', 'udn.com'], 1, p.region
  FROM policies pl JOIN politicians p ON p.id = pl.politician_id
  WHERE gap_arm_mode('raw:policy_validity') <> 'live'  -- [LIVE-GUARD]
    AND pl.removed_at IS NULL AND NOT EXISTS (SELECT 1 FROM source_refs sr WHERE sr.target_table = 'policies' AND sr.target_id = pl.id::TEXT AND sr.role = 'primary')
  UNION ALL
  SELECT 'auto:progress_stale:' || pl.id, 'progress_stale',
         jsonb_build_object('policy_id', pl.id, 'policy_title', pl.title, 'status', pl.status::TEXT, 'progress', pl.progress,
                            'politician_id', p.id, 'name', p.name, 'region', p.region,
                            'election_id', pl.election_id, 'election_date', e.election_date),
         CASE WHEN pl.status::TEXT = 'Campaign Pledge' THEN
           '競選承諾「' || pl.title || '」（' || p.name || '）所屬的選舉已經在 ' || e.election_date::TEXT
             || ' 投票完畢，這筆卻還停在「競選承諾」。'
             || '**第一步先判斷它是不是政見**：標語、團隊組成、行程、個人表態不是政見，追不出進度也不該追——'
             || '那種用 removal 型別回報（需 3 票），不要為它補欄位。是政見才往下做：請先確認這個人有沒有當選：'
             || '當選就查這項承諾後來有沒有開始執行，用 policy_progress 型別把 status 改成 In Progress／Achieved／Stalled／Failed 並附上進度紀錄；'
             || '落選、或我們根本沒有他那場選舉的參選紀錄，就用 candidacy 型別補那場選舉的 election_result（附中選會網址）——補上之後這筆不會再派。'
             || '真的查不到後續，用 no_change 回報並說明你查了哪些來源。'
         ELSE
           '政見「' || pl.title || '」（' || p.name || '，' || pl.status::TEXT || '）超過 90 天沒有進度紀錄。'
             || '**第一步先判斷它是不是政見**：標語、行程、個人表態不是，那種用 removal 型別回報（需 3 票），不要補欄位。'
             || '是政見就請查施政報告、議會／立法院紀錄或新聞後用 policy_progress 型別回報。查證後確定近期真的沒有新進度，就用 no_change 回報——那也是成果，會讓這筆暫時不再派給別人'
         END,
         CASE WHEN pl.status::TEXT = 'Campaign Pledge'
              THEN ARRAY['POST /functions/v1/fetch-cec-data {"queryName":"姓名","electionId":年份} ← 查這個人那一屆選上了沒有',
                         '政見本身的 source_url', 'cna.com.tw', '該機關官網施政報告']
              ELSE ARRAY['縣市政府施政報告（*.gov.tw）', 'ly.gov.tw 議事錄', '議會官網', 'cna.com.tw'] END,
         1, p.region
  FROM policies pl
  JOIN politicians p ON p.id = pl.politician_id
  LEFT JOIN elections e ON e.id = pl.election_id
  WHERE pl.removed_at IS NULL
    AND pl.status::TEXT NOT IN ('Achieved', 'Failed')
    AND pl.last_updated < CURRENT_DATE - INTERVAL '90 days'
    AND NOT EXISTS (SELECT 1 FROM tracking_logs tl WHERE tl.policy_id = pl.id AND tl.date >= CURRENT_DATE - INTERVAL '90 days')
    -- 競選承諾要等那場選舉投票完，才問得出「兌現了嗎」。2026 投票日是 11-28，
    -- 現在問它「90 天沒有進度」，代理只能回 no_change。屆別空著的也一樣問不出來，
    -- 那些先由 policy_election_missing 把屆別補上，補完就會自己流回這裡。
    AND (pl.status::TEXT <> 'Campaign Pledge'
         OR (e.election_date IS NOT NULL AND e.election_date < CURRENT_DATE))
    -- 落選／退選的人的承諾永遠不會有進度，不要每 14 天再派一次
    AND NOT EXISTS (
      SELECT 1 FROM politician_elections pe
      WHERE pe.politician_id = pl.politician_id
        AND pe.election_id = pl.election_id
        AND pe.candidacy_status IN ('not_elected', 'withdrawn')
    )
  UNION ALL
  SELECT 'auto:candidacy_source_missing:' || c.id, 'candidacy_source_missing',
         jsonb_build_object('politician_id', c.id, 'name', c.name, 'party', c.party, 'region', c.region, 'election_id', c.eid, 'election_type', c.election_type, 'candidate_status', c.candidate_status),
         c.name || '（' || COALESCE(c.region, '') || ' ' || c.eyear || ' ' || COALESCE(c.election_type, '') || '，' || c.candidate_status || '）的參選紀錄沒有可查證的網址，請用 candidacy 型別附上中選會或媒體來源重送',
         ARRAY['POST /functions/v1/fetch-cec-data {"queryName":"姓名"} ← 已投票的屆別查得到；' || c.eyear || ' 尚未公告',
               '該縣市選舉委員會官網（' || c.eyear || ' 登記名單）', 'cna.com.tw 登記參選名單'], 1, c.region
  FROM c_cur c
  WHERE gap_arm_mode('raw:candidacy_source_missing') <> 'live'  -- [LIVE-GUARD]
    AND (c.source_note IS NULL OR c.source_note !~ 'https?://')
  UNION ALL
  SELECT 'auto:roster_check:' || s.election_id || ':' || l.name || ':' || s.election_type,
         'roster_check',
         jsonb_build_object('election_id', s.election_id, 'region', l.name, 'election_type', s.election_type,
                            'ours_count', COALESCE(o.n, 0), 'last_checked', rc.last_checked,
                            'last_failed_attempt', rc.last_attempt_without_count,
                            'list_announced_on', s.list_announced_on,
                            'official_list_published', CURRENT_DATE >= s.list_announced_on,
                            'reconcile', rr.u),
         l.name || ' ' || s.election_id || ' ' || s.election_type
           || ' 的名單需要清查。把該縣市這個選舉的參選人名單全部列出來，跟我們現有的比對；我們目前有 '
           || COALESCE(o.n, 0) || ' 筆。名單上有、我們沒有的，每一位用 candidacy 型別補一筆。'
           || roster_reconcile_text(rr.u)
           -- 名單分兩個階段，講清楚現在該補哪一種，否則兩個階段的資料會混在一起
           || CASE WHEN CURRENT_DATE >= s.list_announced_on THEN
                '【現在是審定名單階段】官方候選人名單已於 ' || s.list_announced_on::TEXT
                  || ' 公告，請以公告名單為準：candidacy 的 candidate_status 填 qualified（名單上的人；confirmed 只表示表態參選），查得到號次就一起附上。'
              ELSE
                '【現在是登記階段】'
                  -- 時程句（登記截止、名單公告、資格審查、抽號次）：日期都讀 roster_check_scope，過了日期的不再出現
                  || roster_schedule_text(s.registration_closed_on, s.list_announced_on, s.municipal_mayor_list_on,
                                          s.qualification_review_by, s.ballot_draw_on)
                  || '所以現在補的是「已登記」而不是「已審定」：candidacy 的 candidate_status 填 registered，不要填 confirmed'
                  -- 號次要等抽籤日之後才有；抽完了就不再說「還沒有號次可填」
                  || CASE WHEN s.ballot_draw_on IS NULL OR s.ballot_draw_on >= CURRENT_DATE THEN '，也還沒有號次可填' ELSE '' END
                  || '。'
                  || '另外，登記已經截止，所以我們資料裡還標著 rumored（傳聞參選）或 likely（可能參選）的人，只要不在登記名單上就是沒登記：請用 correction 把他那筆的 candidate_status 改成 not_running。'
              END
           || '最後用 roster_check 型別回報這次清查（名單上共幾人、我們幾人、你補了幾筆），那筆回報會把這個縣市標記為已清查。'
           -- 前一位代理查不到時，明講不要再去 db.cec.gov.tw：那是舊版把它排在第一個
           -- 造成的，43 個縣市一次都沒清查成功過，不寫清楚下一位會重蹈同一條死路。
           || CASE WHEN rc.last_attempt_without_count IS NOT NULL
                   THEN '注意：前一位代理回報查不到官方名單（見 target.last_failed_attempt）。'
                        || '請不要再去 db.cec.gov.tw 找——那是選舉結果資料庫，它自己標明「投票後 7 日內更新」，'
                        || election_year_text(s.election_id) || ' 的資料要等 ' || to_char((SELECT e.election_date + 7 FROM elections e WHERE e.id = s.election_id), 'FMMM') || ' 月才會進去。改從該縣市選舉委員會官網的登記公告、或媒體的登記名單彙整下手。'
                   ELSE '' END
           || '查不到名單就不要猜：用 roster_check 回報並把 cec_count 留空，在 note 說明你查了哪些網址——那筆不會把縣市標記為已清查，只會讓它隔天再派。',
         CASE WHEN CURRENT_DATE >= s.list_announced_on
              THEN ARRAY['該縣市選舉委員會官網的候選人名單公告', 'bulletin.cec.gov.tw 選舉公報', 'web.cec.gov.tw 中選會公告', 'cna.com.tw 候選人名單彙整']
              ELSE ARRAY['該縣市選舉委員會官網的登記公告', 'web.cec.gov.tw 中選會新聞稿', 'cna.com.tw 登記參選名單彙整', 'ltn.com.tw／udn.com 登記名單'] END,
         2, l.name
  FROM roster_check_scope s
  CROSS JOIN locations l
  LEFT JOIN ours o ON o.election_id = s.election_id AND o.election_type = s.election_type AND o.region = l.name
  LEFT JOIN filed_out fo ON fo.election_id = s.election_id AND fo.election_type = s.election_type AND fo.region = l.name
  -- 名冊對帳（roster_reconcile_units；沒有資料＝NULL＝照舊派）
  LEFT JOIN LATERAL (SELECT roster_reconcile_unit(s.election_id, s.election_type, l.name) AS u) rr ON TRUE
  LEFT JOIN LATERAL (
    -- 兩個時鐘：真的清查完的（cec_count 有值）壓 recheck_days；
    -- 只是試過沒找到的壓 roster_attempt_cooldown_days
    SELECT MAX(checked_at) FILTER (WHERE cec_count IS NOT NULL) AS last_checked,
           MAX(checked_at) FILTER (WHERE cec_count IS NULL)     AS last_attempt_without_count,
           -- 最近一次真的清查（cec_count 有值）回報的中選會人數
           (array_agg(cec_count ORDER BY checked_at DESC, id DESC) FILTER (WHERE cec_count IS NOT NULL))[1] AS last_cec_count
    FROM roster_checks x
    WHERE x.election_id = s.election_id AND x.region = l.name AND x.election_type = s.election_type
  ) rc ON TRUE
  WHERE s.enabled
    -- 最近一次回報的 cec_count 比我們現在的名冊內人數多＝缺口還在：不套 recheck_days，繼續派；落差為 0（或我們比較多）才套
    AND (rc.last_checked IS NULL
         -- 登記後才退選的人在名冊上、不在我們的名冊內人數裡：回報的名冊人數先扣掉他們再比（不扣，名冊 88 位、我們 86 位加 2 位登記後退選，會永遠派下去）
         OR COALESCE(rc.last_cec_count, 0) - COALESCE(fo.n_filed_out, 0) > COALESCE(o.n_listed, 0)
         OR rc.last_checked < now() - (s.recheck_days || ' days')::INTERVAL)
    AND (rc.last_attempt_without_count IS NULL
         OR rc.last_attempt_without_count < now() - (roster_attempt_cooldown_days() || ' days')::INTERVAL)
    -- 名冊對帳：登記彙總表有的單位，只在有「系統對不上」的人時才派（唯一對上的由系統建）；沒有對帳資料的單位照舊派
    AND (rr.u IS NULL OR (rr.u->>'needs_agent')::BOOLEAN)
  UNION ALL
  SELECT 'auto:policy_election_missing:' || pl.id, 'policy_election_missing',
         jsonb_build_object('policy_id', pl.id, 'policy_title', pl.title, 'politician_id', p.id, 'name', p.name, 'region', p.region,
                            'status', pl.status::TEXT, 'proposed_date', pl.proposed_date, 'source_url', policy_primary_url(pl.id)),
         '政見「' || pl.title || '」（' || p.name || '）沒有標所屬屆別，網站上顯示成「未標註屆別」。'
           || '**第一步先判斷它是不是政見**：標語、團隊組成、行程、個人表態不是政見，那種用 removal 型別回報（需 3 票），不要補屆別。'
           || '是政見就請打開它的來源網址，確認這是哪一場選舉的承諾（或哪一個任期內的施政），'
           || '再用 correction 型別把 policies.election_id 改成該選舉的年份（' || regular_election_years_text() || '）。'
           || '判斷依據是來源本身：競選承諾看那場選舉的年份，施政進度看講話當下的任期。'
           || '來源沒寫清楚、或那個人同時參選過多屆分不出來，就不要猜——用 no_change 回報並說明你查了什麼。',
         ARRAY['政見本身的 source_url', 'cec.gov.tw 選舉公報', '候選人官網政見頁', 'cna.com.tw'], 1, p.region
  FROM policies pl JOIN politicians p ON p.id = pl.politician_id
  WHERE gap_arm_mode('raw:policy_election_missing') <> 'live'  -- [LIVE-GUARD]
    AND pl.removed_at IS NULL AND pl.election_id IS NULL
  UNION ALL
  -- 登記截止之後還標著「傳聞參選」「可能參選」的，一定有結論：不是在登記名單上，就是沒登記。
  -- 這條規則原本只寫在 roster_check 的敘述裡，而名單清查一直清不動（全國性結構化名單要等 11-17
  -- 公告才有），所以 63 筆就這樣掛著。2026-09-17：「傳聞的參選人在名單出來之後，
  -- 他就應該要被確認下來」——拆成一筆一個任務，各自派出去。
  SELECT 'auto:candidate_status_stale:' || pe.id, 'candidate_status_stale',
         jsonb_build_object('politician_id', p.id, 'name', p.name, 'election_id', pe.election_id,
                            'election_type', pe.election_type, 'candidate_status', CASE WHEN pe.candidacy_status = 'considering' THEN 'likely' ELSE 'rumored' END,
                             'region', COALESCE(r.region, p.region), 'registration_closed_on', s.registration_closed_on),
         p.name || '（' || COALESCE(r.region, p.region, '') || ' ' || pe.election_id || ' ' || COALESCE(pe.election_type, '') || '）'
           || '還標著「' || CASE WHEN pe.candidacy_status = 'considering' THEN '可能參選' ELSE '傳聞參選' END || '」，'
           || '但登記已經在 ' || s.registration_closed_on::TEXT || ' 截止，這時候只有兩種可能：'
           || '**在登記名單上** → 用 correction 把 politician_elections.candidate_status 改成 registered（附登記名單網址）；'
           || '**不在名單上** → 改成 not_running（一樣附你查的那份名單，說明找過了沒有他）。'
           || '兩者都要附得出那份名單；查不到該縣市的登記名單就用 no_change 回報，不要用猜的把人留在「傳聞」。',
         ARRAY['該縣市選舉委員會官網的登記公告', 'cna.com.tw 登記參選名單', 'ltn.com.tw', 'udn.com'], 1, COALESCE(r.region, p.region)
  FROM politician_elections pe
  JOIN politicians p ON p.id = pe.politician_id
  LEFT JOIN regions r ON r.id = pe.region_id
  JOIN roster_check_scope s ON s.election_id = pe.election_id AND s.election_type = pe.election_type
  WHERE gap_arm_mode('raw:candidate_status_stale') <> 'live'  -- [LIVE-GUARD]
    AND (pe.candidacy_status IS NULL OR pe.candidacy_status = 'considering')
    -- 登記截止之後才派：移到規則（activity_rules「raw:candidate_status_stale」：登記截止 +0 起，P2 20261008162000）；這裡不再比日期
$function$;

-- ------------------------------------------------------------
-- 3. 登記四支臂（整表版、按鍵版與鍵規則）；單位鍵＝task_id，dispatch_gap_scope_key 預設分支就是它
-- ------------------------------------------------------------
INSERT INTO dispatch_gap_arm_keys (arm, full_fn, recompute_fn, key_expr_desc, key_example) VALUES
  ('raw:candidacy_source_missing', 'dispatch_gap_full_raw_candidacy_source_missing()', 'dispatch_gap_recompute_raw_candidacy_source_missing(text[])',
   '參選紀錄沒有可查證的網址（當屆、非退選、來源說明沒有網址）：gap_key＝task_id（auto:candidacy_source_missing:<人物 id>）；scope_key＝task_id。事件來源：politician_elections（當屆、參選狀態、職位、縣市、來源說明）、politicians（name、party、region）、regions.region、elections、election_milestones（list_published）、日期翻轉。',
   'auto:candidacy_source_missing:6f1c… → auto:candidacy_source_missing:6f1c…'),
  ('raw:candidate_status_stale', 'dispatch_gap_full_raw_candidate_status_stale()', 'dispatch_gap_recompute_raw_candidate_status_stale(text[])',
   '參選狀態還是空白或可能參選、登記已截止：gap_key＝task_id（auto:candidate_status_stale:<參選紀錄 id>）；scope_key＝task_id。事件來源：politician_elections（參選狀態、職位、縣市）、politicians（name、region）、regions.region、roster_check_scope（登記截止日與範圍）。',
   'auto:candidate_status_stale:123 → auto:candidate_status_stale:123'),
  ('not_running', 'contribution_auto_tasks_not_running()', 'dispatch_gap_recompute_not_running(text[])',
   '被標成不參選、沒人對過登記名單：gap_key＝task_id（auto:not_running_recheck:<參選紀錄 id>）；scope_key＝task_id。事件來源：politician_elections（退選、verified、withdrawn_after_filing、來源說明、職位、縣市）、politicians（name、region、merged_into）、regions.region、roster_check_scope、edit_history（參選紀錄的 withdrawn_after_filing 欄）。',
   'auto:not_running_recheck:123 → auto:not_running_recheck:123'),
  ('mayor_policies', 'contribution_auto_tasks_mayor_policies()', 'dispatch_gap_recompute_mayor_policies(text[])',
   '當屆縣市長類候選人的當屆政見（含等票）少於規則的件數：gap_key＝task_id（auto:policy_missing:<人物 id>，與 raw:policy_missing 同號、各自登記）；scope_key＝task_id。事件來源：policies（該人名下）、contributions（政見型別、pending／verified、payload 的人物）、politician_elections（當屆縣市長類）、politicians、elections、activity_rules（mayor_policies）、日期翻轉。',
   'auto:policy_missing:6f1c… → auto:policy_missing:6f1c…')
ON CONFLICT (arm) DO UPDATE SET full_fn = EXCLUDED.full_fn, recompute_fn = EXCLUDED.recompute_fn,
  key_expr_desc = EXCLUDED.key_expr_desc, key_example = EXCLUDED.key_example;

REVOKE ALL ON FUNCTION dispatch_gap_full_raw_candidacy_source_missing() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION dispatch_gap_recompute_raw_candidacy_source_missing(TEXT[]) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION dispatch_gap_full_raw_candidate_status_stale() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION dispatch_gap_recompute_raw_candidate_status_stale(TEXT[]) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION dispatch_gap_recompute_not_running(TEXT[]) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION dispatch_gap_recompute_mayor_policies(TEXT[]) FROM PUBLIC, anon, authenticated;
COMMENT ON FUNCTION dispatch_gap_full_raw_candidacy_source_missing() IS '20261130190000：raw:candidacy_source_missing 的整表版（原 contribution_auto_tasks_raw 該段 SELECT 的獨立複本），對帳與整臂重算用。';
COMMENT ON FUNCTION dispatch_gap_recompute_raw_candidacy_source_missing(TEXT[]) IS '20261130190000：raw:candidacy_source_missing 的按鍵版（鍵＝task_id），本體同整表版、只多一行 [KEY] 鍵過濾。';
COMMENT ON FUNCTION dispatch_gap_full_raw_candidate_status_stale() IS '20261130190000：raw:candidate_status_stale 的整表版（原 contribution_auto_tasks_raw 該段 SELECT 的獨立複本），對帳與整臂重算用。';
COMMENT ON FUNCTION dispatch_gap_recompute_raw_candidate_status_stale(TEXT[]) IS '20261130190000：raw:candidate_status_stale 的按鍵版（鍵＝task_id），本體同整表版、只多一行 [KEY] 鍵過濾。';
COMMENT ON FUNCTION dispatch_gap_recompute_not_running(TEXT[]) IS '20261130190000：not_running 的按鍵版（鍵＝task_id），本體同 contribution_auto_tasks_not_running()、只多一行 [KEY] 鍵過濾。';
COMMENT ON FUNCTION dispatch_gap_recompute_mayor_policies(TEXT[]) IS '20261130190000：mayor_policies 的按鍵版（鍵＝task_id），本體同 contribution_auto_tasks_mayor_policies()、只多一行 [KEY] 鍵過濾。';

-- ------------------------------------------------------------
-- 5. 觸發器函式 dispatch_gap_on_change_cb()：以 20261130105000 版為底，擴充四支新臂的來源（不另建函式）
--    入列單位（單位鍵＝task_id）：
--    · policies：原有三支；另外該人名下 mayor_policies（人物、移除、屆別、狀態、origin、類別變了；新舊兩個人物都入）
--    · politician_elections：當屆者入 profile_gap、policy_missing、mayor_policies（核心欄位變了）與 candidacy_source_missing（核心欄位或來源說明變了）；
--      參選狀態是空白或可能參選者入 candidate_status_stale（該筆）；退選者入 not_running（該筆；核心欄位、來源說明、核對旗標、登記後退選旗標任一變了）
--    · politicians：原有；另外 candidacy_source_missing、mayor_policies（有當屆參選紀錄）；姓名或縣市變了入他每一筆空白／可能參選的 candidate_status_stale；
--      姓名、縣市或併入別人變了入他每一筆退選的 not_running
--    · regions（region 欄改名）：原有兩支，加 candidacy_source_missing、candidate_status_stale、not_running 整臂（縣市名取自 regions；mayor_policies 用人物縣市，不入）
--    · elections：原有三支，加 candidacy_source_missing（名單已公告的判斷看投票日）、mayor_policies（當屆）整臂
--    · activity_rules（mayor_policies 那條）：policy_missing 與 mayor_policies 整臂
--    · roster_check_scope：candidate_status_stale、not_running 整臂（登記截止日、有沒有這個職位）
--    · election_milestones（list_published）：candidacy_source_missing 整臂（候選狀態詞 registered／qualified）
--    · contributions（政見型別、等票狀態；觸發器 WHEN 已限定）：payload 的人物入 mayor_policies
--    · edit_history（參選紀錄的 withdrawn_after_filing 欄，WHEN 已限定）：該筆參選紀錄入 not_running
--    不掛：politicians INSERT／DELETE、sources.url、等票交件的 payload 被改（見檔頭事件盲區）。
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
  v_core  BOOLEAN := true;
  v_src   BOOLEAN := false;
  v_nr    BOOLEAN := false;
  v_cols  TEXT[];
  v_cur   INTEGER;
  v_t     TEXT;
  v_name  BOOLEAN;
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
      IF NOT (v_pm OR v_pv OR v_pe OR v_mp) THEN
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

  ELSIF TG_TABLE_NAME = 'politicians' THEN
    -- 觸發器的 WHEN 已限定七個欄位真的變了；這裡只決定入哪些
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
    IF v_name OR (v_old -> 'merged_into' IS DISTINCT FROM v_new -> 'merged_into') THEN
      FOR v_t IN SELECT pe.id::TEXT FROM politician_elections pe
                  WHERE pe.politician_id = (v_row ->> 'id')::UUID AND pe.candidacy_status = 'withdrawn' LOOP
        PERFORM dispatch_gap_enqueue('not_running', 'auto:not_running_recheck:' || v_t, v_kind);
      END LOOP;
    END IF;

  ELSIF TG_TABLE_NAME = 'source_refs' THEN
    -- 觸發器的 WHEN 已限定政見的主要出處；更新時新舊兩邊的 target_id 都入
    FOR v_t IN SELECT DISTINCT x FROM unnest(ARRAY[v_new ->> 'target_id', v_old ->> 'target_id']) x
                WHERE x ~ '^[0-9a-fA-F-]{36}$' LOOP
      PERFORM dispatch_gap_enqueue('raw:policy_validity', 'auto:policy_validity:' || v_t, v_kind);
      PERFORM dispatch_gap_enqueue('raw:policy_election_missing', 'auto:policy_election_missing:' || v_t, v_kind);
    END LOOP;

  ELSIF TG_TABLE_NAME = 'elections' THEN
    PERFORM dispatch_gap_enqueue('raw:profile_gap', '*', v_kind);
    PERFORM dispatch_gap_enqueue('raw:policy_missing', '*', v_kind);
    PERFORM dispatch_gap_enqueue('raw:policy_election_missing', '*', v_kind);
    PERFORM dispatch_gap_enqueue('raw:candidacy_source_missing', '*', v_kind);
    PERFORM dispatch_gap_enqueue('mayor_policies', '*', v_kind);

  ELSIF TG_TABLE_NAME = 'regions' THEN
    PERFORM dispatch_gap_enqueue('raw:profile_gap', '*', v_kind);
    PERFORM dispatch_gap_enqueue('raw:policy_missing', '*', v_kind);
    PERFORM dispatch_gap_enqueue('raw:candidacy_source_missing', '*', v_kind);
    PERFORM dispatch_gap_enqueue('raw:candidate_status_stale', '*', v_kind);
    PERFORM dispatch_gap_enqueue('not_running', '*', v_kind);

  ELSIF TG_TABLE_NAME = 'activity_rules' THEN
    IF COALESCE(v_new ->> 'activity', '') = 'mayor_policies' OR COALESCE(v_old ->> 'activity', '') = 'mayor_policies' THEN
      PERFORM dispatch_gap_enqueue('raw:policy_missing', '*', 'config');
      PERFORM dispatch_gap_enqueue('mayor_policies', '*', 'config');
    END IF;

  ELSIF TG_TABLE_NAME = 'roster_check_scope' THEN
    PERFORM dispatch_gap_enqueue('raw:candidate_status_stale', '*', v_kind);
    PERFORM dispatch_gap_enqueue('not_running', '*', v_kind);

  ELSIF TG_TABLE_NAME = 'election_milestones' THEN
    IF COALESCE(v_new ->> 'kind', '') = 'list_published' OR COALESCE(v_old ->> 'kind', '') = 'list_published' THEN
      PERFORM dispatch_gap_enqueue('raw:candidacy_source_missing', '*', v_kind);
    END IF;

  ELSIF TG_TABLE_NAME = 'contributions' THEN
    -- 觸發器的 WHEN 已限定政見型別與等票狀態（pending／verified）；更新時新舊兩邊的人物都入
    FOR v_t IN SELECT DISTINCT x FROM unnest(ARRAY[v_new -> 'payload' ->> 'politician_id', v_old -> 'payload' ->> 'politician_id']) x
                WHERE x ~ '^[0-9a-fA-F-]{36}$' LOOP
      PERFORM dispatch_gap_enqueue('mayor_policies', 'auto:policy_missing:' || v_t, v_kind);
    END LOOP;

  ELSIF TG_TABLE_NAME = 'edit_history' THEN
    -- 觸發器的 WHEN 已限定參選紀錄的 withdrawn_after_filing 欄
    IF (v_row ->> 'record_id') ~ '^[0-9]+$' THEN
      PERFORM dispatch_gap_enqueue('not_running', 'auto:not_running_recheck:' || (v_row ->> 'record_id'), v_kind);
    END IF;
  END IF;
  RETURN NULL;
END;
$$;

COMMENT ON FUNCTION dispatch_gap_on_change_cb() IS '20261130190000：候選人基本檢查四支（第一批）加參選狀態過期、參選紀錄缺來源、退選未核對、縣市長政見件數偏少（第二批）的事件入列函式；鍵＝task_id。觸發器名稱 trg_dispatch_gap_cb_*。';
REVOKE ALL ON FUNCTION dispatch_gap_on_change_cb() FROM PUBLIC, anon, authenticated;

-- ------------------------------------------------------------
-- 6. 日期翻轉（以 20261130105000 版為底，多補兩支）：不新增排程，沿用既有 cron
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION dispatch_gap_date_flip_roster() RETURNS INTEGER
LANGUAGE plpgsql AS $$
DECLARE
  v_n INTEGER := 0;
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
    v_n := 1;
  END IF;
  IF EXISTS (SELECT 1 FROM roster_check_scope s WHERE s.list_announced_on BETWEEN CURRENT_DATE - 2 AND CURRENT_DATE + 1) THEN
    PERFORM dispatch_gap_enqueue_reg('raw:roster_check', '*', 'date_flip');
    PERFORM dispatch_gap_enqueue_reg('roster_villages', '*', 'date_flip');
    v_n := 1;
  END IF;
  -- >>> 第二批（20261130190000）：名單公告日（list_published 里程碑，含直轄市長那一列）前後，已登記的人的候選狀態詞 registered／qualified 翻面
  IF EXISTS (SELECT 1 FROM election_milestones_all m WHERE m.kind = 'list_published' AND m.on_date BETWEEN CURRENT_DATE - 2 AND CURRENT_DATE + 1) THEN
    PERFORM dispatch_gap_enqueue_reg('raw:candidacy_source_missing', '*', 'date_flip');
    v_n := 1;
  END IF;
  -- <<< 第二批
  RETURN v_n;
END;
$$;
COMMENT ON FUNCTION dispatch_gap_date_flip_roster() IS '20261130190000：投票日前後補名冊差異、補號次、應選名額、候選人基本檢查三支與第二批兩支（raw:candidacy_source_missing、mayor_policies）的整臂事件；名單公告日前後補 raw:roster_check、roster_villages，以及 list_published 里程碑前後補 raw:candidacy_source_missing（候選狀態詞翻面）。pg_cron dispatch-gap-date-flip-roster UTC 00:06 與 16:06 呼叫。';
REVOKE ALL ON FUNCTION dispatch_gap_date_flip_roster() FROM PUBLIC, anon, authenticated;

-- ------------------------------------------------------------
-- 7. 先對齊、再切 live、再檢查開著的列數＝對帳當下即時筆數（每支臂各自一段，不堆成一個大查詢）
-- ------------------------------------------------------------

DO $$
DECLARE
  v_arm  CONSTANT TEXT := 'raw:candidate_status_stale';
  v_run  dispatch_gap_reconcile_runs;
  v_open BIGINT;
BEGIN
  v_run := dispatch_gap_reconcile_arm(v_arm, true, 'reconcile', '0 seconds');
  PERFORM dispatch_gap_set_mode(v_arm, 'live', '2026-11-30 整批臂切 live 第二批；回滾：dispatch_gap_set_mode(''raw:candidate_status_stale'',''shadow'')');
  SELECT count(*) INTO v_open FROM dispatch_gaps g WHERE g.arm = v_arm AND g.closed_at IS NULL;
  IF v_open <> v_run.live_count THEN
    RAISE EXCEPTION '切 live 前對齊失敗：臂 % 常駐表開著 % 列，即時輸出 % 列', v_arm, v_open, v_run.live_count;
  END IF;
  RAISE NOTICE '切 live：臂 % 對齊前 missing=% extra=% changed=%，切換後開著 % 列', v_arm, v_run.missing, v_run.extra, v_run.changed, v_open;
END
$$;

DO $$
DECLARE
  v_arm  CONSTANT TEXT := 'raw:candidacy_source_missing';
  v_run  dispatch_gap_reconcile_runs;
  v_open BIGINT;
BEGIN
  v_run := dispatch_gap_reconcile_arm(v_arm, true, 'reconcile', '0 seconds');
  PERFORM dispatch_gap_set_mode(v_arm, 'live', '2026-11-30 整批臂切 live 第二批；回滾：dispatch_gap_set_mode(''raw:candidacy_source_missing'',''shadow'')');
  SELECT count(*) INTO v_open FROM dispatch_gaps g WHERE g.arm = v_arm AND g.closed_at IS NULL;
  IF v_open <> v_run.live_count THEN
    RAISE EXCEPTION '切 live 前對齊失敗：臂 % 常駐表開著 % 列，即時輸出 % 列', v_arm, v_open, v_run.live_count;
  END IF;
  RAISE NOTICE '切 live：臂 % 對齊前 missing=% extra=% changed=%，切換後開著 % 列', v_arm, v_run.missing, v_run.extra, v_run.changed, v_open;
END
$$;

DO $$
DECLARE
  v_arm  CONSTANT TEXT := 'not_running';
  v_run  dispatch_gap_reconcile_runs;
  v_open BIGINT;
BEGIN
  v_run := dispatch_gap_reconcile_arm(v_arm, true, 'reconcile', '0 seconds');
  PERFORM dispatch_gap_set_mode(v_arm, 'live', '2026-11-30 整批臂切 live 第二批；回滾：dispatch_gap_set_mode(''not_running'',''shadow'')');
  SELECT count(*) INTO v_open FROM dispatch_gaps g WHERE g.arm = v_arm AND g.closed_at IS NULL;
  IF v_open <> v_run.live_count THEN
    RAISE EXCEPTION '切 live 前對齊失敗：臂 % 常駐表開著 % 列，即時輸出 % 列', v_arm, v_open, v_run.live_count;
  END IF;
  RAISE NOTICE '切 live：臂 % 對齊前 missing=% extra=% changed=%，切換後開著 % 列', v_arm, v_run.missing, v_run.extra, v_run.changed, v_open;
END
$$;

DO $$
DECLARE
  v_arm  CONSTANT TEXT := 'mayor_policies';
  v_run  dispatch_gap_reconcile_runs;
  v_open BIGINT;
BEGIN
  v_run := dispatch_gap_reconcile_arm(v_arm, true, 'reconcile', '0 seconds');
  PERFORM dispatch_gap_set_mode(v_arm, 'live', '2026-11-30 整批臂切 live 第二批；回滾：dispatch_gap_set_mode(''mayor_policies'',''shadow'')');
  SELECT count(*) INTO v_open FROM dispatch_gaps g WHERE g.arm = v_arm AND g.closed_at IS NULL;
  IF v_open <> v_run.live_count THEN
    RAISE EXCEPTION '切 live 前對齊失敗：臂 % 常駐表開著 % 列，即時輸出 % 列', v_arm, v_open, v_run.live_count;
  END IF;
  RAISE NOTICE '切 live：臂 % 對齊前 missing=% extra=% changed=%，切換後開著 % 列', v_arm, v_run.missing, v_run.extra, v_run.changed, v_open;
END
$$;

-- ------------------------------------------------------------
-- 8. 自我檢查（觸發器之前做完，DDL 的表鎖到交易結束才放）：四支 live、函式在且登記、總表在 live 下跑得動
-- ------------------------------------------------------------
DO $$
DECLARE
  v_arm  TEXT;
  v_rows BIGINT;
BEGIN
  IF (SELECT count(*) FROM dispatch_gap_arms a
       WHERE a.mode = 'live' AND a.arm IN ('raw:candidate_status_stale', 'raw:candidacy_source_missing', 'not_running', 'mayor_policies')) <> 4 THEN
    RAISE EXCEPTION '第二批：raw:candidate_status_stale／raw:candidacy_source_missing／not_running／mayor_policies 沒有全部切成 live';
  END IF;
  FOREACH v_arm IN ARRAY ARRAY['raw:candidate_status_stale', 'raw:candidacy_source_missing', 'not_running', 'mayor_policies'] LOOP
    IF EXISTS (SELECT 1 FROM dispatch_gap_arm_keys k
                WHERE k.arm = v_arm AND (k.recompute_fn IS NULL OR to_regprocedure(k.recompute_fn) IS NULL OR to_regprocedure(k.full_fn) IS NULL)) THEN
      RAISE EXCEPTION '第二批：臂 % 的按鍵版或整表版沒有登記或函式不存在', v_arm;
    END IF;
    IF NOT (v_arm = ANY (activity_arm_names())) THEN
      RAISE EXCEPTION '第二批：臂 % 不在 activity_arm_names()', v_arm;
    END IF;
  END LOOP;
  IF NOT dispatch_gap_events_enabled() OR NOT dispatch_gap_seed_drain_enabled() THEN
    RAISE EXCEPTION '第二批：事件與 seed drain 兩個開關都要是開';
  END IF;
  SELECT count(*) INTO v_rows FROM contribution_auto_tasks_arms();
  RAISE NOTICE '第二批切 live 後總表輸出 % 列', v_rows;
END
$$;

-- ------------------------------------------------------------
-- 9. 補整臂事件：對帳（上面）到掛上觸發器之間的變更會漏掉；第一輪 seed 開頭的 drain 整臂重算一次補齊（一次性）
-- ------------------------------------------------------------
SELECT dispatch_gap_enqueue('raw:candidate_status_stale', '*', 'migration');
SELECT dispatch_gap_enqueue('raw:candidacy_source_missing', '*', 'migration');
SELECT dispatch_gap_enqueue('not_running', '*', 'migration');
SELECT dispatch_gap_enqueue('mayor_policies', '*', 'migration');

-- ------------------------------------------------------------
-- 10. 觸發器（最後才掛；表鎖到交易結束）：低頻表先掛，寫入頻繁的表最後
--     既有三支（policies、politicians、politician_elections）重建：欄位清單變寬（category；merged_into；source_note、verified、withdrawn_after_filing）
-- ------------------------------------------------------------
DROP TRIGGER IF EXISTS trg_dispatch_gap_cb_roster_check_scope ON roster_check_scope;
CREATE TRIGGER trg_dispatch_gap_cb_roster_check_scope
  AFTER INSERT OR UPDATE OF election_id, election_type, registration_closed_on OR DELETE
  ON roster_check_scope FOR EACH ROW EXECUTE FUNCTION dispatch_gap_on_change_cb();

DROP TRIGGER IF EXISTS trg_dispatch_gap_cb_election_milestones ON election_milestones;
CREATE TRIGGER trg_dispatch_gap_cb_election_milestones
  AFTER INSERT OR UPDATE OF kind, election_type, on_date OR DELETE
  ON election_milestones FOR EACH ROW EXECUTE FUNCTION dispatch_gap_on_change_cb();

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
  AFTER INSERT OR UPDATE OF title, status, origin, proposed_date, election_id, politician_id, removed_at, category OR DELETE
  ON policies FOR EACH ROW EXECUTE FUNCTION dispatch_gap_on_change_cb();

DROP TRIGGER IF EXISTS trg_dispatch_gap_cb_contributions_ins ON contributions;
CREATE TRIGGER trg_dispatch_gap_cb_contributions_ins
  AFTER INSERT
  ON contributions FOR EACH ROW WHEN (NEW.contribution_type = 'policy' AND NEW.status IN ('pending', 'verified'))
  EXECUTE FUNCTION dispatch_gap_on_change_cb();
DROP TRIGGER IF EXISTS trg_dispatch_gap_cb_contributions_upd ON contributions;
CREATE TRIGGER trg_dispatch_gap_cb_contributions_upd
  AFTER UPDATE OF status
  ON contributions FOR EACH ROW WHEN (NEW.contribution_type = 'policy' AND (OLD.status IN ('pending', 'verified') OR NEW.status IN ('pending', 'verified'))
                                      AND OLD.status IS DISTINCT FROM NEW.status)
  EXECUTE FUNCTION dispatch_gap_on_change_cb();
DROP TRIGGER IF EXISTS trg_dispatch_gap_cb_contributions_del ON contributions;
CREATE TRIGGER trg_dispatch_gap_cb_contributions_del
  AFTER DELETE
  ON contributions FOR EACH ROW WHEN (OLD.contribution_type = 'policy' AND OLD.status IN ('pending', 'verified'))
  EXECUTE FUNCTION dispatch_gap_on_change_cb();

DROP TRIGGER IF EXISTS trg_dispatch_gap_cb_edit_history_ins ON edit_history;
CREATE TRIGGER trg_dispatch_gap_cb_edit_history_ins
  AFTER INSERT
  ON edit_history FOR EACH ROW WHEN (NEW.table_name = 'politician_elections' AND NEW.field = 'withdrawn_after_filing')
  EXECUTE FUNCTION dispatch_gap_on_change_cb();
DROP TRIGGER IF EXISTS trg_dispatch_gap_cb_edit_history_upd ON edit_history;
CREATE TRIGGER trg_dispatch_gap_cb_edit_history_upd
  AFTER UPDATE OF reverted_at
  ON edit_history FOR EACH ROW WHEN (NEW.table_name = 'politician_elections' AND NEW.field = 'withdrawn_after_filing'
                                     AND OLD.reverted_at IS DISTINCT FROM NEW.reverted_at)
  EXECUTE FUNCTION dispatch_gap_on_change_cb();
