/**
 * Telegram trade notifications (in Turkish): the user hears from their workers when something
 * happens at IBKR — fills (entry, dip adds, targets, stops, partial and full closes), orders placed,
 * a rule acting, the worker finishing (net of IBKR's commissions), and problems that need a look.
 *
 * One worker's events within a couple of seconds become ONE message (three lots filling together
 * is one message). Problems go out at once. Sending never holds up the engine: each user has a
 * queue, a failed send is logged and the next message still goes. Plain text only (tgSend never
 * uses parse_mode). Off / rules-off in Settings → Telegram.
 */
import * as db from '../../db'
import { tgSend } from '../telegram'
import { workers, type BandEventData, type FillEventData, type GuardEventData, type RevisionEventData, type WorkerEngineEvent } from './engine'
import { groups, type GroupDeskEvent } from './groups'
import { desk, type TicketDeskEvent } from '../orders/desk'
import { fmtPx, fmtUsd, indicatorText } from './compile'
import { exprText, isExpr, type Action, type BandPlan, type InsuranceSetting, type Operand, type RevisionOp, type Trigger, type WorkerDetail, type WorkerEventKind } from '../../../shared/worker'
import type { TicketRecord, TicketStatus } from '../../../shared/orders'
import type { GroupAction, GroupDetail, GroupTrigger } from '../../../shared/groups'

const QUIET_MS = 2_500 // flush a worker's batch after this much silence…
const MAX_WAIT_MS = 10_000 // …or this long after its first event at the latest
const CLOSE_EXTRA_MS = 2_000 // a finished worker waits a little longer: IBKR's commission reports trail the fills
const PROBLEM_REPEAT_MS = 10 * 60_000

const msg = (e: unknown) => (e instanceof Error ? e.message : String(e))
const signed = (n: number) => (n > 0 ? `+${fmtUsd(n)}` : fmtUsd(n))
const uniq = (xs: string[]) => [...new Set(xs)]

/* ── Turkish text, built from the plan and what IBKR reported ────────── */

const TR_EVENT: Record<WorkerEventKind, string> = {
  activated: 'emirlerini yerleştirdi',
  entryFilled: 'girişini doldurdu',
  tookProfit: 'kâr aldı',
  stoppedOut: 'stop oldu',
  closed: 'bitti',
}

export function trTrigger(t: Trigger, w: Pick<WorkerDetail, 'symbol' | 'spec'>, names: Record<string, string> = {}): string {
  switch (t.on) {
    case 'fill': {
      const n = t.tier
      const what =
        t.what === 'entry' ? (n == null || n === 1 ? 'giriş' : `ek alım ${n - 1}`) : t.what === 'tp' ? (n == null ? 'bir hedef' : `TP${n}`) : n == null ? 'bir stop' : `SL${n}`
      return `${what}${t.complete ? ' tamamen' : ''} doldu`
    }
    case 'price':
      return `${t.instrument?.symbol ?? w.symbol} ${t.op === '>=' ? '≥' : '≤'} ${fmtPx(t.value)}`
    case 'time':
      return `saat ${t.at} ET`
    case 'elapsed':
      return `${t.since === 'entryFilled' ? 'girişten' : t.since === 'tookProfit' ? 'ilk hedeften' : 'başladıktan'} ${t.minutes} dk sonra`
    case 'worker':
      return `“${names[t.workerId] ?? t.workerId}” ${TR_EVENT[t.event]}`
    case 'indicator': {
      const L = indicatorText(t.left, w.spec)
      const R = trOperand(t.right, w)
      if (t.op === 'crossAbove') return `${L}, ${R} üzerine çıktı`
      if (t.op === 'crossBelow') return `${L}, ${R} altına indi`
      return `${L} ${t.op === '>=' ? '≥' : '≤'} ${R}${t.at === 'close' ? ' (kapanışla)' : ''}`
    }
    case 'sessions':
      return `${t.since === 'entryFilled' ? 'girişten' : t.since === 'tookProfit' ? 'ilk hedeften' : 'başladıktan'} ${t.count} seans sonra`
    case 'earnings':
      return `bilançodan ${t.timing === 'before' ? 'önce' : 'sonra'}`
    case 'open':
      return `seans ${t.value != null ? fmtPx(t.value) : `önceki kapanışa göre %${t.pct}`} ${t.op === '<=' ? 'veya altında' : 'veya üstünde'} açıldı`
    case 'daily':
      return `seans içinde ${t.at} ET`
  }
}

const trOperand = (o: Operand, w: Pick<WorkerDetail, 'spec'>) => (typeof o === 'number' ? String(o) : isExpr(o) ? exprText(o) : indicatorText(o, w.spec))

