import { scryptSync, randomBytes, timingSafeEqual } from 'node:crypto'
import type { Context, Next } from 'hono'
import { getConnInfo } from '@hono/node-server/conninfo'
import { isIP } from 'node:net'
import { getCookie, setCookie, deleteCookie } from 'hono/cookie'
import { isProd } from './env'
import { getSessionUser } from './db'
import type { SessionUser } from '../shared/types'

// Make c.get('user') strongly typed everywhere.
declare module 'hono' {
  interface ContextVariableMap {
    user: SessionUser | null
  }
}

export const SESSION_COOKIE = 'lb_session'
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000 // 30 days

export function hashPassword(password: string): { hash: string; salt: string } {
  const salt = randomBytes(16).toString('hex')
  const hash = scryptSync(password, salt, 64).toString('hex')
  return { hash, salt }
}

export function verifyPassword(password: string, salt: string, hash: string): boolean {
  const expected = Buffer.from(hash, 'hex')
  const actual = scryptSync(password, salt, 64)
  return expected.length === actual.length && timingSafeEqual(expected, actual)
}

export function setSessionCookie(c: Context, token: string, expiresAt: number): void {
  setCookie(c, SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: 'Lax',
    secure: isProd,
    path: '/',
    expires: new Date(expiresAt),
  })
}

export function clearSessionCookie(c: Context): void {
  deleteCookie(c, SESSION_COOKIE, { path: '/' })
}

/** Attaches the authenticated user (or null) to every request. */
export async function authMiddleware(c: Context, next: Next): Promise<void> {
  const token = getCookie(c, SESSION_COOKIE)
  c.set('user', token ? await getSessionUser(token) : null)
  await next()
}

export async function requireAuth(c: Context, next: Next): Promise<Response | void> {
  if (!c.get('user')) return c.json({ error: 'unauthorized' }, 401)
  await next()
}

export async function requireAdmin(c: Context, next: Next): Promise<Response | void> {
  const user = c.get('user')
  if (!user || user.role !== 'admin') return c.json({ error: 'forbidden' }, 403)
  await next()
}

/* ── login rate limiting (in-memory, per client) ─────────── */
const RL_WINDOW_MS = 15 * 60 * 1000
const RL_MAX = 8
const rlMap = new Map<string, { count: number; first: number }>()

/** A loopback or private address: a reverse proxy on this machine (or in a container next to it). */
function localAddress(ip: string): boolean {
  const v4 = ip.replace(/^::ffff:/i, '')
  if (isIP(v4) === 4) {
    const [a, b] = v4.split('.').map(Number)
    return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
  }
  const v6 = ip.toLowerCase()
  return v6 === '::1' || v6.startsWith('fc') || v6.startsWith('fd') || v6.startsWith('fe80:')
}

/**
 * Who is asking, for the login limit. It is the address the connection really comes from — unless that is a
 * proxy of this server's own (loopback or a private network), and then it is the address that proxy put LAST
 * in X-Forwarded-For (else X-Real-IP). Whatever a client writes into X-Forwarded-For itself stands in front of
 * that and is never believed: a made-up address per guess must not buy a fresh allowance of guesses.
 */
export function clientKey(c: Context): string {
  let peer = ''
  try {
    peer = getConnInfo(c).remote.address ?? ''
  } catch {
    /* not served by the Node server (tests) */
  }
  if (peer && !localAddress(peer)) return peer.replace(/^::ffff:/i, '')
  const fwd = (c.req.header('x-forwarded-for') ?? '')
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean)
  return fwd.at(-1) || c.req.header('x-real-ip')?.trim() || peer || 'local'
}
export function loginAllowed(key: string): boolean {
  const e = rlMap.get(key)
  if (!e) return true
  if (Date.now() - e.first > RL_WINDOW_MS) {
    rlMap.delete(key)
    return true
  }
  return e.count < RL_MAX
}
export function recordLoginFailure(key: string): void {
  const now = Date.now()
  // Old entries go once the table is large (it must not grow without end).
  if (rlMap.size > 10_000) for (const [k, v] of rlMap) if (now - v.first > RL_WINDOW_MS || rlMap.size > 10_000) rlMap.delete(k)
  const e = rlMap.get(key)
  if (!e || now - e.first > RL_WINDOW_MS) rlMap.set(key, { count: 1, first: now })
  else e.count++
}
export function recordLoginSuccess(key: string): void {
  rlMap.delete(key)
}

/** A constant dummy hash so a missing user costs the same as a wrong password. */
export const DUMMY_CREDENTIAL = hashPassword('libera::nonexistent::user::pad')

/** Reject state-changing cross-origin requests (defense-in-depth atop SameSite=Lax). */
export async function csrfGuard(c: Context, next: Next): Promise<Response | void> {
  const m = c.req.method
  if (m === 'GET' || m === 'HEAD' || m === 'OPTIONS') {
    await next()
    return
  }
  const origin = c.req.header('origin')
  if (origin) {
    // Compare hostnames (ignore port) so the Vite dev proxy (5173 → 8787) works,
    // while still blocking genuinely cross-site origins (evil.com).
    const reqHost = (c.req.header('host') ?? '').split(':')[0]
    let ok = false
    try {
      ok = new URL(origin).hostname === reqHost
    } catch {
      ok = false
    }
    if (!ok) return c.json({ error: 'forbidden' }, 403)
  }
  await next()
}
