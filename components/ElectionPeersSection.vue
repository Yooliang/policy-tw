<script setup lang="ts">
import { computed } from 'vue'
import PoliticianGrid from '../pages/election/PoliticianGrid.vue'
import { useSupabase } from '../composables/useSupabase'
import { electionRegionPath, isCounty } from '../lib/election-regions'
import { segmentOfId } from '../lib/election-route'
import type { Politician, PoliticianElectionData } from '../types'

/** 人物頁的「同選區候選人」一段：名單（選舉頁的卡片）＋到該地區全部候選人的連結。名單怎麼算在 lib/election-peers.ts */
const props = defineProps<{
  /** 本人那一場參選：決定屆別與地區 */
  record: PoliticianElectionData
  peers: Politician[]
  title: string
}>()

const { elections } = useSupabase()
const regionPath = computed(() => isCounty(props.record.region)
  ? electionRegionPath(segmentOfId(elections.value, props.record.electionId), props.record.region)
  : '')
</script>

<template>
  <div data-testid="election-peers">
    <!-- 別人的人像一律畫成背景圖，不能被圖片搜尋當成本頁主圖（#975） -->
    <PoliticianGrid :politicians="peers" :title="title" :columns="3" :election-id="record.electionId" portrait-as-background />
    <RouterLink v-if="regionPath" :to="regionPath" class="inline-block -mt-6 text-sm font-bold text-violet-700 hover:underline">
      看 {{ record.region }} 全部候選人 →
    </RouterLink>
  </div>
</template>
