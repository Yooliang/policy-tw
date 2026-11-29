-- ============================================================
-- 死路任務自動停放（2026-11-30）：被領走很多次、卻從來沒有人交件、也沒有人回報查無的任務，進冷卻 7 天
--
-- 為什麼：
--   唯讀實查（2026-11-30）：task_dispatches 裡 dispatch_count >= 20、該任務在 contributions（task_id 欄與 payload->>'task_id'）
--   與 task_checks 都是 0 筆的有 13～24 筆（依算法），1 筆 task_type=other 派了 305 次，其餘是 roster_check 名冊差異卡（最高 46 次），
--   合計一千多次領走。現有機制都靠「有人回報」才會動：查核階梯（task_checks 的 not_found／confirmed）、no_change 等票、
--   redispatch_cooldown（同一個代理 4 小時內不重派）、斷路器（領走多而零回報的代理暫停 1 小時）——
--   換一隻新代理就又能領，所以一件沒有人做得了的任務，每隻代理各領一次、各放棄一次（領了不交，租約到期或 skip），永遠回到隊首附近。
--   「被看到很多次但沒人交」沒有任何一條機制接得住。
--
-- 做了什麼（只加不改既有行為，開關一關就回到原樣）：
--   1. 設定表 dispatch_dead_end_settings（單列）：enabled、threshold（預設 20）、park_days（預設 7）、exempt_task_types（預設空）。
--   2. 紀錄表 dispatch_dead_end_parks：每一次停放一列（任務、任務型別、停放當下的 dispatch_count、停放到哪天）。
--      刻意不寫進 task_checks：task_checks 的列會被查核階梯與 work_key_ladder_states 當成「有人查過」（未知 outcome 走預設 14 天冷卻、
--      還會讓下面「0 筆查核」的條件在到期後永遠不成立，無法再次停放）。
--   3. dispatch_dead_end_sweep()：找出「自上次停放以來又被領走 >= threshold 次、而且任務底下 0 筆交件（contributions.task_id 與
--      payload->>'task_id' 都沒有）、0 筆 task_checks」的任務，寫一列停放紀錄。第一次停放的基準是 0，之後的基準是上一次停放當下的
--      dispatch_count，所以停放到期後再被領走 threshold 次仍零產出才會再停放一次；中間只要有人交件或回報查無，就永遠不再停放。
--   4. refresh_dispatch_blocked()（每 10 分鐘 seed 呼叫）：開頭先 PERFORM dispatch_dead_end_sweep()；
--      cool_until 取「查核階梯的冷卻結束時間」與「停放到期時間」較晚的那個，cooling 照同一個值算——走的是既有的冷卻通道，
--      /next 與佇列函式不用改（cooling 的列本來就不派）。
--   5. dispatch_dead_end_list()：目前還在停放中的任務（巡檢用）。
--
-- 為什麼用 dispatch_count、不用租約數：dispatch_count 在 task_dispatched() 加一，/next 每「領走」一筆就呼叫一次（驗證票、手動任務、
--   自動缺口三條路），skip 也呼叫一次；只「列出」（list=1）不加。contribution_task_leases 是每個任務一列的軟認領（PK＝task_id、upsert、
--   交件後刪除），不是累計數；lease_events 只在租約被新發、過期、釋放時記，同一代理重領不一定記，數字比 dispatch_count 小很多
--   （dd194778 實測：dispatch_count 305、lease_events issued 42），不能拿來當門檻。
--
-- 每日呼叫量變化：0（沒有新排程、觸發器、對外呼叫；掃描掛在既有每 10 分鐘的 refresh_dispatch_blocked 開頭）。
-- 回滾：
--   立刻停用（不用發版）：UPDATE dispatch_dead_end_settings SET enabled = false WHERE id = 1;
--     → 掃描不再新增停放；既有停放當下就不再生效（refresh 只讀 enabled 時的停放），下一輪 seed 起冷卻解除。
--   完整還原：把 refresh_dispatch_blocked() 換回 20261129020000 的定義，再 DROP FUNCTION dispatch_dead_end_list()、
--   dispatch_dead_end_sweep()，DROP TABLE dispatch_dead_end_parks、dispatch_dead_end_settings。
-- ============================================================

