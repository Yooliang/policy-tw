-- 網段額度（per_ip_submit／per_ip_verify）的上限放寬（2026-12-23，維護者：「幫我提高 ip 的限制 至 10倍」）
-- ============================================================
--
-- 正式庫現值是提交 800／驗證 1500（維護者 11-16 在主控台改的），原本的 CHECK 上限是 2000／5000，
-- 10 倍（8000／15000）放不進去，所以先把這兩個欄位的上限放寬：
--   per_ip_submit 10～2000  → 10～10000
--   per_ip_verify 10～5000  → 10～20000
-- DiTrust 兩個欄位（提交 10～5000、驗證 10～10000）不動。
-- 兩站同一組上下限（TS 的 QUOTA_BOUNDS 是兩站共用一份，測試逐表比對），所以日本站 policy_jp.quota_settings 一起放寬；
-- 日本站目前的值（300／1000）不動。
-- 值本身的調整在下一支 20261208020100_quota_ip_10x.sql；這支只動上限，不改任何一列的值。
--
-- 回滾：把兩個 CHECK 換回 10～2000／10～5000（要先把兩站現值調回上限內，否則加 CHECK 會失敗）。
-- 限制名稱是欄位級 CHECK 的預設名（正式庫 2026-12-23 唯讀查過，兩個 schema 各四個欄位 CHECK 都是 quota_settings_<欄位>_check）。

SET LOCAL lock_timeout = '15s';

ALTER TABLE public.quota_settings
  DROP CONSTRAINT IF EXISTS quota_settings_per_ip_submit_check,
  DROP CONSTRAINT IF EXISTS quota_settings_per_ip_verify_check;
ALTER TABLE public.quota_settings
  ADD CONSTRAINT quota_settings_per_ip_submit_check CHECK (per_ip_submit BETWEEN 10 AND 10000),
  ADD CONSTRAINT quota_settings_per_ip_verify_check CHECK (per_ip_verify BETWEEN 10 AND 20000);

ALTER TABLE policy_jp.quota_settings
  DROP CONSTRAINT IF EXISTS quota_settings_per_ip_submit_check,
  DROP CONSTRAINT IF EXISTS quota_settings_per_ip_verify_check;
ALTER TABLE policy_jp.quota_settings
  ADD CONSTRAINT quota_settings_per_ip_submit_check CHECK (per_ip_submit BETWEEN 10 AND 10000),
  ADD CONSTRAINT quota_settings_per_ip_verify_check CHECK (per_ip_verify BETWEEN 10 AND 20000);
