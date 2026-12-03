# 派工臂總覽（單一佇列怎麼排、每條臂從哪來、怎麼查）

> 2026-11-21：第 2.2 節（優先秒數）已改寫為「層級 × 種類帶狀優先」現值，插隊四值為 200 天；其餘章節與第 3 節數字仍是 11-07 快照，文中 30／50／100 天、前段 +3 天等舊值以第 2.2 節為準。
> 快照日期：2026-11-07（台北約 08:20）。程式與 migration 是真相（見 `CLAUDE.md`「文件地圖」的優先序）；
> 本文的規則段落以 2026-11-07 的 `main`（PR #877 之後）與正式庫函式定義（`pg_get_functiondef`）對過；第 3 節的數字是當下快照，會過期。
> 數值（秒數、天數、開關）以 migration 與 `queue_settings` 現值為準，文中舊快照可能過期。
> 標「未查證」的是沒有逐行對過的部分，改之前先看原始碼。
> 「派工臂」＝一類會往佇列裡放任務的來源：待驗證貢獻、自動缺口、手動任務。日本站 `policy_jp` 有同名的複本函式，本文只講台灣站。

## 1. 一條佇列、一把尺

### 1.1 表與排序鍵

- 所有可派的東西都在 `task_dispatches`，一列一張「號碼牌」。`task_id` 看開頭分三種：
  - `verify:<貢獻 id>` ＝ 驗證票（某筆 pending 貢獻等人投票）。
  - `auto:<臂>:...` ＝ 自動缺口（`seed_auto_task_queue()` 算出來的，缺口補上就收回）。
  - uuid ＝ 手動任務（`contribution_tasks` 的一列）。
- 排序鍵是 `queue_at`，越早越先派，**沒有別的優先權**。任務列由觸發器 `task_dispatches_queue_key` 每次寫入時重算：

  ```
  queue_at = task_queue_key(進隊時間, priority_seconds, cool_until, boost_seconds)
           = GREATEST(進隊時間 − priority_seconds, cool_until) − boost_seconds
  ```

  - 進隊時間 ＝ `last_dispatched_at`（新列＝出生當下；派出後＝派出的當下，所以派過就回到隊尾）。
  - `priority_seconds`：缺口的優先秒數，正數＝往前、負數＝往後（第 2.2 節）。
  - `cool_until`：冷卻結束時間，**沒插隊時**是排序鍵下限——冷卻沒過，鍵不會比它早；有 `boost_seconds` 時是在 `GREATEST` 外層扣減，鍵會早於它（第 1.2、2.5 節）。
  - `boost_seconds`：插隊秒數，一次性，**派出就歸零**（觸發器在 `dispatch_count` 變動時清）。
- 設定在單列表 `queue_settings`（2026-11-15 正式庫唯讀查，插隊天級自 `20261114020000`）：`dispatch_horizon_seconds` 86400（1 天）、`boost_seconds` 2592000（30 天，維護者 `/boost` 一次加的份量）、`manual_front_seconds` 2592000（30 天）、`visitor_front_seconds` 4320000（網站請求選後 50 天）、`visitor_front_pre_election_seconds` 8640000（選前 100 天）、`election_type_priority_days`（職位提前天數，`20261114010000`）、`verify_priority_seconds` 1209600（14 天）、`verify_redispatch_seconds` 604800（7 天）、`verify_no_change_redispatch_seconds` 1209600（14 天）、`verify_inherit_negative` false。
- 來源：`20261011320000_queue_priority_seconds.sql`（秒數制）、`20261011350000_queue_priority_cleanup.sql`、`20261104120000_verify_ticket_key.sql`（驗證票）。

### 1.2 `cooling` 與 `blocked`（`refresh_dispatch_blocked()`，seed 每 10 分鐘叫一次）

- `blocked`：只管 `auto:` 列。該任務底下在途（pending／verified／disputed）貢獻 ≥ 5 筆，或有 `no_change` 在等票／已通過未落庫，就是 blocked；其他列照舊。
- `cooling`：`task_queue_key(last_dispatched_at, priority_seconds, cool_until, boost_seconds) > now() + dispatch_horizon_seconds`。所有任務列（不含 `verify:`）都算。
  - **它是「排序鍵的視界」，不是硬閘門。** 鍵比「現在＋1 天」還晚就先不派；鍵早於這條線（例如被插隊秒數拉到幾年前）`cooling` 就算出 false，**插隊會蓋過冷卻**——這是第 4 節那個坑的根因。
  - 副作用：冷卻只有 2 天時，`cool_until` 超過「現在＋1 天」的前 24 小時是 cooling，之後 `cooling` 變 false，但 `queue_at` 仍被 `cool_until` 墊著，所以排在接近隊尾的位置。（由公式推得，未另外實測。）
  - `task_boost` 與一次性插隊 migration 也直接把 `cooling` 設成 false。
- `contribution_queue_tasks(...)`（`/next` 讀的 RPC）的過濾，**全部在 `LIMIT` 之前**（`20261017000301_queue_tasks_eligibility_before_limit.sql` 起，不合格的列不佔窗口）：
  - `NOT blocked`，且 `NOT cooling OR queue_at < '2000-01-01'`（早於 2000 年＝被明確插隊的，跳過冷卻——現在的插隊秒數制下 `queue_at` 多半會落到 2000 年前，所以這條讓插隊的列直接放行）。
  - 排除：認領（lease）中且不是自己、同機器／同代號已交過的、任務停放（底下有在途交件；`question`／`adjudicate`／`roster_check` 三型例外）、有 `no_change` 在等票、在途額滿 5 筆、公民提問答案額滿或這台答過、裁決任務不合格（已有裁決在等、或原貢獻是自己交的／投過票）。
  - 排序 `queue_at ASC`，同鍵時公民提問依 `target.stance_up` 高的先，再 `opened_at`、`task_id`。

### 1.3 `/next` 怎麼挑（`supabase/functions/next/index.ts`、`supabase/functions/_shared/dispatch.ts`）

1. 驗證池 `contribution_verify_pool`（排除自己交的、已投過、分數已達目標；在 SQL 的 LIMIT 之前）出一個最前的候選。2026-11-09 起（協議 1.124.0）多一條「沒人在做的先派」：被別的代理握著（30 分鐘內派到、未投票）的人數 >= 還缺票數（目標 − 分數）的票先不出（`p_skip_held`），零人握著的排前面；沒有別的可派時 `/next` 用 `p_skip_held=false` 再取一次，維持原行為。任務列本來就跳過別人認領中的。
2. 任務佇列 `contribution_queue_tasks` 一次取一個窗口（`QUEUE_WINDOW`），程式再過濾一輪（`filterLeasedTasks` 等，應與 SQL 重複；若全被剔光會 `console.error`，代表有過濾器沒搬進 SQL）。
3. 任務窗口依 id 分手動（uuid，`isManualTaskId`）與自動（`auto:`）各取最前一個。
4. `pickDispatchKind`（2026-11-19 驗證先於任務）：驗證池有能派給這隻代理的票就派驗證，不跟任務比先後；沒有才用 `pickQueueHead` 在 manual／auto 之間比 `queue_at`（同時刻 `manual` ＞ `auto`，時間用 `Date.parse` 比）。驗證池內的順序在 SQL：`verify_rank`（有票 0／沒票 3，加層級 縣市 0、鄉鎮 1、村里 2）→ `queue_at` → `task_id`；有票的票每被領走只往後排 1 小時，沒人投過的 7 天（`20261119100000`）。
5. 沒有 2:1 或 3:1 交錯（2026-10-13 起全拿掉）；沒有候選時回 `none`。
6. 回應裡的 `open_tasks` 是最多 60 秒前的計數（2026-11-19）：`contribution_queue_task_counts` 每次要讀整個佇列（實測 1.0～1.5 秒），`/next` 改在 isolate 記憶體按 region（null 當 `ALL`）快取 60 秒（`_shared/queue-counts-cache.ts`）；重打失敗沿用舊值。回應欄位形狀與協議不變。同理，排除「已有人交裁決在等票」用的未定案裁決清單（`filterAdjudicateTasks` 的輸入，全站共用）也快取 60 秒（`_shared/pending-adjudications-cache.ts`，共用 `_shared/ttl-cache.ts`）；最壞是剛交出的裁決 60 秒內，另一隻代理還可能被派到同一筆爭議的裁決任務、多做一次。

## 2. 每條臂

### 2.1 驗證票（`verify:<貢獻 id>`）

- **怎麼來**：貢獻交件時由觸發器寫入；seed 每 10 分鐘補漏的、收掉已不是 pending 的。
- **排序**（`20261104120000`，維護者 2026-11-04 裁定）：

  ```
  queue_at = 基準 B − verify_priority_seconds(2026-11-21 起 0；原 14 天，改由「母任務層級＋19 天」折進基準 B，見 2.2) − boost_seconds + 步長 × 這張票被領走的次數
  ```

  - 步長：一般 7 天（`verify_redispatch_seconds`）；`no_change` 的票 14 天。
  - 基準 B：「新東西」型（`policy`、`question_answer`、`task_suggestion`，以及任務是 `roster_check` 的 `candidacy`／`politician`）＝貢獻的 `created_at`；其餘（補欄位、更正、查無、照片、裁決……）＝**母任務被派出前的排序位置**（記在任務列 `dispatch_base_at`，含插隊秒數），母任務找不到時退回 `created_at`。
  - `verify_inherit_negative=false`：母任務優先秒數為負時當 0 繼承。
  - `task_dispatches.priority_seconds`：新東西型為 0，其餘＝母任務的非負優先秒數（`verify_ticket_priority_seconds`）。`verify_follows_task` 欄位保留但排序鍵已不看它。
