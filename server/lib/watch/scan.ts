/**
 * One run of a market scan: the universe (EODHD's screener, an index's members, the user's
 * watchlist / portfolio, a list), live numbers for each name (batched snapshots; pre-market prices
 * from EODHD's extended quotes), the cheap conditions first, then the ones that need daily bars
 * (52-week high, relative volume, RSI, SMA) on the survivors only, ranked. Which hits are NEW is
 * the engine's business.
 */
import { effectivePositions } from '../portfolio-live'
import * as db from '../../db'
import { eodhdGet, getExtendedQuotes } from '../eodhd'
import { etClock, rsi, sma, type Bar } from '../workers/indicators'
import { zonedToEpoch } from '../../../shared/schedule'
import type { ScanCondition, ScanHit, ScanSpec } from '../../../shared/watch'

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' && v.trim() && Number.isFinite(Number(v)) ? Number(v) : null)
const round = (x: number | null, d = 2) => (x == null ? null : Math.round(x * 10 ** d) / 10 ** d)

interface Row {
  symbol: string
  name: string | null
  sector: string | null
  marketCap: number | null
  price: number | null
  prevClose: number | null
  open: number | null
  volume: number | null
  /** The quote is from today's session. */
  today: boolean
  changePct: number | null
  gapPct: number | null
  fromHighPct: number | null
  rvol: number | null
  rsi: number | null
  smaOk: boolean | null
}

export type ScanFetch = {
  get: <T>(path: string, params: Record<string, string | number>) => Promise<T>
  extended: typeof getExtendedQuotes
}
let fetcher: ScanFetch = { get: eodhdGet, extended: getExtendedQuotes }
/** Tests: fake EODHD. */
export function __setScanFetch(f: Partial<ScanFetch>): void {
  fetcher = { ...fetcher, ...f }
}

/** Shares a day — under it a screener hit is too thin to trade. */
const MIN_AVG_VOLUME = 50_000

const memberCache = new Map<string, { at: number; symbols: { symbol: string; name: string | null; sector: string | null }[] }>()
const INDEX_CODE = { sp500: 'GSPC.INDX', nasdaq100: 'NDX.INDX', dow30: 'DJI.INDX' } as const

async function indexMembers(preset: keyof typeof INDEX_CODE) {
  const hit = memberCache.get(preset)
  if (hit && Date.now() - hit.at < 24 * 3600_000) return hit.symbols
  const raw = await fetcher.get<Record<string, Record<string, unknown>> | null>(`/fundamentals/${INDEX_CODE[preset]}`, { filter: 'Components' })
  const symbols = Object.values(raw ?? {})
    .map((c) => ({ symbol: String(c.Code ?? '').toUpperCase(), name: c.Name ? String(c.Name) : null, sector: c.Sector ? String(c.Sector) : null }))
    .filter((c) => /^[A-Z][A-Z0-9.\-]{0,11}$/.test(c.symbol))
  memberCache.set(preset, { at: Date.now(), symbols })
  return symbols
}

async function universe(spec: ScanSpec, userId: string): Promise<Row[]> {
  const u = spec.universe
  const blank = (symbol: string, name: string | null = null, sector: string | null = null, marketCap: number | null = null): Row => ({
    symbol,
    name,
    sector,
    marketCap,
    price: null,
    prevClose: null,
    open: null,
    volume: null,
    today: false,
    changePct: null,
    gapPct: null,
    fromHighPct: null,
    rvol: null,
    rsi: null,
    smaOk: null,
  })
  if (u.kind === 'screener') {
    const r = await fetcher.get<{ data?: Record<string, unknown>[] } | Record<string, unknown>[]>('/screener', {
      filters: JSON.stringify(u.filters),
      ...(u.signals ? { signals: u.signals } : {}),
      ...(u.sort ? { sort: u.sort } : {}),
      limit: u.limit,
    })
    const rows = Array.isArray(r) ? r : (r.data ?? [])
    // EODHD's "us" also returns OTC foreign ordinaries that barely trade (CIHHF, RHHBF… avg volume in the
    // hundreds): a liquidity floor keeps the names a trader can act on, unless the filter sets volume itself.
    const ownVolume = u.filters.some((f) => String(f[0]).startsWith('avgvol'))
    return rows
      .filter((x) => ownVolume || (num(x.avgvol_200d) ?? num(x.avgvol_1d) ?? 0) >= MIN_AVG_VOLUME)
      .map((x) => blank(String(x.code ?? '').toUpperCase(), x.name ? String(x.name) : null, x.sector ? String(x.sector) : null, num(x.market_capitalization)))
      .filter((x) => x.symbol)
  }
  const out = new Map<string, Row>()
  if (u.preset === 'sp500' || u.preset === 'nasdaq100' || u.preset === 'dow30')
    for (const m of await indexMembers(u.preset)) out.set(m.symbol, blank(m.symbol, m.name, m.sector))
  if (u.preset === 'watchlist') for (const w of await db.listWatchlist(userId)) out.set(w.replace(/\.US$/, ''), blank(w.replace(/\.US$/, '')))
  if (u.preset === 'portfolio') for (const p of await effectivePositions(userId)) out.set(p.symbol.replace(/\.US$/, ''), blank(p.symbol.replace(/\.US$/, '')))
  for (const s of u.symbols) if (!out.has(s)) out.set(s, blank(s))
  return [...out.values()]
}

