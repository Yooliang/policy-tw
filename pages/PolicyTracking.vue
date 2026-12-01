<script setup lang="ts">
import { ref, computed, onMounted, onUnmounted, watch } from 'vue'
import { useRoute } from 'vue-router'
import { useCheckpoints } from '../composables/useCheckpoints'
import { useSupabase } from '../composables/useSupabase'
import { useGlobalState } from '../composables/useGlobalState'
import type { Policy } from '../types'
import { isPostElectionStage, stageBadgeLabel, stageOfPolicy } from '../lib/policy-stage'
import { compareByPolicyDateDesc } from '../lib/policy-date'
import PolicyCard from '../components/PolicyCard.vue'
import Hero from '../components/Hero.vue'
import GlobalRegionSelector from '../components/GlobalRegionSelector.vue'
import RegionCategoryPicker from '../components/RegionCategoryPicker.vue'
import { Search, TrendingUp, Star, X } from 'lucide-vue-next'
import { useDeskFilterPanel } from '../composables/useDeskFilterPanel'
import { ALL_REGIONS } from '../lib/policy-region'
import { TAIWAN_COUNTIES } from '../lib/election-regions'
import { usePageHead } from '../composables/usePageHead'
import { useRegionQuerySync, queryField } from '../composables/useRegionQuerySync'
import { policyMatchesRegion } from '../lib/policy-region'
import { dueDeadlinePolicies } from '../lib/policy-elements'
import { isProgressCase } from '../lib/policy-chain'
import { taipeiDay } from '../lib/election-list'
import { RouterLink } from 'vue-router'
import { CalendarClock } from 'lucide-vue-next'
import LoadError from '../components/LoadError.vue'

const { policies, politicians, locations, categories, loading, error, isPolicyRegionLoaded, loadPoliciesByRegion, getElectionById, dataAsOf } = useSupabase()
const route = useRoute()
const { openPanel } = useDeskFilterPanel()
const { globalRegion, setGlobalRegion } = useGlobalState()

const selectedLocation = ref(globalRegion.value)
// 分類是全站共用狀態（useGlobalState），跨頁保留；網址 ?category= 照舊雙向同步
const { globalCategory: selectedCategory } = useGlobalState()


// Sync with global state
watch(globalRegion, (newVal) => {
  selectedLocation.value = newVal
})

watch(selectedLocation, (newVal) => {
  // If user manually changes it here, we could update global state too
  // setGlobalRegion(newVal)
})

const searchTerm = ref('')
// 「我的關注」從網址進來（頁籤指 /tracking?view=mine），不能只是本頁的 local 狀態，
// 不然從別頁點那顆按鈕會落到全部政見。
const view = ref<'all' | 'mine'>('all')
// 進度／期限快篩（#201）：全部、進度過半（isProgressCase）、期限已到（deadlineDue）；?focus=progress|due
const FOCUS_OPTIONS = [['all', '全部'], ['progress', '進度過半'], ['due', '期限已到']] as const
const focus = ref<'all' | 'progress' | 'due'>('all')
const showCheckpointsOnly = computed({
  get: () => view.value === 'mine',
  set: (v: boolean) => { view.value = v ? 'mine' : 'all' },
})

// 縣市（全站共用）與分類 ↔ 網址 ?region=&category=，區域資料頁的「進入 XX 追蹤頁」就是靠這個
useRegionQuerySync({ routeName: 'tracking', extra: {
  category: queryField(selectedCategory, 'All', { shared: true }),
  view: queryField(view, 'all', { allowed: ['all', 'mine'] as const }),
  focus: queryField(focus, 'all', { allowed: ['all', 'progress', 'due'] as const }),
} })
// 我的關注改走 useCheckpoints（2026-09-17）
const { checkpoints } = useCheckpoints()



