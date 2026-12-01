import { computed, onMounted, ref } from 'vue'
import { useRoute } from 'vue-router'
import { useSupabase } from './useSupabase'
import { usePersonEntry } from './usePersonEntry'
import { pledgeElectionOfPolicy } from './usePledgeElection'
import type { DeskGroup } from '../lib/desk-nav-types'
import { sectionOfRoute, type DeskSection } from '../lib/desk-sections'
import { levelCountyLinkGroups, levelTypesOfElection, pledgeLevelRegion } from '../lib/desk-level-groups'
import { segmentOfId } from '../lib/election-route'

/**
 * 桌面版左欄目前所在的區塊與（承諾頁時）所屬的那一屆選舉。
 * 大多數頁面照路由名稱歸區（lib/desk-sections.ts）；政見詳情頁看那一條的資料：
 * 選前的承諾（屬於某一屆）歸「選舉」，延伸欄跟著顯示那一屆。
 * 人物頁看從哪裡進來（lib/person-entry.ts）；掛載後才採用，預渲染與第一次 hydrate 一律是「選舉」。
 */
export function useDeskSection() {
  const route = useRoute()
  const data = useSupabase()
  const { policies, politicians, elections } = data
  const { personEntry } = usePersonEntry()
  const mounted = ref(false)
  onMounted(() => { mounted.value = true })
  const pledgeElection = computed(() => (route.name === 'policy' ? pledgeElectionOfPolicy(route.params.policyId, data) : undefined))
  /**
   * 承諾頁延伸欄的「層級」「縣市」兩組（跟人物頁、選舉頁同一份清單）：
   * 從提出者在該屆的參選紀錄推出層級與縣市，沒有參選紀錄才退回承諾自己的縣市；點了到該屆選舉頁對應的分頁／縣市。
   */
  const pledgeLevelGroups = computed<DeskGroup[]>(() => {
    const election = pledgeElection.value
    if (!election) return []
    const p = policies.value.find(x => String(x.id) === String(route.params.policyId))
    const politician = politicians.value.find(c => String(c.id) === String(p?.politicianId))
    const levels = levelTypesOfElection(election.types)
    const { type, county } = pledgeLevelRegion(politician?.elections, election.id, p?.lineage?.region, levels)
    return levelCountyLinkGroups(segmentOfId(elections.value, election.id), type, county, levels)
  })
  const section = computed<DeskSection | null>(() => {
    if (pledgeElection.value) return 'election'
    if (route.name === 'politician' && mounted.value && personEntry.value) return personEntry.value
    return sectionOfRoute(route.name)
  })
  return { section, pledgeElection, pledgeLevelGroups }
}
