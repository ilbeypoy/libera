/**
 * Order desk — chat orders ("tickets") at IBKR: a draft with a system-computed card, a two-step
 * approval bound to the exact plan, submission, live status and fills from IBKR's own events,
 * cancel, and reconciliation after a restart or reconnect. A ticket never sells shares a worker
 * holds, and it is refused if the position changed after the card was drawn.
 */
import { EventEmitter } from 'node:events'
import { nanoid } from 'nanoid'
import { OrderAction, type Order, type OrderType, type TimeInForce } from '@stoqey/ib'
import * as db from '../../db'
import { BROKER_LABEL, BROKER_NAMES, brokerOf, liveSessions, onBroker, pickBroker, refreshBrokerUsers, type BrokerClient, type BrokerName } from '../broker'
import { CLIENT_ID, FINAL_STATUSES, contractFor, type ExecEvent, type LiveOrder, type OrderErrorEvent, type ResolvedContract } from '../ibkr/client'
import { relabelBroker, workers } from '../workers/engine'
import { copy } from '../copy/engine'
import { fmtUsd } from '../workers/compile'
import { compileTicket, ticketHash } from './compile'
import {
  TicketSpecSchema,
  type TicketFill,
  type TicketOrder,
  type TicketOrderState,
  type TicketPlan,
  type TicketRecord,
  type TicketSpec,
  type TicketStatus,
  type TicketSummary,
} from '../../../shared/orders'

const DRAFT_TTL_MS = 30 * 60_000 // prices and positions move: an old card is not approvable
const MKT_DRAFT_TTL_MS = 10 * 60_000
const INFO_CODES = new Set([202, 399, 2109, 10349, 161, 10147, 10148, 10167, 10168])

type Check = TicketRecord['checks'][number]

const parse = <T,>(s: string | null | undefined, fb: T): T => {
  if (!s) return fb
  try {
    return JSON.parse(s) as T
  } catch {
    return fb
  }
}
const msg = (e: unknown) => (e instanceof Error ? e.message : String(e))
const execBase = (id: string) => id.replace(/\.\d+$/, '')
const ibDate = (et: string) => `${et.slice(0, 4)}${et.slice(5, 7)}${et.slice(8, 10)} ${et.slice(11)}:00 US/Eastern`

function toRecord(r: db.TicketRow): TicketRecord {
  return {
    id: r.id,
    symbol: r.symbol,
    status: r.status as TicketStatus,
    spec: parse(r.spec, {} as TicketSpec),
    plan: parse(r.plan, {} as TicketPlan),
    summary: parse(r.summary, {} as TicketSummary),
    planHash: r.plan_hash,
    checks: parse<Check[]>(r.checks, []),
    preview: parse(r.preview, null),
    orders: parse<TicketOrderState[]>(r.orders, []),
    fills: parse<TicketFill[]>(r.fills, []),
    chatId: r.chat_id,
    account: r.account,
    error: r.error,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    approvedAt: r.approved_at,
    endedAt: r.ended_at,
  }
}

/** The IBKR order for one planned ticket order. */
export function toIbOrder(p: TicketOrder, ticketId: string, parentId: number | null, transmit: boolean, account: string | null = null): Order {
  const o: Order = {
    action: p.action === 'BUY' ? OrderAction.BUY : OrderAction.SELL,
    orderType: p.orderType as OrderType,
    totalQuantity: p.qty,
    tif: p.tif as TimeInForce,
    outsideRth: p.outsideRth,
    transmit,
    account: account ?? undefined,
    orderRef: `lbo:${ticketId}:${p.key}`,
  }
  if (parentId != null) o.parentId = parentId
  if (p.limitPrice != null) o.lmtPrice = p.limitPrice
  switch (p.orderType) {
    case 'STP':
    case 'STP LMT':
      o.auxPrice = p.stopPrice!
      break
    case 'MIT':
    case 'LIT':
      o.auxPrice = p.triggerPrice!
      break
    case 'TRAIL':
    case 'TRAIL LIMIT':
      if (p.stopPrice != null) o.trailStopPrice = p.stopPrice
      if (p.trailAmount != null) o.auxPrice = p.trailAmount
      else o.trailingPercent = p.trailPercent!
      if (p.orderType === 'TRAIL LIMIT') o.lmtPriceOffset = p.limitOffset!
      break
  }
  if (p.tif === 'GTD' && p.goodTill) o.goodTillDate = ibDate(p.goodTill)
  if (p.adaptive) {
    o.algoStrategy = 'Adaptive'
    o.algoParams = [{ tag: 'adaptivePriority', value: p.adaptive }]
  }
  return o
}

