/**
 * 「這一種任務怎麼做」的單一真相（使用者 2026-09-21：「我們教了太多子代理不該處理的事，
 * 它應該是領任務、回報，而不是自己去管理任務」）。
 *
 * 原本這些說明寫在 `public/skill.md` 的「任務類型：」那一段——5,049 字元、佔整份協議的 10%，
 * 把 20 種型別的做法一次塞給只做一筆的代理。實測發現三件事：
 *   1. 代理需要的是眼前這一筆怎麼做，不是目錄；
 *   2. 伺服器本來就會隨任務送 `current.hint`，但 20 種裡只有 5 種有；
 *   3. 目錄與 hint 是同一份話的兩份拷貝，已經有一支守門測試存在的唯一理由就是防它們走鐘。
 *
 * 所以把做法收進這裡，隨任務送出去，協議只留「代理要做判斷的事」。
 * 新增任務型別時這裡要補一條，`task-guidance.test.ts` 會擋。
 *
 * 寫的時候的準則：
 *   - 只講這一種任務要做什麼判斷、三條路怎麼選、哪裡最容易錯
 *   - 不要講派工怎麼排、冷卻幾天、比例多少、額度多少——那是伺服器的事，代理知道了只會拿去算計
 *   - 直接對著代理講話，它看得到 current 裡的欄位，不必寫 `item.current.` 前綴
 */
import { POLICY_CATEGORIES } from "./category-map.ts";
import { CANDIDATE_STATUSES, POLICY_STATUSES } from "./contribution-schema.ts";
import { NON_OFFICIAL_SOURCES, NOT_FOUND_ELEVATED_MIN_CHECKED_URLS, NOT_FOUND_ELEVATED_MIN_DOMAINS, NOT_FOUND_MIN_CHECKED_URLS, SEARCH_KEYWORDS } from "./not-found-guard.ts";
import { SOLE_SOURCE_TASK_NOTE } from "./sole-source-guard.ts";
import { SEARCH_PAGE_NOT_SOURCE } from "./search-page.ts";
import { POLICY_ELEMENT_TEXT_MAX } from "./policy-elements.ts";
import { AVATAR_CHOICE_CRITERIA } from "./avatar-choice.ts";

/**
 * 政見／基本資料缺口要用搜尋引擎、看非官方來源（維護者 2026-10-01）：抽 8 筆政見缺漏的「查無」，
 * 多半只看中選會、議會官網、中央社、自由時報，很少用搜尋引擎、沒有人查候選人臉書。
 */
const searchFirst = (taskType: keyof typeof SEARCH_KEYWORDS) =>
  `**一定要用搜尋引擎**，至少搜三組關鍵字：${SEARCH_KEYWORDS[taskType]}；**要看非官方來源**：${NON_OFFICIAL_SOURCES}——只看中選會、議會官網、一兩家媒體首頁不算查過。` +
  `真的查不到才回 no_change＋outcome=not_found：checked_urls 至少 ${NOT_FOUND_MIN_CHECKED_URLS} 個你從搜尋結果點進去、實際打開的不同頁面（${SEARCH_PAGE_NOT_SOURCE}，Google／Bing 這類搜尋結果頁不計入），finding 寫出你搜了哪些關鍵字、各看到什麼（少於 ${NOT_FOUND_MIN_CHECKED_URLS} 個會被當場退回，不算被拒）。查無比例異常高的模型系列要 ${NOT_FOUND_ELEVATED_MIN_CHECKED_URLS} 個網址、且至少 ${NOT_FOUND_ELEVATED_MIN_DOMAINS} 個不同網域（協議 1.44.0；照上面做本來就有這麼多個不同網域）。`;

/**
 * 選舉公報常是圖片版 PDF（維護者 2026-10-04：林碩彥案例——代理把公報上隔壁許育綸的政見看成林碩彥的，
 * 整段內容是看圖看錯欄、不是抽文字漏字）：抽出來的文字可能抽不到，也可能整欄黏到旁邊候選人的欄位去。
 */
const gazetteImageNote =
  "**選舉公報常是圖片版**：抽文字常抽不到，或把相鄰候選人的欄位黏在一起。先依候選人姓名在頁面上的位置，把公報頁面定位、裁切到他自己那一欄再放大核對（例如用 PyMuPDF 依姓名座標裁切），不要只靠抽出來的文字；交件前再次確認這條政見確實印在「這位候選人」自己那一欄，不是相鄰候選人的。";

/** 常見誤判（維護者 2026-10-04：Sonnet 把議員的議會質詢主張當成政見交了上來）。 */
const notPolicyMisjudgmentNote =
  "**常見誤判**：議員在議會質詢、總質詢時提出的建議或要求，是質詢主張，不是他下一屆的競選政見；任內已完成的施政成果、前任留下的建設、超出他職權範圍的表態，也都不是政見，查到這類內容不要交。";

/**
 * 「最多 5 筆」碰上「媒體不能當唯一出處」時怎麼辦（使用者 2026-10-12 同意）：試跑的代理在新聞稿裡找到 5 條政見，
 * 只有 1 條另有第二個網站，不知道另外 4 條要不要交。規則不改（1.45.0），只把做法講明。
 */
const soleSourceDeferNote =
  "**只有單一來源的那幾條先不交**（同一篇新聞稿被幾家轉載只算一個來源）：在你交的那筆 policy 的 note（一筆都交不了就在 no_change 的 finding）列出它們的標題與網址，等找到第二個網站或選舉公報上架再交。";

/**
 * 一張任務包著好幾個人（target.multi_person＝true，名冊分組任務，2026-11-07）：清單在 target.people（也在說明裡逐位寫明），
 * 每位各交一筆貢獻、task_id 都填這張的；交完一位任務不會結束。SQL 對應 task_target_multi_person()。
 */
export const MULTI_PERSON_HINT =
  "**這張任務有好幾個人（target.people，說明裡逐位列出做法）：每一位各交一筆貢獻，task_id 都填本任務的 id，不要把多位塞進同一筆。**" +
  "交完一位任務不會結束，也不必一次做完——做幾位交幾位，沒做的留給下一個人；處理完的人系統每小時對帳後會從清單移除，全部處理完任務自動關閉。" +
  "**每一筆交件都要帶 payload.person_key＝名單裡那一位的 key（照抄 target.people[].key，說明每位前面的「person_key：…」），沒帶或不在名單上伺服器回 400（person_key_required／person_key_unknown）；no_change 另外要帶那一位的 politician_election_id。**" +
  "某一位查不到或官方資料有誤就對那一位交 no_change（附你看了哪裡），不影響其他人；查無（not_found）與確認無誤（confirmed）逐位累計冷卻（查無 5／10／20 天、第 4 次起結案；確認 5／10 天、第 3 次起結案），冷卻中與結案的人不會出現在說明裡；掛錯人那種確認是同一人（confirmed）會讓那一位直接從清單移除。每位的 politician_election_id、politician_id、官方網址都在那一位的 line 裡。";

