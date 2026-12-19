/**
 * Browser-bridge device management. A user pairs the fetch extension on any device
 * by creating a token here and pasting it into the extension. Tokens are per-user,
 * long-lived, revocable, and grant ONLY the ability to receive fetch jobs (never
 * any account action) — see server/lib/browser-bridge.ts for how they auth the WS.
 */
import { Hono } from 'hono'
import { createBridgeToken, listBridgeTokens, deleteBridgeToken, listHostMethods, forgetHostMethod } from '../db'
import { connectedDeviceIds, delegateFetch, delegateRender } from '../lib/browser-bridge'
import { executeWebTool } from '../ai/web-tools'

export const bridge = new Hono()

// List this user's paired devices + which are connected right now.
bridge.get('/devices', async (c) => {
  const userId = c.get('user')!.id
  const live = connectedDeviceIds(userId)
  const devices = (await listBridgeTokens(userId)).map((d) => ({
    id: d.id,
    label: d.label,
    createdAt: d.createdAt,
    lastSeenAt: d.lastSeenAt,
    connected: live.has(d.id),
  }))
  return c.json({ devices, connectedCount: live.size })
})

// Create a new pairing token. The secret is returned ONCE — paste it into the extension.
bridge.post('/devices', async (c) => {
  const userId = c.get('user')!.id
  const existing = await listBridgeTokens(userId)
  if (existing.length >= 20) return c.json({ error: 'Device limit reached (20). Revoke one first.' }, 400)
  const body = (await c.req.json().catch(() => ({}))) as { label?: string }
  const created = await createBridgeToken(userId, body.label ?? 'Device')
  return c.json(created) // { id, token, label, createdAt } — token shown only here
})

// Test fetch through the user's connected browser (proves the extension works,
// independent of the AI). Returns which path served it + basic result metadata.
bridge.post('/test', async (c) => {
  const userId = c.get('user')!.id
  const body = (await c.req.json().catch(() => ({}))) as { url?: string; chars?: number }
  const url = (body.url || 'https://example.com/').trim()
  const chars = Math.min(Math.max(Number(body.chars) || 200, 0), 60_000)
  const r = await delegateFetch(userId, url)
  const head = r.buffer.toString('utf8', 0, chars)
  return c.json({
    ok: r.ok,
    via: r.noBrowser ? 'none' : 'browser',
    status: r.status,
    finalUrl: r.finalUrl,
    bytes: r.buffer.length,
    preview: r.ok ? head : undefined,
    error: r.error,
  })
})

// Read an address the whole way, as an agent would: fetch (or a tab of the user's browser when it
// takes one), clean, Markdown. What comes back is exactly what an agent is handed by web_fetch —
// for trying an address by hand and seeing what an agent sees of it. Nothing is cached from here.
bridge.post('/test-read', async (c) => {
  const userId = c.get('user')!.id
  const body = (await c.req.json().catch(() => ({}))) as { url?: string; view?: string; also?: string[] }
  const url = (body.url || '').trim()
  if (!url) return c.json({ ok: false, error: 'url required' }, 400)
  const started = Date.now()
  const r = await executeWebTool('web_fetch', { url, view: body.view, also: body.also, fresh: true }, { userId })
  return c.json({ ...(r.output as Record<string, unknown>), took_ms: Date.now() - started })
})

// Test the RENDER path: open the URL in a tab of the user's browser, let the page's own
// scripts run, return the finished document.
bridge.post('/test-render', async (c) => {
  const userId = c.get('user')!.id
  const body = (await c.req.json().catch(() => ({}))) as { url?: string; chars?: number }
  const url = (body.url || 'https://example.com/').trim()
  const chars = Math.min(Math.max(Number(body.chars) || 400, 0), 60_000)
  const r = await delegateRender(userId, url)
  const head = r.buffer.toString('utf8', 0, chars)
  return c.json({
    ok: r.ok,
    via: r.noBrowser ? 'none' : 'render',
    status: r.status,
    finalUrl: r.finalUrl,
    bytes: r.buffer.length,
    preview: r.ok ? head : undefined,
    error: r.error,
  })
})

// The learned per-host method table: which sites we've fetched and what worked
// (plain vs render). Global learning across every user — so it is shown to, and changed by, whoever runs the
// server only (to anyone else it would tell which sites the other people's agents read).
bridge.get('/methods', async (c) => {
  if (c.get('user')!.role !== 'admin') return c.json({ methods: [] })
  const methods = await listHostMethods()
  return c.json({ methods })
})

// Forget a host's learned method (it'll be re-probed plain-first next time).
bridge.delete('/methods/:host', async (c) => {
  if (c.get('user')!.role !== 'admin') return c.json({ error: 'Only whoever runs this server' }, 403)
  await forgetHostMethod(decodeURIComponent(c.req.param('host')))
  return c.json({ ok: true })
})

// Revoke a device (its extension is rejected on next connect).
bridge.delete('/devices/:id', async (c) => {
  const userId = c.get('user')!.id
  const ok = await deleteBridgeToken(userId, c.req.param('id'))
  if (!ok) return c.json({ error: 'not found' }, 404)
  return c.json({ ok: true })
})
