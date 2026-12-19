/**
 * A stock's profile from its own IBKR bars — the same method for every stock, computed by code:
 * volatility (daily ATR 14, the 5-minute noise σ), the averages, confirmed swing highs / lows, the
 * current decline and its Fibonacci retracements, classic floor pivots, whether the drop came on a
 * news-sized day, and how often this stock has reached a given distance within 1 / 5 / 10 sessions.
 *
 * The worker card uses it as the plan's "basis" (why each price is where it is) and warns when a
 * target sits just over a level the price tends to stall at, or a stop right on a support. The AI
 * reads it (stock_profile) before choosing prices. Nothing here places or changes an order.
 */
import { atr, etClock, rsi, sma, type Bar } from './indicators'
import { fiveMinSigma } from './profile'

export type LevelKind =
  | 'sma20'
  | 'sma50'
  | 'sma200'
  | 'swingHigh'
  | 'swingLow'
  | 'fib382'
  | 'fib500'
  | 'fib618'
  | 'declineHigh'
  | 'declineLow'
  | 'pivot'
  | 'r1'
  | 'r2'
  | 's1'
  | 's2'
  | 'high52'
  | 'low52'
  | 'prevClose'

export interface ProfileLevel {
  price: number
  kind: LevelKind
  label: string
  /** The bar it comes from (swing points, the decline). */
  date?: string
  /** Signed distance from the last price in daily ATRs. */
  atr: number | null
}

export interface TouchOdds {
  /** Fraction of the last year's sessions from which the price reached this far within 1 / 5 / 10 sessions. */
  d1: number
  d5: number
  d10: number
  /** How many starting sessions the odds are counted over. */
  n: number
}

export interface StockProfile {
  symbol: string
  asOf: number
  last: number
  prevClose: number | null
  atr14: number | null
  sigma5m: number | null
  rsi14: number | null
  sma20: number | null
  sma50: number | null
  sma200: number | null
  high52: number | null
  low52: number | null
  /** The recent decline: the highest close of the last 20 sessions to the lowest low since. */
  decline: { peak: number; peakDate: string; low: number; lowDate: string; sessions: number; pct: number; atrs: number | null } | null
  /** The decline's widest day vs the 20 sessions before it — a news / earnings-sized day when ≥ 2.5×. */
  newsDay: { date: string; rangeX: number; volumeX: number | null } | null
  /** Every level, highest first. */
  levels: ProfileLevel[]
  /** Completed daily bars used (oldest first) — for touch odds of any price; not sent to the AI. */
  daily: Bar[]
}

const r2 = (n: number) => Math.round(n * 100) / 100
const r4 = (n: number) => Math.round(n * 10_000) / 10_000
const median = (xs: number[]) => {
  if (!xs.length) return null
  const s = [...xs].sort((a, b) => a - b)
  const m = Math.floor(s.length / 2)
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2
}

/** Wilder's ATR at every bar (null until `n` bars of history). */
export function atrSeries(bars: Bar[], n = 14): (number | null)[] {
  const out: (number | null)[] = bars.map(() => null)
  if (bars.length < n + 1) return out
  const tr = (i: number) => Math.max(bars[i].h - bars[i].l, Math.abs(bars[i].h - bars[i - 1].c), Math.abs(bars[i].l - bars[i - 1].c))
  let a = 0
  for (let i = 1; i <= n; i++) a += tr(i)
  a /= n
  out[n] = a
  for (let i = n + 1; i < bars.length; i++) {
    a = (a * (n - 1) + tr(i)) / n
    out[i] = a
  }
  return out
}

/**
 * Confirmed swing points: a bar whose high (low) is the highest (lowest) of the `n` bars on each side.
 * A swing is only known `n` bars later, so the last `n` bars never count (no look-ahead).
 */
export function swingPoints(bars: Bar[], n = 5): { highs: { i: number; price: number }[]; lows: { i: number; price: number }[] } {
  const highs: { i: number; price: number }[] = []
  const lows: { i: number; price: number }[] = []
  // Strictly beyond the bars before it, at least as far as the ones after (a flat top counts once).
  for (let i = n; i + n < bars.length; i++) {
    const before = bars.slice(i - n, i)
    const after = bars.slice(i + 1, i + n + 1)
    if (bars[i].h > Math.max(...before.map((b) => b.h)) && bars[i].h >= Math.max(...after.map((b) => b.h))) highs.push({ i, price: bars[i].h })
    if (bars[i].l < Math.min(...before.map((b) => b.l)) && bars[i].l <= Math.min(...after.map((b) => b.l))) lows.push({ i, price: bars[i].l })
  }
  return { highs, lows }
}