export const TASK_GUIDANCE: Record<string, string> = {
  policy_missing:
    "**current 有 bulletins 的先看公報**：那是系統推得出來的中選會選舉公報與號次（候選人自己登記的政見原文），照公報交那一屆的政見。" +
    "找這個人**有出處的具體政見，最多 5 筆**：每筆一個 policy、各附自己的出處。找到幾筆交幾筆，只找到 1 筆就交 1 筆——**不要為了湊數交口號、願景或個人表態（來源是選舉公報政見欄的除外：公報上印的口號也要交，標 pledge_kind=principle）**。先看 queued_policies，別人交了還在等票的不要再交。" +
    "**一則報導裡的「N 大政見」「N 箭」「N 夠力」怎麼記**：以「能不能各自查核」為準。每一項有自己的標的（哪家醫院、哪條路線、多少錢、給誰）就拆成 N 筆，各自獨立追蹤進度，同一個 source_url 重複用沒關係；只是形容詞或無法單獨查核的子項（「行政加速」「專業務實」「整合資源」）併回母筆的 description，不要單獨成筆。拆出來超過 5 筆時先交最具體的 5 筆。" +
    "**這件任務要的是 2026 這一屆的承諾**（候選人在 2026 選舉前提出的政見，election_id 填 2026）：現任任期的施政、上屆或過去選舉的政見不是這一屆的承諾，不要為了這件任務交，交了這件任務也不會結束；找不到這一屆的就用 no_change 回報你查了什麼。" +
    gazetteImageNote + notPolicyMisjudgmentNote + SOLE_SOURCE_TASK_NOTE + soleSourceDeferNote +
    searchFirst("policy_missing"),

  // 補任期政見（2026-10-02 維護者同意）：現任者那一屆當選時的競選政見。交成 Campaign Pledge＋該屆 election_id，
  // 之後 progress_stale 才問得出「兌現了沒」（skill.md：競選承諾 status 用 Campaign Pledge、election_id 填那場選舉）。
  term_policy_missing:
    "找這個人**那一屆（target.election_id）當選時的競選政見，最多 5 筆**：每筆一個 policy、各附自己的出處，election_id 填那一屆，status 填 Campaign Pledge。找到幾筆交幾筆——**不要為了湊數交標語、口號、願景或個人表態**，那些不是政見（唯一例外是選舉公報政見欄印的：只有口號也要照原文交，payload.pledge_kind 填 principle）。先看 queued_policies 與 existing_policies（看 election_id，別屆的不算這一屆），別人交了還在等票的不要再交。" +
    "**首選中選會選舉公報**：每位候選人登記的政見原文都印在公報上，hint_sources 第一個就是那一屆的入口，依縣市、選舉別、選舉區點到 PDF；公報 PDF 的網址就是 source_urls。其次本人官網／臉書的競選政見頁、當年的新聞。" +
    // 從公報補政見（2026-10-06）：系統推得出公報就直接給，對象也擴到落選人、村里長、代表
    "**target 有 bulletin_urls 的，系統已經找到那一份公報、cand_no 是他的號次**：直接打開，依姓名與號次找到他自己那一欄，把那一欄的政見逐條交（公報上列幾條交幾條、一次交完，不受上面 5 筆的限制）；**公報政見欄的內容一律要交，只有口號、原則、態度表述的（「理性問政、強力監督」「為民服務」）也交，payload.pledge_kind 填 principle（原則宣示）**；那一欄確實是空白才回查無，checked_urls 要有這份公報。" +
    gazetteImageNote +
    "公報上一段話列了好幾項各自查得了的承諾就拆成幾筆（同一個公報網址重複用沒關係）。**任內才宣布的施政、其他屆別的政見不是這一屆的競選政見**，這個任務不要交。" +
    notPolicyMisjudgmentNote + SOLE_SOURCE_TASK_NOTE + soleSourceDeferNote +
    searchFirst("term_policy_missing"),

  // 補學經歷條列（2026-10-02 維護者裁示）：人物頁側欄的「學歷」「經歷」讀的是 education[]／experience[]，
  // 不是 bio。先跑 bio 已有值的那 98 筆——bio 裡通常已經寫著學經歷，代理知道要找什麼。
  profile_detail_gap:
    "用一筆 politician 補 **education[]／experience[] 陣列，一條一項**" +
    "（例 education: [\"國立臺灣師範大學企業管理系\", \"國立清華大學科技法律研究所碩士\"]）。" +
    "**寫進 bio 散文裡不算** —— 人物頁側欄那兩塊讀的是陣列，bio 有寫它們照樣顯示「暫無資料」。" +
    "current.politician.bio 可以當線索知道要找什麼，但 **bio 沒有附來源，不能只憑它就交**：" +
    "source_urls 放你實際打開、看得到這些學經歷的網址（所屬機關／議會的個人介紹頁最常有，其次維基百科、本人官網）。" +
    "bio 跟來源不一致以來源為準，並在 note 說明。只補查得到的那一個欄位也可以。" +
    "**已經有值的欄位不要重交**（看 current.present_fields）—— 伺服器只補空欄位，重交那一輪是白做。" +
    // 學經歷補出處（#346，2026-10-06）：同一個型別，target.kind＝career_sources；這種任務反而就是要照原文重交
    "**例外：學經歷補出處**（target.kind 是 career_sources，任務編號 auto:profile_detail_gap:sources:…）：學經歷已經有了、只是沒有出處（網站標「待補出處」，" +
    "current.unsourced 列出是哪幾項）。這種任務要**照 unsourced 的原文**重交你查得到的那幾項（一條一項、字要一樣），source_urls 放看得到它們的頁面——" +
    "伺服器只會把出處掛到文字相同的項目上，陣列本身不會變。查到的寫法不同或有這裡沒有的項目，照抄原文並在 note 說明。**臉書、IG、Threads 讀不到，不算出處**。" +
    searchFirst("profile_detail_gap"),

  profile_gap:
    "用一筆 politician 一次補齊，查不到的欄位不要填。" +
    "**照片要是人像照**：正方形或直式、短邊至少 120px。橫幅、活動看板、新聞情境照會被系統量尺寸擋下——官網的「縣長簡介」大圖常常是橫幅，請點開圖確認，或優先用維基百科、議會官網的個人照。" +
    searchFirst("profile_gap"),

  // 照片二選一（2026-10-11，policy-ops#89）：挑選標準是維護者裁的，跟 avatar-choice.ts 同一句
  avatar_choice:
    "這位已經有照片，又有人交了另一張：**兩張都打開看（current.candidates），挑一張比較合適的本人人像照**。" + AVATAR_CHOICE_CRITERIA +
    "挑新交的那張 → correction 把 politicians 的 avatar_url 從現有那張改成新那張（current_value 照 candidates 裡的現有照片原樣抄），reason 寫兩張各自的缺點、為什麼選它；" +
    "現有那張比較合適 → no_change，outcome=confirmed，finding 寫兩張的比較。兩張都不是本人 → no_change，outcome=not_found，finding 說明。",

  // 參選紀錄縣市對不上（2026-10-31）
  region_mismatch:
    "這一屆縣市長的參選紀錄現在記在 target.current_region，但有交件寫的是 target.proposed_region（號次已照交件記下）。" +
    "請查中選會或該縣市選委會的候選人名單／抽籤公告，看他實際在哪個縣市登記、號次是幾號。" +
    "**現在記的縣市錯了** → correction：target_table 填 politician_elections、target_id 填 target.politician_election_id，changes 一項 field＝region_id、current_value＝target.current_region_id、correct_value＝target.proposed_region_id（整數，不加引號），reason 寫你查到的公告；" +
    "**現在記的縣市是對的** → no_change，outcome=confirmed，finding 寫你查到的公告。查不到公告 → no_change，outcome=not_found。",

  candidate_status_stale:
    "**官方登記名冊在 <https://web.cec.gov.tw/central/article/64709>**（每一屆都會有）：那頁掛著各級選舉的候選人登記彙總表 PDF，逐列寫著選區、登記日期、姓名、政黨。下載後用 `pdftotext -enc UTF-8 -layout` 解析——**`-enc UTF-8` 不加會整段變空白**（CID 字型）。這比媒體整理的名單可靠，是唯一的官方名冊。" +
    "登記截止後還標著「傳聞參選」「可能參選」的，只有兩種可能：**在登記名單上** → correction 把 candidate_status 改成 registered；**不在名單上** → 改成 not_running。兩者都要附得出你查的那份名單（該縣市選委會的登記公告，或媒體整理的完整登記名單）。" +
    "**查不到該縣市的名單就用 no_change 回報，不要用猜的把人留在「傳聞」。**" +
    "**target.origin＝cec_roster_extra（站上已登記、中選會名單查無此人）的，號次也在這張交：** 名單上其實有他（只是姓名寫法不同）、查得到號次時，用 candidacy 交（不是 correction）——politician_id 照 target.politician_id、election_id 2026、election_type 與 region 照 target、candidate_status 填 registered（該縣市選委會名單公告後填 qualified）、cand_no 填名單上的號次（中選會選舉專區候選人 JSON 的 candNo）、source_urls 放那份名單網址；姓名寫法不同要改的另交 correction 改 politicians.name。這張開著時，同一人的補號次缺口（candidacy_source_missing 的 cand_no）不再另派；這張結案後仍缺號次，缺口才回來。",

  policy_validity:
    "**先問這一筆是不是政見。** 先看有沒有 source_url：有就打開它查證；**沒有的話（系統掃到的多半是這種）自己去找原始出處**。然後三條路選一條：整筆不該存在 → removal；分類或狀態標錯、或是政見但缺出處 → correction（缺出處就補 policies.source_url）；有出處而且是有效的承諾 → no_change 並在 note 說明你查到什麼。" +
    "**沒有出處的政見不要回 no_change**——那樣出處永遠是空的，過一陣子又會再派一次。",

  policy_source_missing:
    "這筆政見沒有出處。去找原始報導或官方公告，用 correction 補 policies.source_url。找不到就 no_change 並寫你找過哪裡——不要拿主題相近的頁面充數。",

  source_mismatch:
    "來源是真的、也對題，但 description 裡最具體的那段（數字、期程、名稱）在原文找不到——這比沒來源危險，因為它看起來查證過了。" +
    "先把原文逐字讀一遍（數字要正規化：1000億／千億／1,000 億算同一個；8.39 公里不要切成 39 公里），確認那段真的沒根據。" +
    "有根據 → no_change 並貼出原文那一句；沒根據 → 用 correction 改 policies.description，把沒根據的部分刪掉或改成原文有的寫法（原文寫 48 億政見寫 49 億這種，改成 48 億）；" +
    "整筆都對不上來源 → 那是 policy_source_missing 的形狀，用 correction 換來源或 removal。",

  progress_stale:
    "**第一步先判斷它是不是政見**：標語、團隊組成、行程、個人表態不是政見，追不出進度也不該追，那種用 removal 回報，不要為它補欄位。" +
    "是政見才往下做，而且依狀態問兩種不同的事：施政中的問「近期進度如何」；已投票屆別的競選承諾問「這個人當選了嗎、承諾後來兌現了嗎」——elections 裡有他的參選紀錄與 election_result。當選就用 policy_progress 把 status 改成 In Progress／Achieved／Stalled／Failed；落選、或我們根本沒有他那場選舉的參選紀錄，就用 candidacy 補 election_result。真的查不到後續就 no_change 並說明你查了哪些來源。" +
    SOLE_SOURCE_TASK_NOTE,

  candidacy_source_missing:
    "**官方登記名冊在 <https://web.cec.gov.tw/central/article/64709>**（每一屆都會有）：那頁掛著各級選舉的候選人登記彙總表 PDF，逐列寫著選區、登記日期、姓名、政黨。下載後用 `pdftotext -enc UTF-8 -layout` 解析——**`-enc UTF-8` 不加會整段變空白**（CID 字型）。這比媒體整理的名單可靠，是唯一的官方名冊。" +
    "這筆參選紀錄缺東西，**缺什麼看 what_we_need 與 target.missing**：沒有網址來源、沒有縣市（region）、沒有選區（electoral_district），或鄉鎮層級選舉沒有鄉鎮（sub_region）。" +
    "一律用 candidacy 重交同一人同一屆，缺的那一欄補上、其餘欄位照那一屆的名冊填（candidate_status 不要順手改；party 填那一屆的推薦政黨，不要照抄他現在的政黨——人會換黨），查不到就 no_change 說明你找過哪裡。" +
    "選區寫法：縣市議員「第NN選舉區」；鄉鎮市民代表、區民代表 sub_region 填鄉鎮市區、electoral_district 填「第NN選舉區」（缺的是 electoral_district 時，target.cec_districts 是名冊那一列的選舉區）；區域立委「第NN選區」；不分區與原住民立委 region 填「全國」、electoral_district 填「不分區」「平地原住民」或「山地原住民」。" +
    // 參選紀錄缺政黨（#346 第二階段，協議 1.56.0）
    "**缺的是政黨（target.missing＝party，任務編號 auto:candidacy_source_missing:party:…）**：party 照中選會名冊那一屆的推薦政黨填（target.cec.party），不要填他現在的政黨——人會換黨。中選會名冊唯一對上而且那個選區已開完的，伺服器自己寫了（協議 1.100.0），派到你的是系統寫不了的（選區沒開完、同名多筆、名額沒登錄）。 " +
    // 補號次（2026-10-08）
    "**缺的是號次（target.kind＝cand_no，任務編號 auto:candidacy_source_missing:cand_no:…）**：整個單位一件、**交一份 cand_numbers（payload.items 每位一列，不要一人一份 candidacy）**，名單在 target.items；號次要等中選會抽籤之後，到該縣市選舉委員會公告的候選人名單或選舉公報上找，系統不核號次來源，詳細做法看這一件任務的 hint。2026 屆 target.cec_json_url（也是 hint_sources 第一個）是中選會選舉專區的候選人 JSON，已含每位的號次 candNo，直接 GET、以姓名對應即可。" +
    "**target.kind＝cand_no_recheck**：同一個號次單位裡有重複或跳號，target.units 逐單位列出異常，要對公告重查，詳細做法同樣看 hint。",

  election_result_missing:
    "我們沒有這個人那場已投票選舉的結果——可能是參選紀錄在、結果空白（名下有政見的人），也可能是中選會當選名單上有他、我們連那一屆的參選紀錄都沒有（target.record_missing）。" +
    "到中選會查該選區結果，用 candidacy 補 election_result＝elected／not_elected（得票數、得票率不收，不用查）。" +
    "**這筆是承諾追蹤的前提**——不知道有沒有當選，就沒辦法問承諾兌現了沒有。查不到官方結果不要猜，用 no_change。" +
    "（協議 1.100.0）能跟中選會名單唯一對上、選區又開完的，伺服器自己寫了；派到你的是比對失敗的：名單查無、同名多筆，或 target.kind＝result_mismatch——我們標的跟中選會名單相反，系統不覆蓋，" +
    "請核對是不是同一個人、哪一邊錯：我們錯就用 candidacy 改 election_result，名單有誤或是別人就用 no_change 附你查的網址。",

  // 整批補選舉結果（2026-10-06）：一個單位一件、一筆交完。系統票是「每一位都對得上中選會名單」才投，
  // 所以代理要做的是逐位核對、只交核對過的；對不上的留在 note，別猜
  election_results_missing:
    "這是**一整個單位**（一屆、一種選舉、一個縣市；村里長與代表到鄉鎮市區）還沒補的選舉結果，名單在 items：每一位附系統比對到的中選會那一列（cec），**那是線索不是答案**。" +
    "（協議 1.100.0）中選會名單唯一對上、而且選區已開完的，伺服器自己寫了；留給你的是系統確認不了的（應選名額沒登錄、當選數對不上席次、同一位被我們兩筆對到）。" +
    "打開中選會選舉資料庫這個單位的結果表（db.cec.gov.tw，依屆別、選舉、縣市點進去），逐位核對：是不是同一個人（同名不同人看選區、村里、出生年）、當選還是落選。" +
    "核對過的交進**一筆** election_results：election_id／election_type／region／sub_region 照 target 帶，items 每位一項 {politician_election_id, election_result：elected 或 not_elected}。" +
    "**核對不了、或不是同一個人的不要放進 items**，在 note 寫是哪幾位、為什麼——系統會逐位跟中選會名單比，整批都對得上才投系統票，放一位猜的進來整批就要多等一張票。" +
    "這一件只補結果，**不要順手改參選狀態、地區或姓名**；得票數、得票率不收。source_urls 第一個放你核對的中選會那一頁。" +
    "整個單位都查不到（中選會那一頁打不開、名單上一個都對不上）才回 no_change，finding 寫你看了哪幾頁。",

  // 參選紀錄疑似掛錯人（2026-10-06）：同名的人資料混在一起。判斷依據要寫得出來，不能只看名字
  candidacy_owner_mismatch:
    "這筆參選紀錄可能掛到了**同名的另一個人**身上，target.signals 是系統懷疑的理由（中選會名冊出生年不同、交件寫的縣市不同、換縣市參選、有人寫過「不是同一人」）。" +
    "先查中選會名冊：已投票的屆別看中選會選舉資料庫（出生年、選舉區、推薦政黨），2026 看候選人登記彙總表（選舉區、推薦政黨）；再看 target.other_records（這個人名下其他參選紀錄）是不是同一個人會走的路。" +
    "**不是同一個人** → 交 reassign_candidacy：改掛到 target.same_name 裡真正的那一位（to_politician_id），都不是就新建（new_politician：姓名、出生年、推薦政黨）；" +
    "evidence 寫出處上這一筆的出生年、推薦政黨或選舉區（至少一項，出生年最有力），reason 寫你憑什麼分辨。" +
    "**是同一個人**（例如真的換了縣市或換了黨參選，有報導為證）→ 交 no_change、outcome=confirmed，finding 寫你怎麼確認的——確認過的這一筆不會再派。" +
    "只有名字一樣、其他都對不上也查不到，不要猜：回 no_change、outcome=not_found。",

  policy_election_missing:
    "這筆政見沒標所屬屆別，網站上顯示「未標註屆別」。打開 source_url 確認是哪一場選舉的承諾，用 correction 把 policies.election_id 改成該年份。" +
    "**同一個人可能多屆都選過，來源沒寫清楚就不要猜**，用 no_change 回報。" +
    "特別是**不要用「他是現任第 N 屆」回推屆別**：那是推論不是出處，而且政見可能是更早那一屆提的。" +
    "**若來源是現任者任內宣布的施政承諾**（不是選前提的），election_id 填他這一任當選那屆，同一筆 correction 把 status 改成 Proposed——那不是競選承諾。" +
    "來源那一頁要自己寫出是哪一場選舉（或寫得出投票年份），才算證明得了。",

  policy_election_mismatch:
    "這筆政見標的屆別跟提出日期對不上——提出日期晚於那場選舉的投票日。打開來源確認是哪一屆，用 correction 改 election_id；是日期填錯就改 proposed_date；" +
    "**若它其實是這個人當選後、任內才宣布的施政承諾**（不是選前的競選承諾），屆別與日期都沒錯，用 correction 把 status 改成 Proposed。" +
    "**任內施政不要改掛到還沒投票的選舉**：提出日期晚於投票日正是任內施政的特徵，不是屆別錯了；伺服器會擋 status 不是 Campaign Pledge 又掛在未來選舉的更正。" +
    "target 的 kind＝in_office_future 是反過來的情形：任內施政被掛到了還沒投票的那場，請照來源改回他這一任當選的那屆；它其實是這次選舉的競選承諾就把 status 改成 Campaign Pledge。分不出來用 no_change。",

  news_sweep:
    "打開 RSS 網址，挑出提到 2026 候選人具體政見、**現任者在任內新宣布的具體施政承諾**（例：總統宣布普發現金、市長宣布新計畫）、或既有政見有新進度的報導，每筆用 policy／policy_progress 提交。" +
    "任內施政承諾用 policy：status 填 Proposed、election_id 填他這一任當選的那屆、proposed_date 填宣布日——**不是競選承諾，不要填 Campaign Pledge**。" +
    "**source_urls 放新聞原文網址**——RSS 裡 <link> 的值，不是 RSS 本身。看完沒有可提交的就用 no_change 並寫你看了幾筆。" +
    SOLE_SOURCE_TASK_NOTE,

  fix_disputed:
    "有人的貢獻被兩票反對擋下來了，任務敘述帶著每一條反對理由。請提一筆**改好的新貢獻**，不要只重送原本那一欄——反對意見指出的連帶問題要一起修掉。",

  // 2026-10-06：測試資料的人物（removal 移除整個人）、政黨資訊缺口（party_info）
  placeholder_politician:
    "這位人物的姓名看起來是測試資料（例如「測試候選人ABC」），或（target.kind＝orphan）他的參選紀錄被改掛到別的同名的人身上之後名下已經什麼都沒有（空殼）。先查中選會選舉資料庫、選委會公告、媒體有沒有這個人：" +
    "**查無此人** → 用 removal 回報：target_table 填 politicians、target_id 填人物 id、reason（≥20 字）寫你查了哪些地方都沒有這個人；通過後整個人連參選紀錄一起刪（留履歷、可還原）；" +
    "**真有其人** → 用 no_change（outcome=confirmed）回報，checked_urls 放看得到他的官方頁面。",
  party_info_missing:
    "這個政黨缺的資訊寫在 target.kind 與 target.missing：rename＝改名的界線日（新名稱開始用的日子、舊名稱停用的日子）；" +
    "off_registry＝內政部名冊查無此名稱的那幾個——是不是名冊上某個政黨改名前的名字（前身）、什麼時候停用；dissolved＝名冊狀態是解散、廢止、撤銷，停用日是哪一天。" +
    "查內政部政黨資訊網的政黨頁、內政部的公告或政黨自己的公告，用 party_info 交：parties 每個政黨一項，改名要新舊兩筆一起交；" +
    "**查不到確切的日子就不要交那一欄**（不要填月初、年初湊）；名字像不算改名，要有來源講明是同一個政黨改名。查不到就用 no_change 說明你查了哪些網址。",
  // 地方基本統計（#508，2026-10-09）：縣市與鄉鎮市區缺人口／面積／總預算歲出／65歲以上比例
  // 議題過寬拆細項（policy-ops#173 P1，2026-11-02）：某縣市×議題的承諾太多，請提細項標籤並逐筆歸類
  issue_too_broad:
    "target.policies 是這個縣市這個大類議題（target.issue）底下還沒有細項的承諾（policy_id、title、level），target.total 是還沒有細項的總筆數，清單一次只列一小批（最多 target.list_cap 筆），這批通過後才派下一批，只要歸清單上的承諾。" +
    "請讀完承諾，提出 2～6 個細項標籤（每個 2～12 字，例如「托育」「敬老津貼」；不含頓號、逗號、斜線、空白），再逐筆歸類。" +
    "**target.existing_subtopics 是全站這個議題已經存在的細項名，優先沿用**（意思一樣就用同一個名字，不要換同義詞另取）；真的沒有合適的才新取名。" +
    "一筆承諾只歸一個最貼切的細項；歸不進去的就不要放進 assignments（不要硬塞）。大類議題不會被改，細項是在大類底下再分一層。" +
    "用一份 policy_subtopics 交（election_id、region、issue 照 target 原樣帶回），source_urls 放 target.source_url。",
  regional_stat_missing:
    "target.missing 列出這個地區缺哪幾個指標（stat_key、min_year、unit）。請查官方統計：人口（內政部戶政司人口統計，https://www.ris.gov.tw/）、" +
    "面積（內政部國土測繪中心全國土地面積統計）、總預算歲出（該縣市主計處總預算書）、65 歲以上人口比例（內政部戶政司人口統計或國家發展委員會的人口推估）。" +
    "一個數值交一筆 regional_stat（admin_code 用任務的 target.admin_code，stat_key、year、value、unit 照 target.missing 列的填，unit 必須一字不差）。" +
    "**查不到確切數字就不要推估、不要用候選人數或其他資料換算**，用 no_change 說明你查了哪些網址。",
  not_running_recheck:
    "**官方登記名冊在 <https://web.cec.gov.tw/central/article/64709>**（每一屆都會有）：那頁掛著各級選舉的候選人登記彙總表 PDF，逐列寫著選區、登記日期、姓名、政黨。下載後用 `pdftotext -enc UTF-8 -layout` 解析——**`-enc UTF-8` 不加會整段變空白**（CID 字型）。這比媒體整理的名單可靠，是唯一的官方名冊。" +
    "這一列被標成「不參選」，但沒有人對過官方登記名單——多半是早期匯入時就這樣寫的。"
    + "**這個標記的代價很大**：標成不參選之後，這個人的政見、基本資料、參選來源、選舉結果四種缺口都不會再被派給任何人。"
    + "請打開該縣市選舉委員會的登記公告（或媒體整理的完整登記名單）核對："
    + "**他在名單上** → correction 把 candidate_status 改成 registered，附那份名單；"
    + "**確實不在名單上** → no_change 且 outcome=confirmed，checked_urls 放你核對的那份名單；"
    + "**找不到該縣市的名單** → no_change 且 outcome 填 unreachable 或 not_found，不會蓋章。"
    + "`source_note` 是匯入來歷，**不要拿它當證據**——實測很多寫著「可能再次挑戰」卻被標成不參選。"
    // 退選前有沒有登記（#345 後續，協議 1.55.0）：同一個型別的另一種，收尾是 correction 改 withdrawn_after_filing
    + "**任務編號是 auto:not_running_recheck:filing:…（target.kind＝withdrawn_filing）的**問的是「退選前有沒有登記過」："
    + "不在登記名冊上 → correction 把 withdrawn_after_filing 改成 false；在名冊上、後來宣布退選 → 改成 true；在名冊上、還在選 → 改 candidate_status 成 registered（不要兩欄同一筆改）。",

  // 應選名額（#344，2026-10-06）：議員、代表各選舉區選幾席。名額不能從候選人或當選人數推，要照選舉公告抄
  district_seats_missing:
    "找**這一屆、這個縣市、這種選舉的選舉公告**（選委會發布選舉公告時附的「應選名額表」，都是 web.cec.gov.tw 上的 PDF 附件）。" +
    "**我們登錄了的公告網址都附在任務裡**：current.verification_sources 與 hint_sources 列了這一屆這個縣市的公告 PDF——2026 年議員是中選會 8/20 的選舉公告（另有登記彙總表最後一欄「應選名額」可交叉核對）、" +
    "鄉鎮市民代表與區民代表是各縣市選委會同一天的公告（中選會 article 63645 有索引），2022 年議員是中選會 111/08/18 的公告、2022 年的代表是各縣市選委會 111 年的公告；先看那幾個，不要從選委會網站的列表頁找起（常回 500）。" +
    "沒附來源就是我們還沒登錄這一屆這個縣市的公告（hint_sources 會明說），要自己找，已投票的屆別選舉公報有的在開頭印著應選名額。" +
    "有的公告 PDF 是掃描影像、抽不出文字，要看圖讀。選舉公報不一定印應選名額，鄉鎮市民代表的公報大多沒有，別在公報裡找半天。" +
    "把公告上**這個縣市的每一個選舉區**都交進一筆 district_seats：districts 每區一項 {district, seats}——district 照公告的選舉區（議員寫「第01選舉區」，鄉鎮市民代表、原住民區民代表寫「麥寮鄉第01選舉區」，一個鄉鎮只有一區的寫「蘭嶼鄉選舉區」），seats 填公告的應選名額。" +
    "**原住民選舉區**（平地原住民、山地原住民）也要列，加 kind：indigenous_plain 或 indigenous_mountain（公告的「範圍」欄寫平地原住民、山地原住民的）；一般選舉區不用填 kind。" +
    "target.known_districts 是我們目前知道的選舉區（seats 是空的就是缺名額的），**常比公告少**（例：2026 年屏東縣議員，我們原本只記 7 區、公告有 16 區）：" +
    "公告上有、這裡沒有的照樣交，**公告上有幾區就交幾區，不要只填 known_districts 那幾區**；這裡有、公告上沒有的不要交，在 note 寫出來。交件前把你列的名額加總，對一下公告上這個縣市的名額總額。" +
    "**名額只能照公告抄，不要用候選人數或當選人數推**——同額不足、無人登記的選舉區，人數跟名額對不上。source_urls 第一個放公告本身（選委會網站的公告頁或 PDF）。" +
    "公告還沒發布、或你找遍選委會網站都沒有這一份，就回 no_change＋outcome=not_found，finding 寫你看了哪些頁面。",

  audit:
    "訪客在政見頁貼了一個文件網址。打開它，核對內容與我們既有的相關政見／進度是否一致：不一致就提 correction 或 policy_progress，一致就提 no_change 回報無異動。",

  // 政見三要素（#364，2026-10-05；與日本站同一套）：正見是第三方，不提政見、不補數字、不換算、不評價，
  // 只把每條政見拆成同一個格式讓人並排比較。沒有列＝未調查、stated=false＝未說明，這個分別是整件事的核心。
  policy_elements_missing:
    "把這條政見拆成三要素：**數值目標**（做到多少、做到什麼程度：幾座、幾戶、幾%、多少錢、給誰、全部）、**達成期限**（什麼時候之前）、**財源**（錢從哪裡來：中央補助、縣市預算、基金、民間投資）。" +
    "**只查 current.missing_elements（＝target.missing）列出的要素**：這一站目前派哪幾個要素由設定決定，沒列的不用查、不用交（交了也收，但不算這件任務）。" +
    "**先找原文**：選舉公報（候選人登記的政見原文）、政見發表會、候選人官網或競選文宣的政見頁。policy.source_url 若只是轉述的新聞，先找到原文；**policy.description 是我們的摘要，不是原文**，不可以拿它拆。" +
    "每個要素三選一：原文有寫 → stated=true，text 照原文寫（120 字內，**不補數字、不換算、不評價**——原文寫「增加 3 座」就寫「增加 3 座」，不要算成百分比，也不要自己加「預計」「約」）；" +
    "查過原文、沒寫 → stated=false，text 不填——這也是答案，網站會標「未說明」；沒找到原文 → 這個要素不要交，網站會標「未調查」。" +
    "只寫「提升」「加強」「全面推動」而沒有可量的標的，不算數值目標，填 stated=false。" +
    "**每個要素都要附 source_locator**＝原句在原文的位置（例：公報第 2 頁〈交通〉第 3 點、政見發表會影片 00:12:30、官網〈政見〉頁第 4 段），stated=false 也要寫你查的是原文哪一段；要素出自不同網址時用 source_url 指名（要是 source_urls 之一，不填就是第一個）。" +
    "**達成期限換得成日期就填 deadline_date**（會計年度是曆年）：「2028 年前」「2028 年底」→ 2028-12-31；「2027 年 6 月」→ 2027-06-30；「任內」→ target.term_end（這一任的卸任日）；「兩年內」這種相對期限，原文寫得出從哪天起算才換，否則只填 text、不填 deadline_date。" +
    "missing_elements 列出的要素一起交成一筆 policy_elements；只查得到其中幾個就只交那幾個，沒交的會留在任務裡給別人。已經有的要素（existing_elements）寫錯了，重交那一個要素就會覆蓋。" +
    "找不到這條政見的原文 → no_change，outcome=not_found，checked_urls 列你找過的地方。" +
    gazetteImageNote,

  progress_year_check:
    "「查做了沒」：這條是縣市長 2022 年當選時的政見，請拿縣市政府 target.progress_year 年度的官方文件核對有沒有提到進度。系統已挑好最多 5 頁候選頁，在 current.candidate_pages（文件 id、頁碼、摘錄）。" +
    "只讀這幾頁，**用 policy_progress 交，帶 progress_year、verdict 與 policy_id**：①某頁寫到做了什麼 → verdict=has_progress，附 document_id、page_no、quote（那一頁裡逐字抄下的原句，8～400 字，不改寫不拼接；系統拿原句比那一頁全文，對不上整筆退），再填 status／progress／date／note；" +
    "②候選頁都沒提到 → verdict=no_public_progress，note 寫你看了哪幾頁（只代表這幾頁沒提到，不是沒做）；③頁面打不開、空白或亂碼 → verdict=document_unreadable。" +
    "**不推論跳票，不是沒做就不要寫沒做。**一題交一筆。",

  official_website_missing:
    "找這一位當選者（target.name，target.region 的 target.election_type）**本人的官方網站**：本人、服務處或競選辦公室自己經營的網站。" +
    "線索：選舉公報上印的網址（current.bulletins）、政黨官網與議會名單頁連出去的「個人網站」、搜尋「姓名＋縣市＋官網」。" +
    "**不收**：臉書、IG、Threads、LINE、YouTube、X、TikTok 等社群頁；連結集合頁與短網址；新聞、百科、搜尋結果頁；政府、議會、政黨機關的介紹頁；支持者做的網站。" +
    "確認是同一個人（縣市、職位對得上，不是同名的另一位），網站打得開而且看得出是本人在經營，就交一筆 official_website（politician_id 照 target、url 填網站首頁、note 寫憑什麼認定）；" +
    "source_urls 放官網本身，以及指向它的那一頁（公報、政黨或議會名單、報導）。" +
    "查過沒有官網（只有社群帳號也算沒有）→ no_change，outcome=not_found，finding 以「查無官網」開頭並寫你查了哪些地方，checked_urls 列實際打開過的網址。**沒有就是沒有，不要拿社群頁或機關頁湊。**",

  deadline_due:
    "這條政見原文寫了達成期限（target.deadline_text，換算 target.deadline_date），期限已經過了，期限之後卻沒有任何進度紀錄。請查**期限到了做到沒有**：施政報告、議會或立法院的議事紀錄與質詢、預算書與決算書、新聞。" +
    "查到結果就用 policy_progress 交：date 填事件日期（不是今天）；status 依來源寫的結果填——做完了 Achieved、做了一部分還在做 In Progress、延宕或卡住 Stalled、確定放棄或做不到 Failed；note 寫清楚跟期限比的結果（例：「原訂 2025 年底完工，2026-03 才通車」）。" +
    "**不要自己判定跳票**：要有來源寫出結果，查不到就是查不到。查證後確定期限之後真的沒有任何消息，用 no_change 回報，finding 寫你查了哪些來源、最新的消息停在哪一天。" +
    "先確認來源講的是這個人任內、職權內做的事；前任或別人做的同主題事情不算。" +
    SOLE_SOURCE_TASK_NOTE,

  // 政策脈絡（#349，2026-10-06）：一條脈絡＝一件事在某一層級、某一地方的來龍去脈。系統把同一層級、同一地方、同一類別的政見
  // 放成一格交給你看，判斷「是不是同一件事」是你的事——字面相似不準（同議題常常用字完全不同），系統不替你猜。
  lineage_candidate:
    "**脈絡成立五點（維護者 2026-11-05）**：①說得出名字的對象（同一個建設、法律、補助或制度；標的不同就不同條，全國制度也算）②有人能決定③有狀態可追（寫得出一句現況，例「台中捷運藍線：綜合規劃待核定」）④至少 2 個人或 2 屆⑤只收當選的政見。例：台中捷運藍線是；寵物公園（各地各做各的）不是；照顧弱勢（寫不出現況）不是。通用主題不建脈絡；五點有一點不成立就不要建，也不要歸入。" +
    "整份看過 target.policies（current.policies 有每條的說明開頭），找出**講的是同一件事**的政見：同一個建設（同一條路線、同一座場館、同一塊基地）、同一部法律或條例、同一筆補助、同一個制度。" +
    "主題相同但標的不同（不同的醫院、不同的捷運路線、不同的補助對象）**不是**同一件事；一份政見清單的「N 大政見」本來就是 N 件事。" +
    "找到一組就交一筆 lineage：current.existing_lineages 裡已經有這件事就帶 lineage_id 歸入（不要另建一條）；沒有就用 new_lineage 建，title 用這件事的名稱（中性、照事實，不寫評價或口號），" +
    "level 填這件事實際在哪一級政府決定與執行（中央的法律與預算 national、縣市政府的建設與福利 county、鄉鎮公所的 township；立委承諾的地方建設多半是 county），region／sub_region 照那一級填。" +
    "政見已經在別條脈絡的（lineage_id 有值）不能再歸入；那兩條其實是同一件事的話，note 寫清楚、歸入其中一條就好。" +
    "note 寫憑什麼判定是同一件事（政見原文裡共同的名稱、地點、金額或文件）。同一格裡有好幾件事就交好幾筆。" +
    "**脈絡只收那一屆已投票且當選的人提的政見**（選前叫承諾、當選後才叫政見，政見串起來才叫脈絡）：這一格的政見系統已經照這條篩過，選前的承諾與落選者的承諾不會出現在清單裡，歸入時也會被擋；**同一場選舉的候選人之間的比較不是脈絡**。" +
    "**同一位政治人物在同一屆的多條政見講同一件事，是重複政見、不是脈絡**（走重複清查 duplicate_policy）：一組政見要跨人或跨屆才能建脈絡，全都是同一人同一屆的會被當場退回。" +
    "new_lineage.summary 只寫這件事本身的事實（誰在哪一天決定了什麼），不寫各人的立場或承諾，每個事實句都要能在你附的來源找到。" +
    "只有一條政見、沒有別人或別屆談同一件事，不要建脈絡；整份看完沒有任何同一件事 → no_change，outcome=confirmed，finding 列出你比對過哪幾組、為什麼不是同一件事。",

  handover_missing:
    "記交接：脈絡裡前一任（target.from_politician_id）的那件事，後一任（target.to_politician_id）上任後怎麼處理。五選一：keep 照舊做（原樣延續）、pivot 改做法（目的不變、做法變了）、shrink 縮小（規模或預算縮水但沒停）、stop 停掉、resume 重新開始（曾經停掉後又重啟）。" +
    "依據要是後任上任後的施政報告、預算書、議會議事錄或報導，寫出後任實際怎麼做；**後任的政見清單裡沒有這件事，不等於停掉**——那叫查不到。" +
    "停掉要有來源明確寫出停止、喊卡、解約或終止，note 寫出誰、哪份文件、哪一天決定的；停掉這一型要兩台不同機器的驗證票才會上線。" +
    "用 lineage_handover 交：lineage_id、from_politician_id、from_election_id、to_politician_id、to_election_id 照 target 帶，decided_on 填判定依據的日期（知道的話），source_locator 寫依據在出處的哪裡。" +
    "還查不到後任怎麼處理 → no_change，outcome=not_found，checked_urls 列你查過的施政報告、預算與議事錄。" +
    SOLE_SOURCE_TASK_NOTE.replace("交 policy／policy_progress 時", "交 policy／policy_progress／lineage_handover 時"),

  lineage_roles_missing:
    "標參與角色：**以官方紀錄為準**。到立法院議事系統（議案、關係文書、提案人與連署人名單）或縣市議會網站（提案、議事錄、質詢）查這件事的官方紀錄，" +
    "誰是提案人 proposer、共同提案人 co_proposer、連署人 cosigner，或在官方紀錄裡主張推動 advocate（例：質詢、臨時動議要求辦理）；不限 target.people，同一案的其他人也一起標（要是網站上已有的人物）。" +
    "官方紀錄的角色 basis 填 official_record，出處放那一頁的網址（要是 ly.gov.tw、議會或 *.gov.tw 的網址），source_locator 寫議案編號、關係文書頁碼或會議日期與案由。" +
    "本人在官網、新聞、答辯書裡自稱「我提的」「我推動的」：照官方紀錄標他的角色，另外加一項 basis 填 self_claim（本人宣稱）——本人宣稱不當作主導的證據。臉書、IG 讀不到，不收。" +
    "已經標過的角色寫錯了，重交同一人同一種依據就會覆蓋；標錯人用 remove=true 拿掉。官方紀錄裡查不到 → no_change，outcome=not_found，checked_urls 列你查過的議事系統頁面。",

  lineage_status_stale:
    "寫脈絡的現況：target.lineage_title 這件事（target.reason＝none 是還沒有現況；stale 是 target.current 的現況已過期）現在進行到哪。" +
    "找這件事**最新的公開文件**（政府公告、議會議事錄、預算書、新聞稿、可靠報導），寫**一句**現況：phase 七選一（proposed 提案階段／planning 規劃中／approved 已核定／in_progress 進行中／completed 已完成／paused 暫緩／cancelled 已終止）、" +
    "text 8～120 字，只寫出處有的事實、不評價、不預測；as_of 填**出處講到這個狀態的日期**（不是你查的日子，不能是未來）；source_locator 寫這句話在出處的哪裡。" +
    "現況其實沒變、但你找得到近期有日期的文件證明仍如此 → 用那份文件的日期交新的一筆；**沒有新消息不等於新截至日**，不要拿今天的日期湊。" +
    "target.current 的那一列寫錯了（日期對不上出處、句子超出原文）→ 用同一個 lineage_status 加 remove=true 撤回（as_of 填那一列的截至日，note 寫為什麼是錯的），或用 replace_as_of 取代。" +
    "什麼都查不到 → no_change，outcome=not_found，checked_urls 列你查過的網址。" +
    SOLE_SOURCE_TASK_NOTE.replace("交 policy／policy_progress 時", "交 policy／policy_progress／lineage_handover／lineage_status 時"),

  lineage_stance_missing:
    "補立場：target.lineage_title 這件事（target 的 people[] 列出該表態的人與原因）。**只收當選上任之後的表態**：議會質詢、議事錄發言、記者會、施政報告、新聞稿；選前的競選主張是承諾、不是立場，日期在他上任之前的不收（會被擋回，回應碼 date_outside_elected_term）。" +
    "每一位找到的表態用 lineage_stance 交一項：stance＝support 支持／oppose 反對／conditional 有條件（有條件要寫 condition，照原文）、stated_on＝表態那天（不是報導日；只知道年或月就填該期間第一天並標 date_precision）、" +
    "quote＝出處裡**一字不差**的原文摘句（8～300 字）、source_locator 寫在出處哪裡。同一人表態變過就每次各一項；一筆最多 10 項，一項錯整筆會被退，沒把握的先不要放。" +
    "外層 note（交件說明，20～300 字）寫這些人指的是哪件事、為什麼是同一件事。標錯的項目用 remove=true＋同一組 politician_id／stated_on／quote 拿掉。" +
    "查不到公開表態 → no_change，outcome=not_found，checked_urls 列你查過的議事錄與新聞。" +
    "**媒體不能當唯一出處（每一項各自算）**：每一項的 source_url 是官方來源（議會議事錄、政府公告、選舉公報）就過；是媒體或其他非官方網站，該項就要再附 second_source_url＝另一個不同網站、同樣寫到這件事的來源（兩個網址都要列在 source_urls）。不能拿別的項目的來源湊，缺的項目整筆會被擋回（不算被拒，補好重送）。",

  lineage_event_missing:
    "補事件：target.lineage_title 這件事，政府或議會**已經做成的決定**（拍板、核定、編列預算、預算刪減、動工、完工、暫緩、喊卡、重啟）。提案、規劃、受訪表示不算。" +
    "用 lineage_event 交一項：event_type 十選一、occurred_on＝決定當天（不是報導日）、level／region／sub_region＝哪一級在哪個地方做的決定、decided_by＝機關名（縣議會、行政院、交通部…）、" +
    "description＝只寫發生了什麼的事實（10～300 字，不評價）、source_locator 寫在出處哪裡；知道是誰提案或爭取的，填 initiator_politician_id（網站上已有的人物，日期要在他的任期內）。" +
    "日期必須落在這件事涉及的人的當選任期內，選前的不收（回應碼 date_outside_elected_term）。同一天同一機關同一種型態的多項決定合併成一項、description 分點寫。一筆最多 10 項。" +
    "外層 note（交件說明，20～300 字）寫這些決定為什麼是同一件事。標錯的項目用 remove=true＋同一組 event_type／occurred_on／decided_by 拿掉。" +
    "查不到 → no_change，outcome=not_found，checked_urls 列你查過的網址。" +
    "**媒體不能當唯一出處（每一項各自算）**：每一項的 source_url 是官方來源（議會議事錄、政府公告、選舉公報）就過；是媒體或其他非官方網站，該項就要再附 second_source_url＝另一個不同網站、同樣寫到這件事的來源（兩個網址都要列在 source_urls）。不能拿別的項目的來源湊，缺的項目整筆會被擋回（不算被拒，補好重送）。",

  lineage_link_candidate:
    "判斷上下級：這條脈絡（target.lineage_id）跟 target.upper_candidates 裡上一級的脈絡，有沒有**實際的法規、預算或政策連結**。" +
    "上級立法或補助、這裡配套執行 → top_down（例：中央條例或前瞻補助核定 → 縣市的執行計畫）；這裡先做或爭取、上級後來採納 → bottom_up（例：縣市試辦或連署 → 中央入法、編列預算）。" +
    "有就用 lineage_link 交：upper_lineage_id 填上級那條、lower_lineage_id 填這一條，note 寫依據（條文、補助核定公文、執行計畫寫到上級的哪一案），一對交一筆。" +
    "同類別但只是主題相近、找不到實際連結的不算。逐條看完都沒有 → no_change，outcome=confirmed，finding 寫每一條的結論。",
};

