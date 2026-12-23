import { displayCurrentPosition, participationLabel } from '../lib/participation-label'
import { isRegionLoaded } from '../lib/policy-region'
import { electionArea } from '../lib/election-area'
import { computed, ref, shallowRef } from 'vue'
import { supabasePublic as supabase } from '../lib/supabase'
import type {
  Election, Politician, Policy, Discussion, TrackingLog, PoliticianElectionData,
  RegionStats, ElectoralDistrictArea, VerificationSource,
  RawElection, RawPolitician, RawPoliticianElectionData,
  RawPolicy, RawTrackingLog, RawDiscussion, RawDiscussionComment, RawCommentReply,
  RawElectionTypeRow, Lineage, RawLineage, LineageListItem, RawLineageListRow, PolicyOrigin, PoliticianTerm, SourceRef,
} from '../types'
import { mapLineage, mapLineageSummary, mapLineageListRow, lineageToListItem } from '../lib/lineage'
import { ElectionType } from '../types'
import { chunkIds, ownersLoaded, pendingOwnerIds } from '../lib/policy-owners'
import { isClientError, isMissingFunction, isMissingRelation, withTimeoutAndRetry } from '../lib/retry'
import { bundleStaticEnabled, bundleUrl, firstAvailable, parseBundle } from '../lib/politicians-bundle'
import { fetchAllPages, type PageResponse } from '../lib/fetch-all-pages'
import { fetchKeysetAll, getKeysetPageSize } from '../lib/keyset-segments'
import { idbGet, idbPut } from '../lib/idb-cache'
import { positionsToLoad } from '../lib/election-levels'
import { electionPageLoadArgs } from '../lib/election-prefetch'
import { SPECIAL_MUNICIPALITIES } from '../lib/election-regions'
import { currentElection, taipeiDay } from '../lib/election-list'
import { findElectionBySegment, newerFirst } from '../lib/election-route'
import { RUNNING_CANDIDACY_STATUSES } from '../lib/candidate-status'
import { normalizeRegionName, regionNameVariants } from '../lib/region-name'
import { DIRECTORY_POSITION_TYPES, toDirectoryPerson, type DirectoryPerson, type RawDirectoryRow } from '../lib/township-directory'
import { mapPolicyElements } from '../lib/policy-elements'
import { mapSourceRefs, primarySourceUrl } from '../lib/sources'
import type { DirectoryGroup, DirectoryGroupSummary } from '../lib/people-directory'
import type { PartyPageData, PartySummary } from '../lib/party-pages'
import type { PartyRegistry } from '../lib/parties'
import type { Matrix as PolicyMatrix } from '../lib/md/dataset'
import type { PolicySummary } from '../lib/policy-summary'
import { peerPoolKey } from '../lib/election-peers'
import { fetchPeerPool } from '../lib/election-peers-query'
import { supabasePeerSource } from '../lib/election-peers-source'
import { countsStateFromPoliticians, rawPageHasCounts } from '../lib/policy-counts'
import { mapRegionalStat, type RawRegionalStat, type RegionalStat } from '../lib/regional-stats'
import { stageRowsFromCategory, type RegionalDataSet } from '../lib/regional-overview'
import type { IncumbentRow } from '../lib/incumbents'
import { displayElectionShortName } from '../lib/election-wording'
import { withOfficePosition } from '../lib/politician-office'

// Cache key prefix (used for in-memory tracking only, no IndexedDB)
const CACHE_KEY_PREFIX_ELECTION = 'politicians_election_'

// Global shared state
const elections = ref<Election[]>([])
// 2026-10-31：候選人／政見是整批換掉的不可變資料（要改一律整個陣列重指派），用 shallowRef 免掉幾千個物件的深層代理（手機追蹤裡 get/track 佔了 15 秒）
const politicians = shallowRef<Politician[]>([])  // 目前已載入的候選人（可能來自多個選舉）
const policies = shallowRef<Policy[]>([])
const discussions = ref<Discussion[]>([])
const categories = ref<string[]>([])
const locations = ref<string[]>([])
const regionStats = ref<RegionStats[]>([])
/** 地方基本統計（#508：人口、面積、總預算歲出、65 歲以上比例），讀 regional_stats_public 視圖 */
const officialRegionalStats = ref<RegionalStat[]>([])
const electoralDistrictAreas = ref<ElectoralDistrictArea[]>([])
/** 快照只帶了部分選舉區對應（縣市頁只嵌該縣市）：ensureDistricts 仍要撈整份 */
let districtsPartial = false
const verificationSources = ref<VerificationSource[]>([])
/** 政策脈絡（#349，視圖 lineages_full）。脈絡一覽要整份（lineagesComplete）；脈絡頁只放那一條 */
const lineages = ref<Lineage[]>([])
const lineagesComplete = ref(false)
/** 脈絡一覽的卡片（視圖 lineages_list，#675 第四期）：不帶子表，一覽頁自己從這裡讀；預渲染的快照仍帶整列 lineages（lineagesComplete） */
const lineageList = ref<LineageListItem[]>([])
const lineageListComplete = ref(false)
/**
 * 頁面資料快照的建置時間（epoch ms；沒有快照＝null）。預渲染端與客戶端 hydrate 時是同一個值，
 * 要依「今天」切畫面的頁面（選舉一覽的今後／過去）第一次渲染用它，掛載後才換成真的今天，不會 hydration mismatch。
 */
const dataAsOf = ref<number | null>(null)
const loading = ref(false)
const loaded = ref(false)
/**
 * 最近一次載入失敗的描述；null 表示沒有失敗。
 * 頁面用它區分「資料不存在」與「資料拿不到」——以前兩者都顯示「找不到」，
 * Supabase 暫時性 Gateway Timeout 或手機網路 403 時使用者沒有任何重試的路。
 */
const error = ref<string | null>(null)
const failedLoaders = new Set<() => Promise<void>>()

/** 最近一次失敗的錯誤碼與訊息（只給建置端的錯誤訊息用，畫面不顯示） */
const errorDetail = ref<string | null>(null)

function recordFailure(label: string, err: unknown, loader: () => Promise<void>): void {
  console.error(`[${label}] 載入失敗：`, err)
  error.value = `${label}載入失敗`
  const e = err as { code?: unknown; message?: unknown } | null
  errorDetail.value = `${label}：${typeof e?.code === 'string' && e.code ? e.code + ' ' : ''}${typeof e?.message === 'string' ? e.message : String(err)}`
  failedLoaders.add(loader)
}

/** 重跑所有失敗過的載入；成功的會自己把 error 清掉。 */
async function retry(): Promise<void> {
  const loaders = [...failedLoaders]
  failedLoaders.clear()
  error.value = null
  await Promise.all(loaders.map((run) => run()))
}
/**
 * 政見清單是不是「完整的一份」。
 *
 * 刻意不用 policies.value.length > 0 判斷，那會是個假的已載入：
 *   1. 預渲染的政見詳情頁只嵌那一條政見（與同一人、同一條脈絡）的切片；
 *   2. loadPolicyById 查不到就把單筆 push 進 policies。
 * 兩種情況都讓 length > 0 而清單其實不完整——列表頁會只出現一張卡片，
 * 而且因為「已經有資料了」再也不會去載，畫面看起來就是資料不見了。
 */
const policiesComplete = ref(false)
/**
 * 目前這一屆／這個縣市的參選人名單是不是撈不完整（分頁撈到上限還沒撈完）。
 *
 * 2026-10-04：選區頁的 get_politicians_by_filters 原本沒有分頁，PostgREST 回前 1000 列
 * 就靜靜截斷——高雄市 2022 的 1769 位參選人只載到 1000 位，而且那 1000 位剛好全是村里長，
 * 市長、議員、原住民區代表整個區塊不見了，畫面上沒有任何訊號。
 * 現在會分頁撈完；真的連分頁上限都撈不完時，就靠這個旗標讓畫面講一句話，而不是又少人。
 */
const politicianListIncomplete = ref(false)
/**
 * 這一屆有哪些職位在選（get_election_types 的結果）。
 *
 * 分層之後頁面不能再從「撈回來的候選人」推論這一屆有什麼職位了——全台頁刻意不撈立委，
 * 所以那一頁的候選人裡一位立委都沒有，但這一屆（2024）確實在選立委，頁面要據此
 * 告訴使用者「立委在縣市頁」。沒有這份清單就只能硬編屆別。
 */
const availableElectionTypes = ref<string[]>([])

/**
 * 縣市頁「鄉鎮市區參選人名錄」的資料（2026-10-05）。
 *
 * 跟卡片分開撈。卡片分層之後只有「這一層＋下一層」（高雄市縣市頁 128 位），
 * 但名錄要列到村里長——它是預渲染的縣市頁裡**唯一**通往那 13,338 位村里長人物頁的
 * 連結（2026-09-30 加的，當時整站內部連結只剩 28 個）。
 *
 * 所以名錄走一支只取四個欄位的輕量查詢（姓名、職位、鄉鎮、村里），
 * 每位約是完整人物物件的十分之一：高雄市 1,641 位的名錄比 128 位的卡片還省。
 */
const townshipDirectory = ref<DirectoryPerson[]>([])
/** 政見矩陣（/election/:屆/matrix，預產快取表 data_md_cache 的 _matrix 那一列）：預渲染時由建置端放進頁面快照，這樣 HTML 裡就有數字與連結（內容頁要可收錄）。沒帶＝null，頁面掛載後自己讀 */
const policyMatrix = ref<PolicyMatrix | null>(null)
/** 數據分佈頁的全台與各縣市聚合（五支視圖合計約 700 列）。預渲染時由建置端放進頁面快照；沒帶＝null，頁面掛載後 ensureRegionalData() 自己撈一次，之後切縣市都用這份 */
const regionalData = shallowRef<RegionalDataSet | null>(null)
let directoryKey = ''

/**
 * 人物一覽與政黨頁（#346 第一階段，2026-10-06）：建置端從整份名冊算好、只放進那一頁的快照。
 * 這四頁不在瀏覽器端重算（要一萬六千位的參選紀錄與任期才算得出來）；從別頁用站內連結點過來時頁面會整頁載入預渲染的那一份。
 */
const peopleIndex = ref<DirectoryGroupSummary[] | null>(null)
const peopleGroup = ref<DirectoryGroup | null>(null)
const partyList = ref<PartySummary[] | null>(null)
const partyPage = ref<PartyPageData | null>(null)
/** 現任人員頁（/incumbents）預渲染帶的首屏名單（縣市長）；沒帶＝null。整份由頁面掛載後自己讀 */
const incumbentsPreview = shallowRef<IncumbentRow[] | null>(null)

/**
 * 撈某一屆某縣市的名錄。只有縣市頁要（全台頁與鄉鎮頁不顯示名錄）。
 * 照樣走 fetchAllPages 的分頁安全網：村里長一個縣市上千位，新北市 1,785 位已經破 1000。
 */
