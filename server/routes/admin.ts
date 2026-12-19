import { eodhdAccount, meterToday } from '../lib/eodhd-meter'
import { Hono } from 'hono'
import {
  listUsers,
  createUser,
  deleteUser,
  getUserByUsernameRaw,
  getUserById,
  countAdmins,
  setUserTokenLimit,
  setUserTaskLimits,
  setUserMaxFiles,
} from '../db'
import { hashPassword } from '../auth'
import { getXaiBalance } from '../ai/billing'
import { refreshBrokerUsers } from '../lib/broker'
import { workers } from '../lib/workers/engine'
import { copy } from '../lib/copy/engine'
import { robinhoodOf } from '../lib/robinhood/broker'

const MIN_PW = 8
const MAX_PW = 256

export const admin = new Hono()

// Admin-only: list users with their token usage.
admin.get('/users', async (c) => c.json(await listUsers()))

// Admin-only: the team's xAI prepaid balance (via the Management API).
admin.get('/xai-balance', async (c) => c.json(await getXaiBalance(c.req.query('force') === '1')))

// Admin-only: create a user (the ONLY way to register — no public signup).
admin.post('/users', async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as {
    username?: string
    password?: string
    name?: string
    role?: string
  }
  const username = body.username?.trim()
  const password = body.password ?? ''
  if (!username || password.length < MIN_PW || password.length > MAX_PW) {
    return c.json({ error: `Username and a password of ${MIN_PW}-${MAX_PW} characters are required` }, 400)
  }
  if (await getUserByUsernameRaw(username)) return c.json({ error: 'That username already exists' }, 409)
  const { hash, salt } = hashPassword(password)
  const user = await createUser({
    username,
    password_hash: hash,
    salt,
    role: body.role === 'admin' ? 'admin' : 'user',
    name: body.name ?? null,
  })
  await refreshBrokerUsers() // who has IBKR follows the admin role
  return c.json(user)
})

admin.patch('/users/:id', async (c) => {
  const id = c.req.param('id')
  if (!await getUserById(id)) return c.json({ error: 'not found' }, 404)
  const b = (await c.req.json().catch(() => ({}))) as {
    tokenLimit?: number | null
    taskDailyLimit?: number | null
    taskOccasionalLimit?: number | null
    maxFiles?: number | null
  }
  const norm = (v: number | null | undefined) => (v == null || v < 0 ? null : Math.floor(v))
  if ('tokenLimit' in b) {
    const lim = b.tokenLimit
    await setUserTokenLimit(id, lim == null || lim <= 0 ? null : Math.floor(lim))
  }
  if ('maxFiles' in b) {
    const n = b.maxFiles
    await setUserMaxFiles(id, n == null || n <= 0 ? null : Math.min(50, Math.floor(n)))
  }
  if ('taskDailyLimit' in b || 'taskOccasionalLimit' in b) {
    const cur = (await getUserById(id))!
    await setUserTaskLimits(
      id,
      'taskDailyLimit' in b ? norm(b.taskDailyLimit) : cur.taskDailyLimit,
      'taskOccasionalLimit' in b ? norm(b.taskOccasionalLimit) : cur.taskOccasionalLimit,
    )
  }
  return c.json(await getUserById(id))
})

admin.delete('/users/:id', async (c) => {
  const me = c.get('user')!
  const id = c.req.param('id')
  if (me.id === id) return c.json({ error: 'You cannot delete your own account' }, 400)
  const target = await getUserById(id)
  if (target?.role === 'admin' && await countAdmins() <= 1) {
    return c.json({ error: 'Cannot delete the last admin' }, 400)
  }
  // What acts for them stops first — without trading: their workers are let go (nothing cancelled or sold; what
  // rests at the broker stays in their own account), their copies and the copies of them stop keeping the
  // shares, their broker connection is shut. Then they and every key and connection of theirs are deleted.
  const why = 'the account was deleted by whoever runs this server'
  await workers.detachUser(id, why).catch((e) => console.error('[admin] detaching workers:', e))
  await copy.endFor(id, why).catch((e) => console.error('[admin] ending copies:', e))
  try {
    robinhoodOf(id).stop()
  } catch {
    /* no Robinhood here */
  }
  await deleteUser(id)
  await refreshBrokerUsers()
  return c.json({ ok: true })
})

/** Market-data usage today: what this server counted (by source and endpoint) and EODHD's own counter. */
admin.get('/eodhd-usage', async (c) => {
  const [today, account] = [meterToday(), await eodhdAccount()]
  return c.json({ today, account })
})
