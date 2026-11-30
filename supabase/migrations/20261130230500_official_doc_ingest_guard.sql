-- 官方文件灌入函式：同一份文件的頁數要與既存的一致（2026-11-30）
-- ============================================================
--
-- official_document_ingest 對已存在的文件（同 source_url＋sha256），本次頁數與既存 page_count 不同就 RAISE（22023），
-- 整次呼叫不改任何列。
-- county 寫入前把「臺」統一成「台」（regions 的寫法；progress_year_docs／progress_year_coverage 以完全相等比對）。
-- 其餘行為與 20261130110000 相同（inserted／completed／unchanged、參數檢查、SECURITY DEFINER、權限）。
--
-- 每日呼叫量變化：0。沒有排程、觸發器、對外呼叫。
--
-- 回滾：docs/rollback/20261130230500_official_doc_ingest_guard_rollback.sql（把函式換回 20261130110000 的版本）。

SET lock_timeout = '10s';

CREATE OR REPLACE FUNCTION official_document_ingest(p_manifest JSONB, p_pages JSONB)
RETURNS TABLE (doc_id BIGINT, pages INTEGER, status TEXT)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  c_max_pages CONSTANT INTEGER := 600;
  c_max_chars CONSTANT INTEGER := 20000;
  c_ocr_min   CONSTANT INTEGER := 10;
  v_county   TEXT := replace(btrim(p_manifest ->> 'county'), '臺', '台');
  v_organ    TEXT := btrim(p_manifest ->> 'agency');
  v_kind     TEXT := btrim(p_manifest ->> 'doc_type');
  v_url      TEXT := btrim(p_manifest ->> 'source_url');
  v_sha      TEXT := lower(btrim(p_manifest ->> 'sha256'));
  v_count    INTEGER;
  v_id       BIGINT;
  v_existing INTEGER;
  v_stored   INTEGER;
  v_status   TEXT;
  v_ocr      INTEGER;
