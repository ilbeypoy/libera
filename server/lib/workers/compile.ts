/**
 * Worker compiler — pure and deterministic. Turns a WorkerSpec into:
 *  - the exact broker orders (one IBKR bracket per "lot"), and
 *  - the approval-card summary (risk, best case, scenarios, plain-language rules),
 * computed by code from the plan. The AI never writes any of this text or these numbers.
 *
 * Lots: the take-profit and stop-loss ladders both split the position; cutting the share
 * axis at every ladder boundary yields lots that each have exactly ONE target and ONE stop.
 * Each lot becomes a standard bracket (parent + TP + SL), which IBKR OCA-links itself, so a
 * share can never be sold twice and every filled share is protected at the broker.
 */
import { createHash } from 'node:crypto'
import {
  DEFAULT_BAND,
  DEFAULT_INSURANCE,
  WorkerSpecSchema,
  exprText,
  isExpr,
  stopPath,
  type BandPlan,
  type BandSetting,
  type BandSide,
  type EarningsDate,
  TRIGGER_METHOD,
  type InsuranceSetting,
  type LotInsurance,
  type Indicator,
  type Operand,
  type PriceExpr,
  type Action,
  type Guard,
  type Instrument,
  type NativeCondition,
  type PlanLot,
  type PlanOrder,
  type Rule,
  type StopLossTier,
  type TierQty,
  type Trigger,
  type WorkerEventKind,
  type WorkerPlan,
  type WorkerScenario,
  type WorkerSpec,
  type WorkerSummary,
} from '../../../shared/worker'

import { COMMISSION_PLAN_LABEL, atMinimum, minCommission, orderFee, type CommissionPlan } from '../../../shared/fees'

export const MAX_WORKER_QTY = 100_000

import { MAX_PERIOD } from './indicators'
import { stallWaitMinutes } from './profile'

export interface CompileContext {
  /** Latest trade price of the worker's symbol: required for MKT entries, used for sanity warnings. */
  quote?: number | null
  /** Known workers (id → name) for cross-worker references; when given, unknown ids are errors. */
  workerNames?: Record<string, string>
  /** Account net liquidation (IBKR) — required for % of account sizing. */
  netLiq?: number | null
  /** The stock's next earnings (EODHD), fixed into the plan; null = none found, undefined = not looked up. */
  earnings?: EarningsDate | null
  /** The user's IBKR Pro plan for fee estimates (Settings); Fixed when unset. */
  commissionPlan?: CommissionPlan
  /** The user's default insurance (Settings), used when the spec doesn't say. */
  insurance?: InsuranceSetting
  /** The user's defaults for a buy zone (Settings), used for whatever the zone doesn't say. */
  band?: BandSetting
  /** The stock's 5-minute noise σ in dollars (IBKR bars) — the stall insurance's zone and wait, a buy zone's margin. */
  sigma5m?: number | null
  /** The stock's daily ATR 14 (IBKR bars) — a buy zone's bounce in ATRs. */
  atr14?: number | null
  /** A change to a running worker: a stop may already sit past the entry (a locked-in profit). */
  revision?: boolean
  /** The stock's next ex-dividend (EODHD; estimated from its period when not declared yet). */
  exDividend?: { date: string; value: number | null; estimated: boolean } | null
  /** Market-moving US releases ahead (EODHD, UTC times): Fed, CPI, payrolls, PCE, GDP. */
  macro?: { date: string; type: string }[]
  now?: number
}

const TRIGGER_TEXT = { default: 'default', last: 'last-price', doubleLast: 'double-last', bidAsk: 'bid/ask', mid: 'midpoint' } as const

const SIDE_TEXT: Record<BandSide, string> = {
  wait: 'keeps watching quietly',
  notify: 'tells you (once a day) and keeps watching',
  skipDay: 'buys nothing more that session (tells you); the next session re-arms',
  pause: 'pauses and asks you (you resume or change it on the card)',
  cancel: 'cancels the entry',
}

/** The buy zone in plain words, for the card. */
export function bandLines(b: BandPlan, side: 'long' | 'short', symbol: string): string[] {
  const long = side === 'long'
  const w = b.window
  const until = w.kind === 'sessions' ? `for ${w.count} session${w.count === 1 ? '' : 's'}` : w.kind === 'until' ? `until ${w.at} ET` : 'until you stop it'
  const margin =
    b.margin.kind === 'auto' ? `⅓ of ${symbol}’s 5-minute noise ≈ ${fmtUsd(b.marginUsd)}` : b.margin.kind === 'usd' ? fmtUsd(b.margin.usd) : `${b.margin.pct}% ≈ ${fmtUsd(b.marginUsd)}`
  const lines = [
    `${long ? 'Buys' : 'Sells short'} only while ${symbol} trades ${fmtPx(b.min)}–${fmtPx(b.max)}, watched live ${until}. The limit is the price ${long ? '+' : '−'} ${margin}, never ${long ? 'above' : 'below'} ${fmtPx(long ? b.max : b.min)}; each placement is a DAY order, so nothing waits at IBKR overnight.`,
    `Under ${fmtPx(b.min)}: ${long ? 'the orders are pulled (nothing is bought under the zone) and it' : 'the order stays but can only fill back inside the zone; it'} ${SIDE_TEXT[b.below]}.`,
    `Over ${fmtPx(b.max)}: ${long ? 'the order stays but can only fill back inside the zone; it' : 'the orders are pulled (nothing is sold over the zone) and it'} ${SIDE_TEXT[b.above]}.`,
  ]
  if (b.invalid != null) lines.push(`Thesis level ${fmtPx(b.invalid)}: once ${symbol} trades ${long ? 'at or under' : 'at or over'} it${b.confirm === '5m' ? ' (a 5-minute close)' : ''}, the entry is cancelled for good.`)
  if (b.chase != null)
    lines.push(`No chasing: once a session trades ${long ? 'at or over' : 'at or under'} ${fmtPx(b.chase)}, nothing more is ${long ? 'bought' : 'sold'} that session, even back inside the zone; the next session re-arms.`)
  if (b.bounceUsd != null)
    lines.push(`Doesn’t catch a falling price: inside the zone it ${long ? 'buys' : 'sells'} only once ${symbol} is ${fmtUsd(b.bounceUsd)} ${long ? 'up from' : 'down from'} the session’s ${long ? 'low' : 'high'}.`)
  if (b.premarket) lines.push('Pre-market gate: the last pre-market trade decides the day (thesis level, the sides, the chase level); orders only in regular hours.')
  if (b.skipOpenMin > 0) lines.push(`Not in the first ${b.skipOpenMin} minutes after the open (it neither buys nor cancels then).`)
  if (b.stopBeforeCloseMin > 0) lines.push(`No new orders in the last ${b.stopBeforeCloseMin} minutes of a session.`)
  if (b.confirm === '5m') lines.push('Cancelling and notices wait for a 5-minute close outside the zone — a wick doesn’t count.')
  if (b.dailyNote) lines.push('At each close without a buy that day: a short note with the price and the sessions left.')
  lines.push('If a lot is only partly bought when the price leaves the zone, its other shares are dropped (the bought ones keep their stop and target).')
  return lines
}

export type CompileResult =
  | { ok: true; spec: WorkerSpec; plan: WorkerPlan; summary: WorkerSummary }
  | { ok: false; errors: string[] }

/* ── formatting ──────────────────────────────────────────────────────── */

export const fmtPx = (n: number): string => (Math.abs(n) >= 1 ? n.toFixed(2) : n.toFixed(4))
export const fmtUsd = (n: number): string => {
  const s = Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
  return `${n < 0 ? '−' : ''}$${s}`
}
const signedUsd = (n: number): string => (n > 0 ? `+${fmtUsd(n)}` : fmtUsd(n))
const round2 = (n: number) => Math.round(n * 100) / 100
const round4 = (n: number) => Math.round(n * 10_000) / 10_000
/** Snap to IBKR's price grid (cents at or above $1, 1/100 cent below), rounding up, down or to the nearest. */
export function roundTick(p: number, mode: 'up' | 'down' | 'near'): number {
  const scale = p >= 1 ? 100 : 10_000
  const x = p * scale
  return (mode === 'up' ? Math.ceil(x - 1e-7) : mode === 'down' ? Math.floor(x + 1e-7) : Math.round(x)) / scale
}

function fmtDuration(min: number): string {
  if (min % 1440 === 0) return `${min / 1440} day${min === 1440 ? '' : 's'}`
  if (min % 60 === 0) return `${min / 60} hour${min === 60 ? '' : 's'}`
  return `${min} minute${min === 1 ? '' : 's'}`
}

const instName = (i: Instrument | undefined, own: string) =>
  !i ? own : i.secType === 'IND' ? `${i.symbol} (index${i.exchange ? ` · ${i.exchange}` : ''})` : i.symbol
const opText = (op: '>=' | '<=') => (op === '>=' ? 'at or above' : 'at or below')

export function describeCondition(c: NativeCondition, own: string): string {
  switch (c.kind) {
    case 'price':
      return `${instName(c.instrument, own)} trades ${opText(c.op)} ${fmtPx(c.value)}`
    case 'percentChange':
      return `${instName(c.instrument, own)} is ${opText(c.op)} ${c.value}% vs the prior close`
    case 'volume':
      return `${instName(c.instrument, own)} volume is ${opText(c.op)} ${c.value.toLocaleString('en-US')}`
    case 'time':
      return `the time is ${c.op === '>=' ? 'at or after' : 'at or before'} ${c.at} ET`
    case 'execution':
      return `a ${c.symbol} trade executes in this account`
    case 'margin':
      return `the margin cushion is ${opText(c.op)} ${c.value}%`
  }
}

const EVENT_TEXT: Record<WorkerEventKind, string> = {
  activated: 'places its orders',
  entryFilled: 'gets its entry filled',
  tookProfit: 'takes profit',
  stoppedOut: 'is stopped out',
  closed: 'closes',
}

/** "the entry" / "the first entry" / "add 2 (99.40)" — stored specs may predate entry adds. */
function entryName(spec: WorkerSpec, tier?: number): string {
  const adds = spec.entry.adds ?? []
  if (tier == null || (tier === 1 && !adds.length)) return 'the entry'
  if (tier === 1) return 'the first entry'
  const a = adds[tier - 2]
  const px = a ? (a.orderType === 'STP' ? a.stopPrice : a.limitPrice) : undefined
  return `add ${tier - 1}${px != null ? ` (${fmtPx(px)})` : ''}`
}

const TF_TEXT: Record<Indicator['timeframe'], string> = { '5m': '5-min', '15m': '15-min', '1h': 'hourly', '1d': 'daily' }

/** "RSI 14 (daily)", "SPX SMA 50 (daily)", "PAYX price", "session VWAP". */
export function indicatorText(ind: Indicator, spec: WorkerSpec): string {
  const other = ind.instrument && ind.instrument.symbol !== spec.symbol ? `${instName(ind.instrument, spec.symbol)} ` : ''
  const tf = TF_TEXT[ind.timeframe]
  switch (ind.kind) {
    case 'price':
      return `${other || `${spec.symbol} `}price`
    case 'sma':
      return `${other}SMA ${ind.period} (${tf})`
    case 'ema':
      return `${other}EMA ${ind.period} (${tf})`
    case 'rsi':
      return `${other}RSI ${ind.period} (${tf})`
    case 'atr':
      return `${other}ATR ${ind.period} (${tf})`
    case 'vwap':
      return `${other}session VWAP`
    case 'rvol':
      return `${other}relative volume vs the ${ind.period}-day average`
    case 'high':
      return `${other}${ind.period}-bar high (${tf})`
    case 'low':
      return `${other}${ind.period}-bar low (${tf})`
    case 'open':
      return `${other || `${spec.symbol} `}session open`
    case 'sessionHigh':
      return `${other || `${spec.symbol} `}session high`
    case 'sessionLow':
      return `${other || `${spec.symbol} `}session low`
    case 'entry':
      return 'the average entry'
    case 'change':
      return `${other || `${spec.symbol} `}% change today`
    case 'avwap':
      return `${other}VWAP anchored at ${ind.anchor}`
    case 'orHigh':
    case 'orLow':
      return `${other}${ind.period ?? 30}-minute opening range ${ind.kind === 'orHigh' ? 'high' : 'low'}`
  }
}
/** "SMA 200 (daily) − 0.5 ATR", "the average entry + $1.00". */
export function exprLongText(x: PriceExpr, spec: WorkerSpec): string {
  const o = x.offset
  if (!o) return indicatorText(x.of, spec)
  const v = o.usd ?? o.pct ?? o.atr ?? 0
  // A unitless series (RSI, % change, relative volume) moves in points, not dollars.
  const unitless = x.of.kind === 'rsi' || x.of.kind === 'change' || x.of.kind === 'rvol'
  const amt = o.usd != null ? (unitless ? `${Math.abs(v)} points` : fmtUsd(Math.abs(v))) : o.pct != null ? `${Math.abs(v)}%` : `${Math.abs(v)} × ATR 14 (daily)`
  return `${indicatorText(x.of, spec)} ${v < 0 ? '−' : '+'} ${amt}`
}
const operandText = (o: Operand, spec: WorkerSpec) =>
  typeof o === 'number' ? (Number.isInteger(o) ? String(o) : fmtPx(o)) : isExpr(o) ? exprLongText(o, spec) : indicatorText(o, spec)
