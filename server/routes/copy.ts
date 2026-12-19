/**
 * /api/copy — copy trading, each user's own. A follower starts, feeds, pauses and stops their copies
 * themselves; a leader sees only who copies them (names and dates, never money). Whether follower
 * orders are really sent is one server switch, the admin's (default: rehearsal — nothing is sent).
 */
import { Hono } from 'hono'
import { requireAdmin } from '../auth'
import { copy, type CopyFail } from '../lib/copy/engine'
import { COPY_CONSENT_VERSION, copyConsent, copyLeaderTerms } from '../lib/copy/consent'
import { cancelInvites, createInvite, linkWith, remoteState, setPeer, unlink } from '../lib/copy/fed'

export const copyRoute = new Hono()

const uid = (c: { get: (k: 'user') => { id: string } | null }) => c.get('user')!.id
const body = async (c: { req: { json: () => Promise<unknown> } }) => ((await c.req.json().catch(() => ({}))) ?? {}) as Record<string, unknown>
const error = (r: CopyFail) => ({ error: r.error })

copyRoute.get('/', async (c) => c.json({ ...(await copy.overview(uid(c))), remote: await remoteState(uid(c)).catch(() => undefined) }))

/** The words a follower accepts before a copy starts. */
copyRoute.get('/consent', (c) => c.json(copyConsent()))
/** What a person accepts before they invite someone to copy them. */
copyRoute.get('/consent/leader', (c) => c.json(copyLeaderTerms()))

// The server switch: are follower orders really sent? Admin only.
copyRoute.get('/admin', requireAdmin, async (c) => c.json({ live: await copy.isLive() }))
copyRoute.put('/admin', requireAdmin, async (c) => {
  const b = await body(c)
  if (typeof b.live !== 'boolean') return c.json({ error: 'live must be true or false' }, 400)
  await copy.setLive(b.live)
  return c.json({ live: await copy.isLive() })
})

/* ── other servers: each person on their own installation ───────────── */

/** Make a one-time code for someone on another server (the terms of being copied are accepted with it). */
copyRoute.post('/remote/invites', async (c) => {
  const b = await body(c)
  const r = await createInvite(uid(c), typeof b.terms === 'string' ? b.terms : null)
  return r.ok ? c.json({ code: r.code, expiresAt: r.expiresAt }) : c.json({ error: r.error }, r.status)
})
/** Take back the codes I made that nobody has used yet. */
copyRoute.delete('/remote/invites', async (c) => c.json({ cancelled: await cancelInvites(uid(c)) }))
/** Enter a code someone on another server gave me. */
copyRoute.post('/remote/links', async (c) => {
  const b = await body(c)
  const r = await linkWith(uid(c), typeof b.code === 'string' ? b.code : '')
  return r.ok ? c.json(r.leader) : c.json({ error: r.error }, r.status)
})
copyRoute.delete('/remote/links/:id', async (c) => {
  const r = await unlink(uid(c), c.req.param('id'))
  return r.ok ? c.json({ ok: true }) : c.json({ error: r.error }, r.status)
})
/** Someone on another server who is linked to me: take it back (off), give it back (active), or remove it. */
copyRoute.post('/remote/peers/:id', async (c) => {
  const b = await body(c)
  const to = b.status === 'off' || b.status === 'active' || b.status === 'gone' ? b.status : null
  if (!to) return c.json({ error: 'status must be "off", "active" or "gone"' }, 400)
  const r = await setPeer(uid(c), c.req.param('id'), to)
  return r.ok ? c.json({ ok: true }) : c.json({ error: r.error }, r.status)
})

// Whom I invite to copy me. Being copied is my own decision, made person by person, and I can take it back.
copyRoute.get('/people', async (c) => c.json(await copy.people(uid(c))))
copyRoute.post('/grants', async (c) => {
  const b = await body(c)
  const r = await copy.invite(uid(c), { userId: typeof b.userId === 'string' ? b.userId : undefined, username: typeof b.username === 'string' ? b.username : undefined }, typeof b.terms === 'string' ? b.terms : null)
  return r.ok ? c.json(r.person) : c.json(error(r), r.status)
})
copyRoute.delete('/grants/:userId', async (c) => {
  await copy.uninvite(uid(c), c.req.param('userId'))
  return c.json({ ok: true })
})

