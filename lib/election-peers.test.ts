/**
 * 人物頁「同選區候選人」（2026-12-01：台北市長頁整個沒有分頁、台中市長頁只列 1 位——名單是拿瀏覽器剛好載過的人物算的）。守三件事：
 *   1. 同屆、同職位、同選區的其他參選人全部列出（含落選，退選不列），沒有人數上限
 *   2. 撈法只問那一個選區，查詢失敗整個丟錯，不回半份名單
 *   3. 頁面只用「整個選區的人物池」算名單，不用全域人物清單
 */
import { assert, assertEquals, assertRejects } from 'jsr:@std/assert@1'
import { electionPeers, electionRecordFor, firstScreenPeerRecord, peerPoolKey, primaryElection, runningRecordOf } from './election-peers.ts'
import { fetchPeerPool, type PeerRow, type PeerSource } from './election-peers-query.ts'
import type { CandidacyStatus, Politician, PoliticianElectionData } from '../types.ts'

/** 最新一屆的名單與識別字（舊分頁版看的那一場） */
const latestPeers = (self: Politician, pool: Politician[]) => electionPeers(self, pool, primaryElection(self))
const latestKey = (self: Politician | undefined) => peerPoolKey(primaryElection(self))

const rec = (over: Partial<PoliticianElectionData> = {}): PoliticianElectionData =>
  ({ electionId: 2026, electionDate: '2026-11-28', electionType: '縣市長', region: '台中市', candidacyStatus: 'filed', position: '', ...over }) as PoliticianElectionData
const person = (id: string, ...elections: PoliticianElectionData[]): Politician =>
  ({ id, name: id, elections }) as unknown as Politician
const status = (s: CandidacyStatus) => rec({ candidacyStatus: s })

Deno.test('同選區：當選、落選都列，退選與本人、已合併的不列', () => {
  const self = person('self', status('elected'))
  const merged = { ...person('merged', status('filed')), mergedInto: 'x' }
  const pool = [self, person('lost', status('not_elected')), person('quit', status('withdrawn')), merged, person('run', status('filed'))]
  assertEquals(latestPeers(self, pool).map((p) => p.id), ['lost', 'run'])
})

Deno.test('沒有人數上限（2022 台北市議員第06選區本人之外有 26 位）', () => {
  const district = rec({ electionType: '縣市議員', subRegion: '第06選舉區' })
  const pool = Array.from({ length: 27 }, (_, i) => person(`p${i}`, district))
  assertEquals(latestPeers(pool[0], pool).length, 26)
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
  assertEquals(latestPeers(self, pool).map((p) => p.id), ['same'])
  assertEquals(latestKey(self), latestKey(same))
})

Deno.test('村里只有村里長要比：代表紀錄上的村里是從人物欄位補的，不同村里仍是同一區（2022 斗六市代表）', () => {
  const rep = (village?: string) => rec({ electionType: '鄉鎮市民代表', region: '雲林縣', subRegion: '斗六市', village })
  const self = person('self', rep())
  const other = person('other', rep('鎮北里'))
  assertEquals(latestPeers(self, [self, other]).map((p) => p.id), ['other'])
  assertEquals(latestPeers(other, [self, other]).map((p) => p.id), ['self'])
  assertEquals(latestKey(self), latestKey(other))
  const chief = (village: string) => person(village, rec({ electionType: '村里長', subRegion: '西屯區', village }))
  assertEquals(latestPeers(chief('何安里'), [chief('何德里')]), [])
})

Deno.test('選區識別字：縣市長看縣市；村里長分村里；沒有縣市或沒在選就沒有', () => {
  assertEquals(latestKey(person('a', rec({ subRegion: '西屯區' }))), '2026|縣市長|台中市')
  const village = (v: string) => latestKey(person('v', rec({ electionType: '村里長', subRegion: '西屯區', village: v })))
  assert(village('何安里') !== village('何德里'))
  assertEquals(latestKey(person('c', rec({ electionType: '總統副總統', region: '全國' }))), null)
  assertEquals(latestKey(person('q', status('withdrawn'))), null)
  assertEquals(latestKey(undefined), null)
})

const legislator = (over: Partial<PoliticianElectionData> = {}) =>
  rec({ electionId: 2024, electionDate: '2024-01-13', electionType: '立法委員', subRegion: '台中市第07選區', candidacyStatus: 'not_elected', ...over })

Deno.test('各年度列他那一屆的同選區：屆別、職位、選區都跟著那一年；沒有紀錄或退選就沒有，不退回別屆', () => {
  const self = person('self', legislator(), rec())
  const pool = [self, person('then', legislator({ candidacyStatus: 'elected' })), person('now', rec())]
  const peersIn = (id: number) => electionPeers(self, pool, runningRecordOf(self, id)).map((p) => p.id)
  assertEquals(peersIn(2024), ['then'])
  assertEquals(peersIn(2026), ['now'])
  assertEquals(peersIn(2022), [])
  assertEquals(peerPoolKey(runningRecordOf(self, 2024)), '2024|立法委員|台中市|台中市第07選區')
  assertEquals(runningRecordOf(person('q', status('withdrawn')), 2026), undefined)
  assertEquals(runningRecordOf(self, null), undefined)
  // 政見頁用的那一支照舊：指定屆沒紀錄退回最新一屆
  assertEquals(electionRecordFor(self, 2022)?.electionId, 2026)
  assertEquals(electionRecordFor(self, 2024)?.electionId, 2024)
})

