/**
 * Schedule math checks (pure): time zones + DST, the NYSE calendar, every schedule kind, windows,
 * business-day moves, cron, bounds and the friendly input parser. Run: npm run schedule:test
 */
import assert from 'node:assert/strict'
import {
  ScheduleSchema,
  describeSchedule,
  epochToLocal,
  isTradingDay,
  localToEpoch,
  marketHours,
  nextRun,
  nextRuns,
  nthWeekdayOf,
  nyseHoliday,
  nyseYear,
  parseCron,
  parseDuration,
  runsPerDay,
  scheduleFromInput,
  zonedToEpoch,
  type Schedule,
  type ScheduleInput,
} from '../shared/schedule'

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

const NY = 'America/New_York'
const IST = 'Europe/Istanbul'
const S = (x: ScheduleInput): Schedule => ScheduleSchema.parse(x)
const at = (local: string, tz = NY) => localToEpoch(local, tz)
/** The next `n` runs after a local moment, as local text in the schedule's zone. */
const runs = (s: Schedule, after: string, n: number, created?: string) =>
  nextRuns(s, at(after, s.tz), { created: at(created ?? after, s.tz) }, n).map((t) => epochToLocal(t, s.tz))

console.log('time zones')
test('New York wall time → UTC, both sides of DST', () => {
  assert.equal(new Date(zonedToEpoch(NY, '2026-09-28', 9.5 * 3600)).toISOString(), '2026-09-28T13:30:00.000Z')
  assert.equal(new Date(zonedToEpoch(NY, '2026-12-01', 9.5 * 3600)).toISOString(), '2026-12-01T14:30:00.000Z')
  assert.equal(new Date(zonedToEpoch(IST, '2026-09-28', 16.5 * 3600)).toISOString(), '2026-09-28T13:30:00.000Z')
})
test('spring forward: 02:30 that never happens runs at 03:30', () => {
  assert.equal(epochToLocal(zonedToEpoch(NY, '2026-03-08', 2.5 * 3600), NY), '2026-03-08 03:30:00')
})
test('fall back: 01:30 that happens twice runs the first time (EDT)', () => {
  assert.equal(new Date(zonedToEpoch(NY, '2026-11-01', 1.5 * 3600)).toISOString(), '2026-11-01T05:30:00.000Z')
})
test('seconds past midnight overflow into the next day', () => {
  assert.equal(epochToLocal(zonedToEpoch(NY, '2026-09-28', 25 * 3600), NY), '2026-09-29 01:00:00')
})

console.log('NYSE calendar')
test('2026 holidays', () => {
  const want = ['2026-01-01', '2026-01-19', '2026-02-16', '2026-04-03', '2026-05-25', '2026-06-19', '2026-07-03', '2026-09-07', '2026-11-26', '2026-12-25']
  assert.deepEqual([...nyseYear(2026).closed.keys()].sort(), want)
  assert.deepEqual([...nyseYear(2026).early.keys()].sort(), ['2026-11-27', '2026-12-24'])
})
test('2025 holidays and the July 3 early close', () => {
  const want = ['2025-01-01', '2025-01-20', '2025-02-17', '2025-04-18', '2025-05-26', '2025-06-19', '2025-07-04', '2025-09-01', '2025-11-27', '2025-12-25']
  assert.deepEqual([...nyseYear(2025).closed.keys()].sort(), want)
  assert.deepEqual([...nyseYear(2025).early.keys()].sort(), ['2025-07-03', '2025-11-28', '2025-12-24'])
})
test('2027: Saturday/Sunday holidays move, New Year 2028 on a Saturday is not observed', () => {
  const c = nyseYear(2027).closed
  assert.ok(c.has('2027-03-26')) // Good Friday
  assert.ok(c.has('2027-06-18')) // Juneteenth Sat → Fri
  assert.ok(c.has('2027-07-05')) // Independence Day Sun → Mon
  assert.ok(c.has('2027-12-24')) // Christmas Sat → Fri
  assert.deepEqual([...nyseYear(2027).early.keys()].sort(), ['2027-11-26'])
  assert.ok(isTradingDay('2027-12-31'))
  assert.equal(nyseYear(2028).closed.has('2027-12-31'), false)
})
test('trading days, hours and holiday names', () => {
  assert.equal(isTradingDay('2026-09-28'), true)
  assert.equal(isTradingDay('2026-09-27'), false)
  assert.equal(isTradingDay('2026-11-26'), false)
  assert.equal(nyseHoliday('2026-11-26'), 'Thanksgiving Day')
  assert.equal(marketHours('2026-11-27')!.close, 13 * 3600)
  assert.equal(marketHours('2026-11-27')!.afterhours, 17 * 3600)
  assert.equal(marketHours('2026-09-28')!.close, 16 * 3600)
  assert.equal(marketHours('2026-09-26'), null)
})
test('nth weekday of a month', () => {
  assert.equal(nthWeekdayOf(2026, 10, 1, 5), '2026-10-02') // first Friday — NFP day
  assert.equal(nthWeekdayOf(2026, 9, -1, 1), '2026-09-28') // last Monday
  assert.equal(nthWeekdayOf(2026, 9, 5, 1), null) // no 5th Monday in Sep 2026
})

