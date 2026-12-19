/** Watchers and scans in words (English — the app's language; Telegram lines are Turkish in the engine). */
import { describeTrigger, exprLongText, fmtPx, indicatorText } from '../workers/compile'
import { isExpr, type Operand, type WorkerSpec } from '../../../shared/worker'
import type { Instrument } from '../../../shared/worker'
import type { ScanCondition, ScanSpec, WatchAction, WatchGuard, WatchRule, WatchSpec, WatchTrigger } from '../../../shared/watch'
import { describeSchedule } from '../../../shared/schedule'

const pseudo = (symbol: string) => ({ symbol }) as unknown as WorkerSpec
const inst = (i: Instrument | undefined, own: string) => (!i ? own : i.secType === 'IND' ? `${i.symbol} (index)` : i.symbol)
const cmp = (op: '>=' | '<=') => (op === '>=' ? 'at or above' : 'at or below')
const operand = (o: Operand, own: string) => (typeof o === 'number' ? String(o) : isExpr(o) ? exprLongText(o, pseudo(own)) : indicatorText(o, pseudo(own)))
const pct = (x: number) => `${x > 0 ? '+' : ''}${x}%`

export function triggerText(t: WatchTrigger, own: string): string {
  switch (t.on) {
    case 'range':
      return `when ${inst(t.instrument, own)} is ${t.side === 'inside' ? 'inside' : 'outside'} ${fmtPx(t.low)}–${fmtPx(t.high)}`
    case 'move':
      return `when ${inst(t.instrument, own)} is ${cmp(t.op)} ${pct(t.pct)} vs ${t.from === 'open' ? 'today’s open' : 'the prior close'}`
    case 'indicator': {
      const verb = { '>=': 'is at or above', '<=': 'is at or below', crossAbove: 'crosses above', crossBelow: 'crosses below' }[t.op]
      return `when ${indicatorText(t.left, pseudo(own))} ${verb} ${operand(t.right, own)}${t.at === 'close' ? ' on a completed bar' : ''}`
    }
    default:
      return describeTrigger(t as never, pseudo(own))
  }
}

function guardText(g: WatchGuard, own: string): string {
  if (g.kind === 'price') return `${inst(g.instrument, own)} is ${cmp(g.op)} ${fmtPx(g.value)}`
  const c = `${indicatorText(g.left, pseudo(own))} ${g.at === 'close' ? 'closed' : 'is'} ${cmp(g.op)} ${operand(g.right, own)}`
  return g.not ? `not (${c})` : c
}

function actionText(a: WatchAction): string {
  switch (a.do) {
    case 'notify':
      return `notify “${a.message}”`
    case 'askAI':
      return `wake the AI: “${a.message}”`
    case 'pause':
      return 'pause the watcher'
    case 'end':
      return 'end the watcher'
  }
}

export function repeatText(r: WatchRule['repeat']): string {
  if (!r) return 'once'
  const every = r.cooldownMin % 1440 === 0 ? `${r.cooldownMin / 1440} d` : r.cooldownMin % 60 === 0 ? `${r.cooldownMin / 60} h` : `${r.cooldownMin} min`
  return `${r.mode === 'while' ? `every ${every} while it holds` : `each time it becomes true (at most every ${every})`}${r.max ? `, up to ${r.max}×` : ''}`
}

export function ruleText(r: WatchRule, own: string): string {
  const t = triggerText(r.when, own)
  const g = r.if.length ? `, if ${r.if.map((x) => guardText(x, own)).join(' and ')}` : ''
  return `${t.charAt(0).toUpperCase()}${t.slice(1)}${g}: ${r.then.map(actionText).join(', ')} — ${repeatText(r.repeat)}.`
}

export const HOURS_TEXT: Record<WatchSpec['hours'], string> = {
  session: 'during the US regular session',
  extended: 'US pre-market, session and after-hours (04:00–20:00 ET)',
  always: 'around the clock',
}

export function conditionText(c: ScanCondition): string {
  switch (c.on) {
    case 'change':
      return `today ${cmp(c.op)} ${pct(c.pct)}`
    case 'gap':
      return `gapped ${cmp(c.op)} ${pct(c.pct)}`
    case 'price':
      return `price ${cmp(c.op)} ${fmtPx(c.value)}`
    case 'fromHigh':
      return `${cmp(c.op)} ${c.pct}% from the 52-week high`
    case 'rvol':
      return `relative volume ${cmp(c.op)} ${c.value}×`
    case 'rsi':
      return `RSI 14 (daily) ${cmp(c.op)} ${c.value}`
    case 'sma':
      return `${c.side} its ${c.period}-day SMA`
    case 'marketCap':
      return `market value ${cmp(c.op)} $${c.value >= 1e9 ? `${c.value / 1e9}B` : `${c.value / 1e6}M`}`
  }
}

export function universeText(s: ScanSpec): string {
  const u = s.universe
  if (u.kind === 'screener') return `EODHD screener (${u.filters.map((f) => `${f[0]} ${f[1]} ${f[2]}`).join(', ')}${u.signals ? `; ${u.signals}` : ''}), top ${u.limit}`
  const preset = u.preset ? { sp500: 'the S&P 500', nasdaq100: 'the Nasdaq-100', dow30: 'the Dow 30', watchlist: 'your watchlist', portfolio: 'your portfolio' }[u.preset] : ''
  return [preset, u.symbols.length ? u.symbols.slice(0, 12).join(', ') + (u.symbols.length > 12 ? ` +${u.symbols.length - 12}` : '') : ''].filter(Boolean).join(' + ')
}

export function scanText(s: ScanSpec): string {
  return `${universeText(s)}${s.where.length ? ` where ${s.where.map(conditionText).join(', ')}` : ''} — ${describeSchedule(s.schedule)}${s.newOnly ? `; new hits only (not seen in ${s.cooldownDays} d)` : ''}`
}
