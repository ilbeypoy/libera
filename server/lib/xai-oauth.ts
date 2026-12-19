/**
 * Grok subscription login for xAI (OAuth 2.0 device code, RFC 8628): a user runs Libera on
 * their own Grok plan instead of the server's paid API key.
 *
 * Ported from Hermes Agent — hermes_cli/auth_xai.py, hermes_cli/auth_device_flow.py and the
 * xai-oauth branch of agent/agent_runtime_helpers.py at commit 7fa45eb.
 * Hermes Agent is MIT licensed, Copyright (c) 2025 Nous Research —
 * https://github.com/NousResearch/hermes-agent
 *
 *  - The client_id is the public one Hermes uses (xAI's Grok CLI client), so xAI's consent page
 *    may say "Grok Build". It allows no redirect back to our domain: device code is the flow.
 *  - Tokens are sealed with the server vault (AES-256-GCM, bound to user + field), never logged
 *    and never sent to the browser. xAI rotates the refresh token on EVERY refresh (single use),
 *    so refreshes run one at a time per user and the new pair is stored before it is used.
 *  - The bearer only ever goes to https://*.x.ai — and, for a plan's answers, to xAI's Grok Build proxy (below).
 *
 * Since 2026-12-09 (Hermes de18c4b, 0d39212, 3ef49b0) a plan's answers are asked for at xAI's Grok Build proxy,
 * https://cli-chat-proxy.grok.com/v1, with the headers xAI's own command-line client sends: on api.x.ai a plan's
 * sign-in now gets the pay-as-you-go limits of an API team (0 requests a minute), and the proxy refuses a request
 * without those headers (HTTP 426). The API key stays on api.x.ai, and so do the REST routes outside the
 * conversation (speech to text), as in Hermes.
 */
import { nanoid } from 'nanoid'
import * as db from '../db'
import { openSecret, sealSecret } from './vault'