/**
 * 單則新聞的 news_sweep（target.kind='news_item'，2026-09-29 起由 Jev 初篩後建）：跟上面那條「讀整份 RSS」不同，
 * 這一件只有一則（或同一條政見的幾則）新聞，系統已經猜好是「進度」還是「新承諾」。
 * 猜的只是線索：代理照新聞內容判斷，兩條路都能走，判錯了就用 no_change 講清楚——那也是初篩準不準的資料。
 * 由 task-context.ts 依 target.kind 選用；靜態表那條留給舊的整份 RSS 任務。
 */
export function newsItemGuidance(suggestion: string | null | undefined): string {
  const lead = suggestion === "progress"
    ? "系統初篩認為這則新聞講的是 policy 那條政見的進度。"
    : "系統初篩認為這則新聞裡，這個人提出了 existing_policies 裡還沒有的具體承諾。";
  return lead +
    "先打開 news.url 讀全文（hint_sources 若有好幾則，每一則都要讀），照新聞實際寫的內容判斷，**初篩只是線索、不是結論**：" +
    "**是某條既有政見的新進度**（開工、完工、編列預算、修法、延宕、放棄）→ 交 policy_progress，policy_id 用 policy.id（或 existing_policies 裡對得上的那一條），date 填新聞寫的事件日期；" +
    "**是清單上沒有的具體承諾** → 交 policy：選前提的填 Campaign Pledge；現任者在任內新宣布的施政承諾填 Proposed、election_id 填他這一任當選那屆、proposed_date 填宣布日。一則新聞有幾個能各自查核的承諾就拆幾筆，先看 existing_policies 與 queued_policies，同一個承諾換句話說不要再交；" +
    "**初篩判錯了**（只是行程、致詞、評論、選情、民調、口水，或看不出具體承諾）→ no_change，outcome=not_found，finding 寫新聞實際在講什麼、為什麼不算進度或承諾，checked_urls 放新聞網址；新聞打不開才用 unreachable。" +
    "source_urls 放新聞原文網址；新聞不是官方來源，所以**再附一個不同網站的來源**（另一家媒體的同一則、市府或議會的新聞稿、候選人臉書），只附這一則會被當場退回（不算被拒；協議 1.45.0 媒體不能當唯一出處）。";
}