export function trAction(a: Action, side: 'long' | 'short'): string | null {
  switch (a.do) {
    case 'moveStop':
      return a.to === 'breakeven'
        ? 'stop’lar → başabaş (ortalama giriş)'
        : `stop’lar → ${typeof a.to === 'number' ? fmtPx(a.to) : exprText(a.to)}${a.tiers?.length ? ` (${a.tiers.map((t) => `SL${t}`).join(', ')})` : ''}`
    case 'pause':
      return 'worker duraklatıldı (stop ve hedefler IBKR’de duruyor)'
    case 'trail':
      return `stop’lar bundan sonra ${a.usd != null ? fmtUsd(a.usd) : a.pct != null ? `%${a.pct}` : `${a.atr} ATR`} geriden takip ediyor${a.tiers?.length ? ` (${a.tiers.map((t) => `SL${t}`).join(', ')})` : ''}`
    case 'askAI':
      return 'yapay zekâya soruluyor'
    case 'moveTarget':
      return `TP${a.tier} → ${fmtPx(a.to)}`
    case 'cancelEntry':
      return 'dolmamış girişler iptal'
    case 'close':
      return a.auction ? 'pozisyonun tamamı kapanış seansında (MOC) satılıyor' : 'pozisyonun tamamı piyasa emriyle kapatılıyor'
    case 'reduce':
      return `${a.percent != null ? `%${a.percent}` : `${a.shares} hisse`} piyasa emriyle ${side === 'long' ? 'satılıyor' : 'geri alınıyor'}`
    case 'notify':
      return null // the rule's own message goes out separately
  }
}

