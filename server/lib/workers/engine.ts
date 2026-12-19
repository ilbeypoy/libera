/**
 * Worker engine — runs approved workers against IBKR.
 *
 * State-based, not edge-based: after ANY change (order update, execution, quote, clock tick)
 * a worker's state is recomputed from its fill ledger + IBKR's order states, and every rule,
 * protection check and lifecycle transition is re-evaluated against that state. Restarts,
 * reconnects and out-of-order IBKR events therefore converge to the same result, and each
 * rule fires at most once (its id is persisted before its actions run).
 *
 * Safety invariants:
 *  - Every filled share has a stop at IBKR (one bracket per lot). If a stop disappears without
 *    us cancelling it, the lot is re-protected (after a short debounce, because IBKR's OCA
 *    cancel of a stop can arrive before the fill of its sibling target), and an entry whose
 *    stop died is cancelled before it can fill unprotected.
 *  - Rules only ever tighten stops, so automation can never exceed the approved max loss.
 *  - Closing never sells more than the worker holds, more than IBKR's position shows, or
 *    shares a still-live exit order could also fill.
 */
import { EventEmitter } from 'node:events'
import { nanoid } from 'nanoid'
import { OrderAction, OrderType, type Order, type TimeInForce } from '@stoqey/ib'
import * as db from '../../db'
import { tgSend } from '../telegram'
import {
  CLIENT_ID,
  FINAL_STATUSES,
  contractFor,
  instKey,
  type ExecEvent,
  type LiveOrder,
  type OrderErrorEvent,
  type Quote,
  type QuoteMode,
  type ResolvedContract,
} from '../ibkr/client'
import { BROKER_LABEL, BROKER_NAMES, brokerNameOfConId, brokerNameOfOrder, brokerOf, brokerOfOrder, connectedBrokers, liveSessions, onBroker, pickBroker, refreshBrokerUsers, type BrokerClient, type BrokerName } from '../broker'
import { compileWorker, describeRule, describeTrigger, etToEpoch, fmtPx, fmtUsd, indicatorText, planHash, reduceOrder, reduceTarget, roundTick, share6, stableHash } from './compile'
import { diffRevision, type ReviseTarget } from './revise'
import { IndicatorFeed, TIMEFRAMES, atr, completedBars, etClock, inRth, indicatorTimeframe, readIndicator, type Bar, type Reading, type Timeframe } from './indicators'
import { TradingCalendar, earningsMoment, nthSession, parseLiquidHours, rthMinutes, sessionsDue } from './calendar'
import { fiveMinSigma } from './profile'
import { buildProfile, planBasis, type StockProfile } from './stock-profile'
import { getMacroEvents, getNextEarnings, getNextExDividend } from '../eodhd'
import {
  DEFAULT_WORKER_LIMITS,
  WorkerLimitsSchema,
  WorkerSpecSchema,
  atr14Of,
  exprText,
  isExpr,
  operandIndicators,
  TRIGGER_METHOD,
  type BandEndReason,
  type BandRuntime,
  type BrokerPreview,
  type Action,
  type Operand,
  type PriceExpr,
  type EarningsDate,
  type Guard,
  type Indicator,
  type Instrument,
  type Trigger,
  type PlanOrder,
  type RebuildJob,
  type ReduceJob,
  type RevisionOp,
  type RiskCheck,
  type Rule,
  type WorkerDetail,
  type WorkerEventKind,
  type LimitSetting,
  type WorkerLimits,
  type WorkerLotState,
  type WorkerPlan,
  type WorkerRecord,
  type WorkerRuntime,
  type WorkerSpec,
  type WorkerStatus,
  type WorkerSummary,
} from '../../../shared/worker'

const DRAFT_TTL_MS = 24 * 3600_000
const MKT_DRAFT_TTL_MS = 15 * 60_000
const UNPROTECTED_GRACE_MS = 3_000
// Wait this long for IBKR to confirm the exit cancellations so the position goes out in ONE
// market order; after it, only the uncovered part is sold (never shares a live exit could sell).
const CLOSE_SETTLE_MS = 8_000
const CLOSE_RECANCEL_MS = 30_000
const ORPHAN_GRACE_MS = 15_000
const MAX_REPROTECT = 2
const MAX_CLOSE_ORDERS = 4
// A reduce waits this long for IBKR to confirm the cancelled exits; after it, nothing is sold and
// protection takes the lot over again.
const REDUCE_CANCEL_MS = 120_000
// A buy zone: after pulling its orders it waits this long before placing again (no churn at the edge),
// and re-prices a working limit at most this often.
const BAND_REPLACE_MS = 30_000
const BAND_REPRICE_MS = 15_000
// A trail rule moves a stop at most this often.
const TRAIL_MS = 10_000
// After a trading halt ends, market orders and new buys wait this long (the reopening is an auction).
const HALT_SETTLE_MS = 60_000

interface ZoneClock {
  /** Before the regular open, in it, after it (a session day), or a closed day. */
  phase: 'pre' | 'rth' | 'post' | 'closed'
  /** May a buy zone trade now (regular hours; with outsideRth also 04:00–20:00 ET)? */
  open: boolean
  sinceOpenMin: number
  toCloseMin: number
  date: string
}
const LIVE_STATUSES: WorkerStatus[] = ['waiting', 'working', 'open', 'closing', 'error']
// IBKR messages that are informational for an order (cancel confirmations, warnings).
const INFO_CODES = new Set([202, 399, 2109, 10349, 161, 10147, 10148, 10167, 10168])
// Modification errors worth one retry without parentId (TWS 10.30+ bracket-child behaviour).
const MODIFY_RETRY_CODES = new Set([105, 135, 10326])

type OrderRow = db.WorkerOrderRow
type FillRow = db.WorkerFillRow

interface Live {
  id: string
  userId: string
  rec: WorkerRecord
  contract: ResolvedContract | null
  orders: OrderRow[]
  fills: FillRow[]
  runtime: WorkerRuntime
  persisted: string
  pendingMods: Map<number, { patch: Partial<Order>; attempt: number; at: number; what: string }>
  quotes: Map<string, Quote>
  unwatch: (() => void)[]
  unprotectedSince: Map<number, number>
  reprotects: Map<number, number>
  infoSeen: Set<string>
  lastRecancel: number
  flatSince: number | null
  /** A waiting 'when' start has its contract resolved and its data watched. */
  armed: boolean
  /** Last IBKR data mode reported per instrument (re-watching doesn't repeat it). */
  dataModes: Map<string, QuoteMode>
  /** A buy zone's working limits: when each was last re-priced (order id → ms). */
  repriced: Map<number, number>
  /** The first trade seen after today's regular open (the session's opening price when bars lag). */
  firstPrint: { date: string; px: number } | null
  /** The last pre-market trade seen today (a buy zone's pre-market gate). */
  premarketLast: { date: string; px: number } | null
}

/* ── helpers ─────────────────────────────────────────────────────────── */

const parse = <T,>(s: string | null | undefined, fb: T): T => {
  if (!s) return fb
  try {
    return JSON.parse(s) as T
  } catch {
    return fb
  }
}
const isFinal = (s: string) => FINAL_STATUSES.has(s)
const isActive = (r: OrderRow) => !isFinal(r.status)
const round2 = (n: number) => Math.round(n * 100) / 100
const toTick = (p: number) => {
  const t = p >= 1 ? 0.01 : 0.0001
  return Number((Math.round(p / t) * t).toFixed(p >= 1 ? 2 : 4))
}
/** The IBKR adjustment an order still carries (trigger → new stop), from IBKR's own copy of it. */
function pendingAdjustment(orderId: number): { trigger: number; stop: number } | null {
  const o = brokerOfOrder(orderId).liveOrder(orderId)?.order
  const set = (n: unknown): n is number => typeof n === 'number' && n > 0 && n < 1e300
  if (!o || !set(o.triggerPrice) || !set(o.adjustedStopPrice) || !o.adjustedOrderType || String(o.adjustedOrderType) === 'None') return null
  return { trigger: o.triggerPrice, stop: o.adjustedStopPrice }
}
/** The compiler's card texts name IBKR; a card for another broker names its own (in place). */
export function relabelBroker(o: unknown, label: string): void {
  if (!o || typeof o !== 'object') return
  for (const [k, v] of Object.entries(o as Record<string, unknown>)) {
    if (typeof v === 'string') (o as Record<string, unknown>)[k] = v.replace(/\bIBKR\b/g, label)
    else relabelBroker(v, label)
  }
}
const ibDate = (et: string) => `${et.slice(0, 4)}${et.slice(5, 7)}${et.slice(8, 10)} ${et.slice(11)}:00 US/Eastern`
const execBase = (id: string) => id.replace(/\.\d+$/, '')
const msg = (e: unknown) => (e instanceof Error ? e.message : String(e))
const newBand = (since: number): BandRuntime => ({
  since,
  side: null,
  last: null,
  placed: 0,
  placedAt: null,
  pulledAt: null,
  told: { below: null, above: null },
  announced: false,
  deadline: null,
  skipDay: null,
  gated: null,
  noted: null,
  ended: null,
})
/** "3 sessions", "until 2026-10-02 16:00 ET", "until stopped". */
export const bandWindowText = (w: NonNullable<WorkerPlan['band']>['window']) =>
  w.kind === 'sessions' ? `${w.count} session${w.count === 1 ? '' : 's'}` : w.kind === 'until' ? `until ${w.at} ET` : 'until stopped'

function toRecord(r: db.WorkerRow): WorkerRecord {
  return {
    id: r.id,
    name: r.name,
    symbol: r.symbol,
    side: r.side as 'long' | 'short',
    status: r.status as WorkerStatus,
    spec: parse(r.spec, {} as WorkerSpec),
    plan: parse(r.plan, {} as WorkerPlan),
    summary: parse(r.summary, {} as WorkerSummary),
    planHash: r.plan_hash,
    checks: parse<RiskCheck[]>(r.checks, []),
    preview: parse<BrokerPreview | null>(r.preview, null),
    runtime: parse<WorkerRuntime | null>(r.runtime, null),
    chatId: r.chat_id,
    account: r.account,
    error: r.error,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    approvedAt: r.approved_at,
    endedAt: r.ended_at,
    groupId: r.group_id ?? null,
    groupKey: r.group_key ?? null,
    revises: r.revises ?? null,
    version: r.version ?? 1,
  }
}

/** What running workers report to listeners ('event'), e.g. Telegram trade notifications. */
export interface WorkerEngineEvent {
  userId: string
  workerId: string
  kind: string
  message: string
  data?: unknown
}
/** Data of the 'revision' event: a change card the user approved, now being applied. */
export interface RevisionEventData {
  version: number
  ops: RevisionOp[]
}
/** Data of the 'insurance' (IBKR adjusted a stop), 'protect' (a lot took profit) and 'stall' (a target lowered) events. */
export interface GuardEventData {
  moved: { lot: number; from: number; to: number }[]
  /** 'insurance': the price that armed it. */
  trigger?: number
  /** 'stall': the trading minutes the target had near the zone. */
  minutes?: number
}
/** Data of a buy zone's events: 'band-in' (orders placed), 'band-out' (the price left it, reported), 'band-end' (it stopped watching). */
export interface BandEventData {
  last: number | null
  min: number
  max: number
  side?: 'below' | 'above'
  /** band-in: the limit, lots and shares placed, and whether this placement is worth a message. */
  limit?: number
  lots?: number[]
  shares?: number
  tell?: boolean
  /** band-end */
  reason?: BandEndReason
  text?: string
  invalid?: number | null
  /** band-skip: the no-chase level that was reached (null: a side set to skipDay). */
  chase?: number | null
  /** band-day: sessions left in the window (null: no end). */
  left?: number | null
}
export interface FillEventData {
  execId: string
  orderId: number
  /** entry | tp | sl | close (a close with lot > 0 is a partial close, lot 0 the full close). */
  role: string
  lot: number
  tier: number | null
  side: string
  shares: number
  price: number
}

const initRuntime = (plan: WorkerPlan): WorkerRuntime => ({
  lots: plan.lots.map((l) => ({
    lot: l.lot,
    qty: l.qty,
    entryFilled: 0,
    entryDone: false,
    tpFilled: 0,
    slFilled: 0,
    closeFilled: 0,
    open: 0,
    stop: l.sl.stop,
    target: l.tp?.price ?? null,
  })),
  avgEntry: null,
  realized: 0,
  commissions: 0,
  firedRules: [],
  emitted: [],
  activatedAt: null,
  entryFilledAt: null,
  closedAt: null,
  closeReason: null,
  closingSince: null,
  attention: null,
})

/** Every indicator a spec reads (rule triggers, guards, a 'when' start). */
export function indicatorsOf(spec: WorkerSpec, skipRules: string[] = []): Indicator[] {
  const out: Indicator[] = []
  const trig = (t: Trigger) => {
    if (t.on !== 'indicator') return
    out.push(t.left, ...operandIndicators(t.right))
  }
  for (const r of spec.rules) {
    if (skipRules.includes(r.id)) continue
    trig(r.when)
    for (const g of r.if) if (g.kind === 'indicator') out.push(g.left, ...operandIndicators(g.right))
    for (const a of r.then) if (a.do === 'moveStop' && isExpr(a.to)) out.push(...operandIndicators(a.to))
  }
  if (spec.start?.kind === 'when') trig(spec.start.trigger)
  // The worker's own entry is not a market series.
  return out.filter((i) => i.kind !== 'entry')
}

/** Every instrument a spec needs IBKR to know (entry conditions, price triggers, price guards). */
export function referencedInstruments(spec: WorkerSpec): Instrument[] {
  const own: Instrument = { symbol: spec.symbol, secType: 'STK' }
  const out = new Map<string, Instrument>([[instKey(own), own]])
  const add = (i: Instrument | undefined) => {
    const x = i ?? own
    out.set(instKey(x), x)
  }
  for (const c of spec.entry.conditions) if ('instrument' in c) add(c.instrument)
  for (const a of spec.entry.adds ?? []) for (const c of a.conditions) if ('instrument' in c) add(c.instrument)
  for (const r of spec.rules) {
    if (r.when.on === 'price') add(r.when.instrument)
    for (const g of r.if) if (g.kind === 'price') add(g.instrument)
  }
  if (spec.start?.kind === 'when' && spec.start.trigger.on === 'price') add(spec.start.trigger.instrument)
  for (const ind of indicatorsOf(spec)) add(ind.instrument)
  return [...out.values()]
}

/** Instruments whose live price our engine must watch (price/indicator triggers and guards, a 'when' start). */
function watchedInstruments(spec: WorkerSpec, fired: string[]): Instrument[] {
  const own: Instrument = { symbol: spec.symbol, secType: 'STK' }
  const out = new Map<string, Instrument>()
  const add = (i: Instrument | undefined) => out.set(instKey(i ?? own), i ?? own)
  for (const r of spec.rules) {
    if (fired.includes(r.id)) continue
    if (r.when.on === 'price') add(r.when.instrument)
    for (const g of r.if) if (g.kind === 'price') add(g.instrument)
  }
  if (spec.start?.kind === 'when' && spec.start.trigger.on === 'price') add(spec.start.trigger.instrument)
  for (const ind of indicatorsOf(spec, fired)) add(ind.instrument)
  if (spec.insurance?.stall?.on) add(undefined) // the stall insurance watches its own stock's price
  if (spec.entry.band) add(undefined) // a buy zone is judged on its stock's live price
  if (spec.rules.some((r) => !fired.includes(r.id) && (r.when.on === 'open' || r.then.some((a) => a.do === 'moveStop' && isExpr(a.to))))) add(undefined)
  if (spec.rules.some((r) => r.then.some((a) => a.do === 'trail'))) add(undefined) // a trail keeps following the price after its rule fired
  return [...out.values()]
}

/** IBKR bar → indicator bar (daily bars are dated; intraday bars are epoch seconds). */
function toBar(b: { time?: string; open?: number; high?: number; low?: number; close?: number; volume?: number; WAP?: number }): Bar | null {
  if (!b.time || b.close == null) return null
  const daily = /^\d{8}$/.test(b.time)
  const date = daily ? `${b.time.slice(0, 4)}-${b.time.slice(4, 6)}-${b.time.slice(6, 8)}` : null
  const t = daily ? etToEpoch(`${date} 00:00`) : Number(b.time) * 1000
  if (!Number.isFinite(t)) return null
  const c = b.close
  return { t, date, o: b.open ?? c, h: b.high ?? c, l: b.low ?? c, c, v: Math.max(0, b.volume ?? 0), wap: b.WAP != null && b.WAP > 0 ? b.WAP : null }
}

/** When a completed bar of `tf` that started at `t` closed (daily bars: 16:00 ET of their date). */
const barClosedAt = (t: number, tf: Timeframe) => (tf === '1d' ? t + 16 * 3600_000 : t + TIMEFRAMES[tf].ms)

/** "RSI 14 (daily) 22.0" — value formatting per indicator. */
function fmtIndicator(ind: Indicator, v: number): string {
  if (ind.kind === 'rsi') return v.toFixed(1)
  if (ind.kind === 'rvol') return `${v.toFixed(2)}×`
  return fmtPx(v)
}

/* ── engine ──────────────────────────────────────────────────────────── */

export class WorkerEngine extends EventEmitter {
  private live = new Map<string, Live>()
  private byOrder = new Map<number, string>() // our order id → worker id
  private queues = new Map<string, Promise<void>>()
  private ticking = new Set<string>()
  private endedEmitted = new Map<string, WorkerEventKind[]>()
  private pendingCommission = new Map<string, number>() // commission reports that beat their fill
  private lastFault = new Map<string, { text: string; at: number }>()
  private started = false
  // Resolved contracts of every instrument a live worker reads (by instrument key and by conId).
  private instContracts = new Map<string, ResolvedContract>()
  private contractsById = new Map<number, ResolvedContract>()
  /** Who reads each contract: its bars are fetched through one of those users' own broker session. */
  private contractUsers = new Map<number, Set<string>>()
  /** IBKR bars for indicator, session and earnings rules. */
  readonly feed = new IndicatorFeed(async (conId, tf) => {
    const c = this.contractsById.get(conId)
    if (!c) throw new Error(`contract ${conId} is not resolved`)
    const name = brokerNameOfConId(conId)
    const users = [...(this.contractUsers.get(conId) ?? [])]
    const user = users.find((u) => brokerOf(u, name).connection === 'connected') ?? users[0]
    const raw = await brokerOf(user, name).historicalBars(c, tf, TIMEFRAMES[tf].duration)
    return raw.map(toBar).filter((b): b is Bar => b != null)
  })

  async start(): Promise<void> {
    if (this.started) return
    this.started = true
    await refreshBrokerUsers()
    // One listener per broker kind: Robinhood's hub carries every user's book, IBKR is one session.
    // Order ids are unique across all of them, so an event finds its worker by id alone.
    for (const name of BROKER_NAMES) {
      onBroker(name, 'order', (lo: LiveOrder) => this.onLiveOrder(lo))
      onBroker(name, 'execution', (e: ExecEvent) => this.onExecution(e))
      onBroker(name, 'commission', (c: { execId: string; commission: number | null }) => this.onCommission(c))
      onBroker(name, 'orderError', (e: OrderErrorEvent) => this.onOrderError(e))
      onBroker(name, 'connected', (user: string | null) => void this.reconcileAll(name, user))
    }
    for (const r of await db.listWorkerRowsByStatus(LIVE_STATUSES)) await this.load(r)
    setInterval(() => this.tick(), 1_000).unref?.()
    setInterval(() => void this.expireDrafts(), 60_000).unref?.()
    for (const s of liveSessions()) void this.reconcileAll(s.broker, s.user)
  }

  private async load(r: db.WorkerRow): Promise<Live> {
    const rec = toRecord(r)
    const l: Live = {
      id: r.id,
      userId: r.user_id,
      rec,
      contract: parse<ResolvedContract | null>(r.contract, null),
      orders: await db.listWorkerOrderRows(r.id),
      fills: await db.listWorkerFillRows(r.id),
      runtime: rec.runtime ?? initRuntime(rec.plan),
      persisted: r.runtime ?? '',
      pendingMods: new Map(),
      quotes: new Map(),
      unwatch: [],
      unprotectedSince: new Map(),
      reprotects: new Map(),
      infoSeen: new Set(),
      lastRecancel: 0,
      flatSince: null,
      armed: false,
      dataModes: new Map(),
      repriced: new Map(),
      firstPrint: null,
      premarketLast: null,
    }
    this.live.set(l.id, l)
    for (const o of l.orders) if (o.client_id === CLIENT_ID) this.byOrder.set(o.order_id, l.id)
    // Cross-worker triggers may reference workers that already ended.
    const refs = new Set<string>()
    for (const rule of rec.spec.rules) if (rule.when.on === 'worker') refs.add(rule.when.workerId)
    if (rec.spec.start?.kind === 'afterWorker') refs.add(rec.spec.start.workerId)
    for (const id of refs)
      if (!this.live.has(id) && !this.endedEmitted.has(id)) {
        const other = await db.getWorkerRow(id)
        this.endedEmitted.set(id, parse<WorkerRuntime | null>(other?.runtime, null)?.emitted ?? [])
      }
    return l
  }

  private enqueue(id: string, fn: () => Promise<void> | void): Promise<void> {
    const prev = this.queues.get(id) ?? Promise.resolve()
    const next = prev
      .then(fn)
      .catch((e) => {
        const text = `engine error: ${msg(e)}`.slice(0, 500)
        const last = this.lastFault.get(id)
        if (last && last.text === text && Date.now() - last.at < 60_000) return // a stuck condition must not flood the log
        this.lastFault.set(id, { text, at: Date.now() })
        console.error(`[workers] ${id}:`, e)
        void db.addWorkerEvent(id, 'fault', text)
      })
    this.queues.set(id, next)
    return next
  }

  private async event(l: Live | string, kind: string, message: string, data?: unknown): Promise<void> {
    const id = typeof l === 'string' ? l : l.id
    // The engine's wording names IBKR; a Robinhood worker's log names its own broker.
    if (typeof l !== 'string' && this.bkName(l) !== 'ibkr') message = message.replace(/\bIBKR\b/g, BROKER_LABEL[this.bkName(l)])
    await db.addWorkerEvent(id, kind, message, data)
    this.emit('change', id)
    // Running workers' events also go to listeners (Telegram trade notifications).
    if (typeof l !== 'string') this.emit('event', { userId: l.userId, workerId: l.id, kind, message, data } satisfies WorkerEngineEvent)
  }

  /** Clock pass (time/elapsed rules, grace periods, close retries). At most one queued per worker. */
  private tick(): void {
    for (const l of this.live.values()) {
      if (this.ticking.has(l.id)) continue
      this.ticking.add(l.id)
      void this.enqueue(l.id, () => this.step(l)).finally(() => this.ticking.delete(l.id))
    }
  }

  /* ── IBKR event intake ─────────────────────────────────────────────── */

  private onLiveOrder(lo: LiveOrder): void {
    if (lo.clientId !== null && lo.clientId !== CLIENT_ID) return
    const wid = this.byOrder.get(lo.orderId)
    const l = wid ? this.live.get(wid) : undefined
    if (!l) return
    void this.enqueue(l.id, async () => {
      const row = l.orders.find((o) => o.order_id === lo.orderId && o.client_id === CLIENT_ID)
      if (!row) return
      await this.applyLive(l, row, lo)
      await this.step(l)
    })
  }

