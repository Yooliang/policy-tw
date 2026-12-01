<script setup lang="ts">
import PartyBadge from '../../components/PartyBadge.vue'
import { ref, computed, onMounted, onBeforeUnmount, watch, nextTick } from 'vue'
import { isMobileViewport } from '../../composables/useMobileShell'
import { useSupabase } from '../../composables/useSupabase'
import type { Politician, CandidacyStatus } from '../../types'
import { pledgeCountOfPolitician } from '../../lib/policy-counts'
import { Megaphone, Check, Vote } from 'lucide-vue-next'
import { isElectedInElection } from '../../lib/candidate-status'
import { cssUrl } from '../../lib/person-image'
import { getAvatarUrl } from '../../composables/useAvatar'
import { thumbFor } from '../../composables/useAvatarThumb'
import { officeTitles, withdrawalText } from '../../lib/politician-office'
import { ballotLabel } from '../../lib/ballot-number'
import { politicianLink } from '../../lib/politician-focus'
import { FOCUS_ON } from '../../lib/politician-focus-flag'
import { isElectionVoted } from '../../lib/policy-stage'
import { cardAreaText } from '../../lib/election-area'

// 根元素的 id（頁內錨點，人物頁麵包屑連到這裡）由呼叫端當 attribute 傳進來；scroll-mt-20 讓錨點捲到時不被置頂的導覽列蓋住
const props = defineProps<{
  politicians: Politician[]
  title: string
  columns?: 2 | 3
  /**
   * 這一頁是哪一屆選舉。有給就只算那一屆的政見。
   * 2026-09-17：「這個頁面的政見應該顯示當屆的就好」，並拍板「純嚴格」——
   * 蔡易餘卡片上原本寫 18 項，實際上 2026 只有 2 項、2024 有 2 項、其餘 14 項沒標屆別。
   * 未標屆別的不算進來：那是「政見缺屆別」的資料缺口，不是當屆政見。
   */
  electionId?: number
  /**
   * 人像改畫成 CSS background-image（span role="img"），不用 <img>（#975）。
   * 人物頁的「同選區候選人」用：整頁的 <img> 會被圖片搜尋當成本頁主圖，別人的臉不能掛在本人名下。選舉頁、鄉鎮頁是多人頁，照舊 <img>。
   */
  portraitAsBackground?: boolean
  /** 點進人物頁時接在網址後面的參數（不含 ?），逐人算（現任人員頁帶他現任那一屆的 election=）；沒給或回空字串就是原本的網址 */
  linkQuery?: (politician: Politician) => string
  /** 不印底部的承諾數色帶（現任人員頁：那一排印的是「這一屆參選的承諾」，跟現任名單無關） */
  hidePledgeCount?: boolean
  /**
   * 標題列的「政見 PK」按鈕連到哪裡（2026-10-06 維護者：拿掉「大頭照／清單」切換，同一個位置放這顆）：
   * 選舉頁「政見 PK」頁籤、已選好這個區塊的職位與選區、帶入這一組全部的參選人（網址規則在 lib/policy-compare.ts）。
   * 真的 <a href>；沒給就不出現（同一場不到兩位、或不知道是哪一場）。
   */
}>()

const { elections } = useSupabase()

/**
 * 卡片（2026-09-28 維護者試作大頭照版，參考民眾黨候選人頁；2026-10-06 維護者：拿掉「大頭照／清單」切換，只留這種卡片）：
 * 大張直式人像、名字＋號次＋政黨＋選區。欄數跟著版面寬度走（09-29 維護者）：右側有「鄉鎮市區」篩選欄時主欄只剩 2/3 寬 → 四欄，
 * 沒有就全寬 → 六欄，兩種卡片一樣大。預渲染與瀏覽器是同一種卡片（以前預渲染出清單版、掛載後才換，畫面會跳）。
 */
// 2026-10-31：有縮圖就用縮圖＋srcset（卡片寬約 33vw～180px），縮圖載入失敗退回原圖；
// 原圖也壞（2026-12-01：外部圖檔 404，卡片是破圖）退回預設圖
const brokenThumbs = ref<Set<string>>(new Set())
const brokenPhotos = ref<Set<string>>(new Set())
const portraitSrc = (p: Politician) => getAvatarUrl(p.avatarUrl && !brokenPhotos.value.has(p.avatarUrl) ? p.avatarUrl : null, p.name)
const portraitThumb = (p: Politician) => (p.avatarUrl && !brokenThumbs.value.has(p.avatarUrl) && !brokenPhotos.value.has(p.avatarUrl)) ? thumbFor(p.avatarUrl) : null
function onPortraitError(p: Politician) {
  if (!p.avatarUrl) return
  if (portraitThumb(p)) brokenThumbs.value = new Set(brokenThumbs.value).add(p.avatarUrl)
  else brokenPhotos.value = new Set(brokenPhotos.value).add(p.avatarUrl)
}
// 預渲染的 <img> 可能在掛上 @error 之前就載入失敗了（事件不會重來）：掛載後把已經壞掉的重新指一次 src，讓它再報一次錯
const root = ref<HTMLElement | null>(null)
onMounted(() => {
  root.value?.querySelectorAll('img').forEach((img) => {
    if (img.complete && img.naturalWidth === 0) img.setAttribute('src', img.getAttribute('src') ?? '')
  })
})

