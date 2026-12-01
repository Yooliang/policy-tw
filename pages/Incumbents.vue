<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { Users, X } from 'lucide-vue-next'
import Hero from '../components/Hero.vue'
import GlobalRegionSelector from '../components/GlobalRegionSelector.vue'
import RegionCategoryPicker from '../components/RegionCategoryPicker.vue'
import LoadError from '../components/LoadError.vue'
import PoliticianGrid from './election/PoliticianGrid.vue'
import { useGlobalState } from '../composables/useGlobalState'
import { useDeskFilterPanel } from '../composables/useDeskFilterPanel'
import { useIncumbentLevel } from '../composables/useIncumbentLevel'
import { usePageHead } from '../composables/usePageHead'
import { useRegionQuerySync, queryField } from '../composables/useRegionQuerySync'
import { useSupabase } from '../composables/useSupabase'
import { ALL_REGIONS } from '../lib/policy-region'
import { loadIncumbents } from '../lib/incumbents-load'
import {
  ALL, INCUMBENT_LEVEL_LABELS, INCUMBENTS_SUBTITLE, INCUMBENTS_TITLE,
  countIncumbents, filterIncumbents, groupByLevel, incumbentLinkQuery, incumbentRowsToShow, sortIncumbents, toPoliticianCard,
  type IncumbentRow,
} from '../lib/incumbents'

/**
 * 現任人員（2026-11-30）：跟選舉區候選人列表同一種人物卡，只列現任（任期還開著）的總統副總統、立法委員、縣市長、議員、鄉鎮市長、區長。
 * 縣市沿用全站共用的地區篩選；左欄「分類」在這頁改成「層級」。整份名單進頁才讀（2 次請求）；
 * 預渲染帶標題與最上面幾個層級（快照的 incumbentsPreview），整份讀到之後換掉。人數要整份讀到才顯示。
 */
const { globalRegion, setGlobalRegion } = useGlobalState()
const { level } = useIncumbentLevel()
const { openPanel } = useDeskFilterPanel()

useRegionQuerySync({ routeName: 'incumbents', extra: {
  level: queryField(level, ALL, { allowed: [ALL, ...INCUMBENT_LEVEL_LABELS] as const, shared: true }),
} })

const { incumbentsPreview } = useSupabase()
/** 整份名單；null＝還沒讀到 */
const rows = ref<IncumbentRow[] | null>(null)
const loading = ref(true)
const failed = ref(false)

async function load() {
  loading.value = true
  failed.value = false
  try {
    rows.value = sortIncumbents(await loadIncumbents())
  } catch (err) {
    console.warn('[現任人員] 讀取失敗：', err)
    failed.value = true
  } finally {
    loading.value = false
  }
}
onMounted(() => { void load() })

const visible = computed(() => incumbentRowsToShow(rows.value, incumbentsPreview.value))
const shown = computed(() => filterIncumbents(visible.value, { region: globalRegion.value, level: level.value }))
const groups = computed(() => groupByLevel(shown.value).map((g) => ({ ...g, people: g.rows.map(toPoliticianCard) })))

// 左欄「層級」方塊格上的人數：看目前縣市；縣市方塊格上的人數：看目前層級
const counter = {
  region: (r: string, c: string) => (loading.value || failed.value ? null : countIncumbents(visible.value, { region: r, level: c })),
  category: (r: string, c: string) => (loading.value || failed.value ? null : countIncumbents(visible.value, { region: r, level: c })),
  unit: '現任',
  suffix: '人',
}

usePageHead({
  title: INCUMBENTS_TITLE,
  description: '現任名單：總統副總統、立法委員、縣市長、縣市議員、鄉鎮市長、區長，依縣市與層級篩選，點進人物看他的政見與進度。',
})
</script>

<template>
  <div class="bg-slate-50 min-h-screen">
    <Hero background-image="/images/heroes/policy-tracking.png">
      <template #title>{{ INCUMBENTS_TITLE }}</template>
      <template #description>{{ INCUMBENTS_SUBTITLE }}</template>
      <template #icon><Users :size="400" class="text-blue-500" /></template>

      <GlobalRegionSelector />
    </Hero>

    <div class="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-12">
      <!-- 手機版（md 以下）的層級：一排按鈕；桌面版改由左欄「層級」開方塊格 -->
      <div class="md:hidden mb-6 flex flex-wrap gap-2" role="group" aria-label="層級" data-testid="incumbents-levels">
        <button
          v-for="l in [ALL, ...INCUMBENT_LEVEL_LABELS]"
          :key="l"
          type="button"
          :aria-pressed="level === l"
          :class="['px-4 py-2 rounded-full text-sm font-bold border transition-all', level === l ? 'bg-navy-900 text-white border-navy-900' : 'bg-white text-slate-600 border-slate-200 hover:border-slate-400']"
          @click="level = l"
        >{{ l === ALL ? '全部' : l }}</button>
      </div>

      <!-- 桌面版：目前的縣市／層級 chip＋人數，點 chip 展開方塊格、✕ 清掉 -->
      <div v-if="globalRegion !== ALL_REGIONS || level !== ALL" class="hidden md:flex items-center gap-3 mb-6" data-testid="incumbents-scope">
        <span v-if="globalRegion !== ALL_REGIONS" class="inline-flex items-center gap-1.5 rounded-full bg-navy-900 text-white pl-4 pr-2 py-2 text-sm font-bold">
          <button type="button" class="font-bold" @click="openPanel('region')">{{ globalRegion }}</button>
          <button type="button" class="rounded-full p-1 hover:bg-white/20" aria-label="清除地區" @click="setGlobalRegion(ALL_REGIONS)"><X :size="14" /></button>
        </span>
        <span v-if="level !== ALL" class="inline-flex items-center gap-1.5 rounded-full bg-navy-900 text-white pl-4 pr-2 py-2 text-sm font-bold">
          <button type="button" class="font-bold" @click="openPanel('category')">{{ level }}</button>
          <button type="button" class="rounded-full p-1 hover:bg-white/20" aria-label="清除層級" @click="level = ALL"><X :size="14" /></button>
        </span>
        <span v-if="!loading && !failed" class="text-sm font-bold text-slate-400 tabular-nums">{{ shown.length.toLocaleString('en-US') }} 人</span>
      </div>
      <RegionCategoryPicker v-model:category="level" category-enabled :category-options="INCUMBENT_LEVEL_LABELS" category-label="層級" :counter="counter" />

      <LoadError v-if="failed" inline message="現任名單暫時載入不了" @retry="load" />
      <template v-else>
        <PoliticianGrid v-for="g in groups" :key="g.label" :politicians="g.people" :title="g.label" :link-query="incumbentLinkQuery" hide-pledge-count />
        <div v-if="loading" class="grid grid-cols-3 sm:grid-cols-4 md:grid-cols-6 gap-3" aria-hidden="true">
          <div v-for="n in 12" :key="n" class="bg-white rounded-xl border border-slate-200 aspect-[3/4] animate-pulse"></div>
        </div>
        <div v-else-if="groups.length === 0" class="text-center py-32 text-slate-400 bg-white rounded-3xl border border-dashed border-slate-300" data-testid="incumbents-empty">
          <p class="font-bold">這個範圍裡沒有符合的現任人員。</p>
        </div>
      </template>
    </div>
  </div>
</template>
