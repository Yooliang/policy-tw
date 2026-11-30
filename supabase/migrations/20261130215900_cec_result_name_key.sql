-- 中選會結果比對換同一把姓名鍵：異體字、原住民族名的羅馬拼音（2026-11-30）
-- ============================================================
--
-- 2026 開票後兩位寫不進結果、站上仍是 filed（2026-11-30 正式庫唯讀實測）：
--   嘉義市長 站上「張啟楷」／中選會「張啓楷」（啓／啟 異體字）；
--   台東縣長濱鄉長 站上「李光蘭」／中選會「李光蘭 Coko'·Ufad」（cec_candidates.name_norm 只去尾端字母，留下「李光蘭Coko'」）。
-- 原因：結果比對用 cec_name_key(我們) ＝ cec_candidates.name_norm，兩者都沒有異體字對照，拼音裡的撇號（' ’）、插入號（^ ˆ）、
-- 間隔號 ∙ ˙ 也去不掉。名冊對帳的 roster_name_key() 有異體字，但尾端只認 [-'A-Za-z]，「’」「^」「∙」一樣去不掉。
--
-- 新鍵 cec_result_name_key（只給「中選會結果比對」用）：cec_name_norm → 去 cec_name_norm 沒收的間隔號 → 去尾端羅馬拼音（含撇號類、
-- 重音拉丁字母、附加符號）→ 異體字對照（roster_name_fold，再加 勲→勳、鳯→鳳）。全是拉丁字母的姓名保留原樣。
-- 為什麼不直接改 roster_name_key：名冊鏡像 cec_roster_2026.name_key 是匯入當下用它算好存起來的，改函式不會重算已存的值，
-- 兩邊會對不上；名冊對帳這一支一個字不動。
--
-- 判準不變：唯一對上而且選區開完才寫；同單位同鍵兩人以上（中選會兩列，或我們兩筆參選紀錄對到同一列）一律不寫。
-- 換鍵的地方（其餘逐字同正式庫現行定義）：
--   election_result_cec_matches（派工排除、系統票、驗證項、改掛系統票共用）、cec_results_auto_compute（同一目標重複判斷、政黨取值）、
--   contribution_auto_tasks_election_results(_keyed)（逐位件附的中選會同名列）、contribution_auto_tasks_elected_missing(_keyed)
--   （「名單當選、我們沒有」——不換的話會繼續叫代理補一筆我們已經有的人）。
-- 沒換：掛錯人訊號、政黨／選區／名單類比對（不是結果比對）。
--
-- 索引：結果比對逐筆探 cec_candidates（屆別×職位×縣市×鍵），建運算式索引。
-- **之後只要改 cec_result_name_key、roster_name_fold 或 cec_name_norm，同一支 migration 必須 REINDEX INDEX cec_candidates_result_key_idx**
-- （不重建索引，舊值留在索引裡、比對默默漏掉；守門 _shared/cec-result-name-key.test.ts）。
-- 函式本體寫 public.：PostgreSQL 17 建索引與 ANALYZE 時 search_path 受限。
--
-- 快取：cec_results_auto_state_key 加規則版號，部署後第一輪排程（cec-results-auto-10min）重算並寫入。
-- 這支 migration 不改任何資料列。
-- 回退：重跑 20261019100000（matches、compute、state_key、election_results）、20261006100000（elected_missing）、
-- 20261128060000（兩支 _keyed）的函式定義（CREATE OR REPLACE 後補回 ROWS：matches 16000、compute 2000），
-- 再 DROP INDEX cec_candidates_result_key_idx; DROP FUNCTION cec_result_name_key(TEXT);

-- ── 1. 姓名鍵與索引 ─────────────────────────────────────────
CREATE OR REPLACE FUNCTION cec_result_name_key(p TEXT) RETURNS TEXT
LANGUAGE sql IMMUTABLE AS $$
  -- 第一層正規表示式去間隔號：U+2219 ∙、U+22C5 ⋅、U+02D9 ˙（經 NFKC 會變成附加點 U+0307）
  -- 第二層去尾端羅馬拼音：- ' A-Z a-z ^ ` ´、重音與擴充拉丁字母（U+00C0–02FF，排掉 × ÷，含 ʉ ʼ ˆ）、附加符號（U+0300–036F、U+1E00–1EFF）、‘ ’ ′
  -- 全是拉丁字母的姓名退回「只去間隔號」的樣子
  SELECT translate(public.roster_name_fold(COALESCE(
           NULLIF(regexp_replace(regexp_replace(public.cec_name_norm(p), '[\u2219\u22C5\u02D9\u0307]', '', 'g'),
                                 '[-''A-Za-z^`\u00B4\u00C0-\u00D6\u00D8-\u00F6\u00F8-\u02FF\u0300-\u036F\u1E00-\u1EFF\u2018\u2019\u2032]+$', ''), ''),
           NULLIF(regexp_replace(public.cec_name_norm(p), '[\u2219\u22C5\u02D9\u0307]', '', 'g'), ''))),
         '勲鳯', '勳鳳')
$$;
COMMENT ON FUNCTION cec_result_name_key(TEXT) IS '中選會結果比對的姓名鍵（我們與 cec_candidates 兩邊同一支）：cec_name_norm、去間隔號、去尾端羅馬拼音（含撇號類與重音字母）、異體字（roster_name_fold＋勲→勳、鳯→鳳）。改它或它呼叫的函式要 REINDEX cec_candidates_result_key_idx（2026-11-30）';

CREATE INDEX IF NOT EXISTS cec_candidates_result_key_idx
  ON cec_candidates (election_id, election_type, region, (public.cec_result_name_key(name)));
-- 運算式索引的統計要 ANALYZE 才有，建完就收
ANALYZE cec_candidates;

-- ── 2. 比對（本體取自正式庫 pg_get_functiondef，含 ROWS，只換姓名鍵那幾處） ─────────────
CREATE OR REPLACE FUNCTION election_result_cec_matches(p_ids integer[])
 RETURNS TABLE(politician_election_id integer, politician_id uuid, name text, election_id integer, election_type text, county text, town text, village text, district text, current_result text, cec_hits integer, cec_elected boolean, cec_cand_id integer, cec_theme_id text, cec_sub_region text, cec_village text, cec_birth_year integer)
 LANGUAGE sql
 STABLE ROWS 16000
AS $$
  WITH pe AS (
    SELECT pe.id, pe.politician_id, p.name, pe.election_id, pe.election_type,
           CASE WHEN pe.candidacy_status IN ('elected', 'not_elected') THEN pe.candidacy_status END AS election_result,
           cec_result_name_key(p.name) AS nn,
           replace(COALESCE(r.region, p.region), '臺', '台') AS county,
           -- 鄉鎮層級的選舉：參選紀錄自己那一列的鄉鎮，沒有才看人物的；代表的「麥寮鄉第01選舉區」去掉選舉區只留鄉鎮
           CASE WHEN pe.election_type IN ('鄉鎮市長', '鄉鎮市民代表', '村里長', '直轄市山地原住民區長', '直轄市山地原住民區民代表')
                THEN NULLIF(replace(regexp_replace(COALESCE(CASE WHEN r.id IS NOT NULL THEN r.sub_region END, p.sub_region, ''), '(第[0-9]+)?選舉區$', ''), '臺', '台'), '')
           END AS town,
           CASE WHEN pe.election_type = '村里長'
                THEN NULLIF(replace(COALESCE(CASE WHEN r.id IS NOT NULL THEN r.village END, p.village, ''), '臺', '台'), '')
           END AS village,
           CASE WHEN r.id IS NOT NULL THEN r.sub_region END AS district
      FROM politician_elections pe
      JOIN politicians p ON p.id = pe.politician_id
      LEFT JOIN regions r ON r.id = pe.region_id
     WHERE pe.id = ANY (p_ids)
  )
  SELECT x.id, x.politician_id, x.name, x.election_id, x.election_type,
         x.county, x.town, x.village, x.district, x.election_result,
         m.n, c.elected, c.cec_cand_id, c.cec_theme_id, c.sub_region, c.village, c.birth_year
    FROM pe x
    LEFT JOIN LATERAL (
      SELECT count(*)::INTEGER AS n, min(cc.id) AS cec_id
        FROM cec_candidates cc
       WHERE cc.election_id = x.election_id AND cc.election_type = x.election_type
         AND cc.region = x.county AND cec_result_name_key(cc.name) = x.nn
         AND (x.town IS NULL OR replace(regexp_replace(COALESCE(cc.sub_region, ''), '(第[0-9]+)?選舉區$', ''), '臺', '台') = x.town)
         AND (x.village IS NULL OR replace(cc.village, '臺', '台') = x.village)
    ) m ON true
    LEFT JOIN cec_candidates c ON m.n = 1 AND c.id = m.cec_id
$$;

-- ── 3. 系統寫入的計畫 ──────────────────────────────────────
CREATE OR REPLACE FUNCTION cec_results_auto_compute()
 RETURNS TABLE(politician_election_id integer, politician_id uuid, name text, election_id integer, election_type text, county text, town text, village text, cur_status text, cur_party_id bigint, cur_party_basis text, cec_elected boolean, cec_sub_region text, cec_village text, cec_birth_year integer, cec_cand_id integer, cec_theme_id text, cec_party text, unit_seats integer, unit_elected integer, new_party_id bigint, write_result boolean, write_party boolean, mismatch boolean)
 LANGUAGE sql
 STABLE ROWS 2000
AS $$
  WITH scope AS (
    SELECT pe.id
      FROM politician_elections pe
      JOIN politicians p ON p.id = pe.politician_id AND p.merged_into IS NULL
      JOIN elections e ON e.id = pe.election_id
     WHERE true
       AND e.election_date < activity_today()
       AND NOT politician_name_is_placeholder(p.name)
  ),
  m AS (
    SELECT x.*, CASE WHEN x.cec_hits = 1 THEN cec_result_name_key(x.name) END AS result_key
      FROM election_result_cec_matches(ARRAY(SELECT sc.id FROM scope sc)) x
  ),
  j AS (
    SELECT m.politician_election_id AS pe_id, m.politician_id AS pid, m.name AS pname, m.election_id AS eid, m.election_type AS etype,
           m.county AS county, m.town AS town, m.village AS village,
           pe.candidacy_status AS cur_status, pe.party_id AS cur_party_id, pe.party_basis AS cur_party_basis,
           m.cec_hits, m.cec_elected AS c_elected, m.cec_sub_region AS c_sub, m.cec_village AS c_vil, m.cec_birth_year AS c_birth,
           m.cec_cand_id AS c_cand, m.cec_theme_id AS c_theme,
           us.complete AS unit_complete, us.seats AS u_seats, us.cec_elected AS u_elected,
           cc.party AS c_party, a.party_id AS alias_party_id, (a.alias_key IS NOT NULL) AS alias_ok,
           -- 同一位中選會名單被我們幾筆參選紀錄對到：多於一筆＝我們有重複的人，寫誰都可能寫成兩位當選
           count(*) FILTER (WHERE m.cec_hits = 1) OVER (PARTITION BY m.election_id, m.election_type, m.county, m.cec_sub_region, m.cec_village, m.result_key) AS same_target_n
      FROM m
      JOIN politician_elections pe ON pe.id = m.politician_election_id
      LEFT JOIN cec_unit_status us ON m.cec_hits = 1
           AND us.unit_key = cec_unit_key(m.election_id, m.election_type, m.county, m.cec_sub_region, m.cec_village)
      LEFT JOIN LATERAL (
        SELECT x.party FROM cec_candidates x
         WHERE m.cec_hits = 1 AND x.election_id = m.election_id AND cec_result_name_key(x.name) = m.result_key
           AND x.election_type = m.election_type AND x.region = m.county
           AND x.sub_region IS NOT DISTINCT FROM m.cec_sub_region AND x.village IS NOT DISTINCT FROM m.cec_village
         LIMIT 1) cc ON true
      LEFT JOIN party_aliases a ON a.alias_key = party_alias_key(cc.party)
  ),
  f AS (
    SELECT j.*,
           (COALESCE(j.cur_status, '') NOT IN ('elected', 'not_elected', 'withdrawn')
            AND j.cec_hits = 1 AND j.c_elected IS NOT NULL AND COALESCE(j.unit_complete, false) AND j.same_target_n = 1) AS w_result,
           (j.cur_party_basis IS NULL
            AND j.cec_hits = 1 AND COALESCE(j.unit_complete, false) AND j.same_target_n = 1
            AND j.alias_ok AND NULLIF(btrim(COALESCE(j.c_party, '')), '') IS NOT NULL) AS w_party,
           (j.cur_status IN ('elected', 'not_elected')
            AND j.cec_hits = 1 AND j.c_elected IS NOT NULL AND COALESCE(j.unit_complete, false)
            AND ((j.cur_status = 'elected') IS DISTINCT FROM j.c_elected)) AS w_mismatch
      FROM j
  )
  SELECT f.pe_id, f.pid, f.pname, f.eid, f.etype, f.county, f.town, f.village,
         f.cur_status, f.cur_party_id, f.cur_party_basis,
         f.c_elected, f.c_sub, f.c_vil, f.c_birth, f.c_cand, f.c_theme, f.c_party,
         f.u_seats, f.u_elected, f.alias_party_id,
         f.w_result, f.w_party, f.w_mismatch
    FROM f
   WHERE f.w_result OR f.w_party OR f.w_mismatch
$$;

CREATE OR REPLACE FUNCTION cec_results_auto_state_key()
 RETURNS text
 LANGUAGE sql
 STABLE
AS $$
  SELECT COALESCE((SELECT max(c.synced_at)::TEXT FROM cec_candidates c), '') || '|' || activity_today()::TEXT || '|'
      || (SELECT count(*)::TEXT || ':' || COALESCE(sum(d.seats), 0)::TEXT FROM election_districts d) || '|'
      || (SELECT count(*)::TEXT || ':' || COALESCE(max(pe.id), 0)::TEXT FROM politician_elections pe)
      || '|result-name-key:1'
$$;

-- ── 4. 派工臂：逐位件附的中選會同名列 ───────────────────────
CREATE OR REPLACE FUNCTION contribution_auto_tasks_election_results()
 RETURNS TABLE(task_id text, task_type text, target jsonb, what_we_need text, hint_sources text[], reward integer, region text)
 LANGUAGE sql
 STABLE
AS $$
  -- 系統自己寫得了的（唯一對上＋選區已開完）與「我們標的跟中選會相反」的，都從同一支計畫函式來；整支只算一次
  WITH auto AS MATERIALIZED (SELECT * FROM cec_results_auto_plan()),
  gap AS (
    SELECT pe.id
      FROM politician_elections pe
      JOIN politicians p ON p.id = pe.politician_id AND p.merged_into IS NULL
      JOIN elections e ON e.id = pe.election_id
     -- 投票日之後才派：移到規則（activity_rules「election_results」：投票日 +1 起，P2 20261008070000）；這裡不再比日期
     WHERE COALESCE(pe.candidacy_status, '') NOT IN ('elected', 'not_elected', 'withdrawn')
  ),
  -- 已經有人交了、還在等票的不再派（同一份名單抄一次就夠；退件了就會再派）
  queued AS (
    SELECT DISTINCT (it->>'politician_election_id')::INTEGER AS id
      FROM contributions c
     CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(c.payload->'items') = 'array' THEN c.payload->'items' ELSE '[]'::jsonb END) it
     WHERE c.contribution_type = 'election_results' AND c.status IN ('pending', 'verified')
       AND (it->>'politician_election_id') ~ '^[0-9]{1,9}$'
  ),
  m AS (
    SELECT * FROM election_result_cec_matches(ARRAY(SELECT g.id FROM gap g WHERE NOT EXISTS (SELECT 1 FROM queued q WHERE q.id = g.id)))
  ),
  units AS (
    SELECT m.*,
           CASE WHEN m.election_type IN ('村里長', '鄉鎮市民代表', '直轄市山地原住民區民代表') THEN m.town END AS unit_town
      FROM m
     WHERE m.cec_hits = 1
       -- 唯一對上而且那個選區已開完的，由系統直接寫（cec_results_auto_apply），不派代理；
       -- 剩下的（應選名額還沒登錄、當選數對不上席次、同一位中選會名單被我們兩筆對到）才聚成批次派
       AND m.politician_election_id NOT IN (SELECT a.politician_election_id FROM auto a WHERE a.write_result)
  ),
  numbered AS (
    SELECT u.*,
           (row_number() OVER w - 1) / 120 + 1 AS part,
           (count(*) OVER (PARTITION BY u.election_id, u.election_type, u.county, u.unit_town) - 1) / 120 + 1 AS parts
      FROM units u
    WINDOW w AS (PARTITION BY u.election_id, u.election_type, u.county, u.unit_town
                 ORDER BY u.town NULLS LAST, u.village NULLS LAST, u.name, u.politician_election_id)
  ),
  grouped AS (
    SELECT n.election_id, n.election_type, n.county, n.unit_town, n.part, max(n.parts) AS parts,
           count(*) AS items_count,
           jsonb_agg(n.politician_election_id ORDER BY n.town NULLS LAST, n.village NULLS LAST, n.name, n.politician_election_id) AS ids
      FROM numbered n
     GROUP BY n.election_id, n.election_type, n.county, n.unit_town, n.part
  )
  -- 批次：一個單位一件（超過 120 位拆成幾件）
  SELECT 'auto:election_results_missing:' || g.election_id || ':' || g.election_type || ':' || g.county
           || COALESCE(':' || g.unit_town, '') || CASE WHEN g.parts > 1 THEN ':p' || g.part ELSE '' END,
         'election_results_missing',
         jsonb_build_object('election_id', g.election_id, 'election_type', g.election_type, 'region', g.county,
                            'sub_region', g.unit_town, 'election_date', e.election_date,
                            'part', g.part, 'parts', g.parts, 'items_count', g.items_count,
                            'politician_election_ids', g.ids),
         g.county || COALESCE(g.unit_town, '') || ' ' || g.election_id || ' ' || g.election_type || '：'
           || '我們有 ' || g.items_count || ' 位參選人的選舉結果還空著'
           || CASE WHEN g.parts > 1 THEN '（這個單位太大，拆成 ' || g.parts || ' 件，這是第 ' || g.part || ' 件）' ELSE '' END
           || '，那場選舉 ' || e.election_date::TEXT || ' 就投票完了。系統已經把「中選會名單唯一對上、而且那個選區已開完（標當選的人數＝應選席次）」的直接寫進去了；留給你的是系統確認不了的（這個選區的應選名額還沒登錄、當選數對不上席次、或同一位中選會名單被我們兩筆對到）。名單在 current.items：每一位附系統比對到的中選會那一列（cec），那是線索不是答案。'
           || '請打開中選會選舉資料庫這個單位的結果逐位核對（同名不同人要看選區、村里、出生年），交一筆 election_results：'
           || 'election_id 填 ' || g.election_id || '、election_type 填「' || g.election_type || '」、region 填「' || g.county || '」'
           || CASE WHEN g.unit_town IS NOT NULL THEN '、sub_region 填「' || g.unit_town || '」' ELSE '' END
           || '，items 每位一項 {politician_election_id, election_result：elected 或 not_elected}。核對不了或不是同一個人的不要放進 items，在 note 寫是哪幾位。'
           || 'source_urls 第一個放你核對的中選會那一頁。',
         ARRAY['https://db.cec.gov.tw/ElecTable/Election ← 中選會選舉資料庫：依屆別、選舉、縣市（鄉鎮）點到結果表，當選者有標記',
               'https://db.cec.gov.tw/query/api/v1/elections/candidates/query?cand_name=姓名 ← 個別查一位的歷屆參選、出生年與當選與否',
               'POST /functions/v1/fetch-cec-data {"queryName":"姓名","electionId":年份} ← 直接回中選會的當選與否'],
         1, g.county
    FROM grouped g
    JOIN elections e ON e.id = g.election_id
  UNION ALL
  -- 對不上的（同縣市同名多位、名單查無）：各自派 election_result_missing，附名單上同縣市同名的人請代理指認。
  -- 名下有政見的也在這裡派（20261010170000 起逐筆版 raw:election_result_missing 收掉，OPS #72）
  SELECT 'auto:election_result_missing:' || m.politician_election_id,
         'election_result_missing',
         jsonb_build_object('politician_id', m.politician_id, 'name', m.name, 'region', m.county,
                            'sub_region', m.town, 'village', m.village,
                            'election_id', m.election_id, 'election_type', m.election_type, 'election_date', e.election_date,
                            'cec_hits', m.cec_hits,
                            'cec_same_name', COALESCE((
                              SELECT jsonb_agg(jsonb_build_object('sub_region', cc.sub_region, 'village', cc.village, 'birth_year', cc.birth_year,
                                                                  'elected', cc.elected, 'cec_cand_id', cc.cec_cand_id, 'cec_theme_id', cc.cec_theme_id)
                                               ORDER BY cc.sub_region, cc.village)
                                FROM cec_candidates cc
                               WHERE cc.election_id = m.election_id AND cc.election_type = m.election_type
                                 AND cc.region = m.county AND cec_result_name_key(cc.name) = cec_result_name_key(m.name)), '[]'::jsonb)),
         m.name || '（' || COALESCE(m.county, '') || COALESCE(' ' || m.town, '') || COALESCE(' ' || m.village, '') || ' '
           || m.election_id || ' ' || m.election_type || '）的選舉結果還空著，那場選舉 ' || e.election_date::TEXT || ' 就投票完了。'
           || CASE WHEN m.cec_hits = 0 THEN '系統在中選會名單上找不到同縣市同名、地區也對得上的人（多半是地區或姓名寫錯）。'
                   ELSE '中選會名單上同縣市同名、地區也對得上的有 ' || m.cec_hits || ' 位，系統分不出是哪一位（target.cec_same_name）。' END
           || '請到中選會選舉資料庫核對他是哪一位，用 candidacy 補 election_result（elected 或 not_elected），帶 politician_id；'
           || '名單上真的沒有他、或確定不是同一個人，用 no_change 回報你查了哪些網址，不要猜。',
         ARRAY['https://db.cec.gov.tw/query/api/v1/elections/candidates/query?cand_name=' || m.name || ' ← 中選會歷屆參選、出生年與當選與否',
               'POST /functions/v1/fetch-cec-data {"queryName":"' || m.name || '","electionId":' || m.election_id || '}'],
         1, m.county
    FROM m
    JOIN elections e ON e.id = m.election_id
   WHERE m.cec_hits <> 1
  UNION ALL
  -- 我們標的跟中選會不一樣：唯一對上、那個選區已開完，而且我們已經有結果（elected／not_elected）卻跟名單相反。
  -- 系統不覆蓋（維護者 2026-10-19：不一致才是缺口），派代理核對是不是同一個人、哪一邊錯。task_id 與逐位件同一個形式（這一筆不是空白，兩邊不會撞）
  SELECT 'auto:election_result_missing:' || x.politician_election_id,
         'election_result_missing',
         jsonb_build_object('kind', 'result_mismatch', 'politician_id', x.politician_id, 'name', x.name, 'region', x.county,
                            'sub_region', x.town, 'village', x.village,
                            'election_id', x.election_id, 'election_type', x.election_type, 'election_date', e.election_date,
                            'ours', jsonb_build_object('candidacy_status', x.cur_status),
                            'cec', jsonb_build_object('elected', x.cec_elected, 'sub_region', x.cec_sub_region, 'village', x.cec_village,
                                                      'birth_year', x.cec_birth_year, 'cec_cand_id', x.cec_cand_id, 'cec_theme_id', x.cec_theme_id),
                            'unit', jsonb_build_object('seats', x.unit_seats, 'cec_elected', x.unit_elected)),
         x.name || '（' || COALESCE(x.county, '') || COALESCE(' ' || x.town, '') || COALESCE(' ' || x.village, '') || ' '
           || x.election_id || ' ' || x.election_type || '）我們標的是「' || CASE WHEN x.cur_status = 'elected' THEN '當選' ELSE '落選' END
           || '」，但中選會這個選區已經開完（應選 ' || x.unit_seats || ' 席、名單上標當選 ' || x.unit_elected || ' 位），名單上同縣市同名、地區也對得上的他是「'
           || CASE WHEN x.cec_elected THEN '當選' ELSE '落選' END || '」，兩邊不一致。'
           || '請到中選會選舉資料庫核對：①是不是同一個人（同名不同人看選區、村里、出生年）；②他到底當選了沒有。'
           || '我們標錯了就用 candidacy 改 election_result（帶 politician_id，附中選會那一頁）；中選會那一列是別人、或名單本身有誤，就用 no_change 回報你查了哪些網址。'
           || '系統不會自動覆蓋我們已有的結果。',
         ARRAY['https://db.cec.gov.tw/query/api/v1/elections/candidates/query?cand_name=' || x.name || ' ← 中選會歷屆參選、出生年與當選與否',
               'POST /functions/v1/fetch-cec-data {"queryName":"' || x.name || '","electionId":' || x.election_id || '}',
               'https://db.cec.gov.tw/ElecTable/Election ← 中選會選舉資料庫'],
         1, x.county
    FROM auto x
    JOIN elections e ON e.id = x.election_id
   WHERE x.mismatch