// 政見清單按縣市載入（2026-11-19）：以前進頁就載整份（14,700 筆、20.5 MB、約 11.6 秒），
// 現在只載目前縣市「這一頁會列出的」政見（選後政見／施政）；沒選縣市（全台）也只載那一批、id 切 16 段並行。
// 進頁時網址的 ?region= 要先看（useRegionQuerySync 在 mounted 之後才把它寫進全站狀態），不然先白載一次全台。
const validRegion = (v: unknown): string | null => (typeof v === 'string' && TAIWAN_COUNTIES.includes(v) ? v : null)
onMounted(() => {
  void loadPoliciesByRegion(validRegion(route.query.region) ?? selectedLocation.value)
})
// 切縣市：沒載過的縣市才撈，載過的（或整份已在）直接用
watch(selectedLocation, (region) => { void loadPoliciesByRegion(region) })

onUnmounted(() => {
})

// 「今天」第一次渲染用資料快照的建置日（預渲染與 hydrate 一致），掛載後才換成今天（同選舉一覽頁的做法）。
// 放在 filteredPolicies 前面：它的階段判斷要用到今天與提出者。
const today = ref(taipeiDay(dataAsOf.value ?? Date.now()))
onMounted(() => { today.value = taipeiDay(Date.now()) })
const politicianById = computed(() => new Map(politicians.value.map(p => [String(p.id), p])))
const electionDateOf = (id: number) => getElectionById(id)?.electionDate
/** 這一條現在叫什麼（lib/policy-stage.ts，#672）：這一頁只列「政見」階段的（當選者那一屆與任內施政），承諾不在這裡 */
const stageOf = (p: Policy) => stageOfPolicy(p, politicianById.value.get(String(p.politicianId)), electionDateOf, today.value)

// 搜尋：輸入停 200 毫秒才篩（以前每個按鍵都對整份清單 toLowerCase），標題與說明的小寫版只在清單變動時算一次
const searchQuery = ref('')
let searchTimer: ReturnType<typeof setTimeout> | undefined
watch(searchTerm, (v) => {
  clearTimeout(searchTimer)
  searchTimer = setTimeout(() => { searchQuery.value = v.trim().toLowerCase() }, 200)
})
onUnmounted(() => clearTimeout(searchTimer))
const lowered = computed(() => new Map(policies.value.map(p => [p.id, [p.title.toLowerCase(), p.description.toLowerCase()] as const])))

const filteredPolicies = computed(() => {
  const q = searchQuery.value
  const text = lowered.value
  return policies.value.filter(policy => {
    const matchesLocation = policyMatchesRegion(policy, politicianById.value, selectedLocation.value)
    const matchesCategory = selectedCategory.value === 'All' || policy.category === selectedCategory.value
    const t = text.get(policy.id)
    const matchesSearch = q === '' || !!t && (t[0].includes(q) || t[1].includes(q))
    const matchesCheckpoints = !showCheckpointsOnly.value || checkpoints.value.includes(policy.id)
    const isPolicy = isPostElectionStage(stageOf(policy))
    const matchesFocus = focus.value === 'all' || (focus.value === 'progress' ? isProgressCase(policy) : dueIds.value.has(policy.id))
    return matchesLocation && matchesCategory && matchesSearch && matchesCheckpoints && isPolicy && matchesFocus
  })
})

/**
 * 期限已到的政見（2026-10-05 #364）：原文寫的達成期限已經過了、還沒標達成或跳票、期限之後也沒有進度紀錄。
 * 條件跟派工臂 deadline_due 同一套（lib/policy-elements.ts 的 deadlineDue）——這些會派給 AI 代理去查做到沒有。
 * 期限已到只是 focus 篩選的一種：與縣市、分類、關鍵字一起疊加（#201）。
 */
const duePolicies = computed(() => dueDeadlinePolicies(
  policies.value.filter(p => policyMatchesRegion(p, politicianById.value, selectedLocation.value)),
  {
    today: today.value,
    electionDateOf: (p) => (p.electionId != null ? getElectionById(p.electionId)?.electionDate : undefined),
    candidacyStatusOf: (p) => politicianById.value.get(String(p.politicianId))?.elections?.find(e => e.electionId === p.electionId)?.candidacyStatus,
  },
))
const dueIds = computed(() => new Set(duePolicies.value.map(d => d.policy.id)))
/** 期限已到的表：疊加分類與關鍵字後的清單（filteredPolicies 已含 focus=due 的判斷） */
const dueRows = computed(() => { const ok = new Set(filteredPolicies.value.map(p => p.id)); return duePolicies.value.filter(d => ok.has(d.policy.id)) })
const STATUS_TEXT: Record<string, string> = {
  Proposed: '已提出', 'In Progress': '推動中', Stalled: '滯後',
}
/** 「目前狀態」欄：status 還停在 Campaign Pledge 的，承諾階段印「承諾」、當選者那一屆印「提出」（stageBadgeLabel） */
const statusText = (p: Policy) => stageBadgeLabel(String(p.status), stageOf(p)) ?? STATUS_TEXT[p.status] ?? p.status