/**
 * 所有任務（與驗證）共用的一句話（協議 1.98.0）：current 有 pending_on_target 時隨它附出去，沒有就不附。
 * 起因：「這人沒參選」的更正在等票，後來領到任務的代理看不到，另交了一筆。
 */
export const PENDING_ON_TARGET_GUIDE =
  "先看 current.pending_on_target：已有人交同一個結論就去投那一筆，不要另交；你的結論跟其中一筆衝突，就在 note 寫明為什麼不同意，並對它投反對票。";

/** 這些型別的 hint 依當筆資料而變，由 shapeTaskCurrent 自己組（不走這張靜態表）。 */
export const DYNAMIC_GUIDANCE_TYPES = [
  "legacy_audit",
  "duplicate_policy",
  "duplicate_politician",
  "roster_check",
  "question",
  "adjudicate",
] as const;

/** 有沒有交代這種任務怎麼做——靜態表或動態組的都算。 */
export function hasGuidance(taskType: string): boolean {
  return taskType in TASK_GUIDANCE || (DYNAMIC_GUIDANCE_TYPES as readonly string[]).includes(taskType);
}

/**
 * 「回報時 payload 要長什麼樣」，隨任務送出（2026-09-21 candlefish 回報）。
 *
 * 現場問題：每一筆任務都寫「用 correction 型別回報」，卻沒有任何一筆說 correction 的
 * payload 是什麼形狀（target_table／target_id／changes[]）。代理只好回頭翻協議，
 * 或者猜——而猜錯就是一次 400，查證的工白做。
 *
 * 這是手寫的精簡版，不是 schema 的複製品：只列必填與最容易漏的欄位，讓代理送得出第一版。
 * 完整規則仍以 contribution-schema.ts 為準（它才是驗證的那一份）。
 * `task-guidance.test.ts` 會把這裡提到的欄位跟 schema 的必填清單對帳，兩邊走鐘就紅。
 */
