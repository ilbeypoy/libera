/**
 * Earnings estimates by the company's own fiscal year (server/lib/estimates.ts).   pnpm exec tsx scripts/test-estimates.ts
 */
import assert from 'node:assert/strict'
import { correctEstimates, forwardEstimates } from '../server/lib/estimates'

let n = 0
const test = (name: string, fn: () => void) => {
  fn()
  n++
  console.log(`  ✓ ${name}`)
}
const today = new Date('2026-10-07T12:00:00Z')
// a company whose year ends in January, as the provider sends it (Workday, 2026-10-07)
const wday = {
  Highlights: { EPSEstimateCurrentYear: 9.1105, EPSEstimateNextYear: 10.7239 },
  Valuation: { ForwardPE: 17.7 },
  'Earnings::Trend': {
    '2026-01-31': { date: '2026-01-31', period: '0y', earningsEstimateAvg: '9.1105' },
    '2027-01-31': { date: '2027-01-31', period: '0y', earningsEstimateAvg: '11.0764', epsTrend30daysAgo: '10.95', epsTrend90daysAgo: '10.7239', earningsEstimateNumberOfAnalysts: '40', epsRevisionsUpLast30days: '35', epsRevisionsDownLast30days: '3' },
    '2028-01-31': { date: '2028-01-31', period: '+1y', earningsEstimateAvg: '13.233', epsTrend90daysAgo: '12.9' },
  },
  'Earnings::Annual': { '2026-01-31': { date: '2026-01-31', epsActual: 9.23 }, '2026-07-31': { date: '2026-07-31', epsActual: 5.24 } },
}

test('the year in progress is the first that ends after today; the last reported year is the one before it, not a part-year row', () => {
  const e = forwardEstimates(wday, today, 184.26)!
  assert.deepEqual([e.currentYear?.yearEnd, e.currentYear?.eps, e.nextYear?.yearEnd, e.nextYear?.eps, e.nextYear?.growth], ['2027-01-31', 11.0764, '2028-01-31', 13.233, 19.5])
  assert.deepEqual(e.lastReported, { yearEnd: '2026-01-31', eps: 9.23 })
  assert.equal(e.currentYear?.growthVsLastReported, 20)
  assert.deepEqual(e.forwardPE, { currentYear: 16.6, nextYear: 13.9 })
  assert.deepEqual(e.revisions30d, { up: 35, down: 3 })
  assert.equal(e.cutBase, false)
})

test('the right numbers stand where they are read: the Highlights fields, and a forward P/E made from the price', () => {
  const fixed = correctEstimates(wday, 184.26, today) as typeof wday & { _estimates: unknown }
  assert.deepEqual([fixed.Highlights.EPSEstimateCurrentYear, fixed.Highlights.EPSEstimateNextYear, fixed.Valuation.ForwardPE], [11.0764, 13.233, 16.6])
  assert.ok(fixed._estimates)
  assert.equal(wday.Highlights.EPSEstimateCurrentYear, 9.1105, 'the payload handed in is not changed')
  const noPrice = correctEstimates(wday, null, today) as typeof wday
  assert.equal('ForwardPE' in noPrice.Valuation, false, 'without a price the stale multiple is taken away, not left standing')
})

test('a current-year estimate cut hard in 90 days is flagged: growth on a cut base is not growth', () => {
  const vrtx = { 'Earnings::Trend': { a: { date: '2026-12-31', period: '0y', earningsEstimateAvg: '16.17', epsTrend90daysAgo: '19.06' }, b: { date: '2027-12-31', period: '+1y', earningsEstimateAvg: '20.11', epsTrend90daysAgo: '21.67' } } }
  const e = forwardEstimates(vrtx, today)!
  assert.equal(e.cutBase, true)
  assert.equal(e.nextYear?.growth, 24.4)
  assert.ok(e.note.includes('CUT BASE'))
})

test('nothing to go on, nothing changed: no trend rows means the payload comes back as it was', () => {
  const plain = { Highlights: { EPSEstimateCurrentYear: 1 } }
  assert.equal(correctEstimates(plain, 10, today), plain)
})

console.log(`\n✓ ${n} passed\n`)
