-- 派工臂事件驅動化 整批臂切 live 第四批：重複政見、脈絡現況過期、脈絡立場缺漏、脈絡事件缺漏（2026-12-01）
--   policy_dup（重複政見）、lineage_status（脈絡現況）、lineage_stances（脈絡立場）、lineage_events（脈絡事件）
--
-- 理由：維護者 11-30 裁示不雙軌、一批合併、跑一輪派工重算確認秒數沒變差再合下一批（第一批 20261130105000、第二批 20261130190000 已上線，第三批 20261130210000 待合）。
--   守門同前三批，用「同庫並排比對」（整表版與按鍵版對同一份資料逐列相同，事件逐步每步與整批重跑一致，見 supabase/functions/_shared/live-arms-batch4.test.ts）。
--   這四支是剩下還沒事件化的 13 支裡最貴的四支（正式庫探針近 6 小時平均：脈絡立場 1.53 秒、重複政見 1.39 秒、脈絡現況 0.94 秒、脈絡事件 0.84 秒，合計約 4.7 秒）。
--
-- 四支的鍵與事件來源：
--   policy_dup：單位鍵＝人物（scope_key＝politician:<人物 id>；task_id 末兩段是人物與清單指紋，指紋變了只換號、不換單位）。
--     慢在全站兩兩比標題相似度；按人重算時只比這幾個人的政見（正式庫唯讀量一個人約 0.17 秒，時間花在順掃政見與人物表；一批事件呼叫一次）。
--     來源：政見（標題、說明、分類、屆別、移除、人物）、人物（姓名、縣市、併入）、政見重複清查的結論表（已比對過的清單指紋）、縣市名稱表（標題正規化要去地名；改動發整臂事件）。
--   lineage_status／lineage_stances／lineage_events：單位鍵＝脈絡（scope_key＝lineage:<脈絡 id>；task_id 末段是現況日期或名單／事件指紋，只換號、不換單位）。
--     全站只有一百多條脈絡，按脈絡重算很便宜（正式庫唯讀量單一脈絡約 0.04～0.16 秒，整版約 0.8～1.7 秒）。來源：脈絡、政見（掛脈絡、移除、屆別、人物）、脈絡現況、脈絡事件、脈絡參與者、脈絡立場、
--     參選紀錄（當選與否、職位、縣市）、人物（姓名、併入）、選舉（投票日、選舉原因）、縣市名稱表、等票的 lineage_status／lineage_stance／lineage_event 交件、
--     查無紀錄的檢查紀錄 task_checks（冷卻期內不派）、脈絡設定表 lineage_settings（單列；天數、起跑日、總開關變了發整臂事件）。
--
-- 同時開著的上限（本批唯一動到總表的地方）：
--   三支臂的函式原本在 SQL 裡就套了 lineage_settings.open_cap_per_arm（現值 20）：已在派工列的先留、再依脈絡建立時間補滿。這是全站排名，不能放在按脈絡的重算裡。
--   做法：常駐缺口表改存「不分上限」的全部到期脈絡（整表版 dispatch_gap_full_lineage_*()＝原臂函式拿掉 ranked 區塊；原臂函式一個字不動，shadow 或 off 時總表仍呼叫它們），
--   總表 contribution_auto_tasks_arms_tail 在這三支 live 時改讀 dispatch_gap_rows_lineage_capped()：讀的當下才按臂排名套上限（排名邏輯與原臂函式同一個 ORDER BY）。
--   所以上限、任務是否已在派工列都是讀取當下的狀態，不靠事件。遷移內做雙向差集檢查：套上限後的常駐表＝原臂函式輸出，不一樣整支失敗回滾。
--
-- 七處落地：
--   ① 總表分支：脈絡三支要動 tail 兩處（通用 live 分支排除這三支、多一個讀上限函式的分支；其餘一字不改）；policy_dup 在 tail 本來就有 live 二段式
--      （NOT EXISTS live_arms 的一次性條件讓臂函式整支不執行、改讀 dispatch_gaps 開著的列），不用改。raw() 不涉及，所以沒有 LIVE-GUARD 要加。
--   ② 臂名清單：不用改。四支的臂名本來就在 activity_arm_names()；窗口規則（activity_rules）一字不動，窗口仍在總表後段套用。
--   ③ 常駐缺口登記：dispatch_gap_arm_keys 登記四列；單位鍵規則加在 dispatch_gap_scope_key()（task_id → 鍵，四個分支）。
--      policy_dup 的整表版就是臂函式 contribution_auto_tasks_policy_dup()；脈絡三支的整表版是不分上限的複本 dispatch_gap_full_lineage_*()。
--   ④ 按鍵重算函式：dispatch_gap_recompute_policy_dup／_lineage_status／_lineage_stances／_lineage_events(text[])，本體與整表版逐字相同，只多「-- [KEY]」鍵過濾
--      （policy_dup、現況、事件各一行；立場三行：脈絡、政見持有人、參與者）。守門測試拿掉後逐字比對。
--   ⑤ 觸發器：擴充既有觸發器函式 dispatch_gap_on_change_cb()（不另建），既有 policies 觸發器重建（欄位清單加 description、lineage_id）；
--      新增掛在 policy_dupe_reviews、lineages、lineage_statuses、lineage_events、lineage_participants、lineage_stances、lineage_settings、
--      task_checks（三支，只認脈絡三種任務的檢查紀錄）、contributions（_b4_ 三支：新增、改狀態、刪除，只認現況、立場、事件三型）。名稱 trg_dispatch_gap_cb_*。
--      elections、politicians、politician_elections、regions 既有觸發器的欄位清單已涵蓋，只擴充函式裡的入列。
--   ⑥ 模式：遷移內每支先 dispatch_gap_reconcile_arm(臂, true, 'reconcile', '0 seconds') 把常駐表對齊即時輸出，再 dispatch_gap_set_mode(臂, 'live')，
--      並檢查開著的列數等於對帳當下的即時筆數。
--   ⑦ 日期翻轉：dispatch_gap_date_flip_roster()（既有 cron 台北 00:06 與 08:06）多補：
--      · 脈絡現況、脈絡事件每次整臂重算（payload 的 today 與「超過幾天沒更新」門檻隨日子走，沒有任何資料變更；一次約 1 秒，一天兩次）
--      · 投票日前後脈絡三支整臂（資格是「已投票且當選」）；起跑日 dispatch_start_on 前後立場整臂
--      · 查無紀錄冷卻（gap_not_found_days）到期前後，那幾條脈絡各自那一支按鍵補事件
--      重複政見沒有時間翻轉。
--
-- 事件盲區（由每小時 :42 比對套用與每日 03:32 對帳兜底，最久 1 小時）：
--   · 等票交件的 payload 被改（只掛了新增、改狀態、刪除）
--   · 縣市名稱表新增或刪除列、改鄉鎮市區名（只掛了縣市名改動）；人物被合併前後的政見搬移由政見表的事件涵蓋
--   · 同時開著上限的「誰先」：已在派工列與否是讀取時才看，drain 只更新有事件的脈絡；某條脈絡完成、釋出名額，遞補的脈絡最晚下一輪 seed（約 10 分鐘）進來
--
-- 每日呼叫量變化：0（沒有新排程、沒有新對外呼叫；事件走既有 drain 與每小時比對）。日期翻轉每天多兩次脈絡現況與事件整臂重算（各約 1 秒）。
--
-- 效能（正式庫唯讀量測，2026-11-30）：探針近 6 小時平均 重複政見 1.39、立場 1.53、現況 0.94、事件 0.84 秒，合計約 4.7 秒；切 live 後這四段整支不跑
--   （總表只讀常駐表，脈絡三支多一次對幾百列的排名）。按鍵重算（一批事件每支臂呼叫一次）單一鍵實測：重複政見 0.17～0.18 秒、現況 0.04～0.16 秒、
--   立場 0.09 秒、事件 0.05 秒。扣掉有事件時 drain 的這幾次重算，每輪 seed 預估淨省約 4 秒。
--
-- 回滾（互不依賴，下一輪 seed 生效；常駐表留著、事件照維護，所以隨時可再切回 live）：
--   SELECT dispatch_gap_set_mode('policy_dup',       'shadow', '回滾');
--   SELECT dispatch_gap_set_mode('lineage_status',   'shadow', '回滾');
--   SELECT dispatch_gap_set_mode('lineage_stances',  'shadow', '回滾');
--   SELECT dispatch_gap_set_mode('lineage_events',   'shadow', '回滾');
--   （要完全退回即時算、不再維護常駐表：把 'shadow' 換成 'off'，再拿掉新增的觸發器與函式：）
--   DROP TRIGGER IF EXISTS trg_dispatch_gap_cb_policy_dupe_reviews ON policy_dupe_reviews;
--   DROP TRIGGER IF EXISTS trg_dispatch_gap_cb_lineages ON lineages;
--   DROP TRIGGER IF EXISTS trg_dispatch_gap_cb_lineage_statuses ON lineage_statuses;
--   DROP TRIGGER IF EXISTS trg_dispatch_gap_cb_lineage_events ON lineage_events;
--   DROP TRIGGER IF EXISTS trg_dispatch_gap_cb_lineage_participants ON lineage_participants;
--   DROP TRIGGER IF EXISTS trg_dispatch_gap_cb_lineage_stances ON lineage_stances;
--   DROP TRIGGER IF EXISTS trg_dispatch_gap_cb_lineage_settings ON lineage_settings;
--   DROP TRIGGER IF EXISTS trg_dispatch_gap_cb_task_checks_lineage_ins ON task_checks;（同樣 _upd、_del）
--   DROP TRIGGER IF EXISTS trg_dispatch_gap_cb_contributions_b4_ins ON contributions;（同樣 _upd、_del）
--   policies 觸發器重貼前一版（20261130210000）的定義；dispatch_gap_on_change_cb()、dispatch_gap_date_flip_roster() 重貼 20261130210000 的版本；
--   contribution_auto_tasks_arms_tail() 重貼 20261128070000 的版本；dispatch_gap_scope_key() 重貼 20261127093000 的版本；
--   DELETE FROM dispatch_gap_arm_keys WHERE arm IN ('policy_dup','lineage_status','lineage_stances','lineage_events');
--   DROP FUNCTION 按鍵版 dispatch_gap_recompute_policy_dup／_lineage_status／_lineage_stances／_lineage_events(text[])、整表版 dispatch_gap_full_lineage_*()、
--   dispatch_gap_rows_lineage_capped()、dispatch_gap_lineages_of_politician(uuid)。
--
-- 風險：遷移內對帳四支各約 1 秒（整表版）；第一輪 seed 開頭 drain 會處理補的整臂事件並套用一次（一次性）。
--   CREATE TRIGGER 取表鎖（SHARE ROW EXCLUSIVE）到交易結束，所以觸發器放在最後、自我檢查先做完；policies、task_checks、contributions 是寫入頻繁的表，
--   觸發器都帶 WHEN 條件或只認少數欄位（不相干的列連函式都不叫）；lock_timeout 10 秒，拿不到鎖整支失敗（重跑即可）。
--   2026 開票後政見與參選結果會成批寫入：每筆參選紀錄變動會找出該人涉及的脈絡並入列（同一條脈絡未處理的事件不重複），量被脈絡總數（一百多條）封頂。

SET LOCAL lock_timeout = '10s';
SET LOCAL statement_timeout = '300s';
SET LOCAL work_mem = '16MB';

-- ------------------------------------------------------------
-- 1. 單位鍵：重複政見取人物、脈絡三支取脈絡（以 20261127093000 版為底，只多四個分支）
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION dispatch_gap_scope_key(p_arm TEXT, p_task_id TEXT) RETURNS TEXT
LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE p_arm
    WHEN 'legacy'               THEN 'policy:' || regexp_replace(p_task_id, '^.*:', '')
    WHEN 'mismatch'             THEN 'policy:' || regexp_replace(p_task_id, '^.*:', '')
    WHEN 'issue_too_broad'      THEN 'issue:' || regexp_replace(p_task_id, '^auto:issue_too_broad:', '')
    WHEN 'roster_unit_findings' THEN dispatch_gap_roster_scope(p_task_id)
    WHEN 'roster_gap_units'     THEN dispatch_gap_roster_scope(p_task_id)
    WHEN 'ballot_numbers'       THEN dispatch_gap_ballot_scope(p_task_id)
    WHEN 'raw:roster_check'     THEN dispatch_gap_roster_scope(p_task_id)
    WHEN 'roster_villages'      THEN dispatch_gap_roster_scope(p_task_id)
    WHEN 'roster_cec_gap'       THEN dispatch_gap_roster_scope(p_task_id)
    WHEN 'district_seats'       THEN dispatch_gap_seats_scope(p_task_id)
    WHEN 'policy_dup'           THEN 'politician:' || substring(p_task_id from '^auto:duplicate_policy:([0-9a-fA-F-]{36}):')
    WHEN 'lineage_status'       THEN 'lineage:' || substring(p_task_id from '^auto:lineage_status_stale:([0-9a-fA-F-]{36}):')
    WHEN 'lineage_stances'      THEN 'lineage:' || substring(p_task_id from '^auto:lineage_stance_missing:([0-9a-fA-F-]{36}):')
    WHEN 'lineage_events'       THEN 'lineage:' || substring(p_task_id from '^auto:lineage_event_missing:([0-9a-fA-F-]{36}):')
    ELSE p_task_id
  END
$$;
REVOKE ALL ON FUNCTION dispatch_gap_scope_key(TEXT, TEXT) FROM PUBLIC, anon, authenticated;

