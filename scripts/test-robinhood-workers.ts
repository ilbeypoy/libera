/**
 * End to end: the REAL worker engine and order desk on the Robinhood broker, against a fake
 * Robinhood that only knows Robinhood's four order types (no network, real Postgres).
 * Run: pnpm robinhood:test:workers   (stop any local dev server first — it would run a second engine)
 */
import assert from 'node:assert/strict'
import { initDb, saveSettings } from '../server/db'
import { pool } from '../server/lib/pg'
import { __setRobinhoodCall, __setRobinhoodClock, __setRobinhoodTimings, robinhoodOf } from '../server/lib/robinhood/broker'
import { workers } from '../server/lib/workers/engine'
import { desk } from '../server/lib/orders/desk'
import { connectedBrokers } from '../server/lib/broker'
import { brokerWorded, tradingInstructions, workerToolSchemas } from '../server/ai/worker-tools'

const USER = 'rh-workers-test'
const robinhood = robinhoodOf(USER)
const ACCT = 'AGENT001'
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/* ── fake Robinhood ──────────────────────────────────────────────────── */

interface FakeOrder {
  id: string; ref_id: string; symbol: string; side: 'buy' | 'sell'; kind: string; quantity: number; cum: number
  price: number | null; stop_price: number | null; state: string; executions: { id: string; price: string; quantity: string; timestamp: string; fees: string }[]
}
const fx = { orders: new Map<string, FakeOrder>(), byRef: new Map<string, string>(), shares: 0, cash: 100_000, last: 100, bid: 99.99, ask: 100.01, seq: 0, placed: [] as string[] }
const open = (o: FakeOrder) => ['confirmed', 'partially_filled'].includes(o.state)
const wire = (o: FakeOrder) => ({
  id: o.id, ref_id: o.ref_id, symbol: o.symbol, side: o.side, state: o.state, quantity: String(o.quantity), cumulative_quantity: String(o.cum),
  price: o.price == null ? null : String(o.price), stop_price: o.stop_price == null ? null : String(o.stop_price),
  average_price: o.cum ? String(o.executions.reduce((a, e) => a + Number(e.price) * Number(e.quantity), 0) / o.cum) : null, executions: o.executions, reject_reason: '',
})
function fill(o: FakeOrder, price: number) {
  const qty = o.quantity - o.cum
  o.cum += qty
  o.executions.push({ id: `x${++fx.seq}`, price: String(price), quantity: String(qty), timestamp: new Date().toISOString(), fees: '0' })
  o.state = 'filled'
  fx.shares += o.side === 'buy' ? qty : -qty
  fx.cash += (o.side === 'buy' ? -1 : 1) * qty * price
}
function tick(last: number, bid = last - 0.01, ask = last + 0.01) {
  Object.assign(fx, { last, bid, ask })
  for (const o of fx.orders.values()) {
    if (!open(o)) continue
    if (o.kind === 'market') fill(o, o.side === 'buy' ? ask : bid)
    else if (o.kind === 'limit' && (o.side === 'buy' ? ask <= o.price! : bid >= o.price!)) fill(o, o.price!)
    else if (o.kind === 'stop_market' && (o.side === 'buy' ? last >= o.stop_price! : last <= o.stop_price!)) fill(o, o.side === 'buy' ? ask : bid)
  }
}
const dailyBars = () => {
  const out: Record<string, unknown>[] = []
  const d = new Date('2026-07-01T13:30:00Z')
  let p = 110
  while (out.length < 60) {
    if (d.getUTCDay() % 6) out.push({ begins_at: d.toISOString(), open_price: String(p), high_price: String(p + 0.6), low_price: String(p - 0.6), close_price: String(p), volume: 1000 }), (p -= 0.15)
    d.setUTCDate(d.getUTCDate() + 1)
  }
  return out
}
__setRobinhoodCall(async (tool, a) => {
  const args = a as Record<string, any>
  switch (tool) {
    case 'get_accounts':
      return { accounts: [{ account_number: 'MAIN0000', agentic_allowed: false }, { account_number: ACCT, agentic_allowed: true }] }
    case 'get_portfolio':
      return { total_value: String(fx.cash + fx.shares * fx.last), cash: String(fx.cash), equity_value: String(fx.shares * fx.last), buying_power: { buying_power: String(fx.cash), unleveraged_buying_power: String(fx.cash) } }
    case 'get_equity_positions':
      return { positions: fx.shares ? [{ symbol: 'ABC', quantity: String(fx.shares), average_buy_price: '99.5' }] : [] }
    case 'get_equity_quotes':
      return { results: (args.symbols as string[]).map((symbol) => ({ quote: { symbol, last_trade_price: String(fx.last), bid_price: String(fx.bid), ask_price: String(fx.ask), previous_close: '99', state: 'active' } })) }
    case 'get_equity_fundamentals':
      return { results: [] }
    case 'get_equity_tradability':
      return { results: (args.symbols as string[]).map((symbol) => ({ symbol, name: `${symbol} Inc`, tradeable: true, state: 'active' })) }
    case 'get_equity_historicals':
      return { results: [{ symbol: args.symbols[0], bars: args.interval === 'day' ? dailyBars() : [] }] }
    case 'review_equity_order':
      return { order_checks: {} }
    case 'get_equity_orders': {
      const o = fx.orders.get(String(args.order_id))
      return { orders: o ? [wire(o)] : [] }
    }
    case 'place_equity_order': {
      const dup = fx.byRef.get(args.ref_id)
      if (dup) return { order: wire(fx.orders.get(dup)!) }
      const qty = Number(args.quantity)
      if (!Number.isInteger(qty) && (args.time_in_force !== 'gfd' || args.type !== 'market' || args.market_hours !== 'regular_hours')) throw new Error('Robinhood: API error 400: {"non_field_errors":["Invalid time in force for fractional order."]}')
      if (args.side === 'sell') {
        const held = [...fx.orders.values()].filter((o) => open(o) && o.side === 'sell').reduce((s, o) => s + o.quantity - o.cum, 0)
        if (held + qty > fx.shares + 1e-9) throw new Error('Robinhood: Not enough shares to sell')
      }
      const o: FakeOrder = { id: `rh-${++fx.seq}`, ref_id: args.ref_id, symbol: args.symbol, side: args.side, kind: args.type, quantity: qty, cum: 0, price: args.limit_price != null ? Number(args.limit_price) : null, stop_price: args.stop_price != null ? Number(args.stop_price) : null, state: 'confirmed', executions: [] }
      fx.orders.set(o.id, o)
      fx.byRef.set(o.ref_id, o.id)
      fx.placed.push(`${o.side} ${o.kind} ${qty}${o.price != null ? ` lmt ${o.price}` : ''}${o.stop_price != null ? ` stp ${o.stop_price}` : ''}`)
      tick(fx.last, fx.bid, fx.ask)
      return { order: wire(o) }
    }
    case 'cancel_equity_order': {
      const o = fx.orders.get(String(args.order_id))
      if (!o || !open(o)) throw new Error('Robinhood: order cannot be cancelled')
      o.state = 'cancelled'
      return {}
    }
    default:
      throw new Error(`fake Robinhood: no tool ${tool}`)
  }
})
const legs = () => [...fx.orders.values()].filter(open).map((o) => `${o.side} ${o.kind} ${o.quantity - o.cum}${o.price != null ? ` lmt ${o.price}` : ''}${o.stop_price != null ? ` stp ${o.stop_price}` : ''}`).sort()

