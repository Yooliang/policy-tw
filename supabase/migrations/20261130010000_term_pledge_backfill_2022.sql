-- 2022 當選者任內政見補抄（排除村里長與代表會）（2026-11-30，維護者小良拍板）
-- ============================================================
--
-- 要解的事：2022 當選的縣市議員 838 人只有 516 人有 2022 政見（缺 322）、鄉鎮市長 198 人缺 169、直轄市山地原住民區長 6 人全缺；
--           縣市長 21 人都有。這批人的公報在 election_bulletins（election_id=2022）裡有，由 term_policy_missing 臂派代理照公報抄。
--           （母體唯讀實查：缺政見且推得出公報的 305＋154＋6＝465 人。）
--
-- 為什麼不能只改設定：
--   1. election_task_config 的 2022 那列 11-12 被關掉（20261112005000，維護者 #448／#450「2022 屆不再補政見派工」）；
--      這次是維護者新的拍板，更正 11-12 那條。
--   2. 臂內「推得出公報的參選人」那一段（from_bulletin）對該屆所有有公報的人都派（落選、鄉鎮市民代表、區民代表、村里長），
--      單純把 enabled 打開會把一萬多個不在範圍內的人也派出去。新增 elected_only：該屆只收當選者。
--   3. positions 少了「直轄市山地原住民區長」（原住民區長 6 人）。
--   4. 排序：屆基準 2022＝2200 天，比 2026 低 400 天，任內政見種類又只有 13 天，開了也排在 2026 全部工作後面（11-29 只被領 24 件）。
--      新增 priority_days：term_policy_missing 依該屆加天數（2022 加 500 天，排在 2026 人物基本資料之前、2026 縣市議員抄公報之後）。
--   5. 重行選舉（election_id 4，嘉義市長）的人若在 4 有政見，該算有：新增 alias_election_ids，缺政見判斷把別名屆別也看。
--
-- 做的事：
--   A. election_task_config 加三欄：elected_only（只收當選者，且要推得出公報）、priority_days、alias_election_ids（預設都不影響其他屆）。
--   B. 2022 那列：enabled＝true、elected_only＝true、priority_days＝500、alias_election_ids＝{4}、positions 加直轄市山地原住民區長。
--   C. term_policies 臂函式：以 20261011310000 為底，只加三處（程式裡標「2022 補抄」）。其他屆（2024、2026）輸出不變。
--   D. task_band_seconds：以 20261121193000 為底，term_policy_missing 加 election_task_config.priority_days；其他型別不動。
--
-- 不新增排程、觸發器、任務型別或派工臂（臂在既有 seed 內跑）；不升協議版號。
--
-- 優先秒數快取（20261128020000）：task_band_seconds 定義變了，這支 migration 讓快取全部失效一次（epoch ＋1，不重貼 seed_priority_year_band，
--   所以版本字串 v1 不換）；既有 2024／2026 的 term_policy_missing 加 0 天，結果不變。
--   之後改 priority_days 要立即生效時：UPDATE task_priority_cache_state SET epoch = epoch + 1，否則最久 24 小時自癒。
--
-- 回滾：
--   UPDATE election_task_config SET enabled = false, elected_only = false, priority_days = 0, alias_election_ids = '{}',
--          positions = ARRAY['縣市長', '縣市議員', '鄉鎮市長'], updated_at = now() WHERE election_id = 2022;
--   再把 term_policies 臂函式換回 20261011310000 的定義、task_band_seconds 換回 20261121193000 的定義；已派出的 2022 件由下一輪 seed 收回。
--   新欄位留著不影響其他屆。

SET LOCAL lock_timeout = '10s';

-- ------------------------------------------------------------
-- A. 設定表加欄
-- ------------------------------------------------------------
ALTER TABLE election_task_config
  ADD COLUMN IF NOT EXISTS elected_only       BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS priority_days      INTEGER NOT NULL DEFAULT 0 CHECK (priority_days BETWEEN 0 AND 3650),
  ADD COLUMN IF NOT EXISTS alias_election_ids INTEGER[] NOT NULL DEFAULT '{}';
COMMENT ON COLUMN election_task_config.elected_only IS 'true＝這一屆只派當選者（且推得出公報）；不派落選者、村里長、代表會。2026-11-30';
COMMENT ON COLUMN election_task_config.priority_days IS 'term_policy_missing 在這一屆額外加的優先天數（task_band_seconds 讀）；0＝不加。2026-11-30';
COMMENT ON COLUMN election_task_config.alias_election_ids IS '判斷「這一屆已有政見」時一併看的別名屆別（例：2022 的重行選舉 4）；空＝只看自己。2026-11-30';

-- ------------------------------------------------------------
-- B. 2022 那列（更正 20261112005000 的關閉）
-- ------------------------------------------------------------
UPDATE election_task_config
   SET enabled = true,
       elected_only = true,
       priority_days = 500,
       alias_election_ids = ARRAY[4],
       positions = ARRAY['縣市長', '縣市議員', '鄉鎮市長', '直轄市山地原住民區長'],
       updated_at = now(),
       note = COALESCE(note || '；', '') || '2026-11-30 維護者拍板重開並限定：只收當選的縣市長／縣市議員／鄉鎮市長／原住民區長（不含村里長、代表會），優先加 500 天（更正 2026-11-12 的關閉）'
 WHERE election_id = 2022;

