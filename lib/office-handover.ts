/**
 * 首長職位的「上任 → 接任」一行字（視圖 office_handover，migration 20261130200000；兩邊開關預設關）。
 * 純函式，不碰 import.meta.env，Deno 測試可直接載入。
 */

export type HandoverRelation = 're_elected' | 'successor' | 'pending'

export interface OfficeHandoverRow {
  electionType: string
  region: string
  subRegion: string | null
  prevPoliticianId: string | null
  prevName: string | null
  prevStartDate: string | null
  nextPoliticianId: string | null
  nextName: string | null
  relation: HandoverRelation
}

export interface RawOfficeHandoverRow {
  election_type: string
  region: string
  sub_region: string | null
  prev_politician_id: string | null
  prev_name: string | null
  prev_start_date: string | null
  next_politician_id: string | null
  next_name: string | null
  relation: string
}

const RELATIONS: readonly HandoverRelation[] = ['re_elected', 'successor', 'pending']

/** 資料庫列 → 前端列；relation 不認得的列丟掉（回 null），不猜 */
export function mapHandoverRow(raw: RawOfficeHandoverRow): OfficeHandoverRow | null {
  if (!RELATIONS.includes(raw.relation as HandoverRelation)) return null
  return {
    electionType: raw.election_type,
    region: raw.region,
    subRegion: raw.sub_region,
    prevPoliticianId: raw.prev_politician_id,
    prevName: raw.prev_name,
    prevStartDate: raw.prev_start_date,
    nextPoliticianId: raw.next_politician_id,
    nextName: raw.next_name,
    relation: raw.relation as HandoverRelation,
  }
}

/** 「上任：某某（2022-12-25 起）／接任：待開票結果」；上一任沒有紀錄就只寫後半 */
export function handoverLine(row: OfficeHandoverRow): string {
  const parts: string[] = []
  if (row.prevName) {
    parts.push(row.prevStartDate ? `上任：${row.prevName}（${row.prevStartDate} 起）` : `上任：${row.prevName}`)
  }
  if (row.relation === 'pending' || !row.nextName) parts.push('接任：待開票結果')
  else if (row.relation === 're_elected') parts.push(`連任：${row.nextName}`)
  else parts.push(`接任：${row.nextName}`)
  return parts.join('／')
}

/** 縣市頁用：只留這個縣市的縣市長，以及（選了鄉鎮時）那個鄉鎮的首長 */
export function rowsForPlace(rows: readonly OfficeHandoverRow[], subRegion: string | null): OfficeHandoverRow[] {
  return rows.filter((r) => r.subRegion === null || (subRegion !== null && r.subRegion === subRegion))
}
