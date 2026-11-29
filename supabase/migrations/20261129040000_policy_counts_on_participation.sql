-- 承諾數／政見數存到人物列表本來就讀的那一列上（2026-11-29）
--
-- 為什麼：
--   選舉頁卡片「N 項承諾」原本是人物（全域狀態：politicians_with_elections／get_politicians_by_level）與數字
--   （視圖 politician_election_policy_counts）兩份資料、兩趟請求：人物先出現，掛載後才補撈該屆的數字
--   （2026 屆約 7,700 列、每頁 1,000 串行約 8 趟）。閘道 24 小時統計該視圖被打 1,442,794 次、佔全部 REST 三成。
--   11-28 #1092 已把數字存進快取表 politician_election_policy_counts_cache，但前端仍要另撈一趟。
--
-- 做法：
--   1. politician_elections 加三欄：pledge_count、policy_count（INTEGER NOT NULL DEFAULT 0）與 counts_updated_at
--      （數字最後一次被改寫的時間，只有數字真的變了才動）。
--   2. policy_counts_cache_refresh() 同一輪同時寫快取表與 politician_elections；只 UPDATE 數字真的變了的列，
--      鎖不到的列這一輪跳過、下一輪補（FOR UPDATE SKIP LOCKED，依 id 排序取鎖，避免與交件落庫互鎖）。
--      該屆沒有任何政見的人，數字寫回 0（與視圖「沒有列＝0」一致）。migration 內先灌滿一次。
--   3. 視圖 politicians_with_elections 的 elections[] 每筆帶 pledgeCount、policyCount（加在 JSON 最後，
--      既有欄位名與順序不變；get_politicians_by_level／get_politicians_by_filters 回傳 SETOF 這個視圖，自動帶出）。
--      視圖仍是 security_invoker，anon 對 politician_elections 的 SELECT 是表層級，新欄位不需要另外授權。
--   4. 快取表與薄殼視圖 politician_election_policy_counts 保留（預渲染對帳與其他讀者還在用），這支不刪。
--
-- politician_elections 上的觸發器，這個 UPDATE 會連帶觸發哪些（2026-11-29 對 migrations 全文搜尋）：
--   - trg_sync_politician_latest（20260130000005，AFTER INSERT OR UPDATE OR DELETE、沒有欄位清單）：**會觸發**。
--     它對每一列呼叫 politician_latest_election() 再有條件地 UPDATE politicians（值沒變就不寫）。
--     穩態每 5 分鐘只有數字真的變了的列（幾十列）；本 migration 首次灌滿約一萬列，多花數秒。
--   - trg_identity_politician_elections（OF politician_id, position, election_type, region_id）：不觸發。
--   - trg_sync_politician_office（OF candidacy_status, election_type, region_id, politician_id, election_id）：不觸發。
--   - trg_politician_elections_withdrawn_flag（BEFORE，OF candidacy_status）：不觸發。
--   - trg_dispatch_gap_politician_elections（OF 九個欄位，不含新三欄）：不觸發。
--   - trg_task_priority_cache_pe（OF election_type, election_id, politician_id）：不觸發。
--   politician_elections 沒有 updated_at 欄，所以不會有更新時間被這支污染；只寫變了的列，也不會每 5 分鐘全表改寫。
--
-- 行為變更：5 分鐘內新寫的政見／承諾，卡片上的數字晚最多 5 分鐘（與 #1092 相同）。
-- 每日呼叫量變化：排程 0 新增（同一支 5 分鐘刷新多寫一張表）；REST 預估 −1,442,794／天（閘道 2026-11-29 24 小時實數，前端不再另撈該視圖）。
--
-- 視圖重建的註記：#345 第二階段：職稱改讀任期表（offices 照 20261111170000 的定義，讀 politician_offices 任期表），本支只在 elections[] 尾端加兩個鍵。
--
-- 回滾（一行一行貼，不丟資料）：
--   1. 前端改回補撈之前，不要先動資料庫（新前端讀 elections[].pledgeCount）。
--   2. policy_counts_cache_refresh() 換回 20261128080000 的定義（只寫快取表）。
--   3. politicians_with_elections 換回 20261111170000 的定義（elections[] 不帶兩個鍵）。
--   4. ALTER TABLE politician_elections DROP COLUMN pledge_count, DROP COLUMN policy_count, DROP COLUMN counts_updated_at;
--
-- 依賴：politician_elections.id 有唯一索引（20261006034510）；(politician_id, election_id) 有唯一索引（20260911000003）。

