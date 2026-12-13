-- 掛上「進度 → 脈絡事件」觸發器（2026-12-01）
--
-- 20261130200000（#1121）只在「查做了沒」判定表 policy_progress_checks 存在時才掛觸發器；
-- 建那張表的 20261130215000（#1114）時間戳在它後面，套用完 #1121 的當下表還不存在，所以觸發器沒掛上。
-- 本檔補跑一次 lineage_auto_events_attach()，跑完檢查觸發器真的在、而且是啟用狀態，否則整支失敗。
--
-- 開關 lineage_settings.lineage_auto_events_enabled 不動（預設 false）：關著時觸發器函式第一行就離開，不產事件。
-- 可重跑（函式本身先 DROP TRIGGER IF EXISTS 再建）。
-- 每日呼叫量變化：0。沒有排程、沒有對外呼叫；判定表每寫一列多一次開關查詢（判定表目前由關著的派工臂寫入）。
--
-- 回滾：
--   DROP TRIGGER IF EXISTS trg_policy_progress_checks_lineage_event ON policy_progress_checks;

SET lock_timeout = '10s';

DO $$
DECLARE
  v_result TEXT;
BEGIN
  v_result := lineage_auto_events_attach();
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger t
     WHERE t.tgrelid = to_regclass('public.policy_progress_checks')
       AND t.tgname = 'trg_policy_progress_checks_lineage_event'
       AND NOT t.tgisinternal
       AND t.tgenabled <> 'D'
  ) THEN
    RAISE EXCEPTION '進度 → 脈絡事件的觸發器沒掛上（lineage_auto_events_attach 回 %）', v_result;
  END IF;
END;
$$;