interface Live {
  id: string
  userId: string
  rec: TicketRecord
}

/** What working tickets report to listeners ('event'), e.g. Telegram trade notifications. */
export interface TicketDeskEvent {
  userId: string
  ticketId: string
  kind: 'fill' | 'status'
  data:
    | { key: string; side: string; shares: number; price: number }
    | { status: TicketStatus; byUser: boolean; error: string | null }
}

class OrderDesk extends EventEmitter {
  private live = new Map<string, Live>()
  private byOrder = new Map<number, string>()
  private queues = new Map<string, Promise<void>>()
  private started = false

  async start(): Promise<void> {
    if (this.started) return
    this.started = true
    await refreshBrokerUsers()
    // Robinhood's hub carries every user's book, IBKR is one session; an order id finds its ticket.
    for (const name of BROKER_NAMES) {
      onBroker(name, 'order', (lo: LiveOrder) => this.onLiveOrder(lo))
      onBroker(name, 'execution', (e: ExecEvent) => this.onExecution(e))
      onBroker(name, 'commission', (c: { execId: string; commission: number | null }) => this.onCommission(c))
      onBroker(name, 'orderError', (e: OrderErrorEvent) => this.onOrderError(e))
      onBroker(name, 'connected', (user: string | null) => void this.reconcileAll(name, user))
    }
    for (const r of await db.listTicketRowsByStatus(['working', 'filled', 'partial'])) {
      const rec = toRecord(r)
      // Another app instance (a smoke boot on its own client id) never touches this client's tickets.
      if (rec.endedAt == null && rec.orders.every((o) => (o.clientId ?? 0) === CLIENT_ID)) this.track(r.user_id, rec)
    }
    setInterval(() => void this.expireDrafts(), 60_000).unref?.()
    for (const x of liveSessions()) void this.reconcileAll(x.broker, x.user)
  }

  private track(userId: string, rec: TicketRecord): void {
    this.live.set(rec.id, { id: rec.id, userId, rec })
    for (const o of rec.orders) this.byOrder.set(o.orderId, rec.id)
  }

  private enqueue(id: string, fn: () => Promise<void> | void): Promise<void> {
    const next = (this.queues.get(id) ?? Promise.resolve()).then(fn).catch((e) => console.error(`[orders] ${id}:`, e))
    this.queues.set(id, next)
    return next
  }

  private async save(l: Live, patch: Partial<db.TicketRow> = {}): Promise<void> {
    await db.updateTicketRow(l.id, { orders: JSON.stringify(l.rec.orders), fills: JSON.stringify(l.rec.fills), ...patch })
    this.emit('change', l.id)
  }

  /* ── drafting ──────────────────────────────────────────────────────── */

  /** The live picture a ticket is computed against: quote, IBKR position, worker-held shares. */
  private async market(userId: string, symbol: string, broker: BrokerName): Promise<{ contract: ResolvedContract; quote: number | null; quoteMode: string; position: number; workerShares: number; workersOnSymbol: number; copyShares: number }> {
    const bk = brokerOf(userId, broker)
    const contract = await bk.resolveContract({ symbol, secType: 'STK' })
    const q = await bk.snapshotQuote(contract)
    const quote = q.last ?? (q.bid != null && q.ask != null ? (q.bid + q.ask) / 2 : q.close)
    const position = bk.positions.filter((p) => p.conId === contract.conId).reduce((a, p) => a + p.quantity, 0)
    // This user's workers on the same broker only: the other broker's shares are another account's.
    const running = workers.activeWorkers().filter((w) => w.userId === userId && w.broker === broker && (w.conId === contract.conId || w.symbol === symbol))
    const workerShares = running.reduce((a, w) => a + (w.side === 'long' ? w.open : -w.open), 0)
    // Shares that belong to this user's copies at this broker: a ticket never sells them.
    const copyShares = (await copy.sharesOf(userId, broker)).get(contract.symbol) ?? 0
    return { contract, quote, quoteMode: q.mode, position, workerShares, workersOnSymbol: running.length, copyShares }
  }

