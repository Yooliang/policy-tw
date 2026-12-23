<script setup lang="ts">
import { ref, onMounted, onUnmounted, computed, watch, defineAsyncComponent } from 'vue'
import { useCheckpoints } from '../composables/useCheckpoints'

import { useSupabase } from '../composables/useSupabase'

const apexchart = defineAsyncComponent(() => import('vue3-apexcharts'))
import PolicyCard from '../components/PolicyCard.vue'
import { isLostCampaignPromise } from '../lib/policy-visibility'
import { recentVisiblePolicies, summarizePolicies } from '../lib/policy-summary'

import Hero from '../components/Hero.vue'
import AiContributeBanner from '../components/AiContributeBanner.vue'
import { ArrowRight, Users, FileCheck, Vote, Star, CheckCircle2, Activity } from 'lucide-vue-next'

import { RouterLink } from 'vue-router'
import { TAIWAN_COUNTIES, electionRegionPath } from '../lib/election-regions'
import { DATA_LICENSE_URL, PUBLISHER_LD, SITE_URL, usePageHead } from '../composables/usePageHead'
import { compareByPolicyDateDesc } from '../lib/policy-date'

const { policies, politicians, elections, stats, getElectionPoliticianCount, getElectionElectedCount, getTotalPoliticianCount, getPoliciesByCategory, ensurePolicies, policiesComplete, loadPoliciesByIds, loadPoliticiansByIds } = useSupabase()

// 我的關注改走 useCheckpoints（2026-09-17）：登入後會與帳號同步，未登入照舊只存瀏覽器
const { checkpoints: checkpointIds } = useCheckpoints()
const politicians2026CountDirect = ref<number | null>(null)
const elected2026Count = ref<number | null>(null)
const totalPoliticiansCount = ref<number | null>(null)
const categoryDataFromDB = ref<{ name: string; count: number }[]>([])


// 載入首頁統計資料
async function loadHomeStats() {
  // 2026 選舉人數
  const election = elections.value.find(e => e.electionDate?.startsWith('2026'))
  if (election && politicians2026CountDirect.value === null) {
    politicians2026CountDirect.value = await getElectionPoliticianCount(election.id)
  }

  // 總政治人物數
  if (totalPoliticiansCount.value === null) {
    totalPoliticiansCount.value = await getTotalPoliticianCount()
  }

  // 各分類政見數
  if (categoryDataFromDB.value.length === 0) {
    categoryDataFromDB.value = await getPoliciesByCategory()
  }

  // 2026 當選人數（掛載後才查；讀不到維持 null，畫面顯示「—」）。放最後：它有逾時重試，萬一很慢不會拖住上面兩項
  if (election && elected2026Count.value === null) {
    elected2026Count.value = await getElectionElectedCount(election.id)
  }
}

onMounted(() => {
  // 預渲染的首頁只帶摘要統計與最新 3 筆政見（#982），不再整份嵌進 HTML，所以這裡不撈整份清單（約 70 次分頁請求）。
  // 沒有摘要（開發模式、沒有預渲染資料）才退回整份載入。
  if (!stats.value.policySummary) ensurePolicies()
  loadHomeStats()
})

// 我的關注：只依 id 撈那幾條政見與提出者（已在全域狀態的不重撈；清單整份載完時兩者都是 no-op）
watch(checkpointIds, async (ids) => {
  if (ids.length === 0) return
  await loadPoliciesByIds(ids)
  await loadPoliticiansByIds(policies.value.filter(p => ids.includes(p.id)).map(p => String(p.politicianId)))
}, { immediate: true })

// 當 elections 載入後再試一次
watch(() => elections.value.length, () => {
  if (elections.value.length > 0) {
    loadHomeStats()
  }
})

onUnmounted(() => {
})

// 落選者的競選承諾只留在個人頁（第 4 種狀態，2026-09-19），首頁兩個清單都不列
const politicianOf = (p: { politicianId: string }) => politicians.value.find(pol => pol.id === p.politicianId)
const notLost = (p: (typeof policies.value)[number]) => !isLostCampaignPromise(p, politicianOf(p))