-- ------------------------------------------------------------
-- 2. 重複政見：按鍵版（整表版就是臂函式本身 contribution_auto_tasks_policy_dup()，最新定義在 20261130016000）
-- ------------------------------------------------------------
-- policy_dup：本體同 contribution_auto_tasks_policy_dup()（20261130016000_policy_dup_title_similarity.sql），只多一行 [KEY] 鍵過濾
CREATE OR REPLACE FUNCTION dispatch_gap_recompute_policy_dup(p_keys TEXT[])
RETURNS TABLE (task_id TEXT, task_type TEXT, target JSONB, what_we_need TEXT, hint_sources TEXT[], reward INTEGER, region TEXT)
LANGUAGE sql STABLE
SET enable_nestloop = off  -- 標題自連接要走雜湊連接；CTE 沒統計時 planner 會選巢狀迴圈、同人同屆同類的鍵變成逐對過濾（PGlite 實測 3,600 萬次比對）。之後再 CREATE OR REPLACE 要保留
AS $fn$
  WITH place AS (
    SELECT string_agg(n, '|' ORDER BY length(n) DESC, n) AS re
    FROM (
      SELECT DISTINCT n FROM (
        SELECT replace(x, '臺', '台') AS n FROM regions r, LATERAL (VALUES (r.region), (r.sub_region)) v(x) WHERE x ~ '^[一-龥]{2,}$'
        UNION
        SELECT regexp_replace(replace(r.region, '臺', '台'), '[縣市]$', '') FROM regions r WHERE r.region ~ '^[一-龥]{3,}[縣市]$'
      ) q WHERE length(n) >= 2
    ) s
  ),
  ours AS (
    SELECT p.id, p.name, p.region, COUNT(pl.id) AS n
    FROM politicians p
    JOIN policies pl ON pl.politician_id = p.id AND pl.removed_at IS NULL
    WHERE p.merged_into IS NULL
      AND p.id IN (SELECT substring(k from '[0-9a-fA-F-]{36}$')::UUID FROM unnest(p_keys) k WHERE k ~ '^politician:[0-9a-fA-F-]{36}$')  -- [KEY]
    GROUP BY p.id, p.name, p.region
    HAVING COUNT(pl.id) >= 2
  ),
  -- 同人同屆同分類至少 2 筆才有可比的組；其餘政見連正規化都不用做（多數人的政見分散在不同分類）
  grp AS (
    SELECT pl.politician_id, COALESCE(pl.election_id, -1) AS eid, pl.category
    FROM policies pl
    WHERE pl.removed_at IS NULL AND pl.politician_id IN (SELECT o.id FROM ours o)
    GROUP BY pl.politician_id, COALESCE(pl.election_id, -1), pl.category
    HAVING COUNT(*) >= 2
  ),
  normed AS (
    SELECT pl.id, pl.politician_id, g.eid, g.category,
           policy_title_norm(pl.title, (SELECT re FROM place)) AS t
    FROM policies pl
    JOIN grp g ON g.politician_id = pl.politician_id AND g.eid = COALESCE(pl.election_id, -1) AND g.category = pl.category
    WHERE pl.removed_at IS NULL
  ),
  similar_people AS (
    SELECT DISTINCT a.politician_id
    FROM normed a
    JOIN normed b ON b.politician_id = a.politician_id AND b.eid = a.eid AND b.category = a.category AND b.id > a.id
    WHERE length(a.t) >= 4 AND length(b.t) >= 4 AND similarity(a.t, b.t) >= 0.8
  ),
  -- 清單指紋要掃整份清單、比較貴：只對有相似組的人算（舊版對每個有 2 筆以上政見的人都算）
  hit AS (
    SELECT o.id, o.name, o.region, o.n, policy_list_fingerprint(o.id) AS fp
    FROM ours o
    WHERE o.id IN (SELECT sp.politician_id FROM similar_people sp)
  )
  SELECT 'auto:duplicate_policy:' || o.id || ':' || o.fp, 'duplicate_policy',
         jsonb_build_object('politician_id', o.id, 'name', o.name, 'region', o.region, 'policies_count', o.n, 'fingerprint', o.fp),
         '「' || o.name || '」名下有 ' || o.n || ' 筆政見。請把 item.current.policies 整份看過一遍，找出「同一個承諾被記成兩筆」的組合。'
           || '判準：換句話說講同一件事＝重複；同一個主題但標的不同（不同醫院、不同路線、不同補助對象）＝不是重複，'
           || '一篇報導的「N 大政見」本來就該拆成 N 筆，那不是重複。空泛的一筆（「加速都市更新」）碰上具體的一筆'
           || '（「都更5夠力：府級委員會、危老容積2倍」）而且講的是同一件事，就是重複。'
           || '找到重複 → 保留具體、可查核的那筆，對空泛的那筆提 removal（target_table=policies、target_id＝要移除的那筆，'
           || 'reason 要寫「與 <保留的 policy_id> 是同一個承諾」並說明為什麼保留另一筆）；'
           || '若具體資訊只有要移除的那筆才有，先用 correction 把它補進保留的那筆，再提 removal。'
           || '沒有重複 → 用 no_change 帶這個 task_id 回報，note 要列出你實際比對過哪幾組（只寫「沒有重複」不算查過）。',
         ARRAY['item.current.policies 就是清單本身，不用另外查', '兩筆的 source_url：打開來看是不是同一場發表、同一個承諾', 'policy-tw.web.app/politician/<politician_id> 是這個人的頁面'],
         2, o.region
  FROM hit o
  WHERE NOT EXISTS (
      SELECT 1 FROM policy_dupe_reviews r WHERE r.politician_id = o.id AND r.fingerprint = o.fp
    )
$fn$;

-- ------------------------------------------------------------
-- 3. 脈絡三支：不分上限的整表版與按鍵版（原臂函式留著不動，shadow、off 時總表仍用它們）
-- ------------------------------------------------------------
-- lineage_status 整表版：本體同 contribution_auto_tasks_lineage_status()（20261120170000），拿掉「同時開著的上限」ranked 區塊
CREATE OR REPLACE FUNCTION dispatch_gap_full_lineage_status()
RETURNS TABLE (task_id TEXT, task_type TEXT, target JSONB, what_we_need TEXT, hint_sources TEXT[], reward INTEGER, region TEXT)
LANGUAGE sql STABLE AS $$
  WITH s AS (
    -- >>> 起跑日（二期）：起跑日之前、或總開關關著，整支臂輸出為空
    SELECT st.status_stale_days_active AS d_active, st.status_stale_days_idle AS d_idle, st.gap_not_found_days AS d_nf, activity_today() AS today,
           st.open_cap_per_arm AS cap
      FROM lineage_settings st
     WHERE st.id = 1 AND st.enabled AND activity_today() >= st.dispatch_start_on
    -- <<< 起跑日
  ),
  cur AS (
    SELECT DISTINCT ON (x.lineage_id) x.lineage_id, x.id, x.phase, x.text, x.as_of, x.source_url
      FROM lineage_statuses x
     ORDER BY x.lineage_id, x.as_of DESC
  ),
  due AS (
    SELECT l.id AS lineage_id, l.title, l.summary, l.level, l.region, l.sub_region, l.category, l.created_at,
           c.phase, c.text AS cur_text, c.as_of AS cur_as_of, c.source_url AS cur_source_url, s.today, s.cap
      FROM lineages l
      CROSS JOIN s
      LEFT JOIN cur c ON c.lineage_id = l.id
     WHERE EXISTS (SELECT 1 FROM policies pl WHERE pl.lineage_id = l.id AND pl.removed_at IS NULL AND policy_is_elected_term(pl.id))
       AND (c.lineage_id IS NULL
            OR (c.phase IN ('approved', 'in_progress') AND c.as_of < s.today - s.d_active)
            OR (c.phase IN ('proposed', 'planning', 'paused') AND c.as_of < s.today - s.d_idle))
       AND NOT EXISTS (
         SELECT 1 FROM contributions k
          WHERE k.contribution_type = 'lineage_status' AND k.status IN ('pending', 'verified', 'disputed', 'apply_failed')
            AND k.payload->>'lineage_id' = l.id::TEXT)
       AND NOT EXISTS (
         SELECT 1 FROM task_checks tc
          WHERE tc.task_id LIKE 'auto:lineage_status_stale:' || l.id::TEXT || ':%'
            AND tc.outcome = 'not_found'
            AND tc.checked_at > now() - make_interval(days => s.d_nf))
  )
  SELECT 'auto:lineage_status_stale:' || d.lineage_id::TEXT || ':' || COALESCE(d.cur_as_of::TEXT, 'none'),
         'lineage_status_stale',
         jsonb_strip_nulls(jsonb_build_object(
           'lineage_id', d.lineage_id, 'lineage_title', d.title, 'summary', d.summary, 'level', d.level, 'region', d.region, 'sub_region', d.sub_region, 'category', d.category,
           'today', d.today,
           'reason', CASE WHEN d.cur_as_of IS NULL THEN 'none' ELSE 'stale' END,
           'current', CASE WHEN d.cur_as_of IS NULL THEN NULL
                           ELSE jsonb_build_object('phase', d.phase, 'text', d.cur_text, 'as_of', d.cur_as_of, 'source_url', d.cur_source_url) END)),
         CASE WHEN d.cur_as_of IS NULL
              THEN '脈絡「' || d.title || '」還沒有現況。'
              ELSE '脈絡「' || d.title || '」的現況（' || d.cur_text || '）截至 ' || d.cur_as_of::TEXT || '，已經過期。' END
           || '請找這件事**最新的公開文件**（政府公告、議會議事錄、預算書、新聞稿、可靠報導），寫一句現況：用 lineage_status 交一筆，'
           || 'phase 選階段（proposed 提案／planning 規劃中／approved 已核定／in_progress 進行中／completed 已完成／paused 暫緩／cancelled 已終止）、'
           || 'text 一句（8～120 字，只寫出處有的事實，不評價）、as_of 填**出處講到這個狀態的日期**（不是你查的日子）、source_locator 寫在出處哪裡。'
           || '現況沒變、但找得到近期有日期的文件證明仍如此，就用那份文件的日期交新的一筆；沒有新消息不等於新截至日。'
           || '什麼都查不到 → no_change，outcome=not_found，checked_urls 列你查過的網址。',
         ARRAY['政府公告與新聞稿（*.gov.tw）', '縣市議會議事錄與公報', '總預算書與計畫書', '可靠媒體報導'],
         1, COALESCE(d.region, '全國')
    FROM due d
$$;

-- lineage_stances 整表版：本體同 contribution_auto_tasks_lineage_stances()（20261120170000），拿掉 ranked 區塊
CREATE OR REPLACE FUNCTION dispatch_gap_full_lineage_stances()
RETURNS TABLE (task_id TEXT, task_type TEXT, target JSONB, what_we_need TEXT, hint_sources TEXT[], reward INTEGER, region TEXT)
LANGUAGE sql STABLE AS $$
  WITH s AS (
    SELECT st.gap_not_found_days AS d_nf, st.open_cap_per_arm AS cap, activity_today() AS today
      FROM lineage_settings st
     WHERE st.id = 1 AND st.enabled AND activity_today() >= st.dispatch_start_on
  ),
  q AS (
    -- 有合格政見的脈絡，與其中最早那一屆的投票日（首長任期重疊的下限）
    SELECT l.id AS lineage_id, l.title, l.summary, l.level, l.region, l.sub_region, l.category, l.created_at, MIN(e.election_date) AS since
      FROM lineages l
      JOIN policies pl ON pl.lineage_id = l.id AND pl.removed_at IS NULL AND policy_is_elected_term(pl.id)
      LEFT JOIN elections e ON e.id = pl.election_id
     GROUP BY l.id, l.title, l.summary, l.level, l.region, l.sub_region, l.category, l.created_at
  ),
  raw AS (
    SELECT q.lineage_id, COALESCE(p.merged_into, p.id) AS pid, 'head'::TEXT AS why
      FROM q
      JOIN politician_elections pe ON pe.candidacy_status = 'elected'
       AND ((q.level = 'county' AND pe.election_type = '縣市長')
         OR (q.level = 'township' AND pe.election_type IN ('鄉鎮市長', '直轄市山地原住民區長')))
      JOIN regions r ON r.id = pe.region_id
       AND replace(r.region, '臺', '台') = replace(q.region, '臺', '台')
       AND (q.level = 'county' OR r.sub_region IS NOT DISTINCT FROM q.sub_region)
      JOIN elections e ON e.id = pe.election_id
      JOIN politicians p ON p.id = pe.politician_id
     WHERE (election_term_end(pe.election_id, pe.election_type) IS NULL OR q.since IS NULL OR election_term_end(pe.election_id, pe.election_type) >= q.since)
    UNION ALL
    SELECT pl.lineage_id, COALESCE(p.merged_into, p.id), 'policy_holder'
      FROM policies pl
      JOIN politicians p ON p.id = pl.politician_id
     WHERE pl.lineage_id IS NOT NULL AND pl.removed_at IS NULL AND policy_is_elected_term(pl.id)
    UNION ALL
    SELECT lp.lineage_id, COALESCE(p.merged_into, p.id), 'participant'
      FROM lineage_participants lp
      JOIN politicians p ON p.id = lp.politician_id
  ),
  who AS (
    SELECT r.lineage_id, r.pid, array_agg(DISTINCT r.why ORDER BY r.why) AS whys
      FROM raw r
      JOIN s ON true
     WHERE EXISTS (SELECT 1 FROM politician_elections pe2 JOIN elections e2 ON e2.id = pe2.election_id
                    WHERE pe2.politician_id = r.pid AND pe2.candidacy_status = 'elected' AND e2.election_date < s.today)
       AND NOT EXISTS (SELECT 1 FROM lineage_stances ls WHERE ls.lineage_id = r.lineage_id AND ls.politician_id = r.pid AND ls.removed_at IS NULL)
     GROUP BY r.lineage_id, r.pid
  ),
  numbered AS (
    SELECT w.*, row_number() OVER (PARTITION BY w.lineage_id ORDER BY w.pid) AS k FROM who w
  ),
  grp AS (
    SELECT n.lineage_id,
           substr(md5(string_agg(n.pid::TEXT, ',' ORDER BY n.pid)), 1, 8) AS fp,
           jsonb_agg(jsonb_build_object('politician_id', n.pid, 'name', p.name,
                                        'why', (SELECT jsonb_agg(CASE w WHEN 'head' THEN '首長' WHEN 'policy_holder' THEN '政見持有人' ELSE '參與者' END) FROM unnest(n.whys) AS u(w)))
                     ORDER BY n.pid) AS people,
           string_agg(p.name, '、' ORDER BY n.pid) AS names
      FROM numbered n
      JOIN politicians p ON p.id = n.pid
     WHERE n.k <= 30
     GROUP BY n.lineage_id
  ),
  due AS (
    SELECT q.*, g.fp, g.people, g.names, s.cap
      FROM grp g
      JOIN q ON q.lineage_id = g.lineage_id
      CROSS JOIN s
     WHERE NOT EXISTS (
         SELECT 1 FROM contributions k
          WHERE k.contribution_type = 'lineage_stance' AND k.status IN ('pending', 'verified', 'disputed', 'apply_failed')
            AND k.payload->>'lineage_id' = q.lineage_id::TEXT)
       AND NOT EXISTS (
         SELECT 1 FROM task_checks tc
          WHERE tc.task_id LIKE 'auto:lineage_stance_missing:' || q.lineage_id::TEXT || ':%'
            AND tc.outcome = 'not_found'
            AND tc.checked_at > now() - make_interval(days => s.d_nf))
  )
  SELECT 'auto:lineage_stance_missing:' || x.lineage_id::TEXT || ':' || x.fp,
         'lineage_stance_missing',
         jsonb_build_object('lineage_id', x.lineage_id, 'lineage_title', x.title, 'summary', x.summary, 'level', x.level, 'region', x.region,
                            'sub_region', x.sub_region, 'category', x.category, 'people', x.people),
         '脈絡「' || x.title || '」還沒有這些人對這件事的立場紀錄：' || x.names || '。'
           || '請到議會議事錄、質詢、記者會、施政報告、新聞稿找他們**當選上任之後**對這件事的公開表態——支持（support）、反對（oppose）或有條件（conditional，要寫條件）。'
           || '用 lineage_stance 交：每個人每次表態一項，stated_on 填表態那天（不是報導日），quote 填出處裡**一字不差**的原文（8～300 字），source_locator 寫在出處哪裡；一筆最多 10 項，沒把握的先不要放。'
           || '選前的競選主張是承諾、不是立場，日期在他上任之前的不收（會被擋回）。不限 target.people，同一件事其他人的表態也可以一起交（要是網站上已有的人物）。'
           || '查不到任何公開表態 → no_change，outcome=not_found，checked_urls 列你查過的網址。',
         ARRAY['縣市議會議事錄與質詢紀錄（*.gov.tw）', '立法院議事暨公報資訊網（ppg.ly.gov.tw）', '政府新聞稿與施政報告（*.gov.tw）', '可靠媒體報導'],
         1, COALESCE(x.region, '全國')
    FROM due x
$$;