export const XAI_OAUTH_ISSUER = 'https://auth.x.ai'
const DISCOVERY_URL = `${XAI_OAUTH_ISSUER}/.well-known/openid-configuration`
export const XAI_OAUTH_CLIENT_ID = 'b1a00492-073a-47ea-816f-4c329264a828'
const SCOPE = 'openid profile email offline_access grok-cli:access api:access'
const DEVICE_CODE_URL = `${XAI_OAUTH_ISSUER}/oauth2/device/code`
const DEVICE_CODE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code'
export const DEFAULT_XAI_API_BASE_URL = 'https://api.x.ai/v1'
export const XAI_GROK_PROXY_HOST = 'cli-chat-proxy.grok.com'
/** Where a plan's answers are asked for. */
export const DEFAULT_XAI_OAUTH_BASE_URL = `https://${XAI_GROK_PROXY_HOST}/v1`
/** The client version Hermes sends (hermes_cli/auth_constants.py DEFAULT_XAI_GROK_CLIENT_VERSION). */
export const XAI_GROK_CLIENT_VERSION = '1.0.67'
/** What the proxy requires (Hermes XAI_GROK_PROXY_REQUIRED_HEADERS); without them it answers 426. */
export const XAI_GROK_PROXY_HEADERS: Readonly<Record<string, string>> = {
  'x-xai-token-auth': 'xai-grok-cli',
  'x-authenticateresponse': 'authenticate-response',
  'x-grok-client-mode': 'headless',
  'x-grok-client-version': XAI_GROK_CLIENT_VERSION,
  'x-grok-client-identifier': 'grok-shell',
}
// Access tokens live ~6h; refresh up to an hour early (narrowed for short-lived device JWTs).
const REFRESH_SKEW_S = 3600
const FORM = { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' }
const DISCOVERY_TTL_MS = 6 * 3600_000
const SESSION_TTL_MS = 30 * 60_000

/* ── transport (swappable in tests; every xAI call goes through it) ─────── */

const realFetch: typeof fetch = (input, init) => fetch(input, init)
let fetchImpl: typeof fetch = realFetch
export const xaiFetch: typeof fetch = (input, init) => fetchImpl(input, init)
/** Test hook: route every xAI request (OAuth + inference) through `f`; null restores the network. */
export function __setXaiFetch(f: typeof fetch | null): void {
  fetchImpl = f ?? realFetch
}

/* ── errors ──────────────────────────────────────────────────────────── */

export type XaiAuthCode =
  | 'not_connected'
  | 'discovery_failed'
  | 'discovery_invalid'
  | 'device_code_failed'
  | 'refresh_failed'
  | 'needs_login'
  | 'tier_denied'

export class XaiAuthError extends Error {
  constructor(
    message: string,
    readonly code: XaiAuthCode,
    readonly relogin = false,
  ) {
    super(message)
  }
}

const clean = (v: unknown): string => String(v ?? '').trim()
const sleep = (ms: number) => new Promise((r) => setTimeout(r, Math.max(0, ms)))

/* ── endpoint pinning ────────────────────────────────────────────────── */

const isXaiHost = (host: string) => host === 'x.ai' || host.endsWith('.x.ai')

export type XaiUrlProblem = 'scheme' | 'host' | 'origin' | 'authority' | 'port'

/**
 * Why `url` may not receive the bearer, or null: it must be HTTPS on x.ai / *.x.ai — or, with `grokProxy`,
 * exactly https://cli-chat-proxy.grok.com on its own port. A name or password in the address, or a backslash,
 * is refused whatever the host: clients disagree on where such an address's host ends (Hermes _xai_url_problem).
 */
export function xaiUrlProblem(url: string, opts: { grokProxy?: boolean } = {}): XaiUrlProblem | null {
  if (url.includes('\\')) return 'authority'
  let u: URL
  try {
    u = new URL(url)
  } catch {
    return 'host'
  }
  if (u.username || u.password) return 'authority'
  if (u.protocol !== 'https:') return 'scheme'
  const host = u.hostname.toLowerCase()
  if (!host) return 'host'
  if (opts.grokProxy && host === XAI_GROK_PROXY_HOST) return u.port && u.port !== '443' ? 'port' : null
  return isXaiHost(host) ? null : 'origin'
}

const isGrokProxyUrl = (url: string): boolean => {
  if (xaiUrlProblem(url, { grokProxy: true })) return false
  return new URL(url).hostname.toLowerCase() === XAI_GROK_PROXY_HOST
}

/** A discovered endpoint that is not HTTPS on the xAI origin could receive the refresh token forever. */
function pinEndpoint(url: string, field: string): string {
  const problem = xaiUrlProblem(url)
  if (!problem) return url
  throw new XaiAuthError(
    problem === 'origin'
      ? `xAI OIDC discovery ${field} is not on the xAI origin (${url}) — refusing to use it.`
      : `xAI OIDC discovery returned an unusable ${field}: ${url}`,
    'discovery_invalid',
  )
}

/**
 * Where a plan's answers are asked for: the Grok Build proxy. A configured address is kept only when it is another
 * *.x.ai one (a staging address) or the proxy itself; the public API address moves to the proxy (Hermes keeps a
 * validated base the same way and moves a legacy api.x.ai onto the proxy).
 */
export function xaiOauthBaseUrl(configured: string | undefined): string {
  const c = clean(configured).replace(/\/+$/, '')
  if (!c || xaiUrlProblem(c, { grokProxy: true })) return DEFAULT_XAI_OAUTH_BASE_URL
  return new URL(c).hostname.toLowerCase() === 'api.x.ai' ? DEFAULT_XAI_OAUTH_BASE_URL : c
}

/** Where a plan's sign-in reaches the REST routes outside the conversation (speech to text): *.x.ai only. */
export function xaiOauthRestBaseUrl(configured: string | undefined): string {
  const c = clean(configured).replace(/\/+$/, '')
  return c && !xaiUrlProblem(c) ? c : DEFAULT_XAI_API_BASE_URL
}

/** The headers the Grok Build proxy requires — only for an address on the proxy, nothing for any other. */
export function xaiGrokProxyHeaders(base: string): Record<string, string> {
  return isGrokProxyUrl(base) ? { ...XAI_GROK_PROXY_HEADERS } : {}
}

/* ── discovery ───────────────────────────────────────────────────────── */

interface Discovery {
  token: string
  revoke: string | null
}
let discoveryCache: { at: number; value: Discovery } | null = null

async function discovery(): Promise<Discovery> {
  if (discoveryCache && Date.now() - discoveryCache.at < DISCOVERY_TTL_MS) return discoveryCache.value
  let res: Response
  try {
    res = await xaiFetch(DISCOVERY_URL, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(15_000) })
  } catch (e) {
    throw new XaiAuthError(`xAI OIDC discovery failed: ${e instanceof Error ? e.message : e}`, 'discovery_failed')
  }
  if (res.status !== 200) throw new XaiAuthError(`xAI OIDC discovery returned status ${res.status}.`, 'discovery_failed')
  const j = (await res.json().catch(() => null)) as Record<string, unknown> | null
  if (!j || typeof j !== 'object') throw new XaiAuthError('xAI OIDC discovery returned invalid JSON.', 'discovery_failed')
  const authorization = clean(j.authorization_endpoint)
  const token = clean(j.token_endpoint)
  if (!authorization || !token) throw new XaiAuthError('xAI OIDC discovery response was missing required endpoints.', 'discovery_failed')
  pinEndpoint(authorization, 'authorization_endpoint')
  pinEndpoint(token, 'token_endpoint')
  const rv = clean(j.revocation_endpoint)
  const value = { token, revoke: rv && !xaiUrlProblem(rv) ? rv : null }
  discoveryCache = { at: Date.now(), value }
  return value
}

