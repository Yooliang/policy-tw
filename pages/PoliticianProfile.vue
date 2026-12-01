<script setup lang="ts">
import { shortUrlsIn } from '../lib/url'
import PartyBadge from '../components/PartyBadge.vue'
import OfficeHandover from '../components/OfficeHandover.vue'
import { ref, computed, onMounted, onBeforeUnmount, reactive, watch } from 'vue'
import { useMobileHeader } from '../composables/useMobileHeader'
import { useSwipeTabs, adjacentPanelClass } from '../composables/useSwipeTabs'
import { useMobileShell } from '../composables/useMobileShell'
import { useRoute, useRouter } from 'vue-router'
import { useSupabase, withElectionData } from '../composables/useSupabase'
import { BOARD_PATH, requestTask, requestTaskDoneLabel, requestTaskHeading, requestTaskMessage, type RequestKind, type RequestTaskResult } from '../lib/request-task'
import LoadError from '../components/LoadError.vue'
import type { Policy, PoliticianElectionData, PoliticianTerm } from '../types'
import { ElectionType } from '../types'
import { policySortDate } from '../lib/policy-date'
import Avatar from '../components/Avatar.vue'
import PolicyCard from '../components/PolicyCard.vue'
import Hero from '../components/Hero.vue'
import HistoryPanel from '../components/history/HistoryPanel.vue'
import { MapPin, GraduationCap, Briefcase, CheckCircle2, Megaphone, ThumbsUp, User, ChevronLeft, ChevronRight, Loader2, Sparkles, Search, CheckCircle, XCircle, Vote, Calendar, FileText, Camera, LayoutGrid, Table2, Users } from 'lucide-vue-next'
import { DATA_LICENSE_URL, PUBLISHER_LD, SITE_URL, usePageHead } from '../composables/usePageHead'
import { candidacyHeadWhat, personHeadDescription, personHeadTitle } from '../lib/person-head'
import MdDrawer, { type MdPick } from '../components/MdDrawer.vue'
import { HERO_ACTION_BASE, HERO_ACTION_IDLE, HERO_ACTION_SIZE } from '../lib/hero-action-styles'
import AiLookupInline from '../components/AiLookupInline.vue'
import AiLookupCard from '../components/AiLookupCard.vue'
import ElectionPeersSection from '../components/ElectionPeersSection.vue'
import PoliticianYearPanel from '../components/PoliticianYearPanel.vue'
import PolicyTable from '../components/PolicyTable.vue'
import { positionSpec } from '../lib/election-levels'
import { yearShort } from '../lib/election-breadcrumbs'
import type { PersonCrumb } from '../composables/useMobileHeader'
import type { BreadcrumbItem } from '../composables/usePageHead'
import { shouldNoImageIndex } from '../lib/person-image'
import { personShareImage, personTrackingText, publicImageUrl } from '../lib/seo'
import { districtParts, electionPeers, peerPoolKey, primaryElection, runningRecordOf } from '../lib/election-peers'
import { ballotLabel, ballotNoOfElection } from '../lib/ballot-number'
import { levelCountyLinkGroups, levelTypesOfElection } from '../lib/desk-level-groups'
import { personHighlight, recordOfElection, viewedElection } from '../lib/person-election-view'
import { centralElectionName, termTitle } from '../lib/election-wording'
import { useDeskNav } from '../composables/useDeskNav'
import { currentElection, taipeiDay } from '../lib/election-list'
import { electionYearOfDate, newerFirst, segmentOfId } from '../lib/election-route'
import { isPostElectionStage, stageOfPolicy, taipeiToday } from '../lib/policy-stage'
import { isPledge } from '../lib/pledge-origin'
import { candidacyCrumbs } from '../lib/election-breadcrumbs'
import { candidacyBadge, candidacyNote, officeTitles, pastTermItems } from '../lib/politician-office'
import { defaultTabKey, focusFallbackNotice, focusTitle, policiesOfTab, resolveTabKey, tabOfElectionParam, tabQuery, yearTabs, type YearTab } from '../lib/politician-focus'
import { FOCUS_ON } from '../lib/politician-focus-flag'
// 側欄的「請 AI 幫忙查」區塊（四顆針對這個人的功能鈕都在那裡），錨點仍保留供深連結使用
const AI_LOOKUP_SECTION_ID = 'ai-lookup'
// 分頁列每一顆分頁的共用樣式
const TAB_BASE = 'pb-3 sm:pb-4 px-2.5 sm:px-6 font-bold text-base sm:text-lg flex items-center whitespace-nowrap shrink-0 transition-all relative'

const route = useRoute()
const router = useRouter()
const { politicians, policies, elections, loading, error, loadPoliticianById, getElectionById, loadPoliciesByPolitician, loadPastTerms, peerPoolOf, loadElectionPeers } = useSupabase()
// 開關關著時的分頁狀態；開著時分頁由網址決定（下面的 activeTab）
const baseTab = ref<'campaign' | 'history' | 'profile' | 'peers'>('campaign')
// 承諾的呈現：卡片或表格（2026-09-23 維護者），只有舊分頁版（年度分頁開關關著）用，年度分頁一律卡片。
// 選擇記在瀏覽器；預渲染時沒有 window，用預設值
type CampaignView = 'cards' | 'table'
const campaignView = ref<CampaignView>('cards')

// Markdown 摘要抽屜（components/MdDrawer.vue，跟政見矩陣共用）：開的時候才向 Worker 要 /politician/<id>.md（現場產生）
const mdPick = ref<MdPick | null>(null)
function openMarkdown(): void {
  const p = politician.value
  if (!p) return
  mdPick.value = { id: `politician:${p.id}`, path: `/politician/${p.id}.md`, src: `/politician/${p.id}.md`, title: `${p.name}：Markdown 摘要` }
}
onMounted(() => {
  try { const v = localStorage.getItem('campaignView'); if (v === 'cards' || v === 'table') campaignView.value = v } catch { /* 隱私模式 */ }
})
function setCampaignView(v: CampaignView) {
  campaignView.value = v
  try { localStorage.setItem('campaignView', v) } catch { /* 無法存就算了 */ }
}
// 側欄改成第三個分頁（使用者 2026-09-20）；帶 #ai-lookup 進來的深連結要先切到它
if (typeof window !== 'undefined' && window.location.hash === `#${AI_LOOKUP_SECTION_ID}`) baseTab.value = 'profile'

// 「請 AI 幫忙查」：四顆按鈕都把這位人物丟進貢獻任務池（公開端點 request-task，不需登入）
type LookupKey = 'campaign' | 'history' | 'bio' | 'avatar'
const LOOKUP_KIND: Record<LookupKey, RequestKind> = { campaign: 'policy', history: 'policy', bio: 'profile', avatar: 'profile' }
interface LookupState { loading: boolean; result: RequestTaskResult | null; error: string | null }
const idle = (): LookupState => ({ loading: false, result: null, error: null })
const lookup = reactive<Record<LookupKey, LookupState>>({ campaign: idle(), history: idle(), bio: idle(), avatar: idle() })

// 每一屆段落尾端的大卡：查什麼跟著分頁走——「承諾」分頁查承諾（pledge）、「政見」分頁查政見（tenure，政見分頁只列當選過的屆）。
// 請求帶這一屆的 election_id 與範圍，後端任務標題與說明會寫明「查某人 2022 九合一選舉（當選）的政見」。
type LookupScope = 'pledge' | 'tenure'
const groupLookup = reactive<Record<string, LookupState>>({})
const groupLookupState = (g: PolicyGroup, scope: LookupScope): LookupState => groupLookup[`${scope}:${g.key}`] ?? idle()
const electedIn = (electionId: number | null) => electionId !== null && politician.value?.elections?.some(e => e.electionId === electionId && e.candidacyStatus === 'elected') === true
function groupLookupLabel(g: PolicyGroup, scope: LookupScope): string {
  const name = g.electionId !== null ? getElectionById(g.electionId)?.shortName : undefined
  const what = scope === 'tenure' ? '政見' : '承諾'
  if (g.electionId !== null && officeElectionName(g.electionId)) return `請 AI 補充 ${termTitleOf(g.electionId, what, '')}`
  return name ? `請 AI 補充 ${name}的${what}` : `請 AI 補充最新的${what}`
}
/** 中央選舉照本人那一屆的職位稱呼（「2024 立委」）；地方屆回 null，照舊用選舉簡稱（lib/election-wording.ts） */
const officeTypeIn = (electionId: number) => recordOfElection(politician.value?.elections, electionId)?.electionType
const officeElectionName = (electionId: number) => centralElectionName(getElectionById(electionId), officeTypeIn(electionId))
const termTitleOf = (electionId: number, word: string, fallback: string) => termTitle(getElectionById(electionId), officeTypeIn(electionId), word, fallback)
/** 這個人每一屆參選紀錄各一個段落（新的在上）：空狀態與「還沒有資料的那一屆」的卡片都用它 */
const personElectionGroups = computed<PolicyGroup[]>(() => {
  const ids = [...new Set((politician.value?.elections ?? []).map(e => e.electionId))]
  const dateOf = (id: number) => getElectionById(id)?.electionDate
  return ids.sort((a, b) => newerFirst({ electionId: a, electionDate: dateOf(a) }, { electionId: b, electionDate: dateOf(b) }))
    .map((id): PolicyGroup => ({ key: String(id), label: null, electionId: id, policies: [] }))
})
/** 政見分頁只列他當選過的屆 */
const electedElectionGroups = computed(() => personElectionGroups.value.filter(g => electedIn(g.electionId)))
/** 承諾分頁只列落選、退選或還沒投票的屆；同一人同一屆只會在承諾、政見其中一個分頁出現 */
const pledgeElectionGroups = computed(() => personElectionGroups.value.filter(g => !electedIn(g.electionId)))

