/**
 * The Robinhood broker (synthetic order book) against a fake Robinhood — no network, real Postgres.
 * The fake takes Robinhood's four order types only, holds shares per sell order, fills on its price.
 * Run: pnpm robinhood:test:broker
 */
import assert from 'node:assert/strict'
import type { Contract, Order } from '@stoqey/ib'
import { initDb } from '../server/db'
import { pool } from '../server/lib/pg'
import { __setRobinhoodCall, __setRobinhoodClock, __setRobinhoodTimings, RH_ORDER_ID_FLOOR, rhConId, robinhoodOf } from '../server/lib/robinhood/broker'
import type { ExecEvent, LiveOrder } from '../server/lib/ibkr/client'

let passed = 0
async function test(name: string, fn: () => Promise<void> | void) {
  try {
    await reset()
    await fn()
    passed++
    console.log(`  ✓ ${name}`)
  } catch (e) {
    console.error(`  ✗ ${name}\n    ${e instanceof Error ? e.stack?.split('\n').slice(0, 4).join('\n    ') : e}`)
    process.exitCode = 1
  }
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const USER = 'rh-broker-test'
const robinhood = robinhoodOf(USER)
const ACCT = 'AGENT001'

/* ── fake Robinhood ──────────────────────────────────────────────────── */

interface FakeOrder {
  id: string
  ref_id: string
  symbol: string
  side: 'buy' | 'sell'
  kind: string
  quantity: number
  cum: number
  price: number | null
  stop_price: number | null
  state: string
  time_in_force: string
  market_hours: string
  executions: { id: string; price: string; quantity: string; timestamp: string; fees: string }[]
  reject_reason: string
}
const fx = {
  orders: new Map<string, FakeOrder>(),
  byRef: new Map<string, string>(),
  shares: 0,
  cash: 100_000,
  last: 100,
  bid: 99.99,
  ask: 100.01,
  seq: 0,
  placed: [] as string[],
  cancelled: [] as string[],
  rejectNext: null as string | null,
  dropNext: 0,
}
const open = (o: FakeOrder) => ['queued', 'confirmed', 'partially_filled'].includes(o.state)
const wire = (o: FakeOrder) => ({
  id: o.id, ref_id: o.ref_id, symbol: o.symbol, side: o.side, type: o.kind.includes('limit') ? 'limit' : 'market', state: o.state,
  quantity: String(o.quantity), cumulative_quantity: String(o.cum), price: o.price == null ? null : String(o.price), stop_price: o.stop_price == null ? null : String(o.stop_price),
  average_price: o.cum ? String(o.executions.reduce((a, e) => a + Number(e.price) * Number(e.quantity), 0) / o.cum) : null, fees: '0.01',
  time_in_force: o.time_in_force, market_hours: o.market_hours, trigger: o.kind.startsWith('stop') ? 'stop' : 'immediate', executions: o.executions, reject_reason: o.reject_reason,
})
function fill(o: FakeOrder, qty: number, price: number) {
  o.cum += qty
  o.executions.push({ id: `x${++fx.seq}`, price: String(price), quantity: String(qty), timestamp: new Date().toISOString(), fees: o.side === 'sell' ? '0.01' : '0' })
  o.state = o.cum >= o.quantity ? 'filled' : 'partially_filled'
  fx.shares += o.side === 'buy' ? qty : -qty
  fx.cash += (o.side === 'buy' ? -1 : 1) * qty * price
}
/** Move the market and fill whatever the price reaches. */
function tick(last: number, bid = last - 0.01, ask = last + 0.01) {
  fx.last = last
  fx.bid = bid
  fx.ask = ask
  for (const o of fx.orders.values()) {
    if (!open(o)) continue
    const rem = o.quantity - o.cum
    if (o.kind === 'market') fill(o, rem, o.side === 'buy' ? ask : bid)
    else if (o.kind === 'limit' && (o.side === 'buy' ? ask <= o.price! : bid >= o.price!)) fill(o, rem, o.price!)
    else if (o.kind === 'stop_market' && (o.side === 'buy' ? last >= o.stop_price! : last <= o.stop_price!)) fill(o, rem, o.side === 'buy' ? ask : bid)
    else if (o.kind === 'stop_limit' && (o.side === 'buy' ? last >= o.stop_price! : last <= o.stop_price!)) fill(o, rem, o.price!)
  }
}
__setRobinhoodCall(async (tool, a) => {
  const args = a as Record<string, any>
  switch (tool) {
    case 'get_accounts':
      return { accounts: [{ account_number: 'MAIN', agentic_allowed: false }, { account_number: ACCT, agentic_allowed: true }] }
    case 'get_portfolio':
      return { total_value: String(fx.cash + fx.shares * fx.last), cash: String(fx.cash), equity_value: String(fx.shares * fx.last), buying_power: { buying_power: String(fx.cash), unleveraged_buying_power: String(fx.cash) } }
    case 'get_equity_positions':
      return { positions: fx.shares ? [{ symbol: 'ABC', quantity: String(fx.shares), average_buy_price: '100' }] : [] }
    case 'get_equity_quotes':
      return { results: (args.symbols as string[]).map((symbol) => ({ quote: { symbol, last_trade_price: String(fx.last), bid_price: String(fx.bid), ask_price: String(fx.ask), previous_close: '99', state: 'active' } })) }
    case 'get_equity_fundamentals':
      return { results: [] }
    case 'get_equity_tradability':
      return { results: (args.symbols as string[]).map((symbol) => ({ symbol, name: `${symbol} Inc`, tradeable: true, state: 'active' })) }
    case 'get_equity_orders': {
      const o = fx.orders.get(String(args.order_id))
      return { orders: o ? [wire(o)] : [] }
    }
    case 'place_equity_order': {
      assert.equal(args.account_number, ACCT)
      const dup = fx.byRef.get(args.ref_id)
      if (dup) return { order: wire(fx.orders.get(dup)!) }
      if (fx.rejectNext) {
        const why = fx.rejectNext
        fx.rejectNext = null
        throw new Error(`Robinhood: ${why}`)
      }
      const qty = Number(args.quantity)
      if (!Number.isInteger(qty) && (args.time_in_force !== 'gfd' || args.type !== 'market' || args.market_hours !== 'regular_hours')) throw new Error('Robinhood: API error 400: {"non_field_errors":["Invalid time in force for fractional order."]}')
      if (args.side === 'sell') {
        const held = [...fx.orders.values()].filter((o) => open(o) && o.side === 'sell').reduce((s, o) => s + o.quantity - o.cum, 0)
        if (held + qty > fx.shares + 1e-9) throw new Error('Robinhood: Not enough shares to sell')
      }
      const o: FakeOrder = {
        id: `rh-${++fx.seq}`, ref_id: args.ref_id, symbol: args.symbol, side: args.side, kind: args.type, quantity: qty, cum: 0,
        price: args.limit_price != null ? Number(args.limit_price) : null, stop_price: args.stop_price != null ? Number(args.stop_price) : null,
        state: 'confirmed', time_in_force: args.time_in_force, market_hours: args.market_hours, executions: [], reject_reason: '',
      }
      fx.orders.set(o.id, o)
      fx.byRef.set(o.ref_id, o.id)
      fx.placed.push(`${o.side} ${o.kind} ${qty}${o.price != null ? ` lmt ${o.price}` : ''}${o.stop_price != null ? ` stp ${o.stop_price}` : ''}`)
      if (fx.dropNext > 0) {
        fx.dropNext--
        throw new Error('Robinhood did not answer (socket hang up)')
      }
      tick(fx.last, fx.bid, fx.ask) // a market order fills at once
      return { order: wire(o) }
    }
    case 'cancel_equity_order': {
      const o = fx.orders.get(String(args.order_id))
      if (!o || !open(o)) throw new Error('Robinhood: order cannot be cancelled')
      o.state = 'cancelled'
      fx.cancelled.push(o.id)
      return {}
    }
    case 'review_equity_order':
      // The live shape (read 2026-10-01): camelCase keys.
      return {
        order_checks:
          Number(args.quantity) > 5000
            ? { alertType: 'EQUITY_NOT_ENOUGH_BP', equityNotEnoughBpAlertDetails: { depositAmount: { amount: '90.0000', currency: 'USD' }, brokerageAccountType: 'INDIVIDUAL' } }
            : Number(args.quantity) === 77
              ? { alertType: 'PATTERN_DAY_TRADE_WARNING', patternDayTradeWarningAlertDetails: { dayTrades: 3 } }
              : {},
      }
    default:
      throw new Error(`fake Robinhood: no tool ${tool}`)
  }
})

/* ── harness ─────────────────────────────────────────────────────────── */

// Thursday 2026-10-01 11:00 New York (regular hours).
let clockAt = Date.parse('2026-10-01T15:00:00Z')
__setRobinhoodClock(() => clockAt)
__setRobinhoodTimings({ tick: 3_600_000, quoteHot: 0, quoteIdle: 0, legHot: 0, legCold: 0, account: 0, dayStats: 3_600_000, swapBack: 50, swapCooldown: 20, trailReplace: 0, placeRetry: 0 })

const events: LiveOrder[] = []
const execs: ExecEvent[] = []
const errors: { orderId: number; code: number; message: string }[] = []
robinhood.on('order', (lo: LiveOrder) => events.push(lo))
robinhood.on('execution', (e: ExecEvent) => execs.push(e))
robinhood.on('orderError', (e) => errors.push(e))

const C = { symbol: 'ABC', secType: 'STK', exchange: 'SMART', currency: 'USD' } as Contract
const order = (o: Partial<Order>) => ({ tif: 'GTC', transmit: true, ...o }) as Order
/** Let the broker run until nothing changes any more. */
async function settle(passes = 6) {
  for (let i = 0; i < passes; i++) {
    await sleep(8)
    await robinhood.__pass()
  }
  await sleep(8)
}
const st = (id: number) => robinhood.liveOrder(id)!.status
const openLegs = () => [...fx.orders.values()].filter(open).map((o) => `${o.side} ${o.kind} ${o.quantity - o.cum}${o.price != null ? ` lmt ${o.price}` : ''}${o.stop_price != null ? ` stp ${o.stop_price}` : ''}`)

async function reset() {
  robinhood.stop()
  await pool.query('DELETE FROM rh_orders WHERE user_id = $1', [USER])
  fx.orders.clear()
  fx.byRef.clear()
  Object.assign(fx, { shares: 0, cash: 100_000, last: 100, bid: 99.99, ask: 100.01, placed: [], cancelled: [], rejectNext: null, dropNext: 0 })
  events.length = execs.length = errors.length = 0
  clockAt = Date.parse('2026-10-01T15:00:00Z')
  robinhood.start(USER)
  await settle(2)
  assert.equal(robinhood.connection, 'connected')
}
/** A bracket: BUY parent + target + stop, the way the engine sends one lot. */
async function bracket(qty: number, entry: Partial<Order>, target: number | null, stop: Partial<Order>) {
  const base = await robinhood.allocateOrderIds(3)
  robinhood.submit(base, C, order({ action: 'BUY', totalQuantity: qty, transmit: false, ...entry }))
  if (target != null) robinhood.submit(base + 1, C, order({ action: 'SELL', orderType: 'LMT', lmtPrice: target, totalQuantity: qty, parentId: base, transmit: false }))
  robinhood.submit(base + 2, C, order({ action: 'SELL', orderType: 'STP', totalQuantity: qty, parentId: base, ...stop }))
  await settle()
  return { entry: base, tp: base + 1, sl: base + 2 }
}

await initDb()
console.log('Robinhood broker')

await test('connects on the agentic account only; ids start above IBKR’s and never repeat', async () => {
  assert.deepEqual(robinhood.accounts, [ACCT])
  assert.equal(robinhood.tradingBlockedReason, null)
  const a = await robinhood.allocateOrderIds(3)
  const b = await robinhood.allocateOrderIds(1)
  assert.ok(a >= RH_ORDER_ID_FLOOR && b === a + 3)
  assert.equal(robinhood.summary.netLiquidation, 100_000)
})

await test('a bracket: the entry fills, the STOP rests at Robinhood, the target is only watched', async () => {
  const b = await bracket(10, { orderType: 'MKT' }, 104, { auxPrice: 97 })
  assert.equal(st(b.entry), 'Filled')
  assert.equal(st(b.tp), 'Submitted')
  assert.equal(st(b.sl), 'Submitted')
  assert.deepEqual(openLegs(), ['sell stop_market 10 stp 97'])
  assert.equal(execs.length, 1)
  assert.equal(execs[0].side, 'BOT')
  assert.equal(execs[0].shares, 10)
})

await test('children wait for an unfilled parent; cancelling it cancels them', async () => {
  const b = await bracket(10, { orderType: 'LMT', lmtPrice: 95 }, 104, { auxPrice: 92 })
  assert.equal(st(b.entry), 'Submitted')
  assert.equal(st(b.tp), 'PreSubmitted')
  assert.equal(st(b.sl), 'PreSubmitted')
  assert.deepEqual(openLegs(), ['buy limit 10 lmt 95'])
  robinhood.cancel(b.entry)
  await settle()
  assert.deepEqual([st(b.entry), st(b.tp), st(b.sl)], ['Cancelled', 'Cancelled', 'Cancelled'])
  assert.deepEqual(openLegs(), [])
})

await test('the price reaches the target: the stop is swapped for the limit, it fills, the stop is cancelled', async () => {
  const b = await bracket(10, { orderType: 'MKT' }, 104, { auxPrice: 97 })
  tick(104.05, 104.02, 104.06)
  await settle()
  assert.equal(st(b.tp), 'Filled')
  assert.equal(st(b.sl), 'Cancelled')
  assert.equal(fx.shares, 0)
  assert.deepEqual(openLegs(), [])
  const sold = execs.filter((e) => e.side === 'SLD')
  assert.equal(sold.length, 1)
  assert.equal(sold[0].price, 104)
  assert.equal(sold[0].orderId, b.tp)
})

await test('a touched target that does not fill gives the shares back to the stop', async () => {
  const b = await bracket(10, { orderType: 'MKT' }, 104, { auxPrice: 97 })
  // The bid touches 104 for one read, then drops before the swapped-in limit can fill.
  fx.last = 104; fx.bid = 104; fx.ask = 104.02
  await robinhood.__pass() // sees the touch → cancels the stop
  fx.bid = 103.5; fx.last = 103.6; fx.ask = 103.7
  await settle()
  await sleep(80)
  await settle()
  if (process.env.DBG) console.log(openLegs(), fx.placed, fx.cancelled, st(b.tp), st(b.sl))
  assert.equal(st(b.tp), 'Submitted')
  assert.equal(st(b.sl), 'Submitted')
  assert.deepEqual(openLegs(), ['sell stop_market 10 stp 97'])
  assert.equal(fx.shares, 10)
})

await test('the stop fills at Robinhood: the target is cancelled', async () => {
  const b = await bracket(10, { orderType: 'MKT' }, 104, { auxPrice: 97 })
  tick(96.9)
  await settle()
  assert.equal(st(b.sl), 'Filled')
  assert.equal(st(b.tp), 'Cancelled')
  assert.equal(fx.shares, 0)
})

await test('moving a stop is a cancel + a new order; the engine sees the new level', async () => {
  const b = await bracket(10, { orderType: 'MKT' }, 104, { auxPrice: 97 })
  robinhood.modify(b.sl, { auxPrice: 99 })
  await settle()
  assert.deepEqual(openLegs(), ['sell stop_market 10 stp 99'])
  assert.equal(robinhood.liveOrder(b.sl)!.order.auxPrice, 99)
  assert.equal(st(b.sl), 'Submitted')
  assert.equal(fx.cancelled.length, 1)
})

await test('a stop moved while the price is already through it sells at market', async () => {
  const b = await bracket(10, { orderType: 'MKT' }, 104, { auxPrice: 97 })
  tick(98.5)
  robinhood.modify(b.sl, { auxPrice: 99 })
  await settle()
  assert.equal(st(b.sl), 'Filled')
  assert.equal(fx.shares, 0)
  assert.ok(fx.placed.includes('sell market 10'))
})

await test('an adjusted stop (insurance) moves once the price reaches its trigger', async () => {
  const b = await bracket(10, { orderType: 'MKT' }, 110, { auxPrice: 97, triggerPrice: 103, adjustedOrderType: 'STP' as Order['adjustedOrderType'], adjustedStopPrice: 100.1 })
  assert.deepEqual(openLegs(), ['sell stop_market 10 stp 97'])
  tick(103.2)
  await settle()
  assert.deepEqual(openLegs(), ['sell stop_market 10 stp 100.1'])
  const lo = robinhood.liveOrder(b.sl)!
  assert.equal(lo.order.auxPrice, 100.1)
  assert.ok(!lo.order.triggerPrice && !lo.order.adjustedStopPrice)
})

await test('a trailing stop follows the price up and never down', async () => {
  const base = await robinhood.allocateOrderIds(2)
  robinhood.submit(base, C, order({ action: 'BUY', orderType: 'MKT', totalQuantity: 10, transmit: false }))
  robinhood.submit(base + 1, C, order({ action: 'SELL', orderType: 'TRAIL', trailStopPrice: 97, auxPrice: 3, totalQuantity: 10, parentId: base }))
  await settle()
  assert.deepEqual(openLegs(), ['sell stop_market 10 stp 97'])
  tick(105)
  await settle()
  assert.deepEqual(openLegs(), ['sell stop_market 10 stp 102'])
  tick(103)
  await settle()
  assert.deepEqual(openLegs(), ['sell stop_market 10 stp 102'])
  assert.equal(robinhood.liveOrder(base + 1)!.order.trailStopPrice, 102)
  tick(101.9)
  await settle()
  assert.equal(st(base + 1), 'Filled')
})

await test('closing: cancel the exits, then one market order — never more than the shares', async () => {
  const b = await bracket(10, { orderType: 'MKT' }, 104, { auxPrice: 97 })
  robinhood.cancel(b.tp)
  robinhood.cancel(b.sl)
  await settle()
  assert.deepEqual([st(b.tp), st(b.sl)], ['Cancelled', 'Cancelled'])
  const id = await robinhood.allocateOrderIds(1)
  robinhood.submit(id, C, order({ action: 'SELL', orderType: 'MKT', totalQuantity: 10, tif: 'DAY' }))
  await settle()
  assert.equal(st(id), 'Filled')
  assert.equal(fx.shares, 0)
})

await test('an OCA pair without a parent (re-protection / a reduce’s fresh exits) behaves like a bracket', async () => {
  const b = await bracket(10, { orderType: 'MKT' }, null, { auxPrice: 97 })
  robinhood.cancel(b.sl)
  await settle()
  const base = await robinhood.allocateOrderIds(2)
  robinhood.submit(base, C, order({ action: 'SELL', orderType: 'STP', auxPrice: 98, totalQuantity: 10, ocaGroup: 'g1', ocaType: 2 }))
  robinhood.submit(base + 1, C, order({ action: 'SELL', orderType: 'LMT', lmtPrice: 105, totalQuantity: 10, ocaGroup: 'g1', ocaType: 2 }))
  await settle()
  assert.deepEqual(openLegs(), ['sell stop_market 10 stp 98'])
  tick(105.1, 105.05, 105.12)
  await settle()
  assert.deepEqual([st(base), st(base + 1)], ['Cancelled', 'Filled'])
})

await test('a price condition on the entry holds the whole bracket until it is met', async () => {
  const xyz = await robinhood.resolveContract({ symbol: 'XYZ', secType: 'STK' })
  const conds = robinhood.buildConditions([{ kind: 'price', instrument: { symbol: 'XYZ', secType: 'STK' }, op: '>=', value: 100.5 }] as never, 'and', new Map([[`STK:XYZ:`, xyz]]))
  const b = await bracket(10, { orderType: 'MKT', conditions: conds }, 104, { auxPrice: 97 })
  assert.equal(st(b.entry), 'PreSubmitted')
  assert.deepEqual(openLegs(), [])
  tick(100.6) // the fake quotes every symbol at the same price
  await settle()
  assert.equal(st(b.entry), 'Filled')
  assert.deepEqual(openLegs(), ['sell stop_market 10 stp 97'])
  assert.equal(xyz.conId, rhConId('XYZ'))
})

await test('a rejected order ends Inactive with Robinhood’s reason as error 201', async () => {
  fx.rejectNext = 'Insufficient buying power'
  const id = await robinhood.allocateOrderIds(1)
  robinhood.submit(id, C, order({ action: 'BUY', orderType: 'LMT', lmtPrice: 90, totalQuantity: 10 }))
  await settle()
  assert.equal(st(id), 'Inactive')
  assert.equal(errors[0].code, 201)
  assert.match(errors[0].message, /Insufficient buying power/)
})

await test('a fraction of a share goes out as a day order, whatever duration was asked', async () => {
  fx.shares = 0.122614
  const id = await robinhood.allocateOrderIds(1)
  robinhood.submit(id, C, order({ action: 'SELL', orderType: 'MKT', totalQuantity: 0.122614, tif: 'GTC' }))
  await settle()
  assert.equal(st(id), 'Filled')
  assert.equal(errors.length, 0)
  assert.equal([...fx.orders.values()].at(-1)!.time_in_force, 'gfd')
})

await test('half a share with a stop and a target: nothing rests at Robinhood, the level is watched here and sold at market', async () => {
  fx.shares = 0.5
  let base = await robinhood.allocateOrderIds(2)
  robinhood.submit(base, C, order({ action: 'SELL', orderType: 'STP', auxPrice: 98, totalQuantity: 0.5, ocaGroup: 'f1', ocaType: 2 }))
  robinhood.submit(base + 1, C, order({ action: 'SELL', orderType: 'LMT', lmtPrice: 105, totalQuantity: 0.5, ocaGroup: 'f1', ocaType: 2 }))
  await settle()
  assert.deepEqual(openLegs(), [])
  assert.deepEqual([st(base), st(base + 1)], ['Submitted', 'Submitted'])
  tick(97.9)
  await settle()
  assert.deepEqual([st(base), st(base + 1)], ['Filled', 'Cancelled'])
  assert.equal(fx.shares, 0)
  assert.equal(errors.length, 0)
  // The target side.
  fx.shares = 0.5
  tick(100)
  base = await robinhood.allocateOrderIds(2)
  robinhood.submit(base, C, order({ action: 'SELL', orderType: 'STP', auxPrice: 98, totalQuantity: 0.5, ocaGroup: 'f2', ocaType: 2 }))
  robinhood.submit(base + 1, C, order({ action: 'SELL', orderType: 'LMT', lmtPrice: 105, totalQuantity: 0.5, ocaGroup: 'f2', ocaType: 2 }))
  await settle()
  tick(105.1, 105.05, 105.12)
  await settle()
  assert.deepEqual([st(base), st(base + 1)], ['Cancelled', 'Filled'])
  assert.equal(fx.shares, 0)
  assert.equal(errors.length, 0)
})

await test('3.4 shares: the stop for 3 rests at Robinhood, the 0.4 follows at market once it fills', async () => {
  fx.shares = 3.4
  const id = await robinhood.allocateOrderIds(1)
  robinhood.submit(id, C, order({ action: 'SELL', orderType: 'STP', auxPrice: 98, totalQuantity: 3.4 }))
  await settle()
  assert.deepEqual(openLegs(), ['sell stop_market 3 stp 98'])
  tick(97.9)
  await settle()
  assert.equal(st(id), 'Filled')
  assert.ok(Math.abs(fx.shares) < 1e-9, `left ${fx.shares}`)
  assert.equal(errors.length, 0)
})

await test('a placement that got no answer is asked again under the same key — one order, not two', async () => {
  fx.dropNext = 1
  const id = await robinhood.allocateOrderIds(1)
  robinhood.submit(id, C, order({ action: 'BUY', orderType: 'LMT', lmtPrice: 90, totalQuantity: 10 }))
  await settle()
  assert.equal(st(id), 'Submitted')
  assert.equal(fx.orders.size, 1)
  assert.deepEqual(openLegs(), ['buy limit 10 lmt 90'])
})

await test('an order cancelled by hand at Robinhood shows as Cancelled here', async () => {
  const b = await bracket(10, { orderType: 'MKT' }, null, { auxPrice: 97 })
  ;[...fx.orders.values()].find(open)!.state = 'cancelled'
  await settle()
  assert.equal(st(b.sl), 'Cancelled')
})

await test('a restart: the book comes back from the database and keeps working its legs', async () => {
  const b = await bracket(10, { orderType: 'MKT' }, 104, { auxPrice: 97 })
  robinhood.stop()
  assert.equal(robinhood.liveOrder(b.sl), null)
  tick(96.5) // the stop fills at Robinhood while this server is down
  robinhood.start(USER)
  execs.length = 0
  await settle()
  assert.equal(st(b.sl), 'Filled')
  assert.equal(st(b.tp), 'Cancelled')
  assert.equal(execs.filter((e) => e.side === 'SLD').length, 1)
  assert.equal(await robinhood.replayExecutions(), 2)
})

await test('outside regular hours a plain target is not swapped in; a day order held here ends at the close', async () => {
  const b = await bracket(10, { orderType: 'MKT' }, 104, { auxPrice: 97 })
  clockAt = Date.parse('2026-10-01T21:30:00Z') // 17:30 New York — after hours
  fx.last = 104.5; fx.bid = 104.4; fx.ask = 104.6
  await settle()
  assert.equal(st(b.tp), 'Submitted')
  assert.deepEqual(openLegs(), ['sell stop_market 10 stp 97'])
  clockAt = Date.parse('2026-10-01T15:00:00Z')
  fx.last = 100; fx.bid = 99.99; fx.ask = 100.01
  const xyz = await robinhood.resolveContract({ symbol: 'XYZ', secType: 'STK' })
  const never = robinhood.buildConditions([{ kind: 'price', instrument: { symbol: 'XYZ', secType: 'STK' }, op: '>=', value: 500 }] as never, 'and', new Map([[`STK:XYZ:`, xyz]]))
  const id = await robinhood.allocateOrderIds(1)
  robinhood.submit(id, C, order({ action: 'BUY', orderType: 'LMT', lmtPrice: 90, totalQuantity: 5, tif: 'DAY', conditions: never }))
  await settle()
  assert.equal(st(id), 'PreSubmitted')
  clockAt = Date.parse('2026-10-01T20:00:05Z') // 16:00:05 New York
  await settle()
  assert.equal(st(id), 'Cancelled')
})

await test('preview: no commission; an alert that blocks the order is an error, any other is a warning', async () => {
  const ok = await robinhood.preview(C, order({ action: 'BUY', orderType: 'LMT', lmtPrice: 100, totalQuantity: 10 }))
  assert.equal(ok.commission, 0)
  assert.equal(ok.warning, null)
  await assert.rejects(robinhood.preview(C, order({ action: 'BUY', orderType: 'LMT', lmtPrice: 100, totalQuantity: 9000 })), /not enough buying power — \$90\.00 more/)
  const warn = await robinhood.preview(C, order({ action: 'BUY', orderType: 'LMT', lmtPrice: 100, totalQuantity: 77 }))
  assert.match(warn.warning ?? '', /pattern day trade warning/)
})

robinhood.stop()
await pool.query('DELETE FROM rh_orders WHERE user_id = $1', [USER])
console.log(`\n${passed} passed`)
await pool.end()
process.exit(process.exitCode ?? 0)
