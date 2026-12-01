<script setup lang="ts">
import { computed } from 'vue'
import type { RouteLocationRaw } from 'vue-router'
import { Clock, Grid3x3, Layers, LayoutGrid, Megaphone, Scale } from 'lucide-vue-next'
import Hero from './Hero.vue'
import HeroAction from './HeroAction.vue'
import GlobalRegionSelector from './GlobalRegionSelector.vue'
import ElectionViewPills from './ElectionViewPills.vue'
import { viewTabsFor, type ElectionViewMode } from '../lib/election-view-tabs'
import { isCentralElection } from '../lib/desk-level-groups'
import { electionYearOfDate } from '../lib/election-route'
import type { Election } from '../types'

/**
 * 選舉頁的頁首（標題、倒數、說明、檢視頁籤、縣市選擇器），選舉頁與政見矩陣頁共用，
 * 兩頁看起來是同一個地方的五個頁籤（維護者 2026-10-07）。
 * - view：目前頁籤；'matrix' 是政見矩陣頁
 * - viewLink：有給就把四個檢視頁籤做成連結（矩陣頁用，回選舉頁開那個檢視）；沒給就是按鈕，點了 emit select（選舉頁頁內切換）
 * - county／township：縣市頁、鄉鎮頁的標題；矩陣頁不給，就是全台的標題
 */
const props = defineProps<{
  election: Election
  electionSeg: string
  view: ElectionViewMode | 'matrix'
  hasMatrix: boolean
  region: string
  regionLink: (region: string) => RouteLocationRaw
  viewLink?: (view: ElectionViewMode) => RouteLocationRaw
  county?: string
  township?: string
  /** 手機版縮小標題區用的鄉鎮；沒給就只寫縣市（縣市層分頁不暗示候選人屬於某鄉鎮） */
  mobileTownship?: string
}>()
defineEmits<{ select: [view: ElectionViewMode] }>()

const TAB_ICONS = { politicians: LayoutGrid, pledges: Megaphone, issues: Layers, comparison: Scale }

// 檢視頁籤與說明照這一屆選的職位（中央選舉沒有串聯、說明不講地方職位）
const viewTabs = computed(() => viewTabsFor(props.election.types))
const description = computed(() => isCentralElection(props.election.types)
  ? '總統副總統與立法委員候選人的競選承諾。'
  : '不僅是縣市長，我們深入記錄議員、鄉鎮代表等基層候選人的競選承諾。')

// 選舉年份、Hero 背景圖片（依選舉年份）
const electionYear = computed(() => electionYearOfDate(props.election.electionDate) ?? 0)
const heroImages: Record<number, string> = {
  2022: '/images/heroes/election-2022.png',
  2024: '/images/heroes/election-2024.png',
  2026: '/images/heroes/election-2026.png',
}
const heroBackgroundImage = computed(() => heroImages[electionYear.value] || '/images/heroes/election-default.png')

const timeLeft = computed(() => {
  const difference = +new Date(props.election.electionDate) - +new Date()
  return { days: difference > 0 ? Math.floor(difference / (1000 * 60 * 60 * 24)) : 0 }
})
</script>