  private async applyLive(l: Live, row: OrderRow, lo: LiveOrder): Promise<void> {
    const patch: Partial<OrderRow> = {}
    if (lo.status && lo.status !== row.status && !(row.status === 'Filled' && lo.status !== 'Filled')) patch.status = lo.status
    if (lo.permId && lo.permId !== row.perm_id) patch.perm_id = lo.permId
    if (lo.filled > row.filled) patch.filled = lo.filled
    if (lo.avgFillPrice != null && lo.avgFillPrice > 0 && lo.avgFillPrice !== row.avg_fill_price) patch.avg_fill_price = lo.avgFillPrice
    const o = lo.order
    if (o) {
      const qty = Number(o.totalQuantity)
      if (Number.isFinite(qty) && qty > 0 && qty !== row.quantity) patch.quantity = qty
      const lmt = typeof o.lmtPrice === 'number' && o.lmtPrice > 0 && o.lmtPrice < 1e300 ? o.lmtPrice : null
      const stop =
        row.order_type === 'TRAIL'
          ? typeof o.trailStopPrice === 'number' && o.trailStopPrice > 0 && o.trailStopPrice < 1e300
            ? o.trailStopPrice
            : null
          : typeof o.auxPrice === 'number' && o.auxPrice > 0 && o.auxPrice < 1e300
            ? o.auxPrice
            : null
      if (lmt != null && lmt !== row.limit_price && row.order_type !== 'MKT') patch.limit_price = lmt
      if (stop != null && stop !== row.stop_price && (row.role === 'sl' || row.order_type.startsWith('STP'))) patch.stop_price = stop
    }
    if (lo.lastError && `${lo.lastError.code}: ${lo.lastError.message}` !== row.last_error && !INFO_CODES.has(lo.lastError.code))
      patch.last_error = `${lo.lastError.code}: ${lo.lastError.message}`.slice(0, 300)
    const pm = l.pendingMods.get(row.order_id)
    if (!Object.keys(patch).length && !pm) return
    const prevStop = row.stop_price
    if (Object.keys(patch).length) {
      Object.assign(row, patch)
      await db.updateWorkerOrderRow(row.id, patch)
    }
    // A stop that moved at IBKR without a change of ours: its adjustment (insurance) fired.
    if (patch.stop_price != null && prevStop != null && !pm && row.role === 'sl' && row.order_type !== 'TRAIL') {
      const pl = l.rec.plan.lots.find((p) => p.lot === row.lot)
      const long = l.rec.side === 'long'
      if (pl?.sl.adjust && (long ? patch.stop_price > prevStop : patch.stop_price < prevStop)) {
        const insured = pl.insurance?.trigger != null
        await this.event(
          l,
          insured ? 'insurance' : 'adjusted',
          `${insured ? 'Insurance' : 'Adjusted stop'}: ${l.rec.symbol} reached ${fmtPx(pl.sl.adjust.trigger)} — IBKR moved lot ${row.lot}'s stop ${fmtPx(prevStop)} → ${fmtPx(patch.stop_price)}${insured ? ' (fee-covered break-even)' : ''}`,
          { moved: [{ lot: row.lot, from: prevStop, to: patch.stop_price }], trigger: pl.sl.adjust.trigger } satisfies GuardEventData,
        )
      }
    }
    if (pm) {
      const want = pm.patch
      const adjNow = lo.order?.adjustedStopPrice
      const ok =
        (want.auxPrice == null || Math.abs((row.stop_price ?? 0) - want.auxPrice) < 1e-9) &&
        (want.lmtPrice == null || Math.abs((row.limit_price ?? 0) - want.lmtPrice) < 1e-9) &&
        (want.totalQuantity == null || row.quantity === Number(want.totalQuantity)) &&
        (want.adjustedStopPrice == null || (typeof adjNow === 'number' && Math.abs(adjNow - want.adjustedStopPrice) < 1e-9))
      if (ok) {
        l.pendingMods.delete(row.order_id)
        await this.event(l, 'modified', `IBKR confirmed: ${pm.what}`)
      }
    }
    if (patch.status) this.emit('change', l.id)
  }

  private onExecution(e: ExecEvent): void {
    if (e.clientId != null && e.clientId !== CLIENT_ID) return
    const wid = this.byOrder.get(e.orderId)
    const l = wid ? this.live.get(wid) : undefined
    if (!l) return
    void this.enqueue(l.id, async () => {
      const row = l.orders.find((o) => o.order_id === e.orderId && o.client_id === CLIENT_ID)
      if (!row) return
      const changed = await db.upsertWorkerFill({
        exec_base: execBase(e.execId),
        exec_id: e.execId,
        worker_id: l.id,
        order_row: row.id,
        order_id: row.order_id,
        role: row.role,
        lot: row.lot,
        side: e.side,
        shares: e.shares,
        price: e.price,
        time: e.time,
        at: e.receivedAt,
      })
      if (!changed) return
      const early = this.pendingCommission.get(execBase(e.execId))
      if (early != null) {
        this.pendingCommission.delete(execBase(e.execId))
        await db.setWorkerFillCommission(execBase(e.execId), early)
      }
      l.fills = await db.listWorkerFillRows(l.id)
      const tag = row.role === 'entry' ? 'Entry' : row.role === 'close' ? 'Close' : `${row.role.toUpperCase()}${row.tier ?? ''}`
      await this.event(l, 'fill', `${tag}${row.lot ? ` · lot ${row.lot}` : ''}: ${e.side === 'BOT' ? 'bought' : 'sold'} ${e.shares} @ ${fmtPx(e.price)}`, {
        execId: e.execId,
        orderId: row.order_id,
        role: row.role,
        lot: row.lot,
        tier: row.tier,
        side: e.side,
        shares: e.shares,
        price: e.price,
      } satisfies FillEventData)
      await this.step(l)
    })
  }

  private onCommission(c: { execId: string; commission: number | null }): void {
    if (c.commission == null) return
    const base = execBase(c.execId)
    for (const l of this.live.values()) {
      const f = l.fills.find((x) => x.exec_base === base)
      if (!f) continue
      void this.enqueue(l.id, async () => {
        f.commission = c.commission
        await db.setWorkerFillCommission(base, c.commission!)
        await this.step(l)
      })
      return
    }
    // Usually the report trails its execution; if it arrives first, hold it for the fill.
    this.pendingCommission.set(base, c.commission)
    if (this.pendingCommission.size > 2_000) this.pendingCommission.delete(this.pendingCommission.keys().next().value!)
  }

  private onOrderError(e: OrderErrorEvent): void {
    const wid = this.byOrder.get(e.orderId)
    const l = wid ? this.live.get(wid) : undefined
    if (!l) return
    void this.enqueue(l.id, async () => {
      const row = l.orders.find((o) => o.order_id === e.orderId && o.client_id === CLIENT_ID)
      if (!row) return
      const pm = l.pendingMods.get(e.orderId)
      if (pm && MODIFY_RETRY_CODES.has(e.code) && pm.attempt === 1) {
        pm.attempt = 2
        try {
          this.bk(l).modify(e.orderId, pm.patch, { dropParent: true })
          await this.event(l, 'modify-retry', `IBKR refused the change (${e.code}: ${e.message}) — retrying without the parent link: ${pm.what}`)
        } catch (err) {
          await this.event(l, 'modify-failed', `${pm.what} — ${msg(err)}`)
        }
        return
      }
      if (pm && !INFO_CODES.has(e.code)) {
        l.pendingMods.delete(e.orderId)
        await this.event(l, 'modify-failed', `IBKR refused: ${pm.what} (${e.code}: ${e.message})`)
      }
      const info = INFO_CODES.has(e.code) || (e.code >= 2100 && e.code < 2200)
      const key = `${e.orderId}:${e.code}`
      if (info) {
        if (e.code === 202 || l.infoSeen.has(key)) return
        l.infoSeen.add(key)
        await this.event(l, 'broker-info', `${row.plan_key}: ${e.message} (${e.code})`)
        return
      }
      row.last_error = `${e.code}: ${e.message}`.slice(0, 300)
      await db.updateWorkerOrderRow(row.id, { last_error: row.last_error })
      await this.event(l, 'broker-error', `${row.plan_key} (${row.action} ${row.quantity} ${row.order_type}): ${e.message} (${e.code})`)
      await this.step(l)
    })
  }

  /* ── state ─────────────────────────────────────────────────────────── */

  private recompute(l: Live): void {
    const plan = l.rec.plan
    const dir = plan.side === 'long' ? 1 : -1
    const sum = (a: FillRow[]) => a.reduce((x, f) => x + f.shares, 0)
    const vwap = (a: FillRow[]) => {
      const s = sum(a)
      return s ? a.reduce((x, f) => x + f.shares * f.price, 0) / s : null
    }
    // A reduce order belongs to its lot; a full close (lot 0) is spread over the lots in order.
    const closeFills = l.fills.filter((f) => f.role === 'close')
    const pooled = closeFills.filter((f) => !f.lot)
    const pooledVwap = vwap(pooled)
    let closeLeft = sum(pooled)
    let realized = 0
    const rowsFilled = (lot: number, role: string) =>
      l.orders.filter((o) => o.lot === lot && o.role === role).reduce((x, o) => x + (o.filled || 0), 0)
    // A buy zone still watching will place a lot again: only a lot it bought part of is done buying
    // (its other shares are dropped); once the zone has ended, whatever it did not buy is done.
    const zone = plan.band ? (l.runtime.band?.ended ? 'ended' : 'watching') : null
    const lots: WorkerLotState[] = plan.lots.map((pl) => {
      const ent = l.fills.filter((f) => f.lot === pl.lot && f.role === 'entry')
      const tp = l.fills.filter((f) => f.lot === pl.lot && f.role === 'tp')
      const sl = l.fills.filter((f) => f.lot === pl.lot && f.role === 'sl')
      // Fills are the ledger; IBKR's reported order fill counts cover events still in flight.
      const entryFilled = Math.max(sum(ent), rowsFilled(pl.lot, 'entry'))
      const tpFilled = Math.max(sum(tp), rowsFilled(pl.lot, 'tp'))
      const slFilled = Math.max(sum(sl), rowsFilled(pl.lot, 'sl'))
      const own = closeFills.filter((f) => f.lot === pl.lot)
      const lotAvg = vwap(ent) ?? pl.entry?.ref ?? plan.entryRef
      for (const f of [...tp, ...sl, ...own]) realized += f.shares * (f.price - lotAvg) * dir
      const ownClosed = Math.max(sum(own), rowsFilled(pl.lot, 'close'))
      let open = Math.max(0, share6(entryFilled - tpFilled - slFilled - ownClosed))
      const pooledClosed = Math.min(open, closeLeft)
      closeLeft -= pooledClosed
      open = share6(open - pooledClosed)
      if (pooledClosed && pooledVwap != null) realized += pooledClosed * (pooledVwap - lotAvg) * dir
      const closeFilled = ownClosed + pooledClosed
      const entryRows = l.orders.filter((o) => o.lot === pl.lot && o.role === 'entry')
      const pick = (role: string) => {
        const rows = l.orders.filter((o) => o.lot === pl.lot && o.role === role)
        return rows.filter(isActive).at(-1) ?? rows.at(-1)
      }
      return {
        lot: pl.lot,
        qty: pl.qty,
        entryFilled,
        entryDone:
          entryFilled >= pl.qty ||
          (zone === 'ended'
            ? entryRows.every((o) => isFinal(o.status))
            : entryRows.length > 0 && entryRows.every((o) => isFinal(o.status)) && (zone !== 'watching' || entryFilled > 0)),
        tpFilled,
        slFilled,
        closeFilled,
        open,
        stop: pick('sl')?.stop_price ?? pl.sl.stop,
        target: pick('tp')?.limit_price ?? pl.tp?.price ?? null,
      }
    })
    const entries = l.fills.filter((f) => f.role === 'entry')
    const rt = l.runtime
    rt.lots = lots
    rt.avgEntry = vwap(entries)
    rt.realized = round2(realized)
    rt.commissions = round2(l.fills.reduce((x, f) => x + (f.commission ?? 0), 0))
    if (rt.entryFilledAt == null && entries.length) rt.entryFilledAt = Math.min(...entries.map((f) => f.at))
  }

  private openQty(l: Live): number {
    return l.runtime.lots.reduce((a, x) => a + x.open, 0)
  }

  /** Entered and fully exited — its remaining exit order is being cancelled by IBKR's OCA. */
  private lotExited(l: Live, lot: number): boolean {
    const x = l.runtime.lots.find((y) => y.lot === lot)
    return !!x && x.entryDone && x.entryFilled > 0 && x.open <= 0
  }

  private anyEntryFill(l: Live): boolean {
    return l.runtime.lots.some((x) => x.entryFilled > 0)
  }

  /** Ladder tier of a lot: its TP / SL tier, or which entry tier buys it (1 = first entry, 2.. = adds). */
  private tierOf(l: Live, lot: number, ladder: 'entry' | 'tp' | 'sl'): number | null {
    const pl = l.rec.plan.lots.find((x) => x.lot === lot)
    if (ladder === 'entry') return pl ? (pl.entry?.tier ?? 1) : null
    return ladder === 'tp' ? (pl?.tp?.tier ?? null) : (pl?.sl.tier ?? null)
  }

  private filledAny(l: Live, what: 'entry' | 'tp' | 'sl', tier?: number): boolean {
    return l.runtime.lots.some((x) => {
      const n = what === 'entry' ? x.entryFilled : what === 'tp' ? x.tpFilled : x.slFilled
      return n > 0 && (tier == null || this.tierOf(l, x.lot, what) === tier)
    })
  }

  private filledComplete(l: Live, what: 'entry' | 'tp' | 'sl', tier?: number): boolean {
    const lots = l.runtime.lots
    if (what === 'entry') {
      const mine = tier == null ? lots : lots.filter((x) => this.tierOf(l, x.lot, 'entry') === tier)
      return mine.length > 0 && mine.every((x) => x.entryDone) && mine.some((x) => x.entryFilled > 0)
    }
    const tiers =
      tier != null
        ? [tier]
        : [...new Set(lots.map((x) => this.tierOf(l, x.lot, what)).filter((t): t is number => t != null))]
    const done = (x: WorkerLotState) => (what === 'tp' ? x.tpFilled : x.slFilled)
    return tiers.some((t) => {
      const mine = lots.filter((x) => this.tierOf(l, x.lot, what) === t)
      if (!mine.length || !mine.every((x) => x.entryDone) || !mine.some((x) => x.entryFilled > 0)) return false
      // Shares a reduce sold never reach this ladder.
      return mine.some((x) => done(x) > 0) && mine.every((x) => done(x) >= x.entryFilled - x.closeFilled)
    })
  }

  /** Average fill of a lot's entry, or its planned entry price before any fill. */
  private lotEntry(l: Live, lot: number): number {
    const fills = l.fills.filter((f) => f.lot === lot && f.role === 'entry')
    const q = fills.reduce((a, f) => a + f.shares, 0)
    if (q) return fills.reduce((a, f) => a + f.shares * f.price, 0) / q
    return l.rec.plan.lots.find((p) => p.lot === lot)?.entry?.ref ?? l.rec.plan.entryRef
  }

  private emittedOf(workerId: string): WorkerEventKind[] {
    return this.live.get(workerId)?.runtime.emitted ?? this.endedEmitted.get(workerId) ?? []
  }

  private async lifecycle(l: Live, kind: WorkerEventKind, text: string): Promise<void> {
    if (l.runtime.emitted.includes(kind)) return
    l.runtime.emitted.push(kind)
    await this.event(l, 'lifecycle', text)
    this.emit('lifecycle', { userId: l.userId, workerId: l.id, kind })
    for (const other of this.live.values())
      if (other.userId === l.userId && other.id !== l.id) void this.enqueue(other.id, () => this.step(other))
  }

  /** The whole state machine. Always runs inside the worker's queue. */
  private async step(l: Live): Promise<void> {
    if (!this.live.has(l.id)) return
    const status = l.rec.status
    if (status === 'waiting') {
      const s = l.rec.spec.start
      if (s.kind === 'afterWorker' && this.emittedOf(s.workerId).includes(s.event)) {
        await this.event(l, 'start', `Start condition met (worker ${s.workerId} → ${s.event})`)
        await this.activate(l)
      }
      if (s.kind === 'when') {
        const now = Date.now()
        l.runtime.armedAt ??= now
        if (!l.armed) await this.arm(l)
        const online = this.bk(l).connection === 'connected' && !this.bk(l).tradingBlockedReason
        if (online && l.contract && this.conditionMet(l, s.trigger, 'start', l.runtime.armedAt, now)) {
          await this.event(l, 'start', `Start condition met — ${describeTrigger(s.trigger, l.rec.spec, {}, l.rec.plan.earnings)}${this.nowText(l, null)}`)
          await this.activate(l)
        }
        await this.persist(l)
      }
      return
    }
    this.recompute(l)
    const rt = l.runtime
    if (this.anyEntryFill(l)) {
      await this.lifecycle(l, 'entryFilled', `Entry filled (${rt.lots.reduce((a, x) => a + x.entryFilled, 0)} sh, avg ${fmtPx(rt.avgEntry ?? 0)})`)
      if (l.rec.status === 'working') await this.setStatus(l, 'open')
    }
    if (this.filledAny(l, 'tp')) await this.lifecycle(l, 'tookProfit', 'First take-profit filled')
    if (this.filledAny(l, 'sl')) await this.lifecycle(l, 'stoppedOut', 'First stop-loss filled')

    // Anything that talks to IBKR waits for a healthy session; the ledger keeps updating.
    const online = this.bk(l).connection === 'connected' && !this.bk(l).tradingBlockedReason
    if (online) {
      await this.checkPosition(l)
      if (l.rec.status !== 'closing') {
        await this.protect(l)
        await this.guard(l)
      }
      if ((l.rec.status === 'working' || l.rec.status === 'open') && !rt.attention) await this.evaluateRules(l)
      if (l.rec.status === 'working' || l.rec.status === 'open') await this.driveReduce(l)
      if (l.rec.status === 'working' || l.rec.status === 'open') await this.driveRebuild(l)
      if (l.rec.status === 'working' || l.rec.status === 'open') await this.driveBand(l)
      if ((l.rec.status === 'working' || l.rec.status === 'open') && l.rec.spec.review?.sessionEnd) await this.sessionReview(l)
      if (l.rec.status === 'open') await this.trailStops(l)
      if (l.rec.status === 'closing') await this.driveClose(l)
      await this.settle(l)
    }
    await this.persist(l)
  }

  /**
   * IBKR holding fewer shares than the worker thinks (e.g. sold by hand in TWS) means a
   * worker exit could open a position in the other direction — flag it for the user.
   */
  private async checkPosition(l: Live): Promise<void> {
    const net = this.openQty(l)
    if (!l.contract || net <= 0 || l.runtime.attention) return
    const pos = this.bk(l).positions.find((p) => p.conId === l.contract!.conId)
    const held = pos ? (l.rec.side === 'long' ? pos.quantity : -pos.quantity) : 0
    const lastFill = Math.max(0, ...l.fills.map((f) => f.at))
    // Portfolio updates trail executions by a few seconds — only judge a settled picture.
    if (held >= net || Date.now() - lastFill < 15_000 || Date.now() - this.bk(l).updatedAt > 120_000) return
    l.runtime.attention = `IBKR shows ${held} ${l.rec.symbol} but this worker expects ${net}. Its exit orders could open a ${
      l.rec.side === 'long' ? 'short' : 'long'
    } position — check IBKR, then stop or resume the worker.`
    await this.event(l, 'attention', l.runtime.attention)
  }

  private async setStatus(l: Live, status: WorkerStatus, extra: Partial<db.WorkerRow> = {}): Promise<void> {
    if (l.rec.status === status && !Object.keys(extra).length) return
    l.rec.status = status
    await db.updateWorkerRow(l.id, { status, ...extra })
    await this.event(l, 'status', `Status → ${status}`)
  }

  private async persist(l: Live): Promise<void> {
    const s = JSON.stringify(l.runtime)
    if (s === l.persisted) return
    l.persisted = s
    l.rec.runtime = l.runtime
    await db.updateWorkerRow(l.id, { runtime: s })
    this.emit('change', l.id)
  }

  /** Terminal transitions: flat and nothing working → done / cancelled. */
  private async settle(l: Live): Promise<void> {
    const st = l.rec.status
    if (!['working', 'open', 'closing', 'error'].includes(st)) return
    // A change is swapping brackets: the old entries are cancelled on purpose, the new ones follow.
    if ((l.runtime.rebuilding ?? []).some((j) => j.stage === 'cancel')) return
    const flat = this.openQty(l) === 0
    // Everything bought has exited: adds still waiting to buy would open a new trade — cancel them.
    if (flat && st !== 'closing' && this.anyEntryFill(l) && this.filledComplete(l, 'entry', 1)) {
      for (const o of l.orders.filter((x) => x.role === 'entry' && isActive(x) && !x.cancel_requested))
        await this.cancelRow(l, o, 'everything bought has exited — adds that did not fill are cancelled')
    }
    const active = l.orders.filter(isActive)
    const entriesDone = l.runtime.lots.every((x) => x.entryDone)
    if (!flat || !entriesDone) {
      l.flatSince = null
      return
    }
    if (active.length) {
      l.flatSince ??= Date.now()
      const waited = Date.now() - l.flatSince > ORPHAN_GRACE_MS
      // Flat with leftovers. IBKR cancels the children of an unfilled cancelled parent (and the
      // OCA sibling of a filled exit) by itself — only cancel what it would not, or what lingers.
      for (const o of active) {
        if (o.cancel_requested) continue
        const parent = o.parent_order_id != null ? l.orders.find((p) => p.order_id === o.parent_order_id) : undefined
        const cascades = parent && parent.filled === 0 && (isFinal(parent.status) || !!parent.cancel_requested)
        const siblingExited = o.role === 'tp' || o.role === 'sl'
        if (!waited && (cascades || siblingExited)) continue
        await this.cancelRow(l, o, 'worker is flat')
      }
      return
    }
    const filled = this.anyEntryFill(l)
    const rejected = l.orders.find((o) => o.role === 'entry' && o.last_error)?.last_error ?? null
    const zone = l.runtime.band?.ended
    const zoneWhy = zone && !['filled', 'exited', 'stopped'].includes(zone.reason) ? `Buy zone: ${zone.text}` : null
    l.runtime.closedAt = Date.now()
    await this.setStatus(l, filled ? 'done' : 'cancelled', {
      ended_at: Date.now(),
      error: !filled && rejected ? `Entry not filled: ${rejected}` : !filled && zoneWhy ? zoneWhy : l.rec.error,
    })
    await this.lifecycle(l, 'closed', filled ? `Closed · realized ${fmtUsd(l.runtime.realized)}` : 'Ended without a fill')
    await this.persist(l)
    this.retire(l)
  }

  private retire(l: Live): void {
    for (const u of l.unwatch) u()
    l.unwatch = []
    this.endedEmitted.set(l.id, [...l.runtime.emitted])
    this.live.delete(l.id)
    for (const o of l.orders) this.byOrder.delete(o.order_id)
    this.emit('change', l.id)
  }

  /* ── protection ────────────────────────────────────────────────────── */

  private async protect(l: Live): Promise<void> {
    const now = Date.now()
    for (const lot of l.runtime.lots) {
      // A no-stop lot has no stop by the user's choice — until a rule places one (then it is protected like any other).
      if (l.rec.plan.lots.find((p) => p.lot === lot.lot)?.noStop && !l.orders.some((o) => o.lot === lot.lot && o.role === 'sl')) continue
      if (this.reducing(l, lot.lot)) {
        l.unprotectedSince.delete(lot.lot) // a reduce took its exits down on purpose and re-places them itself
        continue
      }
      const rows = l.orders.filter((o) => o.lot === lot.lot)
      const sl = rows.filter((o) => o.role === 'sl')
      const hasStop = sl.some((o) => isActive(o))
      if (hasStop) {
        l.unprotectedSince.delete(lot.lot)
        continue
      }
      const entryWorking = rows.some((o) => o.role === 'entry' && isActive(o) && !o.cancel_requested)
      if (lot.open <= 0 && !entryWorking) {
        l.unprotectedSince.delete(lot.lot)
        continue
      }
      // A stop that filled is not "lost" — wait for its execution to land in the ledger.
      if (sl.some((o) => o.status === 'Filled')) continue
      const since = l.unprotectedSince.get(lot.lot) ?? now
      l.unprotectedSince.set(lot.lot, since)
      if (now - since < UNPROTECTED_GRACE_MS) continue
      if (entryWorking) {
        for (const o of rows.filter((x) => x.role === 'entry' && isActive(x) && !x.cancel_requested))
          await this.cancelRow(l, o, `lot ${lot.lot} lost its stop — entry cancelled so it cannot fill unprotected`)
      }
      if (lot.open > 0) await this.reprotect(l, lot)
    }
  }

  /**
   * Insurance upkeep after every fill (the IBKR adjustment itself needs nothing from us):
   *  - a lot whose entry filled worse than planned raises its pending insurance level to the
   *    real fee-covered break-even;
   *  - "protect others": when a lot takes profit, every other lot that held shares at that moment
   *    moves its stop to its fee-covered break-even from its real entry fill — once per profit, and
   *    only while that is below the price (above for a short); otherwise the stop would sell at once.
   */
  private async guard(l: Live): Promise<void> {
    const plan = l.rec.plan
    if (!plan.insurance) return
    const long = l.rec.side === 'long'
    const beOf = (lot: number): number | null => {
      const ins = plan.lots.find((p) => p.lot === lot)?.insurance
      return ins ? roundTick(this.lotEntry(l, lot) + (long ? 1 : -1) * ins.feePerShare, long ? 'up' : 'down') : null
    }
    const tighter = (a: number, b: number) => (long ? a > b : a < b)
    const slRows = (lot: number) =>
      l.orders.filter((o) => o.lot === lot && o.role === 'sl' && isActive(o) && !o.cancel_requested && o.order_type !== 'TRAIL')
    const held = l.runtime.lots.filter((x) => x.entryFilled > 0 && x.open > 0 && !this.reducing(l, x.lot))

    for (const x of held) {
      const be = beOf(x.lot)
      if (be == null) continue
      for (const row of slRows(x.lot)) {
        const adj = pendingAdjustment(row.order_id)
        if (!adj || !tighter(be, adj.stop) || !tighter(adj.trigger, be)) continue
        if (row.stop_price != null && !tighter(adj.stop, row.stop_price)) continue // already adjusted
        if (l.pendingMods.get(row.order_id)?.patch.adjustedStopPrice === be) continue
        this.modify(l, row, { adjustedStopPrice: be }, `insurance: ${row.plan_key} break-even ${fmtPx(adj.stop)} → ${fmtPx(be)} (entry filled at ${fmtPx(this.lotEntry(l, x.lot))})`)
      }
    }

    await this.stallGuard(l, held)

    if (!plan.insurance.protectOthers) return
    const tp = l.fills.filter((f) => f.role === 'tp').at(-1)
    if (!tp || l.runtime.protectedFill === tp.exec_id) return
    l.runtime.protectedFill = tp.exec_id // once per profit — a later retry would judge against a stale price
    // Reference price: that target fill, or the live quote if it is lower now (higher for a short).
    const last = l.quotes.get(instKey({ symbol: l.rec.symbol, secType: 'STK' }))?.last ?? null
    const ref = last != null ? (long ? Math.min(tp.price, last) : Math.max(tp.price, last)) : tp.price
    const moved: { lot: number; from: number; to: number }[] = []
    for (const x of held) {
      // Only lots held when the profit was taken (a dip add bought later sits below that price).
      if (l.fills.some((f) => f.lot === x.lot && f.role === 'entry' && f.at > tp.at)) continue
      const be = beOf(x.lot)
      if (be == null || !tighter(ref, be)) continue // at or through the price: it would sell at once
      for (const row of slRows(x.lot)) {
        const cur = row.stop_price ?? 0
        if (!tighter(be, cur)) continue
        const pend = l.pendingMods.get(row.order_id)?.patch.auxPrice
        if (pend != null && !tighter(be, pend)) continue
        const patch: Partial<Order> = { auxPrice: be }
        if (row.order_type === 'STP LMT' && row.limit_price != null) patch.lmtPrice = toTick(row.limit_price + (be - cur))
        const adj = pendingAdjustment(row.order_id)
        if (adj && tighter(be, adj.stop)) patch.adjustedStopPrice = be
        if (this.modify(l, row, patch, `protect others: ${row.plan_key} stop ${fmtPx(cur)} → ${fmtPx(be)}`)) moved.push({ lot: x.lot, from: cur, to: be })
      }
    }
    if (moved.length)
      await this.event(
        l,
        'protect',
        `A lot took its profit — the other lots' stops move to their fee-covered break-even: ${moved.map((m) => `lot ${m.lot} ${fmtPx(m.from)} → ${fmtPx(m.to)}`).join(', ')}`,
        { moved } satisfies GuardEventData,
      )
  }

