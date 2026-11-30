/**
 * 人物頁「現在看的是哪一屆」（網址參數 ?election=<election_id>）。
 *
 * 一個人常同時有 2022 任內的政見、2026 的競選承諾、現職與經歷，混在同一頁看不出主角是哪一屆。
 * 這裡只放純函式：焦點怎麼決定、切換列的字、其他屆收成一行的字、帶參數的連結與標題。
 * 頁面（pages/PoliticianProfile.vue）、選舉頁人物卡與測試共用；建置變數 VITE_POLITICIAN_FOCUS=on 才啟用，
 * 關著時頁面與連結都跟沒有這支檔案時完全一樣。
 */
import { newerFirst } from './election-route'

/** 建置變數 VITE_POLITICIAN_FOCUS 是否為 on（其他值、沒設一律關） */
export function focusEnabled(flag: unknown): boolean {
  return flag === 'on'
}


export interface FocusRecord {
  electionId: number
  electionDate?: string | null
  candidacyStatus?: string | null
}

export interface FocusOffice {
  electionId: number
  electionDate?: string | null
}

/** 退選的那一屆沒有可看的內容，不能當焦點（切換列灰掉、不可點） */
const usable = (r: FocusRecord): boolean => r.candidacyStatus !== 'withdrawn'

/** 網址參數轉屆別 id：只收正整數字串（陣列取第一個），其餘一律當沒帶 */
export function parseElectionParam(raw: unknown): number | null {
  const v = Array.isArray(raw) ? raw[0] : raw
  if (typeof v !== 'string' || !/^[1-9]\d{0,8}$/.test(v)) return null
  return Number(v)
}

const byNewest = (a: { electionId: number; electionDate?: string | null }, b: { electionId: number; electionDate?: string | null }) =>
  newerFirst({ electionId: a.electionId, electionDate: a.electionDate ?? undefined }, { electionId: b.electionId, electionDate: b.electionDate ?? undefined })

/**
 * 預設焦點＝現職那一屆（有開著任期的屆，多屆取最新）；都沒有開著的任期就取最近一屆參選紀錄；沒有任何紀錄回 null。
 */
export function defaultFocusId(records: readonly FocusRecord[], offices: readonly FocusOffice[]): number | null {
  if (records.length === 0) return null
  // 退選的屆不當預設；全都退選時才退回看紀錄本身
  const pool = records.some(usable) ? records.filter(usable) : records
  const recordIds = new Set(pool.map((r) => r.electionId))
  const open = offices.filter((o) => recordIds.has(o.electionId)).sort(byNewest)
  if (open.length > 0) return open[0].electionId
  return [...pool].sort(byNewest)[0].electionId
}

/** 焦點屆別：參數有效（這個人真的參選過那一屆）就用參數，無效或沒帶就用預設 */
export function resolveFocusId(param: unknown, records: readonly FocusRecord[], offices: readonly FocusOffice[]): number | null {
  const want = parseElectionParam(param)
  if (want !== null && records.some((r) => r.electionId === want && usable(r))) return want
  return defaultFocusId(records, offices)
}

/** 參數有帶且有效（標題要帶屆別、切換列要把它標成目前這一屆都看這個，而不是預設） */
export function isExplicitFocus(param: unknown, records: readonly FocusRecord[]): boolean {
  const want = parseElectionParam(param)
  return want !== null && records.some((r) => r.electionId === want && usable(r))
}

const yearOf = (r: { electionId: number; electionDate?: string | null }): string =>
  r.electionDate?.slice(0, 4) ?? (r.electionId >= 1900 ? String(r.electionId) : '')

/** 那一屆是任內（當選過）還是競選（其餘） */
export function termKind(rec: Pick<FocusRecord, 'candidacyStatus'>): '任內' | '競選' {
  return rec.candidacyStatus === 'elected' ? '任內' : '競選'
}

/** 一屆的短標籤：「2022 任內」「2026 競選」；沒有年份就只剩「任內」「競選」 */
export function focusLabel(rec: FocusRecord): string {
  return [yearOf(rec), termKind(rec)].filter(Boolean).join(' ')
}

export interface FocusChip {
  electionId: number
  label: string
  /** 是目前看的這一屆 */
  active: boolean
  /** 是預設那一屆且有開著的任期（標「現職」） */
  current: boolean
  /** 點下去要放的參數：預設那一屆不帶參數，網址保持乾淨 */
  param: string | undefined
  /** 灰色、不可點：這個人那一屆沒參選或已退選（格子仍佔位，不讓人以為資料不見了） */
  disabled: boolean
}

/** 已知的定期改選（用來替沒參選的屆佔位） */
export interface FocusElection {
  electionId: number
  electionDate?: string | null
}

/** 沒有可看內容的那一屆的字：「2026 未參選」「2026 已退選」 */
export function absentLabel(el: FocusElection, rec: FocusRecord | undefined): string {
  return [yearOf(el), rec?.candidacyStatus === 'withdrawn' ? '已退選' : '未參選'].filter(Boolean).join(' ')
}

/** 同一個四年週期才佔位：地方選舉（2022、2026）的人不被 2024 的總統立委選舉佔格；兩種都參選過的兩邊都佔 */
function sameCycle(e: FocusElection, records: readonly FocusRecord[]): boolean {
  const y = Number(yearOf(e))
  if (!y) return true
  return records.some((r) => Number(yearOf(r)) % 4 === y % 4)
}

