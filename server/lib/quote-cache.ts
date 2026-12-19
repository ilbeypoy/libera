/**
 * Delayed REST quotes, shared by every open tab and device.
 *
 * The leak it closes (measured 2026-09-28): the ticker tape asked EODHD for 16 symbols every 30 s —
 * quotes AND extended-hours quotes, day and night — from every open tab; EODHD bills a live quote per
 * SYMBOL, so two tabs burned ~7,600 of the 100,000 daily calls an hour. Now each symbol is fetched at
 * most once per window for everyone, the window follows the US session (the real-time price comes
 * from the WebSocket anyway — these give the prior close / the extended-hours reference), concurrent
 * askers share one request, and near the daily limit the windows stretch tenfold.
 */
import type { ExtendedQuote, Quote } from '../../shared/types'
import { marketHours, zonedParts } from '../../shared/schedule'
import { getExtendedQuotes, getQuotes, normalizeSymbol } from './eodhd'
import { eodhdPressure } from './eodhd-meter'

type Session = 'pre' | 'regular' | 'after' | 'closed'
function usSession(now = Date.now()): Session {
  const p = zonedParts(now, 'America/New_York')
  const h = marketHours(p.date)
  if (!h) return 'closed'
  if (p.sec < h.premarket) return 'closed'
  if (p.sec < h.open) return 'pre'
  if (p.sec < h.close) return 'regular'
  if (p.sec < h.afterhours) return 'after'
  return 'closed'
}

/** How long a quote stays fresh (ms). */
const QUOTE_TTL: Record<Session, number> = { regular: 3 * 60_000, pre: 10 * 60_000, after: 10 * 60_000, closed: 60 * 60_000 }
const EXT_TTL: Record<Session, number> = { regular: 5 * 60_000, pre: 5 * 60_000, after: 5 * 60_000, closed: 60 * 60_000 }
const stretch = () => (eodhdPressure() >= 0.9 ? 10 : 1)

interface Entry<T> {
  at: number
  value: T | null
}

class SharedCache<T extends { symbol: string }> {
  private map = new Map<string, Entry<T>>()
  private inflight = new Map<string, Promise<void>>()
  constructor(
    private fetchMany: (codes: string[]) => Promise<T[]>,
    private ttl: Record<Session, number>,
    private chunk: number,
    private filter: (code: string) => boolean = () => true,
  ) {}

  async get(symbols: string[]): Promise<T[]> {
    const codes = [...new Set(symbols.map(normalizeSymbol).filter(Boolean))].filter(this.filter)
    const now = Date.now()
    const ttl = this.ttl[usSession(now)] * stretch()
    const stale = codes.filter((c) => {
      const e = this.map.get(c)
      return (!e || now - e.at > ttl) && !this.inflight.has(c)
    })
    for (let i = 0; i < stale.length; i += this.chunk) {
      const part = stale.slice(i, i + this.chunk)
      const job = this.fetchMany(part)
        .then((rows) => {
          const at = Date.now()
          const got = new Map(rows.map((r) => [normalizeSymbol(r.symbol), r]))
          // A symbol EODHD had nothing for is remembered too — no refetch storm.
          for (const c of part) this.map.set(c, { at, value: got.get(c) ?? null })
        })
        .catch((e) => {
          // Keep serving what we had; try again on the next window.
          const at = Date.now()
          for (const c of part) {
            const old = this.map.get(c)
            this.map.set(c, { at: old ? at - ttl / 2 : at, value: old?.value ?? null })
          }
          console.warn('[quotes]', e instanceof Error ? e.message : e)
        })
        .finally(() => {
          for (const c of part) this.inflight.delete(c)
        })
      for (const c of part) this.inflight.set(c, job)
    }
    await Promise.all(codes.map((c) => this.inflight.get(c)).filter(Boolean))
    if (this.map.size > 2000) {
      const cut = Date.now() - 6 * 3600_000
      for (const [k, e] of this.map) if (e.at < cut) this.map.delete(k)
    }
    return codes.map((c) => this.map.get(c)?.value).filter((v): v is T => v != null)
  }
}

const quoteCache = new SharedCache<Quote>(getQuotes, QUOTE_TTL, 20)
const extCache = new SharedCache<ExtendedQuote>(getExtendedQuotes, EXT_TTL, 50, (c) => c.endsWith('.US'))

/** Delayed quotes for these symbols (shared, session-aware cache). */
export function cachedQuotes(symbols: string[]): Promise<Quote[]> {
  return quoteCache.get(symbols)
}

/** Extended-hours quotes for these US symbols (shared, session-aware cache). */
export function cachedExtendedQuotes(symbols: string[]): Promise<ExtendedQuote[]> {
  return extCache.get(symbols)
}

export { usSession }
