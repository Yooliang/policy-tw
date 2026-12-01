/**
 * 中央選舉的屆別標籤照「本人那一屆選什麼」寫（2026-12-01 維護者回報：立委頁上出現「2024 總統大選政見」）：
 * 「2024 立委政見」「2024 立委選舉承諾」。叫政見還是承諾照既有規則（lib/policy-stage.ts），這裡只換稱呼；
 * 地方屆、補選與重行選舉照舊用選舉簡稱。不改資料庫的 elections.short_name。
 */
import { isCentralElection } from './desk-level-groups.ts'

export interface WordingElection {
  types?: readonly string[]
  electionDate?: string
  electionReason?: string
}

const OFFICE_WORDS: Record<string, string> = { 立法委員: '立委', 總統副總統: '總統副總統' }

/**
 * 一場選舉顯示用的簡稱：同一屆合辦總統副總統與立法委員（定期改選）叫「2024 總統立委選舉」，
 * 不照資料庫的 elections.short_name（只寫總統，立委頁上讀起來是錯的）；其他選舉原樣回傳。
 * 只在讀取端轉一次（composables/useSupabase 的 mapElection），瀏覽器、邊緣渲染、預渲染都走那裡。
 */
export function displayElectionShortName(election: WordingElection, shortName: string): string {
  const joint = !!election.types?.includes('總統副總統') && election.types.includes('立法委員')
  if (!joint || (election.electionReason && election.electionReason !== 'regular')) return shortName
  const year = election.electionDate?.slice(0, 4)
  return year ? `${year} 總統立委選舉` : shortName
}

/** 定期改選的中央選舉回「2024 立委」；不知道本人職位回「2024 中央選舉」；其他選舉回 null */
export function centralElectionName(election: WordingElection | undefined, officeType: string | undefined): string | null {
  if (!election || !isCentralElection(election.types)) return null
  if (election.electionReason && election.electionReason !== 'regular') return null
  const year = election.electionDate?.slice(0, 4)
  return year ? `${year} ${OFFICE_WORDS[officeType ?? ''] ?? '中央選舉'}` : null
}

/** 屆別＋承諾／政見：中央選舉的承諾寫「選舉承諾」；其他維持「選舉簡稱＋詞」 */
export function termTitle(election: WordingElection | undefined, officeType: string | undefined, word: string, fallbackName: string): string {
  const central = centralElectionName(election, officeType)
  if (!central) return `${fallbackName}${word}`
  return `${central}${word === '承諾' ? '選舉承諾' : word}`
}