-- ------------------------------------------------------------
-- 1. 欄位（NOT NULL DEFAULT 常數：PostgreSQL 11 起不重寫整表）
-- ------------------------------------------------------------
ALTER TABLE politician_elections ADD COLUMN IF NOT EXISTS pledge_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE politician_elections ADD COLUMN IF NOT EXISTS policy_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE politician_elections ADD COLUMN IF NOT EXISTS counts_updated_at TIMESTAMPTZ;

COMMENT ON COLUMN politician_elections.pledge_count IS '這個人這一屆的承諾數（status＝Campaign Pledge、未移除）。由 policy_counts_cache_refresh() 每 5 分鐘寫入，不要手改。2026-11-29';
COMMENT ON COLUMN politician_elections.policy_count IS '這個人這一屆的政見數（全部未移除、有屆別的政見）。由 policy_counts_cache_refresh() 每 5 分鐘寫入，不要手改。2026-11-29';
COMMENT ON COLUMN politician_elections.counts_updated_at IS 'pledge_count／policy_count 最後一次被改寫的時間（數字沒變不動它）；空的＝從來沒被改寫過（數字仍是預設 0）。2026-11-29';

-- ------------------------------------------------------------
-- 2. 刷新函式：快取表與 politician_elections 同一輪一起寫
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION policy_counts_cache_refresh()
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_n INTEGER;
BEGIN
  IF NOT pg_try_advisory_xact_lock(hashtext('policy_counts_cache_refresh')) THEN
    RETURN 0;
  END IF;

  WITH l AS MATERIALIZED (
    SELECT politician_id, election_id, pledge_count, policy_count
    FROM politician_election_policy_counts_live
  ), up AS (
    INSERT INTO politician_election_policy_counts_cache AS c (politician_id, election_id, pledge_count, policy_count, refreshed_at)
    SELECT l.politician_id, l.election_id, l.pledge_count, l.policy_count, now() FROM l
    ON CONFLICT (politician_id, election_id) DO UPDATE
      SET pledge_count = EXCLUDED.pledge_count, policy_count = EXCLUDED.policy_count, refreshed_at = EXCLUDED.refreshed_at
      WHERE c.pledge_count IS DISTINCT FROM EXCLUDED.pledge_count OR c.policy_count IS DISTINCT FROM EXCLUDED.policy_count
    RETURNING 1
  ), del AS (
    DELETE FROM politician_election_policy_counts_cache c
     WHERE NOT EXISTS (SELECT 1 FROM l WHERE l.politician_id = c.politician_id AND l.election_id = c.election_id)
    RETURNING 1
  ), pe_up AS (
    -- >>> 數字存到參選紀錄列：只寫數字真的變了的列；鎖不到的列這一輪跳過（下一輪補），依 id 排序取鎖
    UPDATE politician_elections pe
       SET pledge_count = x.pledge_count, policy_count = x.policy_count, counts_updated_at = now()
      FROM (
        SELECT p.id, COALESCE(l.pledge_count, 0) AS pledge_count, COALESCE(l.policy_count, 0) AS policy_count
          FROM politician_elections p
          LEFT JOIN l ON l.politician_id = p.politician_id AND l.election_id = p.election_id
         WHERE p.pledge_count IS DISTINCT FROM COALESCE(l.pledge_count, 0)
            OR p.policy_count IS DISTINCT FROM COALESCE(l.policy_count, 0)
         ORDER BY p.id
           FOR UPDATE OF p SKIP LOCKED
      ) x
     WHERE pe.id = x.id
    RETURNING 1
    -- <<< 數字存到參選紀錄列
  )
  SELECT (SELECT count(*) FROM up)::int + (SELECT count(*) FROM del)::int + (SELECT count(*) FROM pe_up)::int INTO v_n;
  RETURN v_n;
END;
$$;
COMMENT ON FUNCTION policy_counts_cache_refresh IS '重算 politician_election_policy_counts_cache（改變的列寫入、不存在的鍵刪除）並把同樣的數字寫進 politician_elections.pledge_count／policy_count（只寫變了的列），回傳兩處異動列數合計；pg_cron policy-counts-cache-refresh 每 5 分鐘一輪。2026-11-28｜2026-11-29 加寫參選紀錄列';
REVOKE ALL ON FUNCTION policy_counts_cache_refresh() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION policy_counts_cache_refresh() TO service_role;

