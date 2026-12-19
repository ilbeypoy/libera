import {
  getQuotes,
  getExtendedQuotes,
  getOhlc,
  getFundamentals,
  searchSymbols,
  normalizeSymbol,
} from '../lib/eodhd'
import { computeTechnicals } from '../lib/technicals'
import { cached } from '../lib/cache'
import { cachedResearch } from '../lib/research-cache'
import type { OhlcBar } from '../../shared/types'
import type { Timeframe } from '../../shared/chart-spec'

/**
 * COMPACT local market-data tools. These wrap our EODHD distillers and return small,
 * normalized JSON so the model never pulls the 30k–100k-token native-MCP firehose for
 * everyday asks. Results are TTL-cached (one EODHD call for repeated symbols) and the
 * caller (run.ts) also memoizes identical calls within a turn. Full fidelity stays one
 * explicit call away (md_history mode:"bars") or via the gated native MCP.
 */

const r2 = (n: number) => Math.round(n * 100) / 100
const TF: Timeframe[] = ['1m', '5m', '15m', '1h', '1D', '1W', '1M']

export const marketTools = [
  {
    type: 'function' as const,
    name: 'md_quote',
    description:
      'Current/last price + day change for one or more symbols (compact, includes pre/after-market when available). ' +
      'Prefer this over the raw EODHD MCP price tools. Covers stocks/ETFs/indices (^GSPC, ^IXIC, ^VIX…); ' +
      'COMMODITY FUTURES (CL, GC, oil, gold…) are NOT on EODHD — do not guess symbols like CL.COMM (it 404s); ' +
      'get commodity prices from web search instead.',
    parameters: {
      type: 'object',
      properties: {
        symbols: { type: 'array', items: { type: 'string' }, description: 'Up to 20 tickers, e.g. ["NVDA","ASML.US"].' },
        extended: { type: 'boolean', description: 'Include pre/after-market price for US symbols (default true).' },
      },
      required: ['symbols'],
      additionalProperties: false,
    },
  },
  {
    type: 'function' as const,
    name: 'md_technicals',
    description:
      'Compact technical-analysis summary for a symbol (oscillators, moving averages, pivots, overall Buy/Sell). ' +
      'Use instead of get_technical_indicators / get_support_resistance_levels.',
    parameters: {
      type: 'object',
      properties: { symbol: { type: 'string' } },
      required: ['symbol'],
      additionalProperties: false,
    },
  },
  {
    type: 'function' as const,
    name: 'md_history',
    description:
      'Price history for a symbol. mode:"summary" (default) returns compact stats (return %, high/low, SMAs, avg volume); ' +
      'mode:"bars" returns the last maxBars raw OHLC bars (tuple-encoded). For a LONG/full or intraday raw history, pull it to a file with data_fetch instead.',
    parameters: {
      type: 'object',
      properties: {
        symbol: { type: 'string' },
        timeframe: { type: 'string', enum: TF, description: 'Candle interval (default 1D).' },
        from: { type: 'string', description: 'YYYY-MM-DD start (optional).' },
        to: { type: 'string', description: 'YYYY-MM-DD end (optional).' },
        mode: { type: 'string', enum: ['summary', 'bars'] },
        maxBars: { type: 'number', description: 'For mode:"bars", how many recent bars (default 60, max 250).' },
      },
      required: ['symbol'],
      additionalProperties: false,
    },
  },
  {
    type: 'function' as const,
    name: 'md_fundamentals',
    description:
      'Compact company profile + key fundamentals (sector, market cap, P/E, EPS, beta, 52-wk range, div yield). ' +
      'For FULL financial statements (income statement / balance sheet / cash flow), use data_fetch (kind:"fundamentals"), which writes them to a file.',
    parameters: {
      type: 'object',
      properties: { symbol: { type: 'string' } },
      required: ['symbol'],
      additionalProperties: false,
    },
  },
  // md_news REMOVED (2026-06-28): EODHD headlines are shallow (titles only, no article bodies) and
  // led the model to repetitive, low-value news fetching. News/catalysts now come from web_search
  // (discover stories) + web_fetch (read the actual article bodies) + x_search (live sentiment).
  {
    type: 'function' as const,
    name: 'md_search',
    description: 'Resolve a name/ticker to symbols (CODE.EXCHANGE) across exchanges. Use instead of resolve_ticker / get_stocks_from_search.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        limit: { type: 'number', description: 'Max results (default 8, max 12).' },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
]

export const MARKET_TOOL_NAMES = new Set(marketTools.map((t) => t.name))

function summarizeBars(bars: OhlcBar[]) {
  const n = bars.length
  if (!n) return { n: 0 }
  const closes = bars.map((b) => b.close)
  const first = closes[0]
  const last = closes[n - 1]
  const sma = (k: number): number | null => (n < k ? null : r2(closes.slice(-k).reduce((a, x) => a + x, 0) / k))
  const vols = bars.map((b) => b.volume ?? 0)
  const avg = (a: number[]) => (a.length ? Math.round(a.reduce((s, x) => s + x, 0) / a.length) : 0)
  return {
    n,
    asOf: String(bars[n - 1].time),
    first: r2(first),
    last: r2(last),
    retPct: first ? r2(((last - first) / first) * 100) : 0,
    high: r2(Math.max(...bars.map((b) => b.high))),
    low: r2(Math.min(...bars.map((b) => b.low))),
    avgVol: avg(vols),
    vol30dAvg: avg(vols.slice(-30)),
    sma20: sma(20),
    sma50: sma(50),
    sma200: sma(200),
  }
}

/** Execute a compact market tool, returning a SMALL JSON object. TTL-cached per args. */
export async function executeMarketTool(name: string, args: Record<string, unknown>): Promise<unknown> {
  if (name === 'md_quote') {
    const symbols = (Array.isArray(args.symbols) ? args.symbols : [])
      .map((s) => normalizeSymbol(String(s)))
      .filter(Boolean)
      .slice(0, 20)
    if (!symbols.length) return { error: 'symbols required' }
    const extended = args.extended !== false
    const quotes = await cached(`mdq:${symbols.join(',')}`, 15_000, () => getQuotes(symbols))
    const usSyms = symbols.filter((s) => s.endsWith('.US'))
    const extArr = extended && usSyms.length ? await cached(`mde:${usSyms.join(',')}`, 15_000, () => getExtendedQuotes(usSyms)) : []
    const extBy = new Map(extArr.map((e) => [e.symbol, e]))
    const out = quotes.map((q) => {
      const e = extBy.get(q.symbol)
      const base = {
        sym: q.symbol,
        price: r2(q.price), // regular-session last / official close
        chg: r2(q.change),
        pct: r2(q.changePct), // regular-session day change %
        prevClose: r2(q.previousClose),
        open: r2(q.open),
        high: r2(q.high),
        low: r2(q.low),
        vol: q.volume,
      }
      // Pre/after-market move, expressed vs the regular close so the model can SEE
      // e.g. "closed -8%, but +13% after-hours = the panic is already reversing".
      if (e && e.price != null && q.price && Math.abs(e.price - q.price) >= 0.01) {
        return { ...base, extPrice: r2(e.price), extPct: r2(((e.price - q.price) / q.price) * 100) }
      }
      return base
    })
    const got = new Set(quotes.map((q) => q.symbol))
    const missing = symbols.filter((s) => !got.has(s))
    return { quotes: out, ...(missing.length ? { missing } : {}) }
  }

  if (name === 'md_technicals') {
    const symbol = normalizeSymbol(String(args.symbol ?? ''))
    if (!symbol) return { error: 'symbol required' }
    return cached(`mdt:${symbol}`, 5 * 60_000, async () => {
      const bars = await getOhlc({ symbol, timeframe: '1D' })
      if (bars.length < 30) return { error: 'not enough price history for technical analysis' }
      return computeTechnicals(symbol, bars)
    })
  }

  if (name === 'md_history') {
    const symbol = normalizeSymbol(String(args.symbol ?? ''))
    if (!symbol) return { error: 'symbol required' }
    const timeframe = (TF as string[]).includes(String(args.timeframe)) ? (args.timeframe as Timeframe) : '1D'
    const from = typeof args.from === 'string' ? args.from : undefined
    const to = typeof args.to === 'string' ? args.to : undefined
    const mode = args.mode === 'bars' ? 'bars' : 'summary'
    const maxBars = Math.min(250, Math.max(1, Math.floor(Number(args.maxBars) || 60)))
    const bars = await cached(`mdh:${symbol}:${timeframe}:${from ?? ''}:${to ?? ''}`, 5 * 60_000, () =>
      getOhlc({ symbol, timeframe, from, to }),
    )
    if (mode === 'summary') return { symbol, timeframe, ...summarizeBars(bars) }
    const tail = bars.slice(-maxBars)
    return {
      symbol,
      timeframe,
      cols: ['t', 'o', 'h', 'l', 'c', 'v'],
      bars: tail.map((b) => [b.time, r2(b.open), r2(b.high), r2(b.low), r2(b.close), b.volume ?? 0]),
      ...(bars.length > tail.length ? { truncated: true, total: bars.length, note: 'showing the most recent bars — call again with from/to or a larger maxBars to drill in' } : {}),
    }
  }

  if (name === 'md_fundamentals') {
    const symbol = normalizeSymbol(String(args.symbol ?? ''))
    if (!symbol) return { error: 'symbol required' }
    // Disk-backed (cross-chat, restart-proof): a company profile is stable for a day —
    // the 'fundamentals' TTL lives in research-cache.ts, not here.
    return (await cachedResearch('fundamentals', `mdf:${symbol}`, async () => {
      const p = await getFundamentals(symbol)
      return {
        symbol: p.symbol,
        name: p.name,
        exchange: p.exchange,
        currency: p.currency,
        type: p.type,
        sector: p.sector,
        industry: p.industry,
        country: p.country,
        marketCap: p.marketCap,
        peRatio: p.peRatio,
        eps: p.eps,
        beta: p.beta,
        dividendYield: p.dividendYield,
        week52High: p.week52High,
        week52Low: p.week52Low,
        employees: p.employees,
        ipoDate: p.ipoDate,
        description: p.description ? p.description.slice(0, 600) : null,
      }
    })).data
  }

  if (name === 'md_search') {
    const query = String(args.query ?? '').trim()
    if (!query) return { error: 'query required' }
    const limit = Math.min(12, Math.max(1, Math.floor(Number(args.limit) || 8)))
    const results = await cached(`mds:${query}:${limit}`, 30 * 60_000, () => searchSymbols(query, limit))
    return {
      results: results.map((s) => ({ symbol: s.symbol, name: s.name, type: s.type, country: s.country, currency: s.currency })),
    }
  }

  return { error: `unknown market tool: ${name}` }
}