/** Snapshots for all names (15 a request); before the open, the extended-hours price for today's move. */
async function quote(rows: Row[], now: number): Promise<void> {
  const today = etClock(now).date
  const by = new Map(rows.map((r) => [`${r.symbol}.US`, r]))
  const codes = [...by.keys()]
  for (let i = 0; i < codes.length; i += 15) {
    const chunk = codes.slice(i, i + 15)
    const [first, ...rest] = chunk
    try {
      const res = await fetcher.get<unknown>(`/real-time/${first}`, rest.length ? { s: rest.join(',') } : {})
      for (const q of (Array.isArray(res) ? res : [res]) as Record<string, unknown>[]) {
        const code = String(q.code ?? '').toUpperCase()
        const r = by.get(code) ?? by.get(`${code}.US`)
        if (!r) continue
        const ts = num(q.timestamp)
        r.today = ts != null && etClock(ts * 1000).date === today
        r.price = num(q.close)
        r.volume = num(q.volume)
        if (r.today) {
          r.prevClose = num(q.previousClose)
          r.open = num(q.open)
        } else r.prevClose = num(q.close) // the last session's close is today's reference
      }
    } catch (e) {
      console.warn('[scan] quotes:', e instanceof Error ? e.message : e)
    }
  }
  // Not traded in today's session yet (pre-market): the extended-hours price, if there is one.
  const c = etClock(now)
  if (c.minutes >= 4 * 60 && c.minutes < 20 * 60) {
    const early = rows.filter((r) => !r.today)
    for (let i = 0; i < early.length; i += 50) {
      try {
        for (const x of await fetcher.extended(early.slice(i, i + 50).map((r) => `${r.symbol}.US`))) {
          const r = by.get(x.symbol.toUpperCase())
          if (r && x.price > 0 && x.time * 1000 > zonedToEpoch('America/New_York', c.date, 4 * 3600)) r.price = x.price
        }
      } catch {
        /* extended quotes are a bonus */
      }
    }
  }
  for (const r of rows) {
    if (r.price != null && r.prevClose) r.changePct = round(((r.price - r.prevClose) / r.prevClose) * 100)
    if (r.today && r.open && r.prevClose) r.gapPct = round(((r.open - r.prevClose) / r.prevClose) * 100)
  }
}

const dailyCache = new Map<string, { day: string; bars: Bar[] }>()
async function dailyBars(symbol: string, now: number): Promise<Bar[] | null> {
  const day = etClock(now).date
  const hit = dailyCache.get(symbol)
  if (hit && hit.day === day) return hit.bars
  try {
    const from = new Date(now - 400 * 86_400_000).toISOString().slice(0, 10)
    const rows = (await fetcher.get<Record<string, unknown>[]>(`/eod/${symbol}.US`, { period: 'd', order: 'a', from })) ?? []
    const bars = rows
      .map((r) => {
        const date = String(r.date ?? '')
        const [o, h, l, c] = [num(r.open), num(r.high), num(r.low), num(r.close)]
        return /^\d{4}-\d{2}-\d{2}$/.test(date) && o != null && h != null && l != null && c != null
          ? ({ t: Date.parse(`${date}T00:00:00Z`), date, o, h, l, c, v: num(r.volume) ?? 0, wap: null } as Bar)
          : null
      })
      .filter((b): b is Bar => b != null && b.date! < day)
    dailyCache.set(symbol, { day, bars })
    if (dailyCache.size > 2000) dailyCache.delete(dailyCache.keys().next().value!)
    return bars
  } catch {
    return null
  }
}

