/**
 * Market data for watchers and scans — EODHD, so they run whether or not the IBKR gateway is up:
 *  - the live price: the real-time US trade stream (pre / after-hours too), else the REST snapshot;
 *  - today's open / high / low / volume and the prior close: REST snapshots (batched), knowing a
 *    snapshot from before today's open still describes the LAST session;
 *  - daily bars (1 year) for daily indicators, 5-minute / hourly bars for intraday ones, today's
 *    forming bar finished with the live price.
 * Reads are synchronous (null until loaded) and refresh in the background, like the worker engine's
 * IBKR feed; readIndicator() computes from them unchanged.
 */
import { ensureSubscribed, getLive, getLiveBars } from '../eodhd-ws'
import { eodhdGet } from '../eodhd'
import { etClock, inRth, type Bar, type Timeframe } from '../workers/indicators'
import { marketHours, zonedToEpoch } from '../../../shared/schedule'
import type { Instrument } from '../../../shared/worker'

export interface Snapshot {
  price: number
  open: number | null
  high: number | null
  low: number | null
  close: number
  prevClose: number | null
  volume: number | null
  /** The data's own time (epoch ms). */
  at: number
  fetchedAt: number
}

export interface LivePrice {
  price: number
  at: number
  source: 'eodhd-realtime' | 'eodhd-delayed'
}

const INDEX: Record<string, string> = { SPX: 'GSPC', GSPC: 'GSPC', NDX: 'NDX', DJI: 'DJI', DJX: 'DJI', RUT: 'RUT', VIX: 'VIX', IXIC: 'IXIC', COMP: 'IXIC' }
/** The EODHD code of an instrument: PAYX.US, GSPC.INDX. */
export const eodCode = (inst: Instrument) => (inst.secType === 'IND' ? `${INDEX[inst.symbol] ?? inst.symbol}.INDX` : `${inst.symbol}.US`)
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' && v.trim() && Number.isFinite(Number(v)) ? Number(v) : null)

interface Series {
  bars: Bar[] | null
  fetchedAt: number
  inflight: Promise<void> | null
  error: string | null
}

type Fetcher = {
  quotes: (codes: string[]) => Promise<Record<string, unknown>[]>
  daily: (code: string, from: string) => Promise<Record<string, unknown>[]>
  intraday: (code: string, interval: '5m' | '1h', fromSec: number) => Promise<Record<string, unknown>[]>
}

const realFetch: Fetcher = {
  quotes: async (codes) => {
    const [first, ...rest] = codes
    const r = await eodhdGet<unknown>(`/real-time/${first}`, rest.length ? { s: rest.join(',') } : {})
    return (Array.isArray(r) ? r : [r]) as Record<string, unknown>[]
  },
  daily: async (code, from) => (await eodhdGet<Record<string, unknown>[]>(`/eod/${code}`, { period: 'd', order: 'a', from })) ?? [],
  intraday: async (code, interval, fromSec) => (await eodhdGet<Record<string, unknown>[]>(`/intraday/${code}`, { interval, from: fromSec })) ?? [],
}

/** The real-time stream (lib/eodhd-ws): the last trade, today's 1-minute bars, the subscription. */
export interface LiveSource {
  tick: (code: string) => { price: number; time: number } | null
  bars: (code: string) => { time: number | string; open: number; high: number; low: number; close: number; volume?: number }[]
  subscribe: (codes: string[]) => void
}
const realLive: LiveSource = { tick: getLive, bars: getLiveBars, subscribe: ensureSubscribed }

export class WatchMarket {
  private live: LiveSource = realLive
  private snaps = new Map<string, Snapshot>()
  private wanted = new Map<string, number>() // code → last asked (ms)
  private daily = new Map<string, Series>()
  private intra = new Map<string, Series>()
  private polling = false
  private fetch: Fetcher = realFetch
  private clock: () => number = () => Date.now()

  /** Tests: fake EODHD and clock. */
  __set(o: { fetch?: Partial<Fetcher>; clock?: () => number; snapshot?: { code: string; snap: Snapshot }; live?: LiveSource }): void {
    if (o.live) this.live = o.live
    if (o.fetch) this.fetch = { ...this.fetch, ...o.fetch }
    if (o.clock) this.clock = o.clock
    if (o.snapshot) this.snaps.set(o.snapshot.code, o.snapshot.snap)
  }

  /** Keep these fresh: the real-time stream for stocks, snapshots for all. */
  want(insts: Instrument[]): void {
    const now = this.clock()
    const stocks: string[] = []
    for (const i of insts) {
      this.wanted.set(eodCode(i), now)
      if (i.secType !== 'IND') stocks.push(`${i.symbol}.US`)
    }
    if (stocks.length) this.live.subscribe(stocks)
  }

