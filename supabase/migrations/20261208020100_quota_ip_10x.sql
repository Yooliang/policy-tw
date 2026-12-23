-- 正見的網段額度提高到 10 倍（2026-12-23，維護者：「幫我提高 ip 的限制 至 10倍」）
-- ============================================================
--
-- 每個來源網段每個 4 小時時段最多提交／驗證幾筆（匿名）：
--   per_ip_submit 800  → 8000
--   per_ip_verify 1500 → 15000
-- 只動正見（site='tw'）這一列的這兩個欄位；DiTrust 兩個額度與日本站（policy_jp.quota_settings，300／1000）都不動。
-- 上限在 20261208020000_quota_ip_bounds_raise.sql 先放寬。Edge Function 讀這張表（模組級快取 60 秒），部署後 1 分鐘內生效。
--
-- 每次修改進 edit_history：整列改前改後由觸發器 quota_settings_audit 記，這裡補「誰、為什麼」（比照 console_admin_quota_settings_save）。
-- 之後主控台再改這兩個值，主控台頁面上的輸入上限（policy-console 的 src/lib/quota.ts）要同步放寬到 10000／20000。
--
-- 回滾：UPDATE quota_settings SET per_ip_submit = 800, per_ip_verify = 1500, updated_by = 'rollback' WHERE site = 'tw';
-- （或在主控台直接改回；上限放寬不用還原，留著無害。）

UPDATE public.quota_settings
   SET per_ip_submit = 8000,
       per_ip_verify = 15000,
       updated_by = 'migration:20261208020100'
 WHERE site = 'tw';

INSERT INTO public.edit_history (table_name, record_id, field, old_value, new_value, agent_name)
VALUES ('quota_settings', 'tw', 'reason', NULL,
        to_jsonb('維護者指示：網段額度提高到 10 倍（提交 800→8000、驗證 1500→15000）'::text),
        'migration:20261208020100');

DO $$
DECLARE v_submit INT; v_verify INT;
BEGIN
  SELECT per_ip_submit, per_ip_verify INTO v_submit, v_verify FROM public.quota_settings WHERE site = 'tw';
  IF v_submit IS DISTINCT FROM 8000 OR v_verify IS DISTINCT FROM 15000 THEN
    RAISE EXCEPTION '網段額度沒有改成 8000／15000（現在 %／%）', v_submit, v_verify;
  END IF;
END $$;
