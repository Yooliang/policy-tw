import { assertEquals } from 'jsr:@std/assert@1'
import { canCheckFulfillment, canCheckFulfillmentOfPolicy, termStartOf } from './fulfillment-gate.ts'

const local2026 = { isCampaign: true, electionDate: '2026-11-28', electionType: '鄉鎮市長', candidacyStatus: 'elected' }

Deno.test('任內政見：照舊可查', () => {
  assertEquals(canCheckFulfillment({ isCampaign: false }, '2026-12-01'), true)
})

Deno.test('競選承諾、已當選、還沒就任：不顯示', () => {
  assertEquals(canCheckFulfillment(local2026, '2026-12-01'), false)
  assertEquals(canCheckFulfillment(local2026, '2026-12-24'), false)
})

Deno.test('換屆日當天（12/25）起可查', () => {
  assertEquals(canCheckFulfillment(local2026, '2026-12-25'), true)
})

Deno.test('已就任的上一屆承諾：可查', () => {
  assertEquals(canCheckFulfillment({ ...local2026, electionDate: '2022-11-26' }, '2026-12-01'), true)
})

Deno.test('落選、結果待補、資料缺：不顯示', () => {
  assertEquals(canCheckFulfillment({ ...local2026, candidacyStatus: 'not_elected' }, '2027-01-01'), false)
  assertEquals(canCheckFulfillment({ ...local2026, candidacyStatus: null }, '2027-01-01'), false)
  assertEquals(canCheckFulfillment({ isCampaign: true }, '2027-01-01'), false)
})

Deno.test('立委與總統的就任日不同', () => {
  assertEquals(termStartOf('2024-01-13', '立法委員'), '2024-02-01')
  assertEquals(termStartOf('2024-01-13', '總統副總統'), '2024-05-20')
  assertEquals(canCheckFulfillment({ isCampaign: true, electionDate: '2024-01-13', electionType: '立法委員', candidacyStatus: 'elected' }, '2024-01-20'), false)
  assertEquals(canCheckFulfillment({ isCampaign: true, electionDate: '2024-01-13', electionType: '立法委員', candidacyStatus: 'elected' }, '2024-02-01'), true)
})

Deno.test('任期表已有該屆現任列：可查', () => {
  assertEquals(canCheckFulfillment({ isCampaign: true, hasCurrentOfficeForElection: true }, '2026-12-25'), true)
})

Deno.test('政見＋人物組合：人物未載入不顯示，已當選且就任才顯示', () => {
  const pol = { status: 'Campaign Pledge', electionId: 2026 }
  const rec = { electionId: 2026, position: '鄉鎮市長', electionType: '鄉鎮市長', region: '湖西鄉', candidacyStatus: 'elected' }
  // deno-lint-ignore no-explicit-any
  const person = (r: any) => ({ elections: [r], offices: [] }) as any
  assertEquals(canCheckFulfillmentOfPolicy(pol, null, '2026-11-28', true, '2027-01-01'), false)
  assertEquals(canCheckFulfillmentOfPolicy(pol, person(rec), '2026-11-28', true, '2026-12-01'), false)
  assertEquals(canCheckFulfillmentOfPolicy(pol, person(rec), '2026-11-28', true, '2026-12-25'), true)
})