/* ── harness ─────────────────────────────────────────────────────────── */

__setRobinhoodClock(() => Date.parse('2026-10-01T15:00:00Z')) // Thursday 11:00 New York
__setRobinhoodTimings({ tick: 60, quoteHot: 50, quoteIdle: 50, legHot: 50, legCold: 50, account: 200, dayStats: 3_600_000, swapBack: 400, swapCooldown: 100, trailReplace: 0, placeRetry: 100 })

async function cleanup() {
  await pool.query('DELETE FROM rh_orders WHERE user_id = $1', [USER])
  await pool.query(`DELETE FROM order_tickets WHERE user_id = $1`, [USER])
  await pool.query(`DELETE FROM worker_limits WHERE user_id = $1`, [USER])
  const ids = (await pool.query(`SELECT id FROM workers WHERE user_id = $1`, [USER])).rows.map((r) => r.id as string)
  if (!ids.length) return
  await pool.query(`DELETE FROM worker_events WHERE worker_id = ANY($1)`, [ids])
  await pool.query(`DELETE FROM worker_fills WHERE worker_id = ANY($1)`, [ids])
  await pool.query(`DELETE FROM worker_orders WHERE worker_id = ANY($1)`, [ids])
  await pool.query(`DELETE FROM workers WHERE id = ANY($1)`, [ids])
}
const detail = async (id: string) => (await workers.detail(USER, id))!
async function until(what: string, fn: () => Promise<boolean> | boolean, ms = 12_000) {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) {
    if (await fn()) return
    await sleep(100)
  }
  throw new Error(`timed out waiting for: ${what}`)
}
let passed = 0
let lastWorker: string | null = null
async function test(name: string, fn: () => Promise<void>) {
  try {
    await fn()
    passed++
    console.log(`  ✓ ${name}`)
  } catch (e) {
    console.error(`  ✗ ${name}\n    ${e instanceof Error ? e.stack?.split('\n').slice(0, 3).join('\n    ') : e}`)
    if (lastWorker) for (const ev of (await detail(lastWorker)).events.slice(-25)) console.error(`      · ${ev.kind}: ${ev.message}`)
    console.error('      legs:', legs(), 'placed:', fx.placed)
    process.exitCode = 1
  }
}

