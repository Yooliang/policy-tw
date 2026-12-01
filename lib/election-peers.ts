import type { Politician, PoliticianElectionData } from '../types.ts'
import { isRunningCandidate } from './candidate-status.ts'
import { isCounty } from './election-regions.ts'
import { newerFirst } from './election-route.ts'
import { defaultTabKey, yearTabs } from './politician-focus.ts'
import { normalizeRegionName } from './region-name.ts'

/**
 * 人物頁的「同選區其他候選人」與麵包屑（2026-09-30）。
 * 純函式：預渲染切片（lib/ssg/page-data.ts）、邊緣 SSR 載入器（lib/ssr/loaders.ts）與頁面元件共用，
 * 三邊算出來的名單一致，hydrate 才不會對不上。
 *
 * 算名單的人物池一定要是「整個選區的參選人」（撈法在 lib/election-peers-query.ts），
 * 不能拿瀏覽器剛好載過的人物清單——那樣從哪裡進頁面就決定看到幾個人（2026-12-01：台北市長頁整個沒有分頁）。
 */

/** 這個人「最新一屆有在選」的參選紀錄；全部都是未登記就沒有 */
export function primaryElection(p: Politician | null | undefined): PoliticianElectionData | undefined {
  if (!p?.elections?.length) return undefined
  return [...p.elections]
    .filter((e) => isRunningCandidate(e.candidacyStatus))
    .sort(newerFirst)[0]
}

/** 指定那一屆有在選的參選紀錄；沒有就是沒有，不退回別屆 */
export function runningRecordOf(p: Politician | null | undefined, electionId: number | null | undefined): PoliticianElectionData | undefined {
  return p?.elections?.find((e) => e.electionId === electionId && isRunningCandidate(e.candidacyStatus))
}

/** 指定屆別的參選紀錄（政見頁用政見所屬的屆別）；沒有就退回最新一屆 */
export function electionRecordFor(p: Politician | null | undefined, electionId?: number): PoliticianElectionData | undefined {
  return (electionId === undefined ? undefined : runningRecordOf(p, electionId)) ?? primaryElection(p)
}

/**
 * 直接開網址的第一個畫面要列哪一場的同選區：年度分頁開著＝預設那一頁（預渲染與第一次繪製都停在那裡，
 * 那一屆本人沒在選就沒有名單）；關著＝最新一屆有在選的。邊緣 SSR、預渲染切片算的是同一場。
 */
export function firstScreenPeerRecord(
  self: Politician | null | undefined,
  policies: readonly { electionId?: number | null }[],
  electionDateOf: (electionId: number) => string | null | undefined,
  yearTabsOn: boolean,
): PoliticianElectionData | undefined {
  if (!yearTabsOn) return primaryElection(self)
  const tabs = yearTabs(self?.elections ?? [], policies, electionDateOf)
  const key = defaultTabKey(tabs)
  const electionId = tabs.find((t) => t.key === key)?.electionId
  return electionId == null ? undefined : runningRecordOf(self, electionId)
}

/** 選區就是整個縣市（或全國）的職位 */
const isCountyWide = (electionType: string | undefined): boolean => electionType === '縣市長' || electionType === '總統副總統'

/**
 * 構成選區的地名：縣市長只看縣市；村里長看到村里；其餘看到鄉鎮／選舉區。
 * 村里以外的職位不能看 village——參選紀錄的地區沒有村里時，視圖會拿人物自己的村里補上（2022 斗六市代表有兩位因此被漏掉）。
 */
export function districtParts(r: PoliticianElectionData): string[] {
  if (isCountyWide(r.electionType)) return [r.region]
  const parts = r.electionType === '村里長' ? [r.region, r.subRegion, r.village] : [r.region, r.subRegion]
  return parts.map((p) => p ?? '')
}

/** 同一個選區：構成選區的地名逐一相同。「臺」「台」視為同一個字 */
function sameDistrict(a: PoliticianElectionData, b: PoliticianElectionData): boolean {
  const left = districtParts({ ...a, electionType: b.electionType })
  return districtParts(b).every((part, i) => normalizeRegionName(part) === normalizeRegionName(left[i]))
}

/**
 * 那一場參選的選區識別字（屆別＋職位＋地區）；沒有同選區名單可列就回 null。
 * 同一個選區的每個人拿到同一個值，名單撈一次大家共用。
 */
export function peerPoolKey(t: PoliticianElectionData | undefined): string | null {
  if (!t || !t.electionType || !isCounty(t.region)) return null
  return [t.electionId, t.electionType, ...districtParts(t).map(normalizeRegionName)].join('|')
}

export function isPeerOf(candidate: Politician, target: PoliticianElectionData): boolean {
  return (candidate.elections ?? []).some((e) =>
    e.electionId === target.electionId
    && e.electionType === target.electionType
    && isRunningCandidate(e.candidacyStatus)
    && sameDistrict(e, target),
  )
}

function candNoOf(p: Politician, electionId: number): number {
  const no = p.elections?.find((e) => e.electionId === electionId)?.candNo
  return typeof no === 'number' ? no : Number.MAX_SAFE_INTEGER
}

/**
 * 本人那一場參選（target）的同屆、同選舉類型、同選區其他參選人（含落選者，退選不列）：先照號次、再照姓名，全部列出。
 * 選區沒有縣市（例如總統）就不列——全國幾位總統候選人本來就在選舉頁上。
 */
export function electionPeers(self: Politician | null | undefined, pool: Politician[], target: PoliticianElectionData | undefined): Politician[] {
  if (!self || !target || !isCounty(target.region)) return []
  return pool
    .filter((c) => String(c.id) !== String(self.id) && !c.mergedInto && isPeerOf(c, target))
    .sort((a, b) => candNoOf(a, target.electionId) - candNoOf(b, target.electionId) || a.name.localeCompare(b.name, 'zh-Hant-TW'))
}