- **冷卻／停放**：驗證票沒有 `cooling`／`blocked`（`refresh_dispatch_blocked` 排除 `verify:%`）。能不能領由驗證池的 SQL 決定。
- **插隊**：`/boost`、`cand_no_front_pull`（第 2.4 節）會加 `boost_seconds`；驗證列的插隊不因派出歸零（`20261104120000` 註解；與任務列相反）。
- 2026-11-07 起：`no_change` 的 `not_found` 不再進驗證（第 2.5 節），所以票只剩其他型別（`confirmed` 的 `no_change` 2026-11-09 起也不進驗證）。

### 2.2 優先秒數（自動缺口與手動任務的 `priority_seconds`）

**2026-11-21 起（`20261121193000_priority_bands.sql`，維護者「這樣改吧」）改成「層級 × 種類帶狀優先」**，取代前面的規則秒數（前段 +3 天、後段 −30 天、公報前壓 0）與 11-14 的選舉類別提前天數。排序鍵 `task_queue_key` 一字不動，改的只有 `priority_seconds` 怎麼算：

```
priority_days = 屆基準 ＋ 層級 ＋ 種類 ＋ 流量提層（＋ 需求疊加，旗標開著時）
```

- **屆基準**＝年份後兩碼 × 100 天（`election_year_priority_seconds`）：2022＝2200、2024＝2400、2026＝2600、2028＝2800。沒有選舉 id 的件當 2026。
- **層級**（每級 20 天，`task_level_days`）：縣市長／直轄市長／總統副總統 170、直轄市山地原住民區長 150、縣市議員／直轄市議員／立法委員 130、鄉鎮市長 110、區民代表 90、鄉鎮市民代表 70、村里長 50、無層級 30。
- **種類**（層內 0～19，`task_kind_days`）：

| 種類 | 天 | 任務型別 |
|---|---|---|
| 查證票 | 19 | `verify:*`、`adjudicate` |
| 抄公報／當屆政見 | 175（2026-11-22 起，原 15） | `policy_missing`、`policy_election_missing` |
| 任內政見 | 13 | `term_policy_missing` |
| 脈絡 | 12 | `lineage_*` |
| 照片 | 10 | `avatar_choice`、缺官方照片（`target.missing` 含 `avatar_url`）的 `profile_gap` |
| 人物基本資料 | 8 | 其餘 `profile_gap`、`profile_detail_gap`、`party_info_missing`、`candidacy_source_missing`、`candidate_status_stale` |
| 整理類 | 5 | `duplicate_policy`、`duplicate_politician`、`policy_election_mismatch`、`source_mismatch`、`policy_source_missing`、`policy_validity`、`issue_too_broad`、`legacy_audit` |
| 進度 | 3 | `progress_stale`、`deadline_due` |
| 其他 | 0 | `news_sweep`、`regional_stat_missing`、`roster_check`、`other`、沒列到的 |

例：2026 縣市長抄公報 ＝ 2600＋170＋175 ＝ 2945 天；2026 村里長抄公報 2825；縣市長照片 2780；村里長照片 2660。**2026-11-22 起抄公報種類 175 天，任何層級的抄公報都高於任何層級的其他種類**（最高的非抄公報＝縣市長查證票 170＋19＝189；最低的抄公報＝村里長 50＋175＝225），抄公報內部仍照層級（原因：層級優先讓車隊九成人力集中在縣市長／議員層的重複政見清理與脈絡「查無」，代表、村里長抄公報幾乎停擺）。屆與屆之間仍差 200 天，但抄公報種類大於屆差內的層級差，所以 2024 縣市長抄公報（2745）已可能高於 2026 的低層其他種類；同種類下屆序不變。

**層級怎麼對上**（`task_level_text`）：`lineage_*` 用 `target.level`（county→縣市長層、national→縣市長層（與總統同層 170，規格沒寫、本支定的）、township→鄉鎮市長層、village→村里長層）；其他有層級的型別用 `target.election_type`，沒有就用 `target.politician_id`＋`election_id` 查 `politician_elections`，再沒有取這個人最近一屆的職位；「其他」那組（`news_sweep`、`regional_stat_missing`、`other`、沒列到的）無層級 30（`roster_check` 照職位）。驗證票用母任務的層級（`verify_ticket_band_seconds`）。

**插隊**（網站請求、`/boost`、維護者建的任務、請求併入既有缺口）一律 +400 天（2026-11-22 起，原 200 天；`queue_settings` 的 `boost_seconds`、`manual_front_seconds`、`visitor_front_seconds`、`visitor_front_pre_election_seconds` 都是 34,560,000，最低插隊 30＋0＋400＝430 高於最高抄公報 345），**且屆基準改用最新一屆**（`latest_election_base_seconds()`＝`elections` 裡 `election_date` 最大的例行選舉，`election_reason='regular'`），不看人物所屬屆：2022 縣市長抄公報被按 ＝ 2600＋170＋175 ＋ 400 ＝ 3345 天。「插隊中」＝列上 `boost_seconds > 0`（新缺口＝手動臂且 `manual_front_seconds > 0`）；插隊派出就歸零，屆基準下一輪 seed 換回人物自己那一屆。網站只有政見／人物／進度／驗證／稽核按鈕，沒有獨立照片按鈕，網站請求的 `profile_gap` 算人物基本資料（8 天）。

**流量提層改比例制**：加成 ＝ 近 7 天不重複訪客數 × `traffic_boost_settings.per_user_seconds`（86400），無門檻、無上限（`min_users` 改 1，`boost_seconds` 欄位 deprecated）；缺口對到人物頁與他名下政見頁時取人數最大的那頁；`no_yield_days`／`pause_days`／`stale_after_hours` 機制保留，細節見 `CLAUDE.md`「頁面流量提層」。

**驗證票**：`queue_at ＝ 基準 − verify_priority_seconds − boost_seconds ＋ 步長 × 領走次數` 的公式不動，`verify_priority_seconds` 為 0。**2026-11-22 起票 ＝ 屆基準＋母任務層級＋19**：`verify_ticket_base` 一律取「交件建立時間 − (選舉年秒數 ＋ `verify_ticket_band_seconds`)」，不再沿用母任務位置（抄公報 175 天會讓「19 − 母種類」變負）；/next 本來就驗證先於任務，票的秒數只影響票之間。**裁決任務（`adjudicate`）繼承母交件的層級**（`target.contribution_id` → 交件 payload／母任務／`applied_politician_id`，`contribution_level_text`），取不到才無層級。

**規則表**：`activity_rules` #37（前段 +3 天）、#38（後段 −30 天）、#39（公報前降級）已停用（`enabled=false`，不刪）；#40、#44、#50 的 `priority_seconds` 不再被讀（seed 與手動入列都不呼叫 `activity_priority_seconds`）。`election_type_priority_days` 欄位與 `election_type_priority_seconds()` 留著不讀。程式見 `task_band_seconds`、`task_year_priority_seconds`、`seed_auto_task_queue()`、`contribution_tasks_insert_dispatch()`；守門 `priority-bands.test.ts`。

> 前述 2026-11-07 的規則表（前段 37、後段 38、規則 39、40、44、50 的秒數）與 11-14 的職位提前天數是歷史，保留在 `docs/decisions/2026-11-14-派工優先依選舉類別提前天數.md`。

### 2.3 自動缺口 `auto:<臂>:...`

- **怎麼來**：`seed_auto_task_queue()`（pg_cron `seed-auto-task-queue-10min`，`*/10 * * * *`）呼叫 `contribution_auto_tasks_arms()` 算全站缺口：新缺口 `INSERT`、內容變了才 `UPDATE`、缺口補上了就 `DELETE`（原因 `filled`／規則窗口關了 `window` 記進 `gap_events`）。帶清單指紋的臂換號時沿用舊列的排隊位置（`20261019040000`）。
- **每條臂是否開、何時開**由 `activity_rules`（窗口）控制；表在主控台可改。
- 2026-11-07 佇列裡的臂（`task_id` 第二段）與意思，數量見第 3 節：

