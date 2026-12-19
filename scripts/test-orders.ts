/**
 * Chat order ("ticket") checks: the buy/sell gate, the compiler and the IBKR order mapping.
 * Pure — no IBKR connection. Run: pnpm orders:test
 */
import assert from 'node:assert/strict'
import { compileTicket, type TicketContext } from '../server/lib/orders/compile'
import { toIbOrder } from '../server/lib/orders/desk'
import { orderCommand } from '../server/ai/order-gate'

let passed = 0
function test(name: string, fn: () => void) {
  try {
    fn()
    passed++
    console.log(`  ✓ ${name}`)
  } catch (e) {
    console.error(`  ✗ ${name}\n    ${e instanceof Error ? e.message : e}`)
    process.exitCode = 1
  }
}

console.log('explicit buy/sell gate')
const gate: [string, boolean, ('BUY' | 'SELL')?][] = [
  ['6 PAYX al', true, 'BUY'],
  ['PAYX 101 limitten 6 hisse al', true, 'BUY'],
  ["AAPL'ın yarısını sat", true, 'SELL'],
  ['hepsini sat', true, 'SELL'],
  ['TSLA açığa sat 5 hisse', true, 'SELL'],
  ['NVDA shortla', true, 'SELL'],
  ['10 tane MSFT alır mısın', true, 'BUY'],
  ['satın al 3 AMZN', true, 'BUY'],
  ['buy 10 NVDA', true, 'BUY'],
  ['please sell all my TSLA', true, 'SELL'],
  ['alalım o zaman', true, 'BUY'],
  ['PAYX almalı mıyım?', false],
  ['alsam mı', false],
  ['alabilir miyim', false],
  ['bu hisse satılır mı', false],
  ['almak mantıklı mı', false],
  ['sakın satma', false],
  ['AAPL alma', false],
  ['ai a al dersem alsin sat dersem satsin', false],
  ['should I buy AAPL?', false],
  ['alış fiyatı ne olmalı', false],
  ['satış baskısı var mı', false],
  ['altın fiyatı', false],
  ['worker’ı kapat', false],
  ['bunları topla', false],
  ['how do I sell?', false],
  ["don't sell yet", false],
  ['PAYX analizi yap', false],
]
for (const [text, want, side] of gate)
  test(`${want ? `${side}` : 'no order'}: “${text}”`, () => {
    const r = orderCommand(text)
    assert.equal(r.create, want)
    if (want && side) assert.equal(r.side, side)
  })
test('a short needs its own word; the edit marker carries the draft id', () => {
  assert.equal(orderCommand('5 TSLA sat').short, false)
  assert.equal(orderCommand('5 TSLA açığa sat').short, true)
  assert.equal(orderCommand('Emir taslağını düzenle (o_abc123XYZ): limit 100 olsun').editOf, 'o_abc123XYZ')
})