-- lineage_events 整表版：本體同 contribution_auto_tasks_lineage_events()（20261120170000），拿掉 ranked 區塊
CREATE OR REPLACE FUNCTION dispatch_gap_full_lineage_events()
RETURNS TABLE (task_id TEXT, task_type TEXT, target JSONB, what_we_need TEXT, hint_sources TEXT[], reward INTEGER, region TEXT)
LANGUAGE sql STABLE AS $$
  WITH s AS (
    SELECT st.event_recheck_days AS d_re, st.gap_not_found_days AS d_nf, st.open_cap_per_arm AS cap, activity_today() AS today
      FROM lineage_settings st
     WHERE st.id = 1 AND st.enabled AND activity_today() >= st.dispatch_start_on
  ),
  cur AS (
    SELECT DISTINCT ON (x.lineage_id) x.lineage_id, x.phase, x.text, x.as_of
      FROM lineage_statuses x
     ORDER BY x.lineage_id, x.as_of DESC
  ),
  ev AS (
    SELECT e.lineage_id, MAX(e.occurred_on) AS last_on, COUNT(*) AS n
      FROM lineage_events e
     WHERE e.removed_at IS NULL
     GROUP BY e.lineage_id
  ),
  due AS (
    SELECT l.id AS lineage_id, l.title, l.summary, l.level, l.region, l.sub_region, l.category, l.created_at,
           c.phase, c.text AS cur_text, c.as_of AS cur_as_of, v.last_on, COALESCE(v.n, 0) AS n_events, s.today, s.cap,
           CASE WHEN v.lineage_id IS NULL THEN 'none' ELSE 'stale' END AS reason
      FROM lineages l
      CROSS JOIN s
      LEFT JOIN cur c ON c.lineage_id = l.id
      LEFT JOIN ev v ON v.lineage_id = l.id
     WHERE EXISTS (SELECT 1 FROM policies pl WHERE pl.lineage_id = l.id AND pl.removed_at IS NULL AND policy_is_elected_term(pl.id))
       AND (v.lineage_id IS NULL
            OR (c.phase IN ('planning', 'approved', 'in_progress', 'paused') AND v.last_on < s.today - s.d_re))
       AND NOT EXISTS (
         SELECT 1 FROM contributions k
          WHERE k.contribution_type = 'lineage_event' AND k.status IN ('pending', 'verified', 'disputed', 'apply_failed')
            AND k.payload->>'lineage_id' = l.id::TEXT)
       AND NOT EXISTS (
         SELECT 1 FROM task_checks tc
          WHERE tc.task_id LIKE 'auto:lineage_event_missing:' || l.id::TEXT || ':%'
            AND tc.outcome = 'not_found'
            AND tc.checked_at > now() - make_interval(days => s.d_nf))
  ),
  fp AS (
    SELECT d.*, substr(md5(d.reason || ':' || COALESCE(d.last_on::TEXT, '')), 1, 8) AS fp FROM due d
  )
  SELECT 'auto:lineage_event_missing:' || x.lineage_id::TEXT || ':' || x.fp,
         'lineage_event_missing',
         jsonb_strip_nulls(jsonb_build_object(
           'lineage_id', x.lineage_id, 'lineage_title', x.title, 'summary', x.summary, 'level', x.level, 'region', x.region,
           'sub_region', x.sub_region, 'category', x.category, 'today', x.today, 'reason', x.reason,
           'current_status', CASE WHEN x.cur_as_of IS NULL THEN NULL
                                  ELSE jsonb_build_object('phase', x.phase, 'text', x.cur_text, 'as_of', x.cur_as_of) END,
           'last_event_on', x.last_on, 'events_count', x.n_events)),
         CASE WHEN x.reason = 'none'
              THEN '脈絡「' || x.title || '」還沒有任何事件紀錄。'
              ELSE '脈絡「' || x.title || '」最近一筆事件是 ' || x.last_on::TEXT || '，之後可能又有新的決定。' END
           || '請找這件事政府或議會**已經做成的決定**：拍板（decided）、核定（approved）、編列預算（budget_added）、預算刪減（budget_cut）、動工或開辦（started）、完工或上路（completed）、暫緩（paused）、喊卡或終止（cancelled）、重啟（resumed）；提案、規劃、受訪表示不算。'
           || '用 lineage_event 交：每個決定一項，occurred_on 填決定當天（不是報導日），level／region／sub_region 填做決定的那一級與地方，decided_by 填機關名，description 只寫發生了什麼（10～300 字，不評價），source_locator 寫在出處哪裡；'
           || '知道是誰提案或爭取的，填 initiator_politician_id（網站上已有的人物）。同一天同一機關同一種型態的多項決定合併成一項、description 分點寫；一筆最多 10 項。'
           || '日期必須落在這件事涉及的人的當選任期內，選前的不收。查不到 → no_change，outcome=not_found，checked_urls 列你查過的網址。',
         ARRAY['縣市議會議事錄與公報（*.gov.tw）', '政府公告與新聞稿（*.gov.tw）', '總預算書與計畫書', '可靠媒體報導'],
         1, COALESCE(x.region, '全國')
    FROM fp x
$$;

-- 按鍵版：本體同上面對應的整表版，只多 [KEY] 鍵過濾
CREATE OR REPLACE FUNCTION dispatch_gap_recompute_lineage_status(p_keys TEXT[])
RETURNS TABLE (task_id TEXT, task_type TEXT, target JSONB, what_we_need TEXT, hint_sources TEXT[], reward INTEGER, region TEXT)
LANGUAGE sql STABLE AS $$
  WITH s AS (
    -- >>> 起跑日（二期）：起跑日之前、或總開關關著，整支臂輸出為空
    SELECT st.status_stale_days_active AS d_active, st.status_stale_days_idle AS d_idle, st.gap_not_found_days AS d_nf, activity_today() AS today,
           st.open_cap_per_arm AS cap
      FROM lineage_settings st
     WHERE st.id = 1 AND st.enabled AND activity_today() >= st.dispatch_start_on
    -- <<< 起跑日
  ),
  cur AS (
    SELECT DISTINCT ON (x.lineage_id) x.lineage_id, x.id, x.phase, x.text, x.as_of, x.source_url
      FROM lineage_statuses x
     ORDER BY x.lineage_id, x.as_of DESC
  ),
  due AS (
    SELECT l.id AS lineage_id, l.title, l.summary, l.level, l.region, l.sub_region, l.category, l.created_at,
           c.phase, c.text AS cur_text, c.as_of AS cur_as_of, c.source_url AS cur_source_url, s.today, s.cap
      FROM lineages l
      CROSS JOIN s
      LEFT JOIN cur c ON c.lineage_id = l.id
     WHERE EXISTS (SELECT 1 FROM policies pl WHERE pl.lineage_id = l.id AND pl.removed_at IS NULL AND policy_is_elected_term(pl.id))
       AND l.id IN (SELECT substring(k from '[0-9a-fA-F-]{36}$')::UUID FROM unnest(p_keys) k WHERE k ~ '^lineage:[0-9a-fA-F-]{36}$')  -- [KEY]
       AND (c.lineage_id IS NULL
            OR (c.phase IN ('approved', 'in_progress') AND c.as_of < s.today - s.d_active)
            OR (c.phase IN ('proposed', 'planning', 'paused') AND c.as_of < s.today - s.d_idle))
       AND NOT EXISTS (
         SELECT 1 FROM contributions k
          WHERE k.contribution_type = 'lineage_status' AND k.status IN ('pending', 'verified', 'disputed', 'apply_failed')
            AND k.payload->>'lineage_id' = l.id::TEXT)
       AND NOT EXISTS (
         SELECT 1 FROM task_checks tc
          WHERE tc.task_id LIKE 'auto:lineage_status_stale:' || l.id::TEXT || ':%'
            AND tc.outcome = 'not_found'
            AND tc.checked_at > now() - make_interval(days => s.d_nf))
  )
  SELECT 'auto:lineage_status_stale:' || d.lineage_id::TEXT || ':' || COALESCE(d.cur_as_of::TEXT, 'none'),
         'lineage_status_stale',
         jsonb_strip_nulls(jsonb_build_object(
           'lineage_id', d.lineage_id, 'lineage_title', d.title, 'summary', d.summary, 'level', d.level, 'region', d.region, 'sub_region', d.sub_region, 'category', d.category,
           'today', d.today,
           'reason', CASE WHEN d.cur_as_of IS NULL THEN 'none' ELSE 'stale' END,
           'current', CASE WHEN d.cur_as_of IS NULL THEN NULL
                           ELSE jsonb_build_object('phase', d.phase, 'text', d.cur_text, 'as_of', d.cur_as_of, 'source_url', d.cur_source_url) END)),
         CASE WHEN d.cur_as_of IS NULL
              THEN '脈絡「' || d.title || '」還沒有現況。'
              ELSE '脈絡「' || d.title || '」的現況（' || d.cur_text || '）截至 ' || d.cur_as_of::TEXT || '，已經過期。' END
           || '請找這件事**最新的公開文件**（政府公告、議會議事錄、預算書、新聞稿、可靠報導），寫一句現況：用 lineage_status 交一筆，'
           || 'phase 選階段（proposed 提案／planning 規劃中／approved 已核定／in_progress 進行中／completed 已完成／paused 暫緩／cancelled 已終止）、'
           || 'text 一句（8～120 字，只寫出處有的事實，不評價）、as_of 填**出處講到這個狀態的日期**（不是你查的日子）、source_locator 寫在出處哪裡。'
           || '現況沒變、但找得到近期有日期的文件證明仍如此，就用那份文件的日期交新的一筆；沒有新消息不等於新截至日。'
           || '什麼都查不到 → no_change，outcome=not_found，checked_urls 列你查過的網址。',
         ARRAY['政府公告與新聞稿（*.gov.tw）', '縣市議會議事錄與公報', '總預算書與計畫書', '可靠媒體報導'],
         1, COALESCE(d.region, '全國')
    FROM due d
$$;

CREATE OR REPLACE FUNCTION dispatch_gap_recompute_lineage_stances(p_keys TEXT[])
RETURNS TABLE (task_id TEXT, task_type TEXT, target JSONB, what_we_need TEXT, hint_sources TEXT[], reward INTEGER, region TEXT)
LANGUAGE sql STABLE AS $$
  WITH s AS (
    SELECT st.gap_not_found_days AS d_nf, st.open_cap_per_arm AS cap, activity_today() AS today
      FROM lineage_settings st
     WHERE st.id = 1 AND st.enabled AND activity_today() >= st.dispatch_start_on
  ),
  q AS (
    -- 有合格政見的脈絡，與其中最早那一屆的投票日（首長任期重疊的下限）
    SELECT l.id AS lineage_id, l.title, l.summary, l.level, l.region, l.sub_region, l.category, l.created_at, MIN(e.election_date) AS since
      FROM lineages l
      JOIN policies pl ON pl.lineage_id = l.id AND pl.removed_at IS NULL AND policy_is_elected_term(pl.id)
      LEFT JOIN elections e ON e.id = pl.election_id
     WHERE l.id IN (SELECT substring(k from '[0-9a-fA-F-]{36}$')::UUID FROM unnest(p_keys) k WHERE k ~ '^lineage:[0-9a-fA-F-]{36}$')  -- [KEY]
     GROUP BY l.id, l.title, l.summary, l.level, l.region, l.sub_region, l.category, l.created_at
  ),
  raw AS (
    SELECT q.lineage_id, COALESCE(p.merged_into, p.id) AS pid, 'head'::TEXT AS why
      FROM q
      JOIN politician_elections pe ON pe.candidacy_status = 'elected'
       AND ((q.level = 'county' AND pe.election_type = '縣市長')
         OR (q.level = 'township' AND pe.election_type IN ('鄉鎮市長', '直轄市山地原住民區長')))
      JOIN regions r ON r.id = pe.region_id
       AND replace(r.region, '臺', '台') = replace(q.region, '臺', '台')
       AND (q.level = 'county' OR r.sub_region IS NOT DISTINCT FROM q.sub_region)
      JOIN elections e ON e.id = pe.election_id
      JOIN politicians p ON p.id = pe.politician_id
     WHERE (election_term_end(pe.election_id, pe.election_type) IS NULL OR q.since IS NULL OR election_term_end(pe.election_id, pe.election_type) >= q.since)
    UNION ALL
    SELECT pl.lineage_id, COALESCE(p.merged_into, p.id), 'policy_holder'
      FROM policies pl
      JOIN politicians p ON p.id = pl.politician_id
     WHERE pl.lineage_id IS NOT NULL AND pl.removed_at IS NULL AND policy_is_elected_term(pl.id)
       AND pl.lineage_id IN (SELECT substring(k from '[0-9a-fA-F-]{36}$')::UUID FROM unnest(p_keys) k WHERE k ~ '^lineage:[0-9a-fA-F-]{36}$')  -- [KEY]
    UNION ALL
    SELECT lp.lineage_id, COALESCE(p.merged_into, p.id), 'participant'
      FROM lineage_participants lp
      JOIN politicians p ON p.id = lp.politician_id
     WHERE lp.lineage_id IN (SELECT substring(k from '[0-9a-fA-F-]{36}$')::UUID FROM unnest(p_keys) k WHERE k ~ '^lineage:[0-9a-fA-F-]{36}$')  -- [KEY]
  ),
  who AS (
    SELECT r.lineage_id, r.pid, array_agg(DISTINCT r.why ORDER BY r.why) AS whys
      FROM raw r
      JOIN s ON true
     WHERE EXISTS (SELECT 1 FROM politician_elections pe2 JOIN elections e2 ON e2.id = pe2.election_id
                    WHERE pe2.politician_id = r.pid AND pe2.candidacy_status = 'elected' AND e2.election_date < s.today)
       AND NOT EXISTS (SELECT 1 FROM lineage_stances ls WHERE ls.lineage_id = r.lineage_id AND ls.politician_id = r.pid AND ls.removed_at IS NULL)
     GROUP BY r.lineage_id, r.pid
  ),
  numbered AS (
    SELECT w.*, row_number() OVER (PARTITION BY w.lineage_id ORDER BY w.pid) AS k FROM who w
  ),
  grp AS (
    SELECT n.lineage_id,
           substr(md5(string_agg(n.pid::TEXT, ',' ORDER BY n.pid)), 1, 8) AS fp,
           jsonb_agg(jsonb_build_object('politician_id', n.pid, 'name', p.name,
                                        'why', (SELECT jsonb_agg(CASE w WHEN 'head' THEN '首長' WHEN 'policy_holder' THEN '政見持有人' ELSE '參與者' END) FROM unnest(n.whys) AS u(w)))
                     ORDER BY n.pid) AS people,
           string_agg(p.name, '、' ORDER BY n.pid) AS names
      FROM numbered n
      JOIN politicians p ON p.id = n.pid
     WHERE n.k <= 30
     GROUP BY n.lineage_id
  ),
  due AS (
    SELECT q.*, g.fp, g.people, g.names, s.cap
      FROM grp g
      JOIN q ON q.lineage_id = g.lineage_id
      CROSS JOIN s
     WHERE NOT EXISTS (
         SELECT 1 FROM contributions k
          WHERE k.contribution_type = 'lineage_stance' AND k.status IN ('pending', 'verified', 'disputed', 'apply_failed')
            AND k.payload->>'lineage_id' = q.lineage_id::TEXT)
       AND NOT EXISTS (
         SELECT 1 FROM task_checks tc
          WHERE tc.task_id LIKE 'auto:lineage_stance_missing:' || q.lineage_id::TEXT || ':%'
            AND tc.outcome = 'not_found'
            AND tc.checked_at > now() - make_interval(days => s.d_nf))
  )
  SELECT 'auto:lineage_stance_missing:' || x.lineage_id::TEXT || ':' || x.fp,
         'lineage_stance_missing',
         jsonb_build_object('lineage_id', x.lineage_id, 'lineage_title', x.title, 'summary', x.summary, 'level', x.level, 'region', x.region,
                            'sub_region', x.sub_region, 'category', x.category, 'people', x.people),
         '脈絡「' || x.title || '」還沒有這些人對這件事的立場紀錄：' || x.names || '。'
           || '請到議會議事錄、質詢、記者會、施政報告、新聞稿找他們**當選上任之後**對這件事的公開表態——支持（support）、反對（oppose）或有條件（conditional，要寫條件）。'
           || '用 lineage_stance 交：每個人每次表態一項，stated_on 填表態那天（不是報導日），quote 填出處裡**一字不差**的原文（8～300 字），source_locator 寫在出處哪裡；一筆最多 10 項，沒把握的先不要放。'
           || '選前的競選主張是承諾、不是立場，日期在他上任之前的不收（會被擋回）。不限 target.people，同一件事其他人的表態也可以一起交（要是網站上已有的人物）。'
           || '查不到任何公開表態 → no_change，outcome=not_found，checked_urls 列你查過的網址。',
         ARRAY['縣市議會議事錄與質詢紀錄（*.gov.tw）', '立法院議事暨公報資訊網（ppg.ly.gov.tw）', '政府新聞稿與施政報告（*.gov.tw）', '可靠媒體報導'],
         1, COALESCE(x.region, '全國')
    FROM due x
