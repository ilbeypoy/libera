/**
 * The user's whole portfolio in one picture: every account of every connected broker, read live
 * (Robinhood: all accounts of the link, the read-only ones included; IBKR: the gateway's account),
 * plus the holdings recorded by hand for anything kept elsewhere.
 *
 * A hand-recorded holding of a symbol that a live account holds is the same shares written down
 * twice: the broker's number wins and the recorded row is marked superseded (never counted again
 * unless it is recorded anew). Stop-loss / take-profit notes live per symbol, whatever the source.
 *
 * Today's P&L is exact per account: value now − value at yesterday's close − what today's buys
 * cost + what today's sales brought, from the broker's own fills.
 */
import type { Position } from '../../shared/types'
import type { PfAccount, PfFill, PfHolding, PfHoldingPart, PfOrder, PortfolioLive } from '../../shared/portfolio'
import * as db from '../db'
import { zonedParts } from '../../shared/schedule'
import { cachedQuotes, usSession } from './quote-cache'
import { withEodhdSource } from './eodhd-meter'
import { getLive } from './eodhd-ws'
import { CLIENT_ID, ibkr } from './ibkr/client'
import { robinhoodOf } from './robinhood/broker'
import { canUseIbkr } from './broker'
import { workers } from './workers/engine'
import { desk } from './orders/desk'
import { copy } from './copy/engine'

const ET = 'America/New_York'
const FINAL = new Set(['Filled', 'Cancelled', 'ApiCancelled', 'Inactive'])
const bare = (code: string) => code.replace(/\.US$/i, '')
const codeOf = (symbol: string) => (symbol.includes('.') ? symbol.toUpperCase() : `${symbol.toUpperCase()}.US`)
const r2 = (n: number) => Math.round(n * 100) / 100

let ibkrOwner: { at: number; userId: string | null } = { at: 0, userId: null }
/** The IBKR session belongs to the user whose login the gateway runs on. */
async function ibkrUser(): Promise<string | null> {
  if (Date.now() - ibkrOwner.at > 30_000) ibkrOwner = { at: Date.now(), userId: (await db.getActiveBrokerCredential('ibkr'))?.user_id ?? null }
  return ibkrOwner.userId
}

interface Mark {
  last: number | null
  prevClose: number | null
}
interface RawPart {
  account: string
  code: string
  quantity: number
  avgCost: number | null
  /** A price the source itself gives (IBKR's mark), used when nothing fresher is known. */
  ownMark: number | null
}
interface Flow {
  account: string
  code: string
  side: 'BUY' | 'SELL'
  shares: number
  price: number
}

/** IBKR's "20261001 14:32:10 US/Eastern" (or "20261001  14:32:10") → epoch ms. */
function ibTimeMs(s: string): number {
  const m = /^(\d{4})(\d{2})(\d{2})\s+(\d{2}):(\d{2}):(\d{2})/.exec(s)
  if (!m) return NaN
  const guess = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6])
  for (const off of [4, 5]) {
    const t = guess + off * 3600_000
    const p = zonedParts(t, ET)
    if (p.date === `${m[1]}-${m[2]}-${m[3]}` && p.hh === +m[4]) return t
  }
  return guess + 5 * 3600_000
}