async function requestGroupLookup(g: PolicyGroup, scope: LookupScope) {
  const pol = politician.value
  if (!pol || groupLookupState(g, scope).loading) return
  const k = `${scope}:${g.key}`
  groupLookup[k] = { loading: true, result: null, error: null }
  try {
    const result = await requestTask({ kind: 'policy', politician_id: pol.id, ...(g.electionId !== null ? { election_id: g.electionId, scope } : {}) })
    groupLookup[k] = { loading: false, result, error: null }
  } catch (err: unknown) {
    groupLookup[k] = { loading: false, result: null, error: err instanceof Error ? err.message : '送出失敗，請稍後再試' }
  }
}

async function requestLookup(key: LookupKey) {
  const pol = politician.value
  if (!pol || lookup[key].loading) return
  lookup[key] = { loading: true, result: null, error: null }
  try {
    const result = await requestTask({ kind: LOOKUP_KIND[key], politician_id: pol.id })
    lookup[key] = { loading: false, result, error: null }
  } catch (err: unknown) {
    lookup[key] = { loading: false, result: null, error: err instanceof Error ? err.message : '送出失敗，請稍後再試' }
  }
}

// 同選區候選人等站內連結換到另一位人物時，元件會被重用：分頁與捲動位置要回到最上面的「承諾」，不然像是沒跳頁（維護者 2026-10-29）
watch(() => route.params.politicianId, () => {
  baseTab.value = "campaign"
  tabSeen.campaign = true; tabSeen.history = false
  if (typeof window !== "undefined") window.scrollTo({ top: 0 })
})

// Get election name by ID
function getElectionName(electionId: number): string {
  const election = elections.value.find(e => e.id === electionId)
  return election?.shortName || election?.name || `選舉 ${electionId}`
}

// Get election year by ID
function getElectionYear(electionId: number): number | null {
  const election = elections.value.find(e => e.id === electionId)
  if (!election?.electionDate) return null
  return new Date(election.electionDate).getFullYear()
}

// Check if election is in the past
function isElectionPast(electionId: number): boolean {
  const election = elections.value.find(e => e.id === electionId)
  if (!election?.electionDate) return false
  return new Date(election.electionDate) < new Date()
}

// Candidate status helpers - considers whether election is past or future
/**
 * 參選狀態只讀 candidacy_status 一欄（#345 第二階段 A）。
 *
 * 以前分兩欄：candidate_status 記「選前的登記狀態」，2024 那 318 筆全都停在 confirmed，選完的結果在另一欄 election_result，
 * 畫面只讀前者而「2024 總統候選人 賴清德」右邊一片空白（2026-09-18）。現在選前到選後同一欄，結果就是狀態，不會再有讀漏的欄位。
 * 投完票的屆別只講結果：當選、落選、不參選（退選，說法看退選前有沒有登記過）；結果還沒補上的寫「結果待補」，
 * 不講登記階段的「表態參選」——跟人物一覽、政黨頁同一份規則（lib/politician-office.ts 的 candidacyNote，2026-10-06 主線裁定統一）。
 */
function getCandidateStatusLabel(rec: PoliticianElectionData): string | null {
  const isPast = rec.electionId ? isElectionPast(rec.electionId) : false
  return candidacyNote(rec, isPast) || null
}

function getCandidateStatusColor(rec: PoliticianElectionData): string {
  const status = rec.candidacyStatus
  if (status === 'elected') return 'bg-emerald-100 text-emerald-700 border-emerald-200'
  if (status === 'not_elected') return 'bg-red-100 text-red-600 border-red-200'
  const isPast = rec.electionId ? isElectionPast(rec.electionId) : false

  // For past elections without a result, use neutral color（「結果待補」與不參選都用這個中性灰）
  if (isPast) return 'bg-slate-50 text-slate-600 border-slate-200'

  switch (status) {
    case 'declared': return 'bg-emerald-100 text-emerald-700 border-emerald-200'
    case 'filed': return 'bg-emerald-100 text-emerald-700 border-emerald-200'
    case 'withdrawn': return 'bg-slate-100 text-slate-500 border-slate-200'
    case 'considering': return 'bg-amber-100 text-amber-700 border-amber-200'
    default: return 'bg-slate-50 text-slate-600 border-slate-200'
  }
}

const politicianLoading = ref(false)

/** 這個人不在全域 state 裡就從 DB 補載。/politician/A → /politician/B 也要走這裡。 */
async function ensurePoliticianLoaded(politicianId: string): Promise<void> {
  if (!politicianId || politicians.value.find(p => p.id === politicianId)) return
  politicianLoading.value = true
  try {
    await loadPoliticianById(politicianId)
  } finally {
    politicianLoading.value = false
  }
}

onMounted(async () => {
  // 這一頁只要這個人的政見：撈他的，不撈整份清單
  loadPoliciesByPolitician(String(route.params.politicianId))
  refreshPastTerms(String(route.params.politicianId))
  await ensurePoliticianLoaded(String(route.params.politicianId))
})

// 卸任的公職（任期表 politician_offices，#345 後續）：瀏覽器端按需載入；轉任的卸任日是推定的，畫面標「推定」
const pastTerms = ref<PoliticianTerm[]>([])
const pastTermList = computed(() => pastTermItems(pastTerms.value))
async function refreshPastTerms(politicianId: string): Promise<void> {
  pastTerms.value = []
  if (!politicianId) return
  const terms = await loadPastTerms(politicianId)
  // 載入期間換了人就丟掉，免得 A 的任期掛到 B 頁上
  if (String(route.params.politicianId) === politicianId) pastTerms.value = terms
}

// 站內從一位政治人物點到另一位，走的是同一個元件實例，onMounted 不會再跑。
// 沒有這個 watch，只要對方還沒在全域 state 裡，頁面就直接顯示「找不到該政治人物」。
// （直接開網址不受影響，那是預渲染的頁面。）
watch(() => route.params.politicianId, (id) => {
  if (id) ensurePoliticianLoaded(String(id))
  if (id) refreshPastTerms(String(id))
  if (id) loadPoliciesByPolitician(String(id))
})


const politician = computed(() => politicians.value.find(c => c.id === String(route.params.politicianId)))
// 軟合併過的人物：舊網址轉向到保留的那一筆（2026-09-19 同名人物流程）
watch(politician, (p) => { if (p?.mergedInto) router.replace(`/politician/${p.mergedInto}`) }, { immediate: true })

// 兩個分頁照「那一條現在叫什麼」分（lib/policy-stage.ts，#672）：
//   承諾＝選前、落選、退選、已投票但結果待補；政見＝當選者那一屆的承諾加任內施政。status 不動，投票日一過、結果一入庫就自動搬過去。
// 變數名 campaignPledges／historicalPolicies 留著（seo.test.ts 以原始碼字串釘住它們餵給 personTrackingText）。
const today = ref(taipeiToday())
onMounted(() => { today.value = taipeiToday() })
const personPolicies = computed(() => politician.value ? policies.value.filter(p => p.politicianId === politician.value!.id) : [])
const isPolicyOf = (p: Policy) => isPostElectionStage(stageOfPolicy(p, politician.value, (id) => getElectionById(id)?.electionDate, today.value))
const campaignPledges = computed(() => personPolicies.value.filter(p => !isPolicyOf(p)))
const historicalPolicies = computed(() => personPolicies.value.filter(p => isPolicyOf(p)))
// 政見分頁的來源篩選（維護者 2026-11-06）：來源是固定標籤，同一條承諾當選後、開始做都不換；任內提出的另一類
type SourceFilter = 'all' | 'pledge' | 'term'
const sourceFilter = ref<SourceFilter>('all')
const sourceCounts = computed(() => ({ all: historicalPolicies.value.length, pledge: historicalPolicies.value.filter(isPledge).length, term: historicalPolicies.value.filter(p => !isPledge(p)).length }))
const shownHistorical = computed(() => sourceFilter.value === 'all' ? historicalPolicies.value : historicalPolicies.value.filter(p => (sourceFilter.value === 'pledge') === isPledge(p)))
const SOURCE_FILTERS: { key: SourceFilter; label: string }[] = [{ key: 'all', label: '全部' }, { key: 'pledge', label: '競選承諾' }, { key: 'term', label: '任內提出' }]
// 沒有承諾、但有政見的人：預設落在「政見」，但「承諾」分頁照常顯示（沒有就是空狀態；維護者 2026-10-29「很多人都有空白的頁面」，原本會把空的承諾分頁藏起來，造成有的人有、有的人沒有）
const landOnHistory = computed(() => campaignPledges.value.length === 0 && historicalPolicies.value.length > 0)
watch(landOnHistory, (land) => { if (land && baseTab.value === 'campaign') baseTab.value = 'history' }, { immediate: true })

