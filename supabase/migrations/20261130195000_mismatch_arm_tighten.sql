-- 屆別不符（policy_election_mismatch，臂 mismatch）收緊：AI 判斷來源加「公報年份＝所掛屆別就不開題」＋「查了沒改」冷卻 5／10 改 30／60／120（2026-11-30）
--
-- 起因（查因報告 policy-ops docs/2026-11-30-屆別不符派工臂查因.md）：池 1,049 列裡 971 列只因 AI 判斷（把握 ≥0.8 覺得屆別比較像另一屆）開題，
--   其中約 947 列的主要出處就是選舉公報、公報年份＝所掛屆別，屆別本來就對；11-28 起兩天 388 件交件 99% 回 no_change。
--   「查了沒改」冷卻只有 5、10 天，每列約要重查 3 次。
--
-- 兩件事，各自可回滾：
--   ① by_jev 來源加條件：政見的主要出處（source_refs role='primary'）是選舉公報（source_doc_kind＝election_bulletin），
--      且網址裡的民國年資料夾（'/115/'、'/111年'，百分比編碼的 '年' 也認）＝所掛那一屆 elections.bulletin_dir，就不開題。
--      取不到公報年份（沒公報出處、elections 沒填 bulletin_dir）的政見行為不變。其他四個來源（by_date／by_future／by_no_candidacy／by_not_elected）一個字不動；
--      輸出欄位、task_id、target、說明一個字不動（同一列留著時 payload 與舊版逐字相同，不會觸發大量 changed）。
--      動兩支函式：整表版 contribution_auto_tasks_mismatch()（reconcile 與 seed 的比對基準）與按鍵版 dispatch_gap_recompute_mismatch(text[])（觸發器重算），兩支同一條件。
--      臂 mismatch 已是 live：函式改完當場對這支臂做一次整臂對齊（dispatch_gap_reconcile_arm(…, true, 'reconcile', '0 seconds')），常駐缺口表當場縮到新條件的結果；
--      對不齊就整支回滾。派工輸出變少（池約 1,049 → 約 100），每日呼叫量變化 0。
--   ② task_check_ladder_settings 的 confirmed（查了沒改）由 5／10 改成 30／60／120，與 not_found 一致（階梯結案仍是第 4 次）。
--      **全域設定、所有臂一起變**（設定表只分 outcome 不分臂）；既有的 confirmed 查核也依新天數重算冷卻。TS 端 CHECK_LADDER_DAYS.confirmed 同步。
--
-- 守門：mismatch-arm-tighten.test.ts（PGlite 載入本檔函式本體）、confirmed-direct.test.ts A1。
--
-- 回滾（各自獨立）：
--   ①：重貼 20261011380000_mismatch_candidacy_sources.sql 的 contribution_auto_tasks_mismatch() 與 20261126193000_dispatch_gaps_phase1a.sql 的 dispatch_gap_recompute_mismatch(text[])（兩支本檔把條件拿掉的版本），
--      再 SELECT dispatch_gap_reconcile_arm('mismatch', true, 'reconcile', '0 seconds')（被擋掉的列會回到池裡）。
--   ②：UPDATE task_check_ladder_settings SET days = ARRAY[5, 10] WHERE outcome = 'confirmed'；並把 TS CHECK_LADDER_DAYS.confirmed 與 confirmed-direct.test.ts A1 改回 [5, 10]。
SET LOCAL lock_timeout = '10s';

CREATE OR REPLACE FUNCTION contribution_auto_tasks_mismatch()
 RETURNS TABLE(task_id text, task_type text, target jsonb, what_we_need text, hint_sources text[], reward integer, region text)
 LANGUAGE sql
 STABLE
