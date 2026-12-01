<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import { RouterLink, useRoute } from 'vue-router'
import { ChevronRight, X } from 'lucide-vue-next'
import { useSupabase } from '../composables/useSupabase'
import { useDeskNav, type DeskGroup, type DeskItem } from '../composables/useDeskNav'
import { useDeskSection } from '../composables/useDeskSection'
import { useGlobalState } from '../composables/useGlobalState'
import { useDeskFilterPanel } from '../composables/useDeskFilterPanel'
import { footerElections, taipeiDay } from '../lib/election-list'
import { overviewItemOn } from '../lib/desk-sections'
import { viewTabsFor } from '../lib/election-view-tabs'
import { latestLocalElection } from '../lib/md/scope'
import { electionPath } from '../lib/election-regions'
import { electionSegment, electionYearOfDate } from '../lib/election-route'
import { INCUMBENTS_ON, incumbentsNavItem } from '../lib/incumbents'
import { useIncumbentLevel } from '../composables/useIncumbentLevel'

/**
 * 桌面版延伸欄（約 260px）：頂部是該區標題，下面是子項目。
 * - 選舉區在選舉頁：內容類型（候選人｜承諾｜PK ‖ 串聯｜矩陣）、層級、地區（縣市→鄉鎮→村里／選區）三組直式清單，
 *   由選舉頁登記進 useDeskNav 的模型驅動（點了就是呼叫選舉頁自己的函式，跟手機版共用同一組狀態與網址）。
 * - 其他區：該區既有子頁（照原本頂部導覽與頁尾的歸類）。沒有子項的區塊（首頁、搜尋）整欄收起，由 App.vue 判斷。
 * 預渲染與第一次 hydrate 時選舉區一律畫「一般子項」（真連結），掛載後才換成選舉頁的篩選模型，兩邊 HTML 才一致。
 */
defineProps<{ drawer?: boolean }>()
const emit = defineEmits<{ (e: 'close'): void }>()

const route = useRoute()
const { elections, getActiveElection, getElectionBySegment } = useSupabase()
const { electionNav, personNav, closeDeskDrawer } = useDeskNav()
const { globalRegion, globalCategory } = useGlobalState()
const { panel: filterPanel, togglePanel } = useDeskFilterPanel()
const mounted = ref(false)
onMounted(() => { mounted.value = true })

const { section, pledgeElection, pledgeLevelGroups } = useDeskSection()
const model = computed(() => (mounted.value && electionNav.value ? electionNav.value.value : null))
/** 人物頁：該屆的層級與縣市（取代通用的「選舉」「一覽」兩組；內容類型維持） */
const person = computed(() => (mounted.value && route.name === 'politician' && personNav.value ? personNav.value.value : null))

const link = (key: string, label: string, to: string): DeskItem => ({ key, label, to, active: false })
// 「現任人員」排在「我的關注」之後、「數據分佈」之前；建置變數 VITE_INCUMBENTS_PAGE 沒開就不出現
const incumbentsItem = incumbentsNavItem(INCUMBENTS_ON)
const POLICY: DeskGroup[] = [
  { key: 'policy', title: '政見', blocks: [[link('list', '全部政見', '/tracking'), link('relay', '政策脈絡', '/analysis'), link('mine', '我的關注', '/tracking?view=mine'), ...(incumbentsItem ? [link(incumbentsItem.key, incumbentsItem.label, incumbentsItem.to)] : []), link('regional', '數據分佈', '/regional-data')]] },
]
// 參與區三組（2026-10-31 小良哥）：看板／工作各頁的切換只在這裡與手機頁籤條（頁面內原本的切換列已拿掉）。
const JOIN: DeskGroup[] = [
  { key: 'join', title: '參與', blocks: [[link('stats', '貢獻統計', '/stats'), link('skill', '參與協議', '/skill'), link('community', '公民提問', '/community')]] },
  { key: 'board', title: '看板', blocks: [[link('contributions', 'AI 協作動態牆', '/contributions'), link('map', '參選地圖', '/stats/map'), link('party-flow', '政黨分流圖', '/parties/flow'), link('ai', 'AI 表現統計', '/ai')]] },
  { key: 'work', title: '工作', blocks: [[link('tasks', '任務清單', '/tasks'), link('queue', '派工隊列', '/queue'), link('dispatch', '任務排派日程', '/dispatch'), link('trace', '重播', '/trace')]] },
]
// 首頁區（首頁與「關於」合併，2026-10-31 小良哥）：首頁＋關於區各頁，分三組；名稱用頁面現有名稱（使用條款的頁面標題就是「使用條款」）
const ABOUT: DeskGroup[] = [
  { key: 'site', title: '正見', blocks: [[link('home', '首頁', '/'), link('vision', '關於正見', '/vision')]] },
  { key: 'support', title: '支持', blocks: [[link('donation', '支持正見', '/donation'), link('contact', '聯絡我們', '/contact')]] },
  { key: 'terms', title: '條款', blocks: [[link('terms', '使用條款', '/terms'), link('privacy', '隱私權政策', '/privacy')]] },
]