  /**
   * The stall insurance: when the price reaches a lot's zone its clock starts; if the lot's target has
   * not filled after the wait (trading minutes — nights and weekends don't count), the target drops
   * to the zone and sells there. The stop never moves.
   */
  private async stallGuard(l: Live, held: WorkerLotState[]): Promise<void> {
    if (!l.rec.plan.insurance?.stall?.on) return
    const long = l.rec.side === 'long'
    const now = Date.now()
    const last = l.quotes.get(instKey({ symbol: l.rec.symbol, secType: 'STK' }))?.last ?? null
    const clocks = (l.runtime.stall ??= {})
    const moved: GuardEventData['moved'] = []
    let minutes = 0
    for (const x of held) {
      const ins = l.rec.plan.lots.find((p) => p.lot === x.lot)?.insurance
      const zone = ins?.stallZone
      const wait = ins?.stallWaitMin
      if (zone == null || wait == null) continue
      const key = String(x.lot)
      const clock = clocks[key]
      if (!clock) {
        if (last != null && (long ? last >= zone : last <= zone)) {
          clocks[key] = { at: now, done: false }
          await this.event(l, 'stall-watch', `Lot ${x.lot}: the price reached ${fmtPx(zone)} — its target has ${wait} trading minutes to fill before it drops there`)
        }
        continue
      }
      if (clock.done) continue
      const cal = this.calendar(l, now)
      if (!cal || rthMinutes(clock.at, now, cal) < wait) continue
      clock.done = true
      for (const row of l.orders.filter((o) => o.lot === x.lot && o.role === 'tp' && isActive(o) && !o.cancel_requested)) {
        const from = row.limit_price
        if (from == null || !(long ? zone < from : zone > from)) continue
        if (this.modify(l, row, { lmtPrice: zone }, `stall: ${row.plan_key} target ${fmtPx(from)} → ${fmtPx(zone)} (no fill in ${wait} trading min near it)`)) {
          moved.push({ lot: x.lot, from, to: zone })
          minutes = wait
        }
      }
    }
    if (moved.length)
      await this.event(
        l,
        'stall',
        `Stall insurance: ${moved.map((m) => `lot ${m.lot} target ${fmtPx(m.from)} → ${fmtPx(m.to)}`).join(', ')} — it did not fill within ${minutes} trading minutes near it`,
        { moved, minutes } satisfies GuardEventData,
      )
  }

  /** Tests: age the stall clocks of a worker (they count real trading minutes). */
  __ageStall(workerId: string, ms: number): void {
    const l = this.live.get(workerId)
    for (const c of Object.values(l?.runtime.stall ?? {})) c.at -= ms
  }

  /* ── buy zone ──────────────────────────────────────────────────────── */

  /** Tests: pretend the market is in this phase of a session day, or null for the real clock. */
  __setMarketClock(v: Omit<ZoneClock, 'open' | 'date'> | null): void {
    this.marketClock = v
  }
  /** Tests: pretend the worker started `ms` earlier. */
  __ageActivation(workerId: string, ms: number): void {
    const l = this.live.get(workerId)
    if (l?.runtime.activatedAt != null) l.runtime.activatedAt -= ms
  }
  /** Tests: move a buy zone's window end into the past. */
  __expireBand(workerId: string): void {
    const z = this.live.get(workerId)?.runtime.band
    if (z) z.deadline = Date.now() - 1
  }
  /** Tests: a pre-market trade (the gate reads the last one before the open). */
  __premarketPrint(workerId: string, px: number): void {
    const l = this.live.get(workerId)
    if (l) l.premarketLast = { date: etClock(Date.now()).date, px }
  }
  private marketClock: Omit<ZoneClock, 'open' | 'date'> | null = null
  private timings = { replaceMs: BAND_REPLACE_MS, repriceMs: BAND_REPRICE_MS, trailMs: TRAIL_MS }
  /** Tests: shorter zone / trail timings. */
  __setTimings(t: Partial<{ replaceMs: number; repriceMs: number; trailMs: number }>): void {
    this.timings = { ...this.timings, ...t }
  }
  /** Tests: set a buy zone's state (e.g. a skipped day that is over). */
  __bandPatch(workerId: string, patch: Partial<BandRuntime>): void {
    const z = this.live.get(workerId)?.runtime.band
    if (z) Object.assign(z, patch)
  }

  /**
   * Where today is for a buy zone: before the regular open, in it, after it (on a session day), or a
   * closed day — and whether it may trade now (regular hours; with outsideRth 04:00–20:00 ET).
   */
  private zoneClock(l: Live, now: number): ZoneClock {
    const c = etClock(now)
    const ext = l.rec.spec.entry.outsideRth
    if (this.marketClock) {
      const m = this.marketClock
      return { ...m, date: c.date, open: m.phase === 'rth' || (ext && (m.phase === 'pre' || m.phase === 'post')) }
    }
    const cal = this.calendar(l, now)
    const session = cal ? cal.isSession(c.date) : c.weekday !== 'Sat' && c.weekday !== 'Sun'
    if (!session) return { phase: 'closed', open: false, sinceOpenMin: 0, toCloseMin: 0, date: c.date }
    const hm = cal ? cal.times(c.date) : { open: 9 * 60 + 30, close: 16 * 60 }
    const phase = c.minutes < hm.open ? 'pre' : c.minutes < hm.close ? 'rth' : 'post'
    const open = phase === 'rth' || (ext && c.minutes >= 4 * 60 && c.minutes < 20 * 60)
    return { phase, open, sinceOpenMin: c.minutes - hm.open, toCloseMin: hm.close - c.minutes, date: c.date }
  }

  /** A session day? And the minutes after midnight ET now, with that day's open and close (the test clock when set). */
  private dayClock(l: Live, now: number): { session: boolean; minutes: number; open: number; close: number } {
    if (this.marketClock) {
      const m = this.marketClock
      return { session: m.phase !== 'closed', minutes: 9 * 60 + 30 + m.sinceOpenMin, open: 9 * 60 + 30, close: 9 * 60 + 30 + m.sinceOpenMin + m.toCloseMin }
    }
    const c = etClock(now)
    const cal = this.calendar(l, now)
    const session = cal ? cal.isSession(c.date) : c.weekday !== 'Sat' && c.weekday !== 'Sun'
    const hm = cal && session ? cal.times(c.date) : { open: 9 * 60 + 30, close: 16 * 60 }
    return { session, minutes: c.minutes, open: hm.open, close: hm.close }
  }

  /** When the zone's window ends (null: until stopped, or the calendar isn't loaded yet). */
  private zoneDeadline(l: Live, since: number, now: number): number | null {
    const w = l.rec.plan.band!.window
    if (w.kind === 'gtc') return null
    if (w.kind === 'until') return etToEpoch(w.at)
    const cal = this.calendar(l, now)
    if (!cal) return null
    const d = nthSession(w.count, since, cal)
    return cal.at(d, cal.times(d).close)
  }

  /** Sessions after today up to the window's end (null: no end, or not known yet). */
  private zoneSessionsLeft(l: Live, deadline: number | null, now: number): number | null {
    const cal = deadline != null ? this.calendar(l, now) : null
    if (!cal || deadline == null) return null
    const end = etClock(deadline).date
    let d = etClock(now).date
    let n = 0
    for (let i = 0; i < 80; i++) {
      d = cal.step(d, 1)
      if (d > end) break
      n++
    }
    return n
  }

  /** The close of the last completed 5-minute bar that ended after the zone started (null until one exists). */
  private zoneClose5m(l: Live, since: number, now: number): number | null {
    if (!l.contract) return null
    const bars = this.feed.bars(l.contract.conId, '5m')
    const b = bars ? completedBars(bars, '5m', now).at(-1) : undefined
    return b && b.t + TIMEFRAMES['5m'].ms > since ? b.c : null
  }

  /** The buy limit: the ask (a short: the bid) plus the margin, never beyond the zone. */
  private zoneLimit(l: Live, q: Quote): number {
    const z = l.rec.plan.band!
    const long = l.rec.side === 'long'
    const ref = (long ? q.ask : q.bid) ?? q.last!
    const tick = ref >= 1 ? 0.01 : 0.0001
    const m = z.margin.kind === 'pct' ? Math.max(tick, (ref * z.margin.pct) / 100) : Math.max(tick, z.marginUsd)
    const px = roundTick(long ? ref + m : ref - m, long ? 'up' : 'down')
    return long ? Math.min(z.max, px) : Math.max(z.min, px)
  }

  /** Cancel the zone's working entries that have bought nothing (what they did buy keeps its exits). */
  private async pullZone(l: Live, why: string): Promise<void> {
    const working = l.orders.filter((o) => o.role === 'entry' && isActive(o) && !o.cancel_requested && o.filled < o.quantity)
    for (const o of working) await this.cancelRow(l, o, why)
    if (working.length && l.runtime.band) l.runtime.band.pulledAt = Date.now()
  }

  /** Stop watching the zone: its working entries are cancelled; what it did not buy is dropped. */
  private async endBand(l: Live, reason: BandEndReason, text: string, opts: { quiet?: boolean } = {}): Promise<void> {
    const z = l.runtime.band
    const plan = l.rec.plan.band
    if (!z || !plan || z.ended) return
    z.ended = { reason, at: Date.now(), text, last: z.last }
    for (const o of l.orders.filter((x) => x.role === 'entry' && isActive(x) && !x.cancel_requested)) await this.cancelRow(l, o, `buy zone ended — ${text}`)
    this.recompute(l)
    const data: BandEventData = { last: z.last, min: plan.min, max: plan.max, reason, text, invalid: plan.invalid }
    // Buying everything, or its shares all exiting, is not news; the rest is (with a re-plan link).
    await this.event(l, opts.quiet || reason === 'filled' || reason === 'exited' ? 'band-done' : 'band-end', `Buy zone ended — ${text}`, data)
    await this.persist(l)
  }

  /**
   * A price outside the zone — live, a 5-minute close, or the pre-market gate's last trade: the thesis
   * level, the no-chase level, and each side's choice (wait / notify / skipDay / pause / cancel).
   * Returns true when the zone has ended.
   */
  private async judgeZone(l: Live, px: number, how: string, now: number): Promise<boolean> {
    const zp = l.rec.plan.band!
    const z = l.runtime.band!
    const long = l.rec.side === 'long'
    const sym = l.rec.symbol
    const today = etClock(now).date
    const range = `${fmtPx(zp.min)}–${fmtPx(zp.max)}`
    if (zp.invalid != null && (long ? px <= zp.invalid : px >= zp.invalid)) {
      await this.endBand(l, 'invalid', `${sym} ${how} ${fmtPx(px)}, through the thesis level ${fmtPx(zp.invalid)}`)
      return true
    }
    const out = px < zp.min ? 'below' : px > zp.max ? 'above' : null
    if (!out) return false
    const chased = zp.chase != null && (long ? px >= zp.chase : px <= zp.chase)
    const act = chased ? 'skipDay' : out === 'below' ? zp.below : zp.above
    const where = `${out === 'below' ? 'under' : 'over'} the buy zone ${range}`
    const data: BandEventData = { last: px, min: zp.min, max: zp.max, side: out }
    if (act === 'cancel') {
      await this.endBand(l, out, `${sym} ${how} ${fmtPx(px)}, ${where}`)
      return true
    }
    if (act === 'skipDay' && z.skipDay !== today) {
      z.skipDay = today
      z.announced = false
      await this.pullZone(l, `no more buys today — ${sym} ${how} ${fmtPx(px)}`)
      await this.event(
        l,
        'band-skip',
        chased
          ? `${sym} ${how} ${fmtPx(px)} — at the no-chase level ${fmtPx(zp.chase!)}: no buys for the rest of this session; the next session re-arms`
          : `${sym} ${how} ${fmtPx(px)}, ${where} — no buys for the rest of this session; the next session re-arms`,
        { ...data, chase: chased ? zp.chase : null },
      )
    }
    if (act === 'pause' && !l.runtime.attention) {
      l.runtime.attention = `Buy zone paused: ${sym} ${how} ${fmtPx(px)}, ${where} — resume it, or change the zone, on the card.`
      await this.pullZone(l, `buy zone paused — ${sym} ${fmtPx(px)} ${where}`)
      await this.event(l, 'pause', `${sym} ${how} ${fmtPx(px)}, ${where}. Nothing is bought until you resume it or change the zone.`, { band: true })
    }
    if (act === 'notify' && z.told[out] !== today) {
      z.told[out] = today
      z.announced = false // coming back in is worth a message again
      await this.event(l, 'band-out', `${sym} ${fmtPx(px)} is ${where} — nothing is ${long ? 'bought' : 'sold'} there; still watching`, data)
    }
    return false
  }

  /**
   * The buy zone, on every pass: the window, the gates, where the price is, and the orders.
   *  - inside: the lots not bought yet go to IBKR (limit = ask + margin, capped at the zone), and a
   *    working limit that trails a rising price is lifted;
   *  - the adverse side (a long under the zone): working entries are pulled so nothing is bought there;
   *    on the other side they stay (they can only fill back inside) unless the no-chase level is hit;
   *  - outside: the thesis level, the no-chase level and each side's choice (judgeZone) — live or on a
   *    5-minute close, not in the first minutes of a session; with the pre-market gate, the last
   *    pre-market trade is judged once at the open;
   *  - none in the first / last minutes of a session if asked, none on a skipped day, none while
   *    paused, none without a price; after the close, a note if nothing was bought that day.
   */
  private async driveBand(l: Live): Promise<void> {
    const zp = l.rec.plan.band
    if (!zp) return
    const now = Date.now()
    const z = (l.runtime.band ??= newBand(l.runtime.activatedAt ?? now))
    if (z.ended) return
    const long = l.rec.side === 'long'
    const sym = l.rec.symbol
    const lots = l.runtime.lots
    const entries = l.orders.filter((o) => o.role === 'entry')
    if (lots.every((x) => x.entryFilled >= x.qty)) return this.endBand(l, 'filled', 'every share is bought')
    if (this.anyEntryFill(l) && this.openQty(l) === 0 && !entries.some(isActive)) return this.endBand(l, 'exited', 'everything bought has exited — no new buys')
    z.deadline ??= this.zoneDeadline(l, z.since, now)
    if (z.deadline != null && now >= z.deadline) return this.endBand(l, 'expired', `its window ended (${bandWindowText(zp.window)}) without ${this.anyEntryFill(l) ? 'buying everything' : 'a buy'}`)
    const clock = this.zoneClock(l, now)
    const today = clock.date
    // After the close: one note if the zone bought nothing today.
    if (zp.dailyNote && clock.phase === 'post' && z.noted !== today && z.since < now - 60_000) {
      z.noted = today
      const boughtToday = l.fills.some((f) => f.role === 'entry' && etClock(f.at).date === today)
      if (!boughtToday)
        await this.event(l, 'band-day', `No buy today — ${sym} last ${z.last != null ? fmtPx(z.last) : '—'}, zone ${fmtPx(zp.min)}–${fmtPx(zp.max)}`, {
          last: z.last,
          min: zp.min,
          max: zp.max,
          left: this.zoneSessionsLeft(l, z.deadline, now),
        })
    }
    const q = l.quotes.get(instKey({ symbol: sym, secType: 'STK' }))
    const last = q?.last ?? null
    if (last == null) return // no price, no decision — and no orders
    z.last = last
    const side = last < zp.min ? 'below' : last > zp.max ? 'above' : 'in'
    z.side = side
    const early = clock.phase === 'rth' && clock.sinceOpenMin < zp.skipOpenMin
    const late = clock.phase === 'rth' && clock.toCloseMin <= zp.stopBeforeCloseMin
    const halted = this.halted(l, now)
    // The session's extreme for the bounce (a long: its low while watching).
    if (zp.bounceUsd != null && clock.phase === 'rth') {
      if (z.ext?.date !== today) z.ext = { date: today, px: last }
      else if (long ? last < z.ext.px : last > z.ext.px) z.ext.px = last
    }
    const range = `${fmtPx(zp.min)}–${fmtPx(zp.max)}`
    // The adverse side: pull at once (a buy limit would fill under the zone).
    if (long ? side === 'below' : side === 'above') await this.pullZone(l, `${sym} ${fmtPx(last)} is ${side === 'below' ? 'under' : 'over'} the buy zone ${range}`)
    // The no-chase level: a session that reaches it buys nothing more (even back inside the zone).
    const pre = clock.phase === 'pre' && zp.premarket
    if (zp.chase != null && z.skipDay !== today && (clock.phase === 'rth' || pre)) {
      const seen = this.sessionOf(l, { symbol: sym, secType: 'STK' }, now)
      const extreme = long ? Math.max(last, clock.phase === 'rth' ? (seen?.high ?? last) : last) : Math.min(last, clock.phase === 'rth' ? (seen?.low ?? last) : last)
      if (long ? extreme >= zp.chase : extreme <= zp.chase) await this.judgeZone(l, extreme, clock.phase === 'pre' ? 'traded pre-market at' : 'reached', now)
    }
    // The pre-market gate: the last pre-market trade, judged once at the open.
    if (zp.premarket && clock.phase === 'rth' && z.gated !== today) {
      z.gated = today
      const p = l.premarketLast?.date === today ? l.premarketLast.px : null
      if (p != null && (await this.judgeZone(l, p, 'traded pre-market at', now))) return
    }
    // Cancelling and telling: not in the first minutes of a session; with "5m", on a 5-minute close.
    if (clock.phase === 'rth' && !early) {
      const judged = zp.confirm === '5m' ? this.zoneClose5m(l, z.since, now) : last
      if (judged != null && (await this.judgeZone(l, judged, zp.confirm === '5m' ? 'closed a 5-minute bar at' : 'traded at', now))) return
    }
    // A skipped day, the last minutes of a session, a halt: nothing works at IBKR.
    if (z.skipDay === today || late || halted)
      await this.pullZone(l, halted ? `trading in ${sym} is halted` : z.skipDay === today ? 'no more buys today' : `the last ${zp.stopBeforeCloseMin} minutes of the session`)
    // Inside the zone: place the lots not bought yet, or lift a working limit that trails the price.
    if (side !== 'in' || !clock.open || early || late || halted || z.skipDay === today || l.runtime.attention || !q) return
    // Waiting for the bounce off the session's low (it doesn't catch a falling price).
    if (zp.bounceUsd != null && (!z.ext || z.ext.date !== today || (long ? last < z.ext.px + zp.bounceUsd - 1e-9 : last > z.ext.px - zp.bounceUsd + 1e-9))) {
      await this.pullZone(l, `waiting for a ${fmtUsd(zp.bounceUsd)} bounce off the session’s ${long ? 'low' : 'high'}`)
      return
    }
    const limit = this.zoneLimit(l, q)
    const idle = lots.filter((x) => x.entryFilled === 0 && !entries.some((o) => o.lot === x.lot && isActive(o)))
    // IBKR refused the last placement: don't try again every pass — ask the user (Resume tries again).
    const refused = z.placed && z.ack !== z.placed ? entries.find((o) => o.plan_key.endsWith(`.b${z.placed}`) && isFinal(o.status) && o.filled === 0 && o.last_error) : undefined
    if (idle.length && refused) {
      l.runtime.attention = `Buy zone: IBKR refused its orders (${refused.last_error}) — check IBKR, then resume.`
      await this.event(l, 'attention', l.runtime.attention)
      return
    }
    // Old entries still being cancelled: wait, so the lots go out together once IBKR confirms.
    if (entries.some((o) => isActive(o) && o.cancel_requested)) return
    if (idle.length && (z.pulledAt == null || now - z.pulledAt >= this.timings.replaceMs)) {
      z.placed++
      z.placedAt = now
      await this.placeLots(l, idle.map((x) => x.lot), `.b${z.placed}`, { entryLimit: limit, quiet: true })
      this.recompute(l)
      const shares = idle.reduce((a, x) => a + x.qty, 0)
      const tell = !z.announced
      z.announced = true
      await this.event(
        l,
        'band-in',
        `${sym} ${fmtPx(last)} is inside the buy zone ${range} — placed ${idle.length} bracket${idle.length === 1 ? '' : 's'} for ${shares} sh, limit ${fmtPx(limit)} (DAY)`,
        { last, min: zp.min, max: zp.max, limit, lots: idle.map((x) => x.lot), shares, tell } satisfies BandEventData,
      )
      return
    }
    for (const o of entries.filter((x) => isActive(x) && !x.cancel_requested && x.filled < x.quantity)) {
      const cur = o.limit_price
      if (cur == null || !(long ? limit > cur + 1e-9 : limit < cur - 1e-9)) continue
      if (l.pendingMods.has(o.order_id) || now - (l.repriced.get(o.order_id) ?? 0) < this.timings.repriceMs) continue
      l.repriced.set(o.order_id, now)
      this.modify(l, o, { lmtPrice: limit }, `buy zone: ${o.plan_key} limit ${fmtPx(cur)} → ${fmtPx(limit)} (${sym} ${fmtPx(last)})`)
    }
  }

  /** After a session's close: once a day, ask the AI to review the worker (callbacks.ts runs it). */
  private async sessionReview(l: Live): Promise<void> {
    const now = Date.now()
    const clock = this.zoneClock(l, now)
    if (clock.phase !== 'post' || l.runtime.reviewed === clock.date || (l.runtime.activatedAt ?? now) > now - 60_000) return
    l.runtime.reviewed = clock.date
    await this.event(l, 'ask-ai', 'Session-end review', { reason: 'session-end review', review: true })
  }

  /* ── trailing from a rule ──────────────────────────────────────────── */

  /** A trail rule fired: from now on the lots' stops follow the best price at this distance. */
  private async startTrail(l: Live, a: Extract<Action, { do: 'trail' }>, ruleId: string): Promise<void> {
    const now = Date.now()
    const last = l.quotes.get(instKey({ symbol: l.rec.symbol, secType: 'STK' }))?.last ?? null
    if (last == null) {
      await this.event(l, 'rule-skip', `Rule ${ruleId}: no live price — trailing not started`)
      return
    }
    let dist = a.usd ?? (a.pct != null ? (last * a.pct) / 100 : null)
    if (a.atr != null) {
      const r = this.liveReading(l, { kind: 'atr', period: 14, timeframe: '1d' }, 'close', now)
      dist = r ? a.atr * r.now : null
    }
    if (dist == null || !(dist > 0)) {
      await this.event(l, 'rule-skip', `Rule ${ruleId}: the daily ATR 14 is not known yet (IBKR bars) — trailing not started`)
      return
    }
    const lots = l.runtime.lots.filter((x) => x.open > 0 && (!a.tiers?.length || a.tiers.includes(this.tierOf(l, x.lot, 'sl') ?? -1)))
    const trails = (l.runtime.trails ??= {})
    for (const x of lots) trails[String(x.lot)] = { rule: ruleId, dist, hw: last, since: now }
    await this.event(l, 'action', `Rule ${ruleId}: trailing lot${lots.length === 1 ? '' : 's'} ${lots.map((x) => x.lot).join(', ') || '— none open'} ${fmtUsd(dist)} behind the best price (now ${fmtPx(last)})`)
    await this.trailStops(l)
  }

