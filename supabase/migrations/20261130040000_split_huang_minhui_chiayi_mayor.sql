-- 同名「黃敏惠」兩個人被併成一筆：拆回嘉義市長與澎湖縣馬公市光復里里長（2026-11-30）
-- ============================================================
--
-- 現況（11-30 唯讀實查）：人物 83d8a9c0-7e09-47e9-be04-21ce61bae3a4 一個人身上混了兩個人——
--   嘉義市長黃敏惠（中國國民黨、1959 年生，2022-12-18 嘉義市長重行選舉當選）：
--     人物的簡介「現任嘉義市長」、現職「嘉義市長」、照片（內政部地方公職人員名單 MYR11112IE0001）、縣市「嘉義市」
--   澎湖縣馬公市光復里里長黃敏惠（中國國民黨、1957 年生，2022 當選、2026 再登記）：
--     兩筆村里長參選紀錄（2022 當選 id 35343；2026 登記 id 53832）、一筆村里長任期（id 923，現任）、地區指標 1949
--   庫裡嘉義市長 2022 重行選舉沒有任何當選人，這一位的參選紀錄與任期從來沒建出來。
--
-- 怎麼來的：
--   1. 09-24 內政部照片匯入（moi-import）寫的照片是對的（內政部名單上有「嘉義市 市長 黃敏惠」）。
--   2. 村里長 2022／2026 的參選紀錄是用姓名掛到這一位身上的（身分金鑰 09-11 回填時就已經同時有「澎湖縣 村里長」與「縣市長」兩把），
--      當時兩人都缺生年，同名無法區分。
--   3. 10-05 人物最新一屆衍生欄位同步（latest-election-sync）把人物的 position／election_type／region_id 改成最新一屆（村里長、1949），
--      現職、簡介、照片、縣市文字沒被動，於是變成「文字是嘉義市長、參選與任期是澎湖里長」。
--   中選會名單（cec_candidates）上兩人生年不同：嘉義市長 1959（cec_cand_id 181862，cand_no 1，當選）、
--   光復里 1957（cec_cand_id 170351，cand_no 3，當選）。
--
-- 做什麼（資料例外：CLAUDE.md「資料走流程」例外之外的一次性更正，維護者／主線核可後才合併；時間戳固定）：
--   A. 新建嘉義市長黃敏惠（固定 id 37c8aa3c-5358-4a70-a0b4-a1d42235e3ed）、掛 2022 嘉義市長重行選舉（election_id 4）當選的參選紀錄；
--      任期由觸發器 trg_sync_politician_office 自動建（2022-12-25～2026-12-24，basis=election_result），這裡不另外插入。
--   B. 83d8a9c0 還給澎湖光復里里長：縣市／鄉鎮／里補上，簡介與照片清空（那些是嘉義市長的），現職改成跟其他村里長一致，
--      生年補 1957（來源 cec_candidates 光復里那筆）。補生年是為了讓兩位同名者之後的身分比對分得開，
--      不補的話兩人又會被疑似同人／合併任務配成一對。
--   C. 刪掉 83d8a9c0 身上兩把屬於嘉義市長的身分金鑰（position|黃敏惠|縣市長、region_type|黃敏惠|嘉義市|村里長），
--      否則之後關於嘉義市長的交件會繼續落到里長身上。新人物的金鑰由觸發器自動建。
--   每個改動寫 edit_history（agent_name='split-huang-minhui'）。
--
-- 守門：開頭先確認現況跟上面寫的一致，不一致就整支中止（避免別人先修過了又被這支蓋回去）。
--
-- 只動這兩個人；參選紀錄 35343／53832、任期 923 一字不動。
-- 連帶：人物表統計觸發器會把這位的統計從「嘉義市 村里長」搬到「澎湖縣 馬公市 光復里 村里長」，並替嘉義市加 1 位縣市長。
-- 不新增排程、觸發器、對外呼叫；不升協議版號。每日呼叫量變化：0。
--
-- 回滾：照檔尾註解的反向 SQL（先刪新人物的任期與參選紀錄與金鑰與人物，再把 83d8a9c0 欄位改回原值並補回金鑰）。

SET LOCAL lock_timeout = '10s';

DO $$
DECLARE
  v_old CONSTANT UUID := '83d8a9c0-7e09-47e9-be04-21ce61bae3a4';
  v_new CONSTANT UUID := '37c8aa3c-5358-4a70-a0b4-a1d42235e3ed';
  p politicians%ROWTYPE;
  v_pe_id INTEGER;