async function loadTownshipDirectory(electionId: number, region: string): Promise<void> {
  const key = `${electionId}_${region}`
  if (directoryKey === key) return
  try {
    const { rows, truncated } = await fetchAllPages<RawDirectoryRow>(
      `名錄 ${electionId}/${region}`,
      (from, to) => withTimeoutAndRetry(`township_directory ${from}-${to}`, (signal) =>
        supabase
          .from('politician_elections')
          .select('politician_id,election_type,politicians!inner(name),regions!inner(sub_region,village)')
          .eq('election_id', electionId)
          // 「臺」「台」兩種寫法都查：PostgREST 的 .eq 沒辦法在資料庫端 replace，
          // 只查一種就是靜靜地少掉另一種寫法的人（lib/region-name.ts）
          .in('regions.region', regionNameVariants(region))
          .in('election_type', DIRECTORY_POSITION_TYPES as string[])
          // 在選的與選完的（#345：candidacy_status 一欄；退選與空值＝傳聞不算）
          .in('candidacy_status', RUNNING_CANDIDACY_STATUSES)
          .order('politician_id')
          .range(from, to)
          .abortSignal(signal)
          .throwOnError(),
      ) as unknown as Promise<PageResponse<RawDirectoryRow>>,
    )
    if (truncated) politicianListIncomplete.value = true
    townshipDirectory.value = rows
      .map(toDirectoryPerson)
      .filter((p): p is DirectoryPerson => p !== null)
    directoryKey = key
  } catch (err) {
    // 名錄撈不到不該讓整頁掛掉——卡片是這一頁的主角。但也不要假裝成空名錄：
    // 空名錄跟「這個縣市沒有鄉鎮層級參選人」看起來一樣，所以留 console 給要查的人。
    console.info(`[選舉頁] 鄉鎮市區名錄載入失敗（${electionId}/${region}）`, err)
  }
}
const loadedElections = ref<Set<number>>(new Set())  // 已載入的選舉 ID
const currentElectionId = ref<number | null>(null)  // 目前顯示的選舉 ID（切換時清空舊資料）

/** 全站統計（建置預渲染時由完整資料算出；瀏覽器端首頁再用 DB count 覆蓋）。 */
export interface DataStats {
  totalPoliticians: number | null
  politiciansByElection: Record<string, number>
  /** 全部政見的摘要（建置時算好）：首頁用它畫狀態圓餅圖與筆數，不必帶整份政見清單（#982） */
  policySummary?: PolicySummary
}
const stats = ref<DataStats>({ totalPoliticians: null, politiciansByElection: {} })

// Pagination helper to fetch all rows from a table/view (bypasses 1000 row limit)
// orderBy 是必填：超過 1000 筆的 view 若沒有排序，PostgREST 每頁順序不穩，會同一筆重複、另一筆漏掉，
// 而且不會有任何錯誤——只是卡片靜靜地少幾張。
// notRemoved：在伺服器端濾掉軟移除的列（removed_at 有值）；只有帶 removed_at 欄的視圖／表能用。
// 以前整份撈回來才在瀏覽器濾，被移除的列白白傳一遍，翻頁數也跟著被它們撐大。
export async function fetchAllRows<T = Record<string, unknown>>(tableName: string, selectStr: string, orderBy: string, opts: { notRemoved?: boolean; eq?: Record<string, string | boolean>; parallel?: number } = {}): Promise<T[]> {
  let allData: T[] = []
  let from = 0
  let to = 999
  let finished = false

  // 依 id 排序、結果帶 id 時改用「接著上一頁最後一個 id 往後讀」（keyset）：OFFSET 越後面越慢，
  // politicians_with_elections 最後一頁 6.3 秒，超過匿名角色 statement_timeout 3 秒，預渲染建置會逾時（2026-11-15 實測；keyset 同一頁 0.34 秒）。
  // opts.eq：再加等值條件（例如按縣市載入政見的 region、listed）；opts.parallel：id 切 N 段並行（lib/keyset-segments.ts），預設循序。
  const keyset = orderBy === 'id' && (selectStr === '*' || selectStr.split(',').map((s) => s.trim()).includes('id'))
  if (keyset) {
    const pageSize = getKeysetPageSize()
    return fetchKeysetAll<T & { id: unknown }>(async ({ after, gte, lt }) => {
      const { data } = await withTimeoutAndRetry(`${tableName} id>${after ?? gte ?? '-'}`, (signal) => {
        let q = opts.notRemoved ? supabase.from(tableName).select(selectStr).is('removed_at', null) : supabase.from(tableName).select(selectStr)
        for (const [col, val] of Object.entries(opts.eq ?? {})) q = q.eq(col, val)
        if (after !== null) q = q.gt('id', after)
        else if (gte !== null) q = q.gte('id', gte)
        if (lt !== null) q = q.lt('id', lt)
        return q.order('id').limit(pageSize).abortSignal(signal).throwOnError()
      })
      return (data ?? []) as unknown as (T & { id: unknown })[]
    }, opts.parallel, pageSize)
  }

  while (!finished) {
    // supabase-js 不會 reject，網路錯誤與中止都包在 error 裡回來；要 throwOnError 重試才看得到
    const { data } = await withTimeoutAndRetry(`${tableName} ${from}-${to}`, (signal) => {
      let q = opts.notRemoved ? supabase.from(tableName).select(selectStr).is('removed_at', null) : supabase.from(tableName).select(selectStr)
      for (const [col, val] of Object.entries(opts.eq ?? {})) q = q.eq(col, val)
      return q.order(orderBy).range(from, to).abortSignal(signal).throwOnError()
    })

    if (!data || data.length < 1000) finished = true

    if (data) allData.push(...(data as T[]))
    from += 1000
    to += 1000
  }
  return allData
}

// snake_case → camelCase mapping helpers

function mapElection(row: RawElection): Election {
  return {
    id: row.id,
    electionKey: row.election_key,
    ...(row.election_reason ? { electionReason: row.election_reason } : {}),
    name: row.name,
    shortName: displayElectionShortName({
      types: row.election_types || row.types || [],
      electionDate: row.election_date,
      electionReason: row.election_reason ?? undefined,
    }, row.short_name),
    startDate: row.start_date,
    endDate: row.end_date,
    electionDate: row.election_date,
    // 這次選哪些職位：直接讀 elections.election_types（#344 第二階段 A；舊的 election_types 表不再讀，第二階段 B 刪）
    types: (row.election_types || row.types || []) as ElectionType[],
    // 有值才帶（沒有投票率的選舉不多一個空欄位，預渲染快照不變）
    ...(row.turnout !== null && row.turnout !== undefined && row.turnout !== '' && Number.isFinite(Number(row.turnout)) ? { turnout: Number(row.turnout) } : {}),
  }
}

export function mapPolitician(row: RawPolitician): Politician {
  // Map elections array from the view (election-specific data)
  // 職稱由選舉別＋縣市組出來，不照抄存的 position（2026-09-25：「111年直轄市議員選舉」掛在 2026、議員被寫成市長）
  const elections: PoliticianElectionData[] = (row.elections || []).map((e: RawPoliticianElectionData) => ({
    electionId: e.electionId,
    ...(e.electionDate ? { electionDate: e.electionDate } : {}),
    position: participationLabel({ electionType: e.electionType, position: e.position, region: e.region, subRegion: e.subRegion, village: e.village }),
    slogan: e.slogan || undefined,
    electionType: e.electionType || undefined,
    regionId: e.regionId || undefined,
    region: e.region || '',
    subRegion: e.subRegion || undefined,
    village: e.village || undefined,
    candNo: e.candNo || undefined,
    sourceNote: e.sourceNote || undefined,
    candidacyStatus: e.candidacyStatus || undefined,
    // false 是有意義的值（表態不參選），不能用 || 吃掉
    withdrawnAfterFiling: typeof e.withdrawnAfterFiling === 'boolean' ? e.withdrawnAfterFiling : undefined,
    // 0 是有意義的值；舊視圖沒有這兩個鍵就不帶（＝不知道），預渲染快照也不多兩個 undefined
    ...(typeof e.pledgeCount === 'number' ? { pledgeCount: e.pledgeCount } : {}),
    ...(typeof e.policyCount === 'number' ? { policyCount: e.policyCount } : {}),
  }));

  // Get candidacyStatus from the first election (for display purposes)
  const firstElection = elections[0];
  // 人物層的職稱：最近一屆有在選的那一列組出來的；沒有參選紀錄才用人物表存的文字
  const latest = [...elections].filter(e => e.candidacyStatus !== 'withdrawn').sort(newerFirst)[0];

  return {
    id: row.id,
    mergedInto: row.merged_into || undefined,
    possibleDuplicateOf: row.possible_duplicate_of?.length ? row.possible_duplicate_of : undefined,
    name: row.name,
    party: row.party,
    status: row.status,
    electionType: row.election_type,
    position: latest?.position || row.position || '',
    currentPosition: displayCurrentPosition(row.current_position),
    // Region from view (already JOINed with regions table for backward compat)
    region: row.region || '',
    subRegion: row.sub_region || undefined,
    village: row.village || undefined,
    avatarUrl: row.avatar_url,
    slogan: row.slogan || undefined,
    bio: row.bio || undefined,
    education: row.education || undefined,
    experience: row.experience || undefined,
    electionIds: row.election_ids || [],
    birthYear: row.birth_year || undefined,
    educationLevel: row.education_level || undefined,
    candidacyStatus: firstElection?.candidacyStatus || undefined,
    sourceNote: firstElection?.sourceNote || undefined,
    // New: election-specific data array
    elections,
    // 現任公職（視圖 politicians_with_elections 從任期表 politician_offices 帶出來：已就任而且卸任日為空；#345 第二階段 A 起讀任期表，之前是舊視圖 politician_offices_derived）；職稱只能從這裡來，不要用 position 充當（2026-10-04）
    offices: (row.offices || []).map((o) => withOfficePosition({
      electionId: o.electionId,
      ...(o.electionDate ? { electionDate: o.electionDate } : {}),
      electionType: o.electionType || undefined,
      region: o.region || undefined,
      subRegion: o.subRegion || undefined,
      village: o.village || undefined,
      termEnd: o.termEnd || undefined,
    }, elections)),
  }
}

// 覆蓋為特定選舉的資料（避免顯示舊選舉的 candidacyStatus/sourceNote）
export function withElectionData(p: Politician, electionId: number): Politician {
  const currentElection = p.elections?.find(e => e.electionId === electionId)
  if (!currentElection) return p
  const electionType = currentElection.electionType || p.electionType
  return {
    ...p,
    candidacyStatus: currentElection.candidacyStatus,
    withdrawnAfterFiling: currentElection.withdrawnAfterFiling,
    candNo: currentElection.candNo,
    sourceNote: currentElection.sourceNote,
    position: currentElection.position || p.position,
    electionType,
    // 縣市長／議員／立委這一屆沒有選區就是沒有，不借人物的鄉鎮村里（2026-10-05，lib/election-area.ts）
    ...electionArea(electionType, currentElection, p),
  }
}

// Helper function to get election-specific data for a politician
function getPoliticianElectionData(
  politician: Politician,
  electionId: number
): PoliticianElectionData | undefined {
  return politician.elections?.find(e => e.electionId === electionId);
}


export function mapPolicy(row: RawPolicy): Policy {
  // 出處（#347）：讀視圖的 sources（出處表；有等級、存檔網址）。第二階段 B 起沒有舊欄位 source_url 的退路
  const sources = mapSourceRefs(row.sources)
  return {
    id: row.id,
    politicianId: row.politician_id,
    electionId: row.election_id || undefined,
    title: row.title,
    description: row.description,
    category: row.category,
    status: row.status,
    proposedDate: row.proposed_date ?? null,
    lastUpdated: row.last_updated,
    updatedAt: row.updated_at,
    sourceUrl: primarySourceUrl(sources),
    ...(sources.length > 0 ? { sources } : {}),
    progress: row.progress,
    tags: row.tags || [],
    aiAnalysis: row.ai_analysis || undefined,
    supportCount: row.support_count || undefined,
    stanceSupport: row.stance_support ?? 0,
    stanceOppose: row.stance_oppose ?? 0,
    stancePriority: row.stance_priority ?? 0,
    logs: (row.logs || []).map((l: RawTrackingLog) => ({
      id: l.id,
      date: l.date,
      event: l.event,
      description: l.description || undefined,
      ...mapLogSources(l),
    })),
    // 政見三要素（#364）：視圖沒有這一欄時是 undefined，畫面一律當成三個都未調查
    elements: mapPolicyElements(row.elements),
    // 政策脈絡（#349）：有值才帶，沒歸入脈絡、還沒標來源的政見快照不多三個空欄位
    ...(row.lineage_id ? { lineageId: row.lineage_id } : {}),
    ...(mapLineageSummary(row.lineage) ? { lineage: mapLineageSummary(row.lineage) } : {}),
    ...(isPolicyOrigin(row.origin) ? { origin: row.origin } : {}),
    // 查無公開進度（#470）：視圖的最後一欄，true 才帶（快照不長出空欄）
    ...(row.no_public_progress ? { noPublicProgress: true } : {}),
  }
}