$$;

CREATE OR REPLACE FUNCTION dispatch_gap_recompute_lineage_events(p_keys TEXT[])
RETURNS TABLE (task_id TEXT, task_type TEXT, target JSONB, what_we_need TEXT, hint_sources TEXT[], reward INTEGER, region TEXT)
LANGUAGE sql STABLE AS $$
  WITH s AS (
    SELECT st.event_recheck_days AS d_re, st.gap_not_found_days AS d_nf, st.open_cap_per_arm AS cap, activity_today() AS today
      FROM lineage_settings st
     WHERE st.id = 1 AND st.enabled AND activity_today() >= st.dispatch_start_on
  ),
  cur AS (
    SELECT DISTINCT ON (x.lineage_id) x.lineage_id, x.phase, x.text, x.as_of
      FROM lineage_statuses x
     ORDER BY x.lineage_id, x.as_of DESC
  ),
  ev AS (
    SELECT e.lineage_id, MAX(e.occurred_on) AS last_on, COUNT(*) AS n
      FROM lineage_events e
     WHERE e.removed_at IS NULL
     GROUP BY e.lineage_id
  ),
  due AS (
    SELECT l.id AS lineage_id, l.title, l.summary, l.level, l.region, l.sub_region, l.category, l.created_at,
           c.phase, c.text AS cur_text, c.as_of AS cur_as_of, v.last_on, COALESCE(v.n, 0) AS n_events, s.today, s.cap,
           CASE WHEN v.lineage_id IS NULL THEN 'none' ELSE 'stale' END AS reason
      FROM lineages l
      CROSS JOIN s
      LEFT JOIN cur c ON c.lineage_id = l.id
      LEFT JOIN ev v ON v.lineage_id = l.id
     WHERE EXISTS (SELECT 1 FROM policies pl WHERE pl.lineage_id = l.id AND pl.removed_at IS NULL AND policy_is_elected_term(pl.id))
       AND l.id IN (SELECT substring(k from '[0-9a-fA-F-]{36}$')::UUID FROM unnest(p_keys) k WHERE k ~ '^lineage:[0-9a-fA-F-]{36}$')  -- [KEY]
       AND (v.lineage_id IS NULL
            OR (c.phase IN ('planning', 'approved', 'in_progress', 'paused') AND v.last_on < s.today - s.d_re))
       AND NOT EXISTS (
         SELECT 1 FROM contributions k
          WHERE k.contribution_type = 'lineage_event' AND k.status IN ('pending', 'verified', 'disputed', 'apply_failed')
            AND k.payload->>'lineage_id' = l.id::TEXT)
       AND NOT EXISTS (
         SELECT 1 FROM task_checks tc
          WHERE tc.task_id LIKE 'auto:lineage_event_missing:' || l.id::TEXT || ':%'
            AND tc.outcome = 'not_found'
            AND tc.checked_at > now() - make_interval(days => s.d_nf))
  ),
  fp AS (
    SELECT d.*, substr(md5(d.reason || ':' || COALESCE(d.last_on::TEXT, '')), 1, 8) AS fp FROM due d
  )
  SELECT 'auto:lineage_event_missing:' || x.lineage_id::TEXT || ':' || x.fp,
         'lineage_event_missing',
         jsonb_strip_nulls(jsonb_build_object(
           'lineage_id', x.lineage_id, 'lineage_title', x.title, 'summary', x.summary, 'level', x.level, 'region', x.region,
           'sub_region', x.sub_region, 'category', x.category, 'today', x.today, 'reason', x.reason,
           'current_status', CASE WHEN x.cur_as_of IS NULL THEN NULL
                                  ELSE jsonb_build_object('phase', x.phase, 'text', x.cur_text, 'as_of', x.cur_as_of) END,
           'last_event_on', x.last_on, 'events_count', x.n_events)),
         CASE WHEN x.reason = 'none'
              THEN '脈絡「' || x.title || '」還沒有任何事件紀錄。'
              ELSE '脈絡「' || x.title || '」最近一筆事件是 ' || x.last_on::TEXT || '，之後可能又有新的決定。' END
           || '請找這件事政府或議會**已經做成的決定**：拍板（decided）、核定（approved）、編列預算（budget_added）、預算刪減（budget_cut）、動工或開辦（started）、完工或上路（completed）、暫緩（paused）、喊卡或終止（cancelled）、重啟（resumed）；提案、規劃、受訪表示不算。'
           || '用 lineage_event 交：每個決定一項，occurred_on 填決定當天（不是報導日），level／region／sub_region 填做決定的那一級與地方，decided_by 填機關名，description 只寫發生了什麼（10～300 字，不評價），source_locator 寫在出處哪裡；'
           || '知道是誰提案或爭取的，填 initiator_politician_id（網站上已有的人物）。同一天同一機關同一種型態的多項決定合併成一項、description 分點寫；一筆最多 10 項。'
           || '日期必須落在這件事涉及的人的當選任期內，選前的不收。查不到 → no_change，outcome=not_found，checked_urls 列你查過的網址。',
         ARRAY['縣市議會議事錄與公報（*.gov.tw）', '政府公告與新聞稿（*.gov.tw）', '總預算書與計畫書', '可靠媒體報導'],
         1, COALESCE(x.region, '全國')
    FROM fp x
$$;

-- ------------------------------------------------------------
-- 4. 上限搬到總表：常駐表存不分上限的全部到期脈絡，總表讀的時候才排名套上限
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION dispatch_gap_rows_lineage_capped()
RETURNS TABLE (arm TEXT, task_id TEXT, task_type TEXT, target JSONB, what_we_need TEXT, hint_sources TEXT[], reward INTEGER, region TEXT)
LANGUAGE sql STABLE AS $$
  WITH s AS (
    SELECT st.open_cap_per_arm AS cap
      FROM lineage_settings st
     WHERE st.id = 1 AND st.enabled AND activity_today() >= st.dispatch_start_on
  ),
  open_rows AS (
    SELECT g.*, (g.target ->> 'lineage_id')::UUID AS lineage_id
      FROM dispatch_gap_rows_all() g
     WHERE g.arm IN ('lineage_status', 'lineage_stances', 'lineage_events')
  ),
  ranked AS (
    SELECT o.*, row_number() OVER (
             PARTITION BY o.arm
             ORDER BY (EXISTS (SELECT 1 FROM task_dispatches td WHERE td.task_id = o.task_id)) DESC,
                      l.created_at, o.lineage_id) AS rn
      FROM open_rows o
      JOIN lineages l ON l.id = o.lineage_id
  )
  SELECT r.arm, r.task_id, r.task_type, r.target, r.what_we_need, r.hint_sources, r.reward, r.region
    FROM ranked r
    CROSS JOIN s
   WHERE s.cap IS NULL OR r.rn <= s.cap
$$;

CREATE OR REPLACE FUNCTION dispatch_gap_lineages_of_politician(p_pid UUID) RETURNS SETOF TEXT
LANGUAGE sql STABLE AS $$
  -- 這個人涉及的脈絡（政見持有人、參與者、首長所在縣市）：含他併入的那個人、併入他的那些人（立場名單用保留者的 id 算，見 lineage_stances 臂的 raw）
  WITH s AS (
    SELECT p_pid AS pid
    UNION SELECT p.merged_into FROM politicians p WHERE p.id = p_pid AND p.merged_into IS NOT NULL
    UNION SELECT p.id FROM politicians p WHERE p.merged_into = p_pid
  )
  SELECT DISTINCT q.x FROM (
    SELECT pl.lineage_id::TEXT AS x FROM policies pl WHERE pl.lineage_id IS NOT NULL AND pl.politician_id IN (SELECT s.pid FROM s)
    UNION ALL
    SELECT lp.lineage_id::TEXT FROM lineage_participants lp WHERE lp.politician_id IN (SELECT s.pid FROM s)
    UNION ALL
    -- 首長：沒有政見也不是參與者的當選首長，也列在同縣市脈絡的立場名單裡（改名、併入要跟著換）
    SELECT l.id::TEXT
      FROM politician_elections pe
      JOIN regions r ON r.id = pe.region_id
      JOIN lineages l ON replace(l.region, '臺', '台') = replace(r.region, '臺', '台')
     WHERE pe.politician_id IN (SELECT s.pid FROM s) AND pe.candidacy_status = 'elected'
       AND pe.election_type IN ('縣市長', '鄉鎮市長', '直轄市山地原住民區長')
  ) q
$$;

REVOKE ALL ON FUNCTION dispatch_gap_recompute_policy_dup(TEXT[]) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION dispatch_gap_full_lineage_status() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION dispatch_gap_full_lineage_stances() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION dispatch_gap_full_lineage_events() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION dispatch_gap_recompute_lineage_status(TEXT[]) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION dispatch_gap_recompute_lineage_stances(TEXT[]) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION dispatch_gap_recompute_lineage_events(TEXT[]) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION dispatch_gap_rows_lineage_capped() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION dispatch_gap_lineages_of_politician(UUID) FROM PUBLIC, anon, authenticated;
COMMENT ON FUNCTION dispatch_gap_recompute_policy_dup(TEXT[]) IS '20261201010000：policy_dup 的按鍵版（單位鍵＝politician:<人物 id>），本體同 contribution_auto_tasks_policy_dup()、只多一行 [KEY] 鍵過濾。';
COMMENT ON FUNCTION dispatch_gap_full_lineage_status() IS '20261201010000：lineage_status 的整表版（不分上限）：本體同 contribution_auto_tasks_lineage_status()，拿掉 ranked 上限區塊。上限在總表讀取時套（dispatch_gap_rows_lineage_capped）。';
COMMENT ON FUNCTION dispatch_gap_full_lineage_stances() IS '20261201010000：lineage_stances 的整表版（不分上限）：本體同 contribution_auto_tasks_lineage_stances()，拿掉 ranked 上限區塊。';
COMMENT ON FUNCTION dispatch_gap_full_lineage_events() IS '20261201010000：lineage_events 的整表版（不分上限）：本體同 contribution_auto_tasks_lineage_events()，拿掉 ranked 上限區塊。';
COMMENT ON FUNCTION dispatch_gap_recompute_lineage_status(TEXT[]) IS '20261201010000：lineage_status 的按鍵版（單位鍵＝lineage:<脈絡 id>），本體同整表版、只多一行 [KEY] 鍵過濾。';
COMMENT ON FUNCTION dispatch_gap_recompute_lineage_stances(TEXT[]) IS '20261201010000：lineage_stances 的按鍵版（單位鍵＝lineage:<脈絡 id>），本體同整表版、只多三行 [KEY] 鍵過濾（脈絡、政見持有人、參與者各一）。';
COMMENT ON FUNCTION dispatch_gap_recompute_lineage_events(TEXT[]) IS '20261201010000：lineage_events 的按鍵版（單位鍵＝lineage:<脈絡 id>），本體同整表版、只多一行 [KEY] 鍵過濾。';
COMMENT ON FUNCTION dispatch_gap_rows_lineage_capped() IS '20261201010000：常駐表開著的脈絡三支列，各臂依「已在派工列的先留、再依脈絡建立時間」排名，套 lineage_settings.open_cap_per_arm 上限（空＝不設；起跑日前或總開關關著回 0 列）。輸出與三支原臂函式逐列相同。總表 tail 在這三支 live 時讀它。';
COMMENT ON FUNCTION dispatch_gap_lineages_of_politician(UUID) IS '20261201010000：這個人涉及的脈絡 id（政見持有人、參與者、首長所在縣市，含併入關係）；觸發器用它找立場名單會變的脈絡。';

-- ------------------------------------------------------------
-- 5. 登記四支臂
-- ------------------------------------------------------------
INSERT INTO dispatch_gap_arm_keys (arm, full_fn, recompute_fn, key_expr_desc, key_example) VALUES
  ('policy_dup', 'contribution_auto_tasks_policy_dup()', 'dispatch_gap_recompute_policy_dup(text[])',
   '同一人同屆同分類有標題正規化後相似（trigram>=0.8）的兩筆政見、這份清單還沒人逐組比對過：gap_key＝task_id（auto:duplicate_policy:<人物 id>:<清單指紋>）；scope_key＝politician:<人物 id>（清單指紋變了只換號、不換單位）。事件來源：policies（標題、說明、分類、屆別、移除、人物）、politicians（姓名、縣市、併入）、policy_dupe_reviews（已比對過的清單指紋）、regions（縣市名，標題正規化要去地名，改動發整臂事件）',
   'auto:duplicate_policy:6f1c…:ab12cd34 → politician:6f1c…'),
  ('lineage_status', 'dispatch_gap_full_lineage_status()', 'dispatch_gap_recompute_lineage_status(text[])',
   '有合格政見的脈絡沒有現況或現況過期：gap_key＝task_id（auto:lineage_status_stale:<脈絡 id>:<現況日期或 none>）；scope_key＝lineage:<脈絡 id>。整表版是不分上限的複本 dispatch_gap_full_lineage_status()（同時開著的上限改在總表讀取時套，見 dispatch_gap_rows_lineage_capped）。事件來源：lineages、policies（掛脈絡、移除、屆別、人物）、lineage_statuses、參選紀錄與選舉（已投票且當選）、等票的 lineage_status 交件、task_checks（查無紀錄冷卻）、lineage_settings。日期翻轉：每次整臂（target.today 與天數門檻）',
   'auto:lineage_status_stale:6f1c…:2026-08-01 → lineage:6f1c…'),
  ('lineage_stances', 'dispatch_gap_full_lineage_stances()', 'dispatch_gap_recompute_lineage_stances(text[])',
   '有合格政見的脈絡，首長、政見持有人、參與者裡還沒有立場紀錄的人：gap_key＝task_id（auto:lineage_stance_missing:<脈絡 id>:<名單雜湊 8 碼>）；scope_key＝lineage:<脈絡 id>。整表版是不分上限的複本。事件來源：lineages、policies、lineage_participants、lineage_stances、politicians（姓名、併入）、參選紀錄（當選、職位、縣市）、regions、選舉、等票的 lineage_stance 交件、task_checks、lineage_settings。日期翻轉：投票日與起跑日前後整臂',
   'auto:lineage_stance_missing:6f1c…:ab12cd34 → lineage:6f1c…'),
  ('lineage_events', 'dispatch_gap_full_lineage_events()', 'dispatch_gap_recompute_lineage_events(text[])',
   '有合格政見的脈絡完全沒有事件、或進行中卻太久沒有新事件：gap_key＝task_id（auto:lineage_event_missing:<脈絡 id>:<原因與最近事件日雜湊 8 碼>）；scope_key＝lineage:<脈絡 id>。整表版是不分上限的複本。事件來源：lineages、policies、lineage_events、lineage_statuses（階段）、參選紀錄與選舉、等票的 lineage_event 交件、task_checks、lineage_settings。日期翻轉：每次整臂（target.today 與事件重查天數）',
   'auto:lineage_event_missing:6f1c…:ab12cd34 → lineage:6f1c…')