BEGIN
  -- ---- 守門：現況必須跟寫這支時一致 ----
  SELECT * INTO p FROM politicians WHERE id = v_old AND merged_into IS NULL;
  IF NOT FOUND
     OR p.name <> '黃敏惠' OR p.region IS DISTINCT FROM '嘉義市' OR p.sub_region IS NOT NULL OR p.village IS NOT NULL
     OR p.bio IS DISTINCT FROM '現任嘉義市長' OR p.current_position IS DISTINCT FROM '嘉義市長'
     OR p.avatar_url IS DISTINCT FROM 'https://ws.moi.gov.tw/001/Upload/localofficial/urllink/200b1721-3e8c-4e3b-bcf3-d382484d2c53.jpg'
     OR p.election_type IS DISTINCT FROM '村里長' OR p.region_id IS DISTINCT FROM 1949 OR p.birth_year IS NOT NULL
     OR p.party_id IS DISTINCT FROM 1 THEN
    RAISE EXCEPTION '黃敏惠 % 現況跟預期不同，中止拆分（有人先改過了？）：%', v_old, to_jsonb(p);
  END IF;
  IF EXISTS (SELECT 1 FROM politicians WHERE id = v_new) THEN
    RAISE EXCEPTION '新人物 id % 已存在，中止', v_new;
  END IF;
  IF EXISTS (SELECT 1 FROM politician_elections WHERE election_id = 4 AND election_type = '縣市長' AND region_id = 3003 AND cand_no = 1) THEN
    RAISE EXCEPTION '嘉義市長重行選舉 1 號已有人，中止';
  END IF;
  IF (SELECT count(*) FROM regions WHERE id = 1949 AND region = '澎湖縣' AND sub_region = '馬公市' AND village = '光復里') <> 1
     OR (SELECT count(*) FROM regions WHERE id = 3003 AND region = '嘉義市' AND sub_region IS NULL AND village IS NULL) <> 1 THEN
    RAISE EXCEPTION '地區 1949／3003 不是預期的光復里／嘉義市，中止';
  END IF;

  -- ---- B. 83d8a9c0 還給光復里里長（先清掉照片，下面新人物才接得上） ----
  INSERT INTO edit_history (table_name, record_id, field, old_value, new_value, agent_name) VALUES
    ('politicians', v_old::TEXT, 'region',           to_jsonb(p.region),           to_jsonb('澎湖縣'::TEXT),        'split-huang-minhui'),
    ('politicians', v_old::TEXT, 'sub_region',       to_jsonb(p.sub_region),       to_jsonb('馬公市'::TEXT),        'split-huang-minhui'),
    ('politicians', v_old::TEXT, 'village',          to_jsonb(p.village),          to_jsonb('光復里'::TEXT),        'split-huang-minhui'),
    ('politicians', v_old::TEXT, 'birth_year',       to_jsonb(p.birth_year),       to_jsonb(1957),                  'split-huang-minhui'),
    ('politicians', v_old::TEXT, 'bio',              to_jsonb(p.bio),              'null'::jsonb,                   'split-huang-minhui'),
    ('politicians', v_old::TEXT, 'avatar_url',       to_jsonb(p.avatar_url),       'null'::jsonb,                   'split-huang-minhui'),
    ('politicians', v_old::TEXT, 'current_position', to_jsonb(p.current_position), to_jsonb('村里長候選人'::TEXT),  'split-huang-minhui');

  UPDATE politicians SET
    region = '澎湖縣', sub_region = '馬公市', village = '光復里', birth_year = 1957,
    bio = NULL, avatar_url = NULL, current_position = '村里長候選人'
  WHERE id = v_old;

  -- ---- A. 新建嘉義市長黃敏惠 ----
  INSERT INTO politicians (id, name, party, party_id, status, election_type, "position", region, sub_region, village,
                           avatar_url, bio, current_position, birth_year, region_id)
  VALUES (v_new, '黃敏惠', '中國國民黨', 1, 'politician', '縣市長', '111年嘉義市長重行選舉', '嘉義市', NULL, NULL,
          p.avatar_url, '現任嘉義市長', '嘉義市長', 1959, 3003);

  INSERT INTO politician_elections (election_id, politician_id, "position", election_type, region_id, verified, verified_at,
                                    source_note, cand_no, candidacy_status, party_id, party_basis)
  VALUES (4, v_new, '111年嘉義市長重行選舉', '縣市長', 3003, true, now(),
          '中選會官方資料（選舉資料庫 https://db.cec.gov.tw/ ，111 年嘉義市市長重行選舉 1 號 黃敏惠，當選；cec_cand_id 181862）',
          1, 'elected', 1, 'cec')
  RETURNING id INTO v_pe_id;

  INSERT INTO edit_history (table_name, record_id, field, old_value, new_value, agent_name)
  SELECT 'politicians', v_new::TEXT, '*', NULL, to_jsonb(n), 'split-huang-minhui' FROM politicians n WHERE n.id = v_new;
  INSERT INTO edit_history (table_name, record_id, field, old_value, new_value, agent_name)
  SELECT 'politician_elections', v_pe_id::TEXT, '*', NULL, to_jsonb(e), 'split-huang-minhui' FROM politician_elections e WHERE e.id = v_pe_id;

  -- 任期要由觸發器建好（election_result、2022-12-25～2026-12-24）；沒建出來就中止，不讓她變成「當選了卻沒有任期」
  IF NOT EXISTS (SELECT 1 FROM politician_offices o
                  WHERE o.politician_id = v_new AND o.politician_election_id = v_pe_id AND o.election_type = '縣市長'
                    AND o.start_date = DATE '2022-12-25' AND o.scheduled_end_date = DATE '2026-12-24' AND o.end_date IS NULL) THEN
    RAISE EXCEPTION '觸發器沒有替新人物建出 2022-12-25～2026-12-24 的縣市長任期，中止';
  END IF;

  -- ---- C. 拿掉里長身上屬於嘉義市長的兩把身分金鑰 ----
  WITH del AS (
    DELETE FROM politician_keys
     WHERE politician_id = v_old
       AND ((key_type = 'position'    AND key_value = '黃敏惠|縣市長')
         OR (key_type = 'region_type' AND key_value = '黃敏惠|嘉義市|村里長'))
    RETURNING id, key_type, key_value, strength, source
  )
  INSERT INTO edit_history (table_name, record_id, field, old_value, new_value, agent_name)
  SELECT 'politician_keys', v_old::TEXT, 'key', to_jsonb(d), NULL, 'split-huang-minhui' FROM del d;
