/**
 * 人物頁「同選區候選人」（2026-12-01：台北市長頁整個沒有分頁、台中市長頁只列 1 位——名單是拿瀏覽器剛好載過的人物算的）。守三件事：
 *   1. 同屆、同職位、同選區的其他參選人全部列出（含落選，退選不列），沒有人數上限
 *   2. 撈法只問那一個選區，查詢失敗整個丟錯，不回半份名單
 *   3. 頁面只用「整個選區的人物池」算名單，不用全域人物清單
 */
import { assert, assertEquals, assertRejects } from 'jsr:@std/assert@1'
import { electionPeers, peerPoolKey } from './election-peers.ts'
import { fetchPeerPool, type PeerRow, type PeerSource } from './election-peers-query.ts'
import type { CandidacyStatus, Politician, PoliticianElectionData } from '../types.ts'

const rec = (over: Partial<PoliticianElectionData> = {}): PoliticianElectionData =>
  ({ electionId: 2026, electionDate: '2026-11-28', electionType: '縣市長', region: '台中市', candidacyStatus: 'filed', position: '', ...over }) as PoliticianElectionData
const person = (id: string, ...elections: PoliticianElectionData[]): Politician =>
  ({ id, name: id, elections }) as unknown as Politician
const status = (s: CandidacyStatus) => rec({ candidacyStatus: s })

Deno.test('同選區：當選、落選都列，退選與本人、已合併的不列', () => {
  const self = person('self', status('elected'))
  const merged = { ...person('merged', status('filed')), mergedInto: 'x' }
  const pool = [self, person('lost', status('not_elected')), person('quit', status('withdrawn')), merged, person('run', status('filed'))]
  assertEquals(electionPeers(self, pool).map((p) => p.id), ['lost', 'run'])
})

Deno.test('沒有人數上限（2022 台北市議員第06選區本人之外有 26 位）', () => {
  const district = rec({ electionType: '縣市議員', subRegion: '第06選舉區' })
  const pool = Array.from({ length: 27 }, (_, i) => person(`p${i}`, district))
  assertEquals(electionPeers(pool[0], pool).length, 26)
})

Deno.test('不同屆、不同職位、不同選舉區不列；臺與台算同一個地方', () => {
  const self = person('self', rec({ electionId: 2024, electionDate: '2024-01-13', electionType: '立法委員', subRegion: '臺中市第07選區' }))
  const same = person('same', rec({ electionId: 2024, electionType: '立法委員', subRegion: '台中市第07選區' }))
  const pool = [
    same,
    person('otherDistrict', rec({ electionId: 2024, electionType: '立法委員', subRegion: '臺中市第06選區' })),
    person('otherYear', rec({ electionId: 2020, electionType: '立法委員', subRegion: '臺中市第07選區' })),
    person('otherType', rec({ electionId: 2024, electionType: '縣市議員', subRegion: '臺中市第07選區' })),
  ]
  assertEquals(electionPeers(self, pool).map((p) => p.id), ['same'])
  assertEquals(peerPoolKey(self), peerPoolKey(same))
})

Deno.test('村里只有村里長要比：代表紀錄上的村里是從人物欄位補的，不同村里仍是同一區（2022 斗六市代表）', () => {
  const rep = (village?: string) => rec({ electionType: '鄉鎮市民代表', region: '雲林縣', subRegion: '斗六市', village })
  const self = person('self', rep())
  const other = person('other', rep('鎮北里'))
  assertEquals(electionPeers(self, [self, other]).map((p) => p.id), ['other'])
  assertEquals(electionPeers(other, [self, other]).map((p) => p.id), ['self'])
  assertEquals(peerPoolKey(self), peerPoolKey(other))
  const chief = (village: string) => person(village, rec({ electionType: '村里長', subRegion: '西屯區', village }))
  assertEquals(electionPeers(chief('何安里'), [chief('何德里')]), [])
})

Deno.test('選區識別字：縣市長看縣市；村里長分村里；沒有縣市或沒在選就沒有', () => {
  assertEquals(peerPoolKey(person('a', rec({ subRegion: '西屯區' }))), '2026|縣市長|台中市')
  const village = (v: string) => peerPoolKey(person('v', rec({ electionType: '村里長', subRegion: '西屯區', village: v })))
  assert(village('何安里') !== village('何德里'))
  assertEquals(peerPoolKey(person('c', rec({ electionType: '總統副總統', region: '全國' }))), null)
  assertEquals(peerPoolKey(person('q', status('withdrawn'))), null)
  assertEquals(peerPoolKey(undefined), null)
})

