import { normalizeRegionName, regionNameVariants } from './region-name.ts'

/**
 * 同選區參選人的撈法（只決定「要問哪幾件事」，實際查詢在 lib/election-peers-source.ts）。
 * 邊緣 SSR 與瀏覽器端共用，兩邊拿到同一池人；只撈那一個選區需要的資料，不載整份人物。
 */

export interface PeerTarget {
  electionId: number
  electionType?: string
  region: string
  subRegion?: string
  village?: string
  regionId?: number | string
}

export interface PeerRow {
  id: string
  merged_into?: string | null
}

export interface PeerSource<R extends PeerRow> {
  /** 依參選紀錄的 region_id 對縣市（與鄉鎮／選舉區）撈 */
  byLevel(q: { electionId: number; electionType: string; region: string; subRegion: string | null }): Promise<R[]>
  /** 依人物欄位的地區撈：參選紀錄沒有 region_id 的人，名單上的地區取自人物欄位，byLevel 撈不到 */
  byPersonRegion(q: { electionType: string; regions: string[]; subRegions: string[] | null }): Promise<R[]>
  /** 同一個村里的參選人 id */
  villageIds(q: { electionId: number; electionType: string; regionId: number | string }): Promise<string[]>
  byIds(ids: string[]): Promise<R[]>
}

/** 選舉區只記在參選紀錄上的職位：人物欄位補不出它們的選舉區 */
const DISTRICT_ON_RECORD_ONLY: readonly string[] = ['縣市議員', '立法委員']

async function candidates<R extends PeerRow>(source: PeerSource<R>, t: PeerTarget, electionType: string): Promise<R[]> {
  // 村里長一個縣市上千人，只撈同一個村里
  if (electionType === '村里長') {
    if (!t.regionId) return []
    const ids = await source.villageIds({ electionId: t.electionId, electionType, regionId: t.regionId })
    return ids.length > 0 ? await source.byIds([...new Set(ids)]) : []
  }
  const countyWide = electionType === '縣市長'
  const subRegion = countyWide ? null : normalizeRegionName(t.subRegion) || null
  const skipPerson = DISTRICT_ON_RECORD_ONLY.includes(electionType) && subRegion !== null
  const [byLevel, byPerson] = await Promise.all([
    source.byLevel({ electionId: t.electionId, electionType, region: normalizeRegionName(t.region), subRegion }),
    skipPerson
      ? Promise.resolve([] as R[])
      : source.byPersonRegion({ electionType, regions: regionNameVariants(t.region), subRegions: subRegion === null ? null : regionNameVariants(subRegion) }),
  ])
  return [...byLevel, ...byPerson]
}

/**
 * 那個選區的參選人池（含本人、去重、不含已合併的列）。是不是同一屆同一區由 electionPeers 再比一次。
 * 任何一支查詢失敗就整個丟錯：少一半的名單跟完整的名單在畫面上分不出來。
 */
export async function fetchPeerPool<R extends PeerRow>(source: PeerSource<R>, target: PeerTarget): Promise<R[]> {
  if (!target.electionType) return []
  const rows = await candidates(source, target, target.electionType)
  const byId = new Map<string, R>()
  for (const r of rows) if (!r.merged_into && !byId.has(r.id)) byId.set(r.id, r)
  return [...byId.values()]
}
