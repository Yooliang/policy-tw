-- 派工臂事件驅動化 整批臂切 live 第一批：候選人基本檢查四支（2026-11-30）
--   raw:profile_gap（候選人基本資料缺口）、raw:policy_missing（候選人沒政見）、
--   raw:policy_validity（政見沒主要出處）、raw:policy_election_missing（政見沒掛屆別）
--
-- 理由：維護者 11-30 裁示「剩下的整批重算臂現在就切 live、不雙軌」，守門改用「同庫並排比對」（新舊兩版對同一份資料逐列相同，
--   見 supabase/functions/_shared/live-arms-batch1.test.ts）。一批合併、跑一輪重算確認秒數沒變差再合下一批。
--
-- 這四支原本是 contribution_auto_tasks_raw() 裡的四段 SELECT，每輪 seed 整批重算；它們的事件來源單純：
--   profile_gap、policy_missing 的鍵是人物（task_id 末段＝人物 id）：人物欄位、參選紀錄（當屆）、政見（名下）、縣市名稱、屆別、規則 mayor_policies。
--   policy_validity、policy_election_missing 的鍵是政見（task_id 末段＝政見 id）：政見欄位、主要出處、人物姓名與縣市、屆別（說明文字帶年份）。
--   四支都沒有「要整單位重算」的事件，所以整批切，沒有移出的。
--
-- 七處落地：
--   ① 總表分支：不用改。raw:* 的總表分支（20261128040000 的 raw CTE）本來就依 'raw:' || task_type 判 live，改讀 dispatch_gaps 開著的列。
--   ② 臂名清單：不用改。四支的臂名 raw:profile_gap 等本來就在 activity_arm_names()；窗口規則（activity_rules）一字不動，窗口仍在總表後段套用。
--   ③ 常駐缺口登記：dispatch_gap_arm_keys 登記四列（整表版 dispatch_gap_full_raw_*、按鍵版 dispatch_gap_recompute_raw_*）；
--      缺口鍵＝task_id、單位鍵＝task_id（dispatch_gap_scope_key 的預設分支，不用改）。
--   ④ 按鍵重算函式：dispatch_gap_recompute_raw_<臂>(text[])，本體與整表版逐字相同，只多一行「-- [KEY]」鍵過濾（守門測試把它拿掉後逐字比對整表版）。
--      整表版 dispatch_gap_full_raw_<臂>() 是原 raw 該段 SELECT 的獨立複本（雙軌比對、對帳、整臂事件用），
--      輸出與 raw 該段逐列相同（守門測試拿 20261115010000 的 raw 原文逐列比對）。
--   ⑤ 觸發器：新函式 dispatch_gap_on_change_cb()（不動既有 dispatch_gap_on_change），掛在 policies、politician_elections、politicians、
--      source_refs（三支）、elections、regions、activity_rules，名稱 trg_dispatch_gap_cb_*，見函式上方註解。
--   ⑥ 模式：遷移內每支先 dispatch_gap_reconcile_arm(臂, true, 'reconcile', '0 seconds') 把常駐表對齊即時輸出，再 dispatch_gap_set_mode(臂, 'live')，
--      並檢查開著的列數等於對帳當下的即時筆數。
--   ⑦ 日期翻轉：當屆選舉（campaign_election_id）在投票日隔天換屆，四支（policy_validity 除外）的內容整個換面。
--      不新增排程：dispatch_gap_date_flip_roster()（既有 cron 台北 00:06 與 08:06）在「投票日前後」那一段多補這三支的整臂事件。
--
-- 另外：contribution_auto_tasks_raw() 四個分支各加一個守門 gap_arm_mode('raw:<臂>') <> 'live'（標 [LIVE-GUARD]）。
--   原因：總表的 raw CTE 只是把 raw() 的輸出過濾掉 live 臂的列，但 raw() 整支照算；不加守門，切 live 省不到任何秒數。
--   守門是沒有欄位引用的條件，規劃器當成一次性條件，模式是 live 時該分支整段不執行（守門測試用 EXPLAIN 驗「never executed」）。
--   模式不是 live（shadow、off、回滾）時守門恆真，輸出與 20261115010000 版逐列相同。
--
-- 事件盲區（由每小時 :42 比對套用與每日 03:32 對帳兜底，最久 1 小時）：
--   · sources.url 被改（policy_primary_url 的來源網址，影響 policy_election_missing 的 target.source_url；source_refs 沒變所以沒有事件）
--   · 人物或政見被硬刪除連帶的級聯刪除（trigger 對級聯刪除也會觸發 policies／politician_elections 的 DELETE，這條其實有事件）；
--     politicians 本身的 INSERT／DELETE 不掛（新人物沒有參選紀錄就不在任何一支裡，參選紀錄自己會觸發）
--   · politician_elections 的 election_id 對當屆的判斷在入列當下做（campaign_election_id）；換屆日由 ⑦ 補整臂
--
-- 每日呼叫量變化：0（沒有新排程、沒有新對外呼叫；事件走既有 drain 與每小時比對）。
--
-- 效能（正式庫唯讀量測，見 PR 說明）：seed 單輪 raw() 目前探針約 1.15 秒（14,089 列），其中 profile_gap 約 1 萬列佔大宗；
--   切 live 後四個分支整段不跑，raw() 只剩 roster_check、progress_stale、candidacy_source_missing、candidate_status_stale 四段。
--   事件驅動成本：每筆政見／人物變動多 1～3 筆事件（同鍵未處理的只留一筆），drain 按鍵重算。
--
-- 回滾（互不依賴，下一輪 seed 生效；常駐表留著、事件照維護，所以隨時可再切回 live）：
--   SELECT dispatch_gap_set_mode('raw:profile_gap',            'shadow', '回滾');
--   SELECT dispatch_gap_set_mode('raw:policy_missing',         'shadow', '回滾');
--   SELECT dispatch_gap_set_mode('raw:policy_validity',        'shadow', '回滾');
--   SELECT dispatch_gap_set_mode('raw:policy_election_missing','shadow', '回滾');
--   （要完全退回即時算、不再維護常駐表：把 'shadow' 換成 'off'，再拿掉觸發器與函式：）
--   DROP TRIGGER IF EXISTS trg_dispatch_gap_cb_policies ON policies;  同樣 trg_dispatch_gap_cb_politician_elections／_politicians／
--     _source_refs_ins／_source_refs_upd／_source_refs_del／_elections／_regions／_activity_rules（各自掛在同名來源表上）；
--   DELETE FROM dispatch_gap_arm_keys WHERE arm IN ('raw:profile_gap','raw:policy_missing','raw:policy_validity','raw:policy_election_missing');
--   DROP FUNCTION dispatch_gap_on_change_cb(), 以及八支 dispatch_gap_full_raw_*()／dispatch_gap_recompute_raw_*(text[])（profile_gap、policy_missing、policy_validity、policy_election_missing）；
--   contribution_auto_tasks_raw() 重貼 20261115010000_profile_gap_hint_ipdb.sql 的定義（拿掉四個 [LIVE-GUARD]；留著也無害，守門在非 live 時恆真）；
--   dispatch_gap_date_flip_roster() 重貼 20261127093000_dispatch_gaps_phase2b.sql 的定義。
--
-- 風險：遷移內對帳每支約 0.1～1 秒（profile_gap 約 1 萬列最久）；第一輪 seed 開頭 drain 會處理補的整臂事件並套用一次（一次性，約一輪 tail）。
--   CREATE TRIGGER 取表鎖（SHARE ROW EXCLUSIVE）到交易結束，所以觸發器放在最後、自我檢查先做完；lock_timeout 10 秒，拿不到鎖整支失敗（重跑即可）。