Deno.test('第一個畫面撈哪一場：年度分頁開著＝預設那一頁那一屆；關著＝最新一屆有在選的', () => {
  const dateOf = () => undefined
  const self = person('self', legislator(), rec())
  assertEquals(firstScreenPeerRecord(self, [], dateOf, true)?.electionId, 2026)
  // 2026 退選但有政見：預設頁是 2026（沒有名單），不能撈 2024；舊分頁版照舊列 2024
  const quit = person('quit', legislator(), rec({ candidacyStatus: 'withdrawn' }))
  assertEquals(firstScreenPeerRecord(quit, [{ electionId: 2026 }], dateOf, true), undefined)
  assertEquals(firstScreenPeerRecord(quit, [{ electionId: 2026 }], dateOf, false)?.electionId, 2024)
  // 2026 退選又沒內容：沒有 2026 分頁，預設頁是 2024
  assertEquals(firstScreenPeerRecord(quit, [], dateOf, true)?.electionId, 2024)
  assertEquals(firstScreenPeerRecord(undefined, [], dateOf, true), undefined)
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
  assert(/electionPeers\(politician\.value, peerPoolOf\(rec\), rec\)/.test(page))
  assert(!/electionPeers\(politician\.value, politicians\.value/.test(page))
  const watchAt = page.indexOf('onMounted(() => { watch(() => peerPoolKey(wantedPeerRecord.value), refreshPeers, { immediate: true }) })')
  assert(watchAt > 0)
  // 先認網址停在哪一年才撈名單，否則帶 ?election= 進來會多撈預設那一年
  const urlReadyAt = page.indexOf('onMounted(() => { urlReady.value = true })')
  assert(urlReadyAt > 0 && urlReadyAt < watchAt)
  // 年度分頁版只要打開的那一年
  assert(page.includes('FOCUS_ON ? runningRecordOf(politician.value, activeYear.value?.electionId) : primaryRecord.value'))
  for (const file of ['./ssr/loaders.ts', './ssg/page-data.ts']) {
    const src = await read(file)
    assert(/peerPoolKey: /.test(src) && /firstScreenPeerRecord\([^\n]*FOCUS_ON\)/.test(src), file)
  }
  assert(/peerPools\.value = snapshot\.peerPoolKey \?/.test(await read('../composables/useSupabase.ts')))
})

Deno.test('接線：名單放在各年度裡（政見卡之後），年度分頁版沒有同選區分頁', async () => {
  const read = (path: string) => Deno.readTextFile(new URL(path, import.meta.url))
  const page = await read('../pages/PoliticianProfile.vue')
  assert(page.includes('const peers = computed(() => (FOCUS_ON ? [] : peersFor(primaryRecord.value)))'))
  const panel = page.match(/<PoliticianYearPanel[\s\S]*?<\/PoliticianYearPanel>/)?.[0] ?? ''
  assert(panel.includes('<ElectionPeersSection v-if="t.peerRecord && t.peers.length > 0"'))
  const yearPanel = await read('../components/PoliticianYearPanel.vue')
  assert(yearPanel.indexOf('<slot />') > yearPanel.indexOf('<PolicyCard'))
  // 基本資料分頁不放：全頁只有年度裡與舊分頁版兩處
  assertEquals(page.match(/<ElectionPeersSection/g)?.length, 2)
})

Deno.test('接線：年度分頁版的查核履歷只在基本資料最下面、打開才撈；舊分頁版照舊在承諾與政見下面', async () => {
  const page = await Deno.readTextFile(new URL('../pages/PoliticianProfile.vue', import.meta.url))
  const uses = page.match(/<div[^>]*><HistoryPanel [^>]*\/><\/div>/g) ?? []
  assertEquals(uses.length, 2)
  const [focused = '', legacy = ''] = uses
  assert(focused.includes('v-if="FOCUS_ON && historyFor === politician.id"'))
  assert(legacy.includes('v-if="!FOCUS_ON" v-show="activeTab === \'campaign\' || activeTab === \'history\'"'))
  // 年度分頁版那一份在基本資料面板裡面、請 AI 幫忙查之後
  const profileAt = page.indexOf(`v-show="activeTab === 'profile'"`)
  const lookupAt = page.indexOf(':id="AI_LOOKUP_SECTION_ID"')
  const historyAt = page.indexOf(focused)
  const peersTabAt = page.indexOf(`v-show="activeTab === 'peers'"`)
  assert(profileAt > 0 && profileAt < lookupAt && lookupAt < historyAt && historyAt < peersTabAt)
  assert(page.includes("historyFor.value = id && (tab === 'profile' || historyFor.value === id) ? id : ''"))
})
