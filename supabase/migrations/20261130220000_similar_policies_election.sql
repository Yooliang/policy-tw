-- 驗票的「站上相似政見」帶上屆別（2026-11-30）
-- ============================================================
--
-- 起因：林俊雄 2022 補抄「籌建東石鄉第三納骨堂」被驗票人以「站上已有同標題（3d14181b，屬 2026 屆）」投反對。
--   規則是同人同標題不同屆不算重複，但驗票項的 current.similar_policies 只有 id、標題、相似度，
--   驗票人看不出那一條是哪一屆，只能猜。
--
-- 改什麼：find_similar_policies 回傳多一欄 election_id（policies.election_id，可為 NULL），其餘欄位、條件、排序、上限都不動。
--   Postgres 不允許 CREATE OR REPLACE 改回傳欄位，所以先 DROP 同簽章再建；整支包在交易裡，不會有「函式不存在」的空窗。
--   只有 task-context（驗票領票）呼叫這支函式，沒有其他函式或視圖依賴它。
--
-- 回滾：把本檔的函式換回 20260912000004_edit_history_autoapply.sql 第 3 段的定義：
--   BEGIN;
--   DROP FUNCTION IF EXISTS find_similar_policies(UUID, TEXT, REAL);
--   （貼上 20260912000004 裡的 CREATE OR REPLACE FUNCTION find_similar_policies 整段）
--   COMMIT;
--   task-context 讀 election_id 缺值時照樣出票（只是不帶屆別），所以先回滾 SQL、後回滾程式都不會壞。

BEGIN;
SET LOCAL lock_timeout = '10s';

DROP FUNCTION IF EXISTS find_similar_policies(UUID, TEXT, REAL);

CREATE OR REPLACE FUNCTION find_similar_policies(p_politician_id UUID, p_title TEXT, p_threshold REAL DEFAULT 0.6)
RETURNS TABLE (id UUID, title TEXT, category TEXT, status TEXT, similarity REAL, election_id INTEGER)
LANGUAGE sql STABLE AS $$
  SELECT p.id, p.title, p.category, p.status::TEXT, similarity(p.title, p_title) AS similarity, p.election_id
  FROM policies p
  WHERE p.politician_id = p_politician_id
    AND (
      similarity(p.title, p_title) >= p_threshold
      OR p.title ILIKE '%' || p_title || '%'
      OR p_title ILIKE '%' || p.title || '%'
    )
  ORDER BY similarity DESC
  LIMIT 10;
$$;

COMMIT;
