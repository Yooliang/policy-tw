-- 主控台「設定」：現有有效的設定值改走白名單寫入（開關落地批 1，2026-11-30 擁有者核准）
-- ============================================================
--
-- 為什麼：清查發現很多以前做過的決定只要改設定表一行就能重現，但主控台沒有入口，只能寫 migration。
--   裁決 docs/decisions/2026-11-30-規則參數化成可控開關.md。
--
-- 做了什麼：
--   1. console_setting_spec()：白名單本身（哪張表、哪些鍵、哪些欄、型別、上下限）。沒列的表與欄一律寫不進去。
--   2. console_admin_settings()：讀白名單與現值（只給 service_role，console-admin 驗過擁有者才呼叫）。
--   3. console_admin_setting_save(group, key, values, reason, set_by)：理由必填、型別與上下限、只改既有列、
--      改前改後逐欄進 edit_history（agent_name＝console:<信箱>，另記一筆 reason）。只給 service_role。
--      授權做法同 console_admin_quota_settings_save。
--   4. election_task_config.priority_days 變動時讓優先秒數快取失效（task_priority_cache_state.epoch + 1），
--      不然最久 24 小時才生效。
--
-- 只新增函式與一組觸發器；任何設定值都沒有改，派工函式、總表、seed、臂一字不動，派工輸出不變。
-- 日本站（policy_jp）不在範圍。
--
-- 每日呼叫量變化：0（沒有新排程；讀寫只在擁有者開主控台設定頁時發生；觸發器只在 priority_days 變動或屆別設定增刪時各跑一次單列 UPDATE）
--
-- 回滾：DROP TRIGGER trg_task_priority_cache_task_config、trg_task_priority_cache_task_config_rows ON election_task_config；
--   DROP FUNCTION task_priority_cache_on_task_config(), console_admin_setting_save(TEXT, JSONB, JSONB, TEXT, TEXT),
--   console_admin_settings(), console_setting_check(JSONB, JSONB), console_setting_spec()。

CREATE OR REPLACE FUNCTION console_setting_spec() RETURNS jsonb
LANGUAGE sql IMMUTABLE AS $spec$
  SELECT $json$