/**
 * 分批渲染（2026-10-31 手機效能）：一個職位幾百人時整批掛 DOM 會卡好幾秒。手機先畫第一屏（INITIAL 張），
 * 捲近底部的哨兵再加一批；桌機與預渲染（SSR／hydrate 第一次）照舊全畫，HTML 與預渲染一致、連結給爬蟲走。
 */
const INITIAL = 18
const STEP = 18
const limit = ref(Number.POSITIVE_INFINITY)
const shown = computed(() => limit.value >= props.politicians.length ? props.politicians : props.politicians.slice(0, limit.value))
const sentinel = ref<HTMLElement | null>(null)
let io: IntersectionObserver | undefined
function watchSentinel() {
  io?.disconnect()
  if (!sentinel.value || typeof IntersectionObserver === 'undefined') return
  io = new IntersectionObserver((entries) => {
    if (entries.some(en => en.isIntersecting) && limit.value < props.politicians.length) limit.value += STEP
  }, { rootMargin: '800px 0px' })
  io.observe(sentinel.value)
}
onMounted(() => { if (isMobileViewport()) limit.value = INITIAL })
// 哨兵出現（還有沒畫的）或每加一批後重新觀察：新一批畫完哨兵仍在視窗內時 observer 不會再觸發，要重接
watch([sentinel, limit, () => props.politicians.length], async () => { await nextTick(); watchSentinel() }, { flush: 'post' })
watch(() => props.politicians, () => { if (limit.value !== Number.POSITIVE_INFINITY) limit.value = INITIAL })
onBeforeUnmount(() => io?.disconnect())
// columns === 2 就是右側有篩選欄（ElectionPage 的 gridColumns）
const portraitGridClass = computed(() => props.columns === 2
  ? 'grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-4'
  : 'grid grid-cols-3 sm:grid-cols-4 md:[grid-template-columns:repeat(auto-fill,minmax(8.5rem,1fr))] gap-3')

/**
 * 卡片上的現任職稱（2026-10-04 維護者：職稱跟參選狀況分開）。
 * 卡片原本那一行寫的是「這一屆參選什麼」（選舉頁的卡片本來就是參選名單），
 * 這裡另外標現任——看得出誰是爭取連任的現任者、誰是挑戰者。沒有現任職稱就不顯示。
 */
const currentTitle = (p: Politician) => officeTitles(p.offices).join('、')

const personLink = (p: Politician) => {
  const query = props.linkQuery?.(p)
  return query ? `/politician/${p.id}?${query}` : politicianLink(p.id, props.electionId, FOCUS_ON)
}

// 「N 項承諾」直接讀這個人這一屆的參選列（elections[].pledgeCount，資料庫每 5 分鐘刷新，人物一到數字就在），
// 不載整份政見清單、也沒有掛載後的第二趟請求。沒有數字（資料庫還沒帶）只顯示破折號，不顯示一個錯的 0。
const getPledgeCount = (politician: Politician) => pledgeCountOfPolitician(politician, props.electionId)

// 這一屆投完票了沒：投完票之後「已登記」那顆勾與「已登記」標籤沒有意思（人人都在選票上），只講結果
const voted = computed(() => {
  const d = elections.value.find((e) => e.id === props.electionId)?.electionDate
  return isElectionVoted(d)
})

// 參選狀態顯示（選前到選後同一欄 candidacy_status；#345 第二階段 A）
const candidateStatusLabel = (status?: CandidacyStatus, withdrawnAfterFiling?: boolean) => {
  switch (status) {
    case 'declared': return null  // 表態參選不需特別標註
    case 'filed': return null  // 已登記標在照片上（勾），不重複標文字
    case 'withdrawn': return withdrawalText(withdrawnAfterFiling)  // 正常不會進到 grid（ElectionPage 已過濾），保底顯示；說法看退選前有沒有登記過（#345 後續）
    case 'considering': return '考慮參選'
    case 'elected': return null  // 當選標在照片右上角，不重複標文字
    case 'not_elected': return '落選'
    default: return null
  }
}

