/**
 * Worker ENGINE test against a simulated exchange (no IBKR connection needed).
 *
 * The real engine + real Postgres run unchanged; only the IBKR client's primitives are routed
 * to a small fake exchange that mimics IBKR's bracket behaviour: children are held until their
 * parent fills, a filled child cancels its OCA sibling, cancelling an unfilled parent cancels
 * its children, and fills arrive as execDetails + orderStatus events.
 *
 * Run: pnpm workers:test:engine   (stop any local dev server first — it would run a second engine)
 */
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import type { Contract, Order } from '@stoqey/ib'
import { initDb, saveSettings } from '../server/db'
import { pool } from '../server/lib/pg'
import { CLIENT_ID, ibkr, type ExecEvent, type LiveOrder, type Quote } from '../server/lib/ibkr/client'
import { __setIbkrUsers } from '../server/lib/broker'
import { workers } from '../server/lib/workers/engine'
import { desk } from '../server/lib/orders/desk'
import { groups } from '../server/lib/workers/groups'
import { tradeNotify, APP_URL } from '../server/lib/workers/trade-notify'
import { journal } from '../server/lib/workers/journal-service'
import { workerCallbacks } from '../server/lib/workers/callbacks'
import { DEFAULT_WORKER_LIMITS } from '../shared/worker'
import type { GroupDetail } from '../shared/groups'

const USER = 'test-user-engine'
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/* ── fake exchange ───────────────────────────────────────────────────── */

interface FakeOrder {
  id: number
  perm: number
  parentId: number | null
  contract: Contract
  order: Order
  qty: number
  filled: number
  avg: number | null
  status: string
}
const book = new Map<number, FakeOrder>()
let nextId = 10_000_000
let perm = 5_000
let execSeq = 0
let position = 0 // ABC — the symbol most scenarios trade
const others = new Map<string, number>() // any other symbol (worker groups trade two)
const CONIDS: Record<string, number> = { ABC: 1001, XYZ: 2002 }
const calls: { kind: string; id: number; detail?: unknown; at?: number }[] = []
const quoteListeners = new Map<(q: Quote) => void, string>() // listener → symbol

function emitOrder(o: FakeOrder) {
  const lo: LiveOrder = {
    orderId: o.id,
    permId: o.perm,
    parentId: o.parentId,
    clientId: CLIENT_ID,
    account: 'DUTEST',
    contract: o.contract,
    order: o.order,
    status: o.status,
    filled: o.filled,
    remaining: o.qty - o.filled,
    avgFillPrice: o.avg,
    lastFillPrice: null,
    whyHeld: null,
    warning: null,
    lastError: null,
    updatedAt: Date.now(),
  }
  setImmediate(() => ibkr.emit('order', lo))
}

function syncPosition() {
  const held = [['ABC', position] as const, ...others.entries()].filter(([, q]) => q !== 0)
  ibkr.positions = held.map(([symbol, quantity]) => ({
    account: 'DUTEST',
    conId: CONIDS[symbol] ?? 3003,
    symbol,
    secType: 'STK',
    currency: 'USD',
    quantity,
    avgCost: null,
    marketPrice: null,
    marketValue: quantity * 100,
    unrealizedPnL: null,
    realizedPnL: null,
  }))
  ibkr.updatedAt = Date.now()
}

/** Execute `qty` of an order at `price` the way IBKR reports it. */
function fill(id: number, qty: number, price: number, opts: { ocaFirst?: boolean } = {}) {
  const o = book.get(id)!
  assert.ok(o, `no order ${id}`)
  // Bracket children share their parent; stand-alone exits share an explicit OCA group.
  const oca = o.order.ocaGroup
  const siblings = [...book.values()].filter(
    (s) => s.id !== o.id && isOpen(s) && ((o.parentId != null && s.parentId === o.parentId) || (!!oca && s.order.ocaGroup === oca)),
  )
  const cancelSiblings = () => {
    for (const s of siblings) {
      s.status = 'Cancelled'
      emitOrder(s)
    }
  }
  // IBKR sometimes reports the OCA cancel of the sibling before the fill — keep that race in tests.
  if (opts.ocaFirst && o.filled + qty >= o.qty) cancelSiblings()
  o.avg = ((o.avg ?? 0) * o.filled + price * qty) / (o.filled + qty)
  o.filled += qty
  o.status = o.filled >= o.qty ? 'Filled' : 'Submitted'
  const buy = String(o.order.action) === 'BUY'
  const sym = String(o.contract.symbol)
  if (sym === 'ABC') position += buy ? qty : -qty
  else others.set(sym, (others.get(sym) ?? 0) + (buy ? qty : -qty))
  syncPosition()
  const e: ExecEvent = {
    execId: `0000e0d5.${(++execSeq).toString(16).padStart(8, '0')}.01.01`,
    orderId: id,
    permId: o.perm,
    clientId: CLIENT_ID,
    account: 'DUTEST',
    symbol: sym,
    conId: CONIDS[sym] ?? 3003,
    side: buy ? 'BOT' : 'SLD',
    shares: qty,
    price,
    cumQty: o.filled,
    avgPrice: o.avg,
    time: new Date().toISOString(),
    receivedAt: Date.now(),
  }
  setImmediate(() => ibkr.emit('execution', e))
  emitOrder(o)
  // Parent filled → its children go live.
  for (const c of [...book.values()].filter((c) => c.parentId === id && c.status === 'PreSubmitted')) {
    c.status = 'Submitted'
    emitOrder(c)
  }
  if (!opts.ocaFirst && o.status === 'Filled') cancelSiblings()
}
const isOpen = (o: FakeOrder) => !['Filled', 'Cancelled', 'Inactive', 'ApiCancelled'].includes(o.status)

// Route the real client's primitives to the fake exchange.
Object.defineProperty(ibkr, 'tradingBlockedReason', { get: () => null })
ibkr.connection = 'connected'
ibkr.accounts = ['DUTEST']
ibkr.summary = {
  account: 'DUTEST',
  currency: 'USD',
  netLiquidation: 100_000,
  totalCash: 100_000,
  buyingPower: 400_000,
  availableFunds: 100_000,
  grossPositionValue: 0,
  excessLiquidity: 100_000,
  maintMargin: 0,
}
ibkr.allocateOrderIds = async (n: number) => {
  const b = nextId
  nextId += n
  return b
}
ibkr.resolveContract = async (inst) => ({
  conId: CONIDS[inst.symbol] ?? 3003,
  symbol: inst.symbol,
  secType: inst.secType ?? 'STK',
  exchange: 'SMART',
  primaryExchange: 'NASDAQ',
  currency: 'USD',
  longName: 'Test Corp',
  minTick: 0.01,
})
ibkr.snapshotQuote = async () => ({ last: 100.2, bid: 100.19, ask: 100.21, close: 100, mode: 'delayed', at: Date.now(), error: null })
ibkr.watchQuote = (c, cb) => {
  quoteListeners.set(cb, c.symbol)
  return () => quoteListeners.delete(cb)
}
ibkr.preview = async () => ({ commission: 1, minCommission: 1, maxCommission: 1, initMarginChange: 150, maintMarginChange: 150, equityWithLoanAfter: 99_000, warning: null })
ibkr.fetchCompletedOrders = async () => []
ibkr.replayExecutions = async () => 0
ibkr.buildConditions = () => []
ibkr.submit = (id: number, contract: Contract, order: Order) => {
  const o: FakeOrder = {
    id,
    perm: ++perm,
    parentId: order.parentId || null,
    contract,
    order: { ...order },
    qty: Number(order.totalQuantity),
    filled: 0,
    avg: null,
    status: order.parentId ? 'PreSubmitted' : 'Submitted',
  }
  book.set(id, o)
  calls.push({ kind: 'submit', id, detail: { type: order.orderType, qty: order.totalQuantity, lmt: order.lmtPrice, aux: order.auxPrice, oca: order.ocaGroup } })
  emitOrder(o)
}
ibkr.modify = (id: number, patch: Partial<Order>) => {
  const o = book.get(id)
  if (!o) throw new Error(`fake: unknown order ${id}`)
  o.order = { ...o.order, ...patch }
  if (patch.totalQuantity != null) o.qty = Number(patch.totalQuantity)
  calls.push({ kind: 'modify', id, detail: patch, at: performance.now() })
  emitOrder(o)
}
ibkr.cancel = (id: number) => {
  const o = book.get(id)
  calls.push({ kind: 'cancel', id })
  if (!o || !isOpen(o)) return
  o.status = 'Cancelled'
  emitOrder(o)
  for (const c of book.values()) {
    if (c.parentId !== id || !isOpen(c)) continue
    if (o.filled === 0) {
      c.status = 'Cancelled'
      emitOrder(c)
    } else c.qty = o.filled // children stay live for the filled part only
  }
}
ibkr.cancelOrder = ibkr.cancel
// IBKR's own copy of an order — the engine reads a stop's pending insurance adjustment from it.
ibkr.liveOrder = (id: number) => {
  const o = book.get(id)
  return o ? ({ orderId: id, permId: o.perm, parentId: o.parentId, clientId: CLIENT_ID, account: 'DUTEST', contract: o.contract, order: o.order, status: o.status, filled: o.filled, remaining: o.qty - o.filled, avgFillPrice: o.avg, lastFillPrice: null, whyHeld: null, warning: null, lastError: null, updatedAt: Date.now() } satisfies LiveOrder) : null
}
// 40 weekday daily bars falling 0.50 a day from 120 → RSI 0, SMA 5 = 101.50, last close 100.50.
const fakeDaily = () => {
  // The 40 weekdays up to yesterday: the engine's calendar takes a past weekday without a bar for a
  // closed market, so bars with fixed dates would turn every recent day into a holiday as time passes.
  const days: string[] = []
  const d = new Date()
  d.setUTCHours(12, 0, 0, 0)
  while (days.length < 40) {
    d.setUTCDate(d.getUTCDate() - 1)
    const wd = d.getUTCDay()
    if (wd !== 0 && wd !== 6) days.unshift(d.toISOString().slice(0, 10).replace(/-/g, ''))
  }
  return days.map((time, i) => {
    const px = 120 - i * 0.5
    return { time, open: px, high: px + 0.5, low: px - 0.5, close: px, volume: 1000, WAP: px }
  })
}
// 5-minute bars of Sep 21–25, 2026 that swing ±$0.15 bar to bar → the stock's noise σ ≈ $0.151.
const fake5m = () => {
  const out: { time: string; open: number; high: number; low: number; close: number; volume: number; WAP: number }[] = []
  for (const day of ['21', '22', '23', '24', '25']) {
    const open = Date.parse(`2026-09-${day}T13:30:00Z`) / 1000 // 09:30 New York (EDT)
    for (let k = 0; k < 78; k++) {
      const px = 100 + (k % 2 ? 0.15 : 0)
      out.push({ time: String(open + k * 300), open: px, high: px, low: px, close: px, volume: 100, WAP: px })
    }
  }
  return out
}
ibkr.historicalBars = async (_c, size) => (size === '1d' ? fakeDaily() : size === '5m' ? fake5m() : [])
ibkr.liquidHours = () => null

/* ── helpers ─────────────────────────────────────────────────────────── */

async function cleanup() {
  await pool.query(`DELETE FROM messages WHERE chat_id IN (SELECT id FROM chats WHERE user_id = $1)`, [USER])
  await pool.query(`DELETE FROM chats WHERE user_id = $1`, [USER])
  await pool.query(`DELETE FROM order_tickets WHERE user_id = $1`, [USER])
  await pool.query(`DELETE FROM worker_groups WHERE user_id = $1`, [USER])
  await pool.query(`DELETE FROM worker_limits WHERE user_id = $1`, [USER])
  await pool.query(`DELETE FROM ai_wakes WHERE user_id = $1`, [USER])
  await pool.query(`DELETE FROM tasks WHERE user_id = $1`, [USER])
  const ids = (await pool.query(`SELECT id FROM workers WHERE user_id = $1`, [USER])).rows.map((r) => r.id as string)
  if (!ids.length) return
  await pool.query(`DELETE FROM worker_events WHERE worker_id = ANY($1)`, [ids])
  await pool.query(`DELETE FROM worker_fills WHERE worker_id = ANY($1)`, [ids])
  await pool.query(`DELETE FROM worker_orders WHERE worker_id = ANY($1)`, [ids])
  await pool.query(`DELETE FROM workers WHERE id = ANY($1)`, [ids])
}

const reference = (name: string) => ({
  name,
  symbol: 'ABC',
  side: 'long',
  sizing: { kind: 'shares', shares: 6 },
  entry: { orderType: 'LMT', limitPrice: 99.5 },
  takeProfits: [
    { price: 104, qty: { kind: 'portion', num: 1, den: 3 } },
    { price: 106, qty: { kind: 'portion', num: 1, den: 3 } },
    { price: 109, qty: { kind: 'rest' } },
  ],
  stopLosses: [
    { price: 97.2, qty: { kind: 'portion', num: 1, den: 2 } },
    { price: 96.2, qty: { kind: 'rest' } },
  ],
  rules: [
    { id: 'r1', when: { on: 'fill', what: 'tp', tier: 1 }, then: [{ do: 'moveStop', to: 102 }] },
    { id: 'r2', when: { on: 'fill', what: 'tp', tier: 2 }, then: [{ do: 'moveStop', to: 103 }] },
  ],
})