| 臂 | 是什麼 |
|---|---|
| `profile_gap` | 人物基本資料缺口（出生、學歷、經歷等）；佇列最大宗 |
| `policy_missing` | 候選人沒有政見；中位優先秒數 0（見第 4 節） |
| `policy_elements_missing` | 政見缺要素欄位 |
| `term_policy_missing` | 任內政見缺口（2026-11-30 起 2022 列重新啟用且只收當選者：`election_task_config.elected_only`，優先加 `priority_days`＝500 天，不含村里長與代表會；見 CLAUDE.md 同日條目） |
| `duplicate_policy` / `duplicate_politician` | 重複政見／重複人物（同名合併；`target.cand_no_gap` 的同名合併任務會被號次插隊）。`duplicate_policy` 臂 `policy_dup`（2026-11-30 起）只在同人同屆同分類有標題正規化後 trigram ≥ 0.8 的一組才開題 |
| `lineage_candidate` / `lineage_link_candidate` / `lineage_roles_missing` | 政見脈絡的候選、連結、角色缺口。**2026-12-01 起暫停派工**（脈絡重新規畫期間，`20261201070000_pause_lineage_arms.sql`）：`activity_overrides` 對 `lineage_candidates`／`lineage_links`／`lineage_roles` 各一列 `closed`，派工列由下一輪 seed 以 `window` 收回；在等驗票的交件照常驗完落庫；脈絡現況／立場／事件與交接不受影響。重開：`DELETE FROM activity_overrides WHERE created_by = 'lineage-pause-2026-12-01'` |
| `candidacy_source_missing` | 參選紀錄缺來源；`target.kind` 為 `cand_no`（補號次）或 `cand_no_recheck`（複查），其餘為一般來源缺口 |
| `roster_check` | 名冊對帳（中選會登記彙總 vs 我們的參選紀錄，多／缺／重複） |
| `progress_stale` / `deadline_due` | 進度追蹤（逾期未更新、到期）；冷卻走設定表（第 2.5 節）；村里長不主動追進度，有人看才追（`20261009010000`：規則 5／24／36 以 `except_election_types=ARRAY['村里長']` 排除村里長；規則 45／46／47 對村里長設 `requires_traffic=true`，人物或政見進 `page_traffic_hot` 才開窗；`village-progress-cooling.test.ts`） |
| `regional_stat_missing` | 地方統計（人口・面積・總預算歲出・65 歲以上比例） |
| `policy_election_mismatch` / `policy_election_missing` | 政見的選舉歸屬錯／缺 |
| `legacy_audit`、`profile_detail_gap`、`party_info_missing`、`policy_validity`、`district_seats_missing` | 量少的雜項臂（`legacy_audit` 為舊資料稽核） |

> **事件化（live）狀態（2026-11-30）**：上表的 `profile_gap`、`policy_missing`、`policy_validity`（政見沒主要出處）、`policy_election_missing` 四支（臂名 `raw:profile_gap` 等）已切 live（`20261130105000_live_arms_batch1_candidate_basics.sql`，守門 `live-arms-batch1.test.ts`）：總表讀常駐缺口表，事件（人物、當屆參選紀錄、政見、主要出處、縣市名、屆別、規則 `mayor_policies`）入列後由 drain 按鍵重算，投票日隔天由既有日期翻轉排程補整臂事件；`contribution_auto_tasks_raw()` 的這四段在模式是 live 時整段不跑（`[LIVE-GUARD]`）。改這四段的條件時，整表版 `dispatch_gap_full_raw_*` 與按鍵版 `dispatch_gap_recompute_raw_*` 要一起改，並同步 raw 本體。回滾：`dispatch_gap_set_mode('raw:<臂>', 'shadow')`。

> **事件化（live）第二批（2026-11-30）**：`raw:candidate_status_stale`（參選狀態過期）、`raw:candidacy_source_missing`（參選紀錄缺來源）、`not_running`（退選未核對）、`mayor_policies`（縣市長政見件數偏少）四支切 live（`20261130190000_live_arms_batch2.sql`，守門 `live-arms-batch2.test.ts`）。鍵都是 task_id：缺來源與縣市長政見件數是人物（`mayor_policies` 與 `raw:policy_missing` 同一個 task_id、各自在常駐表登記），狀態過期與退選未核對是參選紀錄。事件來源擴充第一批的 `dispatch_gap_on_change_cb()`：參選紀錄（含來源說明、核對旗標）、人物（含併入）、政見（含類別）、縣市名、清查範圍、名單公告日里程碑、政見型別的等票交件、參選紀錄 `withdrawn_after_filing` 的修改紀錄；名單公告日與當屆換屆由既有日期翻轉補整臂事件。`raw` 兩支在 `contribution_auto_tasks_raw()` 各加 `[LIVE-GUARD]`（現共六個），`not_running`、`mayor_policies` 是總表一般分支，`contribution_auto_tasks_arms_tail` 的 live 二段式已讓臂函式整支不跑，不用另加守門；整表版就是臂函式本身，按鍵版 `dispatch_gap_recompute_not_running`／`_mayor_policies` 多一行 `-- [KEY]`。改這四支的條件時，整表版、按鍵版要一起改。回滾：`dispatch_gap_set_mode('<臂>', 'shadow')`。
> **事件化（live）第三批（2026-11-30）**：`deadline_due`（達成期限已過沒追蹤）、`policy_elements`（當選者政見缺要素）、`regional_stats_missing`（地方統計缺漏）、`withdrawn_filing`（退選前有無登記）、`career_sources`（學經歷沒出處）五支切 live（`20261130215500_live_arms_batch3.sql`，守門 `live-arms-batch3.test.ts`）。鍵都是 task_id：政見、行政區代碼、參選紀錄、人物。事件來源擴充 `dispatch_gap_on_change_cb()`：政見與政見要素、追蹤紀錄、人物、參選紀錄、縣市名、選舉（投票日、公報）、官方名冊來源、地方統計與行政區、學經歷與其出處、五種相關的等票交件、規則 params；投票日、公報上架日、達成期限日前後由既有日期翻轉排程補事件。回滾：`dispatch_gap_set_mode('<臂>', 'shadow')`。
> **事件化（live）第四批（2026-12-01）**：`policy_dup`（重複政見）、`lineage_status`（脈絡現況過期）、`lineage_stances`（脈絡立場缺漏）、`lineage_events`（脈絡事件缺漏）四支切 live（`20261201010000_live_arms_batch4.sql`，守門 `live-arms-batch4.test.ts`）。**鍵第一次不是 task_id**：重複政見的單位鍵是 `politician:<人物 id>`、脈絡三支是 `lineage:<脈絡 id>`（`dispatch_gap_scope_key()` 加四個分支；task_id 末段的指紋或現況日期變了只換號、不換單位）。**脈絡三支「同時開著上限」（`lineage_settings.open_cap_per_arm`，現值 20）搬到總表**：常駐缺口表存不分上限的全部到期脈絡（整表版 `dispatch_gap_full_lineage_*()`＝原臂函式拿掉 ranked 區塊），總表 `contribution_auto_tasks_arms_tail` 在 live 時改讀 `dispatch_gap_rows_lineage_capped()`，讀的當下才排名套上限（已在派工列的先留、再依脈絡建立時間），所以改上限不用重算；原臂函式（有上限）一字不動，shadow、off 時總表照舊呼叫它們。七處落地與前三批相同，差別是 ① 總表 tail 要多一個分支、② 臂名清單不用改。事件來源擴充 `dispatch_gap_on_change_cb()`：政見（含說明與掛脈絡）、人物、參選紀錄、選舉、縣市名、脈絡與其現況／事件／參與者／立場／設定表、脈絡三種任務的 `task_checks`、三型等票交件、重複清查結論；日期翻轉多補脈絡現況與事件每次整臂（`target.today` 與天數門檻）、投票日與起跑日前後整臂、查無紀錄冷卻到期前後按鍵。遞補名額的脈絡最晚下一輪 seed 進來（drain 只套用有事件的鍵）。改這四支條件時，整表版、按鍵版、原臂函式要一起改（A2、A3 擋）。回滾：`dispatch_gap_set_mode('<臂>', 'shadow')`。
> **事件化（live）第五批（2026-12-01）**：`term_policies`（任內政見缺口）、`lineage_candidates`（脈絡候選）兩支切 live（`20261201040000_live_arms_batch5.sql`，守門 `live-arms-batch5.test.ts`）。單位鍵：任內政見缺口＝`politician:<人物 id>`（一個人各屆一起重算）、脈絡候選＝`block:<格雜湊>`。**任內政見缺口的村里長限量（`term_policy_village_cap()`，現值 300）搬到總表**：常駐缺口表存村里長不限量的全部缺口（整表版 `dispatch_gap_full_term_policies()`，2026-11-30 正式庫約 3,300 列村里長；村里長列的 `target._cap_elected` 是排名用的鍵），總表 live 時讀 `dispatch_gap_rows_term_capped()`（讀的當下套限量、拿掉那個鍵），所以直接查 `dispatch_gaps` 看到的件數比佇列多。按鍵版：`dispatch_gap_recompute_term_policies`（刻意不帶 `enable_nestloop = off`）、`dispatch_gap_recompute_lineage_candidates`（配 `dispatch_gap_lineage_candidate_scope`、`dispatch_gap_lineage_block_filter`）。原臂函式與 `lineage_candidate_scope()` 一字不動；改它們要連整表版、按鍵版一起改（`live-arms-batch5.test.ts` A4 擋）。事件盲區（每小時 :42 與 03:32 兜底）：`cec_candidates` 同步改寫、縣市名稱表新增列或只改鄉鎮村里名。回滾：`dispatch_gap_set_mode('<臂>', 'shadow')`。
>
> 第 2.3 節臂名表是依 2026-11-07 佇列內容與臂的命名整理，「是什麼」欄為意譯；確切欄位語意以 `contribution_auto_tasks_arms()` 與 `public/skill-types.md` 為準（未逐臂查證）。
>
> `activity_rules` 還有 `policy_missing` 相關的 `raw:policy_missing`（規則 3、49）等窗口規則；窗口條件細節不在本文範圍。

