-- 回滾 20261130110000_official_document_pages.sql（新表、新函式，沒有別的物件依賴；先退 Edge Function official-doc-ingest 再退這支）
SET lock_timeout = '10s';
DROP FUNCTION IF EXISTS official_document_ingest(JSONB, JSONB);
DROP TABLE IF EXISTS official_document_pages;
DROP TABLE IF EXISTS official_documents;
