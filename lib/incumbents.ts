/**
 * 現任人員列表頁（/incumbents，2026-11-30）的純邏輯：開關、層級對照、篩選與排序、轉成人物卡。
 * 不 import supabase client、不碰 Vue：建置端、瀏覽器與 deno 測試共用。
 *
 * 資料來源是視圖 incumbent_cards（migration 20261130230000，20261201060000 加中央兩層）：現任（已就任且未卸任）的總統副總統、立法委員、
 * 縣市長、縣市議員、鄉鎮市長、原民區長，一人一列。村里長與鄉鎮市民代表、原民區民代表人數太多，這一頁不列。
 */
import { participationLabel } from './participation-label.ts'
import { normalizeRegionName } from './region-name.ts'
import { TAIWAN_COUNTIES } from './election-regions.ts'
import type { Politician } from '../types.ts'

/** 建置變數 VITE_INCUMBENTS_PAGE=on 才開（預設關）。 */
export function incumbentsEnabled(raw: string | undefined | null): boolean {
  return (raw ?? '').trim().toLowerCase() === 'on'
}

/** 這次建置開不開（Vite 建置時換成常數；deno 測試沒有 import.meta.env 就是關）。 */
export const INCUMBENTS_ON: boolean = incumbentsEnabled(
  (import.meta as unknown as { env?: Record<string, string | undefined> }).env?.VITE_INCUMBENTS_PAGE,
)

/** 路由怎麼註冊：開＝真的頁面；關＝導回政見頁（不顯示、不 404 到首頁）。 */
export function incumbentsRouteMode(on: boolean): 'page' | 'redirect' {
  return on ? 'page' : 'redirect'
}

export const INCUMBENTS_PATH = '/incumbents'
export const INCUMBENTS_TITLE = '現任人員'
export const INCUMBENTS_SUBTITLE = '中央與各縣市的首長、民意代表'

/** 導覽項目（左欄、手機抽屜、頁籤條共用）；關著回 null，各處就不會出現。 */
export function incumbentsNavItem(on: boolean): { key: string; label: string; to: string } | null {
  return on ? { key: 'incumbents', label: INCUMBENTS_TITLE, to: INCUMBENTS_PATH } : null
}

export interface IncumbentLevel { label: string; electionType: string }
/**
 * 預渲染只帶畫面最上面那幾組（總統副總統、立法委員、縣市長，約一百多位），整份約 1,100 人由瀏覽器進頁後讀。
 * 要從第一層連續往下帶：中間跳過一組，整份讀到時那一組會插進首屏中間。
 */
export const INCUMBENT_PREVIEW_TYPES: readonly string[] = ['總統副總統', '立法委員', '縣市長']

/** 層級（由上到下）：畫面用 label，資料庫的職位別是 electionType。 */
export const INCUMBENT_LEVELS: readonly IncumbentLevel[] = [
  { label: '總統副總統', electionType: '總統副總統' },
  { label: '立法委員', electionType: '立法委員' },
  { label: '縣市長', electionType: '縣市長' },
  { label: '議員', electionType: '縣市議員' },
  { label: '鄉鎮市長', electionType: '鄉鎮市長' },
  { label: '區長', electionType: '直轄市山地原住民區長' },
]
export const INCUMBENT_LEVEL_LABELS: readonly string[] = INCUMBENT_LEVELS.map((l) => l.label)
export const ALL = 'All'

/** 職位別 → 層級名稱；不在清單裡的（村里長、民代表…）回 undefined＝這頁不列。 */
export function levelLabelOf(electionType: string | undefined | null): string | undefined {
  return INCUMBENT_LEVELS.find((l) => l.electionType === electionType)?.label
}

/** 視圖 incumbent_cards 的一列（snake_case，照資料庫回來的樣子）。 */
export interface RawIncumbentRow {
  politician_id: string
  name: string
  avatar_url: string | null
  party: string | null
  election_type: string
  region: string | null
  sub_region: string | null
  start_date: string
  election_id: number | null
  /** 只有總統副總統有值（分正副用）；舊視圖沒有這一欄 */
  position?: string | null
}

export interface IncumbentRow {
  politicianId: string
  name: string
  avatarUrl?: string
  party: string
  electionType: string
  region: string
  subRegion?: string
  startDate: string
  electionId?: number
  position?: string
}

export function mapIncumbentRow(r: RawIncumbentRow): IncumbentRow {
  return {
    politicianId: r.politician_id,
    name: r.name,
    ...(r.avatar_url ? { avatarUrl: r.avatar_url } : {}),
    party: r.party ?? '',
    electionType: r.election_type,
    region: normalizeRegionName(r.region),
    ...(r.sub_region ? { subRegion: r.sub_region } : {}),
    startDate: r.start_date,
    ...(typeof r.election_id === 'number' ? { electionId: r.election_id } : {}),
    ...(r.position ? { position: r.position } : {}),
  }
}