  /** Move trailed stops up behind the best price (a short: down) — only tighter, never through the price, at most every few seconds. */
  private async trailStops(l: Live): Promise<void> {
    const trails = l.runtime.trails
    if (!trails || !Object.keys(trails).length || l.runtime.attention) return
    const last = l.quotes.get(instKey({ symbol: l.rec.symbol, secType: 'STK' }))?.last ?? null
    if (last == null) return
    const long = l.rec.side === 'long'
    const now = Date.now()
    for (const [key, t] of Object.entries(trails)) {
      const lot = Number(key)
      const x = l.runtime.lots.find((y) => y.lot === lot)
      if (!x || x.open <= 0) {
        delete trails[key]
        continue
      }
      if (long ? last > t.hw : last < t.hw) t.hw = last
      const want = roundTick(long ? t.hw - t.dist : t.hw + t.dist, long ? 'down' : 'up')
      if (long ? want >= last : want <= last) continue
      for (const row of l.orders.filter((o) => o.lot === lot && o.role === 'sl' && isActive(o) && !o.cancel_requested && o.order_type !== 'TRAIL')) {
        const cur = row.stop_price ?? 0
        if (!(long ? want > cur + 1e-9 : want < cur - 1e-9)) continue
        if (l.pendingMods.has(row.order_id) || now - (l.repriced.get(row.order_id) ?? 0) < this.timings.trailMs) continue
        l.repriced.set(row.order_id, now)
        const patch: Partial<Order> = { auxPrice: want }
        if (row.order_type === 'STP LMT' && row.limit_price != null) patch.lmtPrice = toTick(row.limit_price + (want - cur))
        const adj = pendingAdjustment(row.order_id)
        if (adj && (long ? want > adj.stop : want < adj.stop)) patch.adjustedStopPrice = want
        this.modify(l, row, patch, `trail (rule ${t.rule}): ${row.plan_key} stop ${fmtPx(cur)} → ${fmtPx(want)}`)
      }
    }
  }

  /** Shares of `symbol` at the worker's broker that no OTHER running worker holds. */
  private freeShares(l: { id: string | null; userId: string; broker: BrokerName; symbol: string; conId: number | null }): number {
    const bk = brokerOf(l.userId, l.broker)
    const held = bk.positions.filter((p) => (l.conId != null && p.conId === l.conId) || p.symbol === l.symbol).reduce((a, p) => a + p.quantity, 0)
    const others = [...this.live.values()].filter((x) => x.id !== l.id && x.userId === l.userId && this.bkName(x) === l.broker && x.rec.symbol === l.symbol).reduce((a, x) => a + this.openQty(x), 0)
    return held - others
  }

  /**
   * Take over shares the user already holds (spec.adopt): no buy is sent. Each lot is booked as bought
   * at the user's average cost, then its stop and target are placed (a no-stop lot: its target only).
   */
  private async adopt(l: Live): Promise<void> {
    const plan = l.rec.plan
    const free = this.freeShares({ id: l.id, userId: l.userId, broker: this.bkName(l), symbol: l.rec.symbol, conId: l.contract?.conId ?? null })
    if (free + 1e-9 < plan.quantity) {
      const why = `Only ${free} ${l.rec.symbol} are free at ${BROKER_LABEL[this.bkName(l)]} — ${plan.quantity} were to be managed. Nothing was placed.`
      await this.setStatus(l, 'error', { error: why })
      l.runtime.attention = `${why} Stop this worker and draw the plan again.`
      await this.persist(l)
      return
    }
    const now = Date.now()
    for (const pl of plan.lots)
      await db.upsertWorkerFill({ exec_base: `adopt:${l.id}:L${pl.lot}`, exec_id: `adopt:${l.id}:L${pl.lot}`, worker_id: l.id, order_row: 'adopt', order_id: 0, role: 'entry', lot: pl.lot, side: 'BOT', shares: pl.qty, price: l.rec.spec.adopt!.avgCost, time: '', at: now })
    l.fills = await db.listWorkerFillRows(l.id)
    l.runtime.activatedAt = now
    await this.setStatus(l, 'open')
    await this.event(l, 'adopted', `Took over ${plan.quantity} ${l.rec.symbol} already held (average cost ${fmtPx(l.rec.spec.adopt!.avgCost)}) — no buy order was sent`)
    this.recompute(l)
    const long = l.rec.side === 'long'
    for (const lot of l.runtime.lots) {
      const pl = plan.lots.find((p) => p.lot === lot.lot)
      if (!pl?.noStop) {
        await this.reprotect(l, lot, true)
        continue
      }
      if (lot.target == null) continue
      // No stop by the user's choice: the target alone.
      const id = await this.bk(l).allocateOrderIds(1)
      const key = `L${lot.lot}.TP.a1`
      const action = long ? OrderAction.SELL : OrderAction.BUY
      await this.addRow(l, { plan_key: key, role: 'tp', lot: lot.lot, tier: this.tierOf(l, lot.lot, 'tp'), order_id: id, parent_order_id: null, action, order_type: 'LMT', quantity: lot.open, limit_price: lot.target, stop_price: null })
      this.bk(l).submit(id, contractFor(l.contract!), { action, orderType: OrderType.LMT, lmtPrice: lot.target, totalQuantity: lot.open, tif: 'GTC' as TimeInForce, outsideRth: l.rec.spec.exitOutsideRth, account: this.bk(l).primaryAccount ?? undefined, transmit: true, orderRef: `lbw:${l.id}:${key}` })
      await this.event(l, 'protected', `Lot ${lot.lot}: placed target ${fmtPx(lot.target)} for ${lot.open} sh already held (no stop, by your choice)`)
    }
    this.watch(l)
    await this.persist(l)
  }

  private async reprotect(l: Live, lot: WorkerLotState, adopting = false): Promise<void> {
    const rows = l.orders.filter((o) => o.lot === lot.lot)
    const liveTp = rows.filter((o) => o.role === 'tp' && isActive(o))
    if (liveTp.length) {
      for (const o of liveTp) if (!o.cancel_requested) await this.cancelRow(l, o, `lot ${lot.lot}: re-protecting (stop lost)`)
      return // continue once IBKR confirms
    }
    // Shares taken over from the user get their first exits here: not a re-protection, so not counted as one.
    const n = adopting ? 0 : (l.reprotects.get(lot.lot) ?? 0) + 1
    if (!adopting) l.reprotects.set(lot.lot, n)
    const tag = adopting ? 'a1' : `r${n}`
    if (n > MAX_REPROTECT || !l.contract) {
      l.runtime.attention = `Lot ${lot.lot} could not be re-protected — closing the worker at market.`
      await this.beginClose(l, `protection lost on lot ${lot.lot}`)
      return
    }
    const long = l.rec.side === 'long'
    const exit = long ? OrderAction.SELL : OrderAction.BUY
    const oca = `lbw-${l.id}-L${lot.lot}-${tag}`
    const tpTier = this.tierOf(l, lot.lot, 'tp')
    const withTarget = lot.target != null && !(tpTier != null && this.filledComplete(l, 'tp', tpTier))
    const count = withTarget ? 2 : 1
    const base = await this.bk(l).allocateOrderIds(count)
    const common = {
      totalQuantity: lot.open,
      tif: 'GTC' as TimeInForce,
      outsideRth: l.rec.spec.exitOutsideRth,
      account: this.bk(l).primaryAccount ?? undefined,
      ocaGroup: oca,
      ocaType: 2,
      transmit: true,
    }
    const slId = base
    const f = this.freshStop(l, lot.lot, lot.stop)
    await this.addRow(l, {
      plan_key: `L${lot.lot}.SL.${tag}`,
      role: 'sl',
      lot: lot.lot,
      tier: this.tierOf(l, lot.lot, 'sl'),
      order_id: slId,
      parent_order_id: null,
      action: exit,
      order_type: 'STP',
      quantity: lot.open,
      limit_price: null,
      stop_price: f.stop,
    })
    this.bk(l).submit(slId, contractFor(l.contract), {
      ...common,
      action: exit,
      orderType: OrderType.STP,
      auxPrice: f.stop,
      ...this.triggerOf(l, lot.lot),
      ...(f.adjust ? { triggerPrice: f.adjust.trigger, adjustedOrderType: 'STP' as Order['adjustedOrderType'], adjustedStopPrice: f.adjust.stop } : {}),
      orderRef: `lbw:${l.id}:L${lot.lot}.SL.${tag}`,
    })
    if (withTarget) {
      const tpId = base + 1
      await this.addRow(l, {
        plan_key: `L${lot.lot}.TP.${tag}`,
        role: 'tp',
        lot: lot.lot,
        tier: tpTier,
        order_id: tpId,
        parent_order_id: null,
        action: exit,
        order_type: 'LMT',
        quantity: lot.open,
        limit_price: lot.target,
        stop_price: null,
      })
      this.bk(l).submit(tpId, contractFor(l.contract), { ...common, action: exit, orderType: OrderType.LMT, lmtPrice: lot.target!, orderRef: `lbw:${l.id}:L${lot.lot}.TP.${tag}` })
    }
    l.unprotectedSince.delete(lot.lot)
    if (adopting) await this.event(l, 'protected', `Lot ${lot.lot}: placed stop ${fmtPx(f.stop)}${withTarget ? ` + target ${fmtPx(lot.target!)}` : ''} for ${lot.open} sh already held (one cancels the other)`)
    else await this.event(l, 'reprotected', `Lot ${lot.lot}: its stop disappeared at IBKR — placed a new stop ${fmtPx(f.stop)}${withTarget ? ` + target ${fmtPx(lot.target!)}` : ''} for ${lot.open} sh (OCA)`)
  }

  /** Trading in the stock is halted (IBKR), or resumed less than a minute ago — no market orders, no new buys. */
  private halted(l: Live, now: number): boolean {
    const h = l.runtime.halt
    return !!h && (h.ended == null || now - h.ended < HALT_SETTLE_MS)
  }

  /** A halt starts or ends: remember it and say so (the step pulls a zone's buys and holds market orders). */
  private noteHalt(l: Live, halted: boolean): void {
    const h = l.runtime.halt
    if (halted && (!h || h.ended != null)) {
      l.runtime.halt = { since: Date.now(), ended: null }
      void this.enqueue(l.id, () => this.event(l, 'halt', `Trading in ${l.rec.symbol} is halted — no new buys and no market orders until it resumes (stops at IBKR don't trigger during a halt)`))
    } else if (!halted && h && h.ended == null) {
      h.ended = Date.now()
      void this.enqueue(l.id, () => this.event(l, 'halt-end', `Trading in ${l.rec.symbol} resumed — market orders wait a minute after the reopening`))
    }
  }

  /** The lot's stop trigger method for a fresh stop order (empty: IBKR's default). */
  private triggerOf(l: Live, lot: number): Partial<Order> {
    const t = l.rec.plan.lots.find((p) => p.lot === lot)?.sl.trigger
    return t ? { triggerMethod: TRIGGER_METHOD[t] } : {}
  }

  /**
   * The stop for a lot's fresh exit order (after a reduce or a lost stop): its current stop plus
   * the planned IBKR adjustment (insurance, or the tier's own) while that can still only tighten
   * it. If the price is already past the trigger, the adjusted level is placed directly.
   */
  private freshStop(l: Live, lot: number, stop: number): { stop: number; adjust: { trigger: number; stop: number } | null } {
    const adj = l.rec.plan.lots.find((p) => p.lot === lot)?.sl.adjust
    const long = l.rec.side === 'long'
    if (!adj || !(long ? stop < adj.stop : stop > adj.stop)) return { stop, adjust: null }
    const last = l.quotes.get(instKey({ symbol: l.rec.symbol, secType: 'STK' }))?.last
    if (last != null && (long ? last >= adj.trigger : last <= adj.trigger)) return { stop: adj.stop, adjust: null }
    return { stop, adjust: adj }
  }

  /* ── rules ─────────────────────────────────────────────────────────── */

  /** The worker's broker (a worker runs on exactly one; workers from before Robinhood are IBKR's). */
  private bk(l: Live): BrokerClient {
    return brokerOf(l.userId, l.rec.spec.broker)
  }
  private bkName(l: Live): BrokerName {
    return l.rec.spec.broker ?? 'ibkr'
  }

  private rememberContract(inst: Instrument, c: ResolvedContract, userId: string): void {
    // Each broker has its own contract ids for the same instrument.
    this.instContracts.set(`${brokerNameOfConId(c.conId)}|${instKey(inst)}`, c)
    this.contractsById.set(c.conId, c)
    let who = this.contractUsers.get(c.conId)
    if (!who) this.contractUsers.set(c.conId, (who = new Set()))
    who.add(userId)
  }
  private knownContract(inst: Instrument, broker: BrokerName | undefined): ResolvedContract | undefined {
    return this.instContracts.get(`${broker ?? 'ibkr'}|${instKey(inst)}`)
  }

  /** An indicator's value for a worker (null until its IBKR bars have loaded). */
  private reading(
    ind: Indicator,
    mode: 'live' | 'close',
    now: number,
    lastOf: (inst: Instrument) => number | null,
    ownSymbol: string,
    sessionOf?: (inst: Instrument) => { open: number | null; high: number | null; low: number | null } | null,
    broker?: BrokerName,
  ): Reading | null {
    if (ind.kind === 'entry') return null
    const inst = ind.instrument ?? { symbol: ownSymbol, secType: 'STK' as const }
    // The live price needs no bars.
    if (ind.kind === 'price' && mode === 'live') {
      const v = lastOf(inst)
      if (v != null) return { now: v, prev: null, barT: null }
    }
    const c = this.knownContract(inst, broker)
    if (!c) return null
    const tf: Timeframe = indicatorTimeframe(ind)
    const bars = this.feed.bars(c.conId, tf)
    if (!bars) return null
    return readIndicator(ind, mode, { bars, live: lastOf(inst), vwapBars: ind.kind === 'vwap' ? bars : null, session: sessionOf?.(inst) ?? null, now })
  }

  private liveReading(l: Live, ind: Indicator, mode: 'live' | 'close', now: number): Reading | null {
    if (ind.kind === 'entry') {
      const e = l.runtime.avgEntry
      return e != null ? { now: e, prev: e, barT: null } : null
    }
    return this.reading(ind, mode, now, (inst) => l.quotes.get(instKey(inst))?.last ?? null, l.rec.symbol, (inst) => this.sessionOf(l, inst, now), this.bkName(l))
  }

  /**
   * Today's regular session so far from the quote stream. IBKR's open / high / low ticks can still
   * show yesterday's for a moment after the open, so they count from 5 minutes in; before that the
   * first trade seen after the open stands for the open.
   */
  private sessionOf(l: Live, inst: Instrument, now: number): { open: number | null; high: number | null; low: number | null } | null {
    const q = l.quotes.get(instKey(inst))
    const c = etClock(now)
    const settled = inRth(now) && c.minutes >= 9 * 60 + 35
    const own = inst.symbol === l.rec.symbol
    const first = own && l.firstPrint?.date === c.date ? l.firstPrint.px : null
    if (!q && first == null) return null
    return { open: settled ? (q?.open ?? first) : first, high: settled ? (q?.high ?? null) : null, low: settled ? (q?.low ?? null) : null }
  }

  /** A number, an indicator, or an expression price (indicator ± USD / % / ATR) for a worker. */
  private operandReading(l: Live, o: Operand | PriceExpr, mode: 'live' | 'close', now: number): Reading | null {
    if (typeof o === 'number') return { now: o, prev: o, barT: null }
    if (!isExpr(o)) return this.liveReading(l, o, mode, now)
    const base = this.liveReading(l, o.of, mode, now)
    const off = o.offset
    if (!base || !off) return base
    let shift: (v: number) => number
    if (off.usd != null) shift = (v) => v + off.usd!
    else if (off.pct != null) shift = (v) => v * (1 + off.pct! / 100)
    else {
      // ATR from completed daily bars, so the level doesn't wander with today's range.
      const a = this.liveReading(l, atr14Of(o), 'close', now)
      if (!a) return null
      shift = (v) => v + off.atr! * a.now
    }
    return { now: shift(base.now), prev: base.prev != null ? shift(base.prev) : null, barT: base.barT }
  }

  /** The stock's trading calendar from its IBKR daily bars + liquidHours (null until loaded). */
  private calendar(l: Live, now: number): TradingCalendar | null {
    if (!l.contract) return null
    this.rememberContract({ symbol: l.rec.symbol, secType: 'STK' }, l.contract, l.userId)
    const bars = this.feed.bars(l.contract.conId, '1d')
    if (!bars) return null
    return new TradingCalendar(
      bars.map((b) => b.date).filter((d): d is string => !!d),
      parseLiquidHours(this.bk(l).liquidHours(l.contract)),
      etClock(now).date,
    )
  }

  private triggerMet(l: Live, r: Rule, now: number): boolean {
    return this.conditionMet(l, r.when, r.id, l.runtime.activatedAt, now)
  }

  /**
   * Is a trigger true now? `key` names it for cross memory; `armedAt` = since when it counts
   * (completed-bar conditions only look at bars that closed after it).
   */
  private conditionMet(l: Live, t: Trigger, key: string, armedAt: number | null, now: number): boolean {
    const own: Instrument = { symbol: l.rec.symbol, secType: 'STK' }
    switch (t.on) {
      case 'fill':
        return t.complete ? this.filledComplete(l, t.what, t.tier) : this.filledAny(l, t.what, t.tier)
      case 'price': {
        const q = l.quotes.get(instKey(t.instrument ?? own))
        if (q?.last == null) return false
        return t.op === '>=' ? q.last >= t.value : q.last <= t.value
      }
      case 'time':
        return now >= etToEpoch(t.at)
      case 'elapsed': {
        const base = this.sinceOf(l, t.since)
        return base != null && now >= base + t.minutes * 60_000
      }
      case 'worker':
        return this.emittedOf(t.workerId).includes(t.event)
      case 'indicator': {
        const L = this.liveReading(l, t.left, t.at, now)
        const R = this.operandReading(l, t.right, t.at, now)
        if (!L || !R) return false
        if (t.at === 'close') {
          // Only a bar that closed after the rule was armed counts ("a daily close above …").
          if (L.barT == null || armedAt == null || barClosedAt(L.barT, t.left.timeframe) <= armedAt) return false
          if (t.op === '>=') return L.now >= R.now
          if (t.op === '<=') return L.now <= R.now
          if (L.prev == null || R.prev == null) return false
          return t.op === 'crossAbove' ? L.prev <= R.prev && L.now > R.now : L.prev >= R.prev && L.now < R.now
        }
        if (t.op === '>=') return L.now >= R.now
        if (t.op === '<=') return L.now <= R.now
        // Live cross: remember the side; the first reading only sets it.
        const above = L.now > R.now
        const sides = (l.runtime.crossSide ??= {})
        const was = sides[key]
        sides[key] = above
        if (was == null) return false
        return t.op === 'crossAbove' ? !was && above : was && !above
      }
      case 'sessions': {
        const base = this.sinceOf(l, t.since)
        const cal = base != null ? this.calendar(l, now) : null
        return !!cal && sessionsDue(t, base!, now, cal)
      }
      case 'earnings': {
        const e = l.rec.plan.earnings
        const cal = e ? this.calendar(l, now) : null
        if (!e || !cal) return false
        const m = earningsMoment(t, e, cal)
        return now >= m.fireAt && (m.expiresAt == null || now < m.expiresAt)
      }
      case 'daily': {
        // A session day, from HH:MM ET until that session's close (or 20:00 ET for a time after the close).
        const d = this.dayClock(l, now)
        if (!d.session) return false
        const at = Number(t.at.slice(0, 2)) * 60 + Number(t.at.slice(3, 5))
        return d.minutes >= at && d.minutes < (at < d.close ? d.close : 20 * 60)
      }
      case 'open': {
        // A regular session that opened after the rule was armed, judged on its opening price.
        const cal = this.calendar(l, now)
        const c = etClock(now)
        if (!cal || !cal.isSession(c.date) || armedAt == null) return false
        const hm = cal.times(c.date)
        const openAt = cal.at(c.date, hm.open)
        if (now < openAt || openAt < armedAt || c.minutes >= hm.close) return false
        const bars = l.contract ? this.feed.bars(l.contract.conId, '1d') : null
        const today = bars?.at(-1)?.date === c.date ? bars.at(-1)! : null
        const open = today?.o ?? this.sessionOf(l, own, now)?.open ?? null
        if (open == null) return false
        let ref = t.value ?? null
        if (ref == null) {
          const prior = l.quotes.get(instKey(own))?.close ?? (bars ? completedBars(bars, '1d', now).filter((b) => b.date! < c.date).at(-1)?.c : null) ?? null
          if (prior == null) return false
          ref = prior * (1 + (t.pct ?? 0) / 100)
        }
        return t.op === '>=' ? open >= ref : open <= ref
      }
    }
  }

  /** When a time trigger starts counting: placing the orders, the first entry fill, or the first target fill. */
  private sinceOf(l: Live, since: 'activated' | 'entryFilled' | 'tookProfit'): number | null {
    if (since === 'activated') return l.runtime.activatedAt
    if (since === 'entryFilled') return l.runtime.entryFilledAt
    const tp = l.fills.filter((f) => f.role === 'tp')
    return tp.length ? Math.min(...tp.map((f) => f.at)) : null
  }

  /** An indicator guard's comparison right now (live, or on the last completed bar — which must have closed after the worker started). */
  private indicatorHolds(l: Live, g: Extract<Guard, { kind: 'indicator' }>, now: number): boolean {
    const mode = g.at ?? 'live'
    const L = this.liveReading(l, g.left, mode, now)
    const R = this.operandReading(l, g.right, mode, now)
    if (!L || !R) return false
    if (mode === 'close' && (L.barT == null || l.runtime.activatedAt == null || barClosedAt(L.barT, g.left.timeframe) <= l.runtime.activatedAt)) return false
    return g.op === '>=' ? L.now >= R.now : L.now <= R.now
  }

  /** Latch every `ever` guard of the rules still waiting that holds now (it stays true from then on). */
  private latchGuards(l: Live, now: number): void {
    for (const r of l.rec.spec.rules) {
      if (l.runtime.firedRules.includes(r.id)) continue
      r.if.forEach((g, i) => {
        if (g.kind !== 'indicator' || !g.ever) return
        const key = `${r.id}#${i}`
        const set = (l.runtime.latched ??= [])
        if (!set.includes(key) && this.indicatorHolds(l, g, now)) set.push(key)
      })
    }
  }

  private guardOk(l: Live, g: Guard, key?: string): boolean {
    const own: Instrument = { symbol: l.rec.symbol, secType: 'STK' }
    switch (g.kind) {
      case 'filled':
        return this.filledAny(l, g.what, g.tier) === g.is
      case 'position':
        return (this.openQty(l) > 0 ? 'open' : 'flat') === g.is
      case 'price': {
        const q = l.quotes.get(instKey(g.instrument ?? own))
        if (q?.last == null) return false
        return g.op === '>=' ? q.last >= g.value : q.last <= g.value
      }
      case 'indicator': {
        const held = g.ever ? !!key && (l.runtime.latched ?? []).includes(key) : this.indicatorHolds(l, g, Date.now())
        return g.not ? !held : held
      }
    }
  }

  private async evaluateRules(l: Live): Promise<void> {
    const now = Date.now()
    this.latchGuards(l, now)
    for (const r of l.rec.spec.rules) {
      if (l.runtime.firedRules.includes(r.id)) continue
      if (l.runtime.attention) return // a pause (or a problem) earlier in this pass stops the rest
      // An expression stop (or an ATR trail) reads its data when it fires: keep it loaded, and don't fire before it is there.
      let ready = true
      for (const a of r.then) {
        if (a.do === 'moveStop' && isExpr(a.to) && this.operandReading(l, a.to, 'live', now) == null) ready = false
        if (a.do === 'trail' && a.atr != null && this.liveReading(l, { kind: 'atr', period: 14, timeframe: '1d' }, 'close', now) == null) ready = false
      }
      if (!ready || !this.triggerMet(l, r, now) || !r.if.every((g, i) => this.guardOk(l, g, `${r.id}#${i}`))) continue
      l.runtime.firedRules.push(r.id)
      await this.persist(l)
      const priced = r.when.on === 'price' ? l.quotes.get(instKey(r.when.instrument ?? { symbol: l.rec.symbol, secType: 'STK' })) : null
      await this.event(
        l,
        'rule',
        `Rule ${r.id} fired — ${describeRule(r, l.rec.spec, {}, l.rec.plan.earnings)}${priced?.last != null ? ` (last ${fmtPx(priced.last)}, IBKR ${priced.mode} data)` : ''}${this.nowText(l, r)}`,
        { ruleId: r.id, last: priced?.last ?? null },
      )
      for (const a of r.then) {
        if (!this.live.has(l.id)) return
        switch (a.do) {
          case 'moveStop': {
            if (a.confirm) {
              await this.proposeStop(l, a, r.id)
              break
            }
            if (isExpr(a.to)) {
              await this.moveStopsTo(l, a.to, a.tiers, r.id)
              break
            }
            const to = a.to === 'breakeven' ? l.runtime.avgEntry : a.to
            if (to == null) await this.event(l, 'rule-skip', `Rule ${r.id}: break-even unknown (no entry fill yet) — stops unchanged`)
            else await this.moveStops(l, toTick(to), a.tiers, `rule ${r.id}`)
            break
          }
          case 'moveTarget':
            await this.moveTargets(l, a.tier, toTick(a.to), `rule ${r.id}`)
            break
          case 'cancelEntry':
            // A buy zone would place them again — it stops watching too.
            if (l.rec.plan.band && l.runtime.band && !l.runtime.band.ended) await this.endBand(l, 'rule', `rule ${r.id} cancelled the entry`)
            for (const o of l.orders.filter((x) => x.role === 'entry' && isActive(x) && !x.cancel_requested))
              await this.cancelRow(l, o, `rule ${r.id}`)
            break
          case 'close':
            await this.beginClose(l, `rule ${r.id}`, { auction: a.auction })
            break
          case 'reduce':
            await this.beginReduce(l, a, r.id)
            break
          case 'notify':
            await this.notify(l, a.message)
            break
          case 'pause':
            // Rules and a buy zone's new orders stop; the stops and targets at IBKR keep working.
            l.runtime.attention = `Paused by rule ${r.id}: ${a.message}`
            await this.event(l, 'pause', a.message, { ruleId: r.id })
            break
          case 'trail':
            await this.startTrail(l, a, r.id)
            break
          case 'askAI':
            // The callback runner (callbacks.ts) asks the AI in the worker's chat; it may propose a change card.
            await this.event(l, 'ask-ai', a.message, { reason: a.message, ruleId: r.id })
            break
        }
      }
    }
  }

