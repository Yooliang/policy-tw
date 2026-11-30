import { computed, onActivated, onBeforeUnmount, onDeactivated, onMounted, ref, watch, type Ref } from 'vue'
import { useDeskFilterPanel } from './useDeskFilterPanel'
import { usePaneActive } from './usePane'
import { floatingPanelBox, type PanelBox } from '../lib/filter-panel-position'

/** 浮層的開關觸發鈕（左欄「地區」「分類」）掛這個屬性：點它不算「點外面」，由按鈕自己切換 */
export const FILTER_TRIGGER_ATTR = 'data-filter-trigger'

/**
 * 桌面版「地區／分類」浮層的行為：位置跟著可視範圍、點外面或按 Esc 收起、不動頁面捲動位置。
 * 看過的頁面會留在畫面外（KeepAlive、SectionPager 的 pane），浮層是 Teleport 到 body 的，
 * 所以只有「目前這一頁」能顯示；離開頁面就收起。
 * 監聽器都在 onMounted 才掛，預渲染不碰 window／document。
 */
export function useFloatingFilterPanel(anchor: Ref<HTMLElement | null>, floating: Ref<HTMLElement | null>, enabled: () => boolean) {
  const { panel, closePanel } = useDeskFilterPanel()
  const paneActive = usePaneActive()
  const pageShown = ref(true)
  const box = ref<PanelBox | null>(null)
  const open = computed(() => pageShown.value && paneActive.value && panel.value !== null && enabled())

  function place() {
    if (!open.value || !anchor.value) return
    const r = anchor.value.getBoundingClientRect()
    box.value = floatingPanelBox({ top: r.top, left: r.left, width: r.width }, window.innerHeight)
  }
  // 錨點一直在畫面上，開啟當下就能量，浮層第一次畫出來就在正確位置
  watch(open, (now) => { if (now) place() })
  watch(paneActive, (now) => { if (!now) closePanel() })

  function onClick(e: MouseEvent) {
    if (!open.value || !(e.target instanceof Element)) return
    if (floating.value?.contains(e.target) || e.target.closest(`[${FILTER_TRIGGER_ATTR}]`)) return
    closePanel()
  }
  function onKeydown(e: KeyboardEvent) { if (open.value && e.key === 'Escape') closePanel() }

  onMounted(() => {
    closePanel()
    // capture：先收起再讓被點的元素做自己的事（例如內容區的 chip 會接著打開另一組）
    document.addEventListener('click', onClick, true)
    document.addEventListener('keydown', onKeydown)
    window.addEventListener('scroll', place, { passive: true })
    window.addEventListener('resize', place)
  })
  onBeforeUnmount(() => {
    closePanel()
    document.removeEventListener('click', onClick, true)
    document.removeEventListener('keydown', onKeydown)
    window.removeEventListener('scroll', place)
    window.removeEventListener('resize', place)
  })
  onActivated(() => { pageShown.value = true })
  onDeactivated(() => { pageShown.value = false; closePanel() })

  return { panel, closePanel, open, box }
}
