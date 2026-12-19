/**
 * The journal's data side: the user's worker trades and bracket chat orders from the database,
 * their 5-minute bars (EODHD — works whether or not IBKR is connected; past bars are cached),
 * how far each trade ran for and against the position, and the "what if" replays.
 */
import * as db from '../../db'
import { getOhlc } from '../eodhd'
import { desk } from '../orders/desk'
import type { JournalStats, JournalTrade, TradeExcursion, WhatIfSummary, WhatIfTrade, WhatIfVariant } from '../../../shared/journal'
import { workers } from './engine'
import { etClock, type Bar } from './indicators'
import { journalStats, tradeFromTicket, tradeFromWorker } from './journal'
import { fiveMinSigma } from './profile'
import { DEFAULT_VARIANTS, replayInputOf, summarizeWhatIf, whatIfTrade } from './whatif'

const DAY = 86_400_000
const cache = new Map<string, { at: number; bars: Bar[] }>()
const ymd = (ms: number) => new Date(ms).toISOString().slice(0, 10)

/** 5-minute bars (all hours EODHD returns) between two dates; windows that ended are cached for the process. */
async function fiveMinBars(symbol: string, from: number, to: number): Promise<Bar[]> {
  const key = `${symbol}|${ymd(from)}|${ymd(to)}`
  const hit = cache.get(key)
  const done = to < Date.now() - DAY
  if (hit && (done || Date.now() - hit.at < 10 * 60_000)) return hit.bars
  const rows = await getOhlc({ symbol, timeframe: '5m', from: ymd(from), to: ymd(to + DAY) })
  const bars: Bar[] = []
  for (const r of rows)
    if (typeof r.time === 'number' && r.close > 0) bars.push({ t: r.time * 1000, date: null, o: r.open, h: r.high, l: r.low, c: r.close, v: r.volume ?? 0, wap: null })
  bars.sort((a, b) => a.t - b.t)
  cache.set(key, { at: Date.now(), bars })
  if (cache.size > 200) cache.delete(cache.keys().next().value!)
  return bars
}

const rthOnly = (bars: Bar[]) =>
  bars.filter((b) => {
    const c = etClock(b.t)
    return c.weekday !== 'Sat' && c.weekday !== 'Sun' && c.minutes >= 9 * 60 + 30 && c.minutes < 16 * 60
  })

/** Every trade of the user, newest first, and the numbers over the closed ones. */
export async function journal(userId: string): Promise<{ trades: JournalTrade[]; stats: JournalStats }> {
  const trades: JournalTrade[] = []
  for (const w of await workers.list(userId)) {
    if (w.revises || w.runtime?.entryFilledAt == null) continue
    const d = await workers.detail(userId, w.id)
    const t = d ? tradeFromWorker(d) : null
    if (t) trades.push(t)
  }
  for (const tk of await desk.list(userId)) {
    const t = tradeFromTicket(tk)
    if (t) trades.push(t)
  }
  trades.sort((a, b) => b.openedAt - a.openedAt)
  return { trades, stats: journalStats(trades) }
}

/** How far a trade ran for and against the position while held, and the best price in the 5 / 10 sessions after it ended. */
export async function excursion(userId: string, id: string): Promise<TradeExcursion | { error: string }> {
  const { trades } = await journal(userId)
  const t = trades.find((x) => x.id === id)
  if (!t) return { error: 'Trade not found' }
  const end = t.closedAt ?? Date.now()
  const bars = rthOnly(await fiveMinBars(t.symbol, t.openedAt - DAY, Math.min(Date.now(), end + 20 * DAY)).catch(() => []))
  if (!bars.length) return { error: `No 5-minute bars for ${t.symbol} from EODHD` }
  const long = t.side === 'long'
  const held = bars.filter((b) => b.t + 5 * 60_000 > t.openedAt && b.t <= end)
  const perR = t.risk && t.shares ? t.risk / t.shares : null
  const ext = (best: boolean) => {
    if (!held.length) return null
    const px = long === best ? Math.max(...held.map((b) => b.h)) : Math.min(...held.map((b) => b.l))
    const perShare = Math.round((long ? px - t.avgEntry : t.avgEntry - px) * 100) / 100
    return { price: px, perShare, r: perR ? Math.round((perShare / perR) * 100) / 100 : null }
  }
  // After the exit: sessions counted by their ET dates.
  let after5: number | null = null
  let after10: number | null = null
  if (t.closedAt != null) {
    const later = bars.filter((b) => b.t > t.closedAt!)
    const dates = [...new Set(later.map((b) => etClock(b.t).date))]
    const upTo = (n: number) => {
      const keep = new Set(dates.slice(0, n))
      const xs = later.filter((b) => keep.has(etClock(b.t).date))
      return xs.length ? (long ? Math.max(...xs.map((b) => b.h)) : Math.min(...xs.map((b) => b.l))) : null
    }
    after5 = upTo(5)
    after10 = upTo(10)
  }
  return { mfe: ext(true), mae: ext(false), after5, after10, source: 'EODHD 5-minute bars, regular hours' }
}

/** Replay the user's worker trades (all, or these ids) with each variant. */
export async function whatIf(userId: string, ids?: string[], variants: WhatIfVariant[] = DEFAULT_VARIANTS): Promise<{ trades: WhatIfTrade[]; summary: WhatIfSummary[] }> {
  const settings = await db.getSettings(userId)
  const { trades } = await journal(userId)
  const out: WhatIfTrade[] = []
  for (const t of trades) {
    if (t.source !== 'worker' || (ids?.length && !ids.includes(t.id))) continue
    const d = await workers.detail(userId, t.id)
    if (!d) continue
    const head = { id: t.id, symbol: t.symbol, name: t.name, actual: t.net }
    try {
      const from = t.openedAt - 10 * DAY // a week before the entry for the stock's 5-minute noise
      const bars = await fiveMinBars(t.symbol, from, Math.min(Date.now(), t.openedAt + 45 * DAY))
      const before = rthOnly(bars.filter((b) => b.t < t.openedAt))
      const input = replayInputOf(d, d.spec.broker === 'robinhood' ? 'robinhood' : settings.commissionPlan, fiveMinSigma(before))
      if (!input) continue
      const after = bars.filter((b) => b.t + 5 * 60_000 > t.openedAt)
      if (!rthOnly(after).length) {
        out.push({ ...head, results: [], error: `No 5-minute bars for ${t.symbol} after the entry yet` })
        continue
      }
      out.push(whatIfTrade(head, input, after, variants))
    } catch (e) {
      out.push({ ...head, results: [], error: e instanceof Error ? e.message : String(e) })
    }
  }
  return { trades: out, summary: summarizeWhatIf(out, variants) }
}