/** Classic floor pivots from one completed session. */
export function floorPivots(b: Pick<Bar, 'h' | 'l' | 'c'>): { p: number; r1: number; r2: number; s1: number; s2: number } {
  const p = (b.h + b.l + b.c) / 3
  return { p, r1: 2 * p - b.l, s1: 2 * p - b.h, r2: p + (b.h - b.l), s2: p - (b.h - b.l) }
}

/**
 * How often, over the last year, this stock reached `distAtr` daily ATRs above the close (below with
 * a negative distance) within 1 / 5 / 10 sessions — each starting session measured in its own ATR,
 * so a calm stretch and a wild one compare fairly. Null without enough history.
 */
export function touchOdds(daily: Bar[], distAtr: number, lookback = 250): TouchOdds | null {
  const atrs = atrSeries(daily, 14)
  const want = Math.abs(distAtr)
  const up = distAtr > 0
  const hit = { d1: 0, d5: 0, d10: 0 }
  let n = 0
  for (let t = Math.max(15, daily.length - lookback - 10); t + 10 < daily.length; t++) {
    const a = atrs[t]
    if (a == null || !(a > 0)) continue
    n++
    // The furthest the price got within k sessions, in this session's ATR.
    let best = 0
    for (let k = 1; k <= 10; k++) {
      const b = daily[t + k]
      best = Math.max(best, up ? (b.h - daily[t].c) / a : (daily[t].c - b.l) / a)
      if (best >= want) {
        if (k <= 1) hit.d1++
        if (k <= 5) hit.d5++
        hit.d10++
        break
      }
    }
  }
  if (n < 40) return null
  return { d1: r2(hit.d1 / n), d5: r2(hit.d5 / n), d10: r2(hit.d10 / n), n }
}

/** Build the profile from completed daily bars (≥ 1 year ideally), 5-minute bars and the last price. */
export function buildProfile(symbol: string, dailyAll: Bar[], fiveMin: Bar[] | null, last: number, now: number): StockProfile {
  const today = etClock(now).date
  // Completed sessions only (today's forming bar would move every level during the day).
  const daily = dailyAll.filter((b) => b.date != null && (b.date < today || etClock(now).minutes >= 16 * 60 + 5))
  const closes = daily.map((b) => b.c)
  const atr14 = atr(daily, 14)
  const dist = (p: number) => (atr14 ? r2((p - last) / atr14) : null)
  const levels: ProfileLevel[] = []
  const add = (price: number | null | undefined, kind: LevelKind, label: string, date?: string) => {
    if (price == null || !Number.isFinite(price) || price <= 0) return
    levels.push({ price: r4(price >= 1 ? r2(price) : price), kind, label, ...(date ? { date } : {}), atr: dist(price) })
  }
  const s20 = sma(closes, 20)
  const s50 = sma(closes, 50)
  const s200 = sma(closes, 200)
  add(s20, 'sma20', 'SMA 20')
  add(s50, 'sma50', 'SMA 50')
  add(s200, 'sma200', 'SMA 200')
  const year = daily.slice(-252)
  const high52 = year.length ? Math.max(...year.map((b) => b.h)) : null
  const low52 = year.length ? Math.min(...year.map((b) => b.l)) : null
  add(high52, 'high52', '52-week high')
  add(low52, 'low52', '52-week low')
  const prev = daily.at(-1)
  add(prev?.c, 'prevClose', 'the last close', prev?.date ?? undefined)
  if (prev) {
    const fp = floorPivots(prev)
    add(fp.p, 'pivot', 'pivot (classic)')
    add(fp.r1, 'r1', 'R1 (classic pivot)')
    add(fp.r2, 'r2', 'R2 (classic pivot)')
    add(fp.s1, 's1', 'S1 (classic pivot)')
    add(fp.s2, 's2', 'S2 (classic pivot)')
  }
  // Swing points of the last year, nearest few on each side.
  const sw = swingPoints(year, 5)
  const nearest = (xs: { i: number; price: number }[], above: boolean) =>
    xs
      .filter((x) => (above ? x.price > last : x.price < last))
      .sort((a, b) => (above ? a.price - b.price : b.price - a.price))
      .slice(0, 3)
  for (const x of nearest(sw.highs, true)) add(x.price, 'swingHigh', `swing high (${year[x.i].date})`, year[x.i].date ?? undefined)
  for (const x of nearest(sw.lows, false)) add(x.price, 'swingLow', `swing low (${year[x.i].date})`, year[x.i].date ?? undefined)
  // The recent decline: the highest close of the last 20 sessions, then the lowest low since.
  let decline: StockProfile['decline'] = null
  let newsDay: StockProfile['newsDay'] = null
  const recent = daily.slice(-20)
  if (recent.length >= 5) {
    let pi = 0
    recent.forEach((b, i) => {
      if (b.c > recent[pi].c) pi = i
    })
    const after = recent.slice(pi)
    let li = 0
    after.forEach((b, i) => {
      if (b.l < after[li].l) li = i
    })
    const peak = recent[pi]
    const low = after[li]
    if (pi < recent.length - 1 && low.l < peak.c) {
      const drop = peak.c - low.l
      decline = {
        peak: peak.c,
        peakDate: peak.date!,
        low: low.l,
        lowDate: low.date!,
        sessions: recent.length - 1 - pi,
        pct: r2((drop / peak.c) * 100),
        atrs: atr14 ? r2(drop / atr14) : null,
      }
      add(peak.c, 'declineHigh', `the decline’s high close (${peak.date})`, peak.date ?? undefined)
      add(low.l, 'declineLow', `the decline’s low (${low.date})`, low.date ?? undefined)
      add(low.l + 0.382 * drop, 'fib382', 'Fib 38.2% of the decline')
      add(low.l + 0.5 * drop, 'fib500', 'Fib 50% of the decline')
      add(low.l + 0.618 * drop, 'fib618', 'Fib 61.8% of the decline')
      // The decline's widest day vs the 20 sessions before it.
      const start = daily.length - recent.length + pi
      let wi = -1
      let wx = 0
      for (let i = Math.max(21, start + 1); i < daily.length; i++) {
        const before = daily.slice(i - 20, i)
        const m = median(before.map((b) => b.h - b.l))
        if (!m) continue
        const x = (daily[i].h - daily[i].l) / m
        if (x > wx) {
          wx = x
          wi = i
        }
      }
      if (wi >= 0 && wx >= 2.5) {
        const vols = daily.slice(wi - 20, wi).map((b) => b.v).filter((v) => v > 0)
        const avgV = vols.length ? vols.reduce((a, b) => a + b, 0) / vols.length : 0
        newsDay = { date: daily[wi].date!, rangeX: r2(wx), volumeX: avgV > 0 && daily[wi].v > 0 ? r2(daily[wi].v / avgV) : null }
      }
    }
  }
  levels.sort((a, b) => b.price - a.price)
  return {
    symbol,
    asOf: now,
    last,
    prevClose: prev?.c ?? null,
    atr14: atr14 != null ? r4(atr14) : null,
    sigma5m: fiveMin ? fiveMinSigma(fiveMin) : null,
    rsi14: (() => {
      const v = rsi(closes, 14)
      return v != null ? Math.round(v * 10) / 10 : null
    })(),
    sma20: s20 != null ? r2(s20) : null,
    sma50: s50 != null ? r2(s50) : null,
    sma200: s200 != null ? r2(s200) : null,
    high52,
    low52,
    decline,
    newsDay,
    levels,
    daily,
  }
}