  async draft(
    userId: string,
    input: unknown,
    opts: { chatId?: string | null; shortAllowed?: boolean } = {},
  ): Promise<{ ok: true; ticket: TicketRecord } | { ok: false; errors: string[] }> {
    const asked = (input as { broker?: unknown } | null)?.broker
    const picked = pickBroker(userId, asked === 'ibkr' || asked === 'robinhood' ? asked : asked == null ? null : (String(asked) as BrokerName))
    if (!picked.ok) return { ok: false, errors: [picked.error] }
    const broker = picked.broker
    const bk = brokerOf(userId, broker)
    if (input && typeof input === 'object') input = { ...(input as Record<string, unknown>), broker }
    const pre = TicketSpecSchema.safeParse(input)
    if (!pre.success) return compileTicket(input, { quote: null, position: 0, workerShares: 0, workersOnSymbol: 0, shortAllowed: false }) as { ok: false; errors: string[] }
    let m: Awaited<ReturnType<OrderDesk['market']>>
    try {
      m = await this.market(userId, pre.data.symbol, broker)
    } catch (e) {
      return { ok: false, errors: [msg(e)] }
    }
    if (broker === 'robinhood') {
      // What Robinhood (and the layer that works orders onto it) cannot do — said before a card is drawn.
      const no: string[] = []
      if (pre.data.orderType === 'LOC') no.push('a limit-on-close order')
      if (pre.data.tif === 'IOC' || pre.data.tif === 'OPG') no.push(`the ${pre.data.tif} time-in-force`)
      if (pre.data.adaptive) no.push('IBKR’s Adaptive algo')
      if (pre.data.short || opts.shortAllowed) no.push('a short sale')
      if (pre.data.outsideRth && !['LMT', 'LIT'].includes(pre.data.orderType)) no.push('anything but a limit order outside regular hours')
      if (no.length) return { ok: false, errors: [`Robinhood cannot run ${no.join(', ')} — change the order or use IBKR.`] }
    }
    const { commissionPlan } = await db.getSettings(userId)
    const c = compileTicket(input, { ...m, shortAllowed: broker === 'robinhood' ? false : !!opts.shortAllowed, commissionPlan: broker === 'robinhood' ? 'robinhood' : commissionPlan, fractional: broker === 'robinhood' })
    if (!c.ok) return c
    if (broker !== 'ibkr') relabelBroker(c.summary, BROKER_LABEL[broker])
    const checks: Check[] = []
    const blocked = bk.tradingBlockedReason
    checks.push({
      id: 'session',
      label: broker === 'ibkr' ? 'IBKR session & paper interlock' : `${BROKER_LABEL[broker]} session`,
      ok: !blocked,
      detail:
        blocked ??
        (broker === 'ibkr'
          ? `Connected · ${bk.primaryAccount ?? '—'}${bk.accounts.every((a) => a.startsWith('DU')) ? ' (paper)' : ''}`
          : `Connected · ••••${(bk.primaryAccount ?? '').slice(-4)} (real money)`),
    })
    checks.push({ id: 'contract', label: 'Instrument', ok: true, detail: `${m.contract.symbol} · ${m.contract.longName ?? ''} · ${m.contract.primaryExchange ?? ''} (conId ${m.contract.conId})` })
    checks.push({ id: 'marketData', label: 'Price used', ok: m.quote != null || c.plan.refSource === 'order', detail: `${m.contract.symbol} ${m.quoteMode} data`, level: 'info' })
    if (c.spec.action === 'BUY' && c.plan.positionAfter > 0) {
      const funds = bk.summary.availableFunds
      checks.push({
        id: 'funds',
        label: 'Available funds',
        ok: funds == null || funds >= c.summary.notional,
        detail: `${fmtUsd(c.summary.notional)} order · ${funds != null ? fmtUsd(funds) : 'unknown'} available`,
        level: 'info',
      })
    }
    // Other open orders on this stock (manual, other tickets) could fill on top of this one.
    const others = bk.orders.filter((o) => o.symbol === m.contract.symbol && !['Filled', 'Cancelled', 'ApiCancelled', 'Inactive'].includes(o.status))
    if (others.length)
      checks.push({
        id: 'openOrders',
        label: 'Other open orders on this stock',
        ok: true,
        detail: others
          .map((o) => `${o.action} ${o.quantity} ${o.orderType}${o.clientId === CLIENT_ID && workers.workerForOrder(o.orderId) ? ' (worker)' : ''}`)
          .join(' · ')
          .slice(0, 300),
        level: 'info',
      })
    let preview: TicketRecord['preview'] = null
    if (!blocked) {
      try {
        const p = await bk.preview(contractFor(m.contract), { ...toIbOrder(c.plan.orders[0], 'preview', null, true, bk.primaryAccount), orderRef: undefined })
        preview = { commission: p.commission, initMarginChange: p.initMarginChange, warning: p.warning }
        checks.push({
          id: 'brokerPreview',
          label: `${BROKER_LABEL[broker]} order preview`,
          ok: true,
          // No commission: IBKR previews a resting limit at $0 — the card's fee estimate covers it.
          detail:
            [p.initMarginChange != null ? `initial margin ${fmtUsd(p.initMarginChange)}` : null, p.warning]
              .filter(Boolean)
              .join(' · ') || 'accepted',
        })
      } catch (e) {
        const text = msg(e)
        checks.push({ id: 'brokerPreview', label: `${BROKER_LABEL[broker]} order preview`, ok: /timed out|did not answer/i.test(text), detail: `${BROKER_LABEL[broker]}: ${text}` })
      }
    }
    const id = `o_${nanoid(10)}`
    const now = Date.now()
    await db.insertTicket({
      id,
      user_id: userId,
      chat_id: opts.chatId ?? null,
      symbol: c.spec.symbol,
      status: 'draft',
      spec: JSON.stringify(c.spec),
      plan: JSON.stringify(c.plan),
      summary: JSON.stringify(c.summary),
      plan_hash: ticketHash(c.spec, c.plan),
      checks: JSON.stringify(checks),
      preview: preview ? JSON.stringify(preview) : null,
      contract: JSON.stringify(m.contract),
      account: bk.primaryAccount,
      orders: '[]',
      fills: '[]',
      error: null,
      created_at: now,
      updated_at: now,
      approved_at: null,
      ended_at: null,
    })
    this.emit('change', id)
    return { ok: true, ticket: toRecord((await db.getTicketRow(id))!) }
  }