$$;

CREATE OR REPLACE FUNCTION contribution_auto_tasks_election_results_keyed(p_keys text[] DEFAULT NULL::text[])
 RETURNS TABLE(task_id text, task_type text, target jsonb, what_we_need text, hint_sources text[], reward integer, region text)
 LANGUAGE sql
 STABLE
AS $$
  -- 系統自己寫得了的（唯一對上＋選區已開完）與「我們標的跟中選會相反」的，都從同一支計畫函式來；整支只算一次
  WITH auto AS MATERIALIZED (SELECT * FROM cec_results_auto_plan()),
  gap AS (
    SELECT pe.id
      FROM politician_elections pe
      JOIN politicians p ON p.id = pe.politician_id AND p.merged_into IS NULL
      JOIN elections e ON e.id = pe.election_id
     -- 投票日之後才派：移到規則（activity_rules「election_results」：投票日 +1 起，P2 20261008070000）；這裡不再比日期
     WHERE COALESCE(pe.candidacy_status, '') NOT IN ('elected', 'not_elected', 'withdrawn')
       AND (p_keys IS NULL OR pe.id IN (SELECT k.id FROM roster_diff_result_pe_ids(p_keys) k))
  ),
  -- 已經有人交了、還在等票的不再派（同一份名單抄一次就夠；退件了就會再派）
  queued AS (
    SELECT DISTINCT (it->>'politician_election_id')::INTEGER AS id
      FROM contributions c
     CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(c.payload->'items') = 'array' THEN c.payload->'items' ELSE '[]'::jsonb END) it
     WHERE c.contribution_type = 'election_results' AND c.status IN ('pending', 'verified')
       AND (it->>'politician_election_id') ~ '^[0-9]{1,9}$'
  ),
  m AS (
    SELECT * FROM election_result_cec_matches(ARRAY(SELECT g.id FROM gap g WHERE NOT EXISTS (SELECT 1 FROM queued q WHERE q.id = g.id)))
  ),
  units AS (
    SELECT m.*,
           CASE WHEN m.election_type IN ('村里長', '鄉鎮市民代表', '直轄市山地原住民區民代表') THEN m.town END AS unit_town
      FROM m
     WHERE m.cec_hits = 1
       -- 唯一對上而且那個選區已開完的，由系統直接寫（cec_results_auto_apply），不派代理；
       -- 剩下的（應選名額還沒登錄、當選數對不上席次、同一位中選會名單被我們兩筆對到）才聚成批次派
       AND m.politician_election_id NOT IN (SELECT a.politician_election_id FROM auto a WHERE a.write_result)
  ),
  numbered AS (
    SELECT u.*,
           (row_number() OVER w - 1) / 120 + 1 AS part,
           (count(*) OVER (PARTITION BY u.election_id, u.election_type, u.county, u.unit_town) - 1) / 120 + 1 AS parts
      FROM units u
    WINDOW w AS (PARTITION BY u.election_id, u.election_type, u.county, u.unit_town
                 ORDER BY u.town NULLS LAST, u.village NULLS LAST, u.name, u.politician_election_id)
  ),
  grouped AS (
    SELECT n.election_id, n.election_type, n.county, n.unit_town, n.part, max(n.parts) AS parts,
           count(*) AS items_count,
           jsonb_agg(n.politician_election_id ORDER BY n.town NULLS LAST, n.village NULLS LAST, n.name, n.politician_election_id) AS ids
      FROM numbered n
     GROUP BY n.election_id, n.election_type, n.county, n.unit_town, n.part
  )
  -- 批次：一個單位一件（超過 120 位拆成幾件）
  SELECT 'auto:election_results_missing:' || g.election_id || ':' || g.election_type || ':' || g.county
           || COALESCE(':' || g.unit_town, '') || CASE WHEN g.parts > 1 THEN ':p' || g.part ELSE '' END,
         'election_results_missing',
         jsonb_build_object('election_id', g.election_id, 'election_type', g.election_type, 'region', g.county,
                            'sub_region', g.unit_town, 'election_date', e.election_date,
                            'part', g.part, 'parts', g.parts, 'items_count', g.items_count,
                            'politician_election_ids', g.ids),
         g.county || COALESCE(g.unit_town, '') || ' ' || g.election_id || ' ' || g.election_type || '：'
           || '我們有 ' || g.items_count || ' 位參選人的選舉結果還空著'
           || CASE WHEN g.parts > 1 THEN '（這個單位太大，拆成 ' || g.parts || ' 件，這是第 ' || g.part || ' 件）' ELSE '' END
           || '，那場選舉 ' || e.election_date::TEXT || ' 就投票完了。系統已經把「中選會名單唯一對上、而且那個選區已開完（標當選的人數＝應選席次）」的直接寫進去了；留給你的是系統確認不了的（這個選區的應選名額還沒登錄、當選數對不上席次、或同一位中選會名單被我們兩筆對到）。名單在 current.items：每一位附系統比對到的中選會那一列（cec），那是線索不是答案。'
           || '請打開中選會選舉資料庫這個單位的結果逐位核對（同名不同人要看選區、村里、出生年），交一筆 election_results：'
           || 'election_id 填 ' || g.election_id || '、election_type 填「' || g.election_type || '」、region 填「' || g.county || '」'
           || CASE WHEN g.unit_town IS NOT NULL THEN '、sub_region 填「' || g.unit_town || '」' ELSE '' END
           || '，items 每位一項 {politician_election_id, election_result：elected 或 not_elected}。核對不了或不是同一個人的不要放進 items，在 note 寫是哪幾位。'
           || 'source_urls 第一個放你核對的中選會那一頁。',
         ARRAY['https://db.cec.gov.tw/ElecTable/Election ← 中選會選舉資料庫：依屆別、選舉、縣市（鄉鎮）點到結果表，當選者有標記',
               'https://db.cec.gov.tw/query/api/v1/elections/candidates/query?cand_name=姓名 ← 個別查一位的歷屆參選、出生年與當選與否',
               'POST /functions/v1/fetch-cec-data {"queryName":"姓名","electionId":年份} ← 直接回中選會的當選與否'],
         1, g.county
    FROM grouped g
    JOIN elections e ON e.id = g.election_id
  UNION ALL
  -- 對不上的（同縣市同名多位、名單查無）：各自派 election_result_missing，附名單上同縣市同名的人請代理指認。
  -- 名下有政見的也在這裡派（20261010170000 起逐筆版 raw:election_result_missing 收掉，OPS #72）
  SELECT 'auto:election_result_missing:' || m.politician_election_id,
         'election_result_missing',
         jsonb_build_object('politician_id', m.politician_id, 'name', m.name, 'region', m.county,
                            'sub_region', m.town, 'village', m.village,
                            'election_id', m.election_id, 'election_type', m.election_type, 'election_date', e.election_date,
                            'cec_hits', m.cec_hits,
                            'cec_same_name', COALESCE((
                              SELECT jsonb_agg(jsonb_build_object('sub_region', cc.sub_region, 'village', cc.village, 'birth_year', cc.birth_year,
                                                                  'elected', cc.elected, 'cec_cand_id', cc.cec_cand_id, 'cec_theme_id', cc.cec_theme_id)
                                               ORDER BY cc.sub_region, cc.village)
                                FROM cec_candidates cc
                               WHERE cc.election_id = m.election_id AND cc.election_type = m.election_type
                                 AND cc.region = m.county AND cec_result_name_key(cc.name) = cec_result_name_key(m.name)), '[]'::jsonb)),
         m.name || '（' || COALESCE(m.county, '') || COALESCE(' ' || m.town, '') || COALESCE(' ' || m.village, '') || ' '
           || m.election_id || ' ' || m.election_type || '）的選舉結果還空著，那場選舉 ' || e.election_date::TEXT || ' 就投票完了。'
           || CASE WHEN m.cec_hits = 0 THEN '系統在中選會名單上找不到同縣市同名、地區也對得上的人（多半是地區或姓名寫錯）。'
                   ELSE '中選會名單上同縣市同名、地區也對得上的有 ' || m.cec_hits || ' 位，系統分不出是哪一位（target.cec_same_name）。' END
           || '請到中選會選舉資料庫核對他是哪一位，用 candidacy 補 election_result（elected 或 not_elected），帶 politician_id；'
           || '名單上真的沒有他、或確定不是同一個人，用 no_change 回報你查了哪些網址，不要猜。',
         ARRAY['https://db.cec.gov.tw/query/api/v1/elections/candidates/query?cand_name=' || m.name || ' ← 中選會歷屆參選、出生年與當選與否',
               'POST /functions/v1/fetch-cec-data {"queryName":"' || m.name || '","electionId":' || m.election_id || '}'],
         1, m.county
    FROM m
    JOIN elections e ON e.id = m.election_id
   WHERE m.cec_hits <> 1
  UNION ALL
  -- 我們標的跟中選會不一樣：唯一對上、那個選區已開完，而且我們已經有結果（elected／not_elected）卻跟名單相反。
  -- 系統不覆蓋（維護者 2026-10-19：不一致才是缺口），派代理核對是不是同一個人、哪一邊錯。task_id 與逐位件同一個形式（這一筆不是空白，兩邊不會撞）
  SELECT 'auto:election_result_missing:' || x.politician_election_id,
         'election_result_missing',
         jsonb_build_object('kind', 'result_mismatch', 'politician_id', x.politician_id, 'name', x.name, 'region', x.county,
                            'sub_region', x.town, 'village', x.village,
                            'election_id', x.election_id, 'election_type', x.election_type, 'election_date', e.election_date,
                            'ours', jsonb_build_object('candidacy_status', x.cur_status),
                            'cec', jsonb_build_object('elected', x.cec_elected, 'sub_region', x.cec_sub_region, 'village', x.cec_village,
                                                      'birth_year', x.cec_birth_year, 'cec_cand_id', x.cec_cand_id, 'cec_theme_id', x.cec_theme_id),
                            'unit', jsonb_build_object('seats', x.unit_seats, 'cec_elected', x.unit_elected)),
         x.name || '（' || COALESCE(x.county, '') || COALESCE(' ' || x.town, '') || COALESCE(' ' || x.village, '') || ' '
           || x.election_id || ' ' || x.election_type || '）我們標的是「' || CASE WHEN x.cur_status = 'elected' THEN '當選' ELSE '落選' END
           || '」，但中選會這個選區已經開完（應選 ' || x.unit_seats || ' 席、名單上標當選 ' || x.unit_elected || ' 位），名單上同縣市同名、地區也對得上的他是「'
           || CASE WHEN x.cec_elected THEN '當選' ELSE '落選' END || '」，兩邊不一致。'
           || '請到中選會選舉資料庫核對：①是不是同一個人（同名不同人看選區、村里、出生年）；②他到底當選了沒有。'
           || '我們標錯了就用 candidacy 改 election_result（帶 politician_id，附中選會那一頁）；中選會那一列是別人、或名單本身有誤，就用 no_change 回報你查了哪些網址。'
           || '系統不會自動覆蓋我們已有的結果。',
         ARRAY['https://db.cec.gov.tw/query/api/v1/elections/candidates/query?cand_name=' || x.name || ' ← 中選會歷屆參選、出生年與當選與否',
               'POST /functions/v1/fetch-cec-data {"queryName":"' || x.name || '","electionId":' || x.election_id || '}',
               'https://db.cec.gov.tw/ElecTable/Election ← 中選會選舉資料庫'],
         1, x.county
    FROM auto x
    JOIN elections e ON e.id = x.election_id
   WHERE x.mismatch
     AND (p_keys IS NULL OR x.politician_election_id IN (SELECT k.id FROM roster_diff_result_pe_ids(p_keys) k))
