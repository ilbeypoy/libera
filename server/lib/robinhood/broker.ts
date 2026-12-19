/**
 * Robinhood as a broker for the worker engine and the order desk — the same surface as the IBKR
 * client (server/lib/ibkr/client.ts), on top of Robinhood's Trading MCP (server/lib/robinhood/link.ts).
 *
 * Robinhood takes four plain equity orders (market, limit, stop, stop-limit) and has no brackets,
 * no OCO, no trailing stop, no order conditions and no order modification. Everything the engine
 * sends in IBKR's vocabulary is therefore kept in a SYNTHETIC order book here and worked onto
 * Robinhood by a reconciler:
 *
 *  - every synthetic order has at most ONE real Robinhood order ("leg") at a time; each pass the
 *    reconciler computes what should be resting at Robinhood now and cancels / places to get there
 *    (a modify is a cancel + a new order);
 *  - bracket children wait for their parent's fill; one filled sibling cancels the others;
 *  - exits that share the same shares cannot both rest at Robinhood (the shares are held by one
 *    sell order). THE STOP RESTS AT ROBINHOOD — so a position stays protected when this server is
 *    down — and the target is watched here on live quotes; when the price reaches it, the stop is
 *    swapped for the limit, and swapped back if the limit does not fill;
 *  - trailing stops, adjusted stops (insurance), market/limit-if-touched, market-on-close, order
 *    conditions and good-till-date are run here on Robinhood's real-time quotes.
 *
 * Fills come from polling the legs (Robinhood pushes nothing): a leg near its price or just
 * placed is read every second, a far resting stop every few seconds. The book is persisted before
 * anything is sent, and a leg is placed under a stored idempotency key, so a restart continues
 * exactly where it stopped.
 */
import { EventEmitter } from 'node:events'
import { randomUUID } from 'node:crypto'
import type { Bar as IbBar, Contract, Order, OrderCondition, OrderState } from '@stoqey/ib'
import * as db from '../../db'
import { pool } from '../pg'
import { marketHours, zonedParts } from '../../../shared/schedule'
import { RobinhoodError, robinhoodCall } from './link'
import type { ExecEvent, LiveOrder, OrderErrorEvent, Quote, ResolvedContract } from '../ibkr/client'
import type { ApiConnection, BrokerExecution, BrokerOrder, BrokerPosition, BrokerSummary, PlaceOrderRequest } from '../../../shared/broker'
import type { BrokerPreview, Instrument, NativeCondition } from '../../../shared/worker'

/** Synthetic order ids live far above IBKR's (≥ 10,000,000), so an id tells its broker. */
export const RH_ORDER_ID_FLOOR = 500_000_000
/** Synthetic contract ids (Robinhood has none) live above every IBKR conId. */
export const RH_CONID_FLOOR = 1_500_000_000
/** Orders carry the app's own client id, like the IBKR session's (the engine filters on it). */
const CLIENT_ID = Number(process.env.IBKR_CLIENT_ID ?? 0) || 0
const ET = 'America/New_York'

const FINAL = new Set(['Filled', 'Cancelled', 'ApiCancelled', 'Inactive'])
const RH_FINAL = new Set(['filled', 'cancelled', 'rejected', 'failed', 'voided', 'partially_filled_rest_cancelled', 'locate_failed'])
const RH_REJECTED = new Set(['rejected', 'failed', 'voided', 'locate_failed'])

/** Timings (ms). Tests shorten them through __setRobinhoodTimings. */
const T = {
  tick: 1_000,
  quoteHot: 1_000,
  quoteIdle: 15_000,
  legHot: 1_000,
  legCold: 8_000,
  account: 15_000,
  /** Someone has the portfolio open: accounts and quotes are read this often. */
  accountView: 10_000,
  quoteView: 2_000,
  orders: 30_000,
  ordersDeep: 600_000,
  dayStats: 30_000,
  /** A target swapped in for the stop gets this long to fill before the stop goes back. */
  swapBack: 15_000,
  /** After a swap ended without a fill, the target waits this long before it may swap again. */
  swapCooldown: 5_000,
  /** A trailing stop's resting order is re-placed at most this often. */
  trailReplace: 15_000,
  placeRetry: 2_000,
  keepFinal: 36 * 3600_000,
}
export function __setRobinhoodTimings(patch: Partial<typeof T>): void {
  Object.assign(T, patch)
}

type RhCall = (tool: string, args: Record<string, unknown>, userId: string) => Promise<any>
let callOverride: RhCall | null = null
/** Test hook: route every Robinhood tool call through `f` (returns the reply's `data`; it is told whose book asks); null restores the MCP. */
export function __setRobinhoodCall(f: RhCall | null): void {
  callOverride = f
}
let clockOverride: (() => number) | null = null
/** Test hook: the broker's clock. */
export function __setRobinhoodClock(f: (() => number) | null): void {
  clockOverride = f
}
const nowMs = () => (clockOverride ? clockOverride() : Date.now())

const num = (v: unknown): number | null => {
  if (v == null || v === '') return null
  const n = typeof v === 'number' ? v : Number(v)
  return Number.isFinite(n) ? n : null
}
const pos = (v: unknown): number | null => {
  const n = num(v)
  return n != null && n > 0 ? n : null
}
const set = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n > 0 && n < 1e300
/** Robinhood's price grid: cents from $1, four decimals below. */
const px = (p: number) => (p >= 1 ? p.toFixed(2) : p.toFixed(4))
const toTick = (p: number) => Number(px(p))
const qtyText = (q: number) => (Number.isInteger(q) ? String(q) : q.toFixed(6).replace(/0+$/, '').replace(/\.$/, ''))
const EPS = 1e-9

function fnv(s: string): number {
  let h = 0x811c9dc5
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h
}
/** A stable synthetic contract id for a symbol (stock or index). */
export const rhConId = (symbol: string, secType: 'STK' | 'IND' = 'STK') => RH_CONID_FLOOR + (fnv(`${secType}:${symbol.toUpperCase()}`) % 400_000_000)

/* ── the market clock ────────────────────────────────────────────────── */

type Phase = 'pre' | 'rth' | 'post' | 'night'
interface Clock {
  phase: Phase
  date: string
  /** Seconds since midnight ET. */
  sec: number
  /** Regular close of today's session (seconds since midnight ET), null on a closed day. */
  close: number | null
  session: boolean
}
function clock(ms: number): Clock {
  const p = zonedParts(ms, ET)
  const h = marketHours(p.date)
  if (!h) return { phase: 'night', date: p.date, sec: p.sec, close: null, session: false }
  const phase: Phase = p.sec < h.premarket ? 'night' : p.sec < h.open ? 'pre' : p.sec < h.close ? 'rth' : p.sec < h.afterhours ? 'post' : 'night'
  return { phase, date: p.date, sec: p.sec, close: h.close, session: true }
}
/** "2026-10-02 15:30" (ET) → epoch ms. */
function etToMs(s: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?/.exec(s)
  if (!m) return NaN
  const guess = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] ?? 0))
  // New York is UTC−4 or −5: try both and keep the one that reads back as the same wall time.
  for (const off of [4, 5]) {
    const t = guess + off * 3600_000
    const p = zonedParts(t, ET)
    if (p.date === `${m[1]}-${m[2]}-${m[3]}` && Math.floor(p.sec / 60) === +m[4] * 60 + +m[5]) return t
  }
  return guess + 5 * 3600_000
}
/** IBKR's "20261002 15:30:00 US/Eastern" → epoch ms. */
const ibDateToMs = (s: string) => etToMs(`${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)} ${s.slice(9, 17)}`)
const pad = (n: number) => String(n).padStart(2, '0')
/** When a day order created at `born` ends: the close (or the end of after-hours) of its session. */
function dayOrderEnd(born: number, outsideRth: boolean): number {
  for (let i = 0; i < 10; i++) {
    const date = zonedParts(born + i * 86_400_000, ET).date
    const h = marketHours(date)
    if (!h) continue
    const sec = outsideRth ? h.afterhours : h.close
    const end = etToMs(`${date} ${pad(Math.floor(sec / 3600))}:${pad(Math.floor((sec % 3600) / 60))}`)
    if (born < end) return end
  }
  return born + 86_400_000
}
function ibTime(ms: number): string {
  const p = zonedParts(ms, ET)
  return `${p.date.replace(/-/g, '')} ${pad(Math.floor(p.sec / 3600))}:${pad(Math.floor((p.sec % 3600) / 60))}:${pad(p.sec % 60)} US/Eastern`
}

/* ── the synthetic book ──────────────────────────────────────────────── */

interface RhParams {
  side: 'buy' | 'sell'
  type: 'market' | 'limit' | 'stop_market' | 'stop_limit'
  qty: number
  limit: number | null
  stop: number | null
  tif: 'gfd' | 'gtc'
  hours: 'regular_hours' | 'extended_hours'
}
interface Leg {
  refId: string
  id: string | null
  params: RhParams
  state: string
  filled: number
  execs: string[]
  fees: number
  placing: boolean
  attempts: number
  cancelling: boolean
  cancelAt: number
  placedAt: number
  polledAt: number
  /** This leg is a target swapped in for the group's stop. */
  swap: boolean
}
interface Syn {
  id: number
  perm: number
  parentId: number | null
  symbol: string
  conId: number
  order: Order
  qty: number
  filled: number
  avg: number | null
  lastPx: number | null
  status: string
  createdAt: number
  updatedAt: number
  /** Latched: the order's conditions were met. */
  condMet: boolean
  /** Latched: a local trigger fired (stop crossed while not resting, MIT/LIT touched, MOC time). */
  triggered: boolean
  trail: number | null
  trailRest: number | null
  trailRestAt: number
  cancelWanted: boolean
  leg: Leg | null
  execs: ExecEvent[]
  lastError: { code: number; message: string; at: number } | null
  rejects: number
}
/** A condition as the reconciler evaluates it (carried in Order.conditions). */
interface RhCondition {
  rh: true
  kind: 'price' | 'percentChange' | 'volume' | 'time'
  op: '>=' | '<='
  value: number
  at: number
  conId: number
  symbol: string
  secType: 'STK' | 'IND'
  or: boolean
}
interface Watch {
  c: ResolvedContract
  quote: Quote
  listeners: Set<(q: Quote) => void>
  volume: number | null
  day: string | null
}

