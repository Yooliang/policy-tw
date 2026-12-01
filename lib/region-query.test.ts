// deno test --allow-read lib/region-query.test.ts
// 政見組切頁保留地區與分類（2026-12-01）：網址沒帶的使用者選擇不清掉，網址明確帶了以網址為準。
import { assert, assertEquals } from 'jsr:@std/assert@1'
import { buildRegionQuery, parseRegionQuery, type ResolvedField } from './region-query.ts'

const field = (key: string, value: string, extra: Partial<ResolvedField> = {}): ResolvedField => ({ key, ref: { value }, default: 'All', ...extra })

/** 全部政見／我的關注：使用者已選台南市＋交通建設 */
const tracking = () => [
  field('region', '台南市', { shared: true }),
  field('category', '交通建設', { shared: true }),
  field('view', 'all', { default: 'all', allowed: ['all', 'mine'] }),
]

Deno.test('點「我的關注」（網址只帶 view=mine）：地區與分類保留，並寫回網址', () => {
  const fields = tracking()
  const target = parseRegionQuery(fields, { view: 'mine' })
  assertEquals(target, { region: '台南市', category: '交通建設', view: 'mine' })
  for (const f of fields) f.ref.value = target[f.key]
  assertEquals(buildRegionQuery(fields, { view: 'mine' }), { region: '台南市', category: '交通建設', view: 'mine' })
})

Deno.test('回「全部政見」（網址什麼都沒帶）：一般欄位回預設，使用者選擇不動', () => {
  const fields = tracking()
  fields[2].ref.value = 'mine'
  assertEquals(parseRegionQuery(fields, {}), { region: '台南市', category: '交通建設', view: 'all' })
})

Deno.test('網址明確帶參數（分享連結）以網址為準，包含 All', () => {
  assertEquals(parseRegionQuery(tracking(), { region: '高雄市', category: '教育文化' }), { region: '高雄市', category: '教育文化', view: 'all' })
  assertEquals(parseRegionQuery(tracking(), { region: 'All' }).region, 'All')
})

Deno.test('不同欄位互不灌值：現任人員頁的層級不吃分類，清單裡沒有分類就不會動到它', () => {
  const fields = [field('region', '台南市', { shared: true }), field('level', '議員', { shared: true, allowed: ['All', '議員'] })]
  assertEquals(parseRegionQuery(fields, { category: '交通建設' }), { region: '台南市', level: '議員' })
  assertEquals(buildRegionQuery(fields, {}), { region: '台南市', level: '議員' })
  assertEquals(parseRegionQuery(fields, { level: '不存在' }).level, 'All')
})

Deno.test('縣市放在路徑上的頁（選舉頁）：region 不是 shared，路徑沒有縣市＝全台', () => {
  assertEquals(parseRegionQuery([field('region', '台南市')], { view: 'pledges' }), { region: 'All' })
})

Deno.test('接線：政見組四頁的分類／層級都是 shared；region 只有縣市在路徑上的頁不是', () => {
  const read = (p: string) => Deno.readTextFileSync(new URL(p, import.meta.url))
  for (const page of ['PolicyTracking', 'PolicyAnalysis', 'RegionalData']) {
    assert(/category: queryField\([^)]*shared: true[^)]*\)/.test(read(`../pages/${page}.vue`)), `${page} 的分類要 shared`)
  }
  assert(/level: queryField\([^\n]*shared: true/.test(read('../pages/Incumbents.vue')), '現任人員的層級要 shared')
  const composable = read('../composables/useRegionQuerySync.ts')
  assert(composable.includes('shared: !options.regionPath'), 'region 的 shared 依有沒有 regionPath')
})