interface PolicyGroup {
  key: string
  label: string | null // null＝不顯示分組標題
  electionId: number | null // 這一組所屬的選舉；沒標屆別的舊資料是 null
  policies: Policy[]
}

// 定期改選才算「這一屆」：補選、重行選舉（例如 2022-12-18 嘉義市長）是同一屆任期內的另一場，不是另一屆（#344 第二階段 A）
const regularElections = computed(() => elections.value.filter((e) => !e.electionReason || e.electionReason === 'regular'))
// 目前這屆＝定期改選裡投票日最新的一屆（不寫死年份，2026 過後自然換下一屆）。
const latestElectionId = computed<number | null>(() => {
  if (regularElections.value.length === 0) return null
  return regularElections.value.reduce((latest, e) => (e.electionDate > latest.electionDate ? e : latest)).id
})

// 依所屬選舉屆別分組，新屆別在前、沒有屆別的（舊資料）排最後；組內依提出日期新到舊。
// 標題的用途是「避免讀者誤以為這是本屆的」，所以只在可能誤會時才出現：
// 分成多組一定要標；只有一組時，本屆與沒有屆別的舊資料都不必標
// （年份在政見卡片上本來就看得到），只有往屆單獨一組時要標出來，
// 不然只有 2024 屆政見的人物頁會讓人誤以為在看本屆。
function groupPoliciesByElection(list: Policy[], suffix: string, emptyIds: number[] = []): PolicyGroup[] {
  const byElection = new Map<number | null, Policy[]>()
  // 還沒有資料的那幾屆也各成一組（只放一張請 AI 補充的卡），才有自己的分組標題；不然那張卡會懸在上一組底下沒標題
  for (const id of emptyIds) if (!byElection.has(id)) byElection.set(id, [])
  for (const p of list) {
    const key = p.electionId ?? null
    byElection.set(key, [...(byElection.get(key) ?? []), p])
  }

  // 新屆別在前：看投票日、不看 id（新增的選舉 id 不保證越大越新）
  const dateOf = (id: number) => getElectionById(id)?.electionDate
  const knownYears = [...byElection.keys()].filter((id): id is number => id !== null)
    .sort((a, b) => newerFirst({ electionId: a, electionDate: dateOf(a) }, { electionId: b, electionDate: dateOf(b) }))
  const orderedKeys: (number | null)[] = byElection.has(null) ? [...knownYears, null] : knownYears

  const groups = orderedKeys.map((id): PolicyGroup => {
    const groupPolicies = [...(byElection.get(id) ?? [])].sort((a, b) => policySortDate(b) - policySortDate(a))
    const label = id === null ? '未標註屆別' : termTitleOf(id, suffix, getElectionById(id)?.shortName ?? `${id} 年`)
    return { key: id === null ? 'unlabeled' : String(id), label, electionId: id, policies: groupPolicies }
  })

  const onlyGroupNeedsNoLabel = groups.length === 1
    && (groups[0].key === 'unlabeled' || groups[0].key === String(latestElectionId.value))
  if (onlyGroupNeedsNoLabel) {
    return [{ ...groups[0], label: null }]
  }
  return groups
}

/**
 * 麵包屑與「同選區其他候選人」（2026-09-30 維護者：所有的頁面都要可以互連）。
 * 麵包屑以最新一屆有在選的參選紀錄為準；沒有參選紀錄就只剩人名（麵包屑不顯示）。
 * 同選區名單：年度分頁版放在各年度裡、列他那一屆的同選區；舊分頁版是獨立一頁、列最新一屆的。
 * 名單從「整個選區的參選人」算（快照帶來，或掛載後按選區撈；不看瀏覽器剛好載過誰，見 lib/election-peers.ts）。
 */
const primaryRecord = computed(() => primaryElection(politician.value))
// 年 › 縣市 ›（鄉鎮）› 職位 › 人物（2026-10-05 多了職位層與鄉鎮層，規則與測試在 lib/election-breadcrumbs.ts，政見頁共用）
const breadcrumbs = computed<BreadcrumbItem[]>(() => {
  const p = politician.value
  if (!p) return []
  const rec = primaryRecord.value
  const items: BreadcrumbItem[] = rec ? candidacyCrumbs(rec, getElectionById(rec.electionId), new Date()) : []
  items.push({ name: p.name })
  return items
})
// 卡片要顯示那一屆的號次／選區，跟選舉頁一樣先套上該屆的參選資料
function peersFor(rec: PoliticianElectionData | undefined) {
  if (!rec) return []
  return electionPeers(politician.value, peerPoolOf(rec), rec).map(c => withElectionData(c, rec.electionId))
}
function peerDistrictOf(rec: PoliticianElectionData | undefined): string {
  if (!rec) return ''
  const area = districtParts(rec).filter(Boolean).join(' ')
  return `${officeElectionName(rec.electionId) ?? getElectionById(rec.electionId)?.shortName ?? rec.electionId}・${area}・${rec.electionType ?? ''}`
}
// 年度分頁裡的段落標題只寫選區：年份與職位分頁列已經看得到。選區本身帶縣市名（立委「臺中市第07選區」）就不再疊一次縣市
function peerAreaOf(rec: PoliticianElectionData | undefined): string {
  if (!rec) return ''
  const [county = '', ...rest] = districtParts(rec).filter(Boolean)
  const detail = rest.join(' ')
  return detail.replace(/臺/g, '台').startsWith(county.replace(/臺/g, '台')) ? detail : [county, detail].filter(Boolean).join(' ')
}
// 舊分頁版的「同選區候選人」分頁；年度分頁版沒有這一頁，恆為空
const peers = computed(() => (FOCUS_ON ? [] : peersFor(primaryRecord.value)))
const peerDistrict = computed(() => peerDistrictOf(primaryRecord.value))
// 年度分頁（建置變數 VITE_POLITICIAN_FOCUS=on 才啟用；規則在 lib/politician-focus.ts）：參選幾場就幾頁。
// 預渲染與第一次繪製一律停在最新一屆（不看網址），掛載後才套 ?election=／?tab=，免得預渲染頁與瀏覽器端對不上
const urlReady = ref(false)
onMounted(() => { urlReady.value = true })
const electionDateOf = (id: number) => getElectionById(id)?.electionDate
const yearTabList = computed(() => (FOCUS_ON ? yearTabs(politician.value?.elections ?? [], personPolicies.value, electionDateOf, today.value) : []))
const urlTab = computed(() => resolveTabKey(urlReady.value ? { election: route.query.election, tab: route.query.tab, hash: route.hash } : {}, yearTabList.value))
// 目前停在哪一頁。開關開著時只由網址決定，點分頁＝改網址（預設那頁不帶參數）
const activeTab = computed<string>({
  get: () => (FOCUS_ON ? urlTab.value : baseTab.value),
  set: (key) => {
    if (!FOCUS_ON) { baseTab.value = key as ProfileTab; return }
    if (route.name !== 'politician') return
    void router.replace({ query: tabQuery(route.query, key, defaultTabKey(yearTabList.value)) })
  },
})
const yearPanels = computed(() => yearTabList.value.map((tab) => {
  const list = [...policiesOfTab(personPolicies.value, tab)].sort((a, b) => policySortDate(b) - policySortDate(a))
  const name = tab.electionId === null ? '' : getElectionById(tab.electionId)?.shortName ?? `${tab.label} 年`
  const group: PolicyGroup = { key: String(tab.electionId), label: null, electionId: tab.electionId, policies: list }
  const scope: LookupScope = tab.word === '政見' ? 'tenure' : 'pledge'
  // 他那一屆的同選區候選人：那一屆的名單撈到了才有（打開過的年度）
  const record = runningRecordOf(politician.value, tab.electionId)
  return { tab, group, scope, heading: tab.electionId === null ? '未標註屆別' : termTitleOf(tab.electionId, tab.word ?? '', name), peerRecord: record, peers: peersFor(record), peerTitle: `同選區候選人 · ${peerAreaOf(record)}` }
}))
const activeYear = computed<YearTab | undefined>(() => yearTabList.value.find((t) => t.key === activeTab.value))
// 要撈哪一場的名單：年度分頁版＝打開的那一年（基本資料、未標屆別沒有）；舊分頁版＝最新一屆
const wantedPeerRecord = computed(() => (FOCUS_ON ? runningRecordOf(politician.value, activeYear.value?.electionId) : primaryRecord.value))
// 快照沒帶名單（站內換頁進來、純瀏覽器端渲染、切到別的年度）就在掛載後按選區撈一次；換人、換選區再撈。
// 這個掛載勾子要排在 urlReady 之後：先認網址停在哪一年，才不會多撈預設那一年
const peersFailed = ref(false)
async function refreshPeers(): Promise<void> {
  const rec = wantedPeerRecord.value
  const key = peerPoolKey(rec)
  peersFailed.value = false
  const ok = await loadElectionPeers(rec)
  // 載入期間換了人或年度就不管舊結果
  if (peerPoolKey(wantedPeerRecord.value) === key) peersFailed.value = !ok
}
onMounted(() => { watch(() => peerPoolKey(wantedPeerRecord.value), refreshPeers, { immediate: true }) })
// 年度分頁版的查核履歷放在基本資料分頁最下面，打開那一頁才畫出來（畫出來才撈 history）。
// 值＝已經打開過基本資料的人物 id：切走分頁留著不重撈，換人重新等打開。伺服器端與第一次繪製恆為空
const historyFor = ref('')
onMounted(() => {
  if (!FOCUS_ON) return
  watch([activeTab, () => politician.value?.id], ([tab, id]) => {
    historyFor.value = id && (tab === 'profile' || historyFor.value === id) ? id : ''
  }, { immediate: true })
})
// 網址指定的那一屆沒有分頁：停在預設那一屆，並在分頁列下說明
const yearNotice = computed(() => (FOCUS_ON && urlReady.value ? focusFallbackNotice(route.query.election, yearTabList.value, politician.value?.elections ?? [], electionDateOf, activeYear.value) : ''))
// 標題帶屆別只在網址明確指定那一屆時（其餘維持現行標題）
const yearHeadTitle = computed(() => {
  const tab = activeYear.value
  if (!urlReady.value || !tab || !politician.value || tabOfElectionParam(route.query.election, yearTabList.value)?.key !== tab.key) return ''
  return focusTitle(politician.value.name, tab)
})
// 手機版（X 式）：內容區左右滑動切換分頁（承諾／政見／基本資料，舊分頁版有同選區候選人時再加一頁），停在哪頁記在網址 ?tab=
type ProfileTab = 'campaign' | 'history' | 'profile' | 'peers'
const tabOrder = computed<string[]>(() => [...(FOCUS_ON ? yearTabList.value.map((t) => t.key) : ['campaign', 'history']), 'profile', ...(peers.value.length > 0 ? ['peers'] : [])])
const defaultTab = computed<ProfileTab>(() => landOnHistory.value ? 'history' : 'campaign')
const swipeEl = ref<HTMLElement | null>(null)
/**
 * 各分頁內容各自掛載並保留（2026-10-31 小良哥：左右切換時舊內容不要清掉，拖曳時相鄰頁也要看得到）：
 * 承諾與政見兩頁看過就留著（v-show 切換、不重畫）；閒置時預先畫好相鄰那一頁。基本資料與同選區候選人本來就一直在。
 * 換到另一位人物時只留承諾（舊人物的政見頁釋放）。
 */