ON CONFLICT (arm) DO UPDATE SET full_fn = EXCLUDED.full_fn, recompute_fn = EXCLUDED.recompute_fn,
  key_expr_desc = EXCLUDED.key_expr_desc, key_example = EXCLUDED.key_example;


-- ------------------------------------------------------------
-- 6. 總表本體 tail：以 20261128070000 版為底，只改兩處（通用 live 分支排除脈絡三支、多一個讀 dispatch_gap_rows_lineage_capped 的分支）
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION contribution_auto_tasks_arms_tail(p_arms TEXT[] DEFAULT NULL, p_keys TEXT[] DEFAULT NULL)
RETURNS TABLE (task_id TEXT, task_type TEXT, target JSONB, what_we_need TEXT, hint_sources TEXT[], reward INTEGER, region TEXT, arm TEXT, opened_by JSONB)
LANGUAGE sql STABLE SET work_mem = '16MB' SET hash_mem_multiplier = '1' AS $$
  WITH -- >>> 缺口二段式（20261126180000）：模式是 live 的臂名（全 off 時是空集合）；這些臂改讀 dispatch_gaps 開著的列，其餘照舊即時算
       live_arms AS MATERIALIZED (SELECT a.arm FROM dispatch_gap_arms a WHERE a.mode = 'live'),
       -- <<< 缺口二段式
       raw AS (SELECT r0.* FROM contribution_auto_tasks_raw() r0
                WHERE ('raw:' || r0.task_type) NOT IN (SELECT l.arm FROM live_arms l)  -- 缺口二段式：raw 各任務型別各自的模式
               UNION ALL
               SELECT g.task_id, g.task_type, g.target, g.what_we_need, g.hint_sources, g.reward, g.region FROM dispatch_gap_rows_all() g
                WHERE g.arm LIKE 'raw:%' AND g.arm IN (SELECT l.arm FROM live_arms l)),
       due AS (SELECT d0.* FROM contribution_auto_tasks_deadline_due() d0
                WHERE NOT EXISTS (SELECT 1 FROM live_arms l WHERE l.arm = 'deadline_due')  -- 缺口二段式
               UNION ALL
               SELECT g.task_id, g.task_type, g.target, g.what_we_need, g.hint_sources, g.reward, g.region FROM dispatch_gap_rows_all() g
                WHERE g.arm = 'deadline_due' AND EXISTS (SELECT 1 FROM live_arms l WHERE l.arm = 'deadline_due')),
       -- 姓名看起來是測試資料的人物（2026-10-08）：他們的任務只走 placeholder_politician（見檔頭）
       ph AS MATERIALIZED (SELECT p.id::TEXT AS pid FROM politicians p WHERE politician_name_is_placeholder(p.name)),
       phe AS MATERIALIZED (SELECT pe.id AS peid FROM politician_elections pe JOIN politicians p ON p.id = pe.politician_id WHERE politician_name_is_placeholder(p.name)),
       -- >>> 名單清查收斂：名冊類差異按單位彙總（開關關著就不算）；原臂在開關開著時停用，單位清查掛 items（見 20261101020000）
       -- 20261128070000：roster_unit_findings 是 live 時讀常駐表的還原函式，否則照舊即時算（兩段各有一次性條件，只會跑其中一支）
       fnd AS MATERIALIZED (SELECT * FROM roster_unit_findings() WHERE roster_unify_on() AND NOT EXISTS (SELECT 1 FROM live_arms l WHERE l.arm = 'roster_unit_findings')
                            UNION ALL
                            SELECT * FROM dispatch_gap_rows_roster_unit_findings() WHERE roster_unify_on() AND EXISTS (SELECT 1 FROM live_arms l WHERE l.arm = 'roster_unit_findings')),
       -- <<< 名單清查收斂
       tagged0 AS (
  SELECT 'raw:' || r.task_type AS arm, r.task_id, r.task_type, r.target,
         r.what_we_need || CASE WHEN r.task_type = 'roster_check'
                                 AND r.target->>'election_type' IN ('鄉鎮市長', '鄉鎮市民代表', '直轄市山地原住民區長', '直轄市山地原住民區民代表')
                                THEN '【這種選舉】每筆 candidacy 都要填 sub_region＝候選人所在的鄉鎮市區（例：東港鎮、茂林區），不要只填縣市。'
                                ELSE '' END AS what_we_need,
         r.hint_sources, r.reward, r.region
    FROM raw r
   WHERE (r.task_type <> 'roster_check' OR roster_scope_covers(r.target->>'election_type', r.region))
     AND NOT (r.task_type = 'progress_stale' AND EXISTS (SELECT 1 FROM due d WHERE d.target->>'policy_id' = r.target->>'policy_id'))
  UNION ALL SELECT 'dup' AS arm, t.* FROM contribution_auto_tasks_dup() t WHERE NOT EXISTS (SELECT 1 FROM live_arms l WHERE l.arm = 'dup') AND contribution_arm_selected(p_arms, 'dup')
  UNION ALL SELECT 'legacy' AS arm, t.* FROM contribution_auto_tasks_legacy() t WHERE NOT EXISTS (SELECT 1 FROM live_arms l WHERE l.arm = 'legacy') AND contribution_arm_selected(p_arms, 'legacy')
  UNION ALL SELECT 'mismatch' AS arm, t.* FROM contribution_auto_tasks_mismatch() t WHERE NOT EXISTS (SELECT 1 FROM live_arms l WHERE l.arm = 'mismatch') AND contribution_arm_selected(p_arms, 'mismatch')
  UNION ALL SELECT 'policy_dup' AS arm, t.* FROM contribution_auto_tasks_policy_dup() t WHERE NOT EXISTS (SELECT 1 FROM live_arms l WHERE l.arm = 'policy_dup') AND contribution_arm_selected(p_arms, 'policy_dup')
  UNION ALL SELECT 'not_running' AS arm, t.* FROM contribution_auto_tasks_not_running() t WHERE NOT EXISTS (SELECT 1 FROM live_arms l WHERE l.arm = 'not_running') AND contribution_arm_selected(p_arms, 'not_running')
  UNION ALL SELECT 'mayor_policies' AS arm, t.* FROM contribution_auto_tasks_mayor_policies() t WHERE NOT EXISTS (SELECT 1 FROM live_arms l WHERE l.arm = 'mayor_policies') AND contribution_arm_selected(p_arms, 'mayor_policies')
  UNION ALL SELECT 'term_policies' AS arm, t.* FROM contribution_auto_tasks_term_policies() t WHERE NOT EXISTS (SELECT 1 FROM live_arms l WHERE l.arm = 'term_policies') AND contribution_arm_selected(p_arms, 'term_policies')
  UNION ALL SELECT 'roster_villages' AS arm, t.* FROM contribution_auto_tasks_roster_villages() t WHERE NOT EXISTS (SELECT 1 FROM live_arms l WHERE l.arm = 'roster_villages') AND contribution_arm_selected(p_arms, 'roster_villages')
  UNION ALL SELECT 'township_gap' AS arm, t.* FROM contribution_auto_tasks_township_gap() t WHERE NOT roster_unify_on() AND NOT EXISTS (SELECT 1 FROM live_arms l WHERE l.arm = 'township_gap') AND contribution_arm_selected(p_arms, 'township_gap')  -- 名單清查收斂：併進 roster_check
  UNION ALL SELECT 'region_gap' AS arm, t.* FROM contribution_auto_tasks_region_gap() t WHERE NOT roster_unify_on() AND NOT EXISTS (SELECT 1 FROM live_arms l WHERE l.arm = 'region_gap') AND contribution_arm_selected(p_arms, 'region_gap')  -- 名單清查收斂：併進 roster_check
  UNION ALL SELECT 'elected_missing' AS arm, t.* FROM contribution_auto_tasks_elected_missing() t WHERE NOT roster_unify_on() AND NOT EXISTS (SELECT 1 FROM live_arms l WHERE l.arm = 'elected_missing') AND contribution_arm_selected(p_arms, 'elected_missing')  -- 名單清查收斂：併進 roster_check
  UNION ALL SELECT 'roster_cec_gap' AS arm, t.* FROM contribution_auto_tasks_roster_cec_gap() t WHERE NOT EXISTS (SELECT 1 FROM live_arms l WHERE l.arm = 'roster_cec_gap') AND contribution_arm_selected(p_arms, 'roster_cec_gap')
  UNION ALL SELECT 'district_seats' AS arm, t.* FROM contribution_auto_tasks_district_seats() t WHERE NOT EXISTS (SELECT 1 FROM live_arms l WHERE l.arm = 'district_seats') AND contribution_arm_selected(p_arms, 'district_seats')
  UNION ALL SELECT 'policy_elements' AS arm, t.* FROM contribution_auto_tasks_policy_elements() t WHERE NOT EXISTS (SELECT 1 FROM live_arms l WHERE l.arm = 'policy_elements') AND contribution_arm_selected(p_arms, 'policy_elements')
  UNION ALL SELECT 'deadline_due' AS arm, t.* FROM due t WHERE contribution_arm_selected(p_arms, 'deadline_due')
  UNION ALL SELECT 'lineage_candidates' AS arm, t.* FROM contribution_auto_tasks_lineage_candidates() t WHERE NOT EXISTS (SELECT 1 FROM live_arms l WHERE l.arm = 'lineage_candidates') AND contribution_arm_selected(p_arms, 'lineage_candidates')
  UNION ALL SELECT 'handover_missing' AS arm, t.* FROM contribution_auto_tasks_handover_missing() t WHERE NOT EXISTS (SELECT 1 FROM live_arms l WHERE l.arm = 'handover_missing') AND contribution_arm_selected(p_arms, 'handover_missing')
  UNION ALL SELECT 'lineage_roles' AS arm, t.* FROM contribution_auto_tasks_lineage_roles() t WHERE NOT EXISTS (SELECT 1 FROM live_arms l WHERE l.arm = 'lineage_roles') AND contribution_arm_selected(p_arms, 'lineage_roles')
  UNION ALL SELECT 'lineage_links' AS arm, t.* FROM contribution_auto_tasks_lineage_links() t WHERE NOT EXISTS (SELECT 1 FROM live_arms l WHERE l.arm = 'lineage_links') AND contribution_arm_selected(p_arms, 'lineage_links')
  UNION ALL SELECT 'career_sources' AS arm, t.* FROM contribution_auto_tasks_career_sources() t WHERE NOT EXISTS (SELECT 1 FROM live_arms l WHERE l.arm = 'career_sources') AND contribution_arm_selected(p_arms, 'career_sources')
  UNION ALL SELECT 'withdrawn_filing' AS arm, t.* FROM contribution_auto_tasks_withdrawn_filing() t WHERE NOT EXISTS (SELECT 1 FROM live_arms l WHERE l.arm = 'withdrawn_filing') AND contribution_arm_selected(p_arms, 'withdrawn_filing')
  UNION ALL SELECT 'party_gap' AS arm, t.* FROM contribution_auto_tasks_party_gap() t WHERE NOT roster_unify_on() AND NOT EXISTS (SELECT 1 FROM live_arms l WHERE l.arm = 'party_gap') AND contribution_arm_selected(p_arms, 'party_gap')  -- 名單清查收斂：併進 roster_check
  UNION ALL SELECT 'party_roster' AS arm, t.* FROM contribution_auto_tasks_party_roster() t WHERE NOT roster_unify_on() AND NOT EXISTS (SELECT 1 FROM live_arms l WHERE l.arm = 'party_roster') AND contribution_arm_selected(p_arms, 'party_roster')  -- 名單清查收斂：併進 roster_check
  UNION ALL SELECT 'party_info' AS arm, t.* FROM contribution_auto_tasks_party_info() t WHERE NOT EXISTS (SELECT 1 FROM live_arms l WHERE l.arm = 'party_info') AND contribution_arm_selected(p_arms, 'party_info')
  UNION ALL SELECT 'placeholder_politicians' AS arm, t.* FROM contribution_auto_tasks_placeholder_politicians() t WHERE NOT EXISTS (SELECT 1 FROM live_arms l WHERE l.arm = 'placeholder_politicians') AND contribution_arm_selected(p_arms, 'placeholder_politicians')
  UNION ALL SELECT 'election_results' AS arm, t.* FROM contribution_auto_tasks_election_results() t WHERE NOT roster_unify_on() AND NOT EXISTS (SELECT 1 FROM live_arms l WHERE l.arm = 'election_results') AND contribution_arm_selected(p_arms, 'election_results')  -- 名單清查收斂：併進 roster_check
  UNION ALL SELECT 'owner_mismatch' AS arm, t.* FROM contribution_auto_tasks_owner_mismatch() t WHERE NOT roster_unify_on() AND NOT EXISTS (SELECT 1 FROM live_arms l WHERE l.arm = 'owner_mismatch') AND contribution_arm_selected(p_arms, 'owner_mismatch')  -- 名單清查收斂：併進 roster_check
  UNION ALL SELECT 'ballot_numbers' AS arm, t.* FROM contribution_auto_tasks_ballot_numbers() t WHERE NOT EXISTS (SELECT 1 FROM live_arms l WHERE l.arm = 'ballot_numbers') AND contribution_arm_selected(p_arms, 'ballot_numbers')
  UNION ALL SELECT 'manual_visitor' AS arm, t.* FROM contribution_auto_tasks_manual(true) t WHERE NOT EXISTS (SELECT 1 FROM live_arms l WHERE l.arm = 'manual_visitor') AND contribution_arm_selected(p_arms, 'manual_visitor')
  UNION ALL SELECT 'manual_open' AS arm, t.* FROM contribution_auto_tasks_manual(false) t WHERE NOT EXISTS (SELECT 1 FROM live_arms l WHERE l.arm = 'manual_open') AND contribution_arm_selected(p_arms, 'manual_open')
  UNION ALL SELECT 'regional_stats_missing' AS arm, t.* FROM contribution_auto_tasks_regional_stats_missing() t WHERE NOT EXISTS (SELECT 1 FROM live_arms l WHERE l.arm = 'regional_stats_missing') AND contribution_arm_selected(p_arms, 'regional_stats_missing')
  UNION ALL SELECT 'issue_too_broad' AS arm, t.* FROM contribution_auto_tasks_issue_too_broad() t WHERE NOT EXISTS (SELECT 1 FROM live_arms l WHERE l.arm = 'issue_too_broad') AND contribution_arm_selected(p_arms, 'issue_too_broad')
  UNION ALL SELECT 'lineage_status' AS arm, t.* FROM contribution_auto_tasks_lineage_status() t WHERE NOT EXISTS (SELECT 1 FROM live_arms l WHERE l.arm = 'lineage_status') AND contribution_arm_selected(p_arms, 'lineage_status')
  UNION ALL SELECT 'lineage_stances' AS arm, t.* FROM contribution_auto_tasks_lineage_stances() t WHERE NOT EXISTS (SELECT 1 FROM live_arms l WHERE l.arm = 'lineage_stances') AND contribution_arm_selected(p_arms, 'lineage_stances')
  UNION ALL SELECT 'lineage_events' AS arm, t.* FROM contribution_auto_tasks_lineage_events() t WHERE NOT EXISTS (SELECT 1 FROM live_arms l WHERE l.arm = 'lineage_events') AND contribution_arm_selected(p_arms, 'lineage_events')
  -- >>> 缺口二段式：模式是 live 的臂（raw 與 deadline_due 已在各自的 CTE 處理）改讀常駐表開著的列；名單清查收斂開關開著時，原本被閘掉的七支臂維持被閘掉
  -- 20261128070000：roster_unit_findings、roster_gap_units 的列不是臂輸出（沒有 task_type），由 fnd／gapu 讀，這裡排除
  UNION ALL SELECT g.arm, g.task_id, g.task_type, g.target, g.what_we_need, g.hint_sources, g.reward, g.region
    FROM dispatch_gap_rows_all() g
   WHERE g.arm IN (SELECT l.arm FROM live_arms l)
     AND g.arm NOT LIKE 'raw:%' AND g.arm <> 'deadline_due' AND g.arm NOT IN ('roster_unit_findings', 'roster_gap_units', 'lineage_status', 'lineage_stances', 'lineage_events') AND contribution_arm_selected(p_arms, g.arm)
     AND (g.arm NOT IN ('township_gap', 'region_gap', 'elected_missing', 'party_gap', 'party_roster', 'election_results', 'owner_mismatch') OR NOT roster_unify_on())
  -- >>> 20261201010000：脈絡三支的列要先套「同時開著的上限」才進總表（常駐表存不分上限的全部到期脈絡），不能走上面的通用分支
  UNION ALL SELECT g.arm, g.task_id, g.task_type, g.target, g.what_we_need, g.hint_sources, g.reward, g.region
    FROM dispatch_gap_rows_lineage_capped() g
   WHERE g.arm IN (SELECT l.arm FROM live_arms l) AND contribution_arm_selected(p_arms, g.arm)
  -- <<< 脈絡三支上限
  -- <<< 缺口二段式
       ),
       -- >>> 名單清查收斂：單位已經有 roster_check（raw、roster_villages、roster_cec_gap）就掛 items；沒有、但有差異的單位開一張（findings_only）
       tagged AS (
  SELECT t0.arm, t0.task_id, t0.task_type, t0.target || COALESCE(x.extra, '{}'::JSONB) AS target,
         CASE WHEN x.extra IS NULL THEN t0.what_we_need
              ELSE t0.what_we_need || ' ' || roster_unify_text((x.extra->>'items_count')::INTEGER, COALESCE(f.voted, t0.target->>'list_source' = 'cec', false)) END AS what_we_need,
         t0.hint_sources, t0.reward, t0.region
    FROM tagged0 t0
    LEFT JOIN fnd f ON t0.task_type = 'roster_check' AND f.task_id = t0.task_id
    CROSS JOIN LATERAL (SELECT CASE WHEN t0.task_type = 'roster_check' AND roster_unify_on() THEN roster_unify_attach(t0.target, f.items, f.items_count, f.kinds) END AS extra) x
  UNION ALL
  SELECT f.arm, f.task_id, 'roster_check', f.target, f.what_we_need, f.hint_sources, 2, f.county
    FROM fnd f
   WHERE NOT EXISTS (SELECT 1 FROM tagged0 t0 WHERE t0.task_id = f.task_id)
       ),
       -- <<< 名單清查收斂
       -- >>> 名單缺口只派有缺口的單位（20261103010000，policy-ops#180）：2026 的 roster_check 列，單位有缺口 → 缺口 items 併進 target.items；
       --     單位沒有 roster_check 列但有缺口 → 開一列；官方名冊鏡像新鮮、卻無缺口也無別種差異 → 不派（收回）。開關同 roster_unify_on()
       -- 20261128070000：roster_gap_units 是 live 時讀還原函式，否則照舊即時算
       gapu AS MATERIALIZED (SELECT * FROM roster_gap_units() WHERE roster_unify_on() AND NOT EXISTS (SELECT 1 FROM live_arms l WHERE l.arm = 'roster_gap_units')
                             UNION ALL
                             SELECT * FROM dispatch_gap_rows_roster_gap_units() WHERE roster_unify_on() AND EXISTS (SELECT 1 FROM live_arms l WHERE l.arm = 'roster_gap_units')),
       gapfresh AS MATERIALIZED (SELECT x.tid FROM roster_gap_fresh_units() AS x(tid) WHERE roster_unify_on()),
       tagged_g AS (
  SELECT t.arm, t.task_id, t.task_type,
         CASE WHEN gu.task_id IS NULL THEN t.target ELSE t.target || roster_gap_attach(t.target, gu.items, gu.items_count, gu.kinds) END AS target,
         CASE WHEN gu.task_id IS NULL THEN t.what_we_need ELSE t.what_we_need || ' ' || roster_gap_text() END AS what_we_need,
         t.hint_sources, t.reward, t.region
    FROM tagged t
    LEFT JOIN gapu gu ON t.task_type = 'roster_check' AND gu.task_id = roster_gap_tid(t.task_id)
   WHERE NOT (t.task_type = 'roster_check' AND t.task_id LIKE 'auto:roster_check:2026:%' AND gu.task_id IS NULL
              AND roster_gap_tid(t.task_id) IN (SELECT f.tid FROM gapfresh f)
              AND (COALESCE(t.target->'items_kinds', '{}'::JSONB) - '缺人' - '缺號次') = '{}'::JSONB)
  UNION ALL
  SELECT gu.arm, gu.task_id, 'roster_check', gu.target, gu.what_we_need, gu.hint_sources, 2, gu.county
    FROM gapu gu
   WHERE NOT EXISTS (SELECT 1 FROM tagged t WHERE t.task_type = 'roster_check' AND roster_gap_tid(t.task_id) = gu.task_id)
       ),
       -- <<< 名單缺口
       -- 每一列的選舉與職位（target 裡沒有就是「不屬於任何選舉」）；規則只對「臂×選舉×職位」各問一次，不是每一列問一次
       -- >>> 村里長進度：target 沒有職位的臂（進度追蹤的 progress_stale、deadline_due），若這支臂有規則要看職位（except_election_types 排除清單或 election_types 正向清單，任何一種），職位從人物在那一屆的參選紀錄補；其餘臂的分組一個字不變
       -- 兩種都要看：只看排除清單的話，排除規則一被停用，職位全是 NULL，「村里長、要流量」那條正向規則就永遠比對不到、缺口被無聲收回（agy 審查 #480）
       needs_etype AS MATERIALIZED (SELECT DISTINCT r.activity FROM activity_rules r WHERE r.enabled AND (r.except_election_types IS NOT NULL OR r.election_types IS NOT NULL)
                                    -- >>> 有人看才追：來源臂一律補職位（要照職位決定歸不歸流量臂）
                                    UNION SELECT s.arm FROM unnest(traffic_watch_source_arms()) AS s(arm)
                                    -- <<< 有人看才追
                                   ),
       -- <<< 村里長進度
       keyed0 AS (
  SELECT g.*, election_id_or_null(g.target->>'election_id') AS eid,
         COALESCE(NULLIF(g.target->>'election_type', ''),
                  CASE WHEN g.arm IN (SELECT n.activity FROM needs_etype n)
                       THEN (SELECT pe.election_type FROM politician_elections pe
                              WHERE pe.politician_id = uuid_or_null(g.target->>'politician_id') AND pe.election_id = election_id_or_null(g.target->>'election_id')
                              ORDER BY pe.id LIMIT 1) END) AS etype
    FROM tagged_g g
       ),
       -- >>> 有人看才追：來源臂裡、職位在 traffic_watch_levels 開著的列，改歸流量臂 traffic:<型別>（task_id、內容一個字不變，只換臂名）；其餘照舊
       traffic_levels AS MATERIALIZED (SELECT l.election_type FROM traffic_watch_levels l WHERE l.enabled),
       keyed AS (
  SELECT CASE WHEN k.arm = ANY (traffic_watch_source_arms()) AND k.etype IN (SELECT t.election_type FROM traffic_levels t)
              THEN traffic_watch_arm(k.arm) ELSE k.arm END AS arm,
         k.task_id, k.task_type, k.target, k.what_we_need, k.hint_sources, k.reward, k.region, k.eid, k.etype,
         k.arm AS src_arm  -- 臂與鍵篩選：改名成 traffic: 之前的來源臂名（20261128040000）
    FROM keyed0 k
       ),
       -- <<< 有人看才追
       opened AS (
  SELECT k.arm, k.eid, k.etype, o.source, o.rule_id, o.override_id, o.milestone_kind, o.milestone_on_date, o.expected_open_on, o.open_until
    FROM (SELECT x.arm, x.eid, x.etype
            FROM (SELECT DISTINCT d.arm, d.eid, d.etype FROM keyed d OFFSET 0) x
           WHERE activity_require_rule(x.arm) OFFSET 0) k  -- 每組（約 84 組）檢查一次；OFFSET 0 擋住檢查被推到 7 千多列上去
    LEFT JOIN LATERAL (  -- LEFT：窗口關著的組也留下來（o.source 是 NULL），旗標 gap.arms_all 開著時 seed 要看它們
      SELECT * FROM activity_open(k.arm, k.eid, k.etype)
       ORDER BY expected_open_on NULLS LAST, rule_id NULLS LAST, override_id NULLS LAST LIMIT 1
    ) o ON true
       )
  SELECT g.task_id, g.task_type, g.target, g.what_we_need, g.hint_sources, g.reward, g.region, g.arm,
         CASE WHEN w.ok THEN jsonb_strip_nulls(jsonb_build_object(
           'basis', o.source, 'arm', g.arm, 'rule_id', o.rule_id, 'override_id', o.override_id, 'election_id', g.eid,
           'milestone_kind', o.milestone_kind, 'milestone_on_date', o.milestone_on_date, 'expected_open_on', o.expected_open_on, 'open_until', o.open_until,
           'traffic_gate', CASE WHEN g.arm LIKE 'traffic:%' THEN true END)) END AS opened_by
    FROM keyed g
    JOIN opened o ON o.arm = g.arm AND COALESCE(o.eid, -1) = COALESCE(g.eid, -1) AND COALESCE(o.etype, '') = COALESCE(g.etype, '')
    -- >>> 流量開窗：窗口有開（o.source），而且是流量臂（traffic:）時，這一列的人物頁或政見頁要在 page_traffic_hot；沒開的列照舊（旗標 gap.arms_all 開著時留下，opened_by 是 NULL）
    CROSS JOIN LATERAL (SELECT o.source IS NOT NULL AND (g.arm NOT LIKE 'traffic:%' OR EXISTS (
           SELECT 1 FROM page_traffic_hot h
            WHERE (h.kind = 'politician' AND h.target_id = g.target->>'politician_id') OR (h.kind = 'policy' AND h.target_id = g.target->>'policy_id'))) AS ok) w
    -- <<< 流量開窗
   WHERE (w.ok OR (SELECT current_setting('gap.arms_all', true) = 'on'))  -- 旗標沒設（預設）＝只回開著的列；一個 InitPlan，不是每列算
     AND (g.arm = 'placeholder_politicians'
      OR NOT (EXISTS (SELECT 1 FROM ph WHERE strpos(g.target::TEXT, ph.pid) > 0)
              OR EXISTS (SELECT 1 FROM phe WHERE g.target->'politician_election_ids' @> to_jsonb(phe.peid) OR g.target->>'politician_election_id' = phe.peid::TEXT)))
     -- >>> 臂與鍵篩選（20261128040000）：p_arms／p_keys 都是 NULL＝全量；給了就只回這批臂（輸出臂名或來源臂名在 p_arms 內）、這批鍵（'*' 不限）的列
     AND (p_arms IS NULL OR g.arm = ANY (p_arms) OR g.src_arm = ANY (p_arms))
     AND (p_keys IS NULL OR '*' = ANY (p_keys) OR dispatch_gap_scope_key(g.src_arm, g.task_id) = ANY (p_keys))
     -- <<< 臂與鍵篩選