AS $function$
  WITH jev AS (
    SELECT DISTINCT ON (j.subject_id) j.subject_id, j.choice, j.probability
    FROM jev_decisions j
    WHERE j.subject_type = 'policy' AND j.question = 'election'
    ORDER BY j.subject_id, j.asked_at DESC
  ),
  by_date AS (
    SELECT pl.id
    FROM policies pl
    JOIN politicians p ON p.id = pl.politician_id
    JOIN elections e ON e.id = pl.election_id
    WHERE pl.removed_at IS NULL
      AND pl.proposed_date IS NOT NULL
      AND pl.proposed_date > e.election_date
      -- 2026-09-22 #5：當選者任內提出的施政掛在當選那一屆是對的
      AND NOT EXISTS (
        SELECT 1 FROM politician_elections pe
        WHERE pe.politician_id = p.id AND pe.election_id = pl.election_id AND pe.candidacy_status = 'elected'
      )
  ),
  by_jev AS (
    SELECT pl.id
    FROM policies pl
    JOIN jev ON jev.subject_id = pl.id::TEXT
    WHERE pl.removed_at IS NULL
      AND pl.election_id IS NOT NULL
      AND jev.choice ~ '^\d{4}$'
      AND jev.choice <> pl.election_id::TEXT
      AND jev.probability >= 0.8
      -- 2026-11-30：主要出處是選舉公報、且公報年份（網址裡的民國年資料夾）＝所掛屆別的政見，屆別本來就對，AI 猜錯，不開題。
      -- 只擋這一個來源（by_date／by_future／by_no_candidacy／by_not_elected 不受影響）；公報年份取自 elections.bulletin_dir（111／113／115）
      AND NOT EXISTS (
        SELECT 1
        FROM elections be
        JOIN source_refs sr ON sr.target_table = 'policies' AND sr.target_id = pl.id::TEXT AND sr.role = 'primary'
        JOIN sources so ON so.id = sr.source_id
        WHERE be.id = pl.election_id
          AND be.bulletin_dir ~ '^\d{3}$'
          AND source_doc_kind(so.url) = 'election_bulletin'
          AND (strpos(so.url, '/' || be.bulletin_dir || '/') > 0
               OR strpos(so.url, '/' || be.bulletin_dir || '年') > 0
               OR strpos(so.url, '/' || be.bulletin_dir || '%E5%B9%B4') > 0)
      )
  ),
  -- 2026-10-13：任內施政（status 不是 Campaign Pledge）掛在還沒投票的選舉。by_date 抓不到（提出日期早於未來的投票日），
  -- 而它正是 by_date 的任務被答反的結果：蔣萬安的營養午餐免費被 correction 從 2022 改成 2026，人物頁就把它列進「過往政績」、標成 2026 年大選
  by_future AS (
    SELECT pl.id
    FROM policies pl
    JOIN elections e ON e.id = pl.election_id
    WHERE pl.removed_at IS NULL
      AND pl.status <> 'Campaign Pledge'
      AND e.election_date > activity_today()
  ),
  -- 2026-10-14：屆別跟參選紀錄對不上的兩種。競選承諾掛在他沒有參選紀錄的那一屆；任內施政（已投票的那屆）掛在他沒當選的那一屆
  by_no_candidacy AS (
    SELECT pl.id
    FROM policies pl
    WHERE pl.removed_at IS NULL
      AND pl.status = 'Campaign Pledge'
      AND pl.election_id IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM politician_elections pe WHERE pe.politician_id = pl.politician_id AND pe.election_id = pl.election_id)
  ),
  by_not_elected AS (
    SELECT pl.id
    FROM policies pl
    JOIN elections e ON e.id = pl.election_id
    WHERE pl.removed_at IS NULL
      AND pl.status <> 'Campaign Pledge'
      AND e.election_date <= activity_today()
      AND NOT EXISTS (SELECT 1 FROM politician_elections pe WHERE pe.politician_id = pl.politician_id AND pe.election_id = pl.election_id AND pe.candidacy_status = 'elected')
  ),
  ids AS (SELECT id FROM by_date UNION SELECT id FROM by_jev UNION SELECT id FROM by_future UNION SELECT id FROM by_no_candidacy UNION SELECT id FROM by_not_elected)
  SELECT 'auto:policy_election_mismatch:' || pl.id AS task_id, 'policy_election_mismatch' AS task_type,
         jsonb_build_object('policy_id', pl.id, 'policy_title', pl.title, 'politician_id', p.id, 'name', p.name, 'region', p.region,
                            'status', pl.status::TEXT, 'proposed_date', pl.proposed_date, 'election_id', pl.election_id, 'election_date', e.election_date, 'source_url', policy_primary_url(pl.id),
                            'system_guess', CASE WHEN jev.choice ~ '^\d{4}$' AND jev.choice <> pl.election_id::TEXT AND jev.probability >= 0.8
                                                 THEN jsonb_build_object('election_id', jev.choice::INTEGER, 'probability', round(jev.probability::NUMERIC, 2)) END)
           -- 只有新來源的列多 kind，原有的 target 一個字不變（seed 不會因此重寫既有派工列）
           || CASE WHEN pl.status <> 'Campaign Pledge' AND e.election_date > activity_today() THEN jsonb_build_object('kind', 'in_office_future')
                   WHEN nc.id IS NOT NULL THEN jsonb_build_object('kind', 'pledge_no_candidacy')
                   WHEN ne.id IS NOT NULL THEN jsonb_build_object('kind', 'in_office_not_elected')
                   ELSE '{}'::jsonb END AS target,
         CASE WHEN pl.status <> 'Campaign Pledge' AND e.election_date > activity_today() THEN
           '政見「' || pl.title || '」（' || p.name || '）狀態是 ' || pl.status::TEXT || '（任內施政或已在推動），卻掛在 ' || e.election_date::TEXT
           || ' 才投票、還沒舉行的那場選舉，人物頁會把它當成過往政績、標成那場選舉。請打開來源確認：'
           || '它是任內宣布的施政 → 用 correction 把 policies.election_id 改成他這一任當選的那屆（已經投過票的那場；參選紀錄看 /next 的 current.elections）；'
           || '它其實是這次選舉的競選承諾 → 用 correction 把 policies.status 改成 Campaign Pledge；'
           || '分不出來就用 no_change 回報你查了什麼。提出日期晚於當選那屆的投票日是任內施政的正常情形，不是屆別錯了。'
         WHEN nc.id IS NOT NULL THEN
           '政見「' || pl.title || '」（' || p.name || '）是競選承諾、掛在 ' || pl.election_id || ' 那一屆，但我們沒有他參選那一屆的紀錄（參選紀錄看 /next 的 current.elections）。請打開來源確認：'
           || '他其實是在別屆提的 → 用 correction 把 policies.election_id 改成他參選的那一屆；'
           || '他確實參選了那一屆、只是我們缺參選紀錄 → 交 candidacy 補上那一屆的參選紀錄（附中選會或報導），這筆政見不用改；'
           || '它不是競選承諾而是任內施政 → 用 correction 把 status 改成 Proposed、election_id 改成他當選的那屆；分不出來用 no_change。'
         WHEN ne.id IS NOT NULL THEN
           '政見「' || pl.title || '」（' || p.name || '）狀態是 ' || pl.status::TEXT || '（任內施政或已在推動），掛在 ' || pl.election_id
           || ' 那一屆，但我們的參選紀錄沒有他在那一屆當選。任內施政要掛在他當選的那屆。請打開來源確認：'
           || '他當選的是別屆 → 用 correction 把 policies.election_id 改成那一屆；他確實在那一屆當選、只是紀錄缺或錯 → 交 candidacy 補正那一屆的參選紀錄；'
           || '它其實是那一屆的競選承諾 → 用 correction 把 status 改成 Campaign Pledge；'
           || '他沒有公職、這件事是他當議員候選人時的主張或倡議 → 改成那一次參選的競選承諾（status Campaign Pledge、election_id 填那次）；分不出來用 no_change。'
         ELSE
         '政見「' || pl.title || '」（' || p.name || '）標的是 ' || pl.election_id || ' 那一屆，'
           || CASE WHEN pl.proposed_date IS NOT NULL AND pl.proposed_date > e.election_date
                   THEN '但提出日期 ' || pl.proposed_date::TEXT || ' 晚於那場選舉的投票日 ' || e.election_date::TEXT || '，兩者對不上。'
                   ELSE '但系統依政見內容判斷比較像 ' || jev.choice || ' 那一屆（把握 ' || round(jev.probability::NUMERIC * 100) || '%，只是線索，不是答案）。' END
           || '請打開來源確認：這是哪一場選舉的承諾（或哪個任期內的施政）？'
           || '屆別標錯 → 用 correction 把 policies.election_id 改成正確年份；提出日期填錯 → 用 correction 改 policies.proposed_date（來源有寫日期才改，沒有就清空）。'
           || '判斷依據是來源本身；原本的屆別其實是對的、或分不出來，就用 no_change 回報你查了什麼。'
           || '任內施政不要改掛到還沒投票的選舉（伺服器會擋）。' END AS what_we_need,
         ARRAY['政見本身的 source_url', 'cec.gov.tw 選舉公報', '候選人官網政見頁'] AS hint_sources, 1 AS reward, p.region AS region
  FROM ids
  JOIN policies pl ON pl.id = ids.id
  JOIN politicians p ON p.id = pl.politician_id
  JOIN elections e ON e.id = pl.election_id
  LEFT JOIN jev ON jev.subject_id = pl.id::TEXT
  LEFT JOIN by_no_candidacy nc ON nc.id = pl.id
  LEFT JOIN by_not_elected ne ON ne.id = pl.id
