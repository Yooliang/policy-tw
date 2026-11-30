-- ============================================================
-- 派工缺口觸發器的「欄位::TEXT = …」比對補運算式索引（2026-11-30）
--
-- 起因（2026-11-30）：dispatch_gap_on_change_cb()（第三批 20261130215500）參選紀錄分支用
--   pl.politician_id::TEXT = v_new ->> 'politician_id'
--   比對 policies，欄位被轉型後既有索引（policies_visible_idx 等）都用不到。正式庫唯讀 EXPLAIN ANALYZE（generic plan）：
--   原寫法 43 毫秒（循序掃描，約 4,950 個緩衝頁）；同一查詢改用可走索引的寫法 0.3 毫秒、2 頁。
--   這段是每筆參選紀錄的當選／屆別／人物／地區／職位變動跑一次；cec-results-auto-10min 台北 17:47 那輪（2,000 筆）跑 72 秒、
--   17:57（1,202 筆）42 秒，而且還有選舉別的結果沒進來。
--   同一支函式的學經歷出處分支 c.id::TEXT IN (…) 也一樣（politician_careers 循序掃描，實測 12 毫秒）；
--   第五批（#1134，尚未合併）另加 r.id::TEXT IN (…)（regions）。
--
-- 做法：只建三個運算式索引，函式與觸發器一字不改——第四、五批（20261201010000／040000）整支重定義同一個函式，
--   不改函式就不會互相蓋掉，合併先後對結果沒有影響，索引不改變任何查詢結果。
--   policies 那一個加 WHERE removed_at IS NULL（查詢本身有這個條件）。
--
-- 鎖：CREATE INDEX 對該表持 SHARE 鎖到本交易結束（擋寫入、不擋讀取）；三張表都小（policies 約 6.4 萬列、64 MB），
--   推估數秒內。先鎖 policies（寫政見的觸發器會接著寫 regions，同順序），lock_timeout 10 秒，逾時由 CI 重試。
--
-- 每日呼叫量變化：0（沒有排程、觸發器或對外呼叫）
--
-- 回滾：docs/rollback/20261130215800_gap_trigger_text_indexes_rollback.sql
-- ============================================================

SET LOCAL lock_timeout = '10s';

CREATE INDEX IF NOT EXISTS idx_policies_politician_id_text ON policies ((politician_id::TEXT)) WHERE removed_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_politician_careers_id_text ON politician_careers ((id::TEXT));
CREATE INDEX IF NOT EXISTS idx_regions_id_text ON regions ((id::TEXT));

-- 運算式索引要 ANALYZE 之後規劃器才有那個運算式的統計
ANALYZE policies;
ANALYZE politician_careers;
ANALYZE regions;
