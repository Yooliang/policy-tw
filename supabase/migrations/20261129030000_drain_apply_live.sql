-- ============================================================
-- 事件化收尾 ①：drain 直接套用 live 臂到 task_dispatches（2026-11-29）
-- 設計：docs/dispatch-arms-event-driven-plan.md「第 3 期（2026-11-28 改版）」3-D（原 3-D，歷史）與 3-F 的前置
--
-- 為什麼：
--   live 臂的缺口開關本來就是 drain 處理的事件，但 task_dispatches 要等 seed（每 10 分鐘）才反映。
--   3-D 改版（20261128040000）把總表後半段抽成 contribution_auto_tasks_arms_tail(p_arms, p_keys)，
--   窗口、名單族改寫、測試名過濾、流量閘都包在裡面，所以 drain 現在可以「對這批臂與鍵取 tail 輸出，再套用」，
--   不必另寫一份按鍵版的後半段。
--
-- 做了什麼：
--   1. 新函式 dispatch_gap_apply_live(p_arms, p_keys) RETURNS TABLE (closed, updated, inserted)：
--      · 取 advisory lock dispatch_gap_writer（與 drain、reconcile 同一把；drain 已持有時同連線重入會成功，不會自我死鎖；
--        單獨呼叫拿不到就什麼都不做）。
--      · 呼叫一次 contribution_auto_tasks_arms_tail(臂, 鍵)，gap.arms_all 開著，拿到「含窗口關著的列」的完整輸出；
--        p_keys 為 NULL 或含 '*'＝整臂。名單族（raw:roster_check、roster_cec_gap、roster_villages 與兩支輔助臂）互相牽動，
--        只要批次裡有其中一支，tail 的臂集合就補齊三個輸出臂、候選列的臂集合補齊五個名字。
--      · 收回（與 seed 同語意）：只看 tail 輸出，不看 dispatch_gaps。候選列＝dispatch_gaps 裡這批臂與鍵的 gap_key
--        （含近 1 天內剛關閉的）而且現在還在 task_dispatches 的列；候選列在 tail 輸出裡有、但窗口關著（opened_by 空）→ 記 window，
--        完全不在 tail 輸出 → 記 filled。
--      · 更新既有列（與 seed 同語意）：六個內容欄＋refreshed_at 真的變了才寫；priority_seconds 真的變了才寫。
--        opened_by、boost_seconds、排隊位置只在新增時寫（seed 也是）。
--      · 優先秒數：重現 seed 的三段相加——流量（唯讀版：只讀 page_traffic_hot 與 page_traffic_boosts 現況，不動狀態機）、
--        需求疊加（demand_enabled 才加）、靜態（task_year_priority_seconds＋task_band_seconds 直接算，不碰 task_priority_cache）。
--      · 新增（與 seed 同語意）：換號沿用排隊位置（_rekey_prev 的批次版，只配對這次要收回的候選列）、2 秒間隔位置、opened_by 的附加欄。
--        測試名人物過濾、流量開窗、traffic: 改名都在 tail 裡，這裡不重做。
--      · 所有 UPDATE／DELETE 一律「子查詢 ORDER BY task_id FOR UPDATE OF d2 SKIP LOCKED」（同 #1075、#1094、#1095），被鎖的列這一輪跳過、
--        下一輪 seed 或 drain 補；INSERT 用 ON CONFLICT DO NOTHING。
--   2. dispatch_gap_drain 以 20261127120000 版為底，在每臂 sync 成功後記下 mode＝live 的臂與鍵（'*' 走整臂），
--      迴圈結束後呼叫一次套用函式；套用失敗只丟 WARNING 與計時紀錄，不影響事件處理（dispatch_gaps 已經是對的，seed 當 oracle 兜底）。
--      shadow／off 的臂不套用，行為照舊。套用計時寫 seed_arm_timings：arm＝gap_apply:<臂>（row_count＝該臂事件數，
--      同一批共用一次呼叫，耗時相同）與 gap_apply:_all（row_count＝收回＋更新＋新增列數）；GUC dispatch_gap.run_id 同 gap_drain。
--   3. seed 本體一字不改：seed 仍每輪全量覆蓋 task_dispatches，當 oracle 兜底。
--
-- 單獨做不減尖峰：seed 仍整輪組裝全部缺口（stage:arms_all）；每批 drain 還多一次 tail 呼叫（命中 live 臂事件時）。
--   這支是 3-F（seed 瘦身成時間型掃描、拿掉 arms_all）的前置，3-F 才會讓整十分鐘尖峰消失。
--
-- 與全量版做不到完全一致的地方（登記在設計書「做不到完全一致的地方與策略」）：
--   · 套用時刻是 drain 批次（5 分鐘），時間戳欄（refreshed_at、opened_at、last_dispatched_at）是批次時間；排隊位置值由觸發器照排序鍵重算。
--   · 一批 drain 只呼叫一次 tail：臂集合＝本批 live 臂聯集、鍵集合＝鍵聯集（有 '*' 就整臂）。聯集是超集，多出來的列照 tail 輸出套用，結果仍正確。
--   · 跨臂依賴（例：raw:progress_stale 讀 deadline_due 的輸出）若另一臂沒進這批，要等 seed 補。
--   · 流量提層：熱頁的 page_traffic_boosts 狀態列只由 seed 的 traffic_boost_apply 建立（狀態機本體不動）。新缺口所在的熱頁還沒有狀態列時，
--     新列的 opened_by 不帶 traffic_boost／traffic_users 標記（seed 對既有列也不改 opened_by，所以標記不會補上；這個欄位只是出生紀錄），
--     priority_seconds 不含流量秒數，由 seed 下一輪修正。熱頁已有狀態列的情況（名下已有別的缺口）與 seed 逐列相同（守門 B10）。
--   · 換號沿用了插隊秒數（boost_seconds＞0）的新列：seed 第二輪起把它的屆基準改用「最新一屆」（插隊旗標看既有列的 boost_seconds），
--     priority_seconds 會再跳一次。這是 seed 單獨跑也有的行為，套用函式與 seed 第一輪的算法相同（新缺口沒有既有列，旗標看手動臂）。
--   · 窗口翻面、冷卻到期、熱頁每小時覆寫都不是鍵事件，仍靠 seed（3-F 才改成時間型掃描）。
--
-- 每日呼叫量變化：0（drain 既有 288 次／天不變，多的是每批內命中 live 臂事件時一次套用呼叫；沒有新排程、觸發器或對外呼叫）
--
-- 回滾：把 dispatch_gap_drain 換回 20261127120000_gap_drain_batch.sql 的定義即可（dispatch_gap_apply_live 留著無害，沒人呼叫）；
--   要一併拿掉就 DROP FUNCTION dispatch_gap_apply_live(TEXT[], TEXT[])。
--
-- 以 20261127120000 的 dispatch_gap_drain 為底；加的部分都在標記區塊內，拿掉後與前一版逐字相同（守門 drain-apply-live.test.ts）
-- ============================================================

