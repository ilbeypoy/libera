/**
 * What another installation talks to (see server/lib/copy/fed.ts). No session and no cookie here: a
 * request is known by the signature of the server that sends it, and nothing but signals leaves.
 *   POST /api/fed/accept   a one-time code is presented: that server becomes a peer of whoever made it
 *   GET  /api/fed/ping     this server's clock (the other measures the link by it)
 *   GET  /api/fed/feed     one long request: what was missed since `since`, then every signal as it happens
 *   POST /api/fed/leave    the other server removes its link
 */
import { Hono } from 'hono'
import { streamSSE } from 'hono/streaming'
import { __beat, acceptInvite, openFeed, peerLeft, peerOf, pinged } from '../lib/copy/fed'

export const fedRoute = new Hono()

// A code is a secret that can be tried: few attempts per address.
const tries = new Map<string, { n: number; at: number }>()
fedRoute.post('/accept', async (c) => {
  const who = c.req.header('x-forwarded-for')?.split(',')[0]?.trim() || 'direct'
  const t = tries.get(who)
  if (t && Date.now() - t.at < 60_000 && t.n >= 10) return c.json({ error: 'Too many attempts: wait a minute' }, 429)
  tries.set(who, t && Date.now() - t.at < 60_000 ? { n: t.n + 1, at: t.at } : { n: 1, at: Date.now() })
  if (tries.size > 2000) tries.clear()
  const r = await acceptInvite((await c.req.json().catch(() => ({}))) as Record<string, unknown>)
  return r.ok ? c.json({ peer: r.peer, name: r.name, signPub: r.signPub, boxPub: r.boxPub, sig: r.sig }) : c.json({ error: r.error }, r.status)
})

fedRoute.get('/ping', async (c) => {
  const peer = await peerOf('GET', '/api/fed/ping', c.req.header('authorization'))
  return peer ? c.json(pinged(peer)) : c.json({ error: 'not linked' }, 401)
})

fedRoute.post('/leave', async (c) => {
  const peer = await peerOf('POST', '/api/fed/leave', c.req.header('authorization'))
  if (!peer) return c.json({ error: 'not linked' }, 401)
  await peerLeft(peer)
  return c.json({ ok: true })
})

fedRoute.get('/feed', async (c) => {
  const peer = await peerOf('GET', '/api/fed/feed', c.req.header('authorization'))
  if (!peer) return c.json({ error: 'not linked' }, 401)
  const since = Math.max(0, Number(c.req.query('since')) || 0)
  c.header('x-accel-buffering', 'no') // (a proxy in front must pass each event on as it is written)
  return streamSSE(c, async (stream) => {
    let open = true
    const queue: { event: string; data: string }[] = []
    let wake: (() => void) | null = null
    const close = await openFeed(peer, since, (event, data) => {
      queue.push({ event, data })
      wake?.()
    })
    stream.onAbort(() => {
      open = false
      wake?.()
    })
    try {
      while (open) {
        while (queue.length && open) {
          const m = queue.shift()!
          await stream.writeSSE({ event: m.event, data: m.data })
          if (m.event === 'state' && m.data.includes('"gone"')) open = false
        }
        if (!open) break
        // Nothing to say: a beat every few seconds keeps the request alive and tells the other side we are here.
        const timed = await new Promise<boolean>((res) => {
          const t = setTimeout(() => res(true), __beat())
          wake = () => {
            clearTimeout(t)
            res(false)
          }
        })
        wake = null
        if (timed && open) await stream.writeSSE({ event: 'beat', data: String(Date.now()) })
      }
    } finally {
      close()
    }
  })
})
