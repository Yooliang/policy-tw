/**
 * 人物頁的左欄與頁首麵包屑停在哪一屆（2026-12-01：切到 2024 分頁，左欄要跟著換成 2024）。
 *
 *   年度分頁            → 那一屆；本人沒有該屆參選紀錄（只有內容）就只換屆別，不標職位與縣市
 *   基本資料            → 切過來之前看的那一屆（網址的 ?election=），沒有就最新一屆
 *   同選區候選人        → 最新一屆（那份名單就是最新一屆的同選區）
 *   未標屆別、開關關著  → 最新一屆
 */
import { isRunningCandidate } from './candidate-status.ts'
import { isCounty } from './election-regions.ts'
import { isYearKey, tabOfElectionParam, type YearTab } from './politician-focus.ts'

export interface ViewRecord {
  electionId: number
  electionType?: string
  region?: string
  candidacyStatus?: string | null
}

export interface ViewedElection<R extends ViewRecord> {
  electionId: number
  /** 本人那一屆的參選紀錄；沒有就是 undefined */
  record?: R
}

/** 本人某一屆的參選紀錄：有在選的優先，只剩退選的也算 */
export function recordOfElection<R extends ViewRecord>(records: readonly R[] | null | undefined, electionId: number): R | undefined {
  const own = (records ?? []).filter((r) => r.electionId === electionId)
  return own.find((r) => isRunningCandidate(r.candidacyStatus as Parameters<typeof isRunningCandidate>[0])) ?? own[0]
}

export function viewedElection<R extends ViewRecord>(input: {
  /** 目前分頁（lib/politician-focus.ts 的 key）；開關關著傳空字串 */
  activeKey: string
  electionParam: unknown
  tabs: readonly YearTab[]
  records: readonly R[]
  latest: R | undefined
}): ViewedElection<R> | null {
  const { activeKey, electionParam, tabs, records, latest } = input
  const tab = isYearKey(activeKey)
    ? tabs.find((t) => t.key === activeKey)
    : activeKey === 'profile' ? tabOfElectionParam(electionParam, tabs) : undefined
  const id = tab?.electionId
  if (id !== undefined && id !== null) return { electionId: id, record: recordOfElection(records, id) }
  return latest ? { electionId: latest.electionId, record: latest } : null
}

/** 左欄標哪個層級與縣市：沒有該屆紀錄都不標；不分縣市的職位（總統、不分區）標「全台」 */
export function personHighlight(record: ViewRecord | undefined, levels: readonly string[]): { type: string; county: string } {
  if (!record) return { type: '', county: '' }
  const type = levels.includes(record.electionType ?? '') ? record.electionType! : ''
  return { type, county: isCounty(record.region) ? record.region : 'All' }
}
