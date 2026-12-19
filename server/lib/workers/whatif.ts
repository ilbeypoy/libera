/**
 * "What if" on the user's own trades: the same 5-minute bars, the same entry fills, replayed with
 * one choice changed — no insurance, a break-even step at 85 / 90 / 95%, the stall exit, no
 * stop-moving rules, a wide disaster stop held for a month, a time exit, targets ⅓σ lower.
 *
 * Bar by bar (regular hours), pessimistic inside a bar: a gap through the stop or the target fills
 * at the open; otherwise the stop is taken before the target when one bar touches both. Levels a
 * bar arms (insurance, a raised stop, a lowered target) act from the next bar. Fees are the
 * user's IBKR plan on every order. The plan replayed unchanged ("replay") is the yardstick: each
 * variant is shown against it, and it is shown against what really happened.
 */
import { orderFee, type CommissionPlan } from '../../../shared/fees'
import type { WhatIfLotResult, WhatIfResult, WhatIfSummary, WhatIfTrade, WhatIfVariant } from '../../../shared/journal'
import type { InsuranceSetting, Rule, WorkerDetail } from '../../../shared/worker'
import { roundTick } from './compile'
import { etClock, type Bar } from './indicators'
import { stallWaitMinutes, type TouchConfidence } from './profile'

export const DEFAULT_VARIANTS: WhatIfVariant[] = [
  { id: 'plan', label: 'The plan as it ran (replay)' },
  { id: 'noIns', label: 'No insurance at all', insurance: null, stall: null },
  { id: 'be85', label: 'Break-even step at 85%', insurance: 85 },
  { id: 'be90', label: 'Break-even step at 90%', insurance: 90 },
  { id: 'be95', label: 'Break-even step at 95%', insurance: 95 },
  { id: 'stall', label: 'Stall exit (1σ, 80%)', stall: { sigmas: 1, confidence: 80 } },
  { id: 'noRatchet', label: 'No stop-moving rules', ratchet: false },
  { id: 'hold10', label: 'Sell what is left after 10 sessions', holdSessions: 10 },
  { id: 'wide10', label: 'Stop 10% under the entry, 21 sessions', stop: 10, holdSessions: 21 },
  { id: 'wide15', label: 'Stop 15% under the entry, 21 sessions', stop: 15, holdSessions: 21 },
  { id: 'tgt3', label: 'Targets ⅓σ lower', targetSigmas: 1 / 3 },
]

export interface ReplayLot {
  lot: number
  qty: number
  entry: number
  /** When its entry filled (epoch ms) — the replay starts with the next bar. */
  at: number
  stop: number
  target: number | null
  tpTier: number | null
  slTier: number
}

export interface ReplayInput {
  side: 'long' | 'short'
  lots: ReplayLot[]
  rules: Rule[]
  insurance: InsuranceSetting | null
  sigma5m: number | null
  feePlan: CommissionPlan
}

const r2 = (n: number) => Math.round(n * 100) / 100
const rth = (b: Bar) => {
  const c = etClock(b.t)
  return c.weekday !== 'Sat' && c.weekday !== 'Sun' && c.minutes >= 9 * 60 + 30 && c.minutes < 16 * 60
}