CREATE OR REPLACE FUNCTION dispatch_gap_apply_live(p_arms TEXT[], p_keys TEXT[])
RETURNS TABLE (closed INTEGER, updated INTEGER, inserted INTEGER)
LANGUAGE plpgsql
SET work_mem = '16MB'
SET hash_mem_multiplier = '1'
AS $$
DECLARE
  v_whole     BOOLEAN := (p_keys IS NULL OR '*' = ANY (p_keys));
  v_fam       BOOLEAN := COALESCE(p_arms && ARRAY['raw:roster_check', 'roster_cec_gap', 'roster_villages', 'roster_unit_findings', 'roster_gap_units']::TEXT[], false);
  v_tail_arms TEXT[];  -- 給 tail 的臂集合（輸出臂名或來源臂名）
  v_gap_arms  TEXT[];  -- 候選列在 dispatch_gaps 裡的臂名（含兩支輔助臂）
  v_prev_all  TEXT;
  v_base      TIMESTAMPTZ;
  v_n         INTEGER;
  v_closed    INTEGER := 0;
  v_upd       INTEGER := 0;
  v_ins       INTEGER := 0;
BEGIN
  IF NOT pg_try_advisory_xact_lock(hashtext('dispatch_gap_writer')) THEN
    closed := 0; updated := 0; inserted := 0;
    RETURN NEXT;
    RETURN;
  END IF;

  v_tail_arms := CASE WHEN p_arms IS NULL THEN NULL
                      WHEN v_fam THEN p_arms || ARRAY['raw:roster_check', 'roster_cec_gap', 'roster_villages']::TEXT[]
                      ELSE p_arms END;
  v_gap_arms  := CASE WHEN p_arms IS NULL THEN NULL
                      WHEN v_fam THEN p_arms || ARRAY['raw:roster_check', 'roster_cec_gap', 'roster_villages', 'roster_unit_findings', 'roster_gap_units']::TEXT[]
                      ELSE p_arms END;

  DROP TABLE IF EXISTS _ap_all;
  DROP TABLE IF EXISTS _ap_gaps;
  DROP TABLE IF EXISTS _ap_cand;
  DROP TABLE IF EXISTS _ap_rekey;

  -- tail 的完整輸出（含窗口關著的列，opened_by 是 NULL；那些列用來分辨收回原因是 window 還是 filled），與 seed 的 _gaps_all 同形
  v_prev_all := current_setting('gap.arms_all', true);
  PERFORM set_config('gap.arms_all', 'on', true);
  CREATE TEMP TABLE _ap_all ON COMMIT DROP AS
    SELECT row_number() OVER ()::INTEGER AS rn, a.*
      FROM contribution_auto_tasks_arms_tail(v_tail_arms, CASE WHEN v_whole THEN NULL ELSE p_keys END) a;
  PERFORM set_config('gap.arms_all', COALESCE(v_prev_all, ''), true);
  CREATE UNIQUE INDEX ON _ap_all (rn);
  CREATE INDEX ON _ap_all (task_id);

  CREATE TEMP TABLE _ap_gaps ON COMMIT DROP AS
    SELECT DISTINCT ON (g.task_id) g.task_id, g.rn AS src_rn, g.arm, g.target, g.opened_by, g.task_type
      FROM _ap_all g WHERE g.opened_by IS NOT NULL ORDER BY g.task_id, g.rn;
  CREATE UNIQUE INDEX ON _ap_gaps (task_id);
  ALTER TABLE _ap_gaps ADD COLUMN priority_seconds INTEGER, ADD COLUMN priority_rule_id BIGINT;

  -- >>> 優先秒數（重現 seed 的三段相加，結果要與 seed 逐列相同）
  -- 流量（唯讀版 traffic_boost_apply 的第 g 段：沒暫停的達標頁名下的缺口標 traffic_boost、traffic_users；不動 page_traffic_boosts 狀態機）
  IF COALESCE((SELECT s.enabled FROM traffic_boost_settings s WHERE s.id = 1), false)
     AND (EXISTS (SELECT 1 FROM page_traffic_hot) OR EXISTS (SELECT 1 FROM page_traffic_boosts)) THEN
    UPDATE _ap_gaps g SET opened_by = COALESCE(g.opened_by, '{}'::JSONB) || jsonb_build_object('traffic_boost', true, 'traffic_users', u.users)
      FROM (WITH hot AS MATERIALIZED (SELECT h.kind, h.target_id, h.users FROM page_traffic_hot h),
                 keys AS (
                   SELECT h.kind, h.target_id, h.target_id AS key FROM hot h
                   UNION
                   SELECT h.kind, h.target_id, pl.id::TEXT FROM hot h JOIN policies pl ON pl.politician_id = h.target_id::UUID WHERE h.kind = 'politician'
                   UNION
                   SELECT h.kind, h.target_id, 'pe:' || pe.id FROM hot h JOIN politician_elections pe ON pe.politician_id = h.target_id::UUID WHERE h.kind = 'politician'),
                 pages AS (
                   SELECT DISTINCT gk.task_id, k.kind, k.target_id
                     FROM (SELECT g2.task_id, m[1] AS key
                             FROM _ap_gaps g2, regexp_matches(g2.target::TEXT, '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}', 'g') AS m
                           UNION
                           SELECT g2.task_id, 'pe:' || e
                             FROM _ap_gaps g2,
                                  jsonb_array_elements_text(CASE WHEN jsonb_typeof(g2.target->'politician_election_ids') = 'array' THEN g2.target->'politician_election_ids' ELSE '[]'::JSONB END) AS e
                           UNION
                           SELECT g2.task_id, 'pe:' || (g2.target->>'politician_election_id')
                             FROM _ap_gaps g2
                            WHERE g2.target->>'politician_election_id' IS NOT NULL) gk
                     JOIN keys k ON k.key = gk.key)
            SELECT p.task_id, max(h.users) AS users
              FROM pages p
              JOIN page_traffic_boosts b ON b.kind = p.kind AND b.target_id = p.target_id AND b.paused_until IS NULL
              JOIN hot h ON h.kind = p.kind AND h.target_id = p.target_id
             GROUP BY p.task_id) u
     WHERE g.task_id = u.task_id;
  END IF;
  UPDATE _ap_gaps g SET priority_seconds = CASE WHEN s.enabled AND g.opened_by->>'traffic_boost' = 'true'
                                                THEN COALESCE(NULLIF(g.opened_by->>'traffic_users', '')::BIGINT, 0) * s.per_user_seconds ELSE 0 END
    FROM traffic_boost_settings s WHERE s.id = 1;
  -- 需求疊加：只有既有列有工作卡（新缺口第一輪沒有，seed 也是）
  IF COALESCE((SELECT q.demand_enabled FROM queue_settings q WHERE q.id = 1), false) THEN
    UPDATE _ap_gaps g SET priority_seconds = COALESCE(g.priority_seconds, 0) + c.demand_seconds::INTEGER
      FROM task_dispatches t
      JOIN work_cards c ON c.work_key = t.work_key AND c.demand_seconds > 0
     WHERE t.task_id = g.task_id;
  END IF;
  -- 靜態部分（屆基準＋層級＋種類）：直接算，不碰 task_priority_cache（快取表由 seed 維護，這裡讀寫它會與 seed 的輪替與清理互相干擾）
  UPDATE _ap_gaps g SET priority_seconds = COALESCE(g.priority_seconds, 0)
         + task_year_priority_seconds(g.target, COALESCE((SELECT d.boost_seconds > 0 FROM task_dispatches d WHERE d.task_id = g.task_id),
                                                         g.arm LIKE 'manual\_%' AND COALESCE(manual_front_seconds(g.task_id), 0) > 0))
         + task_band_seconds(g.task_type, g.target);
  -- <<< 優先秒數

  -- 候選收回列：dispatch_gaps 裡這批臂與鍵的 gap_key（開著的，或近 1 天內關閉的），現在還在 task_dispatches，而且不在 tail 的開窗輸出裡
  CREATE TEMP TABLE _ap_cand ON COMMIT DROP AS
    SELECT DISTINCT d.task_id FROM task_dispatches d
     WHERE d.task_id NOT LIKE 'verify:%'
       AND d.task_id IN (SELECT g.gap_key FROM dispatch_gaps g
                          WHERE (v_gap_arms IS NULL OR g.arm = ANY (v_gap_arms))
                            AND (v_whole OR g.scope_key = ANY (p_keys))
                            AND (g.closed_at IS NULL OR g.recomputed_at >= now() - INTERVAL '1 day'))
       AND NOT EXISTS (SELECT 1 FROM _ap_gaps x WHERE x.task_id = d.task_id);
  CREATE UNIQUE INDEX ON _ap_cand (task_id);

  -- 換號沿用排隊位置（seed 的 _rekey_prev 的批次版）：收回之前先記下「穩定鍵」相同、這一批就要被取代的候選列的排隊位置
  CREATE TEMP TABLE _ap_rekey ON COMMIT DROP AS
  WITH fresh AS MATERIALIZED (
    SELECT DISTINCT task_rekey_stable_key(g.task_id) AS skey
      FROM _ap_gaps g
     WHERE task_rekey_stable_key(g.task_id) IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM task_dispatches y WHERE y.task_id = g.task_id)
  )
  SELECT DISTINCT ON (d.skey) d.skey, d.task_id AS prev_task_id, d.last_dispatched_at, d.dispatch_count, d.boost_seconds,
         COALESCE((d.opened_by->>'chain_opened_at')::TIMESTAMPTZ, d.opened_at) AS chain_opened_at
    FROM (SELECT x.*, task_rekey_stable_key(x.task_id) AS skey FROM task_dispatches x
           WHERE x.task_id LIKE 'auto:%' AND x.task_id IN (SELECT c.task_id FROM _ap_cand c)) d
    JOIN fresh f ON f.skey = d.skey
   WHERE COALESCE((SELECT q.rekey_keep_position FROM queue_settings q WHERE q.id = 1), true)
   ORDER BY d.skey, d.queue_at, d.task_id;

  -- 收回：窗口關了（臂還算得出來、規則窗口關了）→ window；臂已經算不出來（補上了）→ filled（filled 句不收還在 tail 輸出裡的列，同 20261129010000 的守衛）
  PERFORM set_config('gap.close_reason', 'window', true);
  PERFORM set_config('gap.close_detail', '{"via":"drain_apply"}', true);
  DELETE FROM task_dispatches d
   WHERE d.task_id IN (SELECT c.task_id FROM _ap_cand c)
     AND EXISTS (SELECT 1 FROM _ap_all a WHERE a.task_id = d.task_id)
     AND d.task_id IN (
       SELECT d2.task_id FROM task_dispatches d2
        WHERE d2.task_id IN (SELECT c2.task_id FROM _ap_cand c2)
          AND EXISTS (SELECT 1 FROM _ap_all a2 WHERE a2.task_id = d2.task_id)
        ORDER BY d2.task_id FOR UPDATE OF d2 SKIP LOCKED);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_closed := v_closed + v_n;
  PERFORM set_config('gap.close_reason', '', true);
  PERFORM set_config('gap.close_detail', '', true);
  DELETE FROM task_dispatches d
   WHERE d.task_id IN (SELECT c.task_id FROM _ap_cand c)
     AND NOT EXISTS (SELECT 1 FROM _ap_all a WHERE a.task_id = d.task_id)
     AND d.task_id IN (
       SELECT d2.task_id FROM task_dispatches d2
        WHERE d2.task_id IN (SELECT c2.task_id FROM _ap_cand c2)
          AND NOT EXISTS (SELECT 1 FROM _ap_all a2 WHERE a2.task_id = d2.task_id)
        ORDER BY d2.task_id FOR UPDATE OF d2 SKIP LOCKED);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_closed := v_closed + v_n;

  -- 既有的只更新內容（六個內容欄任一欄真的變了才寫；refreshed_at＝內容最後一次被改寫的時間）
  UPDATE task_dispatches d SET task_type = a.task_type, target = g.target, what_we_need = a.what_we_need,
         hint_sources = a.hint_sources, reward = a.reward, region = a.region, refreshed_at = now()
    FROM _ap_gaps g JOIN _ap_all a ON a.rn = g.src_rn
   WHERE g.task_id = d.task_id
     AND (d.task_type, d.target, d.what_we_need, d.hint_sources, d.reward, d.region) IS DISTINCT FROM (a.task_type, g.target, a.what_we_need, a.hint_sources, a.reward, a.region)
     AND d.task_id IN (
       SELECT d2.task_id FROM task_dispatches d2
         JOIN _ap_gaps g2 ON g2.task_id = d2.task_id
         JOIN _ap_all a2 ON a2.rn = g2.src_rn
        WHERE (d2.task_type, d2.target, d2.what_we_need, d2.hint_sources, d2.reward, d2.region) IS DISTINCT FROM (a2.task_type, g2.target, a2.what_we_need, a2.hint_sources, a2.reward, a2.region)
        ORDER BY d2.task_id FOR UPDATE OF d2 SKIP LOCKED);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_upd := v_upd + v_n;
  -- 優先秒數（既有列跟著換秒數，queue_at 由觸發器照排序鍵重算）
  UPDATE task_dispatches d SET priority_seconds = COALESCE(g.priority_seconds, 0)
    FROM _ap_gaps g WHERE g.task_id = d.task_id AND d.priority_seconds IS DISTINCT FROM COALESCE(g.priority_seconds, 0)
     AND d.task_id IN (
       SELECT d2.task_id FROM task_dispatches d2 JOIN _ap_gaps g2 ON g2.task_id = d2.task_id
        WHERE d2.priority_seconds IS DISTINCT FROM COALESCE(g2.priority_seconds, 0)
        ORDER BY d2.task_id FOR UPDATE OF d2 SKIP LOCKED);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_upd := v_upd + v_n;

  -- 新缺口排進任務行列（欄位集合與 seed 的 INSERT 相同）
  v_base := queue_slot('task');
  INSERT INTO task_dispatches (task_id, last_dispatched_at, queue_at, dispatch_count, task_type, target, what_we_need, hint_sources, reward, region, refreshed_at, opened_at, opened_by, priority_seconds, boost_seconds)
  SELECT g.task_id, COALESCE(r.last_dispatched_at, now()), v_base + (row_number() OVER (ORDER BY g.task_id) - 1) * INTERVAL '2 seconds', COALESCE(r.dispatch_count, 0),
         a.task_type, g.target, a.what_we_need, a.hint_sources, a.reward, a.region, now(), now(),
         g.opened_by || jsonb_strip_nulls(jsonb_build_object('priority_rule_id', g.priority_rule_id, 'priority_seconds', g.priority_seconds))
           || CASE WHEN r.skey IS NULL THEN '{}'::JSONB ELSE jsonb_build_object('rekey_of', r.prev_task_id, 'chain_opened_at', r.chain_opened_at) END,
         COALESCE(g.priority_seconds, 0), CASE WHEN g.arm LIKE 'manual\_%' THEN COALESCE(manual_front_seconds(g.task_id), 0) ELSE COALESCE(r.boost_seconds, 0) END
    FROM _ap_gaps g
    JOIN _ap_all a ON a.rn = g.src_rn
    LEFT JOIN _ap_rekey r ON r.skey = task_rekey_stable_key(g.task_id)
   WHERE NOT EXISTS (SELECT 1 FROM task_dispatches d WHERE d.task_id = g.task_id)
  ON CONFLICT (task_id) DO NOTHING;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_ins := v_ins + v_n;

  closed := v_closed; updated := v_upd; inserted := v_ins;
  RETURN NEXT;