  /* ── approval + submission ─────────────────────────────────────────── */

  async approve(userId: string, id: string, hash: string): Promise<{ ok: true; ticket: TicketRecord } | { ok: false; error: string }> {
    let out: { ok: true; ticket: TicketRecord } | { ok: false; error: string } = { ok: false, error: 'not processed' }
    await this.enqueue(id, async () => {
      out = await this.approveInQueue(userId, id, hash)
    })
    return out
  }

  private async approveInQueue(userId: string, id: string, hash: string): Promise<{ ok: true; ticket: TicketRecord } | { ok: false; error: string }> {
    const row = await db.getTicketRow(id)
    if (!row || row.user_id !== userId) return { ok: false, error: 'Order not found' }
    if (row.status !== 'draft') return { ok: false, error: `This order is ${row.status}` }
    if (row.plan_hash !== hash) return { ok: false, error: 'The order changed since you reviewed it — review the new card.' }
    const rec = toRecord(row)
    const ttl = rec.spec.orderType === 'MKT' ? MKT_DRAFT_TTL_MS : DRAFT_TTL_MS
    if (Date.now() - row.created_at > ttl) {
      await db.updateTicketRow(id, { status: 'expired', ended_at: Date.now() })
      this.emit('change', id)
      return { ok: false, error: 'This card is too old to approve — prices and positions move. Ask for the order again.' }
    }
    const broker: BrokerName = rec.spec.broker ?? 'ibkr'
    const bk = brokerOf(userId, broker)
    const blocked = bk.tradingBlockedReason
    if (blocked) return { ok: false, error: blocked }
    // The position must still be what the card showed (a fill elsewhere changes what "sell all" means).
    let m: Awaited<ReturnType<OrderDesk['market']>>
    try {
      m = await this.market(userId, rec.symbol, broker)
    } catch (e) {
      return { ok: false, error: msg(e) }
    }
    const shortAllowed = rec.spec.short && rec.plan.positionAfter < 0 && rec.spec.action === 'SELL'
    const again = compileTicket(rec.spec, { ...m, quote: rec.plan.refSource === 'quote' ? rec.plan.refPrice : m.quote, shortAllowed, fractional: broker === 'robinhood' })
    if (!again.ok || again.plan.quantity !== rec.plan.quantity || again.plan.positionBefore !== rec.plan.positionBefore || again.plan.workerShares !== rec.plan.workerShares)
      return {
        ok: false,
        error: `Your ${rec.symbol} position changed since the card was drawn (${rec.plan.positionBefore} → now ${m.position}${m.workerShares ? `, ${m.workerShares} with workers` : ''}) — ask for the order again.`,
      }
    // Submit: ids first, rows recorded before transmission, children transmit last.
    const plan = rec.plan.orders
    const base = await bk.allocateOrderIds(plan.length)
    const ids = new Map(plan.map((p, i) => [p.key, base + i]))
    const l: Live = { id, userId, rec: { ...rec, status: 'working', approvedAt: Date.now() } }
    l.rec.orders = plan.map((p) => ({
      key: p.key,
      orderId: ids.get(p.key)!,
      clientId: CLIENT_ID,
      permId: null,
      status: 'ApiPending',
      filled: 0,
      avgFillPrice: null,
      lastError: null,
      cancelRequested: false,
    }))
    this.track(userId, l.rec)
    await this.save(l, { status: 'working', approved_at: l.rec.approvedAt })
    const contract = contractFor(m.contract)
    try {
      plan.forEach((p, i) => {
        const parent = p.parentKey ? ids.get(p.parentKey)! : null
        bk.submit(ids.get(p.key)!, contract, toIbOrder(p, id, parent, i === plan.length - 1, bk.primaryAccount))
      })
    } catch (e) {
      for (const o of l.rec.orders) {
        try {
          bk.cancel(o.orderId)
        } catch {
          /* best effort */
        }
      }
      l.rec.status = 'error'
      l.rec.error = `Submission failed: ${msg(e)}`
      await this.save(l, { status: 'error', error: l.rec.error, ended_at: Date.now() })
      this.untrack(l)
      return { ok: false, error: l.rec.error }
    }
    return { ok: true, ticket: l.rec }
  }

