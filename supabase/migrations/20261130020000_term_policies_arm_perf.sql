-- term_policy_missing 臂（contribution_auto_tasks_term_policies）縮小對象集合、拿掉對公報視圖的整表巢狀迴圈（2026-11-30）
-- ============================================================
--
-- 事故：20261130010000（#1100，2022 當選者補抄）部署後，每 10 分鐘的派工重算 seed 從 23～34 秒變成 90～105 秒
--   （seed_arm_timings：stage:arms_all 9 秒→81 秒，其他段不變）；這支臂單獨 count(*) 超過 60 秒（#1100 前 1 秒內）。
--
-- 慢因（正式庫唯讀 EXPLAIN 實證）：
--   臂函式開頭 WITH pb AS (SELECT * FROM politician_bulletins) 物化整個公報視圖（約 3.1 萬列），視圖內有視窗函式＋多重連接，
--   規劃器把它估成 2 列。i 那一段 LEFT JOIN pb b ON (politician_id, election_id, election_type) 因此被規劃成
--   Nested Loop + CTE Scan：對 i0 的每一列把 3.1 萬列的 CTE 從頭掃一遍（CTE 沒有索引）。
--   #1100 之前 i0 的來源與估計值剛好讓規劃器選了雜湊連接；#1100 加了 elected_only 的 EXISTS 與別名判斷後估計值改變、
--   計畫翻成巢狀迴圈（i0 實際約一萬多列 × 3.1 萬列 ≈ 3 億次比對）。這是計畫選錯，不是資料量變大。
--
-- 修法（輸出逐列不變）：
--   1. 公報欄位（網址、號次、選區、結果）在 elected／from_bulletin 兩段就帶著走，i 不再對 pb 做第二次連接。
--      from_bulletin 的每一列本來就是 pb 的一列（再連回去會連到自己）；elected 只有「當選且職位在設定表」的人（約一千多人）才連一次 pb。
--   2. elected_only 的「推得出公報」判斷改成 elected 那一段的 LEFT JOIN 結果（bb 有沒有連到），不再每列跑一次相關子查詢掃 CTE。
--   3. pb 明寫 MATERIALIZED、只取用得到的欄位。
--   4. 函式層級 SET enable_nestloop = off：pb 的列數估計不準（視窗函式＋多重連接），這支臂對 pb 的連接要走雜湊，
--      比照 roster_reconcile_rows 的做法。之後再 CREATE OR REPLACE 這支函式要把這個 SET 一起帶（CREATE OR REPLACE 會洗掉函式設定）。
--   三處「2022 補抄」的語意與標記保留（elected_only、from_bulletin 排除、別名屆別）；task_id、target、說明文字、排序一字不動。
--
-- 不新增排程、觸發器、索引、任務型別；不升協議版號。每日呼叫量變化：0。
--
-- 回滾：把 contribution_auto_tasks_term_policies() 重貼成 20261130010000_term_pledge_backfill_2022.sql 的 C 段定義即可（沒有其他物件依賴這支 migration）。

SET LOCAL lock_timeout = '10s';

CREATE OR REPLACE FUNCTION contribution_auto_tasks_term_policies()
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
  village AS (
    -- 村里長限量：已經開出去的照舊，空位依「當選人先、再依地區」遞補
    SELECT v.* FROM (
      SELECT w.*, count(*) FILTER (WHERE w.live) OVER () AS live_n,
             row_number() OVER (PARTITION BY w.live ORDER BY w.is_elected DESC, w.unit, w.cand_no, w.politician_id) AS rn
        FROM (SELECT i.*, EXISTS (SELECT 1 FROM task_dispatches d WHERE d.task_id = i.tid) AS live
                FROM i WHERE i.election_type = '村里長') w
    ) v
     WHERE v.live OR v.rn <= GREATEST(term_policy_village_cap() - v.live_n, 0)
  ),
  picked AS (
    SELECT tid, politician_id, election_id, election_type, result, region, name, party, urls, cand_no, is_elected, unit FROM i WHERE election_type <> '村里長'
    UNION ALL
    SELECT tid, politician_id, election_id, election_type, result, region, name, party, urls, cand_no, is_elected, unit FROM village
  )
  SELECT x.tid, 'term_policy_missing',
         jsonb_build_object('politician_id', x.politician_id, 'name', x.name, 'party', x.party, 'region', x.region,
                            'election_id', x.election_id, 'election_type', x.election_type, 'election_result', x.result)
           || CASE WHEN x.urls IS NOT NULL
                   THEN jsonb_build_object('bulletin_urls', to_jsonb(x.urls), 'cand_no', x.cand_no, 'bulletin_unit', x.unit)
                   ELSE '{}'::JSONB END,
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
COMMENT ON FUNCTION contribution_auto_tasks_term_policies IS '補該屆政見（term_policy_missing）：設定表 election_task_config 開著（enabled）的屆別——當選人（職位在該屆的 positions 裡）沒有那一屆的政見，或推得出選舉公報的參選人（含落選、村里長、代表、原住民區長／區民代表；村里長一次最多 term_policy_village_cap() 件）沒有那一屆的政見；推得出公報就把公報網址與號次放進 target。零政見的 2026 候選人留給 policy_missing。2026-10-02 起、10-06 擴充｜#345 第二階段 A：參選狀態讀 candidacy_status｜2026-10-07：屆別、職位、公報入口改讀 election_task_config｜2026-11-30：elected_only 的屆別（2022）只收當選且推得出公報的人、不走「推得出公報的參選人」那一段，缺政見判斷另看 alias_election_ids（重行選舉）｜2026-11-30（效能）：公報欄位在 elected／from_bulletin 就帶著走、不再對公報視圖做第二次連接，函式層級 enable_nestloop=off（重貼時要帶）';

-- 自我檢查：函式帶著三處 2022 補抄語意與效能設定
DO $$
DECLARE
  d text := pg_get_functiondef('contribution_auto_tasks_term_policies()'::regprocedure);
BEGIN
  IF d NOT LIKE '%elected_only%' OR d NOT LIKE '%alias_election_ids%' THEN
    RAISE EXCEPTION '臂函式少了 2022 補抄的語意';
  END IF;
  IF d NOT LIKE '%enable_nestloop%' THEN
    RAISE EXCEPTION '臂函式沒帶 enable_nestloop 設定';
  END IF;
END $$;