/** One Robinhood account as the portfolio shows it (the Agentic one, and the read-only others). */
export interface RhAccountView {
  account: string
  nickname: string | null
  /** 'cash' | 'margin' | 'limited_margin' … */
  type: string
  /** 'individual' | 'ira_roth' … */
  kind: string
  agentic: boolean
  isDefault: boolean
  value: number | null
  cash: number | null
  buyingPower: number | null
  /** Value held outside stocks (options, crypto, futures, event contracts, funds, bonds). */
  other: { label: string; value: number }[]
  positions: { symbol: string; conId: number; quantity: number; intraday: number; avgCost: number | null }[]
  /** Orders working at Robinhood itself (for the Agentic account: the ones this app did not place). */
  openOrders: RhOrderView[]
  /** Recent fills, newest first (today's among them). */
  fills: { id: string; at: number; symbol: string; side: 'buy' | 'sell'; shares: number; price: number; agent: string; orderId: string }[]
  updatedAt: number
  ordersAt: number
}
export interface RhOrderView {
  id: string
  symbol: string
  side: 'buy' | 'sell'
  type: 'market' | 'limit' | 'stop_market' | 'stop_limit'
  quantity: number | null
  filled: number
  limit: number | null
  stop: number | null
  tif: string
  state: string
  createdAt: number
  agent: string
}
const RH_OPEN = new Set(['new', 'queued', 'confirmed', 'unconfirmed', 'partially_filled', 'pending_cancelled', 'locating'])

const emptySummary = (): BrokerSummary => ({
  account: null, currency: null, netLiquidation: null, totalCash: null, buyingPower: null,
  availableFunds: null, grossPositionValue: null, excessLiquidity: null, maintMargin: null,
})
const typeOf = (o: Order) => String(o.orderType ?? '').toUpperCase()
const isSell = (o: Order) => String(o.action).toUpperCase() === 'SELL'
const PROTECTIVE = new Set(['STP', 'STP LMT', 'TRAIL', 'TRAIL LIMIT'])

class RobinhoodBroker extends EventEmitter {
  connection: ApiConnection = 'disconnected'
  accounts: string[] = []
  lastError: string | null = null
  summary: BrokerSummary = emptySummary()
  pnl = { daily: null as number | null, unrealized: null as number | null, realized: null as number | null }
  positions: BrokerPosition[] = []
  executions: BrokerExecution[] = []
  updatedAt = 0
  /** The user whose Robinhood link this session runs on (null while stopped). */
  userId: string | null = null

  /** One book per user: `owner` never changes. */
  constructor(readonly owner: string) {
    super()
    this.setMaxListeners(100)
  }

  /** Every user's order events also go out on one hub, with the owner as the last argument — the engine and the desk listen there. */
  override emit(event: string | symbol, ...args: unknown[]): boolean {
    const r = super.emit(event, ...args)
    if (typeof event === 'string' && HUB_EVENTS.has(event)) robinhoodHub.emit(event, ...args, this.owner)
    return r
  }

  private book = new Map<number, Syn>()
  private watches = new Map<number, Watch>()
  private indexIds = new Map<string, string>()
  private contracts = new Map<string, ResolvedContract>()
  private swaps = new Map<string, { tpId: number; since: number }>()
  private swapCooldown = new Map<number, number>()
  private timer: NodeJS.Timeout | null = null
  private busy = false
  private kicked = false
  private emitTimer: NodeJS.Timeout | null = null
  private idChain: Promise<unknown> = Promise.resolve()
  private nextPerm = 1
  private lastQuotes = 0
  private lastAccount = 0
  private lastDayStats = 0
  private lastConnectTry = 0
  private backoffUntil = 0
  private dayStart: { date: string; value: number } | null = null
  private loaded = false
  private roster: { account: string; nickname: string | null; type: string; kind: string; agentic: boolean; isDefault: boolean }[] = []
  private viewMap = new Map<string, RhAccountView>()
  private viewers = 0
  private extra = new Map<string, number>() // symbols the portfolio asked a price for → when
  private ordersDeepAt = new Map<string, number>()

  get isPaper(): boolean {
    return false
  }
  get primaryAccount(): string | null {
    return this.accounts[0] ?? null
  }
  get tradingBlockedReason(): string | null {
    if (process.env.ROBINHOOD_TRADING === '0') return 'Robinhood trading is disabled on this server'
    if (this.connection !== 'connected') return 'Robinhood is not connected'
    if (!this.primaryAccount) return 'Robinhood has no Agentic account for this app — open one at Robinhood first'
    return null
  }

  /** Working synthetic orders, for the UI. */
  get orders(): BrokerOrder[] {
    return [...this.book.values()]
      .filter((s) => !FINAL.has(s.status))
      .map((s) => ({
        orderId: s.id,
        permId: s.perm,
        symbol: s.symbol,
        action: String(s.order.action ?? ''),
        orderType: typeOf(s.order),
        quantity: s.qty,
        limitPrice: set(s.order.lmtPrice) ? s.order.lmtPrice : null,
        stopPrice: typeOf(s.order).startsWith('TRAIL') ? s.trail : set(s.order.auxPrice) ? s.order.auxPrice : null,
        tif: s.order.tif ? String(s.order.tif) : null,
        status: s.status,
        filled: s.filled,
        remaining: Math.max(0, s.qty - s.filled),
        avgFillPrice: s.avg,
        orderRef: s.order.orderRef ?? null,
        clientId: CLIENT_ID,
        workerId: null,
      }))
      .sort((a, b) => b.orderId - a.orderId)
  }

  private changed(): void {
    this.updatedAt = Date.now()
    if (this.emitTimer) return
    this.emitTimer = setTimeout(() => {
      this.emitTimer = null
      this.emit('change')
    }, 250)
    this.emitTimer.unref?.()
  }

  private async call(tool: string, args: Record<string, unknown> = {}): Promise<any> {
    if (callOverride) return callOverride(tool, args, this.owner)
    if (!this.userId) throw new RobinhoodError('Robinhood is not connected', 'not_connected')
    const r = await robinhoodCall(this.userId, tool, args)
    try {
      const j = JSON.parse(r.text) as { data?: unknown }
      return j.data ?? j
    } catch {
      throw new RobinhoodError(`Robinhood sent an unreadable answer to ${tool}`, 'mcp_failed')
    }
  }

  /* ── session ───────────────────────────────────────────────────────── */

  /** Idempotent: run this broker on `userId`'s Robinhood link. */
  start(userId: string = this.owner): void {
    if (userId !== this.owner) throw new Error('a Robinhood book runs on its owner’s link only')
    if (this.userId === userId && this.timer) return
    this.stop()
    this.userId = userId
    this.connection = 'connecting'
    this.lastConnectTry = 0
    this.timer = setInterval(() => void this.pump(), T.tick)
    this.timer.unref?.()
    void this.pump()
    this.changed()
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    const was = this.connection
    this.connection = 'disconnected'
    this.accounts = []
    this.userId = null
    this.loaded = false
    this.book.clear()
    this.summary = emptySummary()
    this.positions = []
    this.pnl = { daily: null, unrealized: null, realized: null }
    this.roster = []
    this.viewMap.clear()
    if (was === 'connected') this.emit('disconnected')
    this.changed()
  }

  private async connect(now: number): Promise<void> {
    if (now - this.lastConnectTry < 10_000) return
    this.lastConnectTry = now
    try {
      if (!this.loaded) await this.loadBook()
      const data = await this.call('get_accounts')
      const list = (data?.accounts ?? []) as { account_number?: string; agentic_allowed?: boolean; state?: string; deactivated?: boolean }[]
      const agentic = list.filter((a) => a.agentic_allowed && !a.deactivated && a.account_number).map((a) => String(a.account_number))
      this.roster = (list as Record<string, unknown>[])
        .filter((a) => a.account_number && !a.deactivated && !a.permanently_deactivated && (a.state == null || a.state === 'active'))
        .map((a) => ({
          account: String(a.account_number),
          nickname: a.nickname ? String(a.nickname) : null,
          type: String(a.type ?? ''),
          kind: String(a.brokerage_account_type ?? 'individual'),
          agentic: !!a.agentic_allowed,
          isDefault: !!a.is_default,
        }))
      for (const k of [...this.viewMap.keys()]) if (!this.roster.some((r) => r.account === k)) this.viewMap.delete(k)
      this.accounts = agentic
      this.lastError = agentic.length ? null : 'Robinhood has no Agentic account for this app'
      this.connection = 'connected'
      this.lastAccount = 0
      console.log(`[robinhood] connected (${agentic.length} agentic account(s), ${this.book.size} order(s) in the book)`)
      await this.pollAccount(now).catch(() => {})
      this.emit('connected')
    } catch (e) {
      this.lastError = e instanceof Error ? e.message.slice(0, 300) : String(e)
      this.connection = e instanceof RobinhoodError && (e.code === 'needs_login' || e.code === 'not_connected') ? 'disconnected' : 'connecting'
    }
    this.changed()
  }

  /* ── persistence ───────────────────────────────────────────────────── */

  private async loadBook(): Promise<void> {
    const rows = await pool.query('SELECT state FROM rh_orders WHERE user_id = $1 AND (final = 0 OR updated_at > $2)', [this.userId, Date.now() - T.keepFinal])
    this.book.clear()
    for (const r of rows.rows as { state: Syn | string }[]) {
      const s = (typeof r.state === 'string' ? JSON.parse(r.state) : r.state) as Syn
      this.book.set(s.id, s)
      orderOwner.set(s.id, this.owner)
      this.nextPerm = Math.max(this.nextPerm, s.perm + 1)
    }
    const ds = await pool.query("SELECT v FROM rh_meta WHERE k = $1", [`day_start:${this.userId}`])
    this.dayStart = ds.rows[0]?.v ? (JSON.parse(ds.rows[0].v) as typeof this.dayStart) : null
    this.loaded = true
  }

  private async save(s: Syn): Promise<void> {
    s.updatedAt = Date.now()
    await pool.query(
      `INSERT INTO rh_orders (order_id, user_id, state, final, updated_at) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (order_id) DO UPDATE SET state = EXCLUDED.state, final = EXCLUDED.final, updated_at = EXCLUDED.updated_at`,
      [s.id, this.userId, JSON.stringify(s), FINAL.has(s.status) ? 1 : 0, s.updatedAt],
    )
  }

