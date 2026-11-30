-- 停寫已經沒有作用的派工設定（開關落地批 0，2026-11-30 擁有者核准）
-- ============================================================
--
-- 為什麼：2026-11-21 起排序改用「層級 × 種類」帶狀秒數（20261121193000），舊排序規則（activity_rules 的 priority:* 列、
--   priority、priority_seconds）算出來也會被蓋掉；requires_traffic 從 2026-10-12 流量臂上線起就不看了。
--   主控台仍然能改，改了不會有任何效果。裁決 docs/decisions/2026-11-30-規則參數化成可控開關.md。
--
-- 做了什麼：
--   1. console_admin_rule_save（以 20261011320000 為底）：新增或修改 priority:* 規則一律拒收；priority／priority_seconds／
--      requires_traffic 要改值就拒收（舊版主控台整張表單回送、值沒變的照收，所以前後端上線順序不拘）。其餘一字不差。
--   2. 不 DROP 任何欄位（刪欄分兩次上），只在欄位註解標「已停用」。
--   派工函式、總表、seed、臂一個字不動；現有資料一列不改，派工輸出不變。
--   例外（留到批 2 接回）：task_cooldown_settings.not_found_first_days 目前不決定冷卻；接回要重寫查核階梯的三支冷卻函式
--   （seed 每輪在用），本批只加註解。
--
-- 每日呼叫量變化：0。
-- 回滾：把 console_admin_rule_save 用 20261011320000 的定義 CREATE OR REPLACE 還原（簽名相同）；欄位註解不影響行為。

CREATE OR REPLACE FUNCTION console_admin_rule_save(
  p_site TEXT, p_id BIGINT, p_rule JSONB, p_reason TEXT, p_set_by TEXT
) RETURNS shared.dispatch_plan
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  allowed CONSTANT TEXT[] := ARRAY['activity', 'window_kind', 'from_kind', 'from_offset', 'until_kind', 'until_offset', 'min_status',
                                   'election_types', 'except_election_types', 'jurisdictions', 'levels', 'reasons', 'priority',
                                   'priority_seconds', 'requires_traffic', 'after_step', 'params', 'enabled', 'note'];
  -- 已停用的欄位（20261201100000）：派工不讀。舊版主控台整張表單回送時值沒變可以過，要改值就拒收
  retired CONSTANT TEXT[] := ARRAY['priority', 'priority_seconds', 'requires_traffic'];
  k_retired TEXT;
  bad TEXT[];
  cur shared.dispatch_plan;
  v_row shared.dispatch_plan;
  v_id BIGINT;
  v_activity TEXT;
  base_name TEXT;
  known BOOLEAN;
