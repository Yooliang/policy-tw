-- 整份「有政見的人物」函式改快（接 #1111）。
--
-- 原因：#1111 的函式直接包 politicians_with_policies 檢視，每個人物都要再跑三個逐列子查詢
--   （參選紀錄、參選紀錄＋地區＋選舉、任期），約 4.4 萬次小查詢，線上純執行約 1.3 秒。
--   匿名身分在資料庫端有 3 秒語句上限，遇到負載就跨線被砍、回 500（唯讀重現：切匿名身分、上限 1 秒，得 57014）。
-- 做法：政見人物清單、參選紀錄、任期各自「一次」聚合，再依人物 id 接回去；回傳內容與原函式相同
--   （同一批人物、同樣的欄位與巢狀結構；陣列內順序不保證，原本也沒指定）。
--   現行檢視本來就不含 possible_duplicate_of 欄位，這裡也不帶。
--   security invoker，底層表的 RLS 照原樣套用到呼叫者。
-- 實測（唯讀、切匿名身分、上限 3 秒）：原函式約 1.3 秒，新寫法約 0.73 秒。
--
-- 回滾：把函式內容換回 20261130100000_politicians_with_policies_all.sql 的定義即可（簽章不變）；
--   前端函式失敗或逾時會退回分頁載入，回滾不會壞頁面。

CREATE OR REPLACE FUNCTION politicians_with_policies_all()
RETURNS json
LANGUAGE sql
STABLE
SECURITY INVOKER
AS $$
  WITH pol AS (
    SELECT DISTINCT politician_id FROM policies WHERE removed_at IS NULL
  ),
  elec AS (
    SELECT pe.politician_id,
           json_agg(pe.election_id) AS election_ids,
           json_agg(json_build_object('electionId', pe.election_id, 'position', COALESCE(pe."position", p."position"), 'slogan', COALESCE(pe.slogan, p.slogan), 'electionType', COALESCE(pe.election_type, p.election_type), 'regionId', pe.region_id, 'region', COALESCE(per.region, r.region, p.region), 'subRegion',
               CASE
                   WHEN (COALESCE(pe.election_type, p.election_type) = ANY (ARRAY['總統副總統'::text, '縣市長'::text, '縣市議員'::text, '立法委員'::text])) THEN per.sub_region
                   ELSE COALESCE(per.sub_region, r.sub_region, p.sub_region)
               END, 'village',
               CASE
                   WHEN (COALESCE(pe.election_type, p.election_type) = ANY (ARRAY['總統副總統'::text, '縣市長'::text, '縣市議員'::text, '立法委員'::text])) THEN per.village
                   ELSE COALESCE(per.village, r.village, p.village)
               END, 'sourceNote', pe.source_note, 'candNo', pe.cand_no, 'candidacyStatus', pe.candidacy_status, 'withdrawnAfterFiling', pe.withdrawn_after_filing, 'electionDate', pee.election_date, 'pledgeCount', pe.pledge_count, 'policyCount', pe.policy_count)) AS elections
    FROM politician_elections pe
    JOIN pol ON pol.politician_id = pe.politician_id
    JOIN politicians p ON p.id = pe.politician_id
    LEFT JOIN regions r ON r.id = p.region_id
    LEFT JOIN regions per ON per.id = pe.region_id
    LEFT JOIN elections pee ON pee.id = pe.election_id
    GROUP BY pe.politician_id
  ),
  offs AS (
    SELECT o.politician_id,
           json_agg(json_build_object('electionId', o.election_id, 'electionType', o.election_type, 'region', COALESCE(orr.region, p.region), 'subRegion', COALESCE(orr.sub_region, p.sub_region), 'village', COALESCE(orr.village, p.village), 'termEnd', o.scheduled_end_date, 'electionDate', oe.election_date) ORDER BY oe.election_date DESC, o.election_id DESC) AS offices
    FROM politician_offices o
    JOIN pol ON pol.politician_id = o.politician_id
    JOIN politicians p ON p.id = o.politician_id
    LEFT JOIN regions orr ON orr.id = o.region_id
    LEFT JOIN elections oe ON oe.id = o.election_id
    WHERE o.end_date IS NULL AND o.start_date <= CURRENT_DATE
    GROUP BY o.politician_id
  )
  SELECT COALESCE(json_agg(json_build_object(
      'id', p.id,
      'name', p.name,
      'party', p.party,
      'status', p.status,
      'election_type', p.election_type,
      'position', p."position",
      'current_position', p.current_position,
      'region', COALESCE(r.region, p.region),
      'sub_region', COALESCE(r.sub_region, p.sub_region),
      'village', COALESCE(r.village, p.village),
      'avatar_url', p.avatar_url,
      'slogan', p.slogan,
      'bio', p.bio,
      'education', p.education,
      'experience', p.experience,
      'birth_year', p.birth_year,
      'education_level', p.education_level,
      'election_ids', COALESCE(e.election_ids, '[]'::json),
      'elections', COALESCE(e.elections, '[]'::json),
      'merged_into', p.merged_into,
      'offices', COALESCE(f.offices, '[]'::json)
    )), '[]'::json)
  FROM politicians p
  JOIN pol ON pol.politician_id = p.id
  LEFT JOIN regions r ON r.id = p.region_id
  LEFT JOIN elec e ON e.politician_id = p.id
  LEFT JOIN offs f ON f.politician_id = p.id;
$$;

COMMENT ON FUNCTION politicians_with_policies_all() IS
  '整份「有政見的人物」一次回傳（json 陣列）。三段子資料各聚合一次再接回；失敗時前端退回分頁。';
