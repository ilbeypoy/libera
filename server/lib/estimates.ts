/**
 * Earnings estimates by the company's own fiscal year — the ones the data provider's quick fields get wrong.
 *
 * Measured 2026-10-07: for a company whose fiscal year does not end in December, the provider's
 * `Highlights.EPSEstimateCurrentYear / EPSEstimateNextYear` (and the `Valuation.ForwardPE` made from them) are one
 * fiscal year behind — Workday's "current year" 9.11 was the year that had already closed at an actual 9.23; its
 * real current and next years were 11.08 and 13.23. Agents that read those fields saw growth and multiples that
 * were a year out of date. `Earnings.Trend` carries the right years, dated by the year's end; the year in progress
 * is the first one that ends after today.
 *
 * `correctEstimates` puts the right numbers where the agents look (the Highlights fields themselves) and adds
 * `_estimates`: both years, growth, the change in the last 30/90 days, analysts, and a flag when the base itself
 * was cut — growth measured on a cut base is not growth.
 */

type Row = Record<string, unknown>
const num = (v: unknown): number | null => {
  const n = typeof v === 'string' ? Number(v) : typeof v === 'number' ? v : NaN
  return Number.isFinite(n) ? n : null
}
const pct = (a: number | null, b: number | null) => (a != null && b != null && b !== 0 ? Math.round(((a - b) / Math.abs(b)) * 1000) / 10 : null)

/** Where a section sits: nested (`Earnings.Trend`) or flattened by a filter (`"Earnings::Trend"`). */
function section(raw: Row, path: string): Row | undefined {
  const flat = raw[path]
  if (flat && typeof flat === 'object') return flat as Row
  let cur: unknown = raw
  for (const k of path.split('::')) cur = cur && typeof cur === 'object' ? (cur as Row)[k] : undefined
  return cur && typeof cur === 'object' ? (cur as Row) : undefined
}

export interface ForwardEstimates {
  fiscalYearEnd: string | null
  lastReported: { yearEnd: string; eps: number } | null
  currentYear: { yearEnd: string; eps: number | null; eps30dAgo: number | null; eps90dAgo: number | null; analysts: number | null; growthVsLastReported: number | null } | null
  nextYear: { yearEnd: string; eps: number | null; eps30dAgo: number | null; eps90dAgo: number | null; analysts: number | null; growth: number | null } | null
  revisions30d: { up: number | null; down: number | null }
  forwardPE: { currentYear: number | null; nextYear: number | null } | null
  /** The current year's estimate moved more than 10 % in 90 days, or the two years moved in opposite directions. */
  cutBase: boolean
  note: string
}