SET LOCAL lock_timeout = '10s';
SET LOCAL statement_timeout = '300s';
SET LOCAL work_mem = '16MB';

-- ------------------------------------------------------------
-- 1. 四支臂的整表版與按鍵版（本體取自 20261115010000 的 contribution_auto_tasks_raw 該段 SELECT；
--    c_cur 拿掉四支都用不到的 candidate_status 與 source_note 兩欄，輸出不變）
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION dispatch_gap_full_raw_policy_missing()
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
           COALESCE(r.region, p.region) AS region, pe.election_type, pe.candidacy_status AS cs
    FROM politician_elections pe
    JOIN politicians p ON p.id = pe.politician_id
    LEFT JOIN regions r ON r.id = pe.region_id
    JOIN cur ON cur.id = pe.election_id
    WHERE pe.candidacy_status IS DISTINCT FROM 'withdrawn'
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
  WHERE NOT EXISTS (SELECT 1 FROM policies pl WHERE pl.politician_id = c.id AND pl.removed_at IS NULL
                      AND pl.election_id = c.eid AND is_campaign_pledge(pl.status::TEXT, pl.origin))
    AND NOT (c.cs IN ('declared', 'filed') AND c.election_type = ANY ((SELECT mcfg.election_types FROM mcfg)::TEXT[])
             AND EXISTS (SELECT 1 FROM policies pl WHERE pl.politician_id = c.id AND pl.removed_at IS NULL))
$function$;

CREATE OR REPLACE FUNCTION dispatch_gap_recompute_raw_policy_missing(p_keys TEXT[])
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
           COALESCE(r.region, p.region) AS region, pe.election_type, pe.candidacy_status AS cs
    FROM politician_elections pe
    JOIN politicians p ON p.id = pe.politician_id
    LEFT JOIN regions r ON r.id = pe.region_id
    JOIN cur ON cur.id = pe.election_id
    WHERE pe.candidacy_status IS DISTINCT FROM 'withdrawn'
      AND p.id IN (SELECT substring(k from '[0-9a-fA-F-]{36}$')::UUID FROM unnest(p_keys) k WHERE k ~ '^auto:policy_missing:[0-9a-fA-F-]{36}$')  -- [KEY]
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
  WHERE NOT EXISTS (SELECT 1 FROM policies pl WHERE pl.politician_id = c.id AND pl.removed_at IS NULL
                      AND pl.election_id = c.eid AND is_campaign_pledge(pl.status::TEXT, pl.origin))
    AND NOT (c.cs IN ('declared', 'filed') AND c.election_type = ANY ((SELECT mcfg.election_types FROM mcfg)::TEXT[])
             AND EXISTS (SELECT 1 FROM policies pl WHERE pl.politician_id = c.id AND pl.removed_at IS NULL))