  /**
   * A stop move the rule wants approved first: its level is worked out now and becomes a change card
   * (the worker's spec with those stops tighter) that the user approves from Telegram. Drawn outside
   * the worker's queue — drafting reads IBKR and can take seconds.
   */
  private async proposeStop(l: Live, a: Extract<Action, { do: 'moveStop' }>, ruleId: string): Promise<void> {
    const long = l.rec.side === 'long'
    if (l.rec.spec.noStop) {
      await this.event(l, 'rule-skip', `Rule ${ruleId}: a no-stop worker gets its stop from a rule without confirm`)
      return
    }
    const v = a.to === 'breakeven' ? l.runtime.avgEntry : typeof a.to === 'number' ? a.to : (this.operandReading(l, a.to, 'live', Date.now())?.now ?? null)
    if (v == null) {
      await this.event(l, 'rule-skip', `Rule ${ruleId}: the stop level is not known yet — nothing proposed`)
      return
    }
    const to = roundTick(v, long ? 'down' : 'up')
    const tiers = a.tiers?.length ? a.tiers : l.rec.spec.stopLosses.map((_, i) => i + 1)
    // Only a stop that is tighter than where the open lots' stops are now is worth asking about.
    const tighter = l.runtime.lots.some((x) => x.open > 0 && tiers.includes(this.tierOf(l, x.lot, 'sl') ?? -1) && (long ? to > x.stop : to < x.stop))
    if (!tighter) {
      await this.event(l, 'rule-skip', `Rule ${ruleId}: the stops are already at or past ${fmtPx(to)} — nothing to ask`)
      return
    }
    const spec = structuredClone(l.rec.spec)
    spec.stopLosses = spec.stopLosses.map((s, i) => (tiers.includes(i + 1) && (long ? to > s.price : to < s.price) ? { ...s, price: to } : s))
    setImmediate(() => {
      void this.draft(l.userId, spec, { revises: l.id, chatId: l.rec.chatId }).then(
        async (r) => {
          if (r.ok)
            await this.event(l, 'proposal', `Rule ${ruleId} asks you to approve: ${tiers.length < l.rec.spec.stopLosses.length ? tiers.map((t) => `SL${t}`).join('/') : 'stops'} → ${fmtPx(to)}`, {
              cardId: r.worker.id,
              lines: r.worker.summary.revision?.lines ?? [],
            })
          else await this.event(l, 'rule-skip', `Rule ${ruleId}: the change card could not be drawn — ${r.errors.join('; ')}`)
        },
        (e) => void this.event(l, 'rule-skip', `Rule ${ruleId}: the change card could not be drawn — ${msg(e)}`),
      )
    })
  }

  /** A rule's stop at an expression price: worked out now, never looser (moveStops), never at or through the price. */
  private async moveStopsTo(l: Live, x: PriceExpr, tiers: number[] | undefined, ruleId: string): Promise<void> {
    const now = Date.now()
    const long = l.rec.side === 'long'
    const v = this.operandReading(l, x, 'live', now)?.now
    const last = l.quotes.get(instKey({ symbol: l.rec.symbol, secType: 'STK' }))?.last ?? null
    const label = exprText(x)
    if (v == null || !(v > 0)) {
      await this.event(l, 'rule-skip', `Rule ${ruleId}: ${label} is not known yet (IBKR data) — stops unchanged`)
      return
    }
    const to = roundTick(v, long ? 'down' : 'up')
    if (last == null || (long ? to >= last : to <= last)) {
      await this.event(l, 'rule-skip', `Rule ${ruleId}: ${label} = ${fmtPx(to)} is ${last == null ? 'not checkable (no live price)' : `at or through the price ${fmtPx(last)} — it would sell at once`} — stops unchanged`)
      return
    }
    await this.moveStops(l, to, tiers, `rule ${ruleId} (${label} = ${fmtPx(to)})`)
  }

  private modify(l: Live, row: OrderRow, patch: Partial<Order>, what: string): boolean {
    // IBKR's copy of the order doesn't carry an unconfirmed earlier change yet — send both.
    const prev = l.pendingMods.get(row.order_id)
    const merged = prev ? { ...prev.patch, ...patch } : patch
    try {
      this.bk(l).modify(row.order_id, merged)
      l.pendingMods.set(row.order_id, { patch: merged, attempt: 1, at: Date.now(), what: prev ? `${prev.what}; ${what}` : what })
      return true
    } catch (e) {
      void this.event(l, 'modify-failed', `${what} — ${msg(e)}`)
      return false
    }
  }

  private async moveStops(l: Live, to: number, tiers: number[] | undefined, why: string): Promise<void> {
    const long = l.rec.side === 'long'
    const moved: string[] = []
    const kept: string[] = []
    for (const row of l.orders.filter((o) => o.role === 'sl' && isActive(o) && !o.cancel_requested)) {
      if (this.lotExited(l, row.lot)) continue // its target filled; IBKR is cancelling this stop
      if (tiers?.length && (row.tier == null || !tiers.includes(row.tier))) continue
      if (row.order_type === 'TRAIL') continue
      const cur = row.stop_price ?? 0
      if (!(long ? to > cur : to < cur)) continue // never loosen
      // A lot still waiting to buy (e.g. a dip add) would be stopped out the moment it fills.
      const x = l.runtime.lots.find((y) => y.lot === row.lot)
      const entry = this.lotEntry(l, row.lot)
      if (x && x.entryFilled === 0 && (long ? to >= entry : to <= entry)) {
        kept.push(row.plan_key)
        continue
      }
      const patch: Partial<Order> = { auxPrice: to }
      if (row.order_type === 'STP LMT' && row.limit_price != null) patch.lmtPrice = toTick(row.limit_price + (to - cur))
      // A pending IBKR adjustment (insurance) would later set the stop to its own level — raise
      // that level with the stop so it can never loosen it (paper-verified: IBKR accepts it).
      const adj = pendingAdjustment(row.order_id)
      if (adj && (long ? to > adj.stop : to < adj.stop)) patch.adjustedStopPrice = to
      if (this.modify(l, row, patch, `${why}: ${row.plan_key} stop ${fmtPx(cur)} → ${fmtPx(to)}`)) moved.push(`${row.plan_key} ${fmtPx(cur)}→${fmtPx(to)}`)
    }
    // A no-stop lot holding shares and no stop order yet: its exits are rebuilt with this stop (OCA with its target).
    const through: string[] = []
    for (const x of l.runtime.lots) {
      const pl = l.rec.plan.lots.find((p) => p.lot === x.lot)
      if (!pl?.noStop || x.open <= 0 || this.reducing(l, x.lot) || l.orders.some((o) => o.lot === x.lot && o.role === 'sl' && isActive(o))) continue
      if (tiers?.length) continue
      const last = l.quotes.get(instKey({ symbol: l.rec.symbol, secType: 'STK' }))?.last ?? null
      if (last != null && (long ? to >= last : to <= last)) {
        through.push(`L${x.lot}`)
        continue
      }
      l.runtime.reducing = [
        ...(l.runtime.reducing ?? []),
        { rule: why.replace(/^rule /, ''), lot: x.lot, sell: 0, keep: x.open, stop: to, target: x.target, stage: 'cancel', since: Date.now(), orderId: null } satisfies ReduceJob,
      ].slice(-40)
      for (const o of this.exitsOf(l, x.lot).filter((r) => !r.cancel_requested)) await this.cancelRow(l, o, `${why}: lot ${x.lot} gets a stop ${fmtPx(to)}`)
      moved.push(`L${x.lot} new stop ${fmtPx(to)}`)
    }
    const note =
      (kept.length ? ` · kept ${kept.join(', ')}: its entry has not filled and ${fmtPx(to)} would stop it out on the fill` : '') +
      (through.length ? ` · no stop placed for ${through.join(', ')}: ${fmtPx(to)} is at or through the price` : '')
    await this.event(l, 'action', (moved.length ? `${why}: moving stops — ${moved.join(', ')}` : `${why}: no stop needed moving to ${fmtPx(to)} (already tighter)`) + note)
  }

  private async moveTargets(l: Live, tier: number, to: number, why: string): Promise<void> {
    const moved: string[] = []
    for (const row of l.orders.filter((o) => o.role === 'tp' && o.tier === tier && isActive(o) && !o.cancel_requested)) {
      if (row.limit_price === to || this.lotExited(l, row.lot)) continue
      if (this.modify(l, row, { lmtPrice: to }, `${why}: ${row.plan_key} target ${fmtPx(row.limit_price ?? 0)} → ${fmtPx(to)}`))
        moved.push(row.plan_key)
    }
    await this.event(l, 'action', `${why}: TP${tier} → ${fmtPx(to)} (${moved.join(', ') || 'no open target orders'})`)
  }

  private async cancelRow(l: Live, row: OrderRow, why: string): Promise<void> {
    try {
      this.bk(l).cancel(row.order_id)
    } catch (e) {
      await this.event(l, 'cancel-failed', `${row.plan_key}: ${msg(e)}`)
      return
    }
    row.cancel_requested = 1
    await db.updateWorkerOrderRow(row.id, { cancel_requested: 1 })
    await this.event(l, 'cancel', `Cancel ${row.plan_key} (${why})`)
  }

  private async notify(l: Live, text: string): Promise<void> {
    await this.event(l, 'notify', text)
    try {
      const { token, chatId } = await db.getTelegramConfig(l.userId)
      if (token && chatId) await tgSend(token, chatId, `🤖 ${l.rec.name} (${l.rec.symbol})\n${text}`)
    } catch (e) {
      await this.event(l, 'notify-failed', `Telegram: ${msg(e)}`)
    }
  }

  /* ── partial close (reduce) ────────────────────────────────────────── */

  /** A lot's live exit orders (its TP and SL are OCA alternatives for the same shares). */
  private exitsOf(l: Live, lot: number): OrderRow[] {
    return l.orders.filter((o) => o.lot === lot && (o.role === 'tp' || o.role === 'sl') && isActive(o))
  }

  /** Shares of a lot that a live exit could still sell. */
  private coverage(l: Live, lot: number): number {
    return Math.max(0, ...this.exitsOf(l, lot).map((o) => o.quantity - o.filled))
  }

  /** A reduce has taken this lot's exits down on purpose (they are being replaced, or the lot is being sold). */
  private reducing(l: Live, lot: number): boolean {
    return (l.runtime.reducing ?? []).some((j) => j.lot === lot && (j.stage === 'cancel' || (j.stage === 'sent' && j.keep === 0)))
  }

  /**
   * Take `percent`% (or `shares`) of the open position off at market, exactly. Lots with the widest
   * stops go first. A lot's exits are cancelled; once IBKR confirms, ONE step sends the market order
   * for the shares that go and a fresh OCA stop (+ target) for the shares that stay — same stop level
   * and type. (IBKR ties a bracket child's size to its parent, so exits are replaced, not resized.)
   */
  private async beginReduce(l: Live, a: { percent?: number; shares?: number }, rule: string): Promise<void> {
    const rt = l.runtime
    const busy = new Set((rt.reducing ?? []).filter((j) => j.stage === 'cancel' || j.stage === 'sent').map((j) => j.lot))
    const ready = rt.lots.filter((x) => x.open > 0 && x.entryDone && !busy.has(x.lot))
    const open = this.openQty(l)
    let want = reduceTarget(open, a)
    const avail = ready.reduce((s, x) => s + x.open, 0)
    if (!want || !avail) {
      await this.event(l, 'rule-skip', `Rule ${rule}: nothing to reduce (${open} sh open${open ? ' in lots still buying or already being reduced' : ''})`)
      return
    }
    if (want > avail) {
      await this.event(l, 'rule-note', `Rule ${rule}: ${want - avail} of the ${want} sh sit in lots still buying or being reduced — reducing ${avail} sh`)
      want = avail
    }
    const jobs: ReduceJob[] = []
    for (const x of reduceOrder(ready, l.rec.side === 'long')) {
      if (want <= 0) break
      const sell = Math.min(x.open, want)
      want -= sell
      jobs.push({ rule, lot: x.lot, sell, keep: x.open - sell, stage: 'cancel', since: Date.now(), orderId: null })
    }
    rt.reducing = [...(rt.reducing ?? []), ...jobs].slice(-40)
    await this.persist(l)
    for (const j of jobs)
      for (const o of this.exitsOf(l, j.lot).filter((x) => !x.cancel_requested))
        await this.cancelRow(l, o, `rule ${rule}: lot ${j.lot} ${j.keep ? `sells ${j.sell}, keeps ${j.keep}` : 'is sold at market'}`)
    await this.event(
      l,
      'action',
      `Rule ${rule}: reducing ${jobs.reduce((s, j) => s + j.sell, 0)} sh — ${jobs.map((j) => (j.keep ? `lot ${j.lot}: ${j.sell} of ${j.sell + j.keep}` : `lot ${j.lot}: all ${j.sell}`)).join(', ')}`,
    )
  }

  private async driveReduce(l: Live): Promise<void> {
    const jobs = (l.runtime.reducing ?? []).filter((j) => j.stage === 'cancel' || j.stage === 'sent')
    if (!jobs.length) return
    const now = Date.now()
    for (const j of jobs) {
      const x = l.runtime.lots.find((y) => y.lot === j.lot)
      if (!x) {
        j.stage = 'failed'
        continue
      }
      if (j.stage === 'sent') {
        const row = j.orderId != null ? l.orders.find((o) => o.order_id === j.orderId) : undefined
        if (row && !isFinal(row.status)) continue
        if (!row || row.status === 'Filled') {
          j.stage = 'done'
          continue
        }
        j.stage = 'failed'
        await this.event(l, 'reduce-failed', `Lot ${j.lot}: the market order ended ${row.status}${row.last_error ? ` (${row.last_error})` : ''}`)
        // The fresh exits cover only the kept shares — let protection re-cover the whole lot.
        if (x.open > this.coverage(l, j.lot))
          for (const o of this.exitsOf(l, j.lot).filter((r) => !r.cancel_requested)) await this.cancelRow(l, o, `lot ${j.lot}: re-protecting all ${x.open} sh`)
        continue
      }
      // cancel: wait until no live exit can sell this lot's shares, then sell + re-protect in one go.
      if (l.runtime.attention) {
        j.stage = 'failed' // protection takes the lot over again
        await this.event(l, 'reduce-failed', `Lot ${j.lot}: not reduced — the worker needs attention first`)
        continue
      }
      if (this.coverage(l, j.lot) > 0) {
        if (now - j.since > REDUCE_CANCEL_MS) {
          j.stage = 'failed'
          await this.event(l, 'reduce-failed', `Lot ${j.lot}: IBKR did not confirm the cancelled exits in time — nothing sold`)
        } else if (now - j.since > CLOSE_RECANCEL_MS && now - l.lastRecancel > CLOSE_RECANCEL_MS) {
          l.lastRecancel = now
          for (const o of this.exitsOf(l, j.lot)) {
            try {
              this.bk(l).cancel(o.order_id)
            } catch {
              /* reported by the next pass */
            }
          }
        }
        continue
      }
      if (!l.contract) continue
      // An exit may have filled before its cancel landed: never sell below what should stay.
      const sell = Math.max(0, Math.min(j.sell, x.open - j.keep))
      const keep = x.open - sell
      await this.placeReduce(l, j, sell, keep)
    }
  }

  /** Market order for the shares that go + a fresh OCA stop (+ target) for those that stay. */
  private async placeReduce(l: Live, j: ReduceJob, sell: number, keep: number): Promise<void> {
    if (sell > 0 && this.halted(l, Date.now())) return // sold once trading has resumed and settled
    const long = l.rec.side === 'long'
    const exit = long ? OrderAction.SELL : OrderAction.BUY
    const x = l.runtime.lots.find((y) => y.lot === j.lot)!
    const pl = l.rec.plan.lots.find((p) => p.lot === j.lot)
    const n = l.orders.filter((o) => o.role === 'close' && o.lot === j.lot).length + 1
    const tpTier = this.tierOf(l, j.lot, 'tp')
    // A change rebuilding the exits brings its own stop and target; a reduce keeps the lot's.
    const target = j.target !== undefined ? j.target : x.target
    const withTarget = keep > 0 && target != null && !(tpTier != null && this.filledComplete(l, 'tp', tpTier))
    const noSl = !!pl?.noStop && j.stop == null && !l.orders.some((o) => o.lot === j.lot && o.role === 'sl')
    const count = (sell > 0 ? 1 : 0) + (keep > 0 && !noSl ? 1 : 0) + (withTarget ? 1 : 0)
    if (!count) {
      j.stage = 'done'
      return
    }
    const base = await this.bk(l).allocateOrderIds(count)
    const c = contractFor(l.contract!)
    let next = base
    let mktId: number | null = null
    if (sell > 0) {
      mktId = next++
      const key = `L${j.lot}.R${n}`
      await this.addRow(l, { plan_key: key, role: 'close', lot: j.lot, tier: null, order_id: mktId, parent_order_id: null, action: exit, order_type: 'MKT', quantity: sell, limit_price: null, stop_price: null })
      this.bk(l).submit(mktId, c, { action: exit, orderType: OrderType.MKT, totalQuantity: sell, tif: 'DAY' as TimeInForce, transmit: true, account: this.bk(l).primaryAccount ?? undefined, orderRef: `lbw:${l.id}:${key}` })
    }
    let stopPx = j.stop ?? x.stop // the kept shares' stop (a pending insurance level can be placed directly)
    const bare = !!pl?.noStop && j.stop == null && !l.orders.some((o) => o.lot === j.lot && o.role === 'sl') // a no-stop lot stays without one
    if (keep > 0 && bare) {
      if (withTarget) {
        const tpId = next++
        const tpKey = `L${j.lot}.TP.k${n}`
        await this.addRow(l, { plan_key: tpKey, role: 'tp', lot: j.lot, tier: tpTier, order_id: tpId, parent_order_id: null, action: exit, order_type: 'LMT', quantity: keep, limit_price: target, stop_price: null })
        this.bk(l).submit(tpId, c, { action: exit, orderType: OrderType.LMT, lmtPrice: target!, totalQuantity: keep, tif: 'GTC' as TimeInForce, outsideRth: l.rec.spec.exitOutsideRth, account: this.bk(l).primaryAccount ?? undefined, transmit: true, orderRef: `lbw:${l.id}:${tpKey}` })
      }
    } else if (keep > 0) {
      const common = {
        action: exit,
        totalQuantity: keep,
        tif: 'GTC' as TimeInForce,
        outsideRth: l.rec.spec.exitOutsideRth,
        account: this.bk(l).primaryAccount ?? undefined,
        ocaGroup: `lbw-${l.id}-L${j.lot}-k${n}`,
        ocaType: 2,
        transmit: true,
      }
      // Same stop type and level as before: trailing stays trailing, stop-limit keeps its offset, an
      // adjusted stop (insurance) that hasn't adjusted yet keeps its trigger.
      const sl = pl?.sl
      const stop = j.stop ?? x.stop
      const slId = next++
      const slKey = `L${j.lot}.SL.k${n}`
      const slOrder: Order = { ...common, orderType: OrderType.STP, auxPrice: stop, orderRef: `lbw:${l.id}:${slKey}`, ...this.triggerOf(l, j.lot) }
      let slType = 'STP'
      let slLimit: number | null = null
      if (sl?.trail) {
        slType = 'TRAIL'
        slOrder.orderType = OrderType.TRAIL
        slOrder.trailStopPrice = stop
        if (sl.trail.amount != null) slOrder.auxPrice = sl.trail.amount
        else {
          delete slOrder.auxPrice
          slOrder.trailingPercent = sl.trail.percent!
        }
      } else if (sl?.limit != null) {
        slType = 'STP LMT'
        slLimit = toTick(stop - (sl.stop - sl.limit))
        slOrder.orderType = OrderType.STP_LMT
        slOrder.lmtPrice = slLimit
      } else {
        const f = this.freshStop(l, j.lot, stop)
        slOrder.auxPrice = f.stop
        stopPx = f.stop
        if (f.adjust) {
          slOrder.triggerPrice = f.adjust.trigger
          slOrder.adjustedOrderType = 'STP'
          slOrder.adjustedStopPrice = f.adjust.stop
        }
      }
      await this.addRow(l, { plan_key: slKey, role: 'sl', lot: j.lot, tier: this.tierOf(l, j.lot, 'sl'), order_id: slId, parent_order_id: null, action: exit, order_type: slType, quantity: keep, limit_price: slLimit, stop_price: stopPx })
      this.bk(l).submit(slId, c, slOrder)
      if (withTarget) {
        const tpId = next++
        const tpKey = `L${j.lot}.TP.k${n}`
        await this.addRow(l, { plan_key: tpKey, role: 'tp', lot: j.lot, tier: tpTier, order_id: tpId, parent_order_id: null, action: exit, order_type: 'LMT', quantity: keep, limit_price: target, stop_price: null })
        this.bk(l).submit(tpId, c, { ...common, orderType: OrderType.LMT, lmtPrice: target!, orderRef: `lbw:${l.id}:${tpKey}` })
      }
    }
    j.stage = 'sent'
    j.orderId = mktId
    await this.event(
      l,
      'reduce-order',
      /^v\d+$/.test(j.rule)
        ? `Lot ${j.lot} (change ${j.rule}): fresh exits — stop ${fmtPx(stopPx)}${withTarget ? ` + target ${fmtPx(target!)}` : ''} for ${keep} sh (OCA)`
        : `Lot ${j.lot} (rule ${j.rule}): ${sell ? `market ${exit} ${sell} ${l.rec.symbol}` : 'nothing left to sell'}${
            keep ? ` · ${keep} sh keep a stop ${fmtPx(stopPx)}${withTarget ? ` + target ${fmtPx(target!)}` : ''} (OCA)` : ''
          }`,
    )
  }

  /* ── closing ───────────────────────────────────────────────────────── */

  private async beginClose(l: Live, reason: string, opts: { auction?: boolean } = {}): Promise<void> {
    if (l.rec.status === 'closing') return
    l.runtime.closeReason = reason
    if (opts.auction) l.runtime.closeAuction = true
    const zone = l.runtime.band
    if (l.rec.plan.band && zone && !zone.ended) zone.ended = { reason: 'stopped', at: Date.now(), text: reason, last: zone.last }
    l.runtime.closingSince = Date.now()
    for (const j of l.runtime.reducing ?? []) if (j.stage === 'cancel') j.stage = 'failed' // the full close takes over
    await this.setStatus(l, 'closing')
    // Cancelling an unfilled parent cancels its children at IBKR — only filled lots need
    // their exits cancelled one by one.
    const unfilledParent = (o: OrderRow) =>
      o.parent_order_id != null && l.orders.some((p) => p.order_id === o.parent_order_id && isActive(p) && p.filled === 0)
    for (const o of l.orders.filter((x) => isActive(x) && x.role !== 'close' && !x.cancel_requested && !unfilledParent(x)))
      await this.cancelRow(l, o, 'closing')
    await this.persist(l)
  }

