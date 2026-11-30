-- 派工臂事件驅動化 整批臂切 live 第五批：任內政見缺口、脈絡候選（2026-12-01）
--   term_policies（任內政見缺口 term_policy_missing）、lineage_candidates（脈絡候選 lineage_candidate）
--
-- 理由：同前四批（維護者 11-30 裁示不雙軌、一批合併、跑一輪派工重算確認秒數沒變差再合下一批）。須在第四批 20261201010000 之後上。
--   守門用「同庫並排比對」（supabase/functions/_shared/live-arms-batch5.test.ts）；上線腳本自己也比新舊結果，任何一列不同整支失敗回滾。
--   原計算函式（contribution_auto_tasks_term_policies、contribution_auto_tasks_lineage_candidates、lineage_candidate_scope）一個字不改：
--   shadow、off 時總表照舊呼叫它們，回滾就是切回 shadow。
--
-- 鍵與事件來源：
--   term_policies：單位鍵＝人物（scope_key＝politician:<人物 id>；task_id 是 人物:屆別，一個人各屆一起重算——
--     別名屆別、「當屆零政見留給缺政見」兩個條件會跨屆互相影響）。
--     來源：政見（人物、屆別、移除）、參選紀錄（當選與否、職位、地區、屆別、號次）、人物（姓名、政黨、縣市、鄉鎮、村里、併入）、
--     屆別設定表 election_task_config、公報對照 election_bulletins、選舉（投票日、原因）、縣市名。
--   lineage_candidates：單位鍵＝格（scope_key＝block:<層級×地方×類別的 12 碼雜湊>；task_id 末段是清單指紋，只換號、不換單位）。
--     來源：政見（標題、說明、類別、狀態、掛脈絡、移除、屆別、人物）、參選紀錄（當選紀錄的職位、地區、屆別、人物）、人物（姓名、併入）、
--     脈絡（同一層級同一地方開著的格，target.existing_lineages）、清查結論 lineage_candidate_reviews、等票的 lineage 交件、選舉、縣市名。
--
-- 村里長限量（本批唯一動到總表的地方，做法同第四批脈絡三支的上限）：
--   原臂在 SQL 裡就套了 term_policy_village_cap()（現值 300）：已在派工列的先留，空位依「當選人先、再依選區、號次」遞補，是全站排名。
--   常駐缺口表改存不限量的全部缺口（整表版 dispatch_gap_full_term_policies()；村里長列的 target 多帶 _cap_elected，讀取端拿掉），
--   總表 live 時讀 dispatch_gap_rows_term_capped()：讀的當下才排名套限量。遷移內做雙向差集檢查。
--
-- 效能（正式庫唯讀量測，2026-11-30 17:3x～17:4x 台北；標「實測」的是 seed_arm_timings 或 EXPLAIN ANALYZE，按鍵版與整表版是把函式本體
--   直接當查詢跑；標「推估」的沒有量過）：
--   現值（實測）：任內政見缺口探針近 6 小時平均 0.69 秒（單次 0.69 秒）、輸出 567 件；脈絡候選探針平均 0.32 秒（單次 0.56 秒）、
--     輸出 711 件；seed 整輪平均 28.1 秒、總表段 10.7 秒、gap_drain 段 4.1 秒（36 輪）。兩支都是模式 off、沒有鍵登記、常駐表沒有列，
--     沒有既有的類似機制。
--   整表版（村里長不限量，實測）：0.90～1.12 秒（三次）、3,536 列、輸出約 7.6 MB（原臂 0.69 秒、567 列）。常駐表現有開著 16,519 列、
--     整表解析 0.24 秒（實測），多約 3,700 列。整表版 live 之後只在整臂事件、每小時比對、每日對帳時跑，不是每 10 分鐘。
--   按鍵重算（實測，鍵直接寫在查詢裡）：任內政見缺口 1／20／200／1,000／3,000 人＝4／18／51／203／451 毫秒
--     （帶 enable_nestloop=off 時 1／20／200 人是 88／262／319 毫秒，所以按鍵版不帶）；脈絡候選 1／20／200 格＝117／167／523 毫秒。
--     參數值未知的計畫（force_generic_plan，函式沒被內嵌時的最壞情形）：任內政見缺口 1／20／200／3,000 人＝8／23／68／565 毫秒、
--     脈絡候選 1／20／200 格＝460／225／648 毫秒。drain 用 EXECUTE … USING 帶實際鍵、兩支都能內嵌（守門 B0，PGlite），
--     預期落在前一組（推估，正式庫沒有函式可量）。脈絡候選一批超過百格就跟整表版差不多貴。
--   預估省下（推估）：總表段每輪少兩支即時算約 1.0 秒；扣掉讀常駐表多出的約 0.05～0.1 秒、有事件時的重算（任內政見缺口
--     0.01～0.05 秒、脈絡候選 0.1～0.5 秒），淨省約 0.4～0.9 秒。開票後結果成批寫入的輪次，脈絡候選那一支幾乎沒有省。
--
-- 七處落地：① tail 兩處（通用 live 分支排除 term_policies、多一個讀限量函式的分支）；lineage_candidates 走既有通用 live 分支。
--   ② 臂名清單不用改（兩支本來就在 activity_arm_names()）；窗口規則與流量臂改名（traffic:term_policies）在總表後段照舊套用。
--   ③ dispatch_gap_arm_keys 登記兩列、dispatch_gap_scope_key() 兩個分支。④ 整表版與按鍵版。
--   ⑤ 觸發器：擴充 dispatch_gap_on_change_cb()；新增掛 election_task_config、election_bulletins、lineage_candidate_reviews、
--      contributions（_b5_ 三支，只認 lineage 型別的候選任務交件）；重建 politicians（欄位加 sub_region、village）、
--      politician_elections（欄位加 cand_no）。policies、lineages、elections、regions 既有觸發器的欄位清單已涵蓋。
--   ⑥ 對帳 → 切 live → 檢查。⑦ 日期翻轉：投票日前後兩支各補整臂事件。
--
-- 事件盲區（每小時 :42 比對套用與每日 03:32 對帳兜底，最久 1 小時）：
--   · cec_candidates（2022、2024 的名冊比對）被同步改寫——第二期起刻意不在這張表掛觸發器
--   · 縣市名稱表新增列、只改鄉鎮市區名或村里名（觸發器只認縣市名改動）
--   · 等票交件改了 task_id 以外的內容（不影響本臂條件）
--   · 村里長限量的「誰先」讀取時才算；某件收掉、遞補的那一件最晚下一輪 seed 進來
--
-- 每日呼叫量變化：0（沒有新排程、沒有新對外呼叫；事件走既有 drain 與每小時比對）。
--
-- 回滾（互不依賴，下一輪 seed 生效；常駐表留著、事件照維護，隨時可再切回 live）：
--   SELECT dispatch_gap_set_mode('term_policies', 'shadow', '回滾');
--   SELECT dispatch_gap_set_mode('lineage_candidates', 'shadow', '回滾');
--   （要完全退回即時算、不再維護常駐表：'shadow' 換成 'off'，再拿掉新增的觸發器與函式：）
--   DROP TRIGGER IF EXISTS trg_dispatch_gap_cb_election_task_config ON election_task_config;
--   DROP TRIGGER IF EXISTS trg_dispatch_gap_cb_election_bulletins ON election_bulletins;
--   DROP TRIGGER IF EXISTS trg_dispatch_gap_cb_lineage_candidate_reviews ON lineage_candidate_reviews;
--   DROP TRIGGER IF EXISTS trg_dispatch_gap_cb_contributions_b5_ins ON contributions;（同樣 _upd、_del）
--   politicians、politician_elections 觸發器重貼 20261130215500 的定義；dispatch_gap_on_change_cb()、dispatch_gap_date_flip_roster()、
--   dispatch_gap_scope_key()、contribution_auto_tasks_arms_tail() 重貼 20261201010000 的版本；
--   DELETE FROM dispatch_gap_arm_keys WHERE arm IN ('term_policies', 'lineage_candidates');
--   DROP FUNCTION dispatch_gap_full_term_policies()、dispatch_gap_recompute_term_policies(text[])、dispatch_gap_rows_term_capped()、
--   dispatch_gap_recompute_lineage_candidates(text[])、dispatch_gap_lineage_candidate_scope(text[])、dispatch_gap_lineage_block_filter(text[])、
--   dispatch_gap_lineage_blocks_of(uuid, integer, text)、dispatch_gap_lineage_blocks(text, integer, text)。
--
-- 風險：遷移內對帳兩支約 2～3 秒（推估；村里長三千多列第一次寫入）；自我檢查比新舊結果，對帳到比對之間若剛好有相關寫入會讓整支失敗（重跑即可）。
--   第一輪 seed 開頭 drain 處理補的整臂事件並套用一次（一次性）。CREATE TRIGGER 取表鎖到交易結束，所以放在最後；
--   politician_elections、politicians 寫入頻繁，lock_timeout 10 秒，拿不到鎖整支失敗（重跑即可）。

SET LOCAL lock_timeout = '10s';
SET LOCAL statement_timeout = '300s';
SET LOCAL work_mem = '16MB';

-- ------------------------------------------------------------
-- 1. 單位鍵：任內政見缺口取人物、脈絡候選取格（以 20261201010000 版為底，只多兩個分支）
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
    WHEN 'term_policies'        THEN 'politician:' || substring(p_task_id from '^auto:term_policy_missing:([0-9a-fA-F-]{36}):')
    WHEN 'lineage_candidates'   THEN 'block:' || substring(p_task_id from '^auto:lineage_candidate:([0-9a-f]{12}):')
    ELSE p_task_id
  END
$$;
REVOKE ALL ON FUNCTION dispatch_gap_scope_key(TEXT, TEXT) FROM PUBLIC, anon, authenticated;