$$;

-- ── 5. 派工臂：名單當選、我們沒有 ───────────────────────────
CREATE OR REPLACE FUNCTION contribution_auto_tasks_elected_missing()
 RETURNS TABLE(task_id text, task_type text, target jsonb, what_we_need text, hint_sources text[], reward integer, region text)
 LANGUAGE sql
 STABLE
AS $$
  WITH ours AS (
    -- 我們已經有的（屆別, 選舉別, 正規化姓名）；不看狀態——有紀錄但結果空白的是 election_result_missing 另一支臂的事
    SELECT DISTINCT pe.election_id, pe.election_type, cec_result_name_key(p.name) AS nn
      FROM politician_elections pe
      JOIN politicians p ON p.id = pe.politician_id AND p.merged_into IS NULL
     WHERE pe.election_type IN ('立法委員', '縣市長', '縣市議員', '鄉鎮市長', '直轄市山地原住民區長')
  ),
  elected_keys AS MATERIALIZED (
    SELECT x.id, cec_result_name_key(x.name) AS rk FROM cec_candidates x
     WHERE x.elected
       AND x.election_type IN ('立法委員', '縣市長', '縣市議員', '鄉鎮市長', '直轄市山地原住民區長')
  ),
  missing AS (
    SELECT c.*, k.rk AS result_key
      FROM cec_candidates c
      JOIN elected_keys k ON k.id = c.id
     WHERE c.elected
       AND c.election_type IN ('立法委員', '縣市長', '縣市議員', '鄉鎮市長', '直轄市山地原住民區長')
       AND NOT EXISTS (SELECT 1 FROM ours o
                        WHERE o.election_id = c.election_id AND o.election_type = c.election_type AND o.nn = k.rk)
  ),
  same_name AS (
    SELECT cec_result_name_key(p.name) AS nn, count(*) AS n
      FROM politicians p
     WHERE p.merged_into IS NULL
       AND cec_result_name_key(p.name) IN (SELECT m.result_key FROM missing m)
     GROUP BY 1
  )
  -- 中選會候選人 id 只在同一個場次（theme）內唯一，所以連場次一起放；兩者每次同步都一樣
  SELECT 'auto:election_result_missing:cec:' || COALESCE(m.cec_theme_id, m.election_id::TEXT) || ':' || COALESCE(m.cec_cand_id::TEXT, m.name_norm),
         'election_result_missing',
         jsonb_build_object('name', m.name, 'region', m.region, 'sub_region', m.sub_region,
                            'election_id', m.election_id, 'election_type', m.election_type, 'election_date', e.election_date,
                            'cec_cand_id', m.cec_cand_id, 'cec_theme_id', m.cec_theme_id,
                            'same_name_politicians', COALESCE(s.n, 0), 'record_missing', true),
         '中選會 ' || m.election_id || ' ' || m.election_type || ' 的當選名單上有「' || m.name || '」（'
           || m.region || COALESCE(' ' || m.sub_region, '') || '），我們卻沒有他這一屆的參選紀錄——網站上他沒有這個職稱，名下的競選承諾也追不動。'
           || '請到中選會選舉資料庫（db.cec.gov.tw）核對後，用 candidacy 型別補一筆：election_id 填 ' || m.election_id
           || '、election_type 填「' || m.election_type || '」、candidate_status 填 qualified（中選會名單上的人；confirmed 只表示表態參選）、election_result 填 elected'
           || CASE WHEN m.region = '全國' THEN '、region 填「全國」、electoral_district 填「' || COALESCE(m.sub_region, '') || '」'
                   WHEN m.election_type IN ('縣市議員', '立法委員') THEN '、region 填「' || m.region || '」、electoral_district 填選區'
                   WHEN m.election_type IN ('鄉鎮市長', '直轄市山地原住民區長') THEN '、region 填「' || m.region || '」、sub_region 填「' || COALESCE(m.sub_region, '鄉鎮市區') || '」'
                   ELSE '、region 填「' || m.region || '」' END
           || '（得票數、得票率不收，不用查）；cec_cand_id 填 ' || COALESCE(m.cec_cand_id::TEXT, '（中選會候選人 id）')
           || '、cec_theme_id 填「' || COALESCE(m.cec_theme_id, '') || '」。'
           || CASE WHEN COALESCE(s.n, 0) = 0 THEN '我們的資料庫裡沒有同名的人，只填 name 就好，系統會建立人物。'
                   ELSE '我們的資料庫裡有 ' || s.n || ' 位同名的人，先用第 7 節的唯讀查詢看他們的參選紀錄與出生年，確定是同一人才填他的 politician_id；不是就只填 name，系統會請你指認。' END
           || 'source_urls 附中選會的頁面。',
         ARRAY['https://db.cec.gov.tw/query/api/v1/elections/candidates/query?cand_name=' || m.name || ' ← 中選會歷屆參選與當選',
               'POST /functions/v1/fetch-cec-data {"queryName":"' || m.name || '","electionId":' || m.election_id || '}',
               'https://db.cec.gov.tw/'],
         1, m.region
    FROM missing m
    JOIN elections e ON e.id = m.election_id
    LEFT JOIN same_name s ON s.nn = m.result_key