### 2.4 手動任務（uuid，`contribution_tasks`）與插隊

`contribution_tasks.source` 四種（`closed`/`open` 為 2026-11-07 筆數）：

| source | 是什麼 | open／closed | 出生時的插隊 | 備註 |
|---|---|---|---|---|
| `web_request` | 網站請求：訪客在網頁按「請 AI 幫忙查」等；visitor 臂 | 1,076／4,571 | `visitor_front_pre_election_seconds`／`visitor_front_seconds`（2026-11-21 起都是 200 天），由 `visitor_front_seconds_for(target)` 判斷 | 村里長／鄉鎮市民代表 × 缺政見，在選舉公報上架前**停放**（`web_request_parked`，`20261028130000`）：不出現在臂輸出、不被拉回；`elections.bulletin_published_on` 一填自動放出；**同一人已有開著的 `policy_missing`／`term_policy_missing` 缺口的缺政見請求併入缺口**（`web_request_coverage`，`20261111010000`）：請求不單獨派（臂不輸出、仍 open），缺口拿一次 `visitor_front_seconds` 插隊（標記 `opened_by.web_request_boost_ids`，冷卻中的缺口不插），請求只在「缺口已不覆蓋它、而且人物現在有承諾」時由 10 分鐘對帳關閉（`closed_reason='gap_filled:…'`，不單憑 gap_events 的 filled），`window` 關閉則請求回到可派並接回派出歷史（`web_request_dispatch_memory`） |
| `question`（`task_type='question'`） | 公民提問：訪客的提問；`manual_task_is_visitor` 視同 visitor | 現無列 | 同 visitor | 一題最多收 3 份答案（`question_answer_cap()`）；同鍵時支持度高的先 |
| `suggested` | AI 提議：代理交 `task_suggestion` 或系統（`system-one?action=followups`，每小時）從投票備註產生的跟進；多數 `task_type='other'` | 2,273／533 | 0 | 佇列中最大的手動來源；出生來源屬推測（見下） |
| `manual` | 維護者建的 | 168／462 | `manual_front_seconds`（200 天，2026-11-21 起） | 例：`news_sweep`、`candidate_status_stale` |
| `auto_dispute` | 裁決：貢獻被爭議後自動開（`adjudicate`、`avatar_choice` 二選一） | 7／233 | `manual_front_seconds`（200 天，2026-11-21 起） | `created_by='auto-overvoted'` 的不插隊（0） | **`target.requires_tier='strong'`（強模型待辦，`20261109230000`）的不進一般派工**：`contribution_queue_tasks` 排除，只能持 `STRONG_LANE_KEY` 用 `/next?lane=strong` 認領，見 `docs/decisions/2026-11-09-難題只給持鑰匙的強模型認領單一裁決即定案.md` |

（`manual_front_seconds(task_id)` 定義：`auto-overvoted` 0；visitor 選前 100 天／選後 50 天（`visitor_front_seconds_for`）；`manual`／`auto_dispute` 30 天；其餘 0。）

> `suggested` 的寫入點（2026-11-07 Gemini審查核對）：① `task_suggestion` 貢獻通過後 `applyTaskSuggestion`（`_shared/apply-contribution.ts` 約 1757 行，`created_by`＝提議代理）；② `system-one?action=followups`：交件說明跟進 `settleSubmissionFollowup`（`system-one/index.ts` 約 130 行）與投票備註跟進 `settleVoteFollowup`（約 220 行），`task_type='other'`、`created_by='jev-followup'`——佔絕大多數；③ `system-one?action=bio-gap` 的 `bioGapTask`（約 1332 行，`created_by='jev-bio'`）。

**插隊來源一覽**

| 機制 | 做什麼 | 注意 |
|---|---|---|
| 維護者 `/boost`（Edge Function `boost`，RPC `task_boost`） | 對命中的列加一份 `queue_settings.boost_seconds`（200 天，2026-11-21 起；原 30 天），`cooling=false`；**同一張工作卡（同 work_key）底下已在隊的驗證票一起加同一份插隊秒數**（`20261112060000`；帶動的票吃同一份而不累加：`GREATEST(票現值, 同卡命中任務列加完後的 boost_seconds)`；filter `card_tickets:false` 可關、回傳 `card_tickets` 是帶動張數、被帶動的 task_id 記在 `task_boosts.card_ticket_ids`；帶動的票 cooling 會暫時設 false，10 分鐘內由 `refresh_dispatch_blocked` 重算；其餘驗證票不隨母任務移位）；**已存在的驗證票不隨母任務移位**（`20261104120000` 起票的基準凍結在 `dispatch_base_at`），要插某張票用 `/boost` 的 `task_ids` 指定票本身；母任務在派出前被插隊，派出後新產生的票基準會繼承那個位置 | 2026-11-04 起 POST 要維護者憑證（`20261104110000`，`boost-auth`）；不再先跑 seed（`20261019050000`，否則逾時）；只對已在佇列的列生效。**明確的 `/boost` 照舊可蓋過冷卻** |
| `cand_no_front_pull()` | 每小時 :03（pg_cron `cand-no-front-pull-hourly`）把補號次的任務、`cand_numbers`／含號次的 `candidacy` 驗證票、補號次的 `no_change` 驗證票，以及擋住號次缺口的同名人物合併任務（`target.cand_no_gap`，3×）往前拉：一般 2×`visitor_front_seconds`、縣市長／縣市議員 3×、當前提前職位（鄉鎮市長→原住民區長→鄉鎮市民代表→原住民區民代表→村里長，第一個還有缺口的）2.5× | **2026-11-28 之後直接回 0**；2026-11-07（`20261107000000`）起，`cool_until` 未過或 `task_in_check_cooldown`（查核階梯，2026-11-09 起）的不拉；補號次臂也不派不在中選會名冊上的人（`20261109190000`） |
| `manual_front_pull()` | seed 內叫；台北時間每小時前 20 分鐘（`visitor_front_slot_start()`，`visitor_front_slot_hours()`=1、`visitor_front_window_minutes()`=20（`20261008165000`），即每小時 :00、:10 兩輪 seed）把 visitor 臂 open 的列（從沒派過、或最後派出早於本時段）設成 `visitor_front_seconds` | 2026-11-07（`20261107010000`）起，2 天內有 `not_found` 查核的不拉 |
| 出生插隊 | 新手動任務的 `boost_seconds ＝ manual_front_seconds(task_id)`（上表） | BEFORE INSERT 觸發器 `trg_task_dispatches_nf_cooling_no_boost`（`20261107010000`）：uuid 任務出生時若 2 天內有 `not_found`，插隊歸零 |
| 一次性 migration | `20261029010000`（補號次 5 年）、`20261029040000`（號次驗證票）、`20261101050000` 與 `20261107020000`（`auto:roster_check:2026*` 沒插隊的各加一份；後者略過查無冷卻中與 blocked 的） | 只動當時已在佇列的列；派出歸零所以是一次性；7 天重開的新列不會自動插隊 |

### 2.5 冷卻與查無

- `task_checks`（每次查核一筆：`task_id`、`outcome`、`checked_at`）決定冷卻；`refresh_dispatch_blocked` 取同一任務**最晚**的結束時間為 `cool_until`。天數函式 `task_check_cooldown_days_for(task_id, outcome, checked_at, id)`（`20261107000000`）：

  | outcome | 天數 |
  |---|---|
  | `not_found`／`confirmed`（非例外任務，2026-11-09 起，協議 1.123.0） | **查核階梯**：同一任務兩種合計的第 n 次，天數取該筆 outcome 在 `task_check_ladder_settings.days` 的第 n 格（初值 `not_found`＝5／10／20、`confirmed`＝5／10），超過格數＝**結案**（`task_check_ladder_days()` 回 NULL；視圖 `task_ladder_closed` 列出；`auto:` 任務由 `refresh_dispatch_blocked` 永久 `blocked`、手動任務關閉） |
  | 例外任務（`task_check_ladder_exempt()`）的 `not_found` | 2（`task_not_found_cooldown_days()`）；進度類同任務第 2 次起 30（`not_found_repeat_days`）；**不結案** |
  | 例外任務的 `confirmed` 與其他 | 14（`task_check_cooldown_days()`） |
  | `unreachable`（連不上） | 2（`task_unreachable_cooldown_days()`），不進階梯 |

  例外（週期性重查、等官方公告）：`task_cooldown_settings.task_types`（`progress_stale`、`deadline_due`）、`not_running_recheck`、`roster_check`、`candidate_status_stale`、`election_result_missing`（`candidacy_source_missing` 的 `cand_no*` 號次缺口 2026-11-09 起不再是例外、走階梯，`20261109190000`）。TS 同一份 `LADDER_EXEMPT_TASK_TYPES`／`CHECK_LADDER_DAYS`（`apply-contribution.ts`），守門 `confirmed-direct.test.ts`。改階梯數字＝一行 `UPDATE task_check_ladder_settings`（TS 初值一起改）。

