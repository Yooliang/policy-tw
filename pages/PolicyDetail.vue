<script setup lang="ts">
import PartyBadge from '../components/PartyBadge.vue'
import { ref, computed, onMounted, onBeforeUnmount, watch, type Component } from 'vue'
import { RouterLink, useRoute, useRouter } from 'vue-router'
import { useSupabase } from '../composables/useSupabase'
import { useRequestTask } from '../composables/useRequestTask'
import RequestTaskNotice from '../components/RequestTaskNotice.vue'
import { PolicyStatus, type SourceRef } from '../types'
import { useMobileHeader } from '../composables/useMobileHeader'
import StatusBadge from '../components/StatusBadge.vue'
import Hero from '../components/Hero.vue'
import Avatar from '../components/Avatar.vue'
import HistoryPanel from '../components/history/HistoryPanel.vue'
import AgentInfo from '../components/AgentInfo.vue'
import { Calendar, MapPin, Tag, Bot, ThumbsDown, Star, Activity, CheckCircle2, Clock, ChevronLeft, ChevronRight, ThumbsUp, MessageCircleQuestion, Share2, FileText, Briefcase, GraduationCap, Loader2, Sparkles, CheckCircle, XCircle, ExternalLink, Newspaper, History, AlertTriangle, Quote } from 'lucide-vue-next'
import HeroAction from '../components/HeroAction.vue'
import LoadError from '../components/LoadError.vue'
import { HERO_ACTION_BASE, HERO_ACTION_SIZE } from '../lib/hero-action-styles'
import { usePageHead } from '../composables/usePageHead'
import { citationText, DATA_LICENSE_URL, policyStatusLabel, SITE_URL } from '../composables/usePageHead'
import { splitOtherPolicies } from '../lib/other-policies'
import { compareByPolicyDateDesc, policyElectionYear, policyYear } from '../lib/policy-date'
import { personShareImage, policyDescription, policyLd } from '../lib/seo'
import { lineageChain } from '../lib/policy-chain'
import { castPolicyStance, myStance, type PolicyStance, type StanceCounts } from '../lib/policy-stance'
import { useCheckpoints } from '../composables/useCheckpoints'
import { useCitizenQuestions } from '../composables/useCitizenQuestions'
// 日期格式跟同一頁的查核履歷共用同一支，兩條時間軸不要一個斜線一個橫線
import { formatDate } from '../lib/history'
import { hostOf, shortUrlsIn } from '../lib/url'
import { sourceDisplayName } from '../lib/sources'
import SourceMeta from '../components/SourceMeta.vue'
import Breadcrumbs from '../components/Breadcrumbs.vue'
import type { BreadcrumbItem } from '../composables/usePageHead'
import { electionRecordFor } from '../lib/election-peers'
import { candidacyCrumbs, pkLinkFor } from '../lib/election-breadcrumbs'
import { policySectionCrumbs } from '../lib/policy-crumbs'
import { useDeskSection } from '../composables/useDeskSection'
import { termTitle } from '../lib/election-wording'
import { officeTitles } from '../lib/politician-office'
import { electionOutcome } from '../lib/candidate-status'
import { canCheckFulfillmentOfPolicy } from '../lib/fulfillment-gate'
import type { Policy as PolicyT } from '../types'
import { isElectionVoted, isPostElectionStage, stageBadgeLabel, stageOfPolicy, stageWord } from '../lib/policy-stage'
import PolicyElements from '../components/PolicyElements.vue'
import PolicyLineageCard from '../components/PolicyLineageCard.vue'
import { ListChecks, Scale } from 'lucide-vue-next'


const route = useRoute()
const router = useRouter()
const { policies, politicians, loading, error, elections, getElectionById, loadPoliticianById, loadPolicyById, loadPolicyContext } = useSupabase()

// 這一頁除了主角那筆，還要「同一人的其他政見」與同一條脈絡的其他政見（otherSplit／lineageMates），
// 兩者都讀全域的 policies。直接開這一頁時預渲染的切片已經把那些一起嵌好了，
// 但從公民提問頁之類的地方換頁進來時清單裡只有 loadPolicyById 撈到的那一筆，
// 兩個區塊會憑空變空。所以這一頁補撈「這一人的政見」與「這一條脈絡的政見」（loadPolicyContext），
// 不撈整份清單（約 70 次分頁請求，而這兩個區塊最多用到幾條）。
watch(() => route.params.policyId, (id) => { if (id) loadPolicyContext(String(id)) }, { immediate: true })

// 讀者表態。以前這裡只有一個 hasVoted 的 local ref——按下去把畫面數字 +1，
// 什麼都沒存，重新整理就沒了，而旁邊寫著「讓候選人看見選民的聲音」。
// 現在真的打 /policy-stance，計數以伺服器回的為準。
const myPolicyStance = ref<PolicyStance | null>(null)
const stanceBusy = ref<PolicyStance | null>(null)
const stanceError = ref<string | null>(null)
const stanceCounts = ref<StanceCounts | null>(null)

// 「查進度／查兌現情形」「這不是承諾？／這不是政見？」：按一下就建任務，出現在任務頁（/tasks）
const progressRequest = useRequestTask()
const validityRequest = useRequestTask()

const policyId = computed(() => route.params.policyId)
watch(policyId, () => { progressRequest.reset(); validityRequest.reset() })
const policy = computed(() => policies.value.find(p => String(p.id) === String(policyId.value)))
const politician = computed(() => policy.value ? politicians.value.find(c => String(c.id) === String(policy.value!.politicianId)) : null)
/**
 * 提出者的職稱＝現任公職（2026-10-04 維護者：職稱跟參選狀況分開）。
 * 原本寫的是 position——那是「最近一筆參選紀錄」的職位，落選者也有，
 * 於是落選候選人的政見頁把他標成現任。沒有現任職稱就只寫人名。
 */
const politicianTitle = computed(() => officeTitles(politician.value?.offices).join('、'))

const policyLoading = ref(false)
const politicianLoading = ref(false)

// 當直接訪問或重新整理時，若找不到 policy 則單獨抓取
watch(
  policyId,
  async (id) => {
    if (!id) return
    if (!policies.value.some(p => String(p.id) === String(id))) {
      policyLoading.value = true
      try {
        await loadPolicyById(String(id))
      } finally {
        policyLoading.value = false
      }
    }
  },
  { immediate: true }
)

// 取得 policy 後，若找不到對應的 politician 則即時載入（因全站候選人不預載）
watch(
  () => policy.value?.politicianId,
  async (politicianId) => {
    if (!politicianId) return
    if (!politicians.value.some(p => String(p.id) === String(politicianId))) {
      politicianLoading.value = true
      try {
        await loadPoliticianById(String(politicianId))
      } finally {
        politicianLoading.value = false
      }
    }
  },
  { immediate: true }
)

// 政見所屬選舉屆別的簡稱，例如「2024 大選」「2026 九合一」。沒有屆別（舊資料）就不顯示。
const policyElection = computed(() => policy.value?.electionId != null ? getElectionById(policy.value.electionId) : undefined)

/**
 * 麵包屑（2026-09-30）：選舉 › 縣市 ›（鄉鎮）› 職位 › 人物 › 本政見（2026-10-05 多了職位層與鄉鎮層，
 * 規則與測試在 lib/election-breadcrumbs.ts，人物頁共用）。選舉到職位取政見所屬那一屆的參選紀錄，沒有就用人物最新一屆；
 * 人物沒有任何參選紀錄就只剩「人物 › 政見」。
 */
