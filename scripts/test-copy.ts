/**
 * Copy trading on the REAL copy engine, order desk and portfolio: a leader trades in their own fake
 * Robinhood account, followers' sub-accounts mirror the fills in theirs — sized by the leader's share of
 * their account, never chased, isolated from each other and from the follower's own shares, and sent
 * only when the server switch says so. Against a fake Robinhood (no network, real Postgres).
 * Run: npx tsx scripts/test-copy.ts   (stop any local dev server first — it would run a second engine)
 */
import assert from 'node:assert/strict'
import { Hono } from 'hono'
import type { Contract, Order } from '@stoqey/ib'
import { initDb, saveSettings } from '../server/db'
import { pool } from '../server/lib/pg'
import { __setRobinhoodCall, __setRobinhoodClock, __setRobinhoodTimings, robinhoodOf } from '../server/lib/robinhood/broker'
import { workers } from '../server/lib/workers/engine'
import { desk } from '../server/lib/orders/desk'
import { __setIbkrUsers } from '../server/lib/broker'
import { onUserEvent } from '../server/lib/user-events'
import { portfolioLive } from '../server/lib/portfolio-live'
import { compileTicket } from '../server/lib/orders/compile'
import * as cdb from '../server/lib/copy/db'
import { __setCopyClock, __setCopyLive, __setCopyNotifier, __setCopyTimings, copy, copyBuyDeadline, copyLiveFromFlag, intentText, ledgerText } from '../server/lib/copy/engine'
import { COPY_CONSENT_VERSION, COPY_LEADER_TERMS_VERSION } from '../server/lib/copy/consent'
import { copyRoute } from '../server/routes/copy'
import { broker } from '../server/routes/broker'
import { cents, floorShares, foldLedger, type CopyLedgerEntry } from '../shared/copy'
import type { SessionUser } from '../shared/types'

const L = 'cp-test-leader'
const L2 = 'cp-test-leader2' // never switches copying on
const F1 = 'cp-test-fol1'
const F2 = 'cp-test-fol2'
const F3 = 'cp-test-fol3' // loses their broker
const F4 = 'cp-test-fol4' // never links Robinhood
const X = 'cp-test-stranger' // nobody invited them
const ADM = 'cp-test-admin'
const USERS = [L, L2, F1, F2, F3, F4, X, ADM]
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/* ── fake Robinhood: one account per user, one market of many stocks ───── */

