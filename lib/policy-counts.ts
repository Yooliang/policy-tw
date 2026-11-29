/**
 * 每人每屆的承諾數／政見數（#982 延伸）。
 *
 * 選舉頁候選人卡片的「N 項承諾」與縣市頁 SEO 描述的「已收錄政見 N 項」以前要掃整份政見清單才算得出來，
 * 後來讀視圖 politician_election_policy_counts、掛載後另撈一趟（人物先出現、數字後出現）。
 * 2026-11-29 起數字存在人物列表本來就讀的那一列上：politician_elections.pledge_count／policy_count，
 * 視圖 politicians_with_elections 的 elections[] 每筆帶 pledgeCount／policyCount（migration 20261129040000），
 * 所以人物一到、數字就在，瀏覽器端沒有第二趟請求。
 * 純函式、不 import supabase client：建置端、瀏覽器與 deno 測試共用。
 */
import type { Politician } from '../types'

export interface PolicyCounts { pledge: number; policy: number }
export type PolicyCountMap = Record<string, PolicyCounts>
export interface ElectionPolicyCounts { map: PolicyCountMap }
/** 屆別（elections.id）→ 該屆這批人的對照 */
export type PolicyCountsByElection = Record<number, ElectionPolicyCounts>

/** 視圖 politician_election_policy_counts 的列（欄位名同 migration 20261118120000；預渲染補數字與對帳用） */
export interface RawPolicyCountRow { politician_id: string; election_id: number; pledge_count: number; policy_count: number }

/**
 * 從政見清單自己算視圖那一份（預渲染時資料庫還沒套上新欄位的那幾分鐘的退路，以及跟資料庫對帳用）。
 * 規則跟視圖一致：只算有屆別的；承諾＝status 為 Campaign Pledge。呼叫端要先濾掉已移除的政見（全域 state 本來就沒有）。
 */
export function rawRowsFromPolicies(
  policies: ReadonlyArray<{ politicianId: string | number; electionId?: number; status: unknown }>,
): RawPolicyCountRow[] {
  const acc = new Map<string, RawPolicyCountRow>()
  for (const p of policies) {
    if (p.electionId === undefined || p.electionId === null) continue
    const key = `${p.electionId}|${p.politicianId}`
    const row = acc.get(key) ?? { politician_id: String(p.politicianId), election_id: p.electionId, pledge_count: 0, policy_count: 0 }
    row.policy_count += 1
    if (String(p.status) === 'Campaign Pledge') row.pledge_count += 1
    acc.set(key, row)
  }
  return [...acc.values()]
}

/** 這個人這一屆的承諾數，直接讀他那一屆的參選列；沒有那一屆的列、或資料庫還沒帶數字＝undefined（不知道，不是 0） */
export function pledgeCountOfPolitician(
  politician: Pick<Politician, 'elections'>,
  electionId: number | undefined,
): number | undefined {
  if (electionId === undefined) return undefined
  return politician.elections?.find((e) => e.electionId === electionId)?.pledgeCount
}

/**
 * 全域人物 → 每屆的 id→數字對照（排序用的「政見數」與 SEO 描述讀它）。
 * 只收參選列上真的帶了數字的；沒有數字的列（舊視圖）不進對照，讀的人當 0。
 */
export function countsStateFromPoliticians(
  politicians: ReadonlyArray<Pick<Politician, 'id' | 'elections'>>,
): PolicyCountsByElection {
  const out: PolicyCountsByElection = {}
  for (const p of politicians) {
    for (const e of p.elections ?? []) {
      if (typeof e.pledgeCount !== 'number' && typeof e.policyCount !== 'number') continue
      const slot = out[e.electionId] ?? (out[e.electionId] = { map: {} })
      slot.map[String(p.id)] = { pledge: e.pledgeCount ?? 0, policy: e.policyCount ?? 0 }
    }
  }
  return out
}

/** 這個人這一屆的承諾數；對照不在或沒這個人＝0 */
export function pledgeCountOf(
  state: PolicyCountsByElection,
  electionId: number | undefined,
  politicianId: string | number,
): number {
  if (electionId === undefined) return 0
  return state[electionId]?.map[String(politicianId)]?.pledge ?? 0
}

/** 傳進來的這些人在這一屆的政見總筆數（SEO 描述用） */
export function policyCountOfPeople(
  state: PolicyCountsByElection,
  electionId: number | undefined,
  people: ReadonlyArray<{ id: string | number }>,
): number {
  if (electionId === undefined) return 0
  const map = state[electionId]?.map
  if (!map) return 0
  let n = 0
  const seen = new Set<string>()
  for (const p of people) {
    const k = String(p.id)
    if (seen.has(k)) continue
    seen.add(k)
    n += map[k]?.policy ?? 0
  }
  return n
}

/**
 * 預渲染的退路：資料庫還沒套上新欄位（CI 先建置、db push 還沒跑完的空窗）時，
 * 參選列上沒有 pledgeCount／policyCount，用已載入的政見自己算補上（沒有政見的那一屆＝真的 0）。
 * 已經帶數字的列一個字不動。回傳新陣列（不改傳進來的物件）與補了幾列。
 */
export function fillCountsFromPolicies(
  politicians: ReadonlyArray<Politician>,
  policies: ReadonlyArray<{ politicianId: string | number; electionId?: number; status: unknown }>,
): { politicians: Politician[]; filled: number } {
  const byKey = new Map(rawRowsFromPolicies(policies).map((r) => [`${r.election_id}|${r.politician_id}`, r]))
  let filled = 0
  const out = politicians.map((p) => {
    if (!p.elections?.some((e) => typeof e.pledgeCount !== 'number' || typeof e.policyCount !== 'number')) return p
    const elections = p.elections.map((e) => {
      if (typeof e.pledgeCount === 'number' && typeof e.policyCount === 'number') return e
      filled += 1
      const r = byKey.get(`${e.electionId}|${p.id}`)
      return { ...e, pledgeCount: r?.pledge_count ?? 0, policyCount: r?.policy_count ?? 0 }
    })
    return { ...p, elections }
  })
  return { politicians: out, filled }
}

/**
 * 這一頁原始人物列的每一筆參選列都帶了承諾數與政見數嗎？
 * 瀏覽器端的 IndexedDB 短期快取（10 分鐘）可能存著數字上線之前的舊列：沒帶數字的快取當沒有，改打網路。
 */
export function rawPageHasCounts(
  rows: ReadonlyArray<{ elections?: ReadonlyArray<{ pledgeCount?: number | null; policyCount?: number | null }> }> | null | undefined,
): boolean {
  return (rows ?? []).every((r) => (r.elections ?? []).every((e) => typeof e.pledgeCount === 'number' && typeof e.policyCount === 'number'))
}

/** 參選列上的數字合計（對帳用：跟政見清單自算的合計比） */
export function sumCountsOf(politicians: ReadonlyArray<Pick<Politician, 'elections'>>): { pledge: number; policy: number } {
  let pledge = 0
  let policy = 0
  for (const p of politicians) for (const e of p.elections ?? []) { pledge += e.pledgeCount ?? 0; policy += e.policyCount ?? 0 }
  return { pledge, policy }
}