const ordinal = (n: number) => `${n}${n % 100 >= 11 && n % 100 <= 13 ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] ?? 'th'}`

export function earningsText(e: EarningsDate | null | undefined): string {
  if (!e) return 'date not known'
  return `${e.date}${e.when === 'bmo' ? ', before the open' : e.when === 'amc' ? ', after the close' : ', time not announced'} · EODHD`
}

export function describeTrigger(t: Trigger, spec: WorkerSpec, names: Record<string, string> = {}, earnings?: EarningsDate | null): string {
  switch (t.on) {
    case 'fill': {
      if (t.what === 'entry') {
        if (t.tier == null && spec.entry.adds?.length)
          return t.complete ? 'when every entry tier has completely filled' : 'when the first shares are bought'
        return `when ${entryName(spec, t.tier)} ${t.complete ? 'has completely filled' : 'fills'}`
      }
      const ladder = t.what === 'tp' ? spec.takeProfits : spec.stopLosses
      const tag = t.what === 'tp' ? 'TP' : 'SL'
      if (t.tier == null) return `when any ${t.what === 'tp' ? 'take-profit' : 'stop-loss'} ${t.complete ? 'tier completes' : 'fills'}`
      const px = ladder[t.tier - 1]?.price
      return `when ${tag}${t.tier}${px != null ? ` (${fmtPx(px)})` : ''} ${t.complete ? 'has completely filled' : 'fills'}`
    }
    case 'price':
      return `when ${instName(t.instrument, spec.symbol)} trades ${opText(t.op)} ${fmtPx(t.value)}`
    case 'time':
      return `at ${t.at} ET`
    case 'elapsed':
      return `${fmtDuration(t.minutes)} after ${t.since === 'activated' ? 'the orders are placed' : t.since === 'tookProfit' ? 'the first target fills' : 'the entry fills'}`
    case 'worker':
      return `when worker “${names[t.workerId] ?? t.workerId}” ${EVENT_TEXT[t.event]}`
    case 'indicator': {
      const verb = { '>=': 'is at or above', '<=': 'is at or below', crossAbove: 'crosses above', crossBelow: 'crosses below' }[t.op]
      return `when ${indicatorText(t.left, spec)} ${verb} ${operandText(t.right, spec)}${t.at === 'close' ? ` at a ${TF_TEXT[t.left.timeframe]} close` : ''}`
    }
    case 'sessions': {
      const at = `the ${t.at} of the ${ordinal(t.count)} session since ${t.since === 'activated' ? 'the orders are placed' : t.since === 'tookProfit' ? 'the first target fills' : 'the entry fills'}`
      return t.offsetMin ? `${Math.abs(t.offsetMin)} min ${t.offsetMin > 0 ? 'after' : 'before'} ${at}` : `at ${at}`
    }
    case 'open':
      return `when a session opens ${opText(t.op)} ${t.value != null ? fmtPx(t.value) : `${t.pct! > 0 ? '+' : ''}${t.pct}% vs the prior close`}`
    case 'daily':
      return `each session from ${t.at} ET (until its close)`
    case 'earnings':
      return t.timing === 'before'
        ? `15 minutes before the close, ${t.sessionsEarlier ? `${t.sessionsEarlier + 1} sessions` : 'on the last session'} before earnings (${earningsText(earnings)})`
        : `at the open of the first session after earnings (${earningsText(earnings)})`
  }
}

function describeGuard(g: Guard, spec: WorkerSpec): string {
  switch (g.kind) {
    case 'filled': {
      const what = g.what === 'entry' ? entryName(spec, g.tier) : `${g.what.toUpperCase()}${g.tier ?? ''}`.replace(/^TP$/, 'a take-profit').replace(/^SL$/, 'a stop-loss')
      return `${what} has ${g.is ? '' : 'not '}filled`
    }
    case 'price':
      return `${instName(g.instrument, spec.symbol)} is ${opText(g.op)} ${fmtPx(g.value)}`
    case 'position':
      return `the position is ${g.is}`
    case 'indicator': {
      const cmp = `${indicatorText(g.left, spec)} ${g.at === 'close' ? 'closed' : 'is'} ${opText(g.op)} ${operandText(g.right, spec)}`
      if (g.ever) return g.not ? `${cmp} never happened since the start` : `${cmp} at least once since the start`
      return g.not ? `not (${cmp})` : cmp
    }
  }
}

function describeAction(a: Action, spec: WorkerSpec): string {
  switch (a.do) {
    case 'moveStop': {
      const which = a.tiers?.length ? a.tiers.map((t) => `SL${t}`).join('/') : 'all stops'
      const move = `move ${which} to ${a.to === 'breakeven' ? 'break-even (average entry)' : typeof a.to === 'number' ? fmtPx(a.to) : `${exprLongText(a.to, spec)} (worked out then; never looser, never through the price)`}`
      return a.confirm ? `ask you first (a change card on Telegram) to ${move}` : move
    }
    case 'askAI':
      return `ask the AI “${a.message}” — it may propose a change card for you to approve`
    case 'pause':
      return `notify “${a.message}” and pause the worker (its stops and targets stay at IBKR) until you resume it`
    case 'trail': {
      const which = a.tiers?.length ? a.tiers.map((t) => `SL${t}`).join('/') : 'all stops'
      const dist = a.usd != null ? fmtUsd(a.usd) : a.pct != null ? `${a.pct}%` : `${a.atr} × ATR 14 (daily)`
      return `trail ${which} ${dist} under the highest price from then on (our engine; only tightens; IBKR keeps the last level)`
    }
    case 'moveTarget':
      return `move TP${a.tier} to ${fmtPx(a.to)}`
    case 'cancelEntry':
      return 'cancel the unfilled part of the entry'
    case 'close':
      return a.auction
        ? 'cancel all orders and close the position in the closing auction (market-on-close; at market after 15:50 ET)'
        : 'cancel all orders and close the position at market'
    case 'reduce':
      return a.shares != null
        ? `close ${a.shares} share${a.shares === 1 ? '' : 's'} at market (widest-stop lots first)`
        : `close ${a.percent}% of the open position at market (widest-stop lots first)`
    case 'notify':
      return `notify “${a.message}”`
  }
}

export function describeRule(r: Rule, spec: WorkerSpec, names: Record<string, string> = {}, earnings?: EarningsDate | null): string {
  const t = describeTrigger(r.when, spec, names, earnings)
  const g = r.if.length ? `, if ${r.if.map((x) => describeGuard(x, spec)).join(' and ')}` : ''
  const body = r.then.map((a) => describeAction(a, spec)).join(', then ')
  return `${t.charAt(0).toUpperCase()}${t.slice(1)}${g}: ${body}.`
}

/* ── ladders + lots ──────────────────────────────────────────────────── */

/** Shares a `reduce` action takes off an open position of `open` shares. */
export function reduceTarget(open: number, a: { percent?: number; shares?: number }): number {
  if (open <= 0) return 0
  // A position with a fraction of a share is cut to the millionth; a whole one in whole shares.
  const want = a.shares != null ? a.shares : Number.isInteger(open) ? Math.round((open * (a.percent ?? 0)) / 100) : share6((open * (a.percent ?? 0)) / 100)
  return Math.min(open, Math.max(Math.min(1, open), want))
}

/** Which lots a `reduce` sells first: the widest stops (most risk), then the last bought. */
export function reduceOrder<T extends { stop: number; lot: number }>(lots: T[], long: boolean): T[] {
  return [...lots].sort((a, b) => (long ? a.stop - b.stop : b.stop - a.stop) || b.lot - a.lot)
}

/** A share count to the millionth — what a broker's fractional shares resolve to. */
export const share6 = (n: number) => Math.round(n * 1e6) / 1e6

/** Shares per tier: whole for a whole position, to the millionth when it holds a fraction. `uncovered` = shares the ladder leaves without an order. */
export function resolveLadder(tiers: { qty: TierQty }[], total: number): { shares: number[]; uncovered: number } | { error: string } {
  const shares: number[] = []
  let remaining = total
  for (let i = 0; i < tiers.length; i++) {
    const q = tiers[i].qty
    let s: number
    if (q.kind === 'rest') {
      if (i !== tiers.length - 1) return { error: `tier ${i + 1}: "rest" must be the last tier` }
      s = remaining
    } else if (q.kind === 'shares') {
      s = q.shares
    } else {
      if (q.num > q.den) return { error: `tier ${i + 1}: portion ${q.num}/${q.den} is more than the whole` }
      const part = ((q.of === 'remaining' ? remaining : total) * q.num) / q.den
      s = Number.isInteger(total) ? Math.floor(part) : Math.floor(part * 1e6 + 1e-6) / 1e6
    }
    if (Number.isInteger(total) ? s < 1 : s <= 0) return { error: `tier ${i + 1} resolves to 0 shares at a position of ${total}` }
    if (s > remaining + 1e-9) return { error: `tier ${i + 1} needs ${s} shares but only ${remaining} are left` }
    shares.push(s)
    remaining = share6(remaining - s)
  }
  return { shares, uncovered: remaining }
}

/**
 * Cut the share axis at every entry, TP and SL boundary → lots with exactly one entry tier,
 * one TP (or none) and one SL. The axis runs first entry → adds, nearest target → farthest,
 * nearest stop → widest, so the first-bought shares take the nearest target and stop.
 */
export function allocateLots(
  total: number,
  tpShares: number[],
  slShares: number[],
  entryShares: number[] = [total],
): { qty: number; tp: number | null; sl: number; entry: number }[] {
  const cum = (a: number[]) => a.reduce<number[]>((acc, n) => [...acc, share6((acc.at(-1) ?? 0) + n)], [])
  const tpCum = cum(tpShares)
  const slCum = cum(slShares)
  const enCum = cum(entryShares)
  const bounds = [...new Set([...tpCum, ...slCum, ...enCum, total])].filter((b) => b > 0 && b <= total).sort((a, b) => a - b)
  const tierAt = (c: number[], upper: number) => {
    const i = c.findIndex((b) => upper <= b)
    return i === -1 ? null : i + 1
  }
  const lots: { qty: number; tp: number | null; sl: number; entry: number }[] = []
  let prev = 0
  for (const b of bounds) {
    if (b <= prev) continue
    lots.push({ qty: share6(b - prev), tp: tierAt(tpCum, b), sl: tierAt(slCum, b)!, entry: tierAt(enCum, b) ?? 1 })
    prev = b
  }
  return lots
}

/* ── compile ─────────────────────────────────────────────────────────── */

const zodErrors = (issues: { path: (string | number)[]; message: string }[]) =>
  issues.slice(0, 20).map((i) => `${i.path.length ? i.path.join('.') + ': ' : ''}${i.message}`)

/** US/Eastern wall-clock "YYYY-MM-DD HH:MM" → epoch ms (DST-correct, no tz library). */
export function etToEpoch(s: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})$/.exec(s.trim())
  if (!m) return NaN
  const [y, mo, d, h, mi] = m.slice(1).map(Number)
  const wallUtc = Date.UTC(y, mo - 1, d, h, mi)
  let guess = wallUtc + 5 * 3600_000
  for (let i = 0; i < 3; i++) {
    const p = Object.fromEntries(
      new Intl.DateTimeFormat('en-US', {
        timeZone: 'America/New_York',
        hourCycle: 'h23',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
      })
        .formatToParts(new Date(guess))
        .map((x) => [x.type, x.value]),
    )
    const seen = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute)
    const diff = wallUtc - seen
    if (diff === 0) break
    guess += diff
  }
  return guess
}

