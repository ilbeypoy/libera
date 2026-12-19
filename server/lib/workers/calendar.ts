/**
 * A stock's trading sessions from IBKR's own data: past and current sessions from its daily bars
 * (holidays simply have no bar), the next ~week from the contract's liquidHours (which lists
 * CLOSED days and early closes). Further out, weekdays are assumed — nothing that far is due yet,
 * and by the time it is, the real calendar covers it.
 */
import type { EarningsDate } from '../../../shared/worker'
import { etToEpoch } from './compile'
import { etClock } from './indicators'

export interface SessionTimes {
  /** Minutes after midnight, US/Eastern. */
  open: number
  close: number
}

const DEFAULT: SessionTimes = { open: 9 * 60 + 30, close: 16 * 60 }

/** "20260927:CLOSED;20260928:0930-20260928:1600;…" → date → hours (null = closed). */
export function parseLiquidHours(text: string | null | undefined): Map<string, SessionTimes | null> {
  const out = new Map<string, SessionTimes | null>()
  const iso = (d: string) => `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}`
  const mins = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(2, 4))
  for (const part of (text ?? '').split(';')) {
    const m = /^(\d{8}):(CLOSED|(\d{4})-(\d{8}):(\d{4}))/.exec(part.trim())
    if (!m) continue
    const date = iso(m[1])
    if (m[2] === 'CLOSED') {
      if (!out.has(date)) out.set(date, null)
      continue
    }
    const cur = out.get(date)
    const open = mins(m[3])
    const close = m[4] === m[1] ? mins(m[5]) : 24 * 60
    out.set(date, cur ? { open: Math.min(cur.open, open), close: Math.max(cur.close, close) } : { open, close })
  }
  return out
}

const addDays = (date: string, n: number) => {
  const d = new Date(`${date}T12:00:00Z`)
  d.setUTCDate(d.getUTCDate() + n)
  return d.toISOString().slice(0, 10)
}
const weekday = (date: string) => new Date(`${date}T12:00:00Z`).getUTCDay() // 0 = Sunday
const hhmm = (m: number) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`

export class TradingCalendar {
  private bars: Set<string>
  constructor(
    barDates: Iterable<string>,
    private hours: Map<string, SessionTimes | null>,
    private today: string,
  ) {
    this.bars = new Set(barDates)
  }

  isSession(date: string): boolean {
    if (this.hours.has(date)) return this.hours.get(date) != null
    if (this.bars.has(date)) return true
    if (date < this.today) return false // a past weekday without a bar: the market was closed
    const w = weekday(date)
    return w !== 0 && w !== 6
  }

  times(date: string): SessionTimes {
    return this.hours.get(date) ?? DEFAULT
  }

  /** The next (+1) / previous (-1) session strictly after / before `date`. */
  step(date: string, dir: 1 | -1): string {
    let d = date
    for (let i = 0; i < 20; i++) {
      d = addDays(d, dir)
      if (this.isSession(d)) return d
    }
    return d
  }

  at(date: string, minutes: number): number {
    return etToEpoch(`${date} ${hhmm(minutes)}`)
  }
}

/**
 * Is the open/close of the Nth session due? The session of the base event is session 1 (the next
 * one when the event came after that session's close or on a closed day).
 */
export function sessionsDue(t: { count: number; at: 'open' | 'close'; offsetMin?: number }, baseMs: number, now: number, cal: TradingCalendar): boolean {
  const d = nthSession(t.count, baseMs, cal)
  const hm = cal.times(d)
  return now >= cal.at(d, (t.at === 'open' ? hm.open : hm.close) + (t.offsetMin ?? 0))
}

/** The date of the Nth session counting the one `baseMs` falls in as 1 (the next one after its close or on a closed day). */
export function nthSession(count: number, baseMs: number, cal: TradingCalendar): string {
  const base = etClock(baseMs)
  let d = base.date
  if (!cal.isSession(d) || base.minutes >= cal.times(d).close) d = cal.step(d, 1)
  for (let i = 1; i < count; i++) d = cal.step(d, 1)
  return d
}

/** Regular-session minutes between two moments — a night, a weekend or a holiday adds nothing. */
export function rthMinutes(fromMs: number, toMs: number, cal: TradingCalendar): number {
  if (!(toMs > fromMs)) return 0
  let total = 0
  let d = etClock(fromMs).date
  const last = etClock(toMs).date
  for (let i = 0; i < 400 && d <= last; i++) {
    if (cal.isSession(d)) {
      const hm = cal.times(d)
      const a = Math.max(fromMs, cal.at(d, hm.open))
      const b = Math.min(toMs, cal.at(d, hm.close))
      if (b > a) total += (b - a) / 60_000
    }
    d = addDays(d, 1)
  }
  return total
}

/**
 * When an earnings rule fires. 'before': 15 minutes before the close of the last session before
 * the report (`sessionsEarlier` more sessions earlier); an unknown release time counts as before the
 * open, so the exit is never late. It can no longer fire once the report is out. 'after': one
 * minute after the open of the first session after the report (unknown time = after the close).
 */
export function earningsMoment(
  t: { timing: 'before' | 'after'; sessionsEarlier: number },
  e: EarningsDate,
  cal: TradingCalendar,
): { fireAt: number; expiresAt: number | null } {
  if (t.timing === 'before') {
    const bmo = e.when !== 'amc'
    let d = bmo || !cal.isSession(e.date) ? cal.step(e.date, -1) : e.date
    for (let i = 0; i < t.sessionsEarlier; i++) d = cal.step(d, -1)
    const reportAt = bmo ? cal.at(e.date, cal.times(e.date).open) : cal.at(e.date, cal.times(e.date).close)
    return { fireAt: cal.at(d, cal.times(d).close - 15), expiresAt: reportAt }
  }
  const amc = e.when !== 'bmo'
  const d = amc || !cal.isSession(e.date) ? cal.step(e.date, 1) : e.date
  return { fireAt: cal.at(d, cal.times(d).open + 1), expiresAt: null }
}