-- ------------------------------------------------------------
-- C. term_policies 臂（前一版 20261011310000；只加三處）
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION contribution_auto_tasks_term_policies()
RETURNS TABLE(task_id text, task_type text, target jsonb, what_we_need text, hint_sources text[], reward integer, region text)
LANGUAGE sql STABLE AS $$
  WITH pb AS (SELECT * FROM politician_bulletins),
  elected AS (
    -- 原本的對象：當選人，公報推不推得出來都派（elected_only 的屆別要求推得出公報）
    SELECT DISTINCT ON (pe.politician_id, pe.election_id)
           pe.politician_id, pe.election_id, pe.election_type, 'elected'::TEXT AS result,
           COALESCE(r.region, p.region) AS region, 0 AS pri
      FROM politician_elections pe
      JOIN politicians p ON p.id = pe.politician_id
      LEFT JOIN regions r ON r.id = pe.region_id
      JOIN election_task_config cfg ON cfg.election_id = pe.election_id AND cfg.enabled AND pe.election_type = ANY (cfg.positions)
     WHERE p.merged_into IS NULL
       AND pe.candidacy_status = 'elected'
       -- >>> 2022 補抄：elected_only 的屆別，所在選區要有公報（沒有公報代理抄不到）
       AND (NOT cfg.elected_only
            OR EXISTS (SELECT 1 FROM pb b0 WHERE b0.politician_id = pe.politician_id AND b0.election_id = pe.election_id AND b0.election_type::TEXT = pe.election_type::TEXT))
       -- <<< 2022 補抄
     ORDER BY pe.politician_id, pe.election_id, pe.election_type
  ),
  from_bulletin AS (
    -- 推得出公報的參選人：結果以我們的紀錄為準，沒有就照中選會名單（elected_only 的屆別不走這一段）
    SELECT DISTINCT ON (b.politician_id, b.election_id)
           b.politician_id, b.election_id, b.election_type,
           COALESCE(b.election_result, CASE WHEN b.elected THEN 'elected' WHEN b.elected = false THEN 'not_elected' END) AS result,
           b.region, 1 AS pri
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
           p.name, p.party, b.urls, b.cand_no, COALESCE(b.elected, i0.result = 'elected') AS is_elected,
           concat_ws(' ', b.region, NULLIF(b.sub_region, ''), NULLIF(b.village, '')) AS unit
      FROM i0
      JOIN politicians p ON p.id = i0.politician_id
      LEFT JOIN pb b ON b.politician_id = i0.politician_id AND b.election_id = i0.election_id AND b.election_type = i0.election_type
     WHERE NOT EXISTS (SELECT 1 FROM policies pl WHERE pl.politician_id = i0.politician_id AND pl.election_id = i0.election_id AND pl.removed_at IS NULL)
       -- >>> 2022 補抄：別名屆別（2022 的重行選舉 4）有政見也算有
       AND NOT EXISTS (SELECT 1 FROM election_task_config c2 JOIN policies pl2 ON pl2.election_id = ANY (c2.alias_election_ids)
                        WHERE c2.election_id = i0.election_id AND pl2.politician_id = i0.politician_id AND pl2.removed_at IS NULL)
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
COMMENT ON FUNCTION contribution_auto_tasks_term_policies IS '補該屆政見（term_policy_missing）：設定表 election_task_config 開著（enabled）的屆別——當選人（職位在該屆的 positions 裡）沒有那一屆的政見，或推得出選舉公報的參選人（含落選、村里長、代表、原住民區長／區民代表；村里長一次最多 term_policy_village_cap() 件）沒有那一屆的政見；推得出公報就把公報網址與號次放進 target。零政見的 2026 候選人留給 policy_missing。2026-10-02 起、10-06 擴充｜#345 第二階段 A：參選狀態讀 candidacy_status｜2026-10-07：屆別、職位、公報入口改讀 election_task_config｜2026-11-30：elected_only 的屆別（2022）只收當選且推得出公報的人、不走「推得出公報的參選人」那一段，缺政見判斷另看 alias_election_ids（重行選舉）';

-- ------------------------------------------------------------
-- D. task_band_seconds（前一版 20261121193000；term_policy_missing 加該屆 priority_days）
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION task_band_seconds(p_task_type TEXT, p_target JSONB) RETURNS BIGINT
LANGUAGE sql STABLE AS $$
  SELECT (task_level_days(p_task_type, p_target) + task_kind_days(p_task_type, p_target)
          + CASE WHEN p_task_type = 'term_policy_missing'
                 THEN COALESCE((SELECT c.priority_days FROM election_task_config c WHERE c.election_id = election_id_or_null(p_target->>'election_id')), 0)
                 ELSE 0 END)::BIGINT * 86400
$$;
COMMENT ON FUNCTION task_band_seconds IS '一件任務的帶狀秒數：(task_level_days ＋ task_kind_days ＋ term_policy_missing 該屆的 election_task_config.priority_days) × 86400；seed 與手動入列共用。2026-11-21，2026-11-30 加 priority_days';

-- 優先秒數快取全部失效一次（task_band_seconds 的定義變了；等同換版本字串，下一輪 seed 重算一次）
UPDATE task_priority_cache_state SET epoch = epoch + 1 WHERE id = 1;

-- ------------------------------------------------------------
-- 自我檢查
-- ------------------------------------------------------------
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM election_task_config WHERE election_id = 2022 AND enabled AND elected_only AND priority_days = 500
                   AND alias_election_ids = ARRAY[4] AND positions @> ARRAY['縣市議員', '直轄市山地原住民區長']) THEN
    RAISE EXCEPTION '2022 那列沒設成預期';
  END IF;
  IF EXISTS (SELECT 1 FROM election_task_config WHERE election_id <> 2022 AND (elected_only OR priority_days <> 0 OR cardinality(alias_election_ids) > 0)) THEN
    RAISE EXCEPTION '其他屆的設定不該被動到';
  END IF;
  IF pg_get_functiondef('contribution_auto_tasks_term_policies()'::regprocedure) NOT LIKE '%elected_only%' THEN
    RAISE EXCEPTION '臂函式沒帶 elected_only';
  END IF;
END $$;