  /** Reserve `n` consecutive order ids (persisted — never reused, even across restarts). */
  allocateOrderIds(n: number): Promise<number> {
    const run = async () => {
      const r = await pool.query(
        `INSERT INTO rh_meta (k, v) VALUES ('next_order_id', $1)
         ON CONFLICT (k) DO UPDATE SET v = (rh_meta.v::bigint + $2)::text RETURNING v`,
        [String(RH_ORDER_ID_FLOOR + n), n],
      )
      const first = Number(r.rows[0].v) - n
      // Ids come from one counter shared by every user: an id names its owner.
      for (let i = 0; i < n; i++) orderOwner.set(first + i, this.owner)
      return first
    }
    const p = this.idChain.then(run, run)
    this.idChain = p.catch(() => {})
    return p
  }

  /* ── events ────────────────────────────────────────────────────────── */

  private live(s: Syn): LiveOrder {
    const order: Order = { ...s.order, orderId: s.id, permId: s.perm, clientId: CLIENT_ID }
    if (typeOf(s.order).startsWith('TRAIL') && s.trail != null) order.trailStopPrice = s.trail
    return {
      orderId: s.id,
      permId: s.perm,
      parentId: s.parentId,
      clientId: CLIENT_ID,
      account: this.primaryAccount,
      contract: { conId: s.conId, symbol: s.symbol, secType: 'STK', exchange: 'SMART', currency: 'USD' } as Contract,
      order,
      status: s.status,
      filled: s.filled,
      remaining: Math.max(0, s.qty - s.filled),
      avgFillPrice: s.avg,
      lastFillPrice: s.lastPx,
      whyHeld: null,
      warning: null,
      lastError: s.lastError,
      updatedAt: s.updatedAt,
    }
  }
  private emitOrder(s: Syn): void {
    const lo = this.live(s)
    setImmediate(() => this.emit('order', lo))
    this.changed()
  }
  private emitError(s: Syn, code: number, message: string): void {
    s.lastError = { code, message: message.slice(0, 400), at: Date.now() }
    const e: OrderErrorEvent = { orderId: s.id, code, message: message.slice(0, 400) }
    setImmediate(() => this.emit('orderError', e))
  }

  liveOrder(orderId: number): LiveOrder | null {
    const s = this.book.get(orderId)
    return s ? this.live(s) : null
  }

  /* ── order primitives ──────────────────────────────────────────────── */

  private requireTrading(): void {
    const blocked = this.tradingBlockedReason
    if (blocked) throw new Error(blocked)
  }

  /** Take a new order into the book (under a pre-allocated id). It is worked by the next pass. */
  submit(orderId: number, contract: Contract, order: Order): void {
    this.requireTrading()
    const symbol = String(contract.symbol ?? '').toUpperCase()
    const qty = Number(order.totalQuantity ?? 0)
    const now = Date.now()
    const s: Syn = {
      id: orderId,
      perm: this.nextPerm++,
      parentId: order.parentId || null,
      symbol,
      conId: rhConId(symbol),
      order: { ...order },
      qty,
      filled: 0,
      avg: null,
      lastPx: null,
      status: order.parentId || order.conditions?.length ? 'PreSubmitted' : 'Submitted',
      createdAt: nowMs(), // the broker's clock: a day order's end is measured on it
      updatedAt: now,
      condMet: !order.conditions?.length,
      triggered: false,
      trail: set(order.trailStopPrice) ? order.trailStopPrice : null,
      trailRest: null,
      trailRestAt: 0,
      cancelWanted: false,
      leg: null,
      execs: [],
      lastError: null,
      rejects: 0,
    }
    this.book.set(orderId, s)
    this.ensureWatch({ conId: s.conId, symbol, secType: 'STK', exchange: 'SMART', primaryExchange: null, currency: 'USD', longName: null, minTick: 0.01 })
    if (order.whatIf) return
    void this.save(s).then(() => {
      this.emitOrder(s)
      this.kick()
    })
  }

  /** Change a working order: its fields are patched here and the reconciler re-places its leg. */
  modify(orderId: number, patch: Partial<Order>, _opts: { dropParent?: boolean } = {}): void {
    this.requireTrading()
    const s = this.book.get(orderId)
    if (!s) throw new Error(`order ${orderId} is unknown to this session`)
    if (FINAL.has(s.status)) throw new Error(`order ${orderId} is already ${s.status.toLowerCase()}`)
    s.order = { ...s.order, ...patch }
    if (patch.totalQuantity != null) s.qty = Number(patch.totalQuantity)
    if (set(patch.trailStopPrice)) s.trail = patch.trailStopPrice
    // A new stop level starts fresh: an old local trigger no longer applies.
    if (patch.auxPrice != null || patch.lmtPrice != null) s.triggered = false
    void this.save(s).then(() => {
      this.emitOrder(s)
      this.kick()
    })
  }

  cancel(orderId: number): void {
    if (this.connection !== 'connected') throw new Error('Robinhood is not connected')
    const s = this.book.get(orderId)
    if (!s || FINAL.has(s.status)) return
    s.cancelWanted = true
    if (s.leg && !RH_FINAL.has(s.leg.state)) s.status = 'PendingCancel'
    void this.save(s).then(() => this.kick())
  }
  cancelOrder(orderId: number): void {
    this.cancel(orderId)
  }

  /** Robinhood needs no history fetch: the book itself survives restarts. */
  async fetchCompletedOrders(): Promise<{ contract: Contract; order: Order; orderState: OrderState }[]> {
    return []
  }

  /** Recent fills flow back through the 'execution' event (the engine de-duplicates them). */
  async replayExecutions(): Promise<number> {
    let n = 0
    for (const s of this.book.values())
      for (const e of s.execs) {
        n++
        setImmediate(() => this.emit('execution', e))
      }
    return n
  }

  /** Robinhood's own pre-trade check of an order (nothing is placed). Commissions are zero. */
  async preview(contract: Contract, order: Order): Promise<BrokerPreview> {
    this.requireTrading()
    const t = typeOf(order)
    const type = t === 'LMT' ? 'limit' : t === 'STP' ? 'stop_market' : t === 'STP LMT' ? 'stop_limit' : 'market'
    const args: Record<string, unknown> = {
      account_number: this.primaryAccount,
      symbol: String(contract.symbol ?? '').toUpperCase(),
      side: isSell(order) ? 'sell' : 'buy',
      type,
      quantity: qtyText(Number(order.totalQuantity ?? 0)),
      time_in_force: String(order.tif) === 'DAY' ? 'gfd' : 'gtc',
    }
    if (type === 'limit' || type === 'stop_limit') args.limit_price = px(Number(order.lmtPrice))
    if (type === 'stop_market' || type === 'stop_limit') args.stop_price = px(Number(order.auxPrice))
    if (order.outsideRth && type === 'limit') args.market_hours = 'extended_hours'
    const data = await this.call('review_equity_order', args)
    const checks = (data?.order_checks ?? {}) as Record<string, unknown>
    let warning: string | null = null
    if (checks && Object.keys(checks).length) {
      const kind = String(checks.alertType ?? checks.alert_type ?? 'ALERT')
      const details = Object.entries(checks).find(([k]) => /alert_?details$/i.test(k))?.[1] as Record<string, unknown> | undefined
      const deposit = (details?.depositAmount ?? details?.deposit_amount) as { amount?: string } | undefined
      const text =
        /NOT_ENOUGH_BP|INSUFFICIENT/i.test(kind) && deposit?.amount
          ? `not enough buying power — $${Number(deposit.amount).toFixed(2)} more is needed in the Agentic account`
          : `${kind.replace(/_/g, ' ').toLowerCase()}${details ? ` (${JSON.stringify(details).slice(0, 240)})` : ''}`
      // An alert that means the order cannot be placed blocks the card; anything else is shown on it.
      if (/NOT_ENOUGH|INSUFFICIENT|HALT|RESTRICT|NOT_TRADABLE|UNTRADABLE|CLOSED_ACCOUNT/i.test(kind)) throw new Error(text)
      warning = `Robinhood: ${text}`
    }
    return { commission: 0, minCommission: 0, maxCommission: 0, initMarginChange: null, maintMarginChange: null, equityWithLoanAfter: null, warning }
  }

  /** Validate + place a single manual order from the Portfolio ticket. */
  async placeOrder(req: PlaceOrderRequest): Promise<number> {
    this.requireTrading()
    const symbol = String(req.symbol ?? '').trim().toUpperCase().replace(/\.US$/, '')
    if (!/^[A-Z][A-Z0-9.\-]{0,11}$/.test(symbol)) throw new Error('Invalid symbol')
    if (req.action !== 'BUY' && req.action !== 'SELL') throw new Error('Invalid side')
    const qty = Math.floor(Number(req.quantity))
    if (!(qty > 0 && qty <= 100_000)) throw new Error('Quantity must be a whole number between 1 and 100000')
    if (!['MKT', 'LMT', 'STP', 'STP LMT'].includes(req.orderType)) throw new Error('Invalid order type')
    const needsLimit = req.orderType === 'LMT' || req.orderType === 'STP LMT'
    const needsStop = req.orderType === 'STP' || req.orderType === 'STP LMT'
    if (needsLimit && !(Number(req.limitPrice) > 0)) throw new Error('Limit price required')
    if (needsStop && !(Number(req.stopPrice) > 0)) throw new Error('Stop price required')
    if (req.tif !== 'DAY' && req.tif !== 'GTC') throw new Error('Invalid time-in-force')
    if (req.outsideRth && req.orderType !== 'LMT') throw new Error('Only limit orders run outside regular hours at Robinhood')
    const id = await this.allocateOrderIds(1)
    this.submit(id, { symbol, secType: 'STK', exchange: 'SMART', currency: 'USD' } as Contract, {
      action: req.action,
      orderType: req.orderType,
      totalQuantity: qty,
      lmtPrice: needsLimit ? Number(req.limitPrice) : undefined,
      auxPrice: needsStop ? Number(req.stopPrice) : undefined,
      tif: req.tif,
      outsideRth: !!req.outsideRth,
      transmit: true,
      orderRef: 'libera',
      account: this.primaryAccount ?? undefined,
    } as Order)
    return id
  }

