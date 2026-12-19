/**
 * Changes to a RUNNING worker ("revisions"): what differs between its current plan and a newly
 * compiled one, as steps the engine applies at IBKR without closing the position. Computed by
 * code for the change card — never by the AI.
 *
 * A change keeps every lot (same shares, same entry tier and order type). Then stops, targets,
 * insurance and entries not bought yet are modified in place. A lot's exits are rebuilt when
 * their kind changes (target added or removed, trailing / stop-limit, outside-hours) — IBKR
 * cancels a bracket's stop together with its target, so a target is never cancelled alone. Lots
 * themselves can only change while nothing is bought: then every order is replaced.
 */
import { fmtPx, fmtUsd, stableHash } from './compile'
import type { BandPlan, InsuranceSetting, PlanLot, RevisionOp, WorkerLotState, WorkerPlan, WorkerSpec, WorkerStatus } from '../../../shared/worker'

export interface ReviseTarget {
  id: string
  name: string
  status: WorkerStatus
  version: number
  spec: WorkerSpec
  plan: WorkerPlan
  /** Runtime lots (empty before the orders were placed). */
  lots: WorkerLotState[]
  firedRules: string[]
}

export type DiffResult = { ok: true; ops: RevisionOp[]; lines: string[]; warnings: string[] } | { ok: false; errors: string[] }

const CHANGEABLE: WorkerStatus[] = ['waiting', 'working', 'open']
const round2 = (n: number) => Math.round(n * 100) / 100

function insuranceText(i: InsuranceSetting | null | undefined): string {
  if (!i) return 'none'
  if (!i.on) return `off${i.protectOthers ? ' (protect others on)' : ''}`
  return `${i.level}% of the way to ${i.basis === 'first' ? 'TP1' : 'each lot’s target'}${i.protectOthers ? ' · protect others' : ''}`
}

const SIDE_WORD = { wait: 'wait', notify: 'notify', skipDay: 'skip the day', pause: 'pause', cancel: 'cancel' } as const
/** "100.32–101.00 · 3 sessions · under: notify · over: notify · thesis 99.00". */
export function bandText(b: BandPlan | null | undefined): string {
  if (!b) return 'none (a fixed entry)'
  const w = b.window.kind === 'sessions' ? `${b.window.count} session${b.window.count === 1 ? '' : 's'}` : b.window.kind === 'until' ? `until ${b.window.at} ET` : 'until stopped'
  return `${fmtPx(b.min)}–${fmtPx(b.max)} · ${w} · under: ${SIDE_WORD[b.below]} · over: ${SIDE_WORD[b.above]}${b.invalid != null ? ` · thesis ${fmtPx(b.invalid)}` : ''}${b.chase != null ? ` · no chase ${fmtPx(b.chase)}` : ''}${b.premarket ? ' · pre-market gate' : ''}${b.skipOpenMin ? ` · not in the first ${b.skipOpenMin} min` : ''}${b.stopBeforeCloseMin ? ` · none in the last ${b.stopBeforeCloseMin} min` : ''}${b.confirm === '5m' ? ' · 5-min closes' : ''}`
}