  private async driveClose(l: Live): Promise<void> {
    const now = Date.now()
    const long = l.rec.side === 'long'
    const pending = l.orders.filter((x) => isActive(x) && x.role !== 'close')
    if (pending.length && now - (l.runtime.closingSince ?? now) < CLOSE_SETTLE_MS) return
    if (pending.length && now - l.lastRecancel > CLOSE_RECANCEL_MS && now - (l.runtime.closingSince ?? now) > CLOSE_RECANCEL_MS) {
      l.lastRecancel = now
      for (const o of pending) {
        try {
          this.bk(l).cancel(o.order_id)
        } catch {
          /* reported by the next pass */
        }
      }
      await this.event(l, 'close-wait', `Still waiting for IBKR to confirm ${pending.length} cancellation(s): ${pending.map((o) => o.plan_key).join(', ')}`)
    }
    // Shares a live exit order could still sell are "covered" — never sell them twice.
    const lots = l.runtime.lots
    const covered = lots
      .filter((x) => l.orders.some((o) => o.lot === x.lot && (o.role === 'tp' || o.role === 'sl') && isActive(o)))
      .reduce((a, x) => a + x.open, 0)
    const closing = l.orders.filter((o) => o.role === 'close' && isActive(o)).reduce((a, o) => a + Math.max(0, o.quantity - o.filled), 0)
    const net = this.openQty(l)
    let qty = net - covered - closing
    if (qty <= 0) return
    const pos = l.contract ? this.bk(l).positions.find((p) => p.conId === l.contract!.conId) : undefined
    if (pos) {
      const held = long ? pos.quantity : -pos.quantity
      qty = Math.min(qty, Math.max(0, held - covered - closing))
      if (qty <= 0) {
        if (!l.runtime.attention) {
          l.runtime.attention = `IBKR shows ${pos.quantity} ${l.rec.symbol}, less than the worker's ${net} — nothing sold to avoid going ${long ? 'short' : 'long'}.`
          await this.event(l, 'attention', l.runtime.attention)
        }
        return
      }
    }
    const sent = l.orders.filter((o) => o.role === 'close').length
    if (sent >= MAX_CLOSE_ORDERS) {
      if (!l.runtime.attention) {
        l.runtime.attention = `Closing needed ${sent} market orders and ${net} sh are still open — check IBKR.`
        await this.event(l, 'attention', l.runtime.attention)
      }
      return
    }
    if (!l.contract) return
    if (this.halted(l, now)) return // a market order would go into the reopening auction at any price
    // The closing auction, when asked for and still in time (MOC cutoff 15:50 ET); otherwise at market.
    const d = this.dayClock(l, now)
    const auction = !!l.runtime.closeAuction && d.session && d.minutes >= d.open && d.minutes < 15 * 60 + 50
    const id = await this.bk(l).allocateOrderIds(1)
    const action = long ? OrderAction.SELL : OrderAction.BUY
    await this.addRow(l, {
      plan_key: `X${sent + 1}`,
      role: 'close',
      lot: 0,
      tier: null,
      order_id: id,
      parent_order_id: null,
      action,
      order_type: auction ? 'MOC' : 'MKT',
      quantity: qty,
      limit_price: null,
      stop_price: null,
    })
    this.bk(l).submit(id, contractFor(l.contract), {
      action,
      orderType: auction ? OrderType.MOC : OrderType.MKT,
      totalQuantity: qty,
      tif: 'DAY' as TimeInForce,
      transmit: true,
      account: this.bk(l).primaryAccount ?? undefined,
      orderRef: `lbw:${l.id}:X${sent + 1}`,
    })
    await this.event(
      l,
      'close-order',
      `${auction ? 'Market-on-close' : 'Market'} ${action} ${qty} ${l.rec.symbol} to close (${l.runtime.closeReason ?? 'close'})${pos ? '' : ' — IBKR position not visible yet, sized from the worker ledger'}`,
    )
  }

  /* ── orders ────────────────────────────────────────────────────────── */

  private async addRow(
    l: Live,
    r: Pick<OrderRow, 'plan_key' | 'role' | 'lot' | 'tier' | 'order_id' | 'parent_order_id' | 'action' | 'order_type' | 'quantity' | 'limit_price' | 'stop_price'>,
  ): Promise<OrderRow> {
    const row: OrderRow = {
      id: `wo_${nanoid(12)}`,
      worker_id: l.id,
      client_id: CLIENT_ID,
      perm_id: null,
      status: 'ApiPending',
      filled: 0,
      avg_fill_price: null,
      cancel_requested: 0,
      last_error: null,
      created_at: Date.now(),
      updated_at: Date.now(),
      ...r,
    }
    await db.insertWorkerOrder(row)
    l.orders.push(row)
    this.byOrder.set(row.order_id, l.id)
    return row
  }

  private toIbOrder(l: Live, p: PlanOrder, ids: Map<string, number>, transmit: boolean, conditions: Order['conditions']): Order {
    const o: Order = {
      action: p.action === 'BUY' ? OrderAction.BUY : OrderAction.SELL,
      orderType: p.orderType as OrderType,
      totalQuantity: p.qty,
      tif: p.tif as TimeInForce,
      outsideRth: p.outsideRth,
      transmit,
      account: this.bk(l).primaryAccount ?? undefined,
      orderRef: `lbw:${l.id}:${p.key}`,
    }
    if (p.parentKey) o.parentId = ids.get(p.parentKey)
    if (p.orderType === 'LMT') o.lmtPrice = p.limitPrice!
    if (p.orderType === 'STP') o.auxPrice = p.stopPrice!
    if (p.orderType === 'STP LMT') {
      o.auxPrice = p.stopPrice!
      o.lmtPrice = p.limitPrice!
    }
    if (p.orderType === 'TRAIL') {
      o.trailStopPrice = p.stopPrice!
      if (p.trailAmount != null) o.auxPrice = p.trailAmount
      else o.trailingPercent = p.trailPercent!
    }
    if (p.tif === 'GTD' && p.goodTill) o.goodTillDate = ibDate(p.goodTill)
    if (p.triggerMethod) o.triggerMethod = p.triggerMethod
    if (p.adjust) {
      o.triggerPrice = p.adjust.trigger
      o.adjustedOrderType = 'STP'
      o.adjustedStopPrice = p.adjust.stop
    }
    if (conditions?.length) {
      o.conditions = conditions
      o.conditionsIgnoreRth = false
      o.conditionsCancelOrder = false
    }
    return o
  }

  /** A waiting 'when' start: resolve the stock and every instrument it reads, and watch their prices. */
  private async arm(l: Live): Promise<void> {
    if (this.bk(l).connection !== 'connected') return
    try {
      l.contract ??= await this.bk(l).resolveContract({ symbol: l.rec.symbol, secType: 'STK' })
      this.rememberContract({ symbol: l.rec.symbol, secType: 'STK' }, l.contract, l.userId)
      const resolved = new Map<string, ResolvedContract>()
      for (const inst of referencedInstruments(l.rec.spec)) {
        const c = await this.bk(l).resolveContract(inst)
        resolved.set(instKey(inst), c)
        this.rememberContract(inst, c, l.userId)
      }
      l.armed = true
      this.watch(l, resolved)
    } catch (e) {
      await this.event(l, 'data', `Could not arm the start condition: ${msg(e)}`)
    }
  }

  /** " · now: RSI 14 (daily) 22.0 · PAYX price 101.37" for a rule (or the 'when' start when r is null). */
  private nowText(l: Live, r: Rule | null): string {
    const inds: Indicator[] = []
    const t = r ? r.when : l.rec.spec.start.kind === 'when' ? l.rec.spec.start.trigger : null
    if (t?.on === 'indicator') inds.push(t.left, ...operandIndicators(t.right))
    for (const g of r?.if ?? []) if (g.kind === 'indicator') inds.push(g.left, ...operandIndicators(g.right))
    const now = Date.now()
    const parts = inds
      .map((ind) => {
        // Outside the session some live measures don't exist yet (e.g. today's volume): show the last close.
        const v = this.liveReading(l, ind, 'live', now) ?? this.liveReading(l, ind, 'close', now)
        return v ? `${indicatorText(ind, l.rec.spec)} ${fmtIndicator(ind, v.now)}` : null
      })
      .filter(Boolean)
    return parts.length ? ` · now: ${[...new Set(parts)].join(' · ')}` : ''
  }

  /** Place every bracket of the plan. Rows are recorded BEFORE transmission so no event is orphaned. */
  private async activate(l: Live): Promise<void> {
    const blocked = this.bk(l).tradingBlockedReason
    if (blocked) {
      await this.setStatus(l, 'error', { error: `Could not place orders: ${blocked}` })
      l.runtime.attention = `Orders not placed: ${blocked}. Resume once IBKR is connected.`
      await this.persist(l)
      return
    }
    const spec = l.rec.spec
    const plan = l.rec.plan
    let contract: ResolvedContract
    const resolved = new Map<string, ResolvedContract>()
    try {
      contract = await this.bk(l).resolveContract({ symbol: spec.symbol, secType: 'STK' })
      for (const inst of referencedInstruments(spec)) {
        const c = await this.bk(l).resolveContract(inst)
        resolved.set(instKey(inst), c)
        this.rememberContract(inst, c, l.userId)
      }
    } catch (e) {
      await this.setStatus(l, 'error', { error: `Contract lookup failed: ${msg(e)}` })
      return
    }
    l.contract = contract
    await db.updateWorkerRow(l.id, { contract: JSON.stringify(contract), account: this.bk(l).primaryAccount })
    if (spec.adopt) {
      await this.adopt(l)
      return
    }
    if (plan.band) {
      // A buy zone: nothing goes to IBKR yet — the engine watches the price and places the brackets
      // while it trades inside the zone.
      const now = Date.now()
      l.runtime.activatedAt = now
      l.runtime.band = newBand(now)
      await this.setStatus(l, 'working')
      await this.event(
        l,
        'activated',
        `Watching the buy zone ${fmtPx(plan.band.min)}–${fmtPx(plan.band.max)} (${bandWindowText(plan.band.window)}) — the orders go to IBKR while ${plan.symbol} trades inside it`,
      )
      await this.lifecycle(l, 'activated', 'Watching the buy zone')
      this.watch(l, resolved)
      await this.persist(l)
      return
    }
    // Each entry order carries its own conditions: the shared ones, plus an add's own.
    const condCache = new Map<string, Order['conditions']>()
    const conditionsOf = (p: PlanOrder): Order['conditions'] => {
      if (p.role !== 'entry') return undefined
      const list = p.conditions ?? spec.entry.conditions
      if (!list.length) return undefined
      const logic = p.conditionsLogic ?? spec.entry.conditionsLogic
      const k = JSON.stringify([list, logic])
      if (!condCache.has(k)) condCache.set(k, this.bk(l).buildConditions(list, logic, resolved))
      return condCache.get(k)
    }
    const base = await this.bk(l).allocateOrderIds(plan.orders.length)
    const ids = new Map<string, number>()
    plan.orders.forEach((p, i) => ids.set(p.key, base + i))
    const lastOfLot = new Map<number, string>()
    for (const p of plan.orders) lastOfLot.set(p.lot, p.key)
    const ibOrders = plan.orders.map((p) => ({
      p,
      id: ids.get(p.key)!,
      order: this.toIbOrder(l, p, ids, lastOfLot.get(p.lot) === p.key, conditionsOf(p)),
    }))
    for (const { p, id } of ibOrders)
      await this.addRow(l, {
        plan_key: p.key,
        role: p.role,
        lot: p.lot,
        tier: p.tier,
        order_id: id,
        parent_order_id: p.parentKey ? (ids.get(p.parentKey) ?? null) : null,
        action: p.action,
        order_type: p.orderType,
        quantity: p.qty,
        limit_price: p.limitPrice,
        stop_price: p.stopPrice,
      })
    const c = contractFor(contract)
    const sent: number[] = []
    try {
      for (const { id, order } of ibOrders) {
        this.bk(l).submit(id, c, order)
        sent.push(id)
      }
    } catch (e) {
      for (const id of sent) {
        try {
          this.bk(l).cancel(id)
        } catch {
          /* best effort */
        }
      }
      await this.setStatus(l, 'error', { error: `Order submission failed: ${msg(e)}` })
      return
    }
    l.runtime.activatedAt = Date.now()
    await this.setStatus(l, 'working')
    await this.event(l, 'activated', `Placed ${ibOrders.length} orders at IBKR (${plan.lots.length} bracket${plan.lots.length === 1 ? '' : 's'}), order ids ${base}–${base + ibOrders.length - 1}`)
    await this.lifecycle(l, 'activated', 'Orders placed at IBKR')
    this.watch(l, resolved)
    await this.persist(l)
  }

  private watch(l: Live, resolved?: Map<string, ResolvedContract>): void {
    for (const u of l.unwatch) u()
    l.unwatch = []
    const insts = watchedInstruments(l.rec.spec, l.runtime.firedRules)
    if (l.contract) this.rememberContract({ symbol: l.rec.symbol, secType: 'STK' }, l.contract, l.userId)
    for (const inst of insts) {
      const k = instKey(inst)
      const go = (c: ResolvedContract) => {
        this.rememberContract(inst, c, l.userId)
        l.unwatch.push(
          this.bk(l).watchQuote(c, (q) => {
            l.quotes.set(k, q)
            // The first trade after today's regular open stands for the open until IBKR's own figures settle.
            if (inst.symbol === l.rec.symbol && inst.secType !== 'IND' && q.halted != null) this.noteHalt(l, q.halted)
            if (q.last != null && inst.symbol === l.rec.symbol && inst.secType !== 'IND' && !this.marketClock) {
              const c = etClock(Date.now())
              if (inRth(Date.now())) {
                if (l.firstPrint?.date !== c.date) l.firstPrint = { date: c.date, px: q.last }
              } else if (c.minutes >= 4 * 60 && c.minutes < 9 * 60 + 30) l.premarketLast = { date: c.date, px: q.last }
            }
            // The first update can arrive before any price tick — only report a real mode or a real error.
            if (q.mode !== l.dataModes.get(k) && (q.mode !== 'none' || q.error)) {
              l.dataModes.set(k, q.mode)
              void this.event(l, 'data', `${inst.symbol}: IBKR ${q.mode === 'none' ? `no market data${q.error ? ` (${q.error})` : ''}` : `${q.mode} data`}`)
            }
            if (this.live.has(l.id)) void this.enqueue(l.id, () => this.step(l))
          }),
        )
      }
      const known = resolved?.get(k)
      if (known) go(known)
      else
        void this.bk(l)
          .resolveContract(inst)
          .then(go)
          .catch((e) => void this.event(l, 'data', `${inst.symbol}: cannot watch price — ${msg(e)}`))
    }
  }

  /* ── reconciliation (startup + every reconnect) ────────────────────── */

  /** One session came up (or the engine started): bring its workers in line. `user` null = IBKR's single session. */
  private async reconcileAll(name: BrokerName, user: string | null): Promise<void> {
    const mine = [...this.live.values()].filter((l) => this.bkName(l) === name && (user == null || l.userId === user))
    const bk = user != null ? brokerOf(user, name) : mine[0] ? this.bk(mine[0]) : null
    if (!bk || bk.connection !== 'connected') return
    let completed: Awaited<ReturnType<BrokerClient['fetchCompletedOrders']>> = []
    try {
      completed = await bk.fetchCompletedOrders()
    } catch (e) {
      console.warn('[workers] completed orders unavailable:', msg(e))
    }
    for (const l of mine) {
      await this.enqueue(l.id, async () => {
        for (const row of l.orders) {
          if (isFinal(row.status) || row.client_id !== CLIENT_ID) continue
          const lo = bk.liveOrder(row.order_id)
          if (lo) {
            await this.applyLive(l, row, lo)
            continue
          }
          const c = completed.find(
            (x) => (row.perm_id && x.order.permId === row.perm_id) || (x.order.orderId === row.order_id && (x.order.clientId ?? CLIENT_ID) === CLIENT_ID),
          )
          if (c) {
            const status = String(c.orderState.status ?? c.orderState.completedStatus ?? 'Cancelled')
            const patch: Partial<OrderRow> = { status: /fill/i.test(status) ? 'Filled' : /cancel/i.test(status) ? 'Cancelled' : status }
            if (typeof c.order.filledQuantity === 'number' && c.order.filledQuantity > row.filled) patch.filled = c.order.filledQuantity
            Object.assign(row, patch)
            await db.updateWorkerOrderRow(row.id, patch)
          } else if (row.status !== 'Unknown') {
            row.status = 'Unknown'
            await db.updateWorkerOrderRow(row.id, { status: 'Unknown' })
            await this.event(l, 'reconcile', `${row.plan_key}: IBKR no longer reports this order (not open, not in today's completed list)`)
          }
        }
        if (l.orders.some((o) => o.status === 'Unknown') && !l.runtime.attention) {
          l.runtime.attention = 'Some orders could not be matched with IBKR after reconnecting — check them before resuming.'
          await this.event(l, 'attention', l.runtime.attention)
        }
      })
      if (this.live.has(l.id) && (l.rec.status !== 'waiting' || l.rec.spec.start.kind === 'when')) this.watch(l)
    }
    try {
      await bk.replayExecutions() // today's fills flow back through onExecution (deduplicated)
    } catch (e) {
      console.warn('[workers] execution replay failed:', msg(e))
    }
  }

  private async expireDrafts(): Promise<void> {
    const now = Date.now()
    for (const r of await db.listWorkerRowsByStatus(['draft'])) {
      const mkt = parse<WorkerSpec | null>(r.spec, null)?.entry.orderType === 'MKT'
      if (now - r.created_at > (mkt ? MKT_DRAFT_TTL_MS : DRAFT_TTL_MS)) {
        await db.updateWorkerRow(r.id, { status: 'expired', ended_at: now })
        await this.event(r.id, 'status', 'Draft expired without approval')
      }
    }
  }

  /* ── risk ──────────────────────────────────────────────────────────── */

  async getLimits(userId: string): Promise<WorkerLimits> {
    const raw = parse<unknown>(await db.getWorkerLimitsRaw(userId), null)
    const p = WorkerLimitsSchema.safeParse(raw)
    if (p.success) return p.data
    // First-release format (flat numbers): keep the values, but limits stay OFF — never asked for.
    const o = raw as Record<string, unknown> | null
    const d = structuredClone(DEFAULT_WORKER_LIMITS)
    if (o && typeof o.maxWorkerRiskPct === 'number')
      for (const k of ['maxWorkerRiskPct', 'maxOpenRiskPct', 'maxSymbolExposurePct', 'maxDailyLossPct'] as const)
        if (typeof o[k] === 'number' && (o[k] as number) > 0) d[k].pct = o[k] as number
    return d
  }

  async setLimits(userId: string, input: unknown): Promise<WorkerLimits> {
    const p = WorkerLimitsSchema.parse(input)
    await db.setWorkerLimitsRaw(userId, JSON.stringify(p))
    return p
  }

  /** Current worst-case loss of a live worker at its CURRENT stops (0 once stops are past entry). */
  private currentRisk(l: Live): number {
    if (l.rec.status === 'waiting') return l.rec.summary.maxLoss
    const long = l.rec.side === 'long'
    let risk = 0
    for (const x of l.runtime.lots) {
      const pending = x.entryDone ? 0 : x.qty - x.entryFilled
      const entry = this.lotEntry(l, x.lot)
      risk += Math.max(0, long ? entry - x.stop : x.stop - entry) * (x.open + pending)
    }
    return risk
  }

  private exposure(l: Live): number {
    if (l.rec.status === 'waiting') return l.rec.summary.notional
    return l.runtime.lots.reduce((a, x) => a + (x.open + (x.entryDone ? 0 : x.qty - x.entryFilled)) * this.lotEntry(l, x.lot), 0)
  }

  private async computeChecks(
    userId: string,
    w: { id: string | null; spec: WorkerSpec; plan: WorkerPlan; summary: WorkerSummary },
    extra: { contract: ResolvedContract | null; resolvedErrors: string[]; quoteModes: Map<string, QuoteMode>; preview: BrokerPreview | null; previewError: string | null },
  ): Promise<RiskCheck[]> {
    const checks: RiskCheck[] = []
    const lim = await this.getLimits(userId)
    const broker = w.spec.broker ?? 'ibkr'
    const bk = brokerOf(userId, broker)
    const blocked = bk.tradingBlockedReason
    checks.push({
      id: 'session',
      label: broker === 'ibkr' ? 'IBKR session & paper interlock' : `${BROKER_LABEL[broker]} session`,
      ok: !blocked,
      detail: blocked ?? `Connected · ${bk.accounts.map((a) => (broker === 'ibkr' ? a : `••••${a.slice(-4)}`)).join(', ')}${bk.isPaper ? ' (paper)' : broker === 'robinhood' ? ' (real money)' : ''}`,
    })
    checks.push({
      id: 'contract',
      label: 'Instrument',
      ok: !!extra.contract,
      detail: extra.contract
        ? `${extra.contract.symbol} · ${extra.contract.longName ?? ''} · ${extra.contract.primaryExchange ?? ''} (conId ${extra.contract.conId})`
        : `${BROKER_LABEL[broker]} does not know ${w.spec.symbol}`,
    })
    if (extra.resolvedErrors.length) checks.push({ id: 'references', label: 'Referenced instruments', ok: false, detail: extra.resolvedErrors.join('; ') })
    const nl = bk.summary.netLiquidation
    // A limit blocks only when the master switch AND that limit are on; otherwise its row is
    // still computed and shown, as information.
    const limitRow = (id: string, setting: LimitSetting, name: string, ok: boolean, info: string, cap: string) => {
      const active = lim.enabled && setting.on
      checks.push({
        id,
        label: active ? `${name} ≤ ${setting.pct}%` : name,
        ok: active ? ok : true,
        detail: active ? `${info} (limit ${cap})` : info,
        level: active ? 'block' : 'info',
      })
    }
    if (nl == null || nl <= 0) {
      checks.push({
        id: 'account',
        label: 'Account values',
        ok: !lim.enabled,
        detail: `Net liquidation not loaded from ${BROKER_LABEL[broker]} yet`,
        level: lim.enabled ? 'block' : 'info',
      })
    } else {
      const pct = (x: number) => `${((x / nl) * 100).toFixed(2)}%`
      // Risk includes the estimated fees of every entry and stop filling (as the card shows it).
      const loss = w.summary.maxLossNet ?? w.summary.maxLoss
      const withFees = w.summary.maxLossNet != null ? ' incl. fees' : ''
      limitRow(
        'workerRisk',
        lim.maxWorkerRiskPct,
        'Max loss',
        loss <= (lim.maxWorkerRiskPct.pct / 100) * nl,
        `${fmtUsd(loss)}${withFees} = ${pct(loss)} of ${fmtUsd(nl)}`,
        fmtUsd((lim.maxWorkerRiskPct.pct / 100) * nl),
      )
      // Limits are a share of THIS broker's account: only its workers count.
      const others = [...this.live.values()].filter((x) => x.userId === userId && x.id !== w.id && this.bkName(x) === broker)
      const openRisk = others.reduce((a, x) => a + this.currentRisk(x), 0)
      const totalRisk = openRisk + loss
      limitRow(
        'openRisk',
        lim.maxOpenRiskPct,
        "All workers' risk",
        totalRisk <= (lim.maxOpenRiskPct.pct / 100) * nl,
        `${fmtUsd(openRisk)} running + ${fmtUsd(loss)} this = ${fmtUsd(totalRisk)} (${pct(totalRisk)})`,
        fmtUsd((lim.maxOpenRiskPct.pct / 100) * nl),
      )
      const pos = extra.contract ? bk.positions.find((p) => p.conId === extra.contract!.conId) : undefined
      const held = Math.abs(pos?.marketValue ?? 0)
      const sameSym = others.filter((x) => x.rec.symbol === w.spec.symbol).reduce((a, x) => a + this.exposure(x), 0)
      const expo = held + sameSym + w.summary.notional
      limitRow(
        'symbolExposure',
        lim.maxSymbolExposurePct,
        `${w.spec.symbol} exposure`,
        expo <= (lim.maxSymbolExposurePct.pct / 100) * nl,
        `${fmtUsd(held)} held + ${fmtUsd(sameSym)} other workers + ${fmtUsd(w.summary.notional)} this = ${fmtUsd(expo)} (${pct(expo)})`,
        fmtUsd((lim.maxSymbolExposurePct.pct / 100) * nl),
      )
      const daily = bk.pnl.daily
      limitRow(
        'dailyLoss',
        lim.maxDailyLossPct,
        "Today's P&L",
        daily == null || daily > -(lim.maxDailyLossPct.pct / 100) * nl,
        daily == null ? 'not reported yet' : `${fmtUsd(daily)} today (${pct(daily)})`,
        `−${fmtUsd((lim.maxDailyLossPct.pct / 100) * nl)}`,
      )
      // IBKR's own preview is the authority on whether the account can carry the order
      // (margin accounts can exceed cash) — this row is context only.
      const funds = bk.summary.availableFunds
      if (w.spec.side === 'long' && funds != null)
        checks.push({
          id: 'funds',
          label: 'Available funds',
          ok: true,
          detail: `${fmtUsd(w.summary.notional)} notional · ${fmtUsd(funds)} available`,
          level: 'info',
        })
    }
    // No stop: the one hard limit, always on — this trade's cost and every no-stop worker's together.
    if (w.plan.lots.some((x) => x.noStop)) {
      const cap = lim.noStopCap ?? DEFAULT_WORKER_LIMITS.noStopCap
      const others = [...this.live.values()].filter((x) => x.userId === userId && x.id !== w.id && this.bkName(x) === broker && x.rec.plan.lots.some((p) => p.noStop))
      const running = others.reduce((a, x) => a + this.exposure(x), 0)
      const cost = w.summary.notional
      const ok = cost <= cap.perTradeUsd + 1e-9 && running + cost <= cap.totalUsd + 1e-9
      checks.push({
        id: 'noStopCap',
        label: 'No-stop cap',
        ok,
        detail: `${fmtUsd(cost)} this trade (cap ${fmtUsd(cap.perTradeUsd)}) · ${fmtUsd(running)} in other no-stop workers → ${fmtUsd(running + cost)} (cap ${fmtUsd(cap.totalUsd)}) — Settings → risk limits`,
      })
    }
    if (extra.preview || extra.previewError)
      checks.push({
        id: 'brokerPreview',
        label: `${BROKER_LABEL[broker]} order preview`,
        ok: !extra.previewError || /timed out|did not answer/i.test(extra.previewError),
        detail: extra.previewError
          ? `${BROKER_LABEL[broker]}: ${extra.previewError.replace(/^(IBKR|Robinhood): /, '')}`
          : [
              // No commission here: IBKR's preview returns $0 for a limit that is not marketable yet —
              // the card's fee estimate (Settings → commission plan) covers every order instead.
              extra.preview!.initMarginChange != null ? `initial margin +${fmtUsd(extra.preview!.initMarginChange)}` : null,
              extra.preview!.warning,
            ]
              .filter(Boolean)
              .join(' · ') || 'accepted',
      })
    if (extra.quoteModes.size) {
      const parts = [...extra.quoteModes.entries()].map(([k, m]) => `${k.split(':')[1]} ${m}`)
      const none = [...extra.quoteModes.values()].some((m) => m === 'none')
      const delayed = [...extra.quoteModes.values()].some((m) => m === 'delayed')
      checks.push({
        id: 'marketData',
        label: 'Market data for price rules',
        ok: !none,
        detail: `${parts.join(', ')}${delayed ? ' — delayed data: price rules may fire late (a $4.50/mo IBKR US data subscription fixes this)' : ''}${none ? ' — no data: price rules cannot run' : ''}`,
      })
    }
    if (w.spec.adopt) {
      // Managing shares already held: nothing new is bought, so the size limits and the funds are context —
      // what must hold is that the shares are there and free.
      const free = this.freeShares({ id: w.id, userId, broker, symbol: w.spec.symbol, conId: extra.contract?.conId ?? null })
      const out = checks.filter((k) => k.id !== 'funds' && k.id !== 'brokerPreview').map((k) => (k.id === 'session' || k.id === 'contract' ? k : { ...k, level: 'info' as const }))
      out.push({
        id: 'held',
        label: 'Shares to manage',
        ok: free + 1e-9 >= w.plan.quantity,
        detail: `${w.plan.quantity} ${w.spec.symbol} to manage · ${free} free at ${BROKER_LABEL[broker]}${free + 1e-9 < w.plan.quantity ? ' — not enough (the rest is held by another worker, or sold)' : ''}`,
      })
      return out
    }
    return checks
  }

