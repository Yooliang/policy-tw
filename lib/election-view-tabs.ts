import { isCentralElection } from './desk-level-groups'
import { electionPath } from './election-regions'

/**
 * 選舉頁 Hero 的檢視頁籤，選舉頁與政見矩陣頁共用（維護者 2026-10-07：矩陣頁進去要像第五個頁籤，頁首一致）。
 * VIEW_MODES 是網址參數 ?view= 的合法值；VIEW_TABS 是頁籤的文字（圖示在 components/ElectionHero.vue）。
 * 順序（2026-10-31）：候選人｜承諾｜PK 一組，串聯｜矩陣 一組（手機膠囊列在 PK 與串聯之間畫分隔線）。
 * short 是手機版用的兩字短標（使用者 2026-09-19：四顆要放進一排）。
 */
export const VIEW_MODES = ['politicians', 'pledges', 'comparison', 'issues'] as const
export type ElectionViewMode = typeof VIEW_MODES[number]

export const VIEW_TABS: ReadonlyArray<{ key: ElectionViewMode; label: string; short: string }> = [
  { key: 'politicians', label: '候選人', short: '候選人' },
  { key: 'pledges', label: '競選承諾', short: '承諾' },
  { key: 'comparison', label: '政見 PK', short: 'PK' },
  { key: 'issues', label: '議題串聯', short: '串聯' },
]

/** 這一屆有哪些檢視頁籤：中央選舉（只選總統副總統、立法委員）沒有跨層級可以串，不放「串聯」 */
export function viewTabsFor(types: readonly string[] | null | undefined): typeof VIEW_TABS {
  return isCentralElection(types) ? VIEW_TABS.filter((v) => v.key !== 'issues') : VIEW_TABS
}

/**
 * 從別的頁回到選舉頁開某個檢視：預設的「候選人」不帶參數（跟 useRegionQuerySync 寫網址的規則一致）；
 * 給了縣市就回那個縣市頁（/election/2026/台南市?view=pledges），沒給或是「全台」就回全台頁。
 */
export function electionViewLink(segment: number | string, view: ElectionViewMode, region?: string | null): { path: string; query?: { view: ElectionViewMode } } {
  const path = electionPath(segment, region)
  return view === 'politicians' ? { path } : { path, query: { view } }
}