- 2026-11-07 起 `not_found` 的 `no_change` **不進投票**：交件當下直接 `applied`（`reviewed_by='system:not-found-direct'`），任務冷卻 2 天後回來；手動任務也只記一筆 `task_checks`、不關任務。2026-11-09 起 `confirmed` 的 `no_change` 也不進投票（`reviewed_by='system:confirmed-direct'`，協議 1.123.0），走同一條階梯；舊的等票中 confirmed 在 `20261109150000` 一次清掉。
- 設定表的 `not_found_first_days`（14）已不被函式讀（進度類第一次也是 2 天），僅 `task_cooldown_max_days()` 取最大值時還看得到。
- 「有人回報查無、在等票」的任務（`no_change` pending／verified）：`blocked`（auto）且 `contribution_queue_tasks` 也排除（手動任務），不派給任何人。

## 3. 即時快照（2026-11-07 約 08:22 台北；唯讀查詢，會過期）

欄位：`rows`＝佇列列數；`ready`＝不 blocked、不 cooling（**還沒套用認領／在途／已交過等逐請求過濾**，真實可派量更少）；`boosted`＝`boost_seconds>0`；`中位優先秒`＝`priority_seconds` 中位；`3h`／`24h`＝`dispatch_count>0` 且 `last_dispatched_at` 落在最近 3／24 小時的列數（**只看每列最後一次派出，一列多次派出只算一次，是下限**）。

| 臂／型 | rows | ready | boosted | 中位優先秒 | 3h | 24h |
|---|---:|---:|---:|---:|---:|---:|
| auto:profile_gap | 10,655 | 10,225 | 0 | 259200 | 4 | 34 |
| manual:suggested/other | 2,253 | 2,234 | 0 | 0 | 2 | 2 |
| auto:policy_missing | 1,832 | 1,719 | 0 | 0 | 1 | 4 |
| auto:term_policy_missing | 1,745 | 995 | 0 | −2592000 | 0 | 3 |
| verify（驗證票） | 1,049 | 1,049 | 100 | 259200 | 71 | 84 |
| auto:policy_elements_missing | 762 | 762 | 0 | 259200 | 0 | 0 |
| auto:duplicate_policy | 548 | 437 | 0 | 0 | 0 | 2 |
| auto:roster_check | 311 | 105 | 93 | −2592000 | 2 | 2 |
| auto:regional_stat_missing | 310 | 0 | 0 | −2592000 | 0 | 0 |
| auto:lineage_candidate | 202 | 185 | 0 | 0 | 2 | 10 |
| auto:policy_election_mismatch | 129 | 31 | 0 | −2592000 | 0 | 0 |
| manual:manual/candidate_status_stale | 120 | 117 | 0 | 259200 | 0 | 0 |
| auto:duplicate_politician | 110 | 110 | 0 | 0 | 0 | 0 |
| auto:policy_election_missing | 40 | 33 | 0 | 0 | 0 | 0 |
| manual:manual/news_sweep | 40 | 37 | 0 | 0 | 2 | 6 |
| auto:progress_stale | 37 | 26 | 0 | −2592000 | 0 | 0 |
| auto:lineage_roles_missing | 33 | 32 | 0 | 0 | 0 | 0 |
| manual:web_request/policy_missing | 33 | 25 | 25 | 259200 | 3 | 21 |
| auto:candidacy_source_missing | 32 | 22 | 2 | 259200 | 1 | 5 |
| auto:legacy_audit | 24 | 23 | 0 | 0 | 0 | 0 |
| manual:web_request/profile_gap | 21 | 15 | 15 | 259200 | 2 | 5 |
| auto:profile_detail_gap | 10 | 10 | 0 | 0 | 0 | 0 |
| auto:policy_validity | 10 | 10 | 0 | 259200 | 0 | 0 |
| auto:lineage_link_candidate | 10 | 10 | 0 | 0 | 0 | 0 |
| manual:manual/other | 8 | 3 | 0 | −2592000 | 0 | 0 |
| 其餘（各 ≤ 5 列：suggested/source_mismatch、suggested/candidacy_source_missing、auto_dispute/avatar_choice 5、auto_dispute/adjudicate 2、auto:party_info_missing 5、suggested/policy_missing 3、suggested/policy_source_missing 3、suggested/profile_gap 2、suggested/term_policy_missing 1、suggested/policy_election_mismatch 1、web_request/progress_stale 1、auto:deadline_due 1、auto:district_seats_missing 1） | 約 36 | 約 33 | 1 | — | 1 | 1 |

補充（同時間查）：

- `candidacy_source_missing` 的 32 列：`cand_no` 10（村里長 8、鄉鎮市民代表 1、原住民區民代表 1）、`cand_no_recheck` 22（村里長 15、縣市議員 2、鄉鎮市民代表 5）；其中 cooling 11。號次已幾乎補完。
- `roster_check` 311 列依職位：鄉鎮市民代表 144（cooling 134）、村里長 113（boosted 70）、縣市議員 23、縣市長 17、原住民區民代表 7、鄉鎮市長 3、立委 2、總統 1、原住民區長 1。
- `contribution_tasks`（手動任務表）open／closed：`web_request` 1,076／4,571、`suggested` 2,273／533、`manual` 168／462、`auto_dispute` 7／233；本表 open 比佇列列數多，差在停放（`web_request_parked`）與已被臂輸出濾掉的。差額來自 `contribution_auto_tasks_manual`（`20261028130000`）的兩道過濾：`NOT web_request_parked(t.id)`（村里長、鄉鎮市民代表缺政見的網站請求在公報前停放，佔絕大部分）與已收滿答案的公民提問；`20261111010000` 起再多一道 `NOT EXISTS web_request_coverage`（缺政見請求被同一人的既有缺口覆蓋，2026-11-10 正式庫 57 件）。
- 以 `policy_missing` 的**中位列**為準，它前面（可派、`queue_at` 更早）有：`profile_gap` 4,058、`policy_missing` 自己 857、驗證票 653、手動任務 228、`duplicate_policy` 196、`roster_check` 92、`lineage_candidate` 90，其餘各 ≤ 17。

## 4. 已知的坑（2026-11-07 查到的）

1. **插隊蓋過冷卻，查無的任務每小時被重派**（已修）。`cooling` 是排序鍵視界、不是閘門（第 1.2 節）；`cand_no_front_pull` 與 `manual_front_pull` 每小時把列的插隊秒數拉到幾年以上，鍵變成遠古、`cooling` 算出 false，查無剛記完的任務下一小時又回隊頭。實例：補號次的任務一輪裡被派了 49 次。修法：PR #875（`20261107000000`：查無 2 天不進票、冷卻 2 天、`cand_no_front_pull` 冷卻中不拉）與 PR #876（`20261107010000`：`manual_front_pull`、出生插隊、舊資料清理同樣略過查無冷卻）。**教訓**：新增任何「加 `boost_seconds`」的路徑，都要自己判斷 `cool_until`／近期 `not_found`；佇列不會替你擋。
2. **`policy_missing` 優先秒數 0，排在 `profile_gap` 後面**。規則 39 把非縣市長 × 公報前的 `policy_missing` 壓在 0（原因：政見原文多半要等選舉公報，2026-10-08 盤點 607 筆查無），而同一個 `priority:*` 前段讓 `profile_gap` 等多數臂拿到 +3 天，加上驗證票（−14 天基準）也在前面；實測中位 `policy_missing` 列前面有約 4,000 件 `profile_gap`（第 3 節）。24 小時內被領走的 `policy_missing` 只有 4 列。**開放問題（待維護者裁示）**：公報上架日（`elections.bulletin_published_on`）之後規則 39 自動停用、回到前段；在那之前要不要手動提層，屬規則本身（流程規則歸維護者決定）。本文只記現況，不建議改。
3. **`roster_check` 餓死**。名冊對帳臂在 +3 天前段之外（歷史上落在後段 −30 天或排在 1.2 萬件可派列之後），2026-11-01 與 11-07 各用一次性插隊救一次（`20261101050000`、`20261107020000`/PR #877）。現況 311 列中 93 列 boosted；插隊是一次性的，派出後歸零，要再救要再插一次。
4. **多人手動任務與名冊對帳暫停**（2026-11-07，`20261107030000`）。`target.multi_person = true` 的手動任務（created_by `roster-group-2026-11-07`，一張 6～8 位）跟 `question`／`adjudicate`／`roster_check` 一樣不因一筆交件而停放或被 `task_dispatches_drop_applied` 收回（SQL `task_target_multi_person()`、TS `isMultiPersonTarget()`），仍受在途 5 筆上限；`roster_group_tasks_sweep()` 每小時對帳，差異消失才關。**逐人查核階梯（2026-11-09，`20261109210000`，協議 1.125.0）**：多人任務的 `no_change`（not_found／confirmed／unreachable）逐位寫 `task_checks`（鍵 `roster_group_check_task_id()`：掛錯人＝`auto:candidacy_owner_mismatch:<pe_id>`、其餘＝`auto:roster_group_person:<person_key>`），階梯（not_found 5/10/20、confirmed 5/10）逐位累計；冷卻中的人不寫進說明、結案的人對帳時移出且不再開新任務；`refresh_dispatch_blocked()` 只有剩下的人全部冷卻時才冷卻分組任務（`cool_until`＝最早結束的那位）。dup 另排除已有 `politician_pair_resolutions`＝different 的一對。2026 名冊對帳由 `activity_overrides`（`raw:roster_check`、`roster_villages`，election_id 2026，closed）暫停，`auto:roster_check:2026:*` 派工列隨 seed 收回；回復＝`DELETE FROM activity_overrides WHERE created_by = 'roster-group-2026-11-07'`。第 3 節快照裡的 `auto:roster_check` 與 `manual:manual/candidate_status_stale` 兩列因此會消失。
5. 政策：不寫 migration 直接補資料（見 `CLAUDE.md`「資料走流程」）；缺口先看是哪個臂、排在哪裡，再決定要調規則、插隊或補臂。