$function$;

CREATE OR REPLACE FUNCTION dispatch_gap_full_raw_profile_gap()
 RETURNS TABLE(task_id text, task_type text, target jsonb, what_we_need text, hint_sources text[], reward integer, region text)
 LANGUAGE sql
 STABLE
AS $function$
  WITH cur AS MATERIALIZED (
    -- 當屆＝下一場還沒投票的定期選舉（都投完了就是最近投完的那一場）；由 elections 決定（campaign_election_id），不再寫死年份
    SELECT ce.id, election_year_text(ce.id) AS year FROM (SELECT campaign_election_id() AS id) ce
  ),
  c_cur AS (
    SELECT cur.id AS eid, cur.year AS eyear, p.id, p.name, p.party, p.birth_year, p.current_position, p.avatar_url,
           COALESCE(r.region, p.region) AS region, pe.election_type, pe.candidacy_status AS cs
    FROM politician_elections pe
    JOIN politicians p ON p.id = pe.politician_id
    LEFT JOIN regions r ON r.id = pe.region_id
    JOIN cur ON cur.id = pe.election_id
    WHERE pe.candidacy_status IS DISTINCT FROM 'withdrawn'
  )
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
  WHERE c.birth_year IS NULL OR current_position_missing(c.current_position) OR c.avatar_url IS NULL
$function$;

CREATE OR REPLACE FUNCTION dispatch_gap_recompute_raw_profile_gap(p_keys TEXT[])
 RETURNS TABLE(task_id text, task_type text, target jsonb, what_we_need text, hint_sources text[], reward integer, region text)
 LANGUAGE sql
 STABLE
AS $function$
  WITH cur AS MATERIALIZED (
    -- 當屆＝下一場還沒投票的定期選舉（都投完了就是最近投完的那一場）；由 elections 決定（campaign_election_id），不再寫死年份
    SELECT ce.id, election_year_text(ce.id) AS year FROM (SELECT campaign_election_id() AS id) ce
  ),
  c_cur AS (
    SELECT cur.id AS eid, cur.year AS eyear, p.id, p.name, p.party, p.birth_year, p.current_position, p.avatar_url,
           COALESCE(r.region, p.region) AS region, pe.election_type, pe.candidacy_status AS cs
    FROM politician_elections pe
    JOIN politicians p ON p.id = pe.politician_id
    LEFT JOIN regions r ON r.id = pe.region_id
    JOIN cur ON cur.id = pe.election_id
    WHERE pe.candidacy_status IS DISTINCT FROM 'withdrawn'
      AND p.id IN (SELECT substring(k from '[0-9a-fA-F-]{36}$')::UUID FROM unnest(p_keys) k WHERE k ~ '^auto:profile_gap:[0-9a-fA-F-]{36}$')  -- [KEY]
  )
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
  WHERE c.birth_year IS NULL OR current_position_missing(c.current_position) OR c.avatar_url IS NULL
$function$;

CREATE OR REPLACE FUNCTION dispatch_gap_full_raw_policy_validity()
 RETURNS TABLE(task_id text, task_type text, target jsonb, what_we_need text, hint_sources text[], reward integer, region text)
 LANGUAGE sql
 STABLE
AS $function$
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
  WHERE pl.removed_at IS NULL AND NOT EXISTS (SELECT 1 FROM source_refs sr WHERE sr.target_table = 'policies' AND sr.target_id = pl.id::TEXT AND sr.role = 'primary')
$function$;

CREATE OR REPLACE FUNCTION dispatch_gap_recompute_raw_policy_validity(p_keys TEXT[])
 RETURNS TABLE(task_id text, task_type text, target jsonb, what_we_need text, hint_sources text[], reward integer, region text)
 LANGUAGE sql
 STABLE
AS $function$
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
  WHERE pl.removed_at IS NULL AND NOT EXISTS (SELECT 1 FROM source_refs sr WHERE sr.target_table = 'policies' AND sr.target_id = pl.id::TEXT AND sr.role = 'primary')
    AND pl.id IN (SELECT substring(k from '[0-9a-fA-F-]{36}$')::UUID FROM unnest(p_keys) k WHERE k ~ '^auto:policy_validity:[0-9a-fA-F-]{36}$')  -- [KEY]
$function$;