const ladder = (name: string) => ({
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
  rules: [{ id: 'r1', when: { on: 'fill', what: 'tp', tier: 1 }, then: [{ do: 'moveStop', to: 102 }] }],
})

await initDb()
await cleanup()
await saveSettings(USER, { insurance: { on: false, level: 90, basis: 'own', protectOthers: false } })
await workers.start()
await desk.start()
robinhood.start(USER)
await until('robinhood connected', () => robinhood.connection === 'connected')

console.log('Robinhood workers (real engine, fake Robinhood)')

await test('only the connected broker exists for the AI: the prompt and the tool texts name Robinhood, never IBKR', async () => {
  assert.deepEqual(connectedBrokers(USER), ['robinhood'])
  const text = tradingInstructions({ on: true, reason: 'toggle', userId: USER })
  assert.match(text, /Trading \(Robinhood\)/)
  assert.ok(!/IBKR|Interactive Brokers/.test(text), 'the Trading section must not name a broker that is not connected')
  assert.ok(!/IBKR/.test(JSON.stringify(brokerWorded(workerToolSchemas, USER))))
  assert.match(JSON.stringify(brokerWorded(workerToolSchemas, USER)), /Robinhood/)
})

await test('the reference ladder runs on Robinhood: entries → stops rest → target swap → rule moves the stops → stopped at 102', async () => {
  const d = await workers.draft(USER, ladder('RH ladder'))
  if (!d.ok) throw new Error(d.errors.join('; '))
  lastWorker = d.worker.id
  assert.equal(d.worker.spec.broker, 'robinhood')
  assert.ok(d.worker.checks.every((c) => c.ok || c.level === 'info'), JSON.stringify(d.worker.checks.filter((c) => !c.ok)))
  assert.match(d.worker.checks.find((c) => c.id === 'session')!.detail, /real money/)
  assert.ok(d.worker.summary.warnings.some((w) => /stop rests at Robinhood/.test(w)))
  assert.ok(!JSON.stringify(d.worker.summary).includes('IBKR'), 'the card names Robinhood')
  const a = await workers.approve(USER, d.worker.id, d.worker.planHash)
  if (!a.ok) throw new Error(a.error)
  const id = a.worker.id
  // Four lots → four resting buy limits; nothing else reaches Robinhood before a fill.
  await until('entries resting', () => legs().length === 4)
  assert.deepEqual(legs(), ['buy limit 1 lmt 99.5', 'buy limit 1 lmt 99.5', 'buy limit 2 lmt 99.5', 'buy limit 2 lmt 99.5'])
  tick(99.45)
  await until('open', async () => (await detail(id)).status === 'open')
  await until('four stops resting', () => legs().length === 4 && legs().every((l) => l.startsWith('sell stop_market')))
  assert.deepEqual(legs(), ['sell stop_market 1 stp 96.2', 'sell stop_market 1 stp 97.2', 'sell stop_market 2 stp 96.2', 'sell stop_market 2 stp 97.2'])
  assert.equal(fx.shares, 6)
  // TP1 (2 shares at 104): its stop is swapped for the limit, which fills; rule r1 then moves the other stops to 102.
  tick(104.05, 104.02, 104.06)
  await until('TP1 filled and r1 moved the stops', async () => {
    const w = await detail(id)
    return w.runtime!.firedRules.includes('r1') && fx.shares === 4 && legs().length === 3 && legs().every((l) => l.endsWith('stp 102'))
  })
  let w = await detail(id)
  assert.equal(w.orders.find((o) => o.planKey === 'L1.TP')!.status, 'Filled')
  assert.equal(w.orders.find((o) => o.planKey === 'L1.SL')!.status, 'Cancelled')
  assert.ok(w.events.some((e) => /Robinhood/.test(e.message)) && !w.events.some((e) => /IBKR/.test(e.message)), 'the log names Robinhood')
  // The price falls through 102: the three stops fill at Robinhood itself.
  tick(101.9)
  await until('done', async () => (await detail(id)).status === 'done')
  w = await detail(id)
  assert.equal(fx.shares, 0)
  assert.deepEqual(legs(), [])
  // 2 × (104 − 99.5) + 4 × (101.89 − 99.5) = 9 + 9.56
  assert.ok(Math.abs(w.runtime!.realized - 18.56) < 0.011, `realized ${w.runtime!.realized}`)
})