const candidateStatusColor = (status?: CandidacyStatus) => {
  switch (status) {
    case 'filed': return 'bg-emerald-100 text-emerald-700 border-emerald-200'
    case 'withdrawn': return 'bg-slate-100 text-slate-500 border-slate-200'
    case 'considering': return 'bg-amber-100 text-amber-700 border-amber-200'
    case 'not_elected': return 'bg-red-100 text-red-600 border-red-200'
    default: return ''
  }
}

// 只有表明參選以後（表明、已登記、當選、落選）才顯示「細到鄉鎮／村里」的選區（中選會正式資料）
const shouldShowSubRegion = (status?: CandidacyStatus) => {
  return status === 'declared' || status === 'filed' || status === 'elected' || status === 'not_elected'
}

/**
 * 卡片上的選區（2026-09-18：「將選區也顯示出來吧」）。
 * 原本只顯示 subRegion，而縣市長的選區就是那個縣市本身——於是整頁 87 位縣市長參選人
 * 一個都看不出要選哪裡。縣市先顯示，鄉鎮／村里只在中選會正式資料時才加上去。
 */
// 縣市長的選區就是那個縣市。politicians.sub_region 存的是這個人自己的身份
// （例如鄭運鵬是桃園市第01選區的立委），印在縣市長卡片上會變成
// 「縣市長候選人 ＋ 立委選區」這種讀不通的東西——177 位裡有 64 位會這樣。
const hasSubArea = (politician: Politician): boolean =>
  politician.electionType !== '縣市長' && !!(politician.subRegion || politician.village) && shouldShowSubRegion(politician.candidacyStatus)

const formatArea = (politician: Politician): string | null =>
  cardAreaText(politician.electionType, politician.region, hasSubArea(politician) ? formatSubRegion(politician) : undefined)

// 格式化選區顯示（村里長顯示 "XX區 XX里"）
const formatSubRegion = (politician: Politician) => {
  if (politician.village && politician.subRegion) {
    return `${politician.subRegion} ${politician.village}`
  }
  if (politician.village) {
    return politician.village
  }
  return politician.subRegion
}

// 顯示備註（移除 AI搜尋匯入 前綴）
const URL_RE = /https?:\/\/\S+/g
/** 來源備註拆成「文字」與「網址」：卡片只顯示文字，網址做成小連結，避免長網址撐破版面 */
const splitNote = (note?: string): { text: string | null; url: string | null } => {
  if (!note) return { text: null, url: null }
  const url = note.match(URL_RE)?.[0] ?? null
  const text = note.replace(URL_RE, '').replace(/^AI搜尋匯入[：:]?\s*/, '').replace(/[\s，,;；]+$/, '').trim()
  return { text: text || null, url }
}

</script>

