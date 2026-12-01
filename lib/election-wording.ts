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
