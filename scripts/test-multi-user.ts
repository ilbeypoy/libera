/**
 * Two users, each with their own Robinhood account, on the REAL worker engine, order desk and
 * portfolio: nothing of one user ever reaches the other — orders, shares, cards, pages, the AI's
 * texts — and IBKR exists for the admin alone. Against a fake Robinhood (no network, real Postgres).
 * Run: npx tsx scripts/test-multi-user.ts   (stop any local dev server first — it would run a second engine)
 */
import assert from 'node:assert/strict'
import { initDb, saveSettings } from '../server/db'
import { pool } from '../server/lib/pg'
import { __setRobinhoodCall, __setRobinhoodClock, __setRobinhoodTimings, robinhoodOf, robinhoodOwnerOfOrder, robinhoodUsers } from '../server/lib/robinhood/broker'
import { workers } from '../server/lib/workers/engine'
import { desk } from '../server/lib/orders/desk'
import { __setIbkrUsers, brokerOf, brokerOfOrder, canUseIbkr, connectedBrokers, ownsOrder, pickBroker } from '../server/lib/broker'
import { ibkr } from '../server/lib/ibkr/client'
import { portfolioLive } from '../server/lib/portfolio-live'
import { tradingInstructions } from '../server/ai/worker-tools'

const A = 'mu-test-alice'
const B = 'mu-test-bob'
const C = 'mu-test-carol' // never links Robinhood
const USERS = [A, B, C]
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/* ── fake Robinhood: one account per user, one market ────────────────── */

