/**
 * The day's tape: today's candles come from what the live feed recorded, joined to the provider's history.
 *   pnpm exec tsx scripts/test-tape.ts
 */
process.env.DATABASE_URL ||= 'postgres://unused/unused'
import assert from 'node:assert/strict'
import type { OhlcBar } from '../shared/types'
const { bell, tapeOpen, withTape } = await import('../server/lib/day-tape')

let n = 0
const test = (name: string, fn: () => void) => {
  fn()
  n++
  console.log(`  ✓ ${name}`)
}
// New York is UTC−4 in October 2026; the 7th is a Wednesday, the 10th a Saturday
const ny = (d: number, h: number, m: number) => Date.UTC(2026, 9, d, h + 4, m, 0) / 1000
const bar = (time: number | string, o: number, h: number, l: number, c: number, v = 1): OhlcBar => ({ time, open: o, high: h, low: l, close: c, volume: v })

test('the tape is kept through pre-market, the session and after hours on weekdays — not at night, not at the weekend', () => {
  assert.deepEqual([tapeOpen(ny(7, 3, 54)), tapeOpen(ny(7, 3, 55)), tapeOpen(ny(7, 12, 0)), tapeOpen(ny(7, 20, 5)), tapeOpen(ny(7, 20, 6)), tapeOpen(ny(10, 12, 0))], [false, true, true, true, false, false])
  assert.equal(bell(ny(7, 14, 39) + 17), ny(7, 9, 30))
  assert.equal(bell(ny(7, 4, 0)), ny(7, 9, 30))
})

test('one-minute candles: what the provider has is kept as it is, and every recorded minute after its last candle is added', () => {
  const rest = [bar(ny(6, 19, 58), 10, 10, 10, 10), bar(ny(6, 19, 59), 10, 10, 10, 10)]
  const out = withTape(rest, [bar(ny(6, 19, 58), 9, 9, 9, 9), bar(ny(6, 19, 59), 9, 9, 9, 9), bar(ny(7, 4, 1), 11, 11, 11, 11), bar(ny(7, 4, 0), 10.5, 11, 10.4, 10.9)], '1m')
  assert.deepEqual(out.map((b) => [b.time, b.close]), [[ny(6, 19, 58), 10], [ny(6, 19, 59), 10], [ny(7, 4, 0), 10.9], [ny(7, 4, 1), 11]])
  assert.equal(withTape(rest, [], '1m'), rest)
  assert.equal(withTape(rest, [bar(ny(6, 19, 59), 9, 9, 9, 9)], '1m'), rest, 'nothing newer: the provider’s candles untouched')
})

test('five-minute candles: minutes fold into candles cut in step with the opening bell; the provider’s last candle is not re-opened', () => {
  const rest = [bar(ny(6, 15, 55), 20, 20, 20, 20), bar(ny(6, 16, 0), 20, 20, 20, 20)]
  const out = withTape(
    rest,
    [bar(ny(6, 16, 3), 1, 1, 1, 1), bar(ny(6, 16, 5), 21, 21.5, 20.9, 21.2, 3), bar(ny(6, 16, 7), 21.2, 22, 21.1, 21.9, 4), bar(ny(7, 9, 28), 23, 23, 23, 23), bar(ny(7, 9, 31), 24, 24.5, 23.8, 24.2, 5), bar(ny(7, 9, 34), 24.2, 24.3, 23.5, 23.6, 6)],
    '5m',
  )
  assert.deepEqual(
    out.slice(2).map((b) => [b.time, b.open, b.high, b.low, b.close, b.volume]),
    [[ny(6, 16, 5), 21, 22, 20.9, 21.9, 7], [ny(7, 9, 25), 23, 23, 23, 23, 1], [ny(7, 9, 30), 24, 24.5, 23.5, 23.6, 11]],
  )
})

test('hourly candles keep the bell’s half-hour: 09:30, 10:30 … and pre-market minutes fall into candles in the same step', () => {
  const out = withTape([], [bar(ny(7, 4, 10), 1, 1, 1, 1), bar(ny(7, 9, 45), 2, 2, 2, 2), bar(ny(7, 10, 29), 2.5, 2.5, 2.5, 2.5), bar(ny(7, 10, 31), 3, 3, 3, 3)], '1h')
  assert.deepEqual(out.map((b) => [b.time, b.close]), [[ny(7, 3, 30), 1], [ny(7, 9, 30), 2.5], [ny(7, 10, 30), 3]])
})

test('daily, weekly and monthly candles are the provider’s alone', () => {
  const rest = [bar('2026-10-06', 1, 1, 1, 1)]
  assert.equal(withTape(rest, [bar(ny(7, 10, 0), 2, 2, 2, 2)], '1D'), rest)
})

console.log(`\n✓ ${n} passed\n`)
process.exit(0)
