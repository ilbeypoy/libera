/**
 * Persistent research cache + the app's SINGLE freshness policy.
 *
 * Two jobs, one file, so the TTL decisions live in CODE (not in the model's judgment):
 *
 *  1. `cachedResearch(kind, key, fn)` — a disk-backed, RAM-fronted cache for research
 *     fetches (web pages, SERPs, EODHD long-tail payloads). Unlike lib/cache.ts (pure
 *     in-process RAM), entries survive restarts and are shared ACROSS chats — market
 *     data and public web pages are user- and chat-independent. A TTL-expired entry is
 *     a MISS: the fetch runs again automatically (that IS the auto-re-research).
 *
 *  2. `freshness(kind, fetchedAt)` — the machine verdict (fresh | stale) used everywhere
 *     a data file's age is shown to the model, so the working-memory note can issue a
 *     DIRECTIVE ("reuse this file" / "re-fetch before relying on it") instead of prose.
 *
 * TTLs (why these numbers): live quotes go stale in minutes; news cycles in hours;
 * fundamentals/statements in days. NOTHING gets an infinite TTL — EODHD's adjusted
 * prices are restated retroactively (splits/dividends), so even "historical" bars
 * expire and re-pull daily.
 */
import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile, unlink, readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'

export type DataKind =
  | 'quote' // live/last price snapshots
  | 'intraday' // intraday bars
  | 'history' // EOD OHLC bars (adjusted → restated retroactively; never infinite)
  | 'technicals'
  | 'news' // headlines / news search results
  | 'sentiment' // X / social sentiment
  | 'serp' // web search result lists
  | 'web' // fetched page / article / filing body
  | 'fundamentals' // compact profile
  | 'statements' // full financial statements / raw fundamentals
  | 'screener'
  | 'calendar' // earnings / IPO / splits / dividends calendars
  | 'insider'
  | 'options'
  | 'macro' // macro indicators / treasury yields
  | 'brief' // sub-agent research briefs
  | 'other'

const MIN = 60_000
const HOUR = 60 * MIN

export const TTL_BY_KIND: Record<DataKind, number> = {
  quote: 10 * MIN,
  intraday: 30 * MIN,
  history: 24 * HOUR,
  technicals: 30 * MIN,
  news: 4 * HOUR,
  sentiment: 20 * MIN,
  serp: 45 * MIN,
  web: 6 * HOUR,
  fundamentals: 24 * HOUR,
  statements: 72 * HOUR,
  screener: 15 * MIN,
  calendar: 12 * HOUR,
  insider: 12 * HOUR,
  options: 1 * HOUR,
  macro: 12 * HOUR,
  brief: 24 * HOUR,
  other: 6 * HOUR,
}

export function ttlMsFor(kind: string | undefined): number {
  return TTL_BY_KIND[(kind as DataKind) ?? 'other'] ?? TTL_BY_KIND.other
}

export interface Freshness {
  status: 'fresh' | 'stale'
  ageMs: number
  ttlMs: number
}

/** The machine verdict on a piece of data fetched at `fetchedAt` (ms epoch). */
export function freshness(kind: string | undefined, fetchedAt: number, now = Date.now()): Freshness {
  const ttlMs = ttlMsFor(kind)
  const ageMs = Math.max(0, now - fetchedAt)
  return { status: ageMs < ttlMs ? 'fresh' : 'stale', ageMs, ttlMs }
}

export function fmtAgeMs(ms: number): string {
  const m = Math.round(ms / MIN)
  if (m < 1) return '<1m'
  if (m < 60) return `${m}m`
  const h = Math.round(m / 60)
  return h < 48 ? `${h}h` : `${Math.round(h / 24)}d`
}

/** Map an EODHD long-tail tool name to its data kind (drives its cache TTL). */
export function eodhdKind(tool: string): DataKind {
  if (/screener/.test(tool)) return 'screener'
  if (/upcoming|earnings_trends|economic_events|historical_dividends|historical_splits/.test(tool)) return 'calendar'
  if (/insider|congressional/.test(tool)) return 'insider'
  if (/sentiment/.test(tool)) return 'sentiment'
  if (/options/.test(tool)) return 'options'
  if (/macro|ust_|rates_/.test(tool)) return 'macro'
  if (/fundamentals/.test(tool)) return 'statements'
  if (/intraday/.test(tool)) return 'intraday'
  if (/historical_stock_prices|market_cap/.test(tool)) return 'history'
  if (/news/.test(tool)) return 'news'
  return 'other'
}

