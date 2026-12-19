/**
 * Indicators for worker rules, computed from IBKR TRADES bars (regular hours) — the broker's own
 * data, never EODHD. A series is fetched the first time a rule needs it and then refreshed in the
 * background (right after each bar closes, within IBKR's historical-data pacing); the engine reads
 * the latest values synchronously on every pass. Until a series has loaded, its rules simply
 * don't fire.
 */
import type { Indicator } from '../../../shared/worker'

export interface Bar {
  /** Bar start, epoch ms (daily bars: 00:00 US/Eastern of `date`). */
  t: number
  /** YYYY-MM-DD for daily bars. */
  date: string | null
  o: number
  h: number
  l: number
  c: number
  v: number
  wap: number | null
}

export type Timeframe = Indicator['timeframe']

/** The bars an indicator is computed from (VWAP: today's 5-minute bars; relative volume and the session's open / high / low: daily). */
export function indicatorTimeframe(ind: Indicator): Timeframe {
  if (ind.kind === 'vwap' || ind.kind === 'orHigh' || ind.kind === 'orLow') return '5m'
  if (ind.kind === 'rvol' || ind.kind === 'open' || ind.kind === 'sessionHigh' || ind.kind === 'sessionLow' || ind.kind === 'change' || ind.kind === 'avwap') return '1d'
  return ind.timeframe
}

/** Bar size + how much history each request asks IBKR for (verified on paper: 5m·1 W = 390 bars). */
export const TIMEFRAMES: Record<Timeframe, { ms: number; duration: string }> = {
  '5m': { ms: 5 * 60_000, duration: '1 W' },
  '15m': { ms: 15 * 60_000, duration: '2 W' },
  '1h': { ms: 3_600_000, duration: '1 M' },
  '1d': { ms: 86_400_000, duration: '1 Y' },
}

/** Largest period each timeframe's history supports (bars per request, minus warm-up headroom). */
export const MAX_PERIOD: Record<Timeframe, number> = { '5m': 300, '15m': 200, '1h': 120, '1d': 240 }

/* ── US/Eastern clock ────────────────────────────────────────────────── */

const etFmt = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  hourCycle: 'h23',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  weekday: 'short',
})

/** Date (YYYY-MM-DD), minutes after midnight and weekday of `ms` in US/Eastern. */
export function etClock(ms: number): { date: string; minutes: number; weekday: string } {
  const p = Object.fromEntries(etFmt.formatToParts(new Date(ms)).map((x) => [x.type, x.value]))
  return { date: `${p.year}-${p.month}-${p.day}`, minutes: Number(p.hour) * 60 + Number(p.minute), weekday: p.weekday }
}

/** Regular US hours, roughly (holidays are handled by the calendar where it matters). */
export function inRth(ms: number): boolean {
  const c = etClock(ms)
  return c.weekday !== 'Sat' && c.weekday !== 'Sun' && c.minutes >= 9 * 60 + 30 && c.minutes < 16 * 60
}

/* ── math (standard definitions) ─────────────────────────────────────── */

export function sma(xs: number[], n: number): number | null {
  if (n < 1 || xs.length < n) return null
  let s = 0
  for (let i = xs.length - n; i < xs.length; i++) s += xs[i]
  return s / n
}

/** EMA seeded with the SMA of the first `n` values. */
export function ema(xs: number[], n: number): number | null {
  if (n < 1 || xs.length < n) return null
  const k = 2 / (n + 1)
  let e = 0
  for (let i = 0; i < n; i++) e += xs[i]
  e /= n
  for (let i = n; i < xs.length; i++) e = xs[i] * k + e * (1 - k)
  return e
}

/** Wilder's RSI. */
export function rsi(closes: number[], n: number): number | null {
  if (n < 1 || closes.length < n + 1) return null
  let gain = 0
  let loss = 0
  for (let i = 1; i <= n; i++) {
    const d = closes[i] - closes[i - 1]
    if (d >= 0) gain += d
    else loss -= d
  }
  gain /= n
  loss /= n
  for (let i = n + 1; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1]
    gain = (gain * (n - 1) + Math.max(d, 0)) / n
    loss = (loss * (n - 1) + Math.max(-d, 0)) / n
  }
  if (loss === 0) return gain === 0 ? 50 : 100
  return 100 - 100 / (1 + gain / loss)
}

