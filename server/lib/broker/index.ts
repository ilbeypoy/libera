/**
 * The brokers a worker, an order or the AI can trade through. IBKR (TWS API through the gateway)
 * and Robinhood (its Trading MCP, with a synthetic order book — server/lib/robinhood/broker.ts)
 * expose the same surface, so the worker engine and the order desk run on either; both can be
 * connected at once and every worker / order names its own.
 *
 * Every user has their own brokers. Robinhood: one book per user, on that user's own link. IBKR:
 * one gateway session, the admin's alone — for anyone else it is simply absent. Nothing here ever
 * hands a user another user's broker: lookups take the user, and an order id resolves to the book
 * of the user it was allocated to.
 *
 * A broker that is not connected is invisible: `connectedBrokers(userId)` is what the AI, the cards
 * and the pages are shown.
 */
import { EventEmitter } from 'node:events'
import type { Bar as IbBar, Contract, Order, OrderCondition, OrderState } from '@stoqey/ib'
import { ibkr, type LiveOrder, type Quote, type ResolvedContract } from '../ibkr/client'
import { RH_CONID_FLOOR, RH_ORDER_ID_FLOOR, robinhoodHub, robinhoodOf, robinhoodOfOrder, robinhoodOwnerOfOrder, robinhoodUsers } from '../robinhood/broker'
import { getActiveBrokerCredential, listUsers } from '../../db'
import type { ApiConnection, BrokerExecution, BrokerOrder, BrokerPosition, BrokerSummary, PlaceOrderRequest } from '../../../shared/broker'
import type { BrokerPreview, Instrument, NativeCondition } from '../../../shared/worker'
import { BROKER_LABEL, type BrokerName } from '../../../shared/brokers'

export { BROKER_LABEL, type BrokerName }

export interface BrokerClient extends EventEmitter {
  connection: ApiConnection
  accounts: string[]
  lastError: string | null
  summary: BrokerSummary
  pnl: { daily: number | null; unrealized: number | null; realized: number | null }
  positions: BrokerPosition[]
  executions: BrokerExecution[]
  updatedAt: number
  readonly isPaper: boolean
  readonly primaryAccount: string | null
  readonly tradingBlockedReason: string | null
  readonly orders: BrokerOrder[]
  liveOrder(orderId: number): LiveOrder | null
  allocateOrderIds(n: number): Promise<number>
  submit(orderId: number, contract: Contract, order: Order): void
  modify(orderId: number, patch: Partial<Order>, opts?: { dropParent?: boolean }): void
  cancel(orderId: number): void
  cancelOrder(orderId: number): void
  placeOrder(req: PlaceOrderRequest): Promise<number>
  fetchCompletedOrders(): Promise<{ contract: Contract; order: Order; orderState: OrderState }[]>
  replayExecutions(): Promise<number>
  preview(contract: Contract, order: Order): Promise<BrokerPreview>
  resolveContract(inst: Instrument): Promise<ResolvedContract>
  historicalBars(c: ResolvedContract, size: '5m' | '15m' | '1h' | '1d', duration: string): Promise<IbBar[]>
  liquidHours(c: ResolvedContract): string | null
  watchQuote(c: ResolvedContract, onQuote: (q: Quote) => void): () => void
  snapshotQuote(c: ResolvedContract, waitMs?: number): Promise<Quote>
  buildConditions(conds: NativeCondition[], logic: 'and' | 'or', resolved: Map<string, ResolvedContract>): OrderCondition[]
}

export const BROKER_NAMES: BrokerName[] = ['ibkr', 'robinhood']

/* ── who may use IBKR ──────────────────────────────────────────────────── */

// The gateway is one login: one person's. It belongs to the admin whose IBKR login it runs on — being an
// admin is not enough once a login is stored, so another admin can neither see that account nor send it
// an order. While no login is stored, any admin may set one up. Read at start, every minute and whenever
// users change; empty until first read, so the answer before that is "nobody" (fail closed).
let ibkrUsers = new Set<string>()
let refreshTimer: NodeJS.Timeout | null = null
let pinned = false
/** Who may use IBKR, given the admins and whose login the gateway runs on. */
export const ibkrAllowed = (admins: string[], owner: string | null): string[] => (owner ? admins.filter((id) => id === owner) : admins)
export async function refreshBrokerUsers(): Promise<void> {
  if (pinned) return
  const admins = (await listUsers()).filter((u) => u.role === 'admin').map((u) => u.id)
  ibkrUsers = new Set(ibkrAllowed(admins, (await getActiveBrokerCredential('ibkr'))?.user_id ?? null))
  if (!refreshTimer && !pinned) {
    refreshTimer = setInterval(() => void refreshBrokerUsers().catch(() => {}), 60_000)
    refreshTimer.unref?.()
  }
}
export const canUseIbkr = (userId: string | null | undefined): boolean => !!userId && ibkrUsers.has(userId)
/** Test hook: these users have IBKR (and the users table is not read again). */
export function __setIbkrUsers(ids: string[]): void {
  pinned = true
  if (refreshTimer) clearInterval(refreshTimer)
  refreshTimer = null
  ibkrUsers = new Set(ids)
}

