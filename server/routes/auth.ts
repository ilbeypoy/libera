import { Hono } from 'hono'
import { getCookie } from 'hono/cookie'
import {
  countUsers,
  createUser,
  getUserByUsernameRaw,
  createSession,
  deleteSession,
  setLastLogin,
  claimOrphanData,
  deleteUser,
  setUserName,
} from '../db'
import { TERMS_TEXT, TERMS_VERSION, claimInvite, openInvite } from '../lib/invites'
import { dropSetupCode, setupCodeMatches } from '../lib/setup-code'
import {
  hashPassword,
  verifyPassword,
  setSessionCookie,
  clearSessionCookie,
  SESSION_COOKIE,
  DUMMY_CREDENTIAL,
  clientKey,
  loginAllowed,
  recordLoginFailure,
  recordLoginSuccess,
} from '../auth'
import type { AuthStatus } from '../../shared/types'

const MIN_PW = 8
const MAX_PW = 256

export const auth = new Hono()

auth.get('/status', async (c) => {
  const status: AuthStatus = { setupRequired: (await countUsers()) === 0, user: c.get('user') }
  return c.json(status)
})

// One-time first-run admin setup. Disabled once any user exists. It needs the setup code the server printed when
// it started (lib/setup-code): a freshly installed server must not belong to whoever finds it first.
auth.post('/setup', async (c) => {
  if (await countUsers() > 0) return c.json({ error: 'Setup already completed' }, 403)
  const body = (await c.req.json().catch(() => ({}))) as {
    username?: string
    password?: string
    name?: string
    setupCode?: string
  }
  const key = clientKey(c)
  if (!loginAllowed(key)) return c.json({ error: 'Too many attempts. Please wait a few minutes and try again.' }, 429)
  if (!(await setupCodeMatches(body.setupCode))) {
    recordLoginFailure(key)
    return c.json({ error: 'That is not the setup code — it is printed in the server’s log when it starts, and kept in data/secrets/setup-code.' }, 403)
  }
  const username = body.username?.trim()
  const password = body.password ?? ''
  if (!username || password.length < MIN_PW || password.length > MAX_PW) {
    return c.json({ error: `Username and a password of ${MIN_PW}-${MAX_PW} characters are required` }, 400)
  }
  const { hash, salt } = hashPassword(password)
  const user = await createUser({ username, password_hash: hash, salt, role: 'admin', name: body.name ?? null })
  await claimOrphanData(user.id) // any pre-existing single-user data becomes the admin's
  await dropSetupCode()
  const { token, expiresAt } = await createSession(user.id)
  await setLastLogin(user.id)
  setSessionCookie(c, token, expiresAt)
  return c.json({ user: { id: user.id, username: user.username, name: user.name, role: user.role } })
})

auth.post('/login', async (c) => {
  const key = clientKey(c)
  if (!loginAllowed(key)) {
    return c.json({ error: 'Too many attempts. Please wait a few minutes and try again.' }, 429)
  }
  const body = (await c.req.json().catch(() => ({}))) as { username?: string; password?: string }
  const row = body.username ? await getUserByUsernameRaw(body.username.trim()) : null
  // Always run scrypt (real or dummy) so a missing user can't be detected by timing.
  const ok = row
    ? verifyPassword(body.password ?? '', row.salt, row.password_hash)
    : (verifyPassword(body.password ?? '', DUMMY_CREDENTIAL.salt, DUMMY_CREDENTIAL.hash), false)
  if (!row || !ok) {
    recordLoginFailure(key)
    return c.json({ error: 'Invalid username or password' }, 401)
  }
  recordLoginSuccess(key)
  const { token, expiresAt } = await createSession(row.id)
  await setLastLogin(row.id)
  setSessionCookie(c, token, expiresAt)
  return c.json({ user: { id: row.id, username: row.username, name: row.name, role: row.role } })
})

/** The terms a person accepts when they join. */
auth.get('/terms', (c) => c.json({ version: TERMS_VERSION, text: TERMS_TEXT }))

/** Is this invitation still good, and who sent it? */
auth.get('/invite/:token', async (c) => {
  const inv = await openInvite(c.req.param('token'))
  return inv ? c.json({ ok: true, from: inv.inviterName }) : c.json({ ok: false, error: 'This invitation was already used, or it ran out.' }, 404)
})

/** Join with an invitation: the only way in besides the first account and the people an admin adds. */
auth.post('/join', async (c) => {
  const key = clientKey(c)
  if (!loginAllowed(key)) return c.json({ error: 'Too many attempts. Please wait a few minutes and try again.' }, 429)
  const body = (await c.req.json().catch(() => ({}))) as { token?: string; username?: string; password?: string; name?: string; terms?: string }
  const username = body.username?.trim() ?? ''
  const password = body.password ?? ''
  if (!/^[a-zA-Z0-9_.-]{3,32}$/.test(username)) return c.json({ error: 'A username is 3 to 32 letters, digits, dots, dashes or underscores' }, 400)
  if (password.length < MIN_PW || password.length > MAX_PW) return c.json({ error: `A password is ${MIN_PW} to ${MAX_PW} characters` }, 400)
  if (body.terms !== TERMS_VERSION) return c.json({ error: 'The terms must be accepted to join' }, 400)
  if (!body.token || !(await openInvite(body.token))) {
    recordLoginFailure(key)
    return c.json({ error: 'This invitation was already used, or it ran out.' }, 404)
  }
  if (await getUserByUsernameRaw(username)) return c.json({ error: 'That username is taken' }, 409)
  const { hash, salt } = hashPassword(password)
  const user = await createUser({ username, password_hash: hash, salt, role: 'user', name: body.name?.trim().slice(0, 60) || null })
  // The link is used exactly once: a second person racing for it loses, and their half-made account is removed.
  if (!(await claimInvite(body.token, user.id))) {
    await deleteUser(user.id)
    return c.json({ error: 'This invitation was already used, or it ran out.' }, 404)
  }
  const { token, expiresAt } = await createSession(user.id)
  await setLastLogin(user.id)
  setSessionCookie(c, token, expiresAt)
  return c.json({ user: { id: user.id, username: user.username, name: user.name, role: user.role } })
})

// What you are called here: on the screen, and by your agents (they read it at the start of every answer).
auth.patch('/me', async (c) => {
  const user = c.get('user')
  if (!user) return c.json({ error: 'Not signed in' }, 401)
  const b = (await c.req.json().catch(() => ({}))) as { name?: unknown }
  const name = typeof b.name === 'string' ? b.name.replace(/\s+/g, ' ').trim() : ''
  if (!name || name.length > 40) return c.json({ error: 'A name of 1 to 40 characters' }, 400)
  await setUserName(user.id, name)
  return c.json({ user: { ...user, name } })
})

auth.post('/logout', async (c) => {
  const token = getCookie(c, SESSION_COOKIE)
  if (token) await deleteSession(token)
  clearSessionCookie(c)
  return c.json({ ok: true })
})