const checkpointPolicies = computed(() =>
  policies.value.filter(p => checkpointIds.value.includes(p.id) && notLost(p)).sort(compareByPolicyDateDesc).slice(0, 3)
)

// 狀態與承諾／任內筆數：整份清單載完就用清單即時算，否則用建置時算好的摘要（兩者口徑相同，見 lib/policy-summary.ts）
const summary = computed(() =>
  policiesComplete.value || !stats.value.policySummary ? summarizePolicies(policies.value) : stats.value.policySummary)
const countByStatus = (status: string) => summary.value.byStatus[status] ?? 0

const statusData = computed(() => [
  { name: '已實現', value: countByStatus('Achieved'), color: '#10b981' },
  { name: '進行中', value: countByStatus('In Progress'), color: '#3b82f6' },
  { name: '滯後', value: countByStatus('Stalled'), color: '#f59e0b' },
  { name: '提出', value: countByStatus('Proposed'), color: '#94a3b8' },
])

// 優先 DB count → 建置時算好的統計 → 已載入清單長度
const totalPoliticians = computed(() => totalPoliticiansCount.value ?? stats.value.totalPoliticians ?? politicians.value.length)

// 2026 選舉專區統計 - 使用直接從 DB 查詢的數量
const election2026 = computed(() => elections.value.find(e => e.electionDate?.startsWith('2026')))
const politicians2026Count = computed(() => {
  // 優先使用直接查詢的結果
  if (politicians2026CountDirect.value !== null) {
    return politicians2026CountDirect.value
  }
  // 備用：建置時算好的統計，再退到已載入的資料
  if (!election2026.value) return 0
  const electionId = election2026.value.id
  const fromStats = stats.value.politiciansByElection[String(electionId)]
  if (fromStats !== undefined) return fromStats
  return politicians.value.filter(p => p.electionIds?.includes(electionId)).length
})
// 選舉結果區兩格的顯示：還沒載到或讀取失敗就顯示「—」，不顯示 0。
// 當選人數讀不到是 null；參選人數的 getElectionPoliticianCount 讀取失敗會回 0，而 2026 不可能沒有參選人，所以 0 也當讀不到。
const elected2026Text = computed(() => elected2026Count.value === null ? '—' : elected2026Count.value.toLocaleString())
const candidates2026Text = computed(() => politicians2026Count.value > 0 ? politicians2026Count.value.toLocaleString() : '—')
// 首頁只放筆數、不放比例（維護者 2026-10-07）：「追蹤中政見」拆成競選承諾與任內政見（任內＝不是競選承諾）兩個數字，
// 只問 lib/pledge-origin.ts 的 isPledge，筆數直接來自目前載入的政見清單，沒有任何寫死的數字或建置快照
const pledgeCount = computed(() => summary.value.pledge)
const termCount = computed(() => summary.value.term)
// 狀態數字用 status 算，不用 progress：293 筆裡 252 筆是還沒開始的競選承諾，progress 平均永遠趨近 0
const achievedCount = computed(() => countByStatus('Achieved'))
const inProgressCount = computed(() => countByStatus('In Progress'))

// 提出日期新到舊（2026-10-19；之前取資料庫 id 順序前三筆＝隨機）
const recentPolicies = computed(() => recentVisiblePolicies(policies.value, politicianOf))

const barOptions = computed(() => ({
  chart: { type: 'bar' as const, toolbar: { show: false } },
  plotOptions: { bar: { borderRadius: 8, columnWidth: '48px' } },
  xaxis: {
    categories: categoryDataFromDB.value.map(d => d.name),
    labels: { style: { colors: '#94a3b8', fontSize: '12px', fontWeight: 'bold' } },
    axisBorder: { show: false },
    axisTicks: { show: false },
  },
  yaxis: {
    labels: { style: { colors: '#94a3b8', fontSize: '12px', fontWeight: 'bold' } },
  },
  grid: { strokeDashArray: 3, borderColor: '#f1f5f9', xaxis: { lines: { show: false } } },
  colors: ['#2563eb'],
  tooltip: { theme: 'light' },
  dataLabels: { enabled: false },
}))
const barSeries = computed(() => [{ name: 'count', data: categoryDataFromDB.value.map(d => d.count) }])

