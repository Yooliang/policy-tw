import { focusEnabled } from './politician-focus'

/** 建置變數 VITE_POLITICIAN_FOCUS=on 才啟用人物頁依屆別切換焦點；沒設或其他值＝關（頁面與連結跟以前完全一樣） */
export const FOCUS_ON: boolean = focusEnabled(import.meta.env.VITE_POLITICIAN_FOCUS)
