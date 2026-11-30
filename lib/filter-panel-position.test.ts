import { assert, assertEquals } from 'jsr:@std/assert@1'
import { floatingPanelBox, PANEL_BOTTOM_GAP, PANEL_MIN_HEIGHT, PANEL_MIN_TOP } from './filter-panel-position.ts'

const read = (p: string) => Deno.readTextFileSync(new URL(p, import.meta.url)).replace(/\r\n/g, '\n')
const column = { left: 280, width: 900 }

Deno.test('頁面頂端：浮層跟著錨點，左右對齊內容欄', () => {
  assertEquals(floatingPanelBox({ ...column, top: 340 }, 900), { top: 340, left: 280, width: 900, maxHeight: 900 - 340 - PANEL_BOTTOM_GAP })
})

Deno.test('捲過錨點：停在頂列下緣，不跟著捲出畫面', () => {
  const box = floatingPanelBox({ ...column, top: -4200 }, 900)
  assertEquals(box.top, PANEL_MIN_TOP)
  assertEquals(box.maxHeight, 900 - PANEL_MIN_TOP - PANEL_BOTTOM_GAP)
})

Deno.test('錨點靠近視窗底部或在畫面外：往上收，保證有最小高度', () => {
  for (const top of [700, 1400]) {
    const box = floatingPanelBox({ ...column, top }, 800)
    assertEquals(box.maxHeight, PANEL_MIN_HEIGHT)
    assert(box.top + box.maxHeight <= 800)
  }
})

Deno.test('視窗很矮：不蓋頂列、不超出視窗底、高度不為負', () => {
  const box = floatingPanelBox({ ...column, top: 300 }, 300)
  assertEquals(box.top, PANEL_MIN_TOP)
  assertEquals(box.maxHeight, 300 - PANEL_MIN_TOP - PANEL_BOTTOM_GAP)
  assertEquals(floatingPanelBox({ ...column, top: 0 }, 40).maxHeight, 0)
})

Deno.test('方塊格是浮層：固定定位、Teleport 到 body、超高時自己捲', () => {
  const src = read('../components/RegionCategoryPicker.vue')
  assert(/<Teleport v-if="open && box" to="body">/.test(src), '收起時（含預渲染）整個 Teleport 不渲染')
  assert(src.includes('useFloatingFilterPanel('), '開關與位置走共用 composable')
  assert(/class="fixed z-40 hidden md:flex/.test(src), '固定定位、只在 md 以上、低於頂列與左欄抽屜')
  assert(src.includes('overflow-y-auto overscroll-contain'), '格子區自己捲')
})

Deno.test('浮層行為：點外面與 Esc 收起、離開頁面收起、不動捲動位置、監聽器掛載後才加', () => {
  const src = read('../composables/useFloatingFilterPanel.ts')
  assert(src.includes("e.key === 'Escape'"))
  assert(src.includes("document.addEventListener('click', onClick, true)"))
  assert(src.includes('onDeactivated(') && src.includes('usePaneActive()'), '被收起來的頁面不能留著浮層')
  assert(!/scrollTo|scrollIntoView|scrollBy|\.focus\(/.test(src), '不動頁面捲動位置')
  const setup = src.slice(0, src.indexOf('onMounted('))
  assert(!setup.includes('addEventListener'), '預渲染不碰 window／document')
})

Deno.test('左欄兩顆開關鈕標記為觸發鈕，點它不算點外面', () => {
  const nav = read('../components/DeskExtNav.vue')
  assertEquals(nav.match(/data-filter-trigger data-testid="desk-filter-(region|category)"/g)?.length, 2)
})