  async reject(userId: string, id: string): Promise<boolean> {
    const row = await db.getTicketRow(id)
    if (!row || row.user_id !== userId || row.status !== 'draft') return false
    await db.updateTicketRow(id, { status: 'rejected', ended_at: Date.now() })
    this.emit('change', id)
    return true
  }

  /** A draft edited from its card is replaced by the new draft. */
  async supersede(userId: string, oldId: string, newId: string): Promise<void> {
    const row = await db.getTicketRow(oldId)
    if (!row || row.user_id !== userId || row.status !== 'draft') return
    await db.updateTicketRow(oldId, { status: 'rejected', ended_at: Date.now(), error: `Replaced by the edited order ${newId}` })
    this.emit('change', oldId)
  }

  /** Cancel every working order of a ticket (a filled bracket's stop included — the card says so first). */
  async cancel(userId: string, id: string): Promise<{ ok: boolean; error?: string }> {
    const l = this.live.get(id)
    if (!l || l.userId !== userId) return { ok: false, error: 'This order is not working' }
    let out: { ok: boolean; error?: string } = { ok: true }
    await this.enqueue(id, async () => {
      const active = l.rec.orders.filter((o) => !FINAL_STATUSES.has(o.status) && !o.cancelRequested)
      if (!active.length) {
        out = { ok: false, error: 'Nothing left to cancel' }
        return
      }
      for (const o of active) {
        try {
          brokerOf(l.userId, l.rec.spec.broker).cancel(o.orderId)
          o.cancelRequested = true
        } catch (e) {
          out = { ok: false, error: msg(e) }
        }
      }
      await this.save(l)
    })
    return out
  }