CREATE OR REPLACE FUNCTION dispatch_gap_full_raw_policy_election_missing()
 RETURNS TABLE(task_id text, task_type text, target jsonb, what_we_need text, hint_sources text[], reward integer, region text)
 LANGUAGE sql
 STABLE
AS $function$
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
  WHERE pl.removed_at IS NULL AND pl.election_id IS NULL
$function$;

CREATE OR REPLACE FUNCTION dispatch_gap_recompute_raw_policy_election_missing(p_keys TEXT[])
 RETURNS TABLE(task_id text, task_type text, target jsonb, what_we_need text, hint_sources text[], reward integer, region text)
 LANGUAGE sql
 STABLE
AS $function$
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
  WHERE pl.removed_at IS NULL AND pl.election_id IS NULL
    AND pl.id IN (SELECT substring(k from '[0-9a-fA-F-]{36}$')::UUID FROM unnest(p_keys) k WHERE k ~ '^auto:policy_election_missing:[0-9a-fA-F-]{36}$')  -- [KEY]
$function$;


-- ------------------------------------------------------------
-- 2. contribution_auto_tasks_raw()：以 20261115010000 版為底，四個分支各加一個 live 守門（[LIVE-GUARD]）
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
  WHERE c.source_note IS NULL OR c.source_note !~ 'https?://'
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
  WHERE (pe.candidacy_status IS NULL OR pe.candidacy_status = 'considering')
    -- 登記截止之後才派：移到規則（activity_rules「raw:candidate_status_stale」：登記截止 +0 起，P2 20261008162000）；這裡不再比日期
$function$;

-- ------------------------------------------------------------
-- 3. 登記四支臂（整表版、按鍵版與鍵規則）；單位鍵＝task_id，dispatch_gap_scope_key 預設分支就是它
-- ------------------------------------------------------------
INSERT INTO dispatch_gap_arm_keys (arm, full_fn, recompute_fn, key_expr_desc, key_example) VALUES
  ('raw:profile_gap', 'dispatch_gap_full_raw_profile_gap()', 'dispatch_gap_recompute_raw_profile_gap(text[])',
   '候選人基本資料缺口（當屆參選紀錄、缺出生年／現職／照片）：gap_key＝task_id（auto:profile_gap:<人物 id>）；scope_key＝task_id。事件來源：politicians（name、party、region、birth_year、current_position、avatar_url）、politician_elections（當屆）、regions.region、elections、日期翻轉。',
   'auto:profile_gap:6f1c… → auto:profile_gap:6f1c…'),
  ('raw:policy_missing', 'dispatch_gap_full_raw_policy_missing()', 'dispatch_gap_recompute_raw_policy_missing(text[])',
   '候選人沒有當屆承諾：gap_key＝task_id（auto:policy_missing:<人物 id>）；scope_key＝task_id。事件來源：policies（該人名下，含 status、origin、election_id、removed_at）、politician_elections（當屆）、politicians、regions.region、elections、activity_rules（mayor_policies）、日期翻轉。',
   'auto:policy_missing:6f1c… → auto:policy_missing:6f1c…'),
  ('raw:policy_validity', 'dispatch_gap_full_raw_policy_validity()', 'dispatch_gap_recompute_raw_policy_validity(text[])',
   '政見沒有主要出處：gap_key＝task_id（auto:policy_validity:<政見 id>）；scope_key＝task_id。事件來源：policies（title、removed_at、politician_id）、source_refs（政見的主要出處）、politicians（name、region）。',
   'auto:policy_validity:6f1c… → auto:policy_validity:6f1c…'),
  ('raw:policy_election_missing', 'dispatch_gap_full_raw_policy_election_missing()', 'dispatch_gap_recompute_raw_policy_election_missing(text[])',
   '政見沒有標屆別：gap_key＝task_id（auto:policy_election_missing:<政見 id>）；scope_key＝task_id。事件來源：policies（title、status、proposed_date、election_id、removed_at、politician_id）、source_refs（主要出處，target.source_url）、politicians（name、region）、elections（說明文字的年份）、日期翻轉。',
   'auto:policy_election_missing:6f1c… → auto:policy_election_missing:6f1c…')
ON CONFLICT (arm) DO UPDATE SET full_fn = EXCLUDED.full_fn, recompute_fn = EXCLUDED.recompute_fn,
  key_expr_desc = EXCLUDED.key_expr_desc, key_example = EXCLUDED.key_example;

