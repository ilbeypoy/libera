/**
 * /api/broker — IBKR connection, credential vault and paper trading (admin only).
 *
 * Credentials are write-only: PUT accepts them once over HTTPS, seals them with the server
 * vault and never returns them (responses carry presence + a masked hint only). Request
 * bodies are never logged (hono's logger prints method + path only).
 */
import { Hono } from 'hono'
import { streamSSE } from 'hono/streaming'
import {
  deleteBrokerCredential,
  getBrokerCredential,
  setBrokerCredentialEnabled,
  upsertBrokerCredential,
} from '../db'
import { maskHint, sealSecret } from '../lib/vault'
import { gatewayStatus, liveAllowed, stopGateway } from '../lib/ibkr/gateway'
import { CLIENT_ID, credContext, ibkr, launchFromVault } from '../lib/ibkr/client'
import { workers } from '../lib/workers/engine'
import { getRobinhoodLink } from '../db'
import { BROKER_LABEL, brokerNameOfOrder, brokerOf as userBroker, canUseIbkr, ownsOrder, type BrokerName, refreshBrokerUsers } from '../lib/broker'
import { desk } from '../lib/orders/desk'
import { copy } from '../lib/copy/engine'
import type { BrokerMode, BrokerSnapshot, BrokerStatus, GatewayStatus, PlaceOrderRequest } from '../../shared/broker'

export const broker = new Hono()

// docker inspect/logs are too heavy to run on every 250 ms stream tick → short cache.
let gwCache: { at: number; connected: boolean; value: GatewayStatus } | null = null
async function cachedGateway(force = false): Promise<GatewayStatus> {
  const connected = ibkr.connection === 'connected'
  if (!force && gwCache && Date.now() - gwCache.at < 5_000 && gwCache.connected === connected) return gwCache.value
  const value = await gatewayStatus(connected)
  gwCache = { at: Date.now(), connected, value }
  return value
}

/** Which broker a request is about (?broker=robinhood; IBKR when not said). */
const brokerOf = (c: { req: { query: (k: string) => string | undefined } }): BrokerName => (c.req.query('broker') === 'robinhood' ? 'robinhood' : 'ibkr')
const NO_GATEWAY: GatewayStatus = { phase: 'absent', containerStatus: null, startedAt: null, image: '', logTail: [], vncPassword: null }

async function robinhoodStatus(userId: string): Promise<BrokerStatus> {
  const bk = userBroker(userId, 'robinhood')
  const link = await getRobinhoodLink(userId)
  const blocked = bk.tradingBlockedReason
  return {
    broker: 'robinhood',
    label: BROKER_LABEL.robinhood,
    credentials: { configured: !!link?.access_sealed, mode: 'live', usernameHint: null, enabled: !!link?.access_sealed, updatedAt: link?.updated_at ?? null },
    gateway: { ...NO_GATEWAY, phase: bk.connection === 'connected' ? 'running' : 'absent' },
    connection: bk.connection,
    // Only the last four digits ever leave the server.
    accounts: bk.accounts.map((a) => `••••${a.slice(-4)}`),
    isPaper: false,
    tradingEnabled: blocked === null,
    tradingBlockedReason: blocked,
    liveAllowed: true,
    lastError: bk.lastError,
    serverTime: Date.now(),
  }
}

async function buildStatus(userId: string, forceGateway = false, broker: BrokerName = 'ibkr'): Promise<BrokerStatus> {
  if (broker === 'robinhood') return robinhoodStatus(userId)
  const cred = await getBrokerCredential(userId, 'ibkr')
  const blocked = ibkr.tradingBlockedReason
  return {
    broker: 'ibkr',
    label: BROKER_LABEL.ibkr,
    credentials: {
      configured: !!cred,
      mode: (cred?.mode as BrokerMode) ?? null,
      usernameHint: cred?.username_hint ?? null,
      enabled: !!cred?.enabled,
      updatedAt: cred?.updated_at ?? null,
    },
    gateway: await cachedGateway(forceGateway),
    connection: ibkr.connection,
    accounts: ibkr.accounts,
    isPaper: ibkr.isPaper,
    tradingEnabled: blocked === null,
    tradingBlockedReason: blocked,
    liveAllowed: liveAllowed(),
    lastError: ibkr.lastError,
    serverTime: Date.now(),
  }
}