/** Wilder's ATR. */
export function atr(bars: Bar[], n: number): number | null {
  if (n < 1 || bars.length < n + 1) return null
  const tr = (i: number) => Math.max(bars[i].h - bars[i].l, Math.abs(bars[i].h - bars[i - 1].c), Math.abs(bars[i].l - bars[i - 1].c))
  let a = 0
  for (let i = 1; i <= n; i++) a += tr(i)
  a /= n
  for (let i = n + 1; i < bars.length; i++) a = (a * (n - 1) + tr(i)) / n
  return a
}

export function vwapOf(bars: Bar[]): number | null {
  let pv = 0
  let v = 0
  for (const b of bars) {
    pv += (b.wap ?? (b.h + b.l + b.c) / 3) * b.v
    v += b.v
  }
  return v > 0 ? pv / v : null
}

/* ── readings ────────────────────────────────────────────────────────── */

/** Completed bars only: intraday once the bar's time is up; a daily bar after 16:05 ET of its day. */
export function completedBars(bars: Bar[], tf: Timeframe, now: number): Bar[] {
  if (tf === '1d') {
    const c = etClock(now)
    return bars.filter((b) => b.date != null && (b.date < c.date || (b.date === c.date && c.minutes >= 16 * 60 + 5)))
  }
  const ms = TIMEFRAMES[tf].ms
  return bars.filter((b) => b.t + ms <= now - 2_000)
}

export interface Reading {
  /** The value now (live) or at the latest completed bar (close). */
  now: number
  /** The value one completed bar earlier (close mode; for crosses). */
  prev: number | null
  /** Start of the completed bar `now` was taken from (close mode). */
  barT: number | null
}

export interface ReadingInputs {
  bars: Bar[]
  /** Last trade price from IBKR's quote stream, if any. */
  live: number | null
  /** Today's 5-minute bars (for VWAP). */
  vwapBars?: Bar[] | null
  /** Today's session open / high / low from the quote stream (fresher than the daily bars). */
  session?: { open: number | null; high: number | null; low: number | null } | null
  now: number
}

/**
 * Compute one indicator. 'live': the forming bar's close is the live price; 'close': completed bars
 * only (plus the value one bar earlier, for crosses). Null when there isn't enough data.
 */
