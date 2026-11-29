-- 查核階梯 not_found 的冷卻天數由 5／10／20 改成 30／60／120（2026-11-29，維護者小良 17:5x 拍板，不升協議版號）
--   動機：近 30 天 not_found 查核 2.2 萬筆，其中 profile_gap（候選人缺出生年／現職／照片）12,695 筆、policy_missing 6,396 筆，
--         都是 2026 村里長候選人為主；選後幾乎沒有新資料可找，每 5 天重查一次是浪費代理工時
--         （2026-11-29 當天 24 隻代理 74% 的交件回「沒變化」）。
--   影響範圍：全域 not_found 的階梯（設定表只分 outcome 不分臂，所有臂一起變）；confirmed 的 5／10 不動；
--         不套階梯的例外型別（進度追蹤、名單清查等）不受影響；已在冷卻中的任務，冷卻結束時間由 refresh_dispatch_blocked 下一輪依新天數重算
--         （第 n 次查核的冷卻天數由設定表現算，所以既有的 not_found 查核也會被拉長）。
--   做法：只改設定表一筆列，不動任何函式與視圖。TS 端 CHECK_LADDER_DAYS.not_found 同步改（confirmed-direct.test.ts 盯著）。
--   回滾：UPDATE task_check_ladder_settings SET days = ARRAY[5, 10, 20] WHERE outcome = 'not_found'；並把 TS 的 CHECK_LADDER_DAYS.not_found 改回 [5, 10, 20]。
SET LOCAL lock_timeout = '15s';

UPDATE task_check_ladder_settings SET days = ARRAY[30, 60, 120] WHERE outcome = 'not_found';
