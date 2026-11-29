-- duplicate_policy 臂收緊：同人、同屆、同分類、標題正規化後相似（trigram >= 0.8）至少一組才開題。
--
-- 為什麼：11-29 一天 4,269 件 duplicate_policy 回 no_change、91% 第一次查就「不重複」、note 多為空，池 9,063 件。
-- 原條件只看「這個人有 2 筆以上未移除政見、清單指紋沒被查過」，政見條數一夠多就開題，
-- 但同人的政見絕大多數是不同主題，代理逐組比對只是燒額度。
--
-- 新條件（只動臂的篩選，task_id、target、what_we_need、指紋與落庫端一個字不動）：
--   ① 同一個人、同一屆（election_id，NULL 與 NULL 視為同一組）、同一分類（category）的兩筆未移除政見；
--   ② 兩筆標題各自「正規化」後（臺→台、去縣市與鄉鎮市區名、去所有非中英文字元〔數字、標點、空白〕、去中文數字）
--      pg_trgm similarity >= 0.8，且兩邊正規化後都至少 4 字（避免整句被地名與數字吃光後空對空）；
--   ③ 沿用清單指紋排除：policy_dupe_reviews 記著「這份清單已逐組比對過、沒有重複」，指紋沒變就不再派。
--      （不另做逐組排除：review 表沒有組別欄位，指紋變了表示清單動過，重新問一次是舊行為。）
--
-- 刻意的取捨：只抓「標題只差地名、數字、標點」的重複。換句話說的重複（「加速都市更新」vs「都更5夠力」，
-- trigram 遠低於 0.8）不再由系統開題——這是維護者要的收緊方向（池 9,063 件、91% 查無）；
-- 這類重複仍會在同一個人被別的任務（legacy_audit、policy_validity）或代理自己發現時走 removal。
--
-- pg_trgm 在 20260912000004 就已啟用（find_similar_policies），本支不新增 extension。
-- 地名清單讀 regions（縣市與鄉鎮市區名，不含村里）；整支函式一次查一遍、不是逐筆。
--
-- 回滾：重貼 20260921000004 第 3 節的 contribution_auto_tasks_policy_dup()，DROP policy_title_norm。

CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- 標題正規化：p_place_re 是「地名|地名|…」的正規表示式（空值＝不去地名）
CREATE OR REPLACE FUNCTION policy_title_norm(p_title TEXT, p_place_re TEXT) RETURNS TEXT
LANGUAGE sql IMMUTABLE AS $$
  SELECT regexp_replace(
           CASE WHEN p_place_re IS NULL OR p_place_re = '' THEN replace(p_title, '臺', '台')
                ELSE regexp_replace(replace(p_title, '臺', '台'), p_place_re, '', 'g') END,
           '[^一-龥a-zA-Z]|[零一二三四五六七八九十百千萬億]', '', 'g')
$$;
COMMENT ON FUNCTION policy_title_norm IS '政見標題正規化（臺→台、去地名、去數字標點空白與中文數字），給重複政見清查比相似度用';