-- ------------------------------------------------------------
-- 2. 任內政見缺口：整表版（村里長不限量）與按鍵版。原臂函式 contribution_auto_tasks_term_policies() 不動（20261130020000）
-- ------------------------------------------------------------
-- 整表版：本體同原臂函式，拿掉村里長限量的 village 區塊；村里長的列多帶 target._cap_elected（讀取端排名後拿掉）
CREATE OR REPLACE FUNCTION dispatch_gap_full_term_policies()
RETURNS TABLE(task_id text, task_type text, target jsonb, what_we_need text, hint_sources text[], reward integer, region text)
LANGUAGE sql STABLE
SET enable_nestloop = off
AS $$
  WITH pb AS MATERIALIZED (
    SELECT politician_id, election_id, election_type, election_result, region, sub_region, village, cand_no, elected, urls
      FROM politician_bulletins
  ),
  elected AS (
    -- 原本的對象：當選人，公報推不推得出來都派（elected_only 的屆別要求推得出公報）
    -- 公報欄位（b_*、urls、cand_no）連在這裡：只有當選且職位在設定表的人才連一次 pb，之後 i 不用再連 pb
    SELECT DISTINCT ON (pe.politician_id, pe.election_id)
           pe.politician_id, pe.election_id, pe.election_type, 'elected'::TEXT AS result,
           COALESCE(r.region, p.region) AS region, 0 AS pri,
           bb.region AS b_region, bb.sub_region AS b_sub_region, bb.village AS b_village,
           bb.urls AS urls, bb.cand_no AS cand_no, bb.elected AS b_elected
      FROM politician_elections pe
      JOIN politicians p ON p.id = pe.politician_id
      LEFT JOIN regions r ON r.id = pe.region_id
      JOIN election_task_config cfg ON cfg.election_id = pe.election_id AND cfg.enabled AND pe.election_type = ANY (cfg.positions)
      LEFT JOIN pb bb ON bb.politician_id = pe.politician_id AND bb.election_id = pe.election_id AND bb.election_type::TEXT = pe.election_type::TEXT
     WHERE p.merged_into IS NULL
       AND pe.candidacy_status = 'elected'
       -- >>> 2022 補抄：elected_only 的屆別，所在選區要有公報（沒有公報代理抄不到）
       AND (NOT cfg.elected_only OR bb.politician_id IS NOT NULL)
       -- <<< 2022 補抄
     ORDER BY pe.politician_id, pe.election_id, pe.election_type
  ),
  from_bulletin AS (
    -- 推得出公報的參選人：結果以我們的紀錄為準，沒有就照中選會名單（elected_only 的屆別不走這一段）
    SELECT DISTINCT ON (b.politician_id, b.election_id)
           b.politician_id, b.election_id, b.election_type,
           COALESCE(b.election_result, CASE WHEN b.elected THEN 'elected' WHEN b.elected = false THEN 'not_elected' END) AS result,
           b.region, 1 AS pri,
           b.region AS b_region, b.sub_region AS b_sub_region, b.village AS b_village,
           b.urls AS urls, b.cand_no AS cand_no, b.elected AS b_elected
      FROM pb b
      JOIN election_task_config cfg ON cfg.election_id = b.election_id AND cfg.enabled AND NOT cfg.elected_only  -- >>> 2022 補抄：加 NOT cfg.elected_only
     ORDER BY b.politician_id, b.election_id, (b.election_type = '村里長'), b.election_type
  ),
  i0 AS (
    SELECT DISTINCT ON (u.politician_id, u.election_id) u.*
      FROM (SELECT * FROM elected UNION ALL SELECT * FROM from_bulletin) u
     ORDER BY u.politician_id, u.election_id, u.pri
  ),
  i AS (
    SELECT 'auto:term_policy_missing:' || i0.politician_id || ':' || i0.election_id AS tid,
           i0.politician_id, i0.election_id, i0.election_type, i0.result, i0.region,
           p.name, p.party, i0.urls AS urls, i0.cand_no AS cand_no, COALESCE(i0.b_elected, i0.result = 'elected') AS is_elected,
           concat_ws(' ', i0.b_region, NULLIF(i0.b_sub_region, ''), NULLIF(i0.b_village, '')) AS unit
      FROM i0
      JOIN politicians p ON p.id = i0.politician_id
     WHERE NOT EXISTS (SELECT 1 FROM policies pl WHERE pl.politician_id = i0.politician_id AND pl.election_id = i0.election_id AND pl.removed_at IS NULL)
       -- >>> 2022 補抄：別名屆別（2022 的重行選舉 4）有政見也算有
       -- （寫法：以 politician_id 等值為連接條件，別名清單用相關純量子查詢取；原寫法 c2 JOIN pl2 ON election_id = ANY(...) 沒有等值條件，只能走巢狀迴圈，
       --  函式關掉 enable_nestloop 後會被規劃成對整張 policies 的笛卡兒積。語意相同：c2 以 election_id 為主鍵，至多一列，沒有設定列或別名為空就不命中）
       AND NOT EXISTS (SELECT 1 FROM policies pl2
                        WHERE pl2.politician_id = i0.politician_id AND pl2.removed_at IS NULL
                          AND pl2.election_id = ANY ((SELECT c2.alias_election_ids FROM election_task_config c2 WHERE c2.election_id = i0.election_id)::integer[]))
       -- <<< 2022 補抄
       -- 去重：零政見的 2026 候選人留給 policy_missing（跟 raw 臂 c2026 同條件）
       -- 只在 2026 還沒投票時去重（OPS #81）：當屆缺政見投票日就收，投票隔天起零政見的 2026 參選人改由這支接手，不然兩邊都不派
       AND (NOT EXISTS (SELECT 1 FROM politician_elections c JOIN elections ce ON ce.id = c.election_id WHERE c.politician_id = i0.politician_id AND c.election_id = (SELECT campaign_election_id()) AND ce.election_date >= activity_today() AND c.candidacy_status IS DISTINCT FROM 'withdrawn')
            OR EXISTS (SELECT 1 FROM policies pl WHERE pl.politician_id = i0.politician_id AND pl.removed_at IS NULL))
  ),
  picked AS (
    SELECT tid, politician_id, election_id, election_type, result, region, name, party, urls, cand_no, is_elected, unit FROM i WHERE election_type <> '村里長'
    UNION ALL
    SELECT tid, politician_id, election_id, election_type, result, region, name, party, urls, cand_no, is_elected, unit FROM i WHERE election_type = '村里長'
  )
  SELECT x.tid, 'term_policy_missing',
         jsonb_build_object('politician_id', x.politician_id, 'name', x.name, 'party', x.party, 'region', x.region,
                            'election_id', x.election_id, 'election_type', x.election_type, 'election_result', x.result)
           || CASE WHEN x.urls IS NOT NULL
                   THEN jsonb_build_object('bulletin_urls', to_jsonb(x.urls), 'cand_no', x.cand_no, 'bulletin_unit', x.unit)
                   ELSE '{}'::JSONB END
           -- 村里長限量改在總表讀取時套：排名要用的「是否當選人」不在 target 裡，村里長的列多帶一個鍵，讀取時拿掉
           || CASE WHEN x.election_type = '村里長' THEN jsonb_build_object('_cap_elected', x.is_elected) ELSE '{}'::JSONB END,
         x.name || '（' || COALESCE(x.region, '') || ' ' || x.election_id || ' ' || x.election_type
           || CASE x.result WHEN 'elected' THEN '當選' WHEN 'not_elected' THEN '參選，未當選' ELSE '參選' END || '）'
           || '沒有任何 ' || x.election_id || ' 這一屆的政見。'
           || CASE WHEN x.urls IS NOT NULL THEN
                '**這一屆的中選會選舉公報已經找到了**：' || x.urls[1]
                || CASE WHEN cardinality(x.urls) > 1 THEN '（共 ' || cardinality(x.urls) || ' 份，見 target.bulletin_urls；正反面或分份，他在其中一份上）' ELSE '' END
                || '，他在公報上是**號次 ' || COALESCE(x.cand_no::TEXT, '？') || '**（' || x.unit || '）。'
                || '請打開公報，依姓名與號次找到他自己那一欄——公報常是圖片版，要裁切放大核對，不要看成隔壁候選人的——'
                || '把那一欄的政見**逐條**交成 policy：每條一筆、election_id 填 ' || x.election_id || '、status 填 Campaign Pledge、'
                || 'source_urls 放這份公報網址、note 寫「公報第幾頁、號次 ' || COALESCE(x.cand_no::TEXT, '？') || '、第幾點」。'
                || '公報上列幾條就交幾條，一次交完（第一筆上線後這個任務就會關）；只有口號、標語或「為民服務」這種沒有具體內容的不交。'
                || '那一欄真的是空白或只有口號，回 no_change＋outcome=not_found，checked_urls 附這份公報與你另外查過的頁面，finding 寫公報那一欄寫了什麼。'
              ELSE
                '請找他**那一屆的競選政見**：最多 5 筆、每筆一個 policy 型別、各附自己的出處；'
                || 'election_id 填 ' || x.election_id || '，status 填 Campaign Pledge（競選承諾，之後會有任務追「兌現了沒」）。'
                || '**首選中選會選舉公報**——每位候選人登記的政見原文都印在公報上（見 hint_sources 的入口，依縣市、選舉別、選舉區找 PDF）；'
                || '其次本人官網／臉書的競選政見頁、當年的新聞。'
                || '找到幾筆交幾筆，不要為了湊數交標語、口號、願景或個人表態——那些不是政見。'
              END
           || '先看 current.queued_policies 與既有政見，別人交了還在等票的不要再交；' || COALESCE(cfgx.scope_note, '任內才宣布的施政、之後新提出的政見不是這一屆的競選政見。'),
         CASE WHEN x.urls IS NOT NULL THEN
           ARRAY(SELECT u || ' ← 中選會 ' || x.election_id || ' 選舉公報（號次 ' || COALESCE(x.cand_no::TEXT, '？') || '，' || x.unit || '）' FROM unnest(x.urls) AS u)
           || ARRAY['候選人當年的官網／臉書競選政見頁', 'whoareyou.readr.tw READr 政見總覽（個人頁有歷次政見，用搜尋引擎找「姓名 READr」）']
         ELSE
           ARRAY[COALESCE(cfgx.bulletin_hint,
                          'https://eebulletin.cec.gov.tw/ ← 中選會 ' || x.election_id || '（' || cfgx.bulletin_roc_year || ' 年）選舉公報：地方選舉在這個站，點到縣市、選舉別、選舉區 PDF，候選人登記的政見原文在上面；中央選舉的公報在 https://bulletin.cec.gov.tw/'),
                 '候選人當年的官網／臉書競選政見頁',
                 'whoareyou.readr.tw READr 政見總覽（個人頁有歷次政見，用搜尋引擎找「姓名 READr」）',
                 'cna.com.tw']
         END,
         1, x.region
    FROM picked x
    JOIN election_task_config cfgx ON cfgx.election_id = x.election_id