（gcloud metadata 之類的環境問題不在本文範圍。）

## 5. 怎麼查（唯讀；`npx -y supabase@2 db query --linked -f <檔>`，檔案前兩行寫 `SET default_transaction_read_only = on;` 與 `SET TRANSACTION READ ONLY;`（只寫第一行不會讓同一次送出的查詢唯讀，2026-12-04 實測），一檔一句）

**/trace 可重播（2026-11-11）**：不想寫 SQL 時，到 `/trace` 貼任務編號、交件編號、人物編號或人名，就能看缺口開關、認領、交件、驗證票派出、投票、落庫或退件、查無冷卻的真實時間順序；不指定就重播近 4 小時全站。資料來自 SQL 函式 `trace_events()`（`SECURITY DEFINER`，只回事件摘要與代理顯示名；回看最多 14 天，驗證票派出只看近 7 天，認領事件 11-11 起才有），守門 `_shared/trace-events.test.ts`。

**A. 佇列組成與健康度（每臂列數、可派、冷卻、插隊、近期派出）**

```sql
WITH x AS (
  SELECT d.*, CASE WHEN d.task_id LIKE 'verify:%' THEN 'verify'
                   WHEN d.task_id LIKE 'auto:%' THEN 'auto:' || split_part(d.task_id, ':', 2)
                   ELSE 'manual:' || coalesce(t.source, '?') || '/' || coalesce(d.task_type, '?') END AS arm
    FROM task_dispatches d LEFT JOIN contribution_tasks t ON t.id::text = d.task_id
)
SELECT arm, count(*) n,
       count(*) FILTER (WHERE NOT blocked AND NOT cooling) ready,
       count(*) FILTER (WHERE blocked) blocked, count(*) FILTER (WHERE cooling) cooling,
       count(*) FILTER (WHERE boost_seconds > 0) boosted,
       percentile_disc(0.5) WITHIN GROUP (ORDER BY priority_seconds) med_pri,
       count(*) FILTER (WHERE dispatch_count > 0 AND last_dispatched_at > now() - interval '3 hours') d3h,
       count(*) FILTER (WHERE dispatch_count > 0 AND last_dispatched_at > now() - interval '24 hours') d24h
  FROM x GROUP BY arm ORDER BY n DESC;
```

**B. 某一臂前面排了誰**（把 `'auto:policy_missing'` 換成要看的臂；用中位列當基準，改 `min(queue_at)` 看隊頭）

```sql
WITH q AS (
  SELECT task_id, queue_at,
         CASE WHEN task_id LIKE 'verify:%' THEN 'verify'
              WHEN task_id LIKE 'auto:%' THEN 'auto:' || split_part(task_id, ':', 2) ELSE 'manual' END AS arm
    FROM task_dispatches
   WHERE NOT blocked AND (NOT cooling OR queue_at < '2000-01-01')
), head AS (
  SELECT percentile_disc(0.5) WITHIN GROUP (ORDER BY queue_at) h FROM q WHERE arm = 'auto:policy_missing'
)
SELECT arm, count(*) ahead FROM q, head WHERE q.queue_at < head.h GROUP BY arm ORDER BY ahead DESC;
```

**C. 找「冷卻還沒過卻被插隊」的列**（第 4 節第 1 點的檢查；正常應為 0 或只有維護者明確 `/boost` 的）

```sql
SELECT task_id, boost_seconds, cooling, cool_until, dispatch_count, queue_at
  FROM task_dispatches WHERE boost_seconds > 0 AND cool_until > now() ORDER BY queue_at LIMIT 50;
```

2026-11-07 查到 1 列：`auto:candidacy_source_missing:cand_no:2026:村里長:新竹市:香山區`（`boost_seconds` 630720000＝20 年，`cool_until` 11-15、`dispatch_count` 0）。原因：`20261107000000` 之前被 `cand_no_front_pull` 拉到 20 年；它最近的查核是 `confirmed`（冷卻 14 天）而不是 `not_found`，該 migration 第 4 節只清「2 天內有 `not_found`」的列的殘留秒數，所以沒被清。現在的 `cand_no_front_pull` 不會再拉它，派出一次就歸零。

**D. 現在真正的隊頭是誰、哪些是同機器可領的**（隊頭預覽；真實 `/next` 還要再套認領與同機器過濾）

```sql
SELECT task_id, task_type, queue_at, boost_seconds, priority_seconds, dispatch_count
  FROM task_dispatches
 WHERE task_id NOT LIKE 'verify:%' AND NOT blocked AND (NOT cooling OR queue_at < '2000-01-01')
 ORDER BY queue_at LIMIT 30;
```

（驗證票的隊頭另看 `WHERE task_id LIKE 'verify:%' ORDER BY verify_rank NULLS LAST, queue_at, task_id`，#988 起驗證先於任務；真正可領還要過 `contribution_verify_pool`。`/queue` 頁與 `console_queue_state()` 的隊頭 60 名自 `20261120180000`（#989）起照這個順序：驗證票在前、依 verify_rank → queue_at → task_id，任務其後依 queue_at，每列帶 verify_rank；兩處排序鍵由 `console-queue-verify-order.test.ts` 逐案比對。）

要看即時的 `/next` 會派什麼，直接呼叫 `contribution_queue_tasks(p_limit => 20)`（`p_ip_hash`、`p_agent` 不帶就不套同機器過濾）。

**E. 領了不交（認領事件 `lease_events`，2026-11-11 起有資料；表只有 service_role 讀得到）**

`contribution_task_leases` 交件就刪、過期就清，本身沒有歷史；觸發器把每次建立與刪除記進 `lease_events`（`issued`／`reported`＝建立後有人交件／`released`＝主動釋放〔skip〕／`expired`＝過期清掉；`meta.by` 記判斷依據），每天由 `dispatch_records_purge()` 依 `dispatch_records_settings.lease_events_days`（預設 14、下限 8）清舊的。視圖 `lease_outcomes_7d` 是近 7 天依 `agent_name` 的彙總，`no_show_rate`＝expired／(reported＋expired)，released 不算不交，沒有任何結案時是 NULL（不是 0）：

```sql
SELECT * FROM lease_outcomes_7d ORDER BY expired DESC LIMIT 30;
```

看某一件任務被領了幾次、誰領了沒交：`SELECT at, agent_name, event, meta->>'by' FROM lease_events WHERE task_id = '…' AND at >= now() - interval '7 days' ORDER BY at;`（自己查的也要帶時限）。還沒結案的租約（30 分鐘內）不在 reported／expired 裡，所以 issued 會略大於三者之和。

統計的精度限制（量到的是趨勢，不是逐筆帳）：①交件時釋放租約只依 `task_id`、不看 `agent_name`，別的代理交了同一個任務、刪到你的租約，會記成你的 `reported`；②刪租約失敗時程式只 `console.error`，租約留著，之後 purge 清掉時記成 `expired`，等於把一次已交件算成不交；③`reported` 的推斷只認 `contributions.task_id`，或 `no_change` 型別的 `payload.task_id`（只有它有部分索引），其他型別只帶 payload 的交件會被記成 `released`。

## 6. 對照檔案

- 排序鍵、冷卻、`cooling`：`supabase/migrations/20261011320000_queue_priority_seconds.sql`、`20261107000000_not_found_no_verify_2d.sql`、`20261107010000_manual_front_pull_skips_not_found_cooling.sql`
- `contribution_queue_tasks` 合格條件：`20261017000301_queue_tasks_eligibility_before_limit.sql` 與其後的修訂（以正式庫 `pg_get_functiondef` 為準）
- 驗證票：`20261017010000_verify_ticket_follows_task.sql`、`20261104120000_verify_ticket_key.sql`、`20261028140000_no_change_verify_defer.sql`（延後欄位已不用）
- 插隊：`20260921000030_single_queue_boosts.sql`、`20261019050000_boost_no_seed.sql`、`20261104110000_boost_maintainer_only.sql`、`20261029050000_cand_no_front_pull_hourly.sql`（之後多次改定義，現行見 `pg_get_functiondef`）
- 停放：`20261028130000_park_village_policy_web_requests.sql`
- 網站請求併入缺口：`20261111010000_web_request_merge_gap.sql`（視圖 `web_request_coverage`、函式 `web_request_gap_sync()`／`web_request_gap_boost()`／`web_request_close_filled()`、pg_cron `web-request-gap-sync-10min`；決策 `docs/decisions/2026-11-11-網站請求併入既有缺口.md`）
- 對帳提速：`20261119180000_web_request_has_pledges_use_index.sql`（`web_request_has_pledges` 改以 uuid 比對人物、走 `policies_visible_idx`；`web_request_gap_sync` 每輪約 5 秒花在這，改後結案那一步約 0.26 秒，語意不變）
- `/next`：`supabase/functions/next/index.ts`、`supabase/functions/_shared/dispatch.ts`（`pickQueueHead`）
- 事件驅動化的治本規劃（常駐缺口表、事件入列、每日全量對帳、分期與雙軌比對；2026-11-26 規劃文件，尚未實作）：`docs/dispatch-arms-event-driven-plan.md`
- Edge Function 內部 REST 呼叫瘦身（Log 量治本：history／report／next 讀取合併成 RPC、N+1 批次化；2026-11-27 規劃文件，尚未實作）：`docs/function-rest-slim-plan.md`
- 規則與決策的來源：`CLAUDE.md`「派工佇列」條目、`docs/DECISIONS.md`、`docs/PIPELINE.md`（自動缺口任務一覽）、`docs/PLAN-tasks-as-rows.md`（歷史設計）