async function buildSnapshot(userId: string, broker: BrokerName = 'ibkr'): Promise<BrokerSnapshot> {
  const bk = userBroker(userId, broker)
  const running = workers.activeWorkers().filter((w) => w.userId === userId && w.open > 0 && w.broker === broker)
  const mask = (a: string | null) => (broker === 'ibkr' || !a ? a : `••••${a.slice(-4)}`)
  return {
    status: await buildStatus(userId, false, broker),
    summary: { ...bk.summary, account: mask(bk.summary.account) },
    pnl: bk.pnl,
    positions: bk.positions.map((p) => ({
      ...p,
      account: mask(p.account) ?? '',
      workers: running.filter((w) => w.conId != null && w.conId === p.conId).map((w) => ({ id: w.id, name: w.name, open: w.open })),
    })),
    orders: bk.orders.map((o) => ({
      ...o,
      workerId: o.clientId === CLIENT_ID ? workers.workerForOrder(o.orderId) : null,
      ticketId: o.clientId === CLIENT_ID ? desk.ticketForOrder(o.orderId) : null,
    })),
    executions: bk.executions,
    updatedAt: bk.updatedAt || Date.now(),
  }
}

const uid = (c: { get: (k: 'user') => { id: string } | null }) => c.get('user')!.id

// IBKR is one gateway session, the admin's: everything about it (status, account, login, gateway,
// orders) is refused to anyone else. A caller without IBKR reaches exactly these: the read / place
// routes when they name Robinhood (their own link), and an order cancel (the id says whose it is —
// the route checks the owner). Nothing else — the login and gateway routes act on IBKR whatever
// the query string says.
const PER_BROKER = new Set(['GET /status', 'GET /snapshot', 'GET /stream', 'POST /orders'])
broker.use('*', async (c, next) => {
  if (canUseIbkr(c.get('user')?.id)) return next()
  const path = c.req.path.replace(/^.*\/broker(?=\/|$)/, '') || '/'
  const cancel = c.req.method === 'DELETE' && /^\/orders\/[^/]+$/.test(path)
  const own = c.req.query('broker') === 'robinhood' && PER_BROKER.has(`${c.req.method} ${path}`)
  if (!cancel && !own) return c.json({ error: 'forbidden' }, 403)
  await next()
})

broker.get('/status', async (c) => c.json(await buildStatus(uid(c), true, brokerOf(c))))
broker.get('/snapshot', async (c) => c.json(await buildSnapshot(uid(c), brokerOf(c))))

// Save (or replace) the IBKR login, then launch the gateway → IBKR Mobile 2FA push.
broker.put('/credentials', async (c) => {
  const b = (await c.req.json().catch(() => ({}))) as { username?: unknown; password?: unknown; mode?: unknown }
  const username = typeof b.username === 'string' ? b.username.trim() : ''
  const password = typeof b.password === 'string' ? b.password : ''
  const mode: BrokerMode = b.mode === 'live' ? 'live' : 'paper'
  if (!username || username.length > 64) return c.json({ error: 'Username required (max 64 characters)' }, 400)
  if (!password || password.length > 128) return c.json({ error: 'Password required (max 128 characters)' }, 400)
  if (mode === 'live' && !liveAllowed()) return c.json({ error: 'Live trading is disabled on this server — test with paper first' }, 400)
  const userId = uid(c)
  await upsertBrokerCredential({
    userId,
    broker: 'ibkr',
    mode,
    usernameEnc: await sealSecret(username, credContext(userId, 'username')),
    passwordEnc: await sealSecret(password, credContext(userId, 'password')),
    usernameHint: maskHint(username),
  })
  await refreshBrokerUsers() // the gateway's login decides who may use IBKR
  try {
    await launchFromVault()
  } catch (e) {
    return c.json({ error: `Login saved, but the gateway could not start: ${e instanceof Error ? e.message : e}` }, 500)
  }
  return c.json(await buildStatus(userId, true))
})

