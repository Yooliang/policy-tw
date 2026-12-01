/**
 * 人物頁的年度分頁（網址參數 ?election=<election_id>）。
 *
 * 一個人參選過幾場就幾個年度分頁（舊的在左），一個年度只有一種標示：那一屆當選＝政見，沒投票或沒當選＝承諾。
 * 分頁名＝年份＋那一屆本人參選的職位（「2024 立委」「2026 市長」）；沒有該屆參選紀錄的只寫年份。
 * 這裡只放純函式：有哪些分頁、網址對到哪一頁、換頁時網址怎麼寫、帶參數的連結與標題。
 * 頁面（pages/PoliticianProfile.vue）、選舉頁人物卡與測試共用；建置變數 VITE_POLITICIAN_FOCUS=on 才啟用，
 * 關著時頁面與連結都跟沒有這支檔案時完全一樣。
 */
import { newerFirst } from './election-route.ts'
import { isElectedTerm, taipeiToday } from './policy-stage.ts'

/** 建置變數 VITE_POLITICIAN_FOCUS 是否為 on（其他值、沒設一律關） */
export function focusEnabled(flag: unknown): boolean {
  return flag === 'on'
}

export interface FocusRecord {
  electionId: number
  electionDate?: string | null
  candidacyStatus?: string | null
  electionType?: string
  position?: string
  region?: string
  subRegion?: string
  village?: string
}

export type YearWord = '承諾' | '政見'

export interface YearTab {
  /** `y:<election_id>`；沒標屆別的舊資料是 `y:none` */
  key: string
  electionId: number | null
  /** 分頁名＝年度＋職位（沒有該屆參選紀錄只寫年度） */
  label: string
  /** 只有年度（同年兩場帶月份）：標題與提示用 */
  year: string
  /** 這一年度的標示；沒標屆別的那一頁沒有 */
  word: YearWord | null
  /** 已確定沒當選（落選、退選）：卡片變灰 */
  notElected: boolean
}

export const UNLABELED_KEY = 'y:none'
const UNLABELED_LABEL = '未標屆別'

export const isYearKey = (key: string): boolean => key.startsWith('y:')

/** 網址參數轉屆別 id：只收正整數字串（陣列取第一個），其餘一律當沒帶 */
export function parseElectionParam(raw: unknown): number | null {
  const v = Array.isArray(raw) ? raw[0] : raw
  if (typeof v !== 'string' || !/^[1-9]\d{0,8}$/.test(v)) return null
  return Number(v)
}

type OfficeFields = Pick<FocusRecord, 'electionType' | 'position' | 'region' | 'subRegion' | 'village'>

/** 地名最後一個字決定首長怎麼叫（市→市長、鎮→鎮長）；認不出就用職位全名 */
function headWord(area: string | undefined, suffixes: string, fallback: string): string {
  const last = area?.trim().slice(-1) ?? ''
  return last && suffixes.includes(last) ? `${last}長` : fallback
}

/** 職位在分頁上的短稱（手機放得下）；認不得的職位回空字串 */
export function officeWord(r: OfficeFields): string {
  switch (r.electionType) {
    case '總統副總統': return r.position?.startsWith('副總統') ? '副總統' : '總統'
    case '立法委員': return '立委'
    case '縣市長': return headWord(r.region, '縣市', '縣市長')
    case '縣市議員': return '議員'
    case '鄉鎮市長': return headWord(r.subRegion, '鄉鎮市', '鄉鎮市長')
    case '直轄市山地原住民區長': return '區長'
    case '鄉鎮市民代表':
    case '直轄市山地原住民區民代表': return '代表'
    case '村里長': return headWord(r.village, '村里', '村里長')
    default: return ''
  }
}

type DateOf = (electionId: number) => string | null | undefined

/** 投票年份：看投票日；查不到時舊三屆的 id 就是年份，其他不猜 */
const yearOf = (electionId: number, date: string | null | undefined): string =>
  date?.slice(0, 4) ?? (electionId >= 1900 ? String(electionId) : '')

/**
 * 年度分頁：每一場參選一頁（舊的在左）。退選／表態不參選的那一屆有內容才列；
 * 有內容但沒有參選紀錄的屆也列（不藏資料）；沒標屆別的政見另成最後一頁。
 */