  /* ── contracts + market data ───────────────────────────────────────── */

  async resolveContract(inst: Instrument): Promise<ResolvedContract> {
    if (this.connection !== 'connected') throw new Error('Robinhood is not connected')
    const secType = inst.secType ?? 'STK'
    const symbol = inst.symbol.toUpperCase()
    const k = `${secType}:${symbol}`
    const hit = this.contracts.get(k)
    if (hit) return hit
    let r: ResolvedContract
    if (secType === 'IND') {
      const data = await this.call('get_indexes', { symbols: symbol })
      const row = ((data?.indexes ?? []) as { id?: string; symbol?: string; name?: string }[]).find((x) => String(x.symbol).toUpperCase() === symbol)
      if (!row?.id) throw new Error(`Robinhood has no index "${symbol}"`)
      this.indexIds.set(symbol, row.id)
      r = { conId: rhConId(symbol, 'IND'), symbol, secType: 'IND', exchange: inst.exchange ?? '', primaryExchange: null, currency: 'USD', longName: row.name ?? null, minTick: null }
    } else {
      const data = await this.call('get_equity_tradability', { account_number: this.primaryAccount, symbols: [symbol] })
      const row = ((data?.results ?? []) as { symbol?: string; name?: string; simple_name?: string; tradeable?: boolean; state?: string }[]).find(
        (x) => String(x.symbol).toUpperCase() === symbol,
      )
      if (!row) throw new Error(`Robinhood has no US stock "${symbol}"`)
      if (row.tradeable === false || (row.state && row.state !== 'active')) throw new Error(`${symbol} cannot be traded at Robinhood right now`)
      r = { conId: rhConId(symbol), symbol, secType: 'STK', exchange: 'SMART', primaryExchange: null, currency: 'USD', longName: row.name ?? row.simple_name ?? null, minTick: 0.01 }
    }
    this.contracts.set(k, r)
    return r
  }

  /** Regular-hours bars in IBKR's shape: daily bars dated YYYYMMDD, intraday stamped in epoch seconds. */
  async historicalBars(c: ResolvedContract, size: '5m' | '15m' | '1h' | '1d', duration: string): Promise<IbBar[]> {
    if (this.connection !== 'connected') throw new Error('Robinhood is not connected')
    const m = /^(\d+)\s*([SDWMY])$/i.exec(duration.trim())
    const span = m ? Number(m[1]) * { S: 1_000, D: 86_400_000, W: 7 * 86_400_000, M: 31 * 86_400_000, Y: 366 * 86_400_000 }[m[2].toUpperCase() as 'S'] : 31 * 86_400_000
    const interval = size === '1d' ? 'day' : size === '1h' ? 'hour' : '5minute'
    const data = await this.call('get_equity_historicals', {
      symbols: [c.symbol],
      start_time: new Date(Date.now() - span).toISOString().replace(/\.\d+Z$/, 'Z'),
      interval,
      bounds: 'regular',
    })
    const rows = (((data?.results ?? []) as { symbol?: string; bars?: unknown[] }[]).find((x) => String(x.symbol).toUpperCase() === c.symbol)?.bars ?? []) as {
      begins_at: string
      open_price: string
      close_price: string
      high_price: string
      low_price: string
      volume?: number
      interpolated?: boolean
    }[]
    let bars = rows
      .filter((b) => !b.interpolated)
      .map((b) => ({ t: Date.parse(b.begins_at), open: Number(b.open_price), high: Number(b.high_price), low: Number(b.low_price), close: Number(b.close_price), volume: Number(b.volume ?? 0) }))
      .filter((b) => Number.isFinite(b.t) && Number.isFinite(b.close))
    if (size === '15m') {
      // Robinhood has no 15-minute bar: build it from three 5-minute bars.
      const by = new Map<number, typeof bars>()
      for (const b of bars) {
        const k = Math.floor(b.t / 900_000) * 900_000
        by.set(k, [...(by.get(k) ?? []), b])
      }
      bars = [...by.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([t, g]) => ({ t, open: g[0].open, high: Math.max(...g.map((x) => x.high)), low: Math.min(...g.map((x) => x.low)), close: g[g.length - 1].close, volume: g.reduce((a, x) => a + x.volume, 0) }))
    }
    return bars.map((b) => {
      const wap = (b.high + b.low + b.close) / 3
      const time = size === '1d' ? zonedParts(b.t + 12 * 3600_000, 'UTC').date.replace(/-/g, '') : String(Math.floor(b.t / 1000))
      return { time, open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume, WAP: wap } as IbBar
    })
  }

  /** The regular-hours calendar of the next days, in IBKR's liquidHours format (US/Eastern). */
  liquidHours(_c: ResolvedContract): string | null {
    const out: string[] = []
    const hm = (sec: number) => `${pad(Math.floor(sec / 3600))}${pad(Math.floor((sec % 3600) / 60))}`
    for (let i = 0; i < 8; i++) {
      const date = zonedParts(Date.now() + i * 86_400_000, ET).date
      const d = date.replace(/-/g, '')
      const h = marketHours(date)
      out.push(h ? `${d}:${hm(h.open)}-${d}:${hm(h.close)}` : `${d}:CLOSED`)
    }
    return out.join(';')
  }

  private ensureWatch(c: ResolvedContract): Watch {
    let w = this.watches.get(c.conId)
    if (!w) {
      w = { c, quote: { last: null, bid: null, ask: null, close: null, mode: 'none', at: 0, error: null }, listeners: new Set(), volume: null, day: null }
      this.watches.set(c.conId, w)
      this.lastQuotes = 0 // read it on the next pass
    }
    return w
  }

  /** Quotes for a contract (polled; ref-counted). Returns the unsubscribe function. */
  watchQuote(c: ResolvedContract, onQuote: (q: Quote) => void): () => void {
    const w = this.ensureWatch(c)
    w.listeners.add(onQuote)
    if (w.quote.at) onQuote(w.quote)
    this.kick()
    return () => {
      w.listeners.delete(onQuote)
    }
  }

  /** One quote, waiting briefly for the first read. */
  async snapshotQuote(c: ResolvedContract, waitMs = 4_000): Promise<Quote> {
    const w = this.ensureWatch(c)
    if (w.quote.at && Date.now() - w.quote.at < 3_000) return w.quote
    return new Promise((resolve) => {
      let stop: () => void = () => {}
      const t = setTimeout(() => {
        stop()
        resolve(w.quote.at ? w.quote : { last: null, bid: null, ask: null, close: null, mode: 'none', at: Date.now(), error: 'no data' })
      }, waitMs)
      const since = Date.now()
      stop = this.watchQuote(c, (q) => {
        if (q.at >= since && (q.last != null || q.error)) {
          clearTimeout(t)
          queueMicrotask(stop)
          resolve(q)
        }
      })
    })
  }

  /** The spec's native conditions as this broker evaluates them (carried in Order.conditions). */
  buildConditions(conds: NativeCondition[], logic: 'and' | 'or', resolved: Map<string, ResolvedContract>): OrderCondition[] {
    const out: RhCondition[] = conds.map((c) => {
      if (c.kind === 'execution' || c.kind === 'margin') throw new Error(`Robinhood cannot run a "${c.kind}" condition`)
      if (c.kind === 'time') return { rh: true, kind: 'time', op: c.op, value: 0, at: etToMs(c.at), conId: 0, symbol: '', secType: 'STK', or: logic === 'or' }
      const r = resolved.get(`${c.instrument.secType ?? 'STK'}:${c.instrument.symbol}:${c.instrument.exchange ?? ''}`)
      if (!r) throw new Error(`condition instrument ${c.instrument.symbol} is not resolved`)
      this.ensureWatch(r)
      return { rh: true, kind: c.kind, op: c.op, value: c.value, at: 0, conId: r.conId, symbol: r.symbol, secType: r.secType, or: logic === 'or' }
    })
    return out as unknown as OrderCondition[]
  }

  /* ── the pump ──────────────────────────────────────────────────────── */

  private kick(): void {
    if (this.kicked) return
    this.kicked = true
    setTimeout(() => {
      this.kicked = false
      void this.pump()
    }, 20).unref?.()
  }

  private async pump(): Promise<void> {
    if (this.busy || !this.timer) return
    this.busy = true
    try {
      const now = nowMs()
      if (this.connection !== 'connected') {
        await this.connect(Date.now())
        return
      }
      if (Date.now() < this.backoffUntil) return
      await this.guarded('quotes', () => this.pollQuotes(now))
      await this.guarded('orders', () => this.pollLegs(now))
      await this.guarded('account', () => this.pollAccount(now))
      await this.guarded('book', () => this.reconcile(now))
    } finally {
      this.busy = false
    }
  }

  private async guarded(what: string, fn: () => Promise<void>): Promise<void> {
    try {
      await fn()
    } catch (e) {
      const text = e instanceof Error ? e.message : String(e)
      this.lastError = `${what}: ${text}`.slice(0, 300)
      if (e instanceof RobinhoodError && (e.code === 'needs_login' || e.code === 'not_connected')) {
        // The link is gone: the resting stops stay at Robinhood, everything else waits for a new sign-in.
        this.connection = 'disconnected'
        this.emit('disconnected')
        console.warn('[robinhood] session lost —', text)
      } else if (/\b429\b|rate.?limit|too many/i.test(text)) {
        this.backoffUntil = Date.now() + 15_000
        console.warn('[robinhood] rate limited — pausing 15s')
      }
      this.changed()
    }
  }

  private active(): Syn[] {
    return [...this.book.values()].filter((s) => !FINAL.has(s.status))
  }

  /* ── quotes ────────────────────────────────────────────────────────── */

