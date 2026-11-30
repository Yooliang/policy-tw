-- 整份載入「有政見的人物」（選舉頁承諾／PK 檢視等）太重：politicians_with_policies 一列要做三個相關子查詢，
-- 前端現在用 id 切 16 段並行（或循序 15 頁）各自分頁撈，每頁約 0.85 秒，合計約 14 秒資料庫工作；
-- 同一個檢視整份一次聚合只要約 1.2 秒（唯讀 EXPLAIN ANALYZE，14,785 列）。
-- 這支函式把整份人物打包成單一 json 回傳（單一資料列，不受 PostgREST 1000 列上限），前端一次請求取代 16 段。
-- 內容與權限與原檢視相同（security invoker）。沒有快照、沒有排程，不會過期。
--
-- 回滾：DROP FUNCTION IF EXISTS politicians_with_policies_all();
-- 前端在函式不存在或逾時時會自動退回原本的分頁載入，所以先回滾資料庫不會壞頁面。

CREATE OR REPLACE FUNCTION politicians_with_policies_all()
RETURNS json
LANGUAGE sql
STABLE
SECURITY INVOKER
AS $$
  SELECT COALESCE(json_agg(to_jsonb(p)), '[]'::json) FROM politicians_with_policies p;
$$;

COMMENT ON FUNCTION politicians_with_policies_all() IS
  '整份「有政見的人物」一次回傳（json 陣列）。取代前端 16 段分頁；失敗時前端退回分頁。';