END;
$$;
REVOKE ALL ON FUNCTION dispatch_gap_apply_live(TEXT[], TEXT[]) FROM PUBLIC, anon, authenticated;
COMMENT ON FUNCTION dispatch_gap_apply_live(TEXT[], TEXT[]) IS '事件化收尾 ①（20261129030000）：對這批 live 臂與鍵呼叫 contribution_auto_tasks_arms_tail，把結果以與 seed 相同的語意套用到 task_dispatches（收回、更新、新增，只限這批鍵）。drain 在同步完 dispatch_gaps 之後呼叫；seed 本體不變，仍每輪全量覆蓋當 oracle。';

-- ------------------------------------------------------------
-- drain：以 20261127120000 版為底，只多標記區塊內的幾段
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION dispatch_gap_drain(p_limit INTEGER DEFAULT 500) RETURNS INTEGER
LANGUAGE plpgsql AS $$
DECLARE
  a        RECORD;
  v_done   INTEGER := 0;
  v_max    INTEGER := COALESCE((SELECT max_attempts FROM dispatch_gap_settings WHERE id = 1), 5);
  v_run    TIMESTAMPTZ := NULLIF(current_setting('dispatch_gap.run_id', true), '')::TIMESTAMPTZ;  -- 逐臂計時用（沒設就不寫）
  v_t      TIMESTAMPTZ;
  -- >>> drain 套用 live 臂（20261129030000）
  v_ap_arms TEXT[] := ARRAY[]::TEXT[];
  v_ap_keys TEXT[] := ARRAY[]::TEXT[];
  v_ap_star BOOLEAN := false;
  v_ap_n    JSONB := '{}'::JSONB;
  v_ap_t    TIMESTAMPTZ;
  v_ap      RECORD;
  v_ap_arm  TEXT;
  -- <<< drain 套用 live 臂