/* ── JWT timing ──────────────────────────────────────────────────────── */

function jwtPayload(token: string): Record<string, unknown> | null {
  const parts = token.split('.')
  if (parts.length < 2) return null
  try {
    return JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as Record<string, unknown>
  } catch {
    return null
  }
}

/** `exp` claim (epoch seconds) of a JWT-shaped token, or null. */
export function jwtExp(token: string): number | null {
  const exp = jwtPayload(token)?.exp
  return typeof exp === 'number' && Number.isFinite(exp) ? exp : null
}

export function isExpiring(token: string, skewSeconds: number, nowMs = Date.now()): boolean {
  const exp = jwtExp(token)
  return exp != null && exp <= nowMs / 1000 + Math.max(0, skewSeconds)
}

/**
 * Proactive-refresh lead time. Device-code logins often return ~15-minute JWTs; the full hour
 * would refresh on every use, burning single-use refresh tokens.
 */
export function proactiveSkew(token: string, nowMs = Date.now()): number {
  const exp = jwtExp(token)
  if (exp == null) return REFRESH_SKEW_S
  const remaining = exp - nowMs / 1000
  return remaining > 0 && remaining <= 45 * 60 ? Math.min(120, REFRESH_SKEW_S) : REFRESH_SKEW_S
}

/* ── failure classification (Hermes: _is_entitlement_403 for xai-oauth) ── */

export type XaiFailure = 'stale' | 'entitlement' | 'rate_limit' | 'client' | 'other'

/**
 * Any 403 from the subscription is entitlement (plan / quota / tier) EXCEPT xAI's stale-token
 * signals, which a refresh fixes. Quota exhaustion arrives as 403, not 429.
 */
export function classifyXaiFailure(status: number, body: string): XaiFailure {
  const hay = body.toLowerCase()
  if (status === 401) return 'stale'
  // The proxy refuses a client it does not accept (missing headers, a version it no longer takes): not the
  // account's fault and not fixed by a refresh — this path needs an update.
  if (status === 426) return 'client'
  if (status === 403)
    return hay.includes('[wke=unauthenticated:') || hay.includes('oauth2 access token could not be validated') ? 'stale' : 'entitlement'
  if (status === 402) return 'entitlement'
  if (status === 429)
    return /usage limit|run out|out of credits|spending-limit|subscription/.test(hay) ? 'entitlement' : 'rate_limit'
  return 'other'
}

/** xAI's own sentence from an error body (for the user), without JSON noise. */
export function xaiErrorText(body: string): string {
  try {
    const j = JSON.parse(body) as { error?: unknown; message?: unknown; code?: unknown }
    const e = typeof j.error === 'string' ? j.error : typeof j.message === 'string' ? j.message : typeof j.code === 'string' ? j.code : ''
    if (e) return e.slice(0, 300)
  } catch {
    /* not JSON */
  }
  return body.trim().slice(0, 300) || 'no details'
}

/* ── token store ─────────────────────────────────────────────────────── */

const ctx = (userId: string, field: 'access' | 'refresh') => `user:${userId}:xai-oauth:${field}`

interface Claims {
  email: string | null
  name: string | null
  subject: string | null
}
function idClaims(idToken: string): Claims {
  const p = idToken ? jwtPayload(idToken) : null
  const s = (k: string) => (typeof p?.[k] === 'string' && p[k] ? (p[k] as string) : null)
  return { email: s('email'), name: s('name') ?? s('preferred_username'), subject: s('sub') }
}

