/**
 * Ticket compiler — pure and deterministic. Turns a chat order spec into the exact IBKR order(s)
 * and the card's text, from the live position: a plain sell never touches shares a worker holds,
 * a sell past zero is a short only when the user explicitly asked for one, and a bracket only
 * protects an order that opens a position.
 */
import { TicketSpecSchema, type TicketOrder, type TicketPlan, type TicketSpec, type TicketSummary } from '../../../shared/orders'
import { etToEpoch, fmtPx, fmtUsd, stableHash } from '../workers/compile'
import { COMMISSION_PLAN_LABEL, orderFee, type CommissionPlan } from '../../../shared/fees'

export interface TicketContext {
  /** Last price of the stock (needed for MKT / MOC / TRAIL orders and notional sizing). */
  quote: number | null
  /** Signed IBKR position (+ long, − short). */
  position: number
  /** Signed shares of that position held by running workers — never sold by a ticket. */
  workerShares: number
  /** Shares of that position that belong to the user's copies (their sub-accounts) — never sold by a ticket either. */
  copyShares?: number
  /** Running workers on this stock: a ticket never takes the position across zero beside them. */
  workersOnSymbol: number
  /** The user's message explicitly asked to short (açığa sat / short). */
  shortAllowed: boolean
  /** The user's IBKR Pro plan for fee estimates (Settings); Fixed when unset. */
  commissionPlan?: CommissionPlan
  /** The broker takes fractional shares on a plain market order (Robinhood, regular hours). */
  fractional?: boolean
  now?: number
}

export type TicketCompile = { ok: true; spec: TicketSpec; plan: TicketPlan; summary: TicketSummary } | { ok: false; errors: string[] }

const zodErrors = (issues: { path: (string | number)[]; message: string }[]) =>
  issues.slice(0, 20).map((i) => `${i.path.length ? i.path.join('.') + ': ' : ''}${i.message}`)

const tickScale = (p: number) => (p >= 1 ? 100 : 10_000)
const offTick = (p: number) => Math.abs(p * tickScale(p) - Math.round(p * tickScale(p))) > 1e-6
const toTick = (p: number) => Math.round(p * tickScale(p)) / tickScale(p)

