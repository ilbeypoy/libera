/**
 * /api/invites — the links that let one more person in. Only the people who run this server (admins)
 * make them: one link, one person, good for two weeks.
 */
import { Hono } from 'hono'
import { createInvite, invitedBy, listInvites, revokeInvite } from '../lib/invites'

export const invites = new Hono()

invites.use('*', async (c, next) => {
  if (c.get('user')?.role !== 'admin') return c.json({ error: 'Only the people who run this server can invite' }, 403)
  await next()
})
invites.get('/', async (c) => c.json({ invites: await listInvites(c.get('user')!.id), people: await invitedBy(c.get('user')!.id) }))
invites.post('/', async (c) => {
  const open = (await listInvites(c.get('user')!.id)).filter((i) => !i.usedBy && i.expiresAt > Date.now())
  if (open.length >= 20) return c.json({ error: 'Twenty unused invitations is the limit — take one back first' }, 409)
  return c.json(await createInvite(c.get('user')!.id))
})
invites.delete('/:token', async (c) => ((await revokeInvite(c.get('user')!.id, c.req.param('token'))) ? c.json({ ok: true }) : c.json({ error: 'not found, or already used' }, 404)))
