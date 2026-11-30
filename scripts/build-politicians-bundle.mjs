// 預產「整份有政見的人物」：用 anon 金鑰呼叫整批 RPC，驗證後寫成帶 generated_at 的 JSON。
// 用法：node scripts/build-politicians-bundle.mjs <輸出檔路徑>
// 環境變數：VITE_SUPABASE_URL、VITE_SUPABASE_ANON_KEY（與其他預產 workflow 同一組，不需新金鑰）
// 資料不足（空、太少、不是陣列、缺 id）就以非 0 結束碼失敗，不產出檔案，線上舊檔因此維持原樣。
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

const MIN_COUNT = 1000 // 與 lib/politicians-bundle.ts 的 BUNDLE_MIN_COUNT 一致
const out = process.argv[2]
const url = (process.env.VITE_SUPABASE_URL || '').replace(/\/+$/, '')
const key = process.env.VITE_SUPABASE_ANON_KEY || ''
if (!out || !url || !key) {
  console.error('缺少輸出路徑或 VITE_SUPABASE_URL／VITE_SUPABASE_ANON_KEY')
  process.exit(2)
}

async function fetchOnce() {
  const res = await fetch(`${url}/rest/v1/rpc/politicians_with_policies_all`, {
    method: 'POST',
    headers: { apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: '{}',
    signal: AbortSignal.timeout(60_000),
  })
  if (!res.ok) throw new Error(`RPC 回 ${res.status}：${(await res.text()).slice(0, 200)}`)
  return res.json()
}

let data
for (let attempt = 1; attempt <= 3; attempt++) {
  try {
    data = await fetchOnce()
    break
  } catch (err) {
    console.error(`第 ${attempt} 次失敗：`, err instanceof Error ? err.message : err)
    if (attempt === 3) process.exit(1)
    await new Promise((r) => setTimeout(r, 5000 * attempt))
  }
}

if (!Array.isArray(data) || data.length < MIN_COUNT || data.some((p) => !p || typeof p.id !== 'string')) {
  console.error(`資料不合格：${Array.isArray(data) ? `共 ${data.length} 筆（下限 ${MIN_COUNT}）或有缺 id` : '不是陣列'}`)
  process.exit(1)
}

const body = JSON.stringify({ generated_at: new Date().toISOString(), count: data.length, data })
// CI 的乾淨 checkout 沒有輸出資料夾（2026-11-30 第一次上線就因此失敗）
mkdirSync(dirname(out), { recursive: true })
writeFileSync(out, body)
console.log(`寫出 ${out}：${data.length} 人，${(body.length / 1048576).toFixed(1)} MB`)
