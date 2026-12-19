/**
 * The trade journal, built by code from what IBKR reported: every worker (and every bracket chat
 * order) that bought something becomes a trade — its result after IBKR's commissions, why each
 * lot's shares left (target, stall, stop, a raised stop, a partial or full close, the user), the
 * plan it ran and the moments that shaped it. Pure functions: the route feeds them the records.
 */
import type { ExitKind, JournalExit, JournalLot, JournalStats, JournalTrade } from '../../../shared/journal'
import type { TicketRecord } from '../../../shared/orders'
import type { WorkerDetail } from '../../../shared/worker'
import { fmtPx } from './compile'

const r2 = (n: number) => Math.round(n * 100) / 100
const vwap = (xs: { shares: number; price: number }[]) => {
  const q = xs.reduce((a, x) => a + x.shares, 0)
  return q ? xs.reduce((a, x) => a + x.shares * x.price, 0) / q : null
}

/** The events that explain a trade's exits, oldest first. */
const NOTE_KINDS = new Set(['rule', 'insurance', 'adjusted', 'protect', 'stall', 'band-end', 'revision', 'pause', 'reduce-order', 'close-order', 'halt'])

export function tradeFromWorker(w: WorkerDetail): JournalTrade | null {
  if (w.revises) return null
  const entries = w.fills.filter((f) => f.role === 'entry')
  if (!entries.length) return null
  const long = w.side === 'long'
  const dir = long ? 1 : -1
  const reason = w.runtime?.closeReason ?? null
  const byUser = reason === 'stopped by the user' || reason === 'kill switch'
  // Lots whose target the stall insurance lowered before it filled.
  const stalled = new Set<number>()
  for (const e of w.events)
    if (e.kind === 'stall') for (const m of ((e.data as { moved?: { lot: number }[] } | null)?.moved ?? [])) stalled.add(m.lot)
  const lots: JournalLot[] = []
  for (const pl of w.plan.lots) {
    const ent = entries.filter((f) => f.lot === pl.lot)
    const qty = ent.reduce((a, f) => a + f.shares, 0)
    if (!qty) continue
    const entry = vwap(ent)!
    const exits: JournalExit[] = []
    for (const f of w.fills.filter((x) => x.lot === pl.lot && x.role !== 'entry').sort((a, b) => a.at - b.at)) {
      let kind: ExitKind
      if (f.role === 'tp') kind = stalled.has(pl.lot) ? 'stall' : 'target'
      else if (f.role === 'sl') kind = (long ? f.price > pl.sl.stop + 0.005 : f.price < pl.sl.stop - 0.005) ? 'raisedStop' : 'stop'
      else kind = 'reduce'
      exits.push({ kind, shares: f.shares, price: f.price, at: f.at })
    }
    lots.push({ lot: pl.lot, qty, entry, exits, stop: pl.sl.stop, target: pl.tp?.price ?? null })
  }
  // A full close (lot 0) is spread over the lots still holding shares, in lot order.
  for (const f of w.fills.filter((x) => x.role === 'close' && !x.lot).sort((a, b) => a.at - b.at)) {
    let left = f.shares
    for (const l of lots) {
      const held = l.qty - l.exits.reduce((a, x) => a + x.shares, 0)
      const take = Math.min(held, left)
      if (take <= 0) continue
      l.exits.push({ kind: byUser ? 'manual' : 'close', shares: take, price: f.price, at: f.at })
      left -= take
      if (!left) break
    }
  }
  const allExits = lots.flatMap((l) => l.exits)
  const shares = lots.reduce((a, l) => a + l.qty, 0)
  const cost = lots.reduce((a, l) => a + l.qty * l.entry, 0)
  const gross = r2(lots.reduce((a, l) => a + l.exits.reduce((b, x) => b + dir * (x.price - l.entry) * x.shares, 0), 0))
  const fees = r2(w.runtime?.commissions ?? 0)
  const held = shares - allExits.reduce((a, x) => a + x.shares, 0)
  const closed = held <= 0 && ['done', 'cancelled'].includes(w.status)
  const net = r2(gross - fees)
  const risk = w.summary.maxLossNet ?? w.summary.maxLoss ?? null
  const ins = w.plan.insurance
  const insText = !ins
    ? 'none'
    : [ins.on ? `break-even ${ins.level}%` : null, ins.stall?.on ? 'stall exit' : null, ins.protectOthers ? 'protect others' : null].filter(Boolean).join(' + ') || 'none'
  const z = w.plan.band
  return {
    id: w.id,
    source: 'worker',
    name: w.name,
    symbol: w.symbol,
    side: w.side,
    status: w.status,
    openedAt: Math.min(...entries.map((f) => f.at)),
    closedAt: closed && allExits.length ? Math.max(...allExits.map((x) => x.at)) : null,
    shares,
    avgEntry: r2(cost / shares),
    avgExit: allExits.length ? r2(vwap(allExits)!) : null,
    gross,
    fees,
    net,
    risk: risk != null && risk > 0 ? r2(risk) : null,
    r: closed && risk != null && risk > 0 ? Math.round((net / risk) * 100) / 100 : null,
    returnPct: cost ? Math.round((net / cost) * 10_000) / 100 : 0,
    lots,
    plan: {
      stops: w.spec.stopLosses.map((s) => s.price),
      targets: w.spec.takeProfits.map((t) => t.price),
      insurance: insText,
      zone: z ? `${fmtPx(z.min)}–${fmtPx(z.max)}` : null,
      rules: w.summary.rulesText.map((x) => x.text),
    },
    exitNotes: w.events
      .filter((e) => NOTE_KINDS.has(e.kind))
      .sort((a, b) => a.at - b.at)
      .map((e) => e.message)
      .slice(-12),
  }
}

