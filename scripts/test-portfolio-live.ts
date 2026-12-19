/**
 * The live portfolio (server/lib/portfolio-live.ts) on a fake Robinhood with two accounts — the
 * read-only main one and the Agentic one — plus hand-recorded holdings. No network, real Postgres.
 * Run: pnpm portfolio:test
 */
import assert from 'node:assert/strict'
import { initDb } from '../server/db'
import * as db from '../server/db'
import { pool } from '../server/lib/pg'
import { __setRobinhoodCall, __setRobinhoodClock, __setRobinhoodTimings, robinhoodOf } from '../server/lib/robinhood/broker'
import { effectivePositions, portfolioLive } from '../server/lib/portfolio-live'
import { performanceSeries, scopePortfolio } from '../shared/portfolio'

const USER = 'pf-live-test'
const robinhood = robinhoodOf(USER)
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
let passed = 0
async function test(name: string, fn: () => Promise<void>) {
  try {
    await fn()
    passed++
    console.log(`  ✓ ${name}`)
  } catch (e) {
    console.error(`  ✗ ${name}\n    ${e instanceof Error ? e.stack?.split('\n').slice(0, 4).join('\n    ') : e}`)
    process.exitCode = 1
  }
}
const near = (a: number | null | undefined, b: number, what: string) => assert.ok(a != null && Math.abs(a - b) < 0.011, `${what}: ${a} ≠ ${b}`)

// Thursday 2026-10-01 11:00 New York.
const NOW = Date.parse('2026-10-01T15:00:00Z')
__setRobinhoodClock(() => NOW)
__setRobinhoodTimings({ tick: 3_600_000, quoteHot: 0, quoteIdle: 0, quoteView: 0, legHot: 0, legCold: 0, account: 0, accountView: 0, orders: 0, dayStats: 3_600_000 })

const PX: Record<string, { last: number; close: number }> = { GOOGL: { last: 340, close: 338 }, AMZN: { last: 250, close: 255 }, KO: { last: 86, close: 85 }, PAYX: { last: 101, close: 100 } }
const today = new Date().toISOString()
const fx = {
  main: {
    cash: 12.5,
    positions: [
      { symbol: 'GOOGL', quantity: '3', intraday_quantity: '1', average_buy_price: '330' },
      { symbol: 'AMZN', quantity: '2', intraday_quantity: '0', average_buy_price: '240' },
    ],
    orders: [
      // Bought 1 GOOGL today at 339; sold all 4 KO today at 86.5; a resting GTC sell placed in the app.
      { id: 'm1', symbol: 'GOOGL', side: 'buy', type: 'market', trigger: 'immediate', state: 'filled', quantity: '1', cumulative_quantity: '1', price: null, stop_price: null, time_in_force: 'gfd', placed_agent: 'user', created_at: today, executions: [{ id: 'e1', price: '339', quantity: '1', timestamp: today }] },
      { id: 'm2', symbol: 'KO', side: 'sell', type: 'market', trigger: 'immediate', state: 'filled', quantity: '4', cumulative_quantity: '4', price: null, stop_price: null, time_in_force: 'gfd', placed_agent: 'user', created_at: today, executions: [{ id: 'e2', price: '86.5', quantity: '4', timestamp: today }] },
      { id: 'm3', symbol: 'AMZN', side: 'sell', type: 'limit', trigger: 'immediate', state: 'confirmed', quantity: '1', cumulative_quantity: '0', price: '300', stop_price: null, time_in_force: 'gtc', placed_agent: 'user', created_at: '2026-09-20T15:00:00Z', executions: [] },
      { id: 'm4', symbol: 'AMZN', side: 'buy', type: 'market', trigger: 'immediate', state: 'filled', quantity: '2', cumulative_quantity: '2', price: null, stop_price: null, time_in_force: 'gfd', placed_agent: 'user', created_at: '2026-09-10T15:00:00Z', executions: [{ id: 'e4', price: '240', quantity: '2', timestamp: '2026-09-10T15:00:00Z' }] },
    ],
  },
  agent: { cash: 500, positions: [{ symbol: 'GOOGL', quantity: '1', intraday_quantity: '0', average_buy_price: '335' }], orders: [] as unknown[] },
}
__setRobinhoodCall(async (tool, a) => {
  const args = a as Record<string, any>
  const acct = args.account_number === 'AGENT0002' ? fx.agent : fx.main
  switch (tool) {
    case 'get_accounts':
      return { accounts: [{ account_number: 'MAIN00001', type: 'margin', brokerage_account_type: 'individual', is_default: true, agentic_allowed: false, state: 'active' }, { account_number: 'AGENT0002', type: 'limited_margin', brokerage_account_type: 'individual', nickname: 'Agentic', agentic_allowed: true, state: 'active' }] }
    case 'get_portfolio': {
      const eq = acct.positions.reduce((s, p) => s + Number(p.quantity) * PX[p.symbol].last, 0)
      return { total_value: String(eq + acct.cash), equity_value: String(eq), cash: String(acct.cash), crypto_value: '0', options_value: '0', buying_power: { buying_power: String(acct.cash) } }
    }
    case 'get_equity_positions':
      return { positions: acct.positions }
    case 'get_equity_orders':
      return { orders: acct.orders, next: '' }
    case 'get_equity_quotes':
      return { results: (args.symbols as string[]).map((symbol) => ({ quote: { symbol, last_trade_price: String(PX[symbol]?.last ?? 0), bid_price: '0', ask_price: '0', previous_close: String(PX[symbol]?.close ?? 0), state: 'active' } })) }
    case 'get_equity_fundamentals':
      return { results: [] }
    default:
      throw new Error(`fake: no tool ${tool}`)
  }
})