export interface IncumbentFilter { region: string; level: string }

/**
 * 篩選：縣市（'All'＝全台）與層級（'All'＝全部）；不在清單層級的列一律不留。
 * 總統副總統與不分區、原住民立委的地區是「全國」，選了縣市就不列（立委只剩該縣市的區域立委）。
 */
export function filterIncumbents(rows: readonly IncumbentRow[], f: IncumbentFilter): IncumbentRow[] {
  const region = f.region === ALL ? ALL : normalizeRegionName(f.region)
  const type = f.level === ALL ? undefined : INCUMBENT_LEVELS.find((l) => l.label === f.level)?.electionType
  // 層級名稱不認得（網址亂填）就當沒有符合的，不要悄悄變成「全部」
  if (f.level !== ALL && !type) return []
  return rows.filter((r) => levelLabelOf(r.electionType) !== undefined
    && (region === ALL || r.region === region)
    && (type === undefined || r.electionType === type))
}

const levelRank = (t: string) => { const i = INCUMBENT_LEVELS.findIndex((l) => l.electionType === t); return i < 0 ? INCUMBENT_LEVELS.length : i }
const countyRank = (c: string) => { const i = TAIWAN_COUNTIES.indexOf(c); return i < 0 ? TAIWAN_COUNTIES.length : i }

/** 副手排在正位後面 */
const deputyRank = (position: string | undefined) => (position?.startsWith('副') ? 1 : 0)

/** 排序：層級（INCUMBENT_LEVELS 的順序）、縣市（六都在前，「全國」在最後）、正副、鄉鎮或選區、姓名。不改傳入的陣列。 */
export function sortIncumbents(rows: readonly IncumbentRow[]): IncumbentRow[] {
  return [...rows].sort((a, b) =>
    levelRank(a.electionType) - levelRank(b.electionType)
    || countyRank(a.region) - countyRank(b.region)
    || deputyRank(a.position) - deputyRank(b.position)
    || (a.subRegion ?? '').localeCompare(b.subRegion ?? '', 'zh-Hant')
    || a.name.localeCompare(b.name, 'zh-Hant'))
}

/**
 * 畫面要畫哪些列：整份名單讀到之前畫預渲染帶的那一組（建置端與 hydrate 第一次畫的是同一份），讀到之後換成整份。
 * 整份是空陣列＝真的沒有人，不退回預渲染那一組。
 */
export function incumbentRowsToShow(full: readonly IncumbentRow[] | null, preview: readonly IncumbentRow[] | null): IncumbentRow[] {
  return full === null ? sortIncumbents(preview ?? []) : [...full]
}

/** 依層級分組（只回有人的層級），順序同 INCUMBENT_LEVELS。 */
export function groupByLevel(rows: readonly IncumbentRow[]): Array<{ label: string; rows: IncumbentRow[] }> {
  return INCUMBENT_LEVELS
    .map((l) => ({ label: l.label, rows: rows.filter((r) => r.electionType === l.electionType) }))
    .filter((g) => g.rows.length > 0)
}

/** 職稱（「副總統」「台北市立委」「大林鎮長」），沿用全站的組法。 */
export function incumbentTitle(r: IncumbentRow): string {
  return participationLabel({ electionType: r.electionType, region: r.region, subRegion: r.subRegion, position: r.position })
}

/** 左欄方塊格上的人數：給縣市（不看層級）或給層級（看目前縣市）。 */
export function countIncumbents(rows: readonly IncumbentRow[], f: IncumbentFilter): number {
  return filterIncumbents(rows, f).length
}

/** 轉成選舉頁候選人卡（PoliticianGrid）吃的人物物件；現任職稱放在 offices，卡片上印「現任 …」。 */
export function toPoliticianCard(r: IncumbentRow): Politician {
  return {
    id: r.politicianId,
    name: r.name,
    party: r.party,
    electionType: r.electionType,
    position: '',
    region: r.region,
    ...(r.subRegion ? { subRegion: r.subRegion } : {}),
    ...(r.avatarUrl ? { avatarUrl: r.avatarUrl } : {}),
    offices: [{
      electionId: r.electionId ?? 0,
      electionType: r.electionType,
      region: r.region,
      ...(r.subRegion ? { subRegion: r.subRegion } : {}),
      ...(r.position ? { position: r.position } : {}),
    }],
  }
}

/** 點進人物頁接的參數：他現任任期是哪一屆選舉產生的，人物頁就停在那一屆；不知道哪一屆就不帶。 */
export function incumbentLinkQuery(person: Pick<Politician, 'offices'>): string {
  const electionId = person.offices?.[0]?.electionId
  return electionId ? `election=${electionId}` : ''
}

/** 網址 ?level= 的值：只收清單裡的層級名稱，其他退回「全部」。 */
export function parseLevel(v: unknown): string {
  return typeof v === 'string' && INCUMBENT_LEVEL_LABELS.includes(v) ? v : ALL
}
