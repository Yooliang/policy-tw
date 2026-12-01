import type { Router, RouteRecordRaw } from 'vue-router'
import { useGlobalState } from '../composables/useGlobalState'
import { useSupabase } from '../composables/useSupabase'
import { recordPersonEntry } from '../composables/usePersonEntry'
import type { PageSnapshot } from '../lib/ssg/page-data'
import { INCUMBENTS_ON, INCUMBENTS_PATH, incumbentsRouteMode } from '../lib/incumbents'
import { handleChunkLoadError, isChunkLoadError, setPendingPath } from '../lib/chunk-reload'
// 記下第一次載入的路徑（人物一覽、政黨頁換頁進來要整頁載入預渲染那一份，見 lib/full-load.ts）
import '../lib/full-load'

declare module 'vue-router' {
  interface RouteMeta {
    /** SSG 建置時：本路由渲染所用的資料切片（同一份會序列化進 initialState 給客戶端 hydrate）。 */
    ssgSnapshot?: PageSnapshot
  }
}

/**
 * 路由表。router 實例由 vite-ssg 建立（客戶端 web history／建置時 memory history），
 * 這裡只提供 routes 與守衛。`name` 供 SSG 資料切片與 sitemap 判別，頁面程式不依賴它。
 */
// 三條選舉路由（全台／縣市／鄉鎮）共用同一個元件：換縣市、換鄉鎮時是同一個實例（KeepAlive 也認得），篩選狀態與捲動位置不會重來
const ElectionPage = () => import('../pages/ElectionPage.vue')
// 人物一覽的索引與分組（#346）共用同一個元件
const PeopleDirectory = () => import('../pages/PeopleDirectory.vue')

export const routes: RouteRecordRaw[] = [
  {
    path: '/',
    name: 'home',
    component: () => import('../pages/Home.vue'),
  },
  {
    path: '/tracking',
    name: 'tracking',
    component: () => import('../pages/PolicyTracking.vue'),
  },
  // 現任人員（2026-11-30）：建置變數 VITE_INCUMBENTS_PAGE=on 才是真的頁面；關著導回政見頁（選單也不顯示）
  incumbentsRouteMode(INCUMBENTS_ON) === 'page'
    ? { path: INCUMBENTS_PATH, name: 'incumbents', component: () => import('../pages/Incumbents.vue') }
    : { path: INCUMBENTS_PATH, redirect: '/tracking' },
  {
    path: '/policy/:policyId',
    name: 'policy',
    component: () => import('../pages/PolicyDetail.vue'),
  },
  {
    path: '/analysis',
    name: 'analysis',
    component: () => import('../pages/PolicyAnalysis.vue'),
  },
  {
    path: '/analysis/:policyId',
    name: 'analysis-detail',
    component: () => import('../pages/PolicyDeepAnalysis.vue'),
  },
  {
    // 政策脈絡頁（#349，2026-10-06）：正見.tw 由 Worker 邊緣渲染、進網站地圖；脈絡一覽照舊在 /analysis
    path: '/lineage/:lineageId',
    name: 'lineage',
    component: () => import('../pages/LineagePage.vue'),
  },
  {
    // 脈絡完整關係圖（#675 第四期）：只在瀏覽器端畫、noindex、不預渲染、不進網站地圖；canonical 指主頁。排在 lineage 後面
    path: '/lineage/:lineageId/graph',
    name: 'lineage-graph',
    component: () => import('../pages/LineageGraphPage.vue'),
  },
  {
    // 選舉一覽（#344，2026-10-05）：今後與過去的選舉；各場的網址照舊是 /election/:electionId
    path: '/elections',
    name: 'elections',
    component: () => import('../pages/ElectionList.vue'),
  },
  {
    path: '/election/:electionId',
    name: 'election',
    component: ElectionPage,
  },
  {
    // 政見矩陣（2026-10-07）：縣市×主題的政見筆數；要排在縣市頁前面（否則 matrix 會被當成縣市名）。瀏覽器渲染、沒有預渲染
    path: '/election/:electionId/matrix',
    name: 'election-matrix',
    component: () => import('../pages/PolicyMatrix.vue'),
  },
  {
    // 縣市頁（2026-09-30）：同一個元件、預選該縣市；舊的 ?region= 由頁面換成這個網址
    path: '/election/:electionId/:region',
    name: 'election-region',
    component: ElectionPage,
  },
  {
    // 鄉鎮頁（2026-10-05）：同一個元件、預選該縣市與鄉鎮市區；舊的 ?sub= 由正見.tw 的 Worker 301、頁面也會換成這個網址
    path: '/election/:electionId/:region/:subRegion',
    name: 'election-township',
    component: ElectionPage,
  },
  {
    // 以前轉到 /election/1（不存在的選舉，顯示找不到）；網址保持（維護者 10-05）：轉到 2026 那一場
    path: '/election-2026',
    redirect: '/election/2026',
  },
  {
    path: '/politician/:politicianId',
    name: 'politician',
    component: () => import('../pages/PoliticianProfile.vue'),
  },
  {
    // 人物一覽（#346，2026-10-06）：依姓氏筆畫分組，各組一頁（/politicians/11）；預渲染、進網站地圖
    path: '/politicians',
    name: 'politicians',
    component: PeopleDirectory,
  },
  {
    path: '/politicians/:group',
    name: 'politicians-group',
    component: PeopleDirectory,
  },
  {
    // 政黨一覽與各黨頁（#346）：id＝內政部政黨編號（名冊查無此名稱的從 10001 起）
    path: '/parties',
    name: 'parties',
    component: () => import('../pages/PartyList.vue'),
  },
  {
    // 政黨分流圖（policy-ops#193）：中選會名冊 政黨→縣市→鄉鎮；瀏覽器渲染、不收錄
    path: '/parties/flow',
    name: 'party-flow',
    component: () => import('../pages/PartyFlow.vue'),
  },
  {
    path: '/party/:partyId',
    name: 'party',
    component: () => import('../pages/PartyPage.vue'),
  },
  {
    path: '/community',
    name: 'community',
    component: () => import('../pages/Community.vue'),
  },
  {
    path: '/community/:discussionId',
    name: 'discussion',
    component: () => import('../pages/DiscussionDetail.vue'),
  },
  {
    path: '/donation',
    name: 'donation',
    component: () => import('../pages/Donation.vue'),
  },
  {
    path: '/vision',
    name: 'vision',
    component: () => import('../pages/Vision.vue'),
  },
  {
    path: '/privacy',
    name: 'privacy',
    component: () => import('../pages/Privacy.vue'),
  },
  {
    path: '/terms',
    name: 'terms',
    component: () => import('../pages/Terms.vue'),
  },
  {
    path: '/contact',
    name: 'contact',
    component: () => import('../pages/Contact.vue'),
  },
  {
    path: '/regional-data',
    name: 'regional-data',
    component: () => import('../pages/RegionalData.vue'),
  },
  {
    path: '/skill',
    name: 'skill',
    component: () => import('../pages/Skill.vue'),
  },
  {
    path: '/sources',
    name: 'sources',
    component: () => import('../pages/Sources.vue'),
  },
  {
    path: '/verify',
    component: () => import('../pages/VerifyContent.vue'),
  },
  {
    path: '/contributions',
    name: 'contributions',
    component: () => import('../pages/Contributions.vue'),
  },
  {
    path: '/tasks',
    name: 'tasks',
    component: () => import('../pages/Tasks.vue'),
  },
  {
    path: '/queue',
    name: 'queue',
    component: () => import('../pages/Queue.vue'),
  },
  {
    // 重播派工流動：用流程圖重播派工的真實事件（指定任務／交件／人物，或近 4 小時全站）；瀏覽器渲染、不收錄、不進網站地圖
    path: '/trace/:id?',
    name: 'trace',
    component: () => import('../pages/TracePage.vue'),
  },
  {
    // 派工日程（#703）：主控台「派工」頁的公開版，只讀、不自動更新；瀏覽器渲染、不收錄
    path: '/dispatch',
    name: 'dispatch',
    component: () => import('../pages/Dispatch.vue'),
  },
  {
    // 手機版搜尋頁（底部分頁列的「搜尋」）：瀏覽器渲染、不收錄
    path: '/search',
    name: 'search',
    component: () => import('../pages/SearchPage.vue'),
  },
  {
    path: '/stats',
    name: 'stats',
    component: () => import('../pages/Stats.vue'),
  },
  {
    // 參選地圖（#680，2026-10-19）：格子地圖看各縣市／鄉鎮／村里的參選人數；瀏覽器渲染、不收錄
    path: '/stats/map',
    name: 'stats-map',
    component: () => import('../pages/StatsMap.vue'),
  },
  {
    path: '/ai',
    name: 'ai',
    component: () => import('../pages/Ai.vue'),
  },
  {
    path: '/profile',
    component: () => import('../pages/UserProfile.vue'),
  },
  {
    path: '/auth/callback',
    component: () => import('../pages/AuthCallback.vue'),
  },
  {
    path: '/:pathMatch(.*)*',
    redirect: '/',
  },
]