const donutOptions = computed(() => ({
  chart: { type: 'donut' as const },
  labels: statusData.value.map(d => d.name),
  colors: statusData.value.map(d => d.color),
  stroke: { show: false },
  legend: { show: false },
  plotOptions: { pie: { donut: { size: '70%' } } },
  dataLabels: { enabled: false },
  tooltip: { theme: 'light' },
}))
const donutSeries = computed(() => statusData.value.map(d => d.value))

usePageHead({
  title: undefined,
  description: '正見是超越黨派色彩的政策歷史追蹤平台：記錄全台政治人物政見的提出與執行進度、2026 九合一選舉候選人與競選承諾，並以 AI 進行客觀分析。',
  // 2026-09-23：告訴搜尋引擎與 AI「正見」是什麼（不是佛教用語）、資料怎麼授權、給 AI 的說明在哪
  jsonLd: {
    '@context': 'https://schema.org',
    '@type': 'WebSite',
    name: '正見',
    alternateName: ['正見 Policy Tracker', 'policy-tw', '正見.tw'],
    url: SITE_URL,
    description: '台灣政見追蹤平台：政治人物的競選承諾、出處與執行進度，每一筆附出處、經多個查證代理核對。這裡的「正見」是政見追蹤網站，不是佛教用語。',
    inLanguage: 'zh-TW',
    publisher: PUBLISHER_LD,
    license: DATA_LICENSE_URL,
    isAccessibleForFree: true,
    subjectOf: { '@type': 'CreativeWork', name: '給 AI 的說明（llms.txt）', url: `${SITE_URL}/llms.txt` },
  },
})
</script>