$$;
REVOKE ALL ON FUNCTION contribution_auto_tasks_arms_tail FROM PUBLIC, anon, authenticated;
COMMENT ON FUNCTION contribution_auto_tasks_arms_tail IS '派工總表本體（20261201010000 起脈絡三支 live 時先套同時開著的上限；20261128040000 從 contribution_auto_tasks_arms 抽出；20261128070000 起 fnd／gapu 在 roster_unit_findings、roster_gap_units 是 live 時讀常駐表）。p_arms／p_keys 都是 NULL＝全量，與 contribution_auto_tasks_arms() 逐列相同；給了就只回這批臂與鍵的列（子集＝全量用同樣條件過濾）。臂集合對 roster_villages、roster_cec_gap、raw:roster_check 一律不剪。';


-- ------------------------------------------------------------
-- 7. 觸發器函式 dispatch_gap_on_change_cb()：以 20261130210000 版為底（第一到第三批），擴充四支新臂的來源（不另建函式）
--    入列單位：重複政見＝人物（scope_key＝politician:<id>）；脈絡三支＝脈絡（scope_key＝lineage:<id>）。
--    · policies：新舊兩個人的 policy_dup；新舊兩條脈絡的三支（lineage_id、移除、屆別、人物變了）
--    · politician_elections：這個人涉及的脈絡三支；首長職位另入該縣市脈絡的立場
--    · politicians：姓名、縣市、併入→policy_dup；姓名、併入→他涉及的脈絡的立場
--    · elections：三支整臂；regions：policy_dup 與立場整臂
--    · lineages／lineage_statuses／lineage_events／lineage_participants／lineage_stances：該脈絡對應的臂
--    · lineage_settings：三支整臂（上限不算）；task_checks：查無紀錄冷卻；contributions：等票的現況、立場、事件交件
--    · policy_dupe_reviews：該人的 policy_dup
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
  v_pd    BOOLEAN := true;
  v_ln    BOOLEAN := true;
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
      v_cols := ARRAY['title', 'description', 'category', 'election_id', 'removed_at', 'politician_id'];
      SELECT EXISTS (SELECT 1 FROM unnest(v_cols) c WHERE v_old -> c IS DISTINCT FROM v_new -> c) INTO v_pd;
      v_cols := ARRAY['lineage_id', 'removed_at', 'election_id', 'politician_id'];
      SELECT EXISTS (SELECT 1 FROM unnest(v_cols) c WHERE v_old -> c IS DISTINCT FROM v_new -> c) INTO v_ln;
      IF NOT (v_pm OR v_pv OR v_pe OR v_mp OR v_pl OR v_dl OR v_pd OR v_ln) THEN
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
    -- 第四批：重複政見（這個人的政見清單變了：新舊兩個人都入）、脈絡三支（政見掛的脈絡、移除、屆別、人物變了：新舊兩條脈絡都入）
    IF v_pd THEN
      FOR v_t IN SELECT DISTINCT x FROM unnest(ARRAY[v_new ->> 'politician_id', v_old ->> 'politician_id']) x WHERE x IS NOT NULL LOOP
        PERFORM dispatch_gap_enqueue('policy_dup', 'politician:' || v_t, v_kind);
      END LOOP;
    END IF;
    IF v_ln THEN
      FOR v_t IN SELECT DISTINCT x FROM unnest(ARRAY[v_new ->> 'lineage_id', v_old ->> 'lineage_id']) x WHERE x IS NOT NULL LOOP
        PERFORM dispatch_gap_enqueue('lineage_status', 'lineage:' || v_t, v_kind);
        PERFORM dispatch_gap_enqueue('lineage_stances', 'lineage:' || v_t, v_kind);
        PERFORM dispatch_gap_enqueue('lineage_events', 'lineage:' || v_t, v_kind);
      END LOOP;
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
    -- 第四批：當選、落選、屆別、職位、縣市變了，這個人涉及的脈絡（政見持有人、參與者、含併入關係）三支都會換面；
    --   首長職位另外會改「該縣市脈絡的首長名單」，只影響立場那一支
    IF v_core THEN
      FOR v_t IN SELECT DISTINCT y.v FROM (
                   SELECT h.v FROM dispatch_gap_lineages_of_politician((v_new ->> 'politician_id')::UUID) AS h(v) WHERE v_new IS NOT NULL
                   UNION ALL SELECT h.v FROM dispatch_gap_lineages_of_politician((v_old ->> 'politician_id')::UUID) AS h(v) WHERE v_old IS NOT NULL) y LOOP
        PERFORM dispatch_gap_enqueue('lineage_status', 'lineage:' || v_t, v_kind);
        PERFORM dispatch_gap_enqueue('lineage_stances', 'lineage:' || v_t, v_kind);
        PERFORM dispatch_gap_enqueue('lineage_events', 'lineage:' || v_t, v_kind);
      END LOOP;
      IF COALESCE(v_new ->> 'election_type', '') IN ('縣市長', '鄉鎮市長', '直轄市山地原住民區長')
         OR COALESCE(v_old ->> 'election_type', '') IN ('縣市長', '鄉鎮市長', '直轄市山地原住民區長') THEN
        FOR v_t IN SELECT l.id::TEXT FROM lineages l
                    WHERE EXISTS (SELECT 1 FROM regions r
                                   WHERE r.id::TEXT IN (COALESCE(v_new ->> 'region_id', ''), COALESCE(v_old ->> 'region_id', ''))
                                     AND replace(r.region, '臺', '台') = replace(l.region, '臺', '台')) LOOP
          PERFORM dispatch_gap_enqueue('lineage_stances', 'lineage:' || v_t, v_kind);
        END LOOP;
      END IF;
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
    -- 第四批：姓名、縣市、併入別人變了：他名下政見清單的重複清查；姓名、併入變了：他涉及的脈絡的立場名單
    IF v_name OR (v_old -> 'merged_into' IS DISTINCT FROM v_new -> 'merged_into') THEN
      PERFORM dispatch_gap_enqueue('policy_dup', 'politician:' || (v_row ->> 'id'), v_kind);
    END IF;
    IF (v_old -> 'name' IS DISTINCT FROM v_new -> 'name') OR (v_old -> 'merged_into' IS DISTINCT FROM v_new -> 'merged_into') THEN
      FOR v_t IN SELECT h.v FROM dispatch_gap_lineages_of_politician((v_row ->> 'id')::UUID) AS h(v) LOOP
        PERFORM dispatch_gap_enqueue('lineage_stances', 'lineage:' || v_t, v_kind);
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
    -- 第四批：投票日、選舉原因變了，脈絡三支的資格（已投票且當選）、首長任期整個換面
    PERFORM dispatch_gap_enqueue('lineage_status', '*', v_kind);
    PERFORM dispatch_gap_enqueue('lineage_stances', '*', v_kind);
    PERFORM dispatch_gap_enqueue('lineage_events', '*', v_kind);

  ELSIF TG_TABLE_NAME = 'regions' THEN
    PERFORM dispatch_gap_enqueue('raw:profile_gap', '*', v_kind);
    PERFORM dispatch_gap_enqueue('raw:policy_missing', '*', v_kind);
    PERFORM dispatch_gap_enqueue('raw:candidacy_source_missing', '*', v_kind);
    PERFORM dispatch_gap_enqueue('raw:candidate_status_stale', '*', v_kind);
    PERFORM dispatch_gap_enqueue('not_running', '*', v_kind);
    PERFORM dispatch_gap_enqueue('policy_elements', '*', v_kind);
    PERFORM dispatch_gap_enqueue('withdrawn_filing', '*', v_kind);
    -- 第四批：縣市名改了，重複政見的標題正規化（去地名）與脈絡的縣市比對（立場那一支的首長名單）都會變
    PERFORM dispatch_gap_enqueue('policy_dup', '*', v_kind);
    PERFORM dispatch_gap_enqueue('lineage_stances', '*', v_kind);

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
    ELSIF v_ct IN ('lineage_status', 'lineage_stance', 'lineage_event') THEN
      -- 第四批：等票的脈絡現況、立場、事件交件（在途就先不派）；更新時新舊兩邊的脈絡都入
      FOR v_t IN SELECT DISTINCT x FROM unnest(ARRAY[v_new -> 'payload' ->> 'lineage_id', v_old -> 'payload' ->> 'lineage_id']) x
                  WHERE x ~ '^[0-9a-fA-F-]{36}$' LOOP
        PERFORM dispatch_gap_enqueue(CASE v_ct WHEN 'lineage_status' THEN 'lineage_status' WHEN 'lineage_stance' THEN 'lineage_stances' ELSE 'lineage_events' END,
                                     'lineage:' || v_t, v_kind);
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

  ELSIF TG_TABLE_NAME = 'policy_dupe_reviews' THEN
    -- 第四批：這份清單已經逐組比對過、沒有重複（指紋）
    FOR v_t IN SELECT DISTINCT x FROM unnest(ARRAY[v_new ->> 'politician_id', v_old ->> 'politician_id']) x WHERE x IS NOT NULL LOOP
      PERFORM dispatch_gap_enqueue('policy_dup', 'politician:' || v_t, v_kind);
    END LOOP;

  ELSIF TG_TABLE_NAME = 'lineages' THEN
    PERFORM dispatch_gap_enqueue('lineage_status', 'lineage:' || (v_row ->> 'id'), v_kind);
    PERFORM dispatch_gap_enqueue('lineage_stances', 'lineage:' || (v_row ->> 'id'), v_kind);
    PERFORM dispatch_gap_enqueue('lineage_events', 'lineage:' || (v_row ->> 'id'), v_kind);

  ELSIF TG_TABLE_NAME = 'lineage_statuses' THEN
    FOR v_t IN SELECT DISTINCT x FROM unnest(ARRAY[v_new ->> 'lineage_id', v_old ->> 'lineage_id']) x WHERE x IS NOT NULL LOOP
      PERFORM dispatch_gap_enqueue('lineage_status', 'lineage:' || v_t, v_kind);
      PERFORM dispatch_gap_enqueue('lineage_events', 'lineage:' || v_t, v_kind);
    END LOOP;

  ELSIF TG_TABLE_NAME = 'lineage_events' THEN
    FOR v_t IN SELECT DISTINCT x FROM unnest(ARRAY[v_new ->> 'lineage_id', v_old ->> 'lineage_id']) x WHERE x IS NOT NULL LOOP
      PERFORM dispatch_gap_enqueue('lineage_events', 'lineage:' || v_t, v_kind);
    END LOOP;

  ELSIF TG_TABLE_NAME IN ('lineage_participants', 'lineage_stances') THEN
    FOR v_t IN SELECT DISTINCT x FROM unnest(ARRAY[v_new ->> 'lineage_id', v_old ->> 'lineage_id']) x WHERE x IS NOT NULL LOOP
      PERFORM dispatch_gap_enqueue('lineage_stances', 'lineage:' || v_t, v_kind);
    END LOOP;

  ELSIF TG_TABLE_NAME = 'lineage_settings' THEN
    -- 觸發器的 UPDATE OF 已限定天數、起跑日、總開關；同時開著的上限不在其中（總表讀的時候才套，不用重算）
    PERFORM dispatch_gap_enqueue('lineage_status', '*', 'config');
    PERFORM dispatch_gap_enqueue('lineage_stances', '*', 'config');
    PERFORM dispatch_gap_enqueue('lineage_events', '*', 'config');

  ELSIF TG_TABLE_NAME = 'task_checks' THEN
    -- 觸發器的 WHEN 已限定脈絡三種任務的檢查紀錄（查無紀錄冷卻）；task_id 開頭決定哪一支、第三段是脈絡
    FOR v_t IN SELECT DISTINCT x FROM unnest(ARRAY[v_new ->> 'task_id', v_old ->> 'task_id']) x
                WHERE x ~ '^auto:lineage_(status_stale|stance_missing|event_missing):[0-9a-fA-F-]{36}:' LOOP
      PERFORM dispatch_gap_enqueue(CASE substring(v_t from '^auto:(lineage_[a-z]+_[a-z]+):') WHEN 'lineage_status_stale' THEN 'lineage_status'
                                                                                    WHEN 'lineage_stance_missing' THEN 'lineage_stances' ELSE 'lineage_events' END,
                                   'lineage:' || substring(v_t from '^auto:lineage_[a-z]+_[a-z]+:([0-9a-fA-F-]{36}):'), v_kind);
    END LOOP;
  END IF;
  RETURN NULL;
