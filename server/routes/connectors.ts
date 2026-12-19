/**
 * /api/connectors — the user's own MCP servers: read a server's tools before adding it, add it, sign
 * in at the server when it asks (the user leaves for the server's page and is brought back to
 * /callback), choose which tools agents may use.
 */
import { Hono } from 'hono'
import { connectorRefusal, createConnector, finishSignIn, getConnector, listConnectors, patchConnector, probe, refreshTools, removeConnector, startSignIn } from '../lib/mcp-connect'

export const connectors = new Hono()

const uid = (c: { get: (k: 'user') => { id: string } | null }) => c.get('user')!.id
const why = (e: unknown) => (e instanceof Error ? e.message : String(e))
const names = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').slice(0, 200) : undefined)

connectors.get('/', async (c) => c.json(await listConnectors(uid(c))))

connectors.post('/probe', async (c) => {
  const b = (await c.req.json().catch(() => ({}))) as { url?: string; token?: string }
  if (!/^https:\/\//i.test(String(b.url ?? '').trim())) return c.json({ kind: 'error', message: 'Use an https address.' })
  const refused = connectorRefusal(String(b.url))
  if (refused) return c.json({ kind: 'error', message: refused })
  return c.json(await probe(String(b.url).trim(), typeof b.token === 'string' && b.token.trim() ? b.token.trim() : null))
})

connectors.post('/', async (c) => {
  const b = (await c.req.json().catch(() => ({}))) as { label?: string; url?: string; description?: string; token?: string; allowedTools?: unknown }
  if (!b.label?.trim() || !b.url?.trim()) return c.json({ error: 'a connector needs a name and an address' }, 400)
  const refused = connectorRefusal(b.url)
  if (refused) return c.json({ error: refused }, 400)
  if ((await listConnectors(uid(c))).length >= 30) return c.json({ error: 'thirty connectors is the limit' }, 409)
  try {
    return c.json(await createConnector(uid(c), { label: b.label, url: b.url, description: b.description, token: b.token, allowedTools: names(b.allowedTools) }))
  } catch (e) {
    return c.json({ error: why(e) }, 400)
  }
})

connectors.post('/signin', async (c) => {
  const b = (await c.req.json().catch(() => ({}))) as { label?: string; url?: string; description?: string }
  if (!b.label?.trim() || !b.url?.trim()) return c.json({ error: 'a connector needs a name and an address' }, 400)
  const refused = connectorRefusal(b.url)
  if (refused) return c.json({ error: refused }, 400)
  try {
    const r = await startSignIn(uid(c), { label: b.label, url: b.url, description: b.description })
    return c.json({ url: r.url })
  } catch (e) {
    return c.json({ error: why(e) }, 400)
  }
})

/** The server's page sends the browser back here (a plain navigation, with the session cookie). */
connectors.get('/callback', async (c) => {
  const state = c.req.query('state') ?? ''
  const code = c.req.query('code') ?? ''
  const refused = c.req.query('error_description') ?? c.req.query('error')
  const back = (q: string) => c.redirect(`/?${q}#/apps`)
  if (refused || !state || !code) return back(`connector_error=${encodeURIComponent(refused || 'The sign-in was not completed.')}`)
  try {
    return back(`connector=${encodeURIComponent(await finishSignIn(uid(c), state, code))}`)
  } catch (e) {
    return back(`connector_error=${encodeURIComponent(why(e))}`)
  }
})

connectors.patch('/:id', async (c) => {
  const b = (await c.req.json().catch(() => ({}))) as { label?: string; description?: string; enabled?: boolean; allowedTools?: unknown }
  const r = await patchConnector(uid(c), c.req.param('id'), { label: b.label, description: b.description, enabled: typeof b.enabled === 'boolean' ? b.enabled : undefined, allowedTools: names(b.allowedTools) })
  return r ? c.json(r) : c.json({ error: 'not found' }, 404)
})

connectors.delete('/:id', async (c) => ((await removeConnector(uid(c), c.req.param('id'))) ? c.json({ ok: true }) : c.json({ error: 'not found' }, 404)))

connectors.post('/:id/refresh', async (c) => {
  try {
    const r = await refreshTools(uid(c), c.req.param('id'))
    return r ? c.json(r) : c.json({ error: 'not found' }, 404)
  } catch (e) {
    return c.json({ error: why(e) }, 502)
  }
})

connectors.post('/:id/signin', async (c) => {
  if (!(await getConnector(uid(c), c.req.param('id')))) return c.json({ error: 'not found' }, 404)
  try {
    const r = await startSignIn(uid(c), { id: c.req.param('id') })
    return c.json({ url: r.url })
  } catch (e) {
    return c.json({ error: why(e) }, 400)
  }
})
