import type { Policy, Politician } from '../types.ts'
import { isElectionVoted, taipeiToday } from './policy-stage.ts'

/**
 * 「查兌現情形」按鈕要不要出現（2026-11-30 擁有者裁示：就任前不顯示）。
 *
 * 規則：競選承諾要等「本人在那一屆當選、而且任期已經開始」才查得到兌現；就任前一律不給按鈕（也不留灰字）。
 * 任內的政見（不是競選承諾）不受影響，照舊給「查進度」。資料缺（沒有投票日、沒有當選紀錄）一律當成不顯示。
 *
 * 任期開始日跟資料庫的 office_term_start 同一份規則（屆別年份＋選舉別）：
 * 地方公職 12/25、立法委員 2/1、總統副總統 5/20。
 */
export function termStartOf(electionDate: string | null | undefined, electionType?: string | null): string | null {
  const year = electionDate?.slice(0, 4)
  if (!year || !/^\d{4}$/.test(year)) return null
  const t = electionType ?? ''
  if (t.includes('總統')) return `${year}-05-20`
  if (t.includes('立法委員') || t.includes('立委')) return `${year}-02-01`
  return `${year}-12-25`
}

export interface FulfillmentGateInput {
  /** 這條是不是競選承諾（status＝Campaign Pledge）；不是就是任內政見 */
  isCampaign: boolean
  electionDate?: string | null
  electionType?: string | null
  candidacyStatus?: string | null
  /** 本人現任公職裡有沒有這一屆選出來的任期（任期表已判過「已就任」，當作第二道依據） */
  hasCurrentOfficeForElection?: boolean
}

export function canCheckFulfillment(input: FulfillmentGateInput, today: string = taipeiToday()): boolean {
  if (!input.isCampaign) return true
  if (input.hasCurrentOfficeForElection) return true
  if (input.candidacyStatus !== 'elected') return false
  if (!isElectionVoted(input.electionDate, today)) return false
  const start = termStartOf(input.electionDate, input.electionType)
  return start !== null && start <= today
}

/**
 * 那一屆的任期開始了沒（任期開始日當天起算）：本人現任公職裡有這一屆的任期，或當選、投完票而且任期開始日已到。
 * 就是上面競選承諾那一條規則，人物頁的屆別標籤（lib/politician-focus.ts）共用，不另寫一套。
 */
export function isTermUnderway(input: Omit<FulfillmentGateInput, 'isCampaign'>, today: string = taipeiToday()): boolean {
  return canCheckFulfillment({ ...input, isCampaign: true }, today)
}

/**
 * 政見頁與深度分析頁共用：從政見、人物、選舉日組出判斷輸入。人物還沒載入＝沒有參選紀錄，自然判不顯示。
 */
export function canCheckFulfillmentOfPolicy(
  policy: Pick<Policy, 'electionId'> & { status: unknown },
  politician: Pick<Politician, 'elections' | 'offices'> | null | undefined,
  electionDate: string | null | undefined,
  isCampaign: boolean,
  today?: string,
): boolean {
  const eid = policy.electionId
  const rec = politician?.elections?.find((e) => e.electionId === eid)
  return canCheckFulfillment({
    isCampaign,
    electionDate: electionDate ?? rec?.electionDate,
    electionType: rec?.electionType ?? rec?.position,
    candidacyStatus: rec?.candidacyStatus,
    hasCurrentOfficeForElection: !!politician?.offices?.some((o) => o.electionId === eid),
  }, today)
}
