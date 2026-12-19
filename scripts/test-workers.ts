/**
 * Worker compiler + simulator checks (pure, no IBKR). Run: pnpm workers:test
 */
import assert from 'node:assert/strict'
import { allocateLots, compileWorker, etToEpoch, resolveLadder, simulate } from '../server/lib/workers/compile'
import { workerCommand, workerEditCommand, workerMention } from '../server/ai/worker-tools'
import { diffRevision, type ReviseTarget } from '../server/lib/workers/revise'
import type { WorkerLotState, WorkerStatus } from '../shared/worker'
import { resolveMemberRefs, summarizeGroup, validateGroup } from '../server/lib/workers/groups'
import { GroupSpecSchema } from '../shared/groups'
import type { WorkerDetail } from '../shared/worker'
import { stopPath } from '../shared/worker'
import { atr, completedBars, ema, readIndicator, rsi, sma } from '../server/lib/workers/indicators'
import { TradingCalendar, earningsMoment, parseLiquidHours, rthMinutes, sessionsDue } from '../server/lib/workers/calendar'
import { fiveMinSigma, stallWaitMinutes } from '../server/lib/workers/profile'
import { buildProfile, floorPivots, planBasis, swingPoints, touchOdds, type StockProfile } from '../server/lib/workers/stock-profile'
import type { Bar } from '../server/lib/workers/indicators'
import { journalStats, tradeFromWorker } from '../server/lib/workers/journal'
import { replay, type ReplayInput } from '../server/lib/workers/whatif'
import { orderFee } from '../shared/fees'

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