CREATE OR REPLACE FUNCTION contribution_auto_tasks_policy_dup()
RETURNS TABLE (task_id TEXT, task_type TEXT, target JSONB, what_we_need TEXT, hint_sources TEXT[], reward INTEGER, region TEXT)
LANGUAGE sql STABLE
SET enable_nestloop = off  -- 標題自連接要走雜湊連接；CTE 沒統計時 planner 會選巢狀迴圈、同人同屆同類的鍵變成逐對過濾（PGlite 實測 3,600 萬次比對）。之後再 CREATE OR REPLACE 要保留
AS $fn$
  WITH place AS (
    SELECT string_agg(n, '|' ORDER BY length(n) DESC, n) AS re
    FROM (
      SELECT DISTINCT n FROM (
        SELECT replace(x, '臺', '台') AS n FROM regions r, LATERAL (VALUES (r.region), (r.sub_region)) v(x) WHERE x ~ '^[一-龥]{2,}$'
        UNION
        SELECT regexp_replace(replace(r.region, '臺', '台'), '[縣市]$', '') FROM regions r WHERE r.region ~ '^[一-龥]{3,}[縣市]$'
      ) q WHERE length(n) >= 2
    ) s
  ),
  ours AS (
    SELECT p.id, p.name, p.region, COUNT(pl.id) AS n
    FROM politicians p
    JOIN policies pl ON pl.politician_id = p.id AND pl.removed_at IS NULL
    WHERE p.merged_into IS NULL
    GROUP BY p.id, p.name, p.region
    HAVING COUNT(pl.id) >= 2
  ),
  -- 同人同屆同分類至少 2 筆才有可比的組；其餘政見連正規化都不用做（多數人的政見分散在不同分類）
  grp AS (
    SELECT pl.politician_id, COALESCE(pl.election_id, -1) AS eid, pl.category
    FROM policies pl
    WHERE pl.removed_at IS NULL AND pl.politician_id IN (SELECT o.id FROM ours o)
    GROUP BY pl.politician_id, COALESCE(pl.election_id, -1), pl.category
    HAVING COUNT(*) >= 2
  ),
  normed AS (
    SELECT pl.id, pl.politician_id, g.eid, g.category,
           policy_title_norm(pl.title, (SELECT re FROM place)) AS t
    FROM policies pl
    JOIN grp g ON g.politician_id = pl.politician_id AND g.eid = COALESCE(pl.election_id, -1) AND g.category = pl.category
    WHERE pl.removed_at IS NULL
  ),
  similar_people AS (
    SELECT DISTINCT a.politician_id
    FROM normed a
    JOIN normed b ON b.politician_id = a.politician_id AND b.eid = a.eid AND b.category = a.category AND b.id > a.id
    WHERE length(a.t) >= 4 AND length(b.t) >= 4 AND similarity(a.t, b.t) >= 0.8
  ),
  -- 清單指紋要掃整份清單、比較貴：只對有相似組的人算（舊版對每個有 2 筆以上政見的人都算）
  hit AS (
    SELECT o.id, o.name, o.region, o.n, policy_list_fingerprint(o.id) AS fp
    FROM ours o
    WHERE o.id IN (SELECT sp.politician_id FROM similar_people sp)
  )
  SELECT 'auto:duplicate_policy:' || o.id || ':' || o.fp, 'duplicate_policy',
         jsonb_build_object('politician_id', o.id, 'name', o.name, 'region', o.region, 'policies_count', o.n, 'fingerprint', o.fp),
         '「' || o.name || '」名下有 ' || o.n || ' 筆政見。請把 item.current.policies 整份看過一遍，找出「同一個承諾被記成兩筆」的組合。'
           || '判準：換句話說講同一件事＝重複；同一個主題但標的不同（不同醫院、不同路線、不同補助對象）＝不是重複，'
           || '一篇報導的「N 大政見」本來就該拆成 N 筆，那不是重複。空泛的一筆（「加速都市更新」）碰上具體的一筆'
           || '（「都更5夠力：府級委員會、危老容積2倍」）而且講的是同一件事，就是重複。'
           || '找到重複 → 保留具體、可查核的那筆，對空泛的那筆提 removal（target_table=policies、target_id＝要移除的那筆，'
           || 'reason 要寫「與 <保留的 policy_id> 是同一個承諾」並說明為什麼保留另一筆）；'
           || '若具體資訊只有要移除的那筆才有，先用 correction 把它補進保留的那筆，再提 removal。'
           || '沒有重複 → 用 no_change 帶這個 task_id 回報，note 要列出你實際比對過哪幾組（只寫「沒有重複」不算查過）。',
         ARRAY['item.current.policies 就是清單本身，不用另外查', '兩筆的 source_url：打開來看是不是同一場發表、同一個承諾', 'policy-tw.web.app/politician/<politician_id> 是這個人的頁面'],
         2, o.region
  FROM hit o
  WHERE NOT EXISTS (
      SELECT 1 FROM policy_dupe_reviews r WHERE r.politician_id = o.id AND r.fingerprint = o.fp
    )
$fn$;
COMMENT ON FUNCTION contribution_auto_tasks_policy_dup IS '同人同屆同分類有標題正規化後相似（trigram>=0.8）的兩筆政見、而且目前這份清單還沒人逐組比對過的人 → duplicate_policy 任務（重複提 removal、沒有提 no_change）';