async function launch(spec: unknown) {
  const d = await workers.draft(USER, spec)
  if (!d.ok) throw new Error(d.errors.join('; '))
  lastWorker = d.worker.id
  const a = await workers.approve(USER, d.worker.id, d.worker.planHash)
  if (!a.ok) throw new Error(a.error)
  await sleep(300)
  return a.worker.id
}
const detail = async (id: string) => (await workers.detail(USER, id))!
const orderId = async (id: string, key: string) => (await detail(id)).orders.find((o) => o.planKey === key)!.orderId
async function until(what: string, fn: () => Promise<boolean>, ms = 10_000) {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) {
    if (await fn()) return
    await sleep(200)
  }
  throw new Error(`timed out waiting for: ${what}`)
}

let passed = 0
let lastWorker: string | null = null
async function test(name: string, fn: () => Promise<void>) {
  if (process.env.ONLY && !name.includes(process.env.ONLY)) return
  try {
    await fn()
    passed++
    console.log(`  ✓ ${name}`)
  } catch (e) {
    console.error(`  ✗ ${name}\n    ${e instanceof Error ? e.message : e}`)
    if (process.env.DEBUG && lastWorker) for (const ev of (await detail(lastWorker)).events) console.error(`      · ${ev.kind}: ${ev.message}`)
    process.exitCode = 1
  }
}

/* ── scenarios ───────────────────────────────────────────────────────── */

await initDb()
await cleanup()
await saveSettings(USER, { insurance: { on: false, level: 90, basis: 'own', protectOthers: false } })
syncPosition()
await workers.start()
await desk.start()
await groups.start()
__setIbkrUsers([USER]) // the test user holds the (fake) IBKR session
// Telegram trade notifications, captured instead of sent.
const sent: string[] = []
tradeNotify.__setTransport({ send: async (_user, text) => void sent.push(text), quietMs: 300, maxMs: 3_000 })
tradeNotify.start()

console.log('reference ladder: entry → TP1 → ratchet → stopped at 102')
await test('fills, ratchets and settles exactly like the approval card predicted (+19.00)', async () => {
  const id = await launch(reference('A'))
  let w = await detail(id)
  assert.equal(w.status, 'working')
  assert.equal(w.orders.length, 12)
  for (const k of ['L1.E', 'L2.E', 'L3.E', 'L4.E']) fill(await orderId(id, k), k === 'L1.E' || k === 'L4.E' ? 2 : 1, 99.5)
  await until('status open', async () => (await detail(id)).status === 'open')
  fill(await orderId(id, 'L1.TP'), 2, 104)
  await until('r1 fired and stops moved', async () => {
    const d = await detail(id)
    return d.runtime!.firedRules.includes('r1') && d.orders.filter((o) => o.role === 'sl' && o.lot > 1).every((o) => o.stopPrice === 102)
  })
  const mods = calls.filter((c) => c.kind === 'modify').map((c) => (c.detail as Partial<Order>).auxPrice)
  assert.deepEqual(mods, [102, 102, 102], 'exactly the three remaining stops move to 102')
  for (const k of ['L2.SL', 'L3.SL', 'L4.SL']) fill(await orderId(id, k), k === 'L4.SL' ? 2 : 1, 102)
  await until('done', async () => (await detail(id)).status === 'done')
  w = await detail(id)
  assert.equal(w.runtime!.realized, 19)
  assert.ok(w.runtime!.emitted.includes('closed'))
  assert.equal(position, 0)
})

console.log('a stop that vanishes at IBKR is re-protected')
await test('externally cancelled SL → TP cancelled, new OCA stop+target placed for the lot', async () => {
  calls.length = 0
  const id = await launch(reference('B'))
  for (const k of ['L1.E', 'L2.E', 'L3.E', 'L4.E']) fill(await orderId(id, k), k === 'L1.E' || k === 'L4.E' ? 2 : 1, 99.5)
  await until('open', async () => (await detail(id)).status === 'open')
  // Someone cancels lot 2's stop outside the engine.
  const sl2 = book.get(await orderId(id, 'L2.SL'))!
  sl2.status = 'Cancelled'
  emitOrder(sl2)
  await until('re-protected', async () => (await detail(id)).orders.some((o) => o.planKey === 'L2.SL.r1'), 12_000)
  const d = await detail(id)
  const newSl = d.orders.find((o) => o.planKey === 'L2.SL.r1')!
  const newTp = d.orders.find((o) => o.planKey === 'L2.TP.r1')!
  assert.equal(newSl.quantity, 1)
  assert.equal(newSl.stopPrice, 97.2)
  assert.equal(newTp.limitPrice, 106)
  const sub = calls.filter((c) => c.kind === 'submit').slice(-2).map((c) => (c.detail as { oca?: string }).oca)
  assert.ok(sub.every((g) => g && g.includes('-L2-r1')), 'both new orders share one OCA group')
  assert.ok(calls.some((c) => c.kind === 'cancel' && c.id === d.orders.find((o) => o.planKey === 'L2.TP')!.orderId), 'old TP cancelled first')
  // Stop the worker: exits cancelled, then one market order for the whole position.
  await workers.close(USER, id)
  await until('close order placed', async () => (await detail(id)).orders.some((o) => o.role === 'close'))
  const x = (await detail(id)).orders.find((o) => o.role === 'close')!
  assert.equal(x.quantity, 6)
  assert.equal(x.orderType, 'MKT')
  fill(x.orderId, 6, 100)
  await until('done', async () => (await detail(id)).status === 'done')
  assert.equal(position, 0)
  assert.equal((await detail(id)).runtime!.realized, 3) // 6 × (100 − 99.5)
})

console.log('IBKR reports the OCA cancel before the target fill')
await test('no false re-protection during the fill/cancel race', async () => {
  calls.length = 0
  const id = await launch(reference('C'))
  for (const k of ['L1.E', 'L2.E', 'L3.E', 'L4.E']) fill(await orderId(id, k), k === 'L1.E' || k === 'L4.E' ? 2 : 1, 99.5)
  await until('open', async () => (await detail(id)).status === 'open')
  fill(await orderId(id, 'L1.TP'), 2, 104, { ocaFirst: true })
  await sleep(4_500) // longer than the re-protection grace period
  const d = await detail(id)
  assert.ok(!d.orders.some((o) => o.planKey.includes('.r')), 'nothing re-protected')
  assert.equal(d.runtime!.lots[0].open, 0)
  assert.ok(d.runtime!.firedRules.includes('r1'))
  await workers.close(USER, id)
  await until('close order', async () => (await detail(id)).orders.some((o) => o.role === 'close'))
  const x = (await detail(id)).orders.find((o) => o.role === 'close')!
  assert.equal(x.quantity, 4, 'only the 4 shares still held are sold')
  fill(x.orderId, 4, 101)
  await until('done', async () => (await detail(id)).status === 'done')
  assert.equal(position, 0)
})

console.log('entry never fills')
await test('stopping an unfilled worker cancels parents only and ends as cancelled', async () => {
  calls.length = 0
  const id = await launch(reference('D'))
  await workers.close(USER, id)
  await until('cancelled', async () => (await detail(id)).status === 'cancelled')
  const cancels = calls.filter((c) => c.kind === 'cancel').length
  assert.equal(cancels, 4, 'one cancel per lot parent; IBKR cancels the children')
  assert.ok(!calls.some((c) => c.kind === 'submit' && (c.detail as { type?: string }).type === 'MKT'), 'nothing to sell')
})

console.log('cross-worker + elapsed/time rules')
await test('a waiting worker starts when another fills its entry', async () => {
  const a = await launch({ ...reference('E-leader'), rules: [] })
  const d = await workers.draft(USER, {
    ...reference('E-follower'),
    rules: [],
    start: { kind: 'afterWorker', workerId: a, event: 'entryFilled' },
  })
  assert.ok(d.ok)
  if (!d.ok) return
  const ap = await workers.approve(USER, d.worker.id, d.worker.planHash)
  assert.ok(ap.ok)
  assert.equal((await detail(d.worker.id)).status, 'waiting')
  fill(await orderId(a, 'L1.E'), 2, 99.5)
  await until('follower working', async () => (await detail(d.worker.id)).status === 'working')
  assert.equal((await detail(d.worker.id)).orders.length, 12)
  await workers.killAll(USER)
  await until('leader closing done', async () => (await detail(a)).orders.some((o) => o.role === 'close'))
  const x = (await detail(a)).orders.find((o) => o.role === 'close')!
  fill(x.orderId, x.quantity, 99.5)
  await until('all ended', async () => ['done', 'cancelled'].includes((await detail(a)).status) && (await detail(d.worker.id)).status === 'cancelled')
})

console.log('partial entry + price rule (IBKR quotes)')
await test('a price rule cancels the rest of the entry; the partial lot is managed to the end', async () => {
  calls.length = 0
  const id = await launch({
    ...reference('F'),
    rules: [{ id: 'pc', when: { on: 'price', op: '>=', value: 101 }, then: [{ do: 'cancelEntry' }] }],
  })
  fill(await orderId(id, 'L1.E'), 1, 99.5) // 1 of 2
  await until('open', async () => (await detail(id)).status === 'open')
  for (const [l, sym] of quoteListeners) if (sym === 'ABC') l({ last: 101.5, bid: 101.4, ask: 101.6, close: 100, mode: 'delayed', at: Date.now(), error: null })
  await until('rule fired', async () => (await detail(id)).runtime!.firedRules.includes('pc'))
  await until('entries done', async () => (await detail(id)).runtime!.lots.every((x) => x.entryDone))
  let d = await detail(id)
  assert.equal(d.runtime!.lots[0].open, 1)
  assert.ok(d.orders.find((o) => o.planKey === 'L1.SL')!.status !== 'Cancelled', 'the partial lot keeps its stop')
  await sleep(4_000)
  d = await detail(id)
  assert.ok(!d.orders.some((o) => o.planKey.includes('.r')), 'no re-protection needed')
  fill(await orderId(id, 'L1.TP'), 1, 104)
  await until('done', async () => (await detail(id)).status === 'done', 25_000)
  assert.equal((await detail(id)).runtime!.realized, 4.5)
  assert.equal(position, 0)
})

console.log('short side')
await test('short entry stopped out books a loss with the right sign', async () => {
  const id = await launch({
    name: 'G',
    symbol: 'ABC',
    side: 'short',
    sizing: { kind: 'shares', shares: 4 },
    entry: { orderType: 'LMT', limitPrice: 100.5 },
    takeProfits: [{ price: 95, qty: { kind: 'rest' } }],
    stopLosses: [{ price: 102, qty: { kind: 'rest' } }],
  })
  fill(await orderId(id, 'L1.E'), 4, 100.5)
  await until('open', async () => (await detail(id)).status === 'open')
  assert.equal(position, -4)
  fill(await orderId(id, 'L1.SL'), 4, 102)
  await until('done', async () => (await detail(id)).status === 'done')
  assert.equal((await detail(id)).runtime!.realized, -6)
  assert.ok((await detail(id)).runtime!.emitted.includes('stoppedOut'))
})

const quote = (last: number, symbol = 'ABC') => {
  for (const [l, sym] of quoteListeners) if (sym === symbol) l({ last, bid: last - 0.01, ask: last + 0.01, close: 100, mode: 'delayed', at: Date.now(), error: null })
}
const dipSpec = (name: string) => ({
  name,
  symbol: 'ABC',
  side: 'long',
  sizing: { kind: 'shares', shares: 6 },
  entry: { orderType: 'LMT', limitPrice: 101, adds: [{ orderType: 'LMT', limitPrice: 99.8, qty: { kind: 'shares', shares: 2 } }] },
  takeProfits: [{ price: 106, qty: { kind: 'rest' } }],
  stopLosses: [{ price: 98.5, qty: { kind: 'rest' } }],
})

