/**
 * 人物頁桌面版左側（最左窄欄高亮、延伸欄、頁首開抽屜的判斷）與頁首麵包屑跟著「從哪裡進來」換組。
 * 入口記在瀏覽紀錄那一筆的 history.state（網址不變），所以重新整理、上一頁、下一頁仍是當時那一組。
 * 這裡只放純函式；寫入瀏覽紀錄在 composables/usePersonEntry.ts。
 * 麵包屑：政見、參與、搜尋組只寫「大選單 › 人名」；選舉組走選舉路徑、跟年度分頁。結構化資料的麵包屑不看這裡。
 */
import { sectionOfRoute, type DeskSection } from './desk-sections.ts'

export type PersonEntry = Extract<DeskSection, 'policy' | 'election' | 'join' | 'search'>

/** history.state 上的欄位名 */
export const PERSON_ENTRY_KEY = 'deskFrom'

/** 沒有從站內哪一組進來（直接開網址、分享、搜尋引擎、首頁、關於）：選舉篩選。預渲染與第一次 hydrate 也是這一組 */
export const DEFAULT_PERSON_ENTRY: PersonEntry = 'election'

const ENTRIES: ReadonlySet<string> = new Set<PersonEntry>(['policy', 'election', 'join', 'search'])

export function parsePersonEntry(raw: unknown): PersonEntry | null {
  return typeof raw === 'string' && ENTRIES.has(raw) ? (raw as PersonEntry) : null
}

export interface EntrySource {
  name?: unknown
  path: string
}

/**
 * 人物頁的麵包屑中間層要不要換成「大選單」：政見、參與、搜尋回該組；
 * 選舉（含直接開網址、掛載前）回 null，照原本的選舉路徑。
 */
export function entryCrumbSection(section: DeskSection | null): Exclude<PersonEntry, 'election'> | null {
  const entry = parsePersonEntry(section)
  return entry === 'election' ? null : entry
}

/** 個人頁、脈絡關係圖在左欄歸屬表裡沒有位置（它們自己的左欄不改），這裡只認它們是哪一組的入口 */
const isProfilePage = (from: EntrySource) => from.path === '/profile'

/**
 * 從哪一頁進來 → 哪一組；認不出回 null。
 * @param policySection 來源是政見詳情頁時，那一頁當下算出來的組別（選前承諾＝選舉，其餘＝政見）
 */
export function entryOfSource(from: EntrySource, policySection?: DeskSection | null): PersonEntry | null {
  if (isProfilePage(from)) return 'join'
  if (from.name === 'lineage-graph') return 'policy'
  if (from.name === 'policy' && policySection) return parsePersonEntry(policySection)
  return parsePersonEntry(sectionOfRoute(from.name))
}

/**
 * 進到人物頁時這一筆瀏覽紀錄該記哪一組。
 * 順序：紀錄上已經有的（重新整理、上一頁、下一頁、同頁換年度、搜尋視窗明確帶的）不覆蓋 →
 * 人物頁跳人物頁沿用 → 看來源頁 → 選舉。
 */
export function resolvePersonEntry(input: {
  existing: unknown
  from: EntrySource
  /** 離開的那一頁是人物頁時，它當時的組別 */
  previousEntry: PersonEntry | null
  policySection?: DeskSection | null
}): PersonEntry {
  const kept = parsePersonEntry(input.existing)
  if (kept) return kept
  const derived = input.from.name === 'politician' ? input.previousEntry : entryOfSource(input.from, input.policySection)
  return derived ?? DEFAULT_PERSON_ENTRY
}

/** 參與組裡原本整頁載入人物頁的三頁（任務清單、AI 協作動態、個人頁）：改站內換頁後要自己回到頁頂 */
export function opensPersonAtTop(from: EntrySource): boolean {
  return from.name === 'tasks' || from.name === 'contributions' || isProfilePage(from)
}

/**
 * 端點回的人物頁網址（絕對網址，網域是站點設定值）→ 站內相對路徑，讓連結走站內換頁；
 * 不是人物頁網址回 null，呼叫端照原本的一般連結。
 */
export function inSitePersonPath(url: string | null | undefined): string | null {
  if (!url) return null
  try {
    const u = new URL(url, 'https://site.invalid')
    return /^\/politician\/[^/]+$/.test(u.pathname) ? `${u.pathname}${u.search}${u.hash}` : null
  } catch {
    return null
  }
}