await test('stopping a worker: its exits are cancelled at Robinhood, then ONE market order sells what it holds', async () => {
  tick(100)
  const d = await workers.draft(USER, { ...ladder('RH close'), entry: { orderType: 'MKT' } })
  if (!d.ok) throw new Error(d.errors.join('; '))
  lastWorker = d.worker.id
  const a = await workers.approve(USER, d.worker.id, d.worker.planHash)
  if (!a.ok) throw new Error(a.error)
  await until('open with stops resting', async () => (await detail(a.worker.id)).status === 'open' && legs().length === 4)
  const before = fx.placed.length
  await workers.close(USER, a.worker.id)
  await until('done', async () => (await detail(a.worker.id)).status === 'done', 20_000)
  assert.equal(fx.shares, 0)
  assert.deepEqual(legs(), [])
  assert.deepEqual(fx.placed.slice(before), ['sell market 6'])
})

await test('a chat order with a stop and a target is a bracket on Robinhood too; a short is refused before any card', async () => {
  tick(100)
  const no = await desk.draft(USER, { symbol: 'ABC', action: 'SELL', quantity: { kind: 'shares', shares: 5 }, orderType: 'MKT', short: true }, { shortAllowed: true })
  assert.ok(!no.ok && /short sale/.test(no.errors.join(' ')), JSON.stringify(no))
  const d = await desk.draft(USER, { symbol: 'ABC', action: 'BUY', quantity: { kind: 'shares', shares: 3 }, orderType: 'MKT', bracket: { stopLoss: 97, takeProfit: 105 } })
  if (!d.ok) throw new Error(d.errors.join('; '))
  assert.equal(d.ticket.spec.broker, 'robinhood')
  const a = await desk.approve(USER, d.ticket.id, d.ticket.planHash)
  if (!a.ok) throw new Error(a.error)
  await until('bought, stop resting', () => fx.shares === 3 && legs().join() === 'sell stop_market 3 stp 97')
  tick(105.1, 105.05, 105.12)
  await until('target filled, nothing left', () => fx.shares === 0 && legs().length === 0)
})