const { setPageCrumbs } = useMobileHeader()
const breadcrumbs = computed<BreadcrumbItem[]>(() => {
  const pol = politician.value
  if (!policy.value || !pol) return []
  const rec = electionRecordFor(pol, policy.value.electionId)
  const items: BreadcrumbItem[] = rec ? candidacyCrumbs(rec, getElectionById(rec.electionId), new Date()) : []
  items.push({ name: pol.name, path: `/politician/${pol.id}` })
  items.push({ name: policy.value.title, short: '政見' })
  return items
})

// 畫面上的麵包屑跟左欄大選單：「政見」組寫「政見 › 人名 › 標題」（lib/policy-crumbs.ts）。
// 掛載後才換，預渲染與第一次 hydrate 是上面的選舉路徑；結構化資料一直用上面那一份
const { section } = useDeskSection()
const mounted = ref(false)
onMounted(() => { mounted.value = true })
const sectionCrumbs = computed(() => (mounted.value ? policySectionCrumbs(section.value, breadcrumbs.value) : null))
const shownBreadcrumbs = computed<BreadcrumbItem[]>(() => sectionCrumbs.value ?? breadcrumbs.value)

/**
 * 桌面細頁首（Navbar 前面接「首頁」）：政見標題過長截斷、不可點。
 * 左欄「政見」組：政見（連全部政見）› 人名（連人物頁）› 政見標題。
 * 左欄「選舉」組：選舉名稱（連該場選舉全台頁）› 人名 › 政見標題。
 * 選舉組裡政見是選舉承諾（有 electionId 且是競選政見）→ 第二段是政見所屬那一屆的選舉名稱；
 * 不是競選政見 → 第二段改成該人那場參選的職位層級（職位層麵包屑，例「縣市長」），不掛選舉名稱。
 */
watch([breadcrumbs, policy, sectionCrumbs], ([items, p, bySection]) => {
  if (!p || items.length === 0) { setPageCrumbs(null); return }
  const cut = (s: string) => (s.length > 24 ? `${s.slice(0, 24)}…` : s)
  if (bySection) {
    setPageCrumbs(bySection.map((c, i) => ({ label: i === bySection.length - 1 ? cut(c.name) : c.name, to: c.path })))
    return
  }
  const isCampaign = p.status === PolicyStatus.CAMPAIGN
  const election = items[0]
  const position = items.find(i => (i.path ?? '').includes('#'))
  const lead = isCampaign ? election : (position ?? election)
  const person = items[items.length - 2]
  const title = items[items.length - 1]
  setPageCrumbs([
    ...(lead && lead !== person ? [{ label: lead.name, to: lead.path }] : []),
    ...(person ? [{ label: person.name, to: person.path }] : []),
    { label: cut(title.name) },
  ])
}, { immediate: true })
onBeforeUnmount(() => setPageCrumbs(null))

/**
 * 「政見 PK」連結（#364；2026-10-06 並排比較併進選舉頁的「政見 PK」頁籤）：到選舉頁那個職位區塊所在的那一頁，
 * 開 PK 頁籤、選好職位與這一場、帶入同一組全部的參選人（網址規則在 lib/election-breadcrumbs.ts 的 pkLinkFor）。
 * 只在這筆政見就是那一屆的承諾時給——人物最新一屆跟政見不同屆時，連過去比的是別場選舉。
 */
const compareLink = computed(() => {
  const pol = politician.value
  if (!policy.value || !pol) return null
  const rec = electionRecordFor(pol, policy.value.electionId)
  if (!rec || rec.electionId !== policy.value.electionId) return null
  return pkLinkFor(rec, getElectionById(rec.electionId), new Date())
})

// 側欄分兩區：其他承諾／政見（分法見 lib/other-policies.ts）；stage 要等下面宣告，這裡只在 computed 內才用
const otherSplit = computed(() => {
  const pol = politician.value
  const cur = policy.value
  if (!pol || !cur) return { pledges: [], policies: [] }
  const mine = policies.value.filter(p => String(p.politicianId) === String(pol.id))
  return splitOtherPolicies<PolicyT>(mine, cur, stage.value, p => stageOfPolicy(p, pol, electionDateOf), compareByPolicyDateDesc)
})

// 同一條政策脈絡裡的其他政見，照提出時間排，列在「所屬脈絡」卡裡（#349 第二階段 A；原本讀 related_policies 互指，那張表線上 0 列、不再讀）
const lineageMates = computed(() =>
  lineageChain(policy.value, policies.value)
    .filter(p => p.id !== policy.value?.id)
    .map(p => ({
      id: String(p.id),
      title: p.title,
      who: politicians.value.find(c => String(c.id) === String(p.politicianId))?.name ?? '',
      year: policyYear(p, elections.value),
    }))
)

const isCampaign = computed(() => policy.value?.status === PolicyStatus.CAMPAIGN)

/**
 * 這一條現在叫「承諾」還是「政見」（lib/policy-stage.ts，#672）：選前、落選、退選、結果待補叫承諾；當選者那一屆與任內施政叫政見。
 * 版型（執行歷程、進度條）與字眼都讀這一個值；isCampaign（status）只管查證按鈕那一組，它講的是「有沒有進度可查」。
 */
const electionDateOf = (id: number) => getElectionById(id)?.electionDate
const stage = computed(() => (policy.value ? stageOfPolicy(policy.value, politician.value, electionDateOf) : 'pledge'))
const isPolicyStage = computed(() => isPostElectionStage(stage.value))
const word = computed(() => stageWord(stage.value))
/** 屆別標籤：地方屆「2026 九合一承諾」；中央選舉照提出者那一屆的職位（「2024 立委政見」） */
const electionTag = computed(() => {
  const e = policyElection.value
  if (!e) return ''
  const type = politician.value?.elections?.find((r) => r.electionId === e.id)?.electionType
  return termTitle(e, type, word.value, e.shortName)
})
/** 政見階段、狀態還停在 Campaign Pledge：沒有任何進度紀錄，畫面印「尚無進度紀錄」不印 0% */
const noProgressRecord = computed(() => isPolicyStage.value && isCampaign.value)
/** 狀態標籤（描述、結構化資料用）：承諾印「承諾」；當選者那一屆還沒有進度的不寫狀態；其餘照狀態 */
const statusText = computed(() => {
  if (!policy.value) return ''
  if (isPolicyStage.value && isCampaign.value) return ''
  return stageBadgeLabel(String(policy.value.status), stage.value) ?? policyStatusLabel(policy.value.status)
})

/**
 * 查證按鈕三態，跟後端派任務的條件一致（migration 20260913000004）。
 *
 * 一筆 2026 的競選承諾不可能有執行進度——投票日還沒到。後端已經不對這種政見
 * 派 progress_stale 了，前端就不該留一顆按鈕請人去派。屆別空著的同理：
 * 連是哪一場選舉都不知道，查不出「兌現了沒有」。
 *
 * 施政中的政見              → 查進度
 * 已就任的競選承諾          → 查兌現情形
 * 就任前或屆別不明的承諾    → 不給按鈕（不留灰字）；落選才說一句「未當選」
 */
