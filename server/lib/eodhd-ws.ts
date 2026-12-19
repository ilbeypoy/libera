import WebSocket from 'ws'
import { onEodhdKey } from './keys'
import { env, hasEodhd } from '../env'
import type { OhlcBar } from '../../shared/types'

/**
 * Real-time US price bridge over the EODHD WebSocket. One persistent socket per
 * process subscribes to the union of symbols the clients ask for; the latest
 * trade per symbol is cached in memory and served by /api/market/live. The WS
 * stream carries pre-market + after-hours trades too (each tick has a market
 * status). US-only — EODHD's real-time WS doesn't cover other exchanges.
 *
 * Everything degrades gracefully: if the socket can't connect, getLive() just
 * returns null and the app falls back to the delayed REST quote.
 */
export interface LiveTick {
  price: number
  time: number
  status: string // 'open' | 'closed' | 'extended hours'
}

const wsUrl = () => `wss://ws.eodhistoricaldata.com/ws/us?api_token=${env.EODHD_API_KEY}`
const MAX_SYMBOLS = 48 // EODHD caps ~50 per socket
const IDLE_MS = 5 * 60 * 1000

const latest = new Map<string, LiveTick>() // keyed by bare symbol (AAPL)
// Real-time 1-minute bars accumulated from the trade stream (regular + extended hours).
// EODHD's REST /intraday gives no pre/after-market bars, so this is how the chart shows the
// live extended-hours session. Keyed by bare symbol → minute-start (epoch SECONDS) → bar.
const liveBars = new Map<string, Map<number, OhlcBar>>()
const BAR_CAP = 4 * 16 * 60 // four whole trading days (04:00–20:00) of 1m bars per symbol
const subscribed = new Set<string>()
let ws: WebSocket | null = null
let open = false
let reconnectTimer: ReturnType<typeof setTimeout> | null = null
let lastAccess = 0

const bare = (sym: string) => sym.replace(/\.US$/i, '').toUpperCase()

function send(action: 'subscribe' | 'unsubscribe', symbols: string[]) {
  if (open && ws && symbols.length) {
    ws.send(JSON.stringify({ action, symbols: symbols.join(',') }))
  }
}

// Another key: the socket made with the old one is closed (the next subscription opens one with the new key).
onEodhdKey(() => {
  try {
    ws?.close()
  } catch {
    /* already gone */
  }
  if (subscribed.size) setTimeout(() => connect(), 1500)
})

function connect() {
  if (ws || !hasEodhd) return
  try {
    ws = new WebSocket(wsUrl())
  } catch {
    ws = null
    return
  }
  ws.on('open', () => {
    open = true
    console.log('[ws] EODHD real-time connected')
    if (subscribed.size) send('subscribe', [...subscribed])
  })
  ws.on('message', (data) => {
    let msg: { s?: string; p?: number; t?: number; ms?: string; v?: number }
    try {
      msg = JSON.parse(data.toString())
    } catch {
      return
    }
    if (msg.s && typeof msg.p === 'number') {
      const sym = String(msg.s).toUpperCase()
      const timeMs = msg.t ?? Date.now()
      latest.set(sym, { price: msg.p, time: timeMs, status: msg.ms ?? '' })
      recordTick(sym, msg.p, timeMs, typeof msg.v === 'number' && msg.v > 0 ? msg.v : 0)
    }
  })
  const drop = () => {
    open = false
    ws = null
    if (!reconnectTimer && subscribed.size) {
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null
        connect()
      }, 3000)
    }
  }
  ws.on('close', drop)
  ws.on('error', (err: Error) => {
    console.error('[ws] error:', err.message)
    try {
      ws?.close()
    } catch {
      drop()
    }
  })
}

/** Ask the bridge to track these symbols (US only). Connects lazily. */
export function ensureSubscribed(symbols: string[]): void {
  if (!hasEodhd) return
  lastAccess = Date.now()
  const fresh: string[] = []
  for (const sym of symbols) {
    const b = bare(sym)
    if (!b || subscribed.has(b)) continue
    if (subscribed.size >= MAX_SYMBOLS) break
    subscribed.add(b)
    fresh.push(b)
  }
  if (!ws) connect()
  else if (open && fresh.length) send('subscribe', fresh)
}

export function getLive(fullSymbol: string): LiveTick | null {
  if (!/\.US$/i.test(fullSymbol)) return null
  lastAccess = Date.now()
  return latest.get(bare(fullSymbol)) ?? null
}

/** Fold a trade into this symbol's current 1-minute bar (open kept; high/low/close updated). */
function recordTick(sym: string, price: number, timeMs: number, size = 0) {
  const minute = Math.floor(timeMs / 60000) * 60 // minute start, epoch SECONDS
  let m = liveBars.get(sym)
  if (!m) {
    m = new Map()
    liveBars.set(sym, m)
  }
  const b = m.get(minute)
  if (!b) {
    m.set(minute, { time: minute, open: price, high: price, low: price, close: price, volume: size })
    if (m.size > BAR_CAP) {
      let oldest = Infinity
      for (const k of m.keys()) if (k < oldest) oldest = k
      m.delete(oldest)
    }
  } else {
    if (price > b.high) b.high = price
    if (price < b.low) b.low = price
    b.close = price
    b.volume = (b.volume ?? 0) + size
  }
}

/** Real-time 1m bars (regular + extended hours) accumulated from the WS for this symbol. */
export function getLiveBars(fullSymbol: string): OhlcBar[] {
  if (!/\.US$/i.test(fullSymbol)) return []
  lastAccess = Date.now()
  const m = liveBars.get(bare(fullSymbol))
  if (!m) return []
  return [...m.values()].sort((a, b) => Number(a.time) - Number(b.time))
}

// close the idle socket so we don't hold a connection open forever
setInterval(() => {
  if (ws && Date.now() - lastAccess > IDLE_MS) {
    try {
      ws.close()
    } catch {
      /* ignore */
    }
    ws = null
    open = false
    subscribed.clear()
  }
}, 60_000).unref?.()

/** The day's tape is being kept: the socket stays up although nobody is looking. */
export function keepFeed(): void {
  lastAccess = Date.now()
}

/** Every minute recorded so far, by symbol — for keeping on disk. */
export function dumpLiveBars(): Record<string, OhlcBar[]> {
  const out: Record<string, OhlcBar[]> = {}
  for (const [sym, m] of liveBars) out[sym] = [...m.values()].sort((a, b) => Number(a.time) - Number(b.time))
  return out
}

/** Minutes kept from before (a restart): put back where the feed has nothing of its own for that minute. */
export function loadLiveBars(kept: Record<string, OhlcBar[]>): number {
  let n = 0
  for (const [sym, bars] of Object.entries(kept)) {
    let m = liveBars.get(sym)
    if (!m) liveBars.set(sym, (m = new Map()))
    for (const b of bars) {
      const t = Number(b.time)
      if (!Number.isFinite(t) || m.has(t)) continue
      m.set(t, { time: t, open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume ?? 0 })
      n++
    }
  }
  return n
}
