/**
 * 政見詳情頁畫面上的麵包屑跟左欄大選單走：選舉是特化的路徑，其它依當下的大選單。
 * 左欄是哪一組由 composables/useDeskSection.ts 判定；結構化資料的麵包屑不看這裡。
 */
import type { DeskSection } from './desk-sections.ts'

/** 跟 composables/usePageHead 的 BreadcrumbItem 同形；這支要零依賴（deno 直接測），所以不 import 它 */
interface Crumb {
  name: string
  path?: string
  short?: string
}

/** 跟左側圖示列點「政見」去同一頁 */
const POLICY_ROOT: Crumb = { name: '政見', path: '/tracking' }

/**
 * 左欄是「政見」組回「政見 › 人名 › 標題」；其他組回 null，呼叫端照原本的選舉路徑。
 * 手機版最後一段的短名用「本政見」，免得跟第一段的「政見」撞字。
 * @param items 原本的路徑，最後兩段固定是人物與本政見
 */
export function policySectionCrumbs(section: DeskSection | null, items: readonly Crumb[]): Crumb[] | null {
  if (section !== 'policy' || items.length < 2) return null
  const [person, title] = items.slice(-2) as [Crumb, Crumb]
  return [POLICY_ROOT, person, { ...title, short: '本政見' }]
}
