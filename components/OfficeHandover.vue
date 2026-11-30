<script setup lang="ts">
import { computed, onMounted, watch } from 'vue'
import { OFFICE_HANDOVER_ENABLED, useOfficeHandover } from '../composables/useOfficeHandover'
import { handoverLine, rowsForPlace } from '../lib/office-handover'

/**
 * 一行「上任：某某（2022-12-25 起）／接任：待開票結果」。
 * 傳 politicianId＝人物頁；傳 region（可加 subRegion）＝縣市頁。兩邊開關沒都開就什麼都不畫、不發請求。
 */
const props = defineProps<{ politicianId?: string; region?: string; subRegion?: string | null }>()
const { rows, loadForPolitician, loadForRegion } = useOfficeHandover()

function load(): void {
  if (!OFFICE_HANDOVER_ENABLED) return
  if (props.politicianId) void loadForPolitician(props.politicianId)
  else if (props.region && props.region !== 'All') void loadForRegion(props.region)
}
onMounted(load)
watch(() => [props.politicianId, props.region], load)

const lines = computed(() => {
  const list = props.politicianId ? rows.value : rowsForPlace(rows.value, props.subRegion && props.subRegion !== 'All' ? props.subRegion : null)
  return list.map((r) => ({
    key: `${r.electionType}|${r.region}|${r.subRegion ?? ''}`,
    place: `${r.region}${r.subRegion ?? ''}${r.electionType === '直轄市山地原住民區長' ? '區長' : r.electionType}`,
    text: handoverLine(r),
  }))
})
</script>

<template>
  <ul v-if="lines.length > 0" class="mb-3 space-y-0.5 text-xs text-slate-500" data-testid="office-handover">
    <li v-for="l in lines" :key="l.key"><span class="font-bold text-slate-600">{{ l.place }}</span>　{{ l.text }}</li>
  </ul>
</template>