  /* ── IBKR events ───────────────────────────────────────────────────── */

  private liveFor(orderId: number, clientId: number | null | undefined): Live | undefined {
    if (clientId != null && clientId !== CLIENT_ID) return undefined
    const id = this.byOrder.get(orderId)
    return id ? this.live.get(id) : undefined
  }

  private onLiveOrder(lo: LiveOrder): void {
    const l = this.liveFor(lo.orderId, lo.clientId)
    if (!l) return
    void this.enqueue(l.id, async () => {
      const o = l.rec.orders.find((x) => x.orderId === lo.orderId)
      if (!o) return
      let changed = false
      if (lo.status && lo.status !== o.status && !(o.status === 'Filled' && lo.status !== 'Filled')) {
        o.status = lo.status
        changed = true
      }
      if (lo.permId && lo.permId !== o.permId) {
        o.permId = lo.permId
        changed = true
      }
      if (lo.filled > o.filled) {
        o.filled = lo.filled
        changed = true
      }
      if (lo.avgFillPrice != null && lo.avgFillPrice > 0 && lo.avgFillPrice !== o.avgFillPrice) {
        o.avgFillPrice = lo.avgFillPrice
        changed = true
      }
      if (lo.lastError && !INFO_CODES.has(lo.lastError.code)) {
        const e = `${lo.lastError.code}: ${lo.lastError.message}`.slice(0, 300)
        if (e !== o.lastError) {
          o.lastError = e
          changed = true
        }
      }
      if (changed) await this.settle(l)
    })
  }

  private onExecution(e: ExecEvent): void {
    const l = this.liveFor(e.orderId, e.clientId)
    if (!l) return
    void this.enqueue(l.id, async () => {
      const o = l.rec.orders.find((x) => x.orderId === e.orderId)
      if (!o) return
      const base = execBase(e.execId)
      const i = l.rec.fills.findIndex((f) => execBase(f.execId) === base)
      const fill: TicketFill = { execId: e.execId, key: o.key, side: e.side, shares: e.shares, price: e.price, commission: i >= 0 ? l.rec.fills[i].commission : null, at: e.receivedAt }
      if (i >= 0) {
        if (l.rec.fills[i].execId >= e.execId) return // corrections only replace older reports
        l.rec.fills[i] = fill
      } else {
        l.rec.fills.push(fill)
        this.emit('event', { userId: l.userId, ticketId: l.id, kind: 'fill', data: { key: o.key, side: e.side, shares: e.shares, price: e.price } } satisfies TicketDeskEvent)
      }
      await this.settle(l)
    })
  }

  private onCommission(c: { execId: string; commission: number | null }): void {
    if (c.commission == null) return
    const base = execBase(c.execId)
    for (const l of this.live.values()) {
      const f = l.rec.fills.find((x) => execBase(x.execId) === base)
      if (!f) continue
      void this.enqueue(l.id, async () => {
        f.commission = c.commission
        await this.save(l)
      })
      return
    }
  }

  private onOrderError(e: OrderErrorEvent): void {
    const l = this.liveFor(e.orderId, null)
    if (!l || INFO_CODES.has(e.code) || (e.code >= 2100 && e.code < 2200)) return
    void this.enqueue(l.id, async () => {
      const o = l.rec.orders.find((x) => x.orderId === e.orderId)
      if (!o) return
      o.lastError = `${e.code}: ${e.message}`.slice(0, 300)
      await this.settle(l)
    })
  }

  /** Recompute the ticket's status from its orders; stop tracking once nothing is left at IBKR. */
  private async settle(l: Live): Promise<void> {
    const main = l.rec.orders.find((o) => o.key === 'O')!
    const mainFilled = Math.max(main.filled, l.rec.fills.filter((f) => f.key === 'O').reduce((a, f) => a + f.shares, 0))
    const qty = l.rec.plan.quantity
    const mainDone = FINAL_STATUSES.has(main.status) || mainFilled >= qty
    let status: TicketStatus = 'working'
    if (mainFilled >= qty) status = 'filled'
    else if (mainDone) status = mainFilled > 0 ? 'partial' : main.lastError && main.status === 'Inactive' ? 'error' : 'cancelled'
    const allDone = l.rec.orders.every((o) => FINAL_STATUSES.has(o.status) || (o.key === 'O' && mainFilled >= qty))
    const patch: Partial<db.TicketRow> = {}
    if (status !== l.rec.status) {
      l.rec.status = status
      patch.status = status
      if (status === 'error') l.rec.error = patch.error = main.lastError
      this.emit('event', {
        userId: l.userId,
        ticketId: l.id,
        kind: 'status',
        data: { status, byUser: l.rec.orders.some((o) => o.cancelRequested), error: l.rec.error },
      } satisfies TicketDeskEvent)
    }
    if (allDone && l.rec.endedAt == null) l.rec.endedAt = patch.ended_at = Date.now()
    await this.save(l, patch)
    if (allDone) this.untrack(l)
  }