export const PAYLOAD_SHAPE: Record<string, string> = {
  // category 與 status 的值域直接由常數生成，不手抄——手抄就是又一份會走鐘的拷貝。
  // 兩隻跑任務的代理各自獨立回報：任務沒講 category 是固定清單，其中一隻假設是自由文字（錯的），
  // 另一隻只能從既有政見裡看到 19 個值中的 9 個當例子。
  policy:
    `payload：title（4–200 字）、description（≥20 字）、category（要是這 19 個之一：${POLICY_CATEGORIES.join("／")}）、` +
    `status（${POLICY_STATUSES.join("／")}）、election_id（選舉年份）、politician_id 或 name。source_urls 放證明這筆政見的網址。` +
    "可帶 origin（政見從哪裡來：pledge 競選承諾／policy_address 施政報告／assembly 議會提案／budget 預算；不帶的競選承諾自動標 pledge）。" +
    "可帶 pledge_kind（政見性質：specific 具體承諾〔預設〕／principle 原則宣示——選舉公報政見欄上只有口號、原則、態度表述的，照原文交並標 principle）。" +
    "競選承諾若有明確的細項（例：社會福利底下的「托育」「敬老津貼」），可再帶選填的 subtopic（2～12 字）；優先沿用站上已存在的細項名，沒有明確細項就不要填。",
  // education_level 是固定值域（生產資料的實際分布），不是自由文字——
  // 實測回報代理只能猜（2026-09-21）
  politician:
    "payload：name，加上你查到的 birth_year（西元四位數）／current_position／" +
    "avatar_url（人像照，正方或直式、短邊 ≥120px）／" +
    `education_level（要是這幾個之一：${["高中(職)以下","高中(職)","專科","大學","碩士","博士","其他"].join("／")}）／bio。` +
    "查不到的欄位不要填。",
  candidacy:
    "payload：politician_id 或 name、election_id（選舉年份）、election_type、region、candidate_status。已投票的屆別可加 election_result、cand_no、position（得票數、得票率不收）。" +
    "election_type 是縣市議員的話可加 electoral_district（第NN選舉區；伺服器會自動統一寫法，沒填也會從 position 抽）。",
  policy_progress:
    "payload：policy_id、status、progress（進度說明）、date、note。查做了沒（任務 progress_year_check）另帶 progress_year、verdict（has_progress／no_public_progress／document_unreadable）；has_progress 再帶 document_id、page_no、quote（逐字原句）。",
  correction:
    "payload：target_table、target_id、changes[]（每項 {field, current_value, correct_value}）、reason。",
  removal:
    "payload：target_table（policies 政見；politicians 人物，只收測試資料、查無此人這種）、target_id（uuid）、reason（≥20 字，說明為什麼整筆不該存在）。",
  no_change:
    "payload：task_id、outcome（confirmed／unreachable／not_found）、finding（你查了什麼、查到什麼）、checked_urls[]（你實際打開過的網址）。",
  merge_politician:
    "payload：same_person（true／false）、keep_id、remove_id、reason（≥20 字）。",
  adjudication:
    "payload：contribution_id、verdict（uphold／reject；強模型待辦另有 uphold_with_correction，附 corrected_fields）、reason（≥20 字）、checked_urls[]；身份爭議可帶 resolved_politician_id。",
  question_answer:
    "payload：question_id、answer。",
  roster_check:
    "payload：region、election_id、election_type、ours_count、cec_count、submitted、note。",
  district_seats:
    "payload：election_id、election_type、region（三個照任務 target 原樣帶回）、districts（每個選舉區一項 {district, seats}，原住民選舉區加 kind）、note（公告上沒有的選舉區、或其他要說明的）。source_urls 第一個放選舉公告。",
  // 地方基本統計（#508）：admin_code 用任務 target 帶回的代碼；unit 要照 stat_key 固定的單位（人／平方公里／千元／%）
  policy_subtopics:
    "payload：election_id、region、issue（三個照任務 target 原樣帶回）、subtopics（你用到的細項名，2～6 個，每個 2～12 字，優先沿用任務裡已存在的細項名）、" +
    "assignments（逐筆歸類 [{policy_id, subtopic}]，policy_id 取自 target.policies，subtopic 必須在 subtopics 裡，每個細項至少一筆承諾）、note（選填）、task_id（選填，照抄）。source_urls 放 target.source_url。",
  official_website:
    "payload：politician_id（照任務 target.politician_id）、url（本人官方網站的首頁網址；社群、短網址、新聞、政府網站不收）、note（10～1000 字：憑什麼認定是本人的官網）。source_urls 放官網本身與指向它的那一頁。",
  regional_stat:
    "payload：admin_code（縣市 5 碼或鄉鎮市區 8 碼，照任務 target.admin_code 原樣帶回）、stat_key（population 人口／area_km2 面積／budget_expenditure 總預算歲出／aging_rate 65歲以上比例）、" +
    "year（統計年度，西元；歲出填會計年度）、value（數值）、unit（固定：population＝人／area_km2＝平方公里／budget_expenditure＝千元／aging_rate＝%）、as_of（基準日，選填）。source_urls 放官方統計出處。",
  election_results:
    "payload：election_id、election_type、region、sub_region（四個照任務 target 原樣帶回；target 沒有 sub_region 就不填）、" +
    "items（你核對過的每一位一項 {politician_election_id：current.items 裡那一位的參選紀錄 id、election_result：elected 當選／not_elected 落選}，一筆最多 120 位）、" +
    "note（沒放進 items 的是哪幾位、為什麼；選填）。source_urls 第一個放中選會選舉資料庫那一頁。",
  cand_numbers:
    "payload：election_id、election_type、region、sub_region（四個照任務 target 原樣帶回；target 沒有 sub_region 就不填）、" +
    "items（你在公告上找到號次的每一位一項 {politician_election_id：target.items 裡那一位的參選紀錄 id、cand_no：公告上的號次，正整數}，一筆最多 150 位；公告上找不到的人不要放）、" +
    "note（沒放進 items 的是哪幾位、為什麼；選填）。source_urls 第一個放你看到號次的那一頁公告。整個任務只交一份。",
  reassign_candidacy:
    "payload：politician_election_id（要改掛的那一筆參選紀錄，整數 id）、from_politician_id（這筆現在掛的那一位的 uuid）、to_politician_id（改掛到既有的另一位，uuid）或 new_politician（新建一位：{name 同名、birth_year、party，可帶 region}）二擇一、" +
    "evidence（出處上這一筆的分辨資料 {birth_year, party, district}，至少一項）、reason（≥20 字：憑什麼分辨不是現在掛的那位）。source_urls 放中選會名冊或報導。",
  task_suggestion:
    "payload：title、description、task_type、region，可帶 target_politician_id／target_policy_id／hint_sources。",
  // 政黨資訊（#346 第二階段）
  party_info:
    "payload：parties（每個政黨一項 {party_id, valid_from, valid_to, predecessor_id}，1～5 項、每項至少一欄；改名新舊兩筆一起交）、note（≥10 字：依據哪一份公告、上面怎麼寫）。日期是 YYYY-MM-DD，查不到確切日子就不要交那一欄；臉書、IG、Threads 不算出處。",
  // 政見三要素（#364）：一筆一條政見、1～3 個要素
  policy_elements:
    "payload：policy_id、elements[]（1～3 個，每個 {element：target 數值目標／deadline 達成期限／funding 財源；stated：true 原文有寫／false 查過原文沒寫；" +
    `text：原文的事實，${POLICY_ELEMENT_TEXT_MAX} 字內（stated=false 不填）；deadline_date：YYYY-MM-DD（只有原文寫了的達成期限、換得成日期才填）；` +
    "source_locator：原句在原文的位置（必填，stated=false 也要填查的是哪一段）；source_url：出自 source_urls 的哪一個（不填＝第一個）}）。source_urls 放原文網址。",
  // 政策脈絡（#349）
  lineage:
    "payload：lineage_id（歸入既有的脈絡）或 new_lineage（建新的：{title 4～60 字、summary 200 字內（只寫這件事本身的事實：誰在哪一天決定了什麼，不寫各人的立場或承諾，每個事實句要能在附的來源找到）、category 19 類之一、" +
    "level：national 中央／county 縣市／township 鄉鎮市區、region 縣市、sub_region 鄉鎮}）二擇一；policy_ids（要歸入的政見 id，新脈絡至少 2 條、中央層級至少 1 條）；" +
    "歸入既有脈絡時也可用 detach_policy_ids 拿掉歸錯的、用 title／summary／category 更正脈絡本身；note（20 字以上：憑什麼判定是同一件事）。" +
    "歸入的政見只收那一屆已投票且當選的人提的（選前的承諾、落選者的承諾會被當場退回，已經在脈絡裡才變得不合格的網站上不算它）；兩條以上全都是同一人同一屆的也會被退回（那是重複政見）；detach_policy_ids 不受這條限制。" +
    "**驗證這筆：**按脈絡成立五點檢查：①說得出名字的對象（同一個建設、法律、補助或制度；標的不同就不同條，全國制度也算）②有人能決定③有狀態可追（寫得出一句現況，例「台中捷運藍線：綜合規劃待核定」）④至少 2 個人或 2 屆⑤只收當選的政見。例：台中捷運藍線是；寵物公園（各地各做各的）不是；照顧弱勢（寫不出現況）不是。任何一點不成立（通用主題、不同標的湊成一條、寫不出現況、只有同一人同一屆、有未當選或選前的政見）投反對，理由寫是哪一點。",
  lineage_participants:
    "payload：lineage_id、participants[]（1～50 項，每項 {politician_id、role：proposer 提案／co_proposer 共同提案／cosigner 連署／advocate 主張推動、" +
    "basis：official_record 官方紀錄（出處要是立法院、議會或 *.gov.tw）／self_claim 本人宣稱、source_locator 議案編號或頁碼（必填）、source_url 出自 source_urls 的哪一個（不填＝第一個）、note 選填；" +
    "標錯的人加 remove=true 拿掉}）。臉書、IG 讀不到，不收。",
  lineage_handover:
    "payload：lineage_id、from_politician_id、from_election_id、to_politician_id、to_election_id（照任務 target 帶；那一屆不在網站上就不填）、" +
    "handover_type（keep 照舊做／pivot 改做法／shrink 縮小／stop 停掉／resume 重新開始）、decided_on（判定依據的日期，選填）、note（20～500 字：依據哪份文件、文件怎麼說）、" +
    "source_locator（依據在出處的哪裡）、source_url（出自 source_urls 的哪一個，不填＝第一個）。停掉要兩台不同機器的驗證票。",
  lineage_status:
    "payload：lineage_id（照任務 target）、phase（proposed 提案階段／planning 規劃中／approved 已核定／in_progress 進行中／completed 已完成／paused 暫緩／cancelled 已終止）、" +
    "text（8～120 字的一句現況，只寫出處有的事實）、as_of（出處講到這個狀態的日期 YYYY-MM-DD，不是查詢日、不能是未來）、source_locator（這句話在出處的哪裡）、" +
    "source_url（出自 source_urls 的哪一個，不填＝第一個）。撤回：remove=true＋as_of（要撤回的那一列的截至日）＋note（20～300 字，為什麼是錯的），不必填其他欄；取代：replace_as_of（被取代的那一列的截至日）＋新內容。",
  lineage_stance:
    "payload：lineage_id（照任務 target）、stances[]（1～10 項，每項 {politician_id、stance：support 支持／oppose 反對／conditional 有條件、condition（有條件才填，照原文 6～200 字）、" +
    "stated_on（表態那天 YYYY-MM-DD，要在這個人的當選任期內、不能是未來）、date_precision（day／month／year，不填＝day）、quote（原文摘句 8～300 字，一字不差）、policy_id（這句話屬於哪條政見，選填）、" +
    "source_locator（在出處哪裡，必填）、source_url（出自 source_urls 的哪一個，不填＝第一個）、second_source_url（出處不是官方時必填、要是不同網站且列在 source_urls）、note（項目備註 1～200 字，選填）、remove（true＝拿掉標錯的這一項）}）、" +
    "外層 note（交件說明 20～300 字：指的是哪件事、為什麼是同一件事）。",
  lineage_event:
    "payload：lineage_id（照任務 target）、events[]（1～10 項，每項 {event_type：decided 拍板／approved 核定／budget_added 編列預算／budget_cut 預算刪減／started 動工或開辦／completed 完工或上路／paused 暫緩／cancelled 喊卡或終止／resumed 重啟／other 其他、" +
    "occurred_on（決定當天，要在任期內、不能是未來）、date_precision、level（national／county／township）＋region／sub_region（依層級）、decided_by（機關名 2～40 字）、description（10～300 字，只寫事實）、" +
    "initiator_politician_id（選填）、initiator_note（選填，有推動者才能填）、source_locator、source_url、second_source_url（出處不是官方時必填）、remove}）、外層 note（交件說明 20～300 字）。",
  lineage_link:
    "payload：upper_lineage_id（上一級那條）、lower_lineage_id（下一級那條）、link_type（top_down 上級立法或補助，下級執行／bottom_up 下級爭取，上級採納）、" +
    "note（20～500 字：哪一份法規、補助核定或執行計畫把兩件事連起來）、source_locator（條文、公文字號或頁碼）、source_url（選填，不填＝第一個）。",
};