// The user's reference plan: buy 99.50; SL1 97.20 half / SL2 96.20 rest; TP 104 ⅓ / 106 ⅓ / 109 rest;
// TP1 filled → stops to 102; TP2 filled → stops to 103.
const example = (shares: number) => ({
  name: 'Reference ladder',
  symbol: 'abc',
  side: 'long',
  sizing: { kind: 'shares', shares },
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

console.log('ladders & lots')
test('portions resolve to whole shares, rest takes the remainder', () => {
  const r = resolveLadder([{ qty: { kind: 'portion', num: 1, den: 3, of: 'position' } }, { qty: { kind: 'portion', num: 1, den: 3, of: 'position' } }, { qty: { kind: 'rest' } }], 100)
  assert.deepEqual(r, { shares: [33, 33, 34], uncovered: 0 })
})
test('portion of remaining', () => {
  const r = resolveLadder([{ qty: { kind: 'portion', num: 1, den: 2, of: 'position' } }, { qty: { kind: 'portion', num: 1, den: 2, of: 'remaining' } }], 10)
  assert.deepEqual(r, { shares: [5, 2], uncovered: 3 })
})
test('rest must be last', () => {
  const r = resolveLadder([{ qty: { kind: 'rest' } }, { qty: { kind: 'shares', shares: 1 } }], 10)
  assert.ok('error' in r)
})
test('lots cut at every TP and SL boundary (6 sh → 2/1/1/2)', () => {
  assert.deepEqual(allocateLots(6, [2, 2, 2], [3, 3]), [
    { qty: 2, tp: 1, sl: 1, entry: 1 },
    { qty: 1, tp: 2, sl: 1, entry: 1 },
    { qty: 1, tp: 2, sl: 2, entry: 1 },
    { qty: 2, tp: 3, sl: 2, entry: 1 },
  ])
})
test('runner shares get a lot without a target', () => {
  assert.deepEqual(allocateLots(10, [4], [10]), [
    { qty: 4, tp: 1, sl: 1, entry: 1 },
    { qty: 6, tp: null, sl: 1, entry: 1 },
  ])
})

console.log('compile — reference plan')
const c6 = compileWorker(example(6))
test('compiles', () => assert.ok(c6.ok, !c6.ok ? c6.errors.join('; ') : ''))
if (c6.ok) {
  const { plan, summary } = c6
  test('symbol normalized, 4 lots, 12 orders (4 entries + 4 TP + 4 SL)', () => {
    assert.equal(plan.symbol, 'ABC')
    assert.equal(plan.lots.length, 4)
    assert.equal(plan.orders.length, 12)
  })
  test('every SL/TP child points to its lot entry; exits are GTC SELL', () => {
    for (const o of plan.orders.filter((x) => x.role !== 'entry')) {
      assert.equal(o.parentKey, `L${o.lot}.E`)
      assert.equal(o.action, 'SELL')
      assert.equal(o.tif, 'GTC')
    }
  })
  test('child quantities equal their parent quantity', () => {
    for (const o of plan.orders) {
      const parent = plan.orders.find((p) => p.key === `L${o.lot}.E`)!
      assert.equal(o.qty, parent.qty)
    }
  })
  test('max loss = 2×2.3 + 1×2.3 + 1×3.3 + 2×3.3 = 16.80', () => assert.equal(summary.maxLoss, 16.8))
  test('best case = 2×4.5 + 2×6.5 + 2×9.5 = 41.00', () => assert.equal(summary.bestCase, 41))
  const sc = Object.fromEntries(summary.scenarios.map((s) => [s.label, s.pnl]))
  test('stops first → −16.80', () => assert.equal(sc['Stops hit before any target'], -16.8))
  test('TP1 then reversal → TP1 +9, ratchet 102, 4 sh stopped at 102 (+10) = +19', () => assert.equal(sc['TP1 (104.00) then reversal'], 19))
  test('TP2 then reversal → +9 +13, ratchet 103, 2 sh at 103 (+7) = +29', () => assert.equal(sc['TP2 (106.00) then reversal'], 29))
  test('all targets → +41', () => assert.equal(sc['All targets (109.00)'], 41))
  test('rules rendered by code', () => {
    assert.equal(summary.rulesText[0].text, 'When TP1 (104.00) fills: move all stops to 102.00.')
  })
}

console.log('compile — sizing & validation')
test('100 shares → lots 33/17/16/34', () => {
  const r = compileWorker(example(100))
  assert.ok(r.ok)
  if (r.ok) assert.deepEqual(r.plan.lots.map((l) => l.qty), [33, 17, 16, 34])
})
test('risk sizing never exceeds the risk budget', () => {
  const spec = { ...example(1), sizing: { kind: 'risk', usd: 500 } }
  const r = compileWorker(spec)
  assert.ok(r.ok, !r.ok ? r.errors.join('; ') : '')
  if (r.ok) {
    assert.ok(r.summary.maxLoss <= 500, `maxLoss ${r.summary.maxLoss}`)
    const bigger = compileWorker({ ...example(r.plan.quantity + 1) })
    assert.ok(bigger.ok && bigger.summary.maxLoss > 500, 'one more share should exceed the budget')
  }
})
test('notional sizing floors to whole shares', () => {
  const r = compileWorker({ ...example(1), sizing: { kind: 'notional', usd: 1000 } })
  assert.ok(r.ok)
  if (r.ok) assert.equal(r.plan.quantity, 10)
})
test('stops must cover the whole position', () => {
  const r = compileWorker({ ...example(6), stopLosses: [{ price: 97.2, qty: { kind: 'portion', num: 1, den: 2 } }] })
  assert.ok(!r.ok && r.errors[0].includes('every share needs a stop'))
})
test('stop above entry is rejected for a long', () => {
  const r = compileWorker({ ...example(6), stopLosses: [{ price: 100, qty: { kind: 'rest' } }] })
  assert.ok(!r.ok)
})
test('targets must ascend for a long', () => {
  const r = compileWorker({
    ...example(6),
    takeProfits: [
      { price: 106, qty: { kind: 'portion', num: 1, den: 2 } },
      { price: 104, qty: { kind: 'rest' } },
    ],
  })
  assert.ok(!r.ok)
})
test('a rule that would loosen every stop is rejected', () => {
  const r = compileWorker({ ...example(6), rules: [{ id: 'bad', when: { on: 'fill', what: 'entry' }, then: [{ do: 'moveStop', to: 90 }] }] })
  assert.ok(!r.ok && r.errors.some((x) => x.includes('would not tighten')))
})
test('MKT entry requires a quote', () => {
  const r = compileWorker({ ...example(6), entry: { orderType: 'MKT' } })
  assert.ok(!r.ok)
  const q = compileWorker({ ...example(6), entry: { orderType: 'MKT' } }, { quote: 99.5 })
  assert.ok(q.ok)
})
test('unknown top-level keys are stripped, not executed', () => {
  const r = compileWorker({ ...example(6), bogus: 1 })
  assert.ok(r.ok)
})
test('cross-instrument entry condition on an index', () => {
  const r = compileWorker({
    ...example(6),
    entry: {
      orderType: 'LMT',
      limitPrice: 99.5,
      conditions: [{ kind: 'price', instrument: { symbol: 'spx', secType: 'IND', exchange: 'cboe' }, op: '<=', value: 5000 }],
    },
  })
  assert.ok(r.ok, !r.ok ? r.errors.join('; ') : '')
  if (r.ok) {
    assert.equal(r.plan.orders[0].conditions.length, 1)
    assert.match(r.summary.conditionsText[0], /SPX \(index · CBOE\) trades at or below 5000\.00/)
  }
})
test('unknown worker reference is rejected when the registry is given', () => {
  const r = compileWorker(
    { ...example(6), rules: [{ id: 'x', when: { on: 'worker', workerId: 'nope', event: 'closed' }, then: [{ do: 'close' }] }] },
    { workerNames: { other: 'Other' } },
  )
  assert.ok(!r.ok)
})

console.log('compile — short, trailing, adjust')
test('short mirror: SL above, TP below, BUY exits', () => {
  const r = compileWorker({
    name: 'short',
    symbol: 'XYZ',
    side: 'short',
    sizing: { kind: 'shares', shares: 10 },
    entry: { orderType: 'LMT', limitPrice: 50 },
    takeProfits: [{ price: 45, qty: { kind: 'rest' } }],
    stopLosses: [{ price: 52, qty: { kind: 'rest' } }],
  })
  assert.ok(r.ok, !r.ok ? r.errors.join('; ') : '')
  if (r.ok) {
    assert.equal(r.plan.orders[0].action, 'SELL')
    assert.equal(r.plan.orders[1].action, 'BUY')
    assert.equal(r.summary.maxLoss, 20)
    assert.equal(r.summary.bestCase, 50)
  }
})
test('native adjust ratchets in the simulator', () => {
  const r = compileWorker({
    ...example(6),
    takeProfits: [{ price: 110, qty: { kind: 'rest' } }],
    stopLosses: [{ price: 97.2, qty: { kind: 'rest' }, adjust: { trigger: 104, stop: 102 } }],
    rules: [],
  })
  assert.ok(r.ok, !r.ok ? r.errors.join('; ') : '')
  if (r.ok) {
    const s = simulate(r.spec, r.plan, [99.5, 105, 50])
    assert.equal(s.pnl, 6 * 2.5) // stopped at the adjusted 102
  }
})
test('trailing stop follows the high', () => {
  const r = compileWorker({
    ...example(6),
    takeProfits: [],
    stopLosses: [{ price: 97, qty: { kind: 'rest' }, trail: { amount: 2 } }],
    rules: [],
  })
  assert.ok(r.ok, !r.ok ? r.errors.join('; ') : '')
  if (r.ok) {
    const s = simulate(r.spec, r.plan, [99.5, 110, 50])
    assert.equal(s.pnl, 6 * (108 - 99.5))
  }
})

console.log('time')
test('ET wall-clock → epoch handles DST', () => {
  assert.equal(new Date(etToEpoch('2026-07-01 09:30')).toISOString(), '2026-07-01T13:30:00.000Z')
  assert.equal(new Date(etToEpoch('2026-12-01 09:30')).toISOString(), '2026-12-01T14:30:00.000Z')
})

console.log('sizing as % of the account')
test('accountPct: 2% of $100,000 at 99.50 → 20 sh', () => {
  const r = compileWorker({ ...example(1), sizing: { kind: 'accountPct', pct: 2 } }, { netLiq: 100_000 })
  assert.ok(r.ok, !r.ok ? r.errors.join('; ') : '')
  if (r.ok) {
    assert.equal(r.plan.quantity, 20)
    assert.match(r.summary.sizingText ?? '', /2% of \$100,000\.00/)
  }
})
test('riskPct: stop-out loss ≤ 0.5% of $100,000 ($500)', () => {
  const r = compileWorker({ ...example(1), sizing: { kind: 'riskPct', pct: 0.5 } }, { netLiq: 100_000 })
  assert.ok(r.ok, !r.ok ? r.errors.join('; ') : '')
  if (r.ok) assert.ok(r.summary.maxLoss <= 500 && r.summary.maxLoss > 450, `maxLoss ${r.summary.maxLoss}`)
})
test('% sizing without an account value is refused', () => {
  const r = compileWorker({ ...example(1), sizing: { kind: 'accountPct', pct: 2 } })
  assert.ok(!r.ok && r.errors[0].includes('net liquidation'))
})

console.log('entry tiers — dip buying & pyramiding')
// ⅔ at 101, ⅓ more if it dips to 99.80; one stop 98.50; one target 106.
const dip = (over: Record<string, unknown> = {}) => ({
  name: 'Dip ladder',
  symbol: 'PAYX',
  side: 'long',
  sizing: { kind: 'shares', shares: 9 },
  entry: { orderType: 'LMT', limitPrice: 101, adds: [{ orderType: 'LMT', limitPrice: 99.8, qty: { kind: 'portion', num: 1, den: 3 } }] },
  takeProfits: [{ price: 106, qty: { kind: 'rest' } }],
  stopLosses: [{ price: 98.5, qty: { kind: 'rest' } }],
  ...over,
})
test('lots are cut at the entry boundary too (6 first + 3 add)', () => assert.deepEqual(allocateLots(9, [9], [9], [6, 3]).map((l) => [l.qty, l.entry]), [[6, 1], [3, 2]]))
const cd = compileWorker(dip())
test('dip ladder compiles', () => assert.ok(cd.ok, !cd.ok ? cd.errors.join('; ') : ''))
if (cd.ok) {
  const { plan, summary } = cd
  test('each lot buys at its own tier price', () => {
    assert.deepEqual(plan.orders.filter((o) => o.role === 'entry').map((o) => [o.qty, o.orderType, o.limitPrice]), [[6, 'LMT', 101], [3, 'LMT', 99.8]])
    assert.deepEqual(plan.lots.map((l) => [l.entry.tier, l.entry.ref]), [[1, 101], [2, 99.8]])
  })
  test('max loss = 6×2.50 + 3×1.30 = 18.90 (every tier fills)', () => assert.equal(summary.maxLoss, 18.9))
  test('best case = 6×5 + 3×6.20 = 48.60', () => assert.equal(summary.bestCase, 48.6))
  test('average cost if every tier fills = 100.60; notional = 905.40', () => {
    assert.equal(summary.avgEntryIfAllFill, 100.6)
    assert.equal(summary.notional, 905.4)
  })
  const sc = Object.fromEntries(summary.scenarios.map((s) => [s.label, s.pnl]))
  test('scenario: every dip add fills, then all stops → −18.90', () => assert.equal(sc['Every dip add fills, then all stops'], -18.9))
  test('scenario: dips to 99.80, then target → +48.60', () => assert.equal(sc['Dips to 99.80 (every add fills), then all targets'], 48.6))
  test('scenario: target without a dip → only the first 6 sh (+30)', () => assert.equal(sc['All targets (106.00) without a dip'], 30))
  test('headline and lots name the add', () => {
    assert.match(summary.headline, /\+ 1 add/)
    assert.match(summary.lotsText[1], /add 1 LMT 99\.80/)
  })
}
test('a limit add above the first entry is rejected (that is not a dip)', () => {
  const r = compileWorker(dip({ entry: { orderType: 'LMT', limitPrice: 101, adds: [{ orderType: 'LMT', limitPrice: 102, qty: { kind: 'shares', shares: 3 } }] } }))
  assert.ok(!r.ok && r.errors.some((e) => e.includes('buys the dip')))
})
test('a stop at or above a dip add is rejected — every tier fills before any stop', () => {
  const r = compileWorker(dip({ stopLosses: [{ price: 99.9, qty: { kind: 'rest' } }] }))
  assert.ok(!r.ok && r.errors.some((e) => e.includes('every entry tier')))
})
test('the adds cannot take every share', () => {
  const r = compileWorker(dip({ entry: { orderType: 'LMT', limitPrice: 101, adds: [{ orderType: 'LMT', limitPrice: 99.8, qty: { kind: 'rest' } }] } }))
  assert.ok(!r.ok && r.errors[0].includes('first entry needs at least 1 share'))
})
test('pyramid: STP add above; stops-first loses only the first entry, all-adds-then-stops the most', () => {
  const r = compileWorker({
    name: 'Pyramid',
    symbol: 'ABC',
    side: 'long',
    sizing: { kind: 'shares', shares: 10 },
    entry: { orderType: 'LMT', limitPrice: 100, adds: [{ orderType: 'STP', stopPrice: 103, qty: { kind: 'shares', shares: 5 } }] },
    takeProfits: [{ price: 110, qty: { kind: 'rest' } }],
    stopLosses: [{ price: 98, qty: { kind: 'rest' } }],
  })
  assert.ok(r.ok, !r.ok ? r.errors.join('; ') : '')
  if (!r.ok) return
  const sc = Object.fromEntries(r.summary.scenarios.map((s) => [s.label, s.pnl]))
  assert.equal(r.summary.maxLoss, 35)
  assert.equal(sc['Stops hit before any target'], -10)
  assert.equal(sc['Every add fills up to 103.00, then all stops'], -35)
  assert.equal(sc['All targets (110.00)'], 85)
})
test('a dip add keeps its own stop when a rule moves stops above its entry', () => {
  const r = compileWorker(dip({ rules: [{ id: 'be', when: { on: 'price', op: '>=', value: 103 }, then: [{ do: 'moveStop', to: 101 }] }] }))
  assert.ok(r.ok, !r.ok ? r.errors.join('; ') : '')
  // 6 sh stopped flat at 101; the add fills at 99.80 later and is stopped at its own 98.50.
  if (r.ok) assert.equal(simulate(r.spec, r.plan, [101, 103, 99.8, 50]).pnl, -3.9)
})
test('an add can carry its own IBKR condition (ANDed with the shared ones)', () => {
  const r = compileWorker(
    dip({
      entry: {
        orderType: 'LMT',
        limitPrice: 101,
        conditions: [{ kind: 'time', op: '>=', at: '2099-01-02 09:45' }],
        adds: [{ orderType: 'LMT', limitPrice: 99.8, qty: { kind: 'shares', shares: 3 }, conditions: [{ kind: 'price', instrument: { symbol: 'SPX', secType: 'IND' }, op: '>=', value: 5000 }] }],
      },
    }),
  )
  assert.ok(r.ok, !r.ok ? r.errors.join('; ') : '')
  if (!r.ok) return
  const [first, add] = r.plan.orders.filter((o) => o.role === 'entry')
  assert.equal(first.conditions.length, 1)
  assert.equal(add.conditions.length, 2)
  assert.equal(add.conditionsLogic, 'and')
})

console.log('partial close (reduce)')
test('reduce 50% at 104: 3 sh sold at 104 (+13.50), the rest stopped at 97.20 (−6.90) = +6.60', () => {
  const r = compileWorker({
    ...example(6),
    takeProfits: [{ price: 109, qty: { kind: 'rest' } }],
    stopLosses: [{ price: 97.2, qty: { kind: 'rest' } }],
    rules: [{ id: 'half', when: { on: 'price', op: '>=', value: 104 }, then: [{ do: 'reduce', percent: 50 }] }],
  })
  assert.ok(r.ok, !r.ok ? r.errors.join('; ') : '')
  if (!r.ok) return
  assert.equal(r.plan.lots.length, 1, 'one lot — the reduce splits it at run time, not at compile time')
  assert.equal(simulate(r.spec, r.plan, [99.5, 105, 50]).pnl, 6.6)
  assert.equal(r.summary.rulesText[0].text, 'When ABC trades at or above 104.00: close 50% of the open position at market (widest-stop lots first).')
})
test('reduce sells the widest-stop lots first', () => {
  const r = compileWorker({ ...example(6), insurance: { on: false }, rules: [{ id: 'x', when: { on: 'price', op: '>=', value: 103 }, then: [{ do: 'reduce', shares: 3 }] }] })
  assert.ok(r.ok, !r.ok ? r.errors.join('; ') : '')
  // Lots 3 and 4 carry SL2 96.20 (the widest): lot 4 (2 sh) goes first, then 1 sh of lot 3 — so
  // the later ride to 109 finds lots 1–2 (TP1 104, TP2 106) intact and lot 3 empty.
  if (!r.ok) return
  const sim = simulate(r.spec, r.plan, [99.5, 103, 109])
  assert.match(sim.detail, /rule x: reduced 3 sh @ 103\.00 → TP1 2 sh @ 104\.00 → TP2 1 sh @ 106\.00$/)
  assert.equal(sim.open, 0)
})
test('reduce needs exactly one of percent / shares, and less than the whole position', () => {
  const both = compileWorker({ ...example(6), rules: [{ id: 'x', when: { on: 'fill', what: 'entry' }, then: [{ do: 'reduce', percent: 50, shares: 2 }] }] })
  assert.ok(!both.ok && both.errors.some((e) => e.includes('exactly one')))
  const all = compileWorker({ ...example(6), rules: [{ id: 'x', when: { on: 'fill', what: 'entry' }, then: [{ do: 'reduce', shares: 6 }] }] })
  assert.ok(!all.ok && all.errors.some((e) => e.includes('use close')))
})
test('entry-tier fill trigger names the add', () => {
  const r = compileWorker(dip({ rules: [{ id: 'a', when: { on: 'fill', what: 'entry', tier: 2 }, then: [{ do: 'notify', message: 'dip bought' }] }] }))
  assert.ok(r.ok, !r.ok ? r.errors.join('; ') : '')
  if (r.ok) assert.equal(r.summary.rulesText[0].text, 'When add 1 (99.80) fills: notify “dip bought”.')
  const bad = compileWorker(dip({ rules: [{ id: 'a', when: { on: 'fill', what: 'entry', tier: 3 }, then: [{ do: 'notify', message: 'x' }] }] }))
  assert.ok(!bad.ok && bad.errors.some((e) => e.includes('entry tier 3 does not exist')))
})

console.log('stop path shown on the card (the user’s PAYX plan)')
test('SL 97, TP1 → stops 102, TP2 → stops 103: each lot lists only the moves it will live to see', () => {
  const r = compileWorker({
    insurance: { on: false },
    name: 'PAYX 6sh bounce',
    symbol: 'PAYX',
    side: 'long',
    sizing: { kind: 'shares', shares: 6 },
    entry: { orderType: 'LMT', limitPrice: 101 },
    takeProfits: [
      { price: 104.2, qty: { kind: 'portion', num: 1, den: 3 } },
      { price: 107.4, qty: { kind: 'portion', num: 1, den: 3 } },
      { price: 110.5, qty: { kind: 'rest' } },
    ],
    stopLosses: [{ price: 97, qty: { kind: 'rest' } }],
    rules: [
      { id: 'r1', when: { on: 'fill', what: 'tp', tier: 1 }, then: [{ do: 'moveStop', to: 102 }] },
      { id: 'r2', when: { on: 'fill', what: 'tp', tier: 2 }, then: [{ do: 'moveStop', to: 103 }] },
    ],
  })
  assert.ok(r.ok, !r.ok ? r.errors.join('; ') : '')
  if (!r.ok) return
  const paths = r.plan.lots.map((l) => stopPath(r.spec, l).map((x) => `${x.to} ${x.after}`))
  assert.deepEqual(paths, [[], ['102 after TP1'], ['102 after TP1', '103 after TP2']])
  assert.match(r.summary.lotsText[2], /SL1 97\.00 → 102\.00 after TP1 → 103\.00 after TP2$/)
})

console.log('indicators (standard definitions)')
// StockCharts' RSI worked example (Wilder, 14): first value 70.53, then 66.32 … last 37.77.
const RSI_CLOSES = [44.3389, 44.0902, 44.1497, 43.6124, 44.3278, 44.8264, 45.0955, 45.4245, 45.8433, 46.0826, 45.8931, 46.0328, 45.614, 46.282, 46.282, 46.0028, 46.0328, 46.4116, 46.2222, 45.6439, 46.2122, 46.2521, 45.7137, 46.4515, 45.7835, 45.3548, 44.0288, 44.1783, 44.2181, 44.5672, 43.4205, 42.6628, 43.1314]
test('RSI matches the StockCharts example (70.53 → 66.32 … 37.77)', () => {
  assert.equal(rsi(RSI_CLOSES.slice(0, 15), 14)!.toFixed(2), '70.53')
  assert.equal(rsi(RSI_CLOSES.slice(0, 16), 14)!.toFixed(2), '66.32')
  assert.equal(rsi(RSI_CLOSES, 14)!.toFixed(2), '37.77')
})
test('SMA / EMA (SMA-seeded) / ATR on simple series', () => {
  const xs = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]
  assert.equal(sma(xs, 5), 8)
  assert.equal(ema(xs, 5), 8)
  assert.equal(sma(xs, 11), null)
  const bars = Array.from({ length: 20 }, (_, i) => ({ t: i, date: null, o: 100, h: 101, l: 99, c: 100, v: 1, wap: null }))
  assert.equal(atr(bars, 14), 2)
})
const day = (date: string, c: number, v = 1000, h = c + 1, l = c - 1) => ({ t: etToEpoch(`${date} 00:00`), date, o: c, h, l, c, v, wap: null })
test('daily bars count as completed only after 16:05 ET of their day', () => {
  const bars = [day('2026-09-24', 100), day('2026-09-25', 101)]
  assert.equal(completedBars(bars, '1d', etToEpoch('2026-09-25 15:00')).length, 1)
  assert.equal(completedBars(bars, '1d', etToEpoch('2026-09-25 16:06')).length, 2)
})
test('close mode reads the last completed bar and the one before (for crosses)', () => {
  const bars = [100, 101, 102, 99, 103].map((c, i) => day(`2026-09-${14 + i}`, c))
  const r = readIndicator({ kind: 'price', timeframe: '1d' }, 'close', { bars, live: 150, now: etToEpoch('2026-09-21 12:00') })!
  assert.deepEqual([r.now, r.prev], [103, 99])
  const live = readIndicator({ kind: 'sma', period: 3, timeframe: '1d' }, 'live', { bars: [...bars, day('2026-09-21', 104)], live: 110, now: etToEpoch('2026-09-21 12:00') })!
  assert.equal(live.now, (99 + 103 + 110) / 3, 'the forming bar closes at the live price')
})
test('N-bar high ignores the forming bar; rvol is time-adjusted live', () => {
  const bars = [day('2026-09-17', 100, 1000, 105), day('2026-09-18', 100, 1000, 107), day('2026-09-21', 100, 600, 120)]
  const now = etToEpoch('2026-09-21 12:45') // 195 of 390 minutes → half a day
  assert.equal(readIndicator({ kind: 'high', period: 2, timeframe: '1d' }, 'live', { bars, live: null, now })!.now, 107)
  assert.equal(readIndicator({ kind: 'rvol', period: 2, timeframe: '1d' }, 'live', { bars, live: null, now })!.now, 1.2)
})

console.log('trading calendar (IBKR liquidHours + daily bars)')
const hours = parseLiquidHours('20261004:CLOSED;20261005:CLOSED;20261006:0930-20261006:1600;20261127:0930-20261127:1300')
test('liquidHours: closed days and early closes', () => {
  assert.equal(hours.get('2026-10-05'), null)
  assert.deepEqual(hours.get('2026-11-27'), { open: 570, close: 780 })
})
const barDates = ['2026-09-28', '2026-09-29', '2026-09-30', '2026-10-01', '2026-10-02', '2026-10-06', '2026-10-07', '2026-10-08', '2026-10-09', '2026-10-12']
const cal = (today: string) => new TradingCalendar(barDates, hours, today)
test('the base session counts as 1; a closed day is skipped', () => {
  const base = etToEpoch('2026-09-28 10:00') // entry fills Monday morning
  assert.equal(sessionsDue({ count: 1, at: 'close' }, base, etToEpoch('2026-09-28 15:59'), cal('2026-09-28')), false)
  assert.equal(sessionsDue({ count: 1, at: 'close' }, base, etToEpoch('2026-09-28 16:00'), cal('2026-09-28')), true)
  // 10 sessions: Sep 28 … Oct 2, then Oct 5 is closed → Oct 6 … Oct 12 is the 10th.
  assert.equal(sessionsDue({ count: 10, at: 'close' }, base, etToEpoch('2026-10-09 16:30'), cal('2026-10-09')), false)
  assert.equal(sessionsDue({ count: 10, at: 'close' }, base, etToEpoch('2026-10-12 16:00'), cal('2026-10-12')), true)
})
test('an event after the close starts counting at the next session', () => {
  const base = etToEpoch('2026-09-28 17:00')
  assert.equal(sessionsDue({ count: 1, at: 'open' }, base, etToEpoch('2026-09-29 09:29'), cal('2026-09-29')), false)
  assert.equal(sessionsDue({ count: 1, at: 'open' }, base, etToEpoch('2026-09-29 09:30'), cal('2026-09-29')), true)
})
test('earnings: before = 15 min before the last close ahead of the report; after = the next open', () => {
  const c = cal('2026-09-27')
  const amc = { date: '2026-10-08', when: 'amc' as const, source: 'EODHD' as const }
  const bmo = { date: '2026-10-08', when: 'bmo' as const, source: 'EODHD' as const }
  const at = (ms: number) => new Date(ms).toISOString()
  assert.equal(at(earningsMoment({ timing: 'before', sessionsEarlier: 0 }, amc, c).fireAt), at(etToEpoch('2026-10-08 15:45')))
  assert.equal(at(earningsMoment({ timing: 'before', sessionsEarlier: 0 }, bmo, c).fireAt), at(etToEpoch('2026-10-07 15:45')))
  // Two sessions earlier than that, over the closed Monday Oct 5: Oct 7 → Oct 6 → Oct 2.
  assert.equal(at(earningsMoment({ timing: 'before', sessionsEarlier: 2 }, bmo, c).fireAt), at(etToEpoch('2026-10-02 15:45')))
  assert.equal(at(earningsMoment({ timing: 'after', sessionsEarlier: 0 }, amc, c).fireAt), at(etToEpoch('2026-10-09 09:31')))
  assert.equal(at(earningsMoment({ timing: 'after', sessionsEarlier: 0 }, bmo, c).fireAt), at(etToEpoch('2026-10-08 09:31')))
  assert.equal(at(earningsMoment({ timing: 'before', sessionsEarlier: 0 }, bmo, c).expiresAt!), at(etToEpoch('2026-10-08 09:30')))
})

console.log('compile — indicator, session and earnings rules')
const ind = (over: Record<string, unknown> = {}, ctx: Record<string, unknown> = {}) => compileWorker({ ...example(6), ...over }, { now: etToEpoch('2026-09-27 12:00'), ...ctx })
test('an indicator rule compiles and is described by code', () => {
  const r = ind({ rules: [{ id: 'rsi', when: { on: 'indicator', left: { kind: 'rsi', period: 14 }, op: 'crossBelow', right: 30, at: 'close' }, then: [{ do: 'close' }] }] })
  assert.ok(r.ok, !r.ok ? r.errors.join('; ') : '')
  if (r.ok) {
    assert.equal(r.summary.rulesText[0].text, 'When RSI 14 (daily) crosses below 30 at a daily close: cancel all orders and close the position at market.')
    assert.ok(r.summary.warnings.some((w) => w.includes('run live on IBKR data')))
  }
})
test('indicator validation: periods, timeframes, volume measures', () => {
  const bad = (left: Record<string, unknown>, want: string) => {
    const r = ind({ rules: [{ id: 'x', when: { on: 'indicator', left, op: '>=', right: 1 }, then: [{ do: 'notify', message: 'x' }] }] })
    assert.ok(!r.ok && r.errors.some((e) => e.includes(want)), `${JSON.stringify(left)} → ${!r.ok ? r.errors.join('; ') : 'compiled'}`)
  }
  bad({ kind: 'sma' }, 'needs a period')
  bad({ kind: 'price', period: 5 }, 'takes no period')
  bad({ kind: 'rsi', period: 200, timeframe: '1h' }, 'too long for 1h')
  bad({ kind: 'rvol', period: 20, timeframe: '5m' }, 'daily bars')
  bad({ kind: 'vwap', instrument: { symbol: 'SPX', secType: 'IND' } }, 'not available for an index')
})
test('the PAYX idea: 10 sessions after the entry, if still at/below SMA 200 → close', () => {
  const r = ind({
    rules: [
      {
        id: 'sma200',
        when: { on: 'sessions', since: 'entryFilled', count: 10, at: 'close' },
        if: [{ kind: 'indicator', left: { kind: 'price' }, op: '<=', right: { kind: 'sma', period: 200 } }],
        then: [{ do: 'close' }],
      },
    ],
  })
  assert.ok(r.ok, !r.ok ? r.errors.join('; ') : '')
  if (r.ok) assert.equal(r.summary.rulesText[0].text, 'At the close of the 10th session since the entry fills, if ABC price is at or below SMA 200 (daily): cancel all orders and close the position at market.')
})
test('earnings rules need a known, future report date — fixed into the plan', () => {
  const rule = { id: 'e', when: { on: 'earnings', timing: 'before' }, then: [{ do: 'close' }] }
  const none = ind({ rules: [rule] }, { earnings: null })
  assert.ok(!none.ok && none.errors.some((e) => e.includes('no upcoming earnings')))
  const today = ind({ rules: [rule] }, { earnings: { date: '2026-09-27', when: 'amc', source: 'EODHD' } })
  assert.ok(!today.ok && today.errors.some((e) => e.includes('too late')))
  const ok = ind({ rules: [rule] }, { earnings: { date: '2026-10-29', when: 'amc', source: 'EODHD' } })
  assert.ok(ok.ok, !ok.ok ? ok.errors.join('; ') : '')
  if (ok.ok) {
    assert.equal(ok.plan.earnings?.date, '2026-10-29')
    assert.match(ok.summary.rulesText[0].text, /before earnings \(2026-10-29, after the close · EODHD\)/)
  }
})
test('a “when” start takes a market condition, not a fill', () => {
  const good = ind({ start: { kind: 'when', trigger: { on: 'indicator', left: { kind: 'rsi', period: 14 }, op: '<=', right: 30 } } })
  assert.ok(good.ok, !good.ok ? good.errors.join('; ') : '')
  if (good.ok) assert.equal(good.summary.conditionsText[0], 'Orders are placed only when RSI 14 (daily) is at or below 30.')
  const bad = ind({ start: { kind: 'when', trigger: { on: 'fill', what: 'tp', tier: 1 } } })
  assert.ok(!bad.ok)
})

console.log('fees on the card (IBKR Pro Fixed / Tiered)')
// The PAYX worker costed in chat on 2026-09-27: 6 sh at 101, stop 97, targets 104.20 / 107.40 / 110.50 in thirds,
// stops → 102 after TP1 and → 103 after TP2. Fixed: −$24.00 → −$30.01, TP1 then reversal +$10.40 → +$4.39,
// all targets +$38.20 → +$32.19, reward:risk 1.59 → 1.07.
const payx = {
  name: 'PAYX',
  symbol: 'PAYX',
  side: 'long',
  sizing: { kind: 'shares', shares: 6 },
  entry: { orderType: 'LMT', limitPrice: 101 },
  takeProfits: [
    { price: 104.2, qty: { kind: 'portion', num: 1, den: 3 } },
    { price: 107.4, qty: { kind: 'portion', num: 1, den: 3 } },
    { price: 110.5, qty: { kind: 'rest' } },
  ],
  stopLosses: [{ price: 97, qty: { kind: 'rest' } }],
  rules: [
    { id: 'r1', when: { on: 'fill', what: 'tp', tier: 1 }, then: [{ do: 'moveStop', to: 102 }] },
    { id: 'r2', when: { on: 'fill', what: 'tp', tier: 2 }, then: [{ do: 'moveStop', to: 103 }] },
  ],
}
test('the PAYX card after Fixed fees matches the figures quoted in chat (no insurance)', () => {
  const r = compileWorker({ ...payx, insurance: { on: false } }, { commissionPlan: 'fixed' })
  assert.ok(r.ok, !r.ok ? r.errors.join('; ') : '')
  if (!r.ok) return
  const s = r.summary
  assert.deepEqual([s.maxLoss, s.maxLossNet, s.bestCase, s.bestCaseNet, s.rewardRisk, s.rewardRiskNet], [24, 30.01, 38.2, 32.19, 1.59, 1.07])
  assert.deepEqual([s.fees!.ordersAtMin, s.fees!.orders], [6, 6])
  const sc = Object.fromEntries(s.scenarios.map((x) => [x.label, [x.pnl, x.net]]))
  assert.deepEqual(sc['Stops hit before any target'], [-24, -30.01])
  assert.deepEqual(sc['TP1 (104.20) then reversal'], [10.4, 4.39])
  assert.deepEqual(sc['All targets (110.50)'], [38.2, 32.19])
  const warn = s.warnings.find((w) => w.startsWith('Fees ≈'))
  assert.equal(
    warn,
    'Fees ≈ $6.01 (IBKR Pro Fixed) take 16% of the best case: 6 of the 6 orders pay IBKR’s $1.00 minimum (≈ $2.15 on Tiered). Fewer targets or stop tiers (each makes its own order pair) or more shares per order cut this.',
  )
})
test('Tiered is cheaper for small orders; a large single bracket gets no fee warning', () => {
  const t = compileWorker(payx, { commissionPlan: 'tiered' })
  assert.ok(t.ok && t.summary.maxLossNet === 26.15 && t.summary.fees!.other.atStops === 6.01)
  const big = compileWorker({ ...payx, sizing: { kind: 'shares', shares: 600 }, takeProfits: [{ price: 110.5, qty: { kind: 'rest' } }], rules: [] }, {})
  assert.ok(big.ok && big.summary.fees!.plan === 'fixed' && !big.summary.warnings.some((w) => w.startsWith('Fees ≈')))
  if (big.ok) assert.deepEqual([big.summary.fees!.atStops, big.summary.fees!.ordersAtMin], [7.32, 0]) // 2 × 600 × $0.005 + SEC $1.20 on the $58,200 sale + TAF/CAT
})
test('a rule close is ONE market order; a reduce is one per lot', () => {
  const r = compileWorker({ ...payx, rules: [{ id: 'x', when: { on: 'price', op: '>=', value: 103 }, then: [{ do: 'close' }] }] }, {})
  assert.ok(r.ok)
  if (!r.ok) return
  const sim = simulate(r.spec, r.plan, [101, 103.5])
  assert.equal(sim.fees, 4.01) // 3 entries + 1 close of 6 sh
})

console.log('insurance (fee-covered break-even at IBKR once the price covers N% of the way)')
// PAYX 6 sh at 101, stop 97, targets 104.20 / 106 / 108 in thirds (2 sh a lot), IBKR Fixed.
const insured = (insurance?: Record<string, unknown>) => ({
  name: 'PAYX insured',
  symbol: 'PAYX',
  side: 'long',
  sizing: { kind: 'shares', shares: 6 },
  entry: { orderType: 'LMT', limitPrice: 101 },
  takeProfits: [
    { price: 104.2, qty: { kind: 'shares', shares: 2 } },
    { price: 106, qty: { kind: 'shares', shares: 2 } },
    { price: 108, qty: { kind: 'rest' } },
  ],
  stopLosses: [{ price: 97, qty: { kind: 'rest' } }],
  ...(insurance ? { insurance } : {}),
})
// Insurance is off by default now; these tests turn the break-even step on through the Settings default.
const ON = { on: true, level: 90, basis: 'own' as const, protectOthers: true, stall: { on: false, sigmas: 1, way: null, confidence: 80 as const, minutes: null } }
const ok = (r: ReturnType<typeof compileWorker>) => {
  assert.ok(r.ok, !r.ok ? r.errors.join('; ') : '')
  return r as Extract<ReturnType<typeof compileWorker>, { ok: true }>
}
const scen = (r: ReturnType<typeof ok>) => Object.fromEntries(r.summary.scenarios.map((x) => [x.label, [x.net, x.withoutInsurance?.net ?? null]]))
test('the default (Settings) is written into the spec; trigger = stop + 90% of the way; break-even covers both commissions', () => {
  const r = ok(compileWorker(insured(), { commissionPlan: 'fixed', insurance: ON }))
  assert.deepEqual(r.spec.insurance, { on: true, level: 90, basis: 'own', protectOthers: true, stall: { on: false, sigmas: 1, confidence: 80 } })
  assert.deepEqual(
    r.plan.lots.map((l) => [l.insurance?.trigger, l.insurance?.be]),
    [
      [103.48, 102.02],
      [105.1, 102.02],
      [106.9, 102.02],
    ],
  )
  // 2 sh: $1 + $1.0046 of commissions → +$1.0023 a share, + 1¢, rounded up to the cent.
  assert.equal(r.plan.lots[0].insurance!.feePerShare, 1.0123)
  const sl = r.plan.orders.find((o) => o.key === 'L1.SL')!
  assert.deepEqual(sl.adjust, { trigger: 103.48, stop: 102.02 })
  assert.match(r.summary.lotsText[0], /SL1 97\.00 → 102\.02 at 103\.48 \(insurance\)$/)
  assert.match(r.summary.lotsText[1], /→ 102\.02 after TP1 fills \(another lot\) → 102\.02 at 105\.10 \(insurance\)|→ 102\.02 after TP1 fills \(another lot\)/)
})
test('scenarios: the near miss ends at break-even for the insured lot; TP1 then reversal keeps a profit', () => {
  const sc = scen(ok(compileWorker(insured(), { commissionPlan: 'fixed', insurance: ON })))
  assert.deepEqual(sc['Rises to 103.84 (just short of TP1), then reverses'], [-19.97, -30.01])
  assert.deepEqual(sc['TP1 (104.20) then reversal'], [4.47, -15.61])
  assert.deepEqual(sc['Stops hit before any target'], [-30.01, null])
})
test('basis “first”: nearing TP1 insures every lot', () => {
  const r = ok(compileWorker(insured({ on: true, level: 90, basis: 'first' }), { commissionPlan: 'fixed' }))
  assert.deepEqual(r.plan.lots.map((l) => l.insurance?.trigger), [103.48, 103.48, 103.48])
  assert.deepEqual(scen(r)['Rises to 103.84 (just short of TP1), then reverses'], [0.11, -30.01])
})
test('a worker’s own choice wins over Settings; off means no IBKR adjustment and no protect step', () => {
  const r = ok(compileWorker(insured({ on: false }), { insurance: { ...ON, level: 75 } }))
  assert.deepEqual(r.spec.insurance, { on: false, level: 75, basis: 'own', protectOthers: false, stall: { on: false, sigmas: 1, confidence: 80 } })
  assert.ok(r.plan.orders.every((o) => o.adjust == null))
  assert.ok(r.plan.lots.every((l) => l.insurance == null))
  const s95 = ok(compileWorker(insured(), { insurance: { ...ON, level: 95, protectOthers: false } }))
  assert.equal(s95.plan.lots[0].insurance!.trigger, 103.84)
  // Only what the user changed comes from the worker; the rest from Settings.
  const first = ok(compileWorker(insured({ on: true, basis: 'first' }), { insurance: { ...ON, level: 88 } }))
  assert.deepEqual(first.spec.insurance, { on: true, level: 88, basis: 'first', protectOthers: true, stall: { on: false, sigmas: 1, confidence: 80 } })
})
test('protect others alone: no adjustment, but a profit moves the other lots to break-even', () => {
  const r = ok(compileWorker(insured({ on: false, protectOthers: true })))
  assert.ok(r.plan.orders.every((o) => o.adjust == null))
  assert.equal(r.plan.lots[1].insurance!.skip, 'insurance is off')
  assert.deepEqual(scen(r)['TP1 (104.20) then reversal'], [4.47, -15.61])
})
test('lots it cannot insure say why: runner, trailing stop, own adjustment, stop-limit, target inside the fees', () => {
  const runner = ok(compileWorker({ ...insured(), takeProfits: [{ price: 104.2, qty: { kind: 'shares', shares: 2 } }] }, { insurance: ON }))
  assert.equal(runner.plan.lots[1].insurance!.skip, 'no target (runner)')
  const first = ok(compileWorker({ ...insured({ on: true, basis: 'first' }), takeProfits: [{ price: 104.2, qty: { kind: 'shares', shares: 2 } }] }, { insurance: ON }))
  assert.equal(first.plan.lots[1].insurance!.trigger, 103.48) // TP1 is the yardstick for the runner too
  const trail = ok(compileWorker({ ...insured(), stopLosses: [{ price: 97, qty: { kind: 'rest' }, trail: { amount: 2 } }] }, { insurance: ON }))
  assert.match(trail.plan.lots[0].insurance!.skip!, /trailing/)
  const own = ok(compileWorker({ ...insured(), stopLosses: [{ price: 97, qty: { kind: 'rest' }, adjust: { trigger: 104, stop: 100 } }] }, { insurance: ON }))
  assert.match(own.plan.lots[0].insurance!.skip!, /own IBKR adjustment/)
  assert.deepEqual(own.plan.lots[0].sl.adjust, { trigger: 104, stop: 100 })
  const lmt = ok(compileWorker({ ...insured(), stopLosses: [{ price: 97, qty: { kind: 'rest' }, limitPrice: 96.5 }] }, { insurance: ON }))
  assert.match(lmt.plan.lots[0].insurance!.skip!, /stop-limit/)
  // 1 share: $2 of commissions lift break-even to 103.01, above the 101.35 trigger of a 101.50 target.
  const tiny = ok(compileWorker({ ...insured(), sizing: { kind: 'shares', shares: 1 }, takeProfits: [{ price: 101.5, qty: { kind: 'rest' } }], stopLosses: [{ price: 100, qty: { kind: 'rest' } }] }, { insurance: ON }))
  assert.match(tiny.plan.lots[0].insurance!.skip!, /too close/)
  assert.equal(tiny.plan.orders.find((o) => o.role === 'sl')!.adjust, null)
})
test('short: the trigger is below the entry and break-even under it', () => {
  const r = ok(
    compileWorker({
      name: 'short',
      symbol: 'XYZ',
      side: 'short',
      sizing: { kind: 'shares', shares: 300 },
      entry: { orderType: 'LMT', limitPrice: 100 },
      takeProfits: [{ price: 96, qty: { kind: 'rest' } }],
      stopLosses: [{ price: 104, qty: { kind: 'rest' } }],
    }, { insurance: ON }),
  )
  const ins = r.plan.lots[0].insurance!
  assert.equal(ins.trigger, 96.8)
  assert.ok(ins.be < 100 && ins.be > 96.8, `be ${ins.be}`)
  assert.deepEqual(r.plan.orders.find((o) => o.role === 'sl')!.adjust, { trigger: 96.8, stop: ins.be })
})
test('off by default: no insurance of either kind unless Settings or the worker asks', () => {
  const r = ok(compileWorker(insured()))
  assert.ok(r.plan.lots.every((l) => l.insurance == null) && r.plan.orders.every((o) => o.adjust == null))
  assert.deepEqual(r.summary.insurance!.lines, ['No insurance for this worker — the stop stays where it is.'])
})
test('the user’s own stall insurance: zone 1σ under each target, the wait from the stock’s own noise (80% → 16 five-minute bars)', () => {
  const r = ok(compileWorker(insured({ on: false, stall: { on: true } }), { sigma5m: 0.15 }))
  assert.deepEqual(
    r.plan.lots.map((l) => [l.insurance?.stallZone, l.insurance?.stallWaitMin]),
    [
      [104.05, 80],
      [105.85, 80],
      [107.85, 80],
    ],
  )
  assert.ok(r.plan.orders.every((o) => o.adjust == null), 'the stop never moves')
  assert.ok(r.summary.insurance!.lines.some((x) => x === 'Lot 1: zone 104.05 · waits 80 min of trading'))
  // 95% of the way instead: the zone is 103.84 and noise needs (0.36 / (0.15 · 0.2533))² ≈ 90 bars to cover the rest.
  const way = ok(compileWorker(insured({ on: false, stall: { on: true, way: 95 } }), { sigma5m: 0.15 }))
  assert.deepEqual([way.plan.lots[0].insurance!.stallZone, way.plan.lots[0].insurance!.stallWaitMin], [103.84, 450])
  const fixed = ok(compileWorker(insured({ on: false, stall: { on: true, minutes: 20 } }), { sigma5m: 0.15 }))
  assert.equal(fixed.plan.lots[0].insurance!.stallWaitMin, 20)
  const noSigma = ok(compileWorker(insured({ on: false, stall: { on: true } })))
  assert.match(noSigma.plan.lots[0].insurance!.stallSkip!, /5-minute noise is unknown/)
  const both = ok(compileWorker(insured({ on: true, level: 95, stall: { on: true, sigmas: 2, confidence: 70 } }), { sigma5m: 0.15 }))
  assert.deepEqual([both.plan.lots[0].sl.adjust?.trigger, both.plan.lots[0].insurance!.stallZone, both.plan.lots[0].insurance!.stallWaitMin], [103.84, 103.9, 135])
})
test('the noise formula: σ per session (median), the wait, and trading minutes across a weekend', () => {
  const bars: { t: number; c: number }[] = []
  for (const day of ['2026-09-21', '2026-09-22', '2026-09-23']) {
    const open = etToEpoch(`${day} 09:30`)
    for (let k = 0; k < 78; k++) bars.push({ t: open + k * 300_000, c: 100 + (k % 2 ? 0.15 : 0) })
  }
  const sd = fiveMinSigma(bars)!
  assert.ok(Math.abs(sd - 0.151) < 0.001, `σ ${sd}`)
  assert.equal(stallWaitMinutes(0.15, 0.15, 80), 80)
  assert.equal(stallWaitMinutes(0.15, 0.15, 50), 15)
  const cal = new TradingCalendar([], new Map(), '2026-09-01')
  // Friday 15:00 → Monday 10:00 ET: 60 minutes on Friday + 30 on Monday.
  assert.equal(rthMinutes(etToEpoch('2026-09-25 15:00'), etToEpoch('2026-09-28 10:00'), cal), 90)
})
test('rules may still move an insured lot’s stop (the engine keeps the IBKR level in step)', () => {
  const r = compileWorker({ ...insured(), rules: [{ id: 'r1', when: { on: 'fill', what: 'tp', tier: 1 }, then: [{ do: 'moveStop', to: 103 }] }] })
  ok(r)
})

console.log('changes to a running worker (change cards)')
// The running worker: PAYX-like, 6 sh at 101, stop 97, targets 104.20 / 106 / 108 (2 sh a lot), no insurance.
const running = (over: Record<string, unknown> = {}) => ({ ...insured({ on: false }), rules: [{ id: 'r1', when: { on: 'fill', what: 'tp', tier: 1 }, then: [{ do: 'moveStop', to: 102 }] }], ...over })
const liveTarget = (status: WorkerStatus, bought: boolean, over: Record<string, unknown> = {}): ReviseTarget => {
  const r = ok(compileWorker(running(over)))
  const lots: WorkerLotState[] = r.plan.lots.map((l) => ({
    lot: l.lot,
    qty: l.qty,
    entryFilled: bought ? l.qty : 0,
    entryDone: bought,
    tpFilled: 0,
    slFilled: 0,
    closeFilled: 0,
    open: bought ? l.qty : 0,
    stop: l.sl.stop,
    target: l.tp?.price ?? null,
  }))
  return { id: 'w_running01', name: 'PAYX', status, version: 1, spec: r.spec, plan: r.plan, lots: status === 'waiting' ? [] : lots, firedRules: [] }
}
const change = (cur: ReviseTarget, over: Record<string, unknown>, quote?: number) => {
  const n = ok(compileWorker({ ...running(), ...over }))
  return diffRevision(cur, { spec: n.spec, plan: n.plan }, { quote })
}
test('prices move in place: a tighter stop on every lot, one target', () => {
  const d = change(liveTarget('open', true), { stopLosses: [{ price: 98, qty: { kind: 'rest' } }], takeProfits: [{ price: 104.2, qty: { kind: 'shares', shares: 2 } }, { price: 105.5, qty: { kind: 'shares', shares: 2 } }, { price: 108, qty: { kind: 'rest' } }] })
  assert.ok(d.ok, !d.ok ? d.errors.join('; ') : '')
  if (!d.ok) return
  assert.deepEqual(d.ops, [
    { kind: 'stop', lot: 1, from: 97, to: 98 },
    { kind: 'target', lot: 2, from: 106, to: 105.5 },
    { kind: 'stop', lot: 2, from: 97, to: 98 },
    { kind: 'stop', lot: 3, from: 97, to: 98 },
  ])
  assert.deepEqual(d.warnings, [])
})
test('a looser stop is allowed but said plainly; a stop through the price too', () => {
  const d = change(liveTarget('open', true), { stopLosses: [{ price: 96, qty: { kind: 'rest' } }] })
  assert.ok(d.ok && d.warnings.some((w) => w.includes('moves away from the price (97.00 → 96.00)')))
  const t = change(liveTarget('open', true), { stopLosses: [{ price: 100.9, qty: { kind: 'rest' } }] }, 100.5)
  assert.ok(t.ok && t.warnings.some((w) => w.includes('would sell at once')))
})
test('removing the last target rebuilds that lot’s exits (IBKR cancels a bracket’s stop with its target)', () => {
  const d = change(liveTarget('open', true), { takeProfits: [{ price: 104.2, qty: { kind: 'shares', shares: 2 } }, { price: 106, qty: { kind: 'shares', shares: 2 } }] })
  assert.ok(d.ok && d.ops.length === 1)
  if (d.ok) assert.deepEqual(d.ops[0], { kind: 'rebuildExits', lot: 3, why: 'target removed', stop: 97, target: null })
})
test('a runner gets a target: its exits are rebuilt with it', () => {
  const two = { takeProfits: [{ price: 104.2, qty: { kind: 'shares', shares: 2 } }, { price: 106, qty: { kind: 'shares', shares: 2 } }] }
  const d = change(liveTarget('open', true, two), {})
  assert.ok(d.ok, !d.ok ? d.errors.join('; ') : '')
  if (d.ok) assert.deepEqual(d.ops, [{ kind: 'rebuildExits', lot: 3, why: 'target added', stop: 97, target: 108 }])
})
test('insurance: a new level becomes new IBKR steps per lot, plus the setting line', () => {
  const on = { insurance: { on: true, level: 90, protectOthers: false } }
  const d = change(liveTarget('open', true, on), { insurance: { on: true, level: 95, protectOthers: false } })
  assert.ok(d.ok)
  if (!d.ok) return
  assert.deepEqual(
    d.ops.filter((o) => o.kind === 'insurance').map((o) => o.kind === 'insurance' && [o.lot, o.from?.trigger, o.to?.trigger]),
    [
      [1, 103.48, 103.84],
      [2, 105.1, 105.55],
      [3, 106.9, 107.45],
    ],
  )
  assert.ok(d.lines.includes('Insurance: 90% of the way to each lot’s target → 95% of the way to each lot’s target.'))
})
test('rules: added, removed and changed are named; a fired one is flagged', () => {
  const cur = { ...liveTarget('open', true), firedRules: ['r1'] }
  const d = change(cur, { rules: [{ id: 'r9', when: { on: 'price', op: '>=', value: 106 }, then: [{ do: 'moveStop', to: 103 }] }] })
  assert.ok(d.ok)
  if (!d.ok) return
  assert.deepEqual(d.ops, [{ kind: 'rules', added: ['r9'], removed: ['r1'], changed: [] }])
  assert.ok(d.warnings.some((w) => w.startsWith('Rule r1 already fired')))
})
test('after a fill the lots cannot be re-split; before any fill every order is replaced; not started → a plain swap', () => {
  const nine = { sizing: { kind: 'shares', shares: 9 } }
  const after = change(liveTarget('open', true), nine)
  assert.ok(!after.ok && after.errors[0].includes('splits the shares into different lots'))
  const before = change(liveTarget('working', false), nine)
  assert.ok(before.ok)
  if (before.ok) assert.deepEqual(before.ops[0], { kind: 'replaceAll', placed: true, why: 'the lots change' })
  const waiting = change(liveTarget('waiting', false), { entry: { orderType: 'LMT', limitPrice: 100.5 } })
  assert.ok(waiting.ok)
  if (waiting.ok) assert.deepEqual(waiting.ops[0], { kind: 'replaceAll', placed: false, why: 'the worker has not placed its orders yet' })
})
test('an entry not bought yet moves; a bought one cannot; same stock and side only; no-op refused', () => {
  const e = change(liveTarget('working', false), { entry: { orderType: 'LMT', limitPrice: 100.5 } })
  assert.ok(e.ok)
  if (e.ok) assert.deepEqual(e.ops.map((o) => o.kind === 'entry' && [o.lot, o.from, o.to]), [[1, 101, 100.5], [2, 101, 100.5], [3, 101, 100.5]])
  const bought = change(liveTarget('open', true), { entry: { orderType: 'LMT', limitPrice: 100.5 } })
  assert.ok(!bought.ok && bought.errors[0] === 'Lot 1 is already bought — its entry can’t change.')
  const sym = change(liveTarget('open', true), { symbol: 'ADP' })
  assert.ok(!sym.ok && sym.errors[0].startsWith('A change can’t switch the stock'))
  const same = change(liveTarget('open', true), {})
  assert.ok(!same.ok && same.errors[0].startsWith('Nothing changes'))
})
test('the edit gate: the card’s marker, or a worker message that tells us to change something', () => {
  assert.equal(workerCommand('Çalışan worker\'ı düzenle (w_abc123XYZ): stopu 99 yap').reviseOf, 'w_abc123XYZ')
  for (const yes of ['PAYX worker’ında stopu 99’a çek', 'worker’daki sigortayı %95 yap', 'worker’ın stopunu 99’a çeker misin?', 'worker’a şu kuralı ekle: 106 olursa stop 103', 'change the worker’s stop to 99'])
    assert.equal(workerEditCommand(yes), true, yes)
  for (const no of ['worker’ın stopunu çekebilir miyiz?', 'worker’da hiçbir şeyi değiştirme', 'worker nasıl çalışıyor?', 'stopu 99’a çek', 'how do I change a worker?'])
    assert.equal(workerEditCommand(no), false, no)
})

console.log('worker groups (grammar, links, card text)')
const member = (over: Record<string, unknown>) => ({ ...payx, rules: [], takeProfits: [{ price: 110.5, qty: { kind: 'rest' } }], ...over })
const asDetail = (id: string, spec: Record<string, unknown>) => {
  const c = compileWorker(spec, { workerNames: { w_a: 'KO leg', w_b: 'PEP leg' } })
  if (!c.ok) throw new Error(c.errors.join('; '))
  return { id, name: c.spec.name, symbol: c.spec.symbol, side: c.spec.side, spec: c.spec, plan: c.plan, summary: c.summary } as unknown as WorkerDetail
}
test('“@key” references resolve to the sibling’s worker id; an unknown key is an error', () => {
  const r = resolveMemberRefs({ start: { kind: 'afterWorker', workerId: '@a', event: 'entryFilled' }, rules: [{ when: { on: 'worker', workerId: '@b' } }] }, { a: 'w_1', b: 'w_2' })
  assert.deepEqual(r, { spec: { start: { kind: 'afterWorker', workerId: 'w_1', event: 'entryFilled' }, rules: [{ when: { on: 'worker', workerId: 'w_2' } }] }, errors: [] })
  assert.deepEqual(resolveMemberRefs({ start: { workerId: '@z' } }, { a: 'w_1' }).errors, ['unknown member @z'])
})
test('group validation: duplicate keys, unknown members, one-cancels-others members never wait for each other', () => {
  assert.deepEqual(validateGroup({ members: [{ key: 'a', spec: {} }, { key: 'a', spec: {} }], oneCancelsOthers: false, rules: [] }), ['member key "a" is used twice'])
  const r = GroupSpecSchema.parse({
    name: 'x',
    members: [{ key: 'a', spec: {} }, { key: 'b', spec: { start: { kind: 'afterWorker', workerId: '@a', event: 'entryFilled' } } }],
    oneCancelsOthers: true,
    rules: [{ id: 'r', when: { on: 'member', member: 'c', event: 'stoppedOut' }, then: [{ do: 'close', member: 'b' }] }],
  })
  assert.deepEqual(validateGroup(r), ['rule r: unknown member "c"', "member b: one-cancels-others members are alternatives — one cannot wait for another's event"])
  assert.ok(!GroupSpecSchema.safeParse({ name: 'x', members: [{ key: 'a', spec: {} }] }).success, 'a group has at least two members')
  assert.ok(!GroupSpecSchema.safeParse({ name: 'x', members: [{ key: 'A!', spec: {} }, { key: 'b', spec: {} }] }).success, 'keys are short lowercase ids')
})
test('card: one-cancels-others risk = the worst single member; a pair adds up and names its group stop', () => {
  const a = asDetail('w_a', member({ name: 'KO leg', symbol: 'KO' }))
  const b = asDetail('w_b', member({ name: 'PEP leg', symbol: 'PEP', sizing: { kind: 'shares', shares: 3 } }))
  const oca = summarizeGroup({ version: 1, name: 'either', members: [{ key: 'a', workerId: 'w_a' }, { key: 'b', workerId: 'w_b' }], oneCancelsOthers: true, rules: [] }, [a, b])
  assert.equal(oca.headline, 'One of 2 · LONG KO / LONG PEP')
  assert.equal(oca.maxLoss, 26.01) // 6 × $4 + $2.01 fees — the larger member
  assert.ok(oca.behaviour[0].startsWith('One cancels the others'))
  const stop = { id: 'stop', when: { on: 'pnl' as const, op: '<=' as const, value: -30 }, then: [{ do: 'closeAll' as const }] }
  const pair = summarizeGroup({ version: 1, name: 'pair', members: [{ key: 'a', workerId: 'w_a' }, { key: 'b', workerId: 'w_b' }], oneCancelsOthers: false, rules: [stop] }, [a, b])
  assert.equal(pair.maxLoss, 40.02) // 26.01 + 14.01
  assert.ok(pair.maxLossText.includes('The group stop at −$30.00 closes every member earlier'), pair.maxLossText)
  assert.deepEqual(pair.rulesText, [
    { id: 'stop', text: 'When the group’s combined P&L ≤ −$30.00 (realized + open at the last IBKR price, before fees): close every member (cancel what is working, sell/cover what is held at market).' },
  ])
  assert.ok(pair.warnings[0].startsWith('The combined P&L rules run on the IBKR quotes'))
})

console.log('explicit-command gate (a worker is drafted ONLY when the user says so)')
const gate: [string, boolean][] = [
  ['tamam, worker oluştur', true],
  ['bunu worker olarak oluştur', true],
  ["workflow'u kur", true],
  ['işçi oluşturalım', true],
  ["worker'ı oluşturur musun?", true],
  ['Create the worker', true],
  ['stop 97de olsun, sonra worker oluştur', true],
  ['Worker taslağını düzenle (w_cQjBXA8vUo): stop 97 olsun', true],
  ['worker oluşturma', false],
  ['sakın worker oluşturma henüz', false],
  ['worker oluşturabilir miyiz?', false],
  ['worker nasıl çalışıyor?', false],
  ['how do I create a worker?', false],
  ["don't create a worker yet", false],
  ['AAPL için 99.50 alış, 97.2 stop… ne düşünüyorsun?', false],
]
for (const [text, want] of gate) test(`${want ? 'creates' : 'refuses'}: “${text}”`, () => assert.equal(workerCommand(text).create, want))
test('edit marker carries the draft id', () => assert.equal(workerCommand('Worker taslağını düzenle (w_abc123XYZ): x').editOf, 'w_abc123XYZ'))
test('the group card’s edit marker carries the group id', () => assert.equal(workerCommand('Worker grubunu düzenle (g_abc123XYZ): stop 95').editOf, 'g_abc123XYZ'))
test('creates: “worker grubu oluştur”', () => assert.equal(workerCommand('KO ya da PEP, hangisi önce dolarsa — worker grubu oluştur').create, true))

console.log('messages ABOUT workers attach the tools (drafting still needs a command)')
const mention: [string, boolean][] = [
  ['weorker toolun var mi?', true],
  ['ne kadar kapsamli worker olusturabiliyorsun yeterli olmus mu eksik mi?', true],
  ['worker adlii bir tool yaptik yeni erisebiliyor musun?', true],
  ['workflow nasıl çalışıyor', true],
  ['trading modu açık mı', true],
  ['islem modu acik mi', true],
  ['Worker list', true],
  ['AAPL için stop loss ne olmalı?', false],
  ['the network framework is working', false],
]
for (const [text, want] of mention) test(`${want ? 'about workers' : 'not about workers'}: “${text}”`, () => assert.equal(workerMention(text), want))
test('a capability question is not a create command', () => assert.equal(workerCommand('ne kadar kapsamli worker olusturabiliyorsun yeterli olmus mu eksik mi?').create, false))


console.log('buy zone (alım aralığı), thesis rules, note check — Faz 6C')
const zoneSpec = (band: Record<string, unknown>, over: Record<string, unknown> = {}) => ({ ...insured({ on: false }), entry: { orderType: 'LMT', band }, ...over })
const SUN = etToEpoch('2026-09-27 20:00')
test('a zone sizes and risks at its top; Settings fill what it does not say, and it is written back', () => {
  const r = ok(compileWorker(zoneSpec({ min: 100.3, max: 101.5, invalid: 99.5, chase: 102.2 }), { sigma5m: 0.15, now: SUN }))
  assert.equal(r.plan.entryRef, 101.5)
  assert.ok(r.plan.orders.filter((o) => o.role === 'entry').every((o) => o.limitPrice === 101.5 && o.tif === 'DAY'))
  assert.deepEqual(r.plan.band, {
    min: 100.3,
    max: 101.5,
    invalid: 99.5,
    chase: 102.2,
    window: { kind: 'sessions', count: 3 },
    below: 'notify',
    above: 'notify',
    skipOpenMin: 0,
    stopBeforeCloseMin: 0,
    confirm: 'live',
    margin: { kind: 'auto' },
    marginUsd: 0.05,
    premarket: false,
    dailyNote: true,
    bounceUsd: null,
  })
  assert.equal(r.spec.entry.band?.window?.kind, 'sessions')
  assert.equal(r.spec.entry.band?.below, 'notify')
  assert.equal(r.summary.maxLoss, 27) // 6 × (101.50 − 97.00)
  assert.ok(r.summary.headline.includes('buy zone 100.30–101.50'), r.summary.headline)
  assert.ok(r.summary.band!.lines.some((x) => x.startsWith('No chasing: once a session trades at or over 102.20')))
  assert.ok(r.summary.ordersText[0].includes('LMT ≤ 101.50') && r.summary.ordersText[0].includes('buy zone 100.30–101.50'), r.summary.ordersText[0])
})
test('a zone’s own choices beat Settings; the AI’s PAYX playbook compiles as one zone', () => {
  const r = ok(
    compileWorker(
      zoneSpec({ min: 100.3, max: 101.5, invalid: 99.5, chase: 102.2, below: 'pause', above: 'wait', premarket: true, stopBeforeCloseMin: 15, window: { kind: 'until', at: '2026-09-30 15:45' } }),
      { sigma5m: 0.15, now: SUN, band: { window: { kind: 'sessions', count: 5 }, below: 'cancel', above: 'cancel', skipOpenMin: 5, stopBeforeCloseMin: 0, confirm: '5m', margin: { kind: 'usd', usd: 0.03 }, premarket: false, dailyNote: false } },
    ),
  )
  const b = r.plan.band!
  assert.deepEqual([b.below, b.above, b.premarket, b.stopBeforeCloseMin, b.window.kind, b.skipOpenMin, b.confirm, b.marginUsd, b.dailyNote], ['pause', 'wait', true, 15, 'until', 5, '5m', 0.03, false])
  assert.ok(r.summary.band!.lines.some((x) => x.includes('pauses and asks you')))
})
test('zone validation: order, thesis and no-chase levels, stops, adds, order type, window', () => {
  const errs = (band: Record<string, unknown>, over: Record<string, unknown> = {}) => {
    const r = compileWorker(zoneSpec(band, over), { now: SUN })
    return r.ok ? [] : r.errors
  }
  assert.ok(errs({ min: 101.5, max: 100.3 }).some((e) => e.includes('must be below max')))
  assert.ok(errs({ min: 100.3, max: 101.5, invalid: 100.5 }).some((e) => e.includes('thesis level must be under the zone')))
  assert.ok(errs({ min: 100.3, max: 101.5, chase: 101 }).some((e) => e.includes('no-chase level must be over the zone')))
  assert.ok(errs({ min: 100.3, max: 101.5 }, { stopLosses: [{ price: 100.5, qty: { kind: 'rest' } }] }).some((e) => e.includes('must be below the entry')))
  assert.ok(errs({ min: 100.3, max: 101.5, window: { kind: 'until', at: '2026-09-01 16:00' } }).some((e) => e.includes('in the past')))
  const adds = compileWorker({ ...zoneSpec({ min: 100.3, max: 101.5 }), entry: { orderType: 'LMT', band: { min: 100.3, max: 101.5 }, adds: [{ orderType: 'LMT', limitPrice: 99.8, qty: { kind: 'shares', shares: 2 } }] } }, { now: SUN })
  assert.ok(!adds.ok && adds.errors.some((e) => e.includes('takes no adds')))
  const mkt = compileWorker({ ...zoneSpec({ min: 100.3, max: 101.5 }), entry: { orderType: 'MKT', band: { min: 100.3, max: 101.5 } } }, { now: SUN, quote: 101 })
  assert.ok(!mkt.ok && mkt.errors.some((e) => e.includes('a buy zone is a limit entry')))
})
test('a spec read back from a running worker (old limitPrice) follows its zone; the card says where the price is', () => {
  const r = ok(compileWorker({ ...zoneSpec({ min: 100.2, max: 101.2 }), entry: { orderType: 'LMT', limitPrice: 101.5, tif: 'DAY', band: { min: 100.2, max: 101.2 } } }, { now: SUN, quote: 102 }))
  assert.equal(r.plan.entryRef, 101.2)
  assert.ok(r.summary.warnings.some((w) => w.includes('is over the buy zone — nothing is bought until it is back inside')))
  const inside = ok(compileWorker(zoneSpec({ min: 100.2, max: 101.2 }), { now: SUN, quote: 100.5 }))
  assert.ok(inside.summary.warnings.some((w) => w.includes('is inside the buy zone')))
})
test('note check: prices and conditions the note mentions that nothing runs', () => {
  const r = ok(compileWorker({ ...insured({ on: false }), note: 'Mıknatıs SMA200 104.18. 99.50 altında açılırsa girme. 10 seans içinde alınamazsa kapat.' }))
  const n = r.summary.noteIssues ?? []
  assert.ok(n.some((x) => x.includes('104.18, 99.50') || x.includes('99.50, 104.18')), n.join(' | '))
  assert.ok(n.some((x) => x.includes('how the stock opens')))
  assert.ok(n.some((x) => x.includes('sessions or days')))
  assert.ok(r.summary.warnings.some((w) => w.startsWith('Note check:')))
})
test('note check: silent once rules carry the note’s conditions', () => {
  const r = ok(
    compileWorker({
      ...insured({ on: false }),
      note: 'Mıknatıs SMA200 104.18. 99.50 altında açılırsa girme. 10 seans içinde alınamazsa kapat.',
      rules: [
        { id: 'gap', when: { on: 'open', op: '<=', value: 99.5 }, then: [{ do: 'cancelEntry' }] },
        { id: 't10', when: { on: 'sessions', since: 'entryFilled', count: 10, at: 'close' }, if: [{ kind: 'indicator', left: { kind: 'price' }, op: '<=', right: 104.18 }], then: [{ do: 'close' }] },
      ],
    }),
  )
  assert.equal(r.summary.noteIssues, undefined)
  assert.ok(r.summary.rulesText[0].text.startsWith('When a session opens at or below 99.50'), r.summary.rulesText[0].text)
})
test('expression prices: validated, described, shown in the lot steps, and priced on a path when they can be', () => {
  const r = ok(compileWorker({ ...insured({ on: false }), rules: [{ id: 'x', when: { on: 'fill', what: 'tp', tier: 2 }, then: [{ do: 'moveStop', to: { of: { kind: 'sma', period: 200 }, offset: { atr: -0.15 } } }] }] }))
  assert.ok(r.summary.rulesText[0].text.includes('SMA 200 (daily) − 0.15 × ATR 14 (daily)'), r.summary.rulesText[0].text)
  assert.ok(r.summary.lotsText[2].endsWith('→ SMA200 − 0.15 ATR after TP2'), r.summary.lotsText[2])
  assert.ok(r.summary.warnings.some((w) => w.includes('stops at an expression price')))
  const p = ok(compileWorker({ ...insured({ on: false }), rules: [{ id: 'y', when: { on: 'fill', what: 'tp', tier: 1 }, then: [{ do: 'moveStop', to: { of: { kind: 'price' }, offset: { pct: -1 } } }] }] }))
  const sc = p.summary.scenarios.find((x) => x.label.startsWith('TP1 (104.20) then reversal'))!
  assert.ok(sc.detail.includes('stops → 103.15'), sc.detail) // 104.20 − 1% = 103.158 → 103.15
  const two = compileWorker({ ...insured({ on: false }), rules: [{ id: 'z', when: { on: 'fill', what: 'tp', tier: 1 }, then: [{ do: 'moveStop', to: { of: { kind: 'low', period: 3 }, offset: { usd: -0.01, pct: -1 } } }] }] })
  assert.ok(!two.ok && two.errors.some((e) => e.includes('exactly one of usd | pct | atr')), !two.ok ? two.errors.join('; ') : '')
  const noPeriod = compileWorker({ ...insured({ on: false }), rules: [{ id: 'z', when: { on: 'fill', what: 'tp', tier: 1 }, then: [{ do: 'moveStop', to: { of: { kind: 'low' }, offset: { usd: -0.01 } } }] }] })
  assert.ok(!noPeriod.ok && noPeriod.errors.some((e) => e.includes('low needs a period')), !noPeriod.ok ? noPeriod.errors.join('; ') : '')
})
test('trail from a rule, pause, and guards that remember (ever) or negate (not)', () => {
  const r = ok(
    compileWorker({
      ...insured({ on: false }),
      rules: [
        { id: 'tr', when: { on: 'fill', what: 'tp', tier: 2 }, then: [{ do: 'trail', usd: 2.4 }] },
        {
          id: 'lock',
          when: { on: 'fill', what: 'tp', tier: 2 },
          if: [{ kind: 'indicator', left: { kind: 'price' }, op: '>=', right: { kind: 'sma', period: 200 }, at: 'close', ever: true }],
          then: [{ do: 'moveStop', to: 104 }],
        },
        {
          id: 'slow',
          when: { on: 'sessions', since: 'tookProfit', count: 5, at: 'close' },
          if: [{ kind: 'indicator', left: { kind: 'price' }, op: '>=', right: { kind: 'sma', period: 200 }, at: 'close', ever: true, not: true }],
          then: [{ do: 'pause', message: 'Tez yavaş — konuşalım' }],
        },
      ],
    }),
  )
  const t = Object.fromEntries(r.summary.rulesText.map((x) => [x.id, x.text]))
  assert.ok(t.tr.includes('trail all stops $2.40 under the highest price'), t.tr)
  assert.ok(t.lock.includes('closed at or above SMA 200 (daily) at least once since the start'), t.lock)
  assert.ok(t.slow.startsWith('At the close of the 5th session since the first target fills') && t.slow.includes('never happened since the start') && t.slow.includes('pause the worker'), t.slow)
  const two = compileWorker({ ...insured({ on: false }), rules: [{ id: 'tr', when: { on: 'fill', what: 'tp', tier: 1 }, then: [{ do: 'trail', usd: 2, pct: 1 }] }] })
  assert.ok(!two.ok && two.errors.some((e) => e.includes('trail needs exactly one of usd, pct or atr')))
})
test('an opening-gap trigger needs a price or a percent', () => {
  const r = compileWorker({ ...insured({ on: false }), rules: [{ id: 'g', when: { on: 'open', op: '<=' }, then: [{ do: 'close' }] }] })
  assert.ok(!r.ok && r.errors.some((e) => e.includes('opening-gap trigger needs exactly one of value')))
})
test('a sessions trigger can fire minutes after the open (open + 15)', () => {
  const cal = new TradingCalendar([], new Map(), '2026-09-27')
  const base = etToEpoch('2026-09-27 20:00') // Sunday → session 1 = Monday
  assert.equal(sessionsDue({ count: 1, at: 'open', offsetMin: 15 }, base, etToEpoch('2026-09-28 09:44'), cal), false)
  assert.equal(sessionsDue({ count: 1, at: 'open', offsetMin: 15 }, base, etToEpoch('2026-09-28 09:45'), cal), true)
})
test('change cards: a new zone is one step; adding or removing a zone after a buy is refused', () => {
  const zoned = (band: Record<string, unknown>) => ({ entry: { orderType: 'LMT', band } })
  const cur = liveTarget('working', false, zoned({ min: 100.3, max: 101.5 }))
  const d = change(cur, zoned({ min: 100.2, max: 101.2, window: { kind: 'sessions', count: 5 } }))
  assert.ok(d.ok, !d.ok ? d.errors.join('; ') : '')
  if (d.ok) {
    assert.deepEqual(d.ops.map((o) => o.kind), ['band'])
    assert.ok(d.lines[0].startsWith('Buy zone: 100.30–101.50 · 3 sessions') && d.lines[0].includes('→ 100.20–101.20 · 5 sessions'), d.lines[0])
  }
  const toZone = change(liveTarget('working', false), zoned({ min: 100.3, max: 101.5 }))
  assert.ok(toZone.ok && toZone.ops[0].kind === 'replaceAll')
  const late = change(liveTarget('open', true), zoned({ min: 100.3, max: 101.5 }))
  assert.ok(!late.ok && late.errors[0].includes('only before anything is bought'))
})


console.log('from the research: stop trigger method, daily check + closing auction, bounce entry')
test('a stop can trigger on two consecutive prints (double-last): the order carries IBKR’s code 3', () => {
  const r = ok(compileWorker({ ...insured({ on: false }), stopLosses: [{ price: 97, qty: { kind: 'rest' }, trigger: 'doubleLast' }] }))
  assert.ok(r.plan.orders.filter((o) => o.role === 'sl').every((o) => o.triggerMethod === 3))
  assert.ok(r.plan.orders.filter((o) => o.role !== 'sl').every((o) => o.triggerMethod == null))
  assert.ok(r.summary.lotsText[0].includes('(double-last trigger)'), r.summary.lotsText[0])
  const plain = ok(compileWorker(insured({ on: false })))
  assert.ok(plain.plan.orders.every((o) => o.triggerMethod == null) && plain.plan.lots.every((l) => l.sl.trigger == null))
})
test('judge the day at 15:45 and sell in the closing auction', () => {
  const r = ok(
    compileWorker({
      ...insured({ on: false }),
      rules: [{ id: 'eod', when: { on: 'daily', at: '15:45' }, if: [{ kind: 'price', op: '<=', value: 99 }], then: [{ do: 'close', auction: true }] }],
    }),
  )
  assert.equal(
    r.summary.rulesText[0].text,
    'Each session from 15:45 ET (until its close), if ABC is at or below 99.00: cancel all orders and close the position in the closing auction (market-on-close; at market after 15:50 ET).'.replace('ABC', 'PAYX'),
  )
  const bad = compileWorker({ ...insured({ on: false }), rules: [{ id: 'eod', when: { on: 'daily', at: '3:45pm' }, then: [{ do: 'close' }] }] })
  assert.ok(!bad.ok && bad.errors.some((e) => e.includes('"HH:MM"')))
})
test('a buy zone’s bounce: USD as given, % of the zone’s top, or ATRs from the stock’s daily ATR', () => {
  const b = (bounce: Record<string, number>, atr14?: number) => compileWorker(zoneSpec({ min: 100.3, max: 101.5, bounce }), { now: SUN, atr14 })
  assert.equal(ok(b({ usd: 0.3 })).plan.band!.bounceUsd, 0.3)
  assert.equal(ok(b({ pct: 0.5 })).plan.band!.bounceUsd, 0.5075) // 0.5% of 101.50
  assert.equal(ok(b({ atr: 0.1 }, 3.25)).plan.band!.bounceUsd, 0.325)
  const noAtr = b({ atr: 0.1 })
  assert.ok(!noAtr.ok && noAtr.errors.some((e) => e.includes('daily ATR is unknown')))
  assert.ok(ok(b({ usd: 0.3 })).summary.band!.lines.some((x) => x.startsWith('Doesn’t catch a falling price: inside the zone it buys only once PAYX is $0.30 up from the session’s low')))
})


console.log('stock profile (Faz 6D): levels, the decline, touch odds, the plan’s basis')
// Weekday daily bars from 2025-09-01; each bar = [close, range] with open at the previous close.
const days = (rows: [number, number][]): Bar[] => {
  const out: Bar[] = []
  const d = new Date('2025-09-01T12:00:00Z')
  let prev = rows[0][0]
  for (const [c, rng] of rows) {
    while (d.getUTCDay() === 0 || d.getUTCDay() === 6) d.setUTCDate(d.getUTCDate() + 1)
    const date = d.toISOString().slice(0, 10)
    const o = prev
    out.push({ t: etToEpoch(`${date} 00:00`), date, o, h: Math.max(o, c) + rng / 2, l: Math.min(o, c) - rng / 2, c, v: 1000, wap: c })
    prev = c
    d.setUTCDate(d.getUTCDate() + 1)
  }
  return out
}
test('floor pivots (classic): P, R1, S1, R2, S2', () => {
  const p = floorPivots({ h: 102, l: 98, c: 101 })
  assert.deepEqual([p.p, p.r1, p.s1, p.r2, p.s2].map((x) => Math.round(x * 1000) / 1000), [100.333, 102.667, 98.667, 104.333, 96.333])
})
test('swing points need 5 bars on each side (none in the last 5 — no look-ahead)', () => {
  const bars = days([100, 101, 102, 103, 104, 110, 104, 103, 102, 101, 100, 99, 98, 97, 96, 90, 96, 97, 98, 99, 100].map((c) => [c, 1] as [number, number]))
  const sw = swingPoints(bars, 5)
  assert.deepEqual(sw.highs.map((x) => x.i), [5])
  assert.deepEqual(sw.lows.map((x) => x.i), [15])
  assert.deepEqual(swingPoints(bars.slice(0, 18), 5).lows.map((x) => x.i), [], 'the low at 15 is not confirmed yet')
})
// A year of a gentle wave, then a 6-session decline with one news-sized day.
const wave: [number, number][] = Array.from({ length: 250 }, (_, i) => [100 + 6 * Math.sin(i / 9), 1.2])
const drop: [number, number][] = [
  [108, 1.2],
  [106.5, 1.2],
  [104, 1.4],
  [97, 6.5], // the widest day (news-sized)
  [96, 1.5],
  [95.5, 1.3],
]
const yearBars = days([...wave, ...drop])
test('touch odds grow with the horizon and shrink with the distance', () => {
  const near = touchOdds(yearBars, 0.3)!
  const far = touchOdds(yearBars, 3)!
  assert.ok(near.d1 <= near.d5 && near.d5 <= near.d10, JSON.stringify(near))
  assert.ok(far.d10 < near.d10, `${far.d10} < ${near.d10}`)
  assert.ok(near.n >= 200)
  assert.equal(touchOdds(yearBars.slice(0, 30), 0.3), null, 'too little history')
})
test('the profile finds the decline, its Fib levels and the news-sized day; levels carry their ATR distance', () => {
  const p = buildProfile('ABC', yearBars, null, 95.8, etToEpoch('2026-09-27 20:00'))
  assert.ok(p.decline && p.decline.peak === 108 && p.decline.low < 96 && p.decline.sessions === 5, JSON.stringify(p.decline))
  assert.ok(p.newsDay && p.newsDay.rangeX >= 2.5, JSON.stringify(p.newsDay))
  const fib = p.levels.find((l) => l.kind === 'fib500')!
  assert.equal(fib.price, Math.round(((p.decline!.low + 108) / 2) * 100) / 100)
  assert.ok(fib.atr! > 0)
  assert.ok(p.levels.every((l, i) => i === 0 || p.levels[i - 1].price >= l.price), 'sorted high → low')
  assert.ok(p.levels.some((l) => l.kind === 'sma200') && p.levels.some((l) => l.kind === 'r1'))
})
test('the basis warns about a target just past a level and a stop on a support — not about a stop a tick under it', () => {
  const prof: StockProfile = {
    symbol: 'PAYX',
    asOf: 0,
    last: 101,
    prevClose: 101.37,
    atr14: 3.25,
    sigma5m: 0.15,
    rsi14: 22,
    sma20: null,
    sma50: null,
    sma200: 104.18,
    high52: null,
    low52: null,
    decline: null,
    newsDay: null,
    levels: [
      { price: 104.18, kind: 'sma200', label: 'SMA 200', atr: 0.98 },
      { price: 100.32, kind: 'swingLow', label: 'swing low (2026-09-25)', atr: -0.21 },
    ],
    daily: [],
  }
  const b = planBasis({ side: 'long', targets: [104.2], stops: [100.4], entry: 101 }, prof)
  assert.ok(b.warnings.some((w) => w.startsWith('TP1 104.20 is 2¢ (0.1σ) over SMA 200 104.18') && w.includes('(104.13)')), b.warnings.join(' | '))
  assert.ok(b.warnings.some((w) => w.startsWith('SL 100.40 is 8¢ (0.5σ) over swing low (2026-09-25) 100.32')), b.warnings.join(' | '))
  assert.ok(b.lines.some((x) => x.startsWith('TP1 104.20 — 2¢ (0.1σ) over SMA 200 104.18')))
  const ok2 = planBasis({ side: 'long', targets: [104.13], stops: [97], entry: 101 }, prof)
  assert.deepEqual(ok2.warnings, [])
})


console.log('trade journal + what if (Faz 6E)')
const MON = etToEpoch('2026-09-28 09:30')
const bar5 = (k: number, o: number, h: number, l: number, c: number): Bar => ({ t: MON + k * 300_000, date: null, o, h, l, c, v: 100, wap: null })
const lotIn = (lot: number, target: number | null, tpTier: number | null): ReplayInput['lots'][number] => ({ lot, qty: 2, entry: 101, at: MON + 120_000, stop: 97, target, tpTier, slTier: 1 })
const fee = (side: 'BUY' | 'SELL', px: number) => orderFee('fixed', side, 2, px)
test('replay: the target fills inside a bar; the entry bar itself is skipped', () => {
  const input: ReplayInput = { side: 'long', lots: [lotIn(1, 104.2, 1)], rules: [], insurance: null, sigma5m: 0.15, feePlan: 'fixed' }
  const bars = [bar5(0, 101, 110, 90, 101), bar5(1, 101, 102, 100.5, 101.8), bar5(2, 101.8, 104.3, 101.7, 104.1)]
  const r = replay(input, bars, { id: 'plan', label: 'plan' })
  assert.deepEqual(r.lots.map((x) => [x.exit, x.price]), [['target', 104.2]])
  assert.equal(r.net, Math.round(((104.2 - 101) * 2 - fee('BUY', 101) - fee('SELL', 104.2)) * 100) / 100)
})
test('replay: the break-even step at 90% saves a trade that came close — without it the stop takes it', () => {
  const input: ReplayInput = { side: 'long', lots: [lotIn(1, 104.2, 1)], rules: [], insurance: null, sigma5m: 0.15, feePlan: 'fixed' }
  const bars = [bar5(0, 101, 101, 101, 101), bar5(1, 101, 103.6, 100.9, 103.1), bar5(2, 103, 103.1, 101.5, 101.6), bar5(3, 101.6, 101.7, 96.9, 97.1)]
  const bare = replay(input, bars, { id: 'noIns', label: '', insurance: null })
  const be = replay(input, bars, { id: 'be90', label: '', insurance: 90 })
  assert.deepEqual(bare.lots.map((x) => [x.exit, x.price]), [['stop', 97]])
  assert.equal(be.lots[0].exit, 'stop')
  assert.ok(be.lots[0].price > 101.9 && be.lots[0].price < 102.1, String(be.lots[0].price)) // the fee-covered break-even
  assert.ok(be.net > bare.net)
})
test('replay: after TP1 the plan’s rule moves the other lot’s stop; without the rule it rides on', () => {
  const input: ReplayInput = {
    side: 'long',
    lots: [lotIn(1, 104.2, 1), lotIn(2, 108, 2)],
    rules: [{ id: 'r1', when: { on: 'fill', what: 'tp', tier: 1, complete: false }, if: [], then: [{ do: 'moveStop', to: 102 }] }],
    insurance: null,
    sigma5m: 0.15,
    feePlan: 'fixed',
  }
  const bars = [bar5(0, 101, 101, 101, 101), bar5(1, 101, 104.3, 100.8, 104), bar5(2, 104, 104.1, 101.9, 102.5), bar5(3, 102.5, 105, 102.4, 104.8)]
  const withRule = replay(input, bars, { id: 'plan', label: '' })
  assert.deepEqual(withRule.lots.map((x) => [x.lot, x.exit, x.price]), [[1, 'target', 104.2], [2, 'stop', 102]])
  const without = replay(input, bars, { id: 'noRatchet', label: '', ratchet: false })
  assert.deepEqual(without.lots.map((x) => [x.lot, x.exit, x.price]), [[1, 'target', 104.2], [2, 'data end', 104.8]])
  const time = replay(input, bars, { id: 'hold1', label: '', holdSessions: 1, ratchet: false })
  assert.deepEqual(time.lots[1].exit, 'time')
})
test('replay: a wide disaster stop is measured from the entry', () => {
  const input: ReplayInput = { side: 'long', lots: [lotIn(1, 104.2, 1)], rules: [], insurance: null, sigma5m: 0.15, feePlan: 'fixed' }
  const bars = [bar5(0, 101, 101, 101, 101), bar5(1, 101, 101.2, 96.5, 97), bar5(2, 97, 97.5, 90.8, 91)]
  assert.deepEqual(replay(input, bars, { id: 'plan', label: '' }).lots.map((x) => [x.exit, x.price]), [['stop', 97]])
  assert.deepEqual(replay(input, bars, { id: 'wide10', label: '', stop: 10 }).lots.map((x) => [x.exit, x.price]), [['stop', 90.9]])
})
test('journal: a worker’s fills become a trade — each lot’s exit named, the result after fees, R', () => {
  const c = ok(compileWorker({ ...insured({ on: false }), rules: [{ id: 'r1', when: { on: 'fill', what: 'tp', tier: 1 }, then: [{ do: 'moveStop', to: 102 }] }] }))
  const fill = (lot: number, role: 'entry' | 'tp' | 'sl' | 'close', price: number, at: number, shares = 2) => ({ execId: `e${lot}${role}${at}`, workerId: 'w_x', orderId: 1, role, lot, side: role === 'entry' ? 'BOT' : 'SLD', shares, price, time: '', at })
  const w = {
    id: 'w_journal1',
    name: 'PAYX',
    symbol: 'PAYX',
    side: 'long',
    status: 'done',
    spec: c.spec,
    plan: c.plan,
    summary: c.summary,
    planHash: '',
    checks: [],
    preview: null,
    runtime: { lots: [], avgEntry: 101, realized: 0, commissions: 6, firedRules: ['r1'], emitted: [], activatedAt: 1, entryFilledAt: 10, closedAt: 99, closeReason: 'stopped by the user', closingSince: null, attention: null },
    chatId: null,
    account: 'DU1',
    error: null,
    createdAt: 0,
    updatedAt: 0,
    approvedAt: 0,
    endedAt: 99,
    orders: [],
    fills: [fill(1, 'entry', 101, 10), fill(2, 'entry', 101, 10), fill(3, 'entry', 101, 10), fill(1, 'tp', 104.2, 20), fill(2, 'sl', 102, 30), fill(0, 'close', 103, 40)],
    events: [],
  } as unknown as WorkerDetail
  const t = tradeFromWorker(w)!
  assert.deepEqual(t.lots.map((l) => l.exits.map((x) => [x.kind, x.shares, x.price])), [[['target', 2, 104.2]], [['raisedStop', 2, 102]], [['manual', 2, 103]]])
  assert.equal(t.gross, 12.4) // 2×3.20 + 2×1.00 + 2×2.00
  assert.equal(t.net, 6.4)
  assert.equal(t.r, Math.round((6.4 / c.summary.maxLossNet!) * 100) / 100)
  assert.ok(t.closedAt === 40 && t.avgExit != null)
  const st = journalStats([t])
  assert.deepEqual([st.trades, st.closed, st.wins, st.net], [1, 1, 1, 6.4])
  assert.deepEqual(st.byExit, { target: 2, raisedStop: 2, manual: 2 })
})


console.log('no-stop mode (Faz 6F)')
const noStopSpec = (over: Record<string, unknown> = {}) => ({ ...insured({ on: false }), stopLosses: [], noStop: true, ...over })
test('a no-stop worker: brackets without a stop, the max loss is the whole cost, warned twice', () => {
  const r = ok(compileWorker(noStopSpec()))
  assert.ok(r.plan.lots.every((l) => l.noStop && l.sl.stop === 0))
  assert.deepEqual(r.plan.orders.map((o) => o.role), ['entry', 'tp', 'entry', 'tp', 'entry', 'tp'])
  assert.equal(r.summary.maxLoss, 606) // 6 × 101.00
  assert.ok(r.summary.warnings.some((w) => w.startsWith('No stop: the whole $606.00 can be lost')))
  assert.ok(r.summary.warnings.some((w) => w.startsWith('No time exit either')))
  assert.ok(r.summary.scenarios.some((x) => x.label === 'Falls 50% and stays there (no stop)' && x.net! < -300))
  assert.ok(r.summary.lotsText[0].includes('/ no stop'), r.summary.lotsText[0])
  const timed = ok(compileWorker(noStopSpec({ rules: [{ id: 'm', when: { on: 'sessions', since: 'entryFilled', count: 21, at: 'close' }, then: [{ do: 'close' }] }] })))
  assert.ok(!timed.summary.warnings.some((w) => w.startsWith('No time exit')))
})
test('no-stop rules: only a long, no stop tiers, no risk sizing; a rule may place a stop, a trail may not', () => {
  const errs = (spec: Record<string, unknown>) => {
    const r = compileWorker(spec)
    return r.ok ? [] : r.errors
  }
  assert.ok(errs(noStopSpec({ side: 'short', entry: { orderType: 'LMT', limitPrice: 101 }, takeProfits: [{ price: 95, qty: { kind: 'rest' } }] })).some((e) => e.includes('only a long')))
  assert.ok(errs(noStopSpec({ stopLosses: [{ price: 97, qty: { kind: 'rest' } }] })).some((e) => e.includes('takes no stopLosses')))
  assert.ok(errs(noStopSpec({ sizing: { kind: 'risk', usd: 50 } })).some((e) => e.includes('risk sizing needs a stop')))
  assert.ok(errs({ ...insured({ on: false }), stopLosses: [] }).some((e) => e.includes('every share needs a stop — or noStop')))
  const place = compileWorker(noStopSpec({ rules: [{ id: 'peak', when: { on: 'price', op: '>=', value: 104 }, then: [{ do: 'moveStop', to: 101.5 }] }] }))
  assert.ok(place.ok, !place.ok ? place.errors.join('; ') : '')
  assert.ok(errs(noStopSpec({ rules: [{ id: 't', when: { on: 'fill', what: 'tp', tier: 1 }, then: [{ do: 'trail', usd: 1 }] }] })).some((e) => e.includes('a no-stop worker has none')))
})
test('change cards: no switching to or from no-stop after a buy; before a buy the plan is replaced', () => {
  const late = change(liveTarget('open', true), { stopLosses: [], noStop: true })
  assert.ok(!late.ok && late.errors[0].includes('can’t switch to no stop after a buy'))
  const early = change(liveTarget('working', false), { stopLosses: [], noStop: true })
  assert.ok(early.ok && early.ops[0].kind === 'replaceAll')
})


console.log('AI callbacks (Faz 6G) + change cards that lock in a profit')
test('a change card may put the stop past the entry after a buy (a locked-in profit loses nothing)', () => {
  const r = ok(compileWorker({ ...running(), stopLosses: [{ price: 102, qty: { kind: 'rest' } }] }, { revision: true }))
  assert.equal(r.summary.maxLoss, 0)
  const fresh = compileWorker({ ...running(), stopLosses: [{ price: 102, qty: { kind: 'rest' } }] })
  assert.ok(!fresh.ok && fresh.errors.some((e) => e.includes('must be below')), 'a new plan still refuses it')
  const d = diffRevision(liveTarget('open', true), { spec: r.spec, plan: r.plan }, { quote: 103 })
  assert.ok(d.ok && d.ops.every((op) => op.kind === 'stop' && op.to === 102), JSON.stringify(d))
})
test('askAI and confirm are described; the session-end review is said on the card', () => {
  const r = ok(
    compileWorker({
      ...insured({ on: false }),
      review: { sessionEnd: true },
      rules: [
        { id: 'ask', when: { on: 'sessions', since: 'entryFilled', count: 5, at: 'close' }, then: [{ do: 'askAI', message: 'Tez yavaş mı?' }] },
        { id: 'r1', when: { on: 'fill', what: 'tp', tier: 1 }, then: [{ do: 'moveStop', to: 102, confirm: true }] },
      ],
    }),
  )
  const t = Object.fromEntries(r.summary.rulesText.map((x) => [x.id, x.text]))
  assert.ok(t.ask.endsWith('ask the AI “Tez yavaş mı?” — it may propose a change card for you to approve.'), t.ask)
  assert.ok(t.r1.includes('ask you first (a change card on Telegram) to move all stops to 102.00'), t.r1)
  assert.ok(r.summary.warnings.some((w) => w.startsWith('After each session’s close the AI reviews this worker')))
})


console.log('research batch: ex-dividend and the macro calendar on the card')
test('an ex-dividend within 45 days is warned about — sharper when the stop is closer than two dividends', () => {
  const now = etToEpoch('2026-10-20 12:00')
  const r = ok(compileWorker({ ...insured({ on: false }), stopLosses: [{ price: 99.5, qty: { kind: 'rest' } }] }, { now, exDividend: { date: '2026-10-27', value: 1.19, estimated: true } }))
  const w = r.summary.warnings.find((x) => x.includes('ex-dividend'))!
  assert.ok(w.startsWith('PAYX goes ex-dividend on 2026-10-27 (estimated from the last one): that morning it opens about $1.19 lower — the stop is only $1.50 away'), w)
  const far = ok(compileWorker(insured({ on: false }), { now, exDividend: { date: '2026-12-27', value: 1.19, estimated: false } }))
  assert.ok(!far.summary.warnings.some((x) => x.includes('ex-dividend')))
})
test('market-moving releases in the next three weeks are listed once each, in ET', () => {
  const now = Date.parse('2026-09-28T12:00:00Z')
  const macro = [
    { date: '2026-10-02 12:30:00', type: 'Non Farm Payrolls' },
    { date: '2026-10-14 12:30:00', type: 'Inflation Rate' },
    { date: '2026-10-14 12:30:00', type: 'Core Inflation Rate' },
    { date: '2026-10-28 18:00:00', type: 'Fed Interest Rate Decision' },
  ]
  const r = ok(compileWorker(insured({ on: false }), { now, macro }))
  const w = r.summary.warnings.find((x) => x.startsWith('Market-moving releases ahead'))!
  assert.equal(w, 'Market-moving releases ahead: payrolls Fri, Oct 2, 08:30 ET · CPI Wed, Oct 14, 08:30 ET — gaps and fast moves are common around them.')
})


console.log('research batch: context values (% change, anchored VWAP, opening range)')
test('% change today vs the prior close, anchored VWAP from daily bars, the 30-minute opening range', () => {
  const now = etToEpoch('2026-09-28 11:00')
  const daily: Bar[] = [
    { t: etToEpoch('2026-09-24 00:00'), date: '2026-09-24', o: 100, h: 102, l: 99, c: 101, v: 1000, wap: null },
    { t: etToEpoch('2026-09-25 00:00'), date: '2026-09-25', o: 101, h: 101, l: 95, c: 96, v: 3000, wap: null },
    { t: etToEpoch('2026-09-28 00:00'), date: '2026-09-28', o: 96, h: 98, l: 95.5, c: 97, v: 500, wap: null },
  ]
  const ch = readIndicator({ kind: 'change', timeframe: '1d' }, 'live', { bars: daily, live: 97.92, now })!
  assert.equal(Math.round(ch.now * 100) / 100, 2) // 96 → 97.92
  const av = readIndicator({ kind: 'avwap', timeframe: '1d', anchor: '2026-09-25' }, 'live', { bars: daily, live: 97, now })!
  const exp = (((101 + 95 + 96) / 3) * 3000 + ((98 + 95.5 + 97) / 3) * 500) / 3500
  assert.equal(Math.round(av.now * 1000) / 1000, Math.round(exp * 1000) / 1000)
  const five: Bar[] = Array.from({ length: 10 }, (_, k) => ({ t: etToEpoch('2026-09-28 09:30') + k * 300_000, date: null, o: 96, h: 96 + (k === 2 ? 1.5 : 0.5), l: 96 - (k === 4 ? 1 : 0.2), c: 96, v: 10, wap: null }))
  assert.equal(readIndicator({ kind: 'orHigh', timeframe: '5m', period: 30 }, 'live', { bars: five, live: 96, now })!.now, 97.5)
  assert.equal(readIndicator({ kind: 'orLow', timeframe: '5m', period: 30 }, 'live', { bars: five, live: 96, now })!.now, 95)
  assert.equal(readIndicator({ kind: 'orHigh', timeframe: '5m', period: 30 }, 'live', { bars: five, live: 96, now: etToEpoch('2026-09-28 09:50') }), null, 'not complete yet')
})
test('context values validate: an anchored VWAP needs its date; an opening range is 5–120 minutes', () => {
  const r = compileWorker({ ...insured({ on: false }), rules: [{ id: 'a', when: { on: 'indicator', left: { kind: 'price' }, op: 'crossAbove', right: { kind: 'avwap' } }, then: [{ do: 'notify', message: 'x' }] }] })
  assert.ok(!r.ok && r.errors.some((e) => e.includes('avwap needs an anchor date')))
  const ok2 = ok(
    compileWorker({
      ...insured({ on: false }),
      rules: [{ id: 'rs', when: { on: 'indicator', left: { kind: 'change' }, op: '<=', right: { of: { kind: 'change', instrument: { symbol: 'XLK' } }, offset: { usd: -2 } } }, then: [{ do: 'notify', message: 'PAYX 2 puan kötü' }] }],
    }),
  )
  assert.ok(ok2.summary.rulesText[0].text.startsWith('When PAYX % change today is at or below XLK % change today − 2 points'), ok2.summary.rulesText[0].text)
})

console.log(`\n${passed} passed${process.exitCode ? ', some FAILED' : ''}`)