$$;

-- term_policies 按鍵版：本體同整表版，只多兩行 [KEY]（公報視圖與當選人那一段各一行），而且不帶 enable_nestloop=off
CREATE OR REPLACE FUNCTION dispatch_gap_recompute_term_policies(p_keys TEXT[])
RETURNS TABLE(task_id text, task_type text, target jsonb, what_we_need text, hint_sources text[], reward integer, region text)
LANGUAGE sql STABLE
AS $$
  WITH pb AS MATERIALIZED (
    SELECT politician_id, election_id, election_type, election_result, region, sub_region, village, cand_no, elected, urls
      FROM politician_bulletins
     WHERE politician_id = ANY (ARRAY(SELECT substring(k from '[0-9a-fA-F-]{36}$')::UUID FROM unnest(p_keys) k WHERE k ~ '^politician:[0-9a-fA-F-]{36}$'))  -- [KEY]
  ),
  elected AS (
    -- 原本的對象：當選人，公報推不推得出來都派（elected_only 的屆別要求推得出公報）
    -- 公報欄位（b_*、urls、cand_no）連在這裡：只有當選且職位在設定表的人才連一次 pb，之後 i 不用再連 pb
    SELECT DISTINCT ON (pe.politician_id, pe.election_id)
           pe.politician_id, pe.election_id, pe.election_type, 'elected'::TEXT AS result,
           COALESCE(r.region, p.region) AS region, 0 AS pri,
           bb.region AS b_region, bb.sub_region AS b_sub_region, bb.village AS b_village,
           bb.urls AS urls, bb.cand_no AS cand_no, bb.elected AS b_elected
      FROM politician_elections pe
      JOIN politicians p ON p.id = pe.politician_id
      LEFT JOIN regions r ON r.id = pe.region_id
      JOIN election_task_config cfg ON cfg.election_id = pe.election_id AND cfg.enabled AND pe.election_type = ANY (cfg.positions)
      LEFT JOIN pb bb ON bb.politician_id = pe.politician_id AND bb.election_id = pe.election_id AND bb.election_type::TEXT = pe.election_type::TEXT
     WHERE p.merged_into IS NULL
       AND pe.candidacy_status = 'elected'
       AND pe.politician_id = ANY (ARRAY(SELECT substring(k from '[0-9a-fA-F-]{36}$')::UUID FROM unnest(p_keys) k WHERE k ~ '^politician:[0-9a-fA-F-]{36}$'))  -- [KEY]
       -- >>> 2022 補抄：elected_only 的屆別，所在選區要有公報（沒有公報代理抄不到）
       AND (NOT cfg.elected_only OR bb.politician_id IS NOT NULL)
       -- <<< 2022 補抄
     ORDER BY pe.politician_id, pe.election_id, pe.election_type
  ),
  from_bulletin AS (
    -- 推得出公報的參選人：結果以我們的紀錄為準，沒有就照中選會名單（elected_only 的屆別不走這一段）
    SELECT DISTINCT ON (b.politician_id, b.election_id)
           b.politician_id, b.election_id, b.election_type,
           COALESCE(b.election_result, CASE WHEN b.elected THEN 'elected' WHEN b.elected = false THEN 'not_elected' END) AS result,
           b.region, 1 AS pri,
           b.region AS b_region, b.sub_region AS b_sub_region, b.village AS b_village,
           b.urls AS urls, b.cand_no AS cand_no, b.elected AS b_elected
      FROM pb b
      JOIN election_task_config cfg ON cfg.election_id = b.election_id AND cfg.enabled AND NOT cfg.elected_only  -- >>> 2022 補抄：加 NOT cfg.elected_only
     ORDER BY b.politician_id, b.election_id, (b.election_type = '村里長'), b.election_type
  ),
  i0 AS (
    SELECT DISTINCT ON (u.politician_id, u.election_id) u.*
      FROM (SELECT * FROM elected UNION ALL SELECT * FROM from_bulletin) u
     ORDER BY u.politician_id, u.election_id, u.pri
  ),
  i AS (
    SELECT 'auto:term_policy_missing:' || i0.politician_id || ':' || i0.election_id AS tid,
           i0.politician_id, i0.election_id, i0.election_type, i0.result, i0.region,
           p.name, p.party, i0.urls AS urls, i0.cand_no AS cand_no, COALESCE(i0.b_elected, i0.result = 'elected') AS is_elected,
           concat_ws(' ', i0.b_region, NULLIF(i0.b_sub_region, ''), NULLIF(i0.b_village, '')) AS unit
      FROM i0
      JOIN politicians p ON p.id = i0.politician_id
     WHERE NOT EXISTS (SELECT 1 FROM policies pl WHERE pl.politician_id = i0.politician_id AND pl.election_id = i0.election_id AND pl.removed_at IS NULL)
       -- >>> 2022 補抄：別名屆別（2022 的重行選舉 4）有政見也算有
       -- （寫法：以 politician_id 等值為連接條件，別名清單用相關純量子查詢取；原寫法 c2 JOIN pl2 ON election_id = ANY(...) 沒有等值條件，只能走巢狀迴圈，
       --  函式關掉 enable_nestloop 後會被規劃成對整張 policies 的笛卡兒積。語意相同：c2 以 election_id 為主鍵，至多一列，沒有設定列或別名為空就不命中）
       AND NOT EXISTS (SELECT 1 FROM policies pl2
                        WHERE pl2.politician_id = i0.politician_id AND pl2.removed_at IS NULL
                          AND pl2.election_id = ANY ((SELECT c2.alias_election_ids FROM election_task_config c2 WHERE c2.election_id = i0.election_id)::integer[]))
       -- <<< 2022 補抄
       -- 去重：零政見的 2026 候選人留給 policy_missing（跟 raw 臂 c2026 同條件）
       -- 只在 2026 還沒投票時去重（OPS #81）：當屆缺政見投票日就收，投票隔天起零政見的 2026 參選人改由這支接手，不然兩邊都不派
       AND (NOT EXISTS (SELECT 1 FROM politician_elections c JOIN elections ce ON ce.id = c.election_id WHERE c.politician_id = i0.politician_id AND c.election_id = (SELECT campaign_election_id()) AND ce.election_date >= activity_today() AND c.candidacy_status IS DISTINCT FROM 'withdrawn')
            OR EXISTS (SELECT 1 FROM policies pl WHERE pl.politician_id = i0.politician_id AND pl.removed_at IS NULL))
  ),
  picked AS (
    SELECT tid, politician_id, election_id, election_type, result, region, name, party, urls, cand_no, is_elected, unit FROM i WHERE election_type <> '村里長'
    UNION ALL
    SELECT tid, politician_id, election_id, election_type, result, region, name, party, urls, cand_no, is_elected, unit FROM i WHERE election_type = '村里長'
  )
  SELECT x.tid, 'term_policy_missing',
         jsonb_build_object('politician_id', x.politician_id, 'name', x.name, 'party', x.party, 'region', x.region,
                            'election_id', x.election_id, 'election_type', x.election_type, 'election_result', x.result)
           || CASE WHEN x.urls IS NOT NULL
                   THEN jsonb_build_object('bulletin_urls', to_jsonb(x.urls), 'cand_no', x.cand_no, 'bulletin_unit', x.unit)
                   ELSE '{}'::JSONB END
           -- 村里長限量改在總表讀取時套：排名要用的「是否當選人」不在 target 裡，村里長的列多帶一個鍵，讀取時拿掉
           || CASE WHEN x.election_type = '村里長' THEN jsonb_build_object('_cap_elected', x.is_elected) ELSE '{}'::JSONB END,
         x.name || '（' || COALESCE(x.region, '') || ' ' || x.election_id || ' ' || x.election_type
           || CASE x.result WHEN 'elected' THEN '當選' WHEN 'not_elected' THEN '參選，未當選' ELSE '參選' END || '）'
           || '沒有任何 ' || x.election_id || ' 這一屆的政見。'
           || CASE WHEN x.urls IS NOT NULL THEN
                '**這一屆的中選會選舉公報已經找到了**：' || x.urls[1]
                || CASE WHEN cardinality(x.urls) > 1 THEN '（共 ' || cardinality(x.urls) || ' 份，見 target.bulletin_urls；正反面或分份，他在其中一份上）' ELSE '' END
                || '，他在公報上是**號次 ' || COALESCE(x.cand_no::TEXT, '？') || '**（' || x.unit || '）。'
                || '請打開公報，依姓名與號次找到他自己那一欄——公報常是圖片版，要裁切放大核對，不要看成隔壁候選人的——'
                || '把那一欄的政見**逐條**交成 policy：每條一筆、election_id 填 ' || x.election_id || '、status 填 Campaign Pledge、'
                || 'source_urls 放這份公報網址、note 寫「公報第幾頁、號次 ' || COALESCE(x.cand_no::TEXT, '？') || '、第幾點」。'
                || '公報上列幾條就交幾條，一次交完（第一筆上線後這個任務就會關）；只有口號、標語或「為民服務」這種沒有具體內容的不交。'
                || '那一欄真的是空白或只有口號，回 no_change＋outcome=not_found，checked_urls 附這份公報與你另外查過的頁面，finding 寫公報那一欄寫了什麼。'
              ELSE
                '請找他**那一屆的競選政見**：最多 5 筆、每筆一個 policy 型別、各附自己的出處；'
                || 'election_id 填 ' || x.election_id || '，status 填 Campaign Pledge（競選承諾，之後會有任務追「兌現了沒」）。'
                || '**首選中選會選舉公報**——每位候選人登記的政見原文都印在公報上（見 hint_sources 的入口，依縣市、選舉別、選舉區找 PDF）；'
                || '其次本人官網／臉書的競選政見頁、當年的新聞。'
                || '找到幾筆交幾筆，不要為了湊數交標語、口號、願景或個人表態——那些不是政見。'
              END
           || '先看 current.queued_policies 與既有政見，別人交了還在等票的不要再交；' || COALESCE(cfgx.scope_note, '任內才宣布的施政、之後新提出的政見不是這一屆的競選政見。'),
         CASE WHEN x.urls IS NOT NULL THEN
           ARRAY(SELECT u || ' ← 中選會 ' || x.election_id || ' 選舉公報（號次 ' || COALESCE(x.cand_no::TEXT, '？') || '，' || x.unit || '）' FROM unnest(x.urls) AS u)
           || ARRAY['候選人當年的官網／臉書競選政見頁', 'whoareyou.readr.tw READr 政見總覽（個人頁有歷次政見，用搜尋引擎找「姓名 READr」）']
         ELSE
           ARRAY[COALESCE(cfgx.bulletin_hint,
                          'https://eebulletin.cec.gov.tw/ ← 中選會 ' || x.election_id || '（' || cfgx.bulletin_roc_year || ' 年）選舉公報：地方選舉在這個站，點到縣市、選舉別、選舉區 PDF，候選人登記的政見原文在上面；中央選舉的公報在 https://bulletin.cec.gov.tw/'),
                 '候選人當年的官網／臉書競選政見頁',
                 'whoareyou.readr.tw READr 政見總覽（個人頁有歷次政見，用搜尋引擎找「姓名 READr」）',
                 'cna.com.tw']
         END,
         1, x.region
    FROM picked x
    JOIN election_task_config cfgx ON cfgx.election_id = x.election_id