console.log('quantity from the live position')
const ctx = (over: Partial<TicketContext> = {}): TicketContext => ({ quote: 100, position: 0, workerShares: 0, workersOnSymbol: 0, shortAllowed: false, now: Date.parse('2026-09-27T16:00:00Z'), ...over })
const spec = (over: Record<string, unknown> = {}) => ({ symbol: 'abc', action: 'BUY', quantity: { kind: 'shares', shares: 6 }, orderType: 'LMT', limitPrice: 99.5, ...over })
test('a limit buy: one order, value and position 0 → +6', () => {
  const r = compileTicket(spec(), ctx())
  assert.ok(r.ok, !r.ok ? r.errors.join('; ') : '')
  if (!r.ok) return
  assert.equal(r.plan.orders.length, 1)
  assert.equal(r.summary.headline, 'BUY 6 ABC · LMT 99.50 · day')
  assert.equal(r.summary.notional, 597)
  assert.equal(r.summary.positionText, 'ABC position 0 → +6')
  assert.ok(r.summary.warnings.some((w) => w.includes('No stop is attached')))
})
test('“sell all” sells only what workers do not hold', () => {
  const r = compileTicket(spec({ action: 'SELL', quantity: { kind: 'all' }, orderType: 'MKT', limitPrice: undefined }), ctx({ position: 10, workerShares: 6, workersOnSymbol: 1 }))
  assert.ok(r.ok, !r.ok ? r.errors.join('; ') : '')
  if (!r.ok) return
  assert.equal(r.plan.quantity, 4)
  assert.equal(r.summary.positionText, 'ABC position +10 → +6 (6 of it held by workers — untouched)')
})
test('selling more than the free shares is refused unless the user said “short”', () => {
  const sell = spec({ action: 'SELL', quantity: { kind: 'shares', shares: 10 }, orderType: 'LMT', limitPrice: 101 })
  const plain = compileTicket(sell, ctx({ position: 4 }))
  assert.ok(!plain.ok && plain.errors[0].includes('would open a short of 6'))
  const short = compileTicket({ ...sell, short: true }, ctx({ position: 4, shortAllowed: true }))
  assert.ok(short.ok, !short.ok ? short.errors.join('; ') : '')
  if (short.ok) assert.ok(short.summary.warnings.some((w) => w.includes('Opens a short of 6')))
  const beside = compileTicket({ ...sell, short: true }, ctx({ position: 10, workerShares: 6, workersOnSymbol: 1, shortAllowed: true }))
  assert.ok(!beside.ok && beside.errors[0].includes('a worker trades ABC'))
})
test('notional and percent sizing', () => {
  const n = compileTicket(spec({ quantity: { kind: 'notional', usd: 1000 }, limitPrice: 180 }), ctx())
  assert.ok(n.ok && n.plan.quantity === 5)
  const p = compileTicket(spec({ action: 'SELL', quantity: { kind: 'percent', pct: 50 }, orderType: 'MKT', limitPrice: undefined }), ctx({ position: 7 }))
  assert.ok(p.ok && p.plan.quantity === 3)
  const none = compileTicket(spec({ action: 'SELL', quantity: { kind: 'all' }, orderType: 'MKT', limitPrice: undefined }), ctx({ position: 6, workerShares: 6, workersOnSymbol: 1 }))
  assert.ok(!none.ok && none.errors[0].includes('managed by a worker'))
})
test('a stop or trigger already past the market is flagged', () => {
  const warns = (over: Record<string, unknown>) => {
    const r = compileTicket(spec({ limitPrice: undefined, ...over }), ctx())
    assert.ok(r.ok, !r.ok ? r.errors.join('; ') : '')
    return r.ok ? r.summary.warnings.filter((w) => w.includes('triggers at once')) : []
  }
  assert.equal(warns({ orderType: 'MIT', triggerPrice: 95 }).length, 0) // buy if it falls to 95
  assert.equal(warns({ orderType: 'MIT', triggerPrice: 101 }).length, 1)
  assert.equal(warns({ orderType: 'STP', stopPrice: 102 }).length, 0) // buy if it breaks above 102
  assert.equal(warns({ orderType: 'STP', stopPrice: 98 })[0], 'The stop 98.00 is already reached at the last price 100.00 — it triggers at once.')
})
test('a market order needs a live quote', () => {
  const r = compileTicket(spec({ orderType: 'MKT', limitPrice: undefined }), ctx({ quote: null }))
  assert.ok(!r.ok && r.errors[0].includes('needs a live quote'))
})