<template>
  <!-- 手機版（md 以下）：標題區與其他頁 hero 同高（min-h 200、同字級與內距），按鈕列在底部；桌機的大標題區照舊 -->
  <!-- before：背景往上延伸 6rem 到頁首／吸頂分頁條後方，頁首收起時露出的是同一個底色，不是空白（頁首與分頁條 z 較高、不透明，平時蓋住它） -->
  <section class="md:hidden relative flex min-h-[200px] flex-col justify-end bg-navy-900 pb-6 pt-6 text-white before:pointer-events-none before:absolute before:inset-x-0 before:bottom-full before:h-24 before:bg-navy-900 overflow-visible" :style="{ backgroundImage: `url(${heroBackgroundImage})`, backgroundSize: 'cover', backgroundPosition: 'right center', backgroundRepeat: 'no-repeat' }" data-testid="mobile-hero">
    <div class="pointer-events-none absolute inset-0 bg-navy-900/80"></div>
    <div class="relative z-10 mb-3 px-4 text-[2rem] font-black leading-tight tracking-tight">{{ electionYear || election.electionDate.slice(0, 4) }} {{ county ? `${county}${mobileTownship ?? ''}` : '全台' }}<span class="block text-amber-400">候選人與政見</span></div>
    <ElectionViewPills class="relative z-10" dark :view="view" :tabs="viewTabs" :has-matrix="hasMatrix" :election-seg="electionSeg" :view-link="viewLink" @select="$emit('select', $event)" />
  </section>
  <!-- 桌面版（md 以上）：細標題列。檢視切換、縣市選擇都在左邊延伸欄，這裡不再重複膠囊與縣市選擇器 -->
  <section class="max-md:hidden flex items-center gap-4 border-b border-slate-200 bg-white px-6 py-4" data-testid="desk-hero">
    <h1 class="min-w-0 truncate text-xl font-black text-navy-900">{{ electionYear || election.electionDate.slice(0, 4) }} {{ county ? `${county}${mobileTownship ?? ''}` : '全台' }}<span class="ml-2 text-amber-500">候選人與政見</span></h1>
    <!-- 排序工具列（桌面）：跟標題同一列、靠右、垂直置中；標題過長時標題截斷、工具列不被擠壓換行（2026-10-31） -->
    <div class="ml-auto shrink-0"><slot name="desk-actions" /></div>
  </section>
  <!-- 大標題區只留在 DOM（預渲染的 h1 與連結給爬蟲），畫面上不顯示 -->
  <Hero class="hidden" full-width :background-image="heroBackgroundImage">
    <template #title>
      <div class="relative w-full">
        <div v-if="county">
          {{ electionYear || election.electionDate.slice(0, 4) }} {{ county }}{{ township }}<br/><span class="text-amber-400">候選人與政見</span>
        </div>
        <div v-else>
          預見未來，<br/><span class="text-amber-400">從您居住的城市開始</span>
        </div>
        <div class="hidden md:block absolute right-0 top-1/2 -translate-y-1/2">
          <div class="bg-white/5 backdrop-blur-md border border-white/20 rounded-[32px] p-8 text-center transform rotate-2 hover:rotate-0 transition-all duration-500 shadow-2xl shadow-blue-500/10">
            <div class="text-sm text-slate-400 mb-2 flex items-center justify-center gap-2 font-medium">
              <Clock :size="18" class="text-amber-400" /> 距離投票日
            </div>
            <div class="text-7xl font-black text-white mb-1 font-mono tracking-tighter leading-none animate-pulse">
              <!-- 倒數天數依當下日期計算，建置時算的會過期，只在瀏覽器渲染 -->
              <ClientOnly>
                {{ timeLeft.days }}
                <template #placeholder>&nbsp;</template>
              </ClientOnly>
            </div>
            <div class="text-sm font-bold text-amber-400 uppercase tracking-[0.3em] pl-[0.3em]">
              Days Left
            </div>
          </div>
        </div>
      </div>
    </template>
    <template #description>{{ description }}</template>

    <!-- Hero Actions: View Mode Tabs -->
    <template #actions>
      <!-- 檢視切換一律走 HeroAction：尺寸與間距跟全站動作區一致；手機用兩字短標讓四顆擠進一排 -->
      <HeroAction
        v-for="v in viewTabs" :key="v.key"
        :active="view === v.key"
        :to="viewLink ? viewLink(v.key) : undefined"
        @click="$emit('select', v.key)"
      >
        <component :is="TAB_ICONS[v.key]" :size="16" />
        <span class="sm:hidden">{{ v.short }}</span>
        <span class="hidden sm:inline">{{ v.label }}</span>
      </HeroAction>
      <!-- 政見矩陣（縣市×主題的政見筆數）：只有最新一屆定期選舉有，是另一個網址，不是頁內的檢視 -->
      <HeroAction v-if="hasMatrix" :to="`/election/${electionSeg}/matrix`" :active="view === 'matrix'">
        <Grid3x3 :size="16" />
        <span class="sm:hidden">矩陣</span>
        <span class="hidden sm:inline">政見矩陣</span>
      </HeroAction>
    </template>

    <!-- 縣市是真連結（/election/2026/台北市），點起來跟以前一樣切縣市，爬蟲也走得到 -->
    <GlobalRegionSelector class="max-md:hidden" :current="region" :link-for="regionLink" />
  </Hero>
</template>