-- 1. 設定
CREATE TABLE IF NOT EXISTS dispatch_dead_end_settings (
  id                INTEGER PRIMARY KEY CHECK (id = 1),
  enabled           BOOLEAN NOT NULL DEFAULT TRUE,
  threshold         INTEGER NOT NULL DEFAULT 20 CHECK (threshold >= 1),
  park_days         INTEGER NOT NULL DEFAULT 7 CHECK (park_days >= 1),
  exempt_task_types TEXT[]  NOT NULL DEFAULT '{}',
  note              TEXT
);
COMMENT ON TABLE dispatch_dead_end_settings IS
  '死路任務自動停放（2026-11-30）：自上次停放以來被領走 threshold 次、0 交件 0 查核的任務，冷卻 park_days 天。enabled=false 即關閉並讓既有停放失效；exempt_task_types 填 task_dispatches.task_type 可排除某些型別。改值一行 UPDATE';
INSERT INTO dispatch_dead_end_settings (id, note) VALUES (1, '2026-11-30 初值：20 次、7 天、不排除任何型別')
ON CONFLICT (id) DO NOTHING;
ALTER TABLE dispatch_dead_end_settings ENABLE ROW LEVEL SECURITY;

-- 2. 停放紀錄（只增不改，每次停放一列）
CREATE TABLE IF NOT EXISTS dispatch_dead_end_parks (
  id             BIGSERIAL PRIMARY KEY,
  task_id        TEXT NOT NULL,
  task_type      TEXT,
  dispatch_count INTEGER NOT NULL,
  threshold      INTEGER NOT NULL,
  parked_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  park_until     TIMESTAMPTZ NOT NULL,
  UNIQUE (task_id, dispatch_count)
);
COMMENT ON TABLE dispatch_dead_end_parks IS
  '死路任務停放紀錄（2026-11-30）：一次停放一列；dispatch_count＝停放當下的領走累計（下一次停放的基準）；park_until 之前 refresh_dispatch_blocked 把該任務的 cool_until 拉到這個時間。看目前停放中的：SELECT * FROM dispatch_dead_end_list()';
CREATE INDEX IF NOT EXISTS dispatch_dead_end_parks_active_idx ON dispatch_dead_end_parks (task_id, park_until DESC);
ALTER TABLE dispatch_dead_end_parks ENABLE ROW LEVEL SECURITY;

-- 3. 掃描：寫停放紀錄
CREATE OR REPLACE FUNCTION dispatch_dead_end_sweep() RETURNS INTEGER
LANGUAGE plpgsql AS $$
DECLARE s dispatch_dead_end_settings%ROWTYPE; n INTEGER;
BEGIN
  SELECT * INTO s FROM dispatch_dead_end_settings WHERE id = 1;
  IF NOT FOUND OR NOT s.enabled THEN RETURN 0; END IF;
  WITH base AS (
    SELECT p.task_id, max(p.dispatch_count) AS c, max(p.park_until) AS u
      FROM dispatch_dead_end_parks p GROUP BY p.task_id
  ), cand AS MATERIALIZED (
    -- 先用 dispatch_count 把候選收到很小（幾筆到幾十筆），後面才查交件與查核
    SELECT d.task_id, d.task_type, d.dispatch_count
      FROM task_dispatches d LEFT JOIN base b ON b.task_id = d.task_id
     WHERE d.task_id NOT LIKE 'verify:%'
       AND d.dispatch_count >= s.threshold
       AND d.dispatch_count - COALESCE(b.c, 0) >= s.threshold
       AND COALESCE(b.u, '-infinity'::TIMESTAMPTZ) <= now()
       AND NOT (COALESCE(d.task_type, '') = ANY (s.exempt_task_types))
  ), ins AS (
    INSERT INTO dispatch_dead_end_parks (task_id, task_type, dispatch_count, threshold, park_until)
    SELECT c.task_id, c.task_type, c.dispatch_count, s.threshold, now() + make_interval(days => s.park_days)
      FROM cand c
     WHERE NOT EXISTS (SELECT 1 FROM contributions x WHERE x.task_id = c.task_id)
       AND NOT EXISTS (SELECT 1 FROM contributions x WHERE x.payload->>'task_id' = c.task_id)
       AND NOT EXISTS (SELECT 1 FROM task_checks t WHERE t.task_id = c.task_id)
    ON CONFLICT (task_id, dispatch_count) DO NOTHING
    RETURNING 1
  )
  SELECT count(*) INTO n FROM ins;
  RETURN n;
END;
$$;
COMMENT ON FUNCTION dispatch_dead_end_sweep IS
  '死路任務停放掃描（2026-11-30）：自上次停放以來 dispatch_count 又多 threshold、底下 0 交件（task_id 欄與 payload.task_id）、0 task_checks 的任務寫一列停放紀錄；回傳這輪新增幾列。由 refresh_dispatch_blocked 開頭呼叫';