/** The profile as the AI sees it (no bars), with touch odds for the levels within 4 ATR. */
export function profileForAi(p: StockProfile) {
  const { daily, ...rest } = p
  return {
    ...rest,
    asOf: new Date(p.asOf).toISOString(),
    levels: p.levels.map((l) => ({
      ...l,
      ...(l.atr != null && l.atr !== 0 && Math.abs(l.atr) <= 4 ? { odds: touchOdds(daily, l.atr) } : {}),
    })),
  }
}

/* ── the plan's basis: each price against the profile ─────────────────── */

const usd = (n: number) => `$${n.toFixed(2)}`
const px = (n: number) => (Math.abs(n) >= 1 ? n.toFixed(2) : n.toFixed(4))
const pc = (x: number) => `${Math.round(x * 100)}%`

/** "2¢ over SMA 200 (104.18)", "at the swing low (97.85, 2026-09-03)", "$0.40 under Fib 50% (103.10)". */
function relation(price: number, l: ProfileLevel, sigma: number | null): string {
  const d = r2(price - l.price)
  const lvl = `${l.label} ${px(l.price)}`
  if (Math.abs(d) < 0.005) return `at ${lvl}`
  const amt = Math.abs(d) < 1 ? `${Math.round(Math.abs(d) * 100)}¢` : usd(Math.abs(d))
  return `${amt}${sigma ? ` (${(Math.abs(d) / sigma).toFixed(1)}σ)` : ''} ${d > 0 ? 'over' : 'under'} ${lvl}`
}

/** The level nearest a price (within `maxAtr` daily ATRs; any distance without an ATR). */
function nearestLevel(p: StockProfile, price: number, maxAtr = 0.6, pick: (l: ProfileLevel) => boolean = () => true): ProfileLevel | null {
  const cands = p.levels.filter((l) => pick(l) && l.kind !== 'prevClose' && (p.atr14 == null || Math.abs(l.price - price) <= maxAtr * p.atr14))
  return cands.sort((a, b) => Math.abs(a.price - price) - Math.abs(b.price - price))[0] ?? null
}