$function$;

CREATE OR REPLACE FUNCTION dispatch_gap_recompute_mismatch(p_keys TEXT[])
 RETURNS TABLE(task_id text, task_type text, target jsonb, what_we_need text, hint_sources text[], reward integer, region text)
 LANGUAGE sql
 STABLE
AS $function$
  WITH kk AS MATERIALIZED (
    -- 鍵過濾用：這批政見的 id
    SELECT substr(k, 8)::UUID AS id FROM unnest(p_keys) k WHERE k ~ '^policy:[0-9a-fA-F-]{36}$'
  ),
  jev AS (
    SELECT DISTINCT ON (j.subject_id) j.subject_id, j.choice, j.probability
    FROM jev_decisions j
    WHERE j.subject_type = 'policy' AND j.question = 'election'
      AND j.subject_id IN (SELECT kk.id::TEXT FROM kk)
    ORDER BY j.subject_id, j.asked_at DESC
  ),
  by_date AS (
    SELECT pl.id
    FROM policies pl
    JOIN politicians p ON p.id = pl.politician_id
    JOIN elections e ON e.id = pl.election_id
    WHERE pl.removed_at IS NULL
      AND pl.id IN (SELECT kk.id FROM kk)
      AND pl.proposed_date IS NOT NULL
      AND pl.proposed_date > e.election_date
      -- 2026-09-22 #5：當選者任內提出的施政掛在當選那一屆是對的
      AND NOT EXISTS (
        SELECT 1 FROM politician_elections pe
        WHERE pe.politician_id = p.id AND pe.election_id = pl.election_id AND pe.candidacy_status = 'elected'
      )
  ),
  by_jev AS (
    SELECT pl.id
    FROM policies pl
    JOIN jev ON jev.subject_id = pl.id::TEXT
    WHERE pl.removed_at IS NULL
      AND pl.id IN (SELECT kk.id FROM kk)
      AND pl.election_id IS NOT NULL
      AND jev.choice ~ '^\d{4}$'
      AND jev.choice <> pl.election_id::TEXT
      AND jev.probability >= 0.8
      -- 2026-11-30：主要出處是選舉公報、且公報年份（網址裡的民國年資料夾）＝所掛屆別的政見，屆別本來就對，AI 猜錯，不開題。
      -- 只擋這一個來源（by_date／by_future／by_no_candidacy／by_not_elected 不受影響）；公報年份取自 elections.bulletin_dir（111／113／115）
      AND NOT EXISTS (
        SELECT 1
        FROM elections be
        JOIN source_refs sr ON sr.target_table = 'policies' AND sr.target_id = pl.id::TEXT AND sr.role = 'primary'
        JOIN sources so ON so.id = sr.source_id
        WHERE be.id = pl.election_id
          AND be.bulletin_dir ~ '^\d{3}$'
          AND source_doc_kind(so.url) = 'election_bulletin'
          AND (strpos(so.url, '/' || be.bulletin_dir || '/') > 0
               OR strpos(so.url, '/' || be.bulletin_dir || '年') > 0
               OR strpos(so.url, '/' || be.bulletin_dir || '%E5%B9%B4') > 0)
      )
  ),
  by_future AS (
    SELECT pl.id
    FROM policies pl
    JOIN elections e ON e.id = pl.election_id
    WHERE pl.removed_at IS NULL
      AND pl.id IN (SELECT kk.id FROM kk)
      AND pl.status <> 'Campaign Pledge'
      AND e.election_date > activity_today()
  ),
  by_no_candidacy AS (
    SELECT pl.id
    FROM policies pl
    WHERE pl.removed_at IS NULL
      AND pl.id IN (SELECT kk.id FROM kk)
      AND pl.status = 'Campaign Pledge'
      AND pl.election_id IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM politician_elections pe WHERE pe.politician_id = pl.politician_id AND pe.election_id = pl.election_id)
  ),
  by_not_elected AS (
    SELECT pl.id
    FROM policies pl
    JOIN elections e ON e.id = pl.election_id
    WHERE pl.removed_at IS NULL
      AND pl.id IN (SELECT kk.id FROM kk)
      AND pl.status <> 'Campaign Pledge'
      AND e.election_date <= activity_today()
      AND NOT EXISTS (SELECT 1 FROM politician_elections pe WHERE pe.politician_id = pl.politician_id AND pe.election_id = pl.election_id AND pe.candidacy_status = 'elected')
  ),
  ids AS (SELECT id FROM by_date UNION SELECT id FROM by_jev UNION SELECT id FROM by_future UNION SELECT id FROM by_no_candidacy UNION SELECT id FROM by_not_elected)
  SELECT 'auto:policy_election_mismatch:' || pl.id AS task_id, 'policy_election_mismatch' AS task_type,
         jsonb_build_object('policy_id', pl.id, 'policy_title', pl.title, 'politician_id', p.id, 'name', p.name, 'region', p.region,
                            'status', pl.status::TEXT, 'proposed_date', pl.proposed_date, 'election_id', pl.election_id, 'election_date', e.election_date, 'source_url', policy_primary_url(pl.id),
                            'system_guess', CASE WHEN jev.choice ~ '^\d{4}$' AND jev.choice <> pl.election_id::TEXT AND jev.probability >= 0.8
                                                 THEN jsonb_build_object('election_id', jev.choice::INTEGER, 'probability', round(jev.probability::NUMERIC, 2)) END)
           -- 只有新來源的列多 kind，原有的 target 一個字不變（seed 不會因此重寫既有派工列）
           || CASE WHEN pl.status <> 'Campaign Pledge' AND e.election_date > activity_today() THEN jsonb_build_object('kind', 'in_office_future')
                   WHEN nc.id IS NOT NULL THEN jsonb_build_object('kind', 'pledge_no_candidacy')
                   WHEN ne.id IS NOT NULL THEN jsonb_build_object('kind', 'in_office_not_elected')
                   ELSE '{}'::jsonb END AS target,
         CASE WHEN pl.status <> 'Campaign Pledge' AND e.election_date > activity_today() THEN
           '政見「' || pl.title || '」（' || p.name || '）狀態是 ' || pl.status::TEXT || '（任內施政或已在推動），卻掛在 ' || e.election_date::TEXT
           || ' 才投票、還沒舉行的那場選舉，人物頁會把它當成過往政績、標成那場選舉。請打開來源確認：'
           || '它是任內宣布的施政 → 用 correction 把 policies.election_id 改成他這一任當選的那屆（已經投過票的那場；參選紀錄看 /next 的 current.elections）；'
           || '它其實是這次選舉的競選承諾 → 用 correction 把 policies.status 改成 Campaign Pledge；'
           || '分不出來就用 no_change 回報你查了什麼。提出日期晚於當選那屆的投票日是任內施政的正常情形，不是屆別錯了。'
         WHEN nc.id IS NOT NULL THEN
           '政見「' || pl.title || '」（' || p.name || '）是競選承諾、掛在 ' || pl.election_id || ' 那一屆，但我們沒有他參選那一屆的紀錄（參選紀錄看 /next 的 current.elections）。請打開來源確認：'
           || '他其實是在別屆提的 → 用 correction 把 policies.election_id 改成他參選的那一屆；'
           || '他確實參選了那一屆、只是我們缺參選紀錄 → 交 candidacy 補上那一屆的參選紀錄（附中選會或報導），這筆政見不用改；'
           || '它不是競選承諾而是任內施政 → 用 correction 把 status 改成 Proposed、election_id 改成他當選的那屆；分不出來用 no_change。'
         WHEN ne.id IS NOT NULL THEN
           '政見「' || pl.title || '」（' || p.name || '）狀態是 ' || pl.status::TEXT || '（任內施政或已在推動），掛在 ' || pl.election_id
           || ' 那一屆，但我們的參選紀錄沒有他在那一屆當選。任內施政要掛在他當選的那屆。請打開來源確認：'
           || '他當選的是別屆 → 用 correction 把 policies.election_id 改成那一屆；他確實在那一屆當選、只是紀錄缺或錯 → 交 candidacy 補正那一屆的參選紀錄；'
           || '它其實是那一屆的競選承諾 → 用 correction 把 status 改成 Campaign Pledge；'
           || '他沒有公職、這件事是他當議員候選人時的主張或倡議 → 改成那一次參選的競選承諾（status Campaign Pledge、election_id 填那次）；分不出來用 no_change。'
         ELSE
         '政見「' || pl.title || '」（' || p.name || '）標的是 ' || pl.election_id || ' 那一屆，'
           || CASE WHEN pl.proposed_date IS NOT NULL AND pl.proposed_date > e.election_date
                   THEN '但提出日期 ' || pl.proposed_date::TEXT || ' 晚於那場選舉的投票日 ' || e.election_date::TEXT || '，兩者對不上。'
                   ELSE '但系統依政見內容判斷比較像 ' || jev.choice || ' 那一屆（把握 ' || round(jev.probability::NUMERIC * 100) || '%，只是線索，不是答案）。' END
           || '請打開來源確認：這是哪一場選舉的承諾（或哪個任期內的施政）？'
           || '屆別標錯 → 用 correction 把 policies.election_id 改成正確年份；提出日期填錯 → 用 correction 改 policies.proposed_date（來源有寫日期才改，沒有就清空）。'
           || '判斷依據是來源本身；原本的屆別其實是對的、或分不出來，就用 no_change 回報你查了什麼。'
           || '任內施政不要改掛到還沒投票的選舉（伺服器會擋）。' END AS what_we_need,
         ARRAY['政見本身的 source_url', 'cec.gov.tw 選舉公報', '候選人官網政見頁'] AS hint_sources, 1 AS reward, p.region AS region
  FROM ids
  JOIN policies pl ON pl.id = ids.id
  JOIN politicians p ON p.id = pl.politician_id
  JOIN elections e ON e.id = pl.election_id
  LEFT JOIN jev ON jev.subject_id = pl.id::TEXT
  LEFT JOIN by_no_candidacy nc ON nc.id = pl.id
  LEFT JOIN by_not_elected ne ON ne.id = pl.id
