<script setup lang="ts">
import { shortUrlsIn } from '../lib/url'
import { computed } from 'vue'
import { Policy, Politician, PolicyStatus } from '../types'
import StatusBadge from './StatusBadge.vue'
import Avatar from './Avatar.vue'
import { Calendar, Tag, ChevronRight, ThumbsUp, Star, ThumbsDown, Flame } from 'lucide-vue-next'
import { policyElectionYear, policyYear } from '../lib/policy-date'
import { electionOutcome } from '../lib/candidate-status'
import { isElectionVoted, isPostElectionStage, stageOfPolicy, stageWord } from '../lib/policy-stage'
import { isPledge } from '../lib/pledge-origin'
import { RIBBON_BACKGROUNDS, RIBBON_MUTED, ribbonStyle } from '../lib/ribbon-colors'
import { useCheckpoints } from '../composables/useCheckpoints'
import { useSupabase } from '../composables/useSupabase'

const props = withDefaults(defineProps<{
  policy: Policy
  politician: Politician
  /**
   * 卡片上要不要印政治人物。
   * 2026-09-16 看人物頁：「裡面的卡片再一直重覆…就沒意義了吧」——
   * 已經在那個人的頁面上，每張卡再報一次名字是雜訊。清單混著多人時才需要。
   *
   * 印的方式分兩種（使用者 2026-09-19 對齊的三種狀態，第 1 種＝人物頁＝這個旗標 false）：
   *   第 3 種「參選前的承諾」（競選承諾、那場還沒投票）：人為主——頂排先頭像＋姓名＋政黨，再標題。選前大家是看人下菜。
   *   第 2 種「當選後的進度」（其餘：執行中的政見、以及已投完票的舊承諾）：標題為主軸——頂排整個拿掉（狀態標籤也不要），
   *     人退成標籤列裡的一顆小頭像＋姓名，跟年份、分類同一列；不印政黨（當選了也不再是候選人）。
   */
  showPolitician?: boolean
  /**
   * 要不要顯示狀態標籤。人物頁的「競選承諾」區塊是用 status 篩出來的，
   * 每張卡的標籤都是同一個「競選承諾」——2026-09-17：「我看起來都一樣…這個標籤就不要顯示了」。
   * 施政紀錄那一區有執行中／已完成／規劃中，標籤在那裡才有資訊。
   */
  showStatus?: boolean
  /** 右上角斜角緞帶，字＝這一條的階段（承諾／政見／施政）。目前只有人物頁的年度分頁開 */
  ribbon?: boolean
  /** 緞帶用第幾款配色（lib/ribbon-colors.ts，0 起算）；灰卡一律灰緞帶 */
  ribbonVariant?: number
  /** 整張卡灰階淡化（那一屆已確定沒當選）；照樣可點 */
  muted?: boolean
}>(), { showPolitician: true, showStatus: true, ribbon: false, ribbonVariant: 0, muted: false })

// 階段（lib/policy-stage.ts）：承諾版型＝還在承諾（選前、落選／退選、結果待補）；當選者那一屆與任內施政走政見卡（#672 R8）。
// 版型與字眼都讀這一個值，不再比 status
const { elections, getElectionById } = useSupabase()
const stage = computed(() => stageOfPolicy(props.policy, props.politician, (id) => getElectionById(id)?.electionDate))
const isCampaign = computed(() => !isPostElectionStage(stage.value))
const word = computed(() => stageWord(stage.value))
// 當選者那一屆、狀態還停在 Campaign Pledge＝沒有任何進度紀錄：印「尚無進度紀錄」，不印 0%
const noProgressRecord = computed(() => props.policy.status === PolicyStatus.CAMPAIGN)

// 用小卡（無期待度、無⭐）的兩種承諾（2026-09-18）：
//   1. 那場選舉已經投完票——支持或反對一個 2024 年的承諾改變不了任何事
//   2. 沒標屆別——不知道是哪一場，就不能當成進行中的來收集民意
// 「當選了沒」不拿來當依據：已投票屆別的結果（candidacy_status 的當選、落選）目前九成是空的。
const isPastCampaign = computed(() => {
  if (!isCampaign.value) return false
  if (props.policy.electionId == null) return true
  const date = elections.value.find((e) => e.id === props.policy.electionId)?.electionDate
  return isElectionVoted(date)
})

