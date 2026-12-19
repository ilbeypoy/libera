/**
 * The day's tape: one-minute candles of the stocks that matter, kept from the first pre-market trade on.
 *
 * The data provider hands out a day's intraday candles only when the day is over — during the day its newest
 * one-minute candle is yesterday's last. What happens today comes from the live feed alone, and the feed only
 * remembers what it heard while it was connected. So that a chart opened at two in the afternoon shows the
 * whole day and not "yesterday, then the last three minutes", the feed is kept listening through the trading
 * day (04:00–20:00 New York, weekdays) for what people hold and watch, and what it hears is written to disk
 * every minute — a restart loses nothing.
 *
 * This is one socket, not requests: it does not spend the provider's daily request allowance.
 */
import { mkdir, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { pool } from './pg'
import { dumpLiveBars, ensureSubscribed, keepFeed, loadLiveBars } from './eodhd-ws'
import type { OhlcBar } from '../../shared/types'
import type { Timeframe } from '../../shared/chart-spec'

const DIR = resolve(process.cwd(), 'data', 'tape')
const KEEP_DAYS = 4
const MAX = 44

const nyClock = new Intl.DateTimeFormat('en-GB', { timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit', hour12: false, weekday: 'short' })
/** Minutes since midnight in New York, and the weekday there. */
function ny(unix: number): { at: number; weekday: string } {
  const parts = nyClock.formatToParts(new Date(unix * 1000))
  const v = (t: string) => parts.find((p) => p.type === t)?.value ?? ''
  return { at: (Number(v('hour')) % 24) * 60 + Number(v('minute')), weekday: v('weekday') }
}
export const marketDay = (unix: number) => new Date(unix * 1000).toLocaleDateString('en-CA', { timeZone: 'America/New_York' })
/** Is there trading to hear right now — pre-market, the session or after hours? */
export function tapeOpen(unix: number): boolean {
  const { at, weekday } = ny(unix)
  return weekday !== 'Sat' && weekday !== 'Sun' && at >= 3 * 60 + 55 && at <= 20 * 60 + 5
}
/** 09:30 in New York on the day `unix` falls on: candles of several minutes are cut in step with the opening bell. */
export function bell(unix: number): number {
  const t = unix - (unix % 60)
  return t - (ny(t).at - 570) * 60
}

const SECS: Partial<Record<Timeframe, number>> = { '1m': 60, '5m': 300, '15m': 900, '1h': 3600 }

/**
 * The provider's candles with today's added from the tape: every recorded minute that is later than the provider's
 * last candle, as it is (one-minute candles) or folded into candles of the asked length.
 */
export function withTape(rest: OhlcBar[], minutes: OhlcBar[], tf: Timeframe): OhlcBar[] {
  const secs = SECS[tf]
  if (!secs || !minutes.length) return rest
  const after = rest.length ? Number(rest[rest.length - 1].time) + secs : 0
  const fresh = minutes.filter((m) => Number(m.time) >= after).sort((a, b) => Number(a.time) - Number(b.time))
  if (!fresh.length) return rest
  if (secs === 60) return [...rest, ...fresh.map((m) => ({ ...m }))]
  const out = [...rest]
  let cur: OhlcBar | null = null
  for (const m of fresh) {
    const t = Number(m.time)
    const from = bell(t)
    const start = from + Math.floor((t - from) / secs) * secs
    if (!cur || cur.time !== start) {
      cur = { time: start, open: m.open, high: m.high, low: m.low, close: m.close, volume: m.volume ?? 0 }
      out.push(cur)
    } else {
      cur.high = Math.max(cur.high, m.high)
      cur.low = Math.min(cur.low, m.low)
      cur.close = m.close
      cur.volume = (cur.volume ?? 0) + (m.volume ?? 0)
    }
  }
  return out
}

/** What people hold and watch (US stocks), most-held first — as many as one socket carries. */
async function watched(): Promise<string[]> {
  const rows = await pool
    .query<{ symbol: string }>(`SELECT symbol, count(*) AS n FROM (SELECT symbol FROM positions UNION ALL SELECT symbol FROM watchlist) x GROUP BY symbol ORDER BY n DESC, symbol`)
    .then((r) => r.rows)
    .catch(() => [])
  return [...new Set(rows.map((r) => String(r.symbol).toUpperCase()).filter((s) => /^[A-Z][A-Z.-]{0,9}\.US$/.test(s)))].slice(0, MAX)
}

type Kept = Record<string, [number, number, number, number, number, number][]>
const file = (day: string) => resolve(DIR, `${day}.json`)
let wrote = ''

async function save(): Promise<void> {
  const byDay = new Map<string, Kept>()
  for (const [sym, bars] of Object.entries(dumpLiveBars()))
    for (const b of bars) {
      const day = marketDay(Number(b.time))
      const d = byDay.get(day) ?? byDay.set(day, {}).get(day)!
      ;(d[sym] ??= []).push([Number(b.time), b.open, b.high, b.low, b.close, b.volume ?? 0])
    }
  const today = marketDay(Date.now() / 1000)
  const mine = byDay.get(today)
  if (!mine) return
  const text = JSON.stringify(mine)
  if (text === wrote) return
  await mkdir(DIR, { recursive: true })
  await writeFile(`${file(today)}.tmp`, text)
  await rename(`${file(today)}.tmp`, file(today))
  wrote = text
}

async function load(): Promise<number> {
  const names = (await readdir(DIR).catch(() => [] as string[])).filter((n) => /^\d{4}-\d{2}-\d{2}\.json$/.test(n)).sort()
  for (const old of names.slice(0, -KEEP_DAYS)) await unlink(resolve(DIR, old)).catch(() => undefined)
  let n = 0
  for (const name of names.slice(-KEEP_DAYS)) {
    const kept = await readFile(resolve(DIR, name), 'utf8').then((t) => JSON.parse(t) as Kept, () => null)
    if (!kept) continue
    const bars: Record<string, OhlcBar[]> = {}
    for (const [sym, rows] of Object.entries(kept)) bars[sym] = rows.map(([time, open, high, low, close, volume]) => ({ time, open, high, low, close, volume }))
    n += loadLiveBars(bars)
  }
  return n
}

/** Start keeping the tape (the live process only). */
export async function startDayTape(): Promise<void> {
  const had = await load().catch(() => 0)
  if (had) console.log(`[tape] ${had} minute candle(s) from before are back`)
  const tick = async () => {
    if (!tapeOpen(Date.now() / 1000)) return
    const symbols = await watched()
    if (symbols.length) ensureSubscribed(symbols)
    keepFeed()
    await save().catch((e) => console.error('[tape] could not write:', e instanceof Error ? e.message : e))
  }
  void tick()
  setInterval(() => void tick(), 60_000).unref?.()
}