REVOKE ALL ON FUNCTION dispatch_gap_full_raw_policy_missing() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION dispatch_gap_recompute_raw_policy_missing(TEXT[]) FROM PUBLIC, anon, authenticated;
COMMENT ON FUNCTION dispatch_gap_full_raw_policy_missing() IS '20261130070000：raw:policy_missing 的整表版（原 contribution_auto_tasks_raw 該段 SELECT 的獨立複本），對帳與整臂重算用。';
COMMENT ON FUNCTION dispatch_gap_recompute_raw_policy_missing(TEXT[]) IS '20261130070000：raw:policy_missing 的按鍵版（鍵＝task_id），本體同整表版、只多一行 [KEY] 鍵過濾。登記在 dispatch_gap_arm_keys.recompute_fn。';
REVOKE ALL ON FUNCTION dispatch_gap_full_raw_profile_gap() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION dispatch_gap_recompute_raw_profile_gap(TEXT[]) FROM PUBLIC, anon, authenticated;
COMMENT ON FUNCTION dispatch_gap_full_raw_profile_gap() IS '20261130070000：raw:profile_gap 的整表版（原 contribution_auto_tasks_raw 該段 SELECT 的獨立複本），對帳與整臂重算用。';
COMMENT ON FUNCTION dispatch_gap_recompute_raw_profile_gap(TEXT[]) IS '20261130070000：raw:profile_gap 的按鍵版（鍵＝task_id），本體同整表版、只多一行 [KEY] 鍵過濾。登記在 dispatch_gap_arm_keys.recompute_fn。';
REVOKE ALL ON FUNCTION dispatch_gap_full_raw_policy_validity() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION dispatch_gap_recompute_raw_policy_validity(TEXT[]) FROM PUBLIC, anon, authenticated;
COMMENT ON FUNCTION dispatch_gap_full_raw_policy_validity() IS '20261130070000：raw:policy_validity 的整表版（原 contribution_auto_tasks_raw 該段 SELECT 的獨立複本），對帳與整臂重算用。';
COMMENT ON FUNCTION dispatch_gap_recompute_raw_policy_validity(TEXT[]) IS '20261130070000：raw:policy_validity 的按鍵版（鍵＝task_id），本體同整表版、只多一行 [KEY] 鍵過濾。登記在 dispatch_gap_arm_keys.recompute_fn。';
REVOKE ALL ON FUNCTION dispatch_gap_full_raw_policy_election_missing() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION dispatch_gap_recompute_raw_policy_election_missing(TEXT[]) FROM PUBLIC, anon, authenticated;
COMMENT ON FUNCTION dispatch_gap_full_raw_policy_election_missing() IS '20261130070000：raw:policy_election_missing 的整表版（原 contribution_auto_tasks_raw 該段 SELECT 的獨立複本），對帳與整臂重算用。';
COMMENT ON FUNCTION dispatch_gap_recompute_raw_policy_election_missing(TEXT[]) IS '20261130070000：raw:policy_election_missing 的按鍵版（鍵＝task_id），本體同整表版、只多一行 [KEY] 鍵過濾。登記在 dispatch_gap_arm_keys.recompute_fn。';