const tabSeen = reactive({ campaign: true, history: false })
let tabPrerenderTimer: ReturnType<typeof setTimeout> | undefined
watch(baseTab, (tab) => {
  if (tab === 'campaign' || tab === 'history') tabSeen[tab] = true
  if (typeof window === 'undefined') return
  clearTimeout(tabPrerenderTimer)
  tabPrerenderTimer = setTimeout(() => {
    const i = tabOrder.value.indexOf(baseTab.value)
    for (const t of [tabOrder.value[i - 1], tabOrder.value[i + 1]]) if (t === 'campaign' || t === 'history') tabSeen[t] = true
  }, 350)
}, { immediate: true })
onBeforeUnmount(() => clearTimeout(tabPrerenderTimer))
const panelClass = (tab: string) => adjacentPanelClass(tabOrder.value.indexOf(tab) - tabOrder.value.indexOf(activeTab.value))
const { openDrawer } = useMobileShell()
useSwipeTabs(swipeEl, {
  index: () => Math.max(0, tabOrder.value.indexOf(activeTab.value)),
  count: () => tabOrder.value.length,
  go: (i) => { const t = tabOrder.value[i]; if (t) activeTab.value = t },
  onPastStart: openDrawer,
})
onMounted(() => {
  if (FOCUS_ON) return
  const q = route.query.tab
  if (typeof q === 'string' && tabOrder.value.includes(q)) baseTab.value = q as ProfileTab
  const src = route.query.source
  if (src === 'pledge' || src === 'term') sourceFilter.value = src
})
watch(sourceFilter, (v) => {
  const have = typeof route.query.source === 'string' ? route.query.source : undefined
  const want = v === 'all' ? undefined : v
  if (FOCUS_ON || want === have || route.name !== 'politician') return
  const query = { ...route.query }
  if (want) query.source = want
  else delete query.source
  void router.replace({ query, hash: route.hash })
})
watch(baseTab, (tab) => {
  const want = tab === defaultTab.value ? undefined : tab
  const have = typeof route.query.tab === 'string' ? route.query.tab : undefined
  if (FOCUS_ON || want === have || route.name !== 'politician') return
  const query = { ...route.query }
  if (want) query.tab = want
  else delete query.tab
  void router.replace({ query, hash: route.hash })
})

/**
 * 職稱與參選狀況是兩件事（2026-10-04 維護者：「職稱可能有多種，把他跟參選狀況分開來」）。
 *   titles    現任職稱，可多個，沒有就是空的——空的就不顯示，不拿 position 或參選紀錄頂替
 *   candidacy 這一屆的參選狀況，例如「2026 台南市長・已登記」；該屆沒紀錄就不顯示
 * 規則在 lib/politician-office.ts，判「是不是現任」在資料庫（視圖 politician_offices）。
 */