BEGIN
  IF p_reason IS NULL OR length(btrim(p_reason)) = 0 THEN
    RAISE EXCEPTION 'reason 必填';
  END IF;
  IF p_site IS NULL OR p_site NOT IN ('tw', 'jp') THEN
    RAISE EXCEPTION 'site 只能是 tw 或 jp';
  END IF;
  IF p_rule IS NULL OR jsonb_typeof(p_rule) <> 'object' THEN
    RAISE EXCEPTION 'rule 要是一個物件（要改的欄位：值）';
  END IF;
  SELECT array_agg(k ORDER BY k) INTO bad FROM jsonb_object_keys(p_rule) AS k WHERE k <> ALL (allowed);
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION '這些欄位不能從主控台改：%（能改的：%）', array_to_string(bad, '、'), array_to_string(allowed, '、');
  END IF;

  IF p_id IS NULL THEN
    -- 新增
    FOREACH k_retired IN ARRAY retired LOOP
      IF p_rule ? k_retired AND p_rule->k_retired <> 'null'::jsonb AND p_rule->k_retired <> 'false'::jsonb THEN
        RAISE EXCEPTION '欄位 % 已停用（派工不讀這一欄），不能再寫入', k_retired;
      END IF;
    END LOOP;
    v_activity := btrim(COALESCE(p_rule->>'activity', ''));
    IF v_activity LIKE 'priority:%' THEN
      RAISE EXCEPTION '舊排序規則（priority:*）已停用：排序改由層級與任務種類決定，不能再新增';
    END IF;
    IF v_activity = '' THEN
      RAISE EXCEPTION '新增規則要給 activity';
    END IF;
    IF NOT (p_rule ? 'window_kind') THEN
      RAISE EXCEPTION '新增規則要給 window_kind（always／event／term／recurring）';
    END IF;
    IF p_site = 'tw' THEN
      known := v_activity = ANY (public.activity_arm_names())
            OR EXISTS (SELECT 1 FROM public.activity_rules r WHERE r.activity = v_activity);
    ELSE
      known := v_activity = ANY (policy_jp.activity_arm_names())
            OR EXISTS (SELECT 1 FROM policy_jp.activity_rules r WHERE r.activity = v_activity);
    END IF;
    IF NOT known THEN
      RAISE EXCEPTION '「%」不是%站認得的任務名（要新增一種任務，得先寫派工臂，走 migration）', v_activity, CASE p_site WHEN 'tw' THEN '台灣' ELSE '日本' END;
    END IF;

    INSERT INTO shared.dispatch_plan
      SELECT * FROM jsonb_populate_record(NULL::shared.dispatch_plan, p_rule || jsonb_build_object('site', p_site, 'activity', v_activity))
    RETURNING id INTO v_id;
  ELSE
    -- 修改：只動有給的欄位
    IF p_rule ? 'activity' THEN
      RAISE EXCEPTION '既有規則的 activity 不能改（要換任務就停用這條、另外新增）';
    END IF;
    SELECT * INTO cur FROM shared.dispatch_plan WHERE site = p_site AND id = p_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION '找不到%站的規則 %', CASE p_site WHEN 'tw' THEN '台灣' ELSE '日本' END, p_id;
    END IF;
    IF cur.activity LIKE 'priority:%' THEN
      RAISE EXCEPTION '舊排序規則（priority:*）已停用：改了不會有任何效果，不能再修改';
    END IF;
    SELECT * INTO v_row FROM jsonb_populate_record(cur, p_rule);
    FOREACH k_retired IN ARRAY retired LOOP
      IF to_jsonb(v_row)->k_retired IS DISTINCT FROM to_jsonb(cur)->k_retired THEN
        RAISE EXCEPTION '欄位 % 已停用（派工不讀這一欄），不能修改', k_retired;
      END IF;
    END LOOP;
    UPDATE shared.dispatch_plan
       SET window_kind = v_row.window_kind, from_kind = v_row.from_kind, from_offset = v_row.from_offset,
           until_kind = v_row.until_kind, until_offset = v_row.until_offset, min_status = v_row.min_status,
           election_types = v_row.election_types, except_election_types = v_row.except_election_types,
           jurisdictions = v_row.jurisdictions, levels = v_row.levels, reasons = v_row.reasons, priority = v_row.priority, priority_seconds = v_row.priority_seconds,
           requires_traffic = v_row.requires_traffic, after_step = v_row.after_step, params = v_row.params,
           enabled = v_row.enabled, note = v_row.note
     WHERE site = p_site AND id = p_id;
    v_id := p_id;
  END IF;

  -- 誰、為什麼（activity_audit 已經記了改前改後，這一筆補上理由）
  IF p_site = 'tw' THEN
    INSERT INTO public.edit_history (table_name, record_id, field, old_value, new_value, agent_name)
    VALUES ('activity_rules', v_id::TEXT, 'reason', NULL, to_jsonb(btrim(p_reason)), 'console:' || COALESCE(p_set_by, '未知'));
  ELSE
    INSERT INTO policy_jp.edit_history (table_name, record_id, field, old_value, new_value, agent_name)
    VALUES ('activity_rules', v_id::TEXT, 'reason', NULL, to_jsonb(btrim(p_reason)), 'console:' || COALESCE(p_set_by, '未知'));
  END IF;

  SELECT * INTO v_row FROM shared.dispatch_plan WHERE site = p_site AND id = v_id;
  RETURN v_row;
END;
$$;

-- 欄位註解（不改資料、不改型別）
COMMENT ON COLUMN shared.dispatch_plan.priority IS '已停用（2026-12-01）：舊排序規則的層號。排序改看層級×種類帶狀秒數；只剩舊 priority:* 列有值，一般規則必須留空';
COMMENT ON COLUMN shared.dispatch_plan.priority_seconds IS '已停用（2026-12-01）：舊排序規則的秒數，派工不讀（算出來也會被帶狀秒數蓋掉）';
COMMENT ON COLUMN shared.dispatch_plan.requires_traffic IS '已停用（2026-12-01）：activity_open 不看它；有人看才追改由流量臂（traffic_watch_levels）';
COMMENT ON COLUMN public.queue_settings.election_type_priority_days IS '已停用（2026-12-01）：沒有呼叫端；職位先後由 election_level_days() 決定';
COMMENT ON COLUMN public.queue_settings.no_change_verify_defer_seconds IS '已停用（2026-12-01）：沒有呼叫端';
COMMENT ON COLUMN public.queue_settings.no_change_verify_redispatch_defer_seconds IS '已停用（2026-12-01）：沒有呼叫端';
COMMENT ON COLUMN public.task_cooldown_settings.not_found_first_days IS '目前不決定冷卻（第一次查無固定 task_not_found_cooldown_days()），只用於回看天數上限；改它不會改冷卻';
COMMENT ON COLUMN public.lineage_settings.expand_term_df_cap IS '尚未使用：後期功能未實作，沒有任何函式讀';
COMMENT ON COLUMN public.lineage_settings.expand_candidates_max IS '尚未使用：後期功能未實作，沒有任何函式讀';
COMMENT ON COLUMN public.lineage_settings.expand_stop_terms IS '尚未使用：後期功能未實作，沒有任何函式讀';
COMMENT ON COLUMN public.lineage_settings.expand_recheck_days IS '尚未使用：後期功能未實作，沒有任何函式讀';
COMMENT ON COLUMN public.lineage_settings.cell_max_policies IS '尚未使用：沒有任何函式讀';
COMMENT ON COLUMN public.traffic_boost_settings.boost_seconds IS '已停用（2026-12-01）：派工不讀，流量加權看 per_user_seconds；只剩監看視圖 page_traffic_boosted_tasks 拿它過濾';
COMMENT ON TABLE public.task_priority_tiers IS '已停用（2026-12-01 標記）：舊優先層，台灣站派工不讀。';
