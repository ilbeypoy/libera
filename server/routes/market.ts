import { Hono } from 'hono'
import {
  searchSymbols,
  getOhlc,
  getNews,
  getFundamentals,
  normalizeSymbol,
} from '../lib/eodhd'
import { ensureSubscribed, getLive, getLiveBars } from '../lib/eodhd-ws'
import { withTape } from '../lib/day-tape'
import { computeTechnicals } from '../lib/technicals'
import { logoFile } from '../lib/logos'
import { cached } from '../lib/cache'
import { cachedExtendedQuotes, cachedQuotes } from '../lib/quote-cache'
import { withEodhdSource } from '../lib/eodhd-meter'
import { readFileSync } from 'node:fs'
import { TimeframeSchema } from '../../shared/chart-spec'
import { hasEodhd } from '../env'
import { NO_DATA, brokerOhlc, brokerQuote, brokerSearch } from '../lib/market-fallback'
import type { SessionUser } from '../../shared/types'

export const market = new Hono<{ Variables: { user: SessionUser | null } }>()
// Without a market-data key, prices and candles are read from the person's own broker (lib/market-fallback).
const me = (c: { get: (k: 'user') => SessionUser | null }) => c.get('user')?.id ?? ''

const fail = (e: unknown) => {
  console.error('[market]', e instanceof Error ? e.message : e)
  return { error: 'Market data temporarily unavailable' }
}

// Every EODHD call made while serving these routes is counted under its source (lib/eodhd-meter).
market.use('*', async (c, next) => {
  const kind = c.req.path.split('/').filter(Boolean)[2] ?? 'other'
  await withEodhdSource(`app:${kind}`, () => next())
})

market.get('/search', async (c) => {
  const q = c.req.query('q') ?? ''
  if (!q.trim()) return c.json([])
  if (!hasEodhd) return c.json(await brokerSearch(me(c), q).catch(() => []))
  try {
    return c.json(await cached(`search:${q.trim().toLowerCase()}`, 60 * 60_000, () => searchSymbols(q)))
  } catch (e) {
    return c.json(fail(e), 502)
  }
})

market.get('/quote/:symbol', async (c) => {
  if (!hasEodhd) {
    const q = await brokerQuote(me(c), c.req.param('symbol')).catch(() => null)
    return q ? c.json(q) : c.json({ error: NO_DATA }, 503)
  }
  try {
    const [q] = await cachedQuotes([c.req.param('symbol')])
    return q ? c.json(q) : c.json({ error: 'No quote for that symbol' }, 404)
  } catch (e) {
    return c.json(fail(e), 502)
  }
})

// Shared, session-aware cache: any number of tabs costs one EODHD request per symbol per window.
market.get('/quotes', async (c) => {
  const syms = (c.req.query('symbols') ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  if (!hasEodhd) return c.json((await Promise.all(syms.slice(0, 40).map((x) => brokerQuote(me(c), x).catch(() => null)))).filter(Boolean))
  try {
    return c.json(await cachedQuotes(syms))
  } catch (e) {
    return c.json(fail(e), 502)
  }
})

market.get('/live', (c) => {
  const us = (c.req.query('symbols') ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map(normalizeSymbol)
    .filter((s) => s.endsWith('.US'))
  ensureSubscribed(us)
  const out = []
  for (const s of us) {
    const live = getLive(s)
    if (live) out.push({ symbol: s, price: live.price, time: live.time, status: live.status })
  }
  return c.json(out)
})

// Real-time 1m bars from the WS (regular + extended hours) — the chart's pre/after-market
// extension that EODHD's REST /intraday lacks. Subscribing here starts the recording.
market.get('/live-bars', (c) => {
  const sym = normalizeSymbol(c.req.query('symbol') ?? '')
  if (!sym.endsWith('.US')) return c.json([])
  ensureSubscribed([sym])
  return c.json(getLiveBars(sym))
})

market.get('/extended', async (c) => {
  const syms = (c.req.query('symbols') ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  if (!hasEodhd) return c.json([])
  try {
    return c.json(await cachedExtendedQuotes(syms))
  } catch (e) {
    return c.json(fail(e), 502)
  }
})

market.get('/ohlc', async (c) => {
  const symbol = c.req.query('symbol') ?? ''
  if (!symbol) return c.json({ error: 'symbol required' }, 400)
  const timeframe = TimeframeSchema.catch('1D').parse(c.req.query('timeframe'))
  try {
    // Intraday bars cost 5 calls a request: a minute's cache (the chart grows live from the WebSocket); daily bars 10 minutes.
    const from = c.req.query('from')
    const to = c.req.query('to')
    const intraday = timeframe === '1m' || timeframe === '5m' || timeframe === '15m' || timeframe === '1h'
    if (!hasEodhd) return c.json(await cached(`bk-ohlc:${me(c)}:${normalizeSymbol(symbol)}:${timeframe}`, intraday ? 60_000 : 10 * 60_000, () => brokerOhlc(me(c), symbol, timeframe)))
    const bars = await cached(`ohlc:${normalizeSymbol(symbol)}:${timeframe}:${from ?? ''}:${to ?? ''}`, intraday ? 60_000 : 10 * 60_000, () =>
      getOhlc({ symbol, timeframe, from, to }),
    )
    // The provider's intraday candles end with yesterday: today's come from the tape the live feed keeps (see lib/day-tape).
    const sym = normalizeSymbol(symbol)
    if (intraday && !to && sym.endsWith('.US')) {
      ensureSubscribed([sym])
      return c.json(withTape(bars, getLiveBars(sym), timeframe))
    }
    return c.json(bars)
  } catch (e) {
    return c.json(fail(e), 502)
  }
})

market.get('/news/:symbol', async (c) => {
  if (!hasEodhd) return c.json([])
  try {
    return c.json(await cached(`news:${normalizeSymbol(c.req.param('symbol'))}`, 10 * 60_000, () => getNews(c.req.param('symbol'))))
  } catch (e) {
    return c.json(fail(e), 502)
  }
})

market.get('/technicals/:symbol', async (c) => {
  const symbol = c.req.param('symbol')
  try {
    const data = await cached(`ta:${hasEodhd ? '' : `${me(c)}:`}${normalizeSymbol(symbol)}`, 5 * 60_000, async () => {
      const bars = hasEodhd ? await getOhlc({ symbol, timeframe: '1D' }) : await brokerOhlc(me(c), symbol, '1D')
      if (bars.length < 30) return null
      return computeTechnicals(normalizeSymbol(symbol), bars)
    })
    if (!data) return c.json({ error: 'Not enough price history for technical analysis' }, 404)
    return c.json(data)
  } catch (e) {
    return c.json(fail(e), 502)
  }
})

// Serve a local stock logo: data/logos/<EXCHANGE>/<CODE>.png
market.get('/logo/:exchange/:code', (c) => {
  const path = logoFile(c.req.param('exchange'), c.req.param('code'))
  if (!path) return c.body(null, 404)
  c.header('content-type', 'image/png')
  c.header('cache-control', 'public, max-age=2592000')
  return c.body(readFileSync(path))
})

market.get('/profile/:symbol', async (c) => {
  const symbol = c.req.param('symbol')
  if (!hasEodhd) return c.json({ error: NO_DATA }, 503)
  try {
    return c.json(await cached(`prof:${normalizeSymbol(symbol)}`, 30 * 60_000, () => getFundamentals(symbol)))
  } catch (e) {
    return c.json(fail(e), 502)
  }
})