console.log('bracket: protection for a new position only')
test('a limit buy with stop and target becomes a 3-order IBKR bracket', () => {
  const r = compileTicket(spec({ bracket: { stopLoss: 97, takeProfit: 104 } }), ctx())
  assert.ok(r.ok, !r.ok ? r.errors.join('; ') : '')
  if (!r.ok) return
  assert.deepEqual(r.plan.orders.map((o) => [o.key, o.action, o.orderType, o.limitPrice ?? o.stopPrice, o.parentKey]), [
    ['O', 'BUY', 'LMT', 99.5, null],
    ['O.TP', 'SELL', 'LMT', 104, 'O'],
    ['O.SL', 'SELL', 'STP', 97, 'O'],
  ])
  assert.equal(r.summary.maxLoss, 15)
})
test('touch and trailing orders take a stop and target too (paper-verified); auction orders do not', () => {
  const mit = compileTicket(spec({ orderType: 'MIT', limitPrice: undefined, triggerPrice: 95, bracket: { stopLoss: 90, takeProfit: 110 } }), ctx())
  assert.ok(mit.ok && mit.plan.orders.length === 3 && mit.summary.maxLoss === 30)
  const moc = compileTicket(spec({ orderType: 'MOC', limitPrice: undefined, bracket: { stopLoss: 90 } }), ctx())
  assert.ok(!moc.ok && moc.errors[0].includes('auction'))
})
test('a stop on the wrong side, or on a closing sell, is refused', () => {
  const wrong = compileTicket(spec({ bracket: { stopLoss: 100 } }), ctx())
  assert.ok(!wrong.ok && wrong.errors[0].includes('must be below'))
  const closing = compileTicket(spec({ action: 'SELL', limitPrice: 101, bracket: { stopLoss: 97 } }), ctx({ position: 6 }))
  assert.ok(!closing.ok && closing.errors[0].includes('protects a NEW position'))
})

console.log('fees (IBKR Pro Fixed / Tiered)')
test('a 6-share bracket on Fixed: $1.00 in, $1.01 out at the stop; max loss after fees', () => {
  const r = compileTicket(spec({ bracket: { stopLoss: 97, takeProfit: 104 } }), ctx())
  assert.ok(r.ok)
  if (!r.ok) return
  assert.deepEqual(r.summary.fees, { plan: 'fixed', order: 1, exitAtStop: 1.01, exitAtTarget: 1.01 })
  assert.equal(r.summary.maxLossNet, 17.01) // 15 + 1.00 + 1.01
  assert.ok(!r.summary.warnings.some((w) => w.startsWith('Fees ≈')), 'fees are 7% of the $27 gain')
})
test('a target too close for the fees is flagged; Tiered is cheaper', () => {
  const tight = compileTicket(spec({ bracket: { stopLoss: 97, takeProfit: 100 } }), ctx())
  assert.ok(tight.ok && tight.summary.warnings.includes('Fees ≈ $2.01 (IBKR Pro Fixed) take 67% of the $3.00 gain at the target.'))
  const tiered = compileTicket(spec({ bracket: { stopLoss: 97 } }), ctx({ commissionPlan: 'tiered' }))
  assert.ok(tiered.ok && tiered.summary.fees!.order === 0.37 && tiered.summary.fees!.exitAtStop === 0.38)
})