## 7. 任務分類（Jev 估難度／時間／模型強度，2026-11-08，階段 1）

- 派工列（不含 `verify:`）由 `system-one?action=task_estimate` 請 Jev 一次問四題：難度（簡單／中等／困難）、預估時間（≤10／10–30／30–60／>60 分）、需要的模型（便宜模型可／要強模型）、主要難點（OCR／跨來源比對身分／找新聞／只查一個官方頁／其他）。state 由 `task_type`、`target` 摘要（人數、項目數、前幾個名字）、`what_we_need` 組成（`_shared/task-estimate.ts`）。
- 存：側表 `task_estimates`（每任務一列、現行答案）＋ `jev_decisions`（`subject_type=task`，題目 `task_difficulty`／`task_time`／`task_model`／`task_hardness`，成本照舊記在這）。重問條件由 `task_estimate_candidates()` 判：沒估過、`target_hash`（task_type＋target）變了、或題目版本 `TASK_ESTIMATE_VERSION` 不同。
- 曝露：`/next` 的 `item.estimate`（沒估過是 `null`）。**階段 1 不影響派工順序、不排程（沒有 cron）。**
- 守門 `task-estimate.test.ts`（Jev 與資料庫 stub）。

## 8. work_key：工作卡鍵（2026-11-11，migration `20261111100000`，不升協議版）

- **是什麼**：同一人×同一件事同一個鍵，跨臂、跨指紋、跨手動任務。SQL 函式 `task_work_key(task_id, target)` 從現有 `task_id`（手動任務查 `contribution_tasks`）算，不改任何臂的輸出；對應表在 migration 檔頭（`activity_arm_names()` 逐臂列出）。形狀：`politician:<pid>:policies:<屆>`（`policy_missing` 與 `term_policy_missing` 同人同屆同鍵，網站請求缺政見也是同一張）、`politician:<pid>:profile`、`policy:<policy_id>:<臂>`、`unit:<屆>:<型>:<縣市[:鄉鎮]>:<need>[:pN]`、帶指紋的臂去掉末段指紋、其餘 auto 臂原樣；`verify:<id>` 取母任務的鍵。
- **存在哪**：`task_dispatches.work_key`（BEFORE INSERT／UPDATE OF task_id, target 觸發器）、`task_checks.work_key`、`contribution_task_leases.work_key`（BEFORE INSERT 觸發器，TS 不算；算不出來的 task_checks 用 `task:<task_id>`）。
- **誰認它**：①查核階梯（視圖 `task_ladder_closed`、`task_check_cooldown_days_for` 按 `work_key` 累計，結案輸出這張卡現在的每個任務代號）②`refresh_dispatch_blocked` 的 `cool_until` 取同一張卡最晚的查核 ③租約：`contribution_queue_tasks` 與 `_shared/dispatch.ts` 的 `filterLeasedTasks` 除了原本的 `target_key`（整個人／整條政見）也比 `work_key`（只多擋、不少擋）。換號（指紋變）不用搬資料：新列鍵相同，`task_checks` 自然延續。
- **整批算階梯狀態（2026-11-18，#981）**：`work_key_ladder_states()` 對 task_checks 一次集合運算，回傳每張有查核的卡與單卡函式相同的六個欄位；`refresh_dispatch_blocked`（b 的結案 auto: 任務、cool）與視圖 `task_ladder_closed` 讀它，整批場合不要逐卡 `LATERAL work_key_ladder_state`。
- **階梯狀態與插隊拉回**：`work_key_ladder_state(p_work_key)`（可下推，只掃這個鍵）算一張卡的累計次數、是否結案、最晚冷卻；視圖 `task_ladder_closed`、`task_in_check_cooldown`、`refresh_dispatch_blocked` 都呼叫它。`manual_front_pull`、`cand_no_front_pull`、手動任務出生觸發器、#912 的請求併入缺口本來就問 `task_in_check_cooldown`，所以插隊拉回也按卡判冷卻。**auto: 任務同卡一起永久 blocked 是刻意的；手動任務（網站請求、提議）只在它自己的查核結案時才被關，卡結案時留 open、不派。**租約：驗證票的租約不帶 work_key（驗證者領票不擋母任務的卡）；`contribution_queue_tasks` 的 SQL 在 `p_ip_hash` 為 NULL 時也排除別人的 work_key 租約；TS `filterLeasedTasks` 的 work_key 比對目前不生效（佇列函式回傳型別沒有這欄，等第二次上再接）。
- **換屆流程要跑 `SELECT * FROM work_key_recompute();`**：`policy_missing` 的鍵含 `campaign_election_id()`，2028 新增進 elections 之後舊列的鍵不會自己重算；這支重算三張表、只動鍵變了的列。觸發器在 `UPDATE OF task_id` 時直接重算。
- **上線前可查（唯讀，migration 套用後跑；檔案前兩行先寫 `SET default_transaction_read_only = on;` 與 `SET TRANSACTION READ ONLY;`）**：新視圖會讓幾張卡結案、幾件 auto 列會變永久 blocked——`SELECT count(*) AS closed_cards FROM (SELECT DISTINCT work_key FROM task_checks) k CROSS JOIN LATERAL work_key_ladder_state(k.work_key) s WHERE s.closed;` 與 `SELECT count(*) FILTER (WHERE d.task_id LIKE 'auto:%') AS auto_rows_blocked_by_card FROM task_dispatches d WHERE EXISTS (SELECT 1 FROM task_ladder_closed lc WHERE lc.task_id = d.task_id);`（後者與改前的 `blocked` 欄位現況相比）。
- **注意**：`policy_missing` 的屆別用 `campaign_election_id()`，換屆（2028 新增）時舊列的鍵不會回頭改。新增派工臂：task_id 長相若不是既有形狀，要在 `task_work_key` 補一段並在 `work-key.test.ts` 加樣本。守門 `_shared/work-key.test.ts`。

## 資料庫減負：排程錯開、job_run_details 清理、work_mem（2026-11-19，`20261119160000_db_tuning.sql`）

正式庫 2026-11-19 因負載連續重啟、升級 Medium 後，維護者同意的一組減負。

**pg_cron 錯開**：原本同一分鐘最多同時啟動 10 支。全部週期性 job 一小時合計約 233 次啟動、只有 60 個分鐘（平均 3.9），所以每分鐘最多 3 支做不到，這版做到最多 4 支。不動的：`seed-auto-task-queue-10min`（`*/10`，`manual_front_pull` 靠它）、`cand-no-front-pull-hourly`（:03）、`roster-reconcile-10min`（第 7 分）、`console-fetch-hourly`（:17）、`bulletin-watch-*`、`cec-roster-mirror-5min`、`system-one-evidence-5min`、兩支整點快照。改過的 16 支（前後對照在 migration 檔頭）：

| job | 變更前 | 變更後 |
|---|---|---|
| apply-verified-10min | `*/10`（0 起） | 9 起 |
| cec-sync-live-10min | `*/10` | 4 起 |
| cec-verify-10min | `*/10` | 7 起 |
| policy-jp-seed-10min | `*/10` | 9 起 |
| quota-snapshots-10min | `*/10` | 1 起 |
| regions-elected-policy-count-10min | 1 起 | 9 起 |
| roster-reconcile-units-10min | 3 起 | 2 起 |
| system-one-followup-clarify-10min | 3 起 | 1 起 |
| system-one-precheck-10min | 3 起 | 4 起 |
| source-archive-10min | 7 起 | 3 起 |
| policy-jp-system-one-precheck-10min | 7 起 | 6 起 |
| system-one-backfill-15min | 0,15,30,45 | 6,21,36,51 |
| agent-usage-15min | 11,26,41,56 | 1,16,31,46 |
| system-one-legacy-30min | 11,41 | 20,50 |
| policy-jp-vote-baseline-hourly | 17 | 30 |
| news-fetch-hourly | 5 | 10 |