/** The whole portfolio of `userId`, now. */
export async function portfolioLive(userId: string): Promise<PortfolioLive> {
  const now = Date.now()
  const today = zonedParts(now, ET).date
  const isToday = (ms: number) => zonedParts(ms, ET).date === today
  const accounts: PfAccount[] = []
  const parts: RawPart[] = []
  const flows: Flow[] = []
  const orders: PfOrder[] = []
  const fills: PfFill[] = []
  const running = workers.activeWorkers().filter((w) => w.userId === userId && w.open > 0)

  /* ── Robinhood: every account of the link ─────────────────────────── */
  // The user's own Robinhood book — never another user's.
  const robinhood = robinhoodOf(userId)
  const rhMine = robinhood.connection === 'connected'
  if (rhMine) {
    for (const v of robinhood.views) {
      const id = `rh:${v.account.slice(-4)}`
      accounts.push({
        id,
        broker: 'robinhood',
        name: v.agentic ? `Robinhood · ${v.nickname ?? 'Agentic'}` : `Robinhood${v.nickname ? ` · ${v.nickname}` : v.kind !== 'individual' ? ` · ${v.kind.replace(/_/g, ' ')}` : ''}`,
        mask: v.account.slice(-4),
        tradable: v.agentic,
        paper: false,
        live: true,
        value: v.value ?? 0,
        cash: v.cash,
        buyingPower: v.buyingPower,
        dayPnl: null,
        openPnl: null,
        other: v.other,
        blocked: v.agentic ? robinhood.tradingBlockedReason : 'Read-only here: Robinhood lets this app trade the Agentic account only.',
        updatedAt: v.updatedAt,
      })
      for (const p of v.positions) parts.push({ account: id, code: codeOf(p.symbol), quantity: p.quantity, avgCost: p.avgCost, ownMark: null })
      for (const f of v.fills) {
        const synthetic = v.agentic ? robinhood.orderOfExecution(f.id) : null
        const workerId = synthetic != null ? workers.workerForOrder(synthetic) : null
        const ticketId = synthetic != null ? desk.ticketForOrder(synthetic) : null
        const side = f.side === 'buy' ? 'BUY' : 'SELL'
        fills.push({ id: f.id, account: id, at: f.at, symbol: f.symbol, side, shares: f.shares, price: f.price, source: workerId ? 'worker' : ticketId && desk.ticketFromChat(synthetic!) ? 'order' : synthetic != null ? 'app' : 'broker', workerId, today: isToday(f.at) })
        if (isToday(f.at)) flows.push({ account: id, code: codeOf(f.symbol), side, shares: f.shares, price: f.price })
      }
      for (const o of v.openOrders)
        orders.push({
          id: `rh:${o.id}`,
          account: id,
          symbol: o.symbol,
          side: o.side === 'buy' ? 'BUY' : 'SELL',
          type: o.type === 'market' ? 'MKT' : o.type === 'limit' ? 'LMT' : o.type === 'stop_market' ? 'STP' : 'STP LMT',
          quantity: o.quantity,
          filled: o.filled,
          limit: o.limit,
          stop: o.stop,
          tif: o.tif === 'gfd' ? 'DAY' : o.tif.toUpperCase(),
          status: o.state.replace(/_/g, ' '),
          workerId: null,
          ticketId: null,
          orderId: null,
          at: o.createdAt || null,
        })
      // The app's own orders at Robinhood, as the engine sees them (a watched target included).
      if (v.agentic)
        for (const o of robinhood.orders)
          orders.push({
            id: `o:${o.orderId}`,
            account: id,
            symbol: o.symbol,
            side: o.action === 'SELL' ? 'SELL' : 'BUY',
            type: o.orderType,
            quantity: o.quantity,
            filled: o.filled,
            limit: o.limitPrice,
            stop: o.stopPrice,
            tif: o.tif,
            status: o.status,
            workerId: workers.workerForOrder(o.orderId),
            ticketId: desk.ticketForOrder(o.orderId),
            fromChat: desk.ticketFromChat(o.orderId),
            orderId: o.orderId,
            at: null,
          })
    }
  }

  /* ── IBKR: the gateway's account ──────────────────────────────────── */
  if (ibkr.connection === 'connected' && canUseIbkr(userId) && (await ibkrUser()) === userId) {
    const acct = ibkr.primaryAccount ?? 'IBKR'
    const id = `ib:${acct.slice(-4)}`
    accounts.push({
      id,
      broker: 'ibkr',
      name: 'Interactive Brokers',
      mask: acct,
      tradable: true,
      paper: ibkr.isPaper,
      live: true,
      value: ibkr.summary.netLiquidation ?? 0,
      cash: ibkr.summary.totalCash,
      buyingPower: ibkr.summary.buyingPower,
      dayPnl: ibkr.pnl.daily,
      openPnl: ibkr.pnl.unrealized,
      other: [],
      blocked: ibkr.tradingBlockedReason,
      updatedAt: ibkr.updatedAt,
    })
    for (const p of ibkr.positions) if (p.secType === 'STK' && p.quantity) parts.push({ account: id, code: codeOf(p.symbol), quantity: p.quantity, avgCost: p.avgCost, ownMark: p.marketPrice })
    for (const x of ibkr.executions) {
      const at = ibTimeMs(x.time)
      const side = x.side === 'BOT' ? 'BUY' : 'SELL'
      const workerId = workers.workerForOrder(x.orderId)
      const ticketId = desk.ticketForOrder(x.orderId)
      fills.push({ id: x.execId, account: id, at: Number.isFinite(at) ? at : now, symbol: x.symbol, side, shares: x.shares, price: x.price, source: workerId ? 'worker' : ticketId ? (desk.ticketFromChat(x.orderId) ? 'order' : 'app') : 'broker', workerId, today: true })
      flows.push({ account: id, code: codeOf(x.symbol), side, shares: x.shares, price: x.price })
    }
    for (const o of ibkr.orders)
      orders.push({
        id: `o:${o.orderId}`,
        account: id,
        symbol: o.symbol,
        side: o.action === 'SELL' ? 'SELL' : 'BUY',
        type: o.orderType,
        quantity: o.quantity,
        filled: o.filled,
        limit: o.limitPrice,
        stop: o.stopPrice,
        tif: o.tif,
        status: o.status,
        workerId: o.clientId === CLIENT_ID ? workers.workerForOrder(o.orderId) : null,
        ticketId: o.clientId === CLIENT_ID ? desk.ticketForOrder(o.orderId) : null,
        fromChat: o.clientId === CLIENT_ID && desk.ticketFromChat(o.orderId),
        orderId: o.orderId,
        at: null,
      })
  }

  /* ── recorded by hand: what no live account holds ─────────────────── */
  const liveCodes = new Set(parts.map((p) => p.code))
  const manual = await db.listManualPositions(userId)
  const elsewhere: typeof manual = []
  for (const m of manual) {
    if (liveCodes.has(m.symbol)) {
      if (m.superseded == null) await db.supersedePosition(userId, m.symbol)
      continue
    }
    if (m.superseded != null && accounts.length) continue // once shown live, it is not counted from the record again
    elsewhere.push(m)
  }
  if (elsewhere.length || !accounts.length) {
    const txns = await db.listTransactions(userId, 200)
    for (const m of elsewhere) parts.push({ account: 'manual', code: m.symbol, quantity: m.quantity, avgCost: m.costBasis, ownMark: null })
    const held = new Set(elsewhere.map((m) => m.symbol))
    for (const t of txns) {
      if (accounts.length && !held.has(t.symbol)) continue // records of shares now read live belong to the past
      const side = t.side === 'buy' ? 'BUY' : 'SELL'
      fills.push({ id: `t:${t.id}`, account: 'manual', at: t.createdAt, symbol: bare(t.symbol), side, shares: t.quantity, price: t.price, source: 'recorded', workerId: null, today: isToday(t.createdAt) })
      if (isToday(t.createdAt)) flows.push({ account: 'manual', code: t.symbol, side, shares: t.quantity, price: t.price })
    }
    if (elsewhere.length)
      accounts.push({ id: 'manual', broker: 'manual', name: accounts.length ? 'Elsewhere' : 'Recorded holdings', mask: null, tradable: false, paper: false, live: false, value: 0, cash: null, buyingPower: null, dayPnl: null, openPnl: null, other: [], blocked: null, updatedAt: now })
  }

  /* ── prices ───────────────────────────────────────────────────────── */
  const session = usSession(now)
  const codes = [...new Set([...parts.map((p) => p.code), ...flows.map((f) => f.code)])]
  const marks = new Map<string, Mark>()
  const missing: string[] = []
  for (const code of codes) {
    // Robinhood's feed is real time (and extended hours): the first choice whenever it is connected.
    const q = rhMine && /\.US$/.test(code) ? robinhood.mark(bare(code)) : null
    if (q?.last != null) marks.set(code, { last: q.last, prevClose: q.close })
    else missing.push(code)
  }
  if (missing.length) {
    for (let i = 0; i < missing.length; i += 20) {
      try {
        const qs = await withEodhdSource('app:portfolio', () => cachedQuotes(missing.slice(i, i + 20)))
        for (const q of qs) if (Number.isFinite(q.price) && q.price > 0) marks.set(q.symbol, { last: q.price, prevClose: q.previousClose > 0 ? q.previousClose : null })
      } catch {
        /* the broker's own mark (or the cost) stands in below */
      }
    }
    for (const code of missing) {
      const live = getLive(code)
      if (live) marks.set(code, { last: live.price, prevClose: marks.get(code)?.prevClose ?? null })
    }
  }

  /* ── holdings: per account, then merged by symbol ─────────────────── */
  const levels = await db.listLevels(userId)
  const bySymbol = new Map<string, PfHolding>()
  const acctAgg = new Map<string, { stocks: number; open: number; openKnown: boolean; day: number; dayKnown: boolean }>()
  const agg = (id: string) => {
    let a = acctAgg.get(id)
    if (!a) acctAgg.set(id, (a = { stocks: 0, open: 0, openKnown: true, day: 0, dayKnown: true }))
    return a
  }
  const flowOf = (account: string, code: string) => {
    let buyQty = 0
    let buyCost = 0
    let sellQty = 0
    let sellGot = 0
    for (const f of flows) {
      if (f.account !== account || f.code !== code) continue
      if (f.side === 'BUY') (buyQty += f.shares), (buyCost += f.shares * f.price)
      else (sellQty += f.shares), (sellGot += f.shares * f.price)
    }
    return { buyQty, buyCost, sellQty, sellGot }
  }
  for (const p of parts) {
    const m = marks.get(p.code)
    const last = m?.last ?? p.ownMark ?? null
    const prevClose = m?.prevClose ?? null
    const value = last != null ? last * p.quantity : null
    const openPnl = last != null && p.avgCost != null ? (last - p.avgCost) * p.quantity : null
    const f = flowOf(p.account, p.code)
    // Today: value now − (shares held at yesterday's close × that close) − today's buys + today's sales.
    const startQty = p.quantity - f.buyQty + f.sellQty
    const dayPnl = value != null && prevClose != null ? value - startQty * prevClose - f.buyCost + f.sellGot : null
    const a = agg(p.account)
    a.stocks += value ?? 0
    if (openPnl == null) a.openKnown = false
    else a.open += openPnl
    if (dayPnl == null) a.dayKnown = false
    else a.day += dayPnl
    const part: PfHoldingPart = {
      account: p.account,
      quantity: p.quantity,
      avgCost: p.avgCost,
      value,
      openPnl,
      dayPnl,
      workers: running
        .filter((w) => (p.account.startsWith('rh:') ? w.broker === 'robinhood' && accounts.find((x) => x.id === p.account)?.tradable : p.account.startsWith('ib:') ? w.broker === 'ibkr' : false) && `${w.symbol}.US` === p.code)
        .map((w) => ({ id: w.id, name: w.name, open: w.open })),
    }
    let h = bySymbol.get(p.code)
    if (!h) {
      const lv = levels.get(p.code)
      bySymbol.set(p.code, (h = { symbol: bare(p.code), code: p.code, quantity: 0, avgCost: null, last, prevClose, value: 0, cost: 0, openPnl: 0, openPnlPct: null, dayPnl: 0, dayPct: null, weight: 0, stopLoss: lv?.stopLoss ?? null, takeProfit: lv?.takeProfit ?? null, parts: [] }))
    }
    h.parts.push(part)
    h.quantity += p.quantity
    h.value = h.value != null && value != null ? h.value + value : null
    h.cost = h.cost != null && p.avgCost != null ? h.cost + p.avgCost * p.quantity : null
    h.openPnl = h.openPnl != null && openPnl != null ? h.openPnl + openPnl : null
    h.dayPnl = h.dayPnl != null && dayPnl != null ? h.dayPnl + dayPnl : null
  }
  // Shares sold out completely today still made (or lost) money today.
  for (const acct of accounts) {
    const sold = new Set(flows.filter((f) => f.account === acct.id).map((f) => f.code))
    for (const code of sold) {
      if (parts.some((p) => p.account === acct.id && p.code === code)) continue
      const f = flowOf(acct.id, code)
      const prevClose = marks.get(code)?.prevClose
      const startQty = f.sellQty - f.buyQty
      if (prevClose == null && startQty > 1e-9) agg(acct.id).dayKnown = false
      else agg(acct.id).day += f.sellGot - f.buyCost - Math.max(0, startQty) * (prevClose ?? 0)
    }
  }

  for (const a of accounts) {
    const g = acctAgg.get(a.id)
    if (a.broker === 'manual') a.value = g?.stocks ?? 0
    // The broker's own total can trail the prices by a few seconds; the stocks are re-valued at the live price.
    else if (a.broker === 'robinhood') {
      const fresh = (g?.stocks ?? 0) + (a.cash ?? 0) + a.other.reduce((s, o) => s + o.value, 0)
      // (Only when the two agree on what the account is made of — margin debt and the like stay the broker's sum.)
      if (Math.abs(fresh - a.value) <= Math.max(5, Math.abs(a.value) * 0.03)) a.value = fresh
    }
    if (a.openPnl == null) a.openPnl = g ? (g.openKnown ? g.open : null) : 0
    if (a.dayPnl == null) a.dayPnl = g ? (g.dayKnown ? g.day : null) : 0
    a.value = r2(a.value)
  }

  // Copies are sub-accounts inside the tradable account: their shares are part of the holding, told apart here.
  // (Never more than the account shows: the broker's own reading can trail a copy's fill by a moment.)
  const copies = await copy.views(userId)
  for (const cv of copies)
    for (const p of cv.positions) {
      const h = bySymbol.get(codeOf(p.symbol))
      const part = h?.parts.find((x) => (cv.broker === 'ibkr' ? x.account.startsWith('ib:') : x.account.startsWith('rh:') && accounts.find((a) => a.id === x.account)?.tradable))
      if (!h || !part) continue
      part.copyQty = Math.min(part.quantity, (part.copyQty ?? 0) + p.qty)
      h.copyQty = h.parts.reduce((s, x) => s + (x.copyQty ?? 0), 0)
    }

  const stocksTotal = [...bySymbol.values()].reduce((s, h) => s + (h.value ?? 0), 0)
  const holdings = [...bySymbol.values()]
    .map((h) => {
      h.avgCost = h.cost != null && h.quantity ? h.cost / h.quantity : null
      h.openPnlPct = h.openPnl != null && h.cost ? (h.openPnl / h.cost) * 100 : null
      const base = h.value != null && h.dayPnl != null ? h.value - h.dayPnl : null
      h.dayPct = h.dayPnl != null && base && base > 0 ? (h.dayPnl / base) * 100 : null
      h.weight = stocksTotal > 0 ? ((h.value ?? 0) / stocksTotal) * 100 : 0
      h.parts.sort((x, y) => (y.value ?? 0) - (x.value ?? 0))
      return h
    })
    .sort((a, b) => (b.value ?? 0) - (a.value ?? 0))

  const value = accounts.reduce((s, a) => s + a.value, 0)
  const cash = accounts.reduce((s, a) => s + (a.cash ?? 0), 0)
  const cost = holdings.reduce((s, h) => s + (h.cost ?? 0), 0)
  const openPnl = accounts.reduce((s, a) => s + (a.openPnl ?? 0), 0)
  const dayPnl = accounts.reduce((s, a) => s + (a.dayPnl ?? 0), 0)
  return {
    accounts,
    holdings,
    orders: orders.filter((o) => !FINAL.has(o.status)),
    fills: fills.sort((a, b) => b.at - a.at).slice(0, 200),
    totals: { value: r2(value), cash: r2(cash), cost: r2(cost), openPnl: r2(openPnl), openPnlPct: cost > 0 ? (openPnl / cost) * 100 : 0, dayPnl: r2(dayPnl), dayPct: value - dayPnl > 0 ? (dayPnl / (value - dayPnl)) * 100 : 0 },
    session,
    live: accounts.some((a) => a.live),
    updatedAt: now,
    copies,
  }
}

/**
 * The holdings as the rest of the app knows them (the AI's picture of the portfolio, the ticker
 * tape, scans): one row per symbol, live when a broker is connected.
 */
export async function effectivePositions(userId: string): Promise<Position[]> {
  const p = await portfolioLive(userId)
  return p.holdings.map((h) => ({
    id: h.code,
    symbol: h.code,
    quantity: h.quantity,
    costBasis: h.avgCost ?? 0,
    stopLoss: h.stopLoss,
    takeProfit: h.takeProfit,
    createdAt: 0,
    updatedAt: p.updatedAt,
  }))
}