-- ------------------------------------------------------------
-- 5. 觸發器函式 dispatch_gap_on_change_cb()（cb＝candidate basics；不動既有的 dispatch_gap_on_change，各管各的來源）
--    入列單位（單位鍵＝task_id）：
--    · policies：該人名下 policy_missing（政見的人物、移除、屆別、狀態、origin 變了；新舊兩個人物都入）；該政見自己的 policy_validity／policy_election_missing
--    · politician_elections：只有新或舊的 election_id 是當屆（campaign_election_id）才入該人（新舊兩個人物）的 profile_gap、policy_missing
--    · politicians：欄位變了且這人有當屆參選紀錄，入 profile_gap、policy_missing；姓名或縣市變了再入他每一條未移除政見的 policy_validity、policy_election_missing
--    · source_refs（政見的主要出處，WHEN 在觸發器上）：入該政見（新舊 target_id）的 policy_validity、policy_election_missing
--    · elections（日期、屬性變了）：profile_gap、policy_missing、policy_election_missing 整臂（當屆換人、年份文字變）
--    · regions（region 欄真的改名）：profile_gap、policy_missing 整臂（target.region 取自 regions）
--    · activity_rules（mayor_policies 那條）：policy_missing 整臂（縣市長已有政見者排除）
--    不掛：politicians INSERT／DELETE、sources.url（見檔頭事件盲區）。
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
      IF NOT (v_pm OR v_pv OR v_pe) THEN
        RETURN NULL;
      END IF;
    END IF;
    IF v_pm THEN
      FOR v_t IN SELECT DISTINCT x FROM unnest(ARRAY[v_new ->> 'politician_id', v_old ->> 'politician_id']) x WHERE x IS NOT NULL LOOP
        PERFORM dispatch_gap_enqueue('raw:policy_missing', 'auto:policy_missing:' || v_t, v_kind);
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
      IF NOT EXISTS (SELECT 1 FROM unnest(v_cols) c WHERE v_old -> c IS DISTINCT FROM v_new -> c) THEN
        RETURN NULL;
      END IF;
    END IF;
    v_cur := campaign_election_id();
    IF (v_new ->> 'election_id')::INTEGER IS NOT DISTINCT FROM v_cur OR (v_old ->> 'election_id')::INTEGER IS NOT DISTINCT FROM v_cur THEN
      FOR v_t IN SELECT DISTINCT x FROM unnest(ARRAY[v_new ->> 'politician_id', v_old ->> 'politician_id']) x WHERE x IS NOT NULL LOOP
        PERFORM dispatch_gap_enqueue('raw:profile_gap', 'auto:profile_gap:' || v_t, v_kind);
        PERFORM dispatch_gap_enqueue('raw:policy_missing', 'auto:policy_missing:' || v_t, v_kind);
      END LOOP;
    END IF;

  ELSIF TG_TABLE_NAME = 'politicians' THEN
    -- 觸發器的 WHEN 已限定六個欄位真的變了；這裡只決定入哪些
    v_cur := campaign_election_id();
    IF EXISTS (SELECT 1 FROM politician_elections pe WHERE pe.politician_id = (v_row ->> 'id')::UUID AND pe.election_id = v_cur) THEN
      PERFORM dispatch_gap_enqueue('raw:profile_gap', 'auto:profile_gap:' || (v_row ->> 'id'), v_kind);
      PERFORM dispatch_gap_enqueue('raw:policy_missing', 'auto:policy_missing:' || (v_row ->> 'id'), v_kind);
    END IF;
    v_name := (v_old -> 'name' IS DISTINCT FROM v_new -> 'name') OR (v_old -> 'region' IS DISTINCT FROM v_new -> 'region');
    IF v_name THEN
      FOR v_t IN SELECT p.id::TEXT FROM policies p WHERE p.politician_id = (v_row ->> 'id')::UUID AND p.removed_at IS NULL LOOP
        PERFORM dispatch_gap_enqueue('raw:policy_validity', 'auto:policy_validity:' || v_t, v_kind);
        PERFORM dispatch_gap_enqueue('raw:policy_election_missing', 'auto:policy_election_missing:' || v_t, v_kind);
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

  ELSIF TG_TABLE_NAME = 'regions' THEN
    PERFORM dispatch_gap_enqueue('raw:profile_gap', '*', v_kind);
    PERFORM dispatch_gap_enqueue('raw:policy_missing', '*', v_kind);

  ELSIF TG_TABLE_NAME = 'activity_rules' THEN
    IF COALESCE(v_new ->> 'activity', '') = 'mayor_policies' OR COALESCE(v_old ->> 'activity', '') = 'mayor_policies' THEN
      PERFORM dispatch_gap_enqueue('raw:policy_missing', '*', 'config');
    END IF;
  END IF;
  RETURN NULL;
END;
$$;

COMMENT ON FUNCTION dispatch_gap_on_change_cb() IS '20261130070000：候選人基本檢查四支臂（raw:profile_gap、raw:policy_missing、raw:policy_validity、raw:policy_election_missing）的事件入列函式；鍵＝task_id。觸發器名稱 trg_dispatch_gap_cb_*。';
REVOKE ALL ON FUNCTION dispatch_gap_on_change_cb() FROM PUBLIC, anon, authenticated;

-- ------------------------------------------------------------
-- 6. 日期翻轉（以 20261127093000 版為底，多補三支）：當屆選舉在投票日隔天換屆（campaign_election_id 看 election_date >= 今天），
--    profile_gap、policy_missing、policy_election_missing 的內容整個換面，不是任何一筆資料的變更；不新增排程，沿用既有 cron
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
    v_n := 1;
  END IF;
  IF EXISTS (SELECT 1 FROM roster_check_scope s WHERE s.list_announced_on BETWEEN CURRENT_DATE - 2 AND CURRENT_DATE + 1) THEN
    PERFORM dispatch_gap_enqueue_reg('raw:roster_check', '*', 'date_flip');
    PERFORM dispatch_gap_enqueue_reg('roster_villages', '*', 'date_flip');
    v_n := 1;
  END IF;
  RETURN v_n;
END;
$$;
COMMENT ON FUNCTION dispatch_gap_date_flip_roster() IS '20261130070000：投票日前後補名冊差異、補號次、應選名額與候選人基本檢查三支（profile_gap、policy_missing、policy_election_missing）的整臂事件（voted、窗口、當屆隨日期換面）；名單公告日前後補 raw:roster_check、roster_villages。pg_cron dispatch-gap-date-flip-roster UTC 00:06 與 16:06 呼叫。';
REVOKE ALL ON FUNCTION dispatch_gap_date_flip_roster() FROM PUBLIC, anon, authenticated;

-- ------------------------------------------------------------
-- 7. 先對齊、再切 live、再檢查開著的列數＝對帳當下即時筆數（每支臂各自一段，不堆成一個大查詢）
-- ------------------------------------------------------------

DO $$
DECLARE
  v_arm  CONSTANT TEXT := 'raw:policy_missing';
  v_run  dispatch_gap_reconcile_runs;
  v_open BIGINT;
