SET LOCAL lock_timeout = '15s';
-- 人物視圖 elections[] 每筆多帶 pledgeCount、policyCount（2026-11-29，從 20261129040000 拆出）
--
-- 為什麼拆出來：
--   2026-11-29 13:1x 拆分。20261129040000 原本在同一個事務裡先 ALTER TABLE politician_elections（對表持有 AccessExclusive），
--   最後又 CREATE OR REPLACE VIEW politicians_with_elections（要視圖的 AccessExclusive）。線上每秒好幾個查視圖的請求
--   先拿到視圖的 AccessShare、再去等表的鎖，migration 則握著表鎖等視圖鎖，循環等待，`supabase db push` 兩次 deadlock detected（40P01）、
--   整筆退回。視圖改建移到這支，單獨一個事務：最壞情況只是等鎖，不會與表鎖形成循環；
--   開頭 SET LOCAL lock_timeout = '15s'，等不到就以 55P03 失敗，CI 的 db push 對鎖超時會重試（scripts/ci-db-push.sh），對 deadlock 不重試。
--
-- 做法：
--   視圖 politicians_with_elections 的 elections[] 每筆帶 pledgeCount、policyCount（加在 JSON 最後，
--   既有欄位名與順序不變；get_politicians_by_level／get_politicians_by_filters 回傳 SETOF 這個視圖，自動帶出）。
--   視圖仍是 security_invoker，anon 對 politician_elections 的 SELECT 是表層級，新欄位不需要另外授權。
--   視圖的註記：#345 第二階段：職稱改讀任期表（offices 照 20261111170000 的定義，讀 politician_offices 任期表），本支只在 elections[] 尾端加兩個鍵。
--
-- 順序：依賴 20261129040000 先上（它加 politician_elections.pledge_count／policy_count 兩欄）。
--   040000 已上、本支還沒上的空窗，前端讀 elections[].pledgeCount 會是 undefined，顯示破折號，不會顯示錯的 0。
--
-- 每日呼叫量變化：0（只換視圖定義，沒有新增排程、觸發器、對外呼叫）。
--
-- 回滾：把 politicians_with_elections 換回 20261111170000_identity_auto_resolve.sql 的定義（elections[] 不帶兩個鍵），
--   再重設 ALTER VIEW politicians_with_elections SET (security_invoker = on);

-- ------------------------------------------------------------
-- 人物視圖：elections[] 每筆多帶 pledgeCount、policyCount（加在最後，其餘一字不動）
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