/** A bracket chat order that bought (or sold short) and exited through its stop or target. */
export function tradeFromTicket(t: TicketRecord): JournalTrade | null {
  const opening = t.spec.action === 'BUY' || t.plan.positionAfter < 0
  const entries = t.fills.filter((f) => f.key === 'O')
  if (!opening || !entries.length) return null
  const long = t.spec.action === 'BUY'
  const dir = long ? 1 : -1
  const qty = entries.reduce((a, f) => a + f.shares, 0)
  const entry = vwap(entries)!
  const stop = t.plan.orders.find((o) => o.key === 'O.SL')?.stopPrice ?? null
  const target = t.plan.orders.find((o) => o.key === 'O.TP')?.limitPrice ?? null
  if (stop == null && target == null) return null // a plain order: its exit is another order — not a round trip here
  const exits: JournalExit[] = t.fills
    .filter((f) => f.key !== 'O')
    .map((f) => ({ kind: f.key === 'O.TP' ? ('target' as const) : ('stop' as const), shares: f.shares, price: f.price, at: f.at }))
  const gross = r2(exits.reduce((a, x) => a + dir * (x.price - entry) * x.shares, 0))
  const fees = r2(t.fills.reduce((a, f) => a + (f.commission ?? 0), 0))
  const held = qty - exits.reduce((a, x) => a + x.shares, 0)
  const net = r2(gross - fees)
  const risk = stop != null ? r2(qty * Math.abs(entry - stop)) : null
  return {
    id: t.id,
    source: 'order',
    name: t.summary.headline,
    symbol: t.symbol,
    side: long ? 'long' : 'short',
    status: t.status,
    openedAt: Math.min(...entries.map((f) => f.at)),
    closedAt: held <= 0 && exits.length ? Math.max(...exits.map((x) => x.at)) : null,
    shares: qty,
    avgEntry: r2(entry),
    avgExit: exits.length ? r2(vwap(exits)!) : null,
    gross,
    fees,
    net,
    risk,
    r: held <= 0 && risk ? Math.round((net / risk) * 100) / 100 : null,
    returnPct: Math.round((net / (qty * entry)) * 10_000) / 100,
    lots: [{ lot: 1, qty, entry, exits, stop: stop ?? 0, target }],
    plan: { stops: stop != null ? [stop] : [], targets: target != null ? [target] : [], insurance: 'none', zone: null, rules: [] },
    exitNotes: [],
  }
}

export function journalStats(trades: JournalTrade[]): JournalStats {
  const closed = trades.filter((t) => t.closedAt != null)
  const wins = closed.filter((t) => t.net > 0).length
  const rs = closed.map((t) => t.r).filter((x): x is number => x != null)
  const byExit: JournalStats['byExit'] = {}
  for (const t of trades)
    for (const l of t.lots) {
      for (const x of l.exits) byExit[x.kind] = (byExit[x.kind] ?? 0) + x.shares
      const open = l.qty - l.exits.reduce((a, x) => a + x.shares, 0)
      if (open > 0) byExit.open = (byExit.open ?? 0) + open
    }
  const nets = closed.map((t) => t.net)
  return {
    trades: trades.length,
    closed: closed.length,
    wins,
    winRate: closed.length ? Math.round((wins / closed.length) * 100) / 100 : null,
    net: r2(closed.reduce((a, t) => a + t.net, 0)),
    avgNet: closed.length ? r2(nets.reduce((a, b) => a + b, 0) / closed.length) : null,
    avgR: rs.length ? Math.round((rs.reduce((a, b) => a + b, 0) / rs.length) * 100) / 100 : null,
    best: nets.length ? Math.max(...nets) : null,
    worst: nets.length ? Math.min(...nets) : null,
    byExit,
  }
}