BEGIN
  IF p_manifest IS NULL OR jsonb_typeof(p_manifest) <> 'object' THEN
    RAISE EXCEPTION 'manifest 必須是物件' USING ERRCODE = '22023';
  END IF;
  IF p_pages IS NULL OR jsonb_typeof(p_pages) <> 'array' THEN
    RAISE EXCEPTION 'pages 必須是陣列' USING ERRCODE = '22023';
  END IF;
  IF COALESCE(v_county, '') = '' OR COALESCE(v_kind, '') = '' THEN
    RAISE EXCEPTION 'manifest 缺 county 或 doc_type' USING ERRCODE = '22023';
  END IF;
  IF v_organ IS NULL OR v_organ NOT IN ('政府', '議會') THEN
    RAISE EXCEPTION 'agency 只能是「政府」或「議會」' USING ERRCODE = '22023';
  END IF;
  IF v_url IS NULL OR v_url !~ '^https?://' THEN
    RAISE EXCEPTION 'source_url 必須是 http(s) 網址' USING ERRCODE = '22023';
  END IF;
  IF v_sha IS NULL OR v_sha !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'sha256 必須是 64 位十六進位' USING ERRCODE = '22023';
  END IF;
  IF jsonb_typeof(p_manifest -> 'page_count') IS DISTINCT FROM 'number' THEN
    RAISE EXCEPTION 'manifest 缺 page_count' USING ERRCODE = '22023';
  END IF;
  v_count := (p_manifest ->> 'page_count')::INTEGER;
  IF v_count < 1 OR v_count > c_max_pages THEN
    RAISE EXCEPTION '頁數要在 1～% 之間（收到 %）', c_max_pages, v_count USING ERRCODE = '22023';
  END IF;
  IF jsonb_array_length(p_pages) <> v_count THEN
    RAISE EXCEPTION 'pages 有 % 頁，manifest 說 % 頁', jsonb_array_length(p_pages), v_count USING ERRCODE = '22023';
  END IF;

  -- 逐頁驗：頁碼 1..N 不缺不重、文字存在且不超過上限
  CREATE TEMP TABLE _odi_pages ON COMMIT DROP AS
    SELECT x.n, COALESCE(x.text, '') AS txt, x.text IS NOT NULL AS has_text, x.needs_ocr
      FROM jsonb_to_recordset(p_pages) AS x(n INTEGER, text TEXT, needs_ocr BOOLEAN);
  IF EXISTS (SELECT 1 FROM _odi_pages WHERE n IS NULL OR n < 1 OR n > v_count OR NOT has_text)
     OR (SELECT count(DISTINCT n) FROM _odi_pages) <> v_count THEN
    RAISE EXCEPTION 'pages 的頁碼必須是 1～% 不缺不重，且每頁都要有 text', v_count USING ERRCODE = '22023';
  END IF;
  IF EXISTS (SELECT 1 FROM _odi_pages WHERE length(txt) > c_max_chars) THEN
    RAISE EXCEPTION '單頁文字超過 % 字', c_max_chars USING ERRCODE = '22023';
  END IF;

  INSERT INTO official_documents AS d (county, organ, doc_kind, source_doc_id, term_label, source_url, sha256, page_count,
                                       file_bytes, fetched_at, storage_prefix)
  VALUES (v_county, v_organ, v_kind, NULLIF(btrim(p_manifest ->> 'doc_id'), ''), NULLIF(btrim(p_manifest ->> 'label'), ''),
          v_url, v_sha, v_count, NULLIF(p_manifest ->> 'file_bytes', '')::BIGINT,
          NULLIF(p_manifest ->> 'fetched_at', '')::TIMESTAMPTZ, NULLIF(btrim(p_manifest ->> 'storage_prefix'), ''))
  ON CONFLICT ON CONSTRAINT official_documents_source_sha_key DO NOTHING
  RETURNING d.id INTO v_id;

  IF v_id IS NOT NULL THEN
    v_status := 'inserted';
  ELSE
    SELECT d.id, d.page_count INTO v_id, v_stored FROM official_documents d WHERE d.source_url = v_url AND d.sha256 = v_sha;
    IF v_count <> v_stored THEN
      RAISE EXCEPTION '同一份文件的 page_count 是 %，本次是 %', v_stored, v_count USING ERRCODE = '22023';
    END IF;
    SELECT count(*) INTO v_existing FROM official_document_pages p WHERE p.document_id = v_id;
    IF v_existing = v_count THEN
      RETURN QUERY SELECT v_id, v_count, 'unchanged'::TEXT;
      RETURN;
    END IF;
    v_status := 'completed';
  END IF;

  INSERT INTO official_document_pages (document_id, page_no, chars, needs_ocr, page_text)
  SELECT v_id, t.n, length(regexp_replace(t.txt, '\s', '', 'g')),
         COALESCE(t.needs_ocr, length(regexp_replace(t.txt, '\s', '', 'g')) < c_ocr_min), t.txt
    FROM _odi_pages t
  ON CONFLICT (document_id, page_no) DO UPDATE
    SET chars = EXCLUDED.chars, needs_ocr = EXCLUDED.needs_ocr, page_text = EXCLUDED.page_text;

  SELECT count(*) FILTER (WHERE p.needs_ocr) INTO v_ocr FROM official_document_pages p WHERE p.document_id = v_id;
  UPDATE official_documents d
     SET readable_level = CASE WHEN v_ocr = 0 THEN 'full' WHEN v_ocr >= v_count THEN 'none' ELSE 'partial' END
   WHERE d.id = v_id;

  RETURN QUERY SELECT v_id, v_count, v_status;
END;
$$;
COMMENT ON FUNCTION official_document_ingest(JSONB, JSONB) IS
  '整份官方文件灌入（manifest＋逐頁文字）。county 的「臺」存成「台」。同 (source_url, sha256) 的頁數要與既存相同（不同則拒收）；頁已灌齊不重灌（unchanged）、頁不足則補齊（completed）。SECURITY DEFINER，只給 service role。';
REVOKE ALL ON FUNCTION official_document_ingest(JSONB, JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION official_document_ingest(JSONB, JSONB) TO service_role;