/** A worker / order at Robinhood says so in its first line; the texts below were written for IBKR. */
const RH_TAG = ' · Robinhood'
export function forBroker(text: string): string {
  if (!text.split('\n', 1)[0].includes(RH_TAG)) return text
  return text
    .replace(/IBKR[’']d[ae]/g, 'Robinhood’da')
    .replace(/IBKR[’']a/g, 'Robinhood’a')
    .replace(/IBKR komisyonu/g, 'Robinhood kesintisi')
    .replace(/\bIBKR\b/g, 'Robinhood')
}
const header = (w: WorkerDetail, emoji: string, suffix = '') =>
  `${emoji} ${w.name} · ${w.symbol}${/^DU/i.test(w.account ?? '') ? ' · paper' : ''}${w.spec.broker === 'robinhood' ? RH_TAG : ''}${suffix ? ` — ${suffix}` : ''}`

/** One line per kind of fill (lots of the same tier merged, volume-weighted price). */
export function fillLines(w: Pick<WorkerDetail, 'symbol' | 'side'>, fills: FillEventData[]): string[] {
  const groups = new Map<string, { verb: string; label: string; shares: number; value: number; lots: Set<number> }>()
  for (const f of fills) {
    const buy = f.side === 'BOT'
    const verb = w.side === 'long' ? (buy ? 'ALINDI' : 'SATILDI') : buy ? 'GERİ ALINDI' : 'AÇIĞA SATILDI'
    const label =
      f.role === 'entry'
        ? f.tier == null || f.tier <= 1
          ? 'giriş'
          : `ek alım ${f.tier - 1}`
        : f.role === 'tp'
          ? `TP${f.tier ?? ''} (hedef)`
          : f.role === 'sl'
            ? `SL${f.tier ?? ''} (stop)`
            : f.lot > 0
              ? 'kısmi kapatma'
              : 'kapanış (piyasa emri)'
    const key = `${verb}|${label}`
    const g = groups.get(key) ?? { verb, label, shares: 0, value: 0, lots: new Set<number>() }
    g.shares += f.shares
    g.value += f.shares * f.price
    if (f.lot > 0) g.lots.add(f.lot)
    groups.set(key, g)
  }
  return [...groups.values()].map(
    (g) => `${g.verb} ${g.shares} ${w.symbol} @ ${fmtPx(g.value / g.shares)} — ${g.label}${g.lots.size > 1 ? ` (${g.lots.size} paket)` : ''}`,
  )
}

/** What is held now: shares, average entry, stops and targets of the open lots, entries still waiting. */
export function stateLine(w: WorkerDetail): string | null {
  const rt = w.runtime
  if (!rt) return null
  const open = rt.lots.reduce((a, x) => a + x.open, 0)
  const pending = rt.lots.filter((x) => !x.entryDone).reduce((a, x) => a + Math.max(0, x.qty - x.entryFilled), 0)
  if (!open) return pending ? `Pozisyon yok · bekleyen giriş ${pending} hisse` : null
  const lots = rt.lots.filter((x) => x.open > 0)
  const stops = uniq(lots.map((x) => (x.stop > 0 ? fmtPx(x.stop) : 'yok')))
  const targets = uniq(lots.filter((x) => x.target != null).map((x) => fmtPx(x.target!)))
  return (
    `Pozisyon ${open}${rt.avgEntry != null ? ` @ ${fmtPx(rt.avgEntry)}` : ''} · stop ${stops.join(' / ')}` +
    (targets.length ? ` · hedef${targets.length > 1 ? 'ler' : ''} ${targets.join(' / ')}` : '') +
    (pending ? ` · bekleyen giriş ${pending} hisse` : '')
  )
}

const trWindow = (b: BandPlan) =>
  b.window.kind === 'sessions' ? `${b.window.count} seans` : b.window.kind === 'until' ? `${b.window.at} ET’ye kadar` : 'sen durdurana kadar'

/** The orders a worker just placed at IBKR (a buy zone: what it is watching). */
export function activatedLines(w: WorkerDetail): string[] {
  const z = w.plan.band
  if (z) {
    const stops = uniq(w.plan.lots.map((l) => (l.noStop ? 'yok (senin seçimin)' : fmtPx(l.sl.stop))))
    const targets = uniq(w.plan.lots.filter((l) => l.tp).map((l) => fmtPx(l.tp!.price)))
    return [
      `Alım bölgesi izleniyor: ${w.side === 'long' ? 'ALIŞ' : 'AÇIĞA SATIŞ'} ${w.plan.quantity} ${w.symbol} · ${fmtPx(z.min)}–${fmtPx(z.max)} · ${trWindow(z)}`,
      `Fiyat bölgeye girince emirler IBKR’a gider${z.invalid != null ? ` · ${fmtPx(z.invalid)} ${w.side === 'long' ? 'altı' : 'üstü'} = tez bozuldu, iptal` : ''}`,
      `Stop ${stops.join(' / ')}${targets.length ? ` · hedef${targets.length > 1 ? 'ler' : ''} ${targets.join(' / ')}` : ''}`,
    ]
  }
  const entries = w.plan.orders.filter((o) => o.role === 'entry')
  const byTier = new Map<number, { qty: number; text: string; lots: number }>()
  for (const o of entries) {
    const px =
      o.orderType === 'MKT'
        ? 'piyasa'
        : o.orderType === 'LMT'
          ? `limit ${fmtPx(o.limitPrice!)}`
          : o.orderType === 'STP'
            ? `stop ${fmtPx(o.stopPrice!)}`
            : `stop ${fmtPx(o.stopPrice!)} limit ${fmtPx(o.limitPrice!)}`
    const t = o.tier ?? 1
    const g = byTier.get(t) ?? { qty: 0, text: px, lots: 0 }
    g.qty += o.qty
    g.lots++
    byTier.set(t, g)
  }
  const verb = w.side === 'long' ? 'ALIŞ' : 'AÇIĞA SATIŞ'
  const lines: string[] = []
  for (const [t, g] of [...byTier.entries()].sort((a, b) => a[0] - b[0]))
    lines.push(`${t === 1 ? `Emirler IBKR'da: ${verb}` : `Ek alım ${t - 1}:`} ${g.qty} ${w.symbol} ${g.text}${g.lots > 1 ? ` · ${g.lots} paket` : ''}`)
  const stops = uniq(w.plan.lots.map((l) => (l.noStop ? 'yok (senin seçimin)' : fmtPx(l.sl.stop))))
  const targets = uniq(w.plan.lots.filter((l) => l.tp).map((l) => fmtPx(l.tp!.price)))
  lines.push(`Stop ${stops.join(' / ')}${targets.length ? ` · hedef${targets.length > 1 ? 'ler' : ''} ${targets.join(' / ')}` : ''}`)
  return lines
}

export function closedLine(w: WorkerDetail): string {
  const rt = w.runtime
  // A buy zone's reason is its own line above.
  if (!rt || w.status === 'cancelled' || rt.entryFilledAt == null) return `Dolum olmadan bitti${w.error && !w.error.startsWith('Buy zone:') ? ` — ${w.error}` : ''}.`
  const fees = rt.commissions ?? 0
  return `Kapandı · net ${signed(rt.realized - fees)} (gerçekleşen ${signed(rt.realized)}${fees > 0 ? ` − IBKR komisyonu ${fmtUsd(fees)}` : ''})`
}

/** Insurance moments: IBKR's adjustment fired ('insurance' / a tier's own 'adjusted'), a lot took profit ('protect'),
 *  or a target stalled near its zone and was lowered ('stall'). */
export interface GuardNote extends GuardEventData {
  kind: 'insurance' | 'adjusted' | 'protect' | 'stall'
}

/** Turkish lines for the moves insurance made. */
export function guardLines(notes: GuardNote[]): string[] {
  const moves = (m: GuardEventData['moved'], what = 'stop') => m.map((x) => `lot ${x.lot} ${what} ${fmtPx(x.from)} → ${fmtPx(x.to)}`).join(', ')
  return notes.map((n) =>
    n.kind === 'stall'
      ? `⏳ Hedefe yakın takıldı: ${n.minutes ?? '?'} işlem dakikasında hedef dolmadı — ${moves(n.moved, 'hedef')} (oradan satılır)`
      : n.kind === 'protect'
        ? `🛡️ Bir lot kâr aldı, diğerleri korumada: ${moves(n.moved)} (komisyon dahil başa baş)`
        : n.kind === 'insurance'
          ? `🛡️ Sigorta devrede: fiyat tetik seviyesine ulaştı (${fmtPx(n.trigger ?? 0)}) — ${moves(n.moved)} (komisyon dahil başa baş, IBKR)`
          : `Ayarlı stop devrede (tetik ${fmtPx(n.trigger ?? 0)}): ${moves(n.moved)}`,
  )
}

/** Where a worker opens in the app (Telegram's "Düzenle" link). */
export const APP_URL = (process.env.PUBLIC_APP_URL || `http://localhost:${process.env.PORT ?? 8787}`).replace(/\/+$/, '')
export const workerLink = (id: string) => `${APP_URL}/w/${id}`

const trInsurance = (i: InsuranceSetting | null) =>
  !i ? 'yok' : !i.on ? `kapalı${i.protectOthers ? ' (diğerlerini koru açık)' : ''}` : `%${i.level} · ${i.basis === 'first' ? 'TP1’e göre' : 'her lot kendi hedefi'}${i.protectOthers ? ' · diğerlerini koru' : ''}`

/** A change card's steps, in Turkish. */
export function revisionLines(ops: RevisionOp[]): string[] {
  return ops.map((op) => {
    switch (op.kind) {
      case 'stop':
        return `Lot ${op.lot} stop ${fmtPx(op.from)} → ${fmtPx(op.to)}`
      case 'target':
        return `Lot ${op.lot} hedef ${fmtPx(op.from)} → ${fmtPx(op.to)}`
      case 'entry':
        return `Lot ${op.lot} giriş ${fmtPx(op.from)} → ${fmtPx(op.to)}`
      case 'insurance':
        return !op.to
          ? `Lot ${op.lot} sigorta adımı kaldırıldı`
          : `Lot ${op.lot} sigorta: ${fmtPx(op.to.trigger)} olursa stop ${fmtPx(op.to.stop)}`
      case 'rebuildExits':
        return `Lot ${op.lot} çıkışları yeniden kuruluyor: stop ${fmtPx(op.stop)}${op.target != null ? ` + hedef ${fmtPx(op.target)}` : ' (hedefsiz)'}`
      case 'rebuildLot':
        return `Lot ${op.lot} emirleri yeniden kuruluyor (henüz alınmadı)`
      case 'replaceAll':
        return op.placed ? 'Henüz alım yok — tüm emirler iptal edilip yeni plan kuruluyor' : 'Henüz başlamadı — yeni plan eskisinin yerini aldı'
      case 'rules':
        return `Kurallar: ${[op.added.length ? `+ ${op.added.join(', ')}` : null, op.removed.length ? `− ${op.removed.join(', ')}` : null, op.changed.length ? `değişen ${op.changed.join(', ')}` : null].filter(Boolean).join(' · ')}`
      case 'start':
        return 'Başlama koşulu değişti'
      case 'insuranceSetting':
        return `Sigorta: ${trInsurance(op.from)} → ${trInsurance(op.to)}`
      case 'meta':
        return op.fields.includes('name') ? 'Adı güncellendi' : 'Notu güncellendi'
      case 'band':
        return op.to ? `Alım bölgesi: ${op.from ? `${fmtPx(op.from.min)}–${fmtPx(op.from.max)} → ` : ''}${fmtPx(op.to.min)}–${fmtPx(op.to.max)} · ${trWindow(op.to)}` : 'Alım bölgesi kaldırıldı (sabit giriş)'
    }
  })
}

/** A buy zone's moments in Turkish (null: nothing to say). */
export function bandLines(w: Pick<WorkerDetail, 'side' | 'symbol'>, notes: BandNote[]): string[] {
  const long = w.side === 'long'
  const out: string[] = []
  for (const n of notes) {
    const zone = `${fmtPx(n.min)}–${fmtPx(n.max)}`
    if (n.kind === 'band-in' && n.tell)
      out.push(`🎯 Fiyat alım bölgesinde (${fmtPx(n.last ?? 0)}): emirler IBKR’da — ${long ? 'ALIŞ' : 'AÇIĞA SATIŞ'} ${n.shares} ${w.symbol} limit ${fmtPx(n.limit ?? 0)} (bölge ${zone})`)
    if (n.kind === 'band-out')
      out.push(
        n.side === 'below'
          ? `↘️ Fiyat alım bölgesinin altında (${fmtPx(n.last ?? 0)} < ${fmtPx(n.min)}) — ${long ? 'almıyorum, bölgeye dönmesini bekliyorum' : 'emir bekliyor, yalnızca bölgede dolar'}`
          : `↗️ Fiyat alım bölgesinin üstünde (${fmtPx(n.last ?? 0)} > ${fmtPx(n.max)}) — ${long ? 'kovalamıyorum, bekliyorum' : 'satmıyorum, bölgeye dönmesini bekliyorum'}`,
      )
    if (n.kind === 'band-skip')
      out.push(
        n.chase != null
          ? `↗️ Fiyat ${fmtPx(n.last ?? 0)} — kovalama sınırına (${fmtPx(n.chase)}) ulaştı: bugün ${long ? 'almıyorum' : 'satmıyorum'}, yarın aynı bölge yeniden kurulur`
          : `⏭️ Bugün ${long ? 'alım' : 'satış'} yok: fiyat ${fmtPx(n.last ?? 0)}, bölgenin ${n.side === 'below' ? 'altında' : 'üstünde'} (${zone}) — yarın yeniden kurulur`,
      )
    if (n.kind === 'band-day')
      out.push(`🌙 Bugün ${long ? 'alım' : 'satış'} olmadı (son ${n.last != null ? fmtPx(n.last) : '—'}, bölge ${zone}) — ${n.left == null ? 'süre açık' : n.left === 0 ? 'süre bitti' : `${n.left} seans kaldı`}`)
    if (n.kind === 'band-end') {
      const px = fmtPx(n.last ?? 0)
      const why =
        n.reason === 'invalid'
          ? `fiyat tez seviyesini geçti (${px}, seviye ${fmtPx(n.invalid ?? 0)})`
          : n.reason === 'below'
            ? `fiyat bölgenin altında kaldı (${px} < ${fmtPx(n.min)})`
            : n.reason === 'above'
              ? `fiyat bölgenin üstüne kaçtı (${px} > ${fmtPx(n.max)})`
              : n.reason === 'expired'
                ? 'alım süresi doldu, bölgede alım olmadı'
                : n.text ?? ''
      out.push(`⛔ Giriş iptal: ${why}`)
    }
  }
  return out
}
export interface BandNote extends BandEventData {
  kind: 'band-in' | 'band-out' | 'band-end' | 'band-skip' | 'band-day'
}

export interface WorkerBatch {
  fills: FillEventData[]
  rules: { ruleId: string; last: number | null }[]
  /** Insurance moments (absent in batches made before insurance). */
  guards?: GuardNote[]
  /** A change the user approved (its version and steps). */
  revision?: RevisionEventData | null
  /** A buy zone's moments. */
  band?: BandNote[]
  activated: boolean
  started: boolean
  closed: boolean
  /** The worker's realized P&L before these fills. */
  realizedBefore: number
}

/** The user stopped it (Stop, the kill switch) — nothing to re-plan. */
const byUser = (w: WorkerDetail) => ['stopped by the user', 'kill switch'].includes(w.runtime?.closeReason ?? '') || w.runtime?.band?.ended?.reason === 'stopped'

/** The Telegram message for one worker's batch of events (null: nothing worth sending). */
export function workerMessage(w: WorkerDetail, b: WorkerBatch, opts: { rules: boolean; names?: Record<string, string> }): string | null {
  const roles = new Set(b.fills.map((f) => (f.role === 'close' && f.lot > 0 ? 'reduce' : f.role)))
  const filled = w.runtime?.entryFilledAt != null
  const emoji = b.closed
    ? filled
      ? '🏁'
      : b.band?.some((n) => n.kind === 'band-end')
        ? '⛔'
        : '⚪'
    : roles.has('sl')
      ? '🔴'
      : roles.has('tp')
        ? '✅'
        : roles.has('close') || roles.has('reduce')
          ? '🔶'
          : roles.has('entry')
            ? '🟢'
            : b.activated
              ? '🚀'
              : b.guards?.length
                ? b.guards.every((g) => g.kind === 'stall')
                  ? '⏳'
                  : '🛡️'
                : b.revision
                  ? '✏️'
                  : b.band?.some((n) => n.kind === 'band-end')
                    ? '⛔'
                    : b.band?.some((n) => n.kind === 'band-in')
                      ? '🎯'
                      : b.band?.some((n) => n.kind === 'band-day')
                        ? '🌙'
                        : b.band?.length
                          ? '👀'
                          : '🔧'
  const body: string[] = []
  if (b.revision) body.push(`Değişiklik onaylandı (v${b.revision.version}), IBKR’de uygulanıyor:`, ...revisionLines(b.revision.ops).map((x) => `• ${x}`))
  if (b.activated) {
    if (b.started) body.push('Başlama koşulu gerçekleşti.')
    body.push(...activatedLines(w))
  }
  body.push(...bandLines(w, b.band ?? []))
  body.push(...fillLines(w, b.fills))
  const realized = w.runtime?.realized ?? 0
  const delta = realized - b.realizedBefore
  if (Math.abs(delta) >= 0.005) body.push(`Bu işlem ${signed(delta)} · toplam gerçekleşen ${signed(realized)}`)
  // Insurance is protection the user chose — always reported, like a fill.
  body.push(...guardLines(b.guards ?? []))
  if (opts.rules)
    for (const r of b.rules) {
      const rule = w.spec.rules.find((x) => x.id === r.ruleId)
      if (!rule) continue
      const acts = rule.then.map((a) => trAction(a, w.side)).filter((x): x is string => !!x)
      if (acts.length) body.push(`Kural ${rule.id} (${trTrigger(rule.when, w, opts.names)}): ${acts.join(' · ')}`)
    }
  if (b.closed) body.push(closedLine(w))
  else if (b.fills.length) {
    const st = stateLine(w)
    if (st) body.push(st)
  }
  if (!body.length) return null
  if (!b.closed && ['waiting', 'working', 'open'].includes(w.status)) body.push(`✏️ Düzenle: ${workerLink(w.id)}`)
  // Ended without buying (a zone, a thesis rule, a rejection): the reason is above — plan it again from here.
  else if (b.closed && w.runtime?.entryFilledAt == null && !byUser(w)) body.push(`🔁 Yeniden planla: ${workerLink(w.id)}`)
  return [header(w, emoji), ...body].join('\n')
}

/* ── chat orders ──────────────────────────────────────────────────────── */

export interface TicketBatch {
  fills: { key: string; side: string; shares: number; price: number }[]
  status: { status: TicketStatus; byUser: boolean; error: string | null } | null
}

/** A chat order's fills and ending. Nothing for an order the user cancelled before it filled. */
export function ticketMessage(t: TicketRecord, b: TicketBatch): string | null {
  const paper = /^DU/i.test(t.account ?? '') ? ' · paper' : t.spec.broker === 'robinhood' ? RH_TAG : ''
  const st = b.status?.status
  if (!b.fills.length && (!st || st === 'filled' || st === 'working' || (st === 'cancelled' && b.status!.byUser))) return null
  const shortOpen = t.spec.action === 'SELL' && t.plan.positionAfter < 0
  const lines: string[] = []
  const byKey = new Map<string, { shares: number; value: number; side: string }>()
  for (const f of b.fills) {
    const g = byKey.get(f.key) ?? { shares: 0, value: 0, side: f.side }
    g.shares += f.shares
    g.value += f.shares * f.price
    byKey.set(f.key, g)
  }
  for (const [key, g] of byKey) {
    const buy = g.side === 'BOT'
    const verb = key === 'O' ? (buy ? 'ALINDI' : shortOpen ? 'AÇIĞA SATILDI' : 'SATILDI') : buy ? (shortOpen ? 'GERİ ALINDI' : 'ALINDI') : 'SATILDI'
    lines.push(`${verb} ${g.shares} ${t.symbol} @ ${fmtPx(g.value / g.shares)}${key === 'O.TP' ? ' — hedef' : key === 'O.SL' ? ' — stop' : ''}`)
  }
  const main = byKey.get('O')
  if (main) {
    const after = t.plan.positionBefore + (t.spec.action === 'BUY' ? main.shares : -main.shares)
    const stop = t.plan.orders.find((o) => o.key === 'O.SL')?.stopPrice
    const target = t.plan.orders.find((o) => o.key === 'O.TP')?.limitPrice
    lines.push(`Pozisyon ${t.plan.positionBefore} → ${after}${stop != null ? ` · stop ${fmtPx(stop)}` : ''}${target != null ? ` · hedef ${fmtPx(target)}` : ''}`)
  }
  // A bracket exit: what it made or lost against the order's own fill price.
  const entryFills = t.fills.filter((f) => f.key === 'O')
  const entryShares = entryFills.reduce((a, f) => a + f.shares, 0)
  const exit = [...byKey.entries()].filter(([k]) => k !== 'O')
  if (exit.length && entryShares) {
    const entryPx = entryFills.reduce((a, f) => a + f.shares * f.price, 0) / entryShares
    const dir = t.spec.action === 'BUY' ? 1 : -1
    const pnl = exit.reduce((a, [, g]) => a + (g.value - g.shares * entryPx) * dir, 0)
    lines.push(`Bu işlem ${signed(pnl)}`)
  }
  if (st === 'partial') {
    const filled = t.fills.filter((f) => f.key === 'O').reduce((a, f) => a + f.shares, 0)
    lines.push(`Kısmen doldu: ${filled}/${t.plan.quantity}, kalanı iptal.`)
  }
  if (st === 'cancelled' && !b.status!.byUser) lines.push('Dolmadan iptal oldu (IBKR).')
  if (st === 'error') lines.push(`IBKR reddetti: ${b.status!.error ?? 'bilinmeyen hata'}`)
  const emoji =
    st === 'error' ? '⚠️' : byKey.has('O.SL') ? '🔴' : byKey.has('O.TP') ? '✅' : main ? (t.spec.action === 'BUY' ? '🟢' : '🔶') : st === 'partial' ? '🟡' : '⚪'
  return [`${emoji} Chat emri · ${t.symbol}${paper} — ${t.summary.headline}`, ...lines].join('\n')
}

/* ── worker groups ───────────────────────────────────────────────────── */

const trGroupTrigger = (t: GroupTrigger, name: (k: string) => string) =>
  t.on === 'pnl' ? `toplam P&L ${t.op === '<=' ? '≤' : '≥'} ${fmtUsd(t.value)}` : `${name(t.member)} ${TR_EVENT[t.event]}`
const trGroupAction = (a: GroupAction, name: (k: string) => string): string | null =>
  a.do === 'closeAll'
    ? 'tüm üyeler kapatılıyor'
    : a.do === 'close'
      ? `${name(a.member)} kapatılıyor`
      : a.do === 'cancelEntries'
        ? a.member
          ? `${name(a.member)} dolmamış girişleri iptal`
          : 'tüm dolmamış girişler iptal'
        : null // notify: the group sends that message itself

/** The group-level moments (its members report their own fills). Null for the ones not worth a message. */
export function groupMessage(g: GroupDetail, e: { kind: string; data?: Record<string, unknown> }, opts: { rules: boolean }): string | null {
  const paper = g.members.every((w) => /^DU/i.test(w.account ?? '')) ? ' · paper' : ''
  const name = (k: string) => `“${g.summary.members.find((m) => m.key === k)?.name ?? k}”`
  const head = (emoji: string) => `${emoji} Grup “${g.name}”${paper}`
  switch (e.kind) {
    case 'oca':
      return `${head('👥')}\nÖnce dolan ${name(String(e.data?.winner))}; diğer üyelerin dolmamış girişleri iptal ediliyor.`
    case 'oca-race':
      return `${head('⚠️')}\n${name(String(e.data?.member))} de aynı anda doldu — iki pozisyon da açık, her biri kendi stop’larıyla.`
    case 'rule': {
      if (!opts.rules) return null
      const r = g.spec.rules.find((x) => x.id === e.data?.ruleId)
      if (!r) return null
      const acts = r.then.map((a) => trGroupAction(a, name)).filter((x): x is string => !!x)
      const pnl = typeof e.data?.pnl === 'number' ? ` (toplam P&L ${signed(e.data.pnl)})` : ''
      return acts.length ? `${head('👥')}\nKural ${r.id} (${trGroupTrigger(r.when, name)}${pnl}): ${acts.join(' · ')}` : null
    }
    case 'ended': {
      if (!e.data?.filled) return `${head('⚪')}\nDolum olmadan bitti.`
      const realized = g.members.reduce((a, w) => a + (w.runtime?.realized ?? 0), 0)
      const fees = g.members.reduce((a, w) => a + (w.runtime?.commissions ?? 0), 0)
      return `${head('🏁')}\nBitti · net ${signed(realized - fees)} (gerçekleşen ${signed(realized)}${fees > 0 ? ` − IBKR komisyonu ${fmtUsd(fees)}` : ''})`
    }
    default:
      return null
  }
}

const PROBLEM_TITLE: Record<string, string> = {
  attention: 'dikkat gerekiyor — kuralları durdurdum',
  'broker-error': 'IBKR bir emri reddetti',
  reprotected: 'stop kaybolmuştu, yeniden kuruldu',
  'modify-failed': 'IBKR bir değişikliği kabul etmedi',
  'cancel-failed': 'iptal gönderilemedi',
  'reduce-failed': 'kısmi kapatma yapılamadı',
  'revision-failed': 'değişiklik uygulanamadı',
}

/* ── the notifier ────────────────────────────────────────────────────── */

interface Batch extends WorkerBatch {
  userId: string
  workerId: string
  first: number
  timer: ReturnType<typeof setTimeout> | null
}

type Sender = (userId: string, text: string) => Promise<void>

const telegramSender: Sender = async (userId, text) => {
  const { token, chatId } = await db.getTelegramConfig(userId)
  if (token && chatId) await tgSend(token, chatId, text)
}

class TradeNotifier {
  private batches = new Map<string, Batch>()
  private tickets = new Map<string, TicketBatch & { userId: string; first: number; timer: ReturnType<typeof setTimeout> | null }>()
  private chains = new Map<string, Promise<void>>()
  private problems = new Map<string, number>()
  private rawSend: Sender = telegramSender
  private send: Sender = (userId, text) => this.rawSend(userId, forBroker(text))
  private quietMs = QUIET_MS
  private maxMs = MAX_WAIT_MS
  private started = false

  start(): void {
    if (this.started) return
    this.started = true
    workers.on('event', (e: WorkerEngineEvent) => this.onEvent(e))
    workers.on('lifecycle', (e: { userId: string; workerId: string; kind: WorkerEventKind }) => {
      if (e.kind === 'closed') this.touch(e.userId, e.workerId, (b) => (b.closed = true))
    })
    desk.on('event', (e: TicketDeskEvent) => this.onTicket(e))
    groups.on('event', (e: GroupDeskEvent) => this.onGroup(e))
  }

  private onTicket(e: TicketDeskEvent): void {
    let b = this.tickets.get(e.ticketId)
    if (!b) {
      b = { userId: e.userId, fills: [], status: null, first: Date.now(), timer: null }
      this.tickets.set(e.ticketId, b)
    }
    if (e.kind === 'fill') b.fills.push(e.data as TicketBatch['fills'][number])
    else b.status = e.data as NonNullable<TicketBatch['status']>
    if (b.timer) clearTimeout(b.timer)
    const wait = Math.max(0, Math.min(this.quietMs, b.first + this.maxMs - Date.now()))
    b.timer = setTimeout(() => {
      const x = this.tickets.get(e.ticketId)
      if (!x) return
      this.tickets.delete(e.ticketId)
      this.queue(x.userId, async () => {
        if ((await db.getSettings(x.userId)).tradeNotify === false) return
        const t = await desk.detail(x.userId, e.ticketId)
        const text = t ? ticketMessage(t, x) : null
        if (text) await this.send(x.userId, text)
      })
    }, wait)
    b.timer.unref?.()
  }

  private onGroup(e: GroupDeskEvent): void {
    if (!['oca', 'oca-race', 'rule', 'ended'].includes(e.kind)) return
    this.queue(e.userId, async () => {
      const s = await db.getSettings(e.userId)
      if (s.tradeNotify === false) return
      const g = await groups.detail(e.userId, e.groupId)
      const text = g ? groupMessage(g, e, { rules: s.tradeNotifyRules !== false }) : null
      if (text) await this.send(e.userId, text)
    })
  }

  /** Tests: capture messages instead of calling Telegram, and batch faster. */
  __setTransport(o: { send?: Sender; quietMs?: number; maxMs?: number }): void {
    if (o.send) this.rawSend = o.send
    if (o.quietMs != null) this.quietMs = o.quietMs
    if (o.maxMs != null) this.maxMs = o.maxMs
  }

  private onEvent(e: WorkerEngineEvent): void {
    const d = e.data as Record<string, unknown> | undefined
    switch (e.kind) {
      case 'fill':
        return this.touch(e.userId, e.workerId, (b) => b.fills.push(e.data as FillEventData))
      case 'rule':
        return this.touch(e.userId, e.workerId, (b) => b.rules.push({ ruleId: String(d?.ruleId ?? ''), last: (d?.last as number | null) ?? null }))
      case 'activated':
        return this.touch(e.userId, e.workerId, (b) => (b.activated = true))
      case 'start':
        return this.touch(e.userId, e.workerId, (b) => (b.started = true))
      case 'revision':
        return this.touch(e.userId, e.workerId, (b) => (b.revision = e.data as RevisionEventData))
      case 'insurance':
      case 'adjusted':
      case 'protect':
      case 'stall':
        return this.touch(e.userId, e.workerId, (b) => (b.guards ??= []).push({ kind: e.kind as GuardNote['kind'], ...(e.data as GuardEventData) }))
      case 'band-in':
        if (!(e.data as BandEventData)?.tell) return
      // falls through
      case 'band-out':
      case 'band-end':
      case 'band-skip':
      case 'band-day':
        return this.touch(e.userId, e.workerId, (b) => (b.band ??= []).push({ kind: e.kind as BandNote['kind'], ...(e.data as BandEventData) }))
      case 'pause':
        return this.paused(e)
      case 'halt':
      case 'halt-end':
        return this.haltNote(e)
      case 'proposal':
        return this.proposal(e)
      default:
        if (PROBLEM_TITLE[e.kind]) this.problem(e)
    }
  }

  private touch(userId: string, workerId: string, apply: (b: Batch) => void): void {
    let b = this.batches.get(workerId)
    if (!b) {
      // Captured before the engine applies the fill: the message shows what THIS batch realized.
      b = { userId, workerId, fills: [], rules: [], guards: [], activated: false, started: false, closed: false, realizedBefore: workers.liveState(workerId)?.realized ?? 0, first: Date.now(), timer: null }
      this.batches.set(workerId, b)
    }
    apply(b)
    if (b.timer) clearTimeout(b.timer)
    const wait = Math.max(0, Math.min(this.quietMs + (b.closed ? CLOSE_EXTRA_MS : 0), b.first + this.maxMs - Date.now()))
    b.timer = setTimeout(() => this.flush(workerId), wait)
    b.timer.unref?.()
  }

  private flush(workerId: string): void {
    const b = this.batches.get(workerId)
    if (!b) return
    this.batches.delete(workerId)
    this.queue(b.userId, async () => {
      const s = await db.getSettings(b.userId)
      if (s.tradeNotify === false) return
      const w = await workers.detail(b.userId, workerId)
      if (!w) return
      const names: Record<string, string> = {}
      for (const r of b.rules) {
        const t = w.spec.rules.find((x) => x.id === r.ruleId)?.when
        if (t?.on === 'worker') names[t.workerId] = (await workers.detail(b.userId, t.workerId))?.name ?? t.workerId
      }
      const text = workerMessage(w, b, { rules: s.tradeNotifyRules !== false, names })
      if (text) await this.send(b.userId, text)
    })
  }

  /** A rule wants a change approved first (moveStop confirm): the card's link, at once. */
  private proposal(e: WorkerEngineEvent): void {
    const d = (e.data ?? {}) as { cardId?: string; lines?: string[] }
    if (!d.cardId) return
    this.queue(e.userId, async () => {
      if ((await db.getSettings(e.userId)).tradeNotify === false) return
      const w = await workers.detail(e.userId, e.workerId)
      if (!w) return
      await this.send(
        e.userId,
        `${header(w, '✏️', 'onayını bekleyen değişiklik')}\n${e.message}${d.lines?.length ? `\n${d.lines.map((x) => `• ${x}`).join('\n')}` : ''}\nOnayla ya da reddet: ${workerLink(d.cardId!)}`,
      )
    })
  }

  /** A trading halt in the worker's stock started or ended. */
  private haltNote(e: WorkerEngineEvent): void {
    this.queue(e.userId, async () => {
      if ((await db.getSettings(e.userId)).tradeNotify === false) return
      const w = await workers.detail(e.userId, e.workerId)
      if (!w) return
      await this.send(
        e.userId,
        e.kind === 'halt'
          ? `${header(w, '⛔', 'işlem durduruldu (halt)')}\nYeni alım ve piyasa emri yok; IBKR’deki stop’lar halt sırasında tetiklenmez. Açılınca bir dakika bekleyip devam ediyorum.`
          : `${header(w, '▶️', 'işlem yeniden başladı')}\nPiyasa emirleri açılıştan bir dakika sonra gider.`,
      )
    })
  }

  /** A checkpoint paused the worker: say so at once, with the way back. */
  private paused(e: WorkerEngineEvent): void {
    this.queue(e.userId, async () => {
      if ((await db.getSettings(e.userId)).tradeNotify === false) return
      const w = await workers.detail(e.userId, e.workerId)
      if (!w) return
      await this.send(
        e.userId,
        `${header(w, '⏸️', (e.data as { band?: boolean } | undefined)?.band ? 'alım bölgesi duraklatıldı — konuşalım' : 'kontrol noktası, worker duraklatıldı')}\n${e.message}\nKurallar ve yeni alımlar durdu; stop ve hedefler IBKR’de çalışmaya devam ediyor.\n▶️ Devam et ya da değiştir: ${workerLink(w.id)}`,
      )
    })
  }

  private problem(e: WorkerEngineEvent): void {
    const key = `${e.workerId}|${e.kind}|${e.message}`
    const seen = this.problems.get(key)
    if (seen && Date.now() - seen < PROBLEM_REPEAT_MS) return
    this.problems.set(key, Date.now())
    if (this.problems.size > 500) this.problems.delete(this.problems.keys().next().value!)
    this.queue(e.userId, async () => {
      if ((await db.getSettings(e.userId)).tradeNotify === false) return
      const w = await workers.detail(e.userId, e.workerId)
      if (w) await this.send(e.userId, `${header(w, '⚠️', PROBLEM_TITLE[e.kind])}\n${e.message}`)
    })
  }

  /** Messages of one user go out in order; a failure is logged and the next one still goes. */
  private queue(userId: string, fn: () => Promise<void>): void {
    const next = (this.chains.get(userId) ?? Promise.resolve()).then(fn).catch((err) => console.warn(`[trade-notify] ${userId}: ${msg(err)}`))
    this.chains.set(userId, next)
  }
}

export const tradeNotify = new TradeNotifier()