// 人物頁跟著目前的年度分頁（掛載前 person 是 null，兩邊 HTML 一致）
const personElection = computed(() => elections.value.find(e => e.id === person.value?.electionId))
// 選舉頁、矩陣頁：網址上那一場，不跳到別屆（網址在預渲染與瀏覽器端一樣，兩邊 HTML 一致）
const routeElection = computed(() => (String(route.name).startsWith('election') && route.params.electionId ? getElectionBySegment(route.params.electionId) : undefined))
const activeElection = computed(() => pledgeElection.value ?? personElection.value ?? routeElection.value ?? getActiveElection())
const electionList = computed(() => footerElections(elections.value, taipeiDay(Date.now())))
/** 選舉區的一般子項（不在選舉頁、或還沒掛載時）：內容類型連結＋選舉清單＋一覽 */
const genericElection = computed<DeskGroup[]>(() => {
  const e = activeElection.value
  const base = e ? electionPath(electionSegment(e)) : '/elections'
  const groups: DeskGroup[] = []
  if (e) {
    const items = viewTabsFor(e.types).map((t) => link(t.key, t.short, t.key === 'politicians' ? base : `${base}?view=${t.key}`))
    // 政見矩陣只有最新一屆定期地方選舉有（跟選舉頁同一個判斷）
    const matrix = latestLocalElection(elections.value)?.id === e.id ? [link('matrix', '矩陣', `${base}/matrix`)] : []
    groups.push({ key: 'views', title: '內容類型', blocks: [items.slice(0, 3), [...items.slice(3), ...matrix]].filter((b) => b.length > 0) })
  }
  groups.push({ key: 'elections', title: '選舉', blocks: [electionList.value.map(x => link(`e${x.id}`, x.shortName, electionPath(electionSegment(x))))] })
  return groups
})
// 搜尋區：目前沒有「近期搜尋」紀錄功能，先放連到搜尋頁的項目（2026-11-01）
const searchGroup: DeskGroup = { key: 'search', title: '搜尋', blocks: [[link('recent', '近期搜尋', '/search')]] }
// 搜尋入口的「一覽」也放一個「現任人員」連結（開關開了才有）
const moreElection: DeskGroup = { key: 'more', title: '一覽', blocks: [[link('elections', '選舉一覽', '/elections'), link('politicians', '人物一覽', '/politicians'), link('parties', '政黨一覽', '/parties'), ...(incumbentsItem ? [link('incumbents-more', incumbentsItem.label, incumbentsItem.to)] : [])]] }
/** 人物一覽、政黨一覽只在建置時產生內容：用一般連結整頁載入預渲染那一份（lib/full-load.ts） */
const FULL_LOAD = new Set(['/politicians', '/parties'])
// 政見區的「篩選」：地區（三頁共用全站縣市）與分類（三頁都有，同一份全站狀態）是兩列入口，點了切換主區的方塊格（RegionCategoryPicker），
// 右側印目前的選擇；兩頁的分類都不再攤在左欄（2026-11-19，改到主區方塊格）。
const FILTER_ROUTES = new Set(['tracking', 'analysis', 'regional-data', 'incumbents'])
const filterGroup = computed<DeskGroup[]>(() => (FILTER_ROUTES.has(String(route.name)) ? [{ key: 'filter', title: '篩選', blocks: [] }] : []))
const hasCategoryFilter = computed(() => true)
const regionLabel = computed(() => (globalRegion.value === 'All' ? '全台' : globalRegion.value))
// 分類是全站共用狀態（跨頁保留），預渲染與第一次 hydrate 都是「全部」，掛載後才由網址帶入
// 現任人員頁的「分類」改成「層級」：人物沒有政見分類，改篩縣市長／議員／鄉鎮市長／區長（狀態在 useIncumbentLevel）
const { level: incumbentLevel } = useIncumbentLevel()
const onIncumbents = computed(() => route.name === 'incumbents')
const categoryRowName = computed(() => (onIncumbents.value ? '層級' : '分類'))
const categoryLabel = computed(() => {
  const v = onIncumbents.value ? incumbentLevel.value : globalCategory.value
  return v === 'All' ? '全部' : v
})
function onFilterRow(which: 'region' | 'category') {
  togglePanel(which)
  closeDeskDrawer() // 窄桌面（< lg）延伸欄是抽屜：點了就收起抽屜，主區的方塊格才看得到
}

