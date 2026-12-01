import type { supabasePublic } from './supabase'
import type { RawPolitician } from '../types'
import type { PeerSource } from './election-peers-query'
import { fetchAllPages, type PageResponse } from './fetch-all-pages'

/**
 * 同選區參選人的 Supabase 查詢（lib/election-peers-query.ts 的實作）。
 * run 由呼叫端給：瀏覽器端用 lib/retry.ts 的 withTimeoutAndRetry，邊緣 SSR 直接送一次。
 */
export type PeerQueryRunner = <T>(label: string, query: (signal: AbortSignal) => PromiseLike<T>) => Promise<T>

type Client = typeof supabasePublic

export function supabasePeerSource(client: Client, run: PeerQueryRunner): PeerSource<RawPolitician> {
  const rowsOf = async (label: string, query: (signal: AbortSignal) => PromiseLike<{ data: unknown }>): Promise<RawPolitician[]> =>
    ((await run(label, query)).data ?? []) as RawPolitician[]

  return {
    async byLevel(q) {
      const label = `同選區參選人 ${q.electionId}/${q.region}/${q.subRegion ?? ''}/${q.electionType}`
      // 一律分頁撈完：PostgREST 超過 1000 列會靜默截斷
      const { rows } = await fetchAllPages<RawPolitician>(label, (from, to) => run(`${label} ${from}-${to}`, (signal) =>
        client
          .rpc('get_politicians_by_level', { p_election_id: q.electionId, p_region: q.region, p_sub_region: q.subRegion, p_election_types: [q.electionType] })
          .order('id').range(from, to).abortSignal(signal).throwOnError()) as unknown as Promise<PageResponse<RawPolitician>>)
      return [...rows]
    },
    byPersonRegion(q) {
      return rowsOf(`同選區參選人（人物地區）${q.regions[0]}/${q.electionType}`, (signal) => {
        const base = client.from('politicians_with_elections').select('*').in('region', q.regions).eq('election_type', q.electionType)
        const narrowed = q.subRegions ? base.in('sub_region', q.subRegions) : base
        return narrowed.order('id').limit(1000).abortSignal(signal).throwOnError()
      })
    },
    async villageIds(q) {
      // query-bounds: ok — 一個村里的候選人最多個位數
      const { data } = await run(`同村里參選人 ${q.electionId}/${q.regionId}`, (signal) =>
        client.from('politician_elections').select('politician_id')
          .eq('election_id', q.electionId).eq('election_type', q.electionType).eq('region_id', q.regionId)
          .order('politician_id').limit(100).abortSignal(signal).throwOnError())
      return ((data ?? []) as Array<{ politician_id: string }>).map((r) => String(r.politician_id))
    },
    byIds(ids) {
      // query-bounds: ok — 一個村里的候選人最多個位數
      return rowsOf(`同村里參選人資料 ${ids.length}`, (signal) =>
        client.from('politicians_with_elections').select('*').in('id', ids.slice(0, 100)).order('id').limit(100).abortSignal(signal).throwOnError())
    },
  }
}