interface FakeOrder {
  id: string; ref_id: string; symbol: string; side: 'buy' | 'sell'; kind: string; quantity: number; cum: number
  price: number | null; stop_price: number | null; state: string; executions: { id: string; price: string; quantity: string; timestamp: string; fees: string }[]
}
interface Acct { number: string; orders: Map<string, FakeOrder>; byRef: Map<string, string>; shares: Map<string, number>; cash: number; placed: string[]; down: boolean }
const acct = (number: string, cash: number, shares: Record<string, number> = {}): Acct => ({ number, orders: new Map(), byRef: new Map(), shares: new Map(Object.entries(shares)), cash, placed: [], down: false })
const fx: Record<string, Acct> = {
  [L]: acct('LEAD00001', 990_000, { GHI: 100 }), // $1,000,000 in all; GHI: held before anyone copied
  [F1]: acct('FOLA00002', 5_000),
  [F2]: acct('FOLB00003', 20_000),
  [F3]: acct('FOLC00004', 3_000),
}
interface Px { last: number; bid: number; ask: number; prev: number }
const mkt = new Map<string, Px>()
let seq = 0
const pxOf = (s: string): Px => mkt.get(s) ?? mkt.set(s, { last: 100, bid: 100, ask: 100, prev: 100 }).get(s)!
const open = (o: FakeOrder) => ['confirmed', 'partially_filled'].includes(o.state)
const held = (a: Acct, s: string) => a.shares.get(s) ?? 0
const wire = (o: FakeOrder) => ({
  id: o.id, ref_id: o.ref_id, symbol: o.symbol, side: o.side, state: o.state, quantity: String(o.quantity), cumulative_quantity: String(o.cum),
  price: o.price == null ? null : String(o.price), stop_price: o.stop_price == null ? null : String(o.stop_price),
  average_price: o.cum ? String(o.executions.reduce((a, e) => a + Number(e.price) * Number(e.quantity), 0) / o.cum) : null, executions: o.executions, reject_reason: '',
})
/** Fill `qty` shares (default: the rest) of an order at a price. */
function fill(a: Acct, o: FakeOrder, price: number, qty = o.quantity - o.cum, fees = 0) {
  o.cum = Math.round((o.cum + qty) * 1e6) / 1e6
  o.executions.push({ id: `x${++seq}-${o.id}`, price: String(price), quantity: String(qty), timestamp: new Date().toISOString(), fees: String(fees) })
  o.state = o.cum >= o.quantity - 1e-9 ? 'filled' : 'partially_filled'
  a.shares.set(o.symbol, Math.round((held(a, o.symbol) + (o.side === 'buy' ? qty : -qty)) * 1e6) / 1e6)
  a.cash = cents(a.cash + (o.side === 'buy' ? -1 : 1) * cents(qty * price) - fees) // a broker books a fill to the cent
}
/** Shares leave an account without any order here seeing it (sold elsewhere, while nothing was listening). */
function fxSell(user: string, symbol: string) {
  const a = fx[user]
  a.cash = cents(a.cash + held(a, symbol) * pxOf(symbol).last)
  a.shares.set(symbol, 0)
}
/** Move a stock's market; resting orders that are marketable fill. */
function tick(symbol: string, last: number, bid = last, ask = last) {
  Object.assign(pxOf(symbol), { last, bid, ask })
  for (const a of Object.values(fx))
    for (const o of a.orders.values()) {
      if (!open(o) || o.symbol !== symbol) continue
      if (o.kind === 'market') fill(a, o, o.side === 'buy' ? ask : bid)
      else if (o.kind === 'limit' && (o.side === 'buy' ? ask <= o.price! : bid >= o.price!)) fill(a, o, o.price!)
    }
}
__setRobinhoodCall(async (tool, a, userId) => {
  const me = fx[userId]
  // A call for a user with no account is exactly what must never happen.
  if (!me) throw new Error(`fake Robinhood: ${userId} has no link`)
  if (me.down) throw new Error('Robinhood did not answer (socket hang up)')
  const args = a as Record<string, any>
  const stocks = () => [...me.shares].reduce((s, [sym, q]) => s + q * pxOf(sym).last, 0)
  switch (tool) {
    case 'get_accounts':
      return { accounts: [{ account_number: me.number, agentic_allowed: true }] }
    case 'get_portfolio':
      return { total_value: String(me.cash + stocks()), cash: String(me.cash), equity_value: String(stocks()), buying_power: { buying_power: String(me.cash), unleveraged_buying_power: String(me.cash) } }
    case 'get_equity_positions':
      return { positions: [...me.shares].filter(([, q]) => q > 1e-9).map(([symbol, q]) => ({ symbol, quantity: String(q), average_buy_price: '100' })) }
    case 'get_equity_quotes':
      return { results: (args.symbols as string[]).map((symbol) => ({ quote: { symbol, last_trade_price: String(pxOf(symbol).last), bid_price: String(pxOf(symbol).bid), ask_price: String(pxOf(symbol).ask), previous_close: String(pxOf(symbol).prev), state: 'active' } })) }
    case 'get_equity_fundamentals':
      return { results: [] }
    case 'get_equity_tradability':
      return { results: (args.symbols as string[]).map((symbol) => ({ symbol, name: `${symbol} Inc`, tradeable: true, state: 'active' })) }
    case 'get_equity_historicals':
      return { results: [{ symbol: args.symbols[0], bars: [] }] }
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
      if (!Number.isInteger(qty) && !(args.type === 'market' && args.market_hours === 'regular_hours' && args.time_in_force === 'gfd')) throw new Error('Robinhood: fractional orders must be regular-hours market day orders')
      if (args.side === 'sell') {
        const resting = [...me.orders.values()].filter((o) => open(o) && o.side === 'sell' && o.symbol === args.symbol).reduce((s, o) => s + o.quantity - o.cum, 0)
        if (resting + qty > held(me, args.symbol) + 1e-9) throw new Error('Robinhood: Not enough shares to sell')
      }
      const o: FakeOrder = { id: `rh-${userId}-${++seq}`, ref_id: args.ref_id, symbol: args.symbol, side: args.side, kind: args.type, quantity: qty, cum: 0, price: args.limit_price != null ? Number(args.limit_price) : null, stop_price: args.stop_price != null ? Number(args.stop_price) : null, state: 'confirmed', executions: [] }
      me.orders.set(o.id, o)
      me.byRef.set(o.ref_id, o.id)
      me.placed.push(`${o.side} ${o.kind} ${qty} ${o.symbol}`)
      const p = pxOf(o.symbol)
      if (o.kind === 'market') fill(me, o, o.side === 'buy' ? p.ask : p.bid, undefined, o.side === 'sell' ? 0.01 : 0)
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

/* ── harness ─────────────────────────────────────────────────────────── */

const RTH = Date.parse('2026-10-01T15:00:00Z') // Thursday 11:00 New York
const CLOSED = Date.parse('2026-10-03T15:00:00Z') // Saturday
const clock = { ms: RTH }
__setRobinhoodClock(() => RTH)
__setRobinhoodTimings({ tick: 60, quoteHot: 50, quoteIdle: 50, legHot: 50, legCold: 50, account: 150, dayStats: 3_600_000, swapBack: 400, swapCooldown: 100, trailReplace: 0, placeRetry: 100 })
__setCopyClock(() => clock.ms)
__setCopyTimings({ window: 150, windowMax: 2_000, tick: 100, quoteWait: 2_000, settleGrace: 300, stopRetry: 300 })
const told: { user: string; text: string }[] = []
__setCopyNotifier((user, text) => told.push({ user, text }))
// What each open app is pushed (the /api/events stream).
const pushed: { user: string; type: string; copyId?: string }[] = []
for (const u of USERS) onUserEvent(u, (e) => pushed.push({ user: u, type: e.type, copyId: e.type === 'copy' ? e.copyId : undefined }))

async function cleanup() {
  const copies = (await pool.query('SELECT id FROM copy_links WHERE follower_id = ANY($1) OR leader_id = ANY($1)', [USERS])).rows.map((r) => r.id as string)
  for (const t of ['copy_ledger', 'copy_intents', 'copy_execs', 'copy_snapshots']) await pool.query(`DELETE FROM ${t} WHERE copy_id = ANY($1)`, [copies])
  await pool.query('DELETE FROM copy_grants WHERE leader_id = ANY($1) OR follower_id = ANY($1)', [USERS])
  await pool.query(`DELETE FROM copy_links WHERE follower_id = ANY($1) AND leader_id LIKE 'peer:%'`, [USERS]).catch(() => undefined)
  for (const [t, col] of [['fed_peers', 'leader_id'], ['fed_leaders', 'user_id'], ['fed_invites', 'leader_id'], ['fed_outbox', 'leader_id']]) await pool.query(`DELETE FROM ${t} WHERE ${col} = ANY($1)`, [USERS]).catch(() => undefined)
  await pool.query('DELETE FROM copy_links WHERE id = ANY($1)', [copies])
  await pool.query(`DELETE FROM copy_intents WHERE id LIKE 'ci\\_stale%' OR id LIKE 'ci\\_lost%' OR id LIKE 'ci\\_test%'`) // (rows with fixed ids, left by a run that was cut short)
  for (const u of USERS) {
    await pool.query('DELETE FROM rh_orders WHERE user_id = $1', [u])
    await pool.query('DELETE FROM rh_meta WHERE k = $1', [`day_start:${u}`])
    await pool.query('DELETE FROM order_tickets WHERE user_id = $1', [u])
    await pool.query('DELETE FROM positions WHERE user_id = $1', [u])
    await pool.query('DELETE FROM user_settings WHERE user_id = $1', [u])
    await pool.query('DELETE FROM users WHERE id = $1', [u])
  }
}
async function until(what: string, fn: () => Promise<boolean> | boolean, ms = 12_000) {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) {
    if (await fn()) return
    await sleep(40)
  }
  throw new Error(`timed out waiting for: ${what}`)
}
let passed = 0
async function test(name: string, fn: () => Promise<void> | void) {
  try {
    await fn()
    passed++
    console.log(`  ✓ ${name}`)
  } catch (e) {
    console.error(`  ✗ ${name}\n    ${e instanceof Error ? e.stack?.split('\n').slice(0, 5).join('\n    ') : e}`)
    for (const u of [F1, F2]) console.error(`      ${u}: placed`, fx[u].placed, 'shares', [...fx[u].shares], 'cash', fx[u].cash)
    process.exitCode = 1
  }
}

/** The leader trades in their own account, as any order of theirs would (never a copy order). */
async function leaderOrder(symbol: string, side: 'BUY' | 'SELL', qty: number, limit?: number): Promise<number> {
  const bk = robinhoodOf(L)
  const id = await bk.allocateOrderIds(1)
  bk.submit(id, { symbol, secType: 'STK', exchange: 'SMART', currency: 'USD' } as Contract, { action: side, orderType: limit != null ? 'LMT' : 'MKT', totalQuantity: qty, lmtPrice: limit, tif: 'DAY', transmit: true, orderRef: 'libera', account: bk.primaryAccount ?? undefined } as Order)
  return id
}
const filled = (id: number) => until(`leader order ${id} filled`, () => robinhoodOf(L).liveOrder(id)?.status === 'Filled')
/** A leader market order, filled, and everyone told about it. */
async function leaderTrade(symbol: string, side: 'BUY' | 'SELL', qty: number): Promise<void> {
  await filled(await leaderOrder(symbol, side, qty))
  await sleep(60)
}
const intents = async (copyId: string, symbol?: string) => (await cdb.listIntents(copyId)).filter((i) => !symbol || i.symbol === symbol).reverse()
const lastIntent = async (copyId: string, symbol: string) => (await intents(copyId, symbol)).at(-1) ?? null
/** Wait until the copy has dealt with a stock: an order of the given state exists. */
const settled = (copyId: string, symbol: string, states: string[], n = 1) =>
  until(`${symbol} ${states.join('/')} in ${copyId}`, async () => (await intents(copyId, symbol)).filter((i) => states.includes(i.status)).length >= n)
const book = async (copyId: string) => foldLedger(await cdb.listLedger(copyId))
const qtyOf = async (copyId: string, symbol: string) => (await book(copyId)).positions.find((p) => p.symbol === symbol)?.qty ?? 0
const equity = () => robinhoodOf(L).summary.netLiquidation!
/** Keep the leader's fills in their window until mirror() (the market can move in between); release() goes back to normal. */
const hold = () => __setCopyTimings({ window: 60_000, windowMax: 60_000, finalFlush: 0 })
const release = () => __setCopyTimings({ window: 150, windowMax: 2_000, finalFlush: 1 })
/** Close the leader's open windows now and let the followers' orders finish. */
async function mirror() {
  await sleep(80)
  await copy.__flush()
}
const start = async (follower: string, amount: number, settings: Record<string, unknown> = {}) => {
  const r = await copy.startCopy(follower, L, amount, { slippagePct: 0.5, maxPositionPct: 25, stopAtPct: 40, onStop: 'sell', ...settings }, COPY_CONSENT_VERSION)
  if (!r.ok) throw new Error(r.error)
  // A copy starts on the next whole second: nothing the leader did before that counts.
  await until('the copy to have started', () => Date.now() > r.copy.since + 20)
  return r.copy.id
}

/** The HTTP routes as one signed-in user sees them. */
function as(id: string, role: 'user' | 'admin' = 'user') {
  const user: SessionUser = { id, username: id, name: null, role, maxFiles: null }
  const a = new Hono()
  a.use('*', async (c, next) => {
    c.set('user', user)
    await next()
  })
  a.route('/copy', copyRoute)
  a.route('/broker', broker)
  return a
}
const json = (body: unknown, method = 'POST') => ({ method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })

await initDb()
await cdb.initCopyDb()
await cleanup()
for (const u of USERS) await pool.query(`INSERT INTO users (id, username, name, password_hash, salt, role, created_at) VALUES ($1, $1, $2, 'x', 'x', $3, $4)`, [u, u === L ? 'Lena Leader' : u, u === ADM ? 'admin' : 'user', Date.now()])
for (const u of [F1, F2, F3, F4]) await cdb.setInvitedBy(u, L) // (they joined on L's invitation — which by itself lets nobody copy)
for (const u of USERS) await saveSettings(u, { insurance: { on: false, level: 90, basis: 'own', protectOthers: false } })
__setIbkrUsers([]) // nobody here has IBKR
await workers.start()
await desk.start()
await copy.start()
for (const u of [L, F1, F2, F3]) robinhoodOf(u).start()
await until('all books connected', () => [L, F1, F2, F3].every((u) => robinhoodOf(u).connection === 'connected' && robinhoodOf(u).summary.availableFunds != null))

console.log('Copy trading (real engine + desk, fake Robinhood accounts)')

/* ── the book ────────────────────────────────────────────────────────── */

await test('the ledger folds into cash, shares and average costs — to the cent and the millionth of a share', () => {
  const rows: CopyLedgerEntry[] = [
    { kind: 'deposit', symbol: null, qty: null, price: null, amount: 1000 },
    { kind: 'buy', symbol: 'ABC', qty: 2, price: 100, amount: -200 },
    { kind: 'buy', symbol: 'ABC', qty: 1, price: 130, amount: -130.02 }, // a fee of 2 cents
    { kind: 'note', symbol: null, qty: null, price: null, amount: 0 },
  ]
  let b = foldLedger(rows)
  assert.equal(b.cash, 669.98)
  assert.deepEqual(b.positions, [{ symbol: 'ABC', qty: 3, avg: 110 }]) // (2×100 + 1×130) / 3
  assert.equal(b.putIn, 1000)
  // A sale reduces the shares and leaves the average cost.
  rows.push({ kind: 'sell', symbol: 'ABC', qty: 1.5, price: 120, amount: 179.99 })
  b = foldLedger(rows)
  assert.equal(b.cash, 849.97)
  assert.deepEqual(b.positions, [{ symbol: 'ABC', qty: 1.5, avg: 110 }])
  // Money taken out lowers what is put in; a release moves shares out at no cash effect, at their worth then.
  rows.push({ kind: 'withdraw', symbol: null, qty: null, price: null, amount: -49.97 })
  rows.push({ kind: 'release', symbol: 'ABC', qty: 0.5, price: 120, amount: 0 })
  b = foldLedger(rows)
  assert.equal(b.cash, 800)
  assert.deepEqual(b.positions, [{ symbol: 'ABC', qty: 1, avg: 110 }])
  assert.equal(b.deposited, 1000)
  assert.equal(b.withdrawn, 109.97) // 49.97 in cash + 0.5 × 120 in shares
  assert.equal(b.putIn, 890.03)
  // Nothing drifts: a thousand fractional buys and their sale end at exactly nothing.
  const many: CopyLedgerEntry[] = [{ kind: 'deposit', symbol: null, qty: null, price: null, amount: 500 }]
  for (let i = 0; i < 1000; i++) many.push({ kind: 'buy', symbol: 'Z', qty: 0.000001 * 37, price: 3.33, amount: -0.1 })
  many.push({ kind: 'sell', symbol: 'Z', qty: 0.037, price: 3.33, amount: 100 })
  b = foldLedger(many)
  assert.equal(b.cash, 500)
  assert.deepEqual(b.positions, [])
  // A copy never holds less than nothing, and a sale past its shares takes what is there.
  assert.deepEqual(foldLedger([{ kind: 'buy', symbol: 'Q', qty: 1, price: 10, amount: -10 }, { kind: 'sell', symbol: 'Q', qty: 5, price: 10, amount: 10 }]).positions, [])
  assert.equal(floorShares(74 / 100.2), 0.738522) // down, never up
  assert.equal(cents(1.005), 1.01)
})

await test('a buy is a signal with a short life: a quarter of an hour, or a quarter of an hour past the next open', () => {
  const at = (iso: string) => Date.parse(iso)
  assert.equal(copyBuyDeadline(at('2026-10-01T15:00:00Z')), at('2026-10-01T15:15:00Z')) // Thursday 11:00 New York
  assert.equal(copyBuyDeadline(at('2026-10-01T12:00:00Z')), at('2026-10-01T13:45:00Z')) // before the open → that day's 09:45
  assert.equal(copyBuyDeadline(at('2026-10-01T21:00:00Z')), at('2026-10-02T13:45:00Z')) // after the close → Friday 09:45
  assert.equal(copyBuyDeadline(at('2026-10-01T19:59:30Z')), at('2026-10-02T13:45:00Z')) // the last seconds: too late to send today
  assert.equal(copyBuyDeadline(at('2026-10-03T15:00:00Z')), at('2026-10-05T13:45:00Z')) // Saturday → Monday 09:45
})

/* ── starting ────────────────────────────────────────────────────────── */

let c1 = ''
await test('starting is the follower’s own act: invited, allowed, consented, and with money that is really free', async () => {
  const go = (who: string, leader: string, amount: number, consent: string | null = COPY_CONSENT_VERSION) => copy.startCopy(who, leader, amount, {}, consent)
  // Nobody copies a person who has not invited them to — having joined on their invitation is not that.
  let r = await go(F1, L, 2000)
  assert.ok(!r.ok && r.status === 403 && /has not invited you to copy/.test(r.error), JSON.stringify(r))
  // The leader invites people who have an account here, one by one: by id, or by username.
  assert.deepEqual(await copy.people(L), []) // (only whoever runs the server sees the list of everyone)
  const everyone = (await copy.people(ADM)).map((p) => p.id)
  assert.ok(USERS.filter((u) => u !== ADM).every((u) => everyone.includes(u)) && !everyone.includes(ADM), 'everyone but themselves')
  // Inviting has terms of its own (no advice, no payment, no promise): without them, in their current version, nobody is invited.
  for (const terms of [undefined, null, '1999-01-01']) {
    const no = await copy.invite(L, { userId: F1 }, terms)
    assert.ok(!no.ok && no.status === 400 && /terms of being copied/.test(no.error), JSON.stringify(no))
  }
  assert.equal(await cdb.hasGrant(L, F1), false)
  for (const u of [F1, F2, F3]) assert.ok((await copy.invite(L, { userId: u }, COPY_LEADER_TERMS_VERSION)).ok)
  assert.ok((await copy.invite(L, { username: `@${F4}` }, COPY_LEADER_TERMS_VERSION)).ok)
  let bad = await copy.invite(L, { username: 'nobody-of-that-name' }, COPY_LEADER_TERMS_VERSION)
  assert.ok(!bad.ok && bad.status === 404, JSON.stringify(bad))
  bad = await copy.invite(L, { userId: L }, COPY_LEADER_TERMS_VERSION)
  assert.ok(!bad.ok && bad.status === 404, JSON.stringify(bad))
  // Not invited by this leader: a stranger, another leader, and whoever runs the server alike.
  r = await go(X, L, 2000)
  assert.ok(!r.ok && r.status === 403 && /has not invited you/.test(r.error), JSON.stringify(r))
  r = await go(F1, L2, 2000)
  assert.ok(!r.ok && r.status === 403, JSON.stringify(r))
  r = await go(ADM, L, 2000)
  assert.ok(!r.ok && r.status === 403, JSON.stringify(r))
  // Invited, but with no broker of their own (which is the next thing asked for).
  assert.ok((await copy.invite(L, { userId: ADM }, COPY_LEADER_TERMS_VERSION)).ok)
  r = await go(ADM, L, 2000)
  assert.ok(!r.ok && r.status === 409 && /Connect Robinhood first/.test(r.error), JSON.stringify(r))
  await copy.uninvite(L, ADM)
  r = await go(F4, L, 2000)
  assert.ok(!r.ok && r.status === 409 && /Connect Robinhood first/.test(r.error), JSON.stringify(r))
  // The terms, in their current version.
  r = await go(F1, L, 2000, null)
  assert.ok(!r.ok && r.status === 400 && /terms/.test(r.error), JSON.stringify(r))
  r = await go(F1, L, 2000, '1999-01-01')
  assert.ok(!r.ok && r.status === 400, JSON.stringify(r))
  // The amount: at least $100 (with less, their smaller trades would come out under a dollar), at most the cash that is free.
  r = await go(F1, L, 5)
  assert.ok(!r.ok && r.status === 400 && /least/.test(r.error), JSON.stringify(r))
  r = await go(F1, L, 99.99)
  assert.ok(!r.ok && r.status === 400 && /at least \$100\.00/.test(r.error), JSON.stringify(r))
  r = await go(F1, L, 5000.01)
  assert.ok(!r.ok && r.status === 400 && /\$5,000\.00 free/.test(r.error), JSON.stringify(r))
  r = await copy.startCopy(F1, L, 2000, { slippagePct: 9 }, COPY_CONSENT_VERSION)
  assert.ok(!r.ok && r.status === 400 && /slippagePct/.test(r.error), JSON.stringify(r))
  assert.equal((await cdb.listLinksOfFollower(F1)).length, 0)
  // Started with nothing said about limits: never chase, and no cap and no stop unless the follower sets one.
  const plain = await copy.startCopy(F3, L, 100, {}, COPY_CONSENT_VERSION)
  assert.ok(plain.ok, JSON.stringify(plain))
  if (plain.ok) {
    assert.deepEqual(plain.copy.settings, { slippagePct: 0.5, maxPositionPct: 100, stopAtPct: null, onStop: 'sell' })
    assert.equal(plain.copy.trades, 0)
    const off = await copy.updateSettings(F3, plain.copy.id, { slippagePct: null })
    assert.ok(off.ok && off.copy.settings.slippagePct === null, JSON.stringify(off))
    assert.ok((await copy.stopCopy(F3, plain.copy.id, 'keep')).ok)
  }
  c1 = await start(F1, 2000)
  const link = (await cdb.getLink(c1))!
  assert.equal(link.status, 'active')
  assert.equal(link.broker, 'robinhood')
  assert.equal(link.consent_version, COPY_CONSENT_VERSION)
  assert.deepEqual(JSON.parse(link.settings), { slippagePct: 0.5, maxPositionPct: 25, stopAtPct: 40, onStop: 'sell' })
  assert.deepEqual(await book(c1), { cash: 2000, positions: [], putIn: 2000, deposited: 2000, withdrawn: 0 })
  // One copy per leader; and the money a copy holds is not free for another.
  r = await go(F1, L, 100)
  assert.ok(!r.ok && r.status === 409 && /already copying/.test(r.error), JSON.stringify(r))
  const d = await copy.deposit(F1, c1, 3000.01)
  assert.ok(!d.ok && d.status === 400 && /\$3,000\.00 free/.test(d.error), JSON.stringify(d))
  // Nothing moved at Robinhood: setting money aside is bookkeeping.
  assert.deepEqual(fx[F1].placed, [])
  assert.equal(fx[F1].cash, 5000)
})

/* ── rehearsal ───────────────────────────────────────────────────────── */

await test('rehearsal is the default: the order is planned to the share and recorded — and nothing is sent or booked', async () => {
  assert.equal(copyLiveFromFlag(null), false)
  assert.equal(copyLiveFromFlag('0'), false)
  assert.equal(copyLiveFromFlag('true'), false)
  assert.equal(copyLiveFromFlag('1'), true)
  if ((await cdb.getFlag('copy.live')) !== '1') assert.equal(await copy.isLive(), false) // no flag on this server → rehearsal
  __setCopyLive(false)
  tick('RHS', 50)
  await leaderTrade('RHS', 'BUY', 400) // $20,000 of $1,000,000 = 2%
  await settled(c1, 'RHS', ['rehearsed'])
  const it = (await lastIntent(c1, 'RHS'))!
  assert.equal(it.status, 'rehearsed')
  assert.equal(it.qty, 0.8) // 2% of $2,000 = $40 at $50
  assert.equal(it.notional, 40)
  assert.match(it.detail!, /would have sent: buy 0\.8 RHS at market \(about \$40\.00\)/)
  assert.equal(it.order_id, null)
  assert.deepEqual(fx[F1].placed, [])
  assert.deepEqual(await book(c1), { cash: 2000, positions: [], putIn: 2000, deposited: 2000, withdrawn: 0 })
  assert.equal((await cdb.listLedger(c1)).filter((r) => r.kind === 'buy' || r.kind === 'sell').length, 0)
  assert.equal((await copy.views(F1))[0].live, false)
  // Nothing can be sold out of a copy while nothing is sent.
  const s = await copy.sellOut(F1, c1, 'RHS', 1)
  assert.ok(!s.ok && s.status === 409 && /rehearsal/.test(s.error), JSON.stringify(s))
  __setCopyLive(true)
})

/* ── buys ────────────────────────────────────────────────────────────── */

await test('a leader BUY is copied at the leader’s share of their account, at the follower’s own price', async () => {
  tick('ABC', 100)
  hold()
  const eq = equity()
  await leaderTrade('ABC', 'BUY', 370) // $37,000
  tick('ABC', 100, 99.9, 100.2) // the follower's market is a little above what the leader paid
  await mirror()
  release()
  await settled(c1, 'ABC', ['filled'])
  const it = (await lastIntent(c1, 'ABC'))!
  const wanted = cents((37_000 / eq) * 2000) // the leader used this share of their account → of the copy's $2,000
  assert.ok(Math.abs(wanted - 74) < 0.02, `wanted ${wanted}`)
  assert.equal(it.qty, floorShares(wanted / 100.2))
  assert.equal(it.ref_price, 100) // what the leader paid
  assert.equal(it.avg_price, 100.2) // what the follower paid
  assert.deepEqual(fx[F1].placed, [`buy market ${it.qty} ABC`])
  assert.equal(held(fx[F1], 'ABC'), it.qty)
  // The ledger has the follower's own fill; the copy's cash is what is left.
  const rows = (await cdb.listLedger(c1)).filter((r) => r.kind === 'buy')
  assert.equal(rows.length, 1)
  assert.equal(rows[0].price, 100.2)
  assert.equal(rows[0].qty, it.qty)
  assert.equal(rows[0].amount, -cents(it.qty! * 100.2))
  const b = await book(c1)
  assert.equal(b.cash, cents(2000 - cents(it.qty! * 100.2)))
  assert.deepEqual(b.positions, [{ symbol: 'ABC', qty: it.qty, avg: 100.2 }])
  // The order carried the copy's own reference.
  assert.equal(robinhoodOf(F1).liveOrder(it.order_id!)!.order.orderRef, `lbc:${c1}:${it.id}`)
  assert.ok(told.some((t) => t.user === F1 && /Copy of Lena Leader: Bought .* ABC at \$100\.20/.test(t.text)), JSON.stringify(told))
  // The follower's open app is pushed the change; the leader hears nothing at all.
  assert.ok(pushed.some((p) => p.user === F1 && p.type === 'copy' && p.copyId === c1))
  assert.ok(!told.some((t) => t.user === L) && !pushed.some((p) => p.user === L), 'the leader is told nothing')
})

await test('never chased: a price that ran past the follower’s slippage is skipped', async () => {
  tick('SLP', 100)
  hold()
  await leaderTrade('SLP', 'BUY', 200)
  tick('SLP', 100, 100.5, 100.51) // 0.51% above the leader's 100 — the limit is 0.5%
  await mirror()
  release()
  await settled(c1, 'SLP', ['skipped'])
  const it = (await lastIntent(c1, 'SLP'))!
  assert.equal(it.reason, 'price ran away')
  assert.match(it.detail!, /\$100\.51 now against the leader’s \$100\.00/)
  assert.ok(!fx[F1].placed.some((p) => p.includes('SLP')))
  assert.equal(await qtyOf(c1, 'SLP'), 0)
  assert.ok(told.some((t) => t.user === F1 && /Skipped buying SLP — price ran away/.test(t.text)))
  // Exactly at the limit still goes.
  tick('SLQ', 100)
  hold()
  await leaderTrade('SLQ', 'BUY', 200)
  tick('SLQ', 100, 100.4, 100.5)
  await mirror()
  release()
  await settled(c1, 'SLQ', ['filled'])
})

await test('no single stock above the follower’s limit: a big leader buy is cut to it', async () => {
  tick('CAP', 50)
  const before = await book(c1)
  await leaderTrade('CAP', 'BUY', 6000) // $300,000 = 30% of the leader's account
  await settled(c1, 'CAP', ['filled'])
  const it = (await lastIntent(c1, 'CAP'))!
  const value = (await copy.views(F1))[0].value
  assert.ok(Math.abs(value - 2000) < 2, `copy value ${value}`)
  assert.ok(it.notional! <= 0.25 * value + 0.01 && it.notional! > 0.25 * value - 1, `bought ${it.notional} of a ${value} copy`) // 25%, not 30%
  assert.equal(it.qty, floorShares((0.25 * (before.cash + before.positions.reduce((s, p) => s + p.qty * 100, 0))) / 50)) // a quarter of the copy at the last prices, in shares at $50 — rounded down
  assert.equal(it.notional, cents(it.qty! * 50))
  assert.equal(cents(before.cash - (await book(c1)).cash), it.notional)
  // A second buy of the same stock has no room left.
  await leaderTrade('CAP', 'BUY', 200)
  await settled(c1, 'CAP', ['skipped'])
  assert.match((await lastIntent(c1, 'CAP'))!.reason!, /position limit reached \(25% of the copy\)/)
})

let defOrder = 0
await test('partial fills of one leader order become ONE follower order', async () => {
  tick('DEF', 20, 20, 20.4)
  hold()
  defOrder = await leaderOrder('DEF', 'BUY', 3000, 20) // rests below the ask
  await until('the leader’s limit to rest', () => [...fx[L].orders.values()].some((o) => o.symbol === 'DEF' && open(o)))
  const o = [...fx[L].orders.values()].find((x) => x.symbol === 'DEF')!
  for (const part of [1000, 500, 1500]) {
    fill(fx[L], o, 20, part)
    await until(`the leader’s book to see ${part} more`, () => (robinhoodOf(L).liveOrder(defOrder)?.filled ?? 0) >= o.cum)
  }
  await filled(defOrder)
  assert.equal(robinhoodOf(L).executions.filter((e) => e.orderId === defOrder).length, 3)
  tick('DEF', 20)
  await mirror()
  release()
  await settled(c1, 'DEF', ['filled'])
  const all = await intents(c1, 'DEF')
  assert.equal(all.length, 1)
  assert.equal(fx[F1].placed.filter((p) => p.includes('DEF')).length, 1)
  // $60,000 of the leader's account → the same share of the copy.
  const value = (await copy.views(F1))[0].value
  assert.ok(Math.abs(all[0].notional! - 0.06 * value) < 0.5, `bought ${all[0].notional} of a ${value} copy`)
  assert.match(all[0].leader_ref, new RegExp(`^rh:${defOrder}:`))
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM copy_execs WHERE copy_id = $1 AND intent_id = $2', [c1, all[0].id])).rows[0].n, 3)
})

/* ── sells ───────────────────────────────────────────────────────────── */

await test('a leader SELL of 40% sells 40% of the copy’s shares — never more than the copy holds', async () => {
  const had = await qtyOf(c1, 'DEF')
  assert.ok(had > 5, `copy holds ${had} DEF`)
  const cash = (await book(c1)).cash
  tick('DEF', 21, 21, 21.1)
  await leaderTrade('DEF', 'SELL', 1200) // 1,200 of the leader's 3,000
  await settled(c1, 'DEF', ['filled'], 2)
  const it = (await lastIntent(c1, 'DEF'))!
  assert.equal(it.side, 'sell')
  assert.equal(it.qty, floorShares(0.4 * had))
  assert.equal(await qtyOf(c1, 'DEF'), Math.round((had - it.qty!) * 1e6) / 1e6)
  assert.equal(held(fx[F1], 'DEF'), await qtyOf(c1, 'DEF'))
  // The sale's proceeds, less Robinhood's fee on it, are the copy's cash again; the average cost stays.
  await until('the fee to be booked', async () => (await book(c1)).cash === cents(cash + cents(it.qty! * 21) - 0.01))
  assert.equal((await book(c1)).positions.find((p) => p.symbol === 'DEF')!.avg, 20)
  assert.ok(told.some((t) => t.user === F1 && /Sold .* DEF at \$21\.00/.test(t.text)))
})

await test('a leader sale of something the copy does not hold does nothing at all', async () => {
  const n = (await intents(c1)).length
  const placed = fx[F1].placed.length
  tick('GHI', 80)
  await leaderTrade('GHI', 'SELL', 50)
  await mirror()
  await sleep(300)
  assert.equal((await intents(c1)).length, n) // not even a skip
  assert.equal(fx[F1].placed.length, placed)
  // …and it is dealt with for good: a replay does not look at it again.
  assert.equal((await pool.query(`SELECT count(*)::int AS n FROM copy_execs WHERE copy_id = $1 AND intent_id IS NULL`, [c1])).rows[0].n, 1)
})

/* ── a second follower ───────────────────────────────────────────────── */

let c2 = ''
await test('only trades made after the copy started count — whatever is replayed', async () => {
  c2 = await start(F2, 1000, { maxPositionPct: 100, stopAtPct: 10 })
  await robinhoodOf(L).replayExecutions() // every fill of the leader so far, again
  await mirror()
  await sleep(300)
  assert.deepEqual(await intents(c2), [])
  assert.deepEqual(fx[F2].placed, [])
  assert.deepEqual(await book(c2), { cash: 1000, positions: [], putIn: 1000, deposited: 1000, withdrawn: 0 })
})

await test('the same fill delivered twice is copied once', async () => {
  const before = { n: (await intents(c1)).length, placed: fx[F1].placed.length, ledger: (await cdb.listLedger(c1)).length, book: await book(c1) }
  await robinhoodOf(L).replayExecutions()
  await robinhoodOf(F1).replayExecutions() // the follower's own fills too
  await mirror()
  await sleep(300)
  await robinhoodOf(L).replayExecutions()
  await mirror()
  await sleep(200)
  assert.equal((await intents(c1)).length, before.n)
  assert.equal(fx[F1].placed.length, before.placed)
  assert.equal((await cdb.listLedger(c1)).length, before.ledger)
  assert.deepEqual(await book(c1), before.book)
  // The key that guarantees it: one row per copy and leader fill.
  const it = (await intents(c1, 'ABC'))[0]
  assert.equal(await cdb.createIntent({ ...it, id: 'ci_dup' }, []), false)
})

await test('two followers of one leader: each sized by their own copy, each in their own account, nothing shared', async () => {
  tick('TWO', 100)
  const [v1, v2] = [(await copy.views(F1))[0].value, (await copy.views(F2))[0].value]
  await leaderTrade('TWO', 'BUY', 3000) // 30% of the leader's account
  await settled(c1, 'TWO', ['filled'])
  await settled(c2, 'TWO', ['filled'])
  const [a, b] = [(await lastIntent(c1, 'TWO'))!, (await lastIntent(c2, 'TWO'))!]
  assert.ok(Math.abs(a.notional! - 0.25 * v1) < 1, `F1 ${a.notional} of ${v1}`) // F1's 25% limit
  assert.ok(Math.abs(b.notional! - 0.3 * v2) < 1, `F2 ${b.notional} of ${v2}`) // F2 allows a whole copy in one stock
  assert.equal(held(fx[F1], 'TWO'), a.qty)
  assert.equal(held(fx[F2], 'TWO'), b.qty)
  assert.deepEqual(fx[F2].placed, [`buy market ${b.qty} TWO`])
  assert.equal(await qtyOf(c2, 'TWO'), b.qty)
  assert.equal((await book(c2)).cash, cents(1000 - b.notional!))
  // One follower cannot see or touch the other's copy.
  assert.equal(await copy.detail(F1, c2), null)
  assert.equal(await copy.detail(L, c2), null)
  for (const r of [await copy.deposit(F1, c2, 50), await copy.withdraw(F1, c2, 50), await copy.pause(F1, c2), await copy.stopCopy(F1, c2, 'keep'), await copy.sellOut(F1, c2, 'TWO', 1), await copy.updateSettings(F1, c2, { slippagePct: 5 })])
    assert.ok(!r.ok && r.status === 404, JSON.stringify(r))
  assert.equal((await cdb.getLink(c2))!.status, 'active')
  assert.deepEqual([...copy.copyShares(F2)], [['TWO', b.qty]])
  assert.ok(!JSON.stringify(await copy.overview(F1)).includes(c2))
})

await test('a leader’s paper (practice) trades never reach a follower’s real account', async () => {
  const lead = robinhoodOf(L)
  Object.defineProperty(lead, 'isPaper', { value: true, configurable: true })
  try {
    const n = told.length
    const [p1, p2, abc] = [fx[F1].placed.length, fx[F2].placed.length, await qtyOf(c1, 'ABC')]
    tick('PPR', 10)
    await leaderTrade('PPR', 'BUY', 1000)
    await settled(c1, 'PPR', ['skipped'])
    await settled(c2, 'PPR', ['skipped'])
    assert.equal((await lastIntent(c1, 'PPR'))!.reason, 'the leader traded in a paper account')
    // A paper sale of something the copy really holds sells nothing either.
    const before = (await intents(c1, 'ABC')).length
    await leaderTrade('ABC', 'SELL', 100)
    await mirror()
    await sleep(300)
    assert.equal((await intents(c1, 'ABC')).length, before)
    assert.equal(await qtyOf(c1, 'ABC'), abc)
    assert.deepEqual([fx[F1].placed.length, fx[F2].placed.length], [p1, p2])
    await leaderTrade('PPR', 'BUY', 1000)
    await settled(c1, 'PPR', ['skipped'], 2)
    assert.equal(told.slice(n).filter((t) => t.user === F1).length, 1) // said once, not per trade
    assert.match(told.slice(n).find((t) => t.user === F1)!.text, /paper \(practice\) account: those trades are not copied into your real account/)
  } finally {
    delete (lead as unknown as { isPaper?: boolean }).isPaper
  }
  assert.equal(lead.isPaper, false)
})

/* ── pausing ─────────────────────────────────────────────────────────── */

await test('a paused copy skips the leader’s buys and still mirrors their sales', async () => {
  const p = await copy.pause(F1, c1)
  assert.ok(p.ok && p.copy.status === 'paused')
  const n = told.length
  tick('PAU', 40)
  await leaderTrade('PAU', 'BUY', 500)
  await settled(c1, 'PAU', ['skipped'])
  await settled(c2, 'PAU', ['filled'])
  assert.equal((await lastIntent(c1, 'PAU'))!.reason, 'paused')
  assert.ok(!fx[F1].placed.some((x) => x.includes('PAU')))
  assert.ok(!told.slice(n).some((t) => t.user === F1), 'a pause is the follower’s own doing: no message per skipped buy')
  const had = await qtyOf(c1, 'TWO')
  await leaderTrade('TWO', 'SELL', 1500) // half of the leader's
  await settled(c1, 'TWO', ['filled'], 2)
  assert.equal(await qtyOf(c1, 'TWO'), Math.round((had - floorShares(had / 2)) * 1e6) / 1e6)
  const r = await copy.resume(F1, c1)
  assert.ok(r.ok && r.copy.status === 'active')
})

/* ── the session ─────────────────────────────────────────────────────── */

await test('outside the regular session orders wait; at the open a buy goes only if the price held, a sale always goes', async () => {
  clock.ms = CLOSED
  tick('QUE', 30)
  tick('QMV', 30)
  const two = await qtyOf(c1, 'TWO')
  const placed = fx[F1].placed.length
  await leaderTrade('QUE', 'BUY', 1000)
  await leaderTrade('QMV', 'BUY', 1000)
  await leaderTrade('TWO', 'SELL', 750) // half of the leader's 1,500 left
  await settled(c1, 'QUE', ['queued'])
  await settled(c1, 'QMV', ['queued'])
  await settled(c1, 'TWO', ['queued'])
  await copy.__tick()
  assert.equal(fx[F1].placed.length, placed) // nothing goes out while the market is closed
  assert.equal((await lastIntent(c1, 'QUE'))!.reason, 'market closed')
  assert.match(intentText((await lastIntent(c1, 'QUE'))!), /Waiting to buy \$\d+\.\d\d of QUE — market closed/)
  // The open: QMV gapped up, TWO gapped down.
  tick('QMV', 31)
  tick('TWO', 90)
  clock.ms = RTH
  await settled(c1, 'QUE', ['filled'])
  await settled(c1, 'QMV', ['skipped'])
  await settled(c1, 'TWO', ['filled'], 3)
  assert.equal((await lastIntent(c1, 'QMV'))!.reason, 'price moved')
  assert.ok(!fx[F1].placed.some((x) => x.includes('QMV')))
  assert.equal((await lastIntent(c1, 'TWO'))!.avg_price, 90) // sold at whatever the open gave
  assert.equal(await qtyOf(c1, 'TWO'), Math.round((two - floorShares(two / 2)) * 1e6) / 1e6)
})

/* ── the follower's own actions ──────────────────────────────────────── */

await test('money in and out: only what is free; settings are the follower’s own', async () => {
  const b = await book(c1)
  let r = await copy.withdraw(F1, c1, b.cash + 0.01)
  assert.ok(!r.ok && r.status === 400 && /free cash/.test(r.error), JSON.stringify(r))
  r = await copy.withdraw(F1, c1, 100)
  assert.ok(r.ok && r.copy.cash === cents(b.cash - 100) && r.copy.putIn === 1900, JSON.stringify(r))
  r = await copy.deposit(F1, c1, 5)
  assert.ok(!r.ok && r.status === 400, JSON.stringify(r))
  r = await copy.deposit(F1, c1, 100)
  assert.ok(r.ok && r.copy.cash === b.cash && r.copy.putIn === 2000, JSON.stringify(r))
  // A running copy keeps $100 inside: what would leave it with less is refused, and it is said how much can go.
  const worth = (await copy.views(F1)).find((v) => v.id === c1)!.value
  const most = cents(Math.min(b.cash, worth - 100))
  r = await copy.withdraw(F1, c1, cents(most + 0.01))
  assert.ok(!r.ok && r.status === 400 && (most < b.cash ? /keeps at least \$100\.00 inside/.test(r.error) && r.error.includes(`up to $${most.toLocaleString('en-US', { minimumFractionDigits: 2 })}`) : /free cash/.test(r.error)), JSON.stringify(r))
  assert.equal((await book(c1)).cash, b.cash)
  let s = await copy.updateSettings(F1, c1, { slippagePct: 0.05 })
  assert.ok(!s.ok && s.status === 400, JSON.stringify(s))
  s = await copy.updateSettings(F1, c1, { leaderId: 'someone' })
  assert.ok(!s.ok && s.status === 400, JSON.stringify(s))
  s = await copy.updateSettings(F1, c1, { slippagePct: 1, onStop: 'keep' })
  assert.ok(s.ok, JSON.stringify(s))
  if (s.ok) assert.deepEqual(s.copy.settings, { slippagePct: 1, maxPositionPct: 25, stopAtPct: 40, onStop: 'keep' })
})

await test('selling one thing out of the copy: a market sale of the copy’s own shares, booked in its ledger', async () => {
  const had = await qtyOf(c1, 'CAP')
  let r = await copy.sellOut(F1, c1, 'NOPE', 1)
  assert.ok(!r.ok && r.status === 400 && /holds no NOPE/.test(r.error), JSON.stringify(r))
  r = await copy.sellOut(F1, c1, 'CAP', 1.5)
  assert.ok(!r.ok && r.status === 400, JSON.stringify(r))
  r = await copy.sellOut(F1, c1, 'CAP', 0.5)
  assert.ok(r.ok, JSON.stringify(r))
  if (!r.ok) return
  assert.match(r.intent.id, /^manual-/)
  await settled(c1, 'CAP', ['filled'], 2)
  const it = (await lastIntent(c1, 'CAP'))!
  assert.equal(it.qty, floorShares(had / 2))
  assert.equal(robinhoodOf(F1).liveOrder(it.order_id!)!.order.orderRef, `lbc:${c1}:${it.id}`)
  assert.equal(await qtyOf(c1, 'CAP'), Math.round((had - it.qty!) * 1e6) / 1e6)
  assert.ok((await cdb.listLedger(c1)).some((x) => x.kind === 'sell' && x.symbol === 'CAP' && x.detail === it.id))
})

await test('out of a stock by the follower’s own hand: it is not opened again while the leader holds theirs', async () => {
  const sitting = async () => (await copy.views(F1)).find((v) => v.id === c1)!.sitting
  // A part sold by hand (CAP, above) is not an exit: nothing sits out.
  assert.deepEqual(await sitting(), [])
  tick('SIT', 50)
  await leaderTrade('SIT', 'BUY', 40) // $2,000
  await settled(c1, 'SIT', ['filled'])
  const had = await qtyOf(c1, 'SIT')
  assert.ok(had > 0, `copy holds ${had} SIT`)
  const others = (await book(c1)).positions.filter((p) => p.symbol !== 'SIT').map((p) => [p.symbol, p.qty])
  // Out of it altogether: only the copy's own shares go, and the stock is left alone from here.
  let r = await copy.sellOut(F1, c1, 'SIT', 1)
  assert.ok(r.ok, JSON.stringify(r))
  await settled(c1, 'SIT', ['filled'], 2)
  assert.equal(await qtyOf(c1, 'SIT'), 0)
  assert.deepEqual((await book(c1)).positions.map((p) => [p.symbol, p.qty]), others) // the rest of the copy as it was
  assert.deepEqual(await sitting(), ['SIT'])
  // The leader adds to what they still hold: not copied, and not said on every fill.
  const n = told.length
  const placed = fx[F1].placed.length
  await leaderTrade('SIT', 'BUY', 20)
  await settled(c1, 'SIT', ['skipped'])
  assert.equal((await lastIntent(c1, 'SIT'))!.reason, 'you sold it out of this copy yourself')
  assert.equal(fx[F1].placed.length, placed)
  assert.equal(await qtyOf(c1, 'SIT'), 0)
  assert.equal(told.slice(n).filter((t) => t.user === F1 && /SIT/.test(t.text)).length, 0)
  // The leader sells a part: nothing is held here, nothing is sold — and it still sits out.
  await leaderTrade('SIT', 'SELL', 30)
  await mirror()
  await sleep(200)
  assert.equal(fx[F1].placed.length, placed)
  assert.deepEqual(await sitting(), ['SIT'])
  // The leader is out of it: from here a position they open anew is a new trade, copied again.
  await leaderTrade('SIT', 'SELL', 30)
  await until('SIT to be free again', async () => !(await sitting()).includes('SIT'))
  await leaderTrade('SIT', 'BUY', 40)
  await settled(c1, 'SIT', ['filled'], 3)
  assert.ok((await qtyOf(c1, 'SIT')) > 0)
  // Sold out by hand once more — and taken up again by the follower's own word, while the leader still holds theirs.
  r = await copy.sellOut(F1, c1, 'SIT', 1)
  assert.ok(r.ok, JSON.stringify(r))
  await settled(c1, 'SIT', ['filled'], 4)
  assert.deepEqual(await sitting(), ['SIT'])
  assert.ok(!(await copy.copyAgain(F2, c1, 'SIT')).ok) // never someone else's copy
  const again = await copy.copyAgain(F1, c1, 'SIT')
  assert.ok(again.ok && again.copy.sitting.length === 0, JSON.stringify(again))
  await leaderTrade('SIT', 'BUY', 10)
  await settled(c1, 'SIT', ['filled'], 5)
  assert.ok((await qtyOf(c1, 'SIT')) > 0)
  // (left tidy for the tests below: the leader and the copy are both out of it)
  await leaderTrade('SIT', 'SELL', 50)
  await until('the copy to be out of SIT', async () => (await qtyOf(c1, 'SIT')) === 0)
})

/* ── the follower's other trading ────────────────────────────────────── */

await test('a normal sell can never sell a copy’s shares', async () => {
  // The compiler: copy shares are not sellable, like a worker's.
  const ctx = { quote: 100, position: 10, workerShares: 0, workersOnSymbol: 0, shortAllowed: false, fractional: true }
  const sell = (quantity: unknown, copyShares: number) => compileTicket({ symbol: 'ABC', action: 'SELL', quantity, orderType: 'MKT' }, { ...ctx, copyShares })
  const all = sell({ kind: 'all' }, 4)
  assert.ok(all.ok && all.plan.quantity === 6, JSON.stringify(all))
  const half = sell({ kind: 'percent', pct: 50 }, 4)
  assert.ok(half.ok && half.plan.quantity === 3, JSON.stringify(half))
  const tooMany = sell({ kind: 'shares', shares: 7 }, 4)
  assert.ok(!tooMany.ok && /You can sell 6 ABC \(4 belong to your copies/.test(tooMany.errors[0]), JSON.stringify(tooMany))
  const none = sell({ kind: 'all' }, 10)
  assert.ok(!none.ok && /no sellable ABC shares \(10 belong to your copies/.test(none.errors[0]), JSON.stringify(none))
  assert.ok(sell({ kind: 'all' }, 0).ok) // nothing changes for a user without copies
  // The real desk, on the follower's real account: everything F1 holds of ABC is the copy's.
  const abc = await qtyOf(c1, 'ABC')
  assert.equal(held(fx[F1], 'ABC'), abc)
  await until('the account to show the shares', () => robinhoodOf(F1).positions.some((p) => p.symbol === 'ABC'))
  const t = await desk.draft(F1, { symbol: 'ABC', action: 'SELL', quantity: { kind: 'all' }, orderType: 'MKT' })
  assert.ok(!t.ok && /no sellable ABC shares .*belong to your copies/.test(t.errors.join(' ')), JSON.stringify(t))
  const one = await desk.draft(F1, { symbol: 'ABC', action: 'SELL', quantity: { kind: 'shares', shares: 0.1 }, orderType: 'MKT' })
  assert.ok(!one.ok && /would open a short/.test(one.errors.join(' ')), JSON.stringify(one))
  // The plain order form (whole shares, no card) is held to the same rule.
  const cap = await qtyOf(c1, 'CAP')
  assert.ok(cap > 4 && held(fx[F1], 'CAP') === cap, `copy holds ${cap} CAP`)
  const placed = fx[F1].placed.length
  const res = await as(F1).request('/broker/orders?broker=robinhood', json({ symbol: 'CAP', action: 'SELL', quantity: 4, orderType: 'MKT', tif: 'DAY' }))
  assert.equal(res.status, 400)
  assert.match(((await res.json()) as { error: string }).error, /You can sell 0 CAP here — .* belong to your copies/)
  await sleep(200)
  assert.equal(fx[F1].placed.length, placed)
  // With shares of their own beside the copy's, exactly their own can be sold.
  const buy = await desk.draft(F1, { symbol: 'ABC', action: 'BUY', quantity: { kind: 'shares', shares: 2 }, orderType: 'MKT' })
  if (!buy.ok) throw new Error(buy.errors.join('; '))
  const ok = await desk.approve(F1, buy.ticket.id, buy.ticket.planHash)
  if (!ok.ok) throw new Error(ok.error)
  await until('F1’s own 2 ABC', () => held(fx[F1], 'ABC') === Math.round((abc + 2) * 1e6) / 1e6 && robinhoodOf(F1).positions.find((p) => p.symbol === 'ABC')?.quantity === held(fx[F1], 'ABC'))
  assert.equal(await qtyOf(c1, 'ABC'), abc) // a ticket's fill is not the copy's
  const mine = await desk.draft(F1, { symbol: 'ABC', action: 'SELL', quantity: { kind: 'all' }, orderType: 'MKT' })
  assert.ok(mine.ok && mine.ticket.plan.quantity === 2, JSON.stringify(mine))
})

await test('the portfolio shows the copy as a sub-account: its shares inside the holding, told apart', async () => {
  // (The broker's own account reading trails a fill by a moment.)
  await until('the portfolio to show F1’s own 2 shares', async () => (await portfolioLive(F1)).holdings.find((h) => h.symbol === 'ABC')?.quantity === held(fx[F1], 'ABC'))
  const p = await portfolioLive(F1)
  assert.equal(p.copies?.length, 1)
  const cv = p.copies![0]
  assert.equal(cv.id, c1)
  assert.deepEqual(cv.leader, { id: L, name: 'Lena Leader' })
  assert.equal(cv.live, true)
  const abc = p.holdings.find((h) => h.symbol === 'ABC')!
  assert.equal(abc.copyQty, await qtyOf(c1, 'ABC'))
  assert.equal(Math.round((abc.quantity - abc.copyQty!) * 1e6) / 1e6, 2) // their own shares
  assert.equal(abc.parts[0].copyQty, abc.copyQty)
  // The view adds up: value = cash + shares at the last price; gain = value − money put in.
  await until('every position priced', async () => (await copy.views(F1))[0].positions.every((x) => !x.stale))
  const v = (await copy.views(F1))[0]
  assert.equal(v.value, cents(v.cash + v.positions.reduce((s, x) => s + x.qty * x.last, 0)))
  assert.equal(v.gain, cents(v.value - v.putIn))
  assert.equal(v.positions.find((x) => x.symbol === 'ABC')!.name, 'ABC Inc')
  // Someone without copies sees the old picture.
  const none = await portfolioLive(L)
  assert.deepEqual(none.copies, [])
  assert.ok(none.holdings.every((h) => h.copyQty === undefined))
  // The detail tells it in plain sentences, newest first.
  const d = (await copy.detail(F1, c1))!
  assert.ok(d.log.length > 10 && d.log.every((x, i) => i === 0 || d.log[i - 1].at >= x.at))
  assert.ok(d.log.some((x) => /^Bought .* ABC at \$100\.20 \(\$\d+\.\d\d\)\.$/.test(x.text)), JSON.stringify(d.log.slice(0, 5)))
  assert.ok(d.log.some((x) => x.kind === 'skipped' && /Skipped buying SLP — price ran away/.test(x.text)))
  assert.ok(d.log.some((x) => x.kind === 'rehearsed' && /Rehearsal, nothing was sent — would have sent: buy 0\.8 RHS/.test(x.text)))
  assert.equal(ledgerText({ kind: 'deposit', symbol: null, qty: null, price: null, amount: 2000, detail: null }), 'Added $2,000.00.')
  assert.ok(d.intents.length >= 10 && d.intents.every((i) => !('leader_ref' in i)))
})

/* ── the safety net ──────────────────────────────────────────────────── */

await test('a copy that lost the share of its money the follower set stops and sells everything', async () => {
  const v = (await copy.views(F2))[0]
  assert.deepEqual(v.positions.map((p) => p.symbol).sort(), ['PAU', 'QUE', 'TWO'])
  const n = told.length
  const placed0 = fx[F2].placed.length
  assert.ok(v.value > 982 && v.value < 990, `value ${v.value}`) // down about $15 on the TWO sold and held at 90
  // F2 tightens their own limit: stop when the copy is 2% under the $1,000 put in ($980). Nothing happens yet…
  const set = await copy.updateSettings(F2, c2, { stopAtPct: 2 })
  assert.ok(set.ok, JSON.stringify(set))
  await copy.__tick()
  assert.equal((await cdb.getLink(c2))!.status, 'active')
  // …until TWO falls to 60 and takes the copy under it.
  tick('TWO', 60)
  await until('the copy to stop', async () => (await cdb.getLink(c2))!.status === 'stopped', 15_000)
  await sleep(300)
  const link = (await cdb.getLink(c2))!
  assert.equal(link.stop_reason, 'stop-loss')
  assert.ok(link.stopped_at! > 0)
  for (const s of ['PAU', 'QUE', 'TWO']) assert.equal(held(fx[F2], s), 0, `${s} sold`)
  assert.deepEqual(fx[F2].placed.slice(placed0).map((p) => p.split(' ').slice(0, 2).join(' ')), ['sell market', 'sell market', 'sell market'])
  const b = await book(c2)
  assert.deepEqual(b.positions, [])
  assert.equal(b.cash, 0) // nothing is set aside any more
  // Everything that happened is in F2's own account, to the cent: what the copy lost is what the account lost.
  const d = (await copy.detail(F2, c2))!
  assert.equal(d.status, 'stopped')
  assert.equal(d.stopReason, 'stop-loss')
  assert.ok(d.gain < -30 && d.gain > -45, `gain ${d.gain}`)
  assert.ok(Math.abs(fx[F2].cash - (20_000 + d.gain)) < 0.005, `account ${fx[F2].cash} vs copy gain ${d.gain}`)
  assert.deepEqual([...copy.copyShares(F2)], [])
  assert.deepEqual(await copy.views(F2), [])
  const mine = told.slice(n).filter((t) => t.user === F2).map((t) => t.text)
  assert.ok(mine.some((t) => /is stopping \(stop-loss\): its value \$\d+\.\d\d is 2% or more below the \$1,000\.00 put in\. Its shares are being sold\./.test(t)), JSON.stringify(mine))
  assert.ok(mine.some((t) => /is closed \(stop-loss\)\. \$\d+\.\d\d is no longer set aside/.test(t)), JSON.stringify(mine))
  // F1 holds TWO too, but is far from its own 40%: untouched. And a stopped copy mirrors nothing.
  assert.equal((await cdb.getLink(c1))!.status, 'active')
  const placed = fx[F2].placed.length
  tick('AFT', 10)
  await leaderTrade('AFT', 'BUY', 1000)
  await settled(c1, 'AFT', ['filled'])
  assert.equal(fx[F2].placed.length, placed)
  assert.deepEqual(await intents(c2, 'AFT'), [])
  const again = await copy.stopCopy(F2, c2, 'sell')
  assert.ok(!again.ok && again.status === 409, JSON.stringify(again))
})

/* ── a follower without a broker ─────────────────────────────────────── */

await test('a follower whose broker is gone: buys are skipped, said once a day — and nothing crashes', async () => {
  const c3 = await start(F3, 500)
  robinhoodOf(F3).stop()
  await sleep(200)
  const n = told.length
  tick('NOB', 25)
  await leaderTrade('NOB', 'BUY', 2000)
  await settled(c3, 'NOB', ['skipped'])
  await settled(c1, 'NOB', ['filled']) // everyone else is copied as usual
  assert.equal((await lastIntent(c3, 'NOB'))!.reason, 'broker not connected')
  await leaderTrade('NOB', 'BUY', 2000)
  await settled(c3, 'NOB', ['skipped'], 2)
  await settled(c1, 'NOB', ['filled'], 2)
  const mine = told.slice(n).filter((t) => t.user === F3)
  assert.equal(mine.length, 1, JSON.stringify(mine))
  assert.match(mine[0].text, /Robinhood is not connected, so trades cannot be copied/)
  assert.equal((await cdb.listLedger(c3)).filter((r) => r.kind === 'note').length, 1)
  assert.deepEqual(fx[F3].placed, [])
  assert.deepEqual(await book(c3), { cash: 500, positions: [], putIn: 500, deposited: 500, withdrawn: 0 })
  // Stopping needs no broker when there is nothing to sell.
  const s = await copy.stopCopy(F3, c3, 'sell')
  assert.ok(s.ok && s.copy.status === 'stopped', JSON.stringify(s))
})

await test('stop and sell while the market is closed: the sales wait for the open, then the copy is over', async () => {
  robinhoodOf(F3).start()
  await until('F3’s book back', () => robinhoodOf(F3).connection === 'connected' && robinhoodOf(F3).summary.availableFunds != null)
  const c6 = await start(F3, 500)
  tick('STP', 20)
  await leaderTrade('STP', 'BUY', 5000) // 10% of the leader's account → about $50 of this copy
  await settled(c6, 'STP', ['filled'])
  const qty = await qtyOf(c6, 'STP')
  assert.ok(qty > 2 && held(fx[F3], 'STP') === qty, `F3 holds ${qty} STP`)
  clock.ms = CLOSED
  const n = told.length
  const r = await copy.stopCopy(F3, c6, 'sell')
  assert.ok(r.ok && r.copy.status === 'stopping' && r.copy.stopReason === 'stopped by you', JSON.stringify(r))
  await copy.__tick()
  const it = (await lastIntent(c6, 'STP'))!
  assert.deepEqual([it.side, it.status, it.reason, it.qty], ['sell', 'queued', 'market closed', qty])
  assert.equal(held(fx[F3], 'STP'), qty) // nothing sold yet
  // A stopping copy takes nothing new: no buy of the leader's, no money in.
  await leaderTrade('STP', 'BUY', 1000)
  await mirror()
  assert.equal((await intents(c6, 'STP')).filter((i) => i.side === 'buy').length, 1)
  const d = await copy.deposit(F3, c6, 50)
  assert.ok(!d.ok && d.status === 409, JSON.stringify(d))
  tick('STP', 19)
  clock.ms = RTH
  await until('the copy to be over', async () => (await cdb.getLink(c6))!.status === 'stopped')
  await sleep(300)
  assert.equal(held(fx[F3], 'STP'), 0)
  assert.equal((await lastIntent(c6, 'STP'))!.avg_price, 19)
  assert.equal((await book(c6)).cash, 0)
  const back = cents(500 - qty * 20 + qty * 19 - 0.01) // bought at 20, sold at 19, Robinhood's fee on the sale
  assert.equal(fx[F3].cash, cents(3000 - 500 + back))
  const mine = told.slice(n).filter((t) => t.user === F3).map((t) => t.text)
  assert.ok(mine.some((t) => /is stopping \(stopped by you\)\. Its shares are being sold\./.test(t)), JSON.stringify(mine))
  assert.ok(mine.some((t) => t.includes(`is closed (stopped by you). $${back.toFixed(2)} is no longer set aside`)), JSON.stringify(mine))
})

/* ── after a restart ─────────────────────────────────────────────────── */

await test('what a restart leaves behind: a stale planned buy is dropped, an order that never reached the broker is failed', async () => {
  const now = Date.now()
  const row = (id: string, patch: Partial<cdb.CopyIntentRow>): cdb.CopyIntentRow => ({ id, copy_id: c1, leader_ref: `test:${id}`, symbol: 'OLD', side: 'buy', status: 'planned', reason: null, detail: null, notional: 20, qty: null, ref_price: 100, order_id: null, filled_qty: 0, avg_price: null, created_at: now, updated_at: now, ...patch })
  assert.ok(await cdb.createIntent(row('ci_stale', { created_at: now - 16 * 60_000 }), []))
  assert.ok(await cdb.createIntent(row('ci_lost', { status: 'sent', qty: 0.2, order_id: 999_999_999_999, updated_at: now - 60_000 }), []))
  const placed = fx[F1].placed.length
  await until('both settled', async () => (await cdb.getIntent('ci_stale'))!.status !== 'planned' && (await cdb.getIntent('ci_lost'))!.status !== 'sent')
  assert.deepEqual([(await cdb.getIntent('ci_stale'))!.status, (await cdb.getIntent('ci_stale'))!.reason], ['skipped', 'too late'])
  assert.deepEqual([(await cdb.getIntent('ci_lost'))!.status, (await cdb.getIntent('ci_lost'))!.reason], ['failed', 'the order was not found at the broker'])
  assert.equal(fx[F1].placed.length, placed)
})

/* ── stopping ────────────────────────────────────────────────────────── */

await test('stop and keep: the shares become the follower’s own, nothing is sold, the cash is free again', async () => {
  const b = await book(c1)
  assert.ok(b.positions.length >= 5, JSON.stringify(b.positions))
  const shares = new Map(fx[F1].shares)
  const placed = fx[F1].placed.length
  const before = (await copy.views(F1))[0]
  const r = await copy.stopCopy(F1, c1, 'keep')
  assert.ok(r.ok && r.copy.status === 'stopped' && r.copy.stopReason === 'stopped by you', JSON.stringify(r))
  await sleep(300)
  assert.equal(fx[F1].placed.length, placed) // nothing sold
  assert.deepEqual([...fx[F1].shares], [...shares])
  const rows = await cdb.listLedger(c1)
  assert.deepEqual(rows.filter((x) => x.kind === 'release').map((x) => [x.symbol, x.qty]).sort(), b.positions.map((p) => [p.symbol, p.qty]).sort())
  assert.deepEqual((await book(c1)).positions, [])
  assert.equal((await book(c1)).cash, 0)
  assert.deepEqual([...copy.copyShares(F1)], [])
  // Kept shares are money taken out in kind — not a loss: the result is what the copy really made.
  const d = (await copy.detail(F1, c1))!
  assert.ok(Math.abs(d.gain - before.gain) < 0.05 && d.gain > -150, `gain ${d.gain}, was ${before.gain}`)
  assert.equal(d.value, 0)
  // They are ordinary shares now: a normal sell reaches all of them.
  await until('the account to settle', () => robinhoodOf(F1).positions.find((p) => p.symbol === 'ABC')?.quantity === held(fx[F1], 'ABC'))
  const t = await desk.draft(F1, { symbol: 'ABC', action: 'SELL', quantity: { kind: 'all' }, orderType: 'MKT' })
  assert.ok(t.ok && Math.abs(t.ticket.plan.quantity - held(fx[F1], 'ABC')) < 1e-6, JSON.stringify(t))
  // The whole of the follower's cash is free again, and a new copy of the same leader can start.
  const c4 = await start(F1, 100)
  assert.notEqual(c4, c1)
  assert.ok((await copy.stopCopy(F1, c4, 'sell')).ok)
})

/* ── who sees what ───────────────────────────────────────────────────── */

await test('the overview: whom I may copy, my copies — and of the people copying me, names and dates only', async () => {
  const c5 = await start(F2, 250)
  const mine = await copy.overview(F2)
  assert.equal(mine.live, true)
  assert.deepEqual(mine.leaders, [{ id: L, name: 'Lena Leader', copying: true }])
  assert.deepEqual(mine.copies.map((c) => [c.id, c.status]), [[c5, 'active'], [c2, 'stopped']])
  assert.deepEqual(mine.followers, [])
  assert.deepEqual((await copy.overview(X)).leaders, []) // nobody invited them
  const lead = await copy.overview(L)
  assert.deepEqual(lead.copies, [])
  assert.deepEqual([...new Set(lead.followers.flatMap((f) => Object.keys(f)))].sort(), ['id', 'name', 'since', 'status'])
  // Everyone L invited, and where each stands: copying, or invited and not started (yet, or any more).
  assert.equal(lead.followers.find((f) => f.id === F2)?.status, 'active')
  assert.equal(lead.followers.find((f) => f.id === F4)?.status, 'invited')
  assert.ok(!/cash|putIn|value|amount/i.test(JSON.stringify(lead.followers)), 'never an amount')
  // The leader takes the invitations back: buys stop being copied (said once), and nobody can start.
  for (const u of [F1, F2, F3, F4]) await copy.uninvite(L, u)
  __setCopyTimings({ cache: 0 })
  const n = told.length
  tick('OFF', 10)
  await leaderTrade('OFF', 'BUY', 1000)
  await settled(c5, 'OFF', ['skipped'])
  assert.equal((await lastIntent(c5, 'OFF'))!.reason, 'the leader took the invitation back')
  assert.equal(told.slice(n).filter((t) => t.user === F2 && /took back the invitation/.test(t.text)).length, 1)
  assert.deepEqual((await copy.overview(F2)).leaders, [])
  // …and the leader still sees who is copying them, until that person stops.
  assert.deepEqual((await copy.overview(L)).followers.map((f) => [f.id, f.status]), [[F2, 'active']])
  const r = await copy.startCopy(F3, L, 100, {}, COPY_CONSENT_VERSION)
  assert.ok(!r.ok && r.status === 403, JSON.stringify(r))
  assert.ok((await copy.stopCopy(F2, c5, 'keep')).ok)
})

await test('a copy keeps the line of what it has been worth: noted at every trade, read only by its owner', async () => {
  const line = (await copy.history(F1, c1))!
  assert.ok(line.length >= 3, `only ${line.length} points`) // (its start, its trades, and now)
  assert.ok(line.every((p, i) => p.value >= 0 && p.putIn >= 0 && (i === 0 || p.at >= line[i - 1].at)), 'in order, with what was put in beside it')
  assert.ok(Date.now() - line.at(-1)!.at < 5_000, 'it ends now')
  assert.equal(await copy.history(F2, c1), null) // never someone else’s
  assert.equal(await copy.history(L, c1), null) // not even the person copied
  const res = await as(F1).request(`/copy/${c1}/history`)
  assert.equal(res.status, 200)
  assert.equal((await as(L).request(`/copy/${c1}/history`)).status, 404)
})

/* ── another server ──────────────────────────────────────────────────── */

await test('across servers: a code links two installations, signals arrive sealed and signed, and the follower’s own server places the orders', async () => {
  const { serve } = await import('@hono/node-server')
  const fed = await import('../server/lib/copy/fed')
  const { fedRoute } = await import('../server/routes/fed')
  const web = new Hono()
  web.route('/api/fed', fedRoute)
  const server = serve({ fetch: web.fetch, port: 0, hostname: '127.0.0.1' })
  await new Promise<void>((r) => server.once('listening', () => r()))
  const port = (server.address() as { port: number }).port
  const there = `http://127.0.0.1:${port}` // the copied person's server
  const here = `http://localhost:${port}` // "another" server: the follower's
  fed.__setFedInsecure(true)
  fed.__setFedTimings({ beat: 150, retryMin: 80, retryMax: 300, ping: 60_000, stale: 5_000, downTell: 300, flat: 3_600_000, flatGrace: 0 })
  __setCopyTimings({ flatGrace: 0 } as never)
  try {
    fed.__setFedSelfUrl(there)
    await fed.startFed()
    // Being copied from elsewhere has the same terms as being copied here.
    let inv = await fed.createInvite(L, null)
    assert.ok(!inv.ok && inv.status === 400 && /terms of being copied/.test(inv.error), JSON.stringify(inv))
    // A code nobody has used can be taken back: it then links nobody.
    const dropped = await fed.createInvite(L, COPY_LEADER_TERMS_VERSION)
    assert.ok(dropped.ok)
    assert.equal((await fed.remoteState(L)).openInvites, 1)
    assert.equal(await fed.cancelInvites(L), 1)
    assert.equal((await fed.remoteState(L)).openInvites, 0)
    inv = await fed.createInvite(L, COPY_LEADER_TERMS_VERSION)
    assert.ok(inv.ok, JSON.stringify(inv))
    if (!inv.ok) return
    // The code holds an address, a token and the fingerprint of a key — nothing about anyone's account.
    assert.match(inv.code, /^lbr1\./)
    const inside = JSON.parse(Buffer.from(inv.code.slice(5), 'base64url').toString('utf8')) as Record<string, string>
    assert.deepEqual(Object.keys(inside).sort(), ['k', 't', 'u'])
    assert.equal(inside.u, there)
    const spare = await fed.createInvite(L, COPY_LEADER_TERMS_VERSION)

    fed.__setFedSelfUrl(here)
    let link = await fed.linkWith(F3, 'not a code')
    assert.ok(!link.ok && link.status === 400, JSON.stringify(link))
    if (dropped.ok) {
      link = await fed.linkWith(F3, dropped.code)
      assert.ok(!link.ok && link.status === 404, JSON.stringify(link))
    }
    // A code that names another key than the server answers with: someone stands in between — nothing is linked.
    assert.ok(spare.ok)
    if (spare.ok) {
      const forged = `lbr1.${Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(spare.code.slice(5), 'base64url').toString('utf8')), k: '0'.repeat(32) })).toString('base64url')}`
      link = await fed.linkWith(F3, forged)
      assert.ok(!link.ok && link.status === 502 && /could not prove/.test(link.error), JSON.stringify(link))
      assert.equal((await fed.remoteState(F3)).leaders.length, 0)
    }
    link = await fed.linkWith(F3, inv.code)
    assert.ok(link.ok, JSON.stringify(link))
    if (!link.ok) return
    const P = link.leader.id
    assert.match(P, /^peer:pl_/)
    assert.equal(link.leader.host, `127.0.0.1:${port}`)
    // A code works once.
    const again = await fed.linkWith(F2, inv.code)
    assert.ok(!again.ok && again.status === 404, JSON.stringify(again))
    await until('the link to be up', async () => (await fed.remoteState(F3)).leaders[0]?.connected === true)
    const mine = (await fed.remoteState(F3)).leaders[0]
    assert.ok(mine.status === 'active' && mine.rttMs != null && mine.rttMs >= 0, JSON.stringify(mine))
    const theirs = await fed.remoteState(L)
    assert.equal(theirs.peers.length, 1)
    assert.ok(theirs.peers[0].connected && theirs.peers[0].status === 'active')
    const peerId = theirs.peers[0].id
    // Without the signature of a linked server the door stays shut.
    assert.equal((await fetch(`${there}/api/fed/feed`)).status, 401)
    assert.equal((await fetch(`${there}/api/fed/ping`, { headers: { authorization: `Fed ${peerId}.${Date.now()}.abc.AAAA` } })).status, 401)

    // The follower starts the copy on their own server, of a person who has no account there. Nobody else may use the link.
    const no = await copy.startCopy(F2, P, 500, {}, COPY_CONSENT_VERSION)
    assert.ok(!no.ok && no.status === 403, JSON.stringify(no))
    const r = await copy.startCopy(F3, P, 1000, {}, COPY_CONSENT_VERSION)
    assert.ok(r.ok, JSON.stringify(r))
    if (!r.ok) return
    const c = r.copy.id
    assert.equal(r.copy.leader.id, P)
    await until('the copy to have started', () => Date.now() > r.copy.since + 20)

    // The leader buys on their server: the follower's server sizes it by its own copy and places it at its own broker.
    const placed = fx[F3].placed.length
    tick('FED', 40)
    const eq = equity()
    await leaderTrade('FED', 'BUY', 100) // $4,000
    await settled(c, 'FED', ['filled'])
    let it = (await lastIntent(c, 'FED'))!
    assert.equal(it.qty, floorShares(cents((4000 / eq) * 1000) / 40))
    assert.equal(fx[F3].placed[placed], `buy market ${it.qty} FED`)
    // How long the signal took is kept with the order, and said.
    await until('the delay to be noted', async () => (await cdb.getIntent(it.id))?.lag_ms != null)
    assert.ok((await fed.remoteState(F3)).leaders[0].lagMs != null)
    assert.ok((await copy.detail(F3, c))!.log.some((x) => /Bought .* FED/.test(x.text) && /known here .* after it filled/.test(x.text)))
    // What crossed says nothing of the leader's money: a share of the account, never an amount.
    const sent = JSON.parse((await pool.query(`SELECT payload FROM fed_outbox WHERE leader_id = $1 ORDER BY seq DESC LIMIT 1`, [L])).rows[0].payload) as Record<string, unknown>
    assert.deepEqual(Object.keys(sent).sort(), ['at', 'cover', 'fills', 'flat', 'fraction', 'order', 'paper', 'price', 'ratio', 'side', 'symbol'])
    assert.ok(Math.abs((sent.ratio as number) - 4000 / eq) < 1e-9)

    // A sale of half sells half of what the copy holds.
    const had = await qtyOf(c, 'FED')
    await leaderTrade('FED', 'SELL', 50)
    await settled(c, 'FED', ['filled'], 2)
    assert.equal(await qtyOf(c, 'FED'), Math.round((had - floorShares(had / 2)) * 1e6) / 1e6)

    // Taken back: their new buys no longer reach this server at all; their sales still do.
    assert.ok((await fed.setPeer(L, peerId, 'off')).ok)
    await until('the follower to know', async () => (await fed.remoteState(F3)).leaders[0].status === 'off')
    const n = (await intents(c)).length
    await leaderTrade('FED', 'BUY', 10)
    await mirror()
    await sleep(400)
    assert.equal((await intents(c)).length, n)
    await leaderTrade('FED', 'SELL', 30) // half of their 60
    await settled(c, 'FED', ['filled'], 3)
    const left = await qtyOf(c, 'FED')
    assert.ok(left > 0)

    // The other server goes away: after a while the follower is told that nothing reaches the copy — and told again when it is back.
    assert.ok((await fed.setPeer(L, peerId, 'active')).ok)
    const before = told.length
    const closed = new Promise<void>((res) => server.close(() => res()))
    ;(server as unknown as { closeAllConnections?: () => void }).closeAllConnections?.()
    await closed
    await until('the follower to hear that the link is down', () => told.slice(before).some((t) => t.user === F3 && /cannot be reached since/.test(t.text)), 15_000)
    assert.equal((await fed.remoteState(F3)).leaders[0].connected, false)
    // While it is down the leader sells everything (the fills are kept, numbered, on their side)…
    await leaderTrade('FED', 'SELL', 30)
    await mirror()
    await sleep(200)
    assert.equal(await qtyOf(c, 'FED'), left)
    // …and when it is back, what was missed arrives and is applied.
    const server2 = serve({ fetch: web.fetch, port, hostname: '127.0.0.1' })
    try {
      await until('the link to be back', async () => (await fed.remoteState(F3)).leaders[0].connected === true, 15_000)
      await until('the missed sale to be made', async () => (await qtyOf(c, 'FED')) === 0, 15_000)
      assert.ok(told.slice(before).some((t) => t.user === F3 && /is back; it was down/.test(t.text)))

      // A sale that never became a signal at all (made while the leader's own server was off): their server says what they no longer hold.
      tick('GON', 20)
      await leaderTrade('GON', 'BUY', 100)
      await settled(c, 'GON', ['filled'])
      assert.ok((await qtyOf(c, 'GON')) > 0)
      fxSell(L, 'GON') // (the shares leave the leader's account without a fill ever being reported)
      await until('the leader to be seen flat', () => robinhoodOf(L).positions.every((p) => p.symbol !== 'GON' || p.quantity === 0))
      await fed.flatPass()
      await fed.flatPass()
      await until('the copy to be out of GON', async () => (await qtyOf(c, 'GON')) === 0, 15_000)
      assert.ok((await copy.detail(F3, c))!.log.some((x) => /holds no GON any more/.test(x.text)))

      // Removed on the copied side: the follower is told, and can take the link away.
      assert.ok((await fed.setPeer(L, peerId, 'gone')).ok)
      await until('the follower to know it is gone', async () => (await fed.remoteState(F3)).leaders[0]?.status === 'gone')
      assert.ok(told.some((t) => t.user === F3 && /was removed on their server/.test(t.text)))
      const busy = await fed.unlink(F3, P)
      assert.ok(!busy.ok && busy.status === 409, JSON.stringify(busy))
      assert.ok((await copy.stopCopy(F3, c, 'keep')).ok)
      assert.ok((await fed.unlink(F3, P)).ok)
      assert.equal((await fed.remoteState(F3)).leaders.length, 0)
      assert.equal((await fed.remoteState(L)).peers.length, 0)
    } finally {
      fed.__stopFed()
      const done = new Promise<void>((res) => server2.close(() => res()))
      ;(server2 as unknown as { closeAllConnections?: () => void }).closeAllConnections?.()
      await done
    }
  } finally {
    fed.__stopFed()
    fed.__setFedSelfUrl(null)
    fed.__setFedInsecure(false)
    __setCopyTimings({ flatGrace: 120_000 } as never)
    if (server.listening) server.close()
  }
})

/* ── the routes ──────────────────────────────────────────────────────── */

await test('the routes: each user’s own, the server switch the admin’s alone', async () => {
  let res = await as(F1).request('/copy/consent')
  const consent = (await res.json()) as { version: string; text: string }
  assert.equal(consent.version, COPY_CONSENT_VERSION)
  for (const needle of ['You decide', 'No advice', 'your own brokerage account', 'stop at any time', 'can lose money', 'do not predict', 'prices can be better or worse', 'No liability']) assert.ok(consent.text.includes(needle), needle)
  res = await as(F1).request('/copy')
  assert.equal(res.status, 200)
  assert.deepEqual(Object.keys((await res.json()) as object).sort(), ['copies', 'followers', 'free', 'leaders', 'live', 'remote'])
  // Starting without accepting the terms, or with a body that is not right.
  res = await as(F1).request('/copy', json({ leaderId: L, amount: 100 }))
  assert.equal(res.status, 400)
  assert.match(((await res.json()) as { error: string }).error, /terms/)
  res = await as(F1).request('/copy', json({ leaderId: L, amount: '100', consent: true }))
  assert.equal(res.status, 400)
  res = await as(F1).request('/copy', json({ leaderId: L, amount: 100, consent: true }))
  assert.equal(res.status, 403) // the leader switched it off above
  // Another user's copy is not found — for reading and for every action.
  for (const [path, init] of [[`/copy/${c2}`, undefined], [`/copy/${c2}/pause`, json({})], [`/copy/${c2}/stop`, json({ mode: 'keep' })], [`/copy/${c2}/withdraw`, json({ amount: 1 })], [`/copy/${c2}`, json({ settings: { slippagePct: 1 } }, 'PATCH')]] as const)
    assert.equal((await as(F1).request(path, init)).status, 404, path)
  res = await as(F2).request(`/copy/${c2}`)
  assert.equal(res.status, 200)
  assert.equal(((await res.json()) as { status: string }).status, 'stopped')
  res = await as(F2).request(`/copy/${c2}/stop`, json({ mode: 'everything' }))
  assert.equal(res.status, 400)
  // The switch.
  assert.equal((await as(F1).request('/copy/admin')).status, 403)
  assert.equal((await as(F1).request('/copy/admin', json({ live: true }, 'PUT'))).status, 403)
  res = await as(ADM, 'admin').request('/copy/admin')
  assert.deepEqual(await res.json(), { live: true })
  assert.equal((await as(ADM, 'admin').request('/copy/admin', json({ live: 'yes' }, 'PUT'))).status, 400)
  // Switching to rehearsal is written to the server flag. (Only where the flag is not live: a test never flips a live server.)
  const flag = await cdb.getFlag('copy.live')
  if (flag !== '1') {
    __setCopyLive(null)
    res = await as(ADM, 'admin').request('/copy/admin', json({ live: false }, 'PUT'))
    assert.deepEqual(await res.json(), { live: false })
    assert.equal(await cdb.getFlag('copy.live'), '0')
    if (flag == null) await pool.query(`DELETE FROM server_flags WHERE k = 'copy.live'`)
    else await cdb.setFlag('copy.live', flag)
    __setCopyLive(true)
  }
})

await test('from the first trade to the last, the leader was told nothing', () => {
  assert.deepEqual(told.filter((t) => t.user === L), [])
  assert.deepEqual(pushed.filter((p) => p.user === L), [])
  assert.ok(told.length > 20 && told.every((t) => /^Copy of Lena Leader/.test(t.text)), 'every message names the copy it is about')
})

__setCopyLive(null)
for (const u of [L, F1, F2, F3]) robinhoodOf(u).stop()
await cleanup()
console.log(`\n${passed} passed${process.exitCode ? ', some FAILED' : ''}`)
await pool.end()
process.exit(process.exitCode ?? 0)
