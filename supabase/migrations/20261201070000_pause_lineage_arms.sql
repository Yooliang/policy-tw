-- 脈絡重新規畫期間停掉三支脈絡派工臂（2026-12-01，維護者裁示）
-- ============================================================
--
-- 停：lineage_candidates（找同一件事，任務型別 lineage_candidate）、lineage_links（上下級，lineage_link_candidate）、
--     lineage_roles（角色，lineage_roles_missing）。
-- 照舊：脈絡現況／立場／事件（lineage_status、lineage_stances、lineage_events）、交接（handover_missing）。之後會再開。
--
-- 做法：用站上既有的覆寫開關 activity_overrides，每支一列 force='closed'（不限選舉與職位、沒有到期日）。
--   closed 優先於一切規則與 open 覆寫（activity_open()）；活動健康檢查也建議「要停就用覆寫 closed 留下理由」。
--   activity_rules、臂函式、dispatch_gap_arms 的模式、任何資料列都不動。
--
-- 生效：下一輪 seed（最晚約 10 分鐘；lineage_candidates 是 live 臂，drain 套用缺口事件時走同一個判斷）把這三種
--   任務的派工列收回，gap_events 記 closed／window；/next、/tasks 之後都看不到。事件化重算與每小時比對只維護
--   常駐缺口表 dispatch_gaps，總表仍過 activity_open()，不會把它們開回來。
-- 不影響：已交、在等驗票的交件照常派驗證票、照常落庫（verify: 列不在收回範圍）；已領走任務的代理仍可交件。
--
-- 每日呼叫量變化：0（沒有排程、觸發器、對外呼叫）。
--
-- 回滾（一步，下一輪 seed 重新開出缺口；排隊位置從重開那一刻算，查無冷卻照舊）：
--   DELETE FROM activity_overrides WHERE created_by = 'lineage-pause-2026-12-01';

INSERT INTO activity_overrides (activity, "force", reason, created_by)
SELECT a.activity, 'closed', '脈絡重新規畫期間暫停派工（維護者 2026-12-01 裁示），之後會再開', 'lineage-pause-2026-12-01'
  FROM unnest(ARRAY['lineage_candidates', 'lineage_links', 'lineage_roles']) AS a(activity)
 WHERE NOT EXISTS (
   SELECT 1 FROM activity_overrides o WHERE o.activity = a.activity AND o.created_by = 'lineage-pause-2026-12-01');

-- 自我檢查：三支都關著
DO $$
DECLARE
  v_open TEXT;
BEGIN
  SELECT string_agg(DISTINCT a.activity, ', ') INTO v_open
    FROM unnest(ARRAY['lineage_candidates', 'lineage_links', 'lineage_roles']) AS a(activity)
   CROSS JOIN LATERAL activity_open(a.activity) o;
  IF v_open IS NOT NULL THEN RAISE EXCEPTION '脈絡派工臂暫停沒有生效：%', v_open; END IF;
END $$;
