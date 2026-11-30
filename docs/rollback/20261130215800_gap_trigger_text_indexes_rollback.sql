-- 回滾 20261130215800_gap_trigger_text_indexes.sql：只拿掉三個索引（函式沒改，拿掉後查詢回到循序掃描）
DROP INDEX IF EXISTS idx_policies_politician_id_text;
DROP INDEX IF EXISTS idx_politician_careers_id_text;
DROP INDEX IF EXISTS idx_regions_id_text;