export function compileWorker(input: unknown, ctx: CompileContext = {}): CompileResult {
  const parsed = WorkerSpecSchema.safeParse(input)
  if (!parsed.success) return { ok: false, errors: zodErrors(parsed.error.issues) }
  const spec = parsed.data
  const errors: string[] = []
  const warnings: string[] = []
  const now = ctx.now ?? Date.now()
  const long = spec.side === 'long'
  const dir = long ? 1 : -1
  const e = spec.entry
  // Insurance: what the spec says, the rest from the user's Settings default — written back into
  // the spec so the stored worker (and its approval hash) says exactly what runs.
  const def = ctx.insurance ?? DEFAULT_INSURANCE
  const asked = spec.insurance
  const defStall = def.stall ?? DEFAULT_INSURANCE.stall!
  const ins: InsuranceSetting = {
    on: asked?.on ?? def.on,
    level: asked?.level ?? def.level,
    basis: asked?.basis ?? def.basis,
    protectOthers: asked?.protectOthers ?? (asked?.on === false ? false : def.protectOthers),
    stall: {
      on: asked?.stall?.on ?? defStall.on,
      sigmas: asked?.stall?.sigmas ?? defStall.sigmas,
      // A worker that names its zone in σ does not inherit a "% of the way" zone from Settings.
      way: asked?.stall?.way ?? (asked?.stall?.sigmas != null ? null : defStall.way),
      confidence: asked?.stall?.confidence ?? defStall.confidence,
      minutes: asked?.stall?.minutes ?? defStall.minutes,
    },
  }
  const st = ins.stall!
  spec.insurance = {
    ...ins,
    stall: { on: st.on, sigmas: st.sigmas, confidence: st.confidence, ...(st.way != null ? { way: st.way } : {}), ...(st.minutes != null ? { minutes: st.minutes } : {}) },
  }

  // A buy zone: the entry is a limit at the zone's worst price (sizing and risk use it); what the zone
  // doesn't say comes from Settings and is written back, so the card and the approval bind to it.
  let band: BandPlan | null = null
  if (e.band) {
    const z = e.band
    const bd = ctx.band ?? DEFAULT_BAND
    const worst = long ? z.max : z.min
    if (e.orderType !== 'LMT') errors.push('entry: a buy zone is a limit entry — orderType "LMT"')
    if (e.stopPrice != null) errors.push('entry: a buy zone takes no stopPrice')
    // limitPrice is always the zone's worst price (a spec read back from a running worker carries the old one).
    if (e.adds.length) errors.push('entry: a buy zone takes no adds — the zone itself says where to buy')
    if (e.goodTill || e.tif === 'GTD') errors.push('entry: a buy zone’s window says how long it runs — leave tif/goodTill out')
    if (!(z.min < z.max)) errors.push(`entry.band: min ${fmtPx(z.min)} must be below max ${fmtPx(z.max)}`)
    if (z.invalid != null && (long ? z.invalid >= z.min : z.invalid <= z.max))
      errors.push(`entry.band.invalid: the thesis level must be ${long ? 'under the zone (below min' : 'over the zone (above max'} ${fmtPx(long ? z.min : z.max)})`)
    if (z.chase != null && (long ? z.chase <= z.max : z.chase >= z.min))
      errors.push(`entry.band.chase: the no-chase level must be ${long ? 'over the zone (above max' : 'under the zone (below min'} ${fmtPx(long ? z.max : z.min)})`)
    const window = z.window ?? bd.window
    if (window.kind === 'until' && etToEpoch(window.at) <= now) errors.push(`entry.band.window: ${window.at} ET is in the past`)
    const margin = z.margin ?? bd.margin
    const sig = ctx.sigma5m != null && ctx.sigma5m > 0 ? ctx.sigma5m : null
    const marginUsd = Math.max(
      worst >= 1 ? 0.01 : 0.0001,
      margin.kind === 'usd' ? margin.usd : margin.kind === 'pct' ? round4((worst * margin.pct) / 100) : sig != null ? round4(sig / 3) : round4(worst * 0.0005),
    )
    if (margin.kind === 'auto' && sig == null) warnings.push(`${spec.symbol}’s 5-minute noise is unknown (no IBKR bars) — the buy limit’s margin is 0.05% (${fmtUsd(marginUsd)}).`)
    band = {
      min: z.min,
      max: z.max,
      invalid: z.invalid ?? null,
      window,
      below: z.below ?? bd.below,
      above: z.above ?? bd.above,
      skipOpenMin: z.skipOpenMin ?? bd.skipOpenMin,
      stopBeforeCloseMin: z.stopBeforeCloseMin ?? bd.stopBeforeCloseMin ?? 0,
      confirm: z.confirm ?? bd.confirm,
      margin,
      marginUsd: worst >= 1 ? Math.round(marginUsd * 100) / 100 || 0.01 : marginUsd,
      chase: z.chase ?? null,
      premarket: z.premarket ?? bd.premarket ?? false,
      dailyNote: z.dailyNote ?? bd.dailyNote ?? true,
      bounceUsd: null,
    }
    if (z.bounce) {
      const b = z.bounce
      const atr = ctx.atr14 != null && ctx.atr14 > 0 ? ctx.atr14 : null
      if (b.atr != null && atr == null) errors.push('entry.band.bounce: the daily ATR is unknown (no IBKR bars) — give the bounce in usd or pct')
      const usd = b.usd ?? (b.pct != null ? (worst * b.pct) / 100 : atr != null ? b.atr! * atr : null)
      band.bounceUsd = usd != null ? Math.max(worst >= 1 ? 0.01 : 0.0001, round4(usd)) : null
    }
    e.limitPrice = worst
    e.tif = 'DAY'
    e.band = {
      min: band.min,
      max: band.max,
      window: band.window,
      below: band.below,
      above: band.above,
      ...(band.invalid != null ? { invalid: band.invalid } : {}),
      skipOpenMin: band.skipOpenMin,
      stopBeforeCloseMin: band.stopBeforeCloseMin,
      confirm: band.confirm,
      margin: band.margin,
      ...(band.chase != null ? { chase: band.chase } : {}),
      premarket: band.premarket,
      dailyNote: band.dailyNote,
      ...(z.bounce ? { bounce: z.bounce } : {}),
    }
  }

  // No stop: the user's explicit choice (a long only — a short's loss has no ceiling); the notional cap is checked at approval.
  if (spec.noStop) {
    if (!long) errors.push('noStop: only a long can run without a stop — a short’s loss has no limit')
    if (spec.stopLosses.length) errors.push('noStop: a no-stop worker takes no stopLosses (a rule can place a stop later)')
    if (spec.sizing.kind === 'risk' || spec.sizing.kind === 'riskPct') errors.push('sizing: risk sizing needs a stop — use shares or notional')
  } else if (!spec.stopLosses.length) errors.push('stopLosses: every share needs a stop — or noStop: true, only when the user explicitly wants no stop')

  /* entry reference prices — the first entry, plus any adds (kademeli giriş) */
  type EntryLike = { orderType: 'LMT' | 'MKT' | 'STP' | 'STP LMT'; limitPrice?: number; stopPrice?: number }
  const orderPrices = (label: string, o: EntryLike): number[] => {
    const px: number[] = []
    if (o.orderType === 'LMT' || o.orderType === 'STP LMT') {
      if (o.limitPrice == null) errors.push(`${label}: ${o.orderType} needs limitPrice`)
      else px.push(o.limitPrice)
    }
    if (o.orderType === 'STP' || o.orderType === 'STP LMT') {
      if (o.stopPrice == null) errors.push(`${label}: ${o.orderType} needs stopPrice`)
      else px.push(o.stopPrice)
    }
    if (o.orderType === 'STP LMT' && o.limitPrice != null && o.stopPrice != null && (long ? o.limitPrice < o.stopPrice : o.limitPrice > o.stopPrice))
      errors.push(`${label}: for a ${long ? 'buy' : 'sell'} stop-limit the limit must be ${long ? 'at or above' : 'at or below'} the stop`)
    if (o.orderType === 'LMT' && o.stopPrice != null) errors.push(`${label}: a limit order takes no stopPrice`)
    if (o.orderType === 'STP' && o.limitPrice != null) errors.push(`${label}: a stop order takes no limitPrice (use STP LMT)`)
    return px
  }
  // The price used for risk: the limit is the worst fill of LMT / STP LMT; a stop fills near its stop.
  const refOf = (o: EntryLike, quote: number) => (o.orderType === 'MKT' ? quote : o.orderType === 'STP' ? o.stopPrice! : o.limitPrice!)
  const entryPrices: number[] = orderPrices('entry', e)
  // Every stop must sit beyond the whole zone and every target past it.
  if (band) entryPrices.push(long ? band.min : band.max)
  if (e.orderType === 'MKT') {
    if (!(ctx.quote && ctx.quote > 0)) errors.push('entry: a market entry needs a live quote to size and price the plan')
    else entryPrices.push(ctx.quote)
    if (e.outsideRth) errors.push('entry: market orders cannot run outside regular trading hours — use a limit')
    if (e.limitPrice != null || e.stopPrice != null) errors.push('entry: a market entry takes no limit/stop price')
  }
  if (e.tif === 'GTD') {
    if (!e.goodTill) errors.push('entry: GTD needs goodTill')
    else if (etToEpoch(e.goodTill) <= now) errors.push(`entry: goodTill ${e.goodTill} ET is in the past`)
  } else if (e.goodTill) errors.push('entry: goodTill is only valid with tif GTD')
  e.adds.forEach((a, i) => {
    entryPrices.push(...orderPrices(`entry add ${i + 1}`, a))
    if (a.conditions.length && e.conditions.length && e.conditionsLogic === 'or')
      errors.push(`entry add ${i + 1}: its own conditions can only be combined with shared conditions joined by "and"`)
  })
  // IBKR rejects prices off the tick grid (error 110): cents at or above $1, 1/100 cent below.
  const offTick = (p: number) => {
    const scale = p >= 1 ? 100 : 10_000
    return Math.abs(p * scale - Math.round(p * scale)) > 1e-6
  }
  const tickCheck = (label: string, p: number | null | undefined) => {
    if (p != null && offTick(p)) errors.push(`${label}: ${p} is not a valid price increment (${p >= 1 ? '0.01' : '0.0001'})`)
  }
  tickCheck('entry limitPrice', e.limitPrice)
  tickCheck('entry stopPrice', e.stopPrice)
  if (band) {
    tickCheck('entry.band.min', band.min)
    tickCheck('entry.band.max', band.max)
    tickCheck('entry.band.invalid', band.invalid)
    tickCheck('entry.band.chase', band.chase)
  }
  e.adds.forEach((a, i) => {
    tickCheck(`entry add ${i + 1} limitPrice`, a.limitPrice)
    tickCheck(`entry add ${i + 1} stopPrice`, a.stopPrice)
  })
  spec.takeProfits.forEach((t, i) => tickCheck(`TP${i + 1}`, t.price))
  spec.stopLosses.forEach((s, i) => {
    tickCheck(`SL${i + 1}`, s.price)
    tickCheck(`SL${i + 1} limitPrice`, s.limitPrice)
    tickCheck(`SL${i + 1} adjust.stop`, s.adjust?.stop)
    tickCheck(`SL${i + 1} trail.amount`, s.trail?.amount)
  })
  for (const r of spec.rules)
    for (const a of r.then) {
      if (a.do === 'moveStop' && typeof a.to === 'number') tickCheck(`rule ${r.id} moveStop`, a.to)
      if (a.do === 'moveTarget') tickCheck(`rule ${r.id} moveTarget`, a.to)
    }
  if (errors.length) return { ok: false, errors }

  const entryRef = refOf(e, ctx.quote ?? NaN)
  const entryRefSource: WorkerPlan['entryRefSource'] = e.orderType === 'MKT' ? 'quote' : e.orderType === 'STP' ? 'stop' : 'limit'
  const addRefs = e.adds.map((a) => refOf(a, NaN))
  // A limit add buys a dip (below the first entry for a long); a stop add pyramids (above it).
  e.adds.forEach((a, i) => {
    const r = addRefs[i]
    if (a.orderType === 'LMT' && (long ? r >= entryRef : r <= entryRef))
      errors.push(`entry add ${i + 1}: a limit add buys the dip — it must be ${long ? 'below' : 'above'} the first entry (${fmtPx(entryRef)})`)
    if (a.orderType !== 'LMT' && (long ? r <= entryRef : r >= entryRef))
      errors.push(`entry add ${i + 1}: a stop add pyramids — it must be ${long ? 'above' : 'below'} the first entry (${fmtPx(entryRef)})`)
  })
  const entryHi = Math.max(...entryPrices)
  const entryLo = Math.min(...entryPrices)
  const entryWord = e.adds.length ? 'every entry tier' : 'the entry'

  /* ladder prices */
  const tps = spec.takeProfits
  const sls = spec.stopLosses
  tps.forEach((t, i) => {
    if (long ? t.price <= entryHi : t.price >= entryLo)
      errors.push(`TP${i + 1} ${fmtPx(t.price)} must be ${long ? 'above' : 'below'} ${entryWord} (${fmtPx(long ? entryHi : entryLo)})`)
    if (i > 0 && (long ? t.price <= tps[i - 1].price : t.price >= tps[i - 1].price))
      errors.push(`TP${i + 1} must be ${long ? 'higher' : 'lower'} than TP${i} (nearest target first)`)
  })
  sls.forEach((s, i) => {
    // Every entry tier — dip adds included — must fill before any stop can trigger (a change to a running
    // worker may lock in a profit: its change card warns when a stop would sell at once).
    if (!ctx.revision && (long ? s.price >= entryLo : s.price <= entryHi))
      errors.push(`SL${i + 1} ${fmtPx(s.price)} must be ${long ? 'below' : 'above'} ${entryWord} (${fmtPx(long ? entryLo : entryHi)})`)
    if (i > 0 && (long ? s.price >= sls[i - 1].price : s.price <= sls[i - 1].price))
      errors.push(`SL${i + 1} must be ${long ? 'lower' : 'higher'} than SL${i} (nearest stop first)`)
    if (s.limitPrice != null && (long ? s.limitPrice > s.price : s.limitPrice < s.price))
      errors.push(`SL${i + 1}: a stop-limit ${long ? 'sell' : 'buy'} needs its limit ${long ? 'at or below' : 'at or above'} the stop`)
    if (s.trail && s.limitPrice != null) errors.push(`SL${i + 1}: trailing stop-limit is not supported — use trail or limitPrice`)
    if (s.trail && s.adjust) errors.push(`SL${i + 1}: use either trail or adjust, not both`)
    if (s.adjust) {
      const a = s.adjust
      const ok = long ? a.stop > s.price && a.trigger > a.stop && a.trigger > entryRef : a.stop < s.price && a.trigger < a.stop && a.trigger < entryRef
      if (!ok)
        errors.push(
          `SL${i + 1} adjust: expected ${long ? 'trigger > new stop > original stop, trigger above entry' : 'trigger < new stop < original stop, trigger below entry'}`,
        )
    }
    if (s.trail?.amount != null && s.trail.amount >= entryRef) errors.push(`SL${i + 1}: trail amount is larger than the price`)
  })
  if (errors.length) return { ok: false, errors }

  /* sizing → quantity. Loss and cost are per lot: each lot has its own entry price. */
  const entryRefs = [entryRef, ...addRefs]
  type Built = {
    raw: ReturnType<typeof allocateLots>
    loss: number
    cost: number
    tpShares: number[]
    slShares: number[]
    entryShares: number[]
    runner: number
  }
  const stopOf = (tier: number) => (spec.noStop ? 0 : sls[tier - 1].price)
  const buildLots = (q: number): Built | { error: string } => {
    const sl = spec.noStop ? { shares: [q], uncovered: 0 } : resolveLadder(sls, q)
    if ('error' in sl) return { error: `stop-loss ${sl.error}` }
    if (sl.uncovered !== 0) return { error: `stop-losses cover ${q - sl.uncovered} of ${q} shares — every share needs a stop (make the last tier "rest")` }
    const tp = resolveLadder(tps, q)
    if ('error' in tp) return { error: `take-profit ${tp.error}` }
    const ad = resolveLadder(e.adds, q)
    if ('error' in ad) return { error: `entry add ${ad.error}` }
    const first = share6(q - ad.shares.reduce((x, y) => x + y, 0))
    if (Number.isInteger(q) ? first < 1 : first <= 0) return { error: `the first entry needs at least 1 share — the adds take all ${q}` }
    const entryShares = [first, ...ad.shares]
    const raw = allocateLots(q, tp.shares, sl.shares, entryShares)
    const loss = raw.reduce((acc, l) => acc + l.qty * Math.abs(entryRefs[l.entry - 1] - stopOf(l.sl)), 0)
    const cost = raw.reduce((acc, l) => acc + l.qty * entryRefs[l.entry - 1], 0)
    return { raw, loss, cost, tpShares: tp.shares, slShares: sl.shares, entryShares, runner: tp.uncovered }
  }
  const sz = spec.sizing
  const nl = ctx.netLiq != null && ctx.netLiq > 0 ? ctx.netLiq : null
  if ((sz.kind === 'accountPct' || sz.kind === 'riskPct') && nl == null)
    return { ok: false, errors: ['sizing: the account value (net liquidation) from IBKR is needed for % of account sizing'] }
  // Largest q whose metric stays within budget (scan down from a safe upper bound).
  const largestWithin = (budget: number, metric: 'loss' | 'cost', perShareFloor: number) => {
    for (let q = Math.min(MAX_WORKER_QTY, Math.floor(budget / perShareFloor)); q >= 1; q--) {
      const r = buildLots(q)
      if (!('error' in r) && r[metric] <= budget + 1e-9) return q
    }
    return 0
  }
  const minDist = Math.min(...entryRefs.flatMap((er) => sls.map((s) => Math.abs(er - s.price))))
  const minPrice = Math.min(...entryRefs)
  let quantity = 0
  let sizingText = ''
  if (sz.kind === 'shares') {
    quantity = sz.shares
    sizingText = `${quantity} shares`
  } else if (sz.kind === 'notional') {
    quantity = largestWithin(sz.usd, 'cost', minPrice)
    sizingText = `${fmtUsd(sz.usd)} across the entry → ${quantity} sh`
  } else if (sz.kind === 'risk') {
    quantity = largestWithin(sz.usd, 'loss', minDist)
    sizingText = `stop-out loss ≤ ${fmtUsd(sz.usd)} → ${quantity} sh`
  } else if (sz.kind === 'accountPct') {
    const usd = (nl! * sz.pct) / 100
    quantity = largestWithin(usd, 'cost', minPrice)
    sizingText = `${sz.pct}% of ${fmtUsd(nl!)} net liquidation = ${fmtUsd(usd)} → ${quantity} sh`
  } else {
    const usd = (nl! * sz.pct) / 100
    quantity = largestWithin(usd, 'loss', minDist)
    sizingText = `stop-out loss ≤ ${sz.pct}% of ${fmtUsd(nl!)} = ${fmtUsd(usd)} → ${quantity} sh`
  }
  if (!(quantity > 0)) return { ok: false, errors: [`sizing resolves to 0 shares at an entry of ${fmtPx(entryRef)} (${sizingText})`] }
  if (quantity > MAX_WORKER_QTY) return { ok: false, errors: [`quantity ${quantity} exceeds the ${MAX_WORKER_QTY}-share limit`] }
  const built = buildLots(quantity)
  if ('error' in built) return { ok: false, errors: [built.error] }
  const tpR = { shares: built.tpShares, uncovered: built.runner }
  const slR = { shares: built.slShares }

  /* rules */
  const todayEt = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date(now))
  // Indicators run on IBKR bars: each timeframe carries a bounded history, and stock-only measures.
  const checkIndicator = (where: string, ind: Indicator) => {
    if (ind.kind === 'entry' && ind.instrument && ind.instrument.symbol !== spec.symbol) errors.push(`${where}: entry is this worker’s own average entry — no instrument`)
    if (ind.kind === 'avwap' && !ind.anchor) errors.push(`${where}: avwap needs an anchor date (YYYY-MM-DD)`)
    if (ind.kind === 'avwap' && ind.anchor && ind.anchor > todayEt) errors.push(`${where}: the avwap anchor ${ind.anchor} is in the future`)
    if ((ind.kind === 'orHigh' || ind.kind === 'orLow') && ind.period != null && (ind.period < 5 || ind.period > 120)) errors.push(`${where}: an opening range is 5–120 minutes`)
    if ((ind.kind === 'avwap' || ind.kind === 'orHigh' || ind.kind === 'orLow') && ind.instrument?.secType === 'IND') errors.push(`${where}: ${ind.kind} needs traded volume / intraday bars — not for an index`)
    const needsPeriod = !['price', 'vwap', 'open', 'sessionHigh', 'sessionLow', 'entry', 'change', 'avwap', 'orHigh', 'orLow'].includes(ind.kind)
    if (needsPeriod && ind.period == null) errors.push(`${where}: ${ind.kind} needs a period`)
    if (!needsPeriod && ind.period != null) errors.push(`${where}: ${ind.kind} takes no period`)
    if (ind.period != null && ind.period > MAX_PERIOD[ind.timeframe])
      errors.push(`${where}: ${ind.kind} ${ind.period} is too long for ${ind.timeframe} bars (max ${MAX_PERIOD[ind.timeframe]})`)
    if (ind.kind === 'rvol' && ind.timeframe !== '1d') errors.push(`${where}: relative volume is measured on daily bars (timeframe "1d")`)
    if ((ind.kind === 'rvol' || ind.kind === 'vwap') && ind.instrument?.secType === 'IND') errors.push(`${where}: ${ind.kind} needs traded volume — not available for an index`)
  }
  const checkOperand = (where: string, o: Operand) => {
    if (typeof o === 'number') return
    if (isExpr(o)) checkIndicator(where, o.of)
    else checkIndicator(where, o)
  }
  const checkTrigger = (where: string, t: Trigger) => {
    if (t.on === 'indicator') {
      checkIndicator(where, t.left)
      checkOperand(where, t.right)
    }
    if (t.on === 'open' && (t.value == null) === (t.pct == null)) errors.push(`${where}: an opening-gap trigger needs exactly one of value (a price) or pct (vs the prior close)`)
    if (t.on === 'earnings') {
      if (ctx.earnings === undefined) errors.push(`${where}: the earnings date could not be looked up`)
      else if (ctx.earnings === null) errors.push(`${where}: no upcoming earnings date found for ${spec.symbol} (EODHD)`)
      else if (t.timing === 'before' && ctx.earnings.date <= todayEt)
        errors.push(`${where}: ${spec.symbol} reports on ${ctx.earnings.date} — too late for a “before earnings” rule`)
    }
  }
  if (spec.start.kind === 'when') {
    const on = spec.start.trigger.on
    if (!['price', 'indicator', 'time', 'earnings'].includes(on)) errors.push('start: a “when” start takes a price, indicator, time or earnings condition')
    else checkTrigger('start', spec.start.trigger)
  }
  const ids = new Set<string>()
  const names = ctx.workerNames
  const entryTiers = 1 + e.adds.length
  for (const r of spec.rules) {
    const where = `rule ${r.id}`
    if (ids.has(r.id)) errors.push(`${where}: duplicate rule id`)
    ids.add(r.id)
    const tierOk = (what: 'entry' | 'tp' | 'sl', tier: number | undefined) =>
      tier == null ? true : tier <= (what === 'entry' ? entryTiers : what === 'tp' ? tps.length : sls.length)
    const tierName = (what: 'entry' | 'tp' | 'sl', tier?: number) => (what === 'entry' ? `entry tier ${tier}` : `${what.toUpperCase()}${tier}`)
    const w = r.when
    checkTrigger(where, w)
    if (w.on === 'fill' && !tierOk(w.what, w.tier)) errors.push(`${where}: ${tierName(w.what, w.tier)} does not exist`)
    if (w.on === 'time' && etToEpoch(w.at) <= now) errors.push(`${where}: ${w.at} ET is in the past`)
    if (w.on === 'worker' && names && !names[w.workerId]) errors.push(`${where}: unknown worker ${w.workerId}`)
    for (const g of r.if) {
      if (g.kind === 'filled' && !tierOk(g.what, g.tier)) errors.push(`${where}: ${tierName(g.what, g.tier)} does not exist`)
      if (g.kind === 'indicator') {
        checkIndicator(where, g.left)
        checkOperand(where, g.right)
      }
    }
    for (const a of r.then) {
      if (a.do === 'moveStop' && spec.noStop) {
        // No stop yet: the rule places one (the lot's exits are rebuilt with it).
        if (a.tiers?.length) errors.push(`${where}: a no-stop worker has no stop tiers — leave tiers out`)
        if (a.to === 'breakeven' || typeof a.to === 'object') {
          if (typeof a.to === 'object') checkIndicator(where, a.to.of)
        } else if (!(a.to > 0)) errors.push(`${where}: a stop needs a price`)
      } else if (a.do === 'moveStop') {
        const tiers = a.tiers?.length ? a.tiers : sls.map((_, i) => i + 1)
        for (const t of tiers) {
          const s = sls[t - 1]
          if (!s) {
            errors.push(`${where}: SL${t} does not exist`)
            continue
          }
          if (s.trail) errors.push(`${where}: SL${t} is a trailing stop — it moves itself`)
          if (s.adjust) errors.push(`${where}: SL${t} already has a broker-side adjustment — don't combine it with rules`)
        }
        if (typeof a.to === 'number') {
          const to = a.to
          const tightens = tiers.some((t) => sls[t - 1] && (long ? to > sls[t - 1].price : to < sls[t - 1].price))
          // A change may have moved the stops past a rule's level already: the rule just has nothing left to do.
          if (!tightens && ctx.revision) warnings.push(`Rule ${r.id}: the stops are already at or past ${fmtPx(to)} — it has nothing left to do.`)
          else if (!tightens) errors.push(`${where}: moving stops to ${fmtPx(to)} would not tighten any of them`)
        } else if (typeof a.to === 'object') checkIndicator(where, a.to.of)
      }
      if (a.do === 'moveTarget') {
        if (!tps[a.tier - 1]) errors.push(`${where}: TP${a.tier} does not exist`)
        if (long ? a.to <= entryHi : a.to >= entryLo) errors.push(`${where}: TP${a.tier} → ${fmtPx(a.to)} is not beyond ${entryWord}`)
      }
      if (a.do === 'trail' && spec.noStop) errors.push(`${where}: a trail moves a stop — a no-stop worker has none (place one first with moveStop)`)
      if (a.do === 'trail') {
        if ([a.usd, a.pct, a.atr].filter((x) => x != null).length !== 1) errors.push(`${where}: trail needs exactly one of usd, pct or atr`)
        for (const t of a.tiers?.length ? a.tiers : sls.map((_, i) => i + 1)) {
          const s = sls[t - 1]
          if (!s) errors.push(`${where}: SL${t} does not exist`)
          else if (s.trail) errors.push(`${where}: SL${t} is already a trailing stop at IBKR`)
          else if (s.adjust) errors.push(`${where}: SL${t} has a broker-side adjustment — don't combine it with a trail rule`)
        }
      }
      if (a.do === 'reduce' && (a.percent == null) === (a.shares == null))
        errors.push(`${where}: reduce needs exactly one of percent or shares`)
      if (a.do === 'reduce' && a.shares != null && a.shares >= quantity)
        errors.push(`${where}: reducing ${a.shares} of ${quantity} shares is the whole position — use close`)
    }
  }
  if (spec.start.kind === 'afterWorker' && names && !names[spec.start.workerId])
    errors.push(`start: unknown worker ${spec.start.workerId}`)
  if (errors.length) return { ok: false, errors }

  /* lots + orders */
  const tierEntry = (tier: number): EntryLike => (tier === 1 ? e : e.adds[tier - 2])
  const lots: PlanLot[] = built.raw.map((l, i) => {
    const en = tierEntry(l.entry)
    if (spec.noStop)
      return {
        lot: i + 1,
        qty: l.qty,
        entry: { tier: l.entry, orderType: en.orderType, limitPrice: en.limitPrice ?? null, stopPrice: en.stopPrice ?? null, ref: entryRefs[l.entry - 1] },
        tp: l.tp != null ? { tier: l.tp, price: tps[l.tp - 1].price } : null,
        sl: { tier: 0, stop: 0, limit: null, trail: null, adjust: null },
        noStop: true as const,
      }
    const s = sls[l.sl - 1] as StopLossTier
    return {
      lot: i + 1,
      qty: l.qty,
      entry: { tier: l.entry, orderType: en.orderType, limitPrice: en.limitPrice ?? null, stopPrice: en.stopPrice ?? null, ref: entryRefs[l.entry - 1] },
      tp: l.tp != null ? { tier: l.tp, price: tps[l.tp - 1].price } : null,
      sl: {
        tier: l.sl,
        stop: s.price,
        limit: s.limitPrice ?? null,
        trail: s.trail ? { amount: s.trail.amount ?? null, percent: s.trail.percent ?? null } : null,
        adjust: s.adjust ?? null,
        ...(s.trigger && s.trigger !== 'default' ? { trigger: s.trigger } : {}),
      },
    }
  })
  const entryAction = long ? 'BUY' : 'SELL'
  const exitAction = long ? 'SELL' : 'BUY'
  const feePlan = ctx.commissionPlan ?? 'fixed'
  // Insurance per lot: the fee-covered break-even (entry ± both commissions per share ± 1¢), and
  // the IBKR adjustment that moves the lot's stop there once the price has covered `level`% of the
  // way from the stop to the lot's target.
  const lotInsurance = (l: PlanLot): LotInsurance => {
    const feePerShare = round4((orderFee(feePlan, entryAction, l.qty, l.entry.ref) + orderFee(feePlan, exitAction, l.qty, l.entry.ref)) / l.qty + 0.01)
    const be = roundTick(l.entry.ref + dir * feePerShare, long ? 'up' : 'down')
    const skip = (why: string): LotInsurance => ({ feePerShare, be, trigger: null, skip: why })
    if (l.noStop) return skip('no stop to move (a no-stop worker)')
    if (!ins.on) return skip('insurance is off')
    const target = ins.basis === 'first' ? tps[0]?.price : l.tp?.price
    if (target == null) return skip('no target (runner)')
    if (l.sl.trail) return skip('trailing stop — it follows the price itself')
    if (l.sl.adjust) return skip(`SL${l.sl.tier} has its own IBKR adjustment`)
    if (l.sl.limit != null) return skip('stop-limit — IBKR would turn it into a plain stop')
    const trigger = roundTick(l.sl.stop + (ins.level / 100) * (target - l.sl.stop), 'near')
    if (long ? trigger <= be : trigger >= be)
      return skip(`the target is too close: the fee-covered break-even ${fmtPx(be)} is not ${long ? 'below' : 'above'} the trigger ${fmtPx(trigger)}`)
    if (long ? trigger >= target : trigger <= target) return skip('the target is too close to the stop for this level')
    return { feePerShare, be, trigger }
  }
  // The stall insurance per lot: the zone price (where the wait starts and where the target drops to)
  // and the wait — how long this stock's own 5-minute noise would need to cover the rest.
  const sigma = ctx.sigma5m != null && ctx.sigma5m > 0 ? ctx.sigma5m : null
  const stallOf = (l: PlanLot): Pick<LotInsurance, 'stallZone' | 'stallWaitMin' | 'stallSkip'> => {
    if (!st.on) return {}
    const target = ins.basis === 'first' ? tps[0]?.price : l.tp?.price
    if (target == null || !l.tp) return { stallZone: null, stallSkip: 'no target (runner)' }
    if (st.way == null && sigma == null) return { stallZone: null, stallSkip: 'the stock’s 5-minute noise is unknown (no IBKR bars)' }
    const raw = st.way != null ? l.sl.stop + (st.way / 100) * (target - l.sl.stop) : target - dir * st.sigmas * sigma!
    const zone = roundTick(raw, long ? 'down' : 'up')
    if (!(long ? zone > l.entry.ref && zone < l.tp.price : zone < l.entry.ref && zone > l.tp.price))
      return { stallZone: null, stallSkip: 'the zone would sit at or before the entry' }
    const wait = st.minutes ?? (sigma != null ? stallWaitMinutes(Math.abs(target - zone), sigma, st.confidence) : null)
    if (wait == null) return { stallZone: null, stallSkip: 'the stock’s 5-minute noise is unknown — give the wait in minutes' }
    return { stallZone: zone, stallWaitMin: wait }
  }
  if (ins.on || ins.protectOthers || st.on)
    for (const l of lots) {
      l.insurance = { ...lotInsurance(l), ...stallOf(l) }
      if (l.insurance.trigger != null) l.sl.adjust = { trigger: l.insurance.trigger, stop: l.insurance.be }
    }
  const orders: PlanOrder[] = []
  for (const l of lots) {
    const ek = `L${l.lot}.E`
    const own = l.entry.tier > 1 ? e.adds[l.entry.tier - 2].conditions : []
    orders.push({
      key: ek,
      lot: l.lot,
      role: 'entry',
      tier: l.entry.tier,
      action: entryAction,
      orderType: l.entry.orderType,
      qty: l.qty,
      limitPrice: l.entry.limitPrice,
      stopPrice: l.entry.stopPrice,
      trailAmount: null,
      trailPercent: null,
      adjust: null,
      tif: e.tif,
      goodTill: e.goodTill ?? null,
      outsideRth: e.outsideRth,
      parentKey: null,
      conditions: [...e.conditions, ...own],
      conditionsLogic: own.length ? 'and' : e.conditionsLogic,
    })
    if (l.tp)
      orders.push({
        key: `L${l.lot}.TP`,
        lot: l.lot,
        role: 'tp',
        tier: l.tp.tier,
        action: exitAction,
        orderType: 'LMT',
        qty: l.qty,
        limitPrice: l.tp.price,
        stopPrice: null,
        trailAmount: null,
        trailPercent: null,
        adjust: null,
        tif: 'GTC',
        goodTill: null,
        outsideRth: spec.exitOutsideRth,
        parentKey: ek,
        conditions: [],
        conditionsLogic: 'and',
      })
    if (l.noStop) continue // no stop at IBKR: the bracket is the entry (+ its target)
    orders.push({
      key: `L${l.lot}.SL`,
      lot: l.lot,
      role: 'sl',
      tier: l.sl.tier,
      action: exitAction,
      orderType: l.sl.trail ? 'TRAIL' : l.sl.limit != null ? 'STP LMT' : 'STP',
      qty: l.qty,
      limitPrice: l.sl.limit,
      stopPrice: l.sl.stop,
      trailAmount: l.sl.trail?.amount ?? null,
      trailPercent: l.sl.trail?.percent ?? null,
      adjust: l.sl.adjust,
      ...(l.sl.trigger ? { triggerMethod: TRIGGER_METHOD[l.sl.trigger] } : {}),
      tif: 'GTC',
      goodTill: null,
      outsideRth: spec.exitOutsideRth,
      parentKey: ek,
      conditions: [],
      conditionsLogic: 'and',
    })
  }

  const plan: WorkerPlan = {
    version: spec.version,
    symbol: spec.symbol,
    side: spec.side,
    ...(ctx.earnings !== undefined ? { earnings: ctx.earnings } : {}),
    quantity,
    entryRef,
    entryRefSource,
    tpShares: tpR.shares,
    slShares: slR.shares,
    lots,
    orders,
    insurance: ins,
    ...(band ? { band } : {}),
  }

  /* summary */
  // A stop past the entry (a change locking in a profit) loses nothing.
  const maxLoss = round2(lots.reduce((acc, l) => acc + l.qty * Math.max(0, dir * (l.entry.ref - l.sl.stop)), 0))
  const runner = tpR.uncovered
  const bestCase = runner > 0 ? null : round2(lots.reduce((acc, l) => acc + (l.tp ? l.qty * dir * (l.tp.price - l.entry.ref) : 0), 0))
  const avgEntryIfAllFill = e.adds.length ? Math.round((built.cost / quantity) * 10_000) / 10_000 : undefined
  // Fees: each lot is its own order pair (entry + the exit that fills), each paying at least the plan's minimum.
  const feesOn = (p: CommissionPlan) => ({
    atStops: round2(lots.reduce((a, l) => a + orderFee(p, entryAction, l.qty, l.entry.ref) + orderFee(p, exitAction, l.qty, l.sl.stop), 0)),
    atTargets:
      bestCase == null ? null : round2(lots.reduce((a, l) => a + orderFee(p, entryAction, l.qty, l.entry.ref) + orderFee(p, exitAction, l.qty, l.tp!.price), 0)),
  })
  const own = feesOn(feePlan)
  const other = feePlan === 'fixed' ? 'tiered' : 'fixed'
  const fees = {
    plan: feePlan,
    ...own,
    ordersAtMin: lots.reduce(
      (a, l) => a + (atMinimum(feePlan, l.qty, l.entry.ref) ? 1 : 0) + (atMinimum(feePlan, l.qty, l.tp?.price ?? l.sl.stop) ? 1 : 0),
      0,
    ),
    orders: lots.length * 2,
    other: { plan: other, ...feesOn(other) },
  } satisfies WorkerSummary['fees']
  const maxLossNet = round2(maxLoss + fees.atStops)
  const bestCaseNet = bestCase == null ? null : round2(bestCase - fees.atTargets!)
  const pctOf = (x: number, of: number) => `${Math.round((x / of) * 100)}%`
  const minTxt = `IBKR’s ${fmtUsd(minCommission(feePlan))} minimum`
  if (bestCase != null && bestCase > 0 && fees.atTargets! >= 0.1 * bestCase)
    warnings.push(
      `Fees ≈ ${fmtUsd(fees.atTargets!)} (${COMMISSION_PLAN_LABEL[feePlan]}) take ${pctOf(fees.atTargets!, bestCase)} of the best case: ` +
        `${fees.ordersAtMin} of the ${fees.orders} orders pay ${minTxt}${feePlan === 'fixed' ? ` (≈ ${fmtUsd(fees.other.atTargets!)} on Tiered)` : ''}. ` +
        'Fewer targets or stop tiers (each makes its own order pair) or more shares per order cut this.',
    )
  else if (bestCase == null && maxLoss > 0 && fees.atStops >= 0.1 * maxLoss)
    warnings.push(`Fees ≈ ${fmtUsd(fees.atStops)} (${COMMISSION_PLAN_LABEL[feePlan]}) add ${pctOf(fees.atStops, maxLoss)} to the max loss: ${fees.ordersAtMin} of the ${fees.orders} orders pay ${minTxt}.`)
  if (e.adds.length) {
    warnings.push(`Adds fill only if the price reaches them. Max loss assumes every tier fills (average cost ${fmtPx(avgEntryIfAllFill!)}).`)
    warnings.push('Once every bought share has exited, adds that have not filled are cancelled.')
  }
  if (spec.noStop) {
    warnings.push(
      `No stop: the whole ${fmtUsd(round2(built.cost))} can be lost (a crash, a halt, a bankruptcy) — only a target, a rule or you end this trade. The notional cap (Settings → risk limits) is checked at approval.`,
    )
    if (!spec.rules.some((r) => ['sessions', 'elapsed', 'time', 'daily', 'earnings'].includes(r.when.on) && r.then.some((a) => a.do === 'close' || a.do === 'reduce')))
      warnings.push('No time exit either: consider “21 seans sonra kapat” (tested: a month without a stop made +1.5% a trade on panic drops, but single trades lost 35–64% of their cost).')
  }
  if (runner > 0) warnings.push(`${runner} share${runner === 1 ? ' has' : 's have'} no take-profit (runner) — they exit only via a stop or a rule.`)
  if (sls.some((s) => s.limitPrice != null)) warnings.push('Stop-limit tiers may not fill in a fast market or a gap — the position can stay open past the stop.')
  if (e.orderType === 'MKT') warnings.push(`Market entry: the fill can differ from the ${fmtPx(entryRef)} quote used for sizing and risk.`)
  if (e.conditions.length)
    warnings.push('The entry is held at IBKR and submitted only when its conditions are met (conditions are checked in regular trading hours).')
  if (spec.exitOutsideRth) warnings.push('Exits may trigger in pre/post-market, where liquidity is thin and spreads are wide.')
  if (spec.rules.some((r) => r.when.on === 'price' || r.if.some((g) => g.kind === 'price')))
    warnings.push('Price-triggered rules are run by our engine on the IBKR market data this account receives — see the market-data check for its current quality.')
  if (band && ctx.quote && ctx.quote > 0) {
    const q = ctx.quote
    const where = q < band.min ? 'under' : q > band.max ? 'over' : 'in'
    const act = where === 'under' ? band.below : where === 'over' ? band.above : null
    warnings.push(
      where === 'in'
        ? `${spec.symbol} (last ${fmtPx(q)}) is inside the buy zone — the orders go to IBKR right after approval${band.skipOpenMin ? ' (outside the first minutes of a session)' : ''}, if the market is open.`
        : `${spec.symbol} (last ${fmtPx(q)}) is ${where} the buy zone — nothing is ${long ? 'bought' : 'sold'} until it is back inside${act === 'cancel' ? '; as set, the entry is cancelled if it stays out' : ''}.`,
    )
    if (band.invalid != null && (long ? q <= band.invalid : q >= band.invalid))
      warnings.push(`${spec.symbol} (last ${fmtPx(q)}) is already beyond the thesis level ${fmtPx(band.invalid)} — the entry would be cancelled at once.`)
  }
  if (!band && ctx.quote && ctx.quote > 0 && e.orderType !== 'MKT') {
    const gap = (entryRef - ctx.quote) / ctx.quote
    if (Math.abs(gap) > 0.15)
      warnings.push(`The entry (${fmtPx(entryRef)}) is ${Math.abs(gap * 100).toFixed(1)}% ${gap < 0 ? 'below' : 'above'} the last price (${fmtPx(ctx.quote)}).`)
    if (e.orderType === 'LMT' && (long ? ctx.quote <= entryRef : ctx.quote >= entryRef))
      warnings.push(`The limit ${fmtPx(entryRef)} is already marketable at the last price ${fmtPx(ctx.quote)} — it will likely fill immediately.`)
  }
  const nm = ctx.workerNames ?? {}
  const condJoin = e.conditionsLogic === 'and' ? ' AND ' : ' OR '
  const conditionsText = e.conditions.length ? [e.conditions.map((c) => describeCondition(c, spec.symbol)).join(condJoin)] : []
  e.adds.forEach((a, i) => {
    if (a.conditions.length)
      conditionsText.push(`Add ${i + 1} only when ${a.conditions.map((c) => describeCondition(c, spec.symbol)).join(' AND ')}${e.conditions.length ? ' (and the shared conditions)' : ''}`)
  })
  if (spec.start.kind === 'afterWorker')
    conditionsText.unshift(`Orders are placed only when worker “${nm[spec.start.workerId] ?? spec.start.workerId}” ${EVENT_TEXT[spec.start.event]}.`)
  if (spec.start.kind === 'when') conditionsText.unshift(`Orders are placed only ${describeTrigger(spec.start.trigger, spec, nm, ctx.earnings)}.`)
  const liveRule = (t: Trigger) => t.on === 'indicator' || t.on === 'sessions' || t.on === 'earnings' || t.on === 'open'
  const exprStop = (r: Rule) => r.then.some((a) => (a.do === 'moveStop' && typeof a.to === 'object') || a.do === 'trail')
  if (spec.rules.some((r) => liveRule(r.when) || r.if.some((g) => g.kind === 'indicator') || exprStop(r)))
    warnings.push('Indicator, session, gap and earnings rules — and stops at an expression price — run live on IBKR data; the scenarios below don’t include them.')
  if (spec.review?.sessionEnd)
    warnings.push('After each session’s close the AI reviews this worker (news, price, the plan) and may propose a change card — nothing changes until you approve it. Each review is an AI run (your Grok plan pays).')
  if (spec.rules.some((r) => r.then.some((a) => a.do === 'pause')))
    warnings.push('A pause stops this worker’s rules (and a buy zone’s new orders) until you resume it on its card — its stops and targets keep working at IBKR.')
  // Ex-dividend: the price opens lower by the dividend — a close stop can trigger on that alone.
  const xd = ctx.exDividend
  if (xd) {
    const days = Math.round((etToEpoch(`${xd.date} 09:30`) - now) / 86_400_000)
    if (days >= 0 && days <= 45) {
      const amt = xd.value != null ? fmtUsd(xd.value) : 'the dividend'
      const nearest = spec.noStop ? null : Math.min(...lots.map((l) => Math.abs(l.entry.ref - l.sl.stop)))
      warnings.push(
        long
          ? `${spec.symbol} goes ex-dividend on ${xd.date}${xd.estimated ? ' (estimated from the last one)' : ''}: that morning it opens about ${amt} lower` +
              (nearest != null && xd.value != null && nearest < 2 * xd.value ? ` — the stop is only ${fmtUsd(nearest)} away and can trigger on that drop alone` : '') +
              ' (IBKR does not lower stop orders for ordinary dividends).'
          : `${spec.symbol} goes ex-dividend on ${xd.date}${xd.estimated ? ' (estimated)' : ''}: a short owes the dividend (${amt} a share).`,
      )
    }
  }
  // Market-moving releases in the next three weeks (gaps and fast moves around them).
  const soon = (ctx.macro ?? []).filter((m) => {
    const t = Date.parse(`${m.date.replace(' ', 'T')}Z`)
    return t >= now && t <= now + 21 * 86_400_000
  })
  if (soon.length) {
    const label = (t: string) =>
      ({ 'Fed Interest Rate Decision': 'Fed decision', 'FOMC Minutes': 'FOMC minutes', 'Non Farm Payrolls': 'payrolls', 'Inflation Rate': 'CPI', 'Core Inflation Rate': 'CPI', 'PCE Price Index': 'PCE', 'Core PCE Price Index': 'PCE', 'GDP Growth Rate': 'GDP' })[t] ?? t
    const at = (d: string) =>
      new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', weekday: 'short', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(Date.parse(`${d.replace(' ', 'T')}Z`)))
    const items = [...new Map(soon.map((m) => [`${at(m.date)} ${label(m.type)}`, `${label(m.type)} ${at(m.date)} ET`])).values()]
    warnings.push(`Market-moving releases ahead: ${items.slice(0, 5).join(' · ')} — gaps and fast moves are common around them.`)
  }
  if (ctx.earnings) {
    const days = Math.round((etToEpoch(`${ctx.earnings.date} 12:00`) - now) / 86_400_000)
    if (days >= 0 && days <= 45)
      warnings.push(`${spec.symbol} reports earnings in ${days} day${days === 1 ? '' : 's'} (${earningsText(ctx.earnings)}) — a gap at the open can jump past a stop.`)
  }

  const tpLbl = (l: PlanLot) => (l.tp ? `TP${l.tp.tier} ${fmtPx(l.tp.price)}` : 'no target (runner)')
  const slLbl = (l: PlanLot) =>
    l.noStop
      ? 'no stop'
      : `SL${l.sl.tier} ${fmtPx(l.sl.stop)}${l.sl.limit != null ? ` (limit ${fmtPx(l.sl.limit)})` : ''}` +
    (l.sl.trail ? ` trailing ${l.sl.trail.amount != null ? fmtPx(l.sl.trail.amount) : `${l.sl.trail.percent}%`}` : '') +
    (l.sl.adjust && l.insurance?.trigger == null ? ` → ${fmtPx(l.sl.adjust.stop)} once ${spec.symbol} touches ${fmtPx(l.sl.adjust.trigger)}` : '') +
    (l.sl.trigger ? ` (${TRIGGER_TEXT[l.sl.trigger]} trigger)` : '')
  const enLbl = (l: PlanLot) => {
    const px = l.entry.orderType === 'MKT' ? 'MKT' : `${l.entry.orderType} ${fmtPx(l.entry.ref)}`
    return l.entry.tier === 1 ? `entry ${px}` : `add ${l.entry.tier - 1} ${px}`
  }
  const pathLbl = (l: PlanLot) =>
    stopPath(spec, l, plan)
      .map((x) => ` → ${x.to === 'breakeven' ? 'break-even' : typeof x.to === 'number' ? fmtPx(x.to) : x.to.text} ${x.after}`)
      .join('')
  const lotsText = lots.map((l) => `Lot ${l.lot} · ${l.qty} sh · ${enLbl(l)} · ${tpLbl(l)} / ${slLbl(l)}${pathLbl(l)}`)
  const ordersText = orders.map((o) => {
    const px =
      o.orderType === 'MKT'
        ? 'MKT'
        : o.orderType === 'LMT'
          ? `LMT ${fmtPx(o.limitPrice!)}`
          : o.orderType === 'STP'
            ? `STP ${fmtPx(o.stopPrice!)}`
            : o.orderType === 'STP LMT'
              ? `STP ${fmtPx(o.stopPrice!)} LMT ${fmtPx(o.limitPrice!)}`
              : `TRAIL ${o.trailAmount != null ? fmtPx(o.trailAmount) : `${o.trailPercent}%`} from ${fmtPx(o.stopPrice!)}`
    const pxShown = band && o.role === 'entry' ? `LMT ${long ? '≤' : '≥'} ${fmtPx(o.limitPrice!)}` : px
    const extra = [
      band && o.role === 'entry' ? `buy zone ${fmtPx(band.min)}–${fmtPx(band.max)}: placed while the price is inside (limit = price ${long ? '+' : '−'} margin)` : null,
      o.tif === 'GTD' ? `GTD ${o.goodTill} ET` : o.tif,
      o.outsideRth ? 'outside RTH' : null,
      o.parentKey ? `child of ${o.parentKey}` : null,
      o.conditions.length ? 'conditional' : null,
      o.triggerMethod ? `trigger ${Object.entries(TRIGGER_METHOD).find(([, v]) => v === o.triggerMethod)?.[0] ?? o.triggerMethod}` : null,
      o.adjust
        ? `adjusts to STP ${fmtPx(o.adjust.stop)} at ${fmtPx(o.adjust.trigger)}${lots.find((x) => x.lot === o.lot)?.insurance?.trigger != null ? ' (insurance)' : ''}`
        : null,
    ]
      .filter(Boolean)
      .join(' · ')
    return `${o.key.padEnd(6)} ${o.action} ${o.qty} ${spec.symbol} ${pxShown} · ${extra}`
  })
  const insuranceLines: string[] = []
  if (st.on) {
    insuranceLines.push(
      `Stall insurance (our engine, on IBKR quotes): the stop stays. Near ${ins.basis === 'first' ? 'TP1' : 'a lot’s target'} the price may hover — ` +
        (st.minutes != null
          ? `if the target has not filled ${st.minutes} trading minutes after the price reached the zone, `
          : `normal for ${spec.symbol}’s 5-minute noise (σ ${sigma != null ? fmtPx(sigma) : '?'}) for a while; if the target has not filled by the time noise would have reached it with ${st.confidence}% probability, `) +
        'the target drops to the zone and sells there.',
    )
    for (const l of lots)
      if (l.tp)
        insuranceLines.push(
          l.insurance?.stallZone != null
            ? `Lot ${l.lot}: zone ${fmtPx(l.insurance.stallZone)} · waits ${l.insurance.stallWaitMin} min of trading`
            : `Lot ${l.lot}: no stall zone — ${l.insurance?.stallSkip ?? 'n/a'}`,
        )
    warnings.push('The stall insurance runs on time — the scenarios below don’t include it.')
  }
  if (ins.on) {
    insuranceLines.push(
      ins.basis === 'first'
        ? `Insurance ${ins.level}% at IBKR: once the price covers ${ins.level}% of the way from the stop to TP1, every lot’s stop moves to its fee-covered break-even.`
        : `Insurance ${ins.level}% at IBKR: once the price covers ${ins.level}% of the way from a lot’s stop to its own target, that lot’s stop moves to its fee-covered break-even.`,
    )
    for (const l of lots)
      insuranceLines.push(
        l.insurance?.trigger != null
          ? `Lot ${l.lot}: at ${fmtPx(l.insurance.trigger)} → stop ${fmtPx(l.insurance.be)}`
          : `Lot ${l.lot}: not insured — ${l.insurance?.skip ?? 'no target'}`,
      )
  } else if (!st.on) insuranceLines.push('No insurance for this worker — the stop stays where it is.')
  if (ins.protectOthers && lots.length > 1)
    insuranceLines.push('When a lot takes its profit, the other open lots’ stops move to their fee-covered break-even (our engine, only if that is below the price).')
  const noteIssues = noteCheck(spec, plan)
  for (const x of noteIssues) warnings.push(`Note check: ${x}`)
  const summary: WorkerSummary = {
    sizingText,
    headline: band
      ? `${spec.side.toUpperCase()} ${quantity} ${spec.symbol} · buy zone ${fmtPx(band.min)}–${fmtPx(band.max)} · ${lots.length} lot${lots.length === 1 ? '' : 's'}`
      : `${spec.side.toUpperCase()} ${quantity} ${spec.symbol} · entry ${e.orderType}${e.orderType === 'MKT' ? ` (~${fmtPx(entryRef)})` : ` ${fmtPx(entryRef)}`}${e.adds.length ? ` + ${e.adds.length} add${e.adds.length === 1 ? '' : 's'}` : ''} · ${lots.length} lot${lots.length === 1 ? '' : 's'}`,
    avgEntryIfAllFill,
    quantity,
    entryRef,
    notional: round2(built.cost),
    maxLoss,
    bestCase,
    rewardRisk: bestCase != null && maxLoss > 0 ? Math.round((bestCase / maxLoss) * 100) / 100 : null,
    fees,
    maxLossNet,
    bestCaseNet,
    rewardRiskNet: bestCaseNet != null && maxLossNet > 0 ? Math.round((bestCaseNet / maxLossNet) * 100) / 100 : null,
    lotsText,
    ordersText,
    conditionsText,
    rulesText: spec.rules.map((r) => ({ id: r.id, text: describeRule(r, spec, nm, ctx.earnings) })),
    scenarios: scenarios(spec, plan, feePlan),
    insurance: { ...ins, lines: insuranceLines },
    ...(band ? { band: { lines: bandLines(band, spec.side, spec.symbol) } } : {}),
    ...(noteIssues.length ? { noteIssues } : {}),
    warnings,
  }
  return { ok: true, spec, plan, summary }
}

