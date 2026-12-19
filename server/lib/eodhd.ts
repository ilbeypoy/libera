import { correctEstimates } from './estimates'
import { env } from '../env'
import { eodhdSlot, recordEodhd } from './eodhd-meter'
import type { CompanyProfile, ExtendedQuote, OhlcBar, Quote, SearchResult } from '../../shared/types'
import { localLogoUrl } from './logos'
import type { Timeframe } from '../../shared/chart-spec'

const BASE = 'https://eodhd.com/api'

/**
 * Symbol handling is exchange-agnostic. If the input already carries an
 * exchange (has a dot, e.g. VOD.LSE, RACE.MI, BRK-B.US) it is used as-is.
 * A bare symbol falls back to .US only as a default — the symbol-search
 * autocomplete is the canonical resolver and returns the exact CODE.EXCHANGE
 * for ANY exchange the user picks.
 */
// Yahoo-style index tickers → EODHD's ".INDX" exchange. Appending ".US" (the stock
// default) yields e.g. "^GSPC.US", which EODHD 404s — indices live on ".INDX".
const INDEX_MAP: Record<string, string> = {
  GSPC: 'GSPC.INDX', // S&P 500
  IXIC: 'IXIC.INDX', // Nasdaq Composite
  NDX: 'NDX.INDX', // Nasdaq 100
  DJI: 'DJI.INDX', // Dow Jones
  RUT: 'RUT.INDX', // Russell 2000
  VIX: 'VIX.INDX', // Volatility index
}

export function normalizeSymbol(input: string): string {
  const s = input.trim().toUpperCase()
  if (!s) return s
  // A Yahoo caret always denotes an index → map to ".INDX" (known ones explicitly, else best-effort).
  if (s.startsWith('^')) {
    const t = s.slice(1).replace(/\.US$/, '')
    return INDEX_MAP[t] ?? `${t}.INDX`
  }
  if (s in INDEX_MAP) return INDEX_MAP[s] // bare, unambiguous index ticker
  if (s.includes('.')) return s
  return `${s}.US`
}

async function eodhd<T>(path: string, params: Record<string, string | number>): Promise<T> {
  if (!env.EODHD_API_KEY) throw new Error('Market data is not connected: whoever runs this server adds an EODHD key in Apps → Market data')
  await eodhdSlot() // under the per-minute cap (the key is shared)
  recordEodhd(path, params) // counted in EODHD's units, by source (lib/eodhd-meter)
  const url = new URL(`${BASE}${path}`)
  url.searchParams.set('api_token', env.EODHD_API_KEY)
  url.searchParams.set('fmt', 'json')
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, String(v))

  const res = await fetch(url, { headers: { accept: 'application/json' } })
  if (!res.ok) {
    const body = await res.text().catch(() => '')
    throw new Error(`EODHD ${path} ${res.status}: ${body.slice(0, 200)}`)
  }
  return (await res.json()) as T
}

/** A raw EODHD GET (watchers / scans parse their own shapes). */
export async function eodhdGet<T>(path: string, params: Record<string, string | number>): Promise<T> {
  return eodhd<T>(path, params)
}

/* ── dividends + the macro calendar (worker cards) ───────────── */