await test('managing shares already held: no buy is sent — the worker takes them over, places their exits and runs the rules', async () => {
  tick(100)
  fx.shares = 6 // bought by hand earlier, at 95 on average
  await until('the broker sees the position', () => robinhood.positions.some((p) => p.symbol === 'ABC' && p.quantity === 6))
  const plan = {
    name: 'ABC held',
    symbol: 'ABC',
    side: 'long',
    sizing: { kind: 'shares', shares: 6 },
    entry: { orderType: 'MKT', tif: 'DAY' },
    adopt: { avgCost: 95 },
    takeProfits: [{ price: 104, qty: { kind: 'portion', num: 1, den: 2 } }, { price: 108, qty: { kind: 'rest' } }],
    stopLosses: [{ price: 97, qty: { kind: 'rest' } }],
    rules: [{ id: 'r1', when: { on: 'fill', what: 'tp', tier: 1 }, then: [{ do: 'moveStop', to: 101 }] }],
  }
  // More than is held: the card says so and cannot be approved.
  const big = await workers.draft(USER, { ...plan, sizing: { kind: 'shares', shares: 60 } })
  if (!big.ok) throw new Error(big.errors.join('; '))
  assert.equal(big.worker.checks.find((c) => c.id === 'held')!.ok, false)
  const refused = await workers.approve(USER, big.worker.id, big.worker.planHash)
  assert.ok(!refused.ok && /Shares to manage/.test(refused.error), JSON.stringify(refused))

  const d = await workers.draft(USER, plan)
  if (!d.ok) throw new Error(d.errors.join('; '))
  lastWorker = d.worker.id
  assert.match(d.worker.summary.headline, /^MANAGE 6 ABC already held/)
  assert.ok(d.worker.checks.every((c) => c.ok || c.level === 'info'), JSON.stringify(d.worker.checks.filter((c) => !c.ok)))
  assert.ok(!d.worker.checks.some((c) => c.id === 'brokerPreview' || c.id === 'funds'), 'nothing is bought: no buying-power check')
  assert.ok(d.worker.summary.ordersText.every((x) => !/BUY/.test(x)), d.worker.summary.ordersText.join(' | '))
  const before = fx.placed.length
  const a = await workers.approve(USER, d.worker.id, d.worker.planHash)
  if (!a.ok) throw new Error(a.error)
  const id = a.worker.id
  await until('open, two stops resting', async () => (await detail(id)).status === 'open' && legs().join() === 'sell stop_market 3 stp 97,sell stop_market 3 stp 97')
  assert.ok(fx.placed.slice(before).every((x) => !x.startsWith('buy')), 'no buy order')
  assert.equal(fx.shares, 6)
  // Target 1: 3 shares at 104; the rule then lifts the other lot's stop to 101.
  tick(104.05, 104.02, 104.06)
  await until('TP1 filled, the other stop at 101', async () => (await detail(id)).runtime!.firedRules.includes('r1') && fx.shares === 3 && legs().join() === 'sell stop_market 3 stp 101')
  tick(100.9)
  await until('done', async () => (await detail(id)).status === 'done')
  const w = await detail(id)
  assert.equal(fx.shares, 0)
  // Counted from the user's cost: 3 × (104 − 95) + 3 × (100.89 − 95)
  assert.ok(Math.abs(w.runtime!.realized - 44.67) < 0.011, `realized ${w.runtime!.realized}`)
  assert.ok(w.events.some((e) => e.kind === 'adopted'))
})

await test('half a share already held can be managed: the worker watches its stop and target and sells at market', async () => {
  tick(100)
  fx.shares = 0.5
  await until('the broker sees the position', () => robinhood.positions.some((p) => p.symbol === 'ABC' && p.quantity === 0.5))
  const d = await workers.draft(USER, {
    name: 'ABC half',
    symbol: 'ABC',
    side: 'long',
    sizing: { kind: 'shares', shares: 0.5 },
    entry: { orderType: 'MKT', tif: 'DAY' },
    adopt: { avgCost: 95 },
    takeProfits: [{ price: 104, qty: { kind: 'rest' } }],
    stopLosses: [{ price: 97, qty: { kind: 'rest' } }],
  })
  if (!d.ok) throw new Error(d.errors.join('; '))
  lastWorker = d.worker.id
  assert.match(d.worker.summary.headline, /^MANAGE 0\.5 ABC already held/)
  assert.ok(d.worker.summary.warnings.some((w) => w.includes('fraction of a share cannot rest at Robinhood')))
  assert.ok(d.worker.checks.every((c) => c.ok || c.level === 'info'), JSON.stringify(d.worker.checks.filter((c) => !c.ok)))
  const a = await workers.approve(USER, d.worker.id, d.worker.planHash)
  if (!a.ok) throw new Error(a.error)
  const id = a.worker.id
  await until('open', async () => (await detail(id)).status === 'open')
  assert.equal(legs().join(), '')
  assert.equal(fx.shares, 0.5)
  tick(104.05, 104.02, 104.06)
  await until('done', async () => (await detail(id)).status === 'done')
  assert.equal(fx.shares, 0)
  const w = await detail(id)
  // 0.5 × (104.02 − 95)
  assert.ok(Math.abs(w.runtime!.realized - 4.51) < 0.011, `realized ${w.runtime!.realized}`)
})

robinhood.stop()
await cleanup()
console.log(`\n${passed} passed`)
await pool.end()
process.exit(process.exitCode ?? 0)
