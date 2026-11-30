-- 整份政見載入太重：政見檢視（policies_with_logs）每列要算進度紀錄、三要素、脈絡、出處等相關子查詢，
-- 現在 66,029 筆（2026 屆 56,348 筆），前端用 id 切 16 段、約 67 頁各自重算，資料庫合計約 9.9 秒（唯讀 EXPLAIN ANALYZE），
-- 傳輸約 18 MB（未壓縮約 70 MB）。選舉頁的承諾、PK 檢視其實只用畫面上那批候選人的政見。
-- 新增依人物 id 清單撈政見的函式：回單一 json（不受 PostgREST 1000 列上限），前端每次最多帶 300 個 id。
-- 內容與權限跟原檢視相同（security invoker，只回未移除的政見），只是少撈。
--
-- 回滾：DROP FUNCTION IF EXISTS policies_with_logs_by_politicians(uuid[]);
-- 前端在函式不存在或逾時時會自動退回整份載入，所以先回滾資料庫不會壞頁面。

CREATE OR REPLACE FUNCTION policies_with_logs_by_politicians(p_ids uuid[])
RETURNS json
LANGUAGE sql
STABLE
SECURITY INVOKER
AS $$
  SELECT COALESCE(json_agg(to_jsonb(p)), '[]'::json)
  FROM policies_with_logs p
  WHERE p.politician_id = ANY(p_ids) AND p.removed_at IS NULL;
$$;

COMMENT ON FUNCTION policies_with_logs_by_politicians(uuid[]) IS
  '依人物 id 清單撈未移除的政見（同 policies_with_logs 的列內容，json 陣列）。選舉頁承諾／PK 檢視用；呼叫端每次最多帶 300 個 id，失敗時前端退回整份載入。';