export function readIndicator(ind: Indicator, mode: 'live' | 'close', x: ReadingInputs): Reading | null {
  const tf = indicatorTimeframe(ind)
  const done = completedBars(x.bars, tf, x.now)
  const n = ind.period ?? 0
  if (ind.kind === 'vwap') {
    const today = etClock(x.now).date
    const day = (x.vwapBars ?? []).filter((b) => etClock(b.t).date === today)
    const v = vwapOf(mode === 'close' ? completedBars(day, '5m', x.now) : day)
    return v == null ? null : { now: v, prev: null, barT: null }
  }
  if (ind.kind === 'entry') return null // the worker's own average entry — the engine reads it
  if (ind.kind === 'change') {
    // Today's % change vs the prior session's close; close mode: the last completed day vs the one before.
    const today = etClock(x.now).date
    const prior = x.bars.filter((b) => b.date != null && b.date < today)
    if (mode === 'close') {
      if (done.length < 3) return null
      const pct = (a: Bar, b: Bar) => ((a.c - b.c) / b.c) * 100
      return { now: pct(done.at(-1)!, done.at(-2)!), prev: pct(done.at(-2)!, done.at(-3)!), barT: done.at(-1)!.t }
    }
    const base = prior.at(-1)?.c
    const px = x.live ?? (x.bars.at(-1)?.date === today ? x.bars.at(-1)!.c : null)
    return base && px != null ? { now: ((px - base) / base) * 100, prev: null, barT: null } : null
  }
  if (ind.kind === 'avwap') {
    // Σ(typical price × volume) / Σ volume over the days since the anchor (today's partial bar included).
    const days = x.bars.filter((b) => b.date != null && ind.anchor != null && b.date >= ind.anchor)
    const v = days.reduce((a, b) => a + b.v, 0)
    if (!days.length || !(v > 0)) return null
    return { now: days.reduce((a, b) => a + ((b.h + b.l + b.c) / 3) * b.v, 0) / v, prev: null, barT: null }
  }
  if (ind.kind === 'orHigh' || ind.kind === 'orLow') {
    // Today's first `period` minutes (5-minute bars), once they are complete.
    const minutes = Math.max(5, Math.round((ind.period ?? 30) / 5) * 5)
    const c = etClock(x.now)
    const start = x.bars.filter((b) => etClock(b.t).date === c.date && etClock(b.t).minutes >= 9 * 60 + 30 && etClock(b.t).minutes < 9 * 60 + 30 + minutes)
    if (c.minutes < 9 * 60 + 30 + minutes || start.length < minutes / 5) return null
    return { now: ind.kind === 'orHigh' ? Math.max(...start.map((b) => b.h)) : Math.min(...start.map((b) => b.l)), prev: null, barT: null }
  }
  if (ind.kind === 'open' || ind.kind === 'sessionHigh' || ind.kind === 'sessionLow') {
    const pick = (b: Bar) => (ind.kind === 'open' ? b.o : ind.kind === 'sessionHigh' ? b.h : b.l)
    if (mode === 'close') {
      const b = done.at(-1)
      return b ? { now: pick(b), prev: done.length > 1 ? pick(done.at(-2)!) : null, barT: b.t } : null
    }
    // Live: today's regular session so far — the quote's own open / high / low, else today's daily bar.
    const today = etClock(x.now).date
    const bar = x.bars.at(-1)?.date === today ? x.bars.at(-1)! : null
    const s = x.session ?? null
    if (ind.kind === 'open') {
      const o = s?.open ?? bar?.o ?? null
      return o != null && (bar || inRth(x.now)) ? { now: o, prev: null, barT: null } : null
    }
    const vals = [ind.kind === 'sessionHigh' ? (s?.high ?? bar?.h) : (s?.low ?? bar?.l), bar || s?.high != null ? x.live : null].filter((v): v is number => v != null)
    if (!vals.length || (!bar && !inRth(x.now))) return null
    return { now: ind.kind === 'sessionHigh' ? Math.max(...vals) : Math.min(...vals), prev: null, barT: null }
  }
  if (ind.kind === 'high' || ind.kind === 'low') {
    const pick = (bs: Bar[]) => (bs.length < n ? null : ind.kind === 'high' ? Math.max(...bs.slice(-n).map((b) => b.h)) : Math.min(...bs.slice(-n).map((b) => b.l)))
    const v = pick(done)
    if (v == null) return null
    return { now: v, prev: pick(done.slice(0, -1)), barT: done.at(-1)?.t ?? null }
  }
  if (ind.kind === 'rvol') {
    if (mode === 'close') {
      if (done.length < n + 1) return null
      const avg = sma(done.slice(-n - 1, -1).map((b) => b.v), n)
      const prevAvg = done.length >= n + 2 ? sma(done.slice(-n - 2, -2).map((b) => b.v), n) : null
      return avg ? { now: done.at(-1)!.v / avg, prev: prevAvg ? done.at(-2)!.v / prevAvg : null, barT: done.at(-1)!.t } : null
    }
    const forming = x.bars.at(-1)
    const today = etClock(x.now)
    if (!forming || forming.date !== today.date || done.length < n) return null
    const avg = sma(done.slice(-n).map((b) => b.v), n)
    // Time-adjusted: today's volume so far vs the share of an average day that has elapsed.
    const f = Math.min(1, Math.max(0.05, (today.minutes - (9 * 60 + 30)) / 390))
    return avg ? { now: forming.v / (avg * f), prev: null, barT: null } : null
  }
  // Close-based series: price / sma / ema / rsi / atr.
  const valueOn = (bs: Bar[], closes: number[]): number | null => {
    switch (ind.kind) {
      case 'price':
        return closes.at(-1) ?? null
      case 'sma':
        return sma(closes, n)
      case 'ema':
        return ema(closes, n)
      case 'rsi':
        return rsi(closes, n)
      case 'atr':
        return atr(bs, n)
    }
    return null
  }
  if (mode === 'close') {
    if (!done.length) return null
    const closes = done.map((b) => b.c)
    const v = valueOn(done, closes)
    if (v == null) return null
    return { now: v, prev: done.length > 1 ? valueOn(done.slice(0, -1), closes.slice(0, -1)) : null, barT: done.at(-1)!.t }
  }
  if (ind.kind === 'price' && x.live != null) return { now: x.live, prev: null, barT: null }
  if (!x.bars.length) return null
  const closes = x.bars.map((b) => b.c)
  const forming = x.bars.length > done.length
  if (forming && x.live != null) closes[closes.length - 1] = x.live
  const bs = forming && x.live != null ? [...x.bars.slice(0, -1), { ...x.bars.at(-1)!, c: x.live, h: Math.max(x.bars.at(-1)!.h, x.live), l: Math.min(x.bars.at(-1)!.l, x.live) }] : x.bars
  const v = valueOn(bs, closes)
  return v == null ? null : { now: v, prev: null, barT: null }
}