// 我的關注改走 useCheckpoints（2026-09-17）：原本這裡直接讀寫 localStorage，
// 四個地方各寫一份，而且登入與否毫無差別——換台機器就全沒了。
const { isCheckpointed: has, toggle, followCount, countsTowardFollows } = useCheckpoints()
const isCheckpointed = computed(() => has(props.policy.id))
// 🔥 關注數＝按了⭐的登入帳號數；自己剛按的立刻反映，不必等重新整理
const shownFollows = computed(() => followCount(props.policy.id, props.policy.stancePriority ?? 0))
// 那場選舉的結果：落選就標出來，順便解釋為什麼這張卡沒有進度可看。
// 查不到（過去選舉九成還是空的）就不標，不猜。
const campaignResult = computed(() => {
  if (!isPledge(props.policy) || props.policy.electionId == null) return null
  return electionOutcome(props.politician.elections?.find((e) => e.electionId === props.policy.electionId)?.candidacyStatus)
})

// 第 3 種狀態（人為主）：競選承諾而且那場還沒投票。其餘走「標題為主軸」
const personFirst = computed(() => isCampaign.value && !isPastCampaign.value)

const starTitle = computed(() => {
  if (isCheckpointed.value) return '取消關注'
  return countsTowardFollows.value ? '加入我的關注' : '加入我的關注（登入後才會計入關注數）'
})

// 支持 vs 反對：左右互搶的比例長條。兩邊都 0 就不給寬度，長條整條灰——
// 不能畫成一半一半，那會讓人以為有人表態而且剛好平手。
const stanceTotal = computed(() => (props.policy.stanceSupport ?? 0) + (props.policy.stanceOppose ?? 0))
const supportPct = computed(() => (stanceTotal.value > 0 ? ((props.policy.stanceSupport ?? 0) / stanceTotal.value) * 100 : 0))
const opposePct = computed(() => (stanceTotal.value > 0 ? 100 - supportPct.value : 0))
const stanceLabel = computed(() => (stanceTotal.value > 0
  ? `支持 ${props.policy.stanceSupport ?? 0}、反對 ${props.policy.stanceOppose ?? 0}（支持 ${Math.round(supportPct.value)}%）`
  : '還沒有人表態'))

const hasTopRow = computed(() => (props.showPolitician && personFirst.value) || (!props.showPolitician && props.showStatus))
const frameClass = computed(() => {
  if (props.muted) return 'bg-slate-100 border-slate-300 grayscale'
  return `bg-white ${isCampaign.value ? 'border-violet-100 hover:border-violet-300' : 'border-slate-200 hover:border-blue-300'}`
})
const ribbonBackground = computed(() => ribbonStyle(props.muted ? RIBBON_MUTED : RIBBON_BACKGROUNDS[props.ribbonVariant]))

const toggleCheckpoint = (e: Event) => {
  e.stopPropagation()
  toggle(props.policy.id)
}
</script>