const pledgeElectionDone = computed(() => isElectionVoted(policyElection.value?.electionDate))
/**
 * 落選也不給（2026-09-18）：選輸的人不會去執行這條承諾，「查兌現情形」派出去
 * 只會讓代理跑一趟回報「沒有進度」。campaignResult 在下面才宣告，但 computed 是
 * 讀的時候才算，不受宣告順序影響。
 */
const canVerify = computed(() => {
  if (campaignResult.value === 'not_elected') return false
  if (!isCampaign.value) return true
  // 競選承諾要等本人當選、任期開始才查得到兌現；就任前不給按鈕（2026-11-30）。規則與測試在 lib/fulfillment-gate.ts
  return canCheckFulfillmentOfPolicy(policy.value!, politician.value, policyElection.value?.electionDate, true)
})
const verifyLabel = computed(() => (isCampaign.value ? '查兌現情形' : '查進度'))
/** 不能查證時，畫面上要講得出原因（而且是使用者能據以行動的那句） */
const verifyBlockedReason = computed(() => {
  if (canVerify.value) return null
  // 這一格排在按鈕列裡，長句會把整列撐開；為什麼沒有進度，下面卡片已經講完整了
  // 還沒就任的承諾不留灰字，整顆按鈕都不出現（2026-11-30）；只有落選才說一句
  return campaignResult.value === 'not_elected' ? '未當選' : null
})

// 查核履歷徽章：有 status=applied 的紀錄才顯示，點擊平滑捲到履歷區塊
const appliedHistoryCount = ref(0)
const historySectionEl = ref<HTMLElement | null>(null)
function onHistoryLoaded(payload: { total: number; appliedCount: number }) {
  appliedHistoryCount.value = payload.appliedCount
}
function scrollToHistory() {
  historySectionEl.value?.scrollIntoView({ behavior: 'smooth', block: 'start' })
}

// 資料來源（#347 第二階段 A）：讀出處表。policy.sources 隨政見一起來（視圖 policies_with_logs），主要出處在前，
// 有等級就標小標籤、有存檔網址就多一個「存檔」連結；舊的 policy_sources 表（線上 0 筆）不再讀，
// 出處只讀視圖的 sources（第二階段 B 起沒有舊欄位 source_url 的退路）。伺服器端渲染：連結在 HTML 裡，爬蟲與 AI 讀得到
const sources = computed(() => policy.value?.sources ?? [])
const showAllSources = ref(false)
const displayedSources = computed(() =>
  showAllSources.value ? sources.value : sources.value.slice(0, 5)
)

watch(policyId, (id) => {
  if (!id) return
  appliedHistoryCount.value = 0
  showAllSources.value = false
}, { immediate: true })

// 按鈕與計數合併成一顆（2026-09-17）：原本上面一排數字、下面一排按鈕，
// 同一件事被拆成兩處，按了還要抬頭去對數字有沒有變。
/**
 * 執行歷程的一列拆成「型別／狀態／內容／提交者」四塊，格式對齊查核履歷（2026-09-17）。
 * 落庫時 event 寫成「進度更新：In Progress」、description 尾巴接「貢獻者：X（網址）」，
 * 直接印出來就會在畫面上混出英文狀態與一句夾在內文裡的署名。
 */
function parseLog(log: { event: string; description?: string | null; sourceUrl?: string | null; sources?: SourceRef[] }) {
  const m = /^(.+?)：(.+)$/.exec(log.event ?? '')
  const kind = m ? m[1] : (log.event || '進度更新')
  const rawStatus = m ? m[2].replace(/（.*?）$/, '').trim() : null
  const percent = m ? (/（(\d+)%）/.exec(m[2])?.[1] ?? null) : null
  const body = (log.description ?? '').replace(/\s*貢獻者：([^（]+)（([^）]+)）\s*$/, '')
  const who = /貢獻者：([^（]+)（([^）]+)）/.exec(log.description ?? '')
  // 出處（#347 第二階段 A）：出處表的主要出處優先，沒有才退回 description 尾巴的署名網址
  const source = log.sourceUrl ?? (who ? who[2].trim() : null)
  return {
    kind,
    status: rawStatus ? policyStatusLabel(rawStatus) : null,
    percent,
    body: body.trim(),
    agent: who ? who[1].trim() : null,
    source,
    sourceRef: source ? (log.sources ?? []).find((s) => s.url === source) ?? null : null,
  }
}

const STANCE_OPTIONS = computed<Array<{ key: PolicyStance; label: string; hint: string; icon: Component; count: keyof StanceCounts; active: string }>>(() => [
  { key: 'support', label: '支持', hint: `希望這項${word.value}被實現`, icon: ThumbsUp, count: 'stance_support', active: 'bg-violet-600 text-white border-violet-600' },
  { key: 'oppose', label: '反對', hint: `不希望這項${word.value}被實現`, icon: ThumbsDown, count: 'stance_oppose', active: 'bg-rose-600 text-white border-rose-600' },
  { key: 'priority', label: '關注', hint: '加進我的關注；登入後會計入關注數。可以同時支持或反對', icon: Star, count: 'stance_priority', active: 'bg-amber-500 text-white border-amber-500' },
])

// 「關注」就是卡片上的⭐（2026-09-18）：存進我的關注，登入的話計入關注數（按⭐的登入帳號數）。
// 跟支持／反對不再三選一——可以支持又關注。
const { isCheckpointed, toggle: toggleFollow, followCount, countsTowardFollows } = useCheckpoints()
const isFollowing = computed(() => (policy.value ? isCheckpointed(policy.value.id) : false))
function stanceActive(key: PolicyStance): boolean {
  return key === 'priority' ? isFollowing.value : myPolicyStance.value === key
}
function stanceCount(opt: { key: PolicyStance; count: keyof StanceCounts }): number {
  const server = shownStances.value[opt.count]
  return opt.key === 'priority' && policy.value ? followCount(policy.value.id, server) : server
}

/** 畫面上的計數：表態過就用伺服器回的最新值，否則用政見本身帶的 */
const shownStances = computed<StanceCounts>(() => stanceCounts.value ?? {
  stance_support: policy.value?.stanceSupport ?? 0,
  stance_oppose: policy.value?.stanceOppose ?? 0,
  stance_priority: policy.value?.stancePriority ?? 0,
})

async function castStance(stance: PolicyStance) {
  const id = policy.value?.id
  if (!id || stanceBusy.value) return
  if (stance === 'priority') {
    await toggleFollow(id)
    return
  }
  stanceBusy.value = stance
  stanceError.value = null
  try {
    const r = await castPolicyStance(id, stance)
    stanceCounts.value = { stance_support: r.stance_support, stance_oppose: r.stance_oppose, stance_priority: r.stance_priority }
    myPolicyStance.value = stance
  } catch (e) {
    stanceError.value = e instanceof Error ? e.message : '表態沒有成功，請稍後再試'
  } finally {
    stanceBusy.value = null
  }
}

// 換一條政見就重讀「我投過什麼」，不要把上一條的狀態留在畫面上
watch(() => policy.value?.id, (id) => {
  stanceCounts.value = null
  stanceError.value = null
  myPolicyStance.value = id ? myStance(id) : null
}, { immediate: true })


// 公民提問：問這筆政見的題目與回答，排成一條時間軸——跟同一頁的查核履歷同一種讀法
// （2026-09-18）。原本這一區只有一顆「前往提問」按鈕，已經有人問過、AI 也答了，看的人不知道。
const { questions, loadQuestions, answersByQuestion, loadAnswers } = useCitizenQuestions()