async function clean() {
  await pool.query('DELETE FROM positions WHERE user_id = $1', [USER])
  await pool.query('DELETE FROM transactions WHERE user_id = $1', [USER])
  await pool.query('DELETE FROM holding_levels WHERE user_id = $1', [USER])
  await pool.query('DELETE FROM rh_orders WHERE user_id = $1', [USER])
}
async function passes(n = 4) {
  for (let i = 0; i < n; i++) {
    await sleep(10)
    await robinhood.__pass()
  }
}

await initDb()
await clean()
console.log('live portfolio')

await test('without a broker the recorded holdings are the portfolio', async () => {
  await db.setPosition(USER, 'GOOGL.US', 2.2, 340)
  const p = await portfolioLive(USER)
  assert.equal(p.live, false)
  assert.deepEqual(p.accounts.map((a) => [a.id, a.name]), [['manual', 'Recorded holdings']])
  assert.equal(p.holdings[0].quantity, 2.2)
})

await test('a connected Robinhood shows every account live; the hand record of the same shares stops counting', async () => {
  await db.setPosition(USER, 'PAYX.US', 5, 90) // kept elsewhere: stays
  await db.saveLevels(USER, 'GOOGL.US', 320, 380)
  robinhood.start(USER)
  for (let i = 0; i < 100 && robinhood.connection !== 'connected'; i++) await sleep(20)
  const release = robinhood.addViewer()
  await passes()
  await portfolioLive(USER) // asks a price for PAYX (not held at Robinhood)
  await passes(2)
  const p = await portfolioLive(USER)
  release()
  assert.equal(p.live, true)
  assert.deepEqual(p.accounts.map((a) => [a.name, a.mask, a.tradable]), [['Robinhood', '0001', false], ['Robinhood · Agentic', '0002', true], ['Elsewhere', null, false]])
  const g = p.holdings.find((h) => h.symbol === 'GOOGL')!
  assert.equal(g.quantity, 4) // 3 in the main account + 1 Agentic — NOT + the 2.2 written down by hand
  assert.deepEqual(g.parts.map((x) => [x.account, x.quantity]), [['rh:0001', 3], ['rh:0002', 1]])
  near(g.avgCost, (3 * 330 + 335) / 4, 'GOOGL average cost')
  assert.equal(g.stopLoss, 320)
  assert.equal(p.holdings.find((h) => h.symbol === 'PAYX')!.parts[0].account, 'manual')
  const rows = await db.listManualPositions(USER)
  assert.ok(rows.find((r) => r.symbol === 'GOOGL.US')!.superseded != null)
  assert.equal(rows.find((r) => r.symbol === 'PAYX.US')!.superseded, null)
})

