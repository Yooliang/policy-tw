-- 回滾 20261201050000_gap_backlog_drain.sql（派工缺口事件積壓消化）
-- 只想先停、不動結構：UPDATE dispatch_gap_backlog_settings SET enabled = false WHERE id = 1;
-- 完整回滾（不影響事件、常駐缺口表與 seed／drain；沒處理完的事件照舊由 seed 的 drain 消化）：
DO $$
BEGIN
  IF to_regnamespace('cron') IS NOT NULL THEN
    PERFORM cron.unschedule(j.jobid) FROM cron.job j WHERE j.jobname = 'dispatch-gap-backlog-drain';
  END IF;
END
$$;
DROP FUNCTION IF EXISTS dispatch_gap_backlog_drain();
DROP TABLE IF EXISTS dispatch_gap_backlog_settings;