/** 選舉一覽／人物一覽／政黨一覽這幾頁（以及搜尋頁）的延伸欄只放同一組「一覽」（moreElection），不放選舉頁的內容類型與選舉清單 */
const OVERVIEW_ROUTES = new Set(['elections', 'politicians', 'politicians-group', 'parties', 'party'])
const overviewOnly = computed(() => OVERVIEW_ROUTES.has(String(route.name)))

const title = computed(() => {
  if (overviewOnly.value && section.value === 'election') return '選舉'
  if (section.value === 'election') {
    if (person.value) return person.value.title
    if (model.value) return model.value.title
    const e = activeElection.value
    const y = e ? electionYearOfDate(e.electionDate) : null
    return y ? `${y} 選舉` : '選舉'
  }
  return ({ policy: '政見', join: '參與', about: '正見', home: '正見', search: '搜尋' } as Record<string, string>)[section.value ?? ''] ?? '正見'
})
const groups = computed<DeskGroup[]>(() => {
  switch (section.value) {
    case 'policy': return [...POLICY, ...filterGroup.value]
    case 'join': return JOIN
    case 'home':
    case 'about': return ABOUT
    case 'search': return [searchGroup, moreElection]
    case 'election': if (overviewOnly.value) return [moreElection]; if (person.value) return [...genericElection.value.filter(g => g.key === 'views'), ...person.value.groups]
      if (mounted.value && pledgeElection.value) return [...genericElection.value.filter(g => g.key === 'views'), ...pledgeLevelGroups.value] // 承諾頁：內容類型＋推導出的層級／縣市（掛載前是一般子項，兩邊 HTML 才一致）
      return model.value ? model.value.groups : [...genericElection.value, moreElection] // 選舉頁的延伸欄只留內容類型／層級／縣市三組
    default: return []
  }
})

function isOn(item: DeskItem): boolean {
  if (!item.to) return item.active
  if (item.active) return true // 人物頁的層級／縣市連結：選中與否由人物頁決定（目前網址是人物頁，比不出來）
  const [path, qs] = item.to.split('?')
  // 一覽組：人物／政黨的子頁（/politicians/xxx、/parties/xxx）也高亮對應那項
  if (['/politicians', '/parties'].includes(path)) { if (!overviewItemOn(path, route.path)) return false } else if (route.path !== path) return false
  const want = new URLSearchParams(qs ?? '')
  if (path === '/tracking') return want.has('view') ? route.query.view === want.get('view') : !route.query.view // 分類是全站篩選（左欄「分類」入口），不影響「全部政見」是否為目前頁
  if (path === '/analysis') return true // 分類在主區方塊格，選了分類「政策脈絡」仍是目前頁
  if (want.has('view')) return route.query.view === want.get('view')
  if (path.startsWith('/election/') && !path.endsWith('/matrix')) return !route.query.view
  return true
}
function onPick(item: DeskItem, e: Event) {
  if (item.select) { e.preventDefault(); item.select() }
}

// 清單一律整份列出（不再有各組自己的高度上限與捲動框）；整欄比螢幕高時整欄自己捲，選中的項目捲到可見處（欄是 fixed，不會動到頁面）
const rootEl = ref<HTMLElement | null>(null)
watch([groups, () => route.fullPath], () => {
  void nextTick(() => { rootEl.value?.querySelector<HTMLElement>('[data-active="true"]')?.scrollIntoView({ block: 'nearest' }) })
}, { flush: 'post' })