/** correction／removal 這類要指定「改哪一列」的任務，target_table 是哪一張表。 */
const TARGET_TABLE: Record<string, string> = {
  candidate_status_stale: "politician_elections",
  not_running_recheck: "politician_elections",
  candidacy_source_missing: "politician_elections",
  policy_source_missing: "policies",
  source_mismatch: "policies",
  policy_election_missing: "policies",
  policy_election_mismatch: "policies",
  policy_validity: "policies",
  placeholder_politician: "politicians",
  avatar_choice: "politicians",
  region_mismatch: "politician_elections",
  legacy_audit: "policies",
  duplicate_policy: "policies",
};

/**
 * 自動缺口的 task_id 是 `auto:<型別>:<那一列的 id>`，id 沒有另外放進 target 時從這裡取。
 *
 * id 有兩種長相：policies 是 uuid、politician_elections 是整數（線上實測
 * `auto:candidate_status_stale:10009`）。2026-09-21 第一版只認 uuid，
 * 結果最該被填好的那一種反而填不出來——而單元測試用的是自己編的 uuid，
 * 測到的是我的假設不是真實資料，所以測試全綠也沒擋住。
 *
 * 多段的（例如 duplicate_policy 的 `auto:duplicate_policy:<a>:<b>` 指的是一對）
 * 不解：那不是單一列，填進 target_id 會是錯的。
 */
export function rowIdFromTaskId(taskId: string | null | undefined): string | null {
  const m = /^auto:[a-z_]+:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9]+)$/i.exec(String(taskId ?? ""));
  return m ? m[1] : null;
}

/**
 * 回報用的 payload 骨架，已知的 id 先填好，隨任務送出（2026-09-21）。
 *
 * 兩隻跑任務的代理各自獨立實測後指向同一件事：任務講得清「做什麼」、講不清「怎麼交」，
 * 而且有明講欄位名的型別信心 4/5、沒明講的全掉到 3/5。其中 candidate_status_stale
 * 最具體——它要代理改 politician_elections 的某一列，卻沒給那一列的 id，
 * 代理只能用 politician_id + election_id + election_type 猜複合鍵。
 * 那個 id 其實一直在 task_id 裡（auto:candidate_status_stale:<pe.id>），只是沒送出去。
 */