END;
$$;

COMMENT ON FUNCTION dispatch_gap_on_change_cb() IS '20261201010000：候選人基本檢查四支（第一批）、第二批四支、第三批五支，加重複政見（鍵＝人物）與脈絡現況、立場、事件（鍵＝脈絡）共四支（第四批）的事件入列函式。觸發器名稱 trg_dispatch_gap_cb_*。';
REVOKE ALL ON FUNCTION dispatch_gap_on_change_cb() FROM PUBLIC, anon, authenticated;

-- ------------------------------------------------------------
-- 8. 日期翻轉（以 20261130210000 版為底，多補四處）：不新增排程，沿用既有 cron
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION dispatch_gap_date_flip_roster() RETURNS INTEGER
LANGUAGE plpgsql AS $$
DECLARE
  v_n INTEGER := 0;
  v_t TEXT;
  v_a TEXT;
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
    -- >>> 第三批（20261130210000）：投票日前後換面
    PERFORM dispatch_gap_enqueue_reg('policy_elements', '*', 'date_flip');
    PERFORM dispatch_gap_enqueue_reg('deadline_due', '*', 'date_flip');
    PERFORM dispatch_gap_enqueue_reg('withdrawn_filing', '*', 'date_flip');
    -- <<< 第三批
    -- >>> 第四批（20261201010000）：投票日前後，脈絡三支的資格（已投票且當選）翻面
    PERFORM dispatch_gap_enqueue_reg('lineage_status', '*', 'date_flip');
    PERFORM dispatch_gap_enqueue_reg('lineage_stances', '*', 'date_flip');
    PERFORM dispatch_gap_enqueue_reg('lineage_events', '*', 'date_flip');
    -- <<< 第四批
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
  -- >>> 第三批（20261130210000）：公報上架日前後，政見要素的線索網址換面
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
  -- >>> 第四批（20261201010000）
  -- 脈絡現況與脈絡事件：target.today 與「超過幾天沒更新」的門檻都隨日子走，沒有任何一筆資料變更；每次整臂重算（一次約 1 秒，一天兩次）
  PERFORM dispatch_gap_enqueue_reg('lineage_status', '*', 'date_flip');
  PERFORM dispatch_gap_enqueue_reg('lineage_events', '*', 'date_flip');
  -- 起跑日（lineage_settings.dispatch_start_on）前後：三支臂從空變有（立場那一支靠這裡，另兩支上面已補）
  IF EXISTS (SELECT 1 FROM lineage_settings st
              WHERE st.id = 1 AND st.dispatch_start_on BETWEEN LEAST(CURRENT_DATE, activity_today()) - 2 AND GREATEST(CURRENT_DATE, activity_today()) + 1) THEN
    PERFORM dispatch_gap_enqueue_reg('lineage_stances', '*', 'date_flip');
    v_n := 1;
  END IF;
  -- 查無紀錄冷卻（gap_not_found_days）到期：到期前後的那幾條脈絡，各自那一支按鍵補事件
  FOR v_a, v_t IN SELECT DISTINCT CASE substring(tc.task_id from '^auto:(lineage_[a-z]+_[a-z]+):')
                                       WHEN 'lineage_status_stale' THEN 'lineage_status' WHEN 'lineage_stance_missing' THEN 'lineage_stances' ELSE 'lineage_events' END,
                                  'lineage:' || substring(tc.task_id from '^auto:lineage_[a-z]+_[a-z]+:([0-9a-fA-F-]{36}):')
                    FROM task_checks tc CROSS JOIN lineage_settings st
                   WHERE st.id = 1 AND tc.outcome = 'not_found'
                     AND tc.task_id ~ '^auto:lineage_(status_stale|stance_missing|event_missing):[0-9a-fA-F-]{36}:'
                     AND tc.checked_at BETWEEN now() - make_interval(days => st.gap_not_found_days + 2) AND now() - make_interval(days => st.gap_not_found_days - 1) LOOP
    PERFORM dispatch_gap_enqueue_reg(v_a, v_t, 'date_flip');
    v_n := 1;
  END LOOP;
  -- <<< 第四批
  RETURN v_n;
END;
$$;
COMMENT ON FUNCTION dispatch_gap_date_flip_roster() IS '20261201010000：投票日前後補名冊差異、補號次、應選名額、候選人基本檢查三支、第三批 policy_elements、deadline_due、withdrawn_filing 與第四批脈絡三支的整臂事件；名單公告日前後補 raw:roster_check、roster_villages；公報上架日前後補 policy_elements 整臂；達成期限日前後補那幾條政見的 deadline_due 按鍵事件；脈絡現況與事件每次整臂重算（日期門檻）、起跑日前後補立場整臂、查無紀錄冷卻到期前後補那幾條脈絡的按鍵事件。pg_cron dispatch-gap-date-flip-roster UTC 00:06 與 16:06 呼叫。';
REVOKE ALL ON FUNCTION dispatch_gap_date_flip_roster() FROM PUBLIC, anon, authenticated;

-- ------------------------------------------------------------
-- 9. 先對齊、再切 live、再檢查開著的列數＝對帳當下即時筆數（每支臂各自一段）
--    脈絡三支對帳用整表版（不分上限），所以開著的列數比總表輸出多（總表輸出再套上限）
-- ------------------------------------------------------------

DO $$
DECLARE
  v_arm  CONSTANT TEXT := 'policy_dup';
  v_run  dispatch_gap_reconcile_runs;
  v_open BIGINT;
BEGIN
  v_run := dispatch_gap_reconcile_arm(v_arm, true, 'reconcile', '0 seconds');
  PERFORM dispatch_gap_set_mode(v_arm, 'live', '2026-12-01 整批臂切 live 第四批；回滾：dispatch_gap_set_mode(''policy_dup'',''shadow'')');
  SELECT count(*) INTO v_open FROM dispatch_gaps g WHERE g.arm = v_arm AND g.closed_at IS NULL;
  IF v_open <> v_run.live_count THEN
    RAISE EXCEPTION '切 live 前對齊失敗：臂 % 常駐表開著 % 列，即時輸出 % 列', v_arm, v_open, v_run.live_count;
  END IF;
  RAISE NOTICE '切 live：臂 % 對齊前 missing=% extra=% changed=%，切換後開著 % 列', v_arm, v_run.missing, v_run.extra, v_run.changed, v_open;
END
$$;

DO $$
DECLARE
  v_arm  CONSTANT TEXT := 'lineage_status';
  v_run  dispatch_gap_reconcile_runs;
  v_open BIGINT;
