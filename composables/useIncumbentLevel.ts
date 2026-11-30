import { ref } from 'vue'
import { ALL } from '../lib/incumbents'

/**
 * 現任人員頁的「層級」篩選（縣市長／議員／鄉鎮市長／區長；'All'＝全部）。
 * 左欄（DeskExtNav）的「層級」那一列要印目前的選擇，頁面與主區方塊格要讀寫它，所以放在模組層級共用（跟 useGlobalState 同一種做法）。
 * 縣市仍用全站共用的 globalRegion。
 */
const level = ref<string>(ALL)

export function useIncumbentLevel() {
  return { level }
}
