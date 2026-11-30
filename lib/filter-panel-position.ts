/**
 * 桌面版「地區／分類」浮層（components/RegionCategoryPicker.vue）放哪裡：固定定位、浮在目前可視範圍的內容區上。
 * - 左右對齊內容欄（錨點的 left／width），所以不會蓋到左欄與右側廣告欄。
 * - 上緣：頁面頂端時跟著錨點（chip 下方，跟原本的位置一樣）；捲過去了就停在頂列下緣；
 *   錨點太靠近視窗底部時往上收，保證至少有 PANEL_MIN_HEIGHT 可看。
 * - 高度上限到視窗底部，超過的部分在浮層裡面自己捲。
 */
export const PANEL_MIN_TOP = 56 // 桌面頂列 h-12（48px）＋8px
export const PANEL_MIN_HEIGHT = 360
export const PANEL_BOTTOM_GAP = 16

export interface PanelAnchor { top: number; left: number; width: number }
export interface PanelBox { top: number; left: number; width: number; maxHeight: number }

export function floatingPanelBox(anchor: PanelAnchor, viewportHeight: number): PanelBox {
  const lowest = viewportHeight - PANEL_BOTTOM_GAP - PANEL_MIN_HEIGHT
  const top = Math.max(PANEL_MIN_TOP, Math.min(anchor.top, lowest))
  return { top, left: anchor.left, width: anchor.width, maxHeight: Math.max(0, viewportHeight - top - PANEL_BOTTOM_GAP) }
}
