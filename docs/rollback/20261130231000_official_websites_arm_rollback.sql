-- 回滾 20261130231000_official_websites_arm.sql（當選者官網蒐集＋存證）。三件互不依賴，通常做第 1 件就夠。

-- 1. 只關派工：臂輸出歸零，開著的題下一輪收回
--    UPDATE official_website_arm_config SET enabled = false WHERE id = 1;
-- 2. 只關存證：拿掉 Edge secret（或設 0），下一輪 source-archive 就不再查官網表
--    npx -y supabase@2 secrets unset OFFICIAL_SITE_ARCHIVE_PER_ROUND
-- 3. 完全移除（先做 1、2，等 drain 把開著的列收完；程式要先還原成不認得 official_website 的版本）：
SET lock_timeout = '10s';
SELECT dispatch_gap_set_mode('official_website', 'off', '回滾');
DROP TRIGGER IF EXISTS trg_dispatch_gap_ow_config ON official_website_arm_config;
DROP TRIGGER IF EXISTS trg_dispatch_gap_ow_sites ON official_websites;
DROP FUNCTION IF EXISTS dispatch_gap_on_change_ow();
DELETE FROM dispatch_gap_arm_keys WHERE arm = 'official_website';
DELETE FROM dispatch_gaps WHERE arm = 'official_website';
DELETE FROM dispatch_gap_arms WHERE arm = 'official_website';
DELETE FROM console_arm_stage_map WHERE arm = 'official_website';
DELETE FROM activity_rules WHERE activity = 'official_website';
-- activity_arm_names() 重貼 20261130215000_progress_year_arm.sql 的定義（拿掉 official_website）
DROP FUNCTION IF EXISTS dispatch_gap_recompute_official_website(TEXT[]);
DROP FUNCTION IF EXISTS dispatch_gap_full_official_website();
DROP FUNCTION IF EXISTS official_website_archive_claim(INTEGER);
-- 官網表有資料時要不要留自己決定；沒資料就丟：
-- DROP TABLE IF EXISTS official_websites;
-- DROP TABLE IF EXISTS official_website_arm_config;
-- 交件型別：已有 official_website 交件時 CHECK 不能拿掉那個值（現有列會不合），留著無害；
-- 一筆都沒有時，重貼 20261120160000_lineage_stance_event_types.sql 的 CHECK 與 system_one_vote_budget_candidates。