/** 進度紀錄的出處（出處表）；沒有出處就不多欄位（快照不長出空欄） */
function mapLogSources(l: RawTrackingLog): { sourceUrl?: string; sources?: SourceRef[] } {
  const sources = mapSourceRefs(l.sources)
  if (sources.length === 0) return {}
  return { sourceUrl: primarySourceUrl(sources), sources }
}

const isPolicyOrigin = (v: unknown): v is PolicyOrigin => v === 'pledge' || v === 'policy_address' || v === 'assembly' || v === 'budget'

function mapDiscussion(row: RawDiscussion): Discussion {
  return {
    id: row.id,
    policyId: row.policy_id,
    policyTitle: row.policy_title,
    author: {

      id: row.author_id,
      name: row.author_name,
      avatarUrl: row.author_avatar_url,
    },
    title: row.title,
    content: row.content,
    likes: row.likes,
    tags: row.tags || [],
    createdAt: row.created_at,
    createdAtTs: row.created_at_ts,
    viewCount: row.view_count,
    comments: (row.comments || []).map((c: RawDiscussionComment) => ({
      id: c.id,
      author: c.author,
      content: c.content,
      likes: c.likes,
      createdAt: c.createdAt,
      replies: (c.replies || []).map((r: RawCommentReply) => ({
        id: r.id,
        author: r.author,
        content: r.content,
        likes: r.likes,
        createdAt: r.createdAt,
      })),
    })),
  }
}

let fetchAllPromise: Promise<void> | null = null

function fetchAll(): Promise<void> {
  if (loaded.value) return Promise.resolve()
  if (fetchAllPromise) return fetchAllPromise
  fetchAllPromise = fetchAllInner().finally(() => { fetchAllPromise = null })
  return fetchAllPromise
}

async function fetchAllInner() {
  loading.value = true

  try {
    // 首屏只載「每一頁都要用」的東西。
    // regions（178 KB）、electoral_district_areas（77 KB）、discussions 改成按需載入——
    // 那 255 KB 只有區域資料頁、選舉頁、討論頁會用到，
    // 卻讓每一個訪客的第一次連線都付這個成本（改之前首屏是 605 KB／9 個請求）。
    //
    // 2026-09-13 政見清單（257 KB）＋有政見的人物（91 KB）也移出去了，見 ensurePolicies。
    // 公民提問頁對這 348 KB 的全部用途是「用 id 找一個政見標題」，使用者回報載入很慢。
    const [
      electionsData,
      categoriesRes,
      locationsRes,
    ] = await Promise.all([
      // 依投票日排序（#344 第二階段 A）：新增的選舉 id 不是年份、也不保證越大越新；（同一天兩場的順序不保證，筆數遠小於 1000、只有一頁）
      fetchAllRows<RawElection>('elections', '*', 'election_date'),
      withTimeoutAndRetry('categories', (signal) => supabase.from('categories').select('name').abortSignal(signal).throwOnError()),
      withTimeoutAndRetry('locations', (signal) => supabase.from('locations').select('name').abortSignal(signal).throwOnError()),
    ])

    // Map elections（職位清單在 elections.election_types，不再另撈 election_types 表）
    elections.value = (electionsData || []).map(mapElection)
    categories.value = (categoriesRes.data || []).map(r => r.name)
    locations.value = (locationsRes.data || []).map(r => r.name)
    // 軟移除的政見不進全域 state。view 重建前沒有 removed_at 這一欄，
    // 所以「明顯錯誤可以被移除」那套機制其實過濾不掉任何東西（見 migration 20260913000001）。
    loaded.value = true
    loading.value = false

  } catch (err) {
    loading.value = false
    recordFailure('基礎資料', err, fetchAll)
  }
}


// Helper functions (same API as constants.ts)
function getElectionById(id: number): Election | undefined {
  return elections.value.find(e => e.id === id)
}

/**
 * 路由解析時預先發起選舉頁的候選人請求（2026-10-31）：不等 ElectionPage 的 chunk 載完與掛載。
 * 只在瀏覽器端呼叫（router/index.ts）；參數規則與頁面一致（lib/election-prefetch.ts），
 * 元件掛載後呼叫 loadPoliticiansByElection 會接手同一個 promise。失敗不在這裡處理——
 * 元件掛載時若已失敗會重新請求並走原本的錯誤處理。
 */
function prefetchElectionPage(params: Record<string, unknown>, globalRegion: string): void {
  const args = electionPageLoadArgs(params, seg => getElectionBySegment(seg)?.id, globalRegion)
  if (!args) return
  loadPoliticiansByElection(args.electionId, args.region, args.subRegion).catch(() => undefined)
}

/** 網址上的一段（舊三屆是 id、其他是 election_key）→ 選舉；還沒載入或找不到回 undefined */
function getElectionBySegment(segment: unknown): Election | undefined {
  return findElectionBySegment(elections.value, segment)
}

function getElectionByYear(year: number): Election | undefined {
  return elections.value.find(e => e.electionDate?.startsWith(String(year)))
}

/**
 * 「目前的選舉」（導覽列、頁尾、全站搜尋的預設）：還沒投票（含今天）裡最近的一場，都投完了就是最近投完的那場。
 * 以前用 startDate ≤ 今天 ≤ endDate，而 end_date 存的是投票日——投票隔天（2026-11-29）就找不到進行中的選舉、
 * 退回 elections[0]（依 id 排序＝2022 九合一）。改看投票日（#344；規則與測試在 lib/election-list.ts）。
 */
function getActiveElection(): Election {
  return currentElection(elections.value, taipeiDay(Date.now())) ?? elections.value[0]
}

// ------------------------------------------------------------
// 按需載入的三塊重資料。
//
// 改之前首屏是 605 KB／9 個請求，其中 255 KB（regions 178、選舉區對應 77）只有
// 區域資料頁、選舉頁會用到。每個只看政見或提問的訪客都在白付這個成本。
//
// 三個共通的形狀：冪等（promise 快取）、已經有資料就直接回（預渲染頁的切片會先塞好，
// 不要重打一次）、失敗清掉快取讓下一次能重試。
// ------------------------------------------------------------
let regionStatsPromise: Promise<void> | null = null
let officialRegionalStatsPromise: Promise<void> | null = null
let districtsPromise: Promise<void> | null = null
let discussionsPromise: Promise<void> | null = null

/** 縣市統計：區域資料頁用（178 KB） */
export function ensureRegionStats(): Promise<void> {
  if (regionStats.value.length > 0) return Promise.resolve()
  if (!regionStatsPromise) {
    regionStatsPromise = (async () => {
      // 只撈縣市和鄉鎮層級，不撈村里
      const { data } = await withTimeoutAndRetry('regions', (signal) =>
        supabase.from('regions').select('*').is('village', null).abortSignal(signal).throwOnError())
      regionStats.value = (data || []) as RegionStats[]
    })().catch((err) => { regionStatsPromise = null; recordFailure('縣市統計', err, ensureRegionStats) })
  }
  return regionStatsPromise
}

/** 地方基本統計（#508）：縣市頁、鄉鎮頁、/regional-data 用；全站一次撈完（縣市 22＋鄉鎮約 368，每個最多 4 項指標） */
export function ensureOfficialRegionalStats(): Promise<void> {
  if (officialRegionalStats.value.length > 0) return Promise.resolve()
  if (!officialRegionalStatsPromise) {
    officialRegionalStatsPromise = (async () => {
      // 縣市＋鄉鎮市區（約 390 地區）× 4 指標，上限約 1,560 筆，超過 PostgREST 1000 筆上限，要分頁（fetchAllRows，排序用 id）
      const rows = await fetchAllRows<RawRegionalStat>('regional_stats_public', '*', 'id')
      officialRegionalStats.value = rows.map(mapRegionalStat)
    })().catch((err) => { officialRegionalStatsPromise = null; recordFailure('地方基本統計', err, ensureOfficialRegionalStats) })
  }
  return officialRegionalStatsPromise
}

/** 選舉區對應表：選舉頁篩議員選區用（77 KB） */
export function ensureDistricts(): Promise<void> {
  if (electoralDistrictAreas.value.length > 0 && !districtsPartial) return Promise.resolve()
  if (!districtsPromise) {
    districtsPromise = (async () => {
      // 要分頁：2026 屆一次匯入 357 列（21 縣市），加上 2022 屆已近 700 列，
      // 再補一屆就會撞上 PostgREST 的 1000 列預設上限——而撞到的樣子是議員選區比對
      // 靜靜地對不到幾個鄉鎮，不會報錯。
      const rows = await fetchAllRows<ElectoralDistrictArea>('electoral_district_areas', '*', 'id')
      electoralDistrictAreas.value = rows
      districtsPartial = false
    })().catch((err) => { districtsPromise = null; recordFailure('選舉區對應', err, ensureDistricts) })
  }
  return districtsPromise
}

let verificationSourcesPromise: Promise<void> | null = null

/** 查證來源清單：只有 /sources 頁用 */
export function ensureVerificationSources(): Promise<void> {
  if (verificationSources.value.length > 0) return Promise.resolve()
  if (!verificationSourcesPromise) {
    verificationSourcesPromise = (async () => {
      const { data } = await withTimeoutAndRetry('verification_sources', (signal) =>
        supabase.from('verification_sources').select('*').order('sort', { ascending: true }).abortSignal(signal).throwOnError())
      verificationSources.value = (data || []) as VerificationSource[]
    })().catch((err) => { verificationSourcesPromise = null; recordFailure('查證來源', err, ensureVerificationSources) })
  }
  return verificationSourcesPromise
}

let lineagesPromise: Promise<void> | null = null

/** 政策脈絡清單（#349）：只有脈絡一覽（/analysis）要整份；脈絡頁用 loadLineageById 撈那一條 */
export function ensureLineages(): Promise<void> {
  if (lineagesComplete.value) return Promise.resolve()
  if (!lineagesPromise) {
    lineagesPromise = (async () => {
      try {
        const rows = await fetchAllRows<RawLineage>('lineages_full', '*', 'id')
        lineages.value = rows.map(mapLineage).filter((l): l is Lineage => !!l)
      } catch (err) {
        // 前端比 migration 早上線的那幾分鐘視圖還不存在：當成還沒有任何脈絡，不讓整頁變成載入失敗
        if (!isMissingRelation(err)) throw err
        lineages.value = []
      }
      lineagesComplete.value = true
    })().catch((err) => { lineagesPromise = null; recordFailure('政策脈絡', err, ensureLineages) })
  }
  return lineagesPromise
}

let lineageListPromise: Promise<void> | null = null

/**
 * 脈絡一覽的卡片（#675 第四期）：讀 lineages_list（筆數、涵蓋地方、現況階段，不帶子表 JSON）；視圖還不存在就退回舊的 lineages_full、不炸。
 * 預渲染的 /analysis 已經帶了整列 lineages（lineagesComplete），那時不用呼叫這支。
 */