/** 路由守衛：記下換頁中的路徑、預取選舉頁資料、處理舊 chunk 載入失敗。 */
export function installRouterGuards(router: Router): void {
  router.beforeEach(async (to) => {
    setPendingPath(to.fullPath)
  })
  router.afterEach(() => setPendingPath(null))

  // 人物頁左欄依進入頁面換組：換頁完成後把入口記進這一筆瀏覽紀錄（lib/person-entry.ts）；預渲染不記
  if (!import.meta.env.SSR) {
    router.afterEach((to, from, failure) => {
      if (!failure) recordPersonEntry(to, from)
    })
  }

  // 選舉頁的候選人清單提早發（2026-10-31 載入順序優化）：不等頁面元件的 chunk 載完與 onMounted。
  // 放在 beforeEach 是為了跟 chunk 下載並行；元件掛載後的 loadPoliticiansByElection 會接手同一個 promise。
  // 預渲染（SSR）不發：建置端的資料走 ensureFullDataset，且不該多打 Supabase。
  if (!import.meta.env.SSR) {
    const { globalRegion } = useGlobalState()
    const { prefetchElectionPage } = useSupabase()
    router.beforeEach((to) => {
      if (to.name === 'election' || to.name === 'election-region' || to.name === 'election-township') {
        prefetchElectionPage(to.params, globalRegion.value)
      }
    })
  }

  // 部署新版後舊分頁載入舊 chunk 404：硬重載到目標路徑（60 秒內同路徑只一次，再失敗顯示提示）
  if (!import.meta.env.SSR) {
    router.onError((error, to) => {
      if (isChunkLoadError(error)) handleChunkLoadError(to.fullPath)
    })
  }
}
