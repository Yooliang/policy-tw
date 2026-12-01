<script setup lang="ts">
import { computed } from 'vue'
import { LayoutGrid, Table2 } from 'lucide-vue-next'
import PolicyCard from './PolicyCard.vue'
import PolicyTable from './PolicyTable.vue'
import AiLookupCard from './AiLookupCard.vue'
import AiLookupInline from './AiLookupInline.vue'
import { isPostElectionStage, stageOfPolicy } from '../lib/policy-stage'
import { useSupabase } from '../composables/useSupabase'
import type { YearTab } from '../lib/politician-focus'
import type { RequestTaskResult } from '../lib/request-task'
import type { Policy, Politician } from '../types'

/** 人物頁一個年度分頁的內容：全部列在一起，不分小類。年度標題只給讀螢幕與搜尋引擎（畫面上分頁列已經寫了年度） */
const props = defineProps<{
  tab: YearTab
  heading: string
  policies: Policy[]
  politician: Politician
  /** 承諾年度可切表格；政見年度只有卡片 */
  view: 'cards' | 'table'
  lookupState: { loading: boolean; result: RequestTaskResult | null; error: string | null }
  lookupLabel: string
}>()
const emit = defineEmits<{ lookup: []; 'set-view': [view: 'cards' | 'table'] }>()

const { getElectionById } = useSupabase()
const canTable = computed(() => props.tab.word === '承諾' && props.policies.length > 0)
const asTable = computed(() => canTable.value && props.view === 'table')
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
      <div v-if="canTable" class="flex justify-end -mt-2">
        <div class="inline-flex bg-slate-100 p-1 rounded-lg">
          <button type="button" @click="emit('set-view', 'cards')" :class="`px-3 py-1.5 rounded-md text-xs font-bold flex items-center gap-1 transition-all ${view === 'cards' ? 'bg-white text-navy-900 shadow-sm' : 'text-slate-500 hover:text-slate-700'}`" title="卡片"><LayoutGrid :size="14" />卡片</button>
          <button type="button" @click="emit('set-view', 'table')" :class="`px-3 py-1.5 rounded-md text-xs font-bold flex items-center gap-1 transition-all ${view === 'table' ? 'bg-white text-navy-900 shadow-sm' : 'text-slate-500 hover:text-slate-700'}`" title="表格"><Table2 :size="14" />表格</button>
        </div>
      </div>
      <p v-if="policies.length === 0" class="text-slate-500">{{ tab.word === '政見' ? '該候選人沒有政見的追蹤紀錄。' : '該候選人尚未發布承諾。' }}</p>
      <template v-if="asTable">
        <PolicyTable :policies="policies" :class="tab.notElected ? 'grayscale' : ''" />
        <AiLookupInline v-if="canLookup" :state="lookupState" :label="lookupLabel" @click="emit('lookup')" />
      </template>
      <div v-else class="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-6">
        <PolicyCard v-for="policy in policies" :key="policy.id" :policy="policy" :politician="politician" :show-politician="false" :show-status="showStatus(policy)" ribbon :muted="tab.notElected" />
        <AiLookupCard v-if="canLookup" :state="lookupState" :label="lookupLabel" hint="查有出處的資料" @click="emit('lookup')" />
      </div>
    </div>
  </div>
</template>