export function compileTicket(input: unknown, ctx: TicketContext): TicketCompile {
  const parsed = TicketSpecSchema.safeParse(input)
  if (!parsed.success) return { ok: false, errors: zodErrors(parsed.error.issues) }
  const s = parsed.data
  const errors: string[] = []
  const warnings: string[] = []
  const now = ctx.now ?? Date.now()
  const buy = s.action === 'BUY'
  const t = s.orderType

  /* price fields per order type */
  const has = {
    limit: s.limitPrice != null,
    stop: s.stopPrice != null,
    trigger: s.triggerPrice != null,
    trail: s.trail != null,
    offset: s.limitOffset != null,
  }
  const need = (ok: boolean, what: string) => ok || errors.push(`${t} needs ${what}`)
  const forbid = (present: boolean, what: string) => present && errors.push(`${t} takes no ${what}`)
  switch (t) {
    case 'MKT':
    case 'MOC':
      forbid(has.limit, 'limitPrice')
      forbid(has.stop, 'stopPrice')
      forbid(has.trigger, 'triggerPrice')
      break
    case 'LMT':
    case 'LOC':
      need(has.limit, 'limitPrice')
      forbid(has.stop, 'stopPrice')
      forbid(has.trigger, 'triggerPrice')
      break
    case 'STP':
      need(has.stop, 'stopPrice')
      forbid(has.limit, 'limitPrice (use STP LMT)')
      forbid(has.trigger, 'triggerPrice')
      break
    case 'STP LMT':
      need(has.stop, 'stopPrice')
      need(has.limit, 'limitPrice')
      forbid(has.trigger, 'triggerPrice')
      if (has.stop && has.limit && (buy ? s.limitPrice! < s.stopPrice! : s.limitPrice! > s.stopPrice!))
        errors.push(`STP LMT: a ${buy ? 'buy' : 'sell'} stop-limit needs its limit ${buy ? 'at or above' : 'at or below'} the stop`)
      break
    case 'TRAIL':
    case 'TRAIL LIMIT':
      need(has.trail && (s.trail!.amount != null) !== (s.trail!.percent != null), 'trail: exactly one of amount or percent')
      forbid(has.limit, 'limitPrice (TRAIL LIMIT uses limitOffset)')
      forbid(has.trigger, 'triggerPrice')
      if (t === 'TRAIL LIMIT') need(has.offset, 'limitOffset')
      break
    case 'MIT':
      need(has.trigger, 'triggerPrice')
      forbid(has.limit, 'limitPrice (use LIT)')
      forbid(has.stop, 'stopPrice')
      break
    case 'LIT':
      need(has.trigger, 'triggerPrice')
      need(has.limit, 'limitPrice')
      forbid(has.stop, 'stopPrice')
      break
  }
  if (t !== 'TRAIL' && t !== 'TRAIL LIMIT') forbid(has.trail, 'trail')
  if (t !== 'TRAIL LIMIT') forbid(has.offset, 'limitOffset')

  /* time in force, sessions, algo */
  if (s.tif === 'IOC' && t !== 'MKT' && t !== 'LMT') errors.push('IOC works with MKT or LMT orders')
  if (s.tif === 'OPG' && t !== 'MKT' && t !== 'LMT') errors.push('OPG (at the open) works with MKT or LMT orders')
  if ((t === 'MOC' || t === 'LOC') && s.tif !== 'DAY') errors.push(`${t} is a day order (tif DAY)`)
  if (s.tif === 'GTD') {
    if (!s.goodTill) errors.push('GTD needs goodTill')
    else if (etToEpoch(s.goodTill) <= now) errors.push(`goodTill ${s.goodTill} ET is in the past`)
  } else if (s.goodTill) errors.push('goodTill is only valid with tif GTD')
  if (s.outsideRth && !['LMT', 'STP LMT'].includes(t)) errors.push('outside regular hours IBKR accepts limit orders only (LMT / STP LMT)')
  if (s.outsideRth && (s.tif === 'OPG' || s.tif === 'IOC')) errors.push(`${s.tif} cannot run outside regular hours`)
  if (s.adaptive) {
    if (t !== 'MKT' && t !== 'LMT') errors.push('the Adaptive algo works with MKT or LMT orders')
    if (s.tif !== 'DAY') errors.push('the Adaptive algo is a day order (tif DAY)')
    if (s.outsideRth) errors.push('the Adaptive algo runs in regular hours only')
  }
  for (const [label, p] of [
    ['limitPrice', s.limitPrice],
    ['stopPrice', s.stopPrice],
    ['triggerPrice', s.triggerPrice],
    ['limitOffset', s.limitOffset],
    ['trail.amount', s.trail?.amount],
    ['bracket.stopLoss', s.bracket?.stopLoss],
    ['bracket.takeProfit', s.bracket?.takeProfit],
  ] as const)
    if (p != null && offTick(p)) errors.push(`${label}: ${p} is not a valid price increment (${p >= 1 ? '0.01' : '0.0001'})`)
  if (s.short && buy) errors.push('short is for a SELL')
  if (errors.length) return { ok: false, errors }

  /* reference price: the order's own worst price, or the live quote */
  const quoteRef = ctx.quote != null && ctx.quote > 0 ? ctx.quote : null
  const own =
    t === 'LMT' || t === 'LOC' || t === 'LIT' || t === 'STP LMT' ? s.limitPrice! : t === 'STP' ? s.stopPrice! : t === 'MIT' ? s.triggerPrice! : null
  const ref = own ?? quoteRef
  if (ref == null) return { ok: false, errors: [`${t} needs a live quote to size and price the order — IBKR sent none`] }

  /* quantity from the live position */
  const copyShares = Math.max(0, ctx.copyShares ?? 0)
  const withCopies = copyShares > 0 ? ` (${copyShares} belong to your copies — sell those from the copy)` : ''
  const nonWorker = ctx.position - ctx.workerShares - copyShares // what tickets may touch
  const sellable = Math.max(0, nonWorker)
  const coverable = Math.max(0, -nonWorker)
  const q = s.quantity
  let qty = 0
  let quantityText = ''
  // A fraction of a share: only as a plain market order in regular hours, where the broker takes one.
  const frac = !!ctx.fractional && t === 'MKT' && !s.outsideRth && !s.bracket
  const size = (n: number) => (frac ? Math.floor(n * 1e6 + 1e-6) / 1e6 : Math.floor(n + 1e-9))
  if (q.kind === 'shares') {
    qty = q.shares
    quantityText = `${qty} share${qty === 1 ? '' : 's'}`
    if (!Number.isInteger(qty) && !frac)
      errors.push(ctx.fractional ? 'a fraction of a share can only be a plain market order in regular hours (no stop, target or limit)' : 'whole shares only — this broker’s API takes no fractional shares')
  } else if (q.kind === 'notional') {
    qty = size(q.usd / ref)
    quantityText = `${fmtUsd(q.usd)} at ${fmtPx(ref)} → ${qty} share${qty === 1 ? '' : 's'}`
  } else if (q.kind === 'all') {
    qty = size(buy ? coverable : sellable)
    quantityText = buy ? `the whole short (${qty})` : `all ${qty} sellable share${qty === 1 ? '' : 's'}`
    if (!frac && !buy && sellable - qty > 1e-9 && qty >= 1) quantityText += ` (the ${Math.round((sellable - qty) * 1e6) / 1e6} fractional share stays — a market order can sell it)`
    if (!qty) errors.push(buy ? `there is no ${s.symbol} short to cover — say how many shares to buy` : `no sellable ${s.symbol} shares${ctx.workerShares > 0 ? ` (the ${ctx.workerShares} held are managed by a worker)` : ''}${withCopies}`)
  } else {
    const base = buy ? coverable : sellable
    qty = size((base * q.pct) / 100)
    quantityText = `${q.pct}% of ${base} ${buy ? 'short' : 'sellable'} → ${qty}`
    if (!base) errors.push(buy ? `there is no ${s.symbol} short to cover` : `no sellable ${s.symbol} shares`)
  }
  if (!errors.length && (frac ? qty <= 0 : qty < 1)) errors.push(`the quantity resolves to 0 shares (${quantityText})${ctx.fractional && !frac ? ' — less than one share can only be a plain market order' : ''}`)
  // A fraction of a share is a day order at the broker, whatever duration was asked.
  const fracDay = frac && !Number.isInteger(qty) && s.tif !== 'DAY'
  const tif = fracDay ? 'DAY' : s.tif
  if (qty > 100_000) errors.push(`${qty} shares exceeds the 100,000-share limit`)
  if (errors.length) return { ok: false, errors }

  const after = ctx.position + (buy ? qty : -qty)
  // Selling past the shares a ticket may touch opens a short — only on the user's explicit word.
  if (!buy && qty > sellable + 1e-9) {
    const excess = qty - sellable
    const held = `You can sell ${sellable} ${s.symbol}${ctx.workerShares > 0 ? ` (${ctx.workerShares} more are managed by a worker and stay with it)` : ''}${withCopies}`
    if (!(s.short && ctx.shortAllowed))
      return { ok: false, errors: [`${held} — selling ${qty} would open a short of ${excess}. To short, the user must say so explicitly (e.g. “açığa sat”).`] }
    if (ctx.workersOnSymbol > 0) return { ok: false, errors: [`${held} — a worker trades ${s.symbol}, so no short is opened beside it.`] }
  }
  if (buy && nonWorker < 0 && qty > coverable && ctx.workersOnSymbol > 0)
    return { ok: false, errors: [`Buying ${qty} would take the ${s.symbol} short past zero while a worker trades it — buy at most ${coverable}.`] }

  /* bracket: protection for an order that opens a position */
  const opensLong = buy && nonWorker >= 0
  const opensShort = !buy && s.short && qty > sellable && sellable === 0
  const br = s.bracket && (s.bracket.stopLoss != null || s.bracket.takeProfit != null) ? s.bracket : null
  let maxLoss: number | null = null
  if (br) {
    if (!opensLong && !opensShort) return { ok: false, errors: ['a stop / target protects a NEW position — this order closes shares (use a STP or LMT sell instead)'] }
    if (t === 'MOC' || t === 'LOC' || s.tif === 'IOC' || s.tif === 'OPG')
      return { ok: false, errors: ['a stop / target cannot attach to an auction (MOC / LOC / OPG) or IOC order'] }
    const long = opensLong
    if (br.stopLoss != null && (long ? br.stopLoss >= ref : br.stopLoss <= ref))
      errors.push(`bracket.stopLoss ${fmtPx(br.stopLoss)} must be ${long ? 'below' : 'above'} the order price ${fmtPx(ref)}`)
    if (br.takeProfit != null && (long ? br.takeProfit <= ref : br.takeProfit >= ref))
      errors.push(`bracket.takeProfit ${fmtPx(br.takeProfit)} must be ${long ? 'above' : 'below'} the order price ${fmtPx(ref)}`)
    if (errors.length) return { ok: false, errors }
    if (br.stopLoss != null) maxLoss = Math.round(qty * Math.abs(ref - br.stopLoss) * 100) / 100
  }

  // IBKR refuses a TRAIL LIMIT without a starting stop (paper-verified): derive it from the last price and show it.
  let trailStop = s.stopPrice ?? null
  if (t === 'TRAIL LIMIT' && trailStop == null) {
    if (quoteRef == null) return { ok: false, errors: ['TRAIL LIMIT needs stopPrice (the starting trailing stop) — IBKR sent no quote to derive it from'] }
    const d = s.trail!.amount ?? (quoteRef * s.trail!.percent!) / 100
    trailStop = toTick(buy ? quoteRef + d : quoteRef - d)
    warnings.push(`IBKR needs a starting stop for a trailing limit: ${fmtPx(trailStop)} (last price ${fmtPx(quoteRef)} ${buy ? '+' : '−'} the trail); from there it follows the price.`)
  }

  /* exact orders */
  const main: TicketOrder = {
    key: 'O',
    action: s.action,
    orderType: t,
    qty,
    limitPrice: s.limitPrice ?? null,
    stopPrice: t === 'TRAIL LIMIT' ? trailStop : s.stopPrice ?? null,
    triggerPrice: s.triggerPrice ?? null,
    trailAmount: s.trail?.amount ?? null,
    trailPercent: s.trail?.percent ?? null,
    limitOffset: s.limitOffset ?? null,
    tif,
    goodTill: s.goodTill ?? null,
    outsideRth: s.outsideRth,
    adaptive: s.adaptive ?? null,
    parentKey: null,
  }
  const exit = buy ? 'SELL' : 'BUY'
  const child = (key: 'O.TP' | 'O.SL', orderType: 'LMT' | 'STP', price: number): TicketOrder => ({
    ...main,
    key,
    action: exit,
    orderType,
    limitPrice: orderType === 'LMT' ? price : null,
    stopPrice: orderType === 'STP' ? price : null,
    triggerPrice: null,
    trailAmount: null,
    trailPercent: null,
    limitOffset: null,
    tif: 'GTC',
    goodTill: null,
    outsideRth: false,
    adaptive: null,
    parentKey: 'O',
  })
  const orders: TicketOrder[] = [main]
  if (br?.takeProfit != null) orders.push(child('O.TP', 'LMT', br.takeProfit))
  if (br?.stopLoss != null) orders.push(child('O.SL', 'STP', br.stopLoss))

  const plan: TicketPlan = {
    symbol: s.symbol,
    quantity: qty,
    refPrice: ref,
    refSource: own != null ? 'order' : 'quote',
    positionBefore: ctx.position,
    positionAfter: after,
    workerShares: ctx.workerShares,
    orders,
  }

  /* card text */
  const typeText = orderTypeText(main)
  const tifText = { DAY: 'day', GTC: 'GTC', GTD: `until ${s.goodTill} ET`, IOC: 'IOC — fill now or cancel', OPG: 'at the open' }[tif]
  if (fracDay) warnings.push('A fraction of a share can only be a day order — sent as a day order instead of ' + (s.tif === 'GTD' ? 'good-till-date' : s.tif) + '.')
  const signed = (n: number) => (n > 0 ? `+${n}` : String(n))
  const positionText =
    `${s.symbol} position ${signed(ctx.position)} → ${signed(after)}` +
    (ctx.workerShares ? ` (${Math.abs(ctx.workerShares)} of it held by workers — untouched)` : '')
  if (t === 'MKT') warnings.push('A market order fills at the next available price — it can differ from the last price, most in fast markets.')
  if (t === 'MOC' || t === 'LOC') warnings.push(`Goes to the closing auction; IBKR must route it before the exchange cutoff (about 15:50 ET) or it waits for the next session.`)
  if (s.tif === 'OPG') warnings.push('Goes to the opening auction; whatever does not fill there is cancelled.')
  if (s.tif === 'IOC') warnings.push('Whatever does not fill immediately is cancelled.')
  if (s.adaptive) warnings.push(`IBKR’s Adaptive algo (${s.adaptive}) works the order between the bid and the ask — a fill can take seconds to minutes.`)
  if (t === 'TRAIL' || t === 'TRAIL LIMIT')
    warnings.push(`The trailing ${buy ? 'buy stop follows the price down' : 'stop follows the price up'} and triggers on a ${s.trail?.amount != null ? fmtUsd(s.trail.amount) : `${s.trail?.percent}%`} reversal.`)
  if (s.outsideRth) warnings.push('May fill in pre/post-market, where liquidity is thin and spreads are wide.')
  if (!buy && qty > sellable)
    warnings.push(`Opens a short of ${qty - sellable} share${qty - sellable === 1 ? '' : 's'}: margin and borrow fees apply, and the loss has no ceiling unless a stop is set.`)
  if ((opensLong || opensShort) && !br?.stopLoss) warnings.push('No stop is attached — the new position is unprotected unless you add one.')
  if (quoteRef != null && own != null) {
    const gap = (own - quoteRef) / quoteRef
    if (Math.abs(gap) > 0.15) warnings.push(`The order price ${fmtPx(own)} is ${Math.abs(gap * 100).toFixed(1)}% ${gap < 0 ? 'below' : 'above'} the last price ${fmtPx(quoteRef)}.`)
    if ((t === 'LMT' || t === 'LOC') && (buy ? quoteRef <= own : quoteRef >= own))
      warnings.push(`The limit ${fmtPx(own)} is already marketable at the last price ${fmtPx(quoteRef)} — it will likely fill at once.`)
  }
  // A stop waits beyond the market (buy above, sell below); a touch order on the near side (buy below, sell above).
  const trigger = t === 'STP' || t === 'STP LMT' ? s.stopPrice : t === 'MIT' || t === 'LIT' ? s.triggerPrice : null
  if (quoteRef != null && trigger != null) {
    const touch = t === 'MIT' || t === 'LIT'
    if (touch ? (buy ? quoteRef <= trigger : quoteRef >= trigger) : buy ? quoteRef >= trigger : quoteRef <= trigger)
      warnings.push(`The ${touch ? 'trigger' : 'stop'} ${fmtPx(trigger)} is already reached at the last price ${fmtPx(quoteRef)} — it triggers at once.`)
  }
  // Fees: the order now, and whichever protective exit fills later.
  const feePlan = ctx.commissionPlan ?? 'fixed'
  const r2 = (n: number) => Math.round(n * 100) / 100
  const exitFee = (px: number | undefined) => (px == null ? null : r2(orderFee(feePlan, buy ? 'SELL' : 'BUY', qty, px)))
  const fees = { plan: feePlan, order: r2(orderFee(feePlan, s.action, qty, ref)), exitAtStop: exitFee(br?.stopLoss), exitAtTarget: exitFee(br?.takeProfit) }
  const maxLossNet = maxLoss == null ? null : r2(maxLoss + fees.order + (fees.exitAtStop ?? 0))
  if (br?.takeProfit != null) {
    const gain = qty * Math.abs(br.takeProfit - ref)
    const roundTrip = fees.order + fees.exitAtTarget!
    if (gain > 0 && roundTrip >= 0.1 * gain)
      warnings.push(`Fees ≈ ${fmtUsd(roundTrip)} (${COMMISSION_PLAN_LABEL[feePlan]}) take ${Math.round((roundTrip / gain) * 100)}% of the ${fmtUsd(gain)} gain at the target.`)
  }
  const summary: TicketSummary = {
    headline: `${s.action} ${qty} ${s.symbol} · ${typeText} · ${tifText}`,
    quantityText,
    positionText,
    notional: Math.round(qty * ref * 100) / 100,
    maxLoss,
    fees,
    maxLossNet,
    ordersText: orders.map(
      (o) =>
        `${KEY_LABEL[o.key].padEnd(6)} ${o.action} ${o.qty} ${s.symbol} ${orderTypeText(o)} · ${o.tif}${o.outsideRth ? ' · outside RTH' : ''}` +
        (o.parentKey ? ` · live once the ${buy ? 'buy' : 'sell'} fills` : ''),
    ),
    warnings,
  }
  return { ok: true, spec: s, plan, summary }
}