$$;

-- ------------------------------------------------------------
-- 3. 脈絡候選：按鍵版（整表版就是臂函式本身 contribution_auto_tasks_lineage_candidates()，20261006034900）
--    範圍函式的本體在 CTE 裡、外面的條件推不進去，所以另做一支帶鍵的範圍函式（原 lineage_candidate_scope() 不動）
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION dispatch_gap_lineage_block_filter(p_keys TEXT[])
RETURNS TABLE (category TEXT, politician_id UUID)
LANGUAGE sql STABLE AS $$
  -- 格的鍵是雜湊、反推不回去：把所有「層級×地方×類別」組合算一次鍵、留下要的那幾格，再找這幾格可能出現的當選人
  --   （範圍寬一點沒關係：只用來先縮小政見，實際落在哪一格仍由範圍函式與臂函式判）
  WITH places AS (
    SELECT 'national'::TEXT AS level, NULL::TEXT AS county, NULL::TEXT AS sub_region
    UNION ALL SELECT DISTINCT 'county', replace(r.region, '臺', '台'), NULL::TEXT FROM regions r WHERE r.region IS NOT NULL
    UNION ALL SELECT DISTINCT 'township', replace(r.region, '臺', '台'), r.sub_region FROM regions r WHERE r.region IS NOT NULL AND r.sub_region IS NOT NULL
  ),
  cats AS (SELECT DISTINCT pl.category FROM policies pl WHERE pl.category IS NOT NULL),
  wanted AS MATERIALIZED (
    SELECT p.level, p.county, p.sub_region, c.category FROM places p CROSS JOIN cats c
     WHERE 'block:' || lineage_block_key(p.level, p.county, p.sub_region, c.category) = ANY (p_keys)
  )
  SELECT w.category, pe.politician_id
    FROM wanted w
    JOIN politician_elections pe ON pe.candidacy_status = 'elected' AND pe.election_type IN ('總統副總統', '立法委員')
   WHERE w.level = 'national'
  UNION
  SELECT w.category, pe.politician_id
    FROM wanted w
    JOIN regions r ON replace(r.region, '臺', '台') = w.county
    JOIN politician_elections pe ON pe.region_id = r.id AND pe.candidacy_status = 'elected' AND pe.election_type IN ('縣市長', '縣市議員', '立法委員')
   WHERE w.level = 'county'
  UNION
  SELECT w.category, pe.politician_id
    FROM wanted w
    JOIN regions r ON replace(r.region, '臺', '台') = w.county AND r.sub_region = w.sub_region
    JOIN politician_elections pe ON pe.region_id = r.id AND pe.candidacy_status = 'elected' AND pe.election_type IN ('鄉鎮市長', '直轄市山地原住民區長')
   WHERE w.level = 'township'
$$;

-- 本體同 lineage_candidate_scope()（20261019020000），只多一行 [KEY]
CREATE OR REPLACE FUNCTION dispatch_gap_lineage_candidate_scope(p_keys TEXT[])
RETURNS TABLE(policy_id uuid, title text, content_md5 text, category text, status text, lineage_id uuid, politician_id uuid, name text, election_id integer, election_date date, election_type text, level text, region text, sub_region text)
LANGUAGE sql STABLE AS $$
  WITH scoped AS (
    SELECT pl.id AS policy_id, pl.title, md5(pl.title || COALESCE(pl.description, '')) AS content_md5, pl.category,
           pl.status::TEXT AS status, pl.lineage_id, p.id AS politician_id, p.name, pl.election_id, e.election_date,
           x.election_type,
           -- 縣市與鄉鎮只來自那一屆參選紀錄自己（10-05 裁決：不借人物表的地區；缺地區的由「補縣市／補選區」任務補上後才進格）
           replace(r.region, '臺', '台') AS county, r.sub_region AS r_sub
      FROM policies pl
      JOIN politicians p ON p.id = pl.politician_id AND p.merged_into IS NULL
      JOIN elections e ON e.id = pl.election_id
      JOIN LATERAL (
        SELECT q.election_type, q.candidacy_status, q.region_id
          FROM politician_elections q
         WHERE q.politician_id = pl.politician_id AND q.election_id = pl.election_id
         ORDER BY (q.candidacy_status = 'elected') DESC NULLS LAST,
                  (q.candidacy_status IS DISTINCT FROM 'withdrawn') DESC NULLS LAST, q.id
         LIMIT 1
      ) x ON true
      LEFT JOIN regions r ON r.id = x.region_id
     WHERE pl.removed_at IS NULL AND pl.category IS NOT NULL
       AND (pl.category, pl.politician_id) IN (SELECT f.category, f.politician_id FROM dispatch_gap_lineage_block_filter(p_keys) f)  -- [KEY]
       -- >>> 只收那一屆已投票且當選的（2026-10-19）：拿掉「還沒投票看在選者」那一支——選前叫承諾、不是政見；判斷看這條政見所屬的那一屆
       AND e.election_date < activity_today() AND x.candidacy_status = 'elected'
       -- <<< 只收那一屆已投票且當選的
  )
  SELECT s.policy_id, s.title, s.content_md5, s.category, s.status, s.lineage_id, s.politician_id, s.name, s.election_id,
         s.election_date, s.election_type, 'national', NULL::TEXT, NULL::TEXT
    FROM scoped s WHERE s.election_type IN ('總統副總統', '立法委員')
  UNION ALL
  SELECT s.policy_id, s.title, s.content_md5, s.category, s.status, s.lineage_id, s.politician_id, s.name, s.election_id,
         s.election_date, s.election_type, 'county', s.county, NULL::TEXT
    FROM scoped s
   WHERE s.county IS NOT NULL AND s.county <> '全國'
     AND (s.election_type IN ('縣市長', '縣市議員') OR s.election_type = '立法委員')
  UNION ALL
  SELECT s.policy_id, s.title, s.content_md5, s.category, s.status, s.lineage_id, s.politician_id, s.name, s.election_id,
         s.election_date, s.election_type, 'township', s.county, s.r_sub
    FROM scoped s
   WHERE s.election_type IN ('鄉鎮市長', '直轄市山地原住民區長') AND s.county IS NOT NULL AND s.r_sub IS NOT NULL
$$;