console.log('entry tiers: dip add')
await test('the first entry and a dip add fill at their own prices; P&L per lot', async () => {
  const id = await launch(dipSpec('H'))
  let d = await detail(id)
  const entries = d.orders.filter((o) => o.role === 'entry').map((o) => [o.planKey, o.quantity, o.limitPrice])
  assert.deepEqual(entries, [['L1.E', 4, 101], ['L2.E', 2, 99.8]])
  fill(await orderId(id, 'L1.E'), 4, 101)
  await until('open', async () => (await detail(id)).status === 'open')
  fill(await orderId(id, 'L2.E'), 2, 99.8)
  await until('add filled', async () => (await detail(id)).runtime!.lots[1].entryFilled === 2)
  d = await detail(id)
  assert.equal(Math.round(d.runtime!.avgEntry! * 100) / 100, 100.6)
  fill(await orderId(id, 'L1.TP'), 4, 106)
  fill(await orderId(id, 'L2.TP'), 2, 106)
  await until('done', async () => (await detail(id)).status === 'done')
  assert.equal((await detail(id)).runtime!.realized, 32.4) // 4×5 + 2×6.20
  assert.equal(position, 0)
})
await test('once everything bought has exited, the unfilled add is cancelled and the worker ends', async () => {
  calls.length = 0
  const id = await launch(dipSpec('I'))
  fill(await orderId(id, 'L1.E'), 4, 101)
  await until('open', async () => (await detail(id)).status === 'open')
  fill(await orderId(id, 'L1.TP'), 4, 106)
  await until('done', async () => (await detail(id)).status === 'done', 25_000)
  const d = await detail(id)
  assert.ok(calls.some((c) => c.kind === 'cancel' && c.id === d.orders.find((o) => o.planKey === 'L2.E')!.orderId), 'the add was cancelled')
  assert.equal(d.runtime!.realized, 20)
  assert.equal(position, 0)
})

console.log('partial close (reduce)')
await test('reduce 50% of a single lot: exits cancelled, then MKT 3 + a fresh OCA stop/target for the 3 that stay', async () => {
  calls.length = 0
  const id = await launch({
    ...reference('J'),
    takeProfits: [{ price: 109, qty: { kind: 'rest' } }],
    stopLosses: [{ price: 97.2, qty: { kind: 'rest' } }],
    rules: [{ id: 'half', when: { on: 'price', op: '>=', value: 104 }, then: [{ do: 'reduce', percent: 50 }] }],
  })
  fill(await orderId(id, 'L1.E'), 6, 99.5)
  await until('open', async () => (await detail(id)).status === 'open')
  quote(104.5)
  await until('reduce order placed', async () => (await detail(id)).orders.some((o) => o.planKey === 'L1.R1'))
  let d = await detail(id)
  for (const k of ['L1.TP', 'L1.SL']) assert.ok(calls.some((c) => c.kind === 'cancel' && c.id === d.orders.find((o) => o.planKey === k)!.orderId), `${k} cancelled`)
  assert.ok(!calls.some((c) => c.kind === 'modify'), 'nothing resized (IBKR ties bracket children to the parent)')
  const r = d.orders.find((o) => o.planKey === 'L1.R1')!
  assert.equal(r.quantity, 3)
  assert.equal(r.orderType, 'MKT')
  const sl = d.orders.find((o) => o.planKey === 'L1.SL.k1')!
  const tp = d.orders.find((o) => o.planKey === 'L1.TP.k1')!
  assert.deepEqual([sl.orderType, sl.quantity, sl.stopPrice], ['STP', 3, 97.2])
  assert.deepEqual([tp.orderType, tp.quantity, tp.limitPrice], ['LMT', 3, 109])
  const groups = calls.filter((c) => c.kind === 'submit' && (c.id === sl.orderId || c.id === tp.orderId)).map((c) => (c.detail as { oca?: string }).oca)
  assert.ok(groups.length === 2 && groups.every((g) => g && g === groups[0] && g.includes('-L1-k1')), 'fresh stop + target share one OCA group')
  fill(r.orderId, 3, 104.5)
  await until('lot down to 3', async () => (await detail(id)).runtime!.lots[0].open === 3)
  d = await detail(id)
  assert.equal(d.runtime!.realized, 15)
  assert.equal(d.runtime!.reducing?.[0].stage, 'done')
  await sleep(4_000)
  assert.ok(!(await detail(id)).orders.some((o) => o.planKey.includes('.r')), 'no re-protection: the stop still covers the rest')
  fill(await orderId(id, 'L1.SL.k1'), 3, 97.2)
  await until('done', async () => (await detail(id)).status === 'done')
  assert.equal((await detail(id)).runtime!.realized, 8.1) // 15 − 3×2.30
  assert.equal(position, 0)
})
await test('a trailing stop stays a trailing stop for the shares a reduce keeps', async () => {
  calls.length = 0
  const id = await launch({
    ...reference('L'),
    takeProfits: [],
    stopLosses: [{ price: 97.5, qty: { kind: 'rest' }, trail: { amount: 2 } }],
    rules: [{ id: 'third', when: { on: 'price', op: '>=', value: 104 }, then: [{ do: 'reduce', shares: 2 }] }],
  })
  fill(await orderId(id, 'L1.E'), 6, 99.5)
  await until('open', async () => (await detail(id)).status === 'open')
  quote(104.1)
  await until('fresh stop placed', async () => (await detail(id)).orders.some((o) => o.planKey === 'L1.SL.k1'))
  const d = await detail(id)
  const sl = d.orders.find((o) => o.planKey === 'L1.SL.k1')!
  const sub = calls.find((c) => c.kind === 'submit' && c.id === sl.orderId)!.detail as { type?: string; qty?: number; aux?: number }
  assert.deepEqual([sub.type, sub.qty, sub.aux], ['TRAIL', 4, 2])
  assert.equal(d.orders.find((o) => o.planKey === 'L1.R1')!.quantity, 2)
  await workers.close(USER, id)
  await until('close order', async () => (await detail(id)).orders.some((o) => o.role === 'close' && o.lot === 0))
  fill(d.orders.find((o) => o.planKey === 'L1.R1')!.orderId, 2, 104.1)
  const x = (await detail(id)).orders.find((o) => o.role === 'close' && o.lot === 0)!
  fill(x.orderId, x.quantity, 104)
  await until('done', async () => (await detail(id)).status === 'done', 25_000)
  assert.equal(position, 0)
})
await test('reduce 3 of 6 across two stop tiers sells the widest-stop lot whole (exits cancelled, not re-protected)', async () => {
  calls.length = 0
  const id = await launch({
    ...reference('K'),
    takeProfits: [{ price: 109, qty: { kind: 'rest' } }],
    rules: [{ id: 'cut', when: { on: 'price', op: '>=', value: 104 }, then: [{ do: 'reduce', shares: 3 }] }],
  })
  fill(await orderId(id, 'L1.E'), 3, 99.5)
  fill(await orderId(id, 'L2.E'), 3, 99.5)
  await until('open', async () => (await detail(id)).status === 'open')
  quote(104.2)
  await until('reduce order placed', async () => (await detail(id)).orders.some((o) => o.planKey === 'L2.R1'))
  let d = await detail(id)
  const l2 = d.orders.filter((o) => o.lot === 2 && (o.role === 'tp' || o.role === 'sl')).map((o) => o.orderId)
  assert.ok(l2.every((oid) => calls.some((c) => c.kind === 'cancel' && c.id === oid)), 'lot 2 exits cancelled')
  assert.ok(!calls.some((c) => c.kind === 'modify'), 'nothing resized')
  await sleep(4_000)
  d = await detail(id)
  assert.ok(!d.orders.some((o) => o.planKey.includes('.r')), 'the lot being sold is not re-protected')
  fill(d.orders.find((o) => o.planKey === 'L2.R1')!.orderId, 3, 104.2)
  await until('lot 2 flat', async () => (await detail(id)).runtime!.lots[1].open === 0)
  assert.equal((await detail(id)).runtime!.realized, 14.1) // 3 × 4.70
  await workers.close(USER, id)
  await until('close order', async () => (await detail(id)).orders.some((o) => o.role === 'close' && o.lot === 0))
  const x = (await detail(id)).orders.find((o) => o.role === 'close' && o.lot === 0)!
  assert.equal(x.quantity, 3, 'only lot 1 is left to sell')
  fill(x.orderId, 3, 104)
  await until('done', async () => (await detail(id)).status === 'done')
  assert.equal((await detail(id)).runtime!.realized, 27.6) // + 3 × 4.50
  assert.equal(position, 0)
})

console.log('indicator rules on IBKR bars')
await test('a “when RSI ≤ 30” start waits, then places the orders once the bars are in', async () => {
  const d = await workers.draft(USER, { ...reference('IND1'), rules: [], start: { kind: 'when', trigger: { on: 'indicator', left: { kind: 'rsi', period: 14 }, op: '<=', right: 30 } } })
  assert.ok(d.ok, !d.ok ? d.errors.join('; ') : '')
  if (!d.ok) return
  assert.equal(d.worker.summary.marketNow?.[0]?.text, 'RSI 14 (daily) 0.0')
  assert.ok(d.worker.summary.warnings.some((w) => w.includes('start condition already holds')))
  const a = await workers.approve(USER, d.worker.id, d.worker.planHash)
  assert.ok(a.ok)
  await until('orders placed', async () => (await detail(d.worker.id)).status === 'working', 10_000)
  assert.ok((await detail(d.worker.id)).events.some((e) => e.kind === 'start' && e.message.includes('RSI 14 (daily) 0.0')))
  await workers.close(USER, d.worker.id)
  await until('cancelled', async () => (await detail(d.worker.id)).status === 'cancelled')
})
await test('a live “price crosses above SMA 5” fires on the crossing quote, gated by an RSI guard', async () => {
  const id = await launch({
    ...reference('IND2'),
    rules: [
      {
        id: 'x',
        when: { on: 'indicator', left: { kind: 'price' }, op: 'crossAbove', right: { kind: 'sma', period: 5 } },
        if: [{ kind: 'indicator', left: { kind: 'rsi', period: 14 }, op: '<=', right: 30 }],
        then: [{ do: 'notify', message: 'crossed above SMA 5' }],
      },
    ],
  })
  await sleep(1_500) // bars load on the first pass
  quote(100.9) // below SMA 5 (101.50): only sets the side
  await sleep(1_200)
  assert.ok(!(await detail(id)).runtime!.firedRules.includes('x'))
  assert.equal((await detail(id)).marketNow?.[0]?.text, 'ABC price 100.90 · SMA 5 (daily) 101.50 · RSI 14 (daily) 0.0')
  quote(101.8) // crosses above
  await until('rule fired and notified', async () => (await detail(id)).events.some((e) => e.kind === 'notify' && e.message === 'crossed above SMA 5'))
  assert.ok((await detail(id)).runtime!.firedRules.includes('x'))
  await workers.close(USER, id)
  await until('cancelled', async () => (await detail(id)).status === 'cancelled')
})

console.log('latency: a TP fill reaching the engine → the stop moves sent to IBKR (engine only, no network)')
await test('the ratchet rule sends its stop moves within 250 ms of the fill', async () => {
  const samples: number[] = []
  for (let i = 0; i < 5; i++) {
    const id = await launch(reference(`LAT${i}`))
    for (const k of ['L1.E', 'L2.E', 'L3.E', 'L4.E']) fill(await orderId(id, k), k === 'L1.E' || k === 'L4.E' ? 2 : 1, 99.5)
    await until('open', async () => (await detail(id)).status === 'open')
    await sleep(300) // let the entry events settle
    const tp = await orderId(id, 'L1.TP')
    calls.length = 0
    const t0 = performance.now()
    fill(tp, 2, 104)
    await until('stops moved', async () => calls.filter((c) => c.kind === 'modify').length >= 3, 5_000)
    samples.push(calls.find((c) => c.kind === 'modify')!.at! - t0)
    await workers.close(USER, id)
    await until('close order', async () => (await detail(id)).orders.some((o) => o.role === 'close'))
    const x = (await detail(id)).orders.find((o) => o.role === 'close')!
    fill(x.orderId, x.quantity, 103)
    await until('done', async () => (await detail(id)).status === 'done')
  }
  const sorted = [...samples].sort((a, b) => a - b)
  console.log(`    fill → first stop modify: ${samples.map((n) => n.toFixed(0)).join(', ')} ms (median ${sorted[2].toFixed(0)} ms)`)
  assert.ok(sorted[2] < 250, `median ${sorted[2].toFixed(0)} ms`)
})