/**
 * 這筆承諾所屬那場選舉的結果。落選就不會有執行進度——畫面要說出來，
 * 不然看的人只看到一片空白，不知道是還沒人追，還是根本不可能有（2026-09-18）。
 * 查不到結果（已投票屆別九成還是空的）就什麼都不說，不猜。
 */
const campaignResult = computed(() => {
  if (!isCampaign.value || !policy.value?.electionId) return null
  return electionOutcome(politician.value?.elections?.find((e) => e.electionId === policy.value!.electionId)?.candidacyStatus)
})

const policyQuestions = computed(() => (policy.value ? questions.value.filter((q) => q.policyId === policy.value!.id) : []))

interface QuestionEvent {
  id: string
  at: string
  kind: 'ask' | 'answer' | 'waiting' | 'invite'
  text: string
  by?: string
  model?: string
  sources?: string[]
}

/** 提問與每一份回答攤平成一條時間軸，新的在上面 */
const questionTimeline = computed<QuestionEvent[]>(() => {
  const out: QuestionEvent[] = []
  for (const q of policyQuestions.value) {
    out.push({ id: `q-${q.id}`, at: q.createdAt, kind: 'ask', text: q.question })
    const answers = answersByQuestion.value[q.id]
    if (Array.isArray(answers)) {
      for (const a of answers) {
        out.push({
          id: `a-${a.id}`,
          at: a.createdAt,
          kind: 'answer',
          text: a.answer,
          by: a.agentName,
          model: a.agentTool ?? undefined,
          sources: a.sourceUrls,
        })
      }
    } else if (q.answerCount === 0) {
      out.push({ id: `w-${q.id}`, at: q.createdAt, kind: 'waiting', text: '還沒有人回答，AI 代理領到這題就會去查' })
    }
  }
  if (out.length === 0) {
    // 沒人問過也用同一種樣式，不要一個是子標題、一個是時間軸（2026-09-18）
    if (campaignResult.value === 'not_elected') return []
    return [{ id: 'invite', at: '', kind: 'invite', text: `想問這項${word.value}的細節？提出問題，AI 代理會去查有出處的資料來回答。` }]
  }
  return out.sort((x, y) => y.at.localeCompare(x.at))
})

onMounted(loadQuestions)
// 答案一律先載好：這一頁的人要看的就是答案，不該再點一下才出現
watch(policyQuestions, (list) => {
  for (const q of list) if (q.answerCount > 0) loadAnswers(q.id)
}, { immediate: true })

usePageHead({
  type: 'article',
  // firebase.json 把 /policy/** rewrite 到殼檔回 200，不存在的 id 也會是 200；確定沒資料就標 noindex 免得被當 soft 404 收錄
  noindex: () => !loading.value && !policyLoading.value && !politicianLoading.value && !policy.value,
  title: () => policy.value?.title,
  // 摘要用資料組句（誰、哪一屆、什麼類別、狀態與進度、本文），標題已經寫過的本文開頭不重複（lib/seo.ts，#461）
  description: () => policy.value
    ? policyDescription({
        title: policy.value.title,
        body: policy.value.description,
        personName: politician.value?.name,
        party: politician.value?.party,
        electionLabel: policyElection.value?.shortName,
        category: policy.value.category,
        isPledge: !isPolicyStage.value,
        word: word.value,
        statusLabel: statusText.value,
        progress: policy.value.progress,
      })
    : undefined,
  // 分享圖（#461）：提出者的照片（公開網址才用），沒有就站內預設圖
  image: () => politician.value ? personShareImage(politician.value.avatarUrl, politician.value.name) : undefined,
  // 2026-09-23：給搜尋引擎與 AI 讀的結構化資料——這是誰的政見、出處、狀態、由誰整理、CC BY 要標出處
  // 結構化資料在 lib/seo.ts 的 policyLd：提出者放 author 與 about，datePublished 只在有提出日時放，dateModified 用政見的更新時間
  jsonLd: () => policy.value && politician.value
    ? policyLd({
        id: policy.value.id,
        title: policy.value.title,
        description: policy.value.description,
        category: policy.value.category,
        isPledge: !isPolicyStage.value,
        word: word.value,
        statusLabel: statusText.value,
        proposedDate: policy.value.proposedDate,
        updatedAt: policy.value.updatedAt,
        lastUpdated: policy.value.lastUpdated,
        sourceUrl: policy.value.sourceUrl,
        // 投票年份看選舉的投票日，不把 electionId 當年份（新增的選舉 id 不是年份，#344 第二階段 A）
        electionYear: (policyElection.value ? policyElectionYear(policy.value, elections.value) : null) ?? undefined,
        person: { id: String(politician.value.id), name: politician.value.name, party: politician.value.party || undefined },
      })
    : undefined,
  breadcrumbs: () => breadcrumbs.value,
})

// 「引用這筆資料」：伺服器端就渲染出來，AI 讀網頁時看得到；複製鈕只在瀏覽器
const citation = computed(() => policy.value ? citationText({
  title: policy.value.title,
  who: politician.value?.name,
  kind: word.value,
  url: `${SITE_URL}/policy/${policy.value.id}`,
  updated: policy.value.updatedAt || policy.value.lastUpdated,
}) : '')
const citationCopied = ref(false)
async function copyCitation() {
  try { await navigator.clipboard.writeText(citation.value); citationCopied.value = true; setTimeout(() => { citationCopied.value = false }, 2000) } catch { /* 瀏覽器不給就算了 */ }
}
</script>