/** A broker this user does not have: never connected, holds nothing, refuses everything. */
function absent(label: string): BrokerClient {
  const no = (): never => {
    throw new Error(`${label} is not available on this account`)
  }
  const fail = () => Promise.reject(new Error(`${label} is not available on this account`))
  return Object.assign(new EventEmitter(), {
    connection: 'disconnected' as ApiConnection,
    accounts: [],
    lastError: null,
    summary: { account: null, currency: null, netLiquidation: null, totalCash: null, buyingPower: null, availableFunds: null, grossPositionValue: null, excessLiquidity: null, maintMargin: null },
    pnl: { daily: null, unrealized: null, realized: null },
    positions: [],
    executions: [],
    updatedAt: 0,
    isPaper: false,
    primaryAccount: null,
    tradingBlockedReason: `${label} is not available on this account`,
    orders: [],
    liveOrder: () => null,
    allocateOrderIds: fail,
    submit: no,
    modify: no,
    cancel: no,
    cancelOrder: no,
    placeOrder: fail,
    fetchCompletedOrders: async () => [],
    replayExecutions: async () => 0,
    preview: fail,
    resolveContract: fail,
    historicalBars: fail,
    liquidHours: () => null,
    watchQuote: () => () => {},
    snapshotQuote: fail,
    buildConditions: no,
  }) as unknown as BrokerClient
}
const NO_IBKR = absent('IBKR')
const NO_ROBINHOOD = absent('Robinhood')

/* ── a user's brokers ──────────────────────────────────────────────────── */

/** The user's own broker of that name (absent = a stub that is never connected). */
export function brokerOf(userId: string | null | undefined, name: BrokerName | null | undefined): BrokerClient {
  if ((name ?? 'ibkr') === 'robinhood') return userId ? (robinhoodOf(userId) as unknown as BrokerClient) : NO_ROBINHOOD
  return canUseIbkr(userId) ? (ibkr as unknown as BrokerClient) : NO_IBKR
}
/** An order id tells its broker (Robinhood's synthetic ids start far above IBKR's). */
export const brokerNameOfOrder = (orderId: number): BrokerName => (orderId >= RH_ORDER_ID_FLOOR ? 'robinhood' : 'ibkr')
/** The user an order belongs to, when the id alone tells (Robinhood's do; IBKR's are the admin's session). */
export const ownerOfOrder = (orderId: number): string | null => (orderId >= RH_ORDER_ID_FLOOR ? robinhoodOwnerOfOrder(orderId) : null)
/** The broker holding an order — the book of the user it was allocated to. */
export function brokerOfOrder(orderId: number): BrokerClient {
  if (orderId >= RH_ORDER_ID_FLOOR) return (robinhoodOfOrder(orderId) as unknown as BrokerClient | null) ?? NO_ROBINHOOD
  return ibkr as unknown as BrokerClient
}
/** May this user touch that order? Robinhood: only its owner. IBKR: only someone who has IBKR. */
export const ownsOrder = (userId: string, orderId: number): boolean => (orderId >= RH_ORDER_ID_FLOOR ? robinhoodOwnerOfOrder(orderId) === userId : canUseIbkr(userId))
export const brokerNameOfConId = (conId: number): BrokerName => (conId >= RH_CONID_FLOOR ? 'robinhood' : 'ibkr')
/** A contract id tells its broker too (Robinhood's are synthetic, above every IBKR conId) — the user's own. */
export const brokerOfConId = (userId: string | null | undefined, conId: number): BrokerClient => brokerOf(userId, brokerNameOfConId(conId))

export const isConnected = (userId: string | null | undefined, name: BrokerName): boolean => brokerOf(userId, name).connection === 'connected'
/** The user's brokers with a live session, IBKR first. */
export const connectedBrokers = (userId: string | null | undefined): BrokerName[] => BROKER_NAMES.filter((n) => isConnected(userId, n))

/**
 * Which broker a new worker / order of this user runs on: the one asked for (it must be connected),
 * else the only connected one. With both connected and none named, the caller has to ask.
 */
export function pickBroker(userId: string, asked?: BrokerName | null): { ok: true; broker: BrokerName } | { ok: false; error: string } {
  const up = connectedBrokers(userId)
  const mine = canUseIbkr(userId) ? 'IBKR or Robinhood' : 'Robinhood'
  if (asked) {
    if (!BROKER_NAMES.includes(asked)) return { ok: false, error: `Unknown broker "${asked}"` }
    if (asked === 'ibkr' && !canUseIbkr(userId)) return { ok: false, error: 'IBKR is not available on this account — connect Robinhood in Settings' }
    return up.includes(asked) ? { ok: true, broker: asked } : { ok: false, error: `${BROKER_LABEL[asked]} is not connected — connect it in Settings first` }
  }
  if (up.length === 1) return { ok: true, broker: up[0] }
  if (!up.length) return { ok: false, error: `No broker is connected — connect ${mine} in Settings first` }
  return { ok: false, error: `Both ${up.map((b) => BROKER_LABEL[b]).join(' and ')} are connected — say which one this is for (broker: "${up.join('" or "')}")` }
}

/* ── events ────────────────────────────────────────────────────────────── */

/**
 * Order events of every session, for the engine and the desk: `on(name, event, fn)`. The handler's
 * last argument is the user the event belongs to — null for IBKR (one session, the admin's).
 */
export function onBroker(name: BrokerName, event: string, fn: (...args: any[]) => void): void {
  if (name === 'ibkr') (ibkr as unknown as EventEmitter).on(event, (...a: unknown[]) => fn(...a, null))
  else robinhoodHub.on(event, fn)
}
/** Every (broker, user) session that is connected now — `user` null = IBKR. */
export const liveSessions = (): { broker: BrokerName; user: string | null }[] => [
  ...(ibkr.connection === 'connected' ? [{ broker: 'ibkr' as const, user: null }] : []),
  ...robinhoodUsers().map((user) => ({ broker: 'robinhood' as const, user })),
]