-- 4. 巡檢：目前停放中的
CREATE OR REPLACE FUNCTION dispatch_dead_end_list()
RETURNS TABLE (task_id TEXT, task_type TEXT, parked_at TIMESTAMPTZ, park_until TIMESTAMPTZ, dispatch_count_at_park INTEGER, dispatch_count_now INTEGER, times_parked BIGINT, what_we_need TEXT)
LANGUAGE sql STABLE AS $$
  SELECT DISTINCT ON (p.task_id) p.task_id, p.task_type, p.parked_at, p.park_until, p.dispatch_count, d.dispatch_count,
         (SELECT count(*) FROM dispatch_dead_end_parks q WHERE q.task_id = p.task_id), left(d.what_we_need, 120)
    FROM dispatch_dead_end_parks p LEFT JOIN task_dispatches d ON d.task_id = p.task_id
   WHERE p.park_until > now() AND COALESCE((SELECT s.enabled FROM dispatch_dead_end_settings s WHERE s.id = 1), FALSE)
   ORDER BY p.task_id, p.park_until DESC
$$;
COMMENT ON FUNCTION dispatch_dead_end_list IS '目前被「死路任務停放」冷卻中的任務（開關開著、park_until 還沒到）；巡檢與主控台用。只給 service_role';

REVOKE ALL ON FUNCTION dispatch_dead_end_sweep() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION dispatch_dead_end_list() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION dispatch_dead_end_sweep() TO service_role;
GRANT EXECUTE ON FUNCTION dispatch_dead_end_list() TO service_role;

