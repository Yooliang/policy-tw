-- 官方文件逐頁索引表與灌入函式（2026-11-30，「查做了沒」第二支：地基，做好但關著）
-- ============================================================
--
-- 背景：「查做了沒」要拿縣市政府的施政報告、總預算、議會議事錄去核對候選人的政見有沒有做。
--   policy-ops #248（scripts/progress-check/）已能把官方 PDF 切成一頁一個文字檔、附 manifest。
--   這支 migration 只建「放那些頁的地方」與「整份灌進來的一支函式」：
--     · 沒有任何派工臂、排程、觸發器會讀寫它；灌入端點（Edge Function official-doc-ingest）也沒有排程。
--     · 之後由 policy-ops 的上傳端把 manifest＋逐頁文字送進來，再由派工臂「程式找候選頁、小模型驗票」。
--
-- 兩張表：
--   official_documents       一份文件一列（縣市、機關、文件種類、屆次或年度、來源網址、sha256、頁數、檔案大小、
--                            抓取時間、Storage 路徑前綴、可讀等級）。唯一鍵 (source_url, sha256)：
--                            同網址檔案內容變了（sha256 不同）是新的一列，舊的留著當歷史。
--   official_document_pages  一頁一列（文件 id、頁碼、字數、需 OCR、全文）。唯一鍵 (document_id, page_no)。
--
-- 全文放哪裡：資料庫 page_text（網站要顯示「出處頁」、程式要搜候選頁，都得能直接查），原始 PDF 才放 Storage
--   （storage_prefix 只記路徑前綴，這支不建儲存桶；上傳端那支再建）。單頁上限 20,000 字（CHECK 擋），
--   實跑最長的頁遠低於此（高雄總預算 511 頁共 42.5 萬字、平均每頁 830 字）。
--   占用估算（#248 實跑字數，UTF-8 中文每字約 3 位元組，TOAST 壓縮後；索引為估計值，未在正式庫實測）：
--     字數        文字本體    全文索引     合計
--     10 萬字     約 0.3 MB   約 0.5 MB    約 0.8 MB     （新北施政報告 10.6 萬字）
--     14 萬字     約 0.45 MB  約 0.7 MB    約 1.2 MB     （臺中施政報告 14.3 萬字）
--     43 萬字     約 1.3 MB   約 2 MB      約 3.3 MB     （高雄總預算 42.5 萬字）
--   一個縣市一屆「施政報告＋總預算」約 30 萬字、約 2.4 MB；22 縣市×兩屆約 100 MB。
--   議會議事錄量級大很多（臺中議會議事錄約 14.9 萬筆），灌之前要先重估，不在這支的範圍。
--
-- 全文索引：沿用既有的 pg_trgm（20260912000004 已啟用）做 GIN（gin_trgm_ops）。
--   中文沒有可用的斷詞設定檔（庫裡也沒有 zhparser），trigram 對 3 字以上的詞（ILIKE '%捷運三環線%'）能走索引；
--   2 字詞（'%捷運%'）trigram 湊不滿三字，會退成循序掃描，之後搜尋函式要處理（例如限定單一文件內查）。
--
-- RLS：兩張表都開，anon／authenticated 只能 SELECT（官方公開文件，網站之後要顯示出處頁）；
--   不建任何 INSERT／UPDATE／DELETE policy，並明確 REVOKE，只有 service role（繞過 RLS）能寫。
--
-- 灌入函式 official_document_ingest(manifest, pages)：SECURITY DEFINER、只授權 service_role。
--   一次一份文件、整份 upsert：同 (source_url, sha256) 且頁已灌齊 → 不重灌，回 unchanged；
--   灌到一半斷掉（頁數不足）→ 再灌同一份會補齊，回 completed；新文件回 inserted。
--   函式自己也驗一遍（Edge Function 先擋一次，直接打 RPC 也擋，但 RPC 只有 service_role 打得到）。
--
-- 每日呼叫量變化：0。沒有排程、觸發器、對外呼叫，也沒有任何程式會自動呼叫這支函式。
--
-- 回滾：檔尾註解與 docs/rollback/20261130110000_official_document_pages_rollback.sql（DROP 函式與兩張表）。
--   表是新的、沒有別的物件依賴它，回滾不影響既有資料。

SET lock_timeout = '10s';

CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- ① 文件表 -------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS official_documents (
  id             BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  county         TEXT NOT NULL CHECK (btrim(county) <> ''),             -- 縣市（新北市、臺中市…）
  organ          TEXT NOT NULL CHECK (organ IN ('政府', '議會')),        -- 機關
  doc_kind       TEXT NOT NULL CHECK (btrim(doc_kind) <> ''),           -- 文件種類（施政報告、總預算、議事錄…）
  source_doc_id  TEXT,                                                  -- 切頁程式的文件 id（t04-s08、y116…）
  term_label     TEXT,                                                  -- 屆次或年度（第4屆第8次、116年度）；抓不到就空
  source_url     TEXT NOT NULL CHECK (source_url ~ '^https?://'),
  sha256         TEXT NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  page_count     INTEGER NOT NULL CHECK (page_count BETWEEN 1 AND 600),
  file_bytes     BIGINT CHECK (file_bytes IS NULL OR file_bytes >= 0),
  fetched_at     TIMESTAMPTZ,                                           -- 切頁程式抓檔的時間
  storage_prefix TEXT,                                                  -- 原始檔在 Storage 的路徑前綴（上傳端那支才建儲存桶）
  readable_level TEXT NOT NULL DEFAULT 'full'
                 CHECK (readable_level IN ('full', 'partial', 'none')), -- full＝每頁都有文字；partial＝有些頁需 OCR；none＝全部需 OCR
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT official_documents_source_sha_key UNIQUE (source_url, sha256)
);
COMMENT ON TABLE official_documents IS
  '官方文件（縣市政府施政報告、總預算、議會議事錄…）一份一列。逐頁文字在 official_document_pages。匿名只讀，寫入只有 service role（經 official_document_ingest）。';
CREATE INDEX IF NOT EXISTS official_documents_lookup_idx ON official_documents (county, organ, doc_kind);

-- ② 頁表 ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS official_document_pages (
  document_id BIGINT NOT NULL REFERENCES official_documents(id) ON DELETE CASCADE,
  page_no     INTEGER NOT NULL CHECK (page_no >= 1),
  chars       INTEGER NOT NULL CHECK (chars >= 0),                       -- 去掉空白後的字數（與切頁程式的算法一致）
  needs_ocr   BOOLEAN NOT NULL DEFAULT false,                            -- 沒有文字層（掃描頁、純圖頁）
  page_text   TEXT NOT NULL CHECK (length(page_text) <= 20000),          -- 單頁全文上限 20,000 字
  PRIMARY KEY (document_id, page_no)
);
COMMENT ON TABLE official_document_pages IS
  '官方文件逐頁文字。page_text 單頁上限 20,000 字，trigram GIN 全文索引。匿名只讀，寫入只有 service role。';
CREATE INDEX IF NOT EXISTS official_document_pages_text_trgm_idx ON official_document_pages USING gin (page_text gin_trgm_ops);

-- ③ RLS：匿名只讀，寫入只給 service role -------------------------------------------
ALTER TABLE official_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE official_document_pages ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS official_documents_public_read ON official_documents;
CREATE POLICY official_documents_public_read ON official_documents FOR SELECT TO anon, authenticated USING (true);
DROP POLICY IF EXISTS official_document_pages_public_read ON official_document_pages;
CREATE POLICY official_document_pages_public_read ON official_document_pages FOR SELECT TO anon, authenticated USING (true);
-- 不建任何 INSERT／UPDATE／DELETE policy：只有 service role（繞過 RLS）能寫。
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON official_documents FROM anon, authenticated;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON official_document_pages FROM anon, authenticated;

-- ④ 灌入函式 -----------------------------------------------------------------------
-- p_manifest：{ county, agency, doc_type, source_url, sha256, page_count,
--               doc_id?, label?, file_bytes?, fetched_at?, storage_prefix? }（鍵名同切頁程式的 manifest.json）
-- p_pages：   [{ n, text, needs_ocr? }, …]（需整份、頁碼 1..page_count 不缺不重；needs_ocr 沒給就以「去空白少於 10 字」判斷）
-- 回傳一列：doc_id（文件 id）、pages（頁數）、status（狀態）（inserted／completed／unchanged）。
CREATE OR REPLACE FUNCTION official_document_ingest(p_manifest JSONB, p_pages JSONB)
RETURNS TABLE (doc_id BIGINT, pages INTEGER, status TEXT)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  c_max_pages CONSTANT INTEGER := 600;
  c_max_chars CONSTANT INTEGER := 20000;
  c_ocr_min   CONSTANT INTEGER := 10;
  v_county   TEXT := btrim(p_manifest ->> 'county');
  v_organ    TEXT := btrim(p_manifest ->> 'agency');
  v_kind     TEXT := btrim(p_manifest ->> 'doc_type');
  v_url      TEXT := btrim(p_manifest ->> 'source_url');
  v_sha      TEXT := lower(btrim(p_manifest ->> 'sha256'));
  v_count    INTEGER;
  v_id       BIGINT;
  v_existing INTEGER;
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
    SELECT d.id INTO v_id FROM official_documents d WHERE d.source_url = v_url AND d.sha256 = v_sha;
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
  '整份官方文件灌入（manifest＋逐頁文字）。同 (source_url, sha256) 頁已灌齊不重灌（unchanged）、頁不足則補齊（completed）。SECURITY DEFINER，只給 service role。';
REVOKE ALL ON FUNCTION official_document_ingest(JSONB, JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION official_document_ingest(JSONB, JSONB) TO service_role;

-- ------------------------------------------------------------
-- 回滾（新表、無依賴物件，直接丟）：
--   DROP FUNCTION IF EXISTS official_document_ingest(JSONB, JSONB);
--   DROP TABLE IF EXISTS official_document_pages;
--   DROP TABLE IF EXISTS official_documents;
-- ------------------------------------------------------------
