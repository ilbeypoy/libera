/**
 * The stock chart grows while it is looked at: `growBars` folds what the live feed recorded into the candles the
 * server handed out.   pnpm exec tsx scripts/test-bars.ts
 */
import assert from 'node:assert/strict'
import { growBars, holesIn, marketDay, sessionOf, toBars } from '../src/app/bars'
import type { OhlcBar } from '../shared/types'

let n = 0
const test = (name: string, fn: () => void) => {
  fn()
  n++
  console.log(`  ✓ ${name}`)
}
const bar = (time: number | string, o: number, h: number, l: number, c: number, v = 10): OhlcBar => ({ time, open: o, high: h, low: l, close: c, volume: v })
// 2026-10-07 14:00:00 UTC = 10:00 in New York
const T = Date.UTC(2026, 9, 7, 14, 0, 0) / 1000

test('one-minute candles: the minute the server ended on is refreshed, the minutes after it are added, the newest trade moves the last', () => {
  const raw = [bar(T - 60, 10, 11, 9, 10.5), bar(T, 10.5, 10.6, 10.4, 10.5)]
  const out = growBars(raw, [bar(T - 60, 1, 1, 1, 1), bar(T, 10.5, 10.9, 10.4, 10.8), bar(T + 60, 10.8, 11, 10.7, 10.9), bar(T + 120, 10.9, 11.2, 10.9, 11.1)], 60, 11.15)
  assert.deepEqual(out.map((b) => [b.time, b.open, b.high, b.low, b.close]), [[T - 60, 10, 11, 9, 10.5], [T, 10.5, 10.9, 10.4, 10.8], [T + 60, 10.8, 11, 10.7, 10.9], [T + 120, 10.9, 11.2, 10.9, 11.15]])
  assert.equal(raw[1].close, 10.5, 'the server’s own candles are not touched')
})

test('five-minute candles: minutes inside the last candle move it; later minutes open new candles in step with it', () => {
  const raw = [bar(T - 300, 10, 10.5, 9.8, 10.2), bar(T, 10.2, 10.3, 10.1, 10.25)]
  const out = growBars(raw, [bar(T + 60, 10.25, 10.6, 10.2, 10.5), bar(T + 240, 10.5, 10.55, 10.0, 10.1), bar(T + 300, 10.1, 10.2, 10.05, 10.15), bar(T + 660, 10.15, 10.4, 10.15, 10.3)], 300, null)
  assert.deepEqual(out.map((b) => [b.time, b.open, b.high, b.low, b.close]), [[T - 300, 10, 10.5, 9.8, 10.2], [T, 10.2, 10.6, 10.0, 10.1], [T + 300, 10.1, 10.2, 10.05, 10.15], [T + 600, 10.15, 10.4, 10.15, 10.3]])
})

test('daily candles: today’s minutes open today’s candle when the server does not have it yet — and move it when it does', () => {
  assert.equal(marketDay(T), '2026-10-07')
  const mins = [bar(T, 20, 20.5, 19.9, 20.4, 5), bar(T + 60, 20.4, 21, 20.3, 20.9, 7)]
  const fresh = growBars([bar('2026-10-05', 18, 19, 17, 18.5), bar('2026-10-06', 18.5, 20, 18.4, 19.8)], mins, null, 20.95, true)
  assert.deepEqual(fresh[fresh.length - 1], { time: '2026-10-07', open: 20, high: 21, low: 19.9, close: 20.95, volume: 12 })
  assert.equal(fresh.length, 3)
  const moved = growBars([bar('2026-10-06', 18.5, 20, 18.4, 19.8), bar('2026-10-07', 20, 20.2, 19.95, 20.1, 100)], mins, null, 20.95, true)
  assert.deepEqual(moved[moved.length - 1], { time: '2026-10-07', open: 20, high: 21, low: 19.9, close: 20.95, volume: 100 })
})