export function ensureLineageList(): Promise<void> {
  if (lineageListComplete.value || lineagesComplete.value) return Promise.resolve()
  if (!lineageListPromise) {
    lineageListPromise = (async () => {
      try {
        const rows = await fetchAllRows<RawLineageListRow>('lineages_list', '*', 'id')
        lineageList.value = rows.map(mapLineageListRow).filter((l): l is LineageListItem => !!l)
      } catch (err) {
        if (!isMissingRelation(err)) throw err
        // 前端比 migration 早上線：lineages_list 還沒有，退回舊視圖；舊視圖也沒有就當還沒有任何脈絡
        try {
          const rows = await fetchAllRows<RawLineage>('lineages_full', '*', 'id')
          lineageList.value = rows.map(mapLineage).filter((l): l is Lineage => !!l).map(lineageToListItem)
        } catch (err2) {
          if (!isMissingRelation(err2)) throw err2
          lineageList.value = []
        }
      }
      lineageListComplete.value = true
    })().catch((err) => { lineageListPromise = null; recordFailure('政策脈絡', err, ensureLineageList) })
  }
  return lineageListPromise
}

/** 討論：只有討論頁用 */
export function ensureDiscussions(): Promise<void> {
  if (discussions.value.length > 0) return Promise.resolve()
  if (!discussionsPromise) {
    discussionsPromise = (async () => {
      const rows = await fetchAllRows<RawDiscussion>('discussions_full', '*', 'id')
      discussions.value = (rows || []).map(mapDiscussion)
    })().catch((err) => { discussionsPromise = null; recordFailure('討論', err, ensureDiscussions) })
  }
  return discussionsPromise
}

let policiesPromise: Promise<void> | null = null

/**
 * 每人每屆的承諾數／政見數對照（lib/policy-counts.ts）：由已載入的人物現算。
 * 數字就存在人物那一屆的參選列上（視圖 politicians_with_elections 的 elections[].pledgeCount／policyCount，
 * 每 5 分鐘由資料庫刷新），人物一到數字就在，沒有第二趟請求（2026-11-29，migration 20261129040000）。
 * 選舉頁排序的「政見數」與 SEO 描述讀這個；卡片直接讀自己的參選列。
 */
const policyCountsByElection = computed(() => countsStateFromPoliticians(politicians.value))
/** 整份政見清單載入失敗：承諾／PK 頁籤據此顯示錯誤與重試，不能掉進「尚無承諾」 */
const policiesLoadFailed = ref(false)

/**
 * 政見清單（257 KB）＋有政見的人物（91 KB）。列表頁與詳情頁要，公民提問頁不要。
 *
 * 跟另外三塊 ensure* 不同的是：這一塊的判斷不能看 length。預渲染的詳情頁會先嵌
 * 一份不完整的切片，loadPolicyById 也會把單筆塞進清單——所以用 policiesComplete
 * 這個明確的旗標，只有「真的整份載完」或「切片本身就是整份」才算。
 */
export function ensurePolicies(): Promise<void> {
  if (policiesComplete.value) return Promise.resolve()
  if (!policiesPromise) {
    policiesLoadFailed.value = false
    policiesPromise = (async () => {
      // 全台 15,000+ 位候選人不預載（選舉頁按需載入），但「有政見的那些人」一定要在，
      // 否則政見追蹤頁、首頁、AI 分析頁的卡片會被 v-if="politicians.find(…)" 整張吃掉，
      // 縣市篩選也會把每一筆政見判成不符合（lib/policy-region.ts 的 politician?.region）。
      // 兩份互不依賴，同時發；以前串行等於白付一次往返。
      const [rows] = await Promise.all([
        // id 切 16 段並行（lib/keyset-segments.ts）：15 趟循序 → 約 1～2 趟的等待
        fetchAllRows<RawPolicy>('policies_with_logs', '*', 'id', { notRemoved: true, parallel: 16 }),
        loadPoliticiansWithPolicies(),
      ])
      // 軟移除的政見不進全域 state：伺服器端已濾（notRemoved），這裡再濾一次是保險（見 migration 20260913000001）。
      // 詳情頁可能已經用 loadPolicyById 塞了幾筆進來，整份蓋過去就好（同一個來源、較新）
      policies.value = (rows || []).filter(r => !r.removed_at).map(mapPolicy)
      policiesComplete.value = true
    })().catch((err) => { policiesPromise = null; policiesLoadFailed.value = true; recordFailure('政見清單', err, ensurePolicies) })
  }
  return policiesPromise
}

/** 把一批政見併進全域清單：已有的覆蓋成較新的、沒有的接在後面（整份清單的 policiesComplete 旗標不動） */
function mergePolicies(rows: Policy[]): void {
  if (rows.length === 0) return
  const ids = new Set(rows.map(r => r.id))
  policies.value = [...policies.value.filter(p => !ids.has(p.id)), ...rows]
}

/** 政見卡片與縣市篩選需要的人物＝有政見的那些人。切選舉時這批不能被清掉。 */
function politicianIdsWithPolicies(): Set<string> {
  return new Set(policies.value.map(p => p.politicianId).filter((id): id is string => !!id))
}

/**
 * 把「有政見的人物」載進全域 state。fetchAllInner 在政見載完後呼叫。
 *
 * 走 politicians_with_policies 這個 view，不要自己撈 id 再 `id=in.(…)` 回頭查：
 * 那樣產生的網址是 2,941 字元，超過 2048／2083 的網址在行動網路代理與 WAF 上會被回 403
 * （2026-09-13 手機上實際踩到），而且人物越多網址越長，是會隨資料惡化的實作。
 *
 * 失敗只記 log 不丟出：少了這批頁面會退化成卡片出不來，但其他資料還是該顯示。
 */
/**
 * 整份「有政見的人物」。優先走一次 RPC（migration 20261130100000）：資料庫一次聚合約 1.2 秒，
 * 取代 id 切 16 段、每段各重算一次相關子查詢（合計約 14 秒資料庫工作）。
 * 函式不存在、逾時或回傳不是陣列時退回原本的分頁載入，行為與以前相同。
 */
async function fetchAllPoliticiansWithPolicies(): Promise<RawPolitician[]> {
  const sources: Array<() => Promise<RawPolitician[] | null>> = []
  // 預產檔（每小時由 GitHub Actions 產出、走儲存體 CDN）：只在瀏覽器、開關開著時試；讀不到或太舊就換下一個
  if (typeof window !== 'undefined' && bundleStaticEnabled(import.meta.env.VITE_POLITICIANS_BUNDLE_STATIC)) {
    sources.push(fetchPoliticiansBundle)
  }
  sources.push(async () => {
    try {
      const { data } = await withTimeoutAndRetry('politicians_with_policies_all', (signal) =>
        supabase.rpc('politicians_with_policies_all').abortSignal(signal).throwOnError(), { delaysMs: [], timeoutMs: 15_000 })
      if (Array.isArray(data)) return data as unknown as RawPolitician[]
      console.warn('[有政見的人物] 整批 RPC 回傳不是陣列，退回分頁載入')
    } catch (err) {
      console.warn('[有政見的人物] 整批 RPC 失敗，退回分頁載入', err)
    }
    return null
  })
  sources.push(() => fetchAllRows<RawPolitician>('politicians_with_policies', '*', 'id'))
  return firstAvailable(sources)
}

/** 讀預產檔：10 秒逾時；任何問題回 null（原因只進 console），由下一個來源接手 */
async function fetchPoliticiansBundle(): Promise<RawPolitician[] | null> {
  try {
    const now = Date.now()
    const res = await fetch(bundleUrl(import.meta.env.VITE_SUPABASE_URL as string, now), { signal: AbortSignal.timeout(10_000) })
    if (!res.ok) { console.warn(`[有政見的人物] 預產檔回 ${res.status}，改打資料庫`); return null }
    const parsed = parseBundle<RawPolitician>(await res.json(), now)
    if ('reason' in parsed) { console.warn(`[有政見的人物] 預產檔不可用（${parsed.reason}），改打資料庫`); return null }
    return parsed.data
  } catch (err) {
    console.warn('[有政見的人物] 預產檔讀取失敗，改打資料庫', err)
    return null
  }
}

async function loadPoliticiansWithPolicies(): Promise<void> {
  try {
    mergePoliticians(await fetchAllPoliticiansWithPolicies())
  } catch (err) {
    recordFailure('有政見的人物', err, loadPoliticiansWithPolicies)
  }
}

/** 一次 RPC 最多帶幾個 id：PostgREST 一次最多回 1000 列，留餘裕 */
const POLITICIAN_IDS_CHUNK = 500

/**
 * 只載這批政見的提出者（依 id 清單，分段並行）。函式還沒建（前端比 migration 早上線的空窗）就退回整批載入；
 * 其他失敗照常丟出，讓上層記進全域錯誤、可重試。
 */
async function loadPoliticiansOfPolicies(rows: RawPolicy[]): Promise<void> {
  const have = new Set(politicians.value.map(p => p.id))
  const ids = [...new Set(rows.filter(r => !r.removed_at && r.politician_id).map(r => String(r.politician_id)))].filter(id => !have.has(id))
  if (ids.length === 0) return
  const chunks: string[][] = []
  for (let i = 0; i < ids.length; i += POLITICIAN_IDS_CHUNK) chunks.push(ids.slice(i, i + POLITICIAN_IDS_CHUNK))
  try {
    const parts = await Promise.all(chunks.map((chunk, i) => withTimeoutAndRetry(`politicians_with_policies_by_ids ${i}`, (signal) =>
      supabase.rpc('politicians_with_policies_by_ids', { p_ids: chunk }).abortSignal(signal).throwOnError())))
    mergePoliticians(parts.flatMap(r => (r.data ?? []) as unknown as RawPolitician[]))
  } catch (err) {
    if (!isMissingFunction(err)) throw err
    console.warn('[政見清單] 依 id 撈人物的函式不存在，退回整批載入', err)
    await loadPoliticiansWithPolicies()
  }
}

/** 把一批人物併進全域清單，已有的不動 */
function mergePoliticians(rows: RawPolitician[]): void {
  mergeMappedPoliticians(rows.map(mapPolitician))
}

function mergeMappedPoliticians(list: readonly Politician[]): void {
  const seen = new Set(politicians.value.map(p => p.id))
  const loaded = list.filter(p => !seen.has(p.id))
  if (loaded.length > 0) politicians.value = [...politicians.value, ...loaded]
}

// ── 人物頁的同選區參選人 ──────────────────────────────────────────────────────────────
/**
 * 整個選區的參選人（鍵＝lib/election-peers.ts 的 peerPoolKey）。跟全域 politicians 分開存：
 * 全域清單是「剛好載過誰」，拿它算名單，從哪裡進人物頁就決定看到幾個人。
 */
const peerPools = shallowRef<Readonly<Record<string, readonly Politician[]>>>({})
const peerPoolInflight = new Map<string, Promise<boolean>>()

/** 那一場參選的選區完整人物池；還沒撈到就是空的（不拿部分名單充數） */
function peerPoolOf(target: PoliticianElectionData | undefined): Politician[] {
  const key = peerPoolKey(target)
  return key ? [...(peerPools.value[key] ?? [])] : []
}

/**
 * 撈那一場參選的同選區參選人；快照帶來的、撈過的選區不重撈（同選區的人之間點來點去只撈一次）。
 * 回 false＝讀取失敗，由呼叫端在那一塊顯示重試（不進全域錯誤：人物本身是讀得到的）。
 */
