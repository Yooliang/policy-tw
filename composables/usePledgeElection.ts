import type { useSupabase } from './useSupabase'
import { sectionOfPolicy } from '../lib/desk-sections'
import { isElectionVoted, stageOfPolicy } from '../lib/policy-stage'
import type { Election } from '../types'

type PledgeData = Pick<ReturnType<typeof useSupabase>, 'policies' | 'politicians' | 'getElectionById'>

/**
 * 政見詳情頁那一條如果是選前的承諾（屬於某一屆），回那一屆；否則（當選後的政見、任內施政、資料還沒到）回 undefined。
 * 左欄歸屬（useDeskSection）與「從政見詳情進人物頁算哪一組」（usePersonEntry）共用。
 */
export function pledgeElectionOfPolicy(policyId: unknown, { policies, politicians, getElectionById }: PledgeData): Election | undefined {
  const p = policies.value.find(x => String(x.id) === String(policyId))
  if (!p || typeof p.electionId !== 'number') return undefined
  const election = getElectionById(p.electionId)
  const politician = politicians.value.find(c => String(c.id) === String(p.politicianId))
  // 已投票的屆要看提出者有沒有當選才分得出承諾／政見；人物還沒載入時先維持原狀，免得畫面先跳一下
  if (!politician && isElectionVoted(election?.electionDate)) return undefined
  const stage = stageOfPolicy(p, politician, id => getElectionById(id)?.electionDate)
  return sectionOfPolicy(stage, p.electionId) === 'election' ? election : undefined
}