  private async pollQuotes(now: number): Promise<void> {
    const act = this.active()
    const need = new Set<number>()
    for (const w of this.watches.values()) if (w.listeners.size) need.add(w.c.conId)
    for (const s of act) {
      need.add(s.conId)
      for (const c of (s.order.conditions ?? []) as unknown as RhCondition[]) if (c?.rh && c.conId) need.add(c.conId)
    }
    const hot = need.size > 0
    for (const p of this.positions) if (p.conId != null) need.add(p.conId)
    // Everything the portfolio shows: every account's holdings, and symbols it asked a price for.
    for (const v of this.viewMap.values()) for (const p of v.positions) need.add(p.conId)
    for (const [sym, at] of this.extra) {
      if (Date.now() - at > 10 * 60_000) this.extra.delete(sym)
      else need.add(rhConId(sym))
    }
    const ck = clock(now)
    let every = hot ? T.quoteHot : this.viewers > 0 ? T.quoteView : T.quoteIdle
    if (ck.phase === 'night' && !this.viewers) every = Math.max(every, hot ? 10 * T.quoteHot : 4 * T.quoteIdle)
    if (Date.now() - this.lastQuotes < every) return
    this.lastQuotes = Date.now()
    // Drop watches nobody needs any more.
    for (const [id, w] of this.watches) if (!need.has(id) && !w.listeners.size) this.watches.delete(id)
    const stocks = [...this.watches.values()].filter((w) => w.c.secType === 'STK' && need.has(w.c.conId))
    const indexes = [...this.watches.values()].filter((w) => w.c.secType === 'IND' && need.has(w.c.conId))
    for (let i = 0; i < stocks.length; i += 20) {
      const part = stocks.slice(i, i + 20)
      const data = await this.call('get_equity_quotes', { symbols: part.map((w) => w.c.symbol) })
      const rows = (data?.results ?? []) as { quote?: Record<string, unknown> }[]
      for (const w of part) {
        const q = rows.map((r) => r.quote).find((x) => String(x?.symbol ?? '').toUpperCase() === w.c.symbol)
        if (!q) continue
        const reg = pos(q.last_trade_price)
        const ext = pos(q.last_non_reg_trade_price)
        const last = ck.phase === 'rth' ? reg : (ext ?? reg)
        const day = ck.date
        const fresh = w.day !== day
        const prev = w.quote
        const inRth = ck.phase === 'rth' && last != null
        w.day = day
        w.quote = {
          last,
          bid: pos(q.bid_price),
          ask: pos(q.ask_price),
          close: pos(q.adjusted_previous_close) ?? pos(q.previous_close),
          open: fresh ? (inRth ? last : null) : (prev.open ?? (inRth ? last : null)),
          high: fresh ? (inRth ? last : null) : inRth ? Math.max(prev.high ?? last!, last!) : (prev.high ?? null),
          low: fresh ? (inRth ? last : null) : inRth ? Math.min(prev.low ?? last!, last!) : (prev.low ?? null),
          halted: q.state != null && String(q.state) !== 'active',
          mode: 'live',
          at: Date.now(),
          error: null,
        }
      }
    }
    if (indexes.length) {
      const ids = indexes.map((w) => this.indexIds.get(w.c.symbol)).filter((x): x is string => !!x)
      if (ids.length) {
        const data = await this.call('get_index_quotes', { instrument_ids: ids })
        for (const row of (data?.quotes ?? []) as { symbol?: string; value?: string }[]) {
          const w = indexes.find((x) => x.c.symbol === String(row.symbol).toUpperCase())
          if (w) w.quote = { ...w.quote, last: pos(row.value), mode: 'live', at: Date.now(), error: null }
        }
      }
    }
    // Today's official open / high / low / volume (the quote has none): a slower read.
    if (hot && ck.phase !== 'night' && Date.now() - this.lastDayStats >= T.dayStats) {
      this.lastDayStats = Date.now()
      const listened = stocks.filter((w) => w.listeners.size)
      for (let i = 0; i < listened.length; i += 10) {
        const part = listened.slice(i, i + 10)
        try {
          const data = await this.call('get_equity_fundamentals', { symbols: part.map((w) => w.c.symbol), bounds: 'regular' })
          for (const row of (data?.results ?? []) as Record<string, unknown>[]) {
            const w = part.find((x) => x.c.symbol === String(row.symbol).toUpperCase())
            if (!w || (row.market_date && row.market_date !== ck.date)) continue
            const o = pos(row.open)
            const h = pos(row.high)
            const l = pos(row.low)
            w.volume = num(row.volume)
            w.quote = { ...w.quote, open: o ?? w.quote.open, high: h != null ? Math.max(h, w.quote.high ?? h) : w.quote.high, low: l != null ? Math.min(l, w.quote.low ?? l) : w.quote.low }
          }
        } catch {
          /* the day's range is a refinement; the quotes keep flowing */
        }
      }
    }
    for (const w of this.watches.values()) if (w.quote.at >= this.lastQuotes) for (const l of w.listeners) l(w.quote)
    if (this.viewers > 0) this.changed()
  }

  private quoteOf(conId: number): Quote | null {
    const q = this.watches.get(conId)?.quote
    return q && q.at ? q : null
  }

  /* ── legs ──────────────────────────────────────────────────────────── */

  private legHot(s: Syn, now: number): boolean {
    const leg = s.leg!
    if (leg.cancelling || leg.swap || Date.now() - leg.placedAt < 90_000) return true
    if (leg.params.type === 'market') return true
    const q = this.quoteOf(s.conId)
    const ref = leg.params.stop ?? leg.params.limit
    void now
    return q?.last != null && ref != null && Math.abs(q.last - ref) / q.last < 0.015
  }

  private async pollLegs(now: number): Promise<void> {
    const due = this.active().filter((s) => s.leg?.id && !RH_FINAL.has(s.leg.state) && Date.now() - s.leg.polledAt >= (this.legHot(s, now) ? T.legHot : T.legCold))
    for (let i = 0; i < due.length; i += 4)
      await Promise.all(
        due.slice(i, i + 4).map(async (s) => {
          const leg = s.leg!
          leg.polledAt = Date.now()
          const data = await this.call('get_equity_orders', { account_number: this.primaryAccount, order_id: leg.id })
          const o = ((data?.orders ?? []) as Record<string, unknown>[]).find((x) => x.id === leg.id)
          if (o) await this.applyLeg(s, o)
        }),
      )
  }

  /** Fold Robinhood's view of a leg into its synthetic order: new fills, fees, and its end. */
  private async applyLeg(s: Syn, o: Record<string, unknown>): Promise<void> {
    const leg = s.leg
    if (!leg || (leg.id && o.id !== leg.id)) return
    leg.id ??= String(o.id)
    const state = String(o.state ?? leg.state)
    let dirty = state !== leg.state
    leg.state = state
    const sell = leg.params.side === 'sell'
    const fills: { id: string; shares: number; price: number; fees: number; at: number }[] = []
    for (const x of (o.executions ?? []) as Record<string, unknown>[]) {
      const id = String(x.id ?? '')
      if (!id || leg.execs.includes(id)) continue
      const shares = num(x.quantity) ?? 0
      const price = num(x.price) ?? 0
      if (!(shares > 0 && price > 0)) continue
      fills.push({ id, shares, price, fees: num(x.fees) ?? 0, at: Date.parse(String(x.timestamp ?? '')) || Date.now() })
    }
    const cum = num(o.cumulative_quantity) ?? 0
    const seen = leg.filled + fills.reduce((a, f) => a + f.shares, 0)
    // A filled quantity without its execution rows (the order ended, or Robinhood lists none): book
    // the difference at the order's average price.
    if (cum > seen + EPS && (RH_FINAL.has(state) || !(o.executions as unknown[] | null)?.length)) {
      const price = pos(o.average_price) ?? leg.params.limit ?? leg.params.stop
      if (price != null) fills.push({ id: `${leg.id}:q${Math.round(cum * 1e6)}`, shares: cum - seen, price: toTick(price), fees: 0, at: Date.now() })
    }
    for (const f of fills) {
      leg.execs.push(f.id)
      leg.filled += f.shares
      leg.fees += f.fees
      const cost = (s.avg ?? 0) * s.filled + f.price * f.shares
      s.filled += f.shares
      s.avg = cost / s.filled
      s.lastPx = f.price
      const e: ExecEvent = {
        execId: f.id,
        orderId: s.id,
        permId: s.perm,
        clientId: CLIENT_ID,
        account: this.primaryAccount,
        symbol: s.symbol,
        conId: s.conId,
        side: sell ? 'SLD' : 'BOT',
        shares: f.shares,
        price: f.price,
        cumQty: s.filled,
        avgPrice: s.avg,
        time: ibTime(f.at),
        receivedAt: Date.now(),
      }
      s.execs.push(e)
      this.bookFill(s, sell ? -f.shares : f.shares, f.price)
      this.executions = [{ execId: e.execId, time: e.time, symbol: s.symbol, side: e.side, shares: f.shares, price: f.price, orderId: s.id, permId: s.perm }, ...this.executions].slice(0, 100)
      dirty = true
    }
    const final = RH_FINAL.has(state)
    const rejected = RH_REJECTED.has(state)
    const reason = String(o.reject_reason ?? '') || `Robinhood ${state.replace(/_/g, ' ')} the order`
    if (final) {
      const swap = leg.swap
      const cancelling = leg.cancelling
      s.leg = null
      dirty = true
      this.lastAccount = 0 // positions / buying power moved
      if (s.filled >= s.qty - EPS) s.status = 'Filled'
      else if (state === 'filled') {
        // Its whole shares executed; the fraction of a share left over follows at market (see want()).
      } else if (swap) {
        // A swapped-in target that ended without filling everything: the stop goes back.
        this.endSwap(s, Date.now())
        if (rejected) this.emitError(s, 399, `Robinhood did not take the target order (${reason}) — the stop stays in place`)
      } else if (rejected) {
        s.rejects++
        s.status = 'Inactive'
        this.emitError(s, 201, `Order rejected - reason: ${reason}`)
      } else if (!cancelling && !s.cancelWanted) {
        // Cancelled at Robinhood without us: by hand in the app, or a day order at the close.
        s.status = 'Cancelled'
      }
    }
    if (!dirty) return
    await this.save(s)
    for (const f of fills) {
      const e = s.execs.find((x) => x.execId === f.id)!
      setImmediate(() => {
        this.emit('execution', e)
        // Robinhood charges no commission; the regulatory fees of a sale come with the fill.
        this.emit('commission', { execId: e.execId, commission: f.fees, realizedPNL: null })
      })
    }
    this.emitOrder(s)
  }

