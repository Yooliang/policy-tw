-- 2022 當選者補抄：排序提到所有派工臂之前（2026-11-30）
--
-- 為什麼：#1100 開放 6 小時，池 340 件、被領 21 件、交件 2 件。2022 補抄任務現值約 2860 天，
--         仍低於進度過期（約 3292 天）、名單核對（約 3289 天）等臂，也低於部分其他臂，領件的人先被別的任務吃掉。
--         計畫要求「排序提到最前；補完後撤掉排序加分」。
-- 現值：election_task_config 2022 那列 priority_days＝500（換算約 2860 天）。
-- 改成：1020（換算約 3380 天，比目前所有臂的最高值 3292 天多約 88 天，留一點餘量，不誇張）。
-- 既有排隊列：task_dispatches.priority_seconds 每 10 分鐘 seed 會重算，但輸入沒變會讀 task_priority_cache；
--             這支 migration 把快取 epoch ＋1 讓它失效，下一輪 seed 就會把既有 2022 補抄列整批重算，不需要另外 UPDATE 排隊列。
-- 補完後撤掉：UPDATE election_task_config SET priority_days = 0 WHERE election_id = 2022（同樣要 epoch ＋1）。
--
-- 回滾：
--   UPDATE election_task_config SET priority_days = 500, updated_at = now() WHERE election_id = 2022;
--   UPDATE task_priority_cache_state SET epoch = epoch + 1;

SET LOCAL lock_timeout = '10s';

UPDATE election_task_config
   SET priority_days = 1020,
       updated_at = now(),
       note = COALESCE(note || '；', '') || '2026-11-30 補抄排序加分 500→1020 天（排到所有派工臂最前；補完後歸 0）'
 WHERE election_id = 2022;

UPDATE task_priority_cache_state SET epoch = epoch + 1;
