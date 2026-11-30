# 建置時預渲染（SSG）

2026-09 起 `pnpm build` 不再只出 SPA 空殼，而是用 [vite-ssg](https://github.com/antfu-collective/vite-ssg) 在建置時把每個內容頁渲染成含真實文字的 HTML。動機：AdSense 審核判「畫面沒有發布商內容」，以及 SEO。

## 指令

| 指令 | 說明 |
|---|---|
| `pnpm build` | `vue-tsc` → `vite-ssg build`（預渲染內容頁，約 450 頁；**人物頁、政見頁、脈絡頁預設不預渲染**，由正見.tw 的 Worker 邊緣渲染，只進網站地圖，見下一節）→ `scripts/postbuild-ssg.mjs`（產 sitemap、驗證不是空殼，失敗就紅） |
| `SSG_EDGE_PAGES=prerender pnpm build` | 退回把人物頁、政見頁、脈絡頁也一起預渲染（約 16k 頁、4 分鐘）；邊緣渲染出問題時的退路 |
| `SSG_POLITICIANS=with-content pnpm build` | 人物頁只收有簡介／口號／照片／政見或非村里長的政治人物（約 2,500 人）。預設下只影響網站地圖；搭配 `SSG_EDGE_PAGES=prerender` 才影響預渲染（約 1 分鐘），開發時用 |
| `SSG_DEBUG_HYDRATION=1 pnpm build` | 客戶端 bundle 會在 console 印 hydration mismatch 細節，驗證用；正式 build 不要開 |
| `pnpm build:spa` | 舊的純 SPA build（緊急 fallback，沒有預渲染、沒有殼檔） |
| `pnpm preview` | 預覽 dist（已設 `appType: mpa`，`/politician/:id` 會對到 `politician/:id/index.html`；但無法模擬 firebase rewrites 與 404.html） |
| `node scripts/serve-dist.mjs 4180` | 本機模擬 Firebase Hosting：cleanUrls、firebase.json rewrites、找不到回 `404.html`（HTTP 404）。驗 404／工具頁殼用這個。預設連 Worker 的縣市頁／鄉鎮頁規則一起模擬，加 `--no-worker` 只模擬 Firebase |

## 建置時發生什麼

1. `main.ts` 匯出 `includedRoutes`：vite-ssg 從 server bundle 呼叫它，`lib/ssg/server-data.ts` 一次撈齊全站資料（`fetchAll` ＋ `politicians_with_elections` 全表，**必須 `order('id')`**，否則 PostgREST 分頁會重複／漏筆），回傳所有要預渲染的路徑。
2. 每條路由渲染前，`router.beforeEach` 用 `lib/ssg/page-data.ts` 算出「這頁需要的資料切片」，套進 `useSupabase` 的全域狀態（`applyDataSnapshot`），渲染後同一份切片序列化進 `window.__INITIAL_STATE__`。
3. 客戶端啟動時先 `applyDataSnapshot(initialState.page)` 再 hydrate，所以第一次渲染與 HTML 完全一致。快照帶 `generatedAt`（建置時間）：7 天內且有基礎資料就直接視為 `loaded`，不再重撈 elections／categories／locations 那四個小請求；重資料（政見清單等）照舊由 `policiesComplete` 等旗標決定要不要撈。
   - 2026-11-18（#982 延伸，選舉頁）：`/election/2026` 以前把該屆全部政見（7,675 筆）塞進 `__INITIAL_STATE__`（預渲染 HTML 7.75 MB），瀏覽器端進頁後 `ensurePolicies()` 再把全站 14,236 筆分頁抓完，只為了算候選人卡片上的「N 項承諾」。現在改讀資料庫視圖 `politician_election_policy_counts`（一人一屆一列：`pledge_count`＝status 為競選承諾、`policy_count`＝全部未移除政見，migration `20261118120000`，`security_invoker`、anon 可讀）。`lib/ssg/server-data.ts` 建置時撈一次全部屆別（約兩千多列，視圖還沒上線的那幾分鐘退回用政見清單自己算並印警告；視圖在時與政見清單對帳、對不上只警告），`DataSnapshot.policyCounts` 帶 `{electionId, rows:[人, 承諾數, 政見數][], complete}`：`election`（全台）切片帶**整屆**（`complete: true`，缺的人＝0）；`election-region`、`election-township` 只帶這一頁那批人（沒有政見的補 0 列、`complete: false`）。`PoliticianGrid.vue` 與 `ElectionPage.vue` 的 SEO 政見數讀 `policyCountsByElection`（純函式在 `lib/policy-counts.ts`）；對照不在（舊 state、直接進頁）或不完整時，掛載後 `ensurePolicyCounts(electionId)` 向視圖按屆別補撈一次（幾 KB），補到之前卡片色帶顯示「承諾數載入中」，不先閃錯的 0。整份政見清單只在承諾頁籤、PK 頁籤、候選人排序選「最近更新」「關注度」時才載（`ElectionPage.vue` 的 `needsFullPolicies`），載完前那兩個頁籤顯示載入中、不說「尚無承諾」。「政見數」排序改用這一屆的政見數（以前是名下全部屆別）。**2026-11-29 更正（取代上面「快照帶 `policyCounts`、掛載後補撈」的做法）**：數字改存在 `politician_elections.pledge_count`／`policy_count`（migration `20261129040000`，每 5 分鐘由 `policy_counts_cache_refresh()` 與快取表一起寫），視圖 `politicians_with_elections` 的 `elections[]` 每筆帶 `pledgeCount`／`policyCount`，人物一到數字就在：`DataSnapshot.policyCounts` 與 `ensurePolicyCounts` 刪除，卡片直接讀自己的參選列，`policyCountsByElection` 改由已載入的人物現算（排序與 SEO 用）。`lib/ssg/server-data.ts` 不再另撈視圖；資料庫還沒帶數字的空窗（參選列沒有 `pledgeCount`）用政見清單自己算並印警告（`fillCountsFromPolicies`）。瀏覽器端 IndexedDB 的人物頁快取若是數字上線之前的舊列（`rawPageHasCounts` 為假）就當沒有、改打網路。
   - 2026-11-19（數據分佈改版，`/regional-data`）：這頁的圖不在瀏覽器端用 16k 筆政見算，改讀五支聚合視圖（migration `20261119140000`，`security_invoker`、anon 可讀）：`region_stage_counts`（縣市階段計數）、`region_category_stage_counts`（縣市×分類×階段，約 400 列）、`lineage_term_spans`（一覽會列出的脈絡一條一列，帶跨哪幾屆與交接數，約 70 列）、`region_element_stats`（縣市×層級的三要素 stated／total，約 40 列）、`region_deadline_stats`（縣市的期限分佈與近 30 天進度，約 22 列）。`lib/ssg/server-data.ts` 的 `loadRegionalData()` 建置時各撈一次（視圖還不存在的空窗不帶、其他錯重試三次後中止建置），`DataSnapshot.regionalData` 整份（全台與各縣市合計約 600 列、百 KB 內）只放進 `regional-data` 這一頁的切片；縣市切換在瀏覽器端用同一份快照以純函式（`lib/regional-overview.ts`）重算，不再請求。快照沒帶（站內換頁進來、或建置當下視圖還沒上線）時，頁面掛載後 `ensureRegionalData()` 向五支視圖各撈一次（各一頁），失敗顯示 inline 重試。口徑與門檻見 `docs/decisions/2026-11-19-數據分佈兌現率與資料不足顯示.md`。
   - 2026-11-18（#982）：全部政見已 14,000 筆、12 MB，所以首頁只帶最新 3 筆政見與 `stats.policySummary`（建置時算好的狀態計數與競選承諾／任內筆數，`lib/policy-summary.ts`），`/tracking`、`/analysis` 不帶政見（進頁後 `ensurePolicies()` 載整份，載完前顯示骨架）。三者的 `policiesComplete` 都是 false。選舉頁（`/election/…`）也不再帶政見列，見下一條。首頁數字是建置當下的快照，下次部署前不會更新；逛過 /tracking 再回首頁會改用載入後的即時清單，數字可能微跳。
4. `ssgOptions.concurrency` 必須是 1：資料層是模組級全域狀態，並行渲染會讓各頁切片互相覆蓋。
5. `onBeforePageRender` 第一次被叫到時，把 vite 產出的模板（空 `#app`）寫成 `dist/404.html` 與 `dist/app.html`，並加 `noindex`。
6. 建置端載入資料的重試在 `lib/ssg/retry.ts`（最多 4 次、退避 5／15／30 秒）。`ensurePolicies()` 等五支按需載入失敗時只記進全域 `error`、不丟錯，所以 `server-data.ts` 以「`error` 為空且 `policiesComplete`」判斷成功，失敗就清標記重撈。2026-11-19 兩次主線 CI 在整份政見清單撈到 `statement timeout`（57014）紅燈，就是這層重試沒起作用（沒丟錯＝當成功，一路走到「基礎資料為空」才中止）；守門 `lib/ssg/retry.test.ts`。

## 哪些頁面會預渲染

- 靜態：`/`、`/tracking`、`/analysis`、`/elections`、`/community`、`/regional-data`、`/donation`、`/skill`、`/vision`、`/privacy`、`/terms`、`/contact`、`/sources`、`/politicians`、`/parties`（`lib/ssg/server-data.ts` 的 `STATIC_CONTENT_ROUTES`）
- `/politicians/:筆畫數`（人物一覽各組）、`/party/:id`（各黨頁，#346；網址都是 ASCII）
- `/incumbents`（現任人員；建置變數 `VITE_INCUMBENTS_PAGE=on` 才預渲染）：快照只帶首屏的縣市長名單（`incumbentsPreview`，二十幾列），整份約 1,100 人由頁面掛載後自己讀；建置端讀不到或 0 筆（重試後）中止建置
- **邊緣渲染，不預渲染**（2026-09-24 起；清單由 `server-data.ts` 寫進 `dist/.edge-routes.json` 給 postbuild 產網站地圖，規則在 `cloudflare/ssr-worker.js` 的 `SSR_ROUTES`）：`/politician/:id`、`/policy/:id`、`/lineage/:id`。下面其餘各條都還是預渲染
- `/election/:id`（每個選舉；網址那一段：舊三屆用 id、新增的選舉用 `election_key`，`lib/election-route.ts` 的 `electionSegment`，#344 第二階段 A；舊三屆的 key 寫法 301 到年份寫法，不預渲染）、`/election/:id/:縣市`（2026-09-30：每屆有候選人的縣市各一頁，含該縣市所有候選人的連結；vite-ssg 寫在中文目錄，postbuild 搬到 `election/:id/_r/<UTF-8 十六進位>/`，正見.tw 的 Worker 代理時換路徑，見 `cloudflare/region-path.js`；舊的 `?region=` 由 Worker 301、客戶端也會換成路徑）、`/election/:id/:縣市/:鄉鎮`（2026-10-05：每屆「鄉鎮頁會列出的職位」——鄉鎮市長、代表、原住民區長、區代表、村里長——有人在選的鄉鎮市區各一頁，規則在 `lib/election-townships.ts`；搬到 `election/:id/_r/<縣市十六進位>/<鄉鎮十六進位>/`；舊的 `?sub=` 由 Worker 301、客戶端也會換成路徑；一位都沒有的鄉鎮不出頁，舊網址轉過去落到 app 殼，見下面 Firebase 那節）、`/community/:id`（每個討論串）
- `/analysis/:id` 只出「分析列表實際會連到」的那幾條（與 `PolicyAnalysis.relayCases` 同邏輯），不是全部政見
- **不**預渲染：`/auth/callback`、`/verify`、`/contributions`、`/tasks`、`/stats`、`/profile`、`/election-2026`（redirect）、catch-all

## Firebase Hosting 行為（firebase.json）

- `cleanUrls: true`，輸出為 `dirStyle: nested`（`/politician/123` → `dist/politician/123/index.html`），有無尾斜線都命中
- 拿掉 `** → /index.html` 萬用 rewrite；工具頁 rewrite 到 `/app.html`（200 ＋ noindex，客戶端渲染）
- 快取標頭（`headers`，後面的規則蓋過前面的）：`**`（HTML，含 cleanUrls 路徑）`public, max-age=0, s-maxage=600`，瀏覽器每次都驗證、CDN 10 分鐘內直接回，部署時 Firebase 會清 CDN；刻意**不帶** `stale-while-revalidate`（Chrome 對 `max-age=0`＋SWR 會直接用本機舊 HTML，部署後舊頁指著被刪的 /assets 就白屏，policy-ops#37）。`**/*.@(md|txt|json|xml|png|svg|ico|webmanifest)` 維持 `no-cache`；`/assets/**` 一年 immutable；`/skill.md`、`/skill-types.md`、`/llms.txt` 另列明確規則維持 `no-cache`（Firebase 本來就送 ETag，If-None-Match 驗證得 304）。協議文件領先端點的部署順序靠這三個檔不被快取，**絕對不能改**
- 其餘找不到的路徑 Firebase 自動回 `404.html`（HTTP 404），殼會啟動 app 在客戶端渲染，所以建置後才新增的政治人物頁直接打開仍能顯示，只是狀態是 404
- 選舉頁的縣市頁／鄉鎮頁（2026-10-05 起三條，`lib/election-regions.test.ts` 守著）：
  - `/election/*/*`、`regex ^/election/[^/]+/[^/_][^/]*/[^/]+/?$` → `app.html`：直接打 policy-tw.web.app 的中文縣市頁、鄉鎮頁網址只給 app 殼（200＋noindex），預渲染檔在 ASCII 路徑、只有正見.tw 的 Worker 會去拿。regex 刻意排除 `_r` 開頭的第二段，不然亂打的縣市（Worker 換成 `_r/<十六進位>`）會從 404 變 200
  - `/election/*/_r/*/*` → `app.html`：正見.tw 上沒預渲染的鄉鎮頁（例如 2026 還沒人登記的鄉鎮；舊的 `?sub=` 照樣 301 過來）回 app 殼、客戶端渲染、noindex，不 404——舊網址不能壞（10-05 常設裁決），空頁也不該被收錄

## 只能在瀏覽器跑的東西

- `vue3-apexcharts`（578 KB）：不全域註冊，用到的元件自己 `defineAsyncComponent(() => import('vue3-apexcharts'))`，模板中的 `<apexchart>` 包 `<ClientOnly>`。以前在 `main.ts` 全域 `await import`，vite-ssg 會等它才 mount，害每一頁都得先載完圖表函式庫才能互動
- 選舉頁倒數天數：包 `<ClientOnly>`（建置時算的會過期）
- `useAuth` 在 SSR 不初始化
- 新增頁面若在 `setup` 期碰 `window`／`document`／`localStorage`，建置會直接炸；放進 `onMounted` 或 `<ClientOnly>`

## 每頁 head

`composables/usePageHead.ts` 統一給 `<title>`、description、Open Graph（含 `og:image`／`twitter:card`，#461）；工具頁與後台傳 `noindex: true`。分享圖預設站內 `/brand/og-cover.png`，人物頁、政見頁用本人照片（`lib/seo.ts` 的 `personShareImage`，只收公開 https 網址）。摘要與結構化資料的組字（縣市頁摘要與 ItemList、政見頁摘要與 CreativeWork）都在 `lib/seo.ts`，預渲染與邊緣渲染共用同一份。邊緣渲染組頁時，殼裡寫死的首頁版 title／description／og:*／twitter:* 由 `cloudflare/shell-head.js` 拿掉；usePageHead 多輸出一種 meta，這裡就要跟著加。`App.vue` 用 `useHead` 釘 `<html lang="zh-TW">`（unhead 預設會寫成 `en`）。

## Tailwind

Play CDN 已移除，改為建置時 Tailwind（`tailwind.config.js` ＋ `postcss.config.js` ＋ `styles/main.css`）。動態組出來的 class（目前只有 `focus:ring-${ringColor}`）掃不到，要加進 `safelist`。

- 2026-11-19：`/tracking` 進頁後不再載整份政見，改按縣市載入（`loadPoliciesByRegion`；預渲染內容不變，仍不帶政見、載完前顯示骨架）。網址有 `?region=` 就只載那個縣市，沒有就載全台「會列出的」政見（選後政見／施政，約全部的四分之一）。資料來自視圖 `policies_by_region`，方塊格上的筆數來自 `policy_region_category_counts`（migration `20261119120000`）。