  /** A fill moves the position at once (the next account read confirms it): nothing sizes against a stale count. */
  private bookFill(s: Syn, delta: number, price: number): void {
    const account = this.primaryAccount ?? ''
    const p = this.positions.find((x) => x.conId === s.conId)
    if (!p) {
      if (delta > 0) this.positions = [...this.positions, { account, conId: s.conId, symbol: s.symbol, secType: 'STK', currency: 'USD', quantity: delta, avgCost: price, marketPrice: price, marketValue: price * delta, unrealizedPnL: 0, realizedPnL: null }]
      return
    }
    const quantity = Math.round((p.quantity + delta) * 1e6) / 1e6
    if (delta > 0 && p.avgCost != null) p.avgCost = (p.avgCost * p.quantity + price * delta) / (p.quantity + delta)
    p.quantity = quantity
    if (p.marketPrice != null) p.marketValue = p.marketPrice * quantity
    if (!quantity) this.positions = this.positions.filter((x) => x !== p)
  }

  private async place(s: Syn, want: RhParams, swap: boolean): Promise<void> {
    const leg: Leg = { refId: randomUUID(), id: null, params: want, state: 'new', filled: 0, execs: [], fees: 0, placing: true, attempts: 0, cancelling: false, cancelAt: 0, placedAt: Date.now(), polledAt: 0, swap }
    s.leg = leg
    await this.save(s) // the idempotency key is on disk before Robinhood hears of the order
    await this.send(s)
  }

  /** Send (or re-send, under the same key) the leg that is marked `placing`. */
  private async send(s: Syn): Promise<void> {
    const leg = s.leg
    if (!leg?.placing) return
    leg.attempts++
    leg.placedAt = Date.now()
    const p = leg.params
    const args: Record<string, unknown> = {
      account_number: this.primaryAccount,
      symbol: s.symbol,
      side: p.side,
      type: p.type,
      quantity: qtyText(p.qty),
      time_in_force: p.tif,
      market_hours: p.hours,
      ref_id: leg.refId,
    }
    if (p.limit != null) args.limit_price = px(p.limit)
    if (p.stop != null) args.stop_price = px(p.stop)
    try {
      const data = await this.call('place_equity_order', args)
      const o = (data?.order ?? null) as Record<string, unknown> | null
      if (!o?.id) throw new RobinhoodError('Robinhood returned no order', 'mcp_failed')
      leg.placing = false
      if (s.status === 'PreSubmitted') s.status = 'Submitted'
      await this.applyLeg(s, o)
      await this.save(s)
      this.emitOrder(s)
    } catch (e) {
      const text = e instanceof Error ? e.message : String(e)
      // No answer at all: the order may or may not exist — ask again under the same key.
      const transport = /did not answer|unreadable answer|returned no order|fetch failed|network|timed? ?out|ECONN|socket/i.test(text)
      if (transport && leg.attempts < 5) return
      const wasSwap = leg.swap
      s.leg = null
      if (wasSwap) {
        this.endSwap(s, Date.now())
        this.emitError(s, 399, `Robinhood did not take the target order (${text}) — the stop stays in place`)
      } else {
        s.rejects++
        s.status = 'Inactive'
        this.emitError(s, 201, `Order rejected - reason: ${text.replace(/^Robinhood:\s*/, '')}`)
      }
      await this.save(s)
      this.emitOrder(s)
    }
  }

  private async cancelLeg(s: Syn): Promise<void> {
    const leg = s.leg
    if (!leg?.id || RH_FINAL.has(leg.state)) return
    if (leg.cancelling && Date.now() - leg.cancelAt < 5_000) return
    leg.cancelling = true
    leg.cancelAt = Date.now()
    leg.polledAt = 0
    try {
      await this.call('cancel_equity_order', { account_number: this.primaryAccount, order_id: leg.id })
    } catch (e) {
      // Already filled or already cancelled: the next read of the leg says which.
      if (e instanceof RobinhoodError && (e.code === 'needs_login' || e.code === 'not_connected')) throw e
    }
  }

  /* ── the reconciler ────────────────────────────────────────────────── */

  /** Orders that work the same shares: the children of one parent, or one OCA group. */
  private groupKey(s: Syn): string {
    if (s.parentId) return `p${s.parentId}`
    if (s.order.ocaGroup) return `o${s.order.ocaGroup}`
    return `s${s.id}`
  }
  private members(key: string): Syn[] {
    return [...this.book.values()].filter((x) => this.groupKey(x) === key)
  }

  /** Shares this order may still work: its own size, its parent's fills, minus what its siblings sold. */
  private remaining(s: Syn): number {
    let q = s.qty
    if (s.parentId) {
      const p = this.book.get(s.parentId)
      if (p) q = Math.min(q, p.filled)
    }
    const key = this.groupKey(s)
    if (!key.startsWith('s')) for (const x of this.members(key)) if (x.id !== s.id) q -= x.filled
    return Math.max(0, q - s.filled)
  }

  private endSwap(tp: Syn, now: number): void {
    const key = this.groupKey(tp)
    if (this.swaps.get(key)?.tpId === tp.id) this.swaps.delete(key)
    this.swapCooldown.set(tp.id, now + T.swapCooldown)
  }

  private conditionsMet(s: Syn, now: number): boolean {
    const list = ((s.order.conditions ?? []) as unknown as RhCondition[]).filter((c) => c?.rh)
    if (!list.length) return true
    const one = (c: RhCondition): boolean => {
      if (c.kind === 'time') return c.op === '>=' ? now >= c.at : now <= c.at
      const w = this.watches.get(c.conId)
      const q = w?.quote
      if (!q?.at || q.last == null) return false
      let v: number | null = q.last
      if (c.kind === 'percentChange') v = q.close ? ((q.last - q.close) / q.close) * 100 : null
      if (c.kind === 'volume') v = w!.volume
      if (v == null) return false
      return c.op === '>=' ? v >= c.value : v <= c.value
    }
    return list[0].or ? list.some(one) : list.every(one)
  }

  /**
   * What should rest at Robinhood for this order right now (null = nothing). Also runs the order's
   * local machinery: the adjusted stop, the trailing level and the local triggers.
   */
  private want(s: Syn, now: number, ck: Clock): { params: RhParams; swap: boolean } | null {
    const r = this.wantWhole(s, now, ck)
    if (!r) return r
    // Robinhood takes a fraction of a share only as a regular-hours day market order. The whole shares
    // rest there as usual; the fraction is run here: once its level is reached (or its whole shares
    // have executed) it goes out at market.
    const rem = r.params.qty
    const whole = Math.floor(rem + 1e-7)
    if (rem - whole <= 1e-7) return r
    const plainMarket = r.params.type === 'market' && r.params.hours === 'regular_hours'
    if (plainMarket) return { ...r, params: { ...r.params, tif: 'gfd' } }
    if (whole >= 1) return { ...r, params: { ...r.params, qty: whole } }
    const o = s.order
    const sell = isSell(o)
    if (!s.triggered && typeOf(o) === 'LMT' && !r.swap && ck.phase === 'rth') {
      const q = this.quoteOf(s.conId)
      const touch = q != null && Date.now() - q.at < 20_000 ? (sell ? (q.bid ?? q.last) : (q.ask ?? q.last)) : null
      const lmt = Number(o.lmtPrice)
      if (touch != null && (sell ? touch >= lmt - EPS : touch <= lmt + EPS)) s.triggered = true
    }
    if (!(s.triggered || r.swap || s.filled > EPS) || ck.phase !== 'rth') return null
    return { params: { side: r.params.side, qty: rem, tif: 'gfd', type: 'market', limit: null, stop: null, hours: 'regular_hours' }, swap: r.swap }
  }

