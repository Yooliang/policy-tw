import { nextTick, shallowRef } from 'vue'
import type { RouteLocationNormalized } from 'vue-router'
import { pledgeElectionOfPolicy } from './usePledgeElection'
import { useSupabase } from './useSupabase'
import { PERSON_ENTRY_KEY, opensPersonAtTop, resolvePersonEntry, type PersonEntry } from '../lib/person-entry'

/**
 * 目前這一筆人物頁瀏覽紀錄的入口組別（規則在 lib/person-entry.ts）。
 * 由路由守衛在瀏覽器端寫入；預渲染時永遠是 null。畫面要掛載後才採用（composables/useDeskSection.ts）。
 */
const personEntry = shallowRef<PersonEntry | null>(null)

export function usePersonEntry() {
  return { personEntry }
}

/** 換頁完成後呼叫（只在瀏覽器）：目的地是人物頁才記，併進這一筆的 history.state，網址不變 */
export function recordPersonEntry(to: RouteLocationNormalized, from: RouteLocationNormalized): void {
  if (to.name !== 'politician') return
  const state = (window.history.state ?? {}) as Record<string, unknown>
  const entry = resolvePersonEntry({
    existing: state[PERSON_ENTRY_KEY],
    from,
    previousEntry: personEntry.value,
    policySection: from.name === 'policy' ? (pledgeElectionOfPolicy(from.params.policyId, useSupabase()) ? 'election' : 'policy') : null,
  })
  if (state[PERSON_ENTRY_KEY] !== entry) window.history.replaceState({ ...state, [PERSON_ENTRY_KEY]: entry }, '')
  personEntry.value = entry
  if (opensPersonAtTop(from)) void nextTick(() => window.scrollTo(0, 0))
}
