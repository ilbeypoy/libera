/**
 * /api/broker/robinhood — connect the signed-in user's own Robinhood Agentic account.
 *
 * /start hands the browser Robinhood's own sign-in URL; after the user approves, Robinhood sends
 * the browser to a loopback address carrying a one-time code. The user pastes that address into
 * /finish and the server trades the code for tokens. Tokens never leave the server.
 */
import { Hono } from 'hono'
import * as db from '../db'
import { disconnectRobinhood, finishRobinhoodLoginFromUrl, robinhoodTools, startRobinhoodLogin } from '../lib/robinhood/link'
import { refreshRobinhoodBroker, robinhoodOf } from '../lib/robinhood/broker'
import { workers } from '../lib/workers/engine'

export const robinhoodRoute = new Hono()

const uid = (c: { get: (k: 'user') => { id: string } | null }) => c.get('user')!.id
const msg = (e: unknown) => (e instanceof Error ? e.message : String(e))

robinhoodRoute.get('/status', async (c) => {
  const row = await db.getRobinhoodLink(uid(c))
  return c.json({
    connected: !!row?.access_sealed,
    status: row?.access_sealed ? 'active' : row?.status === 'needs_login' ? 'needs_login' : 'not_connected',
    connectedAt: row?.connected_at ?? null,
    lastRefresh: row?.last_refresh ?? null,
    toolCount: row?.tool_count ?? null,
    lastError: row?.last_error ?? null,
    // The trading session on this link (what workers and orders use).
    session: robinhoodOf(uid(c)).connection,
    account: robinhoodOf(uid(c)).primaryAccount ? `••••${robinhoodOf(uid(c)).primaryAccount!.slice(-4)}` : null,
    tradingBlockedReason: robinhoodOf(uid(c)).tradingBlockedReason,
  })
})

robinhoodRoute.post('/start', async (c) => {
  try {
    return c.json(await startRobinhoodLogin(uid(c)))
  } catch (e) {
    return c.json({ error: msg(e) }, 502)
  }
})

// The address the browser ended on after the user approved (a loopback URL carrying the code).
robinhoodRoute.post('/finish', async (c) => {
  const b = ((await c.req.json().catch(() => ({}))) ?? {}) as { url?: unknown }
  if (typeof b.url !== 'string' || !b.url.trim() || b.url.length > 4000) return c.json({ error: 'Paste the address from the browser' }, 400)
  try {
    await finishRobinhoodLoginFromUrl(uid(c), b.url)
    await refreshRobinhoodBroker() // the broker session starts on the new link at once
    return c.json({ ok: true })
  } catch (e) {
    return c.json({ error: msg(e) }, 400)
  }
})

/** What the connected account exposes — names and one-line descriptions (a live check of the link). */
robinhoodRoute.get('/tools', async (c) => {
  try {
    const tools = await robinhoodTools(uid(c), c.req.query('fresh') === '1')
    await db.setRobinhoodNote(uid(c), tools.length, null)
    return c.json({ tools: tools.map((t) => ({ name: t.name, description: (t.description ?? '').split('\n')[0].slice(0, 200) })) })
  } catch (e) {
    return c.json({ error: msg(e) }, 502)
  }
})

robinhoodRoute.post('/disconnect', async (c) => {
  // Workers running at Robinhood depend on this link: their targets and rules are run from here.
  const running = workers.activeWorkers().filter((w) => w.userId === uid(c) && w.broker === 'robinhood')
  if (running.length)
    return c.json({ error: `${running.length} worker${running.length === 1 ? ' is' : 's are'} running at Robinhood (${running.map((w) => w.name).join(', ').slice(0, 200)}) — stop ${running.length === 1 ? 'it' : 'them'} first.` }, 409)
  await disconnectRobinhood(uid(c))
  await refreshRobinhoodBroker()
  return c.json({ ok: true })
})
