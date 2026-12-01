import type { RouteLocationNormalized } from 'vue-router'
import { supabasePublic } from '../supabase'
import { getDataSnapshot, mapPolicy, mapPolitician, useSupabase, type DataSnapshot } from '../../composables/useSupabase'
import type { Lineage, Policy, Politician, PoliticianElectionData, RawLineage, RawPolicy, RawPolitician } from '../../types'
import { lineagePeople, type PageSnapshot } from '../ssg/page-data'
import { lineageMateIds } from '../policy-chain'
import { mapLineage } from '../lineage'
import { electionPeers, firstScreenPeerRecord, peerPoolKey } from '../election-peers'
import { FOCUS_ON } from '../politician-focus-flag'
import { fetchPeerPool } from '../election-peers-query'
import { supabasePeerSource } from '../election-peers-source'
import { followMerged, isPoliticianId, type MergeLookup } from './merge-chain'

/**
 * 邊緣 SSR 的每頁資料載入器（2026-09-23，docs/PLAN-edge-ssr.md 第 1 步）。
 *
 * 跟 lib/ssg/page-data.ts 的切片邏輯一對一，但不是從全庫快照切，而是每個請求只向 Supabase 拿那一頁需要的表：
 * 人物頁＝那個人＋他的政見；政見頁＝那一筆＋同一條脈絡的政見＋同一人的政見＋被提到的人物。
 * 回的是同一個 PageSnapshot 型別，所以既有頁面元件與 applyDataSnapshot 零改動。
 */

/** 基礎資料（選舉／分類／地區）：每個 isolate 撈一次、10 分鐘後重撈；這三張表幾天才變一次 */
const DEFAULT_BASE_TTL_MS = 10 * 60 * 1000
let baseTtlMs = DEFAULT_BASE_TTL_MS
/** Worker 依環境變數 SSR_BASE_TTL_S 設定（cloudflare/worker-config.js 給預設與範圍）；不是正整數就忽略 */
export function setBaseTtlMs(ms: number): void {
  if (Number.isFinite(ms) && ms > 0) baseTtlMs = ms
}
let basePromise: Promise<DataSnapshot> | null = null
let baseAt = 0
export function loadBase(): Promise<DataSnapshot> {
  if (!basePromise || Date.now() - baseAt > baseTtlMs) {
    baseAt = Date.now()
    basePromise = (async () => {
      const { fetchAll } = useSupabase()
      await fetchAll()
      const full = getDataSnapshot()
      return {
        ...full,
        policiesComplete: false,
        regionStats: [],
        electoralDistrictAreas: [],
        policies: [],
        politicians: [],
        discussions: [],
        generatedAt: Date.now(),
      }
    })().catch((e) => { basePromise = null; throw e })
  }
  return basePromise
}

async function policiesOfPoliticians(ids: string[]): Promise<Policy[]> {
  if (ids.length === 0) return []
  // query-bounds: ok — 一個人的政見最多幾十筆
  const { data, error } = await supabasePublic.from('policies_with_logs').select('*').in('politician_id', ids).is('removed_at', null).order('id').limit(1000)
  if (error) throw new Error(`policies_with_logs by politician: ${error.message}`)
  return ((data ?? []) as RawPolicy[]).map(mapPolicy)
}

async function policiesByIds(ids: string[]): Promise<Policy[]> {
  if (ids.length === 0) return []
  // query-bounds: ok — 接力鏈最多幾十筆
  const { data, error } = await supabasePublic.from('policies_with_logs').select('*').in('id', ids.slice(0, 500)).order('id').limit(500)
  if (error) throw new Error(`policies_with_logs by id: ${error.message}`)
  return ((data ?? []) as RawPolicy[]).map(mapPolicy)
}

async function policiesOfLineage(lineageId: string): Promise<Policy[]> {
  // query-bounds: ok — 一條脈絡的政見最多幾十條
  const { data, error } = await supabasePublic.from('policies_with_logs').select('*').eq('lineage_id', lineageId).order('id').limit(500)
  if (error) throw new Error(`policies_with_logs by lineage: ${error.message}`)
  return ((data ?? []) as RawPolicy[]).filter((r) => !r.removed_at).map(mapPolicy)
}