  private wantWhole(s: Syn, now: number, ck: Clock): { params: RhParams; swap: boolean } | null {
    const rem = this.remaining(s)
    if (rem <= EPS || s.cancelWanted) return null
    const o = s.order
    const t = typeOf(o)
    const sell = isSell(o)
    const q = this.quoteOf(s.conId)
    const fresh = q != null && Date.now() - q.at < 20_000
    const last = fresh ? q!.last : null
    const rth = ck.phase === 'rth'
    const ext = !!o.outsideRth && (ck.phase === 'pre' || ck.phase === 'post')
    const sessionOn = rth || ext
    const tif: RhParams['tif'] = String(o.tif) === 'DAY' ? 'gfd' : 'gtc'
    const base = { side: sell ? ('sell' as const) : ('buy' as const), qty: rem, tif }
    const market = (): RhParams =>
      rth || !ext
        ? { ...base, type: 'market', limit: null, stop: null, hours: 'regular_hours' }
        : // Outside regular hours only a limit executes: a marketable one stands in for the market order.
          { ...base, type: 'limit', limit: toTick(sell ? (q?.bid ?? last ?? 0) * 0.995 : (q?.ask ?? last ?? 0) * 1.005), stop: null, hours: 'extended_hours' }
    const limit = (p: number): RhParams => ({ ...base, type: 'limit', limit: toTick(p), stop: null, hours: o.outsideRth ? 'extended_hours' : 'regular_hours' })
    const crossed = (level: number) => last != null && (sell ? last <= level : last >= level)
    const key = this.groupKey(s)
    const swap = this.swaps.get(key)

    // An adjusted stop (insurance): once the price reaches its trigger, the stop moves.
    if (set(o.triggerPrice) && set(o.adjustedStopPrice) && sessionOn && last != null && (sell ? last >= o.triggerPrice : last <= o.triggerPrice)) {
      s.order = { ...o, auxPrice: o.adjustedStopPrice, triggerPrice: undefined, adjustedStopPrice: undefined, adjustedOrderType: undefined }
      s.triggered = false
      void this.save(s)
      this.emitOrder(s)
      return this.wantWhole(s, now, ck)
    }

    switch (t) {
      case 'MKT':
        return { params: market(), swap: false }
      case 'MOC': {
        if (!s.triggered && rth && ck.close != null && ck.sec >= ck.close - 90) s.triggered = true
        return s.triggered ? { params: market(), swap: false } : null
      }
      case 'MIT':
      case 'LIT': {
        const level = Number(o.auxPrice)
        if (!s.triggered && sessionOn && last != null && (sell ? last >= level : last <= level)) s.triggered = true
        if (!s.triggered) return null
        return { params: t === 'MIT' ? market() : limit(Number(o.lmtPrice)), swap: false }
      }
      case 'LMT': {
        const lmt = Number(o.lmtPrice)
        // A target next to a stop on the same shares: the stop rests, the target is watched here.
        const guard = key.startsWith('s') ? null : this.members(key).find((x) => x.id !== s.id && !FINAL.has(x.status) && !x.cancelWanted && PROTECTIVE.has(typeOf(x.order)) && isSell(x.order) === sell)
        if (!guard) return { params: limit(lmt), swap: false }
        if (swap?.tpId === s.id) return { params: limit(lmt), swap: true }
        if (swap || !sessionOn || (this.swapCooldown.get(s.id) ?? 0) > Date.now()) return null
        const touch = sell ? (q?.bid ?? last) : (q?.ask ?? last)
        if (fresh && touch != null && (sell ? touch >= lmt - EPS : touch <= lmt + EPS)) {
          this.swaps.set(key, { tpId: s.id, since: Date.now() })
          return { params: limit(lmt), swap: true }
        }
        return null
      }
      case 'STP':
      case 'STP LMT': {
        const stop = Number(o.auxPrice)
        const lmt = t === 'STP LMT' ? Number(o.lmtPrice) : null
        const resting = s.leg && !RH_FINAL.has(s.leg.state) && s.leg.params.stop != null
        // Not resting (being moved, swapped out, or outside regular hours with outsideRth): the stop is run here.
        if (!s.triggered && !resting && sessionOn && crossed(stop)) s.triggered = true
        if (s.triggered) return { params: lmt != null ? limit(lmt) : market(), swap: false }
        if (swap) return null // its target is resting instead; the price is watched above
        return { params: { ...base, type: lmt != null ? 'stop_limit' : 'stop_market', limit: lmt != null ? toTick(lmt) : null, stop: toTick(stop), hours: 'regular_hours' }, swap: false }
      }
      case 'TRAIL':
      case 'TRAIL LIMIT': {
        const amount = set(o.trailingPercent) ? null : Number(o.auxPrice)
        if (sessionOn && last != null) {
          const level = toTick(amount != null ? (sell ? last - amount : last + amount) : sell ? last * (1 - o.trailingPercent! / 100) : last * (1 + o.trailingPercent! / 100))
          const better = s.trail == null || (sell ? level > s.trail : level < s.trail)
          if (better) {
            s.trail = level
            void this.save(s)
          }
        }
        if (s.trail == null) return null
        const offset = t === 'TRAIL LIMIT' ? Number(o.lmtPriceOffset ?? 0) : null
        const lim = (level: number) => (offset != null ? toTick(sell ? level - offset : level + offset) : null)
        if (!s.triggered && sessionOn && crossed(s.trail)) s.triggered = true
        if (s.triggered) return { params: offset != null ? limit(lim(s.trail)!) : market(), swap: false }
        if (swap) return null
        // The resting stop follows the trail in steps (each move is a cancel + a new order).
        const step = Math.max(0.01, (last ?? s.trail) * 0.001)
        const moved = s.trailRest == null || Math.abs(s.trail - s.trailRest) >= step
        if (s.trailRest == null || (moved && Date.now() - s.trailRestAt >= T.trailReplace)) {
          s.trailRest = s.trail
          s.trailRestAt = Date.now()
          this.emitOrder(s)
        }
        return { params: { ...base, type: offset != null ? 'stop_limit' : 'stop_market', limit: lim(s.trailRest), stop: s.trailRest, hours: 'regular_hours' }, swap: false }
      }
      default:
        if (s.status !== 'Inactive') {
          s.status = 'Inactive'
          this.emitError(s, 201, `Order rejected - reason: Robinhood cannot run a ${t} order`)
          void this.save(s)
          this.emitOrder(s)
        }
        return null
    }
  }

  private same(a: RhParams, b: RhParams, legRemaining: number): boolean {
    return a.side === b.side && a.type === b.type && a.limit === b.limit && a.stop === b.stop && a.tif === b.tif && a.hours === b.hours && Math.abs(legRemaining - b.qty) < 1e-6
  }

  private async reconcile(now: number): Promise<void> {
    const ck = clock(now)
    // Re-send legs whose placement got no answer.
    for (const s of this.active()) if (s.leg?.placing && Date.now() - s.leg.placedAt >= T.placeRetry) await this.send(s)

    // 1. Lifecycle: parents, conditions, expiry, cancels, sibling fills.
    for (const s of this.active()) {
      const before = s.status
      const legLive = !!s.leg && !RH_FINAL.has(s.leg.state)
      const parent = s.parentId ? this.book.get(s.parentId) : null
      if (parent && FINAL.has(parent.status) && parent.filled <= EPS) s.cancelWanted = true
      if (set(Number(String(s.order.goodTillDate ?? '').slice(0, 8))) && now >= ibDateToMs(String(s.order.goodTillDate))) s.cancelWanted = true
      // A day order this broker is holding itself (not resting at Robinhood) ends with its session.
      if (String(s.order.tif) === 'DAY' && !legLive && !(parent && !FINAL.has(parent.status)) && now >= dayOrderEnd(s.createdAt, !!s.order.outsideRth)) s.cancelWanted = true
      // Children of a parent that ended partly filled work the bought shares only.
      if (parent && FINAL.has(parent.status) && parent.filled > EPS && s.qty > parent.filled + EPS) {
        s.qty = parent.filled
        s.order = { ...s.order, totalQuantity: s.qty }
        await this.save(s)
        this.emitOrder(s)
      }
      if (!s.condMet && this.conditionsMet(s, now)) s.condMet = true
      const held = (parent != null && parent.filled <= EPS && !FINAL.has(parent.status)) || !s.condMet
      const rem = this.remaining(s)
      if (!legLive && !s.leg?.placing) {
        if (s.filled >= s.qty - EPS) s.status = 'Filled'
        else if (s.cancelWanted) s.status = 'Cancelled'
        else if (rem <= EPS && !held && !(parent && !FINAL.has(parent.status))) s.status = 'Cancelled' // its siblings sold the shares
        else if (!held && s.status === 'PreSubmitted') s.status = 'Submitted'
      }
      if (FINAL.has(s.status)) {
        const key = this.groupKey(s)
        if (this.swaps.get(key)?.tpId === s.id) this.swaps.delete(key)
      }
      if (s.status !== before) {
        await this.save(s)
        this.emitOrder(s)
      }
    }

    // 2. Swaps: a target resting in place of its stop goes back if it does not fill.
    for (const [key, sw] of [...this.swaps]) {
      const tp = this.book.get(sw.tpId)
      if (!tp || FINAL.has(tp.status)) {
        this.swaps.delete(key)
        continue
      }
      const q = this.quoteOf(tp.conId)
      const sell = isSell(tp.order)
      const lmt = Number(tp.order.lmtPrice)
      const touch = q ? (sell ? (q.bid ?? q.last) : (q.ask ?? q.last)) : null
      const away = touch != null && (sell ? touch < lmt - EPS : touch > lmt + EPS)
      const guard = this.members(key).find((x) => x.id !== tp.id && !FINAL.has(x.status) && PROTECTIVE.has(typeOf(x.order)))
      const stopLevel = guard ? (typeOf(guard.order).startsWith('TRAIL') ? guard.trail : Number(guard.order.auxPrice)) : null
      const breached = q?.last != null && stopLevel != null && (sell ? q.last <= stopLevel : q.last >= stopLevel)
      if (!guard || tp.cancelWanted) this.swaps.delete(key)
      else if (breached || (away && Date.now() - sw.since >= T.swapBack)) this.endSwap(tp, Date.now())
    }

    // 3. Work every order towards what should be resting.
    for (const s of this.active()) {
      const parent = s.parentId ? this.book.get(s.parentId) : null
      const held = (parent != null && parent.filled <= EPS) || !s.condMet
      const w = held ? null : this.want(s, now, ck)
      if (FINAL.has(s.status)) continue
      const leg = s.leg
      if (leg && !RH_FINAL.has(leg.state)) {
        if (leg.placing) continue
        const legRemaining = leg.params.qty - leg.filled
        if (!w || !this.same(leg.params, w.params, legRemaining)) await this.cancelLeg(s)
        continue
      }
      if (!w) continue
      // The shares are held by one sell order at a time: wait until every sibling's leg is gone.
      const key = this.groupKey(s)
      if (!key.startsWith('s') && this.members(key).some((x) => x.id !== s.id && x.leg && !RH_FINAL.has(x.leg.state))) continue
      await this.place(s, w.params, w.swap)
    }

    // Forget orders that ended long ago.
    for (const [id, s] of this.book) if (FINAL.has(s.status) && Date.now() - s.updatedAt > T.keepFinal) this.book.delete(id)
  }

  /* ── account ───────────────────────────────────────────────────────── */

  /** The portfolio page is open somewhere: read accounts and prices at viewing pace. Returns the release. */
  addViewer(): () => void {
    this.viewers++
    this.lastAccount = 0
    this.kick()
    let done = false
    return () => {
      if (done) return
      done = true
      this.viewers = Math.max(0, this.viewers - 1)
    }
  }

  /** Every account of the link as the portfolio shows it (the Agentic one first). */
  get views(): RhAccountView[] {
    return this.roster.map((r) => this.viewMap.get(r.account)).filter((v): v is RhAccountView => !!v)
  }

  /** The latest price of a US stock (asked for → it is kept fresh for the next minutes). */
  mark(symbol: string): Quote | null {
    const sym = symbol.toUpperCase()
    this.extra.set(sym, Date.now())
    const conId = rhConId(sym)
    if (!this.watches.has(conId) && this.connection === 'connected')
      this.ensureWatch({ conId, symbol: sym, secType: 'STK', exchange: 'SMART', primaryExchange: null, currency: 'USD', longName: null, minTick: 0.01 })
    return this.quoteOf(conId)
  }

  /** The synthetic order (worker / chat order) a Robinhood execution belongs to, if any. */
  orderOfExecution(execId: string): number | null {
    for (const s of this.book.values()) if (s.execs.some((e) => e.execId === execId)) return s.id
    return null
  }