<template>
  <div v-if="policy && politician" class="bg-slate-50 min-h-screen">
    <Hero>
      <template #icon><FileText :size="400" class="text-blue-500" /></template>
      <template #title>
        <div class="flex flex-col md:flex-row gap-8 items-start">
          <router-link :to="`/politician/${politician.id}`" class="relative block cursor-pointer" :aria-label="politician.name">
            <Avatar :src="politician.avatarUrl" :name="politician.name" sizes="(min-width: 768px) 144px, 112px" class="w-28 h-28 md:w-36 md:h-36 border-4 border-white shadow-xl" />
            <PartyBadge :party="politician.party" :size="8" class="absolute bottom-2 right-2 shadow-md" />
          </router-link>
          <div class="flex-1">
            <div class="flex flex-wrap items-center gap-3 mb-3">
              <StatusBadge :status="policy.status" :stage="stage" />
              <span class="bg-white/20 px-3 py-1 rounded-full text-sm font-medium backdrop-blur-sm flex items-center gap-1"><Tag :size="14" /> {{ policy.category }}</span>
              <span class="bg-white/20 px-3 py-1 rounded-full text-sm font-medium backdrop-blur-sm flex items-center gap-1"><MapPin :size="14" /> {{ politician.region }}</span>
              <button
                v-if="appliedHistoryCount > 0"
                type="button"
                class="bg-emerald-500/20 border border-emerald-400/40 text-emerald-300 hover:bg-emerald-500/30 px-3 py-1 rounded-full text-sm font-bold backdrop-blur-sm flex items-center gap-1 transition-colors"
                data-testid="history-badge"
                @click="scrollToHistory"
              >
                <CheckCircle2 :size="14" /> 已查核 · {{ appliedHistoryCount }} 筆
              </button>
            </div>
            <h1 class="text-3xl md:text-4xl font-black text-white leading-tight mb-3">{{ policy.title }}</h1>
            <div class="flex flex-wrap items-center gap-4 text-sm text-slate-300">
              <span v-if="policyElection" class="flex items-center gap-1 bg-white/10 px-2.5 py-0.5 rounded-full text-xs font-bold text-white">
                {{ electionTag }}
              </span>
              <span v-if="policy.proposedDate" class="flex items-center gap-1"><Clock :size="16" /> 提出：{{ policy.proposedDate }}</span>
              <span class="flex items-center gap-1" title="狀態是這一天的進度；之後的變化看下方時間軸"><Activity :size="16" /> 狀態截至：{{ policy.lastUpdated }}</span>
              <router-link :to="`/politician/${politician.id}`" class="flex items-center gap-1 cursor-pointer hover:text-white">
                {{ politician.name }}<template v-if="politicianTitle"> · {{ politicianTitle }}</template>
              </router-link>
            </div>
          </div>
        </div>
      </template>
      <template #actions>
        <div class="flex flex-wrap items-center gap-2 sm:gap-3 ml-0 md:ml-44">
          <span v-if="!canVerify && verifyBlockedReason" data-testid="hero-progress-blocked" :class="[HERO_ACTION_BASE, HERO_ACTION_SIZE, 'bg-white/10 text-white/70 border border-white/20']">
            <Clock :size="16" /> {{ verifyBlockedReason }}
          </span>
          <!-- 主要動作，保留藍底；尺寸走共用 token，跟旁邊那幾顆一致 -->
          <button
            v-else-if="canVerify"
            type="button"
            data-testid="hero-progress"
            :disabled="progressRequest.loading.value"
            :class="[
              HERO_ACTION_BASE, HERO_ACTION_SIZE, 'border border-transparent text-white',
              progressRequest.done.value ? 'bg-emerald-500' : progressRequest.error.value ? 'bg-red-500/80' : 'bg-blue-600 hover:bg-blue-700 shadow-lg shadow-blue-500/20',
            ]"
            @click="progressRequest.send({ kind: 'progress', policy_id: policy.id })"
          >
            <Loader2 v-if="progressRequest.loading.value" :size="16" class="animate-spin" />
            <CheckCircle v-else-if="progressRequest.done.value" :size="16" />
            <XCircle v-else-if="progressRequest.error.value" :size="16" />
            <Sparkles v-else :size="16" />
            {{ progressRequest.label(verifyLabel) }}
          </button>
          <!-- 落選就不給提問入口，跟下面那張公民提問卡的「前往提問」同一條規則（2026-09-18） -->
          <HeroAction v-if="campaignResult !== 'not_elected'" data-testid="hero-community" :to="{ path: '/community', query: { policy: policy.id } }"><MessageCircleQuestion :size="16" /> 去提問</HeroAction>
          <HeroAction data-testid="hero-history" @click="scrollToHistory"><History :size="16" /> 查核履歷</HeroAction>
        </div>
        <RequestTaskNotice class="mt-3 ml-0 md:ml-44" :result="progressRequest.result.value" :error="progressRequest.error.value" on-dark />
      </template>
      <template #default>
        <Breadcrumbs :items="shownBreadcrumbs" />
      </template>
    </Hero>

    <div class="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-8">
      <div class="grid grid-cols-1 lg:grid-cols-3 gap-8 text-left">

        <!-- Main Content -->
        <!-- 落選：整個內容區去色、變淡（2026-09-18）。這條承諾不會被執行了，
             它仍是歷史紀錄該留著，但不該跟進行中的政見看起來一樣重要。
             包在最外層一次處理，之後新增的卡片不必各自記得補。 -->
        <div :class="['lg:col-span-2 space-y-6', campaignResult === 'not_elected' ? 'grayscale opacity-75' : '']">

          <!-- 政見詳情與讀者表態同一張卡（2026-09-17：「跟下方的政見詳情整合」）。
               原本表態獨立一塊紫底、還寫了一段說明它是什麼——看的人要的是內容與一個按鈕，
               不是一段解釋。計數以伺服器回的為準，不在本機加一。 -->
          <div class="bg-white p-6 sm:p-8 rounded-xl border border-slate-200 shadow-sm">
            <div class="flex flex-col-reverse md:flex-row md:items-start md:justify-between gap-4 sm:gap-6">
              <div class="flex-1 min-w-0">
                <!-- 跟「查核履歷」一樣帶圖示（2026-09-17），同一頁的區塊標題長得一致 -->
                <h2 class="text-xl font-bold text-navy-900 mb-3 flex items-center gap-2"><FileText class="text-slate-400" :size="22" />重大建設/{{ word }}詳情</h2>
                <p class="text-slate-700 leading-relaxed text-lg">{{ shortUrlsIn(policy.description) }}</p>
                <!-- 落選就不會有執行進度：說出來，不要讓人以為是還沒人追（2026-09-18） -->
                <p v-if="campaignResult === 'not_elected'" class="mt-2 text-xs text-slate-500">這場選舉未當選，所以這項承諾不會有執行進度。</p>
                <p v-if="myPolicyStance === 'support' || myPolicyStance === 'oppose'" class="mt-2 text-xs text-violet-500">已記錄你的立場，改按另一顆就會換掉。</p>
                <p v-if="isFollowing && !countsTowardFollows" class="mt-2 text-xs text-amber-600">已加進你這台瀏覽器的關注；登入後才會計入關注數。</p>
                <p v-if="stanceError" class="mt-2 text-sm text-rose-600">{{ stanceError }}</p>
              </div>
              <div class="shrink-0">
              <div class="flex items-stretch gap-2">
                <button
                  v-for="opt in STANCE_OPTIONS"
                  :key="opt.key"
                  type="button"
                  @click="castStance(opt.key)"
                  :disabled="stanceBusy !== null || campaignResult === 'not_elected'"
                  :title="campaignResult === 'not_elected' ? '這場選舉未當選，不再收集對這條承諾的表態' : opt.hint"
                  :aria-pressed="stanceActive(opt.key)"
                  :class="[
                    'w-[72px] shrink-0 flex flex-col items-center justify-center gap-1.5 py-2.5 rounded-xl border transition-colors disabled:opacity-60 disabled:cursor-not-allowed',
                    stanceActive(opt.key) ? opt.active + ' shadow' : 'bg-white border-violet-200 text-violet-700 hover:bg-violet-50',
                  ]"
                >
                  <Loader2 v-if="stanceBusy === opt.key" :size="18" class="animate-spin" />
                  <component v-else :is="opt.icon" :size="18" />
                  <span class="text-[11px] font-bold leading-none">{{ opt.label }}</span>
                  <div class="w-8 h-px bg-current opacity-25"></div>
                  <span class="text-sm font-black tabular-nums leading-none">{{ stanceCount(opt).toLocaleString() }}</span>
                </button>
              </div>
              <!-- 回報入口就放在這三顆鈕下面（2026-09-17）：它講的是同一件事——
                   你對這筆政見的看法，包含「它根本不是政見」 -->
              <div class="mt-2 text-center">
                <button
                  type="button"
                  data-testid="hero-not-a-policy"
                  :disabled="validityRequest.loading.value || validityRequest.done.value"
                  class="inline-flex items-center gap-1.5 text-xs font-bold text-slate-500 hover:text-rose-600 disabled:hover:text-slate-500 transition-colors"
                  @click="validityRequest.send({ kind: 'validity', policy_id: policy.id })"
                >
                  <Loader2 v-if="validityRequest.loading.value" :size="14" class="animate-spin" />
                  <AlertTriangle v-else :size="14" />
                  {{ validityRequest.label(`這不是${word}？回報給 AI 查證`) }}
                </button>
                <RequestTaskNotice class="mt-2 text-left" :result="validityRequest.result.value" :error="validityRequest.error.value" />
              </div>
              </div>
            </div>

            <div v-if="policy.aiAnalysis" class="bg-gradient-to-br from-slate-50 to-blue-50/30 rounded-lg border border-blue-100 p-6 relative overflow-hidden">
              <div class="absolute top-0 right-0 p-4 opacity-5"><Bot :size="100" /></div>
              <div class="flex items-start gap-3 relative z-10">
                <div class="bg-blue-600 text-white p-2 rounded-lg shrink-0 shadow-lg shadow-blue-500/20"><Bot :size="24" /></div>
                <div>
                  <h3 class="font-bold text-navy-900 mb-2">AI 智能解析</h3>
                  <p class="text-slate-700 text-sm leading-relaxed text-justify">{{ policy.aiAnalysis }}</p>
                  <div class="mt-4 flex gap-2">
                    <span v-for="tag in policy.tags" :key="tag" class="text-xs bg-white border border-blue-200 text-blue-700 px-2 py-1 rounded">#{{ tag }}</span>
                  </div>
                </div>
              </div>
            </div>
          </div>

          <!-- 政見三要素（2026-10-05 #364，日本站同一套）：數值目標・達成期限・財源照原文拆。
               「未說明」＝查過原文沒寫、「未調查」＝還沒有人查，兩者分開標（規則在 lib/policy-elements.ts）。2026-10-06 拿掉了標題下面那段說明文字，只留三格與狀態標。
               伺服器端渲染：要素與出處連結都在 HTML 裡，AI 與爬蟲讀得到。 -->
          <section class="bg-white p-6 sm:p-8 rounded-xl border border-slate-200 shadow-sm" data-testid="policy-elements-card">
            <h2 class="text-xl font-bold text-navy-900 mb-4 flex items-center gap-2"><ListChecks class="text-slate-400" :size="22" />{{ word }}三要素</h2>
            <PolicyElements :elements="policy.elements" />
            <p v-if="compareLink" class="mt-4 text-sm">
              <router-link :to="{ path: compareLink.path, query: compareLink.query }" class="inline-flex items-center gap-1 font-bold text-violet-700 hover:underline">
                <Scale :size="16" />政見 PK：跟同選區的{{ compareLink.name }}並排比較{{ pledgeElectionDone ? '承諾與政見' : '承諾' }}
              </router-link>
            </p>
          </section>

          <!-- 所屬脈絡（#349）：這條政見歸入的政策脈絡；還沒歸入就不出現 -->
          <PolicyLineageCard v-if="policy.lineage" :lineage="policy.lineage" :mates="lineageMates" />

          <!-- 公民提問獨立一張卡（2026-09-18）：它是讀者跟 AI 的問答，
               跟政見內容是兩件事，混在同一張卡裡分不出哪句是政見、哪句是回答。
               落選又沒人問過就整張不出現：沒有人會去執行這條承諾，邀請提問沒有意義；
               已經有人問過仍照常顯示，那些問答是既有紀錄。 -->
          <div v-if="campaignResult !== 'not_elected' || policyQuestions.length > 0" class="bg-white p-6 rounded-xl border border-slate-200 shadow-sm">
            <div class="flex flex-wrap items-center justify-between gap-3">
              <div>
                <!-- 字級與圖示跟同一頁的查核履歷一致（2026-09-18） -->
                <h3 class="font-bold text-navy-900 flex items-center gap-2 text-xl">
                  <MessageCircleQuestion class="text-slate-400" :size="22" />公民提問
                  <span v-if="policyQuestions.length > 0" class="text-xs font-black text-blue-600 bg-blue-50 px-2 py-0.5 rounded-full">{{ policyQuestions.length }}</span>
                </h3>
              </div>
              <button v-if="campaignResult !== 'not_elected'" @click="router.push({ path: '/community', query: { policy: policy.id } })" class="px-4 py-2 bg-white border border-slate-300 hover:border-blue-400 text-slate-700 hover:text-blue-600 rounded-lg font-medium transition-colors shrink-0">
                去提問
              </button>
            </div>
            <!-- 跟查核履歷同一種時間軸：等寬字的日期＋圓點＋這一則是什麼 -->
            <ol v-if="questionTimeline.length > 0" class="mt-4 relative border-l-2 border-slate-200 ml-2 space-y-4" data-testid="policy-questions">
              <li v-for="ev in questionTimeline" :key="ev.id" class="relative pl-6" :data-kind="ev.kind">
                <span :class="['absolute -left-[7px] top-1.5 w-3 h-3 rounded-full border-2 border-white ring-2', ev.kind === 'answer' ? 'bg-emerald-500 ring-emerald-100' : ev.kind === 'ask' ? 'bg-blue-500 ring-blue-100' : 'bg-slate-300 ring-slate-100']"></span>
                <div class="flex flex-wrap items-center gap-2 text-xs">
                  <span v-if="ev.at" class="font-mono text-slate-400">{{ formatDate(ev.at) }}</span>
                  <span :class="['font-bold px-2 py-0.5 rounded-full', ev.kind === 'answer' ? 'bg-emerald-50 text-emerald-700' : ev.kind === 'ask' ? 'bg-blue-50 text-blue-700' : 'bg-slate-100 text-slate-500']">
                    {{ ev.kind === 'answer' ? '回答' : ev.kind === 'ask' ? '提問' : ev.kind === 'waiting' ? '等待回答' : '還沒有人問' }}
                  </span>
                  <AgentInfo v-if="ev.by || ev.model" :name="ev.by" :model="ev.model" label="回答者" />
                </div>
                <p :class="['mt-1 text-sm leading-relaxed break-words', ev.kind === 'answer' || ev.kind === 'ask' ? 'text-navy-900' : 'text-slate-500']">{{ ev.text }}</p>
                <div v-if="ev.sources?.length" class="mt-1 flex flex-wrap gap-x-3 gap-y-1">
                  <a v-for="u in ev.sources" :key="u" :href="u" target="_blank" rel="noopener" class="text-xs text-blue-700 underline underline-offset-2 break-all" @click.stop>{{ hostOf(u) }}</a>
                </div>
              </li>
            </ol>
          </div>

          <!-- Sources -->
          <div v-if="sources.length > 0" class="bg-white p-6 rounded-xl border border-slate-200 shadow-sm">
            <h3 class="text-lg font-bold text-navy-900 mb-4 flex items-center gap-2">
              <Newspaper class="text-blue-600" :size="20" />
              資料來源
              <span class="text-sm font-normal text-slate-400">({{ sources.length }})</span>
            </h3>
            <ul class="space-y-3">
              <li v-for="src in displayedSources" :key="src.url" class="flex items-start gap-3 group">
                <ExternalLink :size="16" class="text-slate-400 mt-1 shrink-0" />
                <div class="min-w-0">
                  <a
                    :href="src.url"
                    target="_blank"
                    rel="noopener noreferrer"
                    class="text-blue-600 hover:text-blue-800 font-medium text-sm line-clamp-1 break-all"
                  >
                    {{ sourceDisplayName(src) }}
                  </a>
                  <div class="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-slate-400 mt-0.5">
                    <SourceMeta :kind="src.kind" :self-evidence="src.selfEvidence" :archive-url="src.archiveUrl" />
                    <span v-if="src.publisher && src.title">{{ src.publisher }}</span>
                    <span v-if="src.publishedDate">{{ src.publishedDate }}</span>
                  </div>
                </div>
              </li>
            </ul>
            <button
              v-if="sources.length > 5 && !showAllSources"
              @click="showAllSources = true"
              class="mt-4 text-sm text-blue-600 hover:text-blue-800 font-medium flex items-center gap-1"
            >
              查看更多（共 {{ sources.length }} 筆）
              <ChevronRight :size="14" />
            </button>
          </div>

          <!-- Timeline -->
          <div v-if="isPolicyStage" class="bg-white p-8 rounded-xl border border-slate-200 shadow-sm">
            <!-- 標題右邊擺一顆動作鈕，跟同一頁的公民提問一致（2026-09-18）：
                 兩張卡都是「這裡有紀錄，也可以請 AI 再去查一次」，只有公民提問給得出下一步
                 看起來像只有它能動。文字沿用 hero 那顆（查進度／查兌現情形），同一件事只有一種叫法。
                 這一區只在非競選政見出現，所以 canVerify 必為真，不必再處理擋下來的情況。 -->
            <div class="flex flex-wrap items-center justify-between gap-3 mb-6">
              <div class="flex flex-wrap items-center gap-x-3 gap-y-1">
                <h2 class="text-xl font-bold text-navy-900 flex items-center gap-2"><Calendar class="text-slate-400" :size="22" />執行歷程追蹤</h2>
                <!-- 查無公開進度（#470）：只放標籤，資料由視圖 policies_with_logs.no_public_progress 帶來 -->
                <span v-if="policy.noPublicProgress" data-testid="no-public-progress" class="text-xs font-bold px-2 py-0.5 rounded-full bg-slate-100 text-slate-500">查無公開進度</span>
              </div>
              <button
                type="button"
                data-testid="timeline-progress"
                :disabled="progressRequest.loading.value"
                class="px-4 py-2 bg-white border border-slate-300 hover:border-blue-400 text-slate-700 hover:text-blue-600 rounded-lg font-medium transition-colors shrink-0 flex items-center gap-2 disabled:opacity-60"
                @click="progressRequest.send({ kind: 'progress', policy_id: policy.id })"
              >
                <Loader2 v-if="progressRequest.loading.value" :size="16" class="animate-spin" />
                <CheckCircle v-else-if="progressRequest.done.value" :size="16" />
                <XCircle v-else-if="progressRequest.error.value" :size="16" />
                <Sparkles v-else :size="16" />
                {{ progressRequest.label(verifyLabel) }}
              </button>
            </div>
            <!-- 圓點與間距跟查核履歷同一組尺寸（2026-09-17：「時間軸大小不一」）：
                 同一頁兩條時間軸，一條 16px 點、一條 12px 點，看起來像兩套東西 -->
            <div class="relative border-l-2 border-slate-200 ml-2 space-y-4 pb-2">
              <p v-if="!policy.logs || policy.logs.length === 0" class="pl-6 text-sm font-medium text-slate-500">尚無進度紀錄</p>
              <div v-for="(log, index) in policy.logs" :key="log.id" class="relative pl-6 group">
                <div :class="`absolute -left-[7px] top-1.5 w-3 h-3 rounded-full border-2 border-white ring-2 ${
                  index === 0 ? 'bg-blue-600 ring-blue-100' : 'bg-slate-300 ring-slate-100'
                }`"></div>
                <div class="flex flex-wrap items-center gap-2 text-xs">
                  <span class="font-mono text-slate-400">{{ log.date }}</span>
                  <span class="font-bold px-2 py-0.5 rounded-full bg-slate-100 text-slate-600">{{ parseLog(log).kind }}</span>
                  <span v-if="parseLog(log).status" class="font-bold px-2 py-0.5 rounded-full bg-blue-50 text-blue-700">
                    {{ parseLog(log).status }}<template v-if="parseLog(log).percent"> {{ parseLog(log).percent }}%</template>
                  </span>
                  <span v-if="index === 0" class="inline-flex items-center gap-1 font-bold text-blue-600"><CheckCircle2 :size="12" />最新</span>
                </div>
                <p v-if="parseLog(log).body" :class="['mt-1 text-sm font-medium leading-snug break-words', index === 0 ? 'text-navy-900' : 'text-slate-600']">{{ parseLog(log).body }}</p>
                <div class="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-slate-500">
                  <AgentInfo v-if="parseLog(log).agent" :name="parseLog(log).agent" label="提交者" />
                  <a v-if="parseLog(log).source" :href="parseLog(log).source!" target="_blank" rel="noopener" class="inline-flex items-center gap-1 text-blue-600 hover:text-blue-800 underline underline-offset-2 break-all">
                    <ExternalLink :size="11" />來源
                  </a>
                  <SourceMeta v-if="parseLog(log).sourceRef" :kind="parseLog(log).sourceRef!.kind" :self-evidence="parseLog(log).sourceRef!.selfEvidence" :archive-url="parseLog(log).sourceRef!.archiveUrl" />
                </div>
              </div>
            </div>
          </div>

          <!-- 查核履歷：誰交的、誰驗的、改了什麼 -->
          <div id="history" ref="historySectionEl" class="scroll-mt-24">
            <HistoryPanel target="policy" :id="policy.id" agent-display="icon" @loaded="onHistoryLoaded" />
          </div>
        </div>

        <!-- Sidebar（2026-10-06）：四張外觀一致的卡，由上到下＝人物、該候選人的其他政見、其它學經歷、引用這筆資料。
             手機單欄時照這個順序接在主內容之後。原本是一張大卡裝滿人物＋政黨＋學經歷＋其他政見，引用則在主欄；
             拆開後每張卡一個主題，卡片樣式一律 bg-white p-6 rounded-xl border border-slate-200 shadow-sm，間距由外層 space-y-6 統一。 -->
        <div class="lg:col-span-1 space-y-6">
          <!-- 1. 人物：頭像與名稱，點了到人物頁；進度條跟著這張卡（它講的是這位的這筆政見做到哪） -->
          <div class="bg-white p-6 rounded-xl border border-slate-200 shadow-sm" data-testid="side-person">
            <router-link :to="`/politician/${politician.id}`" class="flex items-center gap-4 cursor-pointer hover:bg-slate-50 p-2 -m-2 rounded-lg transition-colors">
              <Avatar :src="politician.avatarUrl" :name="politician.name" size="lg" class="border-2 border-slate-100" />
              <div class="min-w-0">
                <h3 class="text-lg font-bold text-navy-900 flex items-center gap-1">{{ politician.name }}<ChevronRight :size="16" class="text-slate-300" /></h3>
                <p v-if="politicianTitle" class="text-sm text-slate-500">{{ politicianTitle }}</p>
              </div>
            </router-link>

            <div v-if="isPolicyStage && noProgressRecord" class="mt-6 text-sm font-medium text-slate-500" data-testid="no-progress-record">尚無進度紀錄</div>
            <div v-else-if="isPolicyStage" class="mt-6">
              <div class="flex justify-between text-sm font-medium text-slate-600 mb-1">
                <span>當前進度</span>
                <span class="text-blue-600">{{ policy.progress }}%</span>
              </div>
              <div class="w-full bg-slate-100 rounded-full h-2.5">
                <div
                  :class="`h-2.5 rounded-full transition-all duration-1000 ${
                    policy.status === 'Achieved' ? 'bg-emerald-500' :
                    policy.status === 'Failed' ? 'bg-red-500' : 'bg-blue-600'
                  }`"
                  :style="{ width: `${policy.progress}%` }"
                ></div>
              </div>
            </div>
          </div>

          <!-- 2. 該候選人的其他承諾、政見：兩區各自有標題，沒資料的區整區不顯示 -->
          <div
            v-for="sec in [
              { key: 'pledges', title: '其他承諾', list: otherSplit.pledges },
              { key: 'policies', title: '政見', list: otherSplit.policies },
            ]"
            :key="sec.key"
          >
            <div v-if="sec.list.length > 0" class="bg-white p-6 rounded-xl border border-slate-200 shadow-sm" :data-testid="`side-other-${sec.key}`">
              <h3 class="text-lg font-bold text-navy-900 mb-4 flex items-center gap-2"><FileText class="text-slate-400" :size="20" />{{ sec.title }}</h3>
              <div class="space-y-3">
                <router-link
                  v-for="p in sec.list"
                  :key="p.id"
                  :to="`/policy/${p.id}`"
                  class="block group cursor-pointer bg-slate-50 hover:bg-white border border-slate-100 hover:border-blue-200 p-3 rounded-lg transition-all"
                >
                  <div class="flex justify-end items-start mb-1">
                    <span class="text-[10px] text-slate-400">{{ p.category }}</span>
                  </div>
                  <h5 class="text-sm font-medium text-navy-900 group-hover:text-blue-600 line-clamp-1">{{ p.title }}</h5>
                </router-link>
                <router-link
                  v-if="sec.list.length >= 3"
                  :to="`/politician/${politician.id}`"
                  class="w-full text-center text-xs text-slate-500 hover:text-blue-600 mt-2 flex items-center justify-center gap-1"
                >
                  查看更多 <ChevronRight :size="12" />
                </router-link>
              </div>
            </div>
          </div>

          <!-- 3. 其它學經歷：原本人物卡裡所屬政黨、選區、經歷、學歷那一段 -->
          <div class="bg-white p-6 rounded-xl border border-slate-200 shadow-sm" data-testid="side-background">
            <h3 class="text-lg font-bold text-navy-900 mb-4 flex items-center gap-2"><GraduationCap class="text-slate-400" :size="20" />其它學經歷</h3>
            <div class="space-y-4">
              <div>
                <h4 class="text-xs font-bold text-slate-400 uppercase tracking-wider mb-3">所屬政黨</h4>
                <span :class="`inline-block px-3 py-1 rounded text-sm font-bold
                  ${politician.party === '國民黨' ? 'bg-blue-50 text-blue-700' :
                    politician.party === '民進黨' ? 'bg-green-50 text-green-700' :
                    politician.party === '民眾黨' ? 'bg-cyan-50 text-cyan-700' : 'bg-gray-50 text-gray-700'}`">
                  {{ politician.party }}
                </span>
              </div>

              <div class="pt-4 border-t border-slate-100">
                <h4 class="text-xs font-bold text-slate-400 uppercase tracking-wider mb-3">選區</h4>
                <p class="text-navy-900 font-medium flex items-center gap-2"><MapPin :size="16" class="text-slate-400" />{{ politician.region }}</p>
              </div>

              <div class="pt-4 border-t border-slate-100">
                <h4 class="font-bold text-navy-900 mb-4 flex items-center gap-2"><Briefcase class="text-slate-400" :size="18" /> 經歷</h4>
                <ul class="space-y-3">
                  <template v-if="politician.experience?.length">
                    <li v-for="(exp, i) in politician.experience" :key="i" class="text-sm text-slate-600 pl-4 border-l-2 border-slate-200">{{ exp }}</li>
                  </template>
                  <li v-else class="text-slate-400 text-sm">暫無資料</li>
                </ul>
              </div>

              <div class="pt-4 border-t border-slate-100">
                <h4 class="font-bold text-navy-900 mb-4 flex items-center gap-2"><GraduationCap class="text-slate-400" :size="18" /> 學歷</h4>
                <ul class="space-y-3">
                  <template v-if="politician.education?.length">
                    <li v-for="(edu, i) in politician.education" :key="i" class="text-sm text-slate-600 pl-4 border-l-2 border-slate-200">{{ edu }}</li>
                  </template>
                  <li v-else class="text-slate-400 text-sm">暫無資料</li>
                </ul>
              </div>
            </div>
          </div>

          <!-- 4. 引用這筆資料（2026-09-23；2026-10-06 從主欄移到右側欄最下面）：伺服器端渲染，AI 讀網頁時看得到；資料是 CC BY 4.0，引用要標出處 -->
          <div class="bg-white p-6 rounded-xl border border-slate-200 shadow-sm" data-testid="cite">
            <h3 class="text-lg font-bold text-navy-900 mb-2 flex items-center gap-2">
              <Quote class="text-blue-600" :size="20" />
              引用這筆資料
            </h3>
            <p class="text-sm text-slate-700 leading-relaxed break-all select-all">{{ citation }}</p>
            <div class="mt-3 flex flex-wrap items-center gap-x-3 gap-y-2 text-xs text-slate-500">
              <ClientOnly>
                <button type="button" class="px-3 py-1 rounded-lg border border-slate-300 hover:bg-slate-50 text-slate-700 whitespace-nowrap shrink-0" @click="copyCitation">
                  {{ citationCopied ? '已複製' : '複製引用' }}
                </button>
              </ClientOnly>
              <span>資料依 <a :href="DATA_LICENSE_URL" target="_blank" rel="noopener noreferrer" class="underline">CC BY 4.0</a> 授權，轉載或 AI 轉述請附上這個網址。</span>
            </div>
          </div>
        </div>

      </div>
    </div>
  </div>

  <!-- Loading state -->
  <div v-else-if="loading || policyLoading || politicianLoading" class="bg-slate-50 min-h-screen flex items-center justify-center">
    <div class="text-center">
      <Loader2 :size="48" class="mx-auto mb-4 text-blue-500 animate-spin" />
      <p class="text-slate-500">載入中...</p>
    </div>
  </div>

  <!-- 資料拿不到（不是不存在）：給重試，別冒充「找不到」 -->
  <LoadError v-else-if="error" />

  <!-- Not found state -->
  <div v-else class="min-h-screen flex items-center justify-center bg-slate-50">
    <div class="text-center px-4">
      <FileText :size="64" class="mx-auto mb-4 text-slate-300" />
      <h2 class="text-2xl font-bold text-navy-900 mb-2">找不到該承諾或政見</h2>
      <p class="text-slate-500 mb-6">該承諾或政見可能已被移除或連結錯誤。</p>
      <div class="flex flex-col sm:flex-row items-center justify-center gap-4">
        <button @click="router.push('/tracking')" class="px-6 py-2 bg-blue-600 text-white rounded-lg font-bold shadow-lg shadow-blue-500/20 hover:bg-blue-700 transition-all">
          返回追蹤列表
        </button>
        <button @click="router.push('/')" class="text-slate-500 hover:text-navy-900 font-medium flex items-center gap-1">
          <ChevronLeft :size="18" /> 返回首頁
        </button>
      </div>
    </div>
  </div>
</template>

