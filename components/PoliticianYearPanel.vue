<script setup lang="ts">
import { computed } from 'vue'
import PolicyCard from './PolicyCard.vue'
import AiLookupCard from './AiLookupCard.vue'
import { isPostElectionStage, stageOfPolicy } from '../lib/policy-stage'
import { useSupabase } from '../composables/useSupabase'
import type { YearTab } from '../lib/politician-focus'
import { ribbonAssignments, ribbonYearOf } from '../lib/ribbon-colors'
import type { RequestTaskResult } from '../lib/request-task'
import type { Policy, Politician } from '../types'

/** 人物頁一個年度分頁的內容：全部列在一起，不分小類，每個年度都只有卡片。年度標題只給讀螢幕與搜尋引擎（畫面上分頁列已經寫了年度） */
const props = defineProps<{
  tab: YearTab
  /** 這個人全部的年度分頁：緞帶配色要避開其他年度用掉的款式 */
  tabs: readonly YearTab[]
  heading: string
  policies: Policy[]
  politician: Politician
  lookupState: { loading: boolean; result: RequestTaskResult | null; error: string | null }
  lookupLabel: string
}>()
const emit = defineEmits<{ lookup: [] }>()

const { getElectionById } = useSupabase()
// 緞帶用哪一款：看人物編號＋分頁年份（投票日），同一頁的卡片全部同一款
const yearOfTab = (t: YearTab) => ribbonYearOf(t.electionId, t.electionId === null ? null
  : getElectionById(t.electionId)?.electionDate ?? props.politician.elections?.find((e) => e.electionId === t.electionId)?.electionDate)
const ribbonVariant = computed(() => ribbonAssignments(props.politician.id, props.tabs.map(yearOfTab)).get(yearOfTab(props.tab)))
// 沒標屆別的那一頁不知道要查哪一屆，不放請 AI 補充
const canLookup = computed(() => props.tab.electionId !== null)
// 狀態徽章照舊：政見年度與已進入選後階段的卡片才印
const showStatus = (p: Policy) => props.tab.word === '政見' || isPostElectionStage(stageOfPolicy(p, props.politician, (id) => getElectionById(id)?.electionDate))
</script>

<template>
  <div>
    <!-- 標題放在 space-y 容器外面：放裡面的話，看不見的標題會讓下一個區塊多出一段上邊距 -->
    <h3 class="sr-only">{{ heading }}</h3>
    <div class="space-y-6">
      <p v-if="policies.length === 0" class="text-slate-500">{{ tab.word === '政見' ? '該候選人沒有政見的追蹤紀錄。' : '該候選人尚未發布承諾。' }}</p>
      <div class="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-6">
        <PolicyCard v-for="policy in policies" :key="policy.id" :policy="policy" :politician="politician" :show-politician="false" :show-status="showStatus(policy)" ribbon :ribbon-variant="ribbonVariant" :muted="tab.notElected" />
        <AiLookupCard v-if="canLookup" :state="lookupState" :label="lookupLabel" hint="查有出處的資料" @click="emit('lookup')" />
      </div>
    </div>
    <!-- 政見卡片之後的附加段落（同選區候選人） -->
    <slot />
  </div>
</template>
