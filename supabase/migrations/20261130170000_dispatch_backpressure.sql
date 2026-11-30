-- 代理待驗上限（2026-11-30）：交出去還沒被驗完的件太多，就只派驗票、不再派新任務
-- ============================================================
--
-- 起因（擁有者裁示：「任務跑完，就派它的驗證」）：
--   車隊三隻代理近 3 小時，ren_cc02 交 1,268 件、投 94 票；tina 投 1,190 票、交 92；janet89 投 847 票。
--   待驗 838 件（2022 補抄 686），其中 ren_cc02 交的 534、janet89 258。
--   ren_cc02 沒票可驗（自己的不能驗、別人的驗完了）就一直被派新任務，越交越多，另兩隻驗不過來。
--   既有的「驗證先於任務」（20261119100000）只管「有票可驗就先驗」，管不到「沒票可驗時還繼續產生新待驗」。
--
-- 規則：領票（GET /next）時算「這個代理自己交的、狀態還是 pending 的件數」。
--   超過 max_pending_per_agent（預設 30）時：有能派給它的驗證票照常派；沒有就回 kind:none、reason 說明待驗上限，
--   帶 pending_cap、pending_count、max_pending、retry_after_seconds（預設 300），不派任何任務。
--   未超過、豁免名單內、開關關著、或函式查不到（還沒上線、出錯）：行為與今天完全相同。
--
-- 設定：單列表 dispatch_backpressure_settings（enabled、max_pending_per_agent、exempt_agents、retry_after_seconds）。
-- 件數：只算 status='pending'（verified 已過票、等落庫，不算待驗）；部分索引讓計數只掃該代理的 pending 列。
-- 主控台：視圖 dispatch_backpressure_status 列出目前被擋住的代理與件數（只給 service_role）；
--   console_queue_state() 要整支重貼，風險大於好處，這期不動。
-- 日本站：同一套放在 policy_jp（表、函式、索引、視圖各一份），jp-next 同樣處理。
--
-- 每日呼叫量變化：新增排程／觸發器／對外呼叫 0；/next 每次多一次 rpc（即時計數，部分索引），
--   被擋的代理領票頻率由每分鐘數次降為每 5 分鐘一次（見 PR 說明）。
--
-- 回滾：
--   立即停用（一行）：UPDATE dispatch_backpressure_settings SET enabled = false WHERE id = 1;
--                      （日本站：UPDATE policy_jp.dispatch_backpressure_settings SET enabled = false WHERE id = 1;）
--   完整回滾：DROP VIEW dispatch_backpressure_status; DROP FUNCTION dispatch_backpressure_state(TEXT);
--             DROP TABLE dispatch_backpressure_settings; DROP INDEX contributions_pending_by_agent_idx;
--             policy_jp 同名各一份。Edge Function 查不到函式會自己當沒事，所以順序不拘。

SET lock_timeout = '10s';

-- ------------------------------------------------------------
-- 正見站
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS dispatch_backpressure_settings (
  id                     SMALLINT PRIMARY KEY CHECK (id = 1),
  enabled                BOOLEAN NOT NULL DEFAULT true,
  max_pending_per_agent  INTEGER NOT NULL DEFAULT 30 CHECK (max_pending_per_agent BETWEEN 1 AND 100000),
  exempt_agents          TEXT[]  NOT NULL DEFAULT '{}',
  retry_after_seconds    INTEGER NOT NULL DEFAULT 300 CHECK (retry_after_seconds BETWEEN 30 AND 86400),
  note                   TEXT,
  updated_at             TIMESTAMPTZ NOT NULL DEFAULT now()
);
COMMENT ON TABLE dispatch_backpressure_settings IS
  '代理待驗上限的參數（單列 id=1，20261130170000）。改值一行 UPDATE，例：UPDATE dispatch_backpressure_settings SET max_pending_per_agent = 60 WHERE id = 1;  關閉：SET enabled = false。';