console.log('chat orders (tickets) on the same exchange')
const ticket = async (id: string) => (await desk.detail(USER, id))!
async function draftTicket(spec: Record<string, unknown>) {
  const d = await desk.draft(USER, spec)
  if (!d.ok) throw new Error(d.errors.join('; '))
  return d.ticket
}
const sellAll = { symbol: 'ABC', action: 'SELL', quantity: { kind: 'all' }, orderType: 'MKT' }
await test('a limit buy with stop + target: approval bound to the card; parent, then OCA children transmitted last', async () => {
  calls.length = 0
  const t = await draftTicket({ symbol: 'ABC', action: 'BUY', quantity: { kind: 'shares', shares: 6 }, orderType: 'LMT', limitPrice: 99.5, bracket: { stopLoss: 97, takeProfit: 104 } })
  assert.equal(t.status, 'draft')
  assert.equal(t.plan.positionAfter, 6)
  assert.equal(t.checks.find((c) => c.id === 'brokerPreview')?.detail, 'initial margin $150.00') // no misleading whatIf commission
  assert.deepEqual(t.summary.fees, { plan: 'fixed', order: 1, exitAtStop: 1.01, exitAtTarget: 1.01 })
  const stale = await desk.approve(USER, t.id, 'another-hash')
  assert.ok(!stale.ok && stale.error.includes('changed since you reviewed'))
  const a = await desk.approve(USER, t.id, t.planHash)
  assert.ok(a.ok, !a.ok ? a.error : '')
  const [p, tp, sl] = calls.filter((c) => c.kind === 'submit').map((c) => book.get(c.id)!)
  assert.deepEqual([p.order.transmit, tp.order.transmit, sl.order.transmit], [false, false, true])
  assert.deepEqual([tp.parentId, sl.parentId, tp.order.lmtPrice, sl.order.auxPrice], [p.id, p.id, 104, 97])
  assert.equal(sl.order.orderRef, `lbo:${t.id}:O.SL`)
  assert.equal(desk.ticketForOrder(sl.id), t.id)
  assert.ok((await ticket(t.id)).orders.every((o) => o.clientId === CLIENT_ID), 'each order records the client that placed it')
  fill(p.id, 6, 99.5)
  await until('filled', async () => (await ticket(t.id)).status === 'filled')
  assert.equal((await ticket(t.id)).endedAt, null, 'the stop and target keep working')
  fill(sl.id, 6, 97)
  await until('ended', async () => (await ticket(t.id)).endedAt != null)
  const d = await ticket(t.id)
  assert.deepEqual(d.orders.map((o) => [o.key, o.status]), [['O', 'Filled'], ['O.TP', 'Cancelled'], ['O.SL', 'Filled']])
  assert.deepEqual(d.fills.map((f) => [f.key, f.shares, f.price]), [['O', 6, 99.5], ['O.SL', 6, 97]])
  assert.equal(desk.ticketForOrder(sl.id), null)
  assert.equal(position, 0)
})
await test('“sell all” is refused once the position moved after the card; a fresh card sells exactly what is held', async () => {
  calls.length = 0
  position = 4
  syncPosition()
  const t = await draftTicket(sellAll)
  assert.equal(t.plan.quantity, 4)
  position = 6 // two more bought elsewhere
  syncPosition()
  const r = await desk.approve(USER, t.id, t.planHash)
  assert.ok(!r.ok && r.error.includes('position changed'), !r.ok ? r.error : 'approved')
  assert.ok(!calls.some((c) => c.kind === 'submit'), 'nothing sent')
  const t2 = await draftTicket(sellAll)
  assert.equal(t2.plan.quantity, 6)
  const a = await desk.approve(USER, t2.id, t2.planHash)
  assert.ok(a.ok)
  const sell = calls.find((c) => c.kind === 'submit')!
  assert.deepEqual(sell.detail, { type: 'MKT', qty: 6, lmt: undefined, aux: undefined, oca: undefined })
  fill(sell.id, 6, 100.2)
  await until('filled and ended', async () => {
    const d = await ticket(t2.id)
    return d.status === 'filled' && d.endedAt != null
  })
  assert.equal(position, 0)
})
await test('a plain sell never touches a worker’s shares, and no short is opened beside a worker', async () => {
  const id = await launch({ ...reference('TW'), rules: [], takeProfits: [{ price: 109, qty: { kind: 'rest' } }], stopLosses: [{ price: 97.2, qty: { kind: 'rest' } }] })
  fill(await orderId(id, 'L1.E'), 6, 99.5)
  await until('open', async () => (await detail(id)).status === 'open')
  const none = await desk.draft(USER, sellAll)
  assert.ok(!none.ok && none.errors[0].includes('managed by a worker'), !none.ok ? none.errors[0] : 'drafted')
  position += 3 // bought by hand
  syncPosition()
  const t = await draftTicket(sellAll)
  assert.equal(t.plan.quantity, 3)
  assert.equal(t.summary.positionText, 'ABC position +9 → +6 (6 of it held by workers — untouched)')
  const short = await desk.draft(USER, { symbol: 'ABC', action: 'SELL', quantity: { kind: 'shares', shares: 5 }, orderType: 'LMT', limitPrice: 101, short: true }, { shortAllowed: true })
  assert.ok(!short.ok && short.errors[0].includes('a worker trades ABC'))
  assert.ok(await desk.reject(USER, t.id))
  assert.equal((await ticket(t.id)).status, 'rejected')
  position -= 3
  syncPosition()
  await workers.close(USER, id)
  await until('close order', async () => (await detail(id)).orders.some((o) => o.role === 'close'))
  const x = (await detail(id)).orders.find((o) => o.role === 'close')!
  fill(x.orderId, x.quantity, 100)
  await until('done', async () => (await detail(id)).status === 'done')
  assert.equal(position, 0)
})
await test('cancel pulls a working order; an approved or 30-minute-old card cannot be approved', async () => {
  calls.length = 0
  const t = await draftTicket({ symbol: 'ABC', action: 'BUY', quantity: { kind: 'notional', usd: 500 }, orderType: 'LMT', limitPrice: 95, tif: 'GTC' })
  assert.equal(t.plan.quantity, 5)
  assert.ok((await desk.approve(USER, t.id, t.planHash)).ok)
  const twice = await desk.approve(USER, t.id, t.planHash)
  assert.ok(!twice.ok && twice.error === 'This order is working')
  assert.ok((await desk.cancel(USER, t.id)).ok)
  await until('cancelled', async () => {
    const d = await ticket(t.id)
    return d.status === 'cancelled' && d.endedAt != null
  })
  assert.deepEqual(calls.map((c) => c.kind), ['submit', 'cancel'])
  const old = await draftTicket({ symbol: 'ABC', action: 'BUY', quantity: { kind: 'shares', shares: 1 }, orderType: 'LMT', limitPrice: 95 })
  await pool.query(`UPDATE order_tickets SET created_at = created_at - 1860000 WHERE id = $1`, [old.id])
  const r = await desk.approve(USER, old.id, old.planHash)
  assert.ok(!r.ok && r.error.includes('too old'))
  assert.equal((await ticket(old.id)).status, 'expired')
})

console.log('worker groups (two stocks on the same exchange)')
const leg = (name: string, symbol: string, over: Record<string, unknown> = {}) => ({
  name,
  symbol,
  side: 'long',
  sizing: { kind: 'shares', shares: 6 },
  entry: { orderType: 'LMT', limitPrice: 99.5 },
  takeProfits: [{ price: 104, qty: { kind: 'rest' } }],
  stopLosses: [{ price: 97, qty: { kind: 'rest' } }],
  ...over,
})
async function launchGroup(input: Record<string, unknown>): Promise<GroupDetail> {
  const d = await groups.draft(USER, input)
  if (!d.ok) throw new Error(d.errors.join('; '))
  const a = await groups.approve(USER, d.group.id, d.group.planHash)
  if (!a.ok) throw new Error(a.error)
  await sleep(300)
  return a.group
}
const gdetail = async (id: string) => (await groups.detail(USER, id))!
const memberId = (g: GroupDetail, key: string) => g.spec.members.find((m) => m.key === key)!.workerId
async function closeAt(id: string, price: number) {
  await until(`close order for ${id}`, async () => (await detail(id)).orders.some((o) => o.role === 'close'))
  const x = (await detail(id)).orders.find((o) => o.role === 'close')!
  fill(x.orderId, x.quantity, price)
}
await test('one cancels the others: the first entry fill cancels the other member’s entries; the winner keeps its stops', async () => {
  calls.length = 0
  const g = await launchGroup({ name: 'either', members: [{ key: 'a', spec: leg('A leg', 'ABC') }, { key: 'b', spec: leg('X leg', 'XYZ') }], oneCancelsOthers: true })
  const a = memberId(g, 'a')
  const b = memberId(g, 'b')
  assert.deepEqual([(await detail(a)).status, (await detail(b)).status], ['working', 'working'])
  const bEntry = await orderId(b, 'L1.E')
  fill(await orderId(a, 'L1.E'), 6, 99.5)
  await until('b cancelled', async () => (await detail(b)).status === 'cancelled')
  assert.ok(calls.some((c) => c.kind === 'cancel' && c.id === bEntry), 'b’s entry parent cancelled at IBKR')
  assert.equal((await gdetail(g.id)).runtime!.winner, 'a')
  assert.equal((await detail(a)).status, 'open')
  assert.ok((await detail(a)).orders.find((o) => o.planKey === 'L1.SL')!.status !== 'Cancelled', 'a keeps its stop')
  await workers.close(USER, a)
  await closeAt(a, 100)
  await until('group done', async () => (await gdetail(g.id)).status === 'done')
  assert.equal(position, 0)
})
await test('a pair: long ABC + short XYZ; the combined P&L stop at −$20 closes both legs', async () => {
  const g = await launchGroup({
    name: 'pair',
    members: [
      { key: 'a', spec: leg('A long', 'ABC', { stopLosses: [{ price: 90, qty: { kind: 'rest' } }] }) },
      {
        key: 'b',
        spec: leg('X short', 'XYZ', {
          side: 'short',
          entry: { orderType: 'LMT', limitPrice: 100.5 },
          takeProfits: [{ price: 95, qty: { kind: 'rest' } }],
          stopLosses: [{ price: 110, qty: { kind: 'rest' } }],
        }),
      },
    ],
    rules: [{ id: 'stop', when: { on: 'pnl', op: '<=', value: -20 }, then: [{ do: 'closeAll' }] }],
  })
  const a = memberId(g, 'a')
  const b = memberId(g, 'b')
  fill(await orderId(a, 'L1.E'), 6, 99.5)
  fill(await orderId(b, 'L1.E'), 6, 100.5)
  await until('both open', async () => (await detail(a)).status === 'open' && (await detail(b)).status === 'open')
  assert.equal(others.get('XYZ'), -6)
  quote(97, 'ABC') // A: 6 × −2.50 = −15 — no verdict until both legs have a price
  await sleep(1_300)
  assert.ok(!(await gdetail(g.id)).runtime!.firedRules.includes('stop'))
  quote(101.5, 'XYZ') // X short: 6 × −1.00 = −6 → −21
  await until('group stop fired', async () => (await gdetail(g.id)).runtime!.firedRules.includes('stop'))
  assert.equal((await gdetail(g.id)).runtime!.pnl, -21)
  await closeAt(a, 97)
  await closeAt(b, 101.5)
  await until('group done', async () => (await gdetail(g.id)).status === 'done')
  assert.deepEqual([position, others.get('XYZ')], [0, 0])
})
await test('b waits for a’s fill; when a is stopped out the group closes b', async () => {
  const g = await launchGroup({
    name: 'chain',
    members: [
      { key: 'a', spec: leg('A first', 'ABC') },
      { key: 'b', spec: leg('X after', 'XYZ', { start: { kind: 'afterWorker', workerId: '@a', event: 'entryFilled' } }) },
    ],
    rules: [{ id: 'cut', when: { on: 'member', member: 'a', event: 'stoppedOut' }, then: [{ do: 'close', member: 'b' }] }],
  })
  const a = memberId(g, 'a')
  const b = memberId(g, 'b')
  assert.equal((await detail(b)).status, 'waiting')
  fill(await orderId(a, 'L1.E'), 6, 99.5)
  await until('b placed its orders', async () => (await detail(b)).status === 'working')
  fill(await orderId(b, 'L1.E'), 6, 99.5)
  await until('b open', async () => (await detail(b)).status === 'open')
  fill(await orderId(a, 'L1.SL'), 6, 97)
  await until('rule fired', async () => (await gdetail(g.id)).runtime!.firedRules.includes('cut'))
  await closeAt(b, 99)
  await until('group done', async () => (await gdetail(g.id)).status === 'done')
  assert.deepEqual([position, others.get('XYZ')], [0, 0])
})
await test('one Approve places every member or none: a blocked member stops the whole group', async () => {
  const on = { on: true, pct: 0.01 }
  const off = { on: false, pct: 50 }
  await workers.setLimits(USER, { enabled: true, maxWorkerRiskPct: on, maxOpenRiskPct: off, maxSymbolExposurePct: { on: false, pct: 100 }, maxDailyLossPct: off })
  calls.length = 0
  const d = await groups.draft(USER, {
    name: 'atomic',
    members: [
      { key: 'a', spec: leg('small', 'ABC', { sizing: { kind: 'shares', shares: 1 }, stopLosses: [{ price: 99, qty: { kind: 'rest' } }] }) },
      { key: 'b', spec: leg('big', 'XYZ') },
    ],
  })
  assert.ok(d.ok, !d.ok ? d.errors.join('; ') : '')
  if (!d.ok) return
  const [ma] = d.group.members
  const alone = await workers.approve(USER, ma.id, ma.planHash)
  assert.ok(!alone.ok && alone.error.includes('part of a group'))
  const r = await groups.approve(USER, d.group.id, d.group.planHash)
  assert.ok(!r.ok && r.error.startsWith('big: Blocked by'), !r.ok ? r.error : 'approved')
  assert.equal(calls.filter((c) => c.kind === 'submit').length, 0, 'nothing reached IBKR')
  assert.ok((await gdetail(d.group.id)).members.every((w) => w.status === 'draft'))
  await workers.setLimits(USER, DEFAULT_WORKER_LIMITS)
  assert.ok(await groups.reject(USER, d.group.id))
  const after = await gdetail(d.group.id)
  assert.deepEqual([after.status, ...after.members.map((w) => w.status)], ['rejected', 'rejected', 'rejected'])
})

