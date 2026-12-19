/**
 * IBKR connection manager — one long-lived TWS API session (via @stoqey/ib IBApiNext) to
 * the local IB Gateway container, plus the supervisor that keeps the gateway alive.
 *
 * Everything is push-based: account summary, portfolio (with IBKR's own marks), P&L, orders
 * and executions arrive as live events; the manager folds them into one snapshot and emits
 * 'change' (throttled) so the UI stream updates within ~250 ms of IBKR. Orders are tracked
 * from the RAW openOrder/orderStatus/execDetails events: IBApiNext's getOpenOrders() stream
 * completes after its first batch and would silently stop updating.
 *
 * Safety interlocks (defence in depth, all server-side):
 *  1. The gateway runs in TRADING_MODE=paper and we connect to the paper port only.
 *  2. Orders are accepted only if EVERY account on the session starts with "DU" (IBKR paper
 *     account ids) — a live account on the session blocks trading even in "paper" mode.
 *     Fails SAFE: an unexpected id format blocks orders rather than risking a live fill.
 *  3. Live mode requires IBKR_ALLOW_LIVE=1 on the server; there is no UI path to enable it.
 */
import { EventEmitter } from 'node:events'
import {
  BarSizeSetting,
  ConjunctionConnection,
  ConnectionState,
  EventName,
  ExecutionCondition,
  IBApiNext,
  Index,
  MarginCondition,
  MarketDataType,
  OrderAction,
  OrderType,
  PercentChangeCondition,
  PriceCondition,
  SecType,
  Stock,
  TimeCondition,
  TriggerMethod,
  VolumeCondition,
  WhatToShow,
  isNonFatalError,
  type Bar as IbBar,
  type CommissionReport,
  type Contract,
  type Execution,
  type Order,
  type OrderCondition,
  type OrderState,
  type TimeInForce,
} from '@stoqey/ib'
import { getActiveBrokerCredential, type BrokerCredentialRow } from '../../db'
import { openSecret } from '../vault'
import { API_PORT, containerState, liveAllowed, resumeGateway, startGateway } from './gateway'
import type {
  ApiConnection,
  BrokerExecution,
  BrokerMode,
  BrokerOrder,
  BrokerPosition,
  BrokerSummary,
  PlaceOrderRequest,
} from '../../../shared/broker'
import type { BrokerPreview, Instrument, NativeCondition } from '../../../shared/worker'

/** Structural stand-in for rxjs' Subscription (rxjs is @stoqey/ib's own dependency). */
type Subscription = { unsubscribe(): void }

/** The IBApi instance inside IBApiNext — needed for the raw order/execution event stream. */
type RawApi = EventEmitter & {
  placeOrder(id: number, contract: Contract, order: Order): unknown
  reqAllOpenOrders(): unknown
  reqAutoOpenOrders(bind: boolean): unknown
  reqCompletedOrders(apiOnly: boolean): unknown
}

// Client 0 (+ TWS_MASTER_CLIENT_ID=0 on the gateway) also sees manual/mobile orders. A dev
// machine reaching the production gateway through a tunnel must use another id.
export const CLIENT_ID = Number(process.env.IBKR_CLIENT_ID ?? 0) || 0
const PORT_OVERRIDE = Number(process.env.IBKR_API_PORT) || null
/** Dev only: the gateway is reached through a tunnel and not managed by this process. */
const EXTERNAL_GATEWAY = process.env.IBKR_EXTERNAL_GATEWAY === '1'
const SUMMARY_TAGS = 'NetLiquidation,TotalCashValue,BuyingPower,AvailableFunds,GrossPositionValue,ExcessLiquidity,MaintMarginReq'
const MAX_ORDER_QTY = 100_000
// IBApiNext numbers its requests 1, 2, 3…, and IBKR reports order errors with reqId = orderId.
// Keeping our order ids far above that range makes every error attributable.
const ORDER_ID_FLOOR = 10_000_000
const ACTIVE_STATUSES = new Set(['ApiPending', 'PendingSubmit', 'PreSubmitted', 'Submitted', 'PendingCancel'])
export const FINAL_STATUSES = new Set(['Filled', 'Cancelled', 'ApiCancelled', 'Inactive'])

export const credContext = (userId: string, field: 'username' | 'password') => `broker:${userId}:ibkr:${field}`

const num = (v: unknown): number | null => {
  const n = typeof v === 'string' ? Number(v) : typeof v === 'number' ? v : NaN
  return Number.isFinite(n) && Math.abs(n) < 1e300 ? n : null // IBKR uses MAX_VALUE for "unset"
}

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`IBKR did not answer (${what}) within ${Math.round(ms / 1000)}s`)), ms)
    p.then(
      (v) => {
        clearTimeout(t)
        resolve(v)
      },
      (e) => {
        clearTimeout(t)
        reject(e)
      },
    )
  })
}

const emptySummary = (): BrokerSummary => ({
  account: null, currency: null, netLiquidation: null, totalCash: null, buyingPower: null,
  availableFunds: null, grossPositionValue: null, excessLiquidity: null, maintMargin: null,
})