async function storeTokens(
  userId: string,
  t: { access: string; refresh: string; idToken: string; tokenEndpoint: string },
  fresh: boolean,
): Promise<void> {
  const claims = idClaims(t.idToken)
  await db.saveXaiTokens(userId, {
    accessSealed: await sealSecret(t.access, ctx(userId, 'access')),
    refreshSealed: await sealSecret(t.refresh, ctx(userId, 'refresh')),
    tokenEndpoint: t.tokenEndpoint,
    expiresAt: (jwtExp(t.access) ?? 0) * 1000 || null,
    email: claims.email,
    name: claims.name,
    subject: claims.subject,
    fresh,
  })
}

/** Dead tokens are cleared after a terminal refresh failure so later runs fail fast (Hermes: quarantine). */
async function quarantine(userId: string, status: 'needs_login' | 'tier_denied', error: string): Promise<void> {
  await db.clearXaiTokens(userId, status, error.slice(0, 500))
}

// One refresh at a time per user: a second concurrent refresh would spend an already-rotated token.
const locks = new Map<string, Promise<unknown>>()
function withUserLock<T>(userId: string, fn: () => Promise<T>): Promise<T> {
  const prev = locks.get(userId) ?? Promise.resolve()
  const next = prev.then(fn, fn)
  locks.set(
    userId,
    next.catch(() => {}),
  )
  return next
}

/**
 * The user's current subscription access token, refreshed when it is about to expire. Pass
 * `stale` = the token xAI just rejected to force a refresh (skipped if another call already
 * rotated it).
 */
export async function xaiAccessToken(userId: string, opts: { stale?: string } = {}): Promise<string> {
  const read = async () => {
    const row = await db.getXaiSubscription(userId)
    if (!row || !row.access_sealed || !row.refresh_sealed) {
      if (row?.status === 'tier_denied') throw new XaiAuthError(row.last_error || 'This Grok plan is not allowed to use the xAI API.', 'tier_denied')
      if (row?.status === 'needs_login') throw new XaiAuthError('The Grok subscription must be reconnected.', 'needs_login', true)
      throw new XaiAuthError('No Grok subscription is connected.', 'not_connected', true)
    }
    return { row, access: await openSecret(row.access_sealed, ctx(userId, 'access')) }
  }
  const should = (access: string) => (opts.stale ? access === opts.stale : isExpiring(access, proactiveSkew(access)))
  const first = await read()
  if (!should(first.access)) return first.access
  return withUserLock(userId, async () => {
    // Re-read under the lock: a concurrent caller may already have rotated the grant.
    const { row, access } = await read()
    if (!should(access)) return access
    const refresh = await openSecret(row.refresh_sealed!, ctx(userId, 'refresh'))
    const endpoint = pinEndpoint(row.token_endpoint || (await discovery()).token, 'token_endpoint')
    let res: Response
    try {
      res = await xaiFetch(endpoint, {
        method: 'POST',
        headers: FORM,
        body: new URLSearchParams({ grant_type: 'refresh_token', client_id: XAI_OAUTH_CLIENT_ID, refresh_token: refresh }),
        signal: AbortSignal.timeout(20_000),
      })
    } catch (e) {
      throw new XaiAuthError(`xAI token refresh failed: ${e instanceof Error ? e.message : e}`, 'refresh_failed')
    }
    if (res.status !== 200) {
      const detail = (await res.text().catch(() => '')).trim()
      if (res.status === 403) {
        // A tier / entitlement gate: re-login won't change it.
        const msg = `This Grok plan is not authorized for xAI API access (token refresh: HTTP 403${detail ? ` — ${xaiErrorText(detail)}` : ''}).`
        await quarantine(userId, 'tier_denied', msg)
        throw new XaiAuthError(msg, 'tier_denied')
      }
      if (res.status === 400 || res.status === 401) {
        const msg = `The Grok subscription login expired (token refresh: HTTP ${res.status}${detail ? ` — ${xaiErrorText(detail)}` : ''}).`
        await quarantine(userId, 'needs_login', msg)
        throw new XaiAuthError(msg, 'needs_login', true)
      }
      throw new XaiAuthError(`xAI token refresh failed (HTTP ${res.status}).`, 'refresh_failed')
    }
    const payload = (await res.json().catch(() => null)) as Record<string, unknown> | null
    const next = clean(payload?.access_token)
    if (!next) throw new XaiAuthError('xAI token refresh response was missing access_token.', 'refresh_failed')
    await storeTokens(
      userId,
      { access: next, refresh: clean(payload?.refresh_token) || refresh, idToken: clean(payload?.id_token), tokenEndpoint: endpoint },
      false,
    )
    return next
  })
}