const memo = new Map<string, { at: number; value: unknown }>()
async function cached<T>(key: string, ttlMs: number, load: () => Promise<T>): Promise<T> {
  const hit = memo.get(key)
  if (hit && Date.now() - hit.at < ttlMs) return hit.value as T
  const value = await load()
  memo.set(key, { at: Date.now(), value })
  if (memo.size > 500) memo.delete(memo.keys().next().value!)
  return value
}
const PERIOD_DAYS: Record<string, number> = { Monthly: 30, Quarterly: 91, 'Semi-Annual': 182, SemiAnnual: 182, Annual: 365 }
const addDaysIso = (date: string, n: number) => new Date(Date.parse(`${date}T12:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10)

/**
 * The next ex-dividend date of a stock: the declared one when EODHD lists it, else estimated from the
 * last one and its period (a quarterly payer ~91 days later) with the last amount. Null for non-payers.
 */
export async function getNextExDividend(symbol: string): Promise<{ date: string; value: number | null; estimated: boolean } | null> {
  const sym = normalizeSymbol(symbol)
  return cached(`div:${sym}`, 6 * 3600_000, async () => {
    const today = new Date().toISOString().slice(0, 10)
    const rows = await eodhd<{ date: string; value?: number; period?: string | null }[]>(`/div/${sym}`, { from: addDaysIso(today, -400) })
    const list = (rows ?? []).filter((r) => r && /^\d{4}-\d{2}-\d{2}$/.test(r.date)).sort((a, b) => a.date.localeCompare(b.date))
    const next = list.find((r) => r.date >= today)
    if (next) return { date: next.date, value: next.value ?? null, estimated: false }
    const last = list.at(-1)
    const step = last?.period ? PERIOD_DAYS[last.period] : undefined
    if (!last || !step) return null
    let d = addDaysIso(last.date, step)
    while (d < today) d = addDaysIso(d, step)
    return { date: d, value: last.value ?? null, estimated: true }
  })
}

const MACRO = /^(Fed Interest Rate Decision|FOMC Minutes|Non Farm Payrolls|Inflation Rate|Core Inflation Rate|PCE Price Index|Core PCE Price Index|GDP Growth Rate)$/
/** Market-moving US releases between two dates (times in UTC): Fed decisions and minutes, CPI, payrolls, PCE, GDP. */
export async function getMacroEvents(from: string, to: string): Promise<{ date: string; type: string }[]> {
  return cached(`macro:${from}:${to}`, 6 * 3600_000, async () => {
    const rows = await eodhd<{ type: string; date: string }[]>('/economic-events', { country: 'US', from, to, limit: 1000 })
    const seen = new Set<string>() // the same release comes once per variant (MoM, YoY…)
    return (rows ?? [])
      .filter((r) => r && MACRO.test(r.type) && !seen.has(`${r.date}|${r.type}`) && seen.add(`${r.date}|${r.type}`))
      .map((r) => ({ date: r.date, type: r.type }))
      .sort((a, b) => a.date.localeCompare(b.date))
  })
}

/* ── earnings calendar ───────────────────────────────────────── */

/** The next earnings report of a US stock (today or later, US/Eastern), or null if none is listed. */
export async function getNextEarnings(symbol: string): Promise<{ date: string; when: 'bmo' | 'amc' | null } | null> {
  const et = (ms: number) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date(ms))
  const from = et(Date.now())
  const to = et(Date.now() + 200 * 86_400_000)
  const r = await eodhd<{ earnings?: { code?: string; report_date?: string; before_after_market?: string | null }[] }>('/calendar/earnings', {
    symbols: normalizeSymbol(symbol),
    from,
    to,
  })
  const next = (r.earnings ?? [])
    .filter((e) => typeof e.report_date === 'string' && e.report_date >= from)
    .sort((a, b) => a.report_date!.localeCompare(b.report_date!))[0]
  if (!next) return null
  const t = (next.before_after_market ?? '').toLowerCase()
  return { date: next.report_date!, when: t.startsWith('before') ? 'bmo' : t.startsWith('after') ? 'amc' : null }
}

/* ── search / resolve ────────────────────────────────────────── */
interface RawSearch {
  Code: string
  Exchange: string
  Name: string
  Type: string
  Country?: string
  Currency?: string
}
export async function searchSymbols(query: string, limit = 12): Promise<SearchResult[]> {
  const rows = await eodhd<RawSearch[]>(`/search/${encodeURIComponent(query)}`, { limit })
  return rows.map((r) => ({
    code: r.Code,
    exchange: r.Exchange,
    symbol: `${r.Code}.${r.Exchange}`,
    name: r.Name,
    type: r.Type,
    country: r.Country,
    currency: r.Currency,
  }))
}

/* ── real-time / delayed quote ───────────────────────────────── */
interface RawQuote {
  code: string
  timestamp: number
  open: number
  high: number
  low: number
  close: number
  volume: number
  previousClose: number
  change: number
  change_p: number
}
export async function getQuote(symbol: string): Promise<Quote> {
  const sym = normalizeSymbol(symbol)
  const r = await eodhd<RawQuote>(`/real-time/${sym}`, {})
  return {
    symbol: sym,
    price: r.close,
    change: r.change,
    changePct: r.change_p,
    open: r.open,
    high: r.high,
    low: r.low,
    previousClose: r.previousClose,
    volume: r.volume,
    timestamp: r.timestamp,
  }
}

export async function getQuotes(symbols: string[]): Promise<Quote[]> {
  if (symbols.length === 0) return []
  const [first, ...rest] = symbols.map(normalizeSymbol)
  const params: Record<string, string> = {}
  if (rest.length) params.s = rest.join(',')
  const data = await eodhd<RawQuote | RawQuote[]>(`/real-time/${first}`, params)
  const arr = Array.isArray(data) ? data : [data]
  return arr.map((r) => ({
    symbol: r.code,
    price: r.close,
    change: r.change,
    changePct: r.change_p,
    open: r.open,
    high: r.high,
    low: r.low,
    previousClose: r.previousClose,
    volume: r.volume,
    timestamp: r.timestamp,
  }))
}

/* ── extended-hours quotes (pre / after market — US only) ────── */
interface RawExtended {
  lastTradePrice?: number
  lastTradeTime?: number
  ethPrice?: number
  ethTime?: number
  previousClosePrice?: number
}
/**
 * Pre/after-market snapshot via EODHD Live v2 (us-quote-delayed). US-only: the
 * `lastTradePrice` moves during the 04:00–20:00 ET extended session, while the
 * standard /real-time `close` freezes at the regular close. Non-US symbols are
 * skipped (EODHD has no extended feed for them).
 */
export async function getExtendedQuotes(symbols: string[]): Promise<ExtendedQuote[]> {
  const us = [...new Set(symbols.map(normalizeSymbol).filter((s) => s.endsWith('.US')))]
  if (!us.length) return []
  const res = await eodhd<{ data?: Record<string, RawExtended> }>(`/us-quote-delayed`, {
    s: us.join(','),
  })
  const out: ExtendedQuote[] = []
  for (const [symbol, r] of Object.entries(res.data ?? {})) {
    const price = r.lastTradePrice ?? r.ethPrice ?? 0
    const prevClose = r.previousClosePrice ?? 0
    if (!price) continue
    const change = prevClose > 0 ? price - prevClose : 0
    out.push({
      symbol,
      price,
      prevClose,
      change,
      changePct: prevClose > 0 ? (change / prevClose) * 100 : 0,
      time: r.lastTradeTime ?? r.ethTime ?? 0,
    })
  }
  return out
}

/* ── OHLC (intraday or end-of-day) ───────────────────────────── */
const DAY = 86_400

function isIntraday(tf: Timeframe): boolean {
  return tf === '1m' || tf === '5m' || tf === '15m' || tf === '1h'
}
function intradayInterval(tf: Timeframe): '1m' | '5m' | '1h' {
  if (tf === '1m') return '1m'
  if (tf === '1h') return '1h'
  return '5m' // 5m and 15m both map to EODHD 5m bars
}
function eodPeriod(tf: Timeframe): 'd' | 'w' | 'm' {
  if (tf === '1W') return 'w'
  if (tf === '1M') return 'm'
  return 'd'
}

interface RawIntraday {
  timestamp: number
  open: number
  high: number
  low: number
  close: number
  volume: number
}
interface RawEod {
  date: string
  open: number
  high: number
  low: number
  close: number
  adjusted_close: number
  volume: number
}

export interface OhlcQuery {
  symbol: string
  timeframe: Timeframe
  from?: string // YYYY-MM-DD
  to?: string
}

export async function getOhlc(query: OhlcQuery): Promise<OhlcBar[]> {
  const sym = normalizeSymbol(query.symbol)
  const tf = query.timeframe

  if (isIntraday(tf)) {
    const nowSec = Math.floor(Date.now() / 1000)
    const span = tf === '1m' ? 5 * DAY : tf === '5m' || tf === '15m' ? 30 * DAY : 120 * DAY
    const from = query.from ? Math.floor(Date.parse(query.from) / 1000) : nowSec - span
    const to = query.to ? Math.floor(Date.parse(query.to) / 1000) : nowSec
    const rows = await eodhd<RawIntraday[]>(`/intraday/${sym}`, {
      interval: intradayInterval(tf),
      from,
      to,
    })
    return (rows ?? [])
      .filter((r) => r && typeof r.close === 'number')
      .map((r) => ({
        time: r.timestamp,
        open: r.open,
        high: r.high,
        low: r.low,
        close: r.close,
        volume: r.volume,
      }))
  }

  // End-of-day
  const today = new Date()
  const yearsBack = tf === '1M' ? 12 : tf === '1W' ? 6 : 2
  const defaultFrom = new Date(today)
  defaultFrom.setFullYear(today.getFullYear() - yearsBack)
  const from = query.from ?? defaultFrom.toISOString().slice(0, 10)
  const to = query.to ?? today.toISOString().slice(0, 10)
  const rows = await eodhd<RawEod[]>(`/eod/${sym}`, {
    period: eodPeriod(tf),
    order: 'a',
    from,
    to,
  })
  return (rows ?? [])
    .filter((r) => r && typeof r.close === 'number')
    .map((r) => ({
      time: r.date,
      open: r.open,
      high: r.high,
      low: r.low,
      close: r.close,
      volume: r.volume,
    }))
}

/* ── company news ────────────────────────────────────────────── */
export interface NewsItem {
  date: string
  title: string
  link: string
  content?: string
  sentiment?: { polarity: number; neg: number; neu: number; pos: number }
}
export async function getNews(symbol: string, limit = 12): Promise<NewsItem[]> {
  const sym = normalizeSymbol(symbol)
  return eodhd<NewsItem[]>(`/news`, { s: sym, limit, offset: 0 })
}

/* ── company profile (fundamentals) ──────────────────────────────────────── */
interface RawFundamentals {
  General?: Record<string, unknown>
  Highlights?: Record<string, unknown>
  Technicals?: Record<string, unknown>
}
const numOrNull = (v: unknown): number | null => {
  const n = typeof v === 'string' ? Number(v) : typeof v === 'number' ? v : NaN
  return Number.isFinite(n) ? n : null
}
const strOrNull = (v: unknown): string | null => (typeof v === 'string' && v.trim() !== '' ? v : null)

/**
 * The FULL raw EODHD fundamentals payload (General, Highlights, Valuation, Financials::
 * {Income_Statement, Balance_Sheet, Cash_Flow}, Earnings, etc.) — everything the
 * distilled `getFundamentals` profile throws away. This is large, so it is only ever
 * written to a FILE (data_fetch kind:'fundamentals'), never returned into the model
 * context. The model then reads what it needs from the file with run_python.
 */
export async function getFundamentalsRaw(symbol: string, filter?: string): Promise<unknown> {
  const sym = normalizeSymbol(symbol)
  // `filter` is EODHD's server-side section selector (verified live 2026-08-31:
  // full payload 971k chars → "General,Highlights,Valuation" 5k, a single
  // "Financials::Income_Statement::quarterly" 180k). Pulling only the needed
  // sections keeps files small and the pipeline fast.
  const raw = await eodhd<Record<string, unknown>>(`/fundamentals/${sym}`, filter ? { filter } : {})
  // The provider's quick estimate fields can be a fiscal year behind (see lib/estimates): whenever estimates or a
  // forward multiple are in what goes back, they are set from the dated trend rows — fetched too when not asked for.
  if (!raw || typeof raw !== 'object') return raw
  const wants = (k: string) => k in raw || (filter == null && k.split('::')[0] in raw)
  if (!wants('Highlights') && !wants('Valuation') && !wants('Earnings::Trend')) return raw
  let full: Record<string, unknown> = raw
  const hasTrend = 'Earnings::Trend' in raw || !!(raw.Earnings as Record<string, unknown> | undefined)?.Trend
  if (!hasTrend) {
    const more = await eodhd<Record<string, unknown>>(`/fundamentals/${sym}`, { filter: 'General::FiscalYearEnd,Earnings::Trend,Earnings::Annual' }).catch(() => null)
    if (more && typeof more === 'object') full = { ...raw, ...more }
  }
  const price = await getQuote(sym).then((q) => q.price, () => null)
  const fixed = correctEstimates(full, price)
  // (what was fetched only to correct the estimates is not handed back as if it had been asked for)
  if (!hasTrend && fixed && typeof fixed === 'object') for (const k of ['General::FiscalYearEnd', 'Earnings::Trend', 'Earnings::Annual']) if (!(k in raw)) delete (fixed as Record<string, unknown>)[k]
  return fixed
}

export async function getFundamentals(symbol: string): Promise<CompanyProfile> {
  const sym = normalizeSymbol(symbol)
  const f = await eodhd<RawFundamentals>(`/fundamentals/${sym}`, {})
  const g = f.General ?? {}
  const h = f.Highlights ?? {}
  const t = f.Technicals ?? {}
  return {
    symbol: sym,
    name: strOrNull(g.Name) ?? sym.replace(/\.[A-Z]+$/, ''),
    exchange: strOrNull(g.Exchange),
    currency: strOrNull(g.CurrencyCode),
    type: strOrNull(g.Type),
    sector: strOrNull(g.Sector),
    industry: strOrNull(g.Industry),
    country: strOrNull(g.CountryName),
    description: strOrNull(g.Description),
    logo: localLogoUrl(sym),
    webUrl: strOrNull(g.WebURL),
    employees: numOrNull(g.FullTimeEmployees),
    ipoDate: strOrNull(g.IPODate),
    marketCap: numOrNull(h.MarketCapitalization),
    peRatio: numOrNull(h.PERatio),
    eps: numOrNull(h.EarningsShare),
    dividendYield: numOrNull(h.DividendYield),
    beta: numOrNull(t.Beta),
    week52High: numOrNull(t['52WeekHigh']),
    week52Low: numOrNull(t['52WeekLow']),
  }
}
