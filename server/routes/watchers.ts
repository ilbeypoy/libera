import { Hono } from 'hono'
import * as db from '../db'
import { watchEngine } from '../lib/watch/engine'
import { publish } from '../lib/user-events'

/** Watchers and scans (workers that never trade): the Workers page and the chat cards. Admin only, like workers. */
export const watchersRoute = new Hono()
const uid = (c: { get: (k: 'user') => { id: string } | undefined }) => c.get('user')!.id

watchersRoute.get('/', async (c) => c.json(await db.listWatchers(uid(c))))

watchersRoute.get('/:id', async (c) => {
  const d = await watchEngine.detail(uid(c), c.req.param('id'))
  return d ? c.json(d) : c.json({ error: 'not found' }, 404)
})

watchersRoute.post('/:id/status', async (c) => {
  const w = await db.getWatcher(c.req.param('id'))
  if (!w || w.userId !== uid(c)) return c.json({ error: 'not found' }, 404)
  const { status } = (await c.req.json().catch(() => ({}))) as { status?: string }
  if (status !== 'active' && status !== 'paused' && status !== 'done') return c.json({ error: 'status: active | paused | done' }, 400)
  await watchEngine.setStatus(w, status, 'by you')
  return c.json(await watchEngine.detail(uid(c), w.id))
})

watchersRoute.post('/:id/run', async (c) => {
  const r = await watchEngine.runScanNow(uid(c), c.req.param('id'))
  return r.ok ? c.json(r) : c.json(r, 409)
})

watchersRoute.delete('/:id', async (c) => {
  const w = await db.getWatcher(c.req.param('id'))
  if (!w || w.userId !== uid(c)) return c.json({ error: 'not found' }, 404)
  await db.deleteWatcher(w.id)
  await watchEngine.reload(w.id)
  publish(w.userId, { type: 'watchers' })
  return c.json({ ok: true })
})