const filterRowClass = (open: boolean) => ['flex w-full items-center justify-between gap-2 rounded-lg px-3 py-1.5 text-left text-sm font-bold transition-colors', open ? 'bg-blue-50 text-blue-700' : 'text-slate-600 hover:bg-slate-100 hover:text-navy-900']
const itemClass = (on: boolean, dim = false) => [dim ? 'opacity-50' : '', 'block w-full rounded-lg px-3 py-1.5 text-left text-sm font-bold transition-colors', on ? 'bg-blue-50 text-blue-700' : 'text-slate-600 hover:bg-slate-100 hover:text-navy-900']
</script>

<template>
  <aside ref="rootEl" class="flex h-full w-[176px] flex-col border-r border-slate-200 bg-white" :aria-label="`${title}選單`" data-testid="desk-ext">
    <div class="flex h-14 shrink-0 items-center justify-between border-b border-slate-100 px-4">
      <h2 class="truncate text-lg font-black text-navy-900" data-testid="desk-ext-title">{{ title }}</h2>
      <button v-if="drawer" type="button" class="flex h-8 w-8 items-center justify-center rounded-full text-slate-500 hover:bg-slate-100" aria-label="關閉選單" @click="emit('close')"><X :size="18" /></button>
    </div>
    <div class="min-h-0 flex-1 space-y-5 overflow-y-auto overscroll-contain px-3 py-4">
      <section v-for="g in groups" :key="g.key" :data-testid="`desk-group-${g.key}`">
        <h3 class="mb-1.5 px-3 text-xs font-bold text-slate-400">{{ g.title }}</h3>
        <div v-if="g.key === 'filter'" class="space-y-0.5">
          <button type="button" :class="filterRowClass(filterPanel === 'region')" :aria-expanded="filterPanel === 'region'" data-filter-trigger data-testid="desk-filter-region" @click="onFilterRow('region')">
            <span>地區</span>
            <span :class="['flex items-center gap-1 text-xs font-bold', globalRegion !== 'All' ? 'text-blue-600' : 'text-slate-400']">{{ regionLabel }}<ChevronRight :size="14" :class="filterPanel === 'region' ? 'rotate-90' : ''" /></span>
          </button>
          <button v-if="hasCategoryFilter" type="button" :class="filterRowClass(filterPanel === 'category')" :aria-expanded="filterPanel === 'category'" data-filter-trigger data-testid="desk-filter-category" @click="onFilterRow('category')">
            <span>{{ categoryRowName }}</span>
            <span :class="['flex min-w-0 items-center gap-1 text-xs font-bold', categoryLabel !== '全部' ? 'text-blue-600' : 'text-slate-400']"><span class="truncate">{{ categoryLabel }}</span><ChevronRight :size="14" class="shrink-0" :class="filterPanel === 'category' ? 'rotate-90' : ''" /></span>
          </button>
        </div>
        <div v-else>
          <template v-for="(block, bi) in g.blocks" :key="bi">
            <hr v-if="bi > 0" class="my-1.5 border-slate-200" data-testid="desk-group-divider" />
            <ul class="space-y-0.5">
              <li v-for="item in block" :key="item.key">
                <a v-if="item.to && FULL_LOAD.has(item.to)" :href="item.to" :class="itemClass(isOn(item))" :data-active="isOn(item) ? 'true' : 'false'" :aria-current="isOn(item) ? 'page' : undefined">{{ item.label }}</a>
                <RouterLink v-else-if="item.to" :to="item.to" :class="itemClass(isOn(item))" :data-active="isOn(item) ? 'true' : 'false'" :aria-current="isOn(item) ? 'page' : undefined">{{ item.label }}</RouterLink>
                <button v-else type="button" :class="itemClass(item.active, item.dim)" :data-dim="item.dim ? 'true' : undefined" :data-active="item.active ? 'true' : 'false'" :aria-pressed="item.active" @click="onPick(item, $event)">{{ item.label }}</button>
              </li>
            </ul>
          </template>
        </div>
      </section>
    </div>
  </aside>
</template>