-- 5. refresh_dispatch_blocked：以 20261129020000 為底，只多兩處（有「死路停放」標記的區塊）
CREATE OR REPLACE FUNCTION refresh_dispatch_blocked() RETURNS INTEGER
LANGUAGE plpgsql AS $$
DECLARE n INTEGER;
BEGIN
  -- >>> 死路停放（20261130014000）：先把「領走很多次、0 交件 0 查核」的任務記成停放，下面的 cool_until 就會讀到
  PERFORM dispatch_dead_end_sweep();
  -- <<< 死路停放
  -- >>> 查核階梯：手動任務（uuid）結案＝關閉（open 的才動）。只看「它自己的」查核（按自己的 task_id 累計，維持 work_key 之前的行為）：
  --     同一張卡（同人同 need）被 auto: 任務的查核結案時，手動任務（網站請求、提議）留 open、不關
  UPDATE contribution_tasks t SET status = 'closed', closed_at = now()
   WHERE t.status = 'open'
     AND EXISTS (
       SELECT 1 FROM (SELECT x.outcome, row_number() OVER (ORDER BY x.checked_at, x.id) AS n
                        FROM task_checks x
                       WHERE x.task_id = t.id::text AND x.outcome IN ('not_found', 'confirmed') AND NOT task_check_ladder_exempt(x.task_id)
                         -- 規則 D（#979）：公報上架前的查無不計
                         AND NOT COALESCE(x.outcome = 'not_found' AND x.checked_at < task_check_prebulletin_cutoff(x.work_key), FALSE)) z
        WHERE task_check_ladder_days(z.outcome, z.n) IS NULL);
  -- <<< 查核階梯
  -- >>> #981：階梯狀態對 task_checks 一次集合運算（物化一次，b 與 cool 共用；取代逐卡呼叫 work_key_ladder_state 與視圖 task_ladder_closed）
  WITH ls AS MATERIALIZED (SELECT * FROM work_key_ladder_states()),
  saturated AS (
    SELECT c.task_id FROM contributions c
    WHERE c.task_id IS NOT NULL AND c.status IN ('pending', 'verified', 'disputed')
    GROUP BY c.task_id HAVING COUNT(*) >= 5
  ), nochange AS (
    SELECT DISTINCT c.payload->>'task_id' AS task_id FROM contributions c
    WHERE c.contribution_type = 'no_change' AND c.status IN ('pending', 'verified')
      AND c.payload->>'task_id' IS NOT NULL
  ), b AS (
    SELECT task_id FROM saturated UNION SELECT task_id FROM nochange
    -- >>> 查核階梯：結案的 auto: 任務永久不派
    --     （與視圖 task_ladder_closed 同一份定義：結案卡上每一個任務代號，查核紀錄出現過的加派工列掛著這個 work_key 的）
    UNION SELECT m.task_id
            FROM ls
            JOIN (SELECT tc.work_key AS wk, tc.task_id FROM task_checks tc WHERE tc.work_key IS NOT NULL
                  UNION
                  SELECT d.work_key, d.task_id FROM task_dispatches d WHERE d.work_key IS NOT NULL AND d.task_id NOT LIKE 'verify:%') m ON m.wk = ls.work_key
           WHERE ls.closed AND m.task_id LIKE 'auto:%'
    -- <<< 查核階梯
  )
  , cool AS (
    -- 工作卡鍵（20261111100000）：同一張卡的查核一起算，冷卻取最晚的一筆（換號、換臂、手動任務與自動缺口都延續）；每個鍵只掃自己的 task_checks
    -- cool_until 非空必有一筆窗口內的查核，所以不用另外濾「30 天內有查核的鍵」
    SELECT ls.work_key, ls.cool_until AS until FROM ls WHERE ls.cool_until IS NOT NULL
  )
  -- >>> 多人分組任務：逐人冷卻
  , st AS MATERIALIZED (SELECT * FROM roster_group_person_status())
  , gp AS (
    SELECT t.id::TEXT AS task_id, COALESCE(s.closed, FALSE) AS closed, s.cool_until AS until
      FROM contribution_tasks t
      CROSS JOIN LATERAL jsonb_array_elements(COALESCE(t.target->'people', '[]'::JSONB)) e
      LEFT JOIN st s ON s.cid = roster_group_check_task_id(e->>'key', e->>'action', e->>'politician_election_id')
     WHERE t.status = 'open' AND t.target->>'origin' = 'roster_group'
  ), g AS (
    SELECT gp.task_id,
           CASE WHEN count(*) FILTER (WHERE NOT gp.closed) > 0
                 AND count(*) FILTER (WHERE NOT gp.closed AND NOT COALESCE(gp.until > now(), FALSE)) = 0
                THEN min(gp.until) FILTER (WHERE NOT gp.closed) END AS until
      FROM gp GROUP BY gp.task_id
  )
  -- <<< 多人分組任務
  -- >>> 死路停放（20261130014000）：開關開著、停放還沒到期的任務，cool_until 取較晚的（GREATEST 略過 NULL）
  , dep AS (
    SELECT p.task_id, max(p.park_until) AS until
      FROM dispatch_dead_end_parks p
     WHERE p.park_until > now() AND COALESCE((SELECT s.enabled FROM dispatch_dead_end_settings s WHERE s.id = 1), FALSE)
     GROUP BY p.task_id
  )
  -- <<< 死路停放
  , x AS (
    SELECT d.task_id,
           CASE WHEN d.task_id LIKE 'auto:%' THEN b.task_id IS NOT NULL ELSE d.blocked END AS blocked,
           cu.u AS until,
           task_queue_key(d.last_dispatched_at, d.priority_seconds, cu.u, d.boost_seconds)
             > now() + make_interval(secs => (SELECT q.dispatch_horizon_seconds FROM queue_settings q WHERE q.id = 1)) AS cooling
      FROM task_dispatches d LEFT JOIN cool c ON c.work_key = COALESCE(d.work_key, 'task:' || d.task_id) LEFT JOIN g ON g.task_id = d.task_id
           -- #981：原本是逐列 EXISTS (SELECT 1 FROM b WHERE b.task_id = d.task_id)，每一列都重跑一次 b（約 2.9 萬列 × 1.6 毫秒＝47 秒）；b 是 UNION 已去重，改成 LEFT JOIN 只算一次，結果相同
           LEFT JOIN b ON b.task_id = d.task_id
           LEFT JOIN dep ON dep.task_id = d.task_id
           CROSS JOIN LATERAL (SELECT GREATEST(CASE WHEN g.task_id IS NOT NULL THEN g.until ELSE c.until END, dep.until) AS u) cu
     WHERE d.task_id NOT LIKE 'verify:%'
  )
  -- >>> 不等列鎖（20261129020000）：先用子查詢按 task_id 排序挑出「真的有變」的列並 FOR UPDATE SKIP LOCKED，被別的交易鎖住的列這一輪跳過、下一輪（10 分鐘後）再補（11-29 05:10 seed 死在這句的 deadlock）
  UPDATE task_dispatches d
     SET blocked = x.blocked, cool_until = x.until, cooling = COALESCE(x.cooling, false)
    FROM x
   WHERE x.task_id = d.task_id
     AND (d.blocked, d.cool_until, d.cooling) IS DISTINCT FROM (x.blocked, x.until, COALESCE(x.cooling, false))
     AND d.task_id IN (
       SELECT d2.task_id FROM task_dispatches d2
         JOIN x x2 ON x2.task_id = d2.task_id
        WHERE (d2.blocked, d2.cool_until, d2.cooling) IS DISTINCT FROM (x2.blocked, x2.until, COALESCE(x2.cooling, false))
        ORDER BY d2.task_id FOR UPDATE OF d2 SKIP LOCKED);
  -- <<< 不等列鎖
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END;
$$;