/** 52-week high, relative volume, RSI 14 and the SMA test from daily bars + today's live numbers. */
function deep(r: Row, bars: Bar[], conds: ScanCondition[], now: number): void {
  if (r.price == null || bars.length < 20) return
  const last = bars.slice(-252)
  const high = Math.max(...last.map((b) => b.h), r.price)
  r.fromHighPct = round(((r.price - high) / high) * 100)
  const closes = [...bars.map((b) => b.c), r.price]
  r.rsi = round(rsi(closes, 14), 1)
  const avgVol = sma(bars.slice(-20).map((b) => b.v), 20)
  if (avgVol && r.today && r.volume != null) {
    const c = etClock(now)
    const f = Math.min(1, Math.max(0.05, (c.minutes - (9 * 60 + 30)) / 390))
    r.rvol = round(r.volume / (avgVol * f))
  }
  const smaCond = conds.find((x): x is Extract<ScanCondition, { on: 'sma' }> => x.on === 'sma')
  if (smaCond) {
    const m = sma(closes, smaCond.period)
    r.smaOk = m == null ? null : smaCond.side === 'above' ? r.price > m : r.price < m
  }
}

const needsBars = (c: ScanCondition) => c.on === 'fromHigh' || c.on === 'rvol' || c.on === 'rsi' || c.on === 'sma'
const test = (v: number | null, op: '>=' | '<=', x: number) => v != null && (op === '>=' ? v >= x : v <= x)

function passes(r: Row, c: ScanCondition): boolean {
  switch (c.on) {
    case 'change':
      return test(r.changePct, c.op, c.pct)
    case 'gap':
      return test(r.gapPct, c.op, c.pct)
    case 'price':
      return test(r.price, c.op, c.value)
    case 'marketCap':
      return test(r.marketCap, c.op, c.value)
    case 'fromHigh':
      return test(r.fromHighPct, c.op, c.pct)
    case 'rvol':
      return test(r.rvol, c.op, c.value)
    case 'rsi':
      return test(r.rsi, c.op, c.value)
    case 'sma':
      return r.smaOk === true
  }
}

const RANK: Record<ScanSpec['rank'], (r: Row) => number> = {
  change: (r) => r.changePct ?? Infinity, // biggest drop first
  gap: (r) => r.gapPct ?? Infinity,
  fromHigh: (r) => r.fromHighPct ?? Infinity,
  rvol: (r) => -(r.rvol ?? -Infinity),
  marketCap: (r) => -(r.marketCap ?? -Infinity),
}

export interface ScanResult {
  hits: ScanHit[]
  universe: number
  checked: number
}

/** Run the scan's filter now: every name that passes, best-ranked first (isNew is set by the engine). */
export async function runScanOnce(spec: ScanSpec, userId: string, now = Date.now()): Promise<ScanResult> {
  const rows = await universe(spec, userId)
  await quote(rows, now)
  const cheap = spec.where.filter((c) => !needsBars(c))
  const heavy = spec.where.filter(needsBars)
  let pass = rows.filter((r) => r.price != null && cheap.every((c) => passes(r, c)))
  pass.sort((a, b) => RANK[spec.rank](a) - RANK[spec.rank](b))
  // Daily-bar conditions (and the columns the hits show) on the best-ranked survivors only.
  const deepN = heavy.length ? 60 : Math.min(pass.length, spec.maxHits * 2)
  const probe = pass.slice(0, deepN)
  for (let i = 0; i < probe.length; i += 8) {
    await Promise.all(
      probe.slice(i, i + 8).map(async (r) => {
        const bars = await dailyBars(r.symbol, now)
        if (bars) deep(r, bars, spec.where, now)
      }),
    )
  }
  if (heavy.length) pass = probe.filter((r) => heavy.every((c) => passes(r, c)))
  pass.sort((a, b) => RANK[spec.rank](a) - RANK[spec.rank](b))
  return {
    universe: rows.length,
    checked: rows.filter((r) => r.price != null).length,
    hits: pass.map((r) => ({
      symbol: r.symbol,
      name: r.name,
      price: r.price,
      changePct: r.changePct,
      gapPct: r.gapPct,
      fromHighPct: r.fromHighPct,
      rvol: r.rvol,
      rsi: r.rsi,
      marketCap: r.marketCap,
      sector: r.sector,
      isNew: true,
    })),
  }
}