/** The estimates of the year in progress and the next, from the dated trend rows (null when there are none). */
export function forwardEstimates(raw: Row, today = new Date(), price?: number | null): ForwardEstimates | null {
  const trend = section(raw, 'Earnings::Trend')
  if (!trend) return null
  const day = today.toISOString().slice(0, 10)
  const rows = Object.values(trend).filter((r): r is Row => !!r && typeof r === 'object' && typeof (r as Row).date === 'string')
  const years = (period: string) => rows.filter((r) => r.period === period).sort((a, b) => String(a.date).localeCompare(String(b.date)))
  const cur = years('0y').find((r) => String(r.date) >= day) ?? null
  const next = cur ? (years('+1y').find((r) => String(r.date) > String(cur.date)) ?? null) : null
  if (!cur) return null
  // The last year reported is the one that ended before the year in progress — not the newest "annual" row, which
  // can be a part-year total dated at the latest quarter.
  const prev = years('0y').filter((r) => String(r.date) < String(cur.date)).pop()
  const annual = section(raw, 'Earnings::Annual')
  const done = prev && annual ? Object.values(annual).find((r): r is Row => !!r && typeof r === 'object' && String((r as Row).date) === String(prev.date) && num((r as Row).epsActual) != null) : undefined
  const est = (r: Row | null, k: string) => (r ? num(r[k]) : null)
  const curEps = est(cur, 'earningsEstimateAvg') ?? est(cur, 'epsTrendCurrent')
  const nextEps = est(next, 'earningsEstimateAvg') ?? est(next, 'epsTrendCurrent')
  const cur90 = est(cur, 'epsTrend90daysAgo')
  const next90 = est(next, 'epsTrend90daysAgo')
  const moved = (now: number | null, then: number | null) => (now != null && then != null && then !== 0 ? (now - then) / Math.abs(then) : null)
  const mc = moved(curEps, cur90)
  const mn = moved(nextEps, next90)
  const cutBase = (mc != null && Math.abs(mc) > 0.1) || (mc != null && mn != null && Math.sign(mc) !== Math.sign(mn) && Math.abs(mc - mn) > 0.03)
  const g = section(raw, 'General')
  return {
    fiscalYearEnd: typeof g?.FiscalYearEnd === 'string' ? (g.FiscalYearEnd as string) : typeof raw['General::FiscalYearEnd'] === 'string' ? (raw['General::FiscalYearEnd'] as string) : null,
    lastReported: done ? { yearEnd: String(done.date), eps: num(done.epsActual)! } : null,
    currentYear: { yearEnd: String(cur.date), eps: curEps, eps30dAgo: est(cur, 'epsTrend30daysAgo'), eps90dAgo: cur90, analysts: est(cur, 'earningsEstimateNumberOfAnalysts'), growthVsLastReported: pct(curEps, done ? num(done.epsActual) : null) },
    nextYear: next ? { yearEnd: String(next.date), eps: nextEps, eps30dAgo: est(next, 'epsTrend30daysAgo'), eps90dAgo: next90, analysts: est(next, 'earningsEstimateNumberOfAnalysts'), growth: pct(nextEps, curEps) } : null,
    revisions30d: { up: est(cur, 'epsRevisionsUpLast30days'), down: est(cur, 'epsRevisionsDownLast30days') },
    forwardPE: price && price > 0 ? { currentYear: curEps && curEps > 0 ? Math.round((price / curEps) * 10) / 10 : null, nextYear: nextEps && nextEps > 0 ? Math.round((price / nextEps) * 10) / 10 : null } : null,
    cutBase,
    note:
      'Estimates by the fiscal year in progress (the first that ends after today) and the next, from the dated trend rows; growth is next ÷ current. ' +
      'Highlights.EPSEstimateCurrentYear/NextYear below were set from these; the provider’s own values can be a fiscal year behind. ' +
      (cutBase ? 'CUT BASE: the current-year estimate moved a lot in 90 days (or the two years moved apart) — growth measured on it is not operating growth; look at revenue and margins.' : ''),
  }
}

/** The payload with the right estimates where they are read (Highlights, Valuation) and `_estimates` beside them. */
export function correctEstimates<T>(raw: T, price?: number | null, today = new Date()): T {
  if (!raw || typeof raw !== 'object') return raw
  const r = raw as unknown as Row
  const e = forwardEstimates(r, today, price)
  if (!e) return raw
  const out: Row = { ...r, _estimates: e }
  const h = section(r, 'Highlights')
  if (h) {
    const fixed: Row = { ...h }
    if (e.currentYear?.eps != null) fixed.EPSEstimateCurrentYear = e.currentYear.eps
    if (e.nextYear?.eps != null) fixed.EPSEstimateNextYear = e.nextYear.eps
    if ('Highlights' in r) out.Highlights = fixed
  }
  const v = section(r, 'Valuation')
  if (v && 'Valuation' in r) {
    const fv: Row = { ...v }
    // the provider's forward P/E is made from the stale year: replaced when there is a price, else taken away
    if (e.forwardPE?.currentYear != null) fv.ForwardPE = e.forwardPE.currentYear
    else delete fv.ForwardPE
    out.Valuation = fv
  }
  return out as T
}