/** Replay one variant over the bars (ascending, any hours — only regular-hours bars are used). */
export function replay(input: ReplayInput, allBars: Bar[], v: WhatIfVariant): { net: number; lots: WhatIfLotResult[] } {
  const long = input.side === 'long'
  const dir = long ? 1 : -1
  const bars = allBars.filter(rth)
  const sigma = input.sigma5m
  const ins = input.insurance
  const level = v.insurance === undefined ? (ins?.on ? ins.level : null) : v.insurance
  const stallCfg =
    v.stall === undefined ? (ins?.stall?.on ? { sigmas: ins.stall.sigmas, confidence: ins.stall.confidence } : null) : v.stall
  const ratchet = v.ratchet ?? true
  const sessionOf = (t: number) => etClock(t).date
  type S = {
    l: ReplayLot
    stop: number
    target: number | null
    trigger: number | null
    be: number
    zone: number | null
    wait: number | null
    clock: number | null
    armed: boolean
    open: boolean
    exit: WhatIfLotResult['exit'] | null
    price: number
    fee: number
  }
  const lots: S[] = input.lots.map((l) => {
    const stop = v.stop === undefined || v.stop === 'plan' ? l.stop : roundTick(l.entry * (1 - (dir * v.stop) / 100), long ? 'down' : 'up')
    const tShift = v.targetSigmas && sigma ? v.targetSigmas * sigma : 0
    const target = l.target != null ? roundTick(l.target - dir * tShift, long ? 'down' : 'up') : null
    const exitSide = long ? 'SELL' : 'BUY'
    const fps = (orderFee(input.feePlan, long ? 'BUY' : 'SELL', l.qty, l.entry) + orderFee(input.feePlan, exitSide, l.qty, l.entry)) / l.qty + 0.01
    const be = roundTick(l.entry + dir * fps, long ? 'up' : 'down')
    const trigger = level != null && target != null ? roundTick(stop + (level / 100) * (target - stop), 'near') : null
    let zone: number | null = null
    let wait: number | null = null
    if (stallCfg && target != null && sigma) {
      zone = roundTick(target - dir * stallCfg.sigmas * sigma, long ? 'down' : 'up')
      wait = stallWaitMinutes(Math.abs(target - zone), sigma, stallCfg.confidence as TouchConfidence)
    }
    return {
      l,
      stop,
      target,
      trigger: trigger != null && (long ? trigger > be : trigger < be) ? trigger : null,
      be,
      zone,
      wait,
      clock: null,
      armed: false,
      open: true,
      exit: null,
      price: 0,
      fee: orderFee(input.feePlan, long ? 'BUY' : 'SELL', l.qty, l.entry),
    }
  })
  const exitAt = (s: S, price: number, kind: WhatIfLotResult['exit']) => {
    s.open = false
    s.exit = kind
    s.price = price
    s.fee += orderFee(input.feePlan, long ? 'SELL' : 'BUY', s.l.qty, price)
  }
  // Stop-moving rules the replay understands: after a target / stop tier fills → move stops (a price or break-even).
  const moves = ratchet
    ? input.rules.flatMap((r) =>
        r.when.on === 'fill' && (r.when.what === 'tp' || r.when.what === 'sl')
          ? r.then.filter((a) => a.do === 'moveStop' && (typeof a.to === 'number' || a.to === 'breakeven')).map((a) => ({ when: r.when as { what: 'tp' | 'sl'; tier?: number }, a: a as { to: number | 'breakeven'; tiers?: number[] } }))
          : [],
      )
    : []
  const firedMoves = new Set<number>()
  const firstEntry = Math.min(...input.lots.map((l) => l.at))
  let sessionNo = 0
  let lastDate = ''
  for (let i = 0; i < bars.length; i++) {
    const b = bars[i]
    if (b.t + 5 * 60_000 <= firstEntry) continue
    const d = sessionOf(b.t)
    if (d !== lastDate) {
      lastDate = d
      sessionNo++
    }
    const lastOfSession = i + 1 >= bars.length || sessionOf(bars[i + 1].t) !== d
    const filledThisBar: { what: 'tp' | 'sl'; tier: number }[] = []
    for (const s of lots) {
      if (!s.open || b.t < s.l.at) continue // the bar the entry filled in: its range before the fill is unknown
      const hitStop = (p: number) => (long ? p <= s.stop : p >= s.stop)
      const hitTarget = (p: number) => s.target != null && (long ? p >= s.target : p <= s.target)
      if (hitStop(b.o)) exitAt(s, b.o, 'stop')
      else if (hitTarget(b.o)) exitAt(s, b.o, 'target')
      else if (hitStop(long ? b.l : b.h)) exitAt(s, s.stop, 'stop')
      else if (hitTarget(long ? b.h : b.l)) exitAt(s, s.target!, s.zone != null && s.target === s.zone ? 'stall' : 'target')
      if (!s.open) filledThisBar.push({ what: s.exit === 'stop' ? 'sl' : 'tp', tier: s.exit === 'stop' ? s.l.slTier : (s.l.tpTier ?? 0) })
    }
    // What this bar arms acts from the next bar.
    for (const [k, m] of moves.entries()) {
      if (firedMoves.has(k)) continue
      if (!filledThisBar.some((f) => f.what === m.when.what && (m.when.tier == null || f.tier === m.when.tier))) continue
      firedMoves.add(k)
      const held = lots.filter((s) => s.open)
      const avg = held.length ? held.reduce((a, s) => a + s.l.entry * s.l.qty, 0) / held.reduce((a, s) => a + s.l.qty, 0) : 0
      const to = m.a.to === 'breakeven' ? avg : m.a.to
      // Like the engine: only tighter; a stop moved through the price sells at the next bar's open.
      for (const s of held) if ((!m.a.tiers?.length || m.a.tiers.includes(s.l.slTier)) && (long ? to > s.stop : to < s.stop)) s.stop = to
    }
    for (const s of lots) {
      if (!s.open || b.t < s.l.at) continue
      if (s.trigger != null && !s.armed && (long ? b.h >= s.trigger : b.l <= s.trigger)) {
        s.armed = true
        if (long ? s.be > s.stop : s.be < s.stop) s.stop = s.be
      }
      if (s.zone != null && s.wait != null && s.target !== s.zone) {
        if (s.clock == null && (long ? b.h >= s.zone : b.l <= s.zone)) s.clock = i
        if (s.clock != null && (i - s.clock) * 5 >= s.wait) s.target = s.zone
      }
      if (v.holdSessions && lastOfSession && sessionNo >= v.holdSessions) exitAt(s, b.c, 'time')
    }
    if (lots.every((s) => !s.open)) break
  }
  const lastClose = bars.at(-1)?.c ?? null
  for (const s of lots) if (s.open) exitAt(s, lastClose ?? s.l.entry, 'data end')
  const results = lots.map((s) => ({ lot: s.l.lot, exit: s.exit!, price: r2(s.price), net: r2(dir * (s.price - s.l.entry) * s.l.qty - s.fee) }))
  return { net: r2(results.reduce((a, x) => a + x.net, 0)), lots: results }
}