-- 本體同 contribution_auto_tasks_lineage_candidates()（20261006034900），範圍換成帶鍵的那支、多一行 [KEY]
CREATE OR REPLACE FUNCTION dispatch_gap_recompute_lineage_candidates(p_keys TEXT[])
RETURNS TABLE (task_id TEXT, task_type TEXT, target JSONB, what_we_need TEXT, hint_sources TEXT[], reward INTEGER, region TEXT)
LANGUAGE sql STABLE AS $$
  WITH s AS (SELECT * FROM dispatch_gap_lineage_candidate_scope(p_keys)),
  blocks AS (
    SELECT s.level, s.region, s.sub_region, s.category,
           lineage_block_key(s.level, s.region, s.sub_region, s.category) AS block_key,
           -- 指紋只看政見本身（id＋標題＋說明），不看歸入了哪條脈絡：交上脈絡之後這一格不必因為「有人歸入了」而再派一次
           substr(md5(string_agg(s.policy_id::TEXT || ':' || s.content_md5, ',' ORDER BY s.policy_id)), 1, 8) AS fp,
           count(*) AS n,
           count(DISTINCT (s.politician_id, s.election_id)) AS terms,
           count(*) FILTER (WHERE s.lineage_id IS NULL) AS loose,
           jsonb_agg(jsonb_build_object(
             'policy_id', s.policy_id, 'title', s.title, 'politician_id', s.politician_id, 'name', s.name,
             'election_id', s.election_id, 'election_year', EXTRACT(YEAR FROM s.election_date)::INTEGER,
             'election_type', s.election_type, 'status', s.status, 'lineage_id', s.lineage_id)
             ORDER BY s.election_date, s.name, s.policy_id) AS policies
      FROM s
     GROUP BY s.level, s.region, s.sub_region, s.category
  )
  SELECT 'auto:lineage_candidate:' || b.block_key || ':' || b.fp, 'lineage_candidate',
         jsonb_build_object(
           'block_key', b.block_key, 'fingerprint', b.fp, 'level', b.level, 'region', b.region, 'sub_region', b.sub_region,
           'category', b.category, 'policies', b.policies, 'policies_total', b.n,
           -- 同一層級同一地方已經有的脈絡（任何類別都列，最多 30 條）：是同一件事就歸入它，不要另建一條
           'existing_lineages', COALESCE((
             SELECT jsonb_agg(jsonb_build_object('lineage_id', l.id, 'title', l.title, 'category', l.category) ORDER BY l.title, l.id)
               FROM (SELECT * FROM lineages l0
                      WHERE l0.level = b.level AND l0.region IS NOT DISTINCT FROM b.region AND l0.sub_region IS NOT DISTINCT FROM b.sub_region
                      ORDER BY COALESCE(l0.category = b.category, false) DESC, l0.title LIMIT 30) l
           ), '[]'::jsonb)),
         '這一格是' || CASE b.level WHEN 'national' THEN '中央' WHEN 'county' THEN b.region ELSE b.region || b.sub_region END
           || '「' || b.category || '」類的 ' || b.n || ' 條政見（target.policies，跨 ' || b.terms || ' 個人或屆別）。'
           || '請整份看過，找出**講的是同一件事**的政見——同一個建設、同一部法律、同一筆補助或同一個制度（例：前任的「捷運藍線」與後任的「藍線延伸到大坑」；'
           || '幾位立委都承諾的「國定假日法制化」）。同一個主題但標的不同（不同的醫院、不同的路線、不同的補助對象）不是同一件事。'
           || '找到就交 lineage：同一件事已經有脈絡（target.existing_lineages）就帶 lineage_id 把政見歸進去，沒有就用 new_lineage 建一條'
           || '（title 4～60 字、中性、照事實；level 填這件事在哪一級政府決定與執行——立委承諾的地方建設多半是縣市級）；一件事交一筆，同一格可以交好幾筆。'
           || '只有一條政見、也沒有別人或別屆談同一件事的，不要建脈絡。整份看完沒有任何同一件事 → no_change，outcome=confirmed，finding 列出你比對過哪幾組。'
           || '每一筆 note 寫清楚憑什麼判定是同一件事（政見原文或報導裡的同一個名稱、地點、金額）。',
         ARRAY['target.policies 就是清單本身；每條政見的出處在 policy-tw.web.app/policy/<policy_id>',
               '縣市政府與議會官網（*.gov.tw）的施政報告、計畫名稱',
               '立法院法律提案系統 lis.ly.gov.tw（法案名稱）'],
         1, COALESCE(b.region, '全國')
    FROM blocks b
   WHERE b.terms >= 2 AND b.loose >= 1
     AND 'block:' || b.block_key = ANY (p_keys)  -- [KEY]
     AND NOT EXISTS (
       SELECT 1 FROM lineage_candidate_reviews rv WHERE rv.review_key = 'block:' || b.block_key AND rv.fingerprint = b.fp
     )
     -- 有人交了還在等票：先不派（同一格的幾筆會一起交，被退件就會回來）
     AND NOT EXISTS (
       SELECT 1 FROM contributions c
        WHERE c.contribution_type = 'lineage' AND c.status IN ('pending', 'verified', 'apply_failed')
          AND c.task_id = 'auto:lineage_candidate:' || b.block_key || ':' || b.fp
     )
$$;

-- ------------------------------------------------------------
-- 4. 村里長限量搬到總表：常駐表存不限量的全部缺口，總表讀的時候才排名套限量（排名與原臂 village 區塊同一套）
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION dispatch_gap_rows_term_capped()
RETURNS TABLE (arm TEXT, task_id TEXT, task_type TEXT, target JSONB, what_we_need TEXT, hint_sources TEXT[], reward INTEGER, region TEXT)
LANGUAGE sql STABLE AS $$
  WITH v AS (
    SELECT g.gap_key, g.payload -> 'target' AS t, EXISTS (SELECT 1 FROM task_dispatches d WHERE d.task_id = g.gap_key) AS live
      FROM dispatch_gaps g
     WHERE g.arm = 'term_policies' AND g.closed_at IS NULL AND g.payload -> 'target' ->> 'election_type' = '村里長'
  ),
  ranked AS (
    SELECT v.gap_key, v.live, count(*) FILTER (WHERE v.live) OVER () AS live_n,
           row_number() OVER (PARTITION BY v.live
             ORDER BY (v.t ->> '_cap_elected')::BOOLEAN DESC, COALESCE(v.t ->> 'bulletin_unit', ''), (v.t ->> 'cand_no')::INTEGER, (v.t ->> 'politician_id')::UUID) AS rn
      FROM v
  ),
  over_cap AS (
    SELECT r.gap_key FROM ranked r WHERE NOT (r.live OR r.rn <= GREATEST(term_policy_village_cap() - r.live_n, 0))
  )
  SELECT g.arm, g.task_id, g.task_type, g.target - '_cap_elected', g.what_we_need, g.hint_sources, g.reward, g.region
    FROM dispatch_gap_rows_all() g
   WHERE g.arm = 'term_policies' AND NOT EXISTS (SELECT 1 FROM over_cap o WHERE o.gap_key = g.task_id)
$$;

-- 這個職位、地區的當選人，某類別的政見落在哪幾格（與 lineage_candidate_scope() 的三段同一套條件）
CREATE OR REPLACE FUNCTION dispatch_gap_lineage_blocks(p_election_type TEXT, p_region_id INTEGER, p_category TEXT) RETURNS SETOF TEXT
LANGUAGE sql STABLE AS $$
  SELECT 'block:' || lineage_block_key('national', NULL, NULL, p_category)
   WHERE p_category IS NOT NULL AND p_election_type IN ('總統副總統', '立法委員')
  UNION ALL
  SELECT 'block:' || lineage_block_key('county', replace(r.region, '臺', '台'), NULL, p_category)
    FROM regions r
   WHERE r.id = p_region_id AND p_category IS NOT NULL AND p_election_type IN ('縣市長', '縣市議員', '立法委員')
     AND r.region IS NOT NULL AND replace(r.region, '臺', '台') <> '全國'
  UNION ALL
  SELECT 'block:' || lineage_block_key('township', replace(r.region, '臺', '台'), r.sub_region, p_category)
    FROM regions r
   WHERE r.id = p_region_id AND p_category IS NOT NULL AND p_election_type IN ('鄉鎮市長', '直轄市山地原住民區長')
     AND r.region IS NOT NULL AND r.sub_region IS NOT NULL
$$;

-- 這個人在這一屆提的某類別政見落在哪幾格（那一屆沒有當選紀錄＝不在範圍＝沒有格）
CREATE OR REPLACE FUNCTION dispatch_gap_lineage_blocks_of(p_politician_id UUID, p_election_id INTEGER, p_category TEXT) RETURNS SETOF TEXT
LANGUAGE sql STABLE AS $$
  SELECT DISTINCT b.v
    FROM politician_elections pe
    CROSS JOIN LATERAL dispatch_gap_lineage_blocks(pe.election_type, pe.region_id, p_category) AS b(v)
   WHERE pe.politician_id = p_politician_id AND pe.election_id = p_election_id AND pe.candidacy_status = 'elected'
$$;