  /** The newest price: the real-time stream when it has one, else the snapshot. */
  price(inst: Instrument): LivePrice | null {
    const code = eodCode(inst)
    const snap = this.snaps.get(code)
    const tick = inst.secType !== 'IND' ? this.live.tick(code) : null
    if (tick && (!snap || tick.time >= snap.at)) return { price: tick.price, at: tick.time, source: 'eodhd-realtime' }
    return snap ? { price: snap.price, at: snap.at, source: 'eodhd-delayed' } : null
  }

  snapshot(inst: Instrument): Snapshot | null {
    return this.snaps.get(eodCode(inst)) ?? null
  }

  /**
   * Today's regular session so far (open / high / low) and the prior session's close. A snapshot
   * from before today's session describes the last one: its close is today's prior close.
   */
  session(inst: Instrument): { open: number | null; high: number | null; low: number | null; prevClose: number | null } {
    const snap = this.snapshot(inst)
    const now = this.clock()
    const today = etClock(now).date
    if (!snap) return { open: null, high: null, low: null, prevClose: null }
    const fromToday = etClock(snap.at).date === today && etClock(snap.at).minutes >= 9 * 60 + 30
    let open = fromToday ? snap.open : null
    let high = fromToday ? snap.high : null
    let low = fromToday ? snap.low : null
    // The real-time stream's 1-minute bars of today's regular session sharpen the (delayed) snapshot.
    if (inst.secType !== 'IND') {
      const h = marketHours(today)
      if (h) {
        const from = zonedToEpoch('America/New_York', today, h.open) / 1000
        const to = zonedToEpoch('America/New_York', today, h.close) / 1000
        const bars = this.live.bars(eodCode(inst)).filter((b) => Number(b.time) >= from && Number(b.time) < to)
        if (bars.length) {
          if (open == null && Number(bars[0].time) - from < 120) open = bars[0].open
          high = Math.max(high ?? -Infinity, ...bars.map((b) => b.high))
          low = Math.min(low ?? Infinity, ...bars.map((b) => b.low))
        }
      }
    }
    return { open, high, low, prevClose: fromToday || etClock(snap.at).date === today ? snap.prevClose : snap.close }
  }

  /** Daily bars (completed sessions) plus today's forming bar once today's session has started. */
  bars(inst: Instrument, tf: Timeframe): Bar[] | null {
    return tf === '1d' ? this.dailyBars(inst) : this.intradayBars(inst, tf)
  }