  /** Robinhood order ids that are legs of this app's own (synthetic) orders. */
  private legIds(): Set<string> {
    const ids = new Set<string>()
    for (const s of this.book.values()) if (s.leg?.id) ids.add(s.leg.id)
    return ids
  }

  private async pollAccount(now: number): Promise<void> {
    if (!this.roster.length) return
    // Viewed: every 10 s. Busy (orders working, or a worker watching prices): 15 s. Idle: a minute; at night, five.
    const busy = this.active().length > 0 || [...this.watches.values()].some((w) => w.listeners.size)
    const night = clock(now).phase === 'night'
    const every = this.viewers > 0 ? T.accountView : busy ? T.account : night ? T.account * 20 : T.account * 4
    if (Date.now() - this.lastAccount < every) return
    this.lastAccount = Date.now()
    // The read-only accounts matter to a viewer (and, slowly, to the AI's picture and the value history).
    const due = this.roster.filter((r) => r.agentic || this.viewers > 0 || Date.now() - (this.viewMap.get(r.account)?.updatedAt ?? 0) >= T.account * 20)
    await Promise.all(due.map((r) => this.readAccount(r, now)))
    this.changed()
  }

  private async readAccount(r: RobinhoodBroker['roster'][number], now: number): Promise<void> {
    const account = r.account
    const [pf, ps] = await Promise.all([this.call('get_portfolio', { account_number: account }), this.call('get_equity_positions', { account_number: account })])
    const bp = pf?.buying_power ?? {}
    const total = num(pf?.total_value)
    const prev = this.viewMap.get(account)
    const positions: RhAccountView['positions'] = []
    for (const p of (ps?.positions ?? []) as Record<string, unknown>[]) {
      const quantity = num(p?.quantity) ?? 0
      if (!quantity) continue
      const symbol = String(p.symbol ?? '').toUpperCase()
      const conId = rhConId(symbol)
      this.ensureWatch({ conId, symbol, secType: 'STK', exchange: 'SMART', primaryExchange: null, currency: 'USD', longName: null, minTick: 0.01 })
      positions.push({ symbol, conId, quantity, intraday: num(p.intraday_quantity) ?? 0, avgCost: num(p.average_buy_price) })
    }
    const other = (
      [
        ['Options', pf?.options_value],
        ['Crypto', pf?.crypto_value],
        ['Futures', pf?.futures_value],
        ['Event contracts', pf?.event_contracts_value],
        ['Mutual funds', pf?.mutual_funds_value],
        ['Fixed income', pf?.fixed_income_value],
      ] as [string, unknown][]
    )
      .map(([label, v]) => ({ label, value: num(v) ?? 0 }))
      .filter((x) => Math.abs(x.value) >= 0.005)
    const view: RhAccountView = {
      ...r,
      value: total,
      cash: num(pf?.cash),
      buyingPower: num(bp.buying_power),
      other,
      positions,
      openOrders: prev?.openOrders ?? [],
      fills: prev?.fills ?? [],
      updatedAt: Date.now(),
      ordersAt: prev?.ordersAt ?? 0,
    }
    this.viewMap.set(account, view)
    if (Date.now() - view.ordersAt >= (this.viewers > 0 ? T.orders / 2 : T.orders * 4)) await this.readOrders(view, now).catch(() => {})
    if (!r.agentic || account !== this.primaryAccount) return

    // The Agentic account is also the trading session's own picture.
    this.summary = {
      account,
      currency: 'USD',
      netLiquidation: total,
      totalCash: view.cash,
      buyingPower: view.buyingPower,
      availableFunds: num(bp.unleveraged_buying_power) ?? view.buyingPower,
      grossPositionValue: num(pf?.equity_value),
      excessLiquidity: null,
      maintMargin: null,
    }
    const rows: BrokerPosition[] = positions.map((p) => {
      const mark = this.quoteOf(p.conId)?.last ?? null
      return {
        account,
        conId: p.conId,
        symbol: p.symbol,
        secType: 'STK',
        currency: 'USD',
        quantity: p.quantity,
        avgCost: p.avgCost,
        marketPrice: mark,
        marketValue: mark != null ? mark * p.quantity : null,
        unrealizedPnL: mark != null && p.avgCost != null ? (mark - p.avgCost) * p.quantity : null,
        realizedPnL: null,
      }
    })
    this.positions = rows.sort((a, b) => Math.abs(b.marketValue ?? 0) - Math.abs(a.marketValue ?? 0))
    // Today's P&L for the risk limits: the account value against its first reading of the (New York)
    // day. A deposit or a withdrawal during the day shows up in it.
    const date = clock(now).date
    if (total != null && this.dayStart?.date !== date) {
      this.dayStart = { date, value: total }
      await pool.query(`INSERT INTO rh_meta (k, v) VALUES ($1, $2) ON CONFLICT (k) DO UPDATE SET v = EXCLUDED.v`, [`day_start:${this.userId}`, JSON.stringify(this.dayStart)])
    }
    const unreal = rows.every((x) => x.unrealizedPnL != null) ? rows.reduce((a, x) => a + x.unrealizedPnL!, 0) : null
    this.pnl = { daily: total != null && this.dayStart ? total - this.dayStart.value : null, unrealized: unreal, realized: null }
  }

  /** An account's working orders and today's fills (newest page; older pages now and then, for old GTC orders). */
  private async readOrders(view: RhAccountView, now: number): Promise<void> {
    const deep = Date.now() - (this.ordersDeepAt.get(view.account) ?? 0) >= T.ordersDeep
    void now
    const mine = this.legIds()
    const open: RhOrderView[] = []
    const fills: RhAccountView['fills'] = []
    let cursor: string | undefined
    for (let page = 0; page < (deep ? 4 : 1); page++) {
      const data = await this.call('get_equity_orders', { account_number: view.account, ...(cursor ? { cursor } : {}) })
      const rows = (data?.orders ?? []) as Record<string, unknown>[]
      for (const o of rows) {
        const id = String(o.id ?? '')
        const side = String(o.side) === 'sell' ? 'sell' : 'buy'
        const agent = String(o.placed_agent ?? '')
        const stopOrder = String(o.trigger) === 'stop'
        const lim = String(o.type) === 'limit'
        if (RH_OPEN.has(String(o.state)) && !mine.has(id))
          open.push({
            id,
            symbol: String(o.symbol ?? '').toUpperCase(),
            side,
            type: stopOrder ? (lim ? 'stop_limit' : 'stop_market') : lim ? 'limit' : 'market',
            quantity: num(o.quantity),
            filled: num(o.cumulative_quantity) ?? 0,
            limit: pos(o.price),
            stop: pos(o.stop_price),
            tif: String(o.time_in_force ?? ''),
            state: String(o.state),
            createdAt: Date.parse(String(o.created_at ?? '')) || 0,
            agent,
          })
        for (const x of (o.executions ?? []) as Record<string, unknown>[]) {
          const at = Date.parse(String(x.timestamp ?? ''))
          if (!Number.isFinite(at)) continue
          const shares = num(x.quantity) ?? 0
          const price = num(x.price) ?? 0
          if (shares > 0 && price > 0) fills.push({ id: String(x.id ?? `${id}:${at}`), at, symbol: String(o.symbol ?? '').toUpperCase(), side, shares, price, agent, orderId: id })
        }
      }
      cursor = data?.next ? String(data.next) : undefined
      if (!cursor) break
    }
    if (deep) this.ordersDeepAt.set(view.account, Date.now())
    // A quick read sees the newest page only: keep older working orders found by the last deep read.
    if (!deep) for (const o of view.openOrders) if (!open.some((x) => x.id === o.id) && Date.now() - o.createdAt > 86_400_000) open.push(o)
    view.openOrders = open.sort((a, b) => b.createdAt - a.createdAt)
    view.fills = fills.sort((a, b) => b.at - a.at).slice(0, 120)
    view.ordersAt = Date.now()
  }

  /** Test hook: one full pass now. */
  async __pass(): Promise<void> {
    for (let i = 0; i < 50 && this.busy; i++) await new Promise((r) => setTimeout(r, 5))
    await this.pump()
  }
}

/** Events of every user's book, re-emitted with the owner's user id as the last argument. */
export const robinhoodHub = new EventEmitter()
robinhoodHub.setMaxListeners(100)
const HUB_EVENTS = new Set(['order', 'execution', 'commission', 'orderError', 'connected', 'disconnected', 'change'])

const books = new Map<string, RobinhoodBroker>()
/** Which user's book an order id belongs to (ids are handed out from one counter). */
const orderOwner = new Map<number, string>()

/** A user's Robinhood book. It exists for every user asked about; it is connected only while their own link is active. */
export function robinhoodOf(userId: string): RobinhoodBroker {
  let b = books.get(userId)
  if (!b) {
    b = new RobinhoodBroker(userId)
    books.set(userId, b)
  }
  return b
}
export const robinhoodOwnerOfOrder = (orderId: number): string | null => orderOwner.get(orderId) ?? null
/** The book an order lives in — never another user's. */
export const robinhoodOfOrder = (orderId: number): RobinhoodBroker | null => {
  const owner = orderOwner.get(orderId)
  return owner ? robinhoodOf(owner) : null
}
/** Users whose book is connected right now. */
export const robinhoodUsers = (): string[] => [...books.values()].filter((b) => b.connection === 'connected').map((b) => b.owner)
export type { RobinhoodBroker }

let supervising = false
async function superviseOnce(): Promise<void> {
  if (supervising) return
  supervising = true
  try {
    const active = new Set((await db.listActiveRobinhoodLinks()).map((r) => r.user_id))
    for (const b of books.values()) if (b.userId && !active.has(b.owner)) b.stop()
    for (const id of active) robinhoodOf(id).start()
  } catch (e) {
    console.error(`[robinhood] supervisor: ${e instanceof Error ? e.message : e}`)
  } finally {
    supervising = false
  }
}
/** Follow the stored Robinhood links: one book runs for every user whose link is active. */
export function startRobinhoodSupervisor(): void {
  setTimeout(() => void superviseOnce(), 3_000).unref?.()
  setInterval(() => void superviseOnce(), 30_000).unref?.()
}
/** A link was just connected or removed: act on it now. */
export function refreshRobinhoodBroker(): Promise<void> {
  return superviseOnce()
}
