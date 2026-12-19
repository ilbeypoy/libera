/**
 * Every EODHD request this server makes, counted in EODHD's own units — its paid plans allow 100,000
 * API calls a day, reset at midnight GMT (eodhd.com/financial-apis/api-limits): a live quote costs 1
 * PER SYMBOL; intraday, technical, news and screener requests 5; fundamentals and options 10; bulk
 * 100; the rest 1. Each call is tagged with its source (the ticker tape, the AI, a chart, a watcher…)
 * through AsyncLocalStorage, so a leak shows where it comes from. An hourly summary goes to the log;
 * Settings shows today's numbers next to EODHD's own counter (its /user endpoint, read at most every
 * 5 minutes) — and the quote cache slows down when that counter nears the limit.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { env, hasEodhd } from '../env'

const source = new AsyncLocalStorage<string>()

/** Run `fn` with its EODHD calls counted under `name` (e.g. "app:ticker", "ai", "watch"). */
export function withEodhdSource<T>(name: string, fn: () => T): T {
  return source.run(name, fn)
}

const PER_CALL: [RegExp, number][] = [
  [/^\/(intraday|technical|news|screener)\b/, 5],
  [/^\/(fundamentals|options|mp\/unicornbay\/options)\b/, 10],
  [/^\/eod-bulk-last-day\b/, 100],
]

/** EODHD's cost of one REST request. */
export function costOf(path: string, params: Record<string, string | number> = {}): number {
  // A live quote costs one per symbol: the path's own + the `s=` list.
  if (/^\/(real-time|us-quote-delayed)\b/.test(path)) {
    const own = /^\/real-time\/./.test(path) ? 1 : 0
    const list = String(params.s ?? '')
      .split(',')
      .filter(Boolean).length
    return Math.max(1, own + list)
  }
  for (const [re, n] of PER_CALL) if (re.test(path)) return n
  return 1
}

/** MCP tools, by the REST family they call. */
export function mcpCost(tool: string): number {
  if (/fundamentals/.test(tool)) return /bulk/.test(tool) ? 100 : 10
  if (/options/.test(tool)) return 10
  if (/intraday|screener|technical|news|sentiment/.test(tool)) return 5
  return 1
}

interface Day {
  day: string
  total: number
  requests: number
  byEndpoint: Record<string, number>
  bySource: Record<string, number>
}
const gmtDay = (ms = Date.now()) => new Date(ms).toISOString().slice(0, 10)
let today: Day = { day: gmtDay(), total: 0, requests: 0, byEndpoint: {}, bySource: {} }
let hour = { total: 0, bySource: {} as Record<string, number> }

function bump(endpoint: string, cost: number): void {
  if (today.day !== gmtDay()) today = { day: gmtDay(), total: 0, requests: 0, byEndpoint: {}, bySource: {} }
  const src = source.getStore() ?? 'other'
  today.total += cost
  today.requests++
  today.byEndpoint[endpoint] = (today.byEndpoint[endpoint] ?? 0) + cost
  today.bySource[src] = (today.bySource[src] ?? 0) + cost
  hour.total += cost
  hour.bySource[src] = (hour.bySource[src] ?? 0) + cost
}

/* ── the rate limiter (the key is shared with another project) ─────────── */

/** Requests a rolling minute, across this server's REST + MCP calls (env EODHD_MAX_RPM, default 500). */
const MAX_RPM = Math.max(10, Number(process.env.EODHD_MAX_RPM ?? 500) || 500)
const recent: number[] = []

/** Wait for a slot under the per-minute cap (a burst queues instead of tripping EODHD's own limit). */
export async function eodhdSlot(): Promise<void> {
  for (;;) {
    const now = Date.now()
    while (recent.length && now - recent[0] >= 60_000) recent.shift()
    if (recent.length < MAX_RPM) {
      recent.push(now)
      return
    }
    await new Promise((r) => setTimeout(r, Math.max(20, recent[0] + 60_000 - now + 5)))
  }
}

/** Count one REST request (eodhd.ts calls this before every fetch). */
export function recordEodhd(path: string, params: Record<string, string | number> = {}): void {
  bump(path.split('/').filter(Boolean)[0] ?? 'other', costOf(path, params))
}

/** Count one MCP tool call. */
export function recordEodhdTool(tool: string): void {
  bump(`mcp:${tool}`, mcpCost(tool))
}

export function meterToday(): Day {
  if (today.day !== gmtDay()) today = { day: gmtDay(), total: 0, requests: 0, byEndpoint: {}, bySource: {} }
  return { ...today, byEndpoint: { ...today.byEndpoint }, bySource: { ...today.bySource } }
}

/* ── EODHD's own counter ─────────────────────────────────────────────── */

export interface EodhdAccount {
  used: number
  limit: number
  extra: number
  date: string
  at: number
}
let account: EodhdAccount | null = null
let accountInflight: Promise<void> | null = null

/** EODHD's own count for today (cached 5 minutes; null when it can't be read). */
export async function eodhdAccount(maxAgeMs = 5 * 60_000): Promise<EodhdAccount | null> {
  if (!hasEodhd) return null
  if (account && Date.now() - account.at < maxAgeMs) return account
  accountInflight ??= (async () => {
    try {
      const r = await fetch(`https://eodhd.com/api/user?fmt=json&api_token=${env.EODHD_API_KEY}`)
      if (!r.ok) return
      const j = (await r.json()) as { apiRequests?: number; dailyRateLimit?: number; extraLimit?: number; apiRequestsDate?: string }
      account = { used: Number(j.apiRequests ?? 0), limit: Number(j.dailyRateLimit ?? 0), extra: Number(j.extraLimit ?? 0), date: String(j.apiRequestsDate ?? ''), at: Date.now() }
    } catch {
      /* the counter is a bonus */
    } finally {
      accountInflight = null
    }
  })()
  await accountInflight
  return account
}

/** How much of the day's allowance is used (0–1, from EODHD's own counter; 0 when unknown). */
export function eodhdPressure(): number {
  if (!account || !account.limit || account.date !== gmtDay()) return 0
  return account.used / (account.limit + account.extra)
}

let started = false
/** The hourly summary in the log (and a fresh read of EODHD's counter). */
export function startEodhdMeter(): void {
  if (started) return
  started = true
  void eodhdAccount(0)
  setInterval(() => {
    const top = Object.entries(hour.bySource)
      .sort((a, b) => b[1] - a[1])
      .map(([s, n]) => `${s} ${n}`)
      .join(' · ')
    void eodhdAccount(0).then((a) =>
      console.log(`[eodhd] last hour ${hour.total} calls${top ? ` (${top})` : ''} · today ${meterToday().total} counted here${a ? `, EODHD says ${a.used}/${a.limit + a.extra}` : ''}`),
    )
    hour = { total: 0, bySource: {} }
  }, 3600_000).unref?.()
  // Keep the pressure reading fresh for the quote cache.
  setInterval(() => void eodhdAccount(0), 5 * 60_000).unref?.()
}
