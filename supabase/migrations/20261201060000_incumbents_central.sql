SET LOCAL lock_timeout = '15s';
-- 現任人員列表頁（/incumbents）加入立法委員與總統副總統（2026-12-01）
--
-- 改動（以 20261130230000_incumbents_view.sql 的定義為底，其餘一字不動）：
--   ① 層級多兩種：總統副總統、立法委員。2026-12-01 唯讀查正式庫任期表（卸任日為空、已就任）：總統副總統 2、立法委員 74
--      （區域 73、平地原住民 1；不分區與其他原住民立委的任期列還沒有，缺口走資料流程補，這支不寫任何資料）。
--      不分區與原住民立委的地區是「全國」、sub_region 是類別（不分區／平地原住民／山地原住民），前端照這兩欄寫職稱。
--   ② 尾端多一欄 position，只有總統副總統有值：任期表只有職位類別、分不出正副，照產生這個任期的參選紀錄補
--      （沒有參選紀錄就用人物表的字），前端靠它把副總統寫成「副總統」。其他職位是 NULL。
--
-- 權限與 security 設定照舊（security_invoker，匿名可讀；讀到的四張表本來就公開可讀）。
-- 順序：前端用 select('*') 讀這個視圖，本支還沒套上時舊視圖照樣讀得到（只是沒有總統副總統與立委、沒有 position 欄）。
-- 每日呼叫量變化：0（只換視圖定義，沒有排程、觸發器、對外呼叫；前端開頁仍是 2 次請求，約 1,140 列 < 2,000）。
-- 回滾：視圖少欄不能用 CREATE OR REPLACE，要先 DROP VIEW incumbent_cards; 再執行 20261130230000_incumbents_view.sql 的內容。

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
       o.election_id,
       CASE WHEN o.election_type = '總統副總統' THEN COALESCE(pe."position", p."position") END AS "position"
  FROM politician_offices o
  JOIN politicians p ON p.id = o.politician_id
  LEFT JOIN regions r ON r.id = o.region_id
  LEFT JOIN politician_elections pe ON pe.id = o.politician_election_id
 WHERE o.end_date IS NULL
   AND o.start_date <= CURRENT_DATE
   AND p.merged_into IS NULL
   AND o.election_type IN ('總統副總統', '立法委員', '縣市長', '縣市議員', '鄉鎮市長', '直轄市山地原住民區長')
 ORDER BY o.politician_id, o.start_date DESC, o.election_id DESC;

-- CREATE OR REPLACE VIEW 會把 reloptions 清掉，要設
ALTER VIEW incumbent_cards SET (security_invoker = on);
GRANT SELECT ON incumbent_cards TO anon, authenticated;

COMMENT ON VIEW incumbent_cards IS '現任人員列表頁（/incumbents）：現任（已就任且未卸任）的總統副總統、立法委員、縣市長、縣市議員、鄉鎮市長、原民區長，一人一列。職稱由前端組；position 只有總統副總統有值';

NOTIFY pgrst, 'reload schema';