export function yearTabs(
  records: readonly FocusRecord[],
  policies: readonly { electionId?: number | null }[],
  electionDateOf: DateOf = () => undefined,
  today: string = taipeiToday(),
): YearTab[] {
  const withContent = new Set(policies.map((p) => p.electionId ?? null))
  const ids = new Set<number>([...records.map((r) => r.electionId), ...[...withContent].filter((id): id is number => id !== null)])
  const rows = [...ids].flatMap((electionId) => {
    const own = records.filter((r) => r.electionId === electionId)
    const statuses = own.map((r) => r.candidacyStatus ?? null)
    const allWithdrawn = own.length > 0 && statuses.every((s) => s === 'withdrawn')
    if (allWithdrawn && !withContent.has(electionId)) return []
    const electionDate = electionDateOf(electionId) ?? own.find((r) => r.electionDate)?.electionDate ?? null
    const elected = isElectedTerm({ election_date: electionDate, candidacy_statuses: statuses }, today)
    const notElected = !statuses.includes('elected') && statuses.some((s) => s === 'not_elected' || s === 'withdrawn')
    // 同一屆多筆紀錄：有在選的那一筆代表這一屆的職位
    const record = own.find((r) => r.candidacyStatus !== 'withdrawn') ?? own[0]
    const office = record ? officeWord(record) : ''
    return [{ electionId, electionDate: electionDate ?? undefined, office, word: (elected ? '政見' : '承諾') as YearWord, notElected }]
  }).sort((a, b) => newerFirst(b, a))
  const years = rows.map((r) => yearOf(r.electionId, r.electionDate) || '年度未明')
  const tabs: YearTab[] = rows.map((r, i) => {
    // 同一年有兩場（例如重行選舉）才補月份分開
    const twice = years.indexOf(years[i]) !== years.lastIndexOf(years[i])
    const month = r.electionDate?.slice(5, 7)
    const year = twice && month ? `${years[i]}/${month}` : years[i]
    const label = r.office ? `${year} ${r.office}` : year
    return { key: `y:${r.electionId}`, electionId: r.electionId, label, year, word: r.word, notElected: r.notElected }
  })
  if (!withContent.has(null)) return tabs
  return [...tabs, { key: UNLABELED_KEY, electionId: null, label: UNLABELED_LABEL, year: UNLABELED_LABEL, word: null, notElected: false }]
}

/** 那一頁的政見 */
export function policiesOfTab<T extends { electionId?: number | null }>(policies: readonly T[], tab: Pick<YearTab, 'electionId'>): T[] {
  return policies.filter((p) => (p.electionId ?? null) === tab.electionId)
}

/** 預設開最新一屆；沒有年度分頁就看有沒有「未標屆別」，再沒有就是基本資料 */
export function defaultTabKey(tabs: readonly YearTab[]): string {
  return [...tabs].reverse().find((t) => t.electionId !== null)?.key ?? tabs[0]?.key ?? 'profile'
}

/** ?election= 對到哪一頁：先比屆別 id，再比年份（同年多場取最新）；對不到回 undefined */
export function tabOfElectionParam(raw: unknown, tabs: readonly YearTab[]): YearTab | undefined {
  const want = parseElectionParam(raw)
  if (want === null) return undefined
  return tabs.find((t) => t.electionId === want)
    ?? [...tabs].reverse().find((t) => t.year.slice(0, 4) === String(want))
}

export interface TabUrl {
  election?: unknown
  tab?: unknown
  hash?: string
}

/** 網址決定停在哪一頁。舊的 ?tab=campaign／history 照常可開：history 開最新的當選年度，其餘落到預設 */
export function resolveTabKey(url: TabUrl, tabs: readonly YearTab[], hasPeers: boolean): string {
  if (url.tab === 'profile') return 'profile'
  if (url.tab === 'peers' && hasPeers) return 'peers'
  if (url.tab === 'other' && tabs.some((t) => t.key === UNLABELED_KEY)) return UNLABELED_KEY
  const picked = tabOfElectionParam(url.election, tabs)
  if (picked) return picked.key
  if (url.hash === '#ai-lookup') return 'profile'
  const elected = url.tab === 'history' ? [...tabs].reverse().find((t) => t.word === '政見') : undefined
  return elected?.key ?? defaultTabKey(tabs)
}

/** 換到某一頁時網址的參數：預設那一頁不帶參數；基本資料、同選區保留看的是哪一屆；舊的 source 拿掉 */
export function tabQuery<V>(query: Readonly<Record<string, V>>, key: string, defaultKey: string): Record<string, V | string> {
  const rest: Record<string, V | string> = Object.fromEntries(Object.entries<V>(query).filter(([k]) => k !== 'tab' && k !== 'source' && k !== 'election'))
  if (!isYearKey(key)) return { ...rest, ...(query.election !== undefined ? { election: query.election } : {}), tab: key }
  if (key === defaultKey) return rest
  if (key === UNLABELED_KEY) return { ...rest, tab: 'other' }
  return { ...rest, election: key.slice(2) }
}

/** 網址指定的那一屆沒有分頁（沒參選、退選又沒內容）時的提示；其餘回空字串。例：「2026 已退選，改顯示 2022 政見」 */
export function focusFallbackNotice(
  raw: unknown,
  tabs: readonly YearTab[],
  records: readonly FocusRecord[],
  electionDateOf: DateOf,
  current: YearTab | undefined,
): string {
  const want = parseElectionParam(raw)
  if (want === null || tabOfElectionParam(raw, tabs)) return ''
  const rec = records.find((r) => r.electionId === want)
  const year = yearOf(want, electionDateOf(want) ?? rec?.electionDate)
  const what = year ? `${year} ${rec?.candidacyStatus === 'withdrawn' ? '已退選' : '未參選'}` : '沒有這一屆的參選紀錄'
  return current?.word ? `${what}，改顯示 ${current.year} ${current.word}` : what
}

/** 帶參數的標題（不含站名）：「某某（2022 政見）」 */
export function focusTitle(name: string, tab: YearTab | undefined): string {
  return tab?.word ? `${name}（${tab.year} ${tab.word}）` : name
}

/** 站內人物連結：開關開著且知道是哪一屆才帶 ?election=；其餘（搜尋、分享、開關關著）一律維持原網址 */
export function politicianLink(id: string, electionId: number | null | undefined, enabled: boolean): string {
  const base = `/politician/${id}`
  return enabled && electionId != null ? `${base}?election=${electionId}` : base
}
