/**
 * 人物頁左側依進入頁面換組（lib/person-entry.ts）。
 * 執行：deno test --allow-read lib/person-entry.test.ts
 */
import { assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts'
import { entryCrumbSection, entryOfSource, inSitePersonPath, opensPersonAtTop, parsePersonEntry, resolvePersonEntry } from './person-entry.ts'

const from = (name: string | undefined, path = '/x') => ({ name, path })
const read = (p: string) => Deno.readTextFileSync(new URL(p, import.meta.url))

Deno.test('政見組：政見詳情（當選後）、全部政見、脈絡頁與關係圖、現任人員', () => {
  for (const n of ['tracking', 'lineage', 'lineage-graph', 'incumbents', 'analysis', 'regional-data']) assertEquals(entryOfSource(from(n)), 'policy', n)
  assertEquals(entryOfSource(from('policy'), 'policy'), 'policy')
})

Deno.test('選舉組：選舉各頁、政黨頁、人物頁以外的選前承諾詳情', () => {
  for (const n of ['election', 'election-region', 'election-township', 'election-matrix', 'party']) assertEquals(entryOfSource(from(n)), 'election', n)
  assertEquals(entryOfSource(from('policy'), 'election'), 'election')
})

Deno.test('參與組：公民提問、任務清單、AI 協作動態、個人頁', () => {
  for (const n of ['community', 'discussion', 'tasks', 'contributions']) assertEquals(entryOfSource(from(n)), 'join', n)
  assertEquals(entryOfSource(from(undefined, '/profile')), 'join')
})

Deno.test('搜尋組：搜尋頁、人物一覽', () => {
  for (const n of ['search', 'politicians', 'politicians-group']) assertEquals(entryOfSource(from(n)), 'search', n)
})

Deno.test('沒有入口（直接開、首頁、關於）＝選舉', () => {
  for (const s of [from(undefined, '/'), from('home', '/'), from('vision')]) {
    assertEquals(entryOfSource(s), null)
    assertEquals(resolvePersonEntry({ existing: undefined, from: s, previousEntry: null }), 'election')
  }
})

Deno.test('紀錄上已經有的不覆蓋；亂寫的值當沒有', () => {
  assertEquals(resolvePersonEntry({ existing: 'join', from: from('tracking'), previousEntry: null }), 'join')
  assertEquals(resolvePersonEntry({ existing: 'home', from: from('tracking'), previousEntry: null }), 'policy')
  assertEquals(parsePersonEntry('about'), null)
  assertEquals(parsePersonEntry(null), null)
})

Deno.test('人物頁跳人物頁沿用', () => {
  assertEquals(resolvePersonEntry({ existing: undefined, from: from('politician'), previousEntry: 'search' }), 'search')
  assertEquals(resolvePersonEntry({ existing: undefined, from: from('politician'), previousEntry: null }), 'election')
})

Deno.test('端點回的絕對網址轉站內路徑；其他網址照舊', () => {
  assertEquals(inSitePersonPath('https://xn--2lw665d.tw/politician/abc'), '/politician/abc')
  assertEquals(inSitePersonPath('https://policy-tw.web.app/politician/abc?election=2026'), '/politician/abc?election=2026')
  assertEquals(inSitePersonPath('/politician/abc'), '/politician/abc')
  assertEquals(inSitePersonPath('https://xn--2lw665d.tw/policy/abc'), null)
  assertEquals(inSitePersonPath(null), null)
})

Deno.test('回到頁頂只管原本整頁載入的三頁', () => {
  assertEquals([from('tasks'), from('contributions'), from(undefined, '/profile')].map(opensPersonAtTop), [true, true, true])
  assertEquals([from('tracking'), from('politician'), from(undefined, '/')].map(opensPersonAtTop), [false, false, false])
})

Deno.test('麵包屑：政見、參與、搜尋換成大選單；選舉（含直接開網址）照舊', () => {
  assertEquals((['policy', 'join', 'search'] as const).map(entryCrumbSection), ['policy', 'join', 'search'])
  assertEquals((['election', 'home', 'about', null] as const).map(entryCrumbSection), [null, null, null, null])
})

Deno.test('麵包屑中間層連到左側圖示列點該組去的同一頁', () => {
  const nav = read('../components/Navbar.vue')
  const rail = read('../components/DeskRail.vue')
  for (const [label, to] of [['政見', '/tracking'], ['參與', '/stats']]) {
    assertEquals(nav.includes(`label: '${label}', to: '${to}'`), true, label)
    assertEquals(rail.includes(`label: '${label}', to: '${to}'`), true, label)
  }
  assertEquals(nav.includes("label: '搜尋', to: '/search'"), true)
  assertEquals(rail.includes('<RouterLink to="/search"'), true)
})

Deno.test('接線：路由守衛記入口、左欄掛載後才採用、搜尋視窗明確帶搜尋、麵包屑跟左欄同一個組別', () => {
  assertEquals(read('../router/index.ts').includes('recordPersonEntry(to, from)'), true)
  assertEquals(read('../composables/useDeskSection.ts').includes("route.name === 'politician' && mounted.value && personEntry.value"), true)
  assertEquals(read('../components/GlobalSearch.vue').includes("[PERSON_ENTRY_KEY]: 'search'"), true)
  assertEquals(read('../components/Navbar.vue').includes("route.name === 'politician' ? entryCrumbSection(deskSection.value) : null"), true)
  assertEquals(read('../components/contributions/TaskBoard.vue').includes(`<RouterLink v-if="targetLink(t)!.person"`), true)
  assertEquals(read('../pages/Contributions.vue').includes('<RouterLink v-if="inSitePersonPath(it.politician_url)"'), true)
  assertEquals(read('../pages/UserProfile.vue').includes('<RouterLink v-if="inSitePersonPath(c.politician_url)"'), true)
})