// 以下兩個要放在 filteredPolicies 之後：watch 會立即求值一次來源，
// 擺在前面會讀到還沒初始化的 const（暫時死區），整個 setup 拋 ReferenceError、
// 畫面全白。vue-tsc 與 SSG 建置都不會紅，只有在瀏覽器裡才看得到。
// 資料還在路上：沒有這個判斷，使用者會先看到「沒有找到符合條件的政見」再突然跳出資料，
// 看起來像壞掉。政見是跟著首屏一起載的，所以只在真的還沒有政見時才顯示骨架。
// 預渲染的 /tracking 不帶政見（#982），整份清單進頁後才載：沒載完之前也要顯示骨架，不能先閃「沒有找到符合條件的政見」
// 部分政見（例如從首頁帶進來的 3 筆）不算載完，所以不看 policies 是否為空；取政見失敗時改顯示 LoadError，不能永遠骨架
const stillLoading = computed(() => !isPolicyRegionLoaded(selectedLocation.value) && !error.value)

// 篩得出來、卻因為找不到所屬政治人物而渲染不了的筆數。
// 正常應該是 0（fetchAll 會把有政見的人物一起載進來）；不是 0 就要讓使用者知道，
// 不要安靜地少幾張卡片。
const unrenderablePolicies = computed(() =>
  filteredPolicies.value.filter(policy => !politicianById.value.has(String(policy.politicianId)))
)
// 分頁（維護者 2026-10-11「一開始也載入的太多了吧，分頁功能?」）：卡片一頁 24 張；改任何篩選回第 1 頁。
// 只畫找得到所屬人物的那些（顯示不出來的另外在上面報筆數），頁數才不會有空洞。
const PAGE_SIZE = 24
const page = ref(1)
// 提出日期新到舊（2026-10-19；之前是資料庫 id＝隨機順序）
const renderablePolicies = computed(() => filteredPolicies.value.filter(p => politicianById.value.has(String(p.politicianId))).sort(compareByPolicyDateDesc))
const pageCount = computed(() => Math.max(1, Math.ceil(renderablePolicies.value.length / PAGE_SIZE)))
const currentPage = computed(() => Math.min(Math.max(1, page.value), pageCount.value))
const pagedPolicies = computed(() => renderablePolicies.value.slice((currentPage.value - 1) * PAGE_SIZE, currentPage.value * PAGE_SIZE))
/** 頁碼列：第一頁、最後一頁、目前頁前後各兩頁，中間用 null 代表省略 */
const pageItems = computed<(number | null)[]>(() => {
  const n = pageCount.value, c = currentPage.value
  const keep = new Set([1, n, c - 2, c - 1, c, c + 1, c + 2].filter(x => x >= 1 && x <= n))
  const out: (number | null)[] = []
  let prev = 0
  for (const x of [...keep].sort((a, b) => a - b)) {
    if (x - prev > 1) out.push(null)
    out.push(x)
    prev = x
  }
  return out
})
const listTop = ref<HTMLElement | null>(null)
function goToPage(n: number) {
  page.value = Math.min(Math.max(1, n), pageCount.value)
  listTop.value?.scrollIntoView({ behavior: 'smooth', block: 'start' })
}
watch([selectedLocation, selectedCategory, searchQuery, view, focus], () => { page.value = 1 })
// 畫面上只說「有幾筆顯示不出來」；要 debug 的人才需要 id，那進 devtools
watch(unrenderablePolicies, (list) => {
  if (list.length > 0) {
    console.info('[政見追蹤] 找不到所屬政治人物的政見：', list.map(p => ({ policyId: p.id, politicianId: p.politicianId })))
  }
})