<template>
  <div
    :class="`rounded-2xl border shadow-sm hover:shadow-xl transition-all duration-300 cursor-pointer overflow-hidden group relative flex flex-col h-full ${frameClass}`"
  >
    <span v-if="ribbon" class="stage-ribbon pointer-events-none absolute top-3.5 -right-9 w-32 h-[22px] leading-[22px] rotate-45 text-center text-xs font-black text-white" :style="ribbonBackground" data-testid="stage-ribbon">{{ word }}</span>
    <!-- 整張卡可點靠標題那個 <router-link> 的 ::after 蓋滿整張卡（stretched link，2026-09-30）：
         原本是外層 div @click="router.push"，預渲染出來的 HTML 沒有 <a href>，
         Search Console 整站內部連結只剩 28 個。星星按鈕墊 relative z-10 浮在上面，照樣按得到。 -->
    <!-- Checkpoint Star -->
    <!-- 小卡下面沒有期待度長條，容器的底部內距與下面那行的 mb 會疊成一片空白 -->
    <div :class="['px-6 pt-6 flex-1 flex flex-col', isPastCampaign ? 'pb-2' : 'pb-6']">
      <!-- 頂排：人為主（第 3 種）才有頭像＋姓名＋政黨；人物頁（第 1 種）只有狀態標籤；標題為主軸（第 2 種）整排不印 -->
      <div v-if="hasTopRow" :class="['flex items-start mb-4', props.showPolitician ? 'justify-between' : 'justify-start']">
        <div v-if="props.showPolitician" class="flex items-center gap-3">
          <Avatar :src="politician.avatarUrl" :name="politician.name" size="sm" class="border-2 border-slate-50 shadow-sm" />
          <div class="text-left">
            <span class="font-bold text-navy-900 block text-sm">{{ politician.name }}</span>
            <span class="text-[10px] font-black text-slate-400 uppercase tracking-widest">{{ politician.party }}</span>
          </div>
        </div>
        <StatusBadge v-if="props.showStatus" :status="policy.status" :stage="stage" />
      </div>

      <!-- 收藏星星跟標題同一行：原本浮在右上角、還要 hover 才出現，跟狀態標籤也會疊到 -->
      <!-- 沒有頂排時標題那一行讓出右上角，星星與標題不被緞帶蓋到 -->
      <div :class="['flex items-start gap-2 mb-3', ribbon && !hasTopRow ? 'pr-9' : '']">
        <h3 :class="`flex-1 min-w-0 break-words text-lg font-black leading-tight transition-colors ${isCampaign ? 'text-violet-900 group-hover:text-violet-700' : 'text-navy-900 group-hover:text-blue-600'}`">
          <router-link :to="`/policy/${policy.id}`" class="after:absolute after:inset-0 after:content-['']">{{ policy.title }}</router-link>
        </h3>
        <button
          v-if="!isPastCampaign"
          @click.stop="toggleCheckpoint"
          :class="`relative z-10 shrink-0 -mt-1 p-1.5 rounded-full transition-colors ${isCheckpointed ? 'text-amber-500 hover:text-amber-600' : 'text-slate-300 hover:text-amber-400'}`"
          :title="starTitle"
          :aria-pressed="isCheckpointed"
        >
          <Star :size="18" :fill="isCheckpointed ? 'currentColor' : 'none'" />
        </button>
      </div>

      <p :class="['text-sm line-clamp-2 mb-6 h-10 leading-relaxed font-medium', muted ? 'text-slate-600' : 'text-slate-500']">
        {{ shortUrlsIn(policy.description) }}
      </p>

      <div :class="['flex flex-wrap items-center gap-x-4 gap-y-1 text-[10px] font-black uppercase tracking-widest', muted ? 'text-slate-600' : 'text-slate-400', isPastCampaign ? 'mb-0' : 'mb-6']">
        <div class="flex items-center gap-1.5">
          <Calendar :size="12" class="text-slate-300" />
          <!-- 承諾的年份跟屆別走（分組、當選與否都看 election_id；2026-09-20 蔡培慧那筆提出日期 2026 卻標 2024，卡片自己打架），沒屆別才退回提出日期 -->
          <span>{{ isCampaign || noProgressRecord ? `${policyElectionYear(policy, elections) ?? policyYear(policy, elections) ?? '—'} ${word}` : `狀態截至 ${policy.lastUpdated.slice(0, 7)}` }}</span>
        </div>
        <div v-if="campaignResult" class="flex items-center gap-1.5">
          <span :class="['px-1.5 py-0.5 rounded-full', campaignResult === 'elected' ? 'bg-emerald-50 text-emerald-700' : 'bg-slate-100 text-slate-500']"
            :title="campaignResult === 'elected' ? '這場選舉當選' : '這場選舉未當選，所以不會有執行進度'">
            {{ campaignResult === 'elected' ? '當選' : '未當選' }}
          </span>
        </div>
        <div class="flex items-center gap-1.5">
          <Tag :size="12" class="text-slate-300" />
          <span>{{ policy.category }}</span>
        </div>
        <!-- 第 2 種狀態：提出的人退成小頭像＋姓名的標籤，跟年份、分類同一列；不印政黨 -->
        <div v-if="props.showPolitician && !personFirst" class="flex items-center gap-1.5 normal-case tracking-normal min-w-0" :title="politician.name">
          <Avatar :src="politician.avatarUrl" :name="politician.name" size="xs" class="shrink-0 border border-slate-100" />
          <span class="text-slate-500 font-bold truncate">{{ politician.name }}</span>
        </div>
      </div>

      <!-- Progress Logic -->
      <!-- 讀者表態：支持從左、反對從右，互搶一條長條（2026-09-18）。
           兩邊數字都留在兩端：只秀比例會看不出是 1:1 還是 100:100。
           關注（🔥）不是支持或反對，不進長條：它是按了標題旁⭐的登入帳號數。 -->
      <!-- 支持從左、反對從右，互搶一條長條；標籤與關注數在底部那一排（2026-09-18） -->
      <div v-if="isCampaign && !isPastCampaign" class="mt-auto flex items-center gap-2 text-sm font-black tabular-nums" data-testid="stance-bar">
        <span class="flex items-center gap-1 text-violet-700 shrink-0" title="支持"><ThumbsUp :size="13" class="fill-current" />{{ policy.stanceSupport }}</span>
        <div class="flex-1 h-2 rounded-full overflow-hidden flex bg-slate-200" role="img" :aria-label="stanceLabel" :title="stanceLabel">
          <div class="h-full bg-violet-600 transition-all duration-700" :style="{ width: `${supportPct}%` }"></div>
          <div class="h-full bg-rose-500 transition-all duration-700" :style="{ width: `${opposePct}%` }"></div>
        </div>
        <span class="flex items-center gap-1 text-rose-600 shrink-0" title="反對">{{ policy.stanceOppose }}<ThumbsDown :size="13" class="fill-current" /></span>
      </div>
      <!-- 已投票那場沒當選的承諾：什麼都不放。進度條對它沒意義（沒當選就不會有執行進度）。
           當選者那一屆走政見卡（#672 R8）：還沒有任何進度紀錄就印「尚無進度紀錄」，不印 0% -->
      <div v-else-if="!isCampaign && noProgressRecord" class="mt-auto text-[10px] font-black text-slate-400 uppercase tracking-widest" data-testid="no-progress-record">
        尚無進度紀錄
      </div>
      <div v-else-if="!isCampaign" class="mt-auto space-y-2">
        <div class="flex justify-between text-[10px] font-black text-slate-400 uppercase tracking-widest">
          <span class="flex items-center gap-2">當前執行進度<span v-if="policy.noPublicProgress" data-testid="no-public-progress" class="px-1.5 py-0.5 rounded-full bg-slate-100 text-slate-500 normal-case tracking-normal">查無公開進度</span></span>
          <span>{{ policy.progress }}%</span>
        </div>
        <div class="w-full bg-slate-100 rounded-full h-2 overflow-hidden">
          <div
            :class="`h-full rounded-full transition-all duration-1000 ${
              policy.status === PolicyStatus.ACHIEVED ? 'bg-emerald-500 shadow-[0_0_10px_rgba(16,185,129,0.3)]' :
              policy.status === PolicyStatus.FAILED ? 'bg-red-500' : 'bg-blue-600 shadow-[0_0_10px_rgba(37,99,235,0.3)]'
            }`"
            :style="{ width: `${policy.progress}%` }"
          ></div>
        </div>
      </div>
    </div>

    <!-- 期待度併進這一排（2026-09-18）：原本它自己一塊，卡片高度一變它就跟著上下跑。
         關注數與支持／反對都在同一行，右邊接詳情入口 -->
    <div :class="`${isCampaign ? 'bg-violet-50/30' : 'bg-slate-50/50'} px-6 py-3 border-t border-slate-100 flex items-center gap-3 group-hover:bg-white transition-colors`" data-testid="card-footer">
      <template v-if="isCampaign && !isPastCampaign">
        <span class="flex items-center gap-1 text-xs font-black tabular-nums text-amber-600 shrink-0" title="關注：按了⭐的登入帳號數"><Flame :size="13" />{{ shownFollows }}</span>
        <span class="text-[10px] font-black uppercase tracking-wider text-violet-700 shrink-0">選民期待度</span>
        <span class="text-slate-200 shrink-0">|</span>
      </template>
      <span :class="`text-[10px] font-black uppercase tracking-widest shrink-0 ${isCampaign ? 'text-violet-500' : 'text-slate-400'} ${isCampaign && !isPastCampaign ? '' : 'flex-1'}`">
        {{ isCampaign ? '查看承諾詳情' : (noProgressRecord ? '查看政見詳情' : '查看詳細歷程') }}
      </span>
      <ChevronRight :size="14" :class="`shrink-0 ml-auto ${isCampaign ? 'text-violet-300' : 'text-slate-300'} group-hover:translate-x-1 transition-transform`" />
    </div>
  </div>
</template>

<style scoped>
/* 緞帶底色有淺有深（黃到深藍），白字靠一圈深色陰影撐住 */
.stage-ribbon {
  letter-spacing: .12em;
  text-indent: .12em;
  box-shadow: 0 1px 4px rgba(15, 23, 42, .28);
  text-shadow: 0 0 2px #0a1020, 0 0 2px #0a1020, 1px 1px 1px rgba(10, 16, 32, .9), -1px 0 1px rgba(10, 16, 32, .75), 0 -1px 1px rgba(10, 16, 32, .7), 0 0 5px rgba(10, 16, 32, .55);
}
</style>