const KEY_LABEL: Record<TicketOrder['key'], string> = { O: 'Order', 'O.TP': 'Target', 'O.SL': 'Stop' }

export function orderTypeText(o: Pick<TicketOrder, 'orderType' | 'limitPrice' | 'stopPrice' | 'triggerPrice' | 'trailAmount' | 'trailPercent' | 'limitOffset' | 'adaptive'>): string {
  const trail = o.trailAmount != null ? fmtUsd(o.trailAmount) : `${o.trailPercent}%`
  const from = o.stopPrice != null ? ` from ${fmtPx(o.stopPrice)}` : ''
  const base = {
    MKT: 'market',
    LMT: `LMT ${fmtPx(o.limitPrice ?? 0)}`,
    STP: `STP ${fmtPx(o.stopPrice ?? 0)}`,
    'STP LMT': `STP ${fmtPx(o.stopPrice ?? 0)} LMT ${fmtPx(o.limitPrice ?? 0)}`,
    TRAIL: `TRAIL ${trail}${from}`,
    'TRAIL LIMIT': `TRAIL ${trail}${from}, limit offset ${fmtUsd(o.limitOffset ?? 0)}`,
    MIT: `market if touched ${fmtPx(o.triggerPrice ?? 0)}`,
    LIT: `LMT ${fmtPx(o.limitPrice ?? 0)} if touched ${fmtPx(o.triggerPrice ?? 0)}`,
    MOC: 'market on close',
    LOC: `limit on close ${fmtPx(o.limitPrice ?? 0)}`,
  }[o.orderType]
  return o.adaptive ? `${base} · Adaptive (${o.adaptive})` : base
}

export function ticketHash(spec: TicketSpec, plan: TicketPlan): string {
  return stableHash({ ticket: spec, plan })
}
