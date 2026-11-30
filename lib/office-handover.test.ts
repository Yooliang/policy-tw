import { assertEquals } from 'jsr:@std/assert@1'
import { handoverLine, mapHandoverRow, rowsForPlace, type RawOfficeHandoverRow } from './office-handover.ts'

const raw = (over: Partial<RawOfficeHandoverRow>): RawOfficeHandoverRow => ({
  election_type: '縣市長', region: '高雄市', sub_region: null,
  prev_politician_id: 'a', prev_name: '甲', prev_start_date: '2022-12-25',
  next_politician_id: null, next_name: null, relation: 'pending', ...over,
})
const line = (over: Partial<RawOfficeHandoverRow>) => handoverLine(mapHandoverRow(raw(over))!)

Deno.test('待結果：上任＋接任待開票結果', () => {
  assertEquals(line({}), '上任：甲（2022-12-25 起）／接任：待開票結果')
})

Deno.test('連任與接任', () => {
  assertEquals(line({ relation: 're_elected', next_name: '甲', next_politician_id: 'a' }), '上任：甲（2022-12-25 起）／連任：甲')
  assertEquals(line({ relation: 'successor', next_name: '乙', next_politician_id: 'b' }), '上任：甲（2022-12-25 起）／接任：乙')
})

Deno.test('上一任沒有紀錄：只寫後半；沒有起日：不寫起日', () => {
  assertEquals(line({ prev_name: null, prev_politician_id: null, prev_start_date: null, relation: 'successor', next_name: '乙' }), '接任：乙')
  assertEquals(line({ prev_start_date: null }), '上任：甲／接任：待開票結果')
})

Deno.test('不認得的 relation 丟掉；畫面字串不含技術名詞', () => {
  assertEquals(mapHandoverRow(raw({ relation: 'weird' })), null)
  const s = line({ relation: 'successor', next_name: '乙' })
  assertEquals(/relation|pending|successor|politician|office_/i.test(s), false)
})

Deno.test('縣市頁只留縣市長與選中的鄉鎮', () => {
  const rows = [raw({}), raw({ sub_region: '鳳山區', election_type: '鄉鎮市長' }), raw({ sub_region: '苓雅區', election_type: '鄉鎮市長' })]
    .map((r) => mapHandoverRow(r)!)
  assertEquals(rowsForPlace(rows, null).length, 1)
  assertEquals(rowsForPlace(rows, '鳳山區').map((r) => r.subRegion), [null, '鳳山區'])
})
