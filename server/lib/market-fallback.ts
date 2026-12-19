/**
 * Prices and candles without a market-data key: read from the person's own connected broker. Libera is
 * usable without EODHD — the portfolio, the stock page's chart and the ticket work from the broker's own
 * data; what only a market-data provider has (the indicator summary, the company profile, news, scans and
 * watchers) says that it is not connected.
 */
import type { OhlcBar, Quote, SearchResult } from '../../shared/types'
import type { Timeframe } from '../../shared/chart-spec'
import { brokerOf, connectedBrokers } from './broker'

const bare = (symbol: string) => symbol.trim().toUpperCase().replace(/\.US$/, '')
/** The first broker of theirs that is there (Robinhood first: everyone may have one). */
function theirs(userId: string) {
  const up = connectedBrokers(userId)
  const name = up.includes('robinhood') ? 'robinhood' : up[0]
  return name ? brokerOf(userId, name) : null
}
export const NO_DATA = 'Market data is not connected. Prices and charts come from your broker once one is connected; the rest needs an EODHD key (Apps → Market data).'

export async function brokerQuote(userId: string, symbol: string): Promise<Quote | null> {
  const bk = theirs(userId)
  if (!bk) return null
  const c = await bk.resolveContract({ symbol: bare(symbol), secType: 'STK' })
  const q = await bk.snapshotQuote(c, 4_000)
  const price = q.last ?? (q.bid != null && q.ask != null ? (q.bid + q.ask) / 2 : null)
  if (price == null) return null
  const prev = q.close ?? price
  return { symbol: `${bare(symbol)}.US`, price, change: price - prev, changePct: prev ? ((price - prev) / prev) * 100 : 0, open: q.open ?? price, high: q.high ?? price, low: q.low ?? price, previousClose: prev, volume: 0, timestamp: Math.floor((q.at || Date.now()) / 1000) }
}

/** What a broker's bar says its time is: IBKR writes "20260102" / "20260102 09:30:00" / epoch seconds; ours is a day or UNIX seconds. */
function barTime(raw: unknown, daily: boolean): number | string | null {
  const s = String(raw ?? '').trim()
  if (!s) return null
  let ms: number
  if (/^\d{9,11}$/.test(s)) ms = Number(s) * 1000
  else if (/^\d{12,14}$/.test(s)) ms = Number(s)
  else if (/^\d{8}$/.test(s)) ms = Date.parse(`${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}T00:00:00Z`)
  else if (/^\d{8}\s+\d{2}:\d{2}:\d{2}/.test(s)) ms = Date.parse(`${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}T${s.slice(9, 17).trim()}Z`)
  else ms = Date.parse(s)
  if (!Number.isFinite(ms)) return null
  return daily ? new Date(ms).toISOString().slice(0, 10) : Math.floor(ms / 1000)
}

const PLAN: Record<Timeframe, { size: '5m' | '15m' | '1h' | '1d'; duration: string; group?: 'week' | 'month' }> = {
  '1m': { size: '5m', duration: '2 D' }, // (a broker's smallest bar here is five minutes)
  '5m': { size: '5m', duration: '5 D' },
  '15m': { size: '15m', duration: '10 D' },
  '1h': { size: '1h', duration: '1 M' },
  '1D': { size: '1d', duration: '2 Y' },
  '1W': { size: '1d', duration: '5 Y', group: 'week' },
  '1M': { size: '1d', duration: '5 Y', group: 'month' },
}
export async function brokerOhlc(userId: string, symbol: string, timeframe: Timeframe): Promise<OhlcBar[]> {
  const bk = theirs(userId)
  if (!bk) return []
  const plan = PLAN[timeframe]
  const c = await bk.resolveContract({ symbol: bare(symbol), secType: 'STK' })
  const raw = (await bk.historicalBars(c, plan.size, plan.duration)) as unknown as { time?: unknown; t?: unknown; open?: number; high?: number; low?: number; close?: number; volume?: number }[]
  const daily = plan.size === '1d'
  const bars: OhlcBar[] = []
  for (const b of raw) {
    const time = barTime(b.time ?? b.t, daily)
    if (time == null || !Number.isFinite(b.close)) continue
    bars.push({ time, open: Number(b.open), high: Number(b.high), low: Number(b.low), close: Number(b.close), volume: Number(b.volume ?? 0) })
  }
  if (!plan.group) return bars
  // weeks and months are put together from days
  const by = new Map<string, OhlcBar[]>()
  for (const b of bars) {
    const d = new Date(`${b.time}T00:00:00Z`)
    const key = plan.group === 'month' ? String(b.time).slice(0, 7) : (() => (d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7)), d.toISOString().slice(0, 10)))()
    by.set(key, [...(by.get(key) ?? []), b])
  }
  return [...by.values()].map((g) => ({ time: g[0].time, open: g[0].open, high: Math.max(...g.map((x) => x.high)), low: Math.min(...g.map((x) => x.low)), close: g[g.length - 1].close, volume: g.reduce((a, x) => a + (x.volume ?? 0), 0) }))
}

/** Without a search index a symbol can still be opened by typing it: the broker says whether it exists. */
export async function brokerSearch(userId: string, query: string): Promise<SearchResult[]> {
  const bk = theirs(userId)
  const code = bare(query)
  if (!bk || !/^[A-Z][A-Z0-9.]{0,6}$/.test(code)) return []
  try {
    const c = (await bk.resolveContract({ symbol: code, secType: 'STK' })) as { symbol: string; longName?: string }
    return [{ code: c.symbol, exchange: 'US', symbol: `${c.symbol}.US`, name: c.longName ?? c.symbol, type: 'Common Stock', country: 'USA', currency: 'USD' } as SearchResult]
  } catch {
    return []
  }
}