await test('today’s P&L is exact: held shares against yesterday’s close, today’s buys at their price, a full sale counted', async () => {
  const p = await portfolioLive(USER)
  const main = p.accounts[0]
  // GOOGL: 3 × 340 − 2 × 338 − 1 × 339 = +5 · AMZN: 2 × (250 − 255) = −10 · KO sold out: 4 × (86.5 − 85) = +6
  near(main.dayPnl, 5 - 10 + 6, 'main account today')
  near(main.value, 3 * 340 + 2 * 250 + 12.5, 'main account value')
  near(main.openPnl, 3 * (340 - 330) + 2 * (250 - 240), 'main account open P/L')
  near(p.accounts[1].dayPnl, 1 * (340 - 338), 'agentic today')
  near(p.accounts[1].value, 340 + 500, 'agentic value')
  near(p.totals.value, main.value + p.accounts[1].value + 5 * 101, 'total value')
  near(p.totals.cash, 512.5, 'total cash')
  assert.equal(p.holdings[0].symbol, 'GOOGL') // the largest first
  near(p.holdings.reduce((s, h) => s + h.weight, 0), 100, 'weights')
})

await test('orders and activity: the working order placed at Robinhood, today’s fills first', async () => {
  const p = await portfolioLive(USER)
  assert.deepEqual(p.orders.map((o) => [o.account, o.side, o.symbol, o.type, o.limit, o.orderId]), [['rh:0001', 'SELL', 'AMZN', 'LMT', 300, null]])
  assert.deepEqual(p.fills.filter((f) => f.today).map((f) => `${f.side} ${f.shares} ${f.symbol}`).sort(), ['BUY 1 GOOGL', 'SELL 4 KO'])
  assert.ok(p.fills.some((f) => !f.today && f.symbol === 'AMZN'))
})

await test('narrowing to one account re-sums everything for it', async () => {
  const all = await portfolioLive(USER)
  const one = scopePortfolio(all, 'rh:0002')
  assert.deepEqual(one.accounts.map((a) => a.id), ['rh:0002'])
  assert.deepEqual(one.holdings.map((h) => [h.symbol, h.quantity, Math.round(h.weight)]), [['GOOGL', 1, 100]])
  near(one.totals.value, 840, 'scoped value')
  assert.equal(one.orders.length, 0)
  assert.equal(scopePortfolio(all, null), all)
})

await test('the rest of the app (the AI’s picture, the ticker tape) sees the same live holdings', async () => {
  const pos = await effectivePositions(USER)
  assert.deepEqual(pos.map((x) => [x.symbol, x.quantity]).sort(), [['AMZN.US', 2], ['GOOGL.US', 4], ['PAYX.US', 5]])
  assert.equal(pos.find((x) => x.symbol === 'GOOGL.US')!.stopLoss, 320)
})

await test('the value history takes deposits out: money added is not a gain, a price move is', async () => {
  const h = 3600_000
  const pts = [
    { ts: 0, value: 610, cost: 606 },
    { ts: h, value: 612, cost: 606 }, // +2 made
    { ts: 2 * h, value: 1812, cost: 1806 }, // 1200 added
    { ts: 3 * h, value: 1790, cost: 1806 }, // −22 lost
    { ts: 4 * h, value: 1990, cost: 2010 }, // 204 added (bought a little under cost), −4 beside it
    { ts: 5 * h, value: 2006, cost: 2010 }, // +16 made
  ]
  const p = performanceSeries(pts)
  near(p.added, 1404, 'money added')
  near(p.gain, 2006 - 610 - 1404, 'gain')
  near(p.series[p.series.length - 1].value, 2006, 'ends at the real value')
  near(p.series[0].value, 610 + 1404, 'starts shifted by what was added later')
  assert.ok(Math.abs(p.gainPct - (-8 / (610 + 1404)) * 100) < 0.01)
  // A sale at a profit raises the capital without moving the value: not a deposit.
  near(performanceSeries([{ ts: 0, value: 1000, cost: 900 }, { ts: h, value: 1000, cost: 1000 }]).added, 0, 'a sale is not a flow')
})

robinhood.stop()
await clean()
console.log(`\n${passed} passed`)
await pool.end()
process.exit(process.exitCode ?? 0)
