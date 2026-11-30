-- 現任人員列表頁（/incumbents）用的輕量視圖：只含「現任人物卡」要的欄位。
--
-- 現任＝任期表 politician_offices 已就任（start_date ≤ 今天）而且卸任日為空（#345 第二階段，跟人物視圖的 offices 同一個定義）。
-- 只收四種層級：縣市長、縣市議員、鄉鎮市長、直轄市山地原住民區長。村里長與鄉鎮市民代表／原民區民代表人數太多，不列。
-- 一位只出一列（同一人若同時有兩個未卸任任期，取就任日最新的；制度上不會發生，這是保險）。已軟合併的人物不列。
-- 2026-11-30 唯讀查實際：縣市長 22、縣市議員 838、鄉鎮市長 195、原民區長 6，共 1,061 列、沒有同一人兩列。
--
-- 職稱（「台北市長」「大林鎮長」）由前端用 participationLabel 從 election_type＋region＋sub_region 組，不在視圖裡存文字。
-- security_invoker：以呼叫者（匿名）的權限讀 politician_offices、politicians、regions，這三張表本來就公開可讀，不新增任何揭露。
--
-- 每日呼叫量：0（只加視圖，沒有排程、觸發器、對外呼叫）。前端開頁 2 次請求（PostgREST 一次最多 1,000 列）。
-- 回滾：DROP VIEW incumbent_cards;（前端有開關 VITE_INCUMBENTS_PAGE，關著不讀它）。

CREATE OR REPLACE VIEW incumbent_cards AS
SELECT DISTINCT ON (o.politician_id)
       o.politician_id,
       p.name,
       p.avatar_url,
       p.party,
       o.election_type,
       COALESCE(r.region, p.region) AS region,
       r.sub_region,
       o.start_date,
       o.election_id
  FROM politician_offices o
  JOIN politicians p ON p.id = o.politician_id
  LEFT JOIN regions r ON r.id = o.region_id
 WHERE o.end_date IS NULL
   AND o.start_date <= CURRENT_DATE
   AND p.merged_into IS NULL
   AND o.election_type IN ('縣市長', '縣市議員', '鄉鎮市長', '直轄市山地原住民區長')
 ORDER BY o.politician_id, o.start_date DESC, o.election_id DESC;

-- CREATE OR REPLACE VIEW 會把 reloptions 清掉，要設
ALTER VIEW incumbent_cards SET (security_invoker = on);
GRANT SELECT ON incumbent_cards TO anon, authenticated;

COMMENT ON VIEW incumbent_cards IS '現任人員列表頁（/incumbents）：現任（已就任且未卸任）的縣市長、縣市議員、鄉鎮市長、原民區長，一人一列。職稱由前端組';

NOTIFY pgrst, 'reload schema';
