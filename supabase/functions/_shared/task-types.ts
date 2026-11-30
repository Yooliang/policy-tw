/**
 * 任務型別 → 建議用哪一種貢獻型別回報。
 *
 * 這張表原本在 next/index.ts 與 tasks/index.ts 各抄一份，而且早就抄岔了：
 * tasks 那份停在六種，news_sweep／fix_disputed／policy_election_missing／roster_check
 * 四種任務從 /tasks 拿到的 suggested_contribution_type 一直是 null，沒有任何東西會紅。
 * 2026-09-13 加 election_result_missing 時踩到，收成一份。
 *
 * 新增自動缺口時只改這裡。protocol-guard.test.ts 會從 migration 的 SQL 把所有 task_type
 * 撈出來逐一比對，漏登記就紅。
 */
export const SUGGESTED_TYPE: Record<string, string> = {
  duplicate_politician: "merge_politician",
  // 政見重複清查：找到重複就對空泛的那筆提 removal；沒有重複用 no_change 回報（任務敘述有寫）
  duplicate_policy: "removal",
  // 不參選重查：在名單上就 correction 改回 registered；確實不在名單上用 no_change（outcome=confirmed）
  not_running_recheck: "correction",
  legacy_audit: "no_change",
  policy_missing: "policy",
  // 補任期政見（2026-10-02）：現任者那一屆當選時的競選政見，一樣用 policy 交（status 填 Campaign Pledge、election_id 填該屆）
  term_policy_missing: "policy",
  profile_detail_gap: "politician",
  profile_gap: "politician",
  policy_source_missing: "correction",
  // 來源存在但不支持內容（數字／承諾原文查無）：改寫或刪掉那段沒根據的文字，走 correction 改 policies.description；整筆都沒根據才 removal
  source_mismatch: "correction",
  progress_stale: "policy_progress",
  candidacy_source_missing: "candidacy",
  adjudicate: "adjudication",
  // 掃 RSS 找到的多半是新政見；既有政見的新進度就改用 policy_progress，任務敘述有寫
  news_sweep: "policy",
  // 修正任務多半是改既有資料；整筆不該存在的話改用 removal，任務敘述有寫
  fix_disputed: "correction",
  policy_election_missing: "correction",
  policy_election_mismatch: "correction",
  // 選舉結果要補在參選紀錄上（politician_elections.election_result），所以走 candidacy
  election_result_missing: "candidacy",
  // 整批補選舉結果（2026-10-06）：一個單位（屆別×選舉×縣市，村里長與代表到鄉鎮）一件，交一筆 election_results
  election_results_missing: "election_results",
  // 參選紀錄疑似掛錯人（2026-10-06）：不是這個人的 → reassign_candidacy 改掛；確認是同一人 → no_change confirmed
  candidacy_owner_mismatch: "reassign_candidacy",
  // 名單清查用同名的型別回報
  roster_check: "roster_check",
  // 應選名額（#344，2026-10-06）：一個縣市一種選舉，照選舉公告把每區名額交成一筆
  district_seats_missing: "district_seats",
  // 公民提問用 question_answer 回報（非自動缺口，所以守門測試不會要求它，但它一樣該有）
  question: "question_answer",
  // 登記截止後還掛著「傳聞參選」的：查登記名單後用 correction 改成 registered 或 not_running
  candidate_status_stale: "correction",
  // 「這不是政見？」：查證後多半是整筆移除，也可能是改分類（correction）或確認有效（no_change），
  // 任務敘述會把三條路都講清楚。這裡給最常見的那一種。
  // 2026-09-22 shuwei-huang 實跑 8 題：6 題是真政見只缺出處、只有 2 題是口號——預設建議 removal 會把人往刪的方向帶；
  // 常態是補 source_url（correction），真的不是政見再走 removal（做法裡三條路照舊）
  policy_validity: "correction",
  // 政見三要素（#364，2026-10-05）：從原文拆數值目標／達成期限／財源，交 policy_elements
  policy_elements_missing: "policy_elements",
  // 達成期限到了、期限後沒有進度：查做到沒有，交 policy_progress（查不到後續用 no_change）
  deadline_due: "policy_progress",
  // 查做了沒（2026-11-30）：一條政見×一個年度，拿縣市政府官方文件的候選頁核對；交 policy_progress（verdict＝有進度／查無公開進度／文件讀不到）
  progress_year_check: "policy_progress",
  // 蒐集當選者官網（2026-12-01）：找本人的官方網站，找到交 official_website；查無用 no_change（outcome=not_found）
  official_website_missing: "official_website",
  // 政策脈絡（#349，2026-10-06）：同一格政見裡找同一件事 → 建立／歸入脈絡；前後任 → 記交接；民意代表 → 照官方紀錄標角色；
  // 同類別上一級的脈絡 → 記上下級關聯（查無或沒有關係都用 no_change）
  lineage_candidate: "lineage",
  handover_missing: "lineage_handover",
  lineage_roles_missing: "lineage_participants",
  lineage_link_candidate: "lineage_link",
  // 脈絡現況（policy-ops#201 第 2 期）：沒有現況或過期，一條脈絡交一筆 lineage_status
  lineage_status_stale: "lineage_status",
  // 脈絡立場、事件缺口（policy-tw#675 第二期）：脈絡裡該表態的人還沒有立場、沒有事件或太久沒新事件，交 lineage_stance／lineage_event
  lineage_stance_missing: "lineage_stance",
  lineage_event_missing: "lineage_event",
  // 測試資料的人物（2026-10-06）：確認查無此人就用 removal 移除整個人；真有其人用 no_change
  placeholder_politician: "removal",
  // 政黨資訊缺口（#346 第二階段）：改名的界線日、名冊外政黨的對應、解散廢止的停用日，交 party_info
  party_info_missing: "party_info",
  // 地方基本統計（#508，2026-10-09）：縣市與鄉鎮市區缺人口／面積／總預算歲出／65歲以上比例，一個數值交一筆 regional_stat
  regional_stat_missing: "regional_stat",
  // 議題過寬拆細項（policy-ops#173 P1，2026-11-02）：一個縣市×議題交一份 policy_subtopics
  issue_too_broad: "policy_subtopics",
  // 照片二選一（2026-10-11，policy-ops#89）：挑新交的那張 → correction 改 avatar_url；留現有的 → no_change confirmed
  avatar_choice: "correction",
  // 參選紀錄縣市對不上（2026-10-31）：現有的錯 → correction 改 region_id；現有的對 → no_change confirmed
  region_mismatch: "correction",
};