BEGIN
  v_run := dispatch_gap_reconcile_arm(v_arm, true, 'reconcile', '0 seconds');
  PERFORM dispatch_gap_set_mode(v_arm, 'live', '2026-11-30 整批臂切 live 第一批；回滾：dispatch_gap_set_mode(''raw:policy_missing'',''shadow'')');
  SELECT count(*) INTO v_open FROM dispatch_gaps g WHERE g.arm = v_arm AND g.closed_at IS NULL;
  IF v_open <> v_run.live_count THEN
    RAISE EXCEPTION '切 live 前對齊失敗：臂 % 常駐表開著 % 列，即時輸出 % 列', v_arm, v_open, v_run.live_count;
  END IF;
  RAISE NOTICE '切 live：臂 % 對齊前 missing=% extra=% changed=%，切換後開著 % 列', v_arm, v_run.missing, v_run.extra, v_run.changed, v_open;
END
$$;

DO $$
DECLARE
  v_arm  CONSTANT TEXT := 'raw:profile_gap';
  v_run  dispatch_gap_reconcile_runs;
  v_open BIGINT;
BEGIN
  v_run := dispatch_gap_reconcile_arm(v_arm, true, 'reconcile', '0 seconds');
  PERFORM dispatch_gap_set_mode(v_arm, 'live', '2026-11-30 整批臂切 live 第一批；回滾：dispatch_gap_set_mode(''raw:profile_gap'',''shadow'')');
  SELECT count(*) INTO v_open FROM dispatch_gaps g WHERE g.arm = v_arm AND g.closed_at IS NULL;
  IF v_open <> v_run.live_count THEN
    RAISE EXCEPTION '切 live 前對齊失敗：臂 % 常駐表開著 % 列，即時輸出 % 列', v_arm, v_open, v_run.live_count;
  END IF;
  RAISE NOTICE '切 live：臂 % 對齊前 missing=% extra=% changed=%，切換後開著 % 列', v_arm, v_run.missing, v_run.extra, v_run.changed, v_open;
END
$$;

DO $$
DECLARE
  v_arm  CONSTANT TEXT := 'raw:policy_validity';
  v_run  dispatch_gap_reconcile_runs;
  v_open BIGINT;
BEGIN
  v_run := dispatch_gap_reconcile_arm(v_arm, true, 'reconcile', '0 seconds');
  PERFORM dispatch_gap_set_mode(v_arm, 'live', '2026-11-30 整批臂切 live 第一批；回滾：dispatch_gap_set_mode(''raw:policy_validity'',''shadow'')');
  SELECT count(*) INTO v_open FROM dispatch_gaps g WHERE g.arm = v_arm AND g.closed_at IS NULL;
  IF v_open <> v_run.live_count THEN
    RAISE EXCEPTION '切 live 前對齊失敗：臂 % 常駐表開著 % 列，即時輸出 % 列', v_arm, v_open, v_run.live_count;
  END IF;
  RAISE NOTICE '切 live：臂 % 對齊前 missing=% extra=% changed=%，切換後開著 % 列', v_arm, v_run.missing, v_run.extra, v_run.changed, v_open;
END
$$;

DO $$
DECLARE
  v_arm  CONSTANT TEXT := 'raw:policy_election_missing';
  v_run  dispatch_gap_reconcile_runs;
  v_open BIGINT;
BEGIN
  v_run := dispatch_gap_reconcile_arm(v_arm, true, 'reconcile', '0 seconds');
  PERFORM dispatch_gap_set_mode(v_arm, 'live', '2026-11-30 整批臂切 live 第一批；回滾：dispatch_gap_set_mode(''raw:policy_election_missing'',''shadow'')');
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
       WHERE a.mode = 'live' AND a.arm IN ('raw:profile_gap', 'raw:policy_missing', 'raw:policy_validity', 'raw:policy_election_missing')) <> 4 THEN
    RAISE EXCEPTION '第一批：raw:profile_gap／policy_missing／policy_validity／policy_election_missing 沒有全部切成 live';
  END IF;
  FOREACH v_arm IN ARRAY ARRAY['raw:profile_gap', 'raw:policy_missing', 'raw:policy_validity', 'raw:policy_election_missing'] LOOP
    IF EXISTS (SELECT 1 FROM dispatch_gap_arm_keys k
                WHERE k.arm = v_arm AND (k.recompute_fn IS NULL OR to_regprocedure(k.recompute_fn) IS NULL OR to_regprocedure(k.full_fn) IS NULL)) THEN
      RAISE EXCEPTION '第一批：臂 % 的按鍵版或整表版沒有登記或函式不存在', v_arm;
    END IF;
    IF NOT (v_arm = ANY (activity_arm_names())) THEN
      RAISE EXCEPTION '第一批：臂 % 不在 activity_arm_names()', v_arm;
    END IF;
  END LOOP;
  IF NOT dispatch_gap_events_enabled() OR NOT dispatch_gap_seed_drain_enabled() THEN
    RAISE EXCEPTION '第一批：事件與 seed drain 兩個開關都要是開';
  END IF;
  SELECT count(*) INTO v_rows FROM contribution_auto_tasks_arms();
  RAISE NOTICE '第一批切 live 後總表輸出 % 列', v_rows;