test('nothing new, nothing changed: with no minutes from the feed the candles are the server’s, whatever the last price says', () => {
  const raw = [bar('2026-10-05', 18, 19, 17, 18.5), bar('2026-10-06', 18.5, 20, 18.4, 19.8)]
  assert.equal(growBars(raw, [], null, 25, true), raw, 'a price alone never repaints yesterday’s candle')
  assert.equal(growBars(raw, [bar(T, 1, 1, 1, 1)], null, 25, false), raw, 'weekly and monthly candles are left as they came')
  const intra = [bar(T, 10, 10, 10, 10)]
  assert.equal(growBars(intra, [bar(T - 600, 9, 9, 9, 9)], 300, 12), intra, 'minutes older than the last candle are already in it')
})

test('made afresh each time: asking twice with the same feed gives the same candles, and the chart’s own shape follows', () => {
  const raw = [bar(T - 300, 10, 10.5, 9.8, 10.2, 50), bar(T, 10.2, 10.3, 10.1, 10.25, 40)]
  const mins = [bar(T + 60, 10.25, 10.6, 10.2, 10.5, 3), bar(T + 300, 10.5, 10.7, 10.4, 10.6, 4)]
  assert.deepEqual(growBars(raw, mins, 300, 10.65), growBars(raw, mins, 300, 10.65))
  const drawn = toBars(growBars(raw, mins, 300, 10.65), 2)
  assert.deepEqual([drawn.c.length, drawn.c[drawn.c.length - 1], drawn.h[drawn.h.length - 1]], [1, 10.65, 10.7])
})

test('each candle inside a day knows its part of the trading day: before 09:30 New York is pre-market, from 16:00 on is after hours; daily candles carry none', () => {
  const ny = (h: number, m: number) => Date.UTC(2026, 9, 7, h + 4, m, 0) / 1000 // (New York is UTC−4 in October)
  assert.deepEqual([sessionOf(ny(4, 0)), sessionOf(ny(9, 29)), sessionOf(ny(9, 30)), sessionOf(ny(15, 59)), sessionOf(ny(16, 0)), sessionOf(ny(19, 59))], ['pre', 'pre', 'regular', 'regular', 'after', 'after'])
  const drawn = toBars([bar(ny(9, 20), 1, 1, 1, 1), bar(ny(9, 25), 1, 1, 1, 1), bar(ny(9, 30), 1, 1, 1, 1), bar(ny(9, 35), 1, 1, 1, 1), bar(ny(16, 0), 1, 1, 1, 1), bar(ny(16, 5), 1, 1, 1, 1)], 2)
  assert.deepEqual(drawn.session, ['pre', 'regular', 'after'])
  assert.equal(toBars([bar('2026-10-06', 1, 1, 1, 1), bar('2026-10-07', 1, 1, 1, 1)]).session, undefined)
})

test('a hole in the trading day is named, the night is not: yesterday’s last minute followed by this afternoon’s is "no data since 04:00", a normal morning is nothing', () => {
  const ny = (d: number, h: number, m: number) => Date.UTC(2026, 9, d, h + 4, m, 0) / 1000
  const mins = (d: number, h: number, m: number, n: number) => Array.from({ length: n }, (_, k) => bar(ny(d, h, m) + k * 60, 1, 1, 1, 1))
  // what a user saw: after hours of the 6th, then three minutes of the 7th at 14:39
  const seen = holesIn([...mins(6, 4, 0, 5), ...mins(6, 19, 55, 5), ...mins(7, 14, 39, 3)])
  assert.equal(seen.length, 2)
  assert.equal(seen[1].at, 10)
  assert.ok(seen[1].text.startsWith('No data '), seen[1].text)
  // a whole day after a whole day: the night between them is not a hole
  assert.deepEqual(holesIn([...mins(6, 19, 50, 10), ...mins(7, 4, 0, 10)]), [])
  // candles of the regular session only (no pre-market anywhere in the row): the day begins at the bell
  assert.deepEqual(holesIn([bar(ny(6, 15, 55), 1, 1, 1, 1), bar(ny(7, 9, 30), 1, 1, 1, 1), bar(ny(7, 9, 35), 1, 1, 1, 1)]), [])
  assert.equal(holesIn([bar(ny(6, 15, 55), 1, 1, 1, 1), bar(ny(7, 13, 0), 1, 1, 1, 1)]).length, 1)
  assert.deepEqual(toBars([bar('2026-10-06', 1, 1, 1, 1), bar('2026-10-07', 1, 1, 1, 1)]).holes, undefined)
})

console.log(`\n✓ ${n} passed\n`)