END $$;

-- ============================================================
-- 反向 SQL（回滾用，整段貼進 SQL 編輯器；先確認新人物還沒被別人掛上資料）
-- ============================================================
-- BEGIN;
-- DELETE FROM politician_offices WHERE politician_id = '37c8aa3c-5358-4a70-a0b4-a1d42235e3ed';
-- DELETE FROM politician_elections WHERE politician_id = '37c8aa3c-5358-4a70-a0b4-a1d42235e3ed';
-- DELETE FROM politician_keys WHERE politician_id = '37c8aa3c-5358-4a70-a0b4-a1d42235e3ed';
-- DELETE FROM politicians WHERE id = '37c8aa3c-5358-4a70-a0b4-a1d42235e3ed';
-- UPDATE politicians SET
--   region = '嘉義市', sub_region = NULL, village = NULL, birth_year = NULL,
--   bio = '現任嘉義市長', current_position = '嘉義市長',
--   avatar_url = 'https://ws.moi.gov.tw/001/Upload/localofficial/urllink/200b1721-3e8c-4e3b-bcf3-d382484d2c53.jpg'
-- WHERE id = '83d8a9c0-7e09-47e9-be04-21ce61bae3a4';
-- INSERT INTO politician_keys (politician_id, key_type, key_value, strength, source) VALUES
--   ('83d8a9c0-7e09-47e9-be04-21ce61bae3a4', 'position',    '黃敏惠|縣市長',        2, 'backfill'),
--   ('83d8a9c0-7e09-47e9-be04-21ce61bae3a4', 'region_type', '黃敏惠|嘉義市|村里長', 2, 'derived')
-- ON CONFLICT (politician_id, key_type, key_value) DO NOTHING;
-- -- 刪新人物會讓統計觸發器在「嘉義市 縣市長」-1，改回舊人物會把「澎湖縣 馬公市 光復里 村里長」-1、「嘉義市 村里長」+1，與拆分前一致。
-- -- edit_history 的 split-huang-minhui 紀錄留著當證據，不刪。
-- COMMIT;