console.log('Telegram trade notifications (Turkish)')
await test('orders placed, the entry, TP1 + its rule, then the stops: one message each, built from what IBKR reported', async () => {
  await sleep(3_500) // earlier scenarios' batches have gone out
  sent.length = 0
  const d = await workers.draft(USER, reference('TG'))
  assert.ok(d.ok)
  if (!d.ok) return
  assert.ok((await workers.approve(USER, d.worker.id, d.worker.planHash)).ok)
  const id = d.worker.id
  // While it runs, every message ends with its edit link (/w/<id> opens it in the app).
  const link = `\n✏️ Düzenle: ${APP_URL}/w/${id}`
  await until('orders-placed message', async () => sent.length === 1)
  assert.equal(sent[0], '🚀 TG · ABC · paper\nEmirler IBKR\'da: ALIŞ 6 ABC limit 99.50 · 4 paket\nStop 97.20 / 96.20 · hedefler 104.00 / 106.00 / 109.00' + link)
  for (const k of ['L1.E', 'L2.E', 'L3.E', 'L4.E']) fill(await orderId(id, k), k === 'L1.E' || k === 'L4.E' ? 2 : 1, 99.5)
  await until('entry message', async () => sent.length === 2)
  assert.equal(sent[1], '🟢 TG · ABC · paper\nALINDI 6 ABC @ 99.50 — giriş (4 paket)\nPozisyon 6 @ 99.50 · stop 97.20 / 96.20 · hedefler 104.00 / 106.00 / 109.00' + link)
  fill(await orderId(id, 'L1.TP'), 2, 104)
  await until('TP1 message', async () => sent.length === 3)
  assert.equal(
    sent[2],
    '✅ TG · ABC · paper\nSATILDI 2 ABC @ 104.00 — TP1 (hedef)\nBu işlem +$9.00 · toplam gerçekleşen +$9.00\nKural r1 (TP1 doldu): stop’lar → 102.00\nPozisyon 4 @ 99.50 · stop 102.00 · hedefler 106.00 / 109.00' + link,
  )
  for (const k of ['L2.SL', 'L3.SL', 'L4.SL']) fill(await orderId(id, k), k === 'L4.SL' ? 2 : 1, 102)
  await until('closing message', async () => sent.length === 4, 8_000)
  assert.equal(
    sent[3],
    '🏁 TG · ABC · paper\nSATILDI 1 ABC @ 102.00 — SL1 (stop)\nSATILDI 3 ABC @ 102.00 — SL2 (stop) (2 paket)\nBu işlem +$10.00 · toplam gerçekleşen +$19.00\nKapandı · net +$19.00 (gerçekleşen +$19.00)',
  )
  assert.equal(position, 0)
})
await test('a problem goes out at once, and the same one is not repeated', async () => {
  await sleep(500)
  sent.length = 0
  const id = await launch({ ...reference('TG2'), rules: [] })
  await until('orders-placed message', async () => sent.length === 1)
  const oid = await orderId(id, 'L4.E')
  for (let i = 0; i < 2; i++) ibkr.emit('orderError', { orderId: oid, code: 201, message: 'Order rejected - reason: test margin' })
  await until('problem message', async () => sent.length === 2)
  await sleep(700)
  assert.equal(sent.length, 2, 'the same problem is sent once')
  assert.equal(sent[1], '⚠️ TG2 · ABC · paper — IBKR bir emri reddetti\nL4.E (BUY 2 LMT): Order rejected - reason: test margin (201)')
  await workers.close(USER, id)
  await until('cancelled', async () => (await detail(id)).status === 'cancelled')
  await until('ended message', async () => sent.length === 3, 8_000)
  assert.equal(sent[2], '⚪ TG2 · ABC · paper\nDolum olmadan bitti — Entry not filled: 201: Order rejected - reason: test margin.')
})

await test('a chat order: its fill, then its stop — in Turkish, with the result', async () => {
  await sleep(3_000)
  sent.length = 0
  calls.length = 0
  const t = await draftTicket({ symbol: 'ABC', action: 'BUY', quantity: { kind: 'shares', shares: 6 }, orderType: 'LMT', limitPrice: 99.5, bracket: { stopLoss: 97, takeProfit: 104 } })
  assert.ok((await desk.approve(USER, t.id, t.planHash)).ok)
  const [p, , sl] = calls.filter((c) => c.kind === 'submit').map((c) => book.get(c.id)!)
  fill(p.id, 6, 99.5)
  await until('fill message', async () => sent.length === 1)
  assert.equal(sent[0], '🟢 Chat emri · ABC · paper — BUY 6 ABC · LMT 99.50 · day\nALINDI 6 ABC @ 99.50\nPozisyon 0 → 6 · stop 97.00 · hedef 104.00')
  fill(sl.id, 6, 97)
  await until('stop message', async () => sent.length === 2)
  assert.equal(sent[1], '🔴 Chat emri · ABC · paper — BUY 6 ABC · LMT 99.50 · day\nSATILDI 6 ABC @ 97.00 — stop\nBu işlem −$15.00')
  assert.equal(position, 0)
})
await test('a group: who filled first, then the group’s result', async () => {
  await sleep(500)
  sent.length = 0
  const g = await launchGroup({ name: 'either2', members: [{ key: 'a', spec: leg('A leg', 'ABC') }, { key: 'b', spec: leg('X leg', 'XYZ') }], oneCancelsOthers: true })
  await until('orders-placed messages', async () => sent.filter((m) => m.startsWith('🚀')).length === 2)
  const a = memberId(g, 'a')
  fill(await orderId(a, 'L1.E'), 6, 99.5)
  await until('group + member messages', async () => sent.some((m) => m.startsWith('👥')) && sent.some((m) => m.startsWith('⚪ X leg')))
  assert.ok(sent.includes('👥 Grup “either2” · paper\nÖnce dolan “A leg”; diğer üyelerin dolmamış girişleri iptal ediliyor.'))
  await workers.close(USER, a)
  await closeAt(a, 100)
  await until('group result', async () => sent.some((m) => m.startsWith('🏁 Grup')), 8_000)
  assert.ok(sent.includes('🏁 Grup “either2” · paper\nBitti · net +$3.00 (gerçekleşen +$3.00)'), sent.join('\n---\n'))
})

console.log('insurance (IBKR adjusted stop to the fee-covered break-even) + protect others')
const insuredSpec = (name: string, extra: Record<string, unknown> = {}) => ({
  name,
  symbol: 'ABC',
  side: 'long',
  sizing: { kind: 'shares', shares: 6 },
  entry: { orderType: 'LMT', limitPrice: 99.5 },
  takeProfits: [
    { price: 104, qty: { kind: 'shares', shares: 2 } },
    { price: 106, qty: { kind: 'shares', shares: 2 } },
    { price: 109, qty: { kind: 'rest' } },
  ],
  stopLosses: [{ price: 97.2, qty: { kind: 'rest' } }],
  insurance: { on: true, level: 90, protectOthers: true }, // this user's Settings default is off
  ...extra,
})
const ibOrder = async (id: string, key: string) => book.get(await orderId(id, key))!.order
const hasEvent = async (id: string, kind: string) => (await detail(id)).events.some((e) => e.kind === kind)
await test('each lot’s stop reaches IBKR with its insurance step; IBKR firing it is reported (Telegram too)', async () => {
  await sleep(500)
  sent.length = 0
  const id = await launch(insuredSpec('ins A'))
  const w = await detail(id)
  // Break-even 99.50 + ($1 + $1.0041) / 2 sh + 1¢ → 100.52; lot 1 arms at 97.20 + 90% × 6.80 = 103.32.
  assert.deepEqual(
    w.plan.lots.map((l) => [l.insurance?.trigger, l.insurance?.be]),
    [
      [103.32, 100.52],
      [105.12, 100.52],
      [107.82, 100.52],
    ],
  )
  const sl1 = await ibOrder(id, 'L1.SL')
  assert.deepEqual([sl1.auxPrice, sl1.triggerPrice, sl1.adjustedOrderType, sl1.adjustedStopPrice], [97.2, 103.32, 'STP', 100.52])
  for (const k of ['L1.E', 'L2.E', 'L3.E']) fill(await orderId(id, k), 2, 99.5)
  await until('open', async () => (await detail(id)).status === 'open')
  // IBKR applies the adjustment: the stop becomes 100.52 without any change of ours.
  const o = book.get(await orderId(id, 'L1.SL'))!
  o.order = { ...o.order, auxPrice: 100.52 }
  emitOrder(o)
  await until('insurance event', () => hasEvent(id, 'insurance'))
  assert.equal((await detail(id)).runtime!.lots[0].stop, 100.52)
  await until('telegram', async () => sent.some((m) => m.includes('Sigorta devrede')))
  assert.ok(sent.some((m) => m.includes('🛡️ Sigorta devrede: fiyat tetik seviyesine ulaştı (103.32) — lot 1 stop 97.20 → 100.52')), sent.join('\n---\n'))
  await workers.close(USER, id)
  await closeAt(id, 100)
})
await test('a lot takes its profit → the other lots’ stops move to their break-even, below the price', async () => {
  await sleep(500)
  sent.length = 0
  calls.length = 0
  const id = await launch(insuredSpec('ins B'))
  for (const k of ['L1.E', 'L2.E', 'L3.E']) fill(await orderId(id, k), 2, 99.5)
  await until('open', async () => (await detail(id)).status === 'open')
  fill(await orderId(id, 'L1.TP'), 2, 104)
  await until('protect event', () => hasEvent(id, 'protect'))
  const l2 = await orderId(id, 'L2.SL')
  const l3 = await orderId(id, 'L3.SL')
  const moved = calls.filter((c) => c.kind === 'modify' && (c.id === l2 || c.id === l3)).map((c) => (c.detail as Partial<Order>).auxPrice)
  assert.deepEqual(moved, [100.52, 100.52])
  await until('stops confirmed', async () => (await detail(id)).orders.filter((x) => x.role === 'sl' && x.lot > 1).every((x) => x.stopPrice === 100.52))
  await until('telegram', async () => sent.some((m) => m.includes('diğerleri korumada')))
  assert.ok(sent.some((m) => m.includes('🛡️ Bir lot kâr aldı, diğerleri korumada: lot 2 stop 97.20 → 100.52, lot 3 stop 97.20 → 100.52')), sent.join('\n---\n'))
  await workers.close(USER, id)
  await closeAt(id, 104)
})
await test('protect others acts once, for the lots held when the profit was taken — a dip add bought later keeps its stop', async () => {
  await sleep(500)
  calls.length = 0
  // Lots: L1 (entry, TP1 104), L2 (entry, TP2 106), L3 (a dip add at 98.50, TP3 109).
  const id = await launch(insuredSpec('ins E', { entry: { orderType: 'LMT', limitPrice: 99.5, adds: [{ orderType: 'LMT', limitPrice: 98.5, qty: { kind: 'shares', shares: 2 } }] } }))
  for (const k of ['L1.E', 'L2.E']) fill(await orderId(id, k), 2, 99.5)
  await until('open', async () => (await detail(id)).status === 'open')
  fill(await orderId(id, 'L1.TP'), 2, 104)
  await until('L2 protected', async () => (await detail(id)).orders.find((o) => o.planKey === 'L2.SL')!.stopPrice === 100.52)
  fill(await orderId(id, 'L3.E'), 2, 98.5) // the price came back down after the profit
  await until('L3 bought', async () => (await detail(id)).runtime!.lots.find((x) => x.lot === 3)!.open === 2)
  await sleep(600)
  const l3 = await orderId(id, 'L3.SL')
  assert.equal(calls.filter((c) => c.kind === 'modify' && c.id === l3).length, 0)
  assert.equal((await ibOrder(id, 'L3.SL')).auxPrice, 97.2)
  await workers.close(USER, id)
  await closeAt(id, 99)
})
await test('a rule raising an insured stop raises IBKR’s pending insurance level with it — it can never pull the stop back', async () => {
  await sleep(500)
  calls.length = 0
  const id = await launch(insuredSpec('ins C', { rules: [{ id: 'r1', when: { on: 'fill', what: 'tp', tier: 1 }, then: [{ do: 'moveStop', to: 102 }] }] }))
  for (const k of ['L1.E', 'L2.E', 'L3.E']) fill(await orderId(id, k), 2, 99.5)
  await until('open', async () => (await detail(id)).status === 'open')
  fill(await orderId(id, 'L1.TP'), 2, 104)
  await until('r1 moved the stops', async () => (await detail(id)).orders.filter((x) => x.role === 'sl' && x.lot > 1).every((x) => x.stopPrice === 102))
  for (const key of ['L2.SL', 'L3.SL']) {
    const o = await ibOrder(id, key)
    assert.deepEqual([o.auxPrice, o.adjustedStopPrice], [102, 102], key)
  }
  await workers.close(USER, id)
  await closeAt(id, 104)
})
await test('an entry filled worse than planned raises the pending insurance level to the real break-even', async () => {
  await sleep(500)
  calls.length = 0
  // Market entry sized at the 100.20 quote → planned break-even 101.22; filled at 100.60 → 101.62.
  const id = await launch(insuredSpec('ins D', { entry: { orderType: 'MKT' } }))
  assert.equal((await ibOrder(id, 'L1.SL')).adjustedStopPrice, 101.22)
  for (const k of ['L1.E', 'L2.E', 'L3.E']) fill(await orderId(id, k), 2, 100.6)
  await until('break-even raised', async () => {
    const levels = await Promise.all(['L1.SL', 'L2.SL', 'L3.SL'].map(async (k) => (await ibOrder(id, k)).adjustedStopPrice))
    return levels.every((x) => x === 101.62)
  })
  assert.equal((await ibOrder(id, 'L1.SL')).auxPrice, 97.2) // the stop itself stays until the price gets there
  await workers.close(USER, id)
  await closeAt(id, 100.6)
})