<template>
  <div ref="root" class="mb-12 scroll-mt-20">
    <h3 class="text-xl font-bold text-navy-900 mb-3 md:mb-6 flex items-center gap-2 border-l-4 border-blue-500 pl-3 text-left">
      <slot name="icon" /> <span class="min-w-0">{{ title }} ({{ politicians.length }})</span>
    </h3>
    <!-- 卡片：直式人像 -->
    <div v-if="politicians.length > 0" :class="portraitGridClass">
      <div
        v-for="politician in shown"
        :key="politician.id"
        class="group relative bg-white rounded-xl border border-slate-200 hover:border-violet-300 hover:shadow-lg transition-all cursor-pointer overflow-hidden flex flex-col h-full"
      >
        <div class="relative aspect-[3/4] bg-slate-100 overflow-hidden">
          <!-- 人物頁：背景圖＋role="img"（縮圖取預設的 330 寬，沒有縮圖用原圖）；content-visibility 讓畫面外的卡片先不畫 -->
          <span
            v-if="portraitAsBackground"
            role="img" :aria-label="politician.name"
            class="block w-full h-full bg-cover bg-top bg-no-repeat group-hover:scale-105 transition-transform"
            :style="{ backgroundImage: cssUrl(portraitThumb(politician)?.src ?? portraitSrc(politician)), contentVisibility: 'auto', containIntrinsicSize: '240px 320px' }"
          ></span>
          <img
            v-else
            :src="portraitThumb(politician)?.src ?? portraitSrc(politician)"
            :srcset="portraitThumb(politician)?.srcset"
            :sizes="portraitThumb(politician) ? '(min-width: 1024px) 180px, 34vw' : undefined"
            :alt="politician.name" loading="lazy" decoding="async" width="240" height="320" class="w-full h-full object-cover object-top group-hover:scale-105 transition-transform"
            @error="onPortraitError(politician)"
          />
          <!-- 照片上緣一排：左邊號次（或已登記的勾）、右邊「當選」。手機三欄卡片很窄，放不下兩個時「當選」自動換到下一行靠右，不疊在號次上 -->
          <div class="absolute top-2 left-2 right-0.5 sm:right-2 flex flex-wrap items-center gap-x-0.5 gap-y-1">
            <!-- 有號次（名單公告、抽籤後）就顯示「N號」；已登記＝綠色小勾 -->
            <span
              v-if="ballotLabel(politician.candNo)"
              class="inline-flex items-center justify-center min-w-[2rem] h-7 px-2 rounded-full bg-navy-900/90 text-white text-sm font-black"
              :title="ballotLabel(politician.candNo)"
            >{{ ballotLabel(politician.candNo) }}</span>
            <span
              v-else-if="politician.candidacyStatus === 'filed' && !voted"
              class="inline-flex items-center justify-center w-6 h-6 rounded-full bg-emerald-500 text-white"
              title="已登記"
            ><Check :size="14" :stroke-width="3" /></span>
            <!-- 這一屆當選：琥珀色小標籤（跟人物頁頂部的參選狀況膠囊同色同圖示）；白框＋陰影讓亮暗照片都看得清楚 -->
            <span
              v-if="isElectedInElection(politician.elections, electionId)"
              class="ml-auto inline-flex items-center sm:gap-1 h-6 sm:h-7 px-[3px] sm:px-2 rounded-full bg-amber-400 text-navy-900 text-[10px] sm:text-xs font-black whitespace-nowrap ring-1 ring-white shadow-md"
              data-testid="elected-badge"
            ><Vote class="w-2.5 h-2.5 sm:w-3.5 sm:h-3.5" aria-hidden="true" />當選</span>
          </div>
          <PartyBadge :party="politician.party" class="absolute bottom-2 right-2" />
        </div>
        <div class="p-3 text-left flex-1">
          <!-- 真的 <a>：預渲染 HTML 才有選舉頁 → 候選人頁的連結給爬蟲走（stretched link，整張卡都點得到）-->
          <h4 class="text-base font-bold text-navy-900 group-hover:text-violet-700 transition-colors">
            <router-link :to="personLink(politician)" class="after:absolute after:inset-0 after:content-['']">{{ politician.name }}</router-link>
          </h4>
          <p class="text-xs text-slate-500 mt-0.5">{{ politician.party }}</p>
          <!-- 已登記、當選以外的參選狀態（可能參選、落選…）照舊文字標；已登記、當選與有號次的已經標在照片上 -->
          <span
            v-if="!ballotLabel(politician.candNo) && candidateStatusLabel(politician.candidacyStatus, politician.withdrawnAfterFiling)"
            :class="`inline-block text-[10px] px-1.5 py-0.5 rounded border font-bold mt-1 ${candidateStatusColor(politician.candidacyStatus)}`"
          >{{ candidateStatusLabel(politician.candidacyStatus, politician.withdrawnAfterFiling) }}</span>
          <p v-if="formatArea(politician)" class="text-xs text-slate-600 mt-1 line-clamp-2">{{ formatArea(politician) }}</p>
          <p v-if="currentTitle(politician)" class="text-[11px] text-sky-700 mt-1 line-clamp-1">現任 {{ currentTitle(politician) }}</p>
          <!-- 0 用灰色：純嚴格只算當屆之後，多數參選人是 0，全部紫色徽章會變成一片噪音；
               但不能直接藏起來——「這個人還沒有當屆政見」正是要讓人看見、有人去補的事 -->

        </div>
        <!-- 承諾數：整張卡寬的底部色帶，mt-auto 貼卡片最底，同列卡片內容高度不同也對齊 -->
        <div v-if="!hidePledgeCount" :class="['mt-auto flex items-center gap-1 px-3 py-1.5 text-[11px] font-bold text-left',
                      (getPledgeCount(politician) ?? 0) > 0 ? 'bg-violet-50 text-violet-700' : 'bg-slate-100 text-slate-400']">
          <Megaphone :size="11" />
          <template v-if="getPledgeCount(politician) !== undefined"> {{ getPledgeCount(politician) }} 項{{ voted && politician.candidacyStatus === 'elected' ? '政見' : '承諾' }}</template>
          <template v-else> —</template>
        </div>
      </div>
    </div>
    <div v-else class="bg-slate-50 border border-dashed border-slate-300 rounded-xl p-8 text-center text-slate-400">
      尚無此區域的{{ title }}資料
    </div>
    <div v-if="shown.length < politicians.length" ref="sentinel" class="h-px" aria-hidden="true"></div>
  </div>
</template>