export function diffRevision(cur: ReviseTarget, next: { spec: WorkerSpec; plan: WorkerPlan }, opts: { quote?: number | null } = {}): DiffResult {
  if (!CHANGEABLE.includes(cur.status))
    return { ok: false, errors: [`“${cur.name}” is ${cur.status} — only a waiting, working or open worker can be changed.`] }
  if (next.spec.symbol !== cur.spec.symbol || next.spec.side !== cur.spec.side)
    return { ok: false, errors: ['A change can’t switch the stock or the side — stop this worker and draft a new one.'] }
  const long = cur.spec.side === 'long'
  const looser = (to: number, from: number) => (long ? to < from : to > from)
  const errors: string[] = []
  const ops: RevisionOp[] = []
  const lines: string[] = []
  const warnings: string[] = []
  const placed = cur.status !== 'waiting'
  const bought = cur.lots.some((x) => x.entryFilled > 0)
  const a = cur.plan.lots
  const b = next.plan.lots
  const sameLots =
    a.length === b.length && a.every((l, i) => l.qty === b[i].qty && (l.entry?.tier ?? 1) === (b[i].entry?.tier ?? 1) && l.entry?.orderType === b[i].entry?.orderType)
  const entryOrder = (plan: WorkerPlan, lot: number) => plan.orders.find((o) => o.lot === lot && o.role === 'entry')
  const entryTerms = (plan: WorkerPlan, lot: number) => {
    const o = entryOrder(plan, lot)
    return o ? stableHash({ c: o.conditions, l: o.conditionsLogic, tif: o.tif, gt: o.goodTill, rth: o.outsideRth }) : ''
  }
  const exitKind = (l: PlanLot) => stableHash({ trail: l.sl.trail, off: l.sl.limit != null ? round2(l.sl.stop - l.sl.limit) : null, tp: l.tp != null, trigger: l.sl.trigger ?? null })
  const rthChanged = cur.spec.exitOutsideRth !== next.spec.exitOutsideRth
  const entryPx = (l: PlanLot) => l.entry?.limitPrice ?? l.entry?.stopPrice ?? null

  const zoneSwitch = !!cur.plan.band !== !!next.plan.band
  if (placed && zoneSwitch && bought)
    return { ok: false, errors: ['A buy zone can be added or removed only before anything is bought — after that, change the stops, targets and rules.'] }
  const stopSwitch = !!cur.spec.noStop !== !!next.spec.noStop
  if (placed && stopSwitch && bought)
    return {
      ok: false,
      errors: [
        cur.spec.noStop
          ? 'Shares are bought: a no-stop worker gets its stop through a rule (moveStop), not by switching the mode.'
          : 'Shares are bought: their stops can move, but a worker can’t switch to no stop after a buy.',
      ],
    }
  if (!placed) {
    if (stableHash(cur.plan.orders) !== stableHash(next.plan.orders)) {
      ops.push({ kind: 'replaceAll', placed: false, why: 'the worker has not placed its orders yet' })
      lines.push('Not started yet — the new plan replaces the old one (nothing is at IBKR).')
    }
  } else if (zoneSwitch || stopSwitch) {
    const why = stopSwitch ? (next.spec.noStop ? 'the worker runs without a stop' : 'the worker gets stops') : next.plan.band ? 'the entry becomes a buy zone' : 'the buy zone becomes a fixed entry'
    ops.push({ kind: 'replaceAll', placed: true, why })
    lines.push(`Nothing bought yet — ${why}: every order is cancelled, then the new plan is placed.`)
  } else if (!sameLots) {
    if (bought)
      return {
        ok: false,
        errors: [
          'This change splits the shares into different lots (sizing, target / stop tiers or entry adds), and shares are already bought. ' +
            'After a fill a change can move stops and targets, add or remove a target, change the insurance, entries not bought yet and the rules. ' +
            'For the rest: sell part with a reduce rule, or stop this worker and draft a new one.',
        ],
      }
    ops.push({ kind: 'replaceAll', placed: true, why: 'the lots change' })
    lines.push('Nothing bought yet and the lots change — every order is cancelled, then the new plan is placed.')
  } else {
    for (let i = 0; i < a.length; i++) {
      const o = a[i]
      const n = b[i]
      const lot = o.lot
      const x = cur.lots.find((y) => y.lot === lot)
      const has = !!x && x.entryFilled > 0
      if (has && x!.open <= 0) continue // the lot has closed — nothing of it is left to change
      // With a buy zone the entry price is the zone's edge — the zone op below carries that change.
      const entryChanged = !next.plan.band && (entryPx(o) !== entryPx(n) || o.entry?.stopPrice !== n.entry?.stopPrice)
      const termsChanged = entryTerms(cur.plan, lot) !== entryTerms(next.plan, lot)
      if (has && (entryChanged || termsChanged)) {
        errors.push(`Lot ${lot} is already bought — its entry can’t change.`)
        continue
      }
      const kindChanged = exitKind(o) !== exitKind(n) || rthChanged
      const why = [
        o.tp && !n.tp ? 'target removed' : null,
        !o.tp && n.tp ? 'target added' : null,
        stableHash(o.sl.trail) !== stableHash(n.sl.trail) ? 'trailing stop changed' : null,
        (o.sl.limit != null) !== (n.sl.limit != null) || (o.sl.limit != null && n.sl.limit != null && round2(o.sl.stop - o.sl.limit) !== round2(n.sl.stop - n.sl.limit))
          ? 'stop-limit changed'
          : null,
        (o.sl.trigger ?? null) !== (n.sl.trigger ?? null) ? 'stop trigger changed' : null,
        rthChanged ? 'outside-hours exits changed' : null,
        termsChanged ? 'entry conditions / validity changed' : null,
      ]
        .filter(Boolean)
        .join(', ')
      if (!has && (termsChanged || kindChanged)) {
        ops.push({ kind: 'rebuildLot', lot, why })
        lines.push(`Lot ${lot}: its bracket is rebuilt (${why}) — cancelled, then placed again (nothing bought yet).`)
        continue
      }
      if (has && kindChanged) {
        // The fresh exits: a stop the spec changed takes its new level, otherwise it keeps where it is now
        // (rules or insurance may have raised it); the target comes from the new plan unless a rule moved it.
        const stop = o.sl.stop !== n.sl.stop ? n.sl.stop : (x!.stop ?? n.sl.stop)
        const target = n.tp ? (o.tp && o.tp.price === n.tp.price && x!.target != null ? x!.target : n.tp.price) : null
        ops.push({ kind: 'rebuildExits', lot, why, stop, target })
        lines.push(`Lot ${lot}: exits rebuilt (${why}) — cancelled, then a fresh stop ${fmtPx(stop)}${target != null ? ` + target ${fmtPx(target)}` : ''} at IBKR.`)
        if (looser(stop, x!.stop)) warnings.push(`Lot ${lot}: the stop moves away from the price (${fmtPx(x!.stop)} → ${fmtPx(stop)}).`)
        continue
      }
      if (entryChanged) {
        ops.push({ kind: 'entry', lot, from: entryPx(o)!, to: entryPx(n)! })
        lines.push(`Lot ${lot}: entry ${fmtPx(entryPx(o)!)} → ${fmtPx(entryPx(n)!)} (not bought yet).`)
      }
      if (o.tp && n.tp && o.tp.price !== n.tp.price) {
        const from = x?.target ?? o.tp.price
        ops.push({ kind: 'target', lot, from, to: n.tp.price })
        lines.push(`Lot ${lot}: target ${fmtPx(from)} → ${fmtPx(n.tp.price)}.`)
      }
      if (o.sl.stop !== n.sl.stop) {
        const from = x?.stop ?? o.sl.stop
        ops.push({ kind: 'stop', lot, from, to: n.sl.stop })
        const away = looser(n.sl.stop, from)
        lines.push(`Lot ${lot}: stop ${fmtPx(from)} → ${fmtPx(n.sl.stop)}${away ? ' (looser)' : ''}.`)
        if (away) warnings.push(`Lot ${lot}: the stop moves away from the price (${fmtPx(from)} → ${fmtPx(n.sl.stop)}) — a stop-out loses ${fmtUsd(o.qty * Math.abs(n.sl.stop - from))} more.`)
        if (has && opts.quote != null && (long ? n.sl.stop >= opts.quote : n.sl.stop <= opts.quote))
          warnings.push(`Lot ${lot}: the new stop ${fmtPx(n.sl.stop)} is at or beyond the last price ${fmtPx(opts.quote)} — it would sell at once.`)
      }
      if (stableHash(o.sl.adjust) !== stableHash(n.sl.adjust)) {
        ops.push({ kind: 'insurance', lot, from: o.sl.adjust, to: n.sl.adjust })
        lines.push(
          !n.sl.adjust
            ? `Lot ${lot}: its insurance step is removed.`
            : !o.sl.adjust
              ? `Lot ${lot}: insurance added — at ${fmtPx(n.sl.adjust.trigger)} → stop ${fmtPx(n.sl.adjust.stop)}.`
              : `Lot ${lot}: insurance at ${fmtPx(o.sl.adjust.trigger)} → ${fmtPx(o.sl.adjust.stop)} becomes at ${fmtPx(n.sl.adjust.trigger)} → ${fmtPx(n.sl.adjust.stop)}.`,
        )
      }
    }
    if (ops.some((op) => op.kind === 'rebuildExits'))
      warnings.push('While a lot’s exits are rebuilt it has no stop at IBKR for a moment (cancel → IBKR confirms → new orders, usually under a second).')
  }
  if (errors.length) return { ok: false, errors }

  // The buy zone.
  if (stableHash(cur.plan.band ?? null) !== stableHash(next.plan.band ?? null)) {
    ops.push({ kind: 'band', from: cur.plan.band ?? null, to: next.plan.band ?? null })
    lines.push(`Buy zone: ${bandText(cur.plan.band)} → ${bandText(next.plan.band)}.`)
    if (next.plan.band && cur.lots.length && cur.lots.every((x) => x.entryFilled >= x.qty)) warnings.push('Every share is already bought — the new buy zone has nothing left to buy.')
    else if (next.plan.band && placed) warnings.push('The zone’s working orders are pulled and placed again on the new terms; its window still counts from when it started.')
  }
  // Plan-wide: insurance setting, rules, start, name / note.
  if (stableHash(cur.plan.insurance ?? null) !== stableHash(next.plan.insurance ?? null)) {
    ops.push({ kind: 'insuranceSetting', from: cur.plan.insurance ?? null, to: next.plan.insurance! })
    lines.push(`Insurance: ${insuranceText(cur.plan.insurance)} → ${insuranceText(next.plan.insurance)}.`)
  }
  const oldRules = new Map(cur.spec.rules.map((r) => [r.id, stableHash(r)]))
  const newRules = new Map(next.spec.rules.map((r) => [r.id, stableHash(r)]))
  const added = [...newRules.keys()].filter((k) => !oldRules.has(k))
  const removed = [...oldRules.keys()].filter((k) => !newRules.has(k))
  const changed = [...newRules.keys()].filter((k) => oldRules.has(k) && oldRules.get(k) !== newRules.get(k))
  if (added.length || removed.length || changed.length) {
    ops.push({ kind: 'rules', added, removed, changed })
    lines.push(
      `Rules: ${[added.length ? `+ ${added.join(', ')}` : null, removed.length ? `− ${removed.join(', ')}` : null, changed.length ? `changed ${changed.join(', ')}` : null]
        .filter(Boolean)
        .join(' · ')}.`,
    )
    const fired = [...removed, ...changed].filter((id) => cur.firedRules.includes(id))
    if (fired.length) warnings.push(`Rule${fired.length === 1 ? '' : 's'} ${fired.join(', ')} already fired — what ${fired.length === 1 ? 'it' : 'they'} did stays done.`)
  }
  if (cur.status === 'waiting' && stableHash(cur.spec.start) !== stableHash(next.spec.start)) {
    ops.push({ kind: 'start' })
    lines.push('Start condition changed.')
  }
  const meta = [cur.spec.name !== next.spec.name ? 'name' : null, (cur.spec.note ?? '') !== (next.spec.note ?? '') ? 'note' : null].filter((x): x is string => !!x)
  if (meta.length) {
    ops.push({ kind: 'meta', fields: meta })
    lines.push(`${meta.map((m) => m[0].toUpperCase() + m.slice(1)).join(' and ')} updated.`)
  }
  if (!ops.length) return { ok: false, errors: ['Nothing changes — this plan is the same as the running one.'] }
  return { ok: true, ops, lines, warnings }
}
