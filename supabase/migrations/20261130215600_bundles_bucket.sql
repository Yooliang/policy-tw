-- 預產的整包資料放在公開儲存桶 bundles（2026-11-30）。
-- 第一個檔案：politicians-with-policies.json（整份「有政見的人物」，每小時由 GitHub Actions 預產上傳）。
-- 公開桶的讀取不需要政策（走儲存體的公開網址與 CDN）；寫入只有 service_role（CLI 以管理權杖取得），所以不開任何 storage.objects 政策。
-- 檔案上限 40 MB、只收 json，避免被拿去放別的東西。
-- 回滾：DELETE FROM storage.objects WHERE bucket_id = 'bundles'; DELETE FROM storage.buckets WHERE id = 'bundles';
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES ('bundles', 'bundles', true, 41943040, ARRAY['application/json'])
ON CONFLICT (id) DO UPDATE
  SET public = EXCLUDED.public,
      file_size_limit = EXCLUDED.file_size_limit,
      allowed_mime_types = EXCLUDED.allowed_mime_types;