  private untrack(l: Live): void {
    this.live.delete(l.id)
    for (const o of l.rec.orders) this.byOrder.delete(o.orderId)
  }

  /* ── reconciliation + housekeeping ─────────────────────────────────── */

  private async reconcileAll(name: BrokerName, user: string | null): Promise<void> {
    const mine = [...this.live.values()].filter((l) => (l.rec.spec.broker ?? 'ibkr') === name && (user == null || l.userId === user))
    const bk = user != null ? brokerOf(user, name) : mine[0] ? brokerOf(mine[0].userId, name) : null
    if (!bk || bk.connection !== 'connected') return
    let completed: Awaited<ReturnType<BrokerClient['fetchCompletedOrders']>> = []
    try {
      completed = await bk.fetchCompletedOrders()
    } catch {
      /* the next reconnect retries */
    }
    for (const l of mine) {
      await this.enqueue(l.id, async () => {
        for (const o of l.rec.orders) {
          if (FINAL_STATUSES.has(o.status)) continue
          const lo = bk.liveOrder(o.orderId)
          if (lo) {
            o.status = lo.status
            o.filled = Math.max(o.filled, lo.filled)
            if (lo.avgFillPrice) o.avgFillPrice = lo.avgFillPrice
            continue
          }
          const c = completed.find(
            (x) => (o.permId && x.order.permId === o.permId) || (x.order.orderId === o.orderId && (x.order.clientId ?? CLIENT_ID) === CLIENT_ID),
          )
          if (c) {
            const st = String(c.orderState.status ?? c.orderState.completedStatus ?? 'Cancelled')
            o.status = /fill/i.test(st) ? 'Filled' : /cancel/i.test(st) ? 'Cancelled' : st
            if (typeof c.order.filledQuantity === 'number') o.filled = Math.max(o.filled, c.order.filledQuantity)
          }
        }
        await this.settle(l)
      })
    }
  }

  private async expireDrafts(): Promise<void> {
    const now = Date.now()
    for (const r of await db.listTicketRowsByStatus(['draft'])) {
      const mkt = parse<TicketSpec | null>(r.spec, null)?.orderType === 'MKT'
      if (now - r.created_at > (mkt ? MKT_DRAFT_TTL_MS : DRAFT_TTL_MS)) {
        await db.updateTicketRow(r.id, { status: 'expired', ended_at: now })
        this.emit('change', r.id)
      }
    }
  }

  /* ── reads ─────────────────────────────────────────────────────────── */

  async list(userId: string): Promise<TicketRecord[]> {
    return (await db.listTicketRows(userId)).map((r) => this.live.get(r.id)?.rec ?? toRecord(r))
  }

  async detail(userId: string, id: string): Promise<TicketRecord | null> {
    const l = this.live.get(id)
    if (l) return l.userId === userId ? l.rec : null
    const row = await db.getTicketRow(id)
    return row && row.user_id === userId ? toRecord(row) : null
  }

  /** Which ticket (if any) placed this IBKR order — for tagging orders in the portfolio. */
  ticketForOrder(orderId: number): string | null {
    return this.byOrder.get(orderId) ?? null
  }

  /** Whether that ticket was drawn in a chat (by the AI) — otherwise the user filled it in on the order form. */
  ticketFromChat(orderId: number): boolean {
    const id = this.byOrder.get(orderId)
    return !!(id && this.live.get(id)?.rec.chatId)
  }
}

export const desk = new OrderDesk()