/** The replay input of a worker trade: its lots as bought (actual fills), its plan's stops, targets, rules and insurance. */
export function replayInputOf(w: WorkerDetail, feePlan: CommissionPlan, sigma5m: number | null): ReplayInput | null {
  const lots: ReplayLot[] = []
  for (const pl of w.plan.lots) {
    const ent = w.fills.filter((f) => f.role === 'entry' && f.lot === pl.lot)
    const qty = ent.reduce((a, f) => a + f.shares, 0)
    if (!qty) continue
    lots.push({
      lot: pl.lot,
      qty,
      entry: ent.reduce((a, f) => a + f.shares * f.price, 0) / qty,
      at: Math.min(...ent.map((f) => f.at)),
      stop: pl.sl.stop,
      target: pl.tp?.price ?? null,
      tpTier: pl.tp?.tier ?? null,
      slTier: pl.sl.tier,
    })
  }
  if (!lots.length) return null
  return { side: w.side, lots, rules: w.spec.rules, insurance: w.plan.insurance ?? null, sigma5m, feePlan }
}

/** Every variant for one trade, against the replay of the plan as it ran. */
export function whatIfTrade(
  t: { id: string; symbol: string; name: string; actual: number },
  input: ReplayInput,
  bars: Bar[],
  variants: WhatIfVariant[] = DEFAULT_VARIANTS,
): WhatIfTrade {
  const base = replay(input, bars, { id: 'plan', label: 'plan' })
  const results: WhatIfResult[] = variants.map((v) => {
    const r = v.id === 'plan' ? base : replay(input, bars, v)
    return { variant: v.id, label: v.label, net: r.net, delta: r2(r.net - base.net), lots: r.lots }
  })
  return { ...t, results, bars: bars.length }
}

/** The variants over many trades: total, change against the replayed plan, wins, the worst trade. */
export function summarizeWhatIf(trades: WhatIfTrade[], variants: WhatIfVariant[] = DEFAULT_VARIANTS): WhatIfSummary[] {
  const ok = trades.filter((t) => !t.error && t.results.length)
  return variants.map((v) => {
    const rs = ok.map((t) => t.results.find((r) => r.variant === v.id)).filter((r): r is WhatIfResult => !!r)
    return {
      variant: v.id,
      label: v.label,
      trades: rs.length,
      net: r2(rs.reduce((a, r) => a + r.net, 0)),
      delta: r2(rs.reduce((a, r) => a + r.delta, 0)),
      wins: rs.filter((r) => r.net > 0).length,
      worst: rs.length ? Math.min(...rs.map((r) => r.net)) : null,
    }
  })
}