console.log('once')
test('one moment, seconds kept; past moments are gone', () => {
  const s = S({ kind: 'once', at: ['2026-09-29 09:25:30'] })
  assert.deepEqual(runs(s, '2026-09-28 01:45', 3), ['2026-09-29 09:25:30'])
  assert.deepEqual(runs(s, '2026-09-29 09:25:30', 3), [])
})
test('several moments in order', () => {
  const s = S({ kind: 'once', at: ['2026-09-28 09:45', '2026-09-28 08:30', '2026-09-28 09:25'] })
  assert.deepEqual(runs(s, '2026-09-28 01:45', 5), ['2026-09-28 08:30:00', '2026-09-28 09:25:00', '2026-09-28 09:45:00'])
  assert.deepEqual(runs(s, '2026-09-28 09:00', 5), ['2026-09-28 09:25:00', '2026-09-28 09:45:00'])
})

console.log('interval')
test('every 30 seconds from creation', () => {
  const s = S({ kind: 'interval', every: 30 })
  assert.deepEqual(runs(s, '2026-09-28 10:00:05', 3), ['2026-09-28 10:00:35', '2026-09-28 10:01:05', '2026-09-28 10:01:35'])
})
test('every 90 minutes from an explicit start (the start itself is the first run)', () => {
  const s = S({ kind: 'interval', every: 5400, start: '2026-09-28 12:00' })
  assert.deepEqual(runs(s, '2026-09-28 10:00', 3), ['2026-09-28 12:00:00', '2026-09-28 13:30:00', '2026-09-28 15:00:00'])
})
test('every 15 minutes in the session lines up with 09:30 and skips the weekend', () => {
  const s = S({ kind: 'interval', every: 900, window: 'session' })
  assert.deepEqual(runs(s, '2026-09-28 10:07', 3), ['2026-09-28 10:15:00', '2026-09-28 10:30:00', '2026-09-28 10:45:00'])
  assert.deepEqual(runs(s, '2026-09-25 15:50', 2), ['2026-09-28 09:30:00', '2026-09-28 09:45:00'])
  // The last run of a session is before the close.
  assert.deepEqual(runs(s, '2026-09-28 15:40', 2), ['2026-09-28 15:45:00', '2026-09-29 09:30:00'])
})
test('the session window follows early closes and holidays', () => {
  const s = S({ kind: 'interval', every: 3600, window: 'session' })
  assert.deepEqual(runs(s, '2026-11-25 15:00', 6), [
    '2026-11-25 15:30:00',
    '2026-11-27 09:30:00',
    '2026-11-27 10:30:00',
    '2026-11-27 11:30:00',
    '2026-11-27 12:30:00',
    '2026-11-30 09:30:00',
  ])
})
test('a clock window in Istanbul time on weekdays', () => {
  const s = S({ kind: 'interval', every: 1800, window: { from: '16:30', to: '18:00' }, days: 'weekdays', tz: IST })
  assert.deepEqual(runs(s, '2026-09-26 12:00', 4), ['2026-09-28 16:30:00', '2026-09-28 17:00:00', '2026-09-28 17:30:00', '2026-09-29 16:30:00'])
})
test('an interval on trading days only skips the holiday', () => {
  const s = S({ kind: 'interval', every: 21_600, start: '2026-11-25 00:00', days: 'trading' })
  assert.deepEqual(runs(s, '2026-11-25 13:00', 5), ['2026-11-25 18:00:00', '2026-11-27 00:00:00', '2026-11-27 06:00:00', '2026-11-27 12:00:00', '2026-11-27 18:00:00'])
})
test('a window needs an interval under a day', () => {
  assert.equal(ScheduleSchema.safeParse({ kind: 'interval', every: 86_400, window: 'session' }).success, false)
})

