/**
 * /api/xai-oauth — connect the signed-in user's own Grok subscription (admin only for now).
 *
 * Login is xAI's device-code flow: /start returns a code the user approves on accounts.x.ai
 * while the server polls xAI; the browser polls /poll/:id. Tokens never leave the server.
 */
import { Hono } from 'hono'
import * as db from '../db'
import { grokAllowance } from '../lib/xai-allowance'
import { cancelDeviceLogin, deviceLogin, disconnectXai, pendingDeviceLogin, startDeviceLogin, XaiAuthError } from '../lib/xai-oauth'

export const xaiOauthRoute = new Hono()

const uid = (c: { get: (k: 'user') => { id: string } | null }) => c.get('user')!.id
const WEEK_MS = 7 * 24 * 3600_000

xaiOauthRoute.get('/status', async (c) => {
  const userId = uid(c)
  const row = await db.getXaiSubscription(userId)
  return c.json({
    connected: !!row?.refresh_sealed,
    status: row ? row.status : 'not_connected',
    email: row?.email ?? null,
    name: row?.name ?? null,
    connectedAt: row?.created_at ?? null,
    lastRefresh: row?.last_refresh ?? null,
    exhaustedAt: row?.exhausted_at ?? null,
    lastError: row?.last_error ?? null,
    fallbackToApi: row ? row.fallback_to_api !== 0 : true,
    week: await db.usageByBilling(userId, Date.now() - WEEK_MS),
    pending: pendingDeviceLogin(userId),
  })
})

/** What is left of the week's allowance on the user's own plan (best effort — see lib/xai-allowance.ts). */
xaiOauthRoute.get('/allowance', async (c) => c.json(await grokAllowance(uid(c))))

xaiOauthRoute.post('/start', async (c) => {
  try {
    return c.json(await startDeviceLogin(uid(c)))
  } catch (e) {
    return c.json({ error: e instanceof XaiAuthError || e instanceof Error ? e.message : String(e) }, 502)
  }
})

xaiOauthRoute.get('/poll/:id', (c) => {
  const s = deviceLogin(uid(c), c.req.param('id'))
  return s ? c.json(s) : c.json({ error: 'Login session not found' }, 404)
})

xaiOauthRoute.delete('/session/:id', (c) => c.json({ ok: cancelDeviceLogin(uid(c), c.req.param('id')) }))

xaiOauthRoute.post('/disconnect', async (c) => {
  await disconnectXai(uid(c))
  return c.json({ ok: true })
})

xaiOauthRoute.put('/settings', async (c) => {
  const b = ((await c.req.json().catch(() => ({}))) ?? {}) as { fallbackToApi?: unknown }
  if (typeof b.fallbackToApi !== 'boolean') return c.json({ error: 'fallbackToApi must be true or false' }, 400)
  await db.setXaiFallback(uid(c), b.fallbackToApi)
  return c.json({ ok: true })
})