BEGIN
  v_run := dispatch_gap_reconcile_arm(v_arm, true, 'reconcile', '0 seconds');
  PERFORM dispatch_gap_set_mode(v_arm, 'live', '2026-12-01 整批臂切 live 第四批；回滾：dispatch_gap_set_mode(''lineage_status'',''shadow'')');
  SELECT count(*) INTO v_open FROM dispatch_gaps g WHERE g.arm = v_arm AND g.closed_at IS NULL;
  IF v_open <> v_run.live_count THEN
    RAISE EXCEPTION '切 live 前對齊失敗：臂 % 常駐表開著 % 列，即時輸出 % 列', v_arm, v_open, v_run.live_count;
  END IF;
  RAISE NOTICE '切 live：臂 % 對齊前 missing=% extra=% changed=%，切換後開著 % 列', v_arm, v_run.missing, v_run.extra, v_run.changed, v_open;
END
$$;

DO $$
DECLARE
  v_arm  CONSTANT TEXT := 'lineage_stances';
  v_run  dispatch_gap_reconcile_runs;
  v_open BIGINT;
BEGIN
  v_run := dispatch_gap_reconcile_arm(v_arm, true, 'reconcile', '0 seconds');
  PERFORM dispatch_gap_set_mode(v_arm, 'live', '2026-12-01 整批臂切 live 第四批；回滾：dispatch_gap_set_mode(''lineage_stances'',''shadow'')');
  SELECT count(*) INTO v_open FROM dispatch_gaps g WHERE g.arm = v_arm AND g.closed_at IS NULL;
  IF v_open <> v_run.live_count THEN
    RAISE EXCEPTION '切 live 前對齊失敗：臂 % 常駐表開著 % 列，即時輸出 % 列', v_arm, v_open, v_run.live_count;
  END IF;
  RAISE NOTICE '切 live：臂 % 對齊前 missing=% extra=% changed=%，切換後開著 % 列', v_arm, v_run.missing, v_run.extra, v_run.changed, v_open;
END
$$;

DO $$
DECLARE
  v_arm  CONSTANT TEXT := 'lineage_events';
  v_run  dispatch_gap_reconcile_runs;
  v_open BIGINT;
BEGIN
  v_run := dispatch_gap_reconcile_arm(v_arm, true, 'reconcile', '0 seconds');
  PERFORM dispatch_gap_set_mode(v_arm, 'live', '2026-12-01 整批臂切 live 第四批；回滾：dispatch_gap_set_mode(''lineage_events'',''shadow'')');
  SELECT count(*) INTO v_open FROM dispatch_gaps g WHERE g.arm = v_arm AND g.closed_at IS NULL;
  IF v_open <> v_run.live_count THEN
    RAISE EXCEPTION '切 live 前對齊失敗：臂 % 常駐表開著 % 列，即時輸出 % 列', v_arm, v_open, v_run.live_count;
  END IF;
  RAISE NOTICE '切 live：臂 % 對齊前 missing=% extra=% changed=%，切換後開著 % 列', v_arm, v_run.missing, v_run.extra, v_run.changed, v_open;
END
$$;


-- ------------------------------------------------------------
-- 10. 自我檢查（觸發器之前做完，DDL 的表鎖到交易結束才放）
-- ------------------------------------------------------------
DO $$
DECLARE
  v_arm  TEXT;
  v_n    BIGINT;
  v_rows BIGINT;
BEGIN
  IF (SELECT count(*) FROM dispatch_gap_arms a
       WHERE a.mode = 'live' AND a.arm IN ('policy_dup', 'lineage_status', 'lineage_stances', 'lineage_events')) <> 4 THEN
    RAISE EXCEPTION '第四批：policy_dup／lineage_status／lineage_stances／lineage_events 沒有全部切成 live';
  END IF;
  FOREACH v_arm IN ARRAY ARRAY['policy_dup', 'lineage_status', 'lineage_stances', 'lineage_events'] LOOP
    IF EXISTS (SELECT 1 FROM dispatch_gap_arm_keys k
                WHERE k.arm = v_arm AND (k.recompute_fn IS NULL OR to_regprocedure(k.recompute_fn) IS NULL OR to_regprocedure(k.full_fn) IS NULL)) THEN
      RAISE EXCEPTION '第四批：臂 % 的按鍵版或整表版沒有登記或函式不存在', v_arm;
    END IF;
    IF NOT (v_arm = ANY (activity_arm_names())) THEN
      RAISE EXCEPTION '第四批：臂 % 不在 activity_arm_names()', v_arm;
    END IF;
  END LOOP;
  IF NOT dispatch_gap_events_enabled() OR NOT dispatch_gap_seed_drain_enabled() THEN
    RAISE EXCEPTION '第四批：事件與 seed drain 兩個開關都要是開';
  END IF;
  -- 脈絡三支：常駐表（不分上限）套上限之後，要與原臂函式（有上限）的輸出逐列相同，雙向差集都是 0
  SELECT count(*) INTO v_n FROM (
    SELECT g.task_id, g.task_type, g.target, g.what_we_need, g.hint_sources, g.reward, g.region FROM dispatch_gap_rows_lineage_capped() g WHERE g.arm = 'lineage_status'
    EXCEPT SELECT t.task_id, t.task_type, t.target, t.what_we_need, t.hint_sources, t.reward, t.region FROM contribution_auto_tasks_lineage_status() t) x;
  IF v_n <> 0 THEN RAISE EXCEPTION '第四批：lineage_status 套上限後有 % 列不在原臂輸出裡', v_n; END IF;
  SELECT count(*) INTO v_n FROM (
    SELECT t.task_id, t.task_type, t.target, t.what_we_need, t.hint_sources, t.reward, t.region FROM contribution_auto_tasks_lineage_status() t
    EXCEPT SELECT g.task_id, g.task_type, g.target, g.what_we_need, g.hint_sources, g.reward, g.region FROM dispatch_gap_rows_lineage_capped() g WHERE g.arm = 'lineage_status') x;
  IF v_n <> 0 THEN RAISE EXCEPTION '第四批：lineage_status 原臂輸出有 % 列不在套上限後的常駐表裡', v_n; END IF;
  SELECT count(*) INTO v_n FROM (
    SELECT g.task_id, g.task_type, g.target, g.what_we_need, g.hint_sources, g.reward, g.region FROM dispatch_gap_rows_lineage_capped() g WHERE g.arm = 'lineage_stances'
    EXCEPT SELECT t.task_id, t.task_type, t.target, t.what_we_need, t.hint_sources, t.reward, t.region FROM contribution_auto_tasks_lineage_stances() t) x;
  IF v_n <> 0 THEN RAISE EXCEPTION '第四批：lineage_stances 套上限後有 % 列不在原臂輸出裡', v_n; END IF;
  SELECT count(*) INTO v_n FROM (
    SELECT t.task_id, t.task_type, t.target, t.what_we_need, t.hint_sources, t.reward, t.region FROM contribution_auto_tasks_lineage_stances() t
    EXCEPT SELECT g.task_id, g.task_type, g.target, g.what_we_need, g.hint_sources, g.reward, g.region FROM dispatch_gap_rows_lineage_capped() g WHERE g.arm = 'lineage_stances') x;
  IF v_n <> 0 THEN RAISE EXCEPTION '第四批：lineage_stances 原臂輸出有 % 列不在套上限後的常駐表裡', v_n; END IF;
  SELECT count(*) INTO v_n FROM (
    SELECT g.task_id, g.task_type, g.target, g.what_we_need, g.hint_sources, g.reward, g.region FROM dispatch_gap_rows_lineage_capped() g WHERE g.arm = 'lineage_events'
    EXCEPT SELECT t.task_id, t.task_type, t.target, t.what_we_need, t.hint_sources, t.reward, t.region FROM contribution_auto_tasks_lineage_events() t) x;
  IF v_n <> 0 THEN RAISE EXCEPTION '第四批：lineage_events 套上限後有 % 列不在原臂輸出裡', v_n; END IF;
  SELECT count(*) INTO v_n FROM (
    SELECT t.task_id, t.task_type, t.target, t.what_we_need, t.hint_sources, t.reward, t.region FROM contribution_auto_tasks_lineage_events() t
    EXCEPT SELECT g.task_id, g.task_type, g.target, g.what_we_need, g.hint_sources, g.reward, g.region FROM dispatch_gap_rows_lineage_capped() g WHERE g.arm = 'lineage_events') x;
  IF v_n <> 0 THEN RAISE EXCEPTION '第四批：lineage_events 原臂輸出有 % 列不在套上限後的常駐表裡', v_n; END IF;
  SELECT count(*) INTO v_rows FROM contribution_auto_tasks_arms();
  RAISE NOTICE '第四批切 live 後總表輸出 % 列', v_rows;
END
$$;


-- ------------------------------------------------------------
-- 11. 補整臂事件：對帳到掛上觸發器之間的變更會漏掉；第一輪 seed 開頭的 drain 整臂重算一次補齊（一次性）
-- ------------------------------------------------------------
SELECT dispatch_gap_enqueue('policy_dup', '*', 'migration');
SELECT dispatch_gap_enqueue('lineage_status', '*', 'migration');
SELECT dispatch_gap_enqueue('lineage_stances', '*', 'migration');
SELECT dispatch_gap_enqueue('lineage_events', '*', 'migration');

-- ------------------------------------------------------------
-- 12. 觸發器（最後才掛；表鎖到交易結束）：低頻表先掛，寫入頻繁的表最後
--     既有的 policies 觸發器重建（欄位清單加 description、lineage_id）；其餘 elections、politicians、politician_elections、regions 欄位清單已涵蓋
-- ------------------------------------------------------------
DROP TRIGGER IF EXISTS trg_dispatch_gap_cb_lineage_settings ON lineage_settings;
CREATE TRIGGER trg_dispatch_gap_cb_lineage_settings
  AFTER UPDATE OF status_stale_days_active, status_stale_days_idle, gap_not_found_days, event_recheck_days, dispatch_start_on, enabled
  ON lineage_settings FOR EACH ROW
  EXECUTE FUNCTION dispatch_gap_on_change_cb();

DROP TRIGGER IF EXISTS trg_dispatch_gap_cb_lineages ON lineages;
CREATE TRIGGER trg_dispatch_gap_cb_lineages
  AFTER INSERT OR UPDATE OF title, summary, level, region, sub_region, category, created_at OR DELETE
  ON lineages FOR EACH ROW
  EXECUTE FUNCTION dispatch_gap_on_change_cb();

DROP TRIGGER IF EXISTS trg_dispatch_gap_cb_policy_dupe_reviews ON policy_dupe_reviews;
CREATE TRIGGER trg_dispatch_gap_cb_policy_dupe_reviews
  AFTER INSERT OR UPDATE OF politician_id, fingerprint OR DELETE
  ON policy_dupe_reviews FOR EACH ROW
  EXECUTE FUNCTION dispatch_gap_on_change_cb();

DROP TRIGGER IF EXISTS trg_dispatch_gap_cb_lineage_participants ON lineage_participants;
CREATE TRIGGER trg_dispatch_gap_cb_lineage_participants
  AFTER INSERT OR UPDATE OF lineage_id, politician_id OR DELETE
  ON lineage_participants FOR EACH ROW
  EXECUTE FUNCTION dispatch_gap_on_change_cb();

DROP TRIGGER IF EXISTS trg_dispatch_gap_cb_lineage_stances ON lineage_stances;
CREATE TRIGGER trg_dispatch_gap_cb_lineage_stances
  AFTER INSERT OR UPDATE OF lineage_id, politician_id, removed_at OR DELETE
  ON lineage_stances FOR EACH ROW
  EXECUTE FUNCTION dispatch_gap_on_change_cb();

DROP TRIGGER IF EXISTS trg_dispatch_gap_cb_lineage_events ON lineage_events;
CREATE TRIGGER trg_dispatch_gap_cb_lineage_events
  AFTER INSERT OR UPDATE OF lineage_id, occurred_on, removed_at OR DELETE
  ON lineage_events FOR EACH ROW
  EXECUTE FUNCTION dispatch_gap_on_change_cb();

DROP TRIGGER IF EXISTS trg_dispatch_gap_cb_lineage_statuses ON lineage_statuses;
CREATE TRIGGER trg_dispatch_gap_cb_lineage_statuses
  AFTER INSERT OR UPDATE OF lineage_id, phase, text, as_of, source_url OR DELETE
  ON lineage_statuses FOR EACH ROW
  EXECUTE FUNCTION dispatch_gap_on_change_cb();

DROP TRIGGER IF EXISTS trg_dispatch_gap_cb_policies ON policies;
CREATE TRIGGER trg_dispatch_gap_cb_policies
  AFTER INSERT OR UPDATE OF title, description, status, origin, proposed_date, election_id, politician_id, removed_at, category, progress, lineage_id OR DELETE
  ON policies FOR EACH ROW
  EXECUTE FUNCTION dispatch_gap_on_change_cb();

DROP TRIGGER IF EXISTS trg_dispatch_gap_cb_task_checks_lineage_ins ON task_checks;
CREATE TRIGGER trg_dispatch_gap_cb_task_checks_lineage_ins
  AFTER INSERT
  ON task_checks FOR EACH ROW
  WHEN (NEW.task_id ~ '^auto:lineage_(status_stale|stance_missing|event_missing):')
  EXECUTE FUNCTION dispatch_gap_on_change_cb();

DROP TRIGGER IF EXISTS trg_dispatch_gap_cb_task_checks_lineage_upd ON task_checks;
CREATE TRIGGER trg_dispatch_gap_cb_task_checks_lineage_upd
  AFTER UPDATE OF task_id, outcome, checked_at
  ON task_checks FOR EACH ROW
  WHEN (NEW.task_id ~ '^auto:lineage_(status_stale|stance_missing|event_missing):' OR OLD.task_id ~ '^auto:lineage_(status_stale|stance_missing|event_missing):')
  EXECUTE FUNCTION dispatch_gap_on_change_cb();

DROP TRIGGER IF EXISTS trg_dispatch_gap_cb_task_checks_lineage_del ON task_checks;
CREATE TRIGGER trg_dispatch_gap_cb_task_checks_lineage_del
  AFTER DELETE
  ON task_checks FOR EACH ROW
  WHEN (OLD.task_id ~ '^auto:lineage_(status_stale|stance_missing|event_missing):')
  EXECUTE FUNCTION dispatch_gap_on_change_cb();

DROP TRIGGER IF EXISTS trg_dispatch_gap_cb_contributions_b4_ins ON contributions;
CREATE TRIGGER trg_dispatch_gap_cb_contributions_b4_ins
  AFTER INSERT
  ON contributions FOR EACH ROW
  WHEN (NEW.contribution_type IN ('lineage_status', 'lineage_stance', 'lineage_event'))
  EXECUTE FUNCTION dispatch_gap_on_change_cb();

DROP TRIGGER IF EXISTS trg_dispatch_gap_cb_contributions_b4_upd ON contributions;
CREATE TRIGGER trg_dispatch_gap_cb_contributions_b4_upd
  AFTER UPDATE OF status
  ON contributions FOR EACH ROW
  WHEN (OLD.status IS DISTINCT FROM NEW.status AND NEW.contribution_type IN ('lineage_status', 'lineage_stance', 'lineage_event'))
  EXECUTE FUNCTION dispatch_gap_on_change_cb();

DROP TRIGGER IF EXISTS trg_dispatch_gap_cb_contributions_b4_del ON contributions;
CREATE TRIGGER trg_dispatch_gap_cb_contributions_b4_del
  AFTER DELETE
  ON contributions FOR EACH ROW
  WHEN (OLD.contribution_type IN ('lineage_status', 'lineage_stance', 'lineage_event'))
  EXECUTE FUNCTION dispatch_gap_on_change_cb();