REVOKE ALL ON FUNCTION dispatch_gap_full_term_policies() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION dispatch_gap_recompute_term_policies(TEXT[]) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION dispatch_gap_rows_term_capped() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION dispatch_gap_lineage_block_filter(TEXT[]) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION dispatch_gap_lineage_candidate_scope(TEXT[]) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION dispatch_gap_recompute_lineage_candidates(TEXT[]) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION dispatch_gap_lineage_blocks(TEXT, INTEGER, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION dispatch_gap_lineage_blocks_of(UUID, INTEGER, TEXT) FROM PUBLIC, anon, authenticated;
COMMENT ON FUNCTION dispatch_gap_full_term_policies() IS '20261201040000：term_policies 的整表版（村里長不限量）：本體同 contribution_auto_tasks_term_policies()，拿掉 village 限量區塊、村里長列多帶 target._cap_elected。之後改原臂要連這支與按鍵版一起改；要帶 enable_nestloop=off。';
COMMENT ON FUNCTION dispatch_gap_recompute_term_policies(TEXT[]) IS '20261201040000：term_policies 的按鍵版（單位鍵＝politician:<人物 id>），本體同整表版、只多兩行 [KEY]；刻意不帶 enable_nestloop=off。';
COMMENT ON FUNCTION dispatch_gap_rows_term_capped() IS '20261201040000：常駐表開著的任內政見缺口，村里長列依「已在派工列的全留，空位依當選人先、選區、號次」套 term_policy_village_cap()，拿掉排名用的鍵。輸出與原臂函式逐列相同。總表 tail 在 term_policies live 時讀它。';
COMMENT ON FUNCTION dispatch_gap_lineage_block_filter(TEXT[]) IS '20261201040000：由格的鍵（block:<雜湊>）反查這幾格可能出現的（類別, 當選人），按鍵版範圍函式用來先縮小政見（寬鬆的超集合）。';
COMMENT ON FUNCTION dispatch_gap_lineage_candidate_scope(TEXT[]) IS '20261201040000：lineage_candidate_scope() 的帶鍵版，本體相同、只多一行 [KEY]。之後改原範圍函式要連這支一起改。';
COMMENT ON FUNCTION dispatch_gap_recompute_lineage_candidates(TEXT[]) IS '20261201040000：lineage_candidates 的按鍵版（單位鍵＝block:<雜湊>），本體同臂函式、範圍換帶鍵版、多一行 [KEY]。';
COMMENT ON FUNCTION dispatch_gap_lineage_blocks(TEXT, INTEGER, TEXT) IS '20261201040000：某職位、地區、類別落在哪幾格（觸發器用；條件同 lineage_candidate_scope 的三段）。';
COMMENT ON FUNCTION dispatch_gap_lineage_blocks_of(UUID, INTEGER, TEXT) IS '20261201040000：某人某屆某類別的政見落在哪幾格（觸發器用）。';

-- ------------------------------------------------------------
-- 5. 登記兩支臂
-- ------------------------------------------------------------
INSERT INTO dispatch_gap_arm_keys (arm, full_fn, recompute_fn, key_expr_desc, key_example) VALUES
  ('term_policies', 'dispatch_gap_full_term_policies()', 'dispatch_gap_recompute_term_policies(text[])',
   '設定表開著的屆別、沒有那一屆政見的當選人或推得出公報的參選人：gap_key＝task_id（auto:term_policy_missing:<人物 id>:<屆>）；scope_key＝politician:<人物 id>。整表版是村里長不限量的複本（限量改在總表讀取時套，見 dispatch_gap_rows_term_capped）。事件來源：policies、politician_elections、politicians、election_task_config、election_bulletins、elections、regions。日期翻轉：投票日前後整臂',
   'auto:term_policy_missing:6f1c…:2022 → politician:6f1c…'),
  ('lineage_candidates', 'contribution_auto_tasks_lineage_candidates()', 'dispatch_gap_recompute_lineage_candidates(text[])',
   '同一層級、同一地方、同一類別、跨人或跨屆且還有政見沒歸入脈絡的格：gap_key＝task_id（auto:lineage_candidate:<格雜湊>:<清單指紋>）；scope_key＝block:<格雜湊>。事件來源：policies、politician_elections、politicians、lineages、lineage_candidate_reviews、等票的 lineage 交件、elections、regions。日期翻轉：投票日前後整臂',
   'auto:lineage_candidate:0123456789ab:ab12cd34 → block:0123456789ab')
ON CONFLICT (arm) DO UPDATE SET full_fn = EXCLUDED.full_fn, recompute_fn = EXCLUDED.recompute_fn,
  key_expr_desc = EXCLUDED.key_expr_desc, key_example = EXCLUDED.key_example;

-- ------------------------------------------------------------
-- 6. 總表本體 tail：以 20261201010000 版為底，只改兩處（通用 live 分支排除 term_policies、多一個讀 dispatch_gap_rows_term_capped 的分支）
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
     AND g.arm NOT LIKE 'raw:%' AND g.arm <> 'deadline_due' AND g.arm NOT IN ('roster_unit_findings', 'roster_gap_units', 'lineage_status', 'lineage_stances', 'lineage_events', 'term_policies') AND contribution_arm_selected(p_arms, g.arm)
     AND (g.arm NOT IN ('township_gap', 'region_gap', 'elected_missing', 'party_gap', 'party_roster', 'election_results', 'owner_mismatch') OR NOT roster_unify_on())
  -- >>> 20261201010000：脈絡三支的列要先套「同時開著的上限」才進總表（常駐表存不分上限的全部到期脈絡），不能走上面的通用分支
  UNION ALL SELECT g.arm, g.task_id, g.task_type, g.target, g.what_we_need, g.hint_sources, g.reward, g.region
    FROM dispatch_gap_rows_lineage_capped() g
   WHERE g.arm IN (SELECT l.arm FROM live_arms l) AND contribution_arm_selected(p_arms, g.arm)
  -- <<< 脈絡三支上限
  -- >>> 20261201040000：任內政見缺口的村里長限量在讀取時套（常駐表存不限量的全部缺口），不能走上面的通用分支
  UNION ALL SELECT g.arm, g.task_id, g.task_type, g.target, g.what_we_need, g.hint_sources, g.reward, g.region
    FROM dispatch_gap_rows_term_capped() g
   WHERE g.arm IN (SELECT l.arm FROM live_arms l) AND contribution_arm_selected(p_arms, g.arm)
  -- <<< 村里長限量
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
COMMENT ON FUNCTION contribution_auto_tasks_arms_tail IS '派工總表本體（20261201040000 起任內政見缺口 live 時在讀取端套村里長限量；20261201010000 起脈絡三支 live 時先套同時開著的上限；20261128040000 從 contribution_auto_tasks_arms 抽出；20261128070000 起 fnd／gapu 在 roster_unit_findings、roster_gap_units 是 live 時讀常駐表）。p_arms／p_keys 都是 NULL＝全量，與 contribution_auto_tasks_arms() 逐列相同；給了就只回這批臂與鍵的列（子集＝全量用同樣條件過濾）。臂集合對 roster_villages、roster_cec_gap、raw:roster_check 一律不剪。';

-- ------------------------------------------------------------
-- 7. 觸發器函式 dispatch_gap_on_change_cb()：以 20261201010000 版為底（第一到第四批），擴充兩支新臂的來源（不另建函式）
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
  v_tp    BOOLEAN := true;
  v_lc    BOOLEAN := true;
  v_cn    BOOLEAN := true;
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
      v_cols := ARRAY['politician_id', 'election_id', 'removed_at'];
      SELECT EXISTS (SELECT 1 FROM unnest(v_cols) c WHERE v_old -> c IS DISTINCT FROM v_new -> c) INTO v_tp;
      v_cols := ARRAY['title', 'description', 'category', 'status', 'lineage_id', 'removed_at', 'election_id', 'politician_id'];
      SELECT EXISTS (SELECT 1 FROM unnest(v_cols) c WHERE v_old -> c IS DISTINCT FROM v_new -> c) INTO v_lc;
      IF NOT (v_pm OR v_pv OR v_pe OR v_mp OR v_pl OR v_dl OR v_pd OR v_ln OR v_tp OR v_lc) THEN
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
    -- 第五批：任內政見缺口（這個人有沒有那一屆的政見：新舊兩個人都入）
    IF v_tp THEN
      FOR v_t IN SELECT DISTINCT x FROM unnest(ARRAY[v_new ->> 'politician_id', v_old ->> 'politician_id']) x WHERE x IS NOT NULL LOOP
        PERFORM dispatch_gap_enqueue('term_policies', 'politician:' || v_t, v_kind);
      END LOOP;
    END IF;
    -- 第五批：脈絡候選（政見落在哪幾格：新舊兩邊的人、屆、類別都算；提出者那一屆沒有當選紀錄的算不出格，不入列）
    IF v_lc THEN
      FOR v_t IN SELECT h.v FROM dispatch_gap_lineage_blocks_of((v_new ->> 'politician_id')::UUID, (v_new ->> 'election_id')::INTEGER, v_new ->> 'category') AS h(v)
                 UNION SELECT h.v FROM dispatch_gap_lineage_blocks_of((v_old ->> 'politician_id')::UUID, (v_old ->> 'election_id')::INTEGER, v_old ->> 'category') AS h(v) LOOP
        PERFORM dispatch_gap_enqueue('lineage_candidates', v_t, v_kind);
      END LOOP;
    END IF;

  ELSIF TG_TABLE_NAME = 'politician_elections' THEN
    IF TG_OP = 'UPDATE' THEN
      v_cols := ARRAY['candidacy_status', 'election_id', 'politician_id', 'region_id', 'election_type'];
      SELECT EXISTS (SELECT 1 FROM unnest(v_cols) c WHERE v_old -> c IS DISTINCT FROM v_new -> c) INTO v_core;
      v_src := v_old -> 'source_note' IS DISTINCT FROM v_new -> 'source_note';
      v_nr := (v_old -> 'verified' IS DISTINCT FROM v_new -> 'verified') OR (v_old -> 'withdrawn_after_filing' IS DISTINCT FROM v_new -> 'withdrawn_after_filing');
      v_cn := v_old -> 'cand_no' IS DISTINCT FROM v_new -> 'cand_no';
      IF NOT (v_core OR v_src OR v_nr OR v_cn) THEN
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
    -- 第五批：任內政見缺口（當選與否、職位、地區、屆別、號次都在輸出或條件裡）
    IF v_core OR v_cn THEN
      FOR v_t IN SELECT DISTINCT x FROM unnest(ARRAY[v_new ->> 'politician_id', v_old ->> 'politician_id']) x WHERE x IS NOT NULL LOOP
        PERFORM dispatch_gap_enqueue('term_policies', 'politician:' || v_t, v_kind);
      END LOOP;
    END IF;
    -- 第五批：脈絡候選。只有新舊任一邊是當選紀錄才影響範圍；同一人同一屆的其他當選紀錄也算（範圍挑哪一筆會換）
    IF v_core AND ((v_new ->> 'candidacy_status') = 'elected' OR (v_old ->> 'candidacy_status') = 'elected') THEN
      FOR v_t IN
        WITH changed AS (
          SELECT (j ->> 'politician_id')::UUID AS pid, (j ->> 'election_id')::INTEGER AS eid, j ->> 'election_type' AS etype,
                 (j ->> 'region_id')::INTEGER AS rid, j ->> 'candidacy_status' AS st
            FROM unnest(ARRAY[v_new, v_old]) AS j WHERE j IS NOT NULL
        ),
        seats AS (
          SELECT c.pid, c.eid, c.etype, c.rid FROM changed c WHERE c.st = 'elected'
          UNION
          SELECT q.politician_id, q.election_id, q.election_type, q.region_id
            FROM changed c JOIN politician_elections q ON q.politician_id = c.pid AND q.election_id = c.eid AND q.candidacy_status = 'elected'
        )
        SELECT DISTINCT b.v
          FROM seats s
          JOIN policies pl ON pl.politician_id = s.pid AND pl.election_id = s.eid AND pl.category IS NOT NULL AND pl.removed_at IS NULL
          CROSS JOIN LATERAL dispatch_gap_lineage_blocks(s.etype, s.rid, pl.category) AS b(v) LOOP
        PERFORM dispatch_gap_enqueue('lineage_candidates', v_t, v_kind);
      END LOOP;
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
    -- 第五批：任內政見缺口（姓名、政黨、地區、併入）
    IF v_name OR (v_old -> 'party' IS DISTINCT FROM v_new -> 'party') OR (v_old -> 'sub_region' IS DISTINCT FROM v_new -> 'sub_region')
       OR (v_old -> 'village' IS DISTINCT FROM v_new -> 'village') OR (v_old -> 'merged_into' IS DISTINCT FROM v_new -> 'merged_into') THEN
      PERFORM dispatch_gap_enqueue('term_policies', 'politician:' || (v_row ->> 'id'), v_kind);
    END IF;
    -- 第五批：脈絡候選（清單裡的姓名、併入後整個人的政見離開範圍）
    IF (v_old -> 'name' IS DISTINCT FROM v_new -> 'name') OR (v_old -> 'merged_into' IS DISTINCT FROM v_new -> 'merged_into') THEN
      FOR v_t IN SELECT DISTINCT b.v FROM policies pl
                  CROSS JOIN LATERAL dispatch_gap_lineage_blocks_of(pl.politician_id, pl.election_id, pl.category) AS b(v)
                  WHERE pl.politician_id = (v_row ->> 'id')::UUID AND pl.removed_at IS NULL LOOP
        PERFORM dispatch_gap_enqueue('lineage_candidates', v_t, v_kind);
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
    -- 第五批：投票日、選舉原因變了（當屆是哪一場、已投票與否），兩支整臂
    PERFORM dispatch_gap_enqueue('term_policies', '*', v_kind);
    PERFORM dispatch_gap_enqueue('lineage_candidates', '*', v_kind);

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
    -- 第五批：縣市名改了，公報對照鍵與格的鍵都換
    PERFORM dispatch_gap_enqueue('term_policies', '*', v_kind);
    PERFORM dispatch_gap_enqueue('lineage_candidates', '*', v_kind);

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
    ELSIF v_ct = 'lineage' THEN
      -- 第五批：等票的脈絡交件（同一格同一指紋在途就先不派）；格寫在 task_id 裡
      FOR v_t IN SELECT DISTINCT substring(x from '^auto:lineage_candidate:([0-9a-f]{12}):') FROM unnest(ARRAY[v_new ->> 'task_id', v_old ->> 'task_id']) x
                  WHERE x ~ '^auto:lineage_candidate:[0-9a-f]{12}:' LOOP
        PERFORM dispatch_gap_enqueue('lineage_candidates', 'block:' || v_t, v_kind);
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
    -- 第五批：脈絡候選的 existing_lineages 列同一層級同一地方的脈絡；新舊兩個地方開著的格都重算（只改摘要或建立時間不影響）
    IF TG_OP <> 'UPDATE' OR EXISTS (SELECT 1 FROM unnest(ARRAY['title', 'category', 'level', 'region', 'sub_region']) c WHERE v_old -> c IS DISTINCT FROM v_new -> c) THEN
      FOR v_t IN SELECT DISTINCT g.scope_key FROM dispatch_gaps g
                   JOIN unnest(ARRAY[v_new, v_old]) AS j ON j IS NOT NULL
                    AND (g.payload -> 'target' ->> 'level') = (j ->> 'level')
                    AND (g.payload -> 'target' ->> 'region') IS NOT DISTINCT FROM (j ->> 'region')
                    AND (g.payload -> 'target' ->> 'sub_region') IS NOT DISTINCT FROM (j ->> 'sub_region')
                  WHERE g.arm = 'lineage_candidates' AND g.closed_at IS NULL LOOP
        PERFORM dispatch_gap_enqueue('lineage_candidates', v_t, v_kind);
      END LOOP;
    END IF;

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

  ELSIF TG_TABLE_NAME = 'lineage_candidate_reviews' THEN
    -- 第五批：這一格的清單比對過了（指紋）；review_key＝block:<格>（link: 開頭的是上下級清查，跟這支無關）
    FOR v_t IN SELECT DISTINCT x FROM unnest(ARRAY[v_new ->> 'review_key', v_old ->> 'review_key']) x WHERE x ~ '^block:[0-9a-f]{12}$' LOOP
      PERFORM dispatch_gap_enqueue('lineage_candidates', v_t, v_kind);
    END LOOP;

  ELSIF TG_TABLE_NAME IN ('election_task_config', 'election_bulletins') THEN
    -- 第五批：屆別設定、公報對照整批換面（公報灌入是一次幾百列，同一支臂未處理的 '*' 只留一筆）
    PERFORM dispatch_gap_enqueue('term_policies', '*', v_kind);
  END IF;
  RETURN NULL;
END;
$$;
COMMENT ON FUNCTION dispatch_gap_on_change_cb() IS '20261201040000：第一到第四批各臂，加任內政見缺口（鍵＝人物）與脈絡候選（鍵＝格）的事件入列函式。觸發器名稱 trg_dispatch_gap_cb_*。';
REVOKE ALL ON FUNCTION dispatch_gap_on_change_cb() FROM PUBLIC, anon, authenticated;

-- ------------------------------------------------------------
-- 8. 日期翻轉（以 20261201010000 版為底，投票日前後那一段多兩支）：不新增排程，沿用既有 cron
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
    -- >>> 第三批（20261130215500）：投票日前後換面
    PERFORM dispatch_gap_enqueue_reg('policy_elements', '*', 'date_flip');
    PERFORM dispatch_gap_enqueue_reg('deadline_due', '*', 'date_flip');
    PERFORM dispatch_gap_enqueue_reg('withdrawn_filing', '*', 'date_flip');
    -- <<< 第三批
    -- >>> 第四批（20261201010000）：投票日前後，脈絡三支的資格（已投票且當選）翻面
    PERFORM dispatch_gap_enqueue_reg('lineage_status', '*', 'date_flip');
    PERFORM dispatch_gap_enqueue_reg('lineage_stances', '*', 'date_flip');
    PERFORM dispatch_gap_enqueue_reg('lineage_events', '*', 'date_flip');
    -- <<< 第四批
    -- >>> 第五批（20261201040000）：投票日前後，當屆零政見者改由任內政見缺口接手、脈絡候選的「已投票」翻面
    PERFORM dispatch_gap_enqueue_reg('term_policies', '*', 'date_flip');
    PERFORM dispatch_gap_enqueue_reg('lineage_candidates', '*', 'date_flip');
    -- <<< 第五批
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
COMMENT ON FUNCTION dispatch_gap_date_flip_roster() IS '20261201040000：同 20261201010000 版，投票日前後另補 term_policies、lineage_candidates 的整臂事件。pg_cron dispatch-gap-date-flip-roster UTC 00:06 與 16:06 呼叫。';
REVOKE ALL ON FUNCTION dispatch_gap_date_flip_roster() FROM PUBLIC, anon, authenticated;

-- ------------------------------------------------------------
-- 9. 先對齊、再切 live、再檢查開著的列數＝對帳當下即時筆數（每支臂各自一段）
-- ------------------------------------------------------------
DO $$
DECLARE
  v_arm  CONSTANT TEXT := 'term_policies';
  v_run  dispatch_gap_reconcile_runs;
  v_open BIGINT;
BEGIN
  v_run := dispatch_gap_reconcile_arm(v_arm, true, 'reconcile', '0 seconds');
  PERFORM dispatch_gap_set_mode(v_arm, 'live', '2026-12-01 整批臂切 live 第五批；回滾：dispatch_gap_set_mode(''term_policies'',''shadow'')');
  SELECT count(*) INTO v_open FROM dispatch_gaps g WHERE g.arm = v_arm AND g.closed_at IS NULL;
  IF v_open <> v_run.live_count THEN
    RAISE EXCEPTION '切 live 前對齊失敗：臂 % 常駐表開著 % 列，即時輸出 % 列', v_arm, v_open, v_run.live_count;
  END IF;
  RAISE NOTICE '切 live：臂 % 對齊前 missing=% extra=% changed=%，切換後開著 % 列', v_arm, v_run.missing, v_run.extra, v_run.changed, v_open;
END
$$;

DO $$
DECLARE
  v_arm  CONSTANT TEXT := 'lineage_candidates';
  v_run  dispatch_gap_reconcile_runs;
  v_open BIGINT;
BEGIN
  v_run := dispatch_gap_reconcile_arm(v_arm, true, 'reconcile', '0 seconds');
  PERFORM dispatch_gap_set_mode(v_arm, 'live', '2026-12-01 整批臂切 live 第五批；回滾：dispatch_gap_set_mode(''lineage_candidates'',''shadow'')');
  SELECT count(*) INTO v_open FROM dispatch_gaps g WHERE g.arm = v_arm AND g.closed_at IS NULL;
  IF v_open <> v_run.live_count THEN
    RAISE EXCEPTION '切 live 前對齊失敗：臂 % 常駐表開著 % 列，即時輸出 % 列', v_arm, v_open, v_run.live_count;
  END IF;
  RAISE NOTICE '切 live：臂 % 對齊前 missing=% extra=% changed=%，切換後開著 % 列', v_arm, v_run.missing, v_run.extra, v_run.changed, v_open;
END
$$;

-- ------------------------------------------------------------
-- 10. 自我檢查（觸發器之前做完，DDL 的表鎖到交易結束才放）
--     新舊結果比對：總表在 live 時讀到的列（任內政見缺口套限量後、脈絡候選的常駐表）與原臂函式輸出，雙向差集都是 0，不然整支失敗
-- ------------------------------------------------------------
DO $$
DECLARE
  v_arm  TEXT;
  v_new  BIGINT;
  v_old  BIGINT;
  v_rows BIGINT;
BEGIN
  IF (SELECT count(*) FROM dispatch_gap_arms a WHERE a.mode = 'live' AND a.arm IN ('term_policies', 'lineage_candidates')) <> 2 THEN
    RAISE EXCEPTION '第五批：term_policies／lineage_candidates 沒有全部切成 live';
  END IF;
  FOREACH v_arm IN ARRAY ARRAY['term_policies', 'lineage_candidates'] LOOP
    IF EXISTS (SELECT 1 FROM dispatch_gap_arm_keys k
                WHERE k.arm = v_arm AND (k.recompute_fn IS NULL OR to_regprocedure(k.recompute_fn) IS NULL OR to_regprocedure(k.full_fn) IS NULL)) THEN
      RAISE EXCEPTION '第五批：臂 % 的按鍵版或整表版沒有登記或函式不存在', v_arm;
    END IF;
    IF NOT (v_arm = ANY (activity_arm_names())) THEN
      RAISE EXCEPTION '第五批：臂 % 不在 activity_arm_names()', v_arm;
    END IF;
  END LOOP;
  IF NOT dispatch_gap_events_enabled() OR NOT dispatch_gap_seed_drain_enabled() THEN
    RAISE EXCEPTION '第五批：事件與 seed drain 兩個開關都要是開';
  END IF;
  -- 同一句裡算新舊兩邊（同一個快照）
  WITH n AS MATERIALIZED (
         SELECT g.task_id, g.task_type, g.target, g.what_we_need, g.hint_sources, g.reward, g.region FROM dispatch_gap_rows_term_capped() g),
       o AS MATERIALIZED (
         SELECT t.task_id, t.task_type, t.target, t.what_we_need, t.hint_sources, t.reward, t.region FROM contribution_auto_tasks_term_policies() t)
  SELECT (SELECT count(*) FROM (SELECT * FROM n EXCEPT ALL SELECT * FROM o) x), (SELECT count(*) FROM (SELECT * FROM o EXCEPT ALL SELECT * FROM n) y)
    INTO v_new, v_old;
  IF v_new <> 0 OR v_old <> 0 THEN
    RAISE EXCEPTION '第五批：term_policies 新舊結果不同（只在新的 % 列、只在舊的 % 列）', v_new, v_old;
  END IF;
  WITH n AS MATERIALIZED (
         SELECT g.task_id, g.task_type, g.target, g.what_we_need, g.hint_sources, g.reward, g.region FROM dispatch_gap_rows_all() g WHERE g.arm = 'lineage_candidates'),
       o AS MATERIALIZED (
         SELECT t.task_id, t.task_type, t.target, t.what_we_need, t.hint_sources, t.reward, t.region FROM contribution_auto_tasks_lineage_candidates() t)
  SELECT (SELECT count(*) FROM (SELECT * FROM n EXCEPT ALL SELECT * FROM o) x), (SELECT count(*) FROM (SELECT * FROM o EXCEPT ALL SELECT * FROM n) y)
    INTO v_new, v_old;
  IF v_new <> 0 OR v_old <> 0 THEN
    RAISE EXCEPTION '第五批：lineage_candidates 新舊結果不同（只在新的 % 列、只在舊的 % 列）', v_new, v_old;
  END IF;
  SELECT count(*) INTO v_rows FROM contribution_auto_tasks_arms();
  RAISE NOTICE '第五批切 live 後總表輸出 % 列', v_rows;
END
$$;

-- ------------------------------------------------------------
-- 11. 補整臂事件：對帳到掛上觸發器之間的變更會漏掉；第一輪 seed 開頭的 drain 整臂重算一次補齊（一次性）
-- ------------------------------------------------------------
SELECT dispatch_gap_enqueue('term_policies', '*', 'migration');
SELECT dispatch_gap_enqueue('lineage_candidates', '*', 'migration');

-- ------------------------------------------------------------
-- 12. 觸發器（最後才掛；表鎖到交易結束）：低頻表先掛，寫入頻繁的表最後
--     重建 politicians（欄位與 WHEN 加 sub_region、village）、politician_elections（欄位加 cand_no），其餘欄位照 20261130215500
-- ------------------------------------------------------------
DROP TRIGGER IF EXISTS trg_dispatch_gap_cb_election_task_config ON election_task_config;
CREATE TRIGGER trg_dispatch_gap_cb_election_task_config
  AFTER INSERT OR UPDATE OF enabled, positions, elected_only, alias_election_ids, bulletin_roc_year, bulletin_hint, scope_note OR DELETE
  ON election_task_config FOR EACH ROW
  EXECUTE FUNCTION dispatch_gap_on_change_cb();

DROP TRIGGER IF EXISTS trg_dispatch_gap_cb_election_bulletins ON election_bulletins;
CREATE TRIGGER trg_dispatch_gap_cb_election_bulletins
  AFTER INSERT OR UPDATE OR DELETE
  ON election_bulletins FOR EACH ROW
  EXECUTE FUNCTION dispatch_gap_on_change_cb();

DROP TRIGGER IF EXISTS trg_dispatch_gap_cb_lineage_candidate_reviews ON lineage_candidate_reviews;
CREATE TRIGGER trg_dispatch_gap_cb_lineage_candidate_reviews
  AFTER INSERT OR UPDATE OF review_key, fingerprint OR DELETE
  ON lineage_candidate_reviews FOR EACH ROW
  EXECUTE FUNCTION dispatch_gap_on_change_cb();

DROP TRIGGER IF EXISTS trg_dispatch_gap_cb_contributions_b5_ins ON contributions;
CREATE TRIGGER trg_dispatch_gap_cb_contributions_b5_ins
  AFTER INSERT
  ON contributions FOR EACH ROW
  WHEN (NEW.contribution_type = 'lineage' AND NEW.task_id LIKE 'auto:lineage_candidate:%')
  EXECUTE FUNCTION dispatch_gap_on_change_cb();

DROP TRIGGER IF EXISTS trg_dispatch_gap_cb_contributions_b5_upd ON contributions;
CREATE TRIGGER trg_dispatch_gap_cb_contributions_b5_upd
  AFTER UPDATE OF status, task_id
  ON contributions FOR EACH ROW
  WHEN ((OLD.status IS DISTINCT FROM NEW.status OR OLD.task_id IS DISTINCT FROM NEW.task_id) AND NEW.contribution_type = 'lineage'
        AND (NEW.task_id LIKE 'auto:lineage_candidate:%' OR OLD.task_id LIKE 'auto:lineage_candidate:%'))
  EXECUTE FUNCTION dispatch_gap_on_change_cb();

DROP TRIGGER IF EXISTS trg_dispatch_gap_cb_contributions_b5_del ON contributions;
CREATE TRIGGER trg_dispatch_gap_cb_contributions_b5_del
  AFTER DELETE
  ON contributions FOR EACH ROW
  WHEN (OLD.contribution_type = 'lineage' AND OLD.task_id LIKE 'auto:lineage_candidate:%')
  EXECUTE FUNCTION dispatch_gap_on_change_cb();

DROP TRIGGER IF EXISTS trg_dispatch_gap_cb_politicians ON politicians;
CREATE TRIGGER trg_dispatch_gap_cb_politicians
  AFTER UPDATE OF name, party, region, birth_year, current_position, avatar_url, merged_into, sub_region, village
  ON politicians FOR EACH ROW
  WHEN (OLD.name IS DISTINCT FROM NEW.name OR OLD.party IS DISTINCT FROM NEW.party OR OLD.region IS DISTINCT FROM NEW.region
        OR OLD.birth_year IS DISTINCT FROM NEW.birth_year OR OLD.current_position IS DISTINCT FROM NEW.current_position
        OR OLD.avatar_url IS DISTINCT FROM NEW.avatar_url OR OLD.merged_into IS DISTINCT FROM NEW.merged_into
        OR OLD.sub_region IS DISTINCT FROM NEW.sub_region OR OLD.village IS DISTINCT FROM NEW.village)
  EXECUTE FUNCTION dispatch_gap_on_change_cb();

DROP TRIGGER IF EXISTS trg_dispatch_gap_cb_politician_elections ON politician_elections;
CREATE TRIGGER trg_dispatch_gap_cb_politician_elections
  AFTER INSERT OR UPDATE OF candidacy_status, election_id, politician_id, region_id, election_type, source_note, verified, withdrawn_after_filing, cand_no OR DELETE
  ON politician_elections FOR EACH ROW EXECUTE FUNCTION dispatch_gap_on_change_cb();