  /* ── public API ────────────────────────────────────────────────────── */

  private async workerNames(userId: string): Promise<Record<string, string>> {
    const rows = await db.listWorkerRows(userId, 500)
    return Object.fromEntries(rows.filter((r) => !['rejected', 'expired'].includes(r.status)).map((r) => [r.id, r.name]))
  }

  /** Compile a spec into a DRAFT with its system-computed card. Places nothing. */
  async draft(
    userId: string,
    input: unknown,
    opts: {
      chatId?: string | null
      /** Group members: an id chosen up front (siblings reference it), the group and the member key. */
      id?: string
      group?: { id: string; key: string }
      /** Sibling members (id → name) that this spec may reference before they exist. */
      extraNames?: Record<string, string>
      /** A change to this RUNNING worker: the draft becomes its change card (applied on approval). */
      revises?: string
    } = {},
  ): Promise<{ ok: true; worker: WorkerDetail } | { ok: false; errors: string[] }> {
    let target: Live | undefined
    if (opts.revises) {
      const row = await db.getWorkerRow(opts.revises)
      if (!row || row.user_id !== userId || row.revises) return { ok: false, errors: [`Worker ${opts.revises} not found`] }
      target = this.live.get(row.id)
      if (!target || !['waiting', 'working', 'open'].includes(target.rec.status))
        return { ok: false, errors: [`“${row.name}” is ${target?.rec.status ?? row.status} — only a waiting, working or open worker can be changed`] }
      if (target.rec.groupId) return { ok: false, errors: ['This worker is part of a group — changing group members is not supported yet'] }
    }
    // The broker: a change stays on its worker's; a new worker takes the one named, or the only connected one.
    const asked = (input as { broker?: unknown } | null)?.broker
    const picked = target
      ? this.bk(target).connection === 'connected'
        ? { ok: true as const, broker: this.bkName(target) }
        : { ok: false as const, error: `${BROKER_LABEL[this.bkName(target)]} is not connected` }
      : pickBroker(userId, asked === 'ibkr' || asked === 'robinhood' ? asked : asked == null ? null : (String(asked) as BrokerName))
    if (!picked.ok) return { ok: false, errors: [picked.error] }
    const broker = picked.broker
    const bk = brokerOf(userId, broker)
    // (A change to a worker from before Robinhood keeps its spec without the field, so its diff stays clean.)
    if (input && typeof input === 'object') {
      const { broker: _b, ...rest } = input as Record<string, unknown>
      input = !target || target.rec.spec.broker ? { ...rest, broker } : rest
    }
    const pre = WorkerSpecSchema.safeParse(input)
    let contract: ResolvedContract | null = null
    let quote: number | null = null
    if (pre.success) {
      try {
        contract = await bk.resolveContract({ symbol: pre.data.symbol, secType: 'STK' })
      } catch (e) {
        return { ok: false, errors: [msg(e)] }
      }
      const q = await bk.snapshotQuote(contract)
      quote = q.last ?? (q.bid != null && q.ask != null ? (q.bid + q.ask) / 2 : q.close)
    }
    // The next earnings date is fixed into the plan (and so into the approval hash).
    let earnings: EarningsDate | null | undefined
    if (pre.success)
      earnings = await Promise.race([
        getNextEarnings(pre.data.symbol).then((e) => (e ? { ...e, source: 'EODHD' as const } : null)),
        new Promise<undefined>((r) => setTimeout(() => r(undefined), 8_000)),
      ]).catch(() => undefined)
    const settings = await db.getSettings(userId)
    // Ex-dividend and the macro calendar for the card's warnings (EODHD; never blocks a draft).
    const ymd = (ms: number) => new Date(ms).toISOString().slice(0, 10)
    const timeout = <T,>(p: Promise<T>) => Promise.race([p, new Promise<undefined>((r) => setTimeout(() => r(undefined), 8_000))]).catch(() => undefined)
    const [exDividend, macro] = pre.success
      ? await Promise.all([timeout(getNextExDividend(pre.data.symbol)), timeout(getMacroEvents(ymd(Date.now()), ymd(Date.now() + 22 * 86_400_000)))])
      : [undefined, undefined]
    // The stall insurance's zone and wait come from this stock's own 5-minute noise (IBKR bars).
    let sigma5m: number | null = null
    let atr14: number | null = null
    let profile: StockProfile | null = null
    if (contract) {
      this.rememberContract({ symbol: contract.symbol, secType: 'STK' }, contract, userId)
      const [bars, daily] = await Promise.all([this.feed.load(contract.conId, '5m', 8_000).catch(() => null), this.feed.load(contract.conId, '1d', 8_000).catch(() => null)])
      sigma5m = bars ? fiveMinSigma(bars) : null
      atr14 = daily ? atr(completedBars(daily, '1d', Date.now()), 14) : null
      const last = quote ?? daily?.at(-1)?.c ?? null
      if (daily && daily.length > 30 && last != null) profile = buildProfile(contract.symbol, daily, bars, last, Date.now())
    }
    const workerNames = { ...(await this.workerNames(userId)), ...(opts.extraNames ?? {}) }
    // A change keeps the worker's own insurance for whatever it does not mention (a worker from
    // before insurance keeps none); a new worker takes the Settings default.
    const insurance = target ? (target.rec.plan.insurance ?? { on: false, level: 90, basis: 'own' as const, protectOthers: false }) : settings.insurance
    // After a buy the size can't change — a change keeps the worker's share count whatever its sizing says
    // (a risk-sized worker would otherwise re-size when its stop moves).
    // (Only when the sizing asked for is the same as before — a size the user changes on purpose is refused by the diff.)
    if (target && target.runtime.lots.some((x) => x.entryFilled > 0) && pre.success && stableHash(pre.data.sizing) === stableHash(target.rec.spec.sizing))
      input = { ...(input as Record<string, unknown>), sizing: { kind: 'shares', shares: target.rec.plan.quantity } }
    const c = compileWorker(input, {
      revision: !!target,
      quote,
      workerNames,
      netLiq: bk.summary.netLiquidation,
      now: Date.now(),
      earnings,
      commissionPlan: broker === 'robinhood' ? 'robinhood' : settings.commissionPlan,
      insurance,
      band: settings.band,
      sigma5m,
      atr14,
      exDividend: exDividend ?? undefined,
      macro: macro ?? undefined,
    })
    if (!c.ok) return c
    if (c.spec.adopt) {
      const no: string[] = []
      if (c.spec.side !== 'long') no.push('only a long position can be taken over')
      if (c.spec.sizing.kind !== 'shares') no.push('say how many shares to manage')
      if (c.spec.entry.orderType !== 'MKT' || c.spec.entry.adds?.length || c.spec.entry.band || c.spec.entry.conditions.length) no.push('a worker that manages held shares has no entry of its own')
      if (c.spec.start.kind !== 'onApproval') no.push('it starts on approval')
      if (target) no.push('change the worker that already manages these shares instead')
      if (!c.spec.takeProfits.length && !c.spec.stopLosses.length && !c.spec.rules.length) no.push('give at least a stop, a target or a rule')
      if (no.length) return { ok: false, errors: no.map((x) => `Managing held shares: ${x}.`) }
      c.summary.headline = `MANAGE ${c.plan.quantity} ${c.spec.symbol} already held (avg cost ${fmtPx(c.spec.adopt.avgCost)}) · ${c.plan.lots.length} lot${c.plan.lots.length === 1 ? '' : 's'} · no buy`
      c.summary.warnings = c.summary.warnings.filter((x) => !/^Market entry/.test(x)) // there is no entry to fill
      // The exact orders: the exits only (the entry on the plan is on paper).
      c.summary.ordersText = c.plan.lots.map((pl) => {
        const stop = pl.noStop ? null : `SELL ${pl.qty} ${pl.sl.trail ? 'TRAIL' : pl.sl.limit != null ? 'STP LMT' : 'STP'} ${fmtPx(pl.sl.stop)}${pl.sl.limit != null ? ` lmt ${fmtPx(pl.sl.limit)}` : ''}`
        const tgt = pl.tp ? `SELL ${pl.qty} LMT ${fmtPx(pl.tp.price)}` : null
        return `L${pl.lot}  ${[stop, tgt].filter(Boolean).join('  +  ') || 'no order (rules only)'}${stop && tgt ? '  (one cancels the other)' : ''}  GTC`
      })
      c.summary.warnings.unshift(
        `No buy order: this worker takes over ${c.plan.quantity} ${c.spec.symbol} you already hold and places their exits. The figures on this card are measured from the current price (${fmtPx(c.plan.entryRef)}), not from your cost (${fmtPx(c.spec.adopt.avgCost)}); the worker’s realized P&L is counted from your cost.`,
      )
    }
    if (broker !== 'robinhood' && !Number.isInteger(c.plan.quantity)) return { ok: false, errors: [`${BROKER_LABEL[broker]} takes whole shares only through its API — ${c.plan.quantity} is not a whole number`] }
    if (broker === 'robinhood') {
      // What Robinhood (and the layer that works orders onto it) cannot do — said before a card is drawn.
      const no: string[] = []
      if (c.spec.side === 'short') no.push('Robinhood cannot sell short — a worker there is long only')
      const conds = [...c.spec.entry.conditions, ...(c.spec.entry.adds ?? []).flatMap((a) => a.conditions)]
      for (const k of new Set(conds.map((x) => x.kind))) if (k === 'execution' || k === 'margin') no.push(`a "${k}" entry condition cannot be run at Robinhood`)
      if (no.length) return { ok: false, errors: no }
      if (c.plan.lots.some((x) => !Number.isInteger(x.qty)))
        c.summary.warnings.push(
          'A fraction of a share cannot rest at Robinhood as a stop or a limit — Robinhood takes it only as a market order in regular hours (09:30–16:00 New York). So for the fraction this server watches the price and sells at market when the stop or the target is reached: the fill can differ from the level (most after an overnight gap), and while this server or the Robinhood link is down the fraction is not protected. Whole shares keep their stop at Robinhood.',
        )
      c.summary.warnings.push(
        'Robinhood: each lot’s stop rests at Robinhood; its target and every rule are run by this server on live quotes (a target is swapped in for the stop when the price reaches it). If this server is down the stops still protect the position, targets and rules wait. Stops work in regular hours only.',
      )
    }
    // The basis: each price against the stock's own profile (the card shows it; odd placements are warned about).
    if (profile) {
      const b = planBasis(
        { side: c.spec.side, targets: c.spec.takeProfits.map((t) => t.price), stops: c.spec.stopLosses.map((x) => x.price), zone: c.plan.band ?? null, entry: c.plan.entryRef },
        profile,
      )
      c.summary.basis = b // its warnings show in the card's Basis section (and go back to the model)
    }
    if (target) {
      this.recompute(target)
      const d = diffRevision(this.reviseTarget(target), { spec: c.spec, plan: c.plan }, { quote })
      if (!d.ok) return { ok: false, errors: d.errors }
      c.summary.revision = { of: target.id, ofName: target.rec.name, fromVersion: target.rec.version ?? 1, ops: d.ops, lines: d.lines, warnings: d.warnings }
    }
    const resolvedErrors: string[] = []
    const quoteModes = new Map<string, QuoteMode>()
    const lastPx = new Map<string, number | null>()
    const priceKeys = new Set(watchedInstruments(c.spec, []).map(instKey))
    for (const inst of referencedInstruments(c.spec)) {
      try {
        const r = await bk.resolveContract(inst)
        this.rememberContract(inst, r, userId)
        if (priceKeys.has(instKey(inst))) {
          const q = await bk.snapshotQuote(r)
          quoteModes.set(instKey(inst), q.mode)
          lastPx.set(instKey(inst), q.last)
        }
      } catch (e) {
        resolvedErrors.push(msg(e))
      }
    }
    if (resolvedErrors.length) return { ok: false, errors: resolvedErrors }
    await this.draftIndicators(c.spec, c.summary, (inst) => lastPx.get(instKey(inst)) ?? (inst.symbol === c.spec.symbol ? quote : null))
    let preview: BrokerPreview | null = null
    let previewError: string | null = null
    if (contract && !bk.tradingBlockedReason && !c.spec.adopt) {
      const e = c.spec.entry
      try {
        preview = await bk.preview(contractFor(contract), {
          action: c.spec.side === 'long' ? OrderAction.BUY : OrderAction.SELL,
          orderType: e.orderType as OrderType,
          totalQuantity: c.plan.quantity,
          lmtPrice: e.limitPrice,
          auxPrice: e.stopPrice,
          tif: 'DAY' as TimeInForce,
          account: bk.primaryAccount ?? undefined,
        })
      } catch (err) {
        previewError = msg(err)
      }
    }
    const computed = await this.computeChecks(userId, { id: null, spec: c.spec, plan: c.plan, summary: c.summary }, { contract, resolvedErrors, quoteModes, preview, previewError })
    // A change card: the limits would count the worker's own position as a new trade — shown, not blocking.
    const checks = target ? computed.map((k) => (k.id === 'session' || k.id === 'contract' ? k : { ...k, level: 'info' as const })) : computed
    // Price triggers that are already true would fire the moment the worker starts — say so.
    for (const r of c.spec.rules)
      if (r.when.on === 'price') {
        const k = instKey(r.when.instrument ?? { symbol: c.spec.symbol, secType: 'STK' })
        const inst = r.when.instrument ?? { symbol: c.spec.symbol, secType: 'STK' as const }
        const q = await bk.resolveContract(inst).then((rc) => bk.snapshotQuote(rc, 1500)).catch(() => null)
        if (q?.last != null && (r.when.op === '>=' ? q.last >= r.when.value : q.last <= r.when.value))
          c.summary.warnings.push(`Rule ${r.id}: ${k.split(':')[1]} is already ${r.when.op} ${fmtPx(r.when.value)} (last ${fmtPx(q.last)}) — it would fire immediately.`)
      }
    if (broker !== 'ibkr') relabelBroker(c.summary, BROKER_LABEL[broker])
    const id = opts.id ?? `w_${nanoid(10)}`
    const now = Date.now()
    // A newer change card replaces an older one of the same worker (only the latest can be approved).
    if (target)
      for (const old of await db.listRevisionDraftIds(target.id)) await this.reject(userId, old, { why: `Replaced by the newer change card ${id}` })
    await db.insertWorker({
      id,
      revises: target?.id ?? null,
      group_id: opts.group?.id ?? null,
      group_key: opts.group?.key ?? null,
      user_id: userId,
      name: c.spec.name,
      symbol: c.spec.symbol,
      side: c.spec.side,
      status: 'draft',
      spec: JSON.stringify(c.spec),
      plan: JSON.stringify(c.plan),
      summary: JSON.stringify(c.summary),
      // A change card's approval binds to its steps too (they depend on the worker's state when drawn).
      plan_hash: target ? stableHash({ spec: c.spec, plan: c.plan, ops: c.summary.revision!.ops }) : planHash(c.spec, c.plan),
      checks: JSON.stringify(checks),
      preview: preview ? JSON.stringify(preview) : null,
      runtime: null,
      contract: contract ? JSON.stringify(contract) : null,
      chat_id: opts.chatId ?? null,
      account: bk.primaryAccount,
      error: null,
      created_at: now,
      updated_at: now,
      approved_at: null,
      ended_at: null,
    })
    await this.event(id, 'drafted', target ? `Change card for “${target.rec.name}” (v${target.rec.version ?? 1} → v${(target.rec.version ?? 1) + 1})` : `Draft compiled: ${c.summary.headline}`)
    return { ok: true, worker: (await this.detail(userId, id))! }
  }

  /**
   * Load the IBKR bars a draft's indicator rules read and put today's values on the card; say so
   * when a live condition already holds (it would fire right after approval) or data is missing.
   */
  private async draftIndicators(spec: WorkerSpec, summary: WorkerSummary, lastOf: (inst: Instrument) => number | null): Promise<void> {
    const inds = indicatorsOf(spec)
    if (!inds.length) return
    const own: Instrument = { symbol: spec.symbol, secType: 'STK' }
    const tfOf = (ind: Indicator): Timeframe => indicatorTimeframe(ind)
    await Promise.all(
      inds.map((ind) => {
        const c = this.knownContract(ind.instrument ?? own, spec.broker)
        return c ? this.feed.load(c.conId, tfOf(ind)) : null
      }),
    )
    const now = Date.now()
    const read = (ind: Indicator) => this.reading(ind, 'live', now, lastOf, spec.symbol, undefined, spec.broker)
    const shown = (ind: Indicator) => read(ind) ?? this.reading(ind, 'close', now, lastOf, spec.symbol, undefined, spec.broker)
    const line = (list: Indicator[]) =>
      [...new Set(list.map((ind) => {
        const v = shown(ind)
        return `${indicatorText(ind, spec)} ${v ? fmtIndicator(ind, v.now) : '— no IBKR bars yet'}`
      }))].join(' · ')
    const of = (t: Trigger | null, guards: Guard[]) =>
      [
        ...(t?.on === 'indicator' ? [t.left, ...operandIndicators(t.right)] : []),
        ...guards.flatMap((g) => (g.kind === 'indicator' ? [g.left, ...operandIndicators(g.right)] : [])),
      ].filter((i) => i.kind !== 'entry')
    const marketNow: { id: string; text: string }[] = []
    const readOperand = (o: Operand): { now: number } | null => {
      if (typeof o === 'number') return { now: o }
      if (!isExpr(o)) return read(o)
      const base = read(o.of)
      const off = o.offset
      if (!base || !off) return base
      if (off.usd != null) return { now: base.now + off.usd }
      if (off.pct != null) return { now: base.now * (1 + off.pct / 100) }
      const a = this.reading(atr14Of(o), 'close', now, lastOf, spec.symbol, undefined, spec.broker)
      return a ? { now: base.now + off.atr! * a.now } : null
    }
    const holdsNow = (t: Trigger) => {
      if (t.on !== 'indicator' || t.at !== 'live' || (t.op !== '>=' && t.op !== '<=')) return false
      const L = read(t.left)
      const R = readOperand(t.right)
      return !!L && !!R && (t.op === '>=' ? L.now >= R.now : L.now <= R.now)
    }
    for (const r of spec.rules) {
      const list = of(r.when, r.if)
      if (list.length) marketNow.push({ id: r.id, text: line(list) })
      if (holdsNow(r.when)) summary.warnings.push(`Rule ${r.id}: the condition already holds (${line(of(r.when, []))}) — it would fire right after the entry is placed.`)
    }
    if (spec.start.kind === 'when') {
      const list = of(spec.start.trigger, [])
      if (list.length) marketNow.push({ id: 'start', text: line(list) })
      if (holdsNow(spec.start.trigger)) summary.warnings.push(`The start condition already holds (${line(list)}) — the orders would be placed right after approval.`)
    }
    for (const ind of inds) {
      const c = this.knownContract(ind.instrument ?? own, spec.broker)
      const err = c ? this.feed.error(c.conId, tfOf(ind)) : 'instrument not resolved'
      if (err) summary.warnings.push(`No IBKR ${tfOf(ind)} bars for ${(ind.instrument ?? own).symbol}: ${err} — rules on it wait until data arrives.`)
    }
    if (marketNow.length) summary.marketNow = marketNow
  }

  /** A stock's profile from its IBKR bars (the AI's stock_profile tool; read-only). */
  async stockProfile(userId: string, symbol: string, broker?: BrokerName): Promise<{ ok: true; profile: StockProfile } | { ok: false; error: string }> {
    const name = broker && brokerOf(userId, broker).connection === 'connected' ? broker : connectedBrokers(userId)[0]
    if (!name) return { ok: false, error: 'No broker is connected' }
    const bk = brokerOf(userId, name)
    symbol = symbol.trim().toUpperCase().replace(/\.US$/, '')
    let contract: ResolvedContract
    try {
      contract = await bk.resolveContract({ symbol, secType: 'STK' })
    } catch (e) {
      return { ok: false, error: msg(e) }
    }
    this.rememberContract({ symbol: contract.symbol, secType: 'STK' }, contract, userId)
    const [q, daily, bars] = await Promise.all([
      bk.snapshotQuote(contract).catch(() => null),
      this.feed.load(contract.conId, '1d', 10_000).catch(() => null),
      this.feed.load(contract.conId, '5m', 10_000).catch(() => null),
    ])
    const last = q?.last ?? (q?.bid != null && q?.ask != null ? (q.bid + q.ask) / 2 : null) ?? daily?.at(-1)?.c ?? null
    if (!daily || daily.length < 30 || last == null) return { ok: false, error: `No IBKR daily bars for ${contract.symbol} yet${this.feed.error(contract.conId, '1d') ? ` (${this.feed.error(contract.conId, '1d')})` : ''}` }
    return { ok: true, profile: buildProfile(contract.symbol, daily, bars, last, Date.now()) }
  }

  /** Approve exactly the plan the user saw (hash-bound), re-running the live risk checks. */
  async approve(userId: string, id: string, hash: string): Promise<{ ok: true; worker: WorkerDetail } | { ok: false; error: string; checks?: RiskCheck[] }> {
    return this.approveWith(userId, id, hash, {})
  }

  /**
   * A group approves its members through here: first every member with `dryRun` (all the
   * checks, nothing placed), then each for real — so either all go to IBKR or none does.
   */
  async approveMember(userId: string, id: string, hash: string, dryRun: boolean) {
    return this.approveWith(userId, id, hash, { viaGroup: true, dryRun })
  }

  private async approveWith(
    userId: string,
    id: string,
    hash: string,
    opts: { viaGroup?: boolean; dryRun?: boolean },
  ): Promise<{ ok: true; worker: WorkerDetail } | { ok: false; error: string; checks?: RiskCheck[] }> {
    let refusal: { ok: false; error: string; checks?: RiskCheck[] } | null = null
    let failure: unknown = null
    await this.enqueue(id, async () => {
      try {
        refusal = await this.approveInQueue(userId, id, hash, opts)
      } catch (e) {
        failure = e
      }
    })
    if (refusal) return refusal
    if (failure) return { ok: false, error: `Approval failed: ${msg(failure)}` }
    const w = await this.detail(userId, id)
    return w ? { ok: true, worker: w } : { ok: false, error: 'Worker not found' }
  }