[
 {
  "group": "dispatch_backpressure",
  "table": "dispatch_backpressure_settings",
  "label": "待驗上限",
  "keys": [],
  "fields": [
   {
    "name": "enabled",
    "type": "bool",
    "label": "開啟"
   },
   {
    "name": "max_pending_per_agent",
    "type": "int",
    "label": "每個代理待驗件數上限",
    "min": 1,
    "max": 1000
   },
   {
    "name": "exempt_agents",
    "type": "text_list",
    "label": "不受限的代理代號",
    "max_items": 50
   },
   {
    "name": "retry_after_seconds",
    "type": "int",
    "label": "被擋時幾秒後再試",
    "min": 30,
    "max": 86400
   }
  ],
  "fixed": {
   "id": 1
  }
 },
 {
  "group": "dispatch_dead_end",
  "table": "dispatch_dead_end_settings",
  "label": "死路任務停放",
  "keys": [],
  "fields": [
   {
    "name": "enabled",
    "type": "bool",
    "label": "開啟"
   },
   {
    "name": "threshold",
    "type": "int",
    "label": "派出幾次沒有任何回報就停放",
    "min": 1,
    "max": 1000
   },
   {
    "name": "park_days",
    "type": "int",
    "label": "停放天數",
    "min": 1,
    "max": 365
   },
   {
    "name": "exempt_task_types",
    "type": "text_list",
    "label": "不停放的任務型別",
    "max_items": 50
   }
  ],
  "fixed": {
   "id": 1
  }
 },
 {
  "group": "check_ladder",
  "table": "task_check_ladder_settings",
  "label": "查核冷卻階梯",
  "keys": [
   "outcome"
  ],
  "fields": [
   {
    "name": "days",
    "type": "int_list",
    "label": "第 1、2、3…次的冷卻天數（超過次數就結案）",
    "min": 1,
    "max": 3650,
    "min_items": 1,
    "max_items": 10
   }
  ]
 },
 {
  "group": "progress_cooldown",
  "table": "task_cooldown_settings",
  "label": "進度類查無冷卻",
  "keys": [],
  "fields": [
   {
    "name": "enabled",
    "type": "bool",
    "label": "開啟（第二次起拉長）"
   },
   {
    "name": "not_found_repeat_days",
    "type": "int",
    "label": "第二次起查無的冷卻天數",
    "min": 1,
    "max": 365
   },
   {
    "name": "task_types",
    "type": "text_list",
    "label": "適用的任務型別",
    "options": [
     "progress_stale",
     "deadline_due"
    ],
    "min_items": 1
   }
  ],
  "fixed": {
   "id": 1
  }
 },
 {
  "group": "queue",
  "table": "queue_settings",
  "label": "派工佇列",
  "keys": [],
  "fields": [
   {
    "name": "boost_seconds",
    "type": "int",
    "label": "插隊力道（秒）",
    "min": 1,
    "max": 315360000
   },
   {
    "name": "manual_front_seconds",
    "type": "int",
    "label": "手動任務插隊（秒）",
    "min": 0,
    "max": 315360000
   },
   {
    "name": "visitor_front_seconds",
    "type": "int",
    "label": "網站請求插隊・選後（秒）",
    "min": 0,
    "max": 315360000
   },
   {
    "name": "visitor_front_pre_election_seconds",
    "type": "int",
    "label": "網站請求插隊・選前（秒）",
    "min": 0,
    "max": 315360000
   },
   {
    "name": "verify_priority_seconds",
    "type": "int",
    "label": "驗證票提前（秒）",
    "min": 0,
    "max": 31536000
   },
   {
    "name": "dispatch_horizon_seconds",
    "type": "int",
    "label": "排程時間超過現在幾秒內才派",
    "min": 0,
    "max": 604800
   },
   {
    "name": "verify_inherit_negative",
    "type": "bool",
    "label": "非驗證任務派出後保留負的優先值"
   },
   {
    "name": "verify_redispatch_seconds",
    "type": "int",
    "label": "沒人投的驗證票每次領走往後（秒）",
    "min": 0,
    "max": 31536000
   },
   {
    "name": "verify_no_change_redispatch_seconds",
    "type": "int",
    "label": "沒有變動的驗證票每次領走往後（秒）",
    "min": 0,
    "max": 31536000
   },
   {
    "name": "verify_voted_redispatch_seconds",
    "type": "int",
    "label": "已有票的驗證票每次領走往後（秒）",
    "min": 0,
    "max": 31536000
   },
   {
    "name": "redispatch_cooldown_seconds",
    "type": "int",
    "label": "同一代理重派冷卻（秒，0＝關）",
    "min": 0,
    "max": 86400
   },
   {
    "name": "breaker_enabled",
    "type": "bool",
    "label": "代理斷路器"
   },
   {
    "name": "breaker_window_seconds",
    "type": "int",
    "label": "斷路器觀察時間（秒）",
    "min": 60,
    "max": 86400
   },
   {
    "name": "breaker_min_leases",
    "type": "int",
    "label": "斷路器：領幾件零回報就停",
    "min": 1,
    "max": 1000
   },
   {
    "name": "breaker_pause_seconds",
    "type": "int",
    "label": "斷路器停多久（秒）",
    "min": 60,
    "max": 86400
   },
   {
    "name": "overvoted_flag_multiplier",
    "type": "number",
    "label": "投太多輪：標示倍數",
    "min": 0.5,
    "max": 20
   },
   {
    "name": "overvoted_stop_multiplier",
    "type": "number",
    "label": "投太多輪：停派倍數",
    "min": 0.5,
    "max": 50
   },
   {
    "name": "rekey_keep_position",
    "type": "bool",
    "label": "任務換號沿用排隊位置"
   },
   {
    "name": "stall_window_days",
    "type": "int",
    "label": "停擺檢查：看幾天",
    "min": 1,
    "max": 90
   },
   {
    "name": "stall_min_closed",
    "type": "int",
    "label": "停擺檢查：至少幾件被換掉",
    "min": 1,
    "max": 100000
   },
   {
    "name": "stall_max_contributions",
    "type": "int",
    "label": "停擺檢查：交件不超過幾件",
    "min": 0,
    "max": 100000
   },
   {
    "name": "identity_pick_timeout_days",
    "type": "int",
    "label": "身分指認等幾天",
    "min": 1,
    "max": 365
   },
   {
    "name": "demand_enabled",
    "type": "bool",
    "label": "需求加權"
   },
   {
    "name": "demand_unit_seconds",
    "type": "int",
    "label": "需求加權：每單位（秒）",
    "min": 0,
    "max": 7776000
   },
   {
    "name": "demand_cap_seconds",
    "type": "int",
    "label": "需求加權：上限（秒）",
    "min": 0,
    "max": 7776000
   },
   {
    "name": "demand_signal_days",
    "type": "int",
    "label": "需求加權：訊號看幾天",
    "min": 1,
    "max": 365
   },
   {
    "name": "demand_halving_max",
    "type": "int",
    "label": "需求加權：查無幾次後歸零",
    "min": 1,
    "max": 100
   },
   {
    "name": "demand_view_unit",
    "type": "int",
    "label": "需求加權：幾次瀏覽算一單位",
    "min": 1,
    "max": 100000
   },
   {
    "name": "bundle_enabled",
    "type": "bool",
    "label": "一人一包"
   },
   {
    "name": "bundle_max_items",
    "type": "int",
    "label": "一包最多幾條",
    "min": 2,
    "max": 100
   },
   {
    "name": "bundle_min_items",
    "type": "int",
    "label": "一包最少幾條",
    "min": 2,
    "max": 30
   }
  ],
  "fixed": {
   "id": 1
  }
 },
 {
  "group": "election_task",
  "table": "election_task_config",
  "label": "各屆補政見",
  "keys": [
   "election_id"
  ],
  "fields": [
   {
    "name": "enabled",
    "type": "bool",
    "label": "開啟"
   },
   {
    "name": "positions",
    "type": "text_list",
    "label": "職位",
    "options": [
     "總統副總統",
     "立法委員",
     "縣市長",
     "縣市議員",
     "鄉鎮市長",
     "直轄市山地原住民區長",
     "鄉鎮市民代表",
     "直轄市山地原住民區民代表",
     "村里長"
    ]
   },
   {
    "name": "elected_only",
    "type": "bool",
    "label": "只收當選者"
   },
   {
    "name": "priority_days",
    "type": "int",
    "label": "優先加天數",
    "min": 0,
    "max": 3650
   },
   {
    "name": "bulletin_roc_year",
    "type": "int",
    "label": "公報民國年",
    "min": 50,
    "max": 200
   },
   {
    "name": "bulletin_hint",
    "type": "text",
    "label": "公報提示",
    "nullable": true,
    "max_length": 2000
   },
   {
    "name": "scope_note",
    "type": "text",
    "label": "範圍說明",
    "nullable": true,
    "max_length": 1000
   },
   {
    "name": "alias_election_ids",
    "type": "int_list",
    "label": "視同同一屆的場次編號",
    "min": 1,
    "max": 1000000,
    "max_items": 10
   }
  ]
 },
 {
  "group": "traffic_watch",
  "table": "traffic_watch_levels",
  "label": "有人看才追的職位",
  "keys": [
   "election_type"
  ],
  "fields": [
   {
    "name": "enabled",
    "type": "bool",
    "label": "開啟"
   }
  ]
 },
 {
  "group": "lineage",
  "table": "lineage_settings",
  "label": "政策脈絡",
  "keys": [],
  "fields": [
   {
    "name": "enabled",
    "type": "bool",
    "label": "總開關"
   },
   {
    "name": "dispatch_start_on",
    "type": "date",
    "label": "起跑日"
   },
   {
    "name": "open_cap_per_arm",
    "type": "int",
    "label": "每支任務同時開著的上限（空白＝不限）",
    "min": 1,
    "max": 1000,
    "nullable": true
   },
   {
    "name": "status_stale_days_active",
    "type": "int",
    "label": "進行中脈絡幾天後重查現況",
    "min": 1,
    "max": 3650
   },
   {
    "name": "status_stale_days_idle",
    "type": "int",
    "label": "停滯脈絡幾天後重查現況",
    "min": 1,
    "max": 3650
   },
   {
    "name": "gap_not_found_days",
    "type": "int",
    "label": "查無後幾天再派",
    "min": 1,
    "max": 3650
   },
   {
    "name": "event_recheck_days",
    "type": "int",
    "label": "事件幾天後重查",
    "min": 1,
    "max": 3650
   },
   {
    "name": "lineage_auto_events_enabled",
    "type": "bool",
    "label": "進度結果自動補事件"
   },
   {
    "name": "handover_display_enabled",
    "type": "bool",
    "label": "首長接任顯示（網站另有建置開關）"
   },
   {
    "name": "handover_next_election_id",
    "type": "int",
    "label": "接任顯示：下一屆場次編號",
    "min": 1,
    "max": 1000000
   }
  ],
  "fixed": {
   "id": 1
  }
 },
 {
  "group": "news",
  "table": "news_settings",
  "label": "新聞篩選",
  "keys": [],
  "fields": [
   {
    "name": "enabled",
    "type": "bool",
    "label": "開啟"
   },
   {
    "name": "screen_every_hours",
    "type": "int",
    "label": "幾小時篩一次",
    "min": 1,
    "max": 24
   },
   {
    "name": "daily_task_cap",
    "type": "int",
    "label": "每天最多開幾件",
    "min": 0,
    "max": 500
   }
  ],
  "fixed": {
   "id": 1
  }
 },
 {
  "group": "progress_year",
  "table": "progress_year_arm_config",
  "label": "年度政見進度",
  "keys": [],
  "fields": [
   {
    "name": "enabled",
    "type": "bool",
    "label": "開啟"
   },
   {
    "name": "daily_cap",
    "type": "int",
    "label": "每天最多新開幾題",
    "min": 0,
    "max": 200
   },
   {
    "name": "election_id",
    "type": "int",
    "label": "哪一屆（場次編號）",
    "min": 1,
    "max": 1000000
   },
   {
    "name": "progress_years",
    "type": "int_list",
    "label": "查哪幾年",
    "min": 2000,
    "max": 2100,
    "min_items": 1,
    "max_items": 20
   },
   {
    "name": "allowed_election_types",
    "type": "text_list",
    "label": "職位",
    "options": [
     "總統副總統",
     "立法委員",
     "縣市長",
     "縣市議員",
     "鄉鎮市長",
     "直轄市山地原住民區長",
     "鄉鎮市民代表",
     "直轄市山地原住民區民代表",
     "村里長"
    ]
   },
   {
    "name": "organs",
    "type": "text_list",
    "label": "文件來源",
    "options": [
     "政府",
     "議會"
    ],
    "min_items": 1
   },
   {
    "name": "min_score",
    "type": "number",
    "label": "候選頁最低相似度",
    "min": 0.05,
    "max": 1.5
   },
   {
    "name": "max_pages",
    "type": "int",
    "label": "候選頁數",
    "min": 1,
    "max": 5
   },
   {
    "name": "excerpt_chars",
    "type": "int",
    "label": "摘錄字數",
    "min": 100,
    "max": 1000
   }
  ],
  "fixed": {
   "id": 1
  }
 },
 {
  "group": "strong_lane",
  "table": "strong_lane_settings",
  "label": "強模型待辦",
  "keys": [],
  "fields": [
   {
    "name": "enabled",
    "type": "bool",
    "label": "開啟"
   },
   {
    "name": "stale_dispute_days",
    "type": "int",
    "label": "爭議超過幾天開強模型任務",
    "min": 0,
    "max": 365
   },
   {
    "name": "auto_enqueue_enabled",
    "type": "bool",
    "label": "自動排入"
   },
   {
    "name": "auto_enqueue_limit",
    "type": "int",
    "label": "每輪最多排入",
    "min": 1,
    "max": 200
   }
  ],
  "fixed": {
   "id": 1
  }
 },
 {
  "group": "roster_scope",
  "table": "roster_check_scope",
  "label": "名冊清查範圍",
  "keys": [
   "election_id",
   "election_type"
  ],
  "fields": [
   {
    "name": "enabled",
    "type": "bool",
    "label": "開啟"
   },
   {
    "name": "recheck_days",
    "type": "int",
    "label": "幾天後重查",
    "min": 1,
    "max": 365
   },
   {
    "name": "regions",
    "type": "text_list",
    "label": "只查哪些縣市（空白＝全部）",
    "nullable": true,
    "min_items": 1,
    "max_items": 30
   }
  ]
 }
]
$json$::jsonb
$spec$;
COMMENT ON FUNCTION console_setting_spec IS '主控台可改的設定白名單（表、鍵、欄、型別、上下限）。新增一個可調設定＝改這支並在 settings-writable-readers.test.ts 登記讀者。2026-12-01';

