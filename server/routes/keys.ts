/**
 * API keys entered in the app (see server/lib/keys.ts). A key is written, checked with its provider and
 * sealed; it is never read back — the screens get whether one is set, where it came from and its last four
 * characters.
 *   GET    /api/keys           what is set for me (my own xAI key) and for this installation (market data)
 *   PUT    /api/keys/xai       my own xAI API key        DELETE the same
 *   PUT    /api/keys/eodhd     the installation's market-data key (whoever runs the server)   DELETE the same
 */
import { Hono } from 'hono'
import { env } from '../env'
import { braveKeyInfo, clearBraveKey, clearEodhdKey, clearXaiKey, eodhdKeyInfo, saveBraveKey, saveEodhdKey, saveXaiKey, xaiKeyInfo } from '../lib/keys'
import { options, setOptions } from '../lib/options'
import type { SessionUser } from '../../shared/types'

export const keysRoute = new Hono<{ Variables: { user: SessionUser | null } }>()
const body = async (c: { req: { json: () => Promise<unknown> } }) => ((await c.req.json().catch(() => ({}))) ?? {}) as Record<string, unknown>

keysRoute.get('/', async (c) => {
  const user = c.get('user')!
  const admin = user.role === 'admin'
  return c.json({
    xai: { own: await xaiKeyInfo(user.id), server: admin && !!env.XAI_API_KEY },
    // (everyone learns whether market data is connected; only whoever runs the server learns more, and may change it)
    eodhd: admin ? { ...(await eodhdKeyInfo()), mine: true } : { set: (await eodhdKeyInfo()).set, source: null, tail: null, mine: false },
  })
})
keysRoute.put('/xai', async (c) => {
  const b = await body(c)
  const r = await saveXaiKey(c.get('user')!.id, typeof b.key === 'string' ? b.key : '')
  return r.ok ? c.json({ ok: true }) : c.json({ error: r.error }, 400)
})
keysRoute.delete('/xai', async (c) => {
  await clearXaiKey(c.get('user')!.id)
  return c.json({ ok: true })
})
keysRoute.put('/eodhd', async (c) => {
  if (c.get('user')!.role !== 'admin') return c.json({ error: 'Only whoever runs this server sets the market-data key' }, 403)
  const b = await body(c)
  const r = await saveEodhdKey(typeof b.key === 'string' ? b.key : '')
  return r.ok ? c.json({ ok: true }) : c.json({ error: r.error }, 400)
})
keysRoute.delete('/eodhd', async (c) => {
  if (c.get('user')!.role !== 'admin') return c.json({ error: 'Only whoever runs this server sets the market-data key' }, 403)
  await clearEodhdKey()
  return c.json({ ok: true })
})

/* ── the installation's general options (whoever runs the server) ─────── */

const adminOnly = (c: { get: (k: 'user') => SessionUser | null }) => c.get('user')?.role === 'admin'
keysRoute.get('/options', async (c) => (adminOnly(c) ? c.json({ options, brave: await braveKeyInfo() }) : c.json({ error: 'Only whoever runs this server' }, 403)))
keysRoute.put('/options', async (c) => {
  if (!adminOnly(c)) return c.json({ error: 'Only whoever runs this server' }, 403)
  return c.json({ options: await setOptions(await body(c)), brave: await braveKeyInfo() })
})
keysRoute.put('/brave', async (c) => {
  if (!adminOnly(c)) return c.json({ error: 'Only whoever runs this server' }, 403)
  const b = await body(c)
  const r = await saveBraveKey(typeof b.key === 'string' ? b.key : '')
  return r.ok ? c.json({ ok: true }) : c.json({ error: r.error }, 400)
})
keysRoute.delete('/brave', async (c) => {
  if (!adminOnly(c)) return c.json({ error: 'Only whoever runs this server' }, 403)
  await clearBraveKey()
  return c.json({ ok: true })
})