export interface PlanPrices {
  side: 'long' | 'short'
  targets: number[]
  stops: number[]
  zone?: { min: number; max: number } | null
  entry: number
}

/**
 * Why each price of a plan is where it is, against the stock's own profile — and a warning when a
 * target sits at or just past a level the price tends to stall at (⅓σ short of it filled far more
 * often in the tests: 78% vs 62%), or a stop sits on / just inside a support (wicks run through it).
 */
export function planBasis(plan: PlanPrices, p: StockProfile): { lines: string[]; warnings: string[] } {
  const long = plan.side === 'long'
  const sigma = p.sigma5m
  const atr = p.atr14
  const lines: string[] = []
  const warnings: string[] = []
  const head = [
    atr != null ? `ATR 14 ${usd(atr)}` : null,
    sigma != null ? `5-min σ ${usd(sigma)}` : null,
    p.rsi14 != null ? `RSI 14 ${p.rsi14}` : null,
    p.sma200 != null ? `SMA 200 ${px(p.sma200)}` : null,
  ].filter(Boolean)
  if (head.length) lines.push(head.join(' · '))
  if (p.decline)
    lines.push(
      `Down ${p.decline.pct}%${p.decline.atrs != null ? ` (${p.decline.atrs} ATR)` : ''} in ${p.decline.sessions} session${p.decline.sessions === 1 ? '' : 's'} from ${px(p.decline.peak)} (${p.decline.peakDate}) to ${px(p.decline.low)} (${p.decline.lowDate})` +
        (p.newsDay ? ` — its widest day (${p.newsDay.date}) was ${p.newsDay.rangeX}× a normal range${p.newsDay.volumeX != null ? `, ${p.newsDay.volumeX}× the volume` : ''}: likely news.` : '.'),
    )
  const odds = (price: number) => (atr ? touchOdds(p.daily, (price - p.last) / atr) : null)
  const oddsText = (o: TouchOdds | null, what: string) => (o ? ` · ${what} within 1 / 5 / 10 sessions: ${pc(o.d1)} / ${pc(o.d5)} / ${pc(o.d10)}` : '')
  const beyond = (l: ProfileLevel) => (long ? l.price > p.last : l.price < p.last)
  plan.targets.forEach((t, i) => {
    const near = nearestLevel(p, t)
    lines.push(`TP${i + 1} ${px(t)} — ${near ? relation(t, near, sigma) : 'no level near it'}${oddsText(odds(t), 'reached')}`)
    // At or just past a level on the way (a long: at/just over a resistance) — the price often stalls there.
    const tol = Math.max(sigma != null ? sigma / 2 : 0, atr != null ? 0.05 * atr : 0, 0.02)
    const wall = p.levels.find((l) => beyond(l) && (long ? t - l.price >= -0.001 && t - l.price <= tol : l.price - t >= -0.001 && l.price - t <= tol))
    if (wall && sigma != null) {
      const better = Math.round((long ? wall.price - sigma / 3 : wall.price + sigma / 3) * 100) / 100
      warnings.push(
        `TP${i + 1} ${px(t)} is ${relation(t, wall, sigma)} — rallies often stall at a level; ⅓σ short of it (${px(better)}) was reached far more often in the tests (78% vs 62%).`,
      )
    }
  })
  plan.stops.forEach((s, i) => {
    const near = nearestLevel(p, s, 1)
    lines.push(`SL${plan.stops.length > 1 ? i + 1 : ''} ${px(s)} — ${near ? relation(s, near, sigma) : 'no level near it'}${oddsText(odds(s), 'touched')}`)
    // On or just inside a support (a long: at or a little over it) — a wick through the support takes it.
    if (atr != null) {
      const sup = p.levels.find((l) => (long ? l.price < p.last && s - l.price >= -0.001 && s - l.price <= 0.25 * atr : l.price > p.last && l.price - s >= -0.001 && l.price - s <= 0.25 * atr))
      if (sup) {
        const under = Math.round((long ? sup.price - 0.1 * atr : sup.price + 0.1 * atr) * 100) / 100
        warnings.push(`SL ${px(s)} is ${relation(s, sup, sigma)} — wicks run through supports; a tick past it (≈ 0.1 ATR: ${px(under)}) keeps the stop out of that noise.`)
      }
    }
  })
  if (plan.zone) {
    const lo = nearestLevel(p, plan.zone.min, 0.6)
    const hi = nearestLevel(p, plan.zone.max, 0.6)
    lines.push(`Buy zone ${px(plan.zone.min)}–${px(plan.zone.max)}${lo ? ` · bottom ${relation(plan.zone.min, lo, sigma)}` : ''}${hi ? ` · top ${relation(plan.zone.max, hi, sigma)}` : ''}`)
  }
  return { lines, warnings }
}