// 全部政見／我的關注共用這一頁，標題與副標題依 view 換（頁面 <title>、頁首麵包屑跟著；Navbar 讀 ?view=mine）
const heroTitle = computed(() => (view.value === 'mine' ? '我的關注' : '全部政見'))
const heroDescription = computed(() => (view.value === 'mine' ? '你按星號關注的政見，集中在這裡看進度' : '追蹤各縣市首長與民意代表的政見執行進度'))
usePageHead({
  title: () => (view.value === 'mine' ? '我的關注' : '政見追蹤'),
  description: '持續追蹤全台各縣市首長與民意代表的政見執行進度，依縣市、分類、關鍵字篩選，透過時間軸確認每一項政見都在正確的軌道上。',
})
</script>

<template>
  <div class="bg-slate-50 min-h-screen">
    <Hero background-image="/images/heroes/policy-tracking.png">
      <template #title>{{ heroTitle }}</template>
      <template #description>{{ heroDescription }}</template>
      <template #icon><TrendingUp :size="400" class="text-blue-500" /></template>

      <GlobalRegionSelector />
    </Hero>

    <div class="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-12">
      <!-- 搜尋 -->
      <div class="mb-6">
        <div class="relative max-w-xl">
          <Search class="absolute left-4 top-1/2 -translate-y-1/2 text-slate-400" :size="20" />
          <input
            v-model="searchTerm"
            type="text"
            placeholder="搜尋關鍵字（如：長照、捷運、產業園區）..."
            class="w-full pl-12 pr-4 py-3 bg-white border border-slate-200 rounded-xl focus:ring-2 focus:ring-blue-500 focus:border-blue-500 text-navy-900 font-medium placeholder:text-slate-400 shadow-sm"
          />
        </div>
      </div>

      <!-- 進度／期限快篩 -->
      <div class="mb-6 flex flex-wrap gap-2" role="group" aria-label="進度與期限" data-testid="tracking-focus">
        <button
          v-for="[key, label] in FOCUS_OPTIONS"
          :key="key"
          type="button"
          :aria-pressed="focus === key"
          :data-testid="`focus-${key}`"
          @click="focus = key"
          :class="[
            'px-4 py-2 rounded-full text-sm font-bold border transition-all',
            focus === key ? 'bg-navy-900 text-white border-navy-900' : 'bg-white text-slate-600 border-slate-200 hover:border-slate-400'
          ]"
        >{{ label }}</button>
      </div>

      <!-- 桌面版（md 以上）：目前的縣市／分類 chip＋筆數，點 chip 展開方塊格、✕ 清掉；面板由左欄「地區」「分類」開（手機維持 Hero 內的縣市選擇器與下方的分類選單） -->
      <div v-if="(selectedLocation !== ALL_REGIONS || selectedCategory !== 'All')" class="hidden md:flex items-center gap-3 mb-6" data-testid="tracking-scope">
        <span v-if="selectedLocation !== ALL_REGIONS" class="inline-flex items-center gap-1.5 rounded-full bg-navy-900 text-white pl-4 pr-2 py-2 text-sm font-bold">
          <button type="button" class="font-bold" @click="openPanel('region')">{{ selectedLocation }}</button>
          <button type="button" class="rounded-full p-1 hover:bg-white/20" aria-label="清除地區" @click="setGlobalRegion(ALL_REGIONS)"><X :size="14" /></button>
        </span>
        <span v-if="selectedCategory !== 'All'" class="inline-flex items-center gap-1.5 rounded-full bg-navy-900 text-white pl-4 pr-2 py-2 text-sm font-bold">
          <button type="button" class="font-bold" @click="openPanel('category')">{{ selectedCategory }}</button>
          <button type="button" class="rounded-full p-1 hover:bg-white/20" aria-label="清除分類" @click="selectedCategory = 'All'"><X :size="14" /></button>
        </span>
        <span v-if="!stillLoading" class="text-sm font-bold text-slate-400 tabular-nums">{{ filteredPolicies.length.toLocaleString('en-US') }} 筆</span>
      </div>
      <RegionCategoryPicker v-model:category="selectedCategory" category-enabled show-counts />

      <!-- 分類篩選：手機版用下拉選單。18 個分類攤開會佔掉整個首屏，
           使用者得捲過一整面按鈕才看得到第一張政見卡。 -->
      <div class="sm:hidden mb-6">
        <label class="sr-only" for="category-select">政見分類</label>
        <select
          id="category-select"
          v-model="selectedCategory"
          class="w-full px-4 py-3 bg-white border border-slate-200 rounded-xl text-navy-900 font-bold shadow-sm focus:ring-2 focus:ring-blue-500 focus:border-blue-500"
        >
          <option value="All">全部分類</option>
          <option v-for="cat in categories" :key="cat" :value="cat">{{ cat }}</option>
        </select>
      </div>

      <!-- md 以上的分類在主區方塊格（左欄「分類」開），這塊只留給 sm～md 的窄螢幕 -->
      <div class="hidden sm:flex md:hidden gap-4 w-full bg-slate-100 p-2 rounded-xl mb-8">
        <!-- Left: 全部 -->
        <div class="shrink-0 flex items-center gap-3">
          <button
            @click="selectedCategory = 'All'"
            :class="[
              'px-3 py-1.5 rounded-lg text-sm font-bold transition-all',
              selectedCategory === 'All'
                ? 'bg-white text-navy-900 shadow-sm'
                : 'text-slate-500 hover:text-slate-700 hover:bg-white/50'
            ]"
          >
            全部
          </button>
          <div class="w-px h-6 bg-slate-300"></div>
        </div>
        <!-- Right: Wrap -->
        <div class="flex-grow flex flex-wrap items-center gap-2">
          <button
            v-for="cat in categories"
            :key="cat"
            @click="selectedCategory = cat"
            :class="[
              'px-3 py-1.5 rounded-lg text-sm font-bold transition-all',
              selectedCategory === cat
                ? 'bg-white text-navy-900 shadow-sm'
                : 'text-slate-500 hover:text-slate-700 hover:bg-white/50'
            ]"
          >
            {{ cat }}
          </button>
        </div>
      </div>
      <div v-if="showCheckpointsOnly && filteredPolicies.length > 0" class="mb-12 flex items-center gap-3 text-amber-600 font-bold bg-amber-50 p-4 rounded-2xl border border-amber-100 animate-fade-in">
        <Star :size="20" fill="currentColor" />
        <span>您正在查看我的關注（共 {{ filteredPolicies.length }} 項）</span>
      </div>

      <!-- 期限已到的政見（#364）：一張待查清單，表格裡的政見與人物都是真連結 -->
      <section v-if="focus === 'due'" class="mb-10 bg-white rounded-2xl border border-slate-200 shadow-sm p-5 sm:p-6 text-left" data-testid="due-policies">
        <h2 class="text-lg font-bold text-navy-900 flex items-center gap-2">
          <CalendarClock :size="20" class="text-amber-600" />期限已到的政見
          <span class="text-sm font-medium text-slate-500">（{{ dueRows.length }}）</span>
        </h2>
        <p v-if="dueRows.length === 0 && !stillLoading" class="mt-4 text-sm text-slate-400">沒有找到符合條件的政見。</p>
        <div v-else class="mt-4 overflow-x-auto -mx-5 px-5 sm:mx-0 sm:px-0">
          <table class="w-full min-w-[36rem] text-sm text-left border-collapse">
            <thead>
              <tr class="text-xs text-slate-500">
                <th scope="col" class="py-2 pr-3 border-b border-slate-200 font-bold">政見</th>
                <th scope="col" class="py-2 pr-3 border-b border-slate-200 font-bold">提出者</th>
                <th scope="col" class="py-2 pr-3 border-b border-slate-200 font-bold">原文寫的期限</th>
                <th scope="col" class="py-2 border-b border-slate-200 font-bold">目前狀態</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="d in dueRows" :key="d.policy.id" class="align-top">
                <td class="py-2 pr-3 border-b border-slate-100"><RouterLink :to="`/policy/${d.policy.id}`" class="font-bold text-navy-900 hover:text-blue-700 hover:underline">{{ d.policy.title }}</RouterLink></td>
                <td class="py-2 pr-3 border-b border-slate-100 whitespace-nowrap">
                  <RouterLink v-if="politicianById.get(String(d.policy.politicianId))" :to="`/politician/${d.policy.politicianId}`" class="text-blue-700 hover:underline">{{ politicianById.get(String(d.policy.politicianId))!.name }}</RouterLink>
                </td>
                <td class="py-2 pr-3 border-b border-slate-100">
                  <span class="text-slate-800">{{ d.deadlineText }}</span>
                  <span class="block text-xs text-slate-500">{{ d.deadlineDate }}，已過 {{ d.daysOver }} 天</span>
                </td>
                <td class="py-2 border-b border-slate-100 whitespace-nowrap text-slate-600">{{ statusText(d.policy) }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>

      <div v-if="unrenderablePolicies.length > 0" class="mb-6 bg-amber-50 border border-amber-200 text-amber-800 rounded-xl px-4 py-3 text-sm">
        有 {{ unrenderablePolicies.length }} 筆政見暫時顯示不出來，重新整理通常就會出現。
      </div>

      <LoadError v-if="error && !isPolicyRegionLoaded(selectedLocation)" />
      <div v-else-if="stillLoading" class="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-8">
        <div v-for="n in 6" :key="n" class="bg-white rounded-3xl border border-slate-200 p-6 animate-pulse">
          <div class="h-4 w-24 bg-slate-200 rounded mb-4"></div>
          <div class="h-5 w-full bg-slate-200 rounded mb-2"></div>
          <div class="h-5 w-2/3 bg-slate-200 rounded mb-6"></div>
          <div class="h-3 w-full bg-slate-100 rounded mb-2"></div>
          <div class="h-3 w-5/6 bg-slate-100 rounded"></div>
        </div>
      </div>

      <div v-else-if="focus !== 'due'" ref="listTop" class="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-8 text-left scroll-mt-24">
        <template v-if="filteredPolicies.length > 0">
          <PolicyCard
            v-for="policy in pagedPolicies"
            :key="policy.id"
            :policy="policy"
            :politician="politicianById.get(String(policy.politicianId))!"
          />
          <nav v-if="pageCount > 1" class="col-span-full flex flex-wrap items-center justify-center gap-1.5 pt-4" aria-label="分頁" data-testid="tracking-pager">
            <button type="button" class="px-3 py-1.5 rounded-lg text-sm font-bold text-slate-600 hover:bg-white disabled:opacity-30" :disabled="currentPage === 1" @click="goToPage(currentPage - 1)">上一頁</button>
            <template v-for="(item, i) in pageItems" :key="item ?? `gap${i}`">
              <span v-if="item === null" class="px-1 text-slate-400">…</span>
              <button v-else type="button" class="min-w-[2.25rem] px-2 py-1.5 rounded-lg text-sm font-bold tabular-nums" :class="item === currentPage ? 'bg-navy-900 text-white' : 'text-slate-600 hover:bg-white'" :aria-current="item === currentPage ? 'page' : undefined" @click="goToPage(item)">{{ item }}</button>
            </template>
            <button type="button" class="px-3 py-1.5 rounded-lg text-sm font-bold text-slate-600 hover:bg-white disabled:opacity-30" :disabled="currentPage === pageCount" @click="goToPage(currentPage + 1)">下一頁</button>
          </nav>
        </template>
        <div v-else class="col-span-full text-center py-32 text-slate-400 bg-white rounded-3xl border border-dashed border-slate-300">
          <template v-if="showCheckpointsOnly">
            <Star :size="48" class="mx-auto mb-4 opacity-20" />
            <p class="font-bold">你還沒有關注任何承諾或政見。按承諾或政見旁的⭐就會加進來。</p>
            <button @click="showCheckpointsOnly = false" class="mt-4 text-blue-600 font-bold hover:underline">瀏覽全部政見</button>
          </template>
          <template v-else>
            <Search :size="48" class="mx-auto mb-4 opacity-20" />
            <p class="font-bold">沒有找到符合條件的政見。</p>
          </template>
        </div>
      </div>
    </div>
  </div>
</template>