/* ── device-code login ───────────────────────────────────────────────── */

export type DeviceState = 'pending' | 'connected' | 'denied' | 'expired' | 'error' | 'cancelled'

export interface DeviceLoginView {
  sessionId: string
  userCode: string
  verificationUrl: string
  verificationUrlComplete: string
  expiresAt: number
  interval: number
  state: DeviceState
  message: string | null
}

interface DeviceSession extends DeviceLoginView {
  userId: string
  createdAt: number
}
const sessions = new Map<string, DeviceSession>()
const view = (s: DeviceSession): DeviceLoginView => ({
  sessionId: s.sessionId,
  userCode: s.userCode,
  verificationUrl: s.verificationUrl,
  verificationUrlComplete: s.verificationUrlComplete,
  expiresAt: s.expiresAt,
  interval: s.interval,
  state: s.state,
  message: s.message,
})

function sweep(): void {
  for (const [id, s] of sessions) if (Date.now() - s.createdAt > SESSION_TTL_MS) sessions.delete(id)
}

/** `Retry-After` as seconds (delta or HTTP date), or null. */
function retryAfterSeconds(h: Headers): number | null {
  const v = h.get('retry-after')
  if (!v) return null
  const n = Number(v)
  if (Number.isFinite(n)) return Math.max(0, n)
  const at = Date.parse(v)
  return Number.isFinite(at) ? Math.max(0, (at - Date.now()) / 1000) : null
}

/** Start a login: xAI hands out a code the user approves on accounts.x.ai; we poll in the background. */
export async function startDeviceLogin(userId: string): Promise<DeviceLoginView> {
  sweep()
  for (const s of sessions.values()) if (s.userId === userId && s.state === 'pending') s.state = 'cancelled'
  const disc = await discovery()
  let res: Response
  try {
    res = await xaiFetch(DEVICE_CODE_URL, {
      method: 'POST',
      headers: FORM,
      body: new URLSearchParams({ client_id: XAI_OAUTH_CLIENT_ID, scope: SCOPE }),
      signal: AbortSignal.timeout(20_000),
    })
  } catch (e) {
    throw new XaiAuthError(`xAI device-code request failed: ${e instanceof Error ? e.message : e}`, 'device_code_failed')
  }
  if (res.status !== 200) {
    const t = await res.text().catch(() => '')
    throw new XaiAuthError(`xAI device-code request failed (HTTP ${res.status})${t ? `: ${xaiErrorText(t)}` : ''}.`, 'device_code_failed')
  }
  const p = (await res.json().catch(() => ({}))) as Record<string, unknown>
  const missing = ['device_code', 'user_code', 'verification_uri', 'verification_uri_complete', 'expires_in', 'interval'].filter((k) => !(k in p))
  if (missing.length) throw new XaiAuthError(`xAI device-code response missing fields: ${missing.join(', ')}`, 'device_code_failed')
  const verificationUrl = clean(p.verification_uri)
  const verificationUrlComplete = clean(p.verification_uri_complete) || verificationUrl
  // The link we show the user must be xAI's own page.
  if (xaiUrlProblem(verificationUrlComplete) || xaiUrlProblem(verificationUrl))
    throw new XaiAuthError('xAI device-code response pointed outside x.ai — refusing it.', 'device_code_failed')
  const expiresIn = Math.max(1, Number(p.expires_in) || 600)
  const s: DeviceSession = {
    sessionId: nanoid(16),
    userId,
    createdAt: Date.now(),
    userCode: clean(p.user_code),
    verificationUrl,
    verificationUrlComplete,
    expiresAt: Date.now() + expiresIn * 1000,
    interval: Math.max(1, Number(p.interval) || 5),
    state: 'pending',
    message: null,
  }
  sessions.set(s.sessionId, s)
  void pollDevice(s, disc.token, clean(p.device_code)).catch((e) => {
    if (s.state === 'pending') {
      s.state = 'error'
      s.message = e instanceof Error ? e.message : String(e)
    }
  })
  return view(s)
}

