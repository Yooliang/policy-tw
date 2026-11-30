-- 回滾 20261130215000_progress_year_arm.sql（查做了沒派工臂）。先關再拆，兩張新表看要不要留。
-- 1. 只關：臂輸出歸零，開著的題下一輪 seed 收回
--    UPDATE progress_year_arm_config SET enabled = false WHERE id = 1;
-- 2. 退出派工：SELECT dispatch_gap_set_mode('progress_year', 'off', '回滾');
-- 3. 完全移除（先做 1、2，等 drain 把開著的列收完）：
DROP TRIGGER IF EXISTS trg_dispatch_gap_py_config ON progress_year_arm_config;
DROP TRIGGER IF EXISTS trg_dispatch_gap_py_checks ON policy_progress_checks;
DROP TRIGGER IF EXISTS trg_dispatch_gap_py_doc_pages ON official_document_pages;
DROP TRIGGER IF EXISTS trg_dispatch_gap_py_doc_readable ON official_documents;
DROP FUNCTION IF EXISTS dispatch_gap_on_change_py();
DELETE FROM dispatch_gap_arm_keys WHERE arm = 'progress_year';
DELETE FROM dispatch_gaps WHERE arm = 'progress_year';
DELETE FROM dispatch_gap_arms WHERE arm = 'progress_year';
DELETE FROM console_arm_stage_map WHERE arm = 'progress_year';
DELETE FROM activity_rules WHERE activity = 'progress_year';
-- activity_arm_names() 重貼 20261120170000 的定義（拿掉 progress_year）
DROP FUNCTION IF EXISTS dispatch_gap_recompute_progress_year(TEXT[]);
DROP FUNCTION IF EXISTS dispatch_gap_full_progress_year();
DROP FUNCTION IF EXISTS progress_year_coverage();
DROP FUNCTION IF EXISTS progress_year_candidate_pages(UUID, INTEGER);
DROP FUNCTION IF EXISTS progress_year_title_key(TEXT, TEXT);
DROP FUNCTION IF EXISTS progress_year_docs(TEXT, INTEGER);
-- 判定表有資料時要不要留自己決定；沒資料就丟：
-- DROP FUNCTION IF EXISTS progress_year_record_check(UUID, INTEGER, TEXT, BIGINT, INTEGER, TEXT, UUID);
-- DROP TABLE IF EXISTS policy_progress_checks;  -- 之後 DROP FUNCTION policy_progress_checks_guard(), progress_year_quote_ok(BIGINT, INTEGER, TEXT)
-- DROP TABLE IF EXISTS progress_year_arm_config;
