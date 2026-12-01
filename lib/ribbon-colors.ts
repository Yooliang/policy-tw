/**
 * 人物頁政見卡的彩色緞帶：18 款雙色配置（顏色取自正見 logo），以及「哪一頁用哪一款」。
 *
 * 用哪一款只看「人物編號＋分頁年份」：同一人同一年固定同一款、重新整理不會換；
 * 同一人不同年份撞到同一款就往後挪一款。純函式、沒有亂數與時間，伺服器端與瀏覽器算出來一樣。
 */

const B = '#1f4593', T = '#33a3af', G = '#2e8940', Y = '#f8c108', O = '#f7660c'
const dB = '#162f66', dT = '#17636d', dG = '#1f6330', dY = '#8a6100', dO = '#a83c03'

/** 緞帶中心往左右偏幾像素 */
const at = (p: number): string => `calc(50% ${p < 0 ? '-' : '+'} ${Math.abs(p)}px)`
/** 淡暈：從中心一路淡出，沒有實心圓 */
const soft = (c: string, x: number, y: number, rx: number, ry: number): string =>
  `radial-gradient(${rx}px ${ry}px at ${at(x)} ${y}%,${c}d9 0%,${c}a6 25%,${c}59 55%,${c}1f 78%,${c}00 100%)`
/** 底層是實色，緞帶不會透出卡片 */
const bloom = (spot: string, base: string, x: number, y: number, [rx1, ry1]: readonly [number, number], [rx2, ry2]: readonly [number, number]): string =>
  [soft(spot, x, y, rx1, ry1), soft(spot, x, y, rx2, ry2), base].join(',')
/** 在知覺色彩空間混色，中間不會髒掉 */
const wash = (angle: number, from: string, p1: number, to: string, p2: number): string =>
  `linear-gradient(${angle}deg in oklab,${from} ${p1}%,${to} ${p2}%)`

const WIDE = [56, 36] as const, WIDE_CORE = [42, 28] as const
const MID = [50, 34] as const, MID_CORE = [36, 26] as const

export const RIBBON_BACKGROUNDS: readonly string[] = [
  wash(40, B, 34, T, 66),
  wash(135, B, 36, G, 64),
  wash(180, B, 12, Y, 88),
  bloom(O, B, -22, 0, WIDE, WIDE_CORE),
  wash(62, T, 32, G, 68),
  bloom(Y, T, 22, 100, WIDE, WIDE_CORE),
  wash(155, T, 24, O, 76),
  bloom(Y, G, 0, 100, MID, MID_CORE),
  wash(20, G, 22, O, 78),
  wash(40, O, 34, Y, 66),
  wash(135, T, 36, dB, 64),
  wash(180, G, 12, dB, 88),
  bloom(dT, Y, -22, 0, WIDE, WIDE_CORE),
  wash(62, Y, 32, dG, 68),
  bloom(dG, T, 22, 100, WIDE, WIDE_CORE),
  wash(155, Y, 24, dO, 76),
  bloom(dB, O, 0, 100, MID, MID_CORE),
  wash(20, G, 22, dT, 78),
]

/** 落選／退選那一屆的灰緞帶 */
export const RIBBON_MUTED = '#475569'

/**
 * 緞帶的 style 字串。用了 `in oklab` 的款式先宣告一般漸變、再用知覺色彩版覆蓋：
 * 看不懂後者的瀏覽器會丟掉那一條宣告、留下前面的，緞帶不會變透明。
 * （要用字串：伺服器端渲染會丟掉陣列寫法的 style 值。）
 */
export function ribbonStyle(background: string): string {
  const fallback = background.replaceAll(' in oklab', '')
  return fallback === background ? `background:${background}` : `background:${fallback};background:${background}`
}

/** 沒標屆別的那一頁 */
export const RIBBON_NO_TERM = 'none'

/** 分頁年份：看投票日；查不到時舊三屆的 id 就是年份，其他用屆別 id 代替（不猜年份） */
export function ribbonYearOf(electionId: number | null, electionDate?: string | null): string {
  if (electionId === null) return RIBBON_NO_TERM
  return electionDate?.slice(0, 4) || (electionId >= 1900 ? String(electionId) : `e${electionId}`)
}

/** FNV-1a 再打散一次：只相差一個年份的字串，餘數也要分得開 */
function hash(text: string): number {
  let h = 0x811c9dc5
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193)
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b)
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35)
  return (h ^ (h >>> 16)) >>> 0
}

/** 年份由舊到新，查不到年份的其次，沒標屆別的最後：之後多出新年度，舊年度的款式不會跟著換 */
function compareYears(a: string, b: string): number {
  const rank = (y: string) => (/^\d{4}$/.test(y) ? 0 : y === RIBBON_NO_TERM ? 2 : 1)
  return rank(a) - rank(b) || (a < b ? -1 : a > b ? 1 : 0)
}

/** 這個人每個年份用第幾款（0 起算） */
export function ribbonAssignments(personId: string, years: readonly string[]): ReadonlyMap<string, number> {
  const total = RIBBON_BACKGROUNDS.length
  return [...new Set(years)].sort(compareYears).reduce<ReadonlyMap<string, number>>((done, year) => {
    const taken = new Set(done.values())
    const base = hash(`${personId}:${year}`) % total
    const shift = Array.from({ length: total }, (_, i) => i).find((i) => !taken.has((base + i) % total)) ?? 0
    return new Map([...done, [year, (base + shift) % total]])
  }, new Map())
}
