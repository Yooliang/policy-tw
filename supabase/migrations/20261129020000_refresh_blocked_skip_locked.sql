-- ============================================================
-- refresh_dispatch_blocked() 對 task_dispatches 的那句 UPDATE 改 FOR UPDATE SKIP LOCKED（2026-11-29）
--
-- 為什麼：
--   #1075（20261127110000）把 seed 的兩句 priority／內容 UPDATE、#1094（20261129010000）把三句 DELETE 都改成不等列鎖，
--   但 2026-11-29 05:10（台北）那一輪 seed-auto-task-queue-10min 仍死在 deadlock，正式庫 cron 錯誤 CONTEXT：
--     while locking tuple (48,4) in relation task_dispatches
--     SQL statement WITH ls AS MATERIALIZED (SELECT * FROM work_key_ladder_states()), saturated AS (…), nochange AS (…), b AS (…),
--       x AS (… LEFT JOIN b ON b.task_id = d.task_id WHERE d.task_id NOT LIKE 'verify:%')
--       UPDATE task_dispatches d SET blocked = x.blocked, cool_until = x.until, cooling = COALESCE(x.cooling, false)
--       FROM x WHERE x.task_id = d.task_id AND (d.blocked, d.cool_until, d.cooling) IS DISTINCT FROM (x.blocked, x.until, COALESCE(x.cooling, false))
--     PL/pgSQL function refresh_dispatch_blocked() line 17 at SQL statement
--     SQL statement SELECT refresh_dispatch_blocked()
--     PL/pgSQL function seed_auto_task_queue() line 220 at PERFORM
--   對手交易是 /next 領單或 verify 更新同一列 task_dispatches。這是 seed 裡最後一句還會等列鎖的 UPDATE。
--
-- 改了哪一句（只有這一句，其餘一字不改，以 20261118110000 的定義為底）：
--   函式末尾的 UPDATE task_dispatches d SET blocked, cool_until, cooling。
--   做法同 20261127110000：原條件保留，再加 d.task_id IN (子查詢)；子查詢用同一組「真的有變」的條件挑列，
--   ORDER BY d2.task_id FOR UPDATE OF d2 SKIP LOCKED。被別的交易鎖住的列這一輪跳過，按 task_id 排序取鎖。
--   CTE x 在子查詢裡被第二次引用，PG 12 起被引用兩次以上的 CTE 自動物化，所以只算一次、兩處讀到同一份結果，不必另加 MATERIALIZED。
--
-- 代價：
--   被跳過的列，blocked／cool_until／cooling 晚一輪（最多 10 分鐘，下一輪 seed 再補）才更新。
--   blocked 與冷卻是每 10 分鐘整批對帳的軟欄位，/next 與 verify 當下碰那一列時本來就讀得到當時的值，晚 10 分鐘更新可接受。
--   函式回傳值（ROW_COUNT）變成「這輪真的寫了幾列」，沒有呼叫者讀它（seed 用 PERFORM）。
--
-- 每日呼叫量變化：0（沒有新排程、觸發器、對外呼叫；同一支函式，同一個頻率）。
-- 回滾：把 refresh_dispatch_blocked() 用 20261118110000_ladder_ignore_prebulletin_v2.sql 的定義 CREATE OR REPLACE 還原。
-- 函式沒有 SET／proconfig，所以沒有設定要帶。
-- ============================================================

CREATE OR REPLACE FUNCTION refresh_dispatch_blocked() RETURNS INTEGER
LANGUAGE plpgsql AS $$
DECLARE n INTEGER;
BEGIN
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
  , x AS (
    SELECT d.task_id,
           CASE WHEN d.task_id LIKE 'auto:%' THEN b.task_id IS NOT NULL ELSE d.blocked END AS blocked,
           CASE WHEN g.task_id IS NOT NULL THEN g.until ELSE c.until END AS until,
           task_queue_key(d.last_dispatched_at, d.priority_seconds, CASE WHEN g.task_id IS NOT NULL THEN g.until ELSE c.until END, d.boost_seconds)
             > now() + make_interval(secs => (SELECT q.dispatch_horizon_seconds FROM queue_settings q WHERE q.id = 1)) AS cooling
      FROM task_dispatches d LEFT JOIN cool c ON c.work_key = COALESCE(d.work_key, 'task:' || d.task_id) LEFT JOIN g ON g.task_id = d.task_id
           -- #981：原本是逐列 EXISTS (SELECT 1 FROM b WHERE b.task_id = d.task_id)，每一列都重跑一次 b（約 2.9 萬列 × 1.6 毫秒＝47 秒）；b 是 UNION 已去重，改成 LEFT JOIN 只算一次，結果相同
           LEFT JOIN b ON b.task_id = d.task_id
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
