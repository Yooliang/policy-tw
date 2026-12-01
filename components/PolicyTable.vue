<script setup lang="ts">
import { useRouter } from 'vue-router'
import type { Policy } from '../types'

// 人物頁承諾的表格檢視（卡片／表格切換的另一半）；只有舊分頁版用，年度分頁一律卡片
defineProps<{ policies: Policy[] }>()
const router = useRouter()
</script>

<template>
  <div class="overflow-x-auto rounded-xl border border-slate-200 bg-white">
    <!-- 手機上表格保持一定寬度、外框左右捲動（維護者 2026-10-01），不要把欄位擠成一字寬 -->
    <table class="w-full min-w-[40rem] text-sm">
      <thead class="bg-slate-50 text-slate-500 text-xs">
        <tr>
          <th class="text-left font-semibold px-3 py-2 w-10">#</th>
          <th class="text-left font-semibold px-3 py-2 min-w-[14rem]">承諾</th>
          <th class="text-left font-semibold px-3 py-2 w-32">類別</th>
          <th class="text-left font-semibold px-3 py-2 w-28">提出日期</th>
          <th class="text-left font-semibold px-3 py-2">標籤</th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="(policy, i) in policies" :key="policy.id" class="border-t border-slate-100 hover:bg-violet-50/40 cursor-pointer" @click="router.push(`/policy/${policy.id}`)">
          <td class="px-3 py-2 text-slate-400 tabular-nums">{{ i + 1 }}</td>
          <td class="px-3 py-2">
            <router-link :to="`/policy/${policy.id}`" class="block font-bold text-navy-900" @click.stop>{{ policy.title }}</router-link>
            <div class="text-slate-500 text-xs line-clamp-2">{{ policy.description }}</div>
          </td>
          <td class="px-3 py-2 text-slate-600 whitespace-nowrap">{{ policy.category }}</td>
          <td class="px-3 py-2 text-slate-500 whitespace-nowrap tabular-nums">{{ policy.proposedDate ?? '—' }}</td>
          <td class="px-3 py-2 text-slate-500 text-xs">{{ (policy.tags ?? []).join('、') }}</td>
        </tr>
      </tbody>
    </table>
  </div>
</template>