console.log('daily / weekly / monthly / yearly')
test('several times a day, seconds allowed', () => {
  const s = S({ kind: 'daily', times: ['08:30', '09:25:45', '15:45'] })
  assert.deepEqual(runs(s, '2026-09-28 09:00', 4), ['2026-09-28 09:25:45', '2026-09-28 15:45:00', '2026-09-29 08:30:00', '2026-09-29 09:25:45'])
})
test('daily on trading days skips weekends and holidays', () => {
  const s = S({ kind: 'daily', times: ['09:25'], days: 'trading' })
  assert.deepEqual(runs(s, '2026-11-25 10:00', 2), ['2026-11-27 09:25:00', '2026-11-30 09:25:00'])
})
test('weekly on Monday and Thursday', () => {
  const s = S({ kind: 'weekly', weekdays: [1, 4], times: ['07:00'] })
  assert.deepEqual(runs(s, '2026-09-28 08:00', 3), ['2026-10-01 07:00:00', '2026-10-05 07:00:00', '2026-10-08 07:00:00'])
})
test('monthly on the 31st falls on the last day of shorter months', () => {
  const s = S({ kind: 'monthly', monthDays: [31], times: ['09:00'] })
  assert.deepEqual(runs(s, '2026-09-01 00:00', 3), ['2026-09-30 09:00:00', '2026-10-31 09:00:00', '2026-11-30 09:00:00'])
})
test('monthly first Friday (NFP) at 08:25', () => {
  const s = S({ kind: 'monthly', nth: { n: 1, weekday: 5 }, times: ['08:25'] })
  assert.deepEqual(runs(s, '2026-09-28 00:00', 3), ['2026-10-02 08:25:00', '2026-11-06 08:25:00', '2026-12-04 08:25:00'])
})
test('the last trading day of each month moves back from the weekend', () => {
  const s = S({ kind: 'monthly', monthDays: [-1], times: ['15:50'], days: 'trading' })
  // Oct 31 2026 is a Saturday → Fri Oct 30.
  assert.deepEqual(runs(s, '2026-10-01 00:00', 2), ['2026-10-30 15:50:00', '2026-11-30 15:50:00'])
})
test('the 1st of a month on a weekend moves forward to the next trading day', () => {
  const s = S({ kind: 'monthly', monthDays: [1], times: ['09:30'], days: 'trading' })
  // Nov 1 2026 is a Sunday → Mon Nov 2; Jan 1 2027 is a holiday → Mon Jan 4.
  assert.deepEqual(runs(s, '2026-10-15 00:00', 3), ['2026-11-02 09:30:00', '2026-12-01 09:30:00', '2027-01-04 09:30:00'])
})
test('quarterly: the 1st of Jan, Apr, Jul, Oct', () => {
  const s = S({ kind: 'monthly', monthDays: [1], months: [1, 4, 7, 10], times: ['10:00'] })
  assert.deepEqual(runs(s, '2026-09-28 00:00', 3), ['2026-10-01 10:00:00', '2027-01-01 10:00:00', '2027-04-01 10:00:00'])
  assert.match(describeSchedule(s), /^Quarterly/)
})
test('yearly on Feb 29 runs on Feb 28 in other years', () => {
  const s = S({ kind: 'yearly', dates: ['02-29'], times: ['12:00'] })
  assert.deepEqual(runs(s, '2026-09-28 00:00', 3), ['2027-02-28 12:00:00', '2028-02-29 12:00:00', '2029-02-28 12:00:00'])
})
test('yearly on two dates', () => {
  const s = S({ kind: 'yearly', dates: ['12-31', '06-30'], times: ['16:30'] })
  assert.deepEqual(runs(s, '2026-09-28 00:00', 2), ['2026-12-31 16:30:00', '2027-06-30 16:30:00'])
})

console.log('market events')
test('15 minutes before the close on trading days, 13:00 early closes included', () => {
  const s = S({ kind: 'market', event: 'close', offsetMin: -15 })
  assert.deepEqual(runs(s, '2026-11-25 16:00', 3), ['2026-11-27 12:45:00', '2026-11-30 15:45:00', '2026-12-01 15:45:00'])
})
test('the open + 5 minutes, seen from Istanbul', () => {
  const s = S({ kind: 'market', event: 'open', offsetMin: 5 })
  const t = nextRun(s, at('2026-09-28 01:45'), { created: 0 })!
  assert.equal(epochToLocal(t, IST), '2026-09-28 16:35:00')
})