/**
 * 切換列：固定出現。每一屆參選紀錄一顆；已知的定期改選裡，投票日不早於他最早一屆參選的，
 * 沒有紀錄就佔位寫「2026 未參選」、退選寫「2026 已退選」，灰色不可點。舊的在左。
 * 少於兩格就不需要切換，回空陣列。
 */
export function focusChips(
  records: readonly FocusRecord[],
  offices: readonly FocusOffice[],
  focusId: number | null,
  elections: readonly FocusElection[] = [],
): FocusChip[] {
  const seen = new Set<number>()
  const uniq = records.filter((r) => (seen.has(r.electionId) ? false : (seen.add(r.electionId), true)))
  const oldest = [...uniq].sort(byNewest).at(-1)
  const placeholders = oldest
    ? elections.filter((e) => !seen.has(e.electionId) && byNewest(e, oldest) <= 0 && sameCycle(e, uniq))
    : []
  const def = defaultFocusId(records, offices)
  const hasOpen = offices.some((o) => o.electionId === def)
  const real: FocusChip[] = uniq.map((r) => {
    const off = !usable(r)
    const el = elections.find((e) => e.electionId === r.electionId) ?? r
    return {
      electionId: r.electionId,
      label: off ? absentLabel(el, r) : focusLabel(r),
      active: !off && r.electionId === focusId,
      current: !off && hasOpen && r.electionId === def,
      param: off || r.electionId === def ? undefined : String(r.electionId),
      disabled: off,
    }
  })
  const absent: FocusChip[] = placeholders.map((e) => ({
    electionId: e.electionId, label: absentLabel(e, undefined), active: false, current: false, param: undefined, disabled: true,
  }))
  const all = [...real, ...absent]
  if (all.length < 2) return []
  const dateOf = (c: FocusChip) => [...uniq, ...placeholders].find((x) => x.electionId === c.electionId)!
  return all.sort((a, b) => byNewest(dateOf(b), dateOf(a)))
}

/**
 * 網址指定的那一屆這個人沒參選／已退選時的提示（退回現職那一屆後顯示在切換列下）；參數沒帶或有效回空字串。
 * 例：「2026 未參選，改顯示 2022 任內」。
 */
export function focusFallbackNotice(
  param: unknown,
  records: readonly FocusRecord[],
  elections: readonly FocusElection[],
  focusId: number | null,
): string {
  const want = parseElectionParam(param)
  if (want === null || isExplicitFocus(param, records)) return ''
  const rec = records.find((r) => r.electionId === want)
  const el = elections.find((e) => e.electionId === want) ?? rec
  const now = focusId === null ? undefined : records.find((r) => r.electionId === focusId)
  const what = el ? absentLabel(el, rec) : '沒有這一屆的參選紀錄'
  return now ? `${what}，改顯示 ${focusLabel(now)}` : what
}

export interface OtherTermSummary {
  electionId: number
  count: number
  /** 「另有 2026 競選承諾 3 條」 */
  text: string
}

/**
 * 其他屆的政見／承諾收成一行：只收有標屆別、且不是焦點那一屆的；沒標屆別的不收（留在主列，不藏資料）。
 * 任內那一屆講「政見」，競選那一屆講「承諾」。新的屆別在前。
 */
export function otherTermSummaries(
  policies: readonly { electionId?: number | null }[],
  focusId: number | null,
  records: readonly FocusRecord[],
): OtherTermSummary[] {
  const counts = new Map<number, number>()
  for (const p of policies) {
    if (p.electionId == null || p.electionId === focusId) continue
    counts.set(p.electionId, (counts.get(p.electionId) ?? 0) + 1)
  }
  return [...counts.entries()]
    .map(([id, count]) => {
      const rec = records.find((r) => r.electionId === id) ?? { electionId: id }
      const kind = termKind(rec)
      return { rec, id, count, text: `另有 ${[yearOf(rec), kind].filter(Boolean).join(' ')}${kind === '任內' ? '政見' : '承諾'} ${count} 條` }
    })
    .sort((a, b) => byNewest(a.rec, b.rec))
    .map(({ id, count, text }) => ({ electionId: id, count, text }))
}

/** 該屆（含沒標屆別的舊資料）要留在主列的政見：焦點屆與沒標屆別的 */
export function keepInFocus<T extends { electionId?: number | null }>(policies: readonly T[], focusId: number | null): T[] {
  if (focusId === null) return [...policies]
  return policies.filter((p) => p.electionId == null || p.electionId === focusId)
}

/** 被收起來的其他屆政見（keepInFocus 的補集） */
export function foldedFromFocus<T extends { electionId?: number | null }>(policies: readonly T[], focusId: number | null): T[] {
  if (focusId === null) return []
  return policies.filter((p) => p.electionId != null && p.electionId !== focusId)
}

/** 帶參數的標題（不含站名）：「某某（2022 任內）」 */
export function focusTitle(name: string, rec: FocusRecord | undefined): string {
  return rec ? `${name}（${focusLabel(rec)}）` : name
}

/** 站內人物連結：開關開著且知道是哪一屆才帶 ?election=；其餘（搜尋、分享、開關關著）一律維持原網址 */
export function politicianLink(id: string, electionId: number | null | undefined, enabled: boolean): string {
  const base = `/politician/${id}`
  return enabled && electionId != null ? `${base}?election=${electionId}` : base
}