console.log('order types (verified on IBKR paper; FOK is rejected there)')
test('a fraction of a share is a day order even when GTC was asked', () => {
  const r = compileTicket(spec({ action: 'SELL', quantity: { kind: 'shares', shares: 0.122614 }, orderType: 'MKT', limitPrice: undefined, tif: 'GTC' }), ctx({ position: 0.122614, fractional: true }))
  assert.ok(r.ok, !r.ok ? r.errors.join('; ') : '')
  if (!r.ok) return
  assert.equal(r.plan.orders[0].tif, 'DAY')
  assert.match(r.summary.headline, /· day$/)
  assert.ok(r.summary.warnings.some((w) => w.includes("can only be a day order")))
})
const bad = (over: Record<string, unknown>, want: string) => {
  const r = compileTicket(spec(over), ctx())
  assert.ok(!r.ok && r.errors.some((e) => e.includes(want)), `${JSON.stringify(over)} → ${!r.ok ? r.errors.join('; ') : 'compiled'}`)
}
test('each type’s price fields', () => {
  bad({ orderType: 'TRAIL', limitPrice: undefined }, 'exactly one of amount or percent')
  bad({ orderType: 'TRAIL LIMIT', limitPrice: undefined, trail: { amount: 2 } }, 'needs limitOffset')
  bad({ orderType: 'MIT', limitPrice: undefined }, 'needs triggerPrice')
  bad({ orderType: 'LIT', limitPrice: 99, triggerPrice: undefined }, 'needs triggerPrice')
  bad({ orderType: 'STP LMT', stopPrice: 100, limitPrice: 99 }, 'limit at or above the stop')
  bad({ orderType: 'MOC', limitPrice: undefined, tif: 'GTC' }, 'day order')
  bad({ tif: 'IOC', orderType: 'STP', limitPrice: undefined, stopPrice: 101 }, 'IOC works with MKT or LMT')
  bad({ adaptive: 'Normal', tif: 'GTC' }, 'Adaptive algo is a day order')
  bad({ orderType: 'MKT', limitPrice: undefined, outsideRth: true }, 'limit orders only')
  bad({ tif: 'FOK' }, 'tif')
})
test('IBKR mapping: TRAIL LIMIT, MIT, LIT, Adaptive, GTD, bracket parent', () => {
  const tl = compileTicket(spec({ action: 'SELL', orderType: 'TRAIL LIMIT', limitPrice: undefined, trail: { percent: 3 }, limitOffset: 0.5, stopPrice: 95 }), ctx({ position: 6 }))
  assert.ok(tl.ok)
  if (tl.ok) {
    const o = toIbOrder(tl.plan.orders[0], 'o_test', null, true)
    assert.deepEqual([o.orderType, o.trailStopPrice, o.trailingPercent, o.lmtPriceOffset, o.auxPrice], ['TRAIL LIMIT', 95, 3, 0.5, undefined])
  }
  // IBKR refuses a TRAIL LIMIT without a starting stop: derived from the last price (100 − $2).
  const tl2 = compileTicket(spec({ action: 'SELL', orderType: 'TRAIL LIMIT', limitPrice: undefined, trail: { amount: 2 }, limitOffset: 0.5 }), ctx({ position: 6 }))
  assert.ok(tl2.ok && tl2.plan.orders[0].stopPrice === 98 && tl2.summary.warnings.some((w) => w.includes('starting stop for a trailing limit: 98.00')))
  const lit = compileTicket(spec({ orderType: 'LIT', triggerPrice: 99, limitPrice: 99.2 }), ctx())
  assert.ok(lit.ok)
  if (lit.ok) {
    const o = toIbOrder(lit.plan.orders[0], 'o_test', null, true)
    assert.deepEqual([o.orderType, o.auxPrice, o.lmtPrice], ['LIT', 99, 99.2])
  }
  const ad = compileTicket(spec({ adaptive: 'Patient', tif: 'DAY' }), ctx())
  assert.ok(ad.ok)
  if (ad.ok) assert.deepEqual(toIbOrder(ad.plan.orders[0], 'o_test', null, true).algoParams, [{ tag: 'adaptivePriority', value: 'Patient' }])
  const gtd = compileTicket(spec({ tif: 'GTD', goodTill: '2026-10-02 16:00' }), ctx())
  assert.ok(gtd.ok)
  if (gtd.ok) assert.equal(toIbOrder(gtd.plan.orders[0], 'o_test', null, true).goodTillDate, '20261002 16:00:00 US/Eastern')
  const br = compileTicket(spec({ bracket: { stopLoss: 97 } }), ctx())
  assert.ok(br.ok)
  if (br.ok) {
    const parent = toIbOrder(br.plan.orders[0], 'o_test', null, false)
    const child = toIbOrder(br.plan.orders[1], 'o_test', 123, true)
    assert.deepEqual([parent.transmit, child.parentId, child.transmit, child.orderRef], [false, 123, true, 'lbo:o_test:O.SL'])
  }
})

console.log(`\n${passed} passed${process.exitCode ? ', some FAILED' : ''}`)
process.exit(process.exitCode ?? 0)