function fakeSource(over: Partial<PeerSource<PeerRow>> = {}) {
  const calls: unknown[][] = []
  const source: PeerSource<PeerRow> = {
    byLevel: (q) => { calls.push(['byLevel', q]); return Promise.resolve([{ id: 'a' }, { id: 'b', merged_into: 'a' }]) },
    byPersonRegion: (q) => { calls.push(['byPersonRegion', q]); return Promise.resolve([{ id: 'a' }, { id: 'c' }]) },
    villageIds: (q) => { calls.push(['villageIds', q]); return Promise.resolve(['v1', 'v1', 'v2']) },
    byIds: (ids) => { calls.push(['byIds', ids]); return Promise.resolve(ids.map((id) => ({ id }))) },
    ...over,
  }
  return { source, calls }
}

Deno.test('撈法：縣市長撈整個縣市，兩支合併去重、濾掉已合併', async () => {
  const { source, calls } = fakeSource()
  const rows = await fetchPeerPool(source, rec({ subRegion: '西屯區' }))
  assertEquals(rows.map((r) => r.id), ['a', 'c'])
  assertEquals(calls, [
    ['byLevel', { electionId: 2026, electionType: '縣市長', region: '台中市', subRegion: null }],
    ['byPersonRegion', { electionType: '縣市長', regions: ['台中市', '臺中市'], subRegions: null }],
  ])
})

Deno.test('撈法：議員只撈那個選舉區一支；鄉鎮層級帶鄉鎮、含人物地區那一支', async () => {
  const council = fakeSource()
  await fetchPeerPool(council.source, rec({ electionType: '縣市議員', subRegion: '第06選舉區' }))
  assertEquals(council.calls, [['byLevel', { electionId: 2026, electionType: '縣市議員', region: '台中市', subRegion: '第06選舉區' }]])

  const town = fakeSource()
  await fetchPeerPool(town.source, rec({ electionType: '鄉鎮市長', region: '雲林縣', subRegion: '臺西鄉' }))
  assertEquals(town.calls[0], ['byLevel', { electionId: 2026, electionType: '鄉鎮市長', region: '雲林縣', subRegion: '台西鄉' }])
  assertEquals(town.calls[1], ['byPersonRegion', { electionType: '鄉鎮市長', regions: ['雲林縣'], subRegions: ['台西鄉', '臺西鄉'] }])
})

Deno.test('撈法：村里長只撈同一個村里；沒有 region_id 就不撈', async () => {
  const v = fakeSource()
  const rows = await fetchPeerPool(v.source, rec({ electionType: '村里長', regionId: 7 as never }))
  assertEquals(rows.map((r) => r.id), ['v1', 'v2'])
  assertEquals(v.calls.map((c) => c[0]), ['villageIds', 'byIds'])
  const none = fakeSource()
  assertEquals(await fetchPeerPool(none.source, rec({ electionType: '村里長' })), [])
  assertEquals(none.calls, [])
})

Deno.test('撈法：任何一支失敗整個丟錯，不回半份名單', async () => {
  const { source } = fakeSource({ byPersonRegion: () => Promise.reject(new Error('逾時')) })
  await assertRejects(() => fetchPeerPool(source, rec()), Error, '逾時')
})

Deno.test('接線：頁面只用選區人物池算名單；掛載後才撈；快照帶選區識別字', async () => {
  const read = (path: string) => Deno.readTextFile(new URL(path, import.meta.url))
  const page = await read('../pages/PoliticianProfile.vue')
  assert(/electionPeers\(politician\.value, peerPoolOf\(politician\.value\)\)/.test(page))
  assert(!/electionPeers\(politician\.value, politicians\.value\)/.test(page))
  assert(/onMounted\(\(\) => \{ watch\(\(\) => peerPoolKey\(politician\.value\), refreshPeers, \{ immediate: true \}\) \}\)/.test(page))
  for (const file of ['./ssr/loaders.ts', './ssg/page-data.ts']) assert(/peerPoolKey: /.test(await read(file)), file)
  assert(/peerPools\.value = snapshot\.peerPoolKey \?/.test(await read('../composables/useSupabase.ts')))
})