/** Start copying someone: the caller's own decision, with their own limits, after accepting the terms. */
copyRoute.post('/', async (c) => {
  const b = await body(c)
  if (typeof b.leaderId !== 'string' || !b.leaderId) return c.json({ error: 'leaderId required' }, 400)
  if (typeof b.amount !== 'number') return c.json({ error: 'amount required' }, 400)
  if (b.consent !== true) return c.json({ error: 'Read and accept the terms first' }, 400)
  const broker = b.broker === 'robinhood' || b.broker === 'ibkr' ? b.broker : null
  const r = await copy.startCopy(uid(c), b.leaderId, b.amount, b.settings, COPY_CONSENT_VERSION, broker)
  return r.ok ? c.json(r.copy) : c.json(error(r), r.status)
})

copyRoute.get('/:id', async (c) => {
  const d = await copy.detail(uid(c), c.req.param('id'))
  return d ? c.json(d) : c.json({ error: 'Not found' }, 404)
})

/** What the copy was worth over time (the line on its page). */
copyRoute.get('/:id/history', async (c) => {
  const h = await copy.history(uid(c), c.req.param('id'))
  return h ? c.json(h) : c.json({ error: 'Not found' }, 404)
})

copyRoute.patch('/:id', async (c) => {
  const b = await body(c)
  if (!b.settings || typeof b.settings !== 'object') return c.json({ error: 'settings required' }, 400)
  const r = await copy.updateSettings(uid(c), c.req.param('id'), b.settings)
  return r.ok ? c.json(r.copy) : c.json(error(r), r.status)
})

copyRoute.post('/:id/deposit', async (c) => {
  const b = await body(c)
  if (typeof b.amount !== 'number') return c.json({ error: 'amount required' }, 400)
  const r = await copy.deposit(uid(c), c.req.param('id'), b.amount)
  return r.ok ? c.json(r.copy) : c.json(error(r), r.status)
})

copyRoute.post('/:id/withdraw', async (c) => {
  const b = await body(c)
  if (typeof b.amount !== 'number') return c.json({ error: 'amount required' }, 400)
  const r = await copy.withdraw(uid(c), c.req.param('id'), b.amount)
  return r.ok ? c.json(r.copy) : c.json(error(r), r.status)
})

copyRoute.post('/:id/pause', async (c) => {
  const r = await copy.pause(uid(c), c.req.param('id'))
  return r.ok ? c.json(r.copy) : c.json(error(r), r.status)
})

copyRoute.post('/:id/resume', async (c) => {
  const r = await copy.resume(uid(c), c.req.param('id'))
  return r.ok ? c.json(r.copy) : c.json(error(r), r.status)
})

/** Sell one stock (or a part of it) out of the copy. */
copyRoute.post('/:id/sell', async (c) => {
  const b = await body(c)
  if (typeof b.symbol !== 'string' || !b.symbol.trim()) return c.json({ error: 'symbol required' }, 400)
  const r = await copy.sellOut(uid(c), c.req.param('id'), b.symbol, typeof b.fraction === 'number' ? b.fraction : 1)
  return r.ok ? c.json(r.intent) : c.json(error(r), r.status)
})

/** A stock the caller had sold out of the copy by hand is copied again from the leader's next buy of it. */
copyRoute.delete('/:id/sitting/:symbol', async (c) => {
  const r = await copy.copyAgain(uid(c), c.req.param('id'), c.req.param('symbol'))
  return r.ok ? c.json(r.copy) : c.json(error(r), r.status)
})

/** Stop the copy: sell everything it holds, or keep the shares as the caller's own. */
copyRoute.post('/:id/stop', async (c) => {
  const b = await body(c)
  if (b.mode !== 'sell' && b.mode !== 'keep') return c.json({ error: 'mode must be "sell" or "keep"' }, 400)
  const r = await copy.stopCopy(uid(c), c.req.param('id'), b.mode)
  return r.ok ? c.json(r.copy) : c.json(error(r), r.status)
})