/** 原始列（含已合併的）。人物頁要靠 merged_into 決定轉向，所以不在這裡濾 */
async function politicianRowsByIds(ids: string[]): Promise<RawPolitician[]> {
  if (ids.length === 0) return []
  // query-bounds: ok — 一頁提到的人物是個位數
  const { data, error } = await supabasePublic.from('politicians_with_elections').select('*').in('id', ids.slice(0, 200)).order('id').limit(200)
  if (error) throw new Error(`politicians_with_elections by id: ${error.message}`)
  return (data ?? []) as RawPolitician[]
}

async function politiciansByIds(ids: string[]): Promise<Politician[]> {
  return (await politicianRowsByIds(ids)).filter((r) => !r.merged_into).map(mapPolitician)
}

/**
 * 同選區其他候選人（2026-09-30）：撈法跟瀏覽器端同一份（lib/election-peers-query.ts），
 * 撈回來用 lib/election-peers.ts 的同一套規則篩＋排序，跟預渲染切片、頁面元件算的一致。
 * 沒有選區可列或查詢失敗回 null：這塊是加分項，不能讓整頁掛掉；回 null 時快照不標「名單完整」，瀏覽器端會自己再撈。
 */
async function peersOf(self: Politician, rec: PoliticianElectionData | undefined): Promise<{ key: string; peers: Politician[] } | null> {
  const key = peerPoolKey(rec)
  if (!key || !rec) return null
  try {
    const source = supabasePeerSource(supabasePublic, async (_label, query) => await query(new AbortController().signal))
    const pool = (await fetchPeerPool(source, rec)).map(mapPolitician)
    return { key, peers: electionPeers(self, pool, rec) }
  } catch (err) {
    console.warn(`[同選區參選人] ${self.id} 讀取失敗`, err)
    return null
  }
}

/** 要 301 到別的網址（例：已合併的人物 → 保留者） */
export interface PageRedirect { redirectTo: string }
export const isPageRedirect = (v: unknown): v is PageRedirect => !!v && typeof v === 'object' && typeof (v as PageRedirect).redirectTo === 'string'

/** 一位人物的合併指向（含已合併的列；politiciansByIds 會濾掉它們）。查無此人回 null */
async function mergeLookup(id: string): Promise<{ id: string; mergedInto: string | null } | null> {
  // query-bounds: ok — 主鍵查一列
  const { data, error } = await supabasePublic.from('politicians_with_elections').select('id, merged_into').eq('id', id).limit(1)
  if (error) {
    // id 不是 uuid 之類的請求錯誤＝查無此人；其他照常丟出（Worker 會退回代理 web.app）
    if (/invalid input syntax/i.test(error.message)) return null
    throw new Error(`politicians_with_elections merge lookup: ${error.message}`)
  }
  const row = ((data ?? []) as Array<{ id: string; merged_into: string | null }>)[0]
  return row ? { id: String(row.id), mergedInto: row.merged_into ? String(row.merged_into) : null } : null
}

export async function loadPoliticianPage(id: string): Promise<PageSnapshot | PageRedirect | null> {
  // 不是 uuid 的 id（/politician/12345、/politician/undefined）不用問資料庫：直接 404，不要讓 PostgREST 的型別錯誤變成 SSR 錯誤、退回代理回 200
  if (!isPoliticianId(id)) return null
  const base = await loadBase()
  const [rows, policies] = await Promise.all([politicianRowsByIds([id]), policiesOfPoliticians([id])])
  const row = rows[0]
  if (!row || row.merged_into) {
    // 查不到有兩種：真的沒有這個人，或已被軟合併。後者舊網址要 301 到保留的那一位，不能 404
    // （網址保持；2026-10-08 陳瑩 54472fee → 8aa6ee40，#466）。第一跳已經在手上，不再多查一次
    const first: MergeLookup = async (pid) => (row && pid === id ? { id: String(row.id), mergedInto: row.merged_into ? String(row.merged_into) : null } : mergeLookup(pid))
    const moved = await followMerged(id, first)
    return moved.kind === 'redirect' ? { redirectTo: `/politician/${moved.to}` } : null
  }
  const politicians = [mapPolitician(row)]
  // 只撈第一個畫面那一場的名單；網址指定別屆（?election=）時瀏覽器端掛載後再撈那一屆
  const electionDateOf = (electionId: number) => base.elections.find((e) => e.id === electionId)?.electionDate
  const found = await peersOf(politicians[0], firstScreenPeerRecord(politicians[0], policies, electionDateOf, FOCUS_ON))
  return { ...base, politicians: [...politicians, ...(found?.peers ?? [])], policies, ...(found ? { peerPoolKey: found.key } : {}) }
}