console.log('the user’s own stall insurance: near the target too long → the target drops to the zone (the stop never moves)')
await test('the price reaches the zone, the target does not fill within the wait → the target drops to the zone', async () => {
  await sleep(500)
  sent.length = 0
  const id = await launch({ ...insuredSpec('stall A'), insurance: { on: false, stall: { on: true } } })
  const lot1 = (await detail(id)).plan.lots[0].insurance!
  // TP1 104.00 − 1σ ($0.151 from the bars) → 103.84 (rounded down, so $0.16 away): (0.16 / (0.151 · 0.2533))² → 18 bars.
  assert.deepEqual([lot1.stallZone, lot1.stallWaitMin, lot1.trigger], [103.84, 90, null])
  await openAll(id)
  quote(103.9)
  await until('clock started', () => hasEvent(id, 'stall-watch'))
  assert.equal((await ibOrder(id, 'L1.TP')).lmtPrice, 104)
  workers.__ageStall(id, 3 * 86_400_000) // three calendar days — at least one full session of trading
  await until('target lowered', async () => (await ibOrder(id, 'L1.TP')).lmtPrice === 103.84)
  await until('stall event', () => hasEvent(id, 'stall'))
  assert.equal((await ibOrder(id, 'L1.SL')).auxPrice, 97.2, 'the stop never moves')
  assert.equal((await ibOrder(id, 'L2.TP')).lmtPrice, 106, 'lot 2 has its own zone (105.84), not reached')
  await until('telegram', async () => sent.some((m) => m.includes('Hedefe yakın takıldı')))
  assert.ok(sent.some((m) => m.includes('⏳ Hedefe yakın takıldı: 90 işlem dakikasında hedef dolmadı — lot 1 hedef 104.00 → 103.84')), sent.join('\n---\n'))
  await workers.close(USER, id)
  await closeAt(id, 103.9)
})

console.log('changes to a running worker (change cards → IBKR)')
const live6 = (name: string, over: Record<string, unknown> = {}) => ({ ...insuredSpec(name), insurance: { on: false }, ...over })
async function reviseAndApprove(id: string, spec: unknown) {
  const d = await workers.draft(USER, spec, { revises: id })
  if (!d.ok) throw new Error(d.errors.join('; '))
  const a = await workers.approve(USER, d.worker.id, d.worker.planHash)
  if (!a.ok) throw new Error(a.error)
  return a.worker
}
async function openAll(id: string, px = 99.5) {
  for (const k of ['L1.E', 'L2.E', 'L3.E']) fill(await orderId(id, k), 2, px)
  await until('open', async () => (await detail(id)).status === 'open')
}
await test('stop and a target change in place (IBKR modify); the worker becomes v2 and says so on Telegram', async () => {
  await sleep(500)
  sent.length = 0
  const id = await launch(live6('chg A'))
  await openAll(id)
  await until('entry message', async () => sent.some((m) => m.startsWith('🟢 chg A'))) // the fills' batch goes first
  calls.length = 0
  const spec = live6('chg A', { stopLosses: [{ price: 98, qty: { kind: 'rest' } }], takeProfits: [{ price: 104, qty: { kind: 'shares', shares: 2 } }, { price: 105.5, qty: { kind: 'shares', shares: 2 } }, { price: 109, qty: { kind: 'rest' } }] })
  const card = await reviseAndApprove(id, spec)
  assert.equal(card.status, 'applied')
  await until('stops at 98', async () => (await detail(id)).orders.filter((o) => o.role === 'sl').every((o) => o.stopPrice === 98))
  assert.equal((await ibOrder(id, 'L2.TP')).lmtPrice, 105.5)
  const w = await detail(id)
  assert.equal(w.version, 2)
  assert.equal(w.spec.stopLosses[0].price, 98)
  assert.ok(calls.every((c) => c.kind === 'modify'), 'only modifications — nothing cancelled or placed')
  await until('telegram', async () => sent.some((m) => m.includes('Değişiklik onaylandı (v2)')))
  const m = sent.find((x) => x.includes('Değişiklik onaylandı (v2)'))!
  assert.ok(m.startsWith('✏️ chg A') && m.includes('• Lot 1 stop 97.20 → 98.00') && m.includes('• Lot 2 hedef 106.00 → 105.50'), m)
  await workers.close(USER, id)
  await closeAt(id, 100)
})
await test('the last target removed: that lot’s exits are cancelled, then a fresh stop alone (never unprotected for long)', async () => {
  await sleep(500)
  const id = await launch(live6('chg B'))
  await openAll(id)
  calls.length = 0
  await reviseAndApprove(id, live6('chg B', { takeProfits: [{ price: 104, qty: { kind: 'shares', shares: 2 } }, { price: 106, qty: { kind: 'shares', shares: 2 } }] }))
  await until('fresh stop for lot 3', async () => (await detail(id)).orders.some((o) => o.lot === 3 && o.role === 'sl' && o.planKey === 'L3.SL.k1' && o.status !== 'Cancelled'))
  const lot3 = (await detail(id)).orders.filter((o) => o.lot === 3 && !['Cancelled', 'Filled'].includes(o.status))
  assert.deepEqual(
    lot3.map((o) => [o.role, o.stopPrice, o.quantity]),
    [['sl', 97.2, 2]],
  )
  const cancelled = calls.filter((c) => c.kind === 'cancel').map((c) => c.id)
  assert.equal(cancelled.length, 2) // the old TP and SL of lot 3
  await workers.close(USER, id)
  await closeAt(id, 100)
})
await test('an entry not bought yet moves in place', async () => {
  await sleep(500)
  const id = await launch(live6('chg C'))
  calls.length = 0
  await reviseAndApprove(id, live6('chg C', { entry: { orderType: 'LMT', limitPrice: 99.2 } }))
  await until('entries at 99.20', async () => (await Promise.all(['L1.E', 'L2.E', 'L3.E'].map((k) => ibOrder(id, k)))).every((o) => o.lmtPrice === 99.2))
  assert.equal(calls.filter((c) => c.kind === 'modify').length, 3)
  await workers.close(USER, id)
  await until('cancelled', async () => (await detail(id)).status === 'cancelled')
})
await test('nothing bought and the lots change: old brackets cancelled first, then the new plan placed — the worker never ends in between', async () => {
  await sleep(500)
  const id = await launch(live6('chg D'))
  const before = (await detail(id)).orders.length
  await reviseAndApprove(id, live6('chg D', { sizing: { kind: 'shares', shares: 9 }, takeProfits: [{ price: 104, qty: { kind: 'shares', shares: 3 } }, { price: 106, qty: { kind: 'shares', shares: 3 } }, { price: 109, qty: { kind: 'rest' } }] }))
  await until('new brackets', async () => (await detail(id)).orders.filter((o) => o.planKey.endsWith('.v2')).length === 9)
  const w = await detail(id)
  assert.equal(w.status, 'working')
  assert.equal(w.orders.length, before + 9)
  assert.ok(w.orders.filter((o) => !o.planKey.endsWith('.v2')).every((o) => o.status === 'Cancelled'))
  assert.deepEqual(
    w.orders.filter((o) => o.planKey.endsWith('.v2') && o.role === 'entry').map((o) => o.quantity),
    [3, 3, 3],
  )
  fill(await orderId(id, 'L1.E.v2'), 3, 99.5)
  await until('open on the new plan', async () => (await detail(id)).status === 'open')
  await workers.close(USER, id)
  await closeAt(id, 100)
})
await test('after a fill a different split is refused; a card drawn before a fill is refused after it', async () => {
  await sleep(500)
  const id = await launch(live6('chg E'))
  await openAll(id)
  const split = await workers.draft(USER, live6('chg E', { sizing: { kind: 'shares', shares: 9 } }), { revises: id })
  assert.ok(!split.ok && split.errors[0].includes('splits the shares into different lots'))
  const d = await workers.draft(USER, live6('chg E', { stopLosses: [{ price: 98, qty: { kind: 'rest' } }] }), { revises: id })
  assert.ok(d.ok)
  if (!d.ok) return
  fill(await orderId(id, 'L1.TP'), 2, 104) // lot 1 closes after the card was drawn
  await until('lot 1 closed', async () => (await detail(id)).runtime!.lots[0].open === 0)
  const a = await workers.approve(USER, d.worker.id, d.worker.planHash)
  assert.ok(!a.ok && a.error.includes('changed since this card'), JSON.stringify(a))
  assert.equal((await ibOrder(id, 'L2.SL')).auxPrice, 97.2)
  await workers.close(USER, id)
  await closeAt(id, 104)
})
await test('insurance 90% → 95%: IBKR takes the new trigger on the live stops', async () => {
  await sleep(500)
  const id = await launch({ ...insuredSpec('chg F'), insurance: { on: true, level: 90, protectOthers: false } })
  await openAll(id)
  assert.equal((await ibOrder(id, 'L1.SL')).triggerPrice, 103.32)
  await reviseAndApprove(id, { ...insuredSpec('chg F'), insurance: { on: true, level: 95, protectOthers: false } })
  await until('new trigger', async () => (await ibOrder(id, 'L1.SL')).triggerPrice === 103.66)
  const o = await ibOrder(id, 'L1.SL')
  assert.deepEqual([o.auxPrice, o.adjustedStopPrice], [97.2, 100.52])
  assert.equal((await detail(id)).plan.insurance!.level, 95)
  await workers.close(USER, id)
  await closeAt(id, 100)
})