COMMENT ON COLUMN dispatch_backpressure_settings.enabled IS 'false＝等於沒有這條規則（/next 不擋任何代理）';
COMMENT ON COLUMN dispatch_backpressure_settings.max_pending_per_agent IS '一個代理自己交的、還在等票（pending）的件數超過這個數就只派驗證票、不派任務。30 約等於一隻車隊代理一小時的產量';
COMMENT ON COLUMN dispatch_backpressure_settings.exempt_agents IS '不受上限的代號（不分大小寫完全相符）';
COMMENT ON COLUMN dispatch_backpressure_settings.retry_after_seconds IS '被擋時請代理幾秒後再來領（回在 retry_after_seconds）';
INSERT INTO dispatch_backpressure_settings (id, note)
VALUES (1, '初值：開、上限 30、豁免空、被擋時 300 秒後再來（擁有者 2026-11-30 裁示「任務跑完，就派它的驗證」）')
ON CONFLICT (id) DO NOTHING;

ALTER TABLE dispatch_backpressure_settings ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Public read" ON dispatch_backpressure_settings;
CREATE POLICY "Public read" ON dispatch_backpressure_settings FOR SELECT USING (true);
DROP POLICY IF EXISTS "Service role write" ON dispatch_backpressure_settings;
CREATE POLICY "Service role write" ON dispatch_backpressure_settings FOR ALL USING (auth.role() = 'service_role') WITH CHECK (auth.role() = 'service_role');
DROP TRIGGER IF EXISTS trg_dispatch_backpressure_settings_touch ON dispatch_backpressure_settings;
CREATE TRIGGER trg_dispatch_backpressure_settings_touch BEFORE UPDATE ON dispatch_backpressure_settings FOR EACH ROW EXECUTE FUNCTION activity_touch_updated_at();

-- 計數只掃「這個代理、pending」的列
CREATE INDEX IF NOT EXISTS contributions_pending_by_agent_idx ON contributions (agent_name) WHERE status = 'pending';

CREATE OR REPLACE FUNCTION dispatch_backpressure_state(p_agent TEXT)
RETURNS TABLE (enabled BOOLEAN, exempt BOOLEAN, max_pending INTEGER, pending_count INTEGER, blocked BOOLEAN, retry_after_seconds INTEGER)
LANGUAGE plpgsql STABLE
SET statement_timeout = '3s'
AS $$
DECLARE
  s dispatch_backpressure_settings%ROWTYPE;
  v_exempt BOOLEAN;
  v_count INTEGER := 0;
BEGIN
  SELECT * INTO s FROM dispatch_backpressure_settings WHERE id = 1;
  IF NOT FOUND OR NOT s.enabled THEN
    RETURN QUERY SELECT false, false, COALESCE(s.max_pending_per_agent, 0), 0, false, COALESCE(s.retry_after_seconds, 300);
    RETURN;
  END IF;
  v_exempt := EXISTS (SELECT 1 FROM unnest(s.exempt_agents) a WHERE lower(a) = lower(p_agent));
  IF NOT v_exempt THEN
    SELECT count(*)::INTEGER INTO v_count FROM contributions c WHERE c.agent_name = p_agent AND c.status = 'pending';
  END IF;
  RETURN QUERY SELECT true, v_exempt, s.max_pending_per_agent, v_count, (NOT v_exempt AND v_count > s.max_pending_per_agent), s.retry_after_seconds;