const titles = computed(() => officeTitles(politician.value?.offices))
// 手機版頁首正中間顯示姓名＋小字現任職稱（X 式）
const { setPerson, setPageCrumbs, setPersonCrumbs } = useMobileHeader()
// 左欄與頁首麵包屑跟著目前的年度分頁換屆（規則與退路在 lib/person-election-view.ts）；開關關著時固定最新一屆。
// 結構化資料的麵包屑（上面的 breadcrumbs）仍以最新一屆為準，不隨分頁變
const viewed = computed(() => viewedElection({
  activeKey: FOCUS_ON ? activeTab.value : '',
  electionParam: urlReady.value ? route.query.election : undefined,
  tabs: yearTabList.value,
  records: politician.value?.elections ?? [],
  latest: primaryRecord.value,
}))
const viewLevels = computed(() => levelTypesOfElection(viewed.value ? getElectionById(viewed.value.electionId)?.types : undefined))
const viewCrumbs = computed<BreadcrumbItem[]>(() => {
  const p = politician.value
  if (!p) return []
  const v = viewed.value
  const items: BreadcrumbItem[] = v ? candidacyCrumbs(v.record ?? { electionId: v.electionId }, getElectionById(v.electionId), new Date()) : []
  return [...items, { name: p.name }]
})
// 桌面細頁首：首頁 › 選舉名稱（連該場選舉）› 縣市 ›（鄉鎮）› 人物；職位層（#鄉鎮市長…）不放，細頁首只寫到地區
// 頁首麵包屑點上去要停在這個人的層級，不要掉回選舉頁預設的縣市長分頁（原住民區長、區代表併在鄉鎮市長、代表分頁）
const crumbLevelTab = computed(() => {
  const type = viewed.value?.record?.electionType ?? ''
  if (type === ElectionType.INDIGENOUS_DISTRICT_CHIEF) return ElectionType.TOWNSHIP_MAYOR
  if (type === ElectionType.INDIGENOUS_DISTRICT_REP) return ElectionType.REPRESENTATIVE
  return viewLevels.value.includes(type) ? type : ''
})
const crumbTo = (path?: string) => (path && crumbLevelTab.value ? `${path}?tab=${encodeURIComponent(crumbLevelTab.value)}` : path)
// 村里長多一層村里：連到鄉鎮頁、停在村里長分頁並篩到這個村里；鄉鎮定不出來就只顯示文字（手機頁首共用）
const villageCrumb = computed(() => {
  const rec = viewed.value?.record
  const village = rec?.village?.trim()
  if (!village || positionSpec(rec?.electionType ?? '')?.level !== 'village') return null
  const town = viewCrumbs.value.find(i => /\/election\/[^/]+\/[^/]+\/[^/#]+$/.test(i.path ?? ''))
  return { label: village, to: town?.path ? `${town.path}?tab=${encodeURIComponent(rec!.electionType!)}&village=${encodeURIComponent(village)}` : undefined }
})
watch([viewCrumbs, villageCrumb, crumbLevelTab], ([items, village]) => {
  if (items.length === 0) { setPageCrumbs(null); return }
  const out: { label: string; to?: string }[] = items.filter(i => !(i.path ?? '').includes('#')).map((i, k, all) => ({ label: i.name, to: k < all.length - 1 ? crumbTo(i.path) : undefined }))
  if (village) out.splice(out.length - 1, 0, village)
  setPageCrumbs(out)
}, { immediate: true })
watch([() => politician.value?.name, titles], ([name, t]) => { setPerson(name ? { name, sub: t[0] } : null) }, { immediate: true })
// 手機頁首：跟選舉頁同一種麵包屑（屆別 › 縣市 ›（鄉鎮）›（村里）› 人名）；職位層不放，鄉鎮放不下時由頁首省成「…」
watch([viewCrumbs, () => viewed.value?.record, () => politician.value?.name], ([items, rec, name]) => {
  if (!name || items.length === 0) { setPersonCrumbs(null); return }
  const out: PersonCrumb[] = []
  items.forEach((i, k) => {
    if (k === items.length - 1 || (k === items.length - 2 && positionSpec(rec?.electionType ?? ''))) return // 人名與職位層由下面接
    out.push(k === 0 ? { label: yearShort(i.name) ?? i.name, to: crumbTo(i.path) } : { label: i.name, to: crumbTo(i.path), short: i.name.replace(/[市縣]$/, ''), skip: /\/election\/[^/]+\/[^/]+\/[^/]+$/.test(i.path ?? '') })
  })
  if (villageCrumb.value) out.push(villageCrumb.value)
  out.push({ label: name })
  setPersonCrumbs(out)
}, { immediate: true })
onBeforeUnmount(() => { setPerson(null); setPageCrumbs(null); setPersonCrumbs(null) })
// 桌面延伸欄下半段（2026-11-01 小良哥）：改成「該屆的層級、縣市」，跟選舉頁同一份清單（lib/desk-level-groups.ts），
// 把這個人的層級與縣市標成選中，點下去到該屆選舉頁對應的分頁與縣市。屆別＝目前的年度分頁（上面的 viewed）
const { setPersonNav } = useDeskNav()
const deskPersonNav = computed(() => {
  const v = viewed.value
  const election = v ? getElectionById(v.electionId) : undefined
  if (!v || !election) return null
  const seg = segmentOfId(elections.value, v.electionId)
  const { type, county } = personHighlight(v.record, viewLevels.value)
  const groups = levelCountyLinkGroups(seg, type, county, viewLevels.value)
  const y = electionYearOfDate(election.electionDate)
  return { title: y ? `${y} 選舉` : '選舉', electionId: v.electionId, groups }
})
onMounted(() => setPersonNav(deskPersonNav))
onBeforeUnmount(() => setPersonNav(null))
/**
 * 「這一屆」＝還沒投票（含今天）裡最近的一屆定期改選；都投完票了（例如 2027 年）就取最近投完的那一屆。
 * 看投票日（lib/election-list.ts 的 currentElection），不看 id、不看 startDate／endDate（#344 第二階段 A）：
 * end_date 存的是投票日、新建時卻寫 12-31，id 也不保證越大越新。
 */
const thisElectionId = computed<number | null>(() => currentElection(regularElections.value, taipeiDay(Date.now()))?.id ?? null)
// 這一屆投完票了就只講結果（沒結果寫「結果待補」），跟下面參選紀錄同一個判斷（那一屆的投票日跟今天比）
const candidacy = computed(() => {
  const id = thisElectionId.value
  return candidacyBadge(politician.value?.elections, id, id != null && isElectionPast(id))
})
/** 側欄的現職：資料庫那欄若跟算出來的職稱講同一件事就不重複列 */
const otherCurrentPosition = computed(() => {
  const v = politician.value?.currentPosition
  if (!v) return undefined
  return titles.value.some((t) => t === v || v.includes(t)) ? undefined : v
})
/**
 * 標題與摘要裡的身份：先用職稱；沒有職稱但這一屆有參選就寫「2026 台南市長候選人」——
 * 那是參選狀況，不是職稱，所以一定帶「候選人」兩個字，不會被當成現任。都沒有就只有人名。
 */
// 這一屆的號次（中選會抽籤後才有）：姓名旁的徽章、標題與摘要都用；沒有就一律不顯示
const ballot = computed(() => ballotNoOfElection(politician.value?.elections, thisElectionId.value))
const identity = computed(() => titles.value.join('、') || (candidacy.value?.running ? `${candidacy.value.what}候選人` : ''))
// 標題用字：這一屆還沒投票且沒退選／落選才用參選職位；否則 headWhat 空字串，標題維持現職格式
const headInput = computed(() => {
  const id = thisElectionId.value
  const running = !!candidacy.value?.running && id != null && !isElectionPast(id)
  return {
    name: politician.value?.name ?? '',
    ballot: ballot.value,
    identity: identity.value,
    headWhat: running ? candidacyHeadWhat(politician.value?.elections?.find((e) => e.electionId === id)) : '',
  }
})
const jobTitles = computed(() => [...titles.value, ...(otherCurrentPosition.value ? [otherCurrentPosition.value] : [])])

// 當屆（定期改選裡投票日最新的一屆）那一組的標題寫「{年} 政見與公報」（維護者 2026-11-22）；往屆照舊「{屆別}承諾」；只有當屆一組時也印這個標題（維護者 2026-11-22，往屆並存才印的規則不動）。年份取投票日，不寫死 2026
const campaignGroups = computed(() => groupPoliciesByElection(campaignPledges.value, '承諾', pledgeElectionGroups.value.map(g => g.electionId).filter((id): id is number => id !== null))
  .map((g) => {
    const year = g.electionId !== null && g.electionId === latestElectionId.value ? getElectionById(g.electionId)?.electionDate?.slice(0, 4) : undefined
    return year ? { ...g, label: `${year} 政見與公報` } : g
  }))
const historyGroups = computed(() => groupPoliciesByElection(shownHistorical.value, '政見', electedElectionGroups.value.map(g => g.electionId).filter((id): id is number => id !== null)))

usePageHead({
  type: 'article',
  // firebase.json 把 /politician/** rewrite 到殼檔回 200，不存在的 id 也會是 200；確定沒資料就標 noindex 免得被當 soft 404 收錄
  noindex: () => !loading.value && !politicianLoading.value && !politician.value,
  // #975：本人沒有照片時不讓搜尋引擎收這頁的圖（頁面下方有別人的照片，會被當成本人的）；本人有照片不加
  noimageindex: () => shouldNoImageIndex(politician.value),
  markdown: () => !!politician.value, // 本頁網址加 .md ＝ Markdown 版（lib/md/politician.ts，由 Worker 現場產生）
  // 分享圖（#461）：本人照片（公開 https 網址才用，簽名網址、內網、svg 都不用），沒有就站內預設圖
  image: () => politician.value ? personShareImage(politician.value.avatarUrl, politician.value.name) : undefined,
  // 標題與摘要用 identity（現任職稱優先，其次這一屆的參選），不用 position——
  // position 是最近一筆參選紀錄，落選的人也會有，拿來當標題等於對外宣稱他是現任（2026-10-04）
  // 有號次就帶「（2 號）」：選前「某某 號次」是高搜尋量的詞（#460）
  // 這一屆有在選（還沒投票、沒退選）：標題寫「2026 新竹縣長候選人政見」，不再只寫現職（2026-11-16 流量體檢，lib/person-head.ts）
  title: () => politician.value ? (yearHeadTitle.value || personHeadTitle(headInput.value)) : undefined,
  description: () => politician.value
    ? personHeadDescription({
        ...headInput.value,
        party: politician.value.party,
        region: politician.value.region,
        slogan: politician.value.slogan,
        bio: politician.value.bio,
        policyCount: campaignPledges.value.length + historicalPolicies.value.length,
        policyTitles: [...campaignPledges.value, ...historicalPolicies.value].map((p) => p.title),
        trackingText: personTrackingText(campaignPledges.value.length, historicalPolicies.value.length),
      })
    : undefined,
  // 2026-09-23：給搜尋引擎與 AI 讀的結構化資料；政見清單放 subjectOf，每筆帶固定網址，AI 轉述時才引得回來
  jsonLd: () => politician.value ? {
    '@context': 'https://schema.org',
    '@type': 'Person',
    name: politician.value.name,
    url: `${SITE_URL}/politician/${politician.value.id}`,
    ...(publicImageUrl(politician.value.avatarUrl) ? { image: publicImageUrl(politician.value.avatarUrl) } : {}),
    // jobTitle 是「現在的職稱」：現任公職（算出來的）＋資料庫登錄的現職（黨職之類），沒有就不給這個欄位
    ...(jobTitles.value.length ? { jobTitle: jobTitles.value } : {}),
    ...(politician.value.party ? { affiliation: { '@type': 'Organization', name: politician.value.party } } : {}),
    ...(politician.value.region ? { homeLocation: { '@type': 'Place', name: politician.value.region } } : {}),
    subjectOf: campaignPledges.value.slice(0, 30).map((p) => ({
      '@type': 'CreativeWork',
      additionalType: '競選承諾',
      name: p.title,
      url: `${SITE_URL}/policy/${p.id}`,
      ...(p.sourceUrl ? { citation: p.sourceUrl } : {}),
    })),
    publisher: PUBLISHER_LD,
    license: DATA_LICENSE_URL,
  } : undefined,
  breadcrumbs: () => breadcrumbs.value,
})
</script>

<template>
  <div v-if="politician" class="bg-slate-50 min-h-screen">
    <Hero auto-height title-tag="div">
      <template #icon><User :size="400" class="text-violet-500" /></template>
      <template #title>
        <div class="flex flex-col md:flex-row gap-8 items-start">
          <div class="relative">
            <Avatar :src="politician.avatarUrl" :name="politician.name" size="2xl" class="border-4 border-white shadow-xl" />
            <PartyBadge :party="politician.party" :size="8" class="absolute bottom-2 right-2 shadow-md" />
            <span v-if="ballot" class="absolute top-2 left-2 w-8 h-8 rounded-full bg-navy-900 text-white border-2 border-white shadow-md flex items-center justify-center text-sm font-bold" :title="`號次 ${ballot}`" :aria-label="`號次 ${ballot}`" data-testid="hero-cand-no">{{ ballot }}</span>
            <!-- Avatar search button - always visible -->
            <button
              v-if="!lookup.avatar.result"
              @click="requestLookup('avatar')"
              :disabled="lookup.avatar.loading"
              class="absolute -bottom-2 left-1/2 -translate-x-1/2 text-xs px-2 py-1 bg-white/90 hover:bg-white text-slate-700 rounded-full transition-all flex items-center gap-1 shadow-lg"
            >
              <Loader2 v-if="lookup.avatar.loading" :size="10" class="animate-spin" />
              <Camera v-else :size="10" />
              {{ lookup.avatar.loading ? '...' : '照片更新' }}
            </button>
            <span
              v-if="lookup.avatar.result"
              class="absolute -bottom-2 left-1/2 -translate-x-1/2 text-xs px-2 py-1 bg-emerald-500 text-white rounded-full flex items-center gap-1 shadow-lg"
            >
              <CheckCircle :size="10" />
              已排入
            </span>
          </div>
          <div class="flex-1">
            <div class="flex flex-wrap items-center gap-3 mb-2">
              <h1 class="text-4xl font-bold text-white">{{ politician.name }}</h1>
              <!-- 職稱：現任公職，可以有多個；沒有就一顆都不出（2026-10-04 維護者：職稱跟參選狀況分開） -->
              <span
                v-for="title in titles"
                :key="title"
                class="bg-white/20 px-3 py-1 rounded-full text-sm font-medium backdrop-blur-sm flex items-center gap-1"
              ><Briefcase :size="14" /> {{ title }}</span>
              <!-- 參選狀況：這一屆那一筆，跟職稱是兩回事，所以用不同顏色 -->
              <span
                v-if="candidacy"
                class="bg-amber-400/90 text-navy-900 px-3 py-1 rounded-full text-sm font-bold flex items-center gap-1"
              ><Vote :size="14" /> {{ candidacy.label }}</span>
              <span class="bg-white/20 px-3 py-1 rounded-full text-sm font-medium backdrop-blur-sm flex items-center gap-1"><MapPin :size="14" /> {{ politician.region }}</span>
              <span v-if="politician.birthYear" class="bg-white/20 px-3 py-1 rounded-full text-sm font-medium backdrop-blur-sm">
                {{ politician.birthYear }} 年生 ({{ new Date().getFullYear() - politician.birthYear }} 歲)
              </span>
              <span v-if="politician.possibleDuplicateOf?.length" class="bg-amber-100 text-amber-900 px-3 py-1 rounded-full text-sm font-medium">疑似同人，待補生年</span>
            </div>

            <h2 v-if="politician.slogan" class="text-xl md:text-2xl font-bold text-amber-400 mb-4 italic">"{{ politician.slogan }}"</h2>

            <!-- Bio display -->
            <div class="max-w-2xl">
              <p v-if="politician.bio" class="text-violet-100 leading-relaxed mb-6 text-lg">{{ shortUrlsIn(politician.bio) }}</p>
              <p v-else class="text-violet-200 mb-4 text-sm opacity-75">暫無簡介</p>
            </div>
          </div>
        </div>
      </template>
      <template #actions>
        <div class="flex flex-wrap items-center gap-2 sm:gap-3">
          <!-- 本頁的 Markdown 版（網址加 .md，Worker 現場產生）：開共用抽屜預覽，從抽屜複製給 AI、丟進 NotebookLM -->
          <button type="button" :class="[HERO_ACTION_BASE, HERO_ACTION_SIZE, HERO_ACTION_IDLE]" data-testid="hero-markdown" @click="openMarkdown">.md 摘要</button>
        </div>
      </template>
    </Hero>
    <MdDrawer :pick="mdPick" @close="mdPick = null" />

    <div class="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-8">
      <!-- 首長的上任／接任一行字；前端開關 VITE_OFFICE_HANDOVER 沒開就不畫、不發請求 -->
      <OfficeHandover :politician-id="politician.id" />
      <div class="text-left group/sw" ref="swipeEl" data-testid="swipe-area">
        <div>
          <!-- 四個分頁在手機上會被擠成直排（2026-09-20 截圖）：手機不放同選區的數字與圖示、縮內距，標籤用短字（承諾／政見／基本資料／候選人）。
               年度多到一排放不下就換行，不橫向捲、不切掉分頁 -->
          <div data-chrome-follow data-testid="profile-tabs" class="flex flex-wrap gap-y-2 border-b border-slate-200 mb-6 max-md:sticky max-md:top-14 max-md:z-30 max-md:-mx-4 max-md:px-4 max-md:bg-slate-50">
            <template v-if="FOCUS_ON">
              <button v-for="t in yearPanels" :key="t.tab.key" type="button" data-testid="year-tab" :aria-pressed="activeTab === t.tab.key" @click="activeTab = t.tab.key" :class="`${TAB_BASE} gap-1 sm:gap-2 ${activeTab === t.tab.key ? 'text-violet-600' : 'text-slate-400 hover:text-slate-600'}`">
                {{ t.tab.label }}<span class="bg-violet-100 text-violet-700 px-1.5 sm:px-2 py-0.5 rounded-full text-xs">{{ t.group.policies.length }}</span>
                <div v-if="activeTab === t.tab.key" class="absolute bottom-0 left-0 w-full h-1 bg-violet-600 rounded-t-full"></div>
              </button>
            </template>
            <button v-if="!FOCUS_ON" @click="activeTab = 'campaign'" :class="`${TAB_BASE} gap-1.5 sm:gap-2 ${activeTab === 'campaign' ? 'text-violet-600' : 'text-slate-400 hover:text-slate-600'}`">
              <Megaphone :size="18" class="hidden sm:block" /><span class="sm:hidden">承諾</span><span class="hidden sm:inline">承諾</span><span class="hidden sm:inline bg-violet-100 text-violet-700 px-2 py-0.5 rounded-full text-xs ml-1">{{ campaignPledges.length }}</span>
              <div v-if="activeTab === 'campaign'" class="absolute bottom-0 left-0 w-full h-1 bg-violet-600 rounded-t-full"></div>
            </button>
            <button v-if="!FOCUS_ON" @click="activeTab = 'history'" :class="`${TAB_BASE} gap-1.5 sm:gap-2 ${activeTab === 'history' ? 'text-blue-600' : 'text-slate-400 hover:text-slate-600'}`">
              <CheckCircle2 :size="18" class="hidden sm:block" /><span class="sm:hidden">政見</span><span class="hidden sm:inline">政見</span><span class="hidden sm:inline bg-blue-100 text-blue-700 px-2 py-0.5 rounded-full text-xs ml-1">{{ historicalPolicies.length }}</span>
              <div v-if="activeTab === 'history'" class="absolute bottom-0 left-0 w-full h-1 bg-blue-600 rounded-t-full"></div>
            </button>
            <button @click="activeTab = 'profile'" :class="`${TAB_BASE} gap-1.5 sm:gap-2 ${activeTab === 'profile' ? 'text-emerald-600' : 'text-slate-400 hover:text-slate-600'}`">
              <User :size="18" class="hidden sm:block" /><span class="sm:hidden">基本資料</span><span class="hidden sm:inline">基本資料</span>
              <div v-if="activeTab === 'profile'" class="absolute bottom-0 left-0 w-full h-1 bg-emerald-600 rounded-t-full"></div>
            </button>
            <!-- 同選區候選人（2026-09-30 維護者：獨立成第四個分頁）；沒有同選區的人就不出現 -->
            <button v-if="peers.length > 0" @click="activeTab = 'peers'" :class="`${TAB_BASE} gap-1.5 sm:gap-2 ${activeTab === 'peers' ? 'text-amber-600' : 'text-slate-400 hover:text-slate-600'}`">
              <Users :size="18" class="hidden sm:block" /><span class="sm:hidden">候選人</span><span class="hidden sm:inline">同選區候選人</span><span class="hidden sm:inline bg-amber-100 text-amber-700 px-2 py-0.5 rounded-full text-xs ml-1">{{ peers.length }}</span>
              <div v-if="activeTab === 'peers'" class="absolute bottom-0 left-0 w-full h-1 bg-amber-500 rounded-t-full"></div>
            </button>
          </div>
          <p v-if="yearNotice" class="-mt-3 mb-4 text-sm text-amber-700" data-testid="focus-notice">{{ yearNotice }}</p>
          <div v-if="!FOCUS_ON && peersFailed" class="mb-4" data-testid="peers-error"><LoadError inline message="同選區候選人暫時讀不到" @retry="refreshPeers" /></div>
          <div class="relative">
            <!-- 年度分頁全部畫出來用 v-show 切換：非作用中的年度 HTML 裡仍有政見連結 -->
            <PoliticianYearPanel
              v-for="t in yearPanels"
              v-show="activeTab === t.tab.key"
              :key="t.tab.key"
              :class="panelClass(t.tab.key)"
              data-testid="profile-panel-year"
              :tab="t.tab"
              :tabs="yearTabList"
              :heading="t.heading"
              :policies="t.group.policies"
              :politician="politician"
              :lookup-state="groupLookupState(t.group, t.scope)"
              :lookup-label="groupLookupLabel(t.group, t.scope)"
              @lookup="requestGroupLookup(t.group, t.scope)"
            >
              <!-- 他那一屆的同選區候選人：沒有那一屆的參選紀錄、或沒有別人就整段不出現 -->
              <ElectionPeersSection v-if="t.peerRecord && t.peers.length > 0" class="mt-10" :record="t.peerRecord" :peers="t.peers" :title="t.peerTitle" />
              <div v-if="peersFailed && activeTab === t.tab.key" class="mt-6" data-testid="peers-error"><LoadError inline message="同選區候選人暫時讀不到" @retry="refreshPeers" /></div>
            </PoliticianYearPanel>
            <div v-if="!FOCUS_ON && tabSeen.campaign" v-show="activeTab === 'campaign'" :class="['space-y-6', panelClass('campaign')]" data-testid="profile-panel-campaign">
              <template v-if="campaignPledges.length > 0">
                <div class="flex justify-end -mt-2">
                  <div class="inline-flex bg-slate-100 p-1 rounded-lg">
                    <button @click="setCampaignView('cards')" :class="`px-3 py-1.5 rounded-md text-xs font-bold flex items-center gap-1 transition-all ${campaignView === 'cards' ? 'bg-white text-navy-900 shadow-sm' : 'text-slate-500 hover:text-slate-700'}`" title="卡片"><LayoutGrid :size="14" />卡片</button>
                    <button @click="setCampaignView('table')" :class="`px-3 py-1.5 rounded-md text-xs font-bold flex items-center gap-1 transition-all ${campaignView === 'table' ? 'bg-white text-navy-900 shadow-sm' : 'text-slate-500 hover:text-slate-700'}`" title="表格"><Table2 :size="14" />表格</button>
                  </div>
                </div>
                <div v-if="campaignView === 'table'" class="space-y-8">
                  <div v-for="group in campaignGroups.filter(x => x.policies.length > 0)" :key="group.key">
                    <h3 v-if="group.label" class="text-sm font-black text-slate-400 uppercase tracking-wider mb-3">{{ group.label }}</h3>
                    <PolicyTable :policies="group.policies" />
                  </div>
                </div>
                <div v-else class="space-y-8">
                  <div v-for="group in campaignGroups" :key="group.key">
                    <h3 v-if="group.label" class="text-sm font-black text-slate-400 uppercase tracking-wider mb-4">{{ group.label }}</h3>
                    <div class="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-6">
                      <PolicyCard v-for="policy in group.policies" :key="policy.id" :policy="policy" :politician="politician" :show-politician="false" :show-status="false" />
                      <AiLookupCard :state="groupLookupState(group, 'pledge')" :label="groupLookupLabel(group, 'pledge')" hint="查有出處的資料" @click="requestGroupLookup(group, 'pledge')" />
                    </div>
                  </div>
                </div>
                <!-- 已有資料也能再查：卡片檢視是格線最後一張動作卡，表格檢視用小按鈕 -->
                <AiLookupInline v-if="campaignView === 'table' && pledgeElectionGroups.length > 0" :state="groupLookupState(pledgeElectionGroups[0], 'pledge')" :label="groupLookupLabel(pledgeElectionGroups[0], 'pledge')" @click="requestGroupLookup(pledgeElectionGroups[0], 'pledge')" />
                <AiLookupInline v-else-if="campaignView === 'table'" :state="lookup.campaign" label="請 AI 補充最新的承諾" @click="requestLookup('campaign')" />
              </template>
              <template v-else-if="pledgeElectionGroups.length > 0">
                <p class="text-slate-500">該候選人尚未發布承諾。</p>
                <div class="space-y-8">
                  <div v-for="g in campaignGroups" :key="g.key">
                    <h3 v-if="g.label" class="text-sm font-black text-slate-400 uppercase tracking-wider mb-4">{{ g.label }}</h3>
                    <div class="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-6">
                      <AiLookupCard :state="groupLookupState(g, 'pledge')" :label="groupLookupLabel(g, 'pledge')" hint="查有出處的資料" @click="requestGroupLookup(g, 'pledge')" />
                    </div>
                  </div>
                </div>
              </template>
              <div v-else class="bg-white p-12 text-center rounded-xl border border-dashed border-slate-300">
                <Search :size="48" class="mx-auto mb-4 text-slate-300" />
                <p class="text-slate-500 mb-6">該候選人尚未發布承諾。</p>

                <!-- AI Search Button -->
                <button
                  v-if="!lookup.campaign.result"
                  @click="requestLookup('campaign')"
                  :disabled="lookup.campaign.loading"
                  :class="[
                    'px-6 py-3 rounded-xl font-bold transition-all flex items-center gap-2 mx-auto',
                    lookup.campaign.error
                      ? 'bg-red-100 text-red-700 hover:bg-red-200'
                      : 'bg-violet-600 hover:bg-violet-700 text-white shadow-lg shadow-violet-500/20'
                  ]"
                >
                  <Loader2 v-if="lookup.campaign.loading" :size="20" class="animate-spin" />
                  <Sparkles v-else :size="20" />
                  {{ lookup.campaign.loading ? '送出中…' : lookup.campaign.error ? '重試' : '請 AI 幫忙查承諾' }}
                </button>

                <!-- Success State -->
                <div v-if="lookup.campaign.result" class="bg-emerald-50 border border-emerald-200 rounded-xl p-4 mt-4 max-w-md mx-auto" data-testid="request-task-done">
                  <div class="flex items-center gap-2 text-emerald-700 font-bold mb-2">
                    <CheckCircle :size="20" />
                    {{ requestTaskHeading(lookup.campaign.result!) }}
                  </div>
                  <p class="text-sm text-emerald-600">{{ requestTaskMessage(lookup.campaign.result) }}</p>
                  <RouterLink :to="BOARD_PATH" class="inline-block mt-2 text-sm font-bold text-emerald-800 underline underline-offset-2">到任務看板看進度</RouterLink>
                </div>

                <!-- Error Message -->
                <p v-if="lookup.campaign.error && !lookup.campaign.result" class="text-red-500 text-sm mt-3">{{ lookup.campaign.error }}</p>
              </div>
            </div>
            <!-- 只在「政見」分頁出現；原本是 v-else，切到「基本資料」時也會跟著出來（2026-09-20） -->
            <div v-if="!FOCUS_ON && tabSeen.history" v-show="activeTab === 'history'" :class="['space-y-6', panelClass('history')]" data-testid="profile-panel-history">
              <template v-if="historicalPolicies.length > 0">
                <div v-if="sourceCounts.pledge > 0 && sourceCounts.term > 0" class="flex flex-wrap gap-2" role="group" aria-label="來源" data-testid="history-source-filter">
                  <button v-for="f in SOURCE_FILTERS" :key="f.key" type="button" :aria-pressed="sourceFilter === f.key" @click="sourceFilter = f.key"
                    :class="['px-3 py-1.5 rounded-full text-sm font-bold border transition-colors', sourceFilter === f.key ? 'bg-navy-900 text-white border-navy-900' : 'bg-white text-slate-600 border-slate-200 hover:border-slate-400']">
                    {{ f.label }} <span class="tabular-nums opacity-70">{{ sourceCounts[f.key] }}</span>
                  </button>
                </div>
                <div class="space-y-8">
                  <div v-for="group in historyGroups" :key="group.key">
                    <h3 v-if="group.label" class="text-sm font-black text-slate-400 uppercase tracking-wider mb-4">{{ group.label }}</h3>
                    <div class="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-6">
                      <PolicyCard v-for="policy in group.policies" :key="policy.id" :policy="policy" :politician="politician" :show-politician="false" />
                      <AiLookupCard v-if="electedIn(group.electionId)" :state="groupLookupState(group, 'tenure')" :label="groupLookupLabel(group, 'tenure')" hint="查有出處的資料" @click="requestGroupLookup(group, 'tenure')" />
                    </div>
                  </div>
                </div>
              </template>
              <template v-else-if="electedElectionGroups.length > 0">
                <p class="text-slate-500">該候選人沒有政見的追蹤紀錄。</p>
                <div class="space-y-8">
                  <div v-for="g in historyGroups" :key="g.key">
                    <h3 v-if="g.label" class="text-sm font-black text-slate-400 uppercase tracking-wider mb-4">{{ g.label }}</h3>
                    <div class="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-6">
                      <AiLookupCard :state="groupLookupState(g, 'tenure')" :label="groupLookupLabel(g, 'tenure')" hint="查有出處的資料" @click="requestGroupLookup(g, 'tenure')" />
                    </div>
                  </div>
                </div>
              </template>
              <div v-else class="bg-white p-12 text-center rounded-xl border border-dashed border-slate-300" data-testid="history-no-elected">
                <FileText :size="48" class="mx-auto mb-4 text-slate-300" />
                <p class="text-slate-500">沒有當選紀錄，沒有政見可追蹤。</p>
              </div>
            </div>
            <!-- 基本資料：原本的右側欄（政黨、選區、參選紀錄、現職、經歷、學歷、請 AI 幫忙查），2026-09-20 改成分頁。
                 用 v-show 不用 v-if：預渲染的 HTML 要有這一段，否則沒政見的人物頁 <main> 不到 120 字，
                 postbuild 的空殼檢查會把 14,137 頁擋下（#107 上線時建置紅在這裡） -->
            <div v-show="activeTab === 'profile'" :class="panelClass('profile')">
              <div class="bg-white p-6 rounded-xl border border-slate-200 shadow-sm">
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

                <!-- Election participation -->
                <div v-if="politician.elections?.length" class="pt-4 border-t border-slate-100">
                  <h4 class="text-xs font-bold text-slate-400 uppercase tracking-wider mb-3">參選紀錄</h4>
                  <div class="space-y-2">
                    <div
                      v-for="elec in politician.elections"
                      :key="elec.electionId"
                      :class="['flex items-center justify-between p-2 rounded-lg text-sm border', getCandidateStatusColor(elec)]"
                    >
                      <div class="flex items-center gap-2">
                        <Vote :size="14" />
                        <span class="font-medium">{{ getElectionYear(elec.electionId) }} {{ elec.position }}<span v-if="ballotLabel(elec.candNo)" class="ml-1 text-slate-500">（{{ ballotLabel(elec.candNo) }}）</span></span>
                      </div>
                      <span v-if="getCandidateStatusLabel(elec)" class="text-xs">
                        {{ getCandidateStatusLabel(elec) }}
                      </span>
                    </div>
                  </div>
                </div>

                <!-- 現任職稱：民選公職由 politician_offices 算出來（可多個），加上資料庫登錄的現職（黨職之類） -->
                <div v-if="titles.length || otherCurrentPosition" class="pt-4 border-t border-slate-100">
                  <h4 class="text-xs font-bold text-slate-400 uppercase tracking-wider mb-3">現任職稱</h4>
                  <p v-for="title in titles" :key="title" class="text-navy-900 font-medium flex items-center gap-2"><Briefcase :size="16" class="text-slate-400" />{{ title }}</p>
                  <p v-if="otherCurrentPosition" class="text-navy-900 font-medium flex items-center gap-2"><Briefcase :size="16" class="text-slate-400" />{{ otherCurrentPosition }}</p>
                </div>

                <!-- 卸任的公職：任期表（#345 後續）。轉任的卸任日是推定的（新任期就任前一天），標「推定」；有出處的附連結 -->
                <div v-if="pastTermList.length" class="pt-4 border-t border-slate-100">
                  <h4 class="text-xs font-bold text-slate-400 uppercase tracking-wider mb-3">卸任的公職</h4>
                  <ul class="space-y-2">
                    <li v-for="t in pastTermList" :key="t.key" class="text-sm text-slate-600">
                      <span class="font-medium text-navy-900">{{ t.title }}</span>
                      <span class="ml-1">{{ t.period }}</span>
                      <span v-if="t.reason" class="ml-1 text-slate-500">（{{ t.reason }}）</span>
                      <span
                        v-if="t.inferred"
                        class="ml-1 text-[10px] px-1.5 py-0.5 rounded border border-amber-200 bg-amber-50 text-amber-700 font-bold"
                        title="卸任日是推定的：我國不得同時擔任兩個民選公職，記成新任期就任的前一天；查得到實際卸任日可以附出處交更正"
                      >推定</span>
                      <a v-if="t.sourceUrl" :href="t.sourceUrl" target="_blank" rel="noopener noreferrer" class="ml-1 text-blue-600 hover:underline">出處</a>
                    </li>
                  </ul>
                </div>

                <div class="pt-4 border-t border-slate-100">
                  <h3 class="font-bold text-navy-900 mb-4 flex items-center gap-2"><Briefcase class="text-slate-400" :size="18" /> 經歷</h3>
                  <ul class="space-y-3">
                    <template v-if="politician.experience?.length">
                      <li v-for="(exp, i) in politician.experience" :key="i" class="text-sm text-slate-600 pl-4 border-l-2 border-slate-200">{{ exp }}</li>
                    </template>
                    <li v-else class="text-slate-400 text-sm">暫無資料</li>
                  </ul>
                </div>

                <div class="pt-4 border-t border-slate-100">
                  <h3 class="font-bold text-navy-900 mb-4 flex items-center gap-2"><GraduationCap class="text-slate-400" :size="18" /> 學歷</h3>
                  <div v-if="politician.educationLevel" class="mb-4 bg-violet-50 p-3 rounded-lg border border-violet-100">
                    <p class="text-[10px] font-bold text-violet-400 uppercase tracking-wider mb-1">最高學歷</p>
                    <p class="text-violet-700 font-bold">{{ politician.educationLevel }}</p>
                  </div>
                  <ul class="space-y-3">

                    <template v-if="politician.education?.length">
                      <li v-for="(edu, i) in politician.education" :key="i" class="text-sm text-slate-600 pl-4 border-l-2 border-slate-200">{{ edu }}</li>
                    </template>
                    <li v-else class="text-slate-400 text-sm">暫無資料</li>
                  </ul>
                </div>

                <!-- AI Lookup Section - Always visible（動作列那顆會捲到這裡） -->
                <div :id="AI_LOOKUP_SECTION_ID" class="pt-4 border-t border-slate-100 scroll-mt-24">
                  <h3 class="font-bold text-navy-900 mb-4 flex items-center gap-2"><Sparkles class="text-violet-500" :size="18" /> 請 AI 幫忙查</h3>
                  <div class="grid grid-cols-1 sm:grid-cols-2 gap-4">
                    <AiLookupCard :state="lookup.bio" :icon="User" :label="politician.bio || politician.education?.length || politician.experience?.length ? '請 AI 補充最新的簡介／學經歷' : '請 AI 查簡介／學經歷'" hint="查有出處的簡介與學經歷" @click="requestLookup('bio')" />
                    <AiLookupCard :state="lookup.avatar" :icon="Camera" :label="politician.avatarUrl ? '更新正確或新的照片' : '請 AI 找照片'" hint="找官方或新聞用的正確照片" @click="requestLookup('avatar')" />
                  </div>
                </div>
              </div>
            </div>
              <!-- 資料來源與查核履歷（年度分頁版）：整份、不分年度，只放在基本資料最下面 -->
              <div v-if="FOCUS_ON && historyFor === politician.id" class="mt-8" data-testid="profile-history"><HistoryPanel target="politician" :id="politician.id" title="資料來源與查核履歷" agent-display="icon" /></div>
            </div>
            <!-- 舊分頁版的同選區候選人分頁：用 v-show，非作用中時 HTML 裡仍有每個人的 <a href>（爬蟲走得到） -->
            <div v-if="primaryRecord && peers.length > 0" v-show="activeTab === 'peers'" :class="panelClass('peers')">
              <ElectionPeersSection :record="primaryRecord" :peers="peers" :title="peerDistrict" />
            </div>
          </div>

          <!-- 舊分頁版的資料來源與查核履歷：這個人的資料被誰查過、誰驗過（只在「承諾」「政見」兩個分頁顯示；用 v-show 保留預渲染內容） -->
          <div v-if="!FOCUS_ON" v-show="activeTab === 'campaign' || activeTab === 'history'" class="mt-8"><HistoryPanel target="politician" :id="politician.id" title="資料來源與查核履歷" agent-display="icon" /></div>
        </div>

      </div>
    </div>
  </div>
  
  <!-- Loading state -->
  <div v-else-if="loading || politicianLoading" class="bg-slate-50 min-h-screen flex items-center justify-center">
    <div class="text-center">
      <Loader2 :size="48" class="mx-auto mb-4 text-violet-500 animate-spin" />
      <p class="text-slate-500">載入中...</p>
    </div>
  </div>

  <!-- 資料拿不到（不是不存在）：給重試，別冒充「找不到」 -->
  <LoadError v-else-if="error" />

  <!-- Not found state -->
  <div v-else class="bg-slate-50 min-h-screen flex items-center justify-center">
    <div class="text-center">
      <User :size="64" class="mx-auto mb-4 text-slate-300" />
      <h2 class="text-2xl font-bold text-navy-900 mb-2">找不到候選人</h2>
      <p class="text-slate-500">請確認網址是否正確，或候選人資料尚未建立。</p>
      <button @click="router.push('/')" class="mt-6 text-violet-600 hover:text-violet-800 font-medium flex items-center gap-1 justify-center mx-auto">
        <ChevronLeft :size="18" /> 返回首頁
      </button>
    </div>
  </div>
</template>