/**
 * The note is never executed: prices and conditions it mentions that no order, buy zone or rule
 * uses are listed, so a condition written only there is caught before approval.
 */
export function noteCheck(spec: WorkerSpec, plan: WorkerPlan): string[] {
  const note = spec.note?.trim()
  if (!note) return []
  const out: string[] = []
  const used: number[] = []
  const add = (x: number | null | undefined) => {
    if (x != null && Number.isFinite(x)) used.push(x)
  }
  for (const o of plan.orders) {
    add(o.limitPrice)
    add(o.stopPrice)
    add(o.adjust?.trigger)
    add(o.adjust?.stop)
  }
  for (const l of plan.lots) {
    add(l.insurance?.trigger)
    add(l.insurance?.be)
    add(l.insurance?.stallZone)
  }
  if (plan.band) [plan.band.min, plan.band.max, plan.band.invalid].forEach(add)
  const trig = (t: Trigger) => {
    if (t.on === 'price' || t.on === 'open') add(t.value)
    if (t.on === 'indicator' && typeof t.right === 'number') add(t.right)
  }
  for (const r of spec.rules) {
    trig(r.when)
    for (const g of r.if) {
      if (g.kind === 'price') add(g.value)
      if (g.kind === 'indicator' && typeof g.right === 'number') add(g.right)
    }
    for (const a of r.then) {
      if (a.do === 'moveStop' && typeof a.to === 'number') add(a.to)
      if (a.do === 'moveTarget') add(a.to)
    }
  }
  if (spec.start.kind === 'when') trig(spec.start.trigger)
  for (const c of [...spec.entry.conditions, ...(spec.entry.adds ?? []).flatMap((a) => a.conditions)]) if (c.kind === 'price') add(c.value)
  // Prices in the note: "$101.37", "104.18" — near the entry, not an indicator period, a percent or a count.
  const ref = plan.entryRef
  const found = new Set<number>()
  const re = /(\$)?(?<![\d.,])(\d{1,6}(?:[.,]\d{1,4})?)(?!\d|[.,]\d)(?!\s*(?:%|x\b|×|seans|session|gün|gun|days?\b|dk\b|min|hisse|sh\b|shares?|lot))/gi
  for (const m of note.matchAll(re)) {
    const before = note.slice(Math.max(0, m.index! - 6), m.index!)
    if (/(?:sma|ema|rsi|atr|ma|q)\s*\(?\s*$/i.test(before)) continue
    if (!m[1] && !/[.,]\d/.test(m[2])) continue // a bare integer is a count, not a price
    const v = Number(m[2].replace(',', '.'))
    if (!(v > 0) || Math.abs(v - ref) / ref > 0.4) continue
    found.add(v)
  }
  const missing = [...found].filter((p) => !used.some((u) => Math.abs(u - p) < 0.011)).sort((a, b) => a - b)
  if (missing.length)
    out.push(
      `The note mentions ${missing.map(fmtPx).join(', ')} — no order, buy zone or rule uses ${missing.length === 1 ? 'it' : 'them'}. ` +
        'If it is a condition, make it a rule (or the zone’s thesis level); if it is only context, this is fine.',
    )
  const on = (...kinds: Trigger['on'][]) => spec.rules.some((r) => kinds.includes(r.when.on))
  if (/\d+\s*(?:seans|session)|\d+\s*(?:gün|gun|days?)\s*(?:içinde|icinde|within|sonra|later)/i.test(note) && !on('sessions', 'elapsed', 'time') && plan.band?.window.kind !== 'sessions')
    out.push('The note speaks of a number of sessions or days, but no time rule (sessions / elapsed / time) or buy-zone window acts on it.')
  if (/\bgap\b|açılırsa|acilirsa|opens?\s+(?:below|above|under|over)/i.test(note) && !on('open'))
    out.push('The note speaks of how the stock opens (a gap), but no opening-gap rule acts on it.')
  if (
    /kapanırsa|kapanirsa|kapanış[ıi]?\s+\S+\s+(?:altında|altinda|üstünde|ustunde)|closes?\s+(?:below|above|under|over)/i.test(note) &&
    !spec.rules.some((r) => (r.when.on === 'indicator' && r.when.at === 'close') || r.when.on === 'sessions')
  )
    out.push('The note speaks of a close below / above a level, but no rule judges a close.')
  if (/tez(?:i|in)?\s+bozul|thesis\s+(?:breaks?|is\s+wrong|fails)|geçersiz|gecersiz|invalidat/i.test(note) && !spec.rules.length && plan.band?.invalid == null)
    out.push('The note says when the thesis breaks, but no rule or buy-zone thesis level does anything then.')
  return out
}

/* ── deterministic scenario simulator ────────────────────────────────── */

interface SimLot {
  lot: number
  qty: number
  open: number
  filled: boolean
  cancelled: boolean
  entryTier: number
  entryPx: number
  /** LMT adds buy a dip (fill on an adverse move); STP adds pyramid (fill on a favourable move). */
  dip: boolean
  stop: number
  target: number | null
  tpTier: number | null
  slTier: number
  trail: { amount: number | null; percent: number | null } | null
  adjust: { trigger: number; stop: number } | null
  /** The adjustment is the insurance step (not the tier's own adjust). */
  insured: boolean
  /** Fee-covered break-even that "protect others" moves the stop to (null: off). */
  be: number | null
}

/**
 * Walk a price path that starts at the first entry: first-entry lots fill at the start, dip adds
 * fill when the price falls to them (long), pyramid adds when it rises to them. Applies broker
 * behaviour (targets, stops, adjustments, trailing) and the rules our engine would run (fill- and
 * own-price-triggered). Time/elapsed/other-instrument/other-worker rules are not simulated.
 */
export function simulate(spec: WorkerSpec, plan: WorkerPlan, path: number[], feePlan: CommissionPlan = 'fixed'): WorkerScenario & { open: number } {
  const long = spec.side === 'long'
  const dir = long ? 1 : -1
  // Every filled order pays its fee: one per lot entry, per lot exit (TP/SL/reduce), one for a close.
  let fees = 0
  const fee = (action: 'BUY' | 'SELL', q: number, px: number) => (fees += orderFee(feePlan, action, q, px))
  const inAction = long ? 'BUY' : 'SELL'
  const outAction = long ? 'SELL' : 'BUY'
  const lots: SimLot[] = plan.lots.map((l) => {
    const en = l.entry ?? { tier: 1, orderType: spec.entry.orderType, ref: plan.entryRef }
    return {
      lot: l.lot,
      qty: l.qty,
      open: 0,
      filled: false,
      cancelled: false,
      entryTier: en.tier,
      entryPx: en.ref,
      dip: en.tier > 1 && en.orderType === 'LMT',
      stop: l.sl.stop,
      target: l.tp?.price ?? null,
      tpTier: l.tp?.tier ?? null,
      slTier: l.sl.tier,
      trail: l.sl.trail,
      adjust: l.sl.adjust,
      insured: l.insurance?.trigger != null,
      be: plan.insurance?.protectOthers ? (l.insurance?.be ?? null) : null,
    }
  })
  let realized = 0
  let price = path[0]
  const log: string[] = []
  const fired = new Set<string>()
  const filled = { entry: new Set<number>(), tp: new Set<number>(), sl: new Set<number>() }
  const tierLeft = (ladder: 'tp' | 'sl', tier: number) =>
    lots.filter((l) => (ladder === 'tp' ? l.tpTier : l.slTier) === tier).reduce((a, l) => a + l.open, 0)
  const avgFilled = () => {
    const f = lots.filter((l) => l.filled)
    const q = f.reduce((a, l) => a + l.qty, 0)
    return q ? f.reduce((a, l) => a + l.qty * l.entryPx, 0) / q : plan.entryRef
  }

  const exit = (l: SimLot, px: number, why: string, qty = l.open, ownOrder = true) => {
    const q = Math.min(qty, l.open)
    if (q <= 0) return 0
    realized += q * dir * (px - l.entryPx)
    if (ownOrder) fee(outAction, q, px)
    log.push(`${why} ${q} sh @ ${fmtPx(px)}`)
    l.open -= q
    return q
  }
  const fillEntries = (fill: SimLot[], px: number) => {
    if (!fill.length) return
    for (const l of fill) {
      l.filled = true
      l.open = l.qty
      filled.entry.add(l.entryTier)
      fee(inAction, l.qty, px)
    }
    const tiers = [...new Set(fill.map((l) => l.entryTier))]
    for (const t of tiers) {
      const q = fill.filter((l) => l.entryTier === t).reduce((a, l) => a + l.qty, 0)
      log.push(`${t === 1 ? 'entry' : `add ${t - 1}`} ${q} sh @ ${fmtPx(px)}`)
    }
    for (const t of tiers) evaluate({ kind: 'fill', what: 'entry', tier: t })
  }

  type Ev = { kind: 'fill'; what: 'entry' | 'tp' | 'sl'; tier: number | null } | { kind: 'price' }
  const guardOk = (g: Guard): boolean => {
    if (g.kind === 'position') return (lots.some((l) => l.open > 0) ? 'open' : 'flat') === g.is
    if (g.kind === 'indicator') return false // not simulated on a price path
    if (g.kind === 'filled') {
      const set = filled[g.what]
      const has = g.tier == null ? set.size > 0 : set.has(g.tier)
      return has === g.is
    }
    if (g.instrument && g.instrument.symbol !== spec.symbol) return false // other instrument: unknown here
    return g.op === '>=' ? price >= g.value : price <= g.value
  }
  // An expression stop on this path: the price or the average entry ± USD / %; anything read from bars isn't simulated.
  const exprAt = (x: PriceExpr): number | null => {
    const own = !x.of.instrument || x.of.instrument.symbol === spec.symbol
    const base = x.of.kind === 'price' && own ? price : x.of.kind === 'entry' ? avgFilled() : null
    if (base == null || x.offset?.atr != null) return null
    const v = x.offset?.usd != null ? base + x.offset.usd : x.offset?.pct != null ? base * (1 + x.offset.pct / 100) : base
    return roundTick(v, long ? 'down' : 'up')
  }
  let paused = false
  const runActions = (r: Rule) => {
    for (const a of r.then) {
      if (paused) break
      if (a.do === 'moveStop' && a.confirm) {
        log.push(`rule ${r.id}: asks you to move the stop (not applied until approved)`)
        continue
      }
      if (a.do === 'moveStop') {
        const to = a.to === 'breakeven' ? avgFilled() : typeof a.to === 'number' ? a.to : exprAt(a.to)
        if (to == null) {
          log.push(`rule ${r.id}: stop at ${typeof a.to === 'object' ? exprText(a.to) : '?'} (live data — not simulated)`)
          continue
        }
        if (typeof a.to === 'object' && (long ? to >= price : to <= price)) {
          log.push(`rule ${r.id}: ${fmtPx(to)} is through the price — stops unchanged`)
          continue
        }
        for (const l of lots) {
          if (l.cancelled || (l.filled && l.open <= 0) || (a.tiers?.length && !a.tiers.includes(l.slTier))) continue
          // A lot still waiting to buy keeps a stop that would trigger the moment it fills.
          if (!l.filled && (long ? to >= l.entryPx : to <= l.entryPx)) continue
          if (long ? to > l.stop : to < l.stop) l.stop = to
        }
        log.push(`rule ${r.id}: stops → ${fmtPx(to)}`)
      } else if (a.do === 'moveTarget') {
        // Like the engine: every target order of the tier that is still live moves (lots yet to buy too).
        for (const l of lots) if ((l.open > 0 || (!l.filled && !l.cancelled)) && l.tpTier === a.tier) l.target = a.to
        log.push(`rule ${r.id}: TP${a.tier} → ${fmtPx(a.to)}`)
      } else if (a.do === 'cancelEntry') {
        for (const l of lots) if (!l.filled) l.cancelled = true
        log.push(`rule ${r.id}: unfilled entry cancelled`)
      } else if (a.do === 'close') {
        // The engine closes with ONE market order for everything still open.
        const q = lots.reduce((x, l) => x + exit(l, price, `rule ${r.id}: closed`, l.open, false), 0)
        if (q) fee(outAction, q, price)
        for (const l of lots) if (!l.filled) l.cancelled = true
      } else if (a.do === 'reduce') {
        const total = reduceTarget(lots.reduce((x, l) => x + l.open, 0), a)
        let want = total
        for (const l of reduceOrder(lots.filter((x) => x.open > 0), long)) {
          if (want <= 0) break
          const q = Math.min(l.open, want)
          want -= q
          realized += q * dir * (price - l.entryPx)
          fee(outAction, q, price) // one market order per lot
          l.open -= q
        }
        if (total) log.push(`rule ${r.id}: reduced ${total} sh @ ${fmtPx(price)}`)
      } else if (a.do === 'notify') {
        log.push(`rule ${r.id}: notify`)
      } else if (a.do === 'pause') {
        paused = true
        log.push(`rule ${r.id}: paused (rules stop; stops and targets stay)`)
      } else if (a.do === 'trail') {
        log.push(`rule ${r.id}: trailing starts (live — not simulated)`)
      } else if (a.do === 'askAI') {
        log.push(`rule ${r.id}: asks the AI`)
      }
    }
    // A stop moved through the market triggers at once.
    const through = lots.filter((l) => l.open > 0 && (long ? l.stop >= price : l.stop <= price))
    for (const l of through) {
      exit(l, price, `SL${l.slTier} (moved through market)`)
      filled.sl.add(l.slTier)
    }
    for (const tier of new Set(through.map((l) => l.slTier))) evaluate({ kind: 'fill', what: 'sl', tier })
  }
  const evaluate = (ev: Ev) => {
    for (const r of spec.rules) {
      if (paused) return
      if (fired.has(r.id)) continue
      const t = r.when
      let hit = false
      if (ev.kind === 'fill' && t.on === 'fill' && t.what === ev.what) {
        if (t.what === 'entry') {
          const tierLots = lots.filter((l) => t.tier == null || l.entryTier === t.tier)
          hit = (t.tier == null || t.tier === ev.tier) && (!t.complete || tierLots.every((l) => l.filled || l.cancelled))
        } else if (t.tier == null || t.tier === ev.tier) hit = t.complete ? ev.tier != null && tierLeft(t.what, ev.tier) === 0 : true
      }
      if (ev.kind === 'price' && t.on === 'price' && (!t.instrument || t.instrument.symbol === spec.symbol))
        hit = t.op === '>=' ? price >= t.value : price <= t.value
      if (!hit || !r.if.every(guardOk)) continue
      fired.add(r.id)
      runActions(r)
    }
  }

  fillEntries(lots.filter((l) => l.entryTier === 1), price)
  for (let seg = 1; seg < path.length; seg++) {
    const goal = path[seg]
    const up = goal > price
    const favourable = long ? up : !up
    for (let guard = 0; guard < 500; guard++) {
      // Next level strictly between the current price and the goal, in travel direction.
      const levels: number[] = []
      for (const l of lots) {
        if (!l.filled && !l.cancelled && l.entryTier > 1 && (l.dip ? !favourable : favourable)) levels.push(l.entryPx)
        if (l.open <= 0) continue
        if (l.target != null && favourable) levels.push(l.target)
        if (!favourable) levels.push(l.stop)
        if (l.adjust && favourable) levels.push(l.adjust.trigger)
      }
      for (const r of spec.rules)
        if (!fired.has(r.id) && r.when.on === 'price' && (!r.when.instrument || r.when.instrument.symbol === spec.symbol))
          levels.push(r.when.value)
      const ahead = levels.filter((x) => (up ? x > price && x <= goal : x < price && x >= goal))
      if (!ahead.length) break
      price = up ? Math.min(...ahead) : Math.max(...ahead)
      if (favourable) {
        // trailing stops follow the new extreme
        for (const l of lots)
          if (l.open > 0 && l.trail) {
            const t = l.trail.amount != null ? l.trail.amount : (price * (l.trail.percent ?? 0)) / 100
            const s = price - dir * t
            if (long ? s > l.stop : s < l.stop) l.stop = s
          }
      }
      const insured: number[] = []
      for (const l of lots) {
        if (l.open <= 0) continue
        if (l.adjust && price === l.adjust.trigger) {
          if (long ? l.adjust.stop > l.stop : l.adjust.stop < l.stop) {
            l.stop = l.adjust.stop
            if (l.insured) insured.push(l.lot)
          }
          l.adjust = null
        }
      }
      if (insured.length) log.push(`insurance: lot ${insured.join(', ')} stop → ${fmtPx(lots.find((x) => x.lot === insured[0])!.stop)}`)
      fillEntries(
        lots.filter((l) => !l.filled && !l.cancelled && l.entryTier > 1 && l.entryPx === price && (l.dip ? !favourable : favourable)),
        price,
      )
      const tpHits = lots.filter((l) => l.open > 0 && l.target != null && l.target === price && favourable)
      const slHits = lots.filter((l) => l.open > 0 && l.stop === price && !favourable)
      for (const l of tpHits) {
        exit(l, price, `TP${l.tpTier}`)
        filled.tp.add(l.tpTier!)
      }
      if (tpHits.length) {
        // Protect others: every lot still open moves its stop to its break-even — never through the price.
        const moved: number[] = []
        for (const l of lots)
          if (l.open > 0 && l.be != null && (long ? l.be > l.stop && l.be < price : l.be < l.stop && l.be > price)) {
            l.stop = l.be
            moved.push(l.lot)
          }
        if (moved.length) log.push(`protect: lot ${moved.join(', ')} stop → break-even`)
      }
      for (const l of slHits) {
        exit(l, price, `SL${l.slTier}`)
        filled.sl.add(l.slTier)
      }
      for (const tier of new Set(tpHits.map((l) => l.tpTier!))) evaluate({ kind: 'fill', what: 'tp', tier })
      for (const tier of new Set(slHits.map((l) => l.slTier))) evaluate({ kind: 'fill', what: 'sl', tier })
      evaluate({ kind: 'price' })
    }
    if (favourable)
      for (const l of lots)
        if (l.open > 0 && l.trail) {
          const t = l.trail.amount != null ? l.trail.amount : (goal * (l.trail.percent ?? 0)) / 100
          const s = goal - dir * t
          if (long ? s > l.stop : s < l.stop) l.stop = s
        }
    price = goal
    evaluate({ kind: 'price' })
  }
  // Shares still held at the end of the path count at that price (a no-stop worker's fall is a real loss, only unrealized).
  const open = lots.reduce((a, l) => a + l.open, 0)
  const unrealized = lots.reduce((a, l) => a + l.open * dir * (price - l.entryPx), 0)
  if (open > 0) log.push(`${open} sh still open at ${fmtPx(price)} (${signedUsd(round2(unrealized))} unrealized)`)
  const pnl = realized + unrealized
  return { label: '', pnl: round2(pnl), fees: round2(fees), net: round2(pnl - fees), detail: log.join(' → '), open }
}

function scenarios(spec: WorkerSpec, plan: WorkerPlan, feePlan: CommissionPlan): WorkerScenario[] {
  const long = spec.side === 'long'
  const stops = plan.lots.map((l) => l.sl.stop)
  const noStop = plan.lots.some((l) => l.noStop)
  const crash = noStop ? plan.entryRef * 0.5 : long ? Math.min(...stops) * 0.5 : Math.max(...stops) * 1.5
  const start = plan.entryRef
  const out: WorkerScenario[] = []
  // The same plan without insurance and "protect others" — shown beside a path they changed.
  const guarded = plan.lots.some((l) => l.insurance)
  const bare: WorkerPlan = {
    ...plan,
    insurance: undefined,
    lots: plan.lots.map((l) => ({ ...l, insurance: undefined, sl: { ...l.sl, adjust: l.insurance?.trigger != null ? null : l.sl.adjust } })),
  }
  const add = (label: string, path: number[]) => {
    if (out.some((s) => s.label === label)) return
    const r = simulate(spec, plan, path, feePlan)
    const sc: WorkerScenario = { label, pnl: r.pnl, fees: r.fees, net: r.net, detail: r.detail || 'no fills' }
    if (guarded) {
      const b = simulate(spec, bare, path, feePlan)
      if (Math.abs((b.net ?? 0) - (r.net ?? 0)) >= 0.005) sc.withoutInsurance = { net: b.net ?? 0, detail: b.detail || 'no fills' }
    }
    out.push(sc)
  }

  const adds = plan.lots.filter((l) => l.entry && l.entry.tier > 1)
  const dips = adds.filter((l) => l.entry.orderType === 'LMT').map((l) => l.entry.ref)
  const pyramids = adds.filter((l) => l.entry.orderType !== 'LMT').map((l) => l.entry.ref)
  const deepest = dips.length ? (long ? Math.min(...dips) : Math.max(...dips)) : null
  const highest = pyramids.length ? (long ? Math.max(...pyramids) : Math.min(...pyramids)) : null
  if (noStop) {
    add('Falls 50% and stays there (no stop)', [start, crash])
    if (spec.takeProfits.length) add(`Falls 25%, then all targets (${fmtPx(spec.takeProfits.at(-1)!.price)})`, [start, plan.entryRef * 0.75, spec.takeProfits.at(-1)!.price])
  } else add(dips.length ? 'Every dip add fills, then all stops' : 'Stops hit before any target', [start, crash])
  // "Came close, then reversed": up to between the insurance trigger and the nearest insured target.
  const insured = plan.lots
    .filter((l) => l.insurance?.trigger != null && l.tp)
    .sort((a, b) => (long ? a.tp!.price - b.tp!.price : b.tp!.price - a.tp!.price))[0]
  if (insured) {
    const trig = insured.insurance!.trigger!
    const near = roundTick(trig + (insured.tp!.price - trig) / 2, long ? 'down' : 'up')
    const at = (long ? near > trig && near < insured.tp!.price : near < trig && near > insured.tp!.price) ? near : trig
    add(`${long ? 'Rises' : 'Falls'} to ${fmtPx(at)} (just short of TP${insured.tp!.tier}), then reverses`, [start, at, crash])
  }
  if (highest != null) add(`Every add fills up to ${fmtPx(highest)}, then all stops`, [start, highest, crash])
  spec.takeProfits.forEach((t, i) => {
    if (i < spec.takeProfits.length - 1) add(`TP${i + 1} (${fmtPx(t.price)}) then reversal`, [start, t.price, crash])
  })
  if (spec.takeProfits.length) {
    const last = spec.takeProfits.at(-1)!.price
    if (deepest != null) add(`Dips to ${fmtPx(deepest)} (every add fills), then all targets`, [start, deepest, last])
    add(`All targets (${fmtPx(last)})${dips.length ? ' without a dip' : ''}`, [start, last])
    if (plan.tpShares.reduce((a, b) => a + b, 0) < plan.quantity) add('All targets, then the runner reverses', [start, last, crash])
  }
  return out
}

/* ── hashing: approval binds to exactly this plan ───────────────────── */

function stable(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`
  if (v && typeof v === 'object')
    return `{${Object.keys(v as object)
      .sort()
      .filter((k) => (v as Record<string, unknown>)[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${stable((v as Record<string, unknown>)[k])}`)
      .join(',')}}`
  return JSON.stringify(v)
}

export function planHash(spec: WorkerSpec, plan: WorkerPlan): string {
  return stableHash({ spec, plan })
}

/** Order-independent hash of any JSON-able value (approvals bind to it). */
export function stableHash(value: unknown): string {
  return createHash('sha256').update(stable(value)).digest('hex').slice(0, 32)
}