END
$$;

-- ------------------------------------------------------------
-- 9. 補整臂事件：對帳（上面）到掛上觸發器之間的變更會漏掉；第一輪 seed 開頭的 drain 整臂重算一次補齊（一次性）
-- ------------------------------------------------------------
SELECT dispatch_gap_enqueue('raw:profile_gap', '*', 'migration');
SELECT dispatch_gap_enqueue('raw:policy_missing', '*', 'migration');
SELECT dispatch_gap_enqueue('raw:policy_validity', '*', 'migration');
SELECT dispatch_gap_enqueue('raw:policy_election_missing', '*', 'migration');

-- ------------------------------------------------------------
-- 10. 觸發器（最後才掛；表鎖到交易結束）：低頻表先掛，policies 這張熱表最後
-- ------------------------------------------------------------
DROP TRIGGER IF EXISTS trg_dispatch_gap_cb_elections ON elections;
CREATE TRIGGER trg_dispatch_gap_cb_elections
  AFTER INSERT OR UPDATE OF election_date, election_reason OR DELETE
  ON elections FOR EACH ROW EXECUTE FUNCTION dispatch_gap_on_change_cb();

DROP TRIGGER IF EXISTS trg_dispatch_gap_cb_regions ON regions;
CREATE TRIGGER trg_dispatch_gap_cb_regions
  AFTER UPDATE OF region
  ON regions FOR EACH ROW WHEN (OLD.region IS DISTINCT FROM NEW.region)
  EXECUTE FUNCTION dispatch_gap_on_change_cb();

DROP TRIGGER IF EXISTS trg_dispatch_gap_cb_activity_rules ON activity_rules;
CREATE TRIGGER trg_dispatch_gap_cb_activity_rules
  AFTER INSERT OR UPDATE OF params, activity, enabled, priority OR DELETE
  ON activity_rules FOR EACH ROW EXECUTE FUNCTION dispatch_gap_on_change_cb();

DROP TRIGGER IF EXISTS trg_dispatch_gap_cb_source_refs_ins ON source_refs;
CREATE TRIGGER trg_dispatch_gap_cb_source_refs_ins
  AFTER INSERT
  ON source_refs FOR EACH ROW WHEN (NEW.target_table = 'policies' AND NEW.role = 'primary')
  EXECUTE FUNCTION dispatch_gap_on_change_cb();
DROP TRIGGER IF EXISTS trg_dispatch_gap_cb_source_refs_upd ON source_refs;
CREATE TRIGGER trg_dispatch_gap_cb_source_refs_upd
  AFTER UPDATE OF role, source_id, target_id
  ON source_refs FOR EACH ROW WHEN (NEW.target_table = 'policies' AND (NEW.role = 'primary' OR OLD.role = 'primary'))
  EXECUTE FUNCTION dispatch_gap_on_change_cb();
DROP TRIGGER IF EXISTS trg_dispatch_gap_cb_source_refs_del ON source_refs;
CREATE TRIGGER trg_dispatch_gap_cb_source_refs_del
  AFTER DELETE
  ON source_refs FOR EACH ROW WHEN (OLD.target_table = 'policies' AND OLD.role = 'primary')
  EXECUTE FUNCTION dispatch_gap_on_change_cb();

DROP TRIGGER IF EXISTS trg_dispatch_gap_cb_politicians ON politicians;
CREATE TRIGGER trg_dispatch_gap_cb_politicians
  AFTER UPDATE OF name, party, region, birth_year, current_position, avatar_url
  ON politicians FOR EACH ROW
  WHEN (OLD.name IS DISTINCT FROM NEW.name OR OLD.party IS DISTINCT FROM NEW.party OR OLD.region IS DISTINCT FROM NEW.region
        OR OLD.birth_year IS DISTINCT FROM NEW.birth_year OR OLD.current_position IS DISTINCT FROM NEW.current_position
        OR OLD.avatar_url IS DISTINCT FROM NEW.avatar_url)
  EXECUTE FUNCTION dispatch_gap_on_change_cb();

DROP TRIGGER IF EXISTS trg_dispatch_gap_cb_politician_elections ON politician_elections;
CREATE TRIGGER trg_dispatch_gap_cb_politician_elections
  AFTER INSERT OR UPDATE OF candidacy_status, election_id, politician_id, region_id, election_type OR DELETE
  ON politician_elections FOR EACH ROW EXECUTE FUNCTION dispatch_gap_on_change_cb();

DROP TRIGGER IF EXISTS trg_dispatch_gap_cb_policies ON policies;
CREATE TRIGGER trg_dispatch_gap_cb_policies
  AFTER INSERT OR UPDATE OF title, status, origin, proposed_date, election_id, politician_id, removed_at OR DELETE
  ON policies FOR EACH ROW EXECUTE FUNCTION dispatch_gap_on_change_cb();