function loadElectionPeers(target: PoliticianElectionData | undefined): Promise<boolean> {
  const key = peerPoolKey(target)
  if (!key || !target || peerPools.value[key]) return Promise.resolve(true)
  const flying = peerPoolInflight.get(key)
  if (flying) return flying
  const job = (async () => {
    try {
      const pool = (await fetchPeerPool(supabasePeerSource(supabase, withTimeoutAndRetry), target)).map(mapPolitician)
      peerPools.value = { ...peerPools.value, [key]: pool }
      // 併進全域清單：點進同選區的人時不用再撈一次本人
      mergeMappedPoliticians(pool)
      return true
    } catch (err) {
      console.warn(`[同選區參選人] ${key} 讀取失敗`, err)
      return false
    } finally {
      peerPoolInflight.delete(key)
    }
  })()
  peerPoolInflight.set(key, job)
  return job
}

// ── 選舉頁按人物載入政見 ──────────────────────────────────────────────────────────────
// 選舉頁的承諾／PK 檢視只用畫面上那批候選人的政見；整份政見 66,029 筆、約 67 頁各自重算，資料庫約 9.9 秒、傳輸約 18 MB。
// 改成依人物 id 清單撈（RPC policies_with_logs_by_politicians，migration 20261130162000，一次最多 200 人、回單一 json）。
/** 名下政見已經載進全域清單的人物 id（整份清單載完時不看這個，見 arePoliciesLoadedFor） */
const policyOwnersLoaded = ref<ReadonlySet<string>>(new Set())
const policyOwnersInflight = new Set<string>()

/** 這批人物的政見都在全域清單裡了嗎（整份載完一律算） */
export function arePoliciesLoadedFor(ids: Iterable<string>): boolean {
  return ownersLoaded(ids, policyOwnersLoaded.value, policiesComplete.value)
}

/**
 * 只載這批人物名下的政見，併進全域清單；已載過、已有請求在飛的人物不重撈。
 * 函式還沒建（前端比 migration 早上線的空窗）、逾時或回傳不是陣列時退回整份載入（ensurePolicies），行為與以前相同。
 * 其他失敗記進全域錯誤，可重試。
 */
export async function loadPoliciesOfPoliticians(ids: Iterable<string>): Promise<void> {
  if (policiesComplete.value) return
  const pending = pendingOwnerIds(ids, policyOwnersLoaded.value, policyOwnersInflight)
  if (pending.length === 0) return
  pending.forEach(id => policyOwnersInflight.add(id))
  policiesLoadFailed.value = false
  const release = (chunk: readonly string[]) => chunk.forEach(id => policyOwnersInflight.delete(id))
  try {
    await Promise.all(chunkIds(pending).map(async (chunk) => {
      try {
        const { data } = await withTimeoutAndRetry(`policies_with_logs_by_politicians ${chunk.length}`, (signal) =>
          supabase.rpc('policies_with_logs_by_politicians', { p_ids: chunk }).abortSignal(signal).throwOnError(), { delaysMs: [1000], timeoutMs: 15_000 })
        if (!Array.isArray(data)) throw new Error('依人物撈政見的函式回傳不是陣列')
        mergePolicies((data as unknown as RawPolicy[]).filter(r => !r.removed_at).map(mapPolicy))
        policyOwnersLoaded.value = new Set([...policyOwnersLoaded.value, ...chunk])
      } finally {
        release(chunk)
      }
    }))
  } catch (err) {
    console.warn('[政見清單] 依人物載入失敗，退回整份載入', err)
    await ensurePolicies()
  }
}

// ── 全部政見頁按縣市載入 ──────────────────────────────────────────────────────────────
// 以前進 /tracking 就載整份政見（14,700 筆、20.5 MB、約 11.6 秒），縣市與分類都在瀏覽器裡篩。
// 現在 policies_by_region 視圖（migration 20261119120000）每列帶所屬縣市與 listed（這頁會不會列出：選後政見／施政），
// 選了縣市只載那一個縣市的 listed 列併進全域清單；沒選縣市（全台）也只載 listed 列、id 切 16 段並行。
/** 已載完的範圍：縣市名，或 'All'（全台 listed）。policiesComplete 為真時任何範圍都算載完 */
const policyRegionsLoaded = ref<ReadonlySet<string>>(new Set())
const policyRegionInflight = new Map<string, Promise<void>>()
/** 這個範圍（縣市或 'All'）的政見載完了嗎：有整份清單、全台那批已載（含所有縣市）、或那個範圍自己載完 */
export function isPolicyRegionLoaded(region: string): boolean {
  return isRegionLoaded(region, policiesComplete.value, policyRegionsLoaded.value)
}

/**
 * 只載一個縣市（'All'＝全台）的政見與其提出者，併進全域清單；已載過的範圍不重撈，同一範圍同時只飛一個請求。
 * 視圖還沒建（前端比 migration 早上線的空窗）：退回載整份政見。失敗記進全域錯誤，可重試。
 */
export function loadPoliciesByRegion(region: string): Promise<void> {
  if (isPolicyRegionLoaded(region)) return Promise.resolve()
  const flying = policyRegionInflight.get(region)
  if (flying) return flying
  const all = region === 'All'
  const run = (async () => {
    try {
      // 全台：這頁只列 listed 政見，提出者約 1,090 人；以前把所有有政見的人（約 14,600 人、19.7 MB）都載進來。
      // 改成先載政見、再只撈這批政見的提出者（migration 20261130090000）。單一縣市本來就小，維持與政見並行。
      const [rows] = all
        ? [await fetchAllRows<RawPolicy>('policies_by_region', '*', 'id', { eq: { listed: true }, parallel: 16 })]
        : await Promise.all([
          fetchAllRows<RawPolicy>('policies_by_region', '*', 'id', { eq: { region, listed: true } }),
          fetchAllRows<RawPolitician>('politicians_with_policies', '*', 'id', { eq: { region } }).then(mergePoliticians),
        ])
      if (all) await loadPoliticiansOfPolicies(rows)
      mergePolicies(rows.filter(r => !r.removed_at).map(mapPolicy))
      policyRegionsLoaded.value = new Set([...policyRegionsLoaded.value, region])
    } catch (err) {
      if (!isMissingRelation(err)) throw err
      console.warn('[政見清單] 按縣市載入的視圖不存在，退回整份政見', err)
      await ensurePolicies()
      if (!policiesComplete.value) throw new Error('政見清單載入失敗')
    }
  })().catch((err) => { recordFailure('政見清單', err, () => loadPoliciesByRegion(region)) })
    .finally(() => { policyRegionInflight.delete(region) })
  policyRegionInflight.set(region, run)
  return run
}

/** 數據分佈頁的聚合視圖（migration 20261119140000）：每支都是幾十到幾百列，一次撈完。任何一支失敗整份當失敗（缺一塊的圖比沒有圖更誤導） */
export async function fetchRegionalDataSet(): Promise<RegionalDataSet> {
  const read = async <T>(view: string, columns: string, order: string[]): Promise<T[]> => {
    const { rows, truncated } = await fetchAllPages<T>(view, (from, to) =>
      withTimeoutAndRetry(`${view} ${from}-${to}`, (signal) => {
        let q = supabase.from(view).select(columns)
        for (const col of order) q = q.order(col)
        return q.range(from, to).abortSignal(signal).throwOnError()
      }) as unknown as PromiseLike<PageResponse<T>>)
    if (truncated) throw new Error(`${view} 撈到分頁上限仍未撈完`)
    return [...rows]
  }
  const [category, element, deadline, lineage] = await Promise.all([
    read<RegionalDataSet['category'][number]>('region_category_stage_counts', 'region,category,pledge_n,not_started_n,proposed_n,in_progress_n,achieved_n,stalled_n', ['region', 'category']),
    read<RegionalDataSet['element'][number]>('region_element_stats', 'region,election_type,target_stated,target_total,deadline_stated,deadline_total,funding_stated,funding_total', ['region', 'election_type']),
    read<RegionalDataSet['deadline'][number]>('region_deadline_stats', 'region,policy_n,overdue_n,within30_n,later_n,unset_n,updated_30d_n', ['region']),
    read<RegionalDataSet['lineage'][number]>('lineage_term_spans', 'lineage_id,title,category,level,region,election_ids,term_years,handover_n', ['lineage_id']),
  ])
  // 縣市階段漏斗由縣市 × 分類加總，不另撈 region_stage_counts
  return { stage: stageRowsFromCategory(category), category, element, deadline, lineage }
}

let regionalDataPromise: Promise<void> | null = null
/** 數據分佈頁要的聚合：快照帶了就直接用；沒帶（站內換頁進來）才撈一次。失敗記進全域錯誤、可重試，不吞掉 */
export function ensureRegionalData(): Promise<void> {
  if (regionalData.value) return Promise.resolve()
  if (!regionalDataPromise) {
    regionalDataPromise = fetchRegionalDataSet()
      .then((data) => { regionalData.value = data })
      .catch((err) => { regionalDataPromise = null; recordFailure('數據分佈', err, ensureRegionalData) })
  }
  return regionalDataPromise
}

/** 縣市 × 分類的政見筆數（policy_region_category_counts，約 400 列）。listed＝這頁會列出的，n＝全部未移除 */
export interface PolicyRegionCount { region: string; category: string | null; n: number; listed: number }
const policyRegionCounts = ref<PolicyRegionCount[]>([])
const policyRegionCountsLoaded = ref(false)
let policyRegionCountsPromise: Promise<void> | null = null
/** 一次、小：方塊格上的數字。視圖不存在或讀失敗就維持沒有數字（方塊只顯示名稱），不擋頁面 */
export function ensurePolicyRegionCounts(): Promise<void> {
  if (policyRegionCountsLoaded.value) return Promise.resolve()
  if (!policyRegionCountsPromise) {
    policyRegionCountsPromise = (async () => {
      const { data } = await withTimeoutAndRetry('policy_region_category_counts', (signal) =>
        supabase.from('policy_region_category_counts').select('region,category,n,listed_n').abortSignal(signal).throwOnError())
      policyRegionCounts.value = ((data ?? []) as { region: string; category: string | null; n: number; listed_n: number }[])
        .map(r => ({ region: r.region, category: r.category, n: r.n, listed: r.listed_n }))
      policyRegionCountsLoaded.value = true
    })().catch((err) => {
      policyRegionCountsPromise = null
      console.info('[政見筆數] 縣市分類對照讀取失敗，方塊暫不顯示筆數', err)
    })
  }
  return policyRegionCountsPromise
}

// 已載入的 region 組合追蹤
const loadedRegions = ref<Set<string>>(new Set())
/** 正在飛的候選人請求（鍵同 loadedRegions）：預先發起與元件掛載後的呼叫共用同一個 promise，不重複請求 */
const inflightLoads = new Map<string, Promise<Politician[]>>()

/**
 * 撈一頁參選人。
 *
 * 用 get_politicians_by_level（migration 20261004000006）——它比舊的
 * get_politicians_by_filters 多一個 p_sub_region，鄉鎮市區頁才能只撈那個鄉鎮
 * （台南市北區 58 位，而不是撈全台南市 1,132 位再濾）。
 *
 * 新函式不存在時退回舊的：CI 的「部署 Supabase（migrations）」與「部署 Firebase Hosting」
 * 兩個 job 都掛在 needs: [typecheck, edge-tests] 底下，是並行的，前端有機會比 migration
 * 早幾分鐘上線。那幾分鐘裡不接住就是選舉頁整頁空白。
 * 退回去撈的範圍比較大（舊函式篩不到鄉鎮，撈的是全縣市該層級），畫面靠 filteredPoliticians
 * 自己篩鄉鎮，所以看到的東西是對的，只是多撈了一些。
 */