  private dailyBars(inst: Instrument): Bar[] | null {
    const code = eodCode(inst)
    const s = this.series(this.daily, code)
    const now = this.clock()
    const c = etClock(now)
    // Once a day after the close (the final bar), else every 6 hours.
    const stale = !s.fetchedAt || (s.error ? now - s.fetchedAt > 60_000 : now - s.fetchedAt > 6 * 3600_000 || (c.minutes >= 16 * 60 + 30 && etClock(s.fetchedAt).minutes < 16 * 60 + 30 && etClock(s.fetchedAt).date === c.date))
    if (stale && !s.inflight) {
      const from = new Date(now - 400 * 86_400_000).toISOString().slice(0, 10)
      s.inflight = this.fetch
        .daily(code, from)
        .then((rows) => {
          s.bars = rows
            .map((r) => {
              const date = String(r.date ?? '')
              const o = num(r.open)
              const h = num(r.high)
              const l = num(r.low)
              const cl = num(r.close)
              if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || o == null || h == null || l == null || cl == null) return null
              return { t: zonedToEpoch('America/New_York', date, 0), date, o, h, l, c: cl, v: num(r.volume) ?? 0, wap: null } as Bar
            })
            .filter((b): b is Bar => b != null)
          s.error = null
        })
        .catch((e: unknown) => void (s.error = e instanceof Error ? e.message : String(e)))
        .finally(() => {
          s.fetchedAt = this.clock()
          s.inflight = null
        })
    }
    if (!s.bars) return null
    const bars = s.bars.filter((b) => b.date! < c.date)
    // Today's forming bar from the session so far.
    const sess = this.session(inst)
    const live = this.price(inst)
    const snap = this.snapshot(inst)
    if (sess.open != null && live) {
      const hi = Math.max(sess.high ?? live.price, live.price)
      const lo = Math.min(sess.low ?? live.price, live.price)
      const vol = snap && etClock(snap.at).date === c.date ? (snap.volume ?? 0) : 0
      bars.push({ t: zonedToEpoch('America/New_York', c.date, 0), date: c.date, o: sess.open, h: hi, l: lo, c: live.price, v: vol, wap: null })
    } else {
      const todays = s.bars.find((b) => b.date === c.date)
      if (todays) bars.push(todays)
    }
    return bars
  }

  /** 5-minute (and 15-minute, built from them) or hourly bars; the newest minutes from the real-time stream. */
  private intradayBars(inst: Instrument, tf: Timeframe): Bar[] | null {
    const code = eodCode(inst)
    const interval = tf === '1h' ? '1h' : '5m'
    const s = this.series(this.intra, `${code}|${interval}`)
    const now = this.clock()
    const stale = !s.fetchedAt || now - s.fetchedAt > (s.error ? 60_000 : inRth(now) ? 5 * 60_000 : 30 * 60_000)
    if (stale && !s.inflight) {
      const fromSec = Math.floor((now - (interval === '1h' ? 60 : 10) * 86_400_000) / 1000)
      s.inflight = this.fetch
        .intraday(code, interval, fromSec)
        .then((rows) => {
          s.bars = rows
            .map((r) => {
              const t = num(r.timestamp)
              const o = num(r.open)
              const h = num(r.high)
              const l = num(r.low)
              const cl = num(r.close)
              if (t == null || o == null || h == null || l == null || cl == null) return null
              return { t: t * 1000, date: null, o, h, l, c: cl, v: num(r.volume) ?? 0, wap: null } as Bar
            })
            .filter((b): b is Bar => b != null)
            .sort((a, b) => a.t - b.t)
          s.error = null
        })
        .catch((e: unknown) => void (s.error = e instanceof Error ? e.message : String(e)))
        .finally(() => {
          s.fetchedAt = this.clock()
          s.inflight = null
        })
    }
    if (!s.bars) return null
    const step = interval === '1h' ? 3_600_000 : 300_000
    let bars = s.bars.slice()
    // Minutes the REST bars don't have yet, from the real-time stream (regular hours only).
    if (inst.secType !== 'IND') {
      const lastT = bars.at(-1)?.t ?? 0
      const buckets = new Map<number, Bar>()
      for (const m of this.live.bars(code)) {
        const t = Number(m.time) * 1000
        if (!inRth(t)) continue
        const k = Math.floor(t / step) * step
        if (k <= lastT) continue
        const b = buckets.get(k)
        if (!b) buckets.set(k, { t: k, date: null, o: m.open, h: m.high, l: m.low, c: m.close, v: m.volume ?? 0, wap: null })
        else {
          b.h = Math.max(b.h, m.high)
          b.l = Math.min(b.l, m.low)
          b.c = m.close
          b.v += m.volume ?? 0
        }
      }
      bars = [...bars, ...[...buckets.values()].sort((a, b) => a.t - b.t)]
    }
    return tf === '15m' ? group(bars, 900_000) : bars
  }

  error(inst: Instrument, tf: Timeframe): string | null {
    const code = eodCode(inst)
    return (tf === '1d' ? this.daily.get(code) : this.intra.get(`${code}|${tf === '1h' ? '1h' : '5m'}`))?.error ?? null
  }

  private series(map: Map<string, Series>, key: string): Series {
    let s = map.get(key)
    if (!s) {
      s = { bars: null, fetchedAt: 0, inflight: null, error: null }
      map.set(key, s)
    }
    return s
  }

  /**
   * Refresh the snapshots that are due (one batched request per 15 codes): every 30 s while US
   * markets trade (04:00–20:00 ET), every 10 min otherwise. Codes no one asked for in 5 min drop.
   */
  async poll(): Promise<void> {
    if (this.polling) return
    this.polling = true
    try {
      const now = this.clock()
      const c = etClock(now)
      const busy = c.weekday !== 'Sat' && c.weekday !== 'Sun' && c.minutes >= 4 * 60 && c.minutes < 20 * 60
      const ttl = busy ? 30_000 : 600_000
      const due: string[] = []
      for (const [code, asked] of this.wanted) {
        if (now - asked > 5 * 60_000) {
          this.wanted.delete(code)
          continue
        }
        const s = this.snaps.get(code)
        if (!s || now - s.fetchedAt > ttl) due.push(code)
      }
      for (let i = 0; i < due.length; i += 15) {
        const chunk = due.slice(i, i + 15)
        try {
          const rows = await this.fetch.quotes(chunk)
          for (const r of rows) {
            const code = String(r.code ?? '').toUpperCase()
            const key = chunk.find((x) => x.toUpperCase() === code || x.toUpperCase().startsWith(`${code}.`)) ?? code
            const close = num(r.close)
            const ts = num(r.timestamp)
            if (close == null || ts == null) continue
            this.snaps.set(key, {
              price: close,
              open: num(r.open),
              high: num(r.high),
              low: num(r.low),
              close,
              prevClose: num(r.previousClose),
              volume: num(r.volume),
              at: ts * 1000,
              fetchedAt: this.clock(),
            })
          }
        } catch (e) {
          console.warn('[watch] snapshots:', e instanceof Error ? e.message : e)
        }
      }
    } finally {
      this.polling = false
    }
  }
}

function group(bars: Bar[], ms: number): Bar[] {
  const out: Bar[] = []
  for (const b of bars) {
    const k = Math.floor(b.t / ms) * ms
    const last = out.at(-1)
    if (last && last.t === k) {
      last.h = Math.max(last.h, b.h)
      last.l = Math.min(last.l, b.l)
      last.c = b.c
      last.v += b.v
    } else out.push({ ...b, t: k })
  }
  return out
}

export const watchMarket = new WatchMarket()