-- 一個值對不對得上白名單欄位的型別與上下限；不對就 RAISE
CREATE OR REPLACE FUNCTION console_setting_check(p_field JSONB, p_value JSONB) RETURNS VOID
LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE
  v_name  TEXT := p_field->>'name';
  v_label TEXT := p_field->>'label';
  v_type  TEXT := p_field->>'type';
  v_kind  TEXT := jsonb_typeof(p_value);
  v_item  JSONB;
  v_num   NUMERIC;
  v_text  TEXT;
BEGIN
  IF p_value IS NULL OR v_kind = 'null' THEN
    IF COALESCE((p_field->>'nullable')::BOOLEAN, false) THEN RETURN; END IF;
    RAISE EXCEPTION '%（%）不能留空', v_label, v_name;
  END IF;

  IF v_type = 'bool' THEN
    IF v_kind <> 'boolean' THEN RAISE EXCEPTION '%（%）要是開或關', v_label, v_name; END IF;
  ELSIF v_type IN ('int', 'number') THEN
    IF v_kind <> 'number' THEN RAISE EXCEPTION '%（%）要是數字', v_label, v_name; END IF;
    v_num := (p_value #>> '{}')::NUMERIC;
    IF v_type = 'int' AND v_num <> trunc(v_num) THEN RAISE EXCEPTION '%（%）要是整數', v_label, v_name; END IF;
    IF v_num < (p_field->>'min')::NUMERIC OR v_num > (p_field->>'max')::NUMERIC THEN
      RAISE EXCEPTION '%（%）要在 %～% 之間', v_label, v_name, p_field->>'min', p_field->>'max';
    END IF;
  ELSIF v_type = 'date' THEN
    v_text := p_value #>> '{}';
    IF v_kind <> 'string' OR v_text !~ '^\d{4}-\d{2}-\d{2}$' THEN RAISE EXCEPTION '%（%）要是 YYYY-MM-DD 日期', v_label, v_name; END IF;
    PERFORM v_text::DATE;
  ELSIF v_type = 'text' THEN
    IF v_kind <> 'string' THEN RAISE EXCEPTION '%（%）要是文字', v_label, v_name; END IF;
    IF length(p_value #>> '{}') > (p_field->>'max_length')::INT THEN
      RAISE EXCEPTION '%（%）最多 % 字', v_label, v_name, p_field->>'max_length';
    END IF;
  ELSIF v_type IN ('text_list', 'int_list') THEN
    IF v_kind <> 'array' THEN RAISE EXCEPTION '%（%）要是清單', v_label, v_name; END IF;
    IF jsonb_array_length(p_value) < COALESCE((p_field->>'min_items')::INT, 0) THEN
      RAISE EXCEPTION '%（%）至少要 % 項', v_label, v_name, p_field->>'min_items';
    END IF;
    IF jsonb_array_length(p_value) > COALESCE((p_field->>'max_items')::INT, 100) THEN
      RAISE EXCEPTION '%（%）最多 % 項', v_label, v_name, COALESCE(p_field->>'max_items', '100');
    END IF;
    FOR v_item IN SELECT x FROM jsonb_array_elements(p_value) AS x LOOP
      IF v_type = 'int_list' THEN
        IF jsonb_typeof(v_item) <> 'number' THEN RAISE EXCEPTION '%（%）每一項要是整數', v_label, v_name; END IF;
        v_num := (v_item #>> '{}')::NUMERIC;
        IF v_num <> trunc(v_num) OR v_num < (p_field->>'min')::NUMERIC OR v_num > (p_field->>'max')::NUMERIC THEN
          RAISE EXCEPTION '%（%）每一項要是 %～% 的整數', v_label, v_name, p_field->>'min', p_field->>'max';
        END IF;
      ELSE
        v_text := v_item #>> '{}';
        IF jsonb_typeof(v_item) <> 'string' OR length(btrim(v_text)) = 0 OR length(v_text) > 100 THEN
          RAISE EXCEPTION '%（%）每一項要是 1～100 字的文字', v_label, v_name;
        END IF;
        IF p_field ? 'options' AND NOT (p_field->'options') ? v_text THEN
          RAISE EXCEPTION '%（%）不收「%」', v_label, v_name, v_text;
        END IF;
      END IF;
    END LOOP;
  ELSE
    RAISE EXCEPTION '白名單型別不認得：%', v_type;
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION console_admin_settings() RETURNS jsonb
LANGUAGE plpgsql STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  g      JSONB;
  v_cols TEXT[];
  v_rows JSONB;
  v_out  JSONB := '[]'::jsonb;
BEGIN
  FOR g IN SELECT x FROM jsonb_array_elements(console_setting_spec()) AS x LOOP
    SELECT array_agg(c) INTO v_cols FROM (
      SELECT jsonb_array_elements_text(g->'keys') AS c
      UNION ALL SELECT x->>'name' FROM jsonb_array_elements(g->'fields') AS x) s;
    EXECUTE format(
      'SELECT COALESCE(jsonb_agg(r.v ORDER BY r.v::TEXT), ''[]''::jsonb)
         FROM (SELECT (SELECT jsonb_object_agg(e.key, e.value) FROM jsonb_each(to_jsonb(t)) e WHERE e.key = ANY ($1)) AS v
                 FROM public.%I t) r', g->>'table')
      INTO v_rows USING v_cols;
    v_out := v_out || jsonb_build_array(g || jsonb_build_object('rows', v_rows));
  END LOOP;
  RETURN jsonb_build_object('groups', v_out);
END;
$$;
COMMENT ON FUNCTION console_admin_settings IS '主控台設定頁讀白名單與現值：{groups:[{group,table,label,keys,fields,rows}]}。只給 service_role。2026-12-01';

CREATE OR REPLACE FUNCTION console_admin_setting_save(
  p_group TEXT, p_key JSONB, p_values JSONB, p_reason TEXT, p_set_by TEXT DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  g         JSONB;
  v_table   TEXT;
  v_keys    TEXT[];
  v_given   TEXT[];
  v_where   JSONB;
  v_field   JSONB;
  v_col     TEXT;
  v_sets    TEXT[] := '{}';
  v_before  JSONB;
  v_after   JSONB;
  v_record  TEXT;
  v_changed TEXT[] := '{}';
  v_who     TEXT := 'console:' || COALESCE(NULLIF(btrim(p_set_by), ''), '未知');
BEGIN
  IF p_reason IS NULL OR length(btrim(p_reason, E' \t\r\n')) = 0 THEN
    RAISE EXCEPTION 'reason 必填';
  END IF;
  SELECT x INTO g FROM jsonb_array_elements(console_setting_spec()) AS x WHERE x->>'group' = p_group;
  IF g IS NULL THEN
    RAISE EXCEPTION '不認得的設定「%」', p_group;
  END IF;
  v_table := g->>'table';
  IF p_values IS NULL OR jsonb_typeof(p_values) <> 'object' OR p_values = '{}'::jsonb THEN
    RAISE EXCEPTION 'values 要是一個物件（要改的欄位：值）';
  END IF;

  -- 鍵：白名單列幾個就要給幾個；單列表固定 id=1，不收鍵
  SELECT COALESCE(array_agg(k ORDER BY k), '{}') INTO v_keys FROM jsonb_array_elements_text(g->'keys') AS k;
  IF p_key IS NOT NULL AND jsonb_typeof(p_key) NOT IN ('object', 'null') THEN
    RAISE EXCEPTION 'key 要是物件';
  END IF;
  SELECT COALESCE(array_agg(k ORDER BY k), '{}') INTO v_given
    FROM jsonb_object_keys(CASE WHEN jsonb_typeof(p_key) = 'object' THEN p_key ELSE '{}'::jsonb END) AS k;
  IF v_given <> v_keys OR EXISTS (SELECT 1 FROM unnest(v_keys) k WHERE jsonb_typeof(p_key->k) NOT IN ('string', 'number')) THEN
    RAISE EXCEPTION 'key 要剛好是：%', COALESCE(NULLIF(array_to_string(v_keys, '、'), ''), '（不用給）');
  END IF;
  v_where := CASE WHEN cardinality(v_keys) = 0 THEN g->'fixed' ELSE p_key END;

  FOR v_col IN SELECT k FROM jsonb_object_keys(p_values) AS k ORDER BY k LOOP
    SELECT x INTO v_field FROM jsonb_array_elements(g->'fields') AS x WHERE x->>'name' = v_col;
    IF v_field IS NULL THEN
      RAISE EXCEPTION '這個欄位不能從主控台改：%', v_col;
    END IF;
    PERFORM console_setting_check(v_field, p_values->v_col);
    v_sets := v_sets || format('%1$I = (jsonb_populate_record(t, $2)).%1$I', v_col);
  END LOOP;

  EXECUTE format('SELECT to_jsonb(t) FROM public.%I t WHERE to_jsonb(t) @> $1 FOR UPDATE', v_table)
    INTO v_before USING v_where;
  IF v_before IS NULL THEN
    RAISE EXCEPTION '找不到要改的那一列（%）', v_where;
  END IF;

  EXECUTE format('UPDATE public.%I t SET %s WHERE to_jsonb(t) @> $1 RETURNING to_jsonb(t)', v_table, array_to_string(v_sets, ', '))
    INTO v_after USING v_where, p_values;

  IF p_group = 'queue' AND (v_after->>'bundle_min_items')::INT > (v_after->>'bundle_max_items')::INT THEN
    RAISE EXCEPTION '一包最少幾條不能大於最多幾條';
  END IF;

  SELECT string_agg(v_where->>k, ':' ORDER BY k) INTO v_record FROM jsonb_object_keys(v_where) AS k;
  FOR v_col IN SELECT k FROM jsonb_object_keys(p_values) AS k ORDER BY k LOOP
    IF (v_before->v_col) IS DISTINCT FROM (v_after->v_col) THEN
      v_changed := v_changed || v_col;
      INSERT INTO edit_history (table_name, record_id, field, old_value, new_value, agent_name)
      VALUES (v_table, v_record, v_col, v_before->v_col, v_after->v_col, v_who);
    END IF;
  END LOOP;
  IF cardinality(v_changed) = 0 THEN
    RAISE EXCEPTION '沒有任何值改變';
  END IF;
  INSERT INTO edit_history (table_name, record_id, field, old_value, new_value, agent_name)
  VALUES (v_table, v_record, 'reason', NULL, to_jsonb(btrim(p_reason, E' \t\r\n')), v_who);

  RETURN jsonb_build_object('group', p_group, 'key', v_where, 'changed', to_jsonb(v_changed), 'row',
    (SELECT jsonb_object_agg(e.key, e.value) FROM jsonb_each(v_after) e
      WHERE e.key = ANY (v_keys) OR EXISTS (SELECT 1 FROM jsonb_array_elements(g->'fields') x WHERE x->>'name' = e.key)));
END;
$$;
COMMENT ON FUNCTION console_admin_setting_save(TEXT, JSONB, JSONB, TEXT, TEXT) IS
  '主控台改設定（白名單 console_setting_spec）：理由必填、型別與上下限、只改既有列、改前改後進 edit_history。只給 service_role（console-admin 驗過擁有者才呼叫）。2026-12-01';

REVOKE ALL ON FUNCTION console_setting_spec() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION console_setting_check(JSONB, JSONB) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION console_admin_settings() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION console_admin_setting_save(TEXT, JSONB, JSONB, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION console_setting_spec() TO service_role;
GRANT EXECUTE ON FUNCTION console_setting_check(JSONB, JSONB) TO service_role;
GRANT EXECUTE ON FUNCTION console_admin_settings() TO service_role;
GRANT EXECUTE ON FUNCTION console_admin_setting_save(TEXT, JSONB, JSONB, TEXT, TEXT) TO service_role;

-- ------------------------------------------------------------
-- 各屆補政見的優先加天數變動 → 優先秒數快取失效（20261128020000 的全域版本 +1，下一輪 seed 重算）
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION task_priority_cache_on_task_config() RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  BEGIN
    UPDATE task_priority_cache_state SET epoch = epoch + 1 WHERE id = 1;
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'task_priority_cache_on_task_config：%', SQLERRM;  -- 失效失敗不能擋設定寫入；漏掉的靠 24 小時輪替自癒
  END;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION task_priority_cache_on_task_config() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_task_priority_cache_task_config ON election_task_config;
CREATE TRIGGER trg_task_priority_cache_task_config
  AFTER UPDATE OF priority_days ON election_task_config
  FOR EACH ROW WHEN (OLD.priority_days IS DISTINCT FROM NEW.priority_days)
  EXECUTE FUNCTION task_priority_cache_on_task_config();
DROP TRIGGER IF EXISTS trg_task_priority_cache_task_config_rows ON election_task_config;
CREATE TRIGGER trg_task_priority_cache_task_config_rows
  AFTER INSERT OR DELETE ON election_task_config
  FOR EACH ROW EXECUTE FUNCTION task_priority_cache_on_task_config();