let levelRpcMissing = false

/**
 * 參選人清單頁的 stale-while-revalidate（2026-10-31）：10 分鐘內有 IndexedDB 快取就先用快取回（頁面立刻有第一批卡片），
 * 同時背景重抓一份寫回快取（下次開頁就是新的）；沒快取或過期就照常打網路。只在瀏覽器端、讀寫失敗當沒有快取。
 */
async function fetchPoliticianPage(
  electionId: number,
  region: string | null,
  subRegion: string | null,
  electionTypes: readonly string[],
  from: number,
  to: number,
): Promise<PageResponse<RawPolitician>> {
  const key = `pol|${electionId}|${region ?? ''}|${subRegion ?? ''}|${[...electionTypes].sort().join('+')}|${from}-${to}`
  const hit = typeof window === 'undefined' ? undefined : await idbGet<PageResponse<RawPolitician>>(key)
  // 快取裡是承諾數上線之前的舊列（參選列沒有 pledgeCount）就當沒有，不然卡片會缺數字
  if (hit && rawPageHasCounts(hit.data)) {
    void fetchPoliticianPageNet(electionId, region, subRegion, electionTypes, from, to).then(r => idbPut(key, r)).catch(() => {})
    return hit
  }
  const fresh = await fetchPoliticianPageNet(electionId, region, subRegion, electionTypes, from, to)
  if (typeof window !== 'undefined') void idbPut(key, fresh)
  return fresh
}

function fetchPoliticianPageNet(
  electionId: number,
  region: string | null,
  subRegion: string | null,
  electionTypes: readonly string[],
  from: number,
  to: number,
): Promise<PageResponse<RawPolitician>> {
  const byFilters = () => withTimeoutAndRetry(`get_politicians_by_filters ${from}-${to}`, (signal) =>
    supabase
      .rpc('get_politicians_by_filters', {
        p_election_id: electionId,
        p_region: region,
        p_election_types: electionTypes as string[],
      })
      .order('id').range(from, to).abortSignal(signal).throwOnError(),
  ) as Promise<PageResponse<RawPolitician>>

  // 一旦確定這個環境沒有新函式，後面每一頁、每一次換頁都不用再試一次才失敗
  if (levelRpcMissing) return byFilters()

  const byLevel = withTimeoutAndRetry(`get_politicians_by_level ${from}-${to}`, (signal) =>
    supabase
      .rpc('get_politicians_by_level', {
        p_election_id: electionId,
        p_region: region,
        p_sub_region: subRegion,
        p_election_types: electionTypes as string[],
      })
      .order('id').range(from, to).abortSignal(signal).throwOnError(),
  ) as Promise<PageResponse<RawPolitician>>

  return byLevel.catch((err) => {
    if (!isMissingFunction(err)) throw err
    levelRpcMissing = true
    console.info('[選舉頁] 分層查詢 get_politicians_by_level 還沒上線，暫時改用舊查詢撈全縣市再由畫面篩', err)
    return byFilters()
  })
}

/**
 * 按選舉 ＋ 層級載入參選人（按需載入，不使用 IndexedDB 快取）。
 *
 * 2026-10-04 起依層級只撈「這一層＋下一層」的職位，不再把整個縣市所有層級撈回來
 * 再在前端濾（見 lib/election-levels.ts）。實測差距：
 *   高雄市 2022 縣市頁   1,769 位（兩頁）→ 128 位（一頁）
 *   嘉義縣 2022 縣市頁     708 位 → 93 位
 *   嘉義縣大林鎮           708 位 → 43 位
 *   台南市北區           1,240 位（兩頁）→ 58 位
 */
// 2026-10-31：同參數的載入共用同一個 promise（追蹤裡 get_politicians_by_level／get_election_types 各抓兩次，
// 是頁面 watcher 與晶片列同時發同一組請求）；結束就移除，之後的呼叫走 loadedRegions 內存快取
const politiciansInflight = new Map<string, Promise<Politician[]>>()
const electionTypesInflight = new Map<number, Promise<RawElectionTypeRow[]>>()
function loadPoliticiansByElection(
  electionId: number,
  region: string = 'All',
  subRegion: string = 'All',
  onlyTypes?: readonly string[],
): Promise<Politician[]> {
  const key = `${electionId}|${region}|${subRegion}|${onlyTypes ? onlyTypes.join('+') : ''}`
  const running = politiciansInflight.get(key)
  if (running) return running
  const p = loadPoliticiansByElectionImpl(electionId, region, subRegion, onlyTypes).finally(() => { politiciansInflight.delete(key) })
  politiciansInflight.set(key, p)
  return p
}
async function loadPoliticiansByElectionImpl(
  electionId: number,
  region: string = 'All',
  subRegion: string = 'All',
  /** 指定就只撈這幾種職位（跟這一屆有的職位取交集）：手機版「鄉鎮列／村里列的全部」要一次看整個縣市的代表、村里長，分層載入預設不帶這兩種 */
  onlyTypes?: readonly string[],
): Promise<Politician[]> {
  // 切換不同選舉時，清掉上一個選舉載進來的候選人避免無限膨脹——
  // 但「有政見的人物」要留著：全清會把 fetchAll 載進來的那批一起清掉，
  // 使用者逛完兩個選舉頁再回政見追蹤頁，卡片就又全部消失了。
  if (currentElectionId.value !== null && currentElectionId.value !== electionId) {
    const keep = politicianIdsWithPolicies()
    politicians.value = politicians.value.filter(p => keep.has(p.id))
    loadedRegions.value.clear()
    loadedElections.value.clear()
    politicianListIncomplete.value = false
  }
  currentElectionId.value = electionId

  // 快取鍵要帶鄉鎮：同一個縣市的兩個鄉鎮撈的是不同職位、不同範圍，
  // 只用 electionId_region 當鍵會讓第二個鄉鎮直接吃到第一個的快取，名單是別人的。
  const cacheKey = `${CACHE_KEY_PREFIX_ELECTION}${electionId}_${region}_${subRegion}${onlyTypes ? '_' + onlyTypes.join('+') : ''}`

  // 已經載入過就跳過（僅內存快取，不用 IndexedDB）
  if (loadedRegions.value.has(cacheKey)) {
    return politicians.value.filter(p => p.electionIds?.includes(electionId))
  }

  // 同一組參數已經有請求在飛（路由解析時預先發起的，或同一頁的重複呼叫）就接手同一個 promise，不重複請求。
  const running = inflightLoads.get(cacheKey)
  if (running) return running
  const job = runLoadPoliticians(electionId, region, subRegion, cacheKey, onlyTypes)
  inflightLoads.set(cacheKey, job)
  try {
    return await job
  } finally {
    if (inflightLoads.get(cacheKey) === job) inflightLoads.delete(cacheKey)
  }
}

/** loadPoliticiansByElection 真正撈資料的部分（去重與快取檢查在呼叫端）。 */
async function runLoadPoliticians(
  electionId: number,
  region: string,
  subRegion: string,
  cacheKey: string,
  /** 指定就只撈這幾種職位（手機／桌面分頁面板要一次看整個縣市的代表、村里長，分層載入預設不帶這兩種） */
  onlyTypes?: readonly string[],
): Promise<Politician[]> {
  try {
    // 直接從 DB 載入（不使用 IndexedDB 快取）

    // 這一層＋下一層要哪些職位（lib/election-levels.ts）。
    // 地名正規化成「台」再送進 RPC：資料庫裡「臺」與「台」混用（lib/region-name.ts），
    // 沒正規化就是靜靜地回 0 筆。RPC 那一端也做同樣的轉換（migration 20261005000001）。
    const regionParam = region === 'All' ? null : normalizeRegionName(region)
    const subRegionParam = subRegion === 'All' ? null : normalizeRegionName(subRegion)
    const wantedTypes = onlyTypes ?? positionsToLoad({
      region,
      subRegion,
      isSpecialMunicipality: SPECIAL_MUNICIPALITIES.includes(region as typeof SPECIAL_MUNICIPALITIES[number]),
    })

    // 2026-10-31 去串行：以前先 await get_election_types、取交集之後才撈候選人，兩趟網路來回排在一起。
    // 取交集只是為了「只列那一年真的有選的職位」——沒選的職位撈了也是零筆（p_election_types 是 text[]，
    // 不在清單裡的值不會報錯），所以兩支請求同時發，回來再用交集決定要不要採用結果；
    // 整個層級沒職位可撈時（例：2022 的全台頁）結果丟掉、跟以前一樣回空。
    const typesRequest = supabase.rpc('get_election_types', { p_election_id: electionId })
    // 4. 撈。分頁是必要的安全網而不是常態：分層之後單頁都遠低於 1000 筆
    //    （高雄市縣市頁 128、大林鎮 43），但 PostgREST 的 1000 列上限是靜默截斷——
    //    回前 1000 列、HTTP 200、不報錯（見 lib/fetch-all-pages.ts 的實例），
    //    所以哪天某個層級長到破千，要的是分頁撈完或講一句話，不是靜靜地少人。
    //
    //    .order('id') 是分頁的前提：沒有全序的排序，每頁順序不保證一致，
    //    會同一位回兩次、另一位一次都沒回。get_politicians_by_level 用 EXISTS，
    //    一個人就是一列，所以 id 是全序。
    const pagesRequest = wantedTypes.length === 0
      ? null
      : fetchAllPages<RawPolitician>(
        `參選人 ${electionId}/${region}/${subRegion}`,
        (from, to) => fetchPoliticianPage(electionId, regionParam, subRegionParam, wantedTypes, from, to),
      )
    // 結果被丟掉的路徑上不會有人 await 它，先掛上 catch 免得變成 unhandled rejection
    pagesRequest?.catch(() => undefined)

    const { data: typeData } = await typesRequest
    const availableTypes = (typeData || []).map((t: RawElectionTypeRow) => t.election_type)
    availableElectionTypes.value = availableTypes

    // 跟「這一屆真的有選的職位」取交集；交集為空＝這一層沒有可撈的職位
    if (!pagesRequest || !wantedTypes.some(t => availableTypes.includes(t))) {
      loadedRegions.value.add(cacheKey)
      return []
    }

    const { rows, truncated } = await pagesRequest

    if (truncated) politicianListIncomplete.value = true

    const pols = rows.map(mapPolitician).map(p => withElectionData(p, electionId))

    // 合併到全域 state（不存入 IndexedDB 快取）
    // 重要：更新已存在候選人的 elections 陣列，確保跨選舉資料正確
    const polsMap = new Map<string, Politician>(pols.map(p => [p.id, p]))

    politicians.value = politicians.value.map(existing => {
      const updated = polsMap.get(existing.id)
      if (updated) {
        // 合併 elections 陣列，保持完整歷史
        const mergedElections = [...(existing.elections || [])]
        for (const newElection of updated.elections || []) {
          const idx = mergedElections.findIndex(e => e.electionId === newElection.electionId)
          if (idx >= 0) {
            mergedElections[idx] = newElection  // 更新已存在的選舉資料
          } else {
            mergedElections.push(newElection)   // 新增新的選舉資料
          }
        }
        polsMap.delete(existing.id)  // 標記為已處理
        return { ...existing, elections: mergedElections }
      }
      return existing
    })

    // 新增不存在的候選人
    const newPols = Array.from(polsMap.values())
    if (newPols.length > 0) politicians.value = [...politicians.value, ...newPols]
    loadedRegions.value.add(cacheKey)
    loadedElections.value.add(electionId)

    return pols
  } catch (err) {
    console.error(`[loadByElection] 載入選舉 ${electionId}/${region} 失敗:`, err)
    throw err
  }
}