BEGIN
  IF NOT pg_try_advisory_xact_lock(hashtext('dispatch_gap_writer')) THEN
    RETURN 0;
  END IF;

  FOR a IN
    SELECT e.arm, array_agg(e.scope_key ORDER BY e.id) AS keys, array_agg(e.id ORDER BY e.id) AS ids
      FROM (SELECT id, arm, scope_key
              FROM dispatch_gap_events
             WHERE processed_at IS NULL AND attempts < v_max
             ORDER BY enqueued_at, id
             LIMIT p_limit
               FOR UPDATE SKIP LOCKED) e
     GROUP BY e.arm
     ORDER BY min(e.id)
  LOOP
    v_t := clock_timestamp();
    BEGIN
      PERFORM dispatch_gap_sync(a.arm, a.keys, 'filled');
      UPDATE dispatch_gap_events SET processed_at = now(), last_error = NULL WHERE id = ANY (a.ids);
      v_done := v_done + cardinality(a.ids);
      -- >>> drain 套用 live 臂（20261129030000）：只有 mode＝live 的臂才套用；'*' 事件走整臂（鍵集合 NULL）
      IF gap_arm_mode(a.arm) = 'live' THEN
        v_ap_arms := v_ap_arms || a.arm;
        IF '*' = ANY (a.keys) THEN v_ap_star := true; ELSE v_ap_keys := v_ap_keys || a.keys; END IF;
        v_ap_n := v_ap_n || jsonb_build_object(a.arm, cardinality(a.ids));
      END IF;
      -- <<< drain 套用 live 臂
      IF v_run IS NOT NULL THEN
        PERFORM seed_arm_timing_log(v_run, 'gap_drain:' || a.arm, v_t, cardinality(a.ids));
      END IF;
    EXCEPTION WHEN OTHERS THEN
      UPDATE dispatch_gap_events SET attempts = attempts + 1, last_error = left(SQLERRM, 500) WHERE id = ANY (a.ids);
      IF v_run IS NOT NULL THEN
        PERFORM seed_arm_timing_log(v_run, 'gap_drain:' || a.arm, v_t, cardinality(a.ids), false, left(SQLERRM, 200));
      END IF;
    END;
  END LOOP;
  -- >>> drain 套用 live 臂（20261129030000）：同一批只呼叫一次套用（一次 tail）；失敗只丟 WARNING，不影響上面已處理的事件（seed 是 oracle，下一輪補）
  IF cardinality(v_ap_arms) > 0 THEN
    v_ap_t := clock_timestamp();
    BEGIN
      SELECT * INTO v_ap FROM dispatch_gap_apply_live(v_ap_arms, CASE WHEN v_ap_star THEN NULL ELSE v_ap_keys END);
      IF v_run IS NOT NULL THEN
        FOREACH v_ap_arm IN ARRAY v_ap_arms LOOP
          PERFORM seed_arm_timing_log(v_run, 'gap_apply:' || v_ap_arm, v_ap_t, (v_ap_n ->> v_ap_arm)::INTEGER);
        END LOOP;
        PERFORM seed_arm_timing_log(v_run, 'gap_apply:_all', v_ap_t, v_ap.closed + v_ap.updated + v_ap.inserted);
      END IF;
    EXCEPTION WHEN OTHERS THEN
      RAISE WARNING 'dispatch_gap_apply_live：%', SQLERRM;
      IF v_run IS NOT NULL THEN
        PERFORM seed_arm_timing_log(v_run, 'gap_apply:_all', v_ap_t, NULL, false, left(SQLERRM, 200));
      END IF;
    END;
  END IF;
  -- <<< drain 套用 live 臂
  RETURN v_done;
END;
$$;

REVOKE ALL ON FUNCTION dispatch_gap_drain(INTEGER) FROM PUBLIC, anon, authenticated;

DO $$
DECLARE r RECORD; v_bad TEXT := '';
BEGIN
  SELECT p.proconfig INTO r FROM pg_proc p WHERE p.oid = 'public.dispatch_gap_apply_live(text[],text[])'::regprocedure;
  IF NOT ('hash_mem_multiplier=1' = ANY (COALESCE(r.proconfig, ARRAY[]::TEXT[]))) THEN v_bad := v_bad || ' hash_mem_multiplier'; END IF;
  IF NOT ('work_mem=16MB' = ANY (COALESCE(r.proconfig, ARRAY[]::TEXT[]))) THEN v_bad := v_bad || ' work_mem'; END IF;
  IF v_bad <> '' THEN RAISE EXCEPTION 'dispatch_gap_apply_live 函式層級 SET 沒帶全：%', v_bad; END IF;
END $$;