const quietLogger = {
  info: () => {},
  debug: () => {},
  warn: (tag: string, ...a: unknown[]) => {
    const msg = a.map(String).join(' ')
    if (/onOrderStatus: non existent order|Unexpected onOrderBound/.test(msg)) return // we track orders ourselves
    console.warn(`[ibkr:${tag}]`, ...a)
  },
  error: (tag: string, ...a: unknown[]) => {
    const msg = a.map(String).join(' ')
    // The gateway being down/not-yet-logged-in is an expected state, not an error to spam.
    if (/ECONNREFUSED|connect|Couldn't connect|not connected/i.test(msg)) return
    console.error(`[ibkr:${tag}]`, ...a)
  },
}

/** One order as IBKR last reported it (openOrder + orderStatus merged). */
export interface LiveOrder {
  orderId: number
  permId: number | null
  parentId: number | null
  clientId: number | null
  account: string | null
  contract: Contract
  order: Order
  status: string
  filled: number
  remaining: number
  avgFillPrice: number | null
  lastFillPrice: number | null
  whyHeld: string | null
  warning: string | null
  lastError: { code: number; message: string; at: number } | null
  updatedAt: number
}

export interface ExecEvent {
  execId: string
  orderId: number
  permId: number | null
  clientId: number | null
  account: string | null
  symbol: string
  conId: number | null
  side: string
  shares: number
  price: number
  cumQty: number | null
  avgPrice: number | null
  time: string
  receivedAt: number
}

export interface OrderErrorEvent {
  orderId: number
  code: number
  message: string
}

export interface ResolvedContract {
  conId: number
  symbol: string
  secType: 'STK' | 'IND'
  exchange: string
  primaryExchange: string | null
  currency: string
  longName: string | null
  minTick: number | null
}

export type QuoteMode = 'live' | 'delayed' | 'none'
export interface Quote {
  last: number | null
  bid: number | null
  ask: number | null
  close: number | null
  /** Today's regular session so far: its open, high and low (IBKR ticks 14 / 6 / 7, delayed 76 / 72 / 73). */
  open?: number | null
  high?: number | null
  low?: number | null
  /** Trading is halted (IBKR tick 49: a news / regulatory or a volatility (LULD) halt). */
  halted?: boolean
  mode: QuoteMode
  at: number
  error: string | null
}

// Tick ids (IBKR): 1 bid, 2 ask, 4 last, 9 close; delayed: 66 bid, 67 ask, 68 last, 75 close.
const LIVE_TICKS = new Set([1, 2, 4])
const DELAYED_TICKS = new Set([66, 67, 68])

class IbkrClient extends EventEmitter {
  private api: IBApiNext | null = null
  private raw: RawApi | null = null
  private rawHandlers: [string, (...a: unknown[]) => void][] = []
  private streamSubs: Subscription[] = []
  private metaSubs: Subscription[] = []
  private mode: BrokerMode = 'paper'
  private emitTimer: NodeJS.Timeout | null = null
  private execTimer: NodeJS.Timeout | null = null
  private book = new Map<string, LiveOrder>()
  private seenExec = new Set<string>()
  private seenCommission = new Set<string>()
  private nextOrderId = 0
  private idChain: Promise<unknown> = Promise.resolve()
  private whatIf = new Map<number, { resolve: (s: OrderState) => void; reject: (e: Error) => void }>()
  private openOrdersEnd: (() => void)[] = []
  private contracts = new Map<string, ResolvedContract>()
  private hours = new Map<number, { text: string | null; at: number; inflight: boolean }>()
  private quotes = new Map<number, { sub: Subscription | null; quote: Quote; listeners: Set<(q: Quote) => void> }>()

  connection: ApiConnection = 'disconnected'
  accounts: string[] = []
  lastError: string | null = null
  summary: BrokerSummary = emptySummary()
  pnl = { daily: null as number | null, unrealized: null as number | null, realized: null as number | null }
  positions: BrokerPosition[] = []
  executions: BrokerExecution[] = []
  updatedAt = 0

  get isPaper(): boolean {
    return this.accounts.length > 0 && this.accounts.every((a) => /^DU/i.test(a))
  }

  get primaryAccount(): string | null {
    return this.accounts[0] ?? null
  }

  get tradingBlockedReason(): string | null {
    if (this.connection !== 'connected') return 'IBKR session is not connected'
    if (this.mode === 'live') return liveAllowed() ? null : 'Live trading is disabled on this server'
    if (!this.isPaper)
      return `Connected account does not look like a paper account (${this.accounts.join(', ') || 'none'}) — orders blocked for safety`
    return null
  }

  /** Working orders (all clients, incl. manual TWS/mobile ones) for the UI. */
  get orders(): BrokerOrder[] {
    return [...this.book.values()]
      .filter((o) => ACTIVE_STATUSES.has(o.status) && !o.order.whatIf)
      .map(toBrokerOrder)
      .sort((a, b) => b.orderId - a.orderId)
  }

  private key(orderId: number, clientId: number | null | undefined, permId?: number | null): string {
    return orderId ? `${clientId ?? CLIENT_ID}:${orderId}` : `p:${permId ?? 0}`
  }

  /** Latest IBKR state of one of OUR orders (this client id). */
  liveOrder(orderId: number): LiveOrder | null {
    return this.book.get(this.key(orderId, CLIENT_ID)) ?? null
  }

  private changed(): void {
    this.updatedAt = Date.now()
    if (this.emitTimer) return
    this.emitTimer = setTimeout(() => {
      this.emitTimer = null
      this.emit('change')
    }, 250)
  }

  /** Idempotent: (re)connect the TWS API session for `mode`. */
  start(mode: BrokerMode): void {
    if (this.api && this.mode === mode) return
    this.stop()
    this.mode = mode
    const api = new IBApiNext({
      host: '127.0.0.1',
      port: PORT_OVERRIDE ?? API_PORT[mode],
      reconnectInterval: 5_000,
      connectionWatchdogInterval: 30,
      maxReqPerSec: 40,
      logger: quietLogger,
    })
    this.api = api
    this.attachRaw((api as unknown as { api: RawApi }).api)
    this.metaSubs.push(
      api.connectionState.subscribe((s) => {
        const next: ApiConnection =
          s === ConnectionState.Connected ? 'connected' : s === ConnectionState.Connecting ? 'connecting' : 'disconnected'
        const was = this.connection
        this.connection = next
        if (next === 'connected' && was !== 'connected') void this.onConnected()
        if (next !== 'connected' && was === 'connected') {
          console.log('[ibkr] API session lost — auto-reconnecting')
          this.dropStreams()
          this.emit('disconnected')
        }
        this.changed()
      }),
      api.error.subscribe((e) => {
        if (isNonFatalError(e.code, e.error)) return // farm-status chatter (2104/2106/2158…)
        if (e.reqId >= ORDER_ID_FLOOR) return // order-level: handled by the raw listener
        this.lastError = `${e.code}: ${e.error?.message ?? 'error'}`.slice(0, 300)
        this.changed()
      }),
    )
    api.connect(CLIENT_ID)
  }

  stop(): void {
    this.dropStreams()
    for (const s of this.metaSubs) s.unsubscribe()
    this.metaSubs = []
    for (const q of this.quotes.values()) q.sub?.unsubscribe()
    for (const q of this.quotes.values()) q.sub = null
    if (this.raw) for (const [ev, fn] of this.rawHandlers) this.raw.off(ev, fn)
    this.rawHandlers = []
    this.raw = null
    try {
      this.api?.disconnect()
    } catch {
      /* already down */
    }
    this.api = null
    const was = this.connection
    this.connection = 'disconnected'
    this.accounts = []
    if (was === 'connected') this.emit('disconnected')
    this.changed()
  }

  private dropStreams(): void {
    for (const s of this.streamSubs) s.unsubscribe()
    this.streamSubs = []
    if (this.execTimer) clearInterval(this.execTimer)
    this.execTimer = null
  }

  /* ── raw order / execution events ───────────────────────────────────── */

  private attachRaw(raw: RawApi): void {
    this.raw = raw
    const on = <A extends unknown[]>(ev: string, fn: (...a: A) => void) => {
      const h = fn as unknown as (...a: unknown[]) => void
      raw.on(ev, h)
      this.rawHandlers.push([ev, h])
    }
    on(EventName.openOrder, (orderId: number, contract: Contract, order: Order, orderState: OrderState) => {
      const w = this.whatIf.get(orderId)
      if (w && order?.whatIf) {
        this.whatIf.delete(orderId)
        w.resolve(orderState)
        return
      }
      const clientId = order?.clientId ?? null
      const k = this.key(orderId, clientId, order?.permId)
      const prev = this.book.get(k)
      const lo: LiveOrder = {
        orderId,
        permId: order?.permId ?? prev?.permId ?? null,
        parentId: order?.parentId || prev?.parentId || null,
        clientId,
        account: order?.account ?? prev?.account ?? null,
        contract,
        order,
        status: String(orderState?.status ?? prev?.status ?? 'Unknown'),
        filled: prev?.filled ?? 0,
        remaining: prev?.remaining ?? Number(order?.totalQuantity ?? 0),
        avgFillPrice: prev?.avgFillPrice ?? null,
        lastFillPrice: prev?.lastFillPrice ?? null,
        whyHeld: prev?.whyHeld ?? null,
        warning: orderState?.warningText || prev?.warning || null,
        lastError: prev?.lastError ?? null,
        updatedAt: Date.now(),
      }
      this.book.set(k, lo)
      this.emit('order', lo)
      this.changed()
    })
    on(
      EventName.orderStatus,
      (
        orderId: number,
        status: string,
        filled: number,
        remaining: number,
        avgFillPrice: number,
        permId?: number,
        parentId?: number,
        lastFillPrice?: number,
        clientId?: number,
        whyHeld?: string,
      ) => {
        const k = this.key(orderId, clientId ?? null, permId)
        const prev = this.book.get(k)
        if (!prev) return // status for an order we have never seen described — the next openOrder brings it
        const lo: LiveOrder = {
          ...prev,
          permId: permId || prev.permId,
          parentId: parentId || prev.parentId,
          status: String(status),
          filled: Number(filled ?? prev.filled),
          remaining: Number(remaining ?? prev.remaining),
          avgFillPrice: num(avgFillPrice) ?? prev.avgFillPrice,
          lastFillPrice: num(lastFillPrice) ?? prev.lastFillPrice,
          whyHeld: whyHeld || null,
          updatedAt: Date.now(),
        }
        this.book.set(k, lo)
        this.emit('order', lo)
        this.changed()
      },
    )
    on(EventName.openOrderEnd, () => {
      const waiters = this.openOrdersEnd.splice(0)
      for (const w of waiters) w()
    })
    on(EventName.execDetails, (_reqId: number, contract: Contract, e: Execution) => {
      const execId = e?.execId
      if (!execId || this.seenExec.has(execId)) return
      this.seenExec.add(execId)
      if (this.seenExec.size > 20_000) this.seenExec = new Set([...this.seenExec].slice(-10_000))
      const ev: ExecEvent = {
        execId,
        orderId: e.orderId ?? 0,
        permId: e.permId ?? null,
        clientId: e.clientId ?? null,
        account: e.acctNumber ?? null,
        symbol: contract?.localSymbol || contract?.symbol || '?',
        conId: contract?.conId ?? null,
        side: e.side ?? '',
        shares: Number(e.shares ?? 0),
        price: Number(e.price ?? 0),
        cumQty: num(e.cumQty),
        avgPrice: num(e.avgPrice),
        time: e.time ?? '',
        receivedAt: Date.now(),
      }
      this.emit('execution', ev)
      this.scheduleExecRefresh()
    })
    on(EventName.commissionReport, (r: CommissionReport) => {
      if (!r?.execId || this.seenCommission.has(r.execId)) return
      this.seenCommission.add(r.execId)
      if (this.seenCommission.size > 20_000) this.seenCommission = new Set([...this.seenCommission].slice(-10_000))
      this.emit('commission', { execId: r.execId, commission: num(r.commission), realizedPNL: num(r.realizedPNL) })
    })
    on(EventName.error, (err: Error, code: number, reqId: number) => {
      if (!(reqId >= ORDER_ID_FLOOR)) return
      const message = (err?.message ?? String(err)).slice(0, 400)
      const w = this.whatIf.get(reqId)
      if (w && !isNonFatalError(code, err)) {
        this.whatIf.delete(reqId)
        w.reject(new Error(`${code}: ${message}`))
        return
      }
      const lo = this.book.get(this.key(reqId, CLIENT_ID))
      if (lo) {
        lo.lastError = { code, message, at: Date.now() }
        this.changed()
      }
      this.emit('orderError', { orderId: reqId, code, message } satisfies OrderErrorEvent)
    })
  }

  private async onConnected(): Promise<void> {
    const api = this.api
    if (!api) return
    this.dropStreams()
    try {
      this.accounts = await api.getManagedAccounts()
    } catch (e) {
      this.lastError = `managed accounts: ${e instanceof Error ? e.message : e}`
    }
    const account = this.accounts[0]
    this.lastError = null
    console.log(`[ibkr] API session connected (${this.accounts.length} account(s), paper=${this.isPaper}, client ${CLIENT_ID})`)
    // Best data this username is entitled to: real-time where subscribed, else what IBKR offers for free.
    api.setMarketDataType(MarketDataType.DELAYED)
    this.changed()

    this.streamSubs.push(
      api.getAccountSummary('All', SUMMARY_TAGS).subscribe({
        next: (u) => {
          const perAcct = account ? u.all.get(account) : [...u.all.values()][0]
          if (!perAcct) return
          const pick = (tag: string) => {
            const byCcy = perAcct.get(tag)
            if (!byCcy) return { v: null as number | null, ccy: null as string | null }
            const [ccy, val] = byCcy.has('USD') ? ['USD', byCcy.get('USD')!] : [...byCcy.entries()][0]
            return { v: num(val.value), ccy }
          }
          const nl = pick('NetLiquidation')
          this.summary = {
            account: account ?? null,
            currency: nl.ccy,
            netLiquidation: nl.v,
            totalCash: pick('TotalCashValue').v,
            buyingPower: pick('BuyingPower').v,
            availableFunds: pick('AvailableFunds').v,
            grossPositionValue: pick('GrossPositionValue').v,
            excessLiquidity: pick('ExcessLiquidity').v,
            maintMargin: pick('MaintMarginReq').v,
          }
          this.changed()
        },
        error: (e) => this.noteStreamError('account summary', e),
      }),
    )

    if (account) {
      // Account updates carry the portfolio WITH IBKR's own marks (price/value/unrealized),
      // which positions-only streams don't.
      this.streamSubs.push(
        api.getAccountUpdates(account).subscribe({
          next: (u) => {
            const port = u.all.portfolio
            if (!port) return
            const rows: BrokerPosition[] = []
            for (const [acct, list] of port.entries()) {
              for (const p of list) {
                if (!p.pos) continue
                rows.push({
                  account: acct,
                  conId: p.contract.conId ?? null,
                  symbol: p.contract.localSymbol || p.contract.symbol || '?',
                  secType: String(p.contract.secType ?? ''),
                  currency: p.contract.currency ?? 'USD',
                  quantity: p.pos,
                  avgCost: num(p.avgCost),
                  marketPrice: num(p.marketPrice),
                  marketValue: num(p.marketValue),
                  unrealizedPnL: num(p.unrealizedPNL),
                  realizedPnL: num(p.realizedPNL),
                })
              }
            }
            this.positions = rows.sort((a, b) => Math.abs(b.marketValue ?? 0) - Math.abs(a.marketValue ?? 0))
            this.changed()
          },
          error: (e) => this.noteStreamError('portfolio', e),
        }),
        api.getPnL(account).subscribe({
          next: (p) => {
            this.pnl = { daily: num(p.dailyPnL), unrealized: num(p.unrealizedPnL), realized: num(p.realizedPnL) }
            this.changed()
          },
          error: (e) => this.noteStreamError('pnl', e),
        }),
      )
    }

    // Snapshot of every working order (all clients, no binding), then live updates for
    // future manual orders too — autoBind=false leaves their exchange queue position alone.
    try {
      await this.fetchOpenOrders()
    } catch (e) {
      this.noteStreamError('open orders', e)
    }
    if (CLIENT_ID === 0) this.raw?.reqAutoOpenOrders(false)
    void this.refreshExecutions()
    this.execTimer = setInterval(() => void this.refreshExecutions(), 60_000)
    this.emit('connected')
  }

  private noteStreamError(what: string, e: unknown): void {
    this.lastError = `${what}: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300)
    this.changed()
  }

  private execDebounce: NodeJS.Timeout | null = null
  private scheduleExecRefresh(): void {
    if (this.execDebounce) clearTimeout(this.execDebounce)
    this.execDebounce = setTimeout(() => void this.refreshExecutions(), 1_500)
  }

  private async refreshExecutions(): Promise<void> {
    if (!this.api || this.connection !== 'connected') return
    try {
      const rows = await this.api.getExecutionDetails({})
      this.executions = rows
        .map((r) => ({
          execId: r.execution.execId ?? '',
          time: r.execution.time ?? '',
          symbol: r.contract.localSymbol || r.contract.symbol || '?',
          side: r.execution.side ?? '',
          shares: r.execution.shares ?? 0,
          price: r.execution.price ?? 0,
          orderId: r.execution.orderId ?? 0,
          permId: r.execution.permId ?? null,
        }))
        .sort((a, b) => b.time.localeCompare(a.time))
        .slice(0, 100)
      this.changed()
    } catch (e) {
      this.noteStreamError('executions', e)
    }
  }

  /* ── order primitives (used by the manual ticket and the worker engine) ─ */

  private requireTrading(): { api: IBApiNext; raw: RawApi } {
    const blocked = this.tradingBlockedReason
    if (blocked) throw new Error(blocked)
    if (!this.api || !this.raw) throw new Error('No IBKR session')
    return { api: this.api, raw: this.raw }
  }

  /** Reserve `n` consecutive order ids (serialized, never reused, never below the floor). */
  allocateOrderIds(n: number): Promise<number> {
    const run = async () => {
      if (!this.api) throw new Error('No IBKR session')
      const fresh = await withTimeout(this.api.getNextValidOrderId(), 10_000, 'next order id')
      const base = Math.max(fresh > 0 ? fresh : 0, this.nextOrderId, ORDER_ID_FLOOR)
      this.nextOrderId = base + n
      return base
    }
    const p = this.idChain.then(run, run)
    this.idChain = p.catch(() => {})
    return p
  }

  /** Transmit a new order under a pre-allocated id. Registers it locally first. */
  submit(orderId: number, contract: Contract, order: Order): void {
    const { raw } = this.requireTrading()
    this.book.set(this.key(orderId, CLIENT_ID), {
      orderId,
      permId: null,
      parentId: order.parentId || null,
      clientId: CLIENT_ID,
      account: order.account ?? null,
      contract,
      order,
      status: 'ApiPending',
      filled: 0,
      remaining: Number(order.totalQuantity ?? 0),
      avgFillPrice: null,
      lastFillPrice: null,
      whyHeld: null,
      warning: null,
      lastError: null,
      updatedAt: Date.now(),
    })
    raw.placeOrder(orderId, contract, order)
  }

  /**
   * Modify one of our working orders: re-send IBKR's own latest copy of it with only the
   * patched fields changed (IBKR supports price/size/tif changes this way).
   */
  modify(orderId: number, patch: Partial<Order>, opts: { dropParent?: boolean } = {}): void {
    const { raw } = this.requireTrading()
    const lo = this.liveOrder(orderId)
    if (!lo) throw new Error(`order ${orderId} is unknown to this session`)
    const order: Order = { ...lo.order, ...patch, transmit: true, whatIf: false }
    if (opts.dropParent) order.parentId = 0
    raw.placeOrder(orderId, lo.contract, order)
  }

  cancel(orderId: number): void {
    if (!this.api || this.connection !== 'connected') throw new Error('IBKR session is not connected')
    if (!Number.isInteger(orderId) || orderId === 0) throw new Error('Invalid order id')
    this.api.cancelOrder(orderId)
  }

  /** Ask IBKR for every working order (all clients) and wait for the end marker. */
  fetchOpenOrders(): Promise<void> {
    if (!this.raw) return Promise.reject(new Error('No IBKR session'))
    const done = new Promise<void>((resolve) => this.openOrdersEnd.push(resolve))
    this.raw.reqAllOpenOrders()
    return withTimeout(done, 15_000, 'open orders')
  }

  /** Orders that finished (filled/cancelled) recently — for reconciliation after downtime. */
  fetchCompletedOrders(): Promise<{ contract: Contract; order: Order; orderState: OrderState }[]> {
    const raw = this.raw
    if (!raw) return Promise.reject(new Error('No IBKR session'))
    const rows: { contract: Contract; order: Order; orderState: OrderState }[] = []
    const onRow = (contract: Contract, order: Order, orderState: OrderState) => void rows.push({ contract, order, orderState })
    const p = new Promise<typeof rows>((resolve) => {
      const onEnd = () => {
        raw.off(EventName.completedOrder, onRow as (...a: unknown[]) => void)
        raw.off(EventName.completedOrdersEnd, onEnd)
        resolve(rows)
      }
      raw.on(EventName.completedOrder, onRow as (...a: unknown[]) => void)
      raw.on(EventName.completedOrdersEnd, onEnd)
    })
    raw.reqCompletedOrders(true)
    return withTimeout(p, 20_000, 'completed orders')
  }

  /** Today's executions (IBKR keeps the current day) — replayed through the 'execution' event. */
  async replayExecutions(): Promise<number> {
    if (!this.api) throw new Error('No IBKR session')
    this.seenExec.clear()
    const rows = await withTimeout(this.api.getExecutionDetails({}), 20_000, 'executions')
    return rows.length
  }

  /** IBKR's own margin/commission preview of an order (nothing is placed). */
  async preview(contract: Contract, order: Order): Promise<BrokerPreview> {
    const { raw } = this.requireTrading()
    const id = await this.allocateOrderIds(1)
    const state = await withTimeout(
      new Promise<OrderState>((resolve, reject) => {
        this.whatIf.set(id, { resolve, reject })
        raw.placeOrder(id, contract, { ...order, whatIf: true, transmit: true, parentId: 0 })
      }),
      15_000,
      'order preview',
    ).finally(() => this.whatIf.delete(id))
    return {
      commission: num(state.commission),
      minCommission: num(state.minCommission),
      maxCommission: num(state.maxCommission),
      initMarginChange: num(state.initMarginChange),
      maintMarginChange: num(state.maintMarginChange),
      equityWithLoanAfter: num(state.equityWithLoanAfter),
      warning: state.warningText || null,
    }
  }

  /* ── contracts + market data ─────────────────────────────────────────── */

  async resolveContract(inst: Instrument): Promise<ResolvedContract> {
    if (!this.api || this.connection !== 'connected') throw new Error('IBKR session is not connected')
    const secType = inst.secType ?? 'STK'
    const k = `${secType}:${inst.symbol}:${inst.exchange ?? ''}`
    const hit = this.contracts.get(k)
    if (hit) return hit
    const query: Contract =
      secType === 'IND'
        ? { symbol: inst.symbol, secType: SecType.IND, exchange: inst.exchange, currency: 'USD' }
        : { symbol: inst.symbol, secType: SecType.STK, exchange: 'SMART', currency: 'USD' }
    const details = await withTimeout(this.api.getContractDetails(query), 15_000, `contract ${inst.symbol}`)
    const usd = details.filter((d) => (d.contract.currency ?? 'USD') === 'USD')
    const pick =
      secType === 'STK'
        ? (usd.find((d) => /^(NYSE|NASDAQ|ARCA|AMEX|BATS|NYSE ?AMERICAN)$/i.test(d.contract.primaryExch ?? '')) ?? usd[0])
        : usd[0]
    if (!pick?.contract.conId) throw new Error(`IBKR has no US ${secType === 'IND' ? 'index' : 'stock'} "${inst.symbol}"`)
    const r: ResolvedContract = {
      conId: pick.contract.conId,
      symbol: pick.contract.symbol ?? inst.symbol,
      secType,
      exchange: secType === 'STK' ? 'SMART' : (pick.contract.exchange ?? inst.exchange ?? ''),
      primaryExchange: pick.contract.primaryExch ?? null,
      currency: pick.contract.currency ?? 'USD',
      longName: pick.longName ?? null,
      minTick: num(pick.minTick),
    }
    this.contracts.set(k, r)
    return r
  }

  /** IBKR TRADES bars, regular hours: daily bars dated YYYYMMDD, intraday stamped in epoch seconds. */
  async historicalBars(c: ResolvedContract, size: '5m' | '15m' | '1h' | '1d', duration: string): Promise<IbBar[]> {
    if (!this.api || this.connection !== 'connected') throw new Error('IBKR session is not connected')
    const bar = { '5m': BarSizeSetting.MINUTES_FIVE, '15m': BarSizeSetting.MINUTES_FIFTEEN, '1h': BarSizeSetting.HOURS_ONE, '1d': BarSizeSetting.DAYS_ONE }[size]
    return withTimeout(
      this.api.getHistoricalData(contractFor(c), undefined, duration, bar, WhatToShow.TRADES, 1, size === '1d' ? 1 : 2),
      30_000,
      `${c.symbol} ${size} bars`,
    )
  }

  /**
   * The contract's regular-hours calendar from IBKR ("20260927:CLOSED;20260928:0930-20260928:1600;…",
   * US/Eastern for US stocks, about a week ahead). Cached; refreshed in the background every 6 h.
   */
  liquidHours(c: ResolvedContract): string | null {
    let h = this.hours.get(c.conId)
    if (!h) {
      h = { text: null, at: 0, inflight: false }
      this.hours.set(c.conId, h)
    }
    const entry = h
    if (!entry.inflight && Date.now() - entry.at > 6 * 3600_000 && this.api && this.connection === 'connected') {
      entry.inflight = true
      withTimeout(this.api.getContractDetails(contractFor(c)), 15_000, 'trading hours')
        .then(
          (d) => {
            entry.text = d.find((x) => x.contract.conId === c.conId)?.liquidHours ?? d[0]?.liquidHours ?? null
            entry.at = Date.now()
          },
          () => {
            entry.at = Date.now() - 5 * 3600_000 // retry in about an hour
          },
        )
        .finally(() => {
          entry.inflight = false
        })
    }
    return entry.text
  }

  /** Stream quotes for a contract (ref-counted). Returns the unsubscribe function. */
  watchQuote(c: ResolvedContract, onQuote: (q: Quote) => void): () => void {
    let entry = this.quotes.get(c.conId)
    if (!entry) {
      entry = { sub: null, quote: { last: null, bid: null, ask: null, close: null, mode: 'none', at: 0, error: null }, listeners: new Set() }
      this.quotes.set(c.conId, entry)
    }
    entry.listeners.add(onQuote)
    if (!entry.sub && this.api) {
      const e = entry
      const contract: Contract =
        c.secType === 'IND'
          ? { conId: c.conId, symbol: c.symbol, secType: SecType.IND, exchange: c.exchange, currency: c.currency }
          : { conId: c.conId, symbol: c.symbol, secType: SecType.STK, exchange: 'SMART', currency: c.currency }
      e.sub = this.api.getMarketData(contract, '', false, false).subscribe({
        next: (u) => {
          const t = u.all as ReadonlyMap<number, { value?: number }>
          const v = (ids: number[]) => {
            for (const id of ids) {
              const x = num(t.get(id)?.value)
              if (x != null && x > 0) return x
            }
            return null
          }
          const keys = [...t.keys()]
          e.quote = {
            last: v([4, 68]),
            bid: v([1, 66]),
            ask: v([2, 67]),
            close: v([9, 75]),
            open: v([14, 76]),
            high: v([6, 72]),
            low: v([7, 73]),
            halted: (() => {
              const h = t.get(49)?.value
              return typeof h === 'number' ? h > 0 : e.quote.halted
            })(),
            mode: keys.some((k) => LIVE_TICKS.has(k)) ? 'live' : keys.some((k) => DELAYED_TICKS.has(k)) ? 'delayed' : e.quote.mode,
            at: Date.now(),
            error: null,
          }
          for (const l of e.listeners) l(e.quote)
        },
        error: (err: unknown) => {
          const msg = (err as { error?: Error; code?: number })?.error?.message ?? String(err)
          const code = (err as { code?: number })?.code
          e.quote = { ...e.quote, mode: 'none', error: `${code ?? ''} ${msg}`.trim().slice(0, 200), at: Date.now() }
          e.sub = null
          for (const l of e.listeners) l(e.quote)
        },
      })
    }
    if (entry.quote.at) onQuote(entry.quote)
    return () => {
      const cur = this.quotes.get(c.conId)
      if (!cur) return
      cur.listeners.delete(onQuote)
      if (!cur.listeners.size) {
        cur.sub?.unsubscribe()
        this.quotes.delete(c.conId)
      }
    }
  }

  /** One quote, waiting briefly for the first tick. */
  async snapshotQuote(c: ResolvedContract, waitMs = 4_000): Promise<Quote> {
    return new Promise((resolve) => {
      let stop: () => void = () => {}
      const t = setTimeout(() => {
        stop()
        resolve(this.quotes.get(c.conId)?.quote ?? { last: null, bid: null, ask: null, close: null, mode: 'none', at: Date.now(), error: 'no data' })
      }, waitMs)
      stop = this.watchQuote(c, (q) => {
        if (q.last != null || q.error) {
          clearTimeout(t)
          queueMicrotask(stop)
          resolve(q)
        }
      })
    })
  }

  /** Build IBKR order conditions from the spec's native conditions (instruments pre-resolved). */
  buildConditions(conds: NativeCondition[], logic: 'and' | 'or', resolved: Map<string, ResolvedContract>): OrderCondition[] {
    const conj = logic === 'and' ? ConjunctionConnection.AND : ConjunctionConnection.OR
    const ibTime = (s: string) => `${s.slice(0, 4)}${s.slice(5, 7)}${s.slice(8, 10)} ${s.slice(11)}:00 US/Eastern`
    return conds.map((c) => {
      switch (c.kind) {
        case 'price': {
          const r = resolved.get(instKey(c.instrument))!
          return new PriceCondition(c.value, TriggerMethod.Default, r.conId, r.exchange, c.op === '>=', conj)
        }
        case 'percentChange': {
          const r = resolved.get(instKey(c.instrument))!
          return new PercentChangeCondition(c.value, r.conId, r.exchange, c.op === '>=', conj)
        }
        case 'volume': {
          const r = resolved.get(instKey(c.instrument))!
          return new VolumeCondition(c.value, r.conId, r.exchange, c.op === '>=', conj)
        }
        case 'time':
          return new TimeCondition(ibTime(c.at), c.op === '>=', conj)
        case 'execution':
          return new ExecutionCondition('SMART', SecType.STK, c.symbol, conj)
        case 'margin':
          return new MarginCondition(c.value, c.op === '>=', conj)
      }
    })
  }

  /** Validate + place a single manual order from the Portfolio ticket. */
  async placeOrder(req: PlaceOrderRequest): Promise<number> {
    this.requireTrading()
    const symbol = String(req.symbol ?? '').trim().toUpperCase().replace(/\.US$/, '')
    if (!/^[A-Z][A-Z0-9.\-]{0,11}$/.test(symbol)) throw new Error('Invalid symbol')
    if (req.action !== 'BUY' && req.action !== 'SELL') throw new Error('Invalid side')
    const qty = Math.floor(Number(req.quantity))
    if (!(qty > 0 && qty <= MAX_ORDER_QTY)) throw new Error(`Quantity must be a whole number between 1 and ${MAX_ORDER_QTY}`)
    const typeMap: Record<PlaceOrderRequest['orderType'], OrderType> = {
      MKT: OrderType.MKT,
      LMT: OrderType.LMT,
      STP: OrderType.STP,
      'STP LMT': OrderType.STP_LMT,
    }
    const orderType = typeMap[req.orderType]
    if (!orderType) throw new Error('Invalid order type')
    const needsLimit = req.orderType === 'LMT' || req.orderType === 'STP LMT'
    const needsStop = req.orderType === 'STP' || req.orderType === 'STP LMT'
    const lmt = needsLimit ? Number(req.limitPrice) : undefined
    const stp = needsStop ? Number(req.stopPrice) : undefined
    if (needsLimit && !(lmt! > 0)) throw new Error('Limit price required')
    if (needsStop && !(stp! > 0)) throw new Error('Stop price required')
    if (req.tif !== 'DAY' && req.tif !== 'GTC') throw new Error('Invalid time-in-force')
    if (req.outsideRth && req.orderType === 'MKT') throw new Error('Market orders cannot run outside regular hours — use a limit')

    const contract = new Stock(symbol, 'SMART', 'USD')
    const order: Order = {
      action: req.action === 'BUY' ? OrderAction.BUY : OrderAction.SELL,
      orderType,
      totalQuantity: qty,
      lmtPrice: lmt,
      auxPrice: stp,
      tif: req.tif as TimeInForce,
      outsideRth: !!req.outsideRth,
      transmit: true,
      orderRef: 'libera',
      account: this.primaryAccount ?? undefined,
    }
    const id = await this.allocateOrderIds(1)
    this.submit(id, contract, order)
    this.scheduleExecRefresh()
    return id
  }

  cancelOrder(orderId: number): void {
    this.cancel(orderId)
  }

  currentMode(): BrokerMode {
    return this.mode
  }
}

export const instKey = (i: Instrument) => `${i.secType ?? 'STK'}:${i.symbol}:${i.exchange ?? ''}`

export function contractFor(c: ResolvedContract): Contract {
  return c.secType === 'IND'
    ? new Index(c.symbol, c.exchange, c.currency)
    : { conId: c.conId, symbol: c.symbol, secType: SecType.STK, exchange: 'SMART', currency: c.currency }
}

function toBrokerOrder(o: LiveOrder): BrokerOrder {
  // IBKR sends 0 for price fields an order type doesn't use (e.g. lmtPrice on a STP).
  const px = (v: unknown) => {
    const n = num(v)
    return n != null && n > 0 ? n : null
  }
  return {
    orderId: o.orderId,
    permId: o.permId,
    symbol: o.contract?.localSymbol || o.contract?.symbol || '?',
    action: String(o.order?.action ?? ''),
    orderType: String(o.order?.orderType ?? ''),
    quantity: Number(o.order?.totalQuantity ?? 0),
    limitPrice: px(o.order?.lmtPrice),
    stopPrice: px(o.order?.auxPrice),
    tif: o.order?.tif ? String(o.order.tif) : null,
    status: o.status,
    filled: o.filled,
    remaining: o.remaining,
    avgFillPrice: o.avgFillPrice,
    orderRef: o.order?.orderRef ?? null,
    clientId: o.clientId,
    workerId: null,
  }
}

export const ibkr = new IbkrClient()
ibkr.setMaxListeners(100) // one per open UI stream

/* ── supervisor ─────────────────────────────────────────────────────────── */

async function decrypt(cred: BrokerCredentialRow): Promise<{ username: string; password: string }> {
  return {
    username: await openSecret(cred.username_enc, credContext(cred.user_id, 'username')),
    password: await openSecret(cred.password_enc, credContext(cred.user_id, 'password')),
  }
}

/** Create the container from the stored credentials (explicit user action → 2FA prompt). */
export async function launchFromVault(): Promise<void> {
  const cred = await getActiveBrokerCredential('ibkr')
  if (!cred) throw new Error('No IBKR login stored')
  const { username, password } = await decrypt(cred)
  const mode = cred.mode as BrokerMode
  await startGateway({ username, password, mode })
  ibkr.start(mode)
}

let supervising = false
/** Keep the gateway + API session alive WITHOUT forcing needless 2FA prompts. */
async function superviseOnce(): Promise<void> {
  if (supervising) return
  supervising = true
  try {
    if (EXTERNAL_GATEWAY) {
      ibkr.start(process.env.IBKR_MODE === 'live' && liveAllowed() ? 'live' : 'paper')
      return
    }
    const cred = await getActiveBrokerCredential('ibkr')
    if (!cred) {
      if (ibkr.connection !== 'disconnected') ibkr.stop()
      return
    }
    const mode = cred.mode as BrokerMode
    const st = await containerState()
    if (st.exists && !st.running) {
      // Typically a host reboot: tmpfs secret gone, container stopped → restore + resume.
      const { password } = await decrypt(cred)
      await resumeGateway(password)
    }
    // A missing container is NOT auto-created here (that would fire a surprise 2FA push);
    // the user starts it from Settings.
    if (st.exists) ibkr.start(mode)
  } catch (e) {
    ibkr.lastError = `supervisor: ${e instanceof Error ? e.message : e}`.slice(0, 300)
  } finally {
    supervising = false
  }
}

export function startBrokerSupervisor(): void {
  setTimeout(() => void superviseOnce(), 5_000)
  setInterval(() => void superviseOnce(), 60_000).unref?.()
}