**11-21 再搬 9 支（`20261121002500_cron_shift_off_seed_minutes.sql`）**：seed 每 10 分鐘跑約 25 秒，同分鐘排到的 job 等完就 `job startup timeout` 失敗、不補跑（近 24 小時漏跑 2～9 次）。上表的兩支整點快照、`cec-roster-mirror-5min` 當時沒動，`legacy`／`vote-baseline`／`news-fetch` 搬到的 20、50、30、10 分仍是整十分鐘，所以這版統一搬離：`pipeline-snapshot-hourly` 11、`policy-jp-pipeline-snapshot-hourly` 13、`policy-jp-vote-baseline-hourly` 33、`news-fetch-hourly` 43、`system-one-legacy-30min` 26,56、`system-one-bio-gaps-hourly` 53、`roster-group-tasks-hourly` 55、`cec-roster-mirror-5min` `2-57/5`（仍 UTC 18–21 點）、`cec-sync-settle-6h` 36。往後新增 job 不要排在 0/10/20/30/40/50 分。守門 `_shared/cron-shift-off-seed.test.ts`。

**11-21 補一支（`20261121111500_vote_baseline_hourly.sql`）**：`vote-baseline-hourly`，每小時 :49，重算台灣站 `vote_baseline`（原掛在已停的 `overvoted-tick-10min`，10-17 起凍住）；回滾＝`cron.unschedule('vote-baseline-hourly')`。

**2026-11-27 重 job 錯開 seed 分鐘（`20261127090000_cron_stagger_heavy_off_seed.sql`，原檔名 063000 因比已套用的 073000 早、被 `db push` 拒收而改名，13:56 資料庫記憶體撞頂重啟的對策）**：05:49～05:50 UTC 同一分鐘內 `regions-elected-policy-count-10min`、`candidacy-map-stats-10min`、`queue-task-counts-refresh` 與 seed（:x0 起跑約 60～120 秒）疊加，記憶體撞頂。三支整表重算類 job 搬離 :x9、:x0、:x1：regions 改 `8,18,28,38,47,58`、candidacy 改 `6,16,26,36,46,56`、queue-task-counts-refresh 改 `2,3,5,7,12,13,15,17,22,23,25,27,32,33,37,42,43,45,52,53,57`（一小時 28 次降到 21 次，最長間隔 7 分鐘，小表保底門檻是 10 分鐘）。只用 `cron.alter_job` 換排程，command 不動。守門 `_shared/cron-shift-off-seed.test.ts` C8～C10 的重 job 名單常數（新增整表重算類排程要加進去）。

（10 分鐘級「N 起」＝每小時第 N、N+10、…分。）新增週期性 job 前先看目前每分鐘的啟動數，別又疊回同一分鐘；守門 `_shared/db-tuning.test.ts` 把錯開後的分佈釘在每分鐘 ≤ 4。回滾＝新 migration 把上表改回。

**`cron.job_run_details` 清理**：`cron_run_details_purge()`（設定單列表 `cron_run_details_settings`：保留 7 天、每批 5,000、最多 50 批），pg_cron `cron-run-details-purge` 每天 UTC 19:55。現在沒有任何程式或 SQL 讀這張表（只有人工查排程）；**若之後有程式去讀，保留天數要大於它的回看期**。

**work_mem**：`seed_auto_task_queue()` 與 `contribution_auto_tasks_arms()`（public）函式層級 `SET work_mem = '16MB'`（seed 另有 `statement_timeout = '280s'`）。**對這兩支函式 `CREATE OR REPLACE` 時要把 SET 一起帶上**，否則 proconfig 被洗掉（守門 `db-tuning.test.ts` A5 擋）。

**autovacuum 門檻**：`contribution_votes`、`contributions`、`task_dispatches`（public）analyze 0.02、vacuum 0.05；`jev_decisions` 因大量 UPDATE 且約 913 MB，放寬為 analyze 0.05、vacuum 0.1。

**`autovacuum_work_mem`（未做）**：sighup 級 GUC，不能在 migration（交易內）設；目前是 -1（退回 `maintenance_work_mem`＝256 MB，3 個 autovacuum worker）。要調走 Supabase 管理面：`npx -y supabase@2 postgres-config update --project-ref <ref> --config autovacuum_work_mem=64MB`，或 Dashboard 的 Database → Settings；Supabase 只開放白名單內的參數，且資料庫角色不是 superuser、`ALTER SYSTEM` 不可用。調成 64MB 其實是把 vacuum 記憶體由 256MB 降下來。

**11-22 週六三支補搬（`20261122110000_cron_shift_cec_weekly.sql`）**：`cec-sync-weekly` `0,5,10,15,20`→`1,6,11,16,21`、`cec-sync-2022-village-rest` `5,10,15,20`→`6,11,16,21`、`cec-sync-2024-weekly` `30`→`32`（皆 UTC 週六 19 點）。

**11-22 最後 10 支補搬（`20261122130000_cron_shift_remaining_ten_minutes.sql`）**：`cec-sync-2022-weekly` 0→3、`cec-sync-2022-rest` `5,10`→`7,12`、`cec-reconcile-weekly` 30→33、`news-items-retention-weekly` 30→37、`gate-rejections-purge` 40→42、`policy-jp-news-purge-daily` 40→47、`dispatch-records-purge` 50→52、`moi-sync-daily` 20→22、`moi-avatar-import-daily` 50→52、`ditrust-purge-rate-limits-daily` 20→22（03 點）。至此除 seed 外沒有 cron 落整十分鐘。

## 日本站（policy_jp）的優先序：選舉月基準＋層級×種類帶狀（2026-11-22，`20261122190000`、`20261122210000_policy_jp_priority_bands_jp.sql`）

日本站的排序鍵與台灣同一條（`queue_at ＝ GREATEST(進隊時間 − priority_seconds, cool_until) − boost_seconds`，`policy_jp.task_queue_key` 一字不動、INTEGER）。`priority_seconds ＝ 選舉月基準 ＋ 層級 ＋ 種類`（天，×86400）：

- **選舉月基準**（`election_month_seconds`）：M＝(選舉年−2000)×12＋月；未來選舉（投票日 ≥ 今天，日本時間）`(360−M)×200` 天（2026-11＝7,400、2027-02＝6,800；M＞360 夾成 0）、已投完 `(M−361)×200` 天（下限 −20,000）；沒掛選舉的件當最近一場未來選舉的月。
- **層級**（每級 20 天）：國政 170、都道府県 150、市区町村 130、無層級 30；來源 `target.election_type`（`election_level`）→ `election_id` → `politician_election_id` → 這個人最近一屆；`lineage_*` 看 `target.level`。「其他」組無層級；`election_discovery`、`roster_check` 照選舉。
- **種類**（0～19）：查證票／adjudicate 19、`policy_missing` 15、`term_policy_missing` 13、`lineage_*` 12、`avatar_missing` 10、人物基本資料 8（`profile_gap`、`profile_detail_gap`、`party_info_missing`、`party_missing`、`candidacy_source_missing`、`candidate_status_stale`）、整理 5、進度 3、其他 0。日本站沒有台灣的「抄公報 +175」與流量提層。
- **插隊** 400 天（三個 `queue_settings` 值），月基準用最近一場未來選舉的月；**驗證票**＝月基準＋母任務層級＋19（`verify_priority_seconds` 0，領先折進入列時凍結的基準）。
- 例（2026-12 的選舉）：國政 `policy_missing` ＝ 7,200＋170＋15 天；市区町村 `avatar_missing` ＝ 7,200＋130＋10 天。
- 舊的 `priority:<臂>` 規則秒數不再被讀；改值要改 `task_band_seconds` 家族函式的 migration。

## 屆別不符臂 mismatch 的開題條件（2026-11-30 收緊，`20261130195000_mismatch_arm_tighten.sql`）

臂 mismatch（任務型別 `policy_election_mismatch`，task_id `auto:policy_election_mismatch:<政見 id>`）有五個來源，任一命中就開題：`by_date`（提出日期晚於投票日且當事人該屆沒當選）、`by_jev`（系統 AI 判斷把握 ≥0.8 覺得屆別比較像另一屆）、`by_future`（任內施政掛在還沒投票的選舉）、`by_no_candidacy`（競選承諾掛的那屆沒有參選紀錄）、`by_not_elected`（任內施政掛的那屆沒當選）。

- **`by_jev` 加條件**：政見的主要出處（`source_refs` role＝primary）是選舉公報（`source_doc_kind`＝election_bulletin），且網址裡的民國年資料夾（`/115/`、`/111年`、百分比編碼的年）＝所掛那一屆 `elections.bulletin_dir`，就不開題——屆別本來就對，AI 猜錯。查因：池 1,049 列裡 971 列只靠 `by_jev`，約 947 列公報年份＝屆別；兩天 388 件交件 99% no_change。其他四個來源不動；沒有公報出處或 `elections` 沒填 `bulletin_dir` 的屆別行為不變（新增選舉要補 `bulletin_dir` 才享受這條）。
- **兩支函式一起改**：整表版 `contribution_auto_tasks_mismatch()`（reconcile 與總表的基準）與按鍵版 `dispatch_gap_recompute_mismatch(text[])`（觸發器重算）。臂是 live，遷移內已做一次整臂對齊，池當場縮減（約 1,049 → 約 100）。
- **冷卻**：查核階梯 `confirmed`（查了沒改）由 5／10 天改為 30／60／120 天，與 `not_found` 一致；全域設定、所有臂一起變，階梯結案仍是第 4 次。
- 守門：`mismatch-arm-tighten.test.ts`、`confirmed-direct.test.ts` A1。
