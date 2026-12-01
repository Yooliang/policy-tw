/**
 * 桌面版延伸欄的「層級」「縣市」兩組清單——選舉頁與人物頁共用同一份（2026-11-01 小良哥）：
 * 選舉頁用按鈕（點了呼叫選舉頁自己的函式），人物頁用連結（點了到該屆選舉頁對應的分頁與縣市）。
 * 兩邊只差「每一項怎麼做出來」（make），層級順序、名稱、縣市清單都在這裡。
 */
import { ElectionType } from '../types'
import type { DeskGroup, DeskItem } from '../lib/desk-nav-types'
import { positionSpec } from './election-levels'
import { electionPath, isCounty, SPECIAL_MUNICIPALITIES, TAIWAN_COUNTIES } from './election-regions'

/** 層級分頁（固定五個，順序＝選舉頁分頁條） */
export const LEVEL_TAB_TYPES: string[] = [ElectionType.MAYOR, ElectionType.COUNCILOR, ElectionType.TOWNSHIP_MAYOR, ElectionType.REPRESENTATIVE, ElectionType.CHIEF]

/** 中央選舉的職位（順序＝清單順序） */
export const CENTRAL_LEVEL_TYPES: string[] = [ElectionType.PRESIDENT, ElectionType.LEGISLATOR]

/** 這一屆只選中央職位（總統副總統、立法委員）。職位清單空的（舊快取）當地方屆 */
export function isCentralElection(types: readonly string[] | null | undefined): boolean {
  return !!types?.length && types.every(t => CENTRAL_LEVEL_TYPES.includes(t))
}

/** 一場選舉的層級清單：中央選舉照它實際在選的職位；其餘維持固定的地方五個（補選、重行選舉也一樣） */
export function levelTypesOfElection(types: readonly string[] | null | undefined): string[] {
  return isCentralElection(types) ? CENTRAL_LEVEL_TYPES.filter(t => types!.includes(t)) : LEVEL_TAB_TYPES
}

/**
 * 選舉頁停在哪個層級分頁：指定的（網址、點選）要是這一屆有的；否則取第一個。
 * 中央選舉的縣市頁預設立法委員（那一頁講的是這個縣市；總統副總統不分縣市），全台頁預設總統副總統。
 * 記住的地方分頁（例如縣市長）在中央選舉不在清單裡，自然不生效。
 */
export function activeLevelTab(levels: readonly string[], requested: string, region: string): string {
  if (levels.includes(requested)) return requested
  if (region !== 'All' && levels.includes(ElectionType.LEGISLATOR)) return ElectionType.LEGISLATOR
  return levels[0]!
}

/** 選舉頁摘要裡「這一屆選什麼、怎麼看」那一句：照那一屆的職位寫 */
export function electionScopeText(types: readonly string[] | null | undefined): string {
  if (isCentralElection(types)) {
    return `${levelTypesOfElection(types).join('、')}，${types!.includes(ElectionType.LEGISLATOR) ? '依縣市與選區查看' : '全國一場'}`
  }
  if (types?.length === 1) return `${displayLabel(types[0]!)}，依縣市查看`
  return '縣市長、議員、鄉鎮市長到村里長，依縣市與鄉鎮篩選'
}

/** 顯示用名稱：鄉鎮市長→鄉鎮市區長、鄉鎮市民代表→鄉鎮市區民代表（只改畫面文字；資料庫值、錨點與比對一律用原名） */
const DISPLAY_LABELS: Record<string, string> = { 鄉鎮市長: '鄉鎮市區長', 鄉鎮市民代表: '鄉鎮市區民代表' }
export const displayLabel = (label: string) => DISPLAY_LABELS[label] ?? label

/** 分頁與區塊標題用的名稱；直轄市頁的「縣市長」「縣市議員」叫「直轄市長」「直轄市議員」 */
export function levelTabLabel(type: string, region: string): string {
  if (region !== 'All' && (SPECIAL_MUNICIPALITIES as readonly string[]).includes(region)) {
    if (type === ElectionType.MAYOR) return '直轄市長'
    if (type === ElectionType.COUNCILOR) return '直轄市議員'
  }
  return displayLabel(positionSpec(type)?.label ?? type)
}

export type DeskItemMaker = (kind: 'level' | 'county', key: string, label: string, active: boolean, dim?: boolean) => DeskItem

/** 層級＋縣市兩組；activeType／region（'All'＝全台、空字串＝都不標）決定哪一項標成選中 */
export function levelCountyGroups(activeType: string, region: string, make: DeskItemMaker, levelDim: (type: string) => boolean = () => false, levels: readonly string[] = LEVEL_TAB_TYPES): DeskGroup[] {
  return [
    { key: 'levels', title: '層級', blocks: [levels.map(t => make('level', t, levelTabLabel(t, region), t === activeType, levelDim(t)))] },
    { key: 'county', title: '縣市', blocks: [[
      make('county', 'All', '全台', region === 'All'),
      ...TAIWAN_COUNTIES.map(c => make('county', c, c, region === c)),
    ]] },
  ]
}

/**
 * 連結版（人物頁、承諾頁）：層級連結到該屆選舉頁的 ?tab=，縣市連結到該屆該縣市頁（沿用選舉頁自己的網址格式）。
 * 總統副總統是全國一組、不分縣市：它的層級連結固定到全台頁；停在這一層時點某個縣市，改帶該屆的立法委員。
 */
export function levelCountyLinkGroups(seg: string, type: string, county: string, levels: readonly string[] = LEVEL_TAB_TYPES): DeskGroup[] {
  const to = (region: string, tab: string) => ({ to: electionPath(seg, region === 'All' ? null : region) + (tab ? `?tab=${encodeURIComponent(tab)}` : '') })
  const countyTab = (region: string) => {
    if (type !== ElectionType.PRESIDENT || region === 'All') return type
    return levels.includes(ElectionType.LEGISLATOR) ? ElectionType.LEGISLATOR : ''
  }
  return levelCountyGroups(type, county, (kind, key, label, active, dim) => ({
    key, label, active, dim,
    ...(kind === 'level' ? to(key === ElectionType.PRESIDENT ? 'All' : county, key) : to(key, countyTab(key))),
  }), undefined, levels)
}

/**
 * 承諾 → 提出者在該屆的參選紀錄 → 層級與縣市；沒有該屆參選紀錄才退回承諾自己（所屬脈絡）的縣市（層級就不標）。
 * 縣市不是 22 縣市之一（全台、中央、空白）一律當「全台」。
 */
export function pledgeLevelRegion(
  records: ReadonlyArray<{ electionId: number; electionType?: string; region?: string }> | null | undefined,
  electionId: number,
  policyRegion?: string | null,
  levels: readonly string[] = LEVEL_TAB_TYPES,
): { type: string; county: string } {
  const rec = records?.find(r => r.electionId === electionId)
  const type = rec && levels.includes(rec.electionType ?? '') ? rec.electionType! : ''
  const region = (rec ? rec.region : policyRegion) ?? ''
  return { type, county: isCounty(region) ? region : 'All' }
}