$function$;

-- ── 對齊：mismatch 已是 live，常駐缺口表要跟著新條件重算（約數秒；整臂重算＝同 11-27 切 live 的做法）──
DO $$
DECLARE
  v_run  dispatch_gap_reconcile_runs;
  v_open BIGINT;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM dispatch_gap_arms WHERE arm = 'mismatch') THEN
    RETURN;  -- 空庫（測試）沒有登記就不用對齊
  END IF;
  v_run := dispatch_gap_reconcile_arm('mismatch', true, 'reconcile', '0 seconds');
  SELECT count(*) INTO v_open FROM dispatch_gaps g WHERE g.arm = 'mismatch' AND g.closed_at IS NULL;
  IF v_open <> v_run.live_count THEN
    RAISE EXCEPTION '屆別不符收緊：對齊失敗，常駐表開著 % 列，整表函式輸出 % 列', v_open, v_run.live_count;
  END IF;
  RAISE NOTICE '屆別不符收緊：對齊前 missing=% extra=% changed=%，對齊後開著 % 列', v_run.missing, v_run.extra, v_run.changed, v_open;
END
$$;

-- ── ② 冷卻：confirmed 5／10 → 30／60／120 ──
UPDATE task_check_ladder_settings SET days = ARRAY[30, 60, 120] WHERE outcome = 'confirmed';
