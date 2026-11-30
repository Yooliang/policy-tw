-- 追蹤頁（/tracking）預設「全台」載入太慢：人物那批把所有有政見的人（約 14,600 人、19.7 MB）都載進來，
-- 但這頁只列選後政見／施政那些政見的提出者（約 1,090 人、1.85 MB）。
-- 新增依 id 清單撈人物的函式：前端先載政見，再用政見上的 politician_id 一次（每次最多 500 個，低於 PostgREST 1000 列上限）撈需要的人。
-- 讀的仍是 politicians_with_policies（security_invoker），權限與列內容與原本完全相同，只是少撈。
-- 實測（正式庫唯讀 EXPLAIN ANALYZE）：1,089 人一次查 108 毫秒；原本切 16 段每段約 850 毫秒。
--
-- 回滾：DROP FUNCTION IF EXISTS politicians_with_policies_by_ids(uuid[]);
-- 前端在函式不存在時會自動退回整批載入，所以先回滾資料庫也不會壞頁面。

CREATE OR REPLACE FUNCTION politicians_with_policies_by_ids(p_ids uuid[])
RETURNS SETOF politicians_with_policies
LANGUAGE sql
STABLE
SECURITY INVOKER
AS $$
  SELECT * FROM politicians_with_policies WHERE id = ANY(p_ids);
$$;

COMMENT ON FUNCTION politicians_with_policies_by_ids(uuid[]) IS
  '追蹤頁用：依 id 清單撈「有政見的人物」。呼叫端每次最多帶 500 個 id（PostgREST 一次最多回 1000 列）。';
