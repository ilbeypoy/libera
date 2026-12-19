import { Hono } from 'hono'
import {
  listPositions,
  listTransactions,
  getPosition,
  setPosition,
  removePosition,
  applyTrade,
  setLevels,
  getSnapshots,
  listWatchlist,
  addWatchlist,
  removeWatchlist,
} from '../db'
import { streamSSE } from 'hono/streaming'
import { listLevels, saveLevels, unsupersedePosition } from '../db'
import { normalizeSymbol } from '../lib/eodhd'
import { effectivePositions, portfolioLive } from '../lib/portfolio-live'
import { ibkr } from '../lib/ibkr/client'
import { robinhoodOf } from '../lib/robinhood/broker'
import { canUseIbkr } from '../lib/broker'
import type { TradeSide } from '../../shared/types'

export const portfolio = new Hono()

/** Coerce a level input: a positive number, or null (to clear), or undefined (leave). */
function level(v: unknown): number | null | undefined {
  if (v === undefined) return undefined
  if (v === null || v === '') return null
  const n = Number(v)
  return n > 0 ? n : null
}

/** Apply partial SL/TP to a holding, merging with whatever it has now. */
async function applyLevels(userId: string, symbol: string, sl: unknown, tp: unknown) {
  const slN = level(sl)
  const tpN = level(tp)
  if (slN === undefined && tpN === undefined) return
  // Notes are per symbol: a holding read live from a broker has them too.
  const cur = (await listLevels(userId)).get(symbol) ?? { stopLoss: null, takeProfit: null }
  await saveLevels(userId, symbol, slN === undefined ? cur.stopLoss : slN, tpN === undefined ? cur.takeProfit : tpN)
}

portfolio.get('/', async (c) => {
  const userId = c.get('user')!.id
  return c.json({
    positions: await effectivePositions(userId),
    transactions: await listTransactions(userId),
    watchlist: await listWatchlist(userId),
  })
})

/** The whole portfolio, live: every connected broker account + what is recorded by hand. */
portfolio.get('/live', async (c) => c.json(await portfolioLive(c.get('user')!.id)))

// The same picture, pushed whenever a broker reports a change (prices included while this is open).
portfolio.get('/stream', (c) => {
  const userId = c.get('user')!.id
  return streamSSE(c, async (stream) => {
    let open = true
    let sending = false
    let again = false
    let last = 0
    const send = async () => {
      if (!open) return
      if (sending) {
        again = true
        return
      }
      sending = true
      try {
        last = Date.now()
        await stream.writeSSE({ event: 'portfolio', data: JSON.stringify(await portfolioLive(userId)) })
      } catch {
        open = false
      } finally {
        sending = false
        if (again && open) {
          again = false
          void send()
        }
      }
    }
    // Brokers report in bursts: one frame a second is plenty for a page.
    let timer: NodeJS.Timeout | null = null
    const onChange = () => {
      if (timer || !open) return
      timer = setTimeout(() => {
        timer = null
        void send()
      }, Math.max(0, 1_000 - (Date.now() - last)))
    }
    // Only the user's own book wakes this stream.
    const robinhood = robinhoodOf(userId)
    const release = robinhood.userId ? robinhood.addViewer() : () => {} // running (connected or still connecting)
    robinhood.on('change', onChange)
    if (canUseIbkr(userId)) ibkr.on('change', onChange)
    const close = () => {
      open = false
      if (timer) clearTimeout(timer)
      robinhood.off('change', onChange)
      ibkr.off('change', onChange)
      release()
    }
    stream.onAbort(close)
    await send()
    while (open) {
      await stream.sleep(15_000)
      if (open && Date.now() - last >= 14_000) await send() // recorded holdings have no push: refresh their prices
    }
    close()
  })
})

portfolio.get('/history', async (c) => {
  const now = Date.now()
  const range = c.req.query('range') ?? '1M'
  const day = 24 * 60 * 60 * 1000
  const since =
    range === '1D' ? now - day : range === '1W' ? now - 7 * day : range === '3M' ? now - 90 * day : range === 'ALL' ? 0 : now - 30 * day
  return c.json(await getSnapshots(c.get('user')!.id, since, c.req.query('account') || 'all'))
})

portfolio.post('/position', async (c) => {
  const userId = c.get('user')!.id
  const b = (await c.req.json().catch(() => ({}))) as {
    symbol?: string
    quantity?: number
    costBasis?: number
    stopLoss?: unknown
    takeProfit?: unknown
  }
  if (!b.symbol) return c.json({ error: 'symbol required' }, 400)
  const symbol = normalizeSymbol(b.symbol)
  const pos = await setPosition(userId, symbol, Number(b.quantity) || 0, Number(b.costBasis) || 0)
  if (pos) await unsupersedePosition(userId, symbol) // recorded on purpose: it counts until a broker account shows the symbol
  if (pos) await applyLevels(userId, symbol, b.stopLoss, b.takeProfit)
  return c.json({ position: await getPosition(userId, symbol), positions: await effectivePositions(userId) })
})

portfolio.delete('/position/:symbol', async (c) => {
  const userId = c.get('user')!.id
  await removePosition(userId, normalizeSymbol(c.req.param('symbol')))
  return c.json({ positions: await effectivePositions(userId) })
})

/* ── watchlist ───────────────────────────────────────────────── */
portfolio.get('/watchlist', async (c) => {
  return c.json({ watchlist: await listWatchlist(c.get('user')!.id) })
})

portfolio.post('/watchlist', async (c) => {
  const userId = c.get('user')!.id
  const b = (await c.req.json().catch(() => ({}))) as { symbol?: string }
  if (!b.symbol) return c.json({ error: 'symbol required' }, 400)
  return c.json({ watchlist: await addWatchlist(userId, normalizeSymbol(b.symbol)) })
})

portfolio.delete('/watchlist/:symbol', async (c) => {
  const userId = c.get('user')!.id
  return c.json({ watchlist: await removeWatchlist(userId, normalizeSymbol(c.req.param('symbol'))) })
})

portfolio.post('/levels', async (c) => {
  const userId = c.get('user')!.id
  const b = (await c.req.json().catch(() => ({}))) as {
    symbol?: string
    stopLoss?: unknown
    takeProfit?: unknown
  }
  if (!b.symbol) return c.json({ error: 'symbol required' }, 400)
  await applyLevels(userId, normalizeSymbol(b.symbol), b.stopLoss, b.takeProfit)
  return c.json({ positions: await effectivePositions(userId) })
})

portfolio.post('/trade', async (c) => {
  const userId = c.get('user')!.id
  const b = (await c.req.json().catch(() => ({}))) as {
    symbol?: string
    side?: string
    quantity?: number
    price?: number
    fee?: number
    note?: string
    stopLoss?: unknown
    takeProfit?: unknown
  }
  if (!b.symbol || (b.side !== 'buy' && b.side !== 'sell')) {
    return c.json({ error: 'symbol and side (buy|sell) are required' }, 400)
  }
  const quantity = Number(b.quantity) || 0
  if (quantity <= 0) return c.json({ error: 'quantity must be greater than 0' }, 400)
  const symbol = normalizeSymbol(b.symbol)
  const res = await applyTrade(userId, symbol, b.side as TradeSide, quantity, Number(b.price) || 0, Number(b.fee) || 0, b.note ?? null)
  await applyLevels(userId, symbol, b.stopLoss, b.takeProfit)
  return c.json({ positions: await effectivePositions(userId), transaction: res.transaction })
})