// Force refresh politicians for a specific election
async function refreshPoliticiansByElection(electionId: number) {
  // 清除內存中的快取記錄
  loadedElections.value.delete(electionId)

  // 清除相關的 loadedRegions
  for (const key of loadedRegions.value) {
    if (key.startsWith(`${CACHE_KEY_PREFIX_ELECTION}${electionId}`)) {
      loadedRegions.value.delete(key)
    }
  }

  // 重新載入
  return loadPoliticiansByElection(electionId)
}

// Force refresh politicians from Supabase (legacy, refreshes current election)
async function refreshPoliticians() {
  const activeElection = getActiveElection()
  if (activeElection) {
    return refreshPoliticiansByElection(activeElection.id)
  }
  return []
}

// 根據鄉鎮區查找對應的議員選舉區
function getElectoralDistrictByTownship(region: string, township: string, electionId: number): string | undefined {
  const mapping = electoralDistrictAreas.value.find(
    m => m.region === region && m.township === township && m.election_id === electionId
  )
  return mapping?.electoral_district
}

// 根據選舉區查找所有對應的鄉鎮區
function getTownshipsByElectoralDistrict(region: string, electoralDistrict: string, electionId: number): string[] {
  return electoralDistrictAreas.value
    .filter(m => m.region === region && m.electoral_district === electoralDistrict && m.election_id === electionId)
    .map(m => m.township)
}

/** 全域資料狀態的純資料快照（可 JSON 序列化）。 */
export interface DataSnapshot {
  /** 建置時間（epoch ms）。客戶端用它判斷快照夠不夠新，夠新就不再重撈基礎資料。 */
  generatedAt?: number
  /**
   * 這份切片裡的 policies 是不是完整的一份。
   * 只有首頁、政見列表、政策脈絡一覽拿得到全部政見；詳情頁只拿那一條政見與它的脈絡。
   * 少了這個布林，hydrate 後 policiesComplete 就得靠猜，詳情頁的部分切片會被
   * 當成「已經載完了」，之後導到列表頁就只剩那一張卡片。
   */
  policiesComplete: boolean
  elections: Election[]
  categories: string[]
  locations: string[]
  regionStats: RegionStats[]
  electoralDistrictAreas: ElectoralDistrictArea[]
  /** electoralDistrictAreas 只是其中一個縣市（縣市頁的切片）；沒給＝完整或空 */
  electoralDistrictAreasPartial?: boolean
  policies: Policy[]
  politicians: Politician[]
  /** 人物頁的切片：politicians 已含這個選區的所有參選人（值＝lib/election-peers.ts 的 peerPoolKey）。沒給＝沒撈或撈失敗，瀏覽器端要用時自己撈 */
  peerPoolKey?: string
  discussions: Discussion[]
  stats: DataStats
  verificationSources: VerificationSource[]
  /** 縣市頁的鄉鎮市區名錄（只有縣市頁的切片有）。沒給＝這一頁不需要。 */
  townshipDirectory?: DirectoryPerson[]
  /** 政見矩陣頁的資料（只有那一頁的切片有） */
  policyMatrix?: PolicyMatrix | null
  /** 數據分佈頁的全台與各縣市聚合（只有 /regional-data 的切片有；沒給＝這一頁不需要，瀏覽器端要用時自己撈） */
  regionalData?: RegionalDataSet
  /** 政策脈絡（#349）：脈絡一覽帶整份（lineagesComplete=true）、脈絡頁帶那一條。沒給＝這一頁不需要 */
  lineages?: Lineage[]
  lineagesComplete?: boolean
  /** 人物一覽（#346）：索引頁帶各組的姓與人數、分組頁帶那一組的名單。沒給＝這一頁不需要 */
  peopleIndex?: DirectoryGroupSummary[]
  peopleGroup?: DirectoryGroup
  /** 政黨一覽、各黨頁（#346）。沒給＝這一頁不需要 */
  partyList?: PartySummary[]
  partyPage?: PartyPageData
  /** 現任人員頁的首屏名單（只有 /incumbents 的切片有；開關關著建置端不撈） */
  incumbentsPreview?: IncumbentRow[]
  /** 建置端專用：政黨表與寫法對照（資料庫的 parties／party_aliases，還沒上線時是 lib/party-seed.json）。不進頁面快照 */
  partyRegistry?: PartyRegistry
}

/** 取目前全域狀態的快照（SSG 建置時在 fetchAll 之後呼叫，當作切片來源）。 */
export function getDataSnapshot(): DataSnapshot {
  return {
    generatedAt: Date.now(),
    policiesComplete: policiesComplete.value,
    elections: elections.value,
    categories: categories.value,
    locations: locations.value,
    regionStats: regionStats.value,
    electoralDistrictAreas: electoralDistrictAreas.value,
    policies: policies.value,
    politicians: politicians.value,
    discussions: discussions.value,
    stats: stats.value,
    verificationSources: verificationSources.value,
    // 建置端才會撈脈絡（ensureLineages）；沒撈就不帶，快照形狀不變
    ...(lineagesComplete.value ? { lineages: lineages.value, lineagesComplete: true } : {}),
  }
}

/** 快照超過這個年紀就不信它的基礎資料（選舉、分類、地區），照常重撈。CI 每次 push 都重建，實際上很少超過一天。 */
const SNAPSHOT_FRESH_MS = 7 * 24 * 60 * 60 * 1000

/**
 * 以快照覆蓋全域狀態。
 * 快照夠新且帶了基礎資料時直接視為 loaded，省掉每頁首次連線那四個小請求
 * （elections／election_types／categories／locations，HTML 裡本來就有同一份）。
 * 重資料（政見清單等）另有 policiesComplete 等旗標決定要不要撈。
 */
export function applyDataSnapshot(snapshot: DataSnapshot): void {
  policiesComplete.value = snapshot.policiesComplete === true
  dataAsOf.value = typeof snapshot.generatedAt === 'number' ? snapshot.generatedAt : null
  const fresh = typeof snapshot.generatedAt === 'number' && Date.now() - snapshot.generatedAt < SNAPSHOT_FRESH_MS
  if (fresh && snapshot.elections.length > 0) loaded.value = true
  elections.value = snapshot.elections
  categories.value = snapshot.categories
  locations.value = snapshot.locations
  regionStats.value = snapshot.regionStats
  electoralDistrictAreas.value = snapshot.electoralDistrictAreas
  districtsPartial = snapshot.electoralDistrictAreasPartial === true
  policies.value = snapshot.policies
  politicians.value = snapshot.politicians
  // 同選區名單：伺服器端與瀏覽器端套同一份快照、算出同一份名單；沒帶就清空（Worker 一個 isolate 連著渲染很多頁）
  peerPools.value = snapshot.peerPoolKey ? { [snapshot.peerPoolKey]: snapshot.politicians } : {}
  discussions.value = snapshot.discussions
  stats.value = snapshot.stats
  verificationSources.value = snapshot.verificationSources
  if (snapshot.townshipDirectory) townshipDirectory.value = snapshot.townshipDirectory
  // 快照沒帶就清空（預渲染一頁一頁套快照，前一頁的矩陣不該留到下一頁）
  policyMatrix.value = snapshot.policyMatrix ?? null
  // 數據分佈聚合：同樣沒帶就清空（預渲染一頁一頁套快照）
  regionalData.value = snapshot.regionalData ?? null
  if (!snapshot.regionalData) regionalDataPromise = null
  // 政策脈絡：快照沒帶就清空（預渲染一頁一頁套快照，前一頁的脈絡不該留到下一頁）
  lineages.value = snapshot.lineages ?? []
  lineagesComplete.value = snapshot.lineagesComplete === true
  if (!snapshot.lineages) lineagesPromise = null
  // 人物一覽、政黨頁：快照沒帶就清空（預渲染一頁一頁套快照，前一頁的名單不該留到下一頁）
  peopleIndex.value = snapshot.peopleIndex ?? null
  peopleGroup.value = snapshot.peopleGroup ?? null
  partyList.value = snapshot.partyList ?? null
  partyPage.value = snapshot.partyPage ?? null
  incumbentsPreview.value = snapshot.incumbentsPreview ?? null
}