-- 首次灌滿（快取表與參選紀錄列一起）
SELECT policy_counts_cache_refresh();

-- ------------------------------------------------------------
-- 3. 人物視圖：elections[] 每筆多帶 pledgeCount、policyCount（加在最後，其餘一字不動）
-- ------------------------------------------------------------
CREATE OR REPLACE VIEW politicians_with_elections AS
SELECT p.id,
    p.name,
    p.party,
    p.status,
    p.election_type,
    p."position",
    p.current_position,
    COALESCE(r.region, p.region) AS region,
    COALESCE(r.sub_region, p.sub_region) AS sub_region,
    COALESCE(r.village, p.village) AS village,
    p.avatar_url,
    p.slogan,
    p.bio,
    p.education,
    p.experience,
    p.birth_year,
    p.education_level,
    COALESCE(( SELECT json_agg(pe.election_id) AS json_agg
           FROM politician_elections pe
          WHERE (pe.politician_id = p.id)), '[]'::json) AS election_ids,
    COALESCE(( SELECT json_agg(json_build_object('electionId', pe.election_id, 'position', COALESCE(pe."position", p."position"), 'slogan', COALESCE(pe.slogan, p.slogan), 'electionType', COALESCE(pe.election_type, p.election_type), 'regionId', pe.region_id, 'region', COALESCE(per.region, r.region, p.region), 'subRegion',
                CASE
                    WHEN (COALESCE(pe.election_type, p.election_type) = ANY (ARRAY['總統副總統'::text, '縣市長'::text, '縣市議員'::text, '立法委員'::text])) THEN per.sub_region
                    ELSE COALESCE(per.sub_region, r.sub_region, p.sub_region)
                END, 'village',
                CASE
                    WHEN (COALESCE(pe.election_type, p.election_type) = ANY (ARRAY['總統副總統'::text, '縣市長'::text, '縣市議員'::text, '立法委員'::text])) THEN per.village
                    ELSE COALESCE(per.village, r.village, p.village)
                END, 'sourceNote', pe.source_note, 'candNo', pe.cand_no, 'candidacyStatus', pe.candidacy_status, 'withdrawnAfterFiling', pe.withdrawn_after_filing, 'electionDate', pee.election_date, 'pledgeCount', pe.pledge_count, 'policyCount', pe.policy_count)) AS json_agg
           FROM ((politician_elections pe
             LEFT JOIN regions per ON ((pe.region_id = per.id)))
             LEFT JOIN elections pee ON ((pee.id = pe.election_id)))
          WHERE (pe.politician_id = p.id)), '[]'::json) AS elections,
    p.merged_into,
    COALESCE(( SELECT json_agg(json_build_object('electionId', o.election_id, 'electionType', o.election_type, 'region', COALESCE(orr.region, p.region), 'subRegion', COALESCE(orr.sub_region, p.sub_region), 'village', COALESCE(orr.village, p.village), 'termEnd', o.scheduled_end_date, 'electionDate', oe.election_date) ORDER BY oe.election_date DESC, o.election_id DESC) AS json_agg
           FROM ((politician_offices o
             LEFT JOIN regions orr ON ((orr.id = o.region_id)))
             LEFT JOIN elections oe ON ((oe.id = o.election_id)))
          WHERE ((o.politician_id = p.id) AND (o.end_date IS NULL) AND (o.start_date <= CURRENT_DATE))), '[]'::json) AS offices,
    -- 疑似同人標記：輸出時排除已解決（politician_pair_resolutions 已有結論）與已合併（merged_into 不為空）的 id；空了就是 NULL
    NULLIF(ARRAY(SELECT x FROM unnest(p.possible_duplicate_of) AS x
                  WHERE NOT EXISTS (SELECT 1 FROM politicians o WHERE o.id = x AND o.merged_into IS NOT NULL)
                    AND NOT EXISTS (SELECT 1 FROM politician_pair_resolutions pr WHERE pr.pair_key = politician_pair_key(p.id, x))), '{}'::UUID[]) AS possible_duplicate_of
   FROM (politicians p
     LEFT JOIN regions r ON ((p.region_id = r.id)));
-- CREATE OR REPLACE VIEW 會把 reloptions 清掉，要重設
ALTER VIEW politicians_with_elections SET (security_invoker = on);

NOTIFY pgrst, 'reload schema';