console.log('cron')
test('parse errors are explained', () => {
  assert.equal(typeof parseCron('* * *'), 'string')
  assert.equal(typeof parseCron('0 61 * * *'), 'string')
  assert.equal(typeof parseCron('0 */5 9-16 * * MON-FRI'), 'object')
})
test('every 10 seconds inside the session window', () => {
  const s = S({ kind: 'cron', cron: '*/10 * * * * *', window: 'session' })
  assert.deepEqual(runs(s, '2026-09-28 01:45', 3), ['2026-09-28 09:30:00', '2026-09-28 09:30:10', '2026-09-28 09:30:20'])
  assert.deepEqual(runs(s, '2026-09-28 15:59:55', 1), ['2026-09-29 09:30:00'])
})
test('5-field cron: weekdays at 09:00 and 16:05', () => {
  const s = S({ kind: 'cron', cron: '0,5 9,16 * * 1-5' })
  assert.deepEqual(runs(s, '2026-09-25 16:01', 4), ['2026-09-25 16:05:00', '2026-09-28 09:00:00', '2026-09-28 09:05:00', '2026-09-28 16:00:00'])
})
test('cron day OR weekday (both restricted), last day "L"', () => {
  const s = S({ kind: 'cron', cron: '0 0 12 1 * FRI' })
  assert.deepEqual(runs(s, '2026-09-28 00:00', 3), ['2026-10-01 12:00:00', '2026-10-02 12:00:00', '2026-10-09 12:00:00'])
  const l = S({ kind: 'cron', cron: '0 30 15 L * *' })
  assert.deepEqual(runs(l, '2026-09-28 00:00', 2), ['2026-09-30 15:30:00', '2026-10-31 15:30:00'])
})
test('cron across the spring-forward day keeps wall times', () => {
  const s = S({ kind: 'cron', cron: '0 0 9 * * *' })
  assert.deepEqual(runs(s, '2026-03-07 10:00', 2), ['2026-03-08 09:00:00', '2026-03-09 09:00:00'])
})

console.log('bounds')
test('end and maxRuns stop it', () => {
  const s = S({ kind: 'daily', times: ['09:00'], end: '2026-09-30 12:00' })
  assert.deepEqual(runs(s, '2026-09-28 00:00', 5), ['2026-09-28 09:00:00', '2026-09-29 09:00:00', '2026-09-30 09:00:00'])
  const m = S({ kind: 'interval', every: 60, maxRuns: 3 })
  assert.equal(nextRuns(m, at('2026-09-28 10:00'), { created: at('2026-09-28 10:00') }, 10).length, 3)
  assert.equal(nextRun(m, at('2026-09-28 10:00'), { created: 0, runs: 3 }), null)
})
test('start delays the first run', () => {
  const s = S({ kind: 'daily', times: ['09:00'], start: '2026-10-05 00:00' })
  assert.deepEqual(runs(s, '2026-09-28 00:00', 1), ['2026-10-05 09:00:00'])
})

console.log('input + words')
test('friendly input: durations, "in", names, H:MM', () => {
  assert.equal(parseDuration('1h30m'), 5400)
  assert.equal(parseDuration('45s'), 45)
  assert.equal(parseDuration(90), 90)
  assert.equal(parseDuration('2 d'), 172_800)
  assert.equal(parseDuration('soon'), null)
  const now = at('2026-09-28 10:00:00')
  const a = scheduleFromInput({ in: '90s' }, now)
  assert.ok(a.ok)
  if (a.ok) assert.deepEqual(a.schedule.at, ['2026-09-28 10:01:30'])
  const b = scheduleFromInput({ kind: 'weekly', weekdays: ['pazartesi', 'Fri'], times: '9:5' }, now)
  assert.ok(b.ok)
  if (b.ok) {
    assert.deepEqual(b.schedule.weekdays, [1, 5])
    assert.deepEqual(b.schedule.times, ['09:05'])
  }
  const c = scheduleFromInput({ kind: 'interval', every: '5m', window: 'session' }, now)
  assert.ok(c.ok)
  if (c.ok) assert.equal(c.schedule.every, 300)
  const bad = scheduleFromInput({ kind: 'monthly', times: ['09:00'] }, now)
  assert.equal(bad.ok, false)
})
test('descriptions', () => {
  assert.equal(describeSchedule(S({ kind: 'interval', every: 300, window: 'session' })), 'Every 5 minutes during the US session')
  assert.equal(describeSchedule(S({ kind: 'daily', times: ['08:30', '09:25'], days: 'trading' })), 'Every US trading day at 08:30 and 09:25 ET')
  assert.equal(describeSchedule(S({ kind: 'market', event: 'close', offsetMin: -15 })), 'Every US trading day, 15 minutes before the close')
  assert.equal(describeSchedule(S({ kind: 'once', at: ['2026-09-29 09:25:30'] })), 'Once — Tue 29 Sep 2026 09:25:30 ET')
  assert.equal(describeSchedule(S({ kind: 'monthly', nth: { n: 1, weekday: 5 }, times: ['08:25'] })), 'Monthly on the 1st Fri at 08:25 ET')
})
test('runs a day (for the AI budget)', () => {
  const now = at('2026-09-28 00:00')
  assert.equal(runsPerDay(S({ kind: 'interval', every: 60 }), now, { created: now }), 1440)
  const session = runsPerDay(S({ kind: 'interval', every: 300, window: 'session' }), now, { created: now })
  assert.ok(session > 50 && session < 60, `session 5-min ≈ 78 × 10/14 trading days, got ${session}`)
  assert.equal(runsPerDay(S({ kind: 'daily', times: ['09:00', '15:00'] }), now, { created: now }), 2)
})

console.log(`\n${passed} passed${process.exitCode ? ', some FAILED' : ''}`)