export function useSupabase() {
  // Trigger fetch on first use
  if (!loaded.value && !loading.value) {
    fetchAll()
  }

  // 取得特定選舉的候選人數量（不載入完整資料）
  async function getElectionPoliticianCount(electionId: number): Promise<number> {
    const { count, error } = await supabase
      .from('politician_elections')
      .select('*', { count: 'exact', head: true })
      .eq('election_id', electionId)
      .in('candidacy_status', RUNNING_CANDIDACY_STATUSES)  // 退選（含 AI 推測但未登記的）與傳聞不算「已收錄人員」

    if (error) {
      console.error('Failed to get election politician count:', error)
      return 0
    }
    return count || 0
  }

  // 取得特定選舉「當選」的人數（首頁選舉結果區）。口徑與上面的 getElectionPoliticianCount 相同：
  // 都是 politician_elections 的列數（同一人同一場選舉只有一列，見 20260911000003），而 elected 屬於
  // RUNNING_CANDIDACY_STATUSES，所以這個數一定 ≤ 參選人數。
  // 讀不到回 null、不回 0：畫面要顯示「—」，0 會被讀成「沒有人當選」。
  async function getElectionElectedCount(electionId: number): Promise<number | null> {
    try {
      const { count } = await withTimeoutAndRetry(`election elected count ${electionId}`, (signal) =>
        supabase
          .from('politician_elections')
          .select('*', { count: 'exact', head: true })
          .eq('election_id', electionId)
          .eq('candidacy_status', 'elected')
          .abortSignal(signal)
          .throwOnError())
      return count ?? null
    } catch (error) {
      console.error('Failed to get election elected count:', error)
      return null
    }
  }

  // 取得政治人物總數（不載入完整資料）
  async function getTotalPoliticianCount(): Promise<number> {
    const { count, error } = await supabase
      .from('politicians')
      .select('*', { count: 'exact', head: true })

    if (error) {
      console.error('Failed to get total politician count:', error)
      return 0
    }
    return count || 0
  }

  // 取得各分類的政見數量
  async function getPoliciesByCategory(): Promise<{ name: string; count: number }[]> {
    // 全表無條件撈，要分頁：政見目前幾百筆，破千之後首頁的分類排名會算在被截斷的樣本上，
    // 名次錯了也不會有任何錯誤訊息。
    let data: Array<{ category: string | null }>
    try {
      data = await fetchAllRows<{ category: string | null }>('policies', 'category', 'id')
    } catch (error) {
      console.error('Failed to get policies by category:', error)
      return []
    }

    // 計算每個分類的數量
    const counts: Record<string, number> = {}
    for (const row of data || []) {
      if (row.category) {
        counts[row.category] = (counts[row.category] || 0) + 1
      }
    }

    // 轉換為陣列並排序
    return Object.entries(counts)
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 6)  // 只取前 6 個
  }

  // 根據 ID 載入單一 politician（用於直接訪問 profile 頁面）
  async function loadPoliticianById(politicianId: string): Promise<Politician | null> {
    // 先檢查是否已在 state 中
    const existing = politicians.value.find(p => p.id === politicianId)
    if (existing) return existing

    try {
      const { data } = await withTimeoutAndRetry(`politician ${politicianId}`, (signal) =>
        supabase.from('politicians_with_elections').select('*').eq('id', politicianId).abortSignal(signal).maybeSingle().throwOnError())
      if (!data) return null

      const pol = mapPolitician(data)

      // 加入到 state（避免重複）
      const existingIds = new Set(politicians.value.map(p => p.id))
      if (!existingIds.has(pol.id)) {
        politicians.value = [...politicians.value, pol]
      }

      return pol
    } catch (err) {
      // id 格式錯之類的請求錯誤等於「找不到」；網路／伺服器問題才讓頁面顯示重試
      if (isClientError(err)) { console.warn(`[loadPoliticianById] ${politicianId}：`, err); return null }
      recordFailure('政治人物', err, async () => { await loadPoliticianById(politicianId) })
      return null
    }
  }

  /**
   * 這個人已卸任的任期（任期表 politician_offices，#345）。人物頁「卸任的公職」用，瀏覽器端按需載入、不進預渲染。
   * 拿不到就回空陣列：這一塊是補充資訊，不值得讓整頁顯示載入失敗。
   */
  async function loadPastTerms(politicianId: string): Promise<PoliticianTerm[]> {
    try {
      const { data } = await withTimeoutAndRetry(`past terms ${politicianId}`, (signal) =>
        supabase.from('politician_offices')
          .select('id, election_id, election_type, start_date, end_date, end_reason, end_basis, source_url, regions(region, sub_region, village)')
          .eq('politician_id', politicianId).not('end_date', 'is', null)
          .order('start_date', { ascending: false }).limit(50)
          .abortSignal(signal).throwOnError())
      return ((data ?? []) as unknown as Array<Record<string, unknown> & { regions?: { region?: string | null; sub_region?: string | null; village?: string | null } | null }>).map((r) => ({
        id: Number(r.id),
        electionId: Number(r.election_id),
        electionType: String(r.election_type ?? ''),
        region: r.regions?.region || undefined,
        subRegion: r.regions?.sub_region || undefined,
        village: r.regions?.village || undefined,
        startDate: String(r.start_date ?? ''),
        endDate: r.end_date ? String(r.end_date) : undefined,
        endReason: r.end_reason ? String(r.end_reason) : undefined,
        endBasis: (r.end_basis as PoliticianTerm['endBasis']) || undefined,
        sourceUrl: r.source_url ? String(r.source_url) : undefined,
      }))
    } catch (err) {
      console.warn(`[loadPastTerms] ${politicianId}：`, err)
      return []
    }
  }

  // 根據 ID 載入單一 policy（用於直接訪問政見詳情頁面）
  async function loadPolicyById(policyId: string): Promise<Policy | null> {
    const existing = policies.value.find(p => p.id === policyId)
    if (existing) return existing

    try {
      const { data } = await withTimeoutAndRetry(`policy ${policyId}`, (signal) =>
        supabase.from('policies_with_logs').select('*').eq('id', policyId).abortSignal(signal).maybeSingle().throwOnError())
      if (!data) return null

      const mapped = mapPolicy(data as RawPolicy)

      const existingIds = new Set(policies.value.map(p => p.id))
      if (!existingIds.has(mapped.id)) {
        policies.value = [...policies.value, mapped]
      }

      return mapped
    } catch (err) {
      if (isClientError(err)) { console.warn(`[loadPolicyById] ${policyId}：`, err); return null }
      recordFailure('政見', err, async () => { await loadPolicyById(policyId) })
      return null
    }
  }

  /** 政策脈絡（#349）：脈絡頁直接開、或從政見頁點進來時，只撈那一條 */
  async function loadLineageById(lineageId: string): Promise<Lineage | null> {
    const existing = lineages.value.find(l => l.id === lineageId)
    if (existing) return existing
    try {
      const { data } = await withTimeoutAndRetry(`lineage ${lineageId}`, (signal) =>
        supabase.from('lineages_full').select('*').eq('id', lineageId).abortSignal(signal).maybeSingle().throwOnError())
      const mapped = data ? mapLineage(data as RawLineage) : null
      if (mapped && !lineages.value.some(l => l.id === mapped.id)) lineages.value = [...lineages.value, mapped]
      return mapped
    } catch (err) {
      // id 格式錯、視圖還不存在之類的請求錯誤等於「找不到」；網路／伺服器問題才讓頁面顯示重試
      if (isClientError(err)) { console.warn(`[loadLineageById] ${lineageId}：`, err); return null }
      recordFailure('政策脈絡', err, async () => { await loadLineageById(lineageId) })
      return null
    }
  }

  /** 一條脈絡裡的政見（#349）：補進全域清單（同一個來源，已有的覆蓋成最新） */
  async function loadPoliciesByLineage(lineageId: string): Promise<void> {
    try {
      // query-bounds: ok — 一條脈絡的政見最多幾十條
      const { data } = await withTimeoutAndRetry(`lineage policies ${lineageId}`, (signal) =>
        supabase.from('policies_with_logs').select('*').eq('lineage_id', lineageId).order('id').limit(500).abortSignal(signal).throwOnError())
      const rows = ((data || []) as RawPolicy[]).filter(r => !r.removed_at).map(mapPolicy)
      if (rows.length === 0) return
      const ids = new Set(rows.map(r => r.id))
      policies.value = [...policies.value.filter(p => !ids.has(p.id)), ...rows]
    } catch (err) {
      recordFailure('脈絡裡的政見', err, async () => { await loadPoliciesByLineage(lineageId) })
    }
  }

  /**
   * 一位人物名下的政見（人物頁、政見頁的「同一人的其他政見」）：只撈他的，不撈整份清單。
   * 整份 ensurePolicies 是約 70 次分頁請求（每頁 1000 筆），這兩種頁面要的只是一個人的幾條。
   */
  async function loadPoliciesByPolitician(politicianId: string): Promise<void> {
    if (!politicianId || policiesComplete.value) return
    try {
      // query-bounds: ok — 一個人的政見，上限 1000 筆已遠高於實際（最多的人也只有幾十條）
      const { data } = await withTimeoutAndRetry(`politician policies ${politicianId}`, (signal) =>
        supabase.from('policies_with_logs').select('*').eq('politician_id', politicianId).is('removed_at', null).order('id').limit(1000).abortSignal(signal).throwOnError())
      mergePolicies(((data || []) as RawPolicy[]).filter(r => !r.removed_at).map(mapPolicy))
    } catch (err) {
      recordFailure('人物的政見', err, async () => { await loadPoliciesByPolitician(politicianId) })
    }
  }

  /** 指定 id 的一批政見（我的關注）：已在全域狀態的不重撈；網址長度限制，一次最多 40 個 id */
  async function loadPoliciesByIds(ids: readonly string[]): Promise<void> {
    if (policiesComplete.value) return
    const have = new Set(policies.value.map(p => p.id))
    const missing = [...new Set(ids)].filter(id => id && !have.has(id))
    for (let i = 0; i < missing.length; i += 40) {
      const chunk = missing.slice(i, i + 40)
      try {
        // query-bounds: ok — id 清單最多 40 個，回來最多 40 筆
        const { data } = await withTimeoutAndRetry(`policies ${chunk.length}`, (signal) =>
          supabase.from('policies_with_logs').select('*').in('id', chunk).is('removed_at', null).order('id').limit(40).abortSignal(signal).throwOnError())
        mergePolicies(((data || []) as RawPolicy[]).filter(r => !r.removed_at).map(mapPolicy))
      } catch (err) {
        recordFailure('關注的政見', err, async () => { await loadPoliciesByIds(ids) })
        return
      }
    }
  }

  /**
   * 一條政見頁需要的政見與人物：它自己、同一人的其他政見、同一條脈絡的政見，以及這些政見的提出者。
   * 政見頁與深度分析頁用，取代整份 ensurePolicies。
   */
  async function loadPolicyContext(policyId: string): Promise<void> {
    if (policiesComplete.value) return
    const policy = await loadPolicyById(policyId)
    if (!policy) return
    await Promise.all([
      loadPoliciesByPolitician(String(policy.politicianId)),
      policy.lineage?.id ? loadPoliciesByLineage(policy.lineage.id) : Promise.resolve(),
    ])
    const lineageId = policy.lineage?.id
    const whose = policies.value.filter(p => String(p.id) === String(policy.id) || (lineageId && p.lineage?.id === lineageId)).map(p => String(p.politicianId))
    await loadPoliticiansByIds(whose)
  }

  /** 一批人物（脈絡的參與者、前後任）：已在全域狀態的不重撈 */
  async function loadPoliticiansByIds(ids: readonly string[]): Promise<void> {
    const missing = [...new Set(ids)].filter(id => id && !politicians.value.some(p => p.id === id)).slice(0, 200)
    if (missing.length === 0) return
    try {
      // query-bounds: ok — 一條脈絡提到的人最多兩百位（截在 200）
      const { data } = await withTimeoutAndRetry(`politicians ${missing.length}`, (signal) =>
        supabase.from('politicians_with_elections').select('*').in('id', missing).order('id').limit(200).abortSignal(signal).throwOnError())
      const rows = ((data || []) as RawPolitician[]).filter(r => !r.merged_into).map(mapPolitician)
      const seen = new Set(politicians.value.map(p => p.id))
      const fresh = rows.filter(p => !seen.has(p.id))
      if (fresh.length > 0) politicians.value = [...politicians.value, ...fresh]
    } catch (err) {
      recordFailure('政治人物', err, async () => { await loadPoliticiansByIds(ids) })
    }
  }

  return {
    lineages,
    lineagesComplete,
    ensureLineages,
    lineageList,
    lineageListComplete,
    ensureLineageList,
    loadLineageById,
    loadPoliciesByLineage,
    loadPoliciesByPolitician,
    loadPoliciesByIds,
    loadPolicyContext,
    loadPoliticiansByIds,
    peerPoolOf,
    loadElectionPeers,
    elections,
    politicians,
    policies,
    discussions,
    categories,
    locations,
    regionStats,
    officialRegionalStats,
    electoralDistrictAreas,
    verificationSources,
    dataAsOf,
    loading,
    loaded,
    error,
    errorDetail,
    retry,
    loadedElections,
    politicianListIncomplete,
    availableElectionTypes,
    townshipDirectory,
    policyMatrix,
    regionalData,
    loadTownshipDirectory,
    stats,
    // 人物一覽、政黨頁（#346）：只有預渲染的快照會帶
    peopleIndex,
    peopleGroup,
    partyList,
    partyPage,
    // 現任人員頁的首屏名單：只有預渲染的快照會帶
    incumbentsPreview,

    fetchAll,
    getElectionById,
    getElectionBySegment,
    prefetchElectionPage,
    getElectionByYear,
    getActiveElection,
    loadPoliticiansByElection,  // 新增：按選舉載入
    refreshPoliticiansByElection,  // 新增：重新整理特定選舉
    refreshPoliticians,
    getPoliticianElectionData,
    getElectoralDistrictByTownship,
    getTownshipsByElectoralDistrict,
    getElectionPoliticianCount,
    getElectionElectedCount,
    getTotalPoliticianCount,
    // 按需載入的三塊重資料：需要的頁面自己在 onMounted 呼叫
    ensureRegionStats,
    ensureRegionalData,
    loadPoliciesByRegion,
    isPolicyRegionLoaded,
    policyRegionsLoaded,
    policyRegionCounts,
    policyRegionCountsLoaded,
    ensurePolicyRegionCounts,
    ensureOfficialRegionalStats,
    ensureDistricts,
    ensureDiscussions,
    ensurePolicies,
    loadPoliciesOfPoliticians,
    arePoliciesLoadedFor,
    policyCountsByElection,
    policiesLoadFailed,
    ensureVerificationSources,
    policiesComplete,
    getPoliciesByCategory,
    loadPoliticianById,
    loadPolicyById,
    loadPastTerms,
  }
}