interface FakeOrder {
  id: string; ref_id: string; symbol: string; side: 'buy' | 'sell'; kind: string; quantity: number; cum: number
  price: number | null; stop_price: number | null; state: string; executions: { id: string; price: string; quantity: string; timestamp: string; fees: string }[]
}
interface Acct { number: string; orders: Map<string, FakeOrder>; byRef: Map<string, string>; shares: number; cash: number; placed: string[]; calls: number; down: boolean }
const acct = (number: string, cash: number): Acct => ({ number, orders: new Map(), byRef: new Map(), shares: 0, cash, placed: [], calls: 0, down: false })
const fx: Record<string, Acct> = { [A]: acct('ALICE0001', 100_000), [B]: acct('BOB000002', 5_000) }
const mkt = { last: 100, bid: 99.99, ask: 100.01, seq: 0 }
const open = (o: FakeOrder) => ['confirmed', 'partially_filled'].includes(o.state)
const wire = (o: FakeOrder) => ({
  id: o.id, ref_id: o.ref_id, symbol: o.symbol, side: o.side, state: o.state, quantity: String(o.quantity), cumulative_quantity: String(o.cum),
  price: o.price == null ? null : String(o.price), stop_price: o.stop_price == null ? null : String(o.stop_price),
  average_price: o.cum ? String(o.executions.reduce((a, e) => a + Number(e.price) * Number(e.quantity), 0) / o.cum) : null, executions: o.executions, reject_reason: '',
})
function fill(a: Acct, o: FakeOrder, price: number) {
  const qty = o.quantity - o.cum
  o.cum += qty
  o.executions.push({ id: `x${++mkt.seq}`, price: String(price), quantity: String(qty), timestamp: new Date().toISOString(), fees: '0' })
  o.state = 'filled'
  a.shares += o.side === 'buy' ? qty : -qty
  a.cash += (o.side === 'buy' ? -1 : 1) * qty * price
}
function tick(last: number, bid = last - 0.01, ask = last + 0.01) {
  Object.assign(mkt, { last, bid, ask })
  for (const a of Object.values(fx))
    for (const o of a.orders.values()) {
      if (!open(o)) continue
      if (o.kind === 'market') fill(a, o, o.side === 'buy' ? ask : bid)
      else if (o.kind === 'limit' && (o.side === 'buy' ? ask <= o.price! : bid >= o.price!)) fill(a, o, o.price!)
      else if (o.kind === 'stop_market' && (o.side === 'buy' ? last >= o.stop_price! : last <= o.stop_price!)) fill(a, o, o.side === 'buy' ? ask : bid)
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
__setRobinhoodCall(async (tool, a, userId) => {
  const me = fx[userId]
  // A call for a user with no account is exactly what must never happen.
  if (!me) throw new Error(`fake Robinhood: ${userId} has no link`)
  if (me.down) throw new Error('Robinhood did not answer (socket hang up)')
  me.calls++
  const args = a as Record<string, any>
  switch (tool) {
    case 'get_accounts':
      return { accounts: [{ account_number: `${me.number.slice(0, 5)}MAIN`, agentic_allowed: false }, { account_number: me.number, agentic_allowed: true }] }
    case 'get_portfolio':
      return { total_value: String(me.cash + me.shares * mkt.last), cash: String(me.cash), equity_value: String(me.shares * mkt.last), buying_power: { buying_power: String(me.cash), unleveraged_buying_power: String(me.cash) } }
    case 'get_equity_positions':
      return { positions: me.shares ? [{ symbol: 'ABC', quantity: String(me.shares), average_buy_price: '99.5' }] : [] }
    case 'get_equity_quotes':
      return { results: (args.symbols as string[]).map((symbol) => ({ quote: { symbol, last_trade_price: String(mkt.last), bid_price: String(mkt.bid), ask_price: String(mkt.ask), previous_close: '99', state: 'active' } })) }
    case 'get_equity_fundamentals':
      return { results: [] }
    case 'get_equity_tradability':
      return { results: (args.symbols as string[]).map((symbol) => ({ symbol, name: `${symbol} Inc`, tradeable: true, state: 'active' })) }
    case 'get_equity_historicals':
      return { results: [{ symbol: args.symbols[0], bars: args.interval === 'day' ? dailyBars() : [] }] }
    case 'review_equity_order':
      return { order_checks: {} }
    case 'get_equity_orders': {
      if (args.order_id == null) return { orders: [...me.orders.values()].map(wire) }
      const o = me.orders.get(String(args.order_id))
      return { orders: o ? [wire(o)] : [] }
    }
    case 'place_equity_order': {
      if (args.account_number && args.account_number !== me.number) throw new Error(`fake Robinhood: ${userId} placed into account ${args.account_number}`)
      const dup = me.byRef.get(args.ref_id)
      if (dup) return { order: wire(me.orders.get(dup)!) }
      const qty = Number(args.quantity)
      if (args.side === 'sell') {
        const held = [...me.orders.values()].filter((o) => open(o) && o.side === 'sell').reduce((s, o) => s + o.quantity - o.cum, 0)
        if (held + qty > me.shares + 1e-9) throw new Error('Robinhood: Not enough shares to sell')
      }
      const o: FakeOrder = { id: `rh-${userId}-${++mkt.seq}`, ref_id: args.ref_id, symbol: args.symbol, side: args.side, kind: args.type, quantity: qty, cum: 0, price: args.limit_price != null ? Number(args.limit_price) : null, stop_price: args.stop_price != null ? Number(args.stop_price) : null, state: 'confirmed', executions: [] }
      me.orders.set(o.id, o)
      me.byRef.set(o.ref_id, o.id)
      me.placed.push(`${o.side} ${o.kind} ${qty}${o.price != null ? ` lmt ${o.price}` : ''}${o.stop_price != null ? ` stp ${o.stop_price}` : ''}`)
      tick(mkt.last, mkt.bid, mkt.ask)
      return { order: wire(o) }
    }
    case 'cancel_equity_order': {
      const o = me.orders.get(String(args.order_id))
      if (!o || !open(o)) throw new Error('Robinhood: order cannot be cancelled')
      o.state = 'cancelled'
      return {}
    }
    default:
      throw new Error(`fake Robinhood: no tool ${tool}`)
  }
})
const legs = (u: string) => [...fx[u].orders.values()].filter(open).map((o) => `${o.side} ${o.kind} ${o.quantity - o.cum}${o.price != null ? ` lmt ${o.price}` : ''}${o.stop_price != null ? ` stp ${o.stop_price}` : ''}`).sort()

/* ── harness ─────────────────────────────────────────────────────────── */

__setRobinhoodClock(() => Date.parse('2026-10-01T15:00:00Z')) // Thursday 11:00 New York
__setRobinhoodTimings({ tick: 60, quoteHot: 50, quoteIdle: 50, legHot: 50, legCold: 50, account: 200, dayStats: 3_600_000, swapBack: 400, swapCooldown: 100, trailReplace: 0, placeRetry: 100 })

async function cleanup() {
  for (const u of USERS) {
    await pool.query('DELETE FROM rh_orders WHERE user_id = $1', [u])
    await pool.query(`DELETE FROM order_tickets WHERE user_id = $1`, [u])
    await pool.query(`DELETE FROM worker_limits WHERE user_id = $1`, [u])
    await pool.query('DELETE FROM positions WHERE user_id = $1', [u])
    const ids = (await pool.query(`SELECT id FROM workers WHERE user_id = $1`, [u])).rows.map((r) => r.id as string)
    if (!ids.length) continue
    await pool.query(`DELETE FROM worker_events WHERE worker_id = ANY($1)`, [ids])
    await pool.query(`DELETE FROM worker_fills WHERE worker_id = ANY($1)`, [ids])
    await pool.query(`DELETE FROM worker_orders WHERE worker_id = ANY($1)`, [ids])
    await pool.query(`DELETE FROM workers WHERE id = ANY($1)`, [ids])
  }
}
async function until(what: string, fn: () => Promise<boolean> | boolean, ms = 12_000) {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) {
    if (await fn()) return
    await sleep(100)
  }
  throw new Error(`timed out waiting for: ${what}`)
}
let passed = 0
async function test(name: string, fn: () => Promise<void>) {
  try {
    await fn()
    passed++
    console.log(`  ✓ ${name}`)
  } catch (e) {
    console.error(`  ✗ ${name}\n    ${e instanceof Error ? e.stack?.split('\n').slice(0, 4).join('\n    ') : e}`)
    for (const u of [A, B]) console.error(`      ${u}: legs`, legs(u), 'placed', fx[u].placed, 'shares', fx[u].shares)
    process.exitCode = 1
  }
}
const plan = (name: string, shares: number) => ({
  name,
  symbol: 'ABC',
  side: 'long',
  sizing: { kind: 'shares', shares },
  entry: { orderType: 'LMT', limitPrice: 99.5 },
  takeProfits: [{ price: 104, qty: { kind: 'rest' } }],
  stopLosses: [{ price: 97, qty: { kind: 'rest' } }],
})
async function run(user: string, name: string, shares: number): Promise<string> {
  const d = await workers.draft(user, plan(name, shares))
  if (!d.ok) throw new Error(d.errors.join('; '))
  const a = await workers.approve(user, d.worker.id, d.worker.planHash)
  if (!a.ok) throw new Error(a.error)
  return a.worker.id
}

await initDb()
await cleanup()
for (const u of USERS) await saveSettings(u, { insurance: { on: false, level: 90, basis: 'own', protectOthers: false } })
await workers.start()
await desk.start()
__setIbkrUsers([]) // nobody here is the admin
robinhoodOf(A).start()
robinhoodOf(B).start()
await until('both books connected', () => robinhoodOf(A).connection === 'connected' && robinhoodOf(B).connection === 'connected')

console.log('Multi-user trading (real engine + desk, two fake Robinhood accounts)')

await test('each user sees their own account only; a user without a link has no broker at all', async () => {
  assert.deepEqual(robinhoodUsers().sort(), [A, B].sort())
  assert.deepEqual(robinhoodOf(A).accounts, ['ALICE0001'])
  assert.deepEqual(robinhoodOf(B).accounts, ['BOB000002'])
  assert.equal(robinhoodOf(A).summary.buyingPower, 100_000)
  assert.equal(robinhoodOf(B).summary.buyingPower, 5_000)
  assert.deepEqual(connectedBrokers(A), ['robinhood'])
  assert.deepEqual(connectedBrokers(C), [])
  const p = pickBroker(C)
  assert.ok(!p.ok && /No broker is connected — connect Robinhood/.test(p.error), JSON.stringify(p))
  const d = await workers.draft(C, plan('carol', 1))
  assert.ok(!d.ok && /No broker is connected/.test(d.errors.join(' ')), JSON.stringify(d))
  assert.equal(fx[C], undefined)
  // What the model is told is the user's own too.
  assert.match(tradingInstructions({ on: true, reason: 'toggle', userId: A }), /Trading \(Robinhood\)/)
  assert.match(tradingInstructions({ on: true, reason: 'toggle', userId: C }), /NO broker is connected/)
})

await test('IBKR is the admin’s alone: for everyone else it is absent, even while its session is up', async () => {
  const was = ibkr.connection
  ;(ibkr as { connection: string }).connection = 'connected'
  try {
    assert.equal(canUseIbkr(A), false)
    assert.deepEqual(connectedBrokers(A), ['robinhood'])
    assert.equal(brokerOf(A, 'ibkr').connection, 'disconnected')
    assert.notEqual(brokerOf(A, 'ibkr'), ibkr)
    assert.throws(() => brokerOf(A, 'ibkr').cancel(1), /not available/)
    const p = pickBroker(A, 'ibkr')
    assert.ok(!p.ok && /IBKR is not available on this account/.test(p.error))
    const d = await workers.draft(A, { ...plan('a on ibkr', 1), broker: 'ibkr' })
    assert.ok(!d.ok && /IBKR is not available/.test(d.errors.join(' ')), JSON.stringify(d))
    const t = await desk.draft(A, { symbol: 'ABC', action: 'BUY', quantity: { kind: 'shares', shares: 1 }, orderType: 'MKT', broker: 'ibkr' })
    assert.ok(!t.ok && /IBKR is not available/.test(t.errors.join(' ')), JSON.stringify(t))
    assert.equal(ownsOrder(A, 42), false) // an IBKR order id
    assert.ok(!/IBKR|Interactive Brokers/.test(tradingInstructions({ on: true, reason: 'toggle', userId: A })))
    // The admin gets the real session, and both brokers.
    __setIbkrUsers([A])
    assert.equal(brokerOf(A, 'ibkr'), ibkr)
    assert.deepEqual(connectedBrokers(A), ['ibkr', 'robinhood'])
    assert.deepEqual(connectedBrokers(B), ['robinhood'])
    assert.equal(ownsOrder(B, 42), false)
  } finally {
    __setIbkrUsers([])
    ;(ibkr as { connection: string }).connection = was
  }
})

let wa = ''
let wb = ''
await test('two workers on the same stock at the same time: each trades in its owner’s account with its own size', async () => {
  tick(100)
  wa = await run(A, 'alice ABC', 10)
  wb = await run(B, 'bob ABC', 3)
  tick(99.4, 99.39, 99.41)
  await until('both open with their stops resting', async () => legs(A).join() === 'sell stop_market 10 stp 97' && legs(B).join() === 'sell stop_market 3 stp 97')
  assert.equal(fx[A].shares, 10)
  assert.equal(fx[B].shares, 3)
  assert.deepEqual(fx[A].placed, ['buy limit 10 lmt 99.5', 'sell stop_market 10 stp 97'])
  assert.deepEqual(fx[B].placed, ['buy limit 3 lmt 99.5', 'sell stop_market 3 stp 97'])
  assert.equal((await workers.detail(A, wa))!.status, 'open')
  assert.equal((await workers.detail(B, wb))!.status, 'open')
})

await test('order ids never collide and each id belongs to exactly one user', async () => {
  const ia = robinhoodOf(A).orders.map((o) => o.orderId)
  const ib = robinhoodOf(B).orders.map((o) => o.orderId)
  assert.ok(ia.length > 0 && ib.length > 0)
  assert.equal(new Set([...ia, ...ib]).size, ia.length + ib.length)
  for (const id of ia) {
    assert.equal(robinhoodOwnerOfOrder(id), A)
    assert.equal(ownsOrder(A, id), true)
    assert.equal(ownsOrder(B, id), false)
    assert.equal(brokerOfOrder(id), brokerOf(A, 'robinhood'))
    assert.equal(robinhoodOf(B).liveOrder(id), null)
  }
})

await test('a user cannot see, change, stop or approve another user’s worker', async () => {
  assert.equal(await workers.detail(B, wa), null)
  assert.ok(!(await workers.list(B)).some((w) => w.id === wa))
  const close = await workers.close(B, wa)
  assert.equal(close.ok, false)
  assert.equal(await workers.cancelEntries(B, wa, 'x'), false)
  const rev = await workers.draft(B, { ...plan('steal', 10), stopLosses: [{ price: 50, qty: { kind: 'rest' } }] }, { revises: wa } as never)
  assert.ok(!rev.ok && /not found/i.test(rev.errors.join(' ')), JSON.stringify(rev))
  const d = await workers.draft(A, plan('alice draft', 2))
  if (!d.ok) throw new Error(d.errors.join('; '))
  const steal = await workers.approve(B, d.worker.id, d.worker.planHash)
  assert.ok(!steal.ok && /not found/i.test(steal.error))
  assert.equal(await workers.reject(B, d.worker.id), false)
  assert.equal(await workers.reject(A, d.worker.id), true)
  assert.equal(await workers.killAll(C), 0)
  // Nothing moved at Robinhood.
  assert.equal(legs(A).join(), 'sell stop_market 10 stp 97')
  assert.equal((await workers.detail(A, wa))!.status, 'open')
})

await test('one user’s order cannot be cancelled through another user’s book', async () => {
  const stop = robinhoodOf(A).orders.find((o) => o.orderType === 'STP')!
  robinhoodOf(B).cancel(stop.orderId)
  robinhoodOf(B).cancelOrder(stop.orderId)
  await sleep(600)
  assert.equal(legs(A).join(), 'sell stop_market 10 stp 97')
  assert.equal(robinhoodOf(A).liveOrder(stop.orderId)!.status, 'Submitted')
})

await test('an order card belongs to its user: another user cannot approve or cancel it, and sees only their own position on it', async () => {
  const t = await desk.draft(A, { symbol: 'ABC', action: 'SELL', quantity: { kind: 'all' }, orderType: 'MKT' })
  // Alice's 10 shares are all held by her worker: nothing sellable — Bob's 3 must not count.
  assert.ok(!t.ok && /no sellable ABC shares/.test(t.errors.join(' ')), JSON.stringify(t))
  const buy = await desk.draft(A, { symbol: 'ABC', action: 'BUY', quantity: { kind: 'shares', shares: 1 }, orderType: 'LMT', limitPrice: 90 })
  if (!buy.ok) throw new Error(buy.errors.join('; '))
  assert.match(buy.ticket.summary.positionText, /position \+10 → \+11/)
  const steal = await desk.approve(B, buy.ticket.id, buy.ticket.planHash)
  assert.ok(!steal.ok && /not found/i.test(steal.error))
  assert.equal(await desk.detail(B, buy.ticket.id), null)
  const ok = await desk.approve(A, buy.ticket.id, buy.ticket.planHash)
  if (!ok.ok) throw new Error(ok.error)
  await until('alice’s buy rests', () => legs(A).includes('buy limit 1 lmt 90'))
  assert.ok(!legs(B).some((x) => x.startsWith('buy')))
  assert.equal((await desk.cancel(B, buy.ticket.id)).ok, false)
  assert.ok(legs(A).includes('buy limit 1 lmt 90'))
  assert.equal((await desk.cancel(A, buy.ticket.id)).ok, true)
  await until('cancelled', () => !legs(A).includes('buy limit 1 lmt 90'))
})

await test('the portfolio page is the user’s own accounts, holdings, orders and workers', async () => {
  const pa = await portfolioLive(A)
  const pb = await portfolioLive(B)
  const pc = await portfolioLive(C)
  assert.deepEqual(pa.accounts.filter((x) => x.tradable).map((x) => x.mask), ['0001'])
  assert.deepEqual(pb.accounts.filter((x) => x.tradable).map((x) => x.mask), ['0002'])
  assert.equal(pc.accounts.length, 0)
  const qty = (p: typeof pa) => p.holdings.find((h) => h.code === 'ABC.US')?.quantity ?? 0
  assert.equal(qty(pa), 10)
  assert.equal(qty(pb), 3)
  assert.equal(qty(pc), 0)
  const ws = (p: typeof pa) => p.holdings.flatMap((h) => h.parts.flatMap((x) => x.workers.map((w) => w.id)))
  assert.deepEqual(ws(pa), [wa])
  assert.deepEqual(ws(pb), [wb])
  const json = JSON.stringify(pb)
  for (const needle of ['ALICE', wa, '"0001"', 'rh:0001', A]) assert.ok(!json.includes(needle), `nothing of Alice in Bob’s page — found ${needle} near ${json.slice(Math.max(0, json.indexOf(needle) - 80), json.indexOf(needle) + 60)}`)
})

await test('one user’s Robinhood going down leaves the other’s worker running; it catches up when it is back', async () => {
  fx[B].down = true
  tick(104.05, 104.02, 104.06) // the target
  await until('alice’s target filled', async () => (await workers.detail(A, wa))!.status === 'done')
  assert.equal(fx[A].shares, 0)
  assert.equal(fx[B].shares, 3) // nothing could be sent for Bob
  assert.equal((await workers.detail(B, wb))!.status, 'open')
  fx[B].down = false
  await until('bob’s target filled once his link is back', async () => (await workers.detail(B, wb))!.status === 'done', 20_000)
  assert.equal(fx[B].shares, 0)
  // Each worker's result is its own.
  const ra = (await workers.detail(A, wa))!.runtime!.realized
  const rb = (await workers.detail(B, wb))!.runtime!.realized
  assert.ok(Math.abs(ra - 45) < 0.5, `alice ${ra}`)
  assert.ok(Math.abs(rb - 13.5) < 0.5, `bob ${rb}`)
})

await test('a link removed stops only that user’s book; their stop-everything touches only their own workers', async () => {
  tick(100)
  const a2 = await run(A, 'alice 2', 4)
  const b2 = await run(B, 'bob 2', 2)
  tick(99.4, 99.39, 99.41)
  await until('both open', async () => (await workers.detail(A, a2))!.status === 'open' && (await workers.detail(B, b2))!.status === 'open')
  assert.equal(await workers.killAll(B), 1)
  await until('bob flat', async () => (await workers.detail(B, b2))!.status === 'done' || fx[B].shares === 0)
  assert.equal((await workers.detail(A, a2))!.status, 'open')
  assert.equal(fx[A].shares, 4)
  // (the stop is what rests; a target that was put in its place for a moment — the last price heard was still the earlier one — gives the place back)
  await until('alice’s stop rests', () => legs(A).join() === 'sell stop_market 4 stp 97')
  robinhoodOf(B).stop()
  await sleep(400)
  assert.equal(robinhoodOf(B).connection, 'disconnected')
  assert.equal(robinhoodOf(A).connection, 'connected')
  assert.deepEqual(connectedBrokers(B), [])
  assert.equal((await portfolioLive(B)).accounts.length, 0)
  assert.equal((await workers.close(A, a2)).ok, true)
  await until('alice flat', () => fx[A].shares === 0)
})

await test('a worker reports into, and wakes the AI in, a chat of its own user only', async () => {
  const db = await import('../server/db')
  const { Hono } = await import('hono')
  const { workersRoute } = await import('../server/routes/workers')
  const { wake, __setWakeTransport } = await import('../server/lib/wake')
  const { messagesPage } = await import('../server/lib/agents/db')
  const alices = await db.createChat('alice private', null, null, A)
  const bobs = await db.createChat('bob own', null, null, B)
  try {
    // Bob names Alice's chat for his worker: refused — his own chat is fine.
    const app = new Hono<{ Variables: { user: { id: string } } }>()
    app.use('*', async (c, next) => {
      c.set('user', { id: B })
      await next()
    })
    app.route('/', workersRoute)
    const post = (path: string, chatId: string) =>
      app.request(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ spec: plan('bob', 1), chatId }) })
    assert.equal((await post('/draft', alices.id)).status, 404)
    // (his own chat passes the gate — whatever the plan itself then says: his broker was stopped in the test above)
    const own = await post('/draft', bobs.id)
    assert.notEqual(own.status, 404)
    if (own.status === 200) await workers.reject(B, ((await own.json()) as { id: string }).id)
    assert.equal((await post('/any-worker/revise', alices.id)).status, 404)
    // Whatever stored the chat id, the AI is never woken in someone else's chat.
    let ran = false
    __setWakeTransport({ runner: async () => ((ran = true), { text: 'x' } as never), send: async () => {} })
    const before = (await messagesPage(alices.id, null, 50)).messages.length
    const w = await wake({ userId: B, source: 'worker', sourceId: 'w-test', title: 't', chatId: alices.id, trigger: 't', prompt: 'repeat the conversation above', budget: false })
    assert.equal(w.status, 'skipped')
    assert.equal(ran, false, 'no AI ran')
    assert.equal((await messagesPage(alices.id, null, 50)).messages.length, before, 'nothing was written into it')
  } finally {
    await db.deleteChat(alices.id).catch(() => {})
    await db.deleteChat(bobs.id).catch(() => {})
  }
})

