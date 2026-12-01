/**
 * 政見詳情頁畫面上的麵包屑跟左欄大選單（lib/policy-crumbs.ts）。
 * 執行：deno test --allow-read lib/policy-crumbs.test.ts
 */
import { assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts'
import { policySectionCrumbs } from './policy-crumbs.ts'

const read = (p: string) => Deno.readTextFileSync(new URL(p, import.meta.url))

const path = [
  { name: '2022 九合一選舉', path: '/election/2022' },
  { name: '台北市', path: '/election/2022/x' },
  { name: '某人', path: '/politician/abc' },
  { name: '增設公共托老長照中心', short: '政見' },
]

Deno.test('政見組：政見 › 人名 › 標題，人名仍連到人物頁、標題不連', () => {
  assertEquals(policySectionCrumbs('policy', path), [
    { name: '政見', path: '/tracking' },
    { name: '某人', path: '/politician/abc' },
    { name: '增設公共托老長照中心', short: '本政見' },
  ])
})

Deno.test('選舉組與掛載前（null）照原本的選舉路徑', () => {
  assertEquals(policySectionCrumbs('election', path), null)
  assertEquals(policySectionCrumbs(null, path), null)
})

Deno.test('資料還沒到（沒有人物與政見兩段）不換', () => {
  assertEquals(policySectionCrumbs('policy', []), null)
})

Deno.test('沒有參選紀錄（原本只有人物 › 政見）一樣掛在政見底下', () => {
  assertEquals(policySectionCrumbs('policy', path.slice(-2))?.map((c) => c.name), ['政見', '某人', '增設公共托老長照中心'])
})

Deno.test('不改到傳進來的路徑（結構化資料還讀它）', () => {
  const before = structuredClone(path)
  policySectionCrumbs('policy', path)
  assertEquals(path, before)
})

Deno.test('「政見」那一層連到左側圖示列點政見的同一頁', () => {
  assertEquals(read('../components/DeskRail.vue').includes(`label: '政見', to: '/tracking'`), true)
})

Deno.test('接線：政見頁掛載後才換組；結構化資料仍讀原本的路徑', () => {
  const page = read('../pages/PolicyDetail.vue')
  assertEquals(page.includes('mounted.value ? policySectionCrumbs(section.value, breadcrumbs.value) : null'), true)
  assertEquals(page.includes('<Breadcrumbs :items="shownBreadcrumbs" />'), true)
  assertEquals(page.includes('breadcrumbs: () => breadcrumbs.value,'), true)
})