/** RFC 8628 polling (Hermes: _poll_device_token_generic). */
async function pollDevice(s: DeviceSession, tokenEndpoint: string, deviceCode: string): Promise<void> {
  const deadline = s.expiresAt
  let interval = s.interval
  let edgeBackoff = 0
  while (Date.now() < deadline) {
    if (s.state !== 'pending') return
    let res: Response
    try {
      res = await xaiFetch(tokenEndpoint, {
        method: 'POST',
        headers: FORM,
        body: new URLSearchParams({ grant_type: DEVICE_CODE_GRANT, client_id: XAI_OAUTH_CLIENT_ID, device_code: deviceCode }),
        signal: AbortSignal.timeout(20_000),
      })
    } catch {
      // A network blip must not abort a login the user may still be approving.
      edgeBackoff = Math.min(Math.max(edgeBackoff * 2, interval * 2, 5), 60)
      await sleep(Math.min(edgeBackoff * 1000, deadline - Date.now()))
      continue
    }
    if (s.state !== 'pending') return
    if (res.status === 200) {
      const payload = (await res.json().catch(() => ({}))) as Record<string, unknown>
      const access = clean(payload.access_token)
      const refresh = clean(payload.refresh_token)
      if (!access || !refresh) {
        s.state = 'error'
        s.message = 'xAI device-code token response did not include an access and a refresh token.'
        return
      }
      await storeTokens(s.userId, { access, refresh, idToken: clean(payload.id_token), tokenEndpoint }, true)
      s.state = 'connected'
      return
    }
    const text = await res.text().catch(() => '')
    let err: Record<string, unknown> | null = null
    try {
      err = JSON.parse(text) as Record<string, unknown>
    } catch {
      // Edge/WAF mitigation (never a real OAuth error): back off and keep polling.
      if (res.status === 408 || res.status === 429 || res.status >= 500 || (res.status === 403 && res.headers.get('x-vercel-mitigated'))) {
        const ra = retryAfterSeconds(res.headers)
        edgeBackoff = ra != null ? Math.min(Math.max(interval, ra), 60) : Math.min(Math.max(edgeBackoff * 2, interval * 2, 5), 60)
        await sleep(Math.min(edgeBackoff * 1000, deadline - Date.now()))
        continue
      }
      s.state = 'error'
      s.message = `xAI device-code token polling returned a non-JSON error response (HTTP ${res.status}).`
      return
    }
    edgeBackoff = 0
    const code = clean(err?.error)
    if (code === 'authorization_pending') {
      await sleep(interval * 1000)
      continue
    }
    if (code === 'slow_down') {
      interval = Math.min(interval + 1, 30)
      await sleep(interval * 1000)
      continue
    }
    s.state = code === 'access_denied' ? 'denied' : code === 'expired_token' ? 'expired' : 'error'
    s.message = `xAI device-code token polling failed: ${clean(err?.error_description) || code || text.slice(0, 200)}`
    return
  }
  if (s.state === 'pending') {
    s.state = 'expired'
    s.message = 'Timed out waiting for xAI device authorization.'
  }
}

export function deviceLogin(userId: string, sessionId: string): DeviceLoginView | null {
  const s = sessions.get(sessionId)
  return s && s.userId === userId ? view(s) : null
}

export function cancelDeviceLogin(userId: string, sessionId: string): boolean {
  const s = sessions.get(sessionId)
  if (!s || s.userId !== userId) return false
  if (s.state === 'pending') s.state = 'cancelled'
  return true
}

/** The newest still-pending login of a user (so a reloaded Settings page picks it back up). */
export function pendingDeviceLogin(userId: string): DeviceLoginView | null {
  let best: DeviceSession | null = null
  for (const s of sessions.values()) if (s.userId === userId && s.state === 'pending' && (!best || s.createdAt > best.createdAt)) best = s
  return best ? view(best) : null
}

/* ── disconnect ──────────────────────────────────────────────────────── */

/** Revoke the grant at xAI (best effort) and forget it here. */
export async function disconnectXai(userId: string): Promise<void> {
  const row = await db.getXaiSubscription(userId)
  if (row?.refresh_sealed) {
    try {
      const refresh = await openSecret(row.refresh_sealed, ctx(userId, 'refresh'))
      const revoke = (await discovery()).revoke
      if (revoke)
        await xaiFetch(revoke, {
          method: 'POST',
          headers: FORM,
          body: new URLSearchParams({ token: refresh, token_type_hint: 'refresh_token', client_id: XAI_OAUTH_CLIENT_ID }),
          signal: AbortSignal.timeout(10_000),
        })
    } catch {
      /* the local copy is deleted either way */
    }
  }
  for (const s of sessions.values()) if (s.userId === userId && s.state === 'pending') s.state = 'cancelled'
  await db.deleteXaiSubscription(userId)
}