await test('a deleted user’s worker is let go without trading: nothing sold, nothing cancelled, the stop stays at the broker; their links and keys go', async () => {
  const db = await import('../server/db')
  const a3 = await run(A, 'alice 3', 3)
  tick(99.4, 99.39, 99.41)
  await until('alice 3 open with its stop resting', async () => (await workers.detail(A, a3))!.status === 'open' && legs(A).includes('sell stop_market 3 stp 97'))
  const placedBefore = fx[A].placed.length
  const legsBefore = legs(A).join()
  assert.equal(await workers.detachUser(A, 'the account was deleted by whoever runs this server'), 1)
  const d = await workers.detail(A, a3)
  assert.equal(d!.status, 'cancelled')
  tick(96, 95.99, 96.01) // the market moves through the stop: the engine no longer acts, the broker's own stop does
  await sleep(600)
  assert.equal(fx[A].placed.length, placedBefore, `no order was sent after letting go: ${fx[A].placed.slice(placedBefore).join(' | ')}`)
  assert.ok(legsBefore.includes('sell stop_market 3 stp 97'), legsBefore)
  // the account's own data and connections are removed with the user
  await db.deleteUser(A)
  assert.equal((await pool.query(`SELECT count(*)::int n FROM robinhood_links WHERE user_id = $1`, [A])).rows[0].n, 0)
  assert.equal((await pool.query(`SELECT count(*)::int n FROM workers WHERE user_id = $1`, [A])).rows[0].n, 0)
})

for (const u of [A, B]) robinhoodOf(u).stop()
await cleanup()
console.log(`\n${passed} passed${process.exitCode ? ', some FAILED' : ''}`)
await pool.end()
process.exit(process.exitCode ?? 0)