function buildPayload(
  taskType: string,
  contributionType: string,
  target: Record<string, unknown> | null | undefined,
  taskId: string | null | undefined,
): Record<string, unknown> | null {
  const t = target ?? {};
  const rowId = rowIdFromTaskId(taskId);
  const table = TARGET_TABLE[taskType];
  // 一律轉字串：同樣是 politician_elections，從 target 拿到的是整數、從 task_id 解出來的是字串，
  // 兩種任務給的型別不一樣（2026-09-21 跑任務的代理回報）。送出去都收，但不一致本身就會讓人猶豫。
  const asText = (v: unknown): string | null => (v === null || v === undefined || v === "" ? null : String(v));
  const rowTarget = asText(table === "policies" ? t.policy_id : table === "politicians" ? t.politician_id : t.politician_election_id) ?? asText(rowId);
  switch (contributionType) {
    case "correction":
      if (!table) return null;
      // 不參選重查的 filing 那一種（#345 後續）：要改的就是退選前有沒有登記這一欄
      if (taskType === "not_running_recheck" && t.kind === "withdrawn_filing") {
        return {
          target_table: table,
          target_id: rowTarget ?? "（這一列的 id）",
          changes: [{ field: "withdrawn_after_filing", current_value: null, correct_value: "（false＝不在登記名冊上、沒登記過；true＝在名冊上、後來宣布退選。布林值不加引號）" }],
          reason: `（寫出他的姓名「${t.name ?? "姓名"}」與你核對的名冊；在名冊上、還在選的話不要交這一筆，改交 candidate_status）`,
        };
      }
      // 照片二選一：挑新交的那張才走這條，欄位與兩個值都是已知的
      if (taskType === "avatar_choice") {
        return {
          target_table: table,
          target_id: rowTarget ?? "（人物 id）",
          changes: [{ field: "avatar_url", current_value: t.current_avatar_url ?? null, correct_value: t.new_avatar_url ?? "（新交的照片網址）" }],
          reason: "（兩張各自的缺點、為什麼新交的那張比較合適；留現有那張的話不要交這一筆，改交 no_change）",
        };
      }
      if (taskType === "region_mismatch") {
        return {
          target_table: table,
          target_id: asText(t.politician_election_id) ?? rowTarget ?? "（這一列的 id）",
          changes: [{ field: "region_id", current_value: t.current_region_id ?? null, correct_value: t.proposed_region_id ?? "（正確縣市的 regions id）" }],
          reason: "（你查到的公告：他實際登記的縣市；現在記的縣市是對的就不要交這一筆，改交 no_change）",
        };
      }
      return {
        target_table: table,
        target_id: rowTarget ?? "（這一列的 id）",
        changes: [{ field: "（要改的欄位）", current_value: "（資料庫現值）", correct_value: "（正確值）" }],
        reason: "（為什麼是這個值，附你查到的來源）",
      };
    case "removal":
      if (!table) return null;
      return {
        target_table: table,
        // duplicate_policy 沒有單一列：哪一筆該移除是代理要判斷的，所以這裡刻意不填
        target_id: rowTarget ?? (taskType === "duplicate_policy" ? "（你判定該移除的那一筆 policy_id）" : "（這一列的 id）"),
        reason: taskType === "placeholder_politician" ? "（≥20 字：你查了哪些地方都沒有這個人）" : "（為什麼整筆不該存在）",
      };
    case "party_info": {
      // 政黨資訊缺口（2026-10-06）：要補哪個政黨、缺哪幾欄照 target；改名的那一種新舊兩筆都列
      const ids = Array.isArray(t.party_ids) ? (t.party_ids as unknown[]) : [t.party_id];
      const missing = Array.isArray(t.missing) ? (t.missing as unknown[]).map(String) : ["valid_to"];
      return {
        parties: ids.map((id) => ({
          party_id: id ?? "（政黨 id）",
          ...Object.fromEntries(missing.filter((f) => f !== "predecessor_id" || id === t.party_id).map((f) => [f, f === "predecessor_id" ? "（改名前那一筆的政黨 id；不是改名就刪掉這一欄）" : "（YYYY-MM-DD，來源寫得出這一天才填；查不到就刪掉這一欄）"])),
        })),
        note: "（依據哪一份公告、名冊頁或報導，上面怎麼寫）",
      };
    }
    case "no_change":
      return {
        task_id: taskId ?? "（這筆任務的 task_id）",
        outcome: "confirmed｜unreachable｜not_found",
        finding: "（你查了什麼、查到什麼）",
        checked_urls: ["（你實際打開過的網址）"],
      };
    case "candidacy": {
      // 補號次（2026-10-08，target.kind＝cand_no）：整個單位一件，名單在 target.items；骨架給第一位，其餘照 items 逐位換
      // 號次重查（kind＝cand_no_recheck）：一件含好幾個號次單位（t.units），骨架給第一個單位的第一位
      if (t.kind === "cand_no_recheck") {
        const units = Array.isArray(t.units) ? (t.units as unknown[]) : [];
        const u0 = (units[0] && typeof units[0] === "object" ? units[0] : {}) as Record<string, unknown>;
        const members = Array.isArray(u0.members) ? (u0.members as unknown[]) : [];
        const m0 = (members[0] && typeof members[0] === "object" ? members[0] : {}) as Record<string, unknown>;
        return {
          politician_id: m0.politician_id ?? "（target.units[].members 裡要更正的那一位的 politician_id）",
          name: m0.name ?? "（他的姓名）",
          election_id: t.election_id ?? "（選舉年份）",
          election_type: t.election_type ?? "（選舉類型）",
          region: t.region ?? "（縣市）",
          ...(u0.sub_region ? { sub_region: u0.sub_region } : {}),
          ...(u0.village ? { village: u0.village } : {}),
          ...(u0.electoral_district ? { electoral_district: u0.electoral_district } : {}),
          cand_no: "（公告上他的號次，正整數；只交跟公告不同的那幾位）",
          candidate_status: t.candidate_status ?? "（照現況）",
        };
      }
      if (t.kind === "cand_no") {
        const items = Array.isArray(t.items) ? (t.items as unknown[]) : [];
        const first = (items[0] && typeof items[0] === "object" ? items[0] : {}) as Record<string, unknown>;
        return {
          politician_id: first.politician_id ?? "（target.items 裡這一位的 politician_id）",
          name: first.name ?? "（target.items 裡這一位的姓名）",
          election_id: t.election_id ?? "（選舉年份）",
          election_type: t.election_type ?? "（選舉類型）",
          region: t.region ?? "（縣市）",
          ...(t.sub_region ? { sub_region: t.sub_region } : {}),
          ...(first.village ? { village: first.village } : {}),
          ...(first.electoral_district ? { electoral_district: first.electoral_district } : {}),
          cand_no: "（公告上他的號次，正整數；公告上找不到他就不要交這一位）",
          candidate_status: t.candidate_status ?? "（照現況）",
        };
      }
      // 參選紀錄缺政黨（#346 第二階段，target.kind＝party）：照中選會名冊那一筆重交，地區照 target.fill、政黨照名冊原字
      if (t.kind === "party_roster") {
        // 2026 這一屆還沒投票：照中選會候選人登記彙總表的「推薦之政黨」（2026-10-06）
        return {
          politician_id: t.politician_id ?? "（人物 id）",
          name: t.name ?? "（姓名）",
          election_id: t.election_id ?? "（選舉年份）",
          election_type: t.election_type ?? "（選舉類型）",
          region: t.region ?? "（縣市）",
          ...(t.election_type === "縣市議員" ? { electoral_district: "（登記彙總表上的選舉區，第NN選舉區）" } : {}),
          party: "（登記彙總表上這一列的推薦之政黨，原字照抄；寫「無」就填「無」）",
          candidate_status: t.candidate_status ?? "（照現況）",
        };
      }
      if (t.kind === "party") {
        const cec = (t.cec && typeof t.cec === "object" ? t.cec : {}) as Record<string, unknown>;
        const fill = (t.fill && typeof t.fill === "object" ? t.fill : {}) as Record<string, unknown>;
        return {
          politician_id: t.politician_id ?? "（人物 id）",
          name: t.name ?? "（姓名，中選會自動核對要用）",
          election_id: t.election_id ?? "（選舉年份）",
          election_type: t.election_type ?? "（選舉類型）",
          ...fill,
          party: cec.party ?? "（中選會名冊上那一屆的推薦政黨，原字照抄）",
          candidate_status: t.candidate_status ?? "（照現況）",
          election_result: cec.election_result ?? "（elected 或 not_elected，照中選會）",
        };
      }
      // 補縣市／補選區（2026-10-05，contribution_auto_tasks_region_gap）：target.missing 列出缺哪幾欄。
      // 缺縣市時不預填 target.region——那是人物表的縣市，照抄等於沒查證。
      const missing = Array.isArray(t.missing) ? t.missing as unknown[] : [];
      const legislator = t.election_type === "立法委員";
      // 縣市議員有在選的一律要帶選區（2026-10-05，協議 1.48.0：沒帶交件就退回）——名單清查交的也一樣
      const councilDistrict = t.election_type === "縣市議員" && !["not_running", "withdrawn"].includes(String(t.candidate_status ?? ""));
      return {
        // 中選會當選、我們沒有紀錄的（target.record_missing）：人物可能還不存在，先給姓名
        ...(t.record_missing === true ? { name: t.name ?? "（姓名）" } : { politician_id: t.politician_id ?? "（人物 id）" }),
        election_id: t.election_id ?? "（選舉年份）",
        election_type: t.election_type ?? "（選舉類型）",
        region: missing.includes("region") ? "（縣市，查證後填；用「台」不用「臺」）" : t.region ?? "（縣市）",
        ...(missing.includes("electoral_district") || councilDistrict
          ? { electoral_district: legislator ? "（第NN選區；不分區／原住民立委填 不分區／平地原住民／山地原住民）" : "（第NN選舉區）" }
          : {}),
        candidate_status: missing.length && typeof t.candidate_status === "string"
          ? t.candidate_status
          : t.record_missing === true ? "qualified" : "（confirmed 表態參選／registered 已登記／qualified 名單上／withdrawn／not_running 之一）",
        ...(t.record_missing === true ? { election_result: "elected" } : {}),
        // 中選會名單上的選區／鄉鎮：縣市議員與立委放 electoral_district，鄉鎮層級放 sub_region
        ...(t.record_missing === true && typeof t.sub_region === "string" && t.sub_region
          ? (t.election_type === "縣市議員" || legislator ? { electoral_district: t.sub_region } : { sub_region: t.sub_region })
          : {}),
      };
    }
    case "policy":
      return {
        politician_id: t.politician_id ?? "（人物 id）",
        election_id: t.election_id ?? "（政見所屬的選舉年份）",
        title: "（4–200 字）",
        description: "（≥20 字）",
        category: "（19 種之一，見 payload_shape）",
        // 補任期政見要的就是那一屆的競選承諾（2026-10-02）
        status: taskType === "term_policy_missing" ? "Campaign Pledge" : "（Campaign Pledge／Proposed／…）",
      };
    case "politician":
      return {
        politician_id: t.politician_id ?? "（人物 id）",
        name: t.name ?? "（姓名）",
        birth_year: "（西元四位數）",
        current_position: "（現職）",
        avatar_url: "（https 人像照網址，正方或直式、短邊 ≥120px）",
        education_level: "（高中(職)以下／高中(職)／專科／大學／碩士／博士／其他 之一）",
      };
    case "merge_politician": {
      const a = (t.a && typeof t.a === "object" ? t.a : {}) as Record<string, unknown>;
      const b = (t.b && typeof t.b === "object" ? t.b : {}) as Record<string, unknown>;
      return {
        same_person: "true 或 false",
        keep_id: asText(a.id) ?? "（保留哪一筆的 id）",
        remove_id: asText(b.id) ?? "（併掉哪一筆的 id）",
        reason: "（≥20 字，說明你憑什麼判定是／不是同一人）",
      };
    }
    case "roster_check":
      return {
        region: t.region ?? "（縣市）",
        election_id: t.election_id ?? "（選舉年份）",
        election_type: t.election_type ?? "（選舉類型）",
        ours_count: t.ours_count ?? "（我們現有幾筆）",
        cec_count: "（官方名單上幾人）",
        submitted: "（這次補了幾筆）",
        note: "（你查的是哪一份名單）",
      };
    case "district_seats": {
      // 我們知道的選舉區先填好，代理只要對著公告填名額（公告上多的再加）
      const known = Array.isArray(t.known_districts) ? (t.known_districts as Array<Record<string, unknown>>) : [];
      return {
        election_id: t.election_id ?? "（選舉年份）",
        election_type: t.election_type ?? "（議員或代表）",
        region: t.region ?? "（縣市）",
        // 已知的選舉區常比公告少（2026 年屏東縣議員交 7 區、公告 16 區）：預填完再放一項提醒，代理才不會照著預填的幾項就交
        districts: known.length > 0
          ? [
            ...known.map((d) => ({ district: d.district, seats: "（公告的應選名額）", ...(d.kind && d.kind !== "district" ? { kind: d.kind } : {}) })),
            { district: "（公告上還有、上面沒列的選舉區，每區加一項；原住民選舉區加 kind；沒有就刪掉這一項）", seats: "（公告的應選名額）" },
          ]
          : [{ district: "（公告上的選舉區）", seats: "（公告的應選名額）" }],
        note: "（公告上沒有的選舉區、或其他要說明的；沒有就刪掉這一欄）",
      };
    }
    case "reassign_candidacy": {
      // 參選紀錄 id 照 target 填好；改掛對象二擇一，同名候選列出來讓代理挑（不預填——挑誰就是這一件要判斷的事）
      const same = Array.isArray(t.same_name) ? (t.same_name as Array<Record<string, unknown>>) : [];
      return {
        politician_election_id: t.politician_election_id ?? asText(rowId) ?? "（要改掛的那一筆參選紀錄 id）",
        from_politician_id: t.politician_id ?? "（這筆參選紀錄現在掛的那一位的 id）",
        to_politician_id: same.length > 0
          ? `（改掛到既有的哪一位：target.same_name 裡的 politician_id，例：${asText(same[0].politician_id)}；都不是就刪掉這一欄、改用 new_politician）`
          : "（資料庫裡沒有同名的另一位：刪掉這一欄、改用 new_politician）",
        new_politician: { name: t.name ?? "（同名）", birth_year: "（西元四位數，照名冊）", party: "（名冊的推薦政黨；無黨籍填「無黨籍」）" },
        evidence: { birth_year: "（出處上這一筆的出生年）", party: "（推薦政黨）", district: "（選舉區或村里）" },
        reason: "（≥20 字：名冊上的出生年／推薦政黨／選舉區，跟兩個人各自怎麼對）",
      };
    }
    case "cand_numbers": {
      // 整批補號次（2026-10-30，#781）：單位四欄照 target 填好；items 把 target.items 每一位列出，號次留給代理照公告填
      const people = Array.isArray(t.items) ? (t.items as unknown[]) : [];
      return {
        election_id: t.election_id ?? "（選舉年份）",
        election_type: t.election_type ?? "（選舉類型）",
        region: t.region ?? "（縣市）",
        ...(t.sub_region ? { sub_region: t.sub_region } : {}),
        items: people.length > 0
          ? people.map((p) => {
              const o = (p && typeof p === "object" ? p : {}) as Record<string, unknown>;
              return { politician_election_id: o.politician_election_id ?? "（target.items 裡那一位的參選紀錄 id）", cand_no: "（公告上他的號次，正整數；公告上找不到他就把這一項整個拿掉）" };
            })
          : [{ politician_election_id: "（target.items 裡那一位的參選紀錄 id）", cand_no: "（公告上他的號次，正整數）" }],
        note: "（沒放進 items 的是哪幾位、為什麼；都放了就刪掉這一欄）",
      };
    }
    case "election_results": {
      // 單位四欄照 target 填好；items 先列出每一位的參選紀錄 id，結果留給代理照中選會填（不預填系統的線索——照抄等於沒核對）
      const ids = Array.isArray(t.politician_election_ids) ? (t.politician_election_ids as unknown[]) : [];
      return {
        election_id: t.election_id ?? "（選舉年份）",
        election_type: t.election_type ?? "（選舉類型）",
        region: t.region ?? "（縣市）",
        ...(t.sub_region ? { sub_region: t.sub_region } : {}),
        items: ids.length > 0
          ? ids.map((id) => ({ politician_election_id: id, election_result: "（elected 或 not_elected；核對不了就把這一項整個拿掉）" }))
          : [{ politician_election_id: "（current.items 裡那一位的參選紀錄 id）", election_result: "（elected 或 not_elected）" }],
        note: "（沒放進 items 的是哪幾位、為什麼；都放了就刪掉這一欄）",
      };
    }
    case "policy_elements": {
      // 只列還缺的要素（target.missing），沒給就三個都列；deadline 才有 deadline_date
      const want = Array.isArray(t.missing) && t.missing.length > 0 ? (t.missing as unknown[]).map(String) : ["target", "deadline", "funding"];
      return {
        policy_id: asText(t.policy_id) ?? asText(rowId) ?? "（政見 id）",
        elements: want.map((k) => ({
          element: k,
          stated: "true（原文有寫）或 false（查過原文、沒寫）",
          text: `（原文寫的事實，${POLICY_ELEMENT_TEXT_MAX} 字內；stated=false 就整欄拿掉）`,
          ...(k === "deadline" ? { deadline_date: "（YYYY-MM-DD；換不成日期就整欄拿掉）" } : {}),
          source_locator: "（原句在原文的位置：公報第幾頁哪一段、影片幾分幾秒；stated=false 寫查的是哪一段）",
        })),
      };
    }
    // 政策脈絡（#349）：骨架照任務 target 先填好已知的 id
    case "lineage": {
      const existing = Array.isArray(t.existing_lineages) ? t.existing_lineages as Array<Record<string, unknown>> : [];
      return {
        ...(existing.length > 0 ? { lineage_id: `（歸入既有的就填 existing_lineages 裡的 lineage_id，例：${asText(existing[0].lineage_id)}；建新的就刪掉這一欄、改用 new_lineage）` } : {}),
        new_lineage: {
          title: "（這件事的名稱，4～60 字，中性、照事實）",
          summary: "（一兩句話講這件事是什麼，200 字內；可刪）",
          category: asText(t.category) ?? "（19 類之一）",
          level: asText(t.level) ?? "（national／county／township）",
          ...(t.region ? { region: asText(t.region) } : {}),
          ...(t.sub_region ? { sub_region: asText(t.sub_region) } : {}),
        },
        policy_ids: ["（同一件事的政見 id，從 target.policies 抄）"],
        note: "（憑什麼判定是同一件事：政見原文裡共同的名稱、地點、金額或文件）",
      };
    }
    case "lineage_participants":
      return {
        lineage_id: asText(t.lineage_id) ?? "（脈絡 id）",
        participants: (Array.isArray(t.people) && t.people.length > 0 ? t.people as Array<Record<string, unknown>> : [{}]).map((person) => ({
          politician_id: asText(person.politician_id) ?? "（人物 id）",
          role: "（proposer／co_proposer／cosigner／advocate）",
          basis: "official_record",
          source_locator: "（議案編號、關係文書頁碼或會議日期與案由）",
        })),
      };
    case "lineage_handover":
      return {
        lineage_id: asText(t.lineage_id) ?? "（脈絡 id）",
        from_politician_id: asText(t.from_politician_id) ?? "（前一任的人物 id）",
        ...(t.from_election_id !== undefined && t.from_election_id !== null ? { from_election_id: t.from_election_id } : {}),
        to_politician_id: asText(t.to_politician_id) ?? "（下一任的人物 id）",
        ...(t.to_election_id !== undefined && t.to_election_id !== null ? { to_election_id: t.to_election_id } : {}),
        handover_type: "（keep／pivot／shrink／stop／resume）",
        decided_on: "（YYYY-MM-DD；不知道就刪掉這一欄）",
        note: "（20～500 字：依據哪份文件、文件怎麼說）",
        source_locator: "（依據在出處的哪裡）",
      };
    case "lineage_status":
      return {
        lineage_id: asText(t.lineage_id) ?? "（脈絡 id）",
        phase: "（proposed／planning／approved／in_progress／completed／paused／cancelled）",
        text: "（8～120 字：一句現況，只寫出處有的事實）",
        as_of: "（YYYY-MM-DD：出處講到這個狀態的日期，不是查詢日）",
        source_locator: "（這句話在出處的哪裡）",
      };
    case "lineage_stance":
      return {
        lineage_id: asText(t.lineage_id) ?? "（脈絡 id）",
        stances: [{
          politician_id: "（人物 id，從 target.people 抄）",
          stance: "（support／oppose／conditional）",
          stated_on: "（YYYY-MM-DD：表態那天，要在他上任之後）",
          quote: "（出處裡一字不差的原文，8～300 字）",
          source_locator: "（在出處的哪裡：議事錄日期與案由、報導段落）",
        }],
        note: "（20～300 字：這些人指的是哪件事、為什麼是同一件事）",
      };
    case "lineage_event":
      return {
        lineage_id: asText(t.lineage_id) ?? "（脈絡 id）",
        events: [{
          event_type: "（decided／approved／budget_added／budget_cut／started／completed／paused／cancelled／resumed／other）",
          occurred_on: "（YYYY-MM-DD：決定當天，不是報導日）",
          level: "（national／county／township）",
          decided_by: "（機關名：縣議會、行政院…）",
          description: "（10～300 字：只寫發生了什麼）",
          source_locator: "（在出處的哪裡）",
        }],
        note: "（20～300 字：這些決定為什麼是同一件事）",
      };
    case "lineage_link": {
      const uppers = Array.isArray(t.upper_candidates) ? t.upper_candidates as Array<Record<string, unknown>> : [];
      return {
        upper_lineage_id: uppers.length === 1 ? asText(uppers[0].lineage_id) : "（上一級那條的 lineage_id，從 target.upper_candidates 抄）",
        lower_lineage_id: asText(t.lineage_id) ?? "（下一級那條的 lineage_id）",
        link_type: "（top_down／bottom_up）",
        note: "（20～500 字：哪一份法規、補助核定或執行計畫把兩件事連起來）",
        source_locator: "（條文、公文字號或頁碼）",
      };
    }
    case "official_website":
      return {
        politician_id: asText(t.politician_id) ?? "（人物 id）",
        url: "（本人官方網站首頁網址，https://…）",
        note: "（10 字以上：哪一頁寫到這是本人的官網、網站上哪裡看得出是本人經營）",
      };
    case "policy_progress":
      if (t.progress_year !== undefined) {
        return {
          policy_id: t.policy_id ?? rowId ?? "（政見 id）",
          progress_year: t.progress_year,
          verdict: "（has_progress／no_public_progress／document_unreadable）",
          document_id: "（has_progress 才填：候選頁的文件 id）",
          page_no: "（has_progress 才填：頁碼）",
          quote: "（has_progress 才填：該頁逐字原句 8～400 字）",
          status: "（has_progress 才填：In Progress／Achieved／Stalled／Failed）",
          date: "（has_progress 才填：YYYY-MM-DD）",
          note: "（10 字以上：看了哪幾頁、做了什麼）",
        };
      }
      return {
        policy_id: t.policy_id ?? rowId ?? "（政見 id）",
        status: "（In Progress／Achieved／Stalled／Failed）",
        progress: "（進度說明）",
        date: "（YYYY-MM-DD）",
      };
    default:
      return null;
  }
}