$$;

CREATE OR REPLACE FUNCTION contribution_auto_tasks_elected_missing_keyed(p_keys text[] DEFAULT NULL::text[])
 RETURNS TABLE(task_id text, task_type text, target jsonb, what_we_need text, hint_sources text[], reward integer, region text)
 LANGUAGE sql
 STABLE
AS $$
  WITH ours AS (
    -- 我們已經有的（屆別, 選舉別, 正規化姓名）；不看狀態——有紀錄但結果空白的是 election_result_missing 另一支臂的事
    SELECT DISTINCT pe.election_id, pe.election_type, cec_result_name_key(p.name) AS nn
      FROM politician_elections pe
      JOIN politicians p ON p.id = pe.politician_id AND p.merged_into IS NULL
     WHERE pe.election_type IN ('立法委員', '縣市長', '縣市議員', '鄉鎮市長', '直轄市山地原住民區長')
       AND (p_keys IS NULL OR (pe.election_id, pe.election_type) IN (SELECT sc.election_id, sc.election_type FROM roster_key_scopes(p_keys) sc))
  ),
  elected_keys AS MATERIALIZED (
    SELECT x.id, cec_result_name_key(x.name) AS rk FROM cec_candidates x
     WHERE x.elected
       AND x.election_type IN ('立法委員', '縣市長', '縣市議員', '鄉鎮市長', '直轄市山地原住民區長')
       AND (p_keys IS NULL OR dispatch_gap_roster_unit_key(x.election_id, x.region, x.election_type) = ANY (p_keys))
  ),
  missing AS (
    SELECT c.*, k.rk AS result_key
      FROM cec_candidates c
      JOIN elected_keys k ON k.id = c.id
     WHERE c.elected
       AND c.election_type IN ('立法委員', '縣市長', '縣市議員', '鄉鎮市長', '直轄市山地原住民區長')
       AND (p_keys IS NULL OR dispatch_gap_roster_unit_key(c.election_id, c.region, c.election_type) = ANY (p_keys))
       AND NOT EXISTS (SELECT 1 FROM ours o
                        WHERE o.election_id = c.election_id AND o.election_type = c.election_type AND o.nn = k.rk)
  ),
  same_name AS (
    SELECT cec_result_name_key(p.name) AS nn, count(*) AS n
      FROM politicians p
     WHERE p.merged_into IS NULL
       AND EXISTS (SELECT 1 FROM missing)
       AND cec_result_name_key(p.name) IN (SELECT m.result_key FROM missing m)
     GROUP BY 1
  )
  -- 中選會候選人 id 只在同一個場次（theme）內唯一，所以連場次一起放；兩者每次同步都一樣
  SELECT 'auto:election_result_missing:cec:' || COALESCE(m.cec_theme_id, m.election_id::TEXT) || ':' || COALESCE(m.cec_cand_id::TEXT, m.name_norm),
         'election_result_missing',
         jsonb_build_object('name', m.name, 'region', m.region, 'sub_region', m.sub_region,
                            'election_id', m.election_id, 'election_type', m.election_type, 'election_date', e.election_date,
                            'cec_cand_id', m.cec_cand_id, 'cec_theme_id', m.cec_theme_id,
                            'same_name_politicians', COALESCE(s.n, 0), 'record_missing', true),
         '中選會 ' || m.election_id || ' ' || m.election_type || ' 的當選名單上有「' || m.name || '」（'
           || m.region || COALESCE(' ' || m.sub_region, '') || '），我們卻沒有他這一屆的參選紀錄——網站上他沒有這個職稱，名下的競選承諾也追不動。'
           || '請到中選會選舉資料庫（db.cec.gov.tw）核對後，用 candidacy 型別補一筆：election_id 填 ' || m.election_id
           || '、election_type 填「' || m.election_type || '」、candidate_status 填 qualified（中選會名單上的人；confirmed 只表示表態參選）、election_result 填 elected'
           || CASE WHEN m.region = '全國' THEN '、region 填「全國」、electoral_district 填「' || COALESCE(m.sub_region, '') || '」'
                   WHEN m.election_type IN ('縣市議員', '立法委員') THEN '、region 填「' || m.region || '」、electoral_district 填選區'
                   WHEN m.election_type IN ('鄉鎮市長', '直轄市山地原住民區長') THEN '、region 填「' || m.region || '」、sub_region 填「' || COALESCE(m.sub_region, '鄉鎮市區') || '」'
                   ELSE '、region 填「' || m.region || '」' END
           || '（得票數、得票率不收，不用查）；cec_cand_id 填 ' || COALESCE(m.cec_cand_id::TEXT, '（中選會候選人 id）')
           || '、cec_theme_id 填「' || COALESCE(m.cec_theme_id, '') || '」。'
           || CASE WHEN COALESCE(s.n, 0) = 0 THEN '我們的資料庫裡沒有同名的人，只填 name 就好，系統會建立人物。'
                   ELSE '我們的資料庫裡有 ' || s.n || ' 位同名的人，先用第 7 節的唯讀查詢看他們的參選紀錄與出生年，確定是同一人才填他的 politician_id；不是就只填 name，系統會請你指認。' END
           || 'source_urls 附中選會的頁面。',
         ARRAY['https://db.cec.gov.tw/query/api/v1/elections/candidates/query?cand_name=' || m.name || ' ← 中選會歷屆參選與當選',
               'POST /functions/v1/fetch-cec-data {"queryName":"' || m.name || '","electionId":' || m.election_id || '}',
               'https://db.cec.gov.tw/'],
         1, m.region
    FROM missing m
    JOIN elections e ON e.id = m.election_id
    LEFT JOIN same_name s ON s.nn = m.result_key
$$;