/* ── the disk-backed cache ────────────────────────────────────────────── */

const ROOT = process.env.RESEARCH_CACHE_DIR || 'data/research-cache'
const RAM_CAP = 400 // hot entries kept in memory (LRU-ish: re-set on hit)

interface Entry {
  key: string
  kind: DataKind
  at: number
  data: unknown
}

const ram = new Map<string, Entry>()
let rootReady: Promise<void> | null = null
// Nothing in the TTL table lives longer than 72h; anything older than this is dead
// weight. Swept once per process start so the store cannot grow without bound.
const SWEEP_MAX_AGE_MS = 7 * 24 * HOUR

async function sweepOld(): Promise<void> {
  try {
    const names = await readdir(ROOT)
    const cutoff = Date.now() - SWEEP_MAX_AGE_MS
    for (const n of names) {
      if (!n.endsWith('.json')) continue
      const p = join(ROOT, n)
      const s = await stat(p).catch(() => null)
      if (s && s.mtimeMs < cutoff) await unlink(p).catch(() => {})
    }
  } catch {
    /* best-effort housekeeping */
  }
}

function ensureRoot(): Promise<void> {
  if (!rootReady)
    rootReady = mkdir(ROOT, { recursive: true }).then(() => {
      void sweepOld()
    })
  return rootReady
}

function fileFor(key: string): string {
  return join(ROOT, `${createHash('sha1').update(key).digest('hex')}.json`)
}

function ramSet(e: Entry): void {
  ram.delete(e.key)
  ram.set(e.key, e)
  if (ram.size > RAM_CAP) {
    const oldest = ram.keys().next().value
    if (oldest !== undefined) ram.delete(oldest)
  }
}

async function diskGet(key: string): Promise<Entry | null> {
  try {
    const raw = await readFile(fileFor(key), 'utf8')
    const e = JSON.parse(raw) as Entry
    return e && e.key === key && typeof e.at === 'number' ? e : null
  } catch {
    return null
  }
}

async function diskSet(e: Entry): Promise<void> {
  try {
    await ensureRoot()
    await writeFile(fileFor(e.key), JSON.stringify(e), 'utf8')
  } catch {
    /* cache persistence is best-effort — a lost entry just means a re-fetch */
  }
}

export interface ResearchHit<T> {
  data: T
  /** When the data was actually fetched (ms epoch) — from cache if it was a hit. */
  at: number
  /** True when served from cache (RAM or disk) within TTL. */
  hit: boolean
}

/**
 * TTL-cached research fetch. Fresh entry (RAM or disk) → returned as-is; expired or
 * absent → `fn()` runs and the result is stored (RAM + disk). Errors from `fn` are NOT
 * cached. Cross-chat and restart-proof by design.
 */
export async function cachedResearch<T>(kind: DataKind, key: string, fn: () => Promise<T>): Promise<ResearchHit<T>> {
  const ttl = ttlMsFor(kind)
  const now = Date.now()
  const hot = ram.get(key)
  if (hot && now - hot.at < ttl) {
    ramSet(hot)
    return { data: hot.data as T, at: hot.at, hit: true }
  }
  const cold = await diskGet(key)
  if (cold && now - cold.at < ttl) {
    ramSet(cold)
    return { data: cold.data as T, at: cold.at, hit: true }
  }
  const data = await fn()
  const entry: Entry = { key, kind, at: Date.now(), data }
  ramSet(entry)
  void diskSet(entry)
  return { data, at: entry.at, hit: false }
}

/** Drop one entry (e.g. after a forced refresh elsewhere). Best-effort. */
export async function invalidateResearch(key: string): Promise<void> {
  ram.delete(key)
  await unlink(fileFor(key)).catch(() => {})
}
