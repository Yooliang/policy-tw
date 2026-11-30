-- 回滾 20261130080000_verify_batch_size_large_file.sql（三件各自獨立，可只還原其中一段）
SET lock_timeout = '10s';

-- ============================================================
-- 件一（批量）：issue_too_broad 一張只列一小批、續拆
-- 最快的暫時還原不用改函式：
--   UPDATE activity_rules SET params = params || '{"chunk_size":200}' WHERE activity = 'issue_too_broad';
-- 完整還原：把兩支函式貼回舊定義，再 DROP 輔助函式與新參數。
--   整表版舊定義：supabase/migrations/20261127160000_itb_preaggregate.sql 的 contribution_auto_tasks_issue_too_broad()
--   按鍵版舊定義：supabase/migrations/20261126193000_dispatch_gaps_phase1a.sql 的 dispatch_gap_recompute_issue_too_broad(p_keys TEXT[])
-- 貼回之後再執行下面三句（舊定義不引用它們）：
--   DROP FUNCTION IF EXISTS issue_too_broad_in_progress();
--   DROP FUNCTION IF EXISTS issue_too_broad_chunk_size();
--   DROP FUNCTION IF EXISTS issue_too_broad_param(TEXT, INTEGER);
--   UPDATE activity_rules SET params = params - 'chunk_size' - 'continue_days' - 'continue_min' WHERE activity = 'issue_too_broad';

-- ============================================================
-- 件二（大檔公報標記）：欄位與標記資料
-- /next 程式（bulletin-large-file.ts）查詢出錯會當沒有標記，所以順序反了也不會擋派工。
-- ============================================================
DROP INDEX IF EXISTS election_bulletins_large_file_idx;
ALTER TABLE election_bulletins DROP COLUMN IF EXISTS large_file;

-- ============================================================
-- 件三（領票期限 lease_expires_at）：純程式端，沒有資料庫內容。
-- 還原＝revert PR 裡 supabase/functions/next/index.ts 的 lease_expires_at 與 lease_minutes（驗證票）幾行。
-- ============================================================
NOTIFY pgrst, 'reload schema';