END $$;
COMMENT ON FUNCTION dispatch_backpressure_state IS '代理待驗上限狀態（現算，20261130170000）：這個代理交的、還是 pending 的件數是否超過 max_pending_per_agent；blocked＝超過且不在豁免名單、開關開著。/next 用它決定要不要只派驗證票。';
REVOKE ALL ON FUNCTION dispatch_backpressure_state(TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION dispatch_backpressure_state(TEXT) TO service_role;

-- 主控台／巡檢：目前被擋住的代理（件數大到小）
CREATE OR REPLACE VIEW dispatch_backpressure_status AS
SELECT c.agent_name, count(*)::INTEGER AS pending_count, s.max_pending_per_agent AS max_pending
FROM contributions c
JOIN dispatch_backpressure_settings s ON s.id = 1 AND s.enabled
WHERE c.status = 'pending'
GROUP BY c.agent_name, s.max_pending_per_agent, s.exempt_agents
HAVING count(*) > s.max_pending_per_agent
   AND NOT EXISTS (SELECT 1 FROM unnest(s.exempt_agents) a WHERE lower(a) = lower(c.agent_name))
ORDER BY count(*) DESC;
COMMENT ON VIEW dispatch_backpressure_status IS '目前被待驗上限擋住的代理與件數（20261130170000，只給 service_role；空＝沒人被擋）';
REVOKE ALL ON dispatch_backpressure_status FROM PUBLIC, anon, authenticated;
GRANT SELECT ON dispatch_backpressure_status TO service_role;

-- ------------------------------------------------------------
-- 日本站（policy_jp）：同一套
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS policy_jp.dispatch_backpressure_settings (
  id                     SMALLINT PRIMARY KEY CHECK (id = 1),
  enabled                BOOLEAN NOT NULL DEFAULT true,
  max_pending_per_agent  INTEGER NOT NULL DEFAULT 30 CHECK (max_pending_per_agent BETWEEN 1 AND 100000),
  exempt_agents          TEXT[]  NOT NULL DEFAULT '{}',
  retry_after_seconds    INTEGER NOT NULL DEFAULT 300 CHECK (retry_after_seconds BETWEEN 30 AND 86400),
  note                   TEXT,
  updated_at             TIMESTAMPTZ NOT NULL DEFAULT now()
);
COMMENT ON TABLE policy_jp.dispatch_backpressure_settings IS '日本站代理待驗上限參數（單列 id=1，20261130170000；欄位同正見站）。關閉：UPDATE policy_jp.dispatch_backpressure_settings SET enabled = false WHERE id = 1;';
INSERT INTO policy_jp.dispatch_backpressure_settings (id, note)
VALUES (1, '初值：開、上限 30、豁免空、被擋時 300 秒後再來（與正見站一致）')
ON CONFLICT (id) DO NOTHING;
ALTER TABLE policy_jp.dispatch_backpressure_settings ENABLE ROW LEVEL SECURITY;

CREATE INDEX IF NOT EXISTS contributions_pending_by_agent_idx ON policy_jp.contributions (agent_name) WHERE status = 'pending';

CREATE OR REPLACE FUNCTION policy_jp.dispatch_backpressure_state(p_agent TEXT)
RETURNS TABLE (enabled BOOLEAN, exempt BOOLEAN, max_pending INTEGER, pending_count INTEGER, blocked BOOLEAN, retry_after_seconds INTEGER)
LANGUAGE plpgsql STABLE
SET statement_timeout = '3s'
AS $$
DECLARE
  s policy_jp.dispatch_backpressure_settings%ROWTYPE;
  v_exempt BOOLEAN;
  v_count INTEGER := 0;
BEGIN
  SELECT * INTO s FROM policy_jp.dispatch_backpressure_settings WHERE id = 1;
  IF NOT FOUND OR NOT s.enabled THEN
    RETURN QUERY SELECT false, false, COALESCE(s.max_pending_per_agent, 0), 0, false, COALESCE(s.retry_after_seconds, 300);
    RETURN;
  END IF;
  v_exempt := EXISTS (SELECT 1 FROM unnest(s.exempt_agents) a WHERE lower(a) = lower(p_agent));
  IF NOT v_exempt THEN
    SELECT count(*)::INTEGER INTO v_count FROM policy_jp.contributions c WHERE c.agent_name = p_agent AND c.status = 'pending';
  END IF;
  RETURN QUERY SELECT true, v_exempt, s.max_pending_per_agent, v_count, (NOT v_exempt AND v_count > s.max_pending_per_agent), s.retry_after_seconds;
END $$;
COMMENT ON FUNCTION policy_jp.dispatch_backpressure_state IS '日本站代理待驗上限狀態（20261130170000），同正見站 dispatch_backpressure_state。';
REVOKE ALL ON FUNCTION policy_jp.dispatch_backpressure_state(TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION policy_jp.dispatch_backpressure_state(TEXT) TO service_role;

CREATE OR REPLACE VIEW policy_jp.dispatch_backpressure_status AS
SELECT c.agent_name, count(*)::INTEGER AS pending_count, s.max_pending_per_agent AS max_pending
FROM policy_jp.contributions c
JOIN policy_jp.dispatch_backpressure_settings s ON s.id = 1 AND s.enabled
WHERE c.status = 'pending'
GROUP BY c.agent_name, s.max_pending_per_agent, s.exempt_agents
HAVING count(*) > s.max_pending_per_agent
   AND NOT EXISTS (SELECT 1 FROM unnest(s.exempt_agents) a WHERE lower(a) = lower(c.agent_name))
ORDER BY count(*) DESC;
REVOKE ALL ON policy_jp.dispatch_backpressure_status FROM PUBLIC, anon, authenticated;
GRANT SELECT ON policy_jp.dispatch_backpressure_status TO service_role;