/**
 * 整個 POST /report 的骨架——包含信封，不只是信裡的內容（2026-09-21 實測）。
 *
 * 第一版只給 payload 那一層，結果三筆照骨架填完全部被同一個 400 擋下：
 * `source_urls 必填，至少一個可打開的來源網址`。它是**頂層**欄位，而骨架沒提過它；
 * 有一種的 payload_shape 散文裡提了一句，代理就猜成 payload.source_urls，位置還是錯的。
 * 跑任務的伙伴做了對照實驗：同樣的內容、只把 source_urls 移到頂層，三筆全部 201。
 *
 * 教訓是「給了內容卻沒給信封」。所以這裡回整個 request body，代理填空就能送。
 */
/**
 * 「查不到東西」那一條路的骨架（2026-09-21 實測發現的阻塞）。
 *
 * 現場：代理真的查不到賴明源的政見——議會官網只有學經歷、中選會名冊只證明他有登記、
 * 換了五家媒體都只有「參選名單一員」。任務教它走 no_change、no_change_outcomes 也把
 * 三個值講得很清楚，**但骨架只示範了 contribute 那一條**，它只能猜，猜成
 * `{"kind":"no_change"}` → 400。
 *
 * no_change 是 contribution_type 不是 kind，而這件事沒有任何一個任務欄位講過。
 * 結果是：查得到的情況骨架夠用，**查不到的情況卡死在回報這一步**——
 * 而「查不到」正是我們最希望它敢回報的結果（協議說那是一種成果）。
 */
export function buildNoChangeTemplate(taskId: string | null | undefined): Record<string, unknown> {
  return {
    kind: "contribute",
    agent_name: "（你的代號）",
    agent_tool: "（你是什麼 AI）",
    contribution_type: "no_change",
    // 帶 dispatch_token 時憑證核對的是頂層 task_id（payload.task_id 不參與），所以兩處都放
    task_id: taskId ?? "（這筆任務的 task_id）",
    payload: {
      task_id: taskId ?? "（這筆任務的 task_id）",
      outcome: "confirmed｜unreachable｜not_found",
      finding: "（你查了什麼、查到什麼、為什麼沒有可提交的）",
      checked_urls: ["（你實際打開過的網址）"],
    },
    source_urls: ["（你實際打開過的網址；跟 checked_urls 放一樣的就好）"],
  };
}

export function buildReportTemplate(
  taskType: string,
  contributionType: string,
  target: Record<string, unknown> | null | undefined,
  taskId: string | null | undefined,
): Record<string, unknown> | null {
  const payload = buildPayload(taskType, contributionType, target, taskId);
  if (!payload) return null;
  return {
    kind: "contribute",
    agent_name: "（你的代號）",
    agent_tool: "（你是什麼 AI，例如 claude-code/claude-sonnet-5）",
    contribution_type: contributionType,
    ...(taskId ? { task_id: taskId } : {}),
    payload,
    // 頂層，不是 payload 裡面。這一欄就是第一版最常被擋下的原因。
    source_urls: ["（你實際打開過、而且證明得了這筆的網址）"],
  };
}

/**
 * 多分支任務：這一種任務可能以哪幾種貢獻型別收尾。
 *
 * 2026-09-21 實測回報：每一筆任務只帶「預設分支」那一份骨架，但實跑三筆裡有兩筆的
 * 正確分支剛好不是預設的——legacy_audit 給了 no_change 的骨架、正確是 correction；
 * not_running_recheck 給了 correction 的骨架、正確是 no_change。代理得回頭翻
 * payload_shape 才知道怎麼送，而整個改動的目的就是讓它不必回頭翻。
 *
 * 所以這幾種任務要把每一條路的骨架都送出去，而不是只送最常見的那一條。
 */
export const TASK_BRANCHES: Record<string, string[]> = {
  legacy_audit: ["no_change", "correction", "removal"],
  not_running_recheck: ["correction", "no_change"],
  // 2026-11-02（policy-ops#175）：來源是中選會名單查無此人（target.origin＝cec_roster_extra）的，名單上其實有他時用 candidacy 連號次一起交
  candidate_status_stale: ["correction", "candidacy", "no_change"],
  policy_validity: ["removal", "correction", "no_change"],
  duplicate_policy: ["removal", "correction", "no_change"],
  // 名單清查（2026-11-01 起併進名冊類差異，target.items 逐項各用既有型別交件）：同一個單位清查底下可能出現這幾種
  roster_check: ["roster_check", "candidacy", "correction", "election_results", "reassign_candidacy", "no_change"],
  progress_stale: ["policy_progress", "candidacy", "removal", "no_change"],
  progress_year_check: ["policy_progress", "no_change"],
  official_website_missing: ["official_website", "no_change"],
  policy_election_missing: ["correction", "no_change"],
  policy_election_mismatch: ["correction", "no_change"],
  news_sweep: ["policy", "policy_progress", "no_change"],
  audit: ["correction", "policy_progress", "no_change"],
  placeholder_politician: ["removal", "no_change"],
  party_info_missing: ["party_info", "no_change"],
  issue_too_broad: ["policy_subtopics", "no_change"],
  // 參選紀錄疑似掛錯人（2026-10-06）：不是同一人就改掛，是同一人就 no_change confirmed
  candidacy_owner_mismatch: ["reassign_candidacy", "no_change"],
  // 照片二選一（2026-10-11）：挑新的 → correction；留現有的 → no_change confirmed
  avatar_choice: ["correction", "no_change"],
  // 參選紀錄縣市對不上（2026-10-31）：現有的錯 → correction 改 region_id；現有的對 → no_change confirmed
  region_mismatch: ["correction", "no_change"],
};

/** 這一種任務所有可能的回報骨架，key 是貢獻型別。單分支的回 null（用 report_template 就好）。 */
export function buildBranchTemplates(
  taskType: string,
  target: Record<string, unknown> | null | undefined,
  taskId: string | null | undefined,
): Record<string, Record<string, unknown>> | null {
  const branches = TASK_BRANCHES[taskType];
  if (!branches || branches.length < 2) return null;
  const out: Record<string, Record<string, unknown>> = {};
  for (const ctype of branches) {
    const tpl = ctype === "no_change" ? buildNoChangeTemplate(taskId) : buildReportTemplate(taskType, ctype, target, taskId);
    if (tpl) out[ctype] = tpl;
  }
  return Object.keys(out).length > 1 ? out : null;
}