/* ── feed ────────────────────────────────────────────────────────────── */

interface Series {
  bars: Bar[] | null
  fetchedAt: number
  inflight: Promise<void> | null
  error: string | null
  lastUse: number
}

// IBKR historical pacing: ≤ 60 requests per 10 minutes; stay well under it.
const MAX_REQUESTS_10_MIN = 45
const IDLE_DROP_MS = 15 * 60_000

export class IndicatorFeed {
  private series = new Map<string, Series>()
  private recent: number[] = []

  constructor(
    private fetchBars: (conId: number, tf: Timeframe) => Promise<Bar[]>,
    private clock: () => number = () => Date.now(),
  ) {}

  private stale(s: Series, tf: Timeframe, now: number): boolean {
    if (!s.fetchedAt) return true
    const age = now - s.fetchedAt
    if (s.error) return age > 60_000
    if (!inRth(now) && !inRth(s.fetchedAt)) {
      // After the close, pick up the final daily/intraday bars once; then hourly.
      const c = etClock(now)
      const f = etClock(s.fetchedAt)
      if (c.date !== f.date || (c.minutes >= 16 * 60 + 5 && f.minutes < 16 * 60 + 5)) return true
      return age > 60 * 60_000
    }
    if (tf === '1d') return age > 5 * 60_000
    // Right after each bar closes (+3 s), and at least every minute.
    const ms = TIMEFRAMES[tf].ms
    const nextBoundary = Math.floor(s.fetchedAt / ms) * ms + ms
    return now >= nextBoundary + 3_000 || age > 60_000
  }

  /** Cached bars (null until the first load); refreshes in the background when stale. */
  bars(conId: number, tf: Timeframe): Bar[] | null {
    const k = `${conId}:${tf}`
    const now = this.clock()
    let s = this.series.get(k)
    if (!s) {
      s = { bars: null, fetchedAt: 0, inflight: null, error: null, lastUse: now }
      this.series.set(k, s)
    }
    s.lastUse = now
    if (!s.inflight && this.stale(s, tf, now)) this.refresh(s, conId, tf)
    this.sweep(now)
    return s.bars
  }

  /** Wait for a series' current load (drafts show today's values on the card). */
  async load(conId: number, tf: Timeframe, timeoutMs = 10_000): Promise<Bar[] | null> {
    this.bars(conId, tf)
    const s = this.series.get(`${conId}:${tf}`)!
    if (s.inflight) await Promise.race([s.inflight, new Promise((r) => setTimeout(r, timeoutMs))])
    return s.bars
  }

  error(conId: number, tf: Timeframe): string | null {
    return this.series.get(`${conId}:${tf}`)?.error ?? null
  }

  private refresh(s: Series, conId: number, tf: Timeframe): void {
    const now = this.clock()
    this.recent = this.recent.filter((t) => now - t < 600_000)
    if (this.recent.length >= MAX_REQUESTS_10_MIN) return // over budget: try again on a later pass
    this.recent.push(now)
    s.inflight = this.fetchBars(conId, tf)
      .then(
        (bars) => {
          s.bars = bars
          s.error = null
        },
        (e: unknown) => {
          s.error = e instanceof Error ? e.message : String(e)
        },
      )
      .finally(() => {
        s.fetchedAt = this.clock()
        s.inflight = null
      })
  }

  private sweep(now: number): void {
    for (const [k, s] of this.series) if (!s.inflight && now - s.lastUse > IDLE_DROP_MS) this.series.delete(k)
  }
}