<template>
  <div class="min-h-screen pb-20">
    <Hero large background-image="/images/hero-background.png">
      <template #title>匯聚多元視角，智能解析政見<br /><span class="text-blue-400">讓正確被看見</span></template>
      <template #description>正見是一個超越黨派色彩的政策歷史追蹤平台。我們記錄政見的提出與執行，利用 AI 進行客觀分析，消除資訊不對稱。</template>
    </Hero>

    <!-- 2026 Election Special Zone (Prominent) -->
    <section class="py-12 bg-transparent election-2026-section">
      <div class="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">
        <div class="election-2026-border rounded-[52px] p-[5px]">
          <div class="bg-gradient-to-br from-navy-900 to-blue-900 rounded-[48px] p-10 text-white relative overflow-hidden shadow-2xl">
            <div class="absolute top-0 right-0 p-20 opacity-10 rotate-12"><Vote :size="300" /></div>
          <div class="relative z-10 flex flex-col md:flex-row items-center justify-between gap-10">
            <div class="text-left md:w-2/3">
              <span class="inline-block bg-amber-500 text-navy-900 px-4 py-1 rounded-full text-sm font-black mb-6 tracking-widest uppercase">Election 2026</span>
              <h2 class="text-4xl font-black mb-4 leading-tight">2026 九合一選舉結果</h2>
              <p class="text-blue-100 text-lg leading-relaxed mb-8 font-medium">各縣市當選人，與他們選前提出的承諾。</p>
              <div class="flex flex-wrap gap-4">
                <RouterLink to="/election/2026" class="px-8 py-4 bg-white text-navy-900 rounded-2xl font-black text-lg shadow-xl hover:bg-amber-400 transition-all flex items-center gap-3">
                   查看當選名單 <ArrowRight :size="24" />
                </RouterLink>
              </div>
              <!-- 各縣市頁：首頁 → 縣市頁 → 人物頁 串起來（2026-09-30） -->
              <nav aria-label="2026 各縣市候選人" class="mt-6 flex flex-wrap gap-x-3 gap-y-1.5 text-sm">
                <RouterLink v-for="county in TAIWAN_COUNTIES" :key="county" :to="electionRegionPath(2026, county)" class="text-blue-200 hover:text-amber-300 transition-colors">{{ county }}</RouterLink>
              </nav>
            </div>
            <div class="md:w-1/3 grid grid-cols-2 gap-4">
              <div class="bg-white/10 p-6 rounded-3xl backdrop-blur-sm border border-white/10 text-center">
                <p class="text-blue-300 text-[10px] font-bold uppercase mb-2">當選人</p>
                <p class="text-3xl font-black">{{ elected2026Text }}</p>
              </div>
              <div class="bg-white/10 p-6 rounded-3xl backdrop-blur-sm border border-white/10 text-center">
                <p class="text-blue-300 text-[10px] font-bold uppercase mb-2">參選人</p>
                <p class="text-3xl font-black">{{ candidates2026Text }}</p>
              </div>
            </div>
          </div>
        </div>
        </div>
      </div>
    </section>

    <!-- Overall Stats -->
    <section class="py-20 bg-white">
      <div class="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">
        <div class="grid grid-cols-2 md:grid-cols-5 gap-4 md:gap-6 text-left mb-8" data-testid="home-stats">
          <div class="bg-slate-50 p-5 md:p-8 rounded-3xl border border-slate-200 shadow-sm flex flex-col items-center justify-center text-center">
            <div class="p-3 md:p-4 bg-violet-100 rounded-2xl mb-3 md:mb-4 text-violet-600"><Vote :size="28" /></div>
            <h3 class="text-3xl md:text-4xl font-black text-navy-900" data-stat="pledge-policies">{{ pledgeCount.toLocaleString() }}<span class="ml-1 text-base font-bold text-slate-400">筆</span></h3>
            <p class="text-xs md:text-sm font-bold text-slate-400 uppercase tracking-widest mt-2">競選承諾</p>
          </div>
          <div class="bg-slate-50 p-5 md:p-8 rounded-3xl border border-slate-200 shadow-sm flex flex-col items-center justify-center text-center">
            <div class="p-3 md:p-4 bg-blue-100 rounded-2xl mb-3 md:mb-4 text-blue-600"><FileCheck :size="28" /></div>
            <h3 class="text-3xl md:text-4xl font-black text-navy-900" data-stat="term-policies">{{ termCount.toLocaleString() }}<span class="ml-1 text-base font-bold text-slate-400">筆</span></h3>
            <p class="text-xs md:text-sm font-bold text-slate-400 uppercase tracking-widest mt-2">任內政見</p>
          </div>
          <div class="bg-slate-50 p-5 md:p-8 rounded-3xl border border-slate-200 shadow-sm flex flex-col items-center justify-center text-center">
            <div class="p-3 md:p-4 bg-emerald-100 rounded-2xl mb-3 md:mb-4 text-emerald-600"><CheckCircle2 :size="28" /></div>
            <h3 class="text-3xl md:text-4xl font-black text-navy-900" data-stat="achieved">{{ achievedCount.toLocaleString() }}</h3>
            <p class="text-xs md:text-sm font-bold text-slate-400 uppercase tracking-widest mt-2">已達成</p>
          </div>
          <div class="bg-slate-50 p-5 md:p-8 rounded-3xl border border-slate-200 shadow-sm flex flex-col items-center justify-center text-center">
            <div class="p-3 md:p-4 bg-sky-100 rounded-2xl mb-3 md:mb-4 text-sky-600"><Activity :size="28" /></div>
            <h3 class="text-3xl md:text-4xl font-black text-navy-900" data-stat="in-progress">{{ inProgressCount.toLocaleString() }}</h3>
            <p class="text-xs md:text-sm font-bold text-slate-400 uppercase tracking-widest mt-2">進行中</p>
          </div>
          <div class="col-span-2 md:col-span-1 bg-slate-50 p-5 md:p-8 rounded-3xl border border-slate-200 shadow-sm flex flex-col items-center justify-center text-center">
            <div class="p-3 md:p-4 bg-amber-100 rounded-2xl mb-3 md:mb-4 text-amber-600"><Users :size="28" /></div>
            <h3 class="text-3xl md:text-4xl font-black text-navy-900" data-stat="total-politicians">{{ totalPoliticians.toLocaleString() }}</h3>
            <p class="text-xs md:text-sm font-bold text-slate-400 uppercase tracking-widest mt-2">已建檔政治人物</p>
          </div>
        </div>

        <div class="grid grid-cols-1 md:grid-cols-3 gap-8 text-left">
          <div class="md:col-span-2 bg-white p-8 rounded-3xl border border-slate-200 shadow-sm h-[400px] flex flex-col overflow-hidden">
            <h3 class="text-xl font-bold text-navy-900 mb-4 shrink-0">熱門議題稽核分佈</h3>
            <div class="flex-1 min-h-0">
              <ClientOnly><apexchart type="bar" height="100%" :options="barOptions" :series="barSeries" /></ClientOnly>
            </div>
          </div>

          <div class="bg-white p-8 rounded-3xl border border-slate-200 shadow-sm h-[400px] flex flex-col overflow-hidden">
            <h3 class="text-xl font-bold text-navy-900 mb-4 shrink-0">政見執行狀態</h3>
            <div class="flex-1 min-h-0">
              <ClientOnly><apexchart type="donut" height="100%" :options="donutOptions" :series="donutSeries" /></ClientOnly>
            </div>
            <div class="flex flex-wrap justify-center gap-4 text-[10px] font-black text-slate-400 mt-2 uppercase tracking-widest shrink-0">
              <div v-for="item in statusData" :key="item.name" class="flex items-center gap-1.5">
                <div class="w-2.5 h-2.5 rounded-full" :style="{ backgroundColor: item.color }"></div>
                {{ item.name }}
              </div>
            </div>
          </div>
        </div>
      </div>
    </section>

    <!-- 讓你的 AI 一起貢獻（主打區塊，放在統計之後、最新政見動態之前） -->
    <AiContributeBanner />

    <!-- Checkpoints Quick View -->
    <section v-if="checkpointPolicies.length > 0" class="py-12 bg-amber-50/50 border-b border-amber-100">
      <div class="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">
          <div class="flex justify-between items-center mb-8">
          <h2 class="text-xl font-black text-navy-900 flex items-center gap-2 uppercase tracking-tight">
              <Star class="text-amber-500" fill="currentColor" :size="24" />
              我的關注
          </h2>
          <RouterLink to="/tracking" class="text-amber-600 font-bold text-sm flex items-center gap-1 hover:underline">
              查看全部 <ArrowRight :size="16" />
          </RouterLink>
          </div>
          <div class="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6 text-left">
          <template v-for="p in checkpointPolicies" :key="p.id">
              <PolicyCard
              v-if="politicians.find(pol => pol.id === p.politicianId)"
              :policy="p"
              :politician="politicians.find(pol => pol.id === p.politicianId)!"
              />
          </template>
          </div>
      </div>
    </section>

    <section class="py-24 bg-slate-50 border-t border-slate-100">
      <div class="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">
        <div class="flex justify-between items-end mb-12">
          <div class="text-left">
            <h2 class="text-3xl font-black text-navy-900">最新政見動態</h2>
            <p class="text-slate-500 mt-2 font-medium">即時追蹤全台首長行政進度與歷史更新。</p>
          </div>
          <RouterLink to="/tracking" class="bg-white px-6 py-2.5 rounded-xl border border-slate-200 text-blue-600 hover:text-white hover:bg-blue-600 transition-all font-bold text-sm shadow-sm flex items-center gap-2">
            查看全部政見 <ArrowRight :size="18" />
          </RouterLink>
        </div>
        <div class="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-8 text-left">
          <template v-for="policy in recentPolicies" :key="policy.id">
            <PolicyCard
              v-if="politicians.find(c => c.id === policy.politicianId)"
              :policy="policy"
              :politician="politicians.find(c => c.id === policy.politicianId)!"
            />
          </template>
        </div>
      </div>
    </section>
  </div>
</template>

<style scoped>
.animate-fade-in {
  animation: fadeIn 0.5s ease-out;
}
@keyframes fadeIn {
  from { opacity: 0; transform: translateY(10px); }
  to { opacity: 1; transform: translateY(0); }
}

.no-scrollbar::-webkit-scrollbar {
  display: none;
}
.no-scrollbar {
  -ms-overflow-style: none;
  scrollbar-width: none;
}

/* 2026 Election Special Zone - 侵入 Hero */
.election-2026-section {
  margin-top: -90px;
  position: relative;
  z-index: 10;
}

.election-2026-border {
  background: linear-gradient(to bottom, #ffffff 0%, #fbbf24 100%);
}

</style>
