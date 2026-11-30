-- ============================================================
-- 派工缺口事件的積壓消化（2026-12-01）
--
-- 起因（2026-11-30 正式庫唯讀實測）：
--   cec-results-auto-10min 開票後一輪寫最多 2,000 筆 politician_elections.candidacy_status，逐列觸發器把每筆展開成
--   人物臂 4 支＋名下每條政見 3 支（mismatch、deadline_due、policy_elements）＋補號次單位，台北 17:47 同一秒入列 26,860 筆事件、
--   17:57 再 15,234 筆。唯一的消化端是 seed 開頭的 dispatch_gap_drain()（每 10 分鐘 500 筆），18:02 積 45,785 筆、
--   arm＋scope_key 全部相異（沒有重複可合併），照 500 筆一輪要約 15 小時。
--   每小時 :42 的比對會直接補正 live 臂的 dispatch_gaps，但不會把事件標成已處理，所以積壓不會自己消。
--
-- 為什麼瓶頸只是批次上限：按鍵重算很便宜（唯讀 EXPLAIN ANALYZE：mismatch 10,000 鍵 2.2 秒、deadline_due 5,000 鍵 0.23 秒、
--   policy_elements 0.6 秒、roster_unit_findings 334 鍵 2.7 秒、其他臂 0.03～0.7 秒）。
--
-- 做了什麼（seed、dispatch_gap_drain、觸發器、enqueue 一字不改）：
--   1. 單列設定表 dispatch_gap_backlog_settings：enabled（預設開）、min_pending（500＝seed 一輪的量，沒超過就不做事）、batch_size（3000）。
--   2. 函式 dispatch_gap_backlog_drain()：積壓超過門檻才拿鎖（與 drain、對帳同一把 dispatch_gap_writer），取最舊一批、
--      依臂呼叫 dispatch_gap_sync（與 drain 同一支重算），標 processed_at。
--      · 不套用到 task_dispatches：seed 每 10 分鐘全量套用（live 臂的總表讀 dispatch_gaps），所以這裡省下每批 2～5 秒的 tail。
--      · 某臂失敗只回滾那一臂、事件留著、不加 attempts（大批次的失敗不該讓事件被永久跳過；seed 的 drain 照舊記 attempts）。
--      · 計時寫 seed_arm_timings：gap_backlog:<臂>、gap_backlog:_all（保留期由 seed 清，7 天）。
--   3. pg_cron dispatch-gap-backlog-drain：分鐘 2,4,12,14,24,34,44,54。避開 seed（:x0/:x1）、中選會匯入（:x7，最長 72 秒）、
--      :32 每日對帳、:35 探針、:42 每小時比對（它拿不到鎖就只記錄不修正）；整表重算類排程所在的分鐘不超過 5 支（cron-shift-off-seed C9）。
--
-- 每日呼叫量變化：+192／天（pg_cron 每小時 8 次，都在資料庫內；積壓沒超過門檻時只做一次有上限的索引計數就返回）；對外呼叫 0。
--
-- 派工重算（seed）每輪增加秒數：0（seed 與它呼叫的 drain 沒改）。
-- 預估清完（推估）：8 × 3000＋seed 6 × 500 ＝ 每小時約 27,000 筆；45,000 筆約 1.7 小時。
--   每輪本函式約 4～8 秒（推估；實測其中最舊 3,000 筆的按鍵重算合計 3.4 秒，另加寫常駐表），
--   這段時間內寫同一鍵的交易會等它 commit（與 seed 的 drain 同樣行為）；要縮短就調小 batch_size。
--
-- 回滾：docs/rollback/20261201050000_gap_backlog_drain_rollback.sql。只想先停：
--   UPDATE dispatch_gap_backlog_settings SET enabled = false WHERE id = 1;
-- ============================================================