console.log('buy zone (alım aralığı): live watching, gates, re-arming — Faz 6C')
workers.__setMarketClock({ phase: 'rth', sinceOpenMin: 60, toCloseMin: 300 })
workers.__setTimings({ replaceMs: 0, repriceMs: 0, trailMs: 0 })
const zoneWorker = (name: string, band: Record<string, unknown> = {}, over: Record<string, unknown> = {}) => ({
  ...live6(name),
  entry: { orderType: 'LMT', band: { min: 99.8, max: 100.5, invalid: 99, chase: 101, below: 'notify', above: 'wait', ...band } },
  ...over,
})
const zoneEntries = async (id: string) => (await detail(id)).orders.filter((o) => o.role === 'entry')
const liveEntries = async (id: string) => (await zoneEntries(id)).filter((o) => !['Cancelled', 'ApiCancelled', 'Inactive', 'Filled'].includes(o.status))
await test('nothing goes to IBKR until the price is inside; then the brackets at ask + margin, capped at the zone, DAY', async () => {
  await sleep(3_500)
  sent.length = 0
  const id = await launch(zoneWorker('zone A'))
  let w = await detail(id)
  assert.equal(w.status, 'working')
  assert.equal(w.orders.length, 0)
  await until('activation message', async () => sent.some((m) => m.startsWith('🚀 zone A')))
  assert.ok(sent.some((m) => m.includes('Alım bölgesi izleniyor: ALIŞ 6 ABC · 99.80–100.50 · 3 seans')), sent.join('\n---\n'))
  quote(100.9) // over the zone, under the no-chase level: wait
  await sleep(600)
  assert.equal((await zoneEntries(id)).length, 0)
  quote(100.3)
  await until('brackets placed', async () => (await zoneEntries(id)).length === 3)
  w = await detail(id)
  const e1 = w.orders.find((o) => o.planKey === 'L1.E.b1')!
  assert.equal(e1.limitPrice, 100.36) // ask 100.31 + ⅓σ 0.05
  assert.equal(book.get(e1.orderId)!.order.tif, 'DAY')
  assert.equal(w.orders.length, 9) // 3 brackets
  await until('telegram', async () => sent.some((m) => m.includes('Fiyat alım bölgesinde')))
  assert.ok(sent.some((m) => m.includes('🎯 Fiyat alım bölgesinde (100.30): emirler IBKR’da — ALIŞ 6 ABC limit 100.36 (bölge 99.80–100.50)')), sent.join('\n---\n'))
  await workers.close(USER, id)
  await until('cancelled', async () => (await detail(id)).status === 'cancelled')
})
await test('under the zone the orders are pulled (told once); back inside they are placed again (.b2)', async () => {
  await sleep(500)
  sent.length = 0
  const id = await launch(zoneWorker('zone B'))
  quote(100.2)
  await until('placed', async () => (await liveEntries(id)).length === 3)
  quote(99.7)
  await until('pulled', async () => (await liveEntries(id)).length === 0)
  quote(99.6)
  await until('telegram', async () => sent.some((m) => m.includes('alım bölgesinin altında')))
  await sleep(700)
  assert.equal(sent.filter((m) => m.includes('alım bölgesinin altında')).length, 1, 'told once a day')
  assert.ok(sent.some((m) => m.includes('↘️ Fiyat alım bölgesinin altında (99.70 < 99.80) — almıyorum, bölgeye dönmesini bekliyorum')), sent.join('\n---\n'))
  quote(100.1)
  await until('placed again', async () => (await liveEntries(id)).map((o) => o.planKey).join() === 'L1.E.b2,L2.E.b2,L3.E.b2')
  for (const k of ['L1.E.b2', 'L2.E.b2', 'L3.E.b2']) fill(await orderId(id, k), 2, 100.16)
  await until('open', async () => (await detail(id)).status === 'open')
  await until('zone done', async () => (await detail(id)).runtime!.band?.ended?.reason === 'filled')
  assert.equal((await detail(id)).orders.find((o) => o.planKey === 'L1.SL.b2')!.stopPrice, 97.2)
  await workers.close(USER, id)
  await closeAt(id, 100.2)
})
await test('the thesis level cancels for good: Telegram gives the reason and a re-plan link', async () => {
  await sleep(3_500)
  sent.length = 0
  const id = await launch(zoneWorker('zone C'))
  quote(100.2)
  await until('placed', async () => (await liveEntries(id)).length === 3)
  quote(98.9)
  await until('cancelled', async () => (await detail(id)).status === 'cancelled')
  const w = await detail(id)
  assert.equal(w.error, 'Buy zone: ABC traded at 98.90, through the thesis level 99.00')
  await until('telegram', async () => sent.some((m) => m.startsWith('⛔ zone C')), 8_000)
  const m = sent.find((x) => x.startsWith('⛔ zone C'))!
  assert.ok(m.includes('⛔ Giriş iptal: fiyat tez seviyesini geçti (98.90, seviye 99.00)') && m.includes('Dolum olmadan bitti.') && m.includes(`🔁 Yeniden planla: ${APP_URL}/w/${id}`), m)
})
await test('the no-chase level: a session that reaches it buys nothing more that day, even back inside; the next session re-arms', async () => {
  await sleep(3_500)
  sent.length = 0
  const id = await launch(zoneWorker('zone D'))
  quote(100.2)
  await until('placed', async () => (await liveEntries(id)).length === 3)
  quote(101.1)
  await until('pulled on the chase', async () => (await liveEntries(id)).length === 0)
  await until('telegram', async () => sent.some((m) => m.includes('kovalama sınırına')))
  assert.ok(sent.some((m) => m.includes('↗️ Fiyat 101.10 — kovalama sınırına (101.00) ulaştı: bugün almıyorum, yarın aynı bölge yeniden kurulur')), sent.join('\n---\n'))
  quote(100.2)
  await sleep(800)
  assert.equal((await liveEntries(id)).length, 0, 'nothing more today')
  workers.__bandPatch(id, { skipDay: '2000-01-01' }) // the next session
  quote(100.25)
  await until('re-armed', async () => (await liveEntries(id)).length === 3)
  await workers.close(USER, id)
  await until('cancelled', async () => (await detail(id)).status === 'cancelled')
})
await test('a lot bought in part keeps its share when the price leaves; only the untouched lots are placed again', async () => {
  await sleep(500)
  const id = await launch(zoneWorker('zone E'))
  quote(100.2)
  await until('placed', async () => (await liveEntries(id)).length === 3)
  fill(await orderId(id, 'L1.E.b1'), 1, 100.2)
  await until('open', async () => (await detail(id)).status === 'open')
  quote(99.7)
  await until('pulled', async () => (await liveEntries(id)).length === 0)
  quote(100.3)
  await until('placed again', async () => (await liveEntries(id)).length === 2)
  const w = await detail(id)
  assert.deepEqual((await liveEntries(id)).map((o) => o.planKey), ['L2.E.b2', 'L3.E.b2'])
  assert.equal(w.runtime!.lots[0].open, 1)
  assert.ok(w.runtime!.lots[0].entryDone)
  assert.ok(w.orders.some((o) => o.planKey === 'L1.SL.b1' && !['Cancelled', 'Filled'].includes(o.status)), 'the bought share keeps its stop')
  await workers.close(USER, id)
  await closeAt(id, 100.3)
})
await test('the window ends without a buy: cancelled, with the reason', async () => {
  await sleep(500)
  const id = await launch(zoneWorker('zone F'))
  quote(100.9)
  await sleep(500)
  workers.__expireBand(id)
  quote(100.95)
  await until('cancelled', async () => (await detail(id)).status === 'cancelled')
  assert.equal((await detail(id)).error, 'Buy zone: its window ended (3 sessions) without a buy')
})
await test('the pre-market gate: the last pre-market trade under the zone pauses it; Resume lets it buy', async () => {
  await sleep(3_500)
  sent.length = 0
  workers.__setMarketClock({ phase: 'pre', sinceOpenMin: -30, toCloseMin: 420 })
  const id = await launch(zoneWorker('zone G', { premarket: true, below: 'pause' }))
  workers.__premarketPrint(id, 99.5)
  quote(99.5)
  await sleep(500)
  assert.equal((await zoneEntries(id)).length, 0, 'no orders before the open')
  workers.__setMarketClock({ phase: 'rth', sinceOpenMin: 1, toCloseMin: 389 })
  quote(100.2) // inside at the open — but the gate saw 99.50 pre-market
  await until('paused', async () => /^Buy zone paused/.test((await detail(id)).runtime!.attention ?? ''))
  await until('telegram', async () => sent.some((m) => m.includes('alım bölgesi duraklatıldı')))
  assert.equal((await zoneEntries(id)).length, 0)
  assert.ok((await workers.resume(USER, id)).ok)
  quote(100.2)
  await until('placed after resume', async () => (await liveEntries(id)).length === 3)
  workers.__setMarketClock({ phase: 'rth', sinceOpenMin: 60, toCloseMin: 300 })
  await workers.close(USER, id)
  await until('cancelled', async () => (await detail(id)).status === 'cancelled')
})
await test('after the close with no buy that day: one short note with the sessions left', async () => {
  await sleep(3_500)
  sent.length = 0
  const id = await launch(zoneWorker('zone H'))
  quote(100.9)
  await sleep(1_300) // the zone must be older than a minute for the note; age it
  workers.__bandPatch(id, { since: Date.now() - 120_000 })
  workers.__setMarketClock({ phase: 'post', sinceOpenMin: 400, toCloseMin: -10 })
  quote(100.9)
  await until('note', async () => (await detail(id)).events.some((e) => e.kind === 'band-day'))
  await until('telegram', async () => sent.some((m) => m.includes('Bugün alım olmadı')))
  assert.ok(sent.some((m) => /🌙 Bugün alım olmadı \(son 100\.90, bölge 99\.80–100\.50\) — (\d seans kaldı|süre açık)/.test(m)), sent.join('\n---\n'))
  workers.__setMarketClock({ phase: 'rth', sinceOpenMin: 60, toCloseMin: 300 })
  await workers.close(USER, id)
  await until('cancelled', async () => (await detail(id)).status === 'cancelled')
})
await test('a change card moves the zone: working orders are pulled and placed again at the new top', async () => {
  await sleep(500)
  const id = await launch(zoneWorker('zone I'))
  quote(100.45)
  await until('placed', async () => (await liveEntries(id)).length === 3)
  assert.equal((await liveEntries(id))[0].limitPrice, 100.5) // capped at the top
  await reviseAndApprove(id, zoneWorker('zone I', { max: 100.8 }))
  quote(100.46)
  await until('placed again under the new top', async () => {
    const e = await liveEntries(id)
    return e.length === 3 && e.every((o) => o.planKey.endsWith('.b2') && o.limitPrice === 100.52)
  })
  assert.equal((await detail(id)).version, 2)
  await workers.close(USER, id)
  await until('cancelled', async () => (await detail(id)).status === 'cancelled')
})

console.log('thesis rules: expression stops, trail from a rule, pause')
await test('a rule moves the stops to 1% under the price (worked out when it fires, never through the price)', async () => {
  await sleep(500)
  calls.length = 0
  const id = await launch(live6('expr A', { rules: [{ id: 'x', when: { on: 'price', op: '>=', value: 101 }, then: [{ do: 'moveStop', to: { of: { kind: 'price' }, offset: { pct: -1 } } }] }] }))
  await openAll(id)
  quote(101.5)
  await until('stops moved', async () => (await detail(id)).orders.filter((o) => o.role === 'sl').every((o) => o.stopPrice === 100.48))
  assert.ok((await detail(id)).events.some((e) => e.message.includes('price − 1% = 100.48')))
  await workers.close(USER, id)
  await closeAt(id, 101.5)
})
await test('after TP1 a rule starts trailing the other lots $1.00 behind the best price', async () => {
  await sleep(500)
  const id = await launch(live6('trail A', { rules: [{ id: 't', when: { on: 'fill', what: 'tp', tier: 1 }, then: [{ do: 'trail', usd: 1 }] }] }))
  await openAll(id)
  quote(104)
  fill(await orderId(id, 'L1.TP'), 2, 104)
  await until('trailing at 103', async () => (await Promise.all(['L2.SL', 'L3.SL'].map((k) => ibOrder(id, k)))).every((o) => o.auxPrice === 103))
  quote(104.8)
  await until('trailing at 103.80', async () => (await Promise.all(['L2.SL', 'L3.SL'].map((k) => ibOrder(id, k)))).every((o) => o.auxPrice === 103.8))
  quote(104.2) // a pullback never loosens
  await sleep(500)
  assert.ok((await Promise.all(['L2.SL', 'L3.SL'].map((k) => ibOrder(id, k)))).every((o) => o.auxPrice === 103.8))
  await workers.close(USER, id)
  await closeAt(id, 104.2)
})
await test('a checkpoint pauses the worker and says so at once; resume clears it', async () => {
  await sleep(3_500)
  sent.length = 0
  const id = await launch(live6('pause A', { rules: [{ id: 'cp', when: { on: 'price', op: '>=', value: 101 }, then: [{ do: 'pause', message: 'Tez yavaş — konuşalım' }] }] }))
  await openAll(id)
  quote(101.2)
  await until('paused', async () => (await detail(id)).runtime!.attention === 'Paused by rule cp: Tez yavaş — konuşalım')
  await until('telegram', async () => sent.some((m) => m.startsWith('⏸️ pause A')))
  assert.ok(sent.some((m) => m.includes('kontrol noktası, worker duraklatıldı\nTez yavaş — konuşalım')), sent.join('\n---\n'))
  assert.ok((await workers.resume(USER, id)).ok)
  assert.equal((await detail(id)).runtime!.attention, null)
  await workers.close(USER, id)
  await closeAt(id, 101.2)
})