export async function loadPolicyPage(id: string): Promise<PageSnapshot | null> {
  const base = await loadBase()
  const [start] = await policiesByIds([id])
  if (!start) return null
  // 同一條脈絡的政見（#349 第二階段 A，原本沿 related_policies 逐跳撈接力鏈）＋同一人的全部政見（page-data 的 policy case 就是這兩份）
  const pool = new Map<string, Policy>([[String(start.id), start]])
  if (start.lineage?.id) for (const p of await policiesOfLineage(start.lineage.id)) pool.set(String(p.id), p)
  for (const p of await policiesOfPoliticians([String(start.politicianId)])) pool.set(String(p.id), p)
  const all = Array.from(pool.values())
  const keep = lineageMateIds(start, all)
  all.filter((p) => String(p.politicianId) === String(start.politicianId)).forEach((p) => keep.add(String(p.id)))
  const policies = all.filter((p) => keep.has(String(p.id)))
  const politicians = await politiciansByIds(Array.from(new Set(policies.map((p) => String(p.politicianId)))))
  return { ...base, policies, politicians }
}

/**
 * 政策脈絡頁（#349）：那一條脈絡（lineages_full）＋它的政見＋提到的人（政見提出者、參與者、前後任）。
 * 跟 lib/ssg/page-data.ts 的 lineage 切片同一份：lineages 只放這一條、lineagesComplete=false。
 */
export async function loadLineagePage(id: string): Promise<PageSnapshot | null> {
  const base = await loadBase()
  // query-bounds: ok — 主鍵查一列
  const { data, error } = await supabasePublic.from('lineages_full').select('*').eq('id', id).limit(1)
  if (error) {
    // id 不是 uuid 之類的請求錯誤＝找不到；其他照常丟出（Worker 會退回代理 web.app）
    if (/invalid input syntax/i.test(error.message)) return null
    throw new Error(`lineages_full: ${error.message}`)
  }
  const lineage = ((data ?? []) as RawLineage[]).map(mapLineage).find((l): l is Lineage => !!l)
  if (!lineage) return null
  // query-bounds: ok — 一條脈絡的政見最多幾十條
  const { data: rows, error: policyError } = await supabasePublic.from('policies_with_logs').select('*').eq('lineage_id', lineage.id).order('id').limit(500)
  if (policyError) throw new Error(`policies_with_logs by lineage: ${policyError.message}`)
  const policies = ((rows ?? []) as RawPolicy[]).filter((r) => !r.removed_at).map(mapPolicy)
  const people = lineagePeople(lineage, policies)
  const politicians = await politiciansByIds(people)
  return { ...base, policies, politicians, lineages: [lineage], lineagesComplete: false }
}

/** 路由 → 這一頁的快照；不是這一步負責的路由回 undefined（Worker 會退回代理 web.app） */
export async function loadPageData(to: RouteLocationNormalized): Promise<PageSnapshot | PageRedirect | null | undefined> {
  const param = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) ?? ''
  switch (to.name) {
    case 'politician': return await loadPoliticianPage(param(to.params.politicianId as string | string[]))
    case 'policy': return await loadPolicyPage(param(to.params.policyId as string | string[]))
    case 'lineage': return await loadLineagePage(param(to.params.lineageId as string | string[]))
    default: return undefined
  }
}