CREATE TABLE IF NOT EXISTS dispatch_gap_backlog_settings (
  id          INTEGER     PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  enabled     BOOLEAN     NOT NULL DEFAULT true,
  min_pending INTEGER     NOT NULL DEFAULT 500  CHECK (min_pending >= 0),
  batch_size  INTEGER     NOT NULL DEFAULT 3000 CHECK (batch_size BETWEEN 1 AND 10000),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
INSERT INTO dispatch_gap_backlog_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING;
ALTER TABLE dispatch_gap_backlog_settings ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE dispatch_gap_backlog_settings FROM PUBLIC, anon, authenticated;
COMMENT ON TABLE dispatch_gap_backlog_settings IS '派工缺口事件積壓消化的設定（單列，20261201050000）：enabled 開關、未處理事件超過 min_pending 才做事、每輪最多 batch_size 筆。';

CREATE OR REPLACE FUNCTION dispatch_gap_backlog_drain() RETURNS INTEGER
LANGUAGE plpgsql
SET work_mem = '16MB'
SET hash_mem_multiplier = '1'
AS $$
DECLARE
  s      dispatch_gap_backlog_settings;
  a      RECORD;
  v_done INTEGER := 0;
  v_max  INTEGER := COALESCE((SELECT max_attempts FROM dispatch_gap_settings WHERE id = 1), 5);
  v_run  TIMESTAMPTZ := clock_timestamp();
  v_t    TIMESTAMPTZ;
BEGIN
  SELECT * INTO s FROM dispatch_gap_backlog_settings WHERE id = 1;
  IF NOT FOUND OR NOT s.enabled THEN
    RETURN 0;
  END IF;
  -- 只數到門檻＋1 筆就停（走未處理事件的部分索引）
  IF (SELECT count(*) FROM (SELECT 1 FROM dispatch_gap_events
                             WHERE processed_at IS NULL AND attempts < v_max
                             LIMIT s.min_pending + 1) x) <= s.min_pending THEN
    RETURN 0;
  END IF;
  IF NOT pg_try_advisory_xact_lock(hashtext('dispatch_gap_writer')) THEN
    RETURN 0;
  END IF;

  FOR a IN
    SELECT e.arm, array_agg(e.scope_key ORDER BY e.id) AS keys, array_agg(e.id ORDER BY e.id) AS ids
      FROM (SELECT id, arm, scope_key
              FROM dispatch_gap_events
             WHERE processed_at IS NULL AND attempts < v_max
             ORDER BY enqueued_at, id
             LIMIT s.batch_size
               FOR UPDATE SKIP LOCKED) e
     GROUP BY e.arm
     ORDER BY min(e.id)
  LOOP
    v_t := clock_timestamp();
    BEGIN
      PERFORM dispatch_gap_sync(a.arm, a.keys, 'filled');
      UPDATE dispatch_gap_events SET processed_at = now(), last_error = NULL WHERE id = ANY (a.ids);
      v_done := v_done + cardinality(a.ids);
      PERFORM seed_arm_timing_log(v_run, 'gap_backlog:' || a.arm, v_t, cardinality(a.ids));
    EXCEPTION WHEN OTHERS THEN
      PERFORM seed_arm_timing_log(v_run, 'gap_backlog:' || a.arm, v_t, cardinality(a.ids), false, left(SQLERRM, 200));
    END;
  END LOOP;

  PERFORM seed_arm_timing_log(v_run, 'gap_backlog:_all', v_run, v_done);
  RETURN v_done;
END;
$$;
REVOKE ALL ON FUNCTION dispatch_gap_backlog_drain() FROM PUBLIC, anon, authenticated;
COMMENT ON FUNCTION dispatch_gap_backlog_drain() IS '派工缺口事件積壓消化（20261201050000）：未處理事件超過門檻時多消化一批（只更新 dispatch_gaps，派工列由 seed 套用）。pg_cron dispatch-gap-backlog-drain。';

DO $$
BEGIN
  IF to_regnamespace('cron') IS NOT NULL AND to_regprocedure('cron.schedule(text,text,text)') IS NOT NULL THEN
    PERFORM cron.unschedule(j.jobid) FROM cron.job j WHERE j.jobname = 'dispatch-gap-backlog-drain';
    EXECUTE $q$SELECT cron.schedule('dispatch-gap-backlog-drain', '2,4,12,14,24,34,44,54 * * * *', 'SET statement_timeout TO ''60s''; SELECT dispatch_gap_backlog_drain();')$q$;
  END IF;
END
$$;