broker.delete('/credentials', async (c) => {
  const userId = uid(c)
  ibkr.stop()
  await stopGateway({ wipe: true })
  await deleteBrokerCredential(userId, 'ibkr')
  await refreshBrokerUsers() // the gateway's login decides who may use IBKR
  return c.json(await buildStatus(userId, true))
})

broker.post('/gateway/start', async (c) => {
  const userId = uid(c)
  if (!(await getBrokerCredential(userId, 'ibkr'))) return c.json({ error: 'Save your IBKR login first' }, 400)
  await setBrokerCredentialEnabled(userId, 'ibkr', true)
  try {
    await launchFromVault()
  } catch (e) {
    return c.json({ error: e instanceof Error ? e.message : String(e) }, 500)
  }
  return c.json(await buildStatus(userId, true))
})

broker.post('/gateway/stop', async (c) => {
  const userId = uid(c)
  await setBrokerCredentialEnabled(userId, 'ibkr', false) // supervisor must not resurrect it
  ibkr.stop()
  await stopGateway({ wipe: true })
  return c.json(await buildStatus(userId, true))
})

broker.post('/orders', async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as PlaceOrderRequest
  try {
    const bk = userBroker(uid(c), brokerOf(c))
    // A copy's shares are sold from the copy, never by a plain order.
    if (body?.action === 'SELL') {
      const symbol = String(body.symbol ?? '').trim().toUpperCase().replace(/\.US$/, '')
      const copied = (await copy.sharesOf(uid(c), brokerOf(c))).get(symbol) ?? 0
      const free = bk.positions.filter((p) => p.symbol === symbol).reduce((a, p) => a + p.quantity, 0) - copied
      if (copied > 0 && Math.floor(Number(body.quantity)) > free + 1e-9) throw new Error(`You can sell ${Math.max(0, Math.floor(free + 1e-9))} ${symbol} here — ${copied} belong to your copies (sell those from the copy)`)
    }
    const orderId = await bk.placeOrder(body)
    return c.json({ ok: true, orderId })
  } catch (e) {
    return c.json({ error: e instanceof Error ? e.message : String(e) }, 400)
  }
})

broker.delete('/orders/:id', (c) => {
  try {
    const id = Number(c.req.param('id'))
    const name = brokerNameOfOrder(id)
    // Only the owner's own book ever sees the id (another user's order is "not found" there).
    if (!Number.isFinite(id) || !ownsOrder(uid(c), id)) return c.json({ error: 'Order not found' }, 404)
    userBroker(uid(c), name).cancelOrder(id)
    return c.json({ ok: true })
  } catch (e) {
    return c.json({ error: e instanceof Error ? e.message : String(e) }, 400)
  }
})

// Live snapshot stream: pushes a fresh snapshot on every (throttled) IBKR change.
broker.get('/stream', (c) => {
  const userId = uid(c)
  const name = brokerOf(c)
  const bk = userBroker(userId, name)
  return streamSSE(c, async (stream) => {
    let open = true
    let sending = false
    let pending = false
    const send = async () => {
      if (!open) return
      if (sending) {
        pending = true
        return
      }
      sending = true
      try {
        await stream.writeSSE({ event: 'snapshot', data: JSON.stringify(await buildSnapshot(userId, name)) })
      } catch {
        open = false
      } finally {
        sending = false
        if (pending && open) {
          pending = false
          void send()
        }
      }
    }
    const onChange = () => void send()
    bk.on('change', onChange)
    stream.onAbort(() => {
      open = false
      bk.off('change', onChange)
    })
    await send()
    while (open) {
      await stream.sleep(10_000)
      if (open) await send() // heartbeat that also refreshes gateway phase (2FA wait, etc.)
    }
    bk.off('change', onChange)
  })
})