console.log('from the research: stop trigger method, daily check + closing auction, halts, bounce entry')
workers.__setMarketClock({ phase: 'rth', sinceOpenMin: 60, toCloseMin: 300 })
await test('a double-last stop reaches IBKR with triggerMethod 3 (and keeps it when re-protected)', async () => {
  await sleep(500)
  const id = await launch(live6('trig A', { stopLosses: [{ price: 97.2, qty: { kind: 'rest' }, trigger: 'doubleLast' }] }))
  assert.equal((await ibOrder(id, 'L1.SL')).triggerMethod, 3)
  assert.equal((await ibOrder(id, 'L1.TP')).triggerMethod, undefined)
  await openAll(id)
  const sl = book.get(await orderId(id, 'L2.SL'))!
  sl.status = 'Cancelled' // lost at IBKR
  emitOrder(sl)
  await until('re-protected', async () => (await detail(id)).orders.some((o) => o.planKey === 'L2.SL.r1'), 12_000)
  assert.equal((await ibOrder(id, 'L2.SL.r1')).triggerMethod, 3)
  await workers.close(USER, id)
  await closeAt(id, 100)
})
await test('judged at 15:45: under the support it sells in the closing auction (market-on-close)', async () => {
  await sleep(500)
  workers.__setMarketClock({ phase: 'rth', sinceOpenMin: 376, toCloseMin: 14 }) // 15:46 ET
  const id = await launch(live6('eod A', { rules: [{ id: 'eod', when: { on: 'daily', at: '15:45' }, if: [{ kind: 'price', op: '<=', value: 99 }], then: [{ do: 'close', auction: true }] }] }))
  await openAll(id)
  quote(99.4)
  await sleep(800)
  assert.ok(!(await detail(id)).runtime!.firedRules.includes('eod'), 'above the support: nothing')
  quote(98.9)
  await until('closing order', async () => (await detail(id)).orders.some((o) => o.role === 'close'))
  const x = (await detail(id)).orders.find((o) => o.role === 'close')!
  assert.equal(x.orderType, 'MOC')
  assert.equal(book.get(x.orderId)!.order.orderType, 'MOC')
  fill(x.orderId, x.quantity, 98.7)
  await until('done', async () => (await detail(id)).status === 'done')
  workers.__setMarketClock({ phase: 'rth', sinceOpenMin: 60, toCloseMin: 300 })
})
const haltQuote = (last: number, halted: boolean) => {
  for (const [l, sym] of quoteListeners) if (sym === 'ABC') l({ last, bid: last - 0.01, ask: last + 0.01, close: 100, mode: 'delayed', at: Date.now(), error: null, halted })
}
await test('a trading halt pulls the zone’s orders and holds them until trading resumes (Telegram both ways)', async () => {
  await sleep(3_500)
  sent.length = 0
  const id = await launch(zoneWorker('halt A'))
  quote(100.2)
  await until('placed', async () => (await liveEntries(id)).length === 3)
  haltQuote(100.2, true)
  await until('pulled on the halt', async () => (await liveEntries(id)).length === 0)
  await until('telegram', async () => sent.some((m) => m.includes('işlem durduruldu (halt)')))
  haltQuote(100.2, true)
  await sleep(600)
  assert.equal((await liveEntries(id)).length, 0)
  haltQuote(100.25, false)
  await until('telegram resumed', async () => sent.some((m) => m.includes('işlem yeniden başladı')))
  await sleep(600)
  assert.equal((await liveEntries(id)).length, 0, 'waits a minute after the reopening')
  await workers.close(USER, id)
  await until('cancelled', async () => (await detail(id)).status === 'cancelled')
})
await test('the bounce entry doesn’t catch a falling price: it buys once the price is back up $0.30 from the low', async () => {
  await sleep(500)
  const id = await launch(zoneWorker('bounce A', { bounce: { usd: 0.3 } }))
  quote(100.4)
  await sleep(500)
  quote(100.0) // falling inside the zone: the low is 100.00
  await sleep(500)
  quote(100.2)
  await sleep(700)
  assert.equal((await liveEntries(id)).length, 0, 'no bounce yet')
  assert.equal((await detail(id)).runtime!.band!.ext!.px, 100)
  quote(100.31)
  await until('bought on the bounce', async () => (await liveEntries(id)).length === 3)
  await workers.close(USER, id)
  await until('cancelled', async () => (await detail(id)).status === 'cancelled')
})
workers.__setMarketClock(null)


console.log('stock profile (Faz 6D)')
await test('a draft carries its basis from the stock’s IBKR bars; stock_profile reads the same profile', async () => {
  const d = await workers.draft(USER, reference('basis A'))
  assert.ok(d.ok, !d.ok ? d.errors.join('; ') : '')
  if (!d.ok) return
  const b = d.worker.summary.basis!
  assert.ok(b.lines[0].startsWith('ATR 14 $'), b.lines[0])
  assert.ok(b.lines.some((x) => x.startsWith('TP1 104.00 —')) && b.lines.some((x) => x.startsWith('SL1 97.20 —')), b.lines.join(' | '))
  assert.ok(await workers.reject(USER, d.worker.id))
  const p = await workers.stockProfile(USER, 'abc')
  assert.ok(p.ok && p.profile.levels.length > 3 && p.profile.atr14 != null && p.profile.decline != null, p.ok ? JSON.stringify(p.profile.decline) : p.error)
})


console.log('trade journal (Faz 6E)')
await test('every worker that bought is a trade: the reference ladder’s lots exit at TP1 and at the raised stop (+19.00)', async () => {
  const j = await journal(USER)
  const a = j.trades.find((t) => t.name === 'A')!
  assert.ok(a, 'the reference trade is in the journal')
  assert.deepEqual(
    a.lots.map((l) => l.exits.map((x) => `${x.kind} ${x.shares} @ ${x.price}`).join(', ')),
    ['target 2 @ 104', 'raisedStop 1 @ 102', 'raisedStop 1 @ 102', 'raisedStop 2 @ 102'],
  )
  assert.equal(a.net, 19)
  assert.ok(a.closedAt != null && a.r != null)
  assert.ok(j.stats.trades >= 10 && j.stats.closed > 0)
  assert.ok(!j.trades.some((t) => t.name.startsWith('zone F')), 'a zone that never bought is not a trade')
})


console.log('no-stop mode (Faz 6F)')
const noStopWorker = (name: string, over: Record<string, unknown> = {}) => ({ ...live6(name), stopLosses: [], noStop: true, ...over })
await test('a no-stop worker: entries and targets only; bought shares are not “re-protected”; a rule places a stop later (OCA with the target)', async () => {
  await sleep(500)
  calls.length = 0
  const id = await launch(noStopWorker('nostop A', { rules: [{ id: 'peak', when: { on: 'price', op: '>=', value: 102 }, then: [{ do: 'moveStop', to: 100.5 }] }] }))
  const w = await detail(id)
  assert.deepEqual(w.orders.map((o) => o.role), ['entry', 'tp', 'entry', 'tp', 'entry', 'tp'])
  await openAll(id)
  await sleep(4_000) // longer than the unprotected grace
  assert.ok(!(await detail(id)).orders.some((o) => o.planKey.includes('.r')), 'no re-protection: no stop is the user’s choice')
  quote(102.3)
  await until('stops placed', async () => (await detail(id)).orders.filter((o) => o.role === 'sl' && !['Cancelled', 'Filled'].includes(o.status)).length === 3)
  const d = await detail(id)
  const sl1 = d.orders.find((o) => o.planKey === 'L1.SL.k1')!
  const tp1 = d.orders.find((o) => o.planKey === 'L1.TP.k1')!
  assert.deepEqual([sl1.stopPrice, sl1.quantity, tp1.limitPrice], [100.5, 2, 104])
  const ocas = calls.filter((c) => c.kind === 'submit' && (c.id === sl1.orderId || c.id === tp1.orderId)).map((c) => (c.detail as { oca?: string }).oca)
  assert.ok(ocas.length === 2 && ocas[0] === ocas[1], 'the new stop and the target share one OCA group')
  await workers.close(USER, id)
  await closeAt(id, 102.3)
})
await test('the no-stop cap is always on: a trade over it can’t be approved (even with the risk limits off)', async () => {
  await sleep(500)
  const d = await workers.draft(USER, noStopWorker('nostop B', { sizing: { kind: 'shares', shares: 12 } })) // ≈ $1,194 > $750
  assert.ok(d.ok, !d.ok ? d.errors.join('; ') : '')
  if (!d.ok) return
  const row = d.worker.checks.find((c) => c.id === 'noStopCap')!
  assert.ok(row && !row.ok && row.detail.includes('cap $750.00'), JSON.stringify(row))
  const a = await workers.approve(USER, d.worker.id, d.worker.planHash)
  assert.ok(!a.ok && a.error.includes('No-stop cap'), JSON.stringify(a))
  assert.ok(await workers.reject(USER, d.worker.id))
})


console.log('AI callbacks (Faz 6G) — a fake AI run stands in for Grok')
// The fake AI: reads the worker and proposes its stop at 99.00 through a change card, as the real one would with worker_draft.
const aiCalls: { prompt: string; chatId: string; history: number }[] = []
workerCallbacks.__setTransport({
  send: async (_u, text) => void sent.push(text),
  runner: async (o) => {
    aiCalls.push({ prompt: o.prompt, chatId: o.chatId, history: o.history.length })
    const w = (await workers.detail(USER, o.workerId))!
    const d = await workers.draft(USER, { ...w.spec, stopLosses: [{ price: 99, qty: { kind: 'rest' } }] }, { revises: o.workerId })
    return { id: `m_${Date.now()}`, chatId: o.chatId, role: 'assistant', content: d.ok ? 'Haber yok, alıcılar 101’i tuttu. Stopu 99’a çekmeyi öneriyorum.' : `Kart çizilemedi: ${!d.ok ? d.errors[0] : ''}`, createdAt: Date.now() }
  },
})
workerCallbacks.start()
await test('an askAI rule calls the AI back in the worker’s chat; its change card reaches Telegram with the approve link', async () => {
  await sleep(3_500)
  sent.length = 0
  aiCalls.length = 0
  const id = await launch(live6('cb A', { rules: [{ id: 'ask', when: { on: 'price', op: '>=', value: 101 }, then: [{ do: 'askAI', message: 'Fiyat 101’i geçti — stopu yükseltelim mi?' }] }] }))
  await openAll(id)
  quote(101.2)
  await until('telegram', async () => sent.some((m) => m.startsWith('🤖 cb A')), 15_000)
  const m = sent.find((x) => x.startsWith('🤖 cb A'))!
  assert.ok(m.includes('the AI was asked: Fiyat 101’i geçti') && m.includes('Stopu 99’a çekmeyi öneriyorum'), m)
  const card = /\/w\/(w_[A-Za-z0-9_-]+)/.exec(m.split('approve or reject: ')[1] ?? '')?.[1]
  assert.ok(card, 'the message links the change card')
  const c = await detail(card!)
  assert.equal(c.revises, id)
  assert.ok(c.summary.revision!.ops.some((op) => op.kind === 'stop' && op.to === 99))
  assert.equal(aiCalls.length, 1)
  assert.ok(aiCalls[0].prompt.includes(`revises = "${id}"`) && aiCalls[0].prompt.includes('"exit_now"'))
  const msgs = (await pool.query(`SELECT role, content FROM messages WHERE chat_id = $1 ORDER BY created_at`, [aiCalls[0].chatId])).rows
  assert.deepEqual(msgs.map((r) => r.role), ['user', 'assistant'])
  assert.ok(String(msgs[0].content).startsWith(`🔔 A worker called back (${id})`))
  assert.equal((await ibOrder(id, 'L1.SL')).auxPrice, 97.2, 'nothing changed before approval')
  const a = await workers.approve(USER, card!, c.planHash)
  assert.ok(a.ok, !a.ok ? a.error : '')
  await until('stops at 99 after approval', async () => (await detail(id)).orders.filter((o) => o.role === 'sl').every((o) => o.stopPrice === 99))
  await workers.close(USER, id)
  await closeAt(id, 101.2)
})
await test('a stop move with confirm becomes a change card first (Telegram asks); nothing moves until it is approved', async () => {
  await sleep(3_500)
  sent.length = 0
  const id = await launch(live6('cb B', { rules: [{ id: 'r1', when: { on: 'fill', what: 'tp', tier: 1 }, then: [{ do: 'moveStop', to: 102, confirm: true }] }] }))
  await openAll(id)
  quote(104)
  fill(await orderId(id, 'L1.TP'), 2, 104)
  await until('telegram asks', async () => sent.some((m) => m.includes('onayını bekleyen değişiklik')), 15_000)
  const m = sent.find((x) => x.includes('onayını bekleyen değişiklik'))!
  assert.ok(m.includes('Rule r1 asks you to approve: stops → 102.00'), m)
  const card = /\/w\/(w_[A-Za-z0-9_-]+)/.exec(m)![1]
  assert.equal((await ibOrder(id, 'L2.SL')).auxPrice, 97.2, 'not moved yet')
  const c = await detail(card)
  assert.ok((await workers.approve(USER, card, c.planHash)).ok)
  await until('moved after approval', async () => (await Promise.all(['L2.SL', 'L3.SL'].map((k) => ibOrder(id, k)))).every((o) => o.auxPrice === 102))
  await workers.close(USER, id)
  await closeAt(id, 104)
})
await test('with a session-end review the AI is called once after the close (and not again the same day)', async () => {
  await sleep(3_500)
  sent.length = 0
  aiCalls.length = 0
  const id = await launch(live6('cb C', { review: { sessionEnd: true } }))
  await openAll(id)
  workers.__setMarketClock({ phase: 'post', sinceOpenMin: 400, toCloseMin: -10 })
  await sleep(1_500) // activated within the last minute: not reviewed yet
  assert.equal(aiCalls.length, 0)
  workers.__ageActivation(id, 120_000)
  await until('reviewed', async () => sent.some((m) => m.startsWith('🤖 cb C') && m.includes('the review at the close')), 15_000)
  await sleep(1_500)
  assert.equal(aiCalls.length, 1, 'once a day')
  workers.__setMarketClock({ phase: 'rth', sinceOpenMin: 60, toCloseMin: 300 })
  await workers.close(USER, id)
  await closeAt(id, 100)
})
workers.__setMarketClock(null)

console.log(`\n${passed} passed${process.exitCode ? ', some FAILED' : ''}`)
await cleanup()
process.exit(process.exitCode ?? 0)

// keep EventEmitter import meaningful for type-only builds
void EventEmitter