  private async approveInQueue(
    userId: string,
    id: string,
    hash: string,
    opts: { viaGroup?: boolean; dryRun?: boolean } = {},
  ): Promise<{ ok: false; error: string; checks?: RiskCheck[] } | null> {
    {
      const row = await db.getWorkerRow(id)
      if (!row || row.user_id !== userId) return { ok: false, error: 'Worker not found' }
      if (row.revises) return opts.dryRun ? null : this.applyRevision(userId, row, hash)
      if (row.group_id && !opts.viaGroup) return { ok: false, error: 'This worker is part of a group — approve it on the group’s card' }
      if (row.status !== 'draft') return { ok: false, error: `This worker is ${row.status}, not awaiting approval` }
      if (row.plan_hash !== hash) return { ok: false, error: 'The plan changed since you reviewed it — review the new card' }
      const rec = toRecord(row)
      const ttl = rec.spec.entry.orderType === 'MKT' ? MKT_DRAFT_TTL_MS : DRAFT_TTL_MS
      if (Date.now() - row.created_at > ttl) {
        await db.updateWorkerRow(id, { status: 'expired', ended_at: Date.now() })
        return { ok: false, error: 'This draft expired — ask for a fresh one (prices may have moved)' }
      }
      if (rec.spec.entry.goodTill && etToEpoch(rec.spec.entry.goodTill) <= Date.now())
        return { ok: false, error: 'The entry’s good-till time has passed' }
      const bk = brokerOf(userId, rec.spec.broker)
      let contract: ResolvedContract | null = null
      try {
        contract = await bk.resolveContract({ symbol: rec.symbol, secType: 'STK' })
      } catch {
        /* reported by the check */
      }
      const quoteModes = new Map<string, QuoteMode>()
      for (const inst of watchedInstruments(rec.spec, [])) {
        const r = await bk.resolveContract(inst).catch(() => null)
        if (r) quoteModes.set(instKey(inst), (await bk.snapshotQuote(r, 2500)).mode)
      }
      const checks = await this.computeChecks(userId, { id: null, spec: rec.spec, plan: rec.plan, summary: rec.summary }, {
        contract,
        resolvedErrors: [],
        quoteModes,
        preview: rec.preview,
        previewError: rec.checks.find((c) => c.id === 'brokerPreview' && !c.ok)?.detail ?? null,
      })
      await db.updateWorkerRow(id, { checks: JSON.stringify(checks) })
      const failed = checks.filter((c) => !c.ok && c.level !== 'info')
      if (failed.length) return { ok: false, error: `Blocked by: ${failed.map((c) => c.label).join(', ')}`, checks }
      if (opts.dryRun) return null
      const start = rec.spec.start
      const waiting = start.kind !== 'onApproval'
      await db.updateWorkerRow(id, { approved_at: Date.now(), status: waiting ? 'waiting' : 'working', runtime: JSON.stringify(initRuntime(rec.plan)) })
      await this.event(id, 'approved', `Approved by the user (plan ${hash.slice(0, 8)})`)
      const l = await this.load((await db.getWorkerRow(id))!)
      if (start.kind === 'afterWorker') await this.event(l, 'status', `Waiting for worker ${start.workerId} → ${start.event}`)
      else if (start.kind === 'when') {
        l.runtime.armedAt = Date.now()
        await this.arm(l)
        await this.event(l, 'status', `Waiting until ${describeTrigger(start.trigger, rec.spec, {}, rec.plan.earnings).replace(/^when /, '')}`)
        await this.persist(l)
      } else await this.activate(l)
      return null
    }
  }

  /* ── changes to a running worker (change cards) ───────────────────── */

  private reviseTarget(l: Live): ReviseTarget {
    return {
      id: l.id,
      name: l.rec.name,
      status: l.rec.status,
      version: l.rec.version ?? 1,
      spec: l.rec.spec,
      plan: l.rec.plan,
      lots: l.rec.status === 'waiting' ? [] : l.runtime.lots,
      firedRules: l.runtime.firedRules,
    }
  }

  /** Approve a change card: re-check it against the worker as it is now, then apply its steps. */
  private async applyRevision(userId: string, row: db.WorkerRow, hash: string): Promise<{ ok: false; error: string } | null> {
    if (row.status !== 'draft') return { ok: false, error: `This change is ${row.status}, not awaiting approval` }
    if (row.plan_hash !== hash) return { ok: false, error: 'The change card was redrawn since you reviewed it — review the new one' }
    if (Date.now() - row.created_at > DRAFT_TTL_MS) {
      await db.updateWorkerRow(row.id, { status: 'expired', ended_at: Date.now() })
      return { ok: false, error: 'This change card expired — ask for the change again (prices may have moved)' }
    }
    const rev = toRecord(row)
    const l = this.live.get(row.revises!)
    if (!l || l.userId !== userId) return { ok: false, error: 'That worker is no longer running' }
    if (l.rec.status !== 'waiting' && (this.bk(l).connection !== 'connected' || this.bk(l).tradingBlockedReason))
      return { ok: false, error: `IBKR is not ready: ${this.bk(l).tradingBlockedReason ?? 'not connected'}` }
    let refusal: string | null = null
    await this.enqueue(l.id, async () => {
      if (l.rec.status !== 'waiting') this.recompute(l)
      const d = diffRevision(this.reviseTarget(l), { spec: rev.spec, plan: rev.plan })
      if (!d.ok) refusal = d.errors.join(' ')
      else if (stableHash(d.ops) !== stableHash(rev.summary.revision?.ops ?? []))
        refusal = 'The worker changed since this card was drawn (a fill, or a rule moved something) — ask for the change again.'
      else await this.applyChange(l, rev, d.ops)
    })
    if (refusal) return { ok: false, error: refusal }
    return null
  }

  /** Swap the worker to the new plan, then bring IBKR in line with it — without closing the position. */
  private async applyChange(l: Live, rev: WorkerRecord, ops: RevisionOp[]): Promise<void> {
    const version = (l.rec.version ?? 1) + 1
    const oldSpec = l.rec.spec
    const summary: WorkerSummary = { ...rev.summary }
    delete summary.revision
    // 1. From now on the engine reads the new plan (stops, targets, insurance, rules).
    l.rec.spec = rev.spec
    l.rec.plan = rev.plan
    l.rec.summary = summary
    l.rec.name = rev.spec.name
    l.rec.version = version
    l.rec.planHash = planHash(rev.spec, rev.plan)
    await db.updateWorkerRow(l.id, {
      name: rev.spec.name,
      spec: JSON.stringify(rev.spec),
      plan: JSON.stringify(rev.plan),
      summary: JSON.stringify(summary),
      plan_hash: l.rec.planHash,
      version,
    })
    // A rule that changed or went away is forgotten; an unchanged one keeps what it already did.
    const same = new Set(
      rev.spec.rules
        .filter((r) => {
          const o = oldSpec.rules.find((x) => x.id === r.id)
          return !!o && stableHash(o) === stableHash(r)
        })
        .map((r) => r.id),
    )
    l.runtime.firedRules = l.runtime.firedRules.filter((id) => same.has(id))
    if (l.runtime.crossSide) for (const k of Object.keys(l.runtime.crossSide)) if (!same.has(k)) delete l.runtime.crossSide[k]
    const why = `change v${version}`
    const long = l.rec.side === 'long'
    const rowsOf = (lot: number, role: string) => l.orders.filter((o) => o.lot === lot && o.role === role && isActive(o) && !o.cancel_requested)
    // 2. IBKR, in place where it can be: protective steps first.
    const rank = (op: RevisionOp) => (op.kind === 'stop' && (long ? op.to > op.from : op.to < op.from) ? 0 : op.kind === 'insurance' ? 1 : 2)
    const rebuildLots: number[] = []
    let replaceAll = false
    for (const op of [...ops].sort((a, b) => rank(a) - rank(b))) {
      switch (op.kind) {
        case 'stop':
          for (const row of rowsOf(op.lot, 'sl')) {
            if (row.order_type === 'TRAIL') continue
            const cur = row.stop_price ?? op.from
            const patch: Partial<Order> = { auxPrice: op.to }
            if (row.order_type === 'STP LMT' && row.limit_price != null) patch.lmtPrice = toTick(row.limit_price + (op.to - cur))
            const adj = pendingAdjustment(row.order_id)
            if (adj && (long ? op.to > adj.stop : op.to < adj.stop)) patch.adjustedStopPrice = op.to
            this.modify(l, row, patch, `${why}: ${row.plan_key} stop ${fmtPx(cur)} → ${fmtPx(op.to)}`)
          }
          break
        case 'target':
          for (const row of rowsOf(op.lot, 'tp')) this.modify(l, row, { lmtPrice: op.to }, `${why}: ${row.plan_key} target ${fmtPx(row.limit_price ?? op.from)} → ${fmtPx(op.to)}`)
          break
        case 'entry': {
          const pl = rev.plan.lots.find((p) => p.lot === op.lot)
          for (const row of rowsOf(op.lot, 'entry')) {
            if (row.filled > 0) continue
            const patch: Partial<Order> = {}
            if (pl?.entry.limitPrice != null) patch.lmtPrice = pl.entry.limitPrice
            if (pl?.entry.stopPrice != null) patch.auxPrice = pl.entry.stopPrice
            this.modify(l, row, patch, `${why}: ${row.plan_key} entry ${fmtPx(op.from)} → ${fmtPx(op.to)}`)
          }
          break
        }
        case 'insurance':
          for (const row of rowsOf(op.lot, 'sl')) {
            if (row.order_type !== 'STP') continue
            const cur = row.stop_price ?? 0
            if (!op.to) {
              // Off: the pending step becomes a no-op (it would set the stop where it already is).
              if (pendingAdjustment(row.order_id)) this.modify(l, row, { adjustedStopPrice: cur }, `${why}: ${row.plan_key} insurance removed`)
            } else if (long ? cur < op.to.stop : cur > op.to.stop) {
              // IBKR takes a new or changed step on a live stop (paper-verified 2026-09-27).
              this.modify(
                l,
                row,
                { triggerPrice: op.to.trigger, adjustedOrderType: 'STP' as Order['adjustedOrderType'], adjustedStopPrice: op.to.stop },
                `${why}: ${row.plan_key} insurance at ${fmtPx(op.to.trigger)} → stop ${fmtPx(op.to.stop)}`,
              )
            }
          }
          break
        case 'rebuildExits': {
          const x = l.runtime.lots.find((y) => y.lot === op.lot)
          if (!x || x.open <= 0) break
          l.runtime.reducing = [
            ...(l.runtime.reducing ?? []),
            { rule: `v${version}`, lot: op.lot, sell: 0, keep: x.open, stop: op.stop, target: op.target, stage: 'cancel', since: Date.now(), orderId: null } satisfies ReduceJob,
          ].slice(-40)
          for (const o of this.exitsOf(l, op.lot).filter((r) => !r.cancel_requested)) await this.cancelRow(l, o, `${why}: lot ${op.lot} exits rebuilt (${op.why})`)
          break
        }
        case 'rebuildLot':
          rebuildLots.push(op.lot)
          break
        case 'replaceAll':
          replaceAll = op.placed
          break
        case 'band': {
          // The zone's working entries go; it places them again on the new terms (its window still counts
          // from when it started). A zone that had ended watches again if something is left to buy.
          for (const o of l.orders.filter((x) => x.role === 'entry' && isActive(x) && !x.cancel_requested && x.filled === 0))
            await this.cancelRow(l, o, `${why}: the buy zone changed`)
          if (op.to) {
            const z = (l.runtime.band ??= newBand(Date.now()))
            if (z.ended && !['filled', 'stopped'].includes(z.ended.reason)) z.ended = null
            z.deadline = null
            z.told = { below: null, above: null }
            z.announced = false
            z.pulledAt = null
          }
          break
        }
      }
    }
    // 3. Brackets of lots not bought yet: cancel first, place the new ones once IBKR confirms (a buy zone
    //    places its own: only the old entries go).
    if ((replaceAll || rebuildLots.length) && rev.plan.band) {
      for (const o of l.orders.filter((x) => x.role === 'entry' && isActive(x) && !x.cancel_requested && (replaceAll || rebuildLots.includes(x.lot))))
        await this.cancelRow(l, o, `${why}: ${replaceAll ? 'the plan is replaced' : `lot ${o.lot} is rebuilt`} — the buy zone places it again`)
      if (!l.runtime.band || (l.runtime.band.ended && l.runtime.band.ended.reason !== 'stopped')) l.runtime.band = newBand(Date.now())
    } else if (replaceAll || rebuildLots.length) {
      const lots = replaceAll ? rev.plan.lots.map((p) => p.lot) : rebuildLots
      const olds = l.orders.filter((o) => o.role === 'entry' && isActive(o) && (replaceAll || rebuildLots.includes(o.lot)))
      const job: RebuildJob = { version, lots, cancelling: olds.map((o) => o.order_id), stage: 'cancel', since: Date.now() }
      l.runtime.rebuilding = [...(l.runtime.rebuilding ?? []), job].slice(-10)
      for (const o of olds.filter((r) => !r.cancel_requested)) await this.cancelRow(l, o, `${why}: ${replaceAll ? 'the plan is replaced' : `lot ${o.lot} is rebuilt`}`)
    }
    // 4. Market data, indicators and a 'when' start follow the new plan.
    if (l.rec.status === 'waiting') {
      l.armed = false
      l.runtime.armedAt = Date.now()
    } else this.watch(l)
    await this.persist(l)
    const lines = rev.summary.revision?.lines ?? []
    await this.event(l, 'revision', `Change v${version} approved: ${lines.join(' ')}`, { version, ops } satisfies RevisionEventData)
    await db.updateWorkerRow(rev.id, { status: 'applied', approved_at: Date.now(), ended_at: Date.now() })
    await this.event(rev.id, 'applied', `Applied to “${l.rec.name}” as v${version}`)
    this.emit('change', l.id)
    await this.step(l)
  }

  /** A change rebuilding brackets: once IBKR confirms the old entries are gone (and nothing filled), place the new ones. */
  private async driveRebuild(l: Live): Promise<void> {
    for (const j of (l.runtime.rebuilding ?? []).filter((x) => x.stage === 'cancel')) {
      const olds = j.cancelling.map((id) => l.orders.find((o) => o.order_id === id)).filter((o): o is OrderRow => !!o)
      if (olds.some((o) => !isFinal(o.status))) {
        if (Date.now() - j.since > REDUCE_CANCEL_MS) {
          j.stage = 'failed'
          l.runtime.attention = `Change v${j.version}: IBKR did not confirm the old entries were cancelled — check IBKR, then resume.`
          await this.event(l, 'revision-failed', l.runtime.attention)
        }
        continue
      }
      const bought = olds.filter((o) => o.filled > 0)
      if (bought.length) {
        j.stage = 'failed'
        l.runtime.attention = `Change v${j.version}: ${bought.map((o) => o.plan_key).join(', ')} filled while the change was being applied — the new brackets were NOT placed. Check the position at IBKR, then resume or stop the worker.`
        await this.event(l, 'revision-failed', l.runtime.attention)
        continue
      }
      await this.placeLots(l, j.lots, `.v${j.version}`)
      j.stage = 'done'
      this.recompute(l) // the new entries are working: the lots are not "done" (settle would end the worker)
    }
  }

  /**
   * Place the brackets of some plan lots (a change rebuilding them, or a buy zone), keys suffixed so
   * they stay unique. A buy zone sets the entry's limit at placement.
   */
  private async placeLots(l: Live, lots: number[], suffix: string, opts: { entryLimit?: number; quiet?: boolean } = {}): Promise<void> {
    const spec = l.rec.spec
    const resolved = new Map<string, ResolvedContract>()
    for (const inst of referencedInstruments(spec)) {
      const c = this.knownContract(inst, this.bkName(l)) ?? (await this.bk(l).resolveContract(inst))
      resolved.set(instKey(inst), c)
      this.rememberContract(inst, c, l.userId)
    }
    l.contract ??= await this.bk(l).resolveContract({ symbol: spec.symbol, secType: 'STK' })
    const orders = l.rec.plan.orders
      .filter((p) => lots.includes(p.lot))
      .map((p) => ({
        ...p,
        key: `${p.key}${suffix}`,
        parentKey: p.parentKey ? `${p.parentKey}${suffix}` : null,
        ...(p.role === 'entry' && opts.entryLimit != null ? { limitPrice: opts.entryLimit } : {}),
      }))
    if (!orders.length) return
    const base = await this.bk(l).allocateOrderIds(orders.length)
    const ids = new Map(orders.map((p, i) => [p.key, base + i]))
    const lastOfLot = new Map<number, string>()
    for (const p of orders) lastOfLot.set(p.lot, p.key)
    const conditionsOf = (p: PlanOrder): Order['conditions'] => {
      if (p.role !== 'entry' || !p.conditions?.length) return undefined
      return this.bk(l).buildConditions(p.conditions, p.conditionsLogic ?? spec.entry.conditionsLogic, resolved)
    }
    for (const p of orders)
      await this.addRow(l, {
        plan_key: p.key,
        role: p.role,
        lot: p.lot,
        tier: p.tier,
        order_id: ids.get(p.key)!,
        parent_order_id: p.parentKey ? (ids.get(p.parentKey) ?? null) : null,
        action: p.action,
        order_type: p.orderType,
        quantity: p.qty,
        limit_price: p.limitPrice,
        stop_price: p.stopPrice,
      })
    const c = contractFor(l.contract)
    for (const p of orders) this.bk(l).submit(ids.get(p.key)!, c, this.toIbOrder(l, p, ids, lastOfLot.get(p.lot) === p.key, conditionsOf(p)))
    if (!opts.quiet) await this.event(l, 'rebuilt', `Placed the new bracket${lots.length === 1 ? '' : 's'} for lot${lots.length === 1 ? '' : 's'} ${lots.join(', ')} (${orders.length} orders)`)
  }

  /** A draft edited from its card is replaced by the new draft (the old card shows it). */
  async supersede(userId: string, oldId: string, newId: string): Promise<void> {
    const row = await db.getWorkerRow(oldId)
    if (!row || row.user_id !== userId || row.status !== 'draft') return
    await db.updateWorkerRow(oldId, { status: 'rejected', ended_at: Date.now(), error: `Replaced by the edited draft ${newId}` })
    await this.event(oldId, 'status', `Replaced by the edited draft ${newId}`)
  }

  async reject(userId: string, id: string, opts: { viaGroup?: boolean; why?: string } = {}): Promise<boolean> {
    const row = await db.getWorkerRow(id)
    if (!row || row.user_id !== userId || row.status !== 'draft' || (row.group_id && !opts.viaGroup)) return false
    if (opts.why) {
      await db.updateWorkerRow(id, { status: 'rejected', ended_at: Date.now(), error: opts.why })
      await this.event(id, 'status', opts.why)
      return true
    }
    await db.updateWorkerRow(id, { status: 'rejected', ended_at: Date.now() })
    await this.event(id, 'status', 'Rejected by the user')
    return true
  }

  /** Stop a worker: cancel everything it has at IBKR and flatten its position at market. */
  async close(userId: string, id: string, reason = 'stopped by the user'): Promise<{ ok: boolean; error?: string }> {
    const l = this.live.get(id)
    if (!l || l.userId !== userId) return { ok: false, error: 'Worker is not running' }
    await this.enqueue(id, async () => {
      if (l.rec.status === 'waiting') {
        await this.setStatus(l, 'cancelled', { ended_at: Date.now() })
        await this.lifecycle(l, 'closed', 'Cancelled before starting')
        this.retire(l)
        return
      }
      await this.beginClose(l, reason)
      await this.step(l)
    })
    return { ok: true }
  }

  /**
   * Cancel the entries that have not filled (a group's one-cancels-others). A waiting worker is
   * cancelled outright; shares already bought keep their exits at IBKR.
   */
  async cancelEntries(userId: string, id: string, reason: string): Promise<boolean> {
    const l = this.live.get(id)
    if (!l || l.userId !== userId) return false
    await this.enqueue(id, async () => {
      if (!this.live.has(id)) return
      if (l.rec.status === 'waiting') {
        await this.setStatus(l, 'cancelled', { ended_at: Date.now() })
        await this.event(l, 'status', `Cancelled before starting — ${reason}`)
        await this.lifecycle(l, 'closed', 'Cancelled before starting')
        this.retire(l)
        return
      }
      if (l.rec.plan.band && l.runtime.band && !l.runtime.band.ended) await this.endBand(l, 'stopped', reason, { quiet: true })
      for (const o of l.orders.filter((x) => x.role === 'entry' && isActive(x) && !x.cancel_requested)) await this.cancelRow(l, o, reason)
      await this.step(l)
    })
    return true
  }

  /** Realized P&L + the open shares valued at `price`; null once the worker has ended. */
  pnlOf(id: string, price: number): number | null {
    const l = this.live.get(id)
    if (!l) return null
    const dir = l.rec.side === 'long' ? 1 : -1
    return l.runtime.realized + l.runtime.lots.reduce((a, x) => a + x.open * dir * (price - this.lotEntry(l, x.lot)), 0)
  }

  /** The IBKR contract and open share count of a running worker (groups value it at the live price). */
  liveState(id: string): { contract: ResolvedContract | null; open: number; status: WorkerStatus; realized: number } | null {
    const l = this.live.get(id)
    return l ? { contract: l.contract, open: this.openQty(l), status: l.rec.status, realized: l.runtime.realized } : null
  }

  /** Kill switch: stop every running worker of this user. */
  async killAll(userId: string): Promise<number> {
    const mine = [...this.live.values()].filter((l) => l.userId === userId)
    for (const l of mine) await this.close(userId, l.id, 'kill switch')
    return mine.length
  }

  /**
   * The user was deleted by whoever runs the server: their workers stop here WITHOUT trading. Nothing is
   * cancelled and nothing is sold — what rests at the broker (stops, targets) stays there, in their own account,
   * for them to manage in the broker's own app. Returns how many were let go.
   */
  async detachUser(userId: string, reason: string): Promise<number> {
    const mine = [...this.live.values()].filter((l) => l.userId === userId)
    for (const l of mine)
      await this.enqueue(l.id, async () => {
        if (!this.live.has(l.id)) return
        await this.setStatus(l, 'cancelled', { ended_at: Date.now(), error: reason })
        await this.event(l, 'status', reason)
        this.retire(l)
      })
    return mine.length
  }

  /** Clear the attention flag after the user checked IBKR. */
  async resume(userId: string, id: string): Promise<{ ok: boolean; error?: string }> {
    const l = this.live.get(id)
    if (!l || l.userId !== userId) return { ok: false, error: 'Worker is not running' }
    await this.enqueue(id, async () => {
      l.runtime.attention = null
      if (l.runtime.band) l.runtime.band.ack = l.runtime.band.placed // a refused placement may be tried again
      if (l.rec.status === 'error') {
        const s = l.rec.spec.start
        if (!l.orders.length && (s.kind === 'onApproval' || (s.kind === 'afterWorker' && this.emittedOf(s.workerId).includes(s.event)))) {
          await this.activate(l)
        } else await this.setStatus(l, this.anyEntryFill(l) ? 'open' : l.orders.length ? 'working' : 'waiting', { error: null })
      }
      await this.event(l, 'resume', 'Resumed by the user')
      await this.step(l)
    })
    return { ok: true }
  }

  async list(userId: string): Promise<WorkerRecord[]> {
    return (await db.listWorkerRows(userId)).map((r) => {
      const rec = toRecord(r)
      const l = this.live.get(r.id)
      return l ? { ...rec, status: l.rec.status, runtime: l.runtime } : rec
    })
  }

  async detail(userId: string, id: string): Promise<WorkerDetail | null> {
    const row = await db.getWorkerRow(id)
    if (!row || row.user_id !== userId) return null
    const rec = toRecord(row)
    const l = this.live.get(id)
    const orders = l?.orders ?? (await db.listWorkerOrderRows(id))
    const fills = l?.fills ?? (await db.listWorkerFillRows(id))
    return {
      ...rec,
      status: l?.rec.status ?? rec.status,
      runtime: l?.runtime ?? rec.runtime,
      orders: orders.map((o) => ({
        id: o.id,
        workerId: o.worker_id,
        planKey: o.plan_key,
        role: o.role as 'entry' | 'tp' | 'sl' | 'close',
        lot: o.lot,
        tier: o.tier,
        orderId: o.order_id,
        permId: o.perm_id,
        parentOrderId: o.parent_order_id,
        action: o.action as 'BUY' | 'SELL',
        orderType: o.order_type,
        quantity: o.quantity,
        limitPrice: o.limit_price,
        stopPrice: o.stop_price,
        status: o.status,
        filled: o.filled,
        avgFillPrice: o.avg_fill_price,
        cancelRequested: !!o.cancel_requested,
        lastError: o.last_error,
        createdAt: o.created_at,
        updatedAt: o.updated_at,
      })),
      fills: fills.map((f) => ({
        execId: f.exec_id,
        workerId: f.worker_id,
        orderId: f.order_id,
        role: f.role as 'entry' | 'tp' | 'sl' | 'close',
        lot: f.lot,
        side: f.side,
        shares: f.shares,
        price: f.price,
        time: f.time,
        at: f.at,
      })),
      events: (await db.listWorkerEventRows(id)).map((e) => ({ id: e.id, workerId: e.worker_id, at: e.at, kind: e.kind, message: e.message, data: parse(e.data, null) })),
      ...(l ? { marketNow: this.marketNow(l) } : {}),
    }
  }

  /** Live indicator values of a running worker for its card (unfired rules + a waiting 'when' start). */
  private marketNow(l: Live): { id: string; text: string }[] | undefined {
    const out: { id: string; text: string }[] = []
    for (const r of l.rec.spec.rules) {
      if (l.runtime.firedRules.includes(r.id)) continue
      const t = this.nowText(l, r)
      if (t) out.push({ id: r.id, text: t.replace(/^ · now: /, '') })
    }
    if (l.rec.status === 'waiting' && l.rec.spec.start.kind === 'when') {
      const t = this.nowText(l, null)
      if (t) out.push({ id: 'start', text: t.replace(/^ · now: /, '') })
    }
    return out.length ? out : undefined
  }

  /** Which worker (if any) placed this IBKR order — for tagging positions/orders in the UI. */
  workerForOrder(orderId: number): string | null {
    return this.byOrder.get(orderId) ?? null
  }

  activeWorkers(): { id: string; userId: string; name: string; symbol: string; side: 'long' | 'short'; status: WorkerStatus; open: number; conId: number | null; broker: BrokerName }[] {
    return [...this.live.values()].map((l) => ({
      id: l.id,
      userId: l.userId,
      name: l.rec.name,
      symbol: l.rec.symbol,
      side: l.rec.side,
      status: l.rec.status,
      open: this.openQty(l),
      conId: l.contract?.conId ?? null,
      broker: this.bkName(l),
    }))
  }
}

export const workers = new WorkerEngine()
workers.setMaxListeners(100)
