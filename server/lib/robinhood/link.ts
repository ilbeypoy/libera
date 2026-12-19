/**
 * Robinhood — the user's Agentic account, reached through Robinhood's own Trading MCP
 * (https://agent.robinhood.com/mcp/trading, Streamable HTTP + OAuth 2.1).
 *
 * We are the MCP client ourselves (like server/lib/eodhd-mcp.ts): Libera's own tools and
 * workers call Robinhood through this module, nothing is handed to the model as a remote MCP.
 *
 *  - Login is the authorization-code flow with PKCE (S256). The client is a public one,
 *    registered once per user at Robinhood's registration endpoint with a loopback redirect; the
 *    user approves on robinhood.com and never types a password here.
 *  - Tokens are sealed with the server vault (AES-256-GCM, bound to user + field), never logged
 *    and never sent to the browser. A refresh runs one at a time per user and the new pair is
 *    stored before it is used.
 *  - Every OAuth and MCP request is pinned to HTTPS on robinhood.com / *.robinhood.com.
 */
import { createHash, randomBytes } from 'node:crypto'
import * as db from '../../db'
import { openSecret, sealSecret } from '../vault'

export const RH_MCP_URL = 'https://agent.robinhood.com/mcp/trading'
const RH_METADATA_URL = 'https://agent.robinhood.com/.well-known/oauth-authorization-server'
// Robinhood's consent step refuses hosted HTTPS callbacks (it ends on robinhood.com/oauth/error,
// seen 2026-10-01 with a hosted https address) and only completes for a loopback redirect. So the
// browser lands on this address on the user's own machine — nothing listens there — and the user
// pastes that address back into Settings; the code in it is traded for tokens on the server.
export const RH_REDIRECT_URI = process.env.ROBINHOOD_REDIRECT_URI || 'http://127.0.0.1:8765/oauth/callback'
const PROTOCOL_VERSION = '2025-06-18'
const REFRESH_SKEW_MS = 5 * 60_000
const LOGIN_TTL_MS = 15 * 60_000
const RPC_TIMEOUT_MS = 45_000
const FORM = { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' }

/* ── transport (swappable in tests) ──────────────────────────────────── */

const realFetch: typeof fetch = (input, init) => fetch(input, init)
let fetchImpl: typeof fetch = realFetch
/** Test hook: route every Robinhood request through `f`; null restores the network. */
export function __setRobinhoodFetch(f: typeof fetch | null): void {
  fetchImpl = f ?? realFetch
}

export class RobinhoodError extends Error {
  constructor(
    message: string,
    readonly code: 'not_connected' | 'needs_login' | 'oauth_failed' | 'mcp_failed',
  ) {
    super(message)
  }
}

/** Only HTTPS on robinhood.com / *.robinhood.com ever sees a token or a code. */
export function robinhoodUrlOk(url: string): boolean {
  try {
    const u = new URL(url)
    return u.protocol === 'https:' && (u.hostname === 'robinhood.com' || u.hostname.endsWith('.robinhood.com'))
  } catch {
    return false
  }
}
function pinned(url: string, what: string): string {
  if (!robinhoodUrlOk(url)) throw new RobinhoodError(`Robinhood's ${what} is not on robinhood.com — refusing to use it`, 'oauth_failed')
  return url
}

const ctx = (userId: string, field: 'access' | 'refresh') => `broker:${userId}:robinhood:${field}`
const b64url = (b: Buffer) => b.toString('base64url')

/* ── OAuth: discovery, client registration, login ─────────────────────── */

interface Metadata {
  authorization_endpoint: string
  token_endpoint: string
  registration_endpoint: string
  scopes_supported?: string[]
}
let metadata: { at: number; value: Metadata } | null = null
async function discover(): Promise<Metadata> {
  if (metadata && Date.now() - metadata.at < 6 * 3600_000) return metadata.value
  const res = await fetchImpl(RH_METADATA_URL, { headers: { accept: 'application/json' } })
  if (!res.ok) throw new RobinhoodError(`Robinhood's sign-in settings could not be read (HTTP ${res.status})`, 'oauth_failed')
  const m = (await res.json()) as Partial<Metadata>
  const value: Metadata = {
    authorization_endpoint: pinned(String(m.authorization_endpoint ?? ''), 'sign-in page'),
    token_endpoint: pinned(String(m.token_endpoint ?? ''), 'token endpoint'),
    registration_endpoint: pinned(String(m.registration_endpoint ?? ''), 'registration endpoint'),
    scopes_supported: Array.isArray(m.scopes_supported) ? m.scopes_supported.map(String) : [],
  }
  metadata = { at: Date.now(), value }
  return value
}

async function registerClient(m: Metadata): Promise<string> {
  const res = await fetchImpl(m.registration_endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({
      client_name: 'Libera',
      redirect_uris: [RH_REDIRECT_URI],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      scope: (m.scopes_supported ?? []).join(' ') || undefined,
    }),
  })
  const j = (await res.json().catch(() => ({}))) as { client_id?: string }
  if (!res.ok || !j.client_id) throw new RobinhoodError(`Robinhood did not register this app (HTTP ${res.status})`, 'oauth_failed')
  return j.client_id
}

interface PendingLogin {
  userId: string
  clientId: string
  verifier: string
  tokenEndpoint: string
  at: number
}
const pending = new Map<string, PendingLogin>()

/** Start a login: the URL the user's browser opens on robinhood.com. */
export async function startRobinhoodLogin(userId: string): Promise<{ url: string }> {
  const m = await discover()
  const row = await db.getRobinhoodLink(userId)
  // The client is bound to its redirect URI — a changed public URL needs a new one.
  const clientId = row?.client_id && row.redirect_uri === RH_REDIRECT_URI ? row.client_id : await registerClient(m)
  await db.saveRobinhoodClient(userId, clientId, RH_REDIRECT_URI)
  for (const [k, p] of pending) if (Date.now() - p.at > LOGIN_TTL_MS || p.userId === userId) pending.delete(k)
  const state = b64url(randomBytes(24))
  const verifier = b64url(randomBytes(48))
  pending.set(state, { userId, clientId, verifier, tokenEndpoint: m.token_endpoint, at: Date.now() })
  const u = new URL(m.authorization_endpoint)
  u.searchParams.set('response_type', 'code')
  u.searchParams.set('client_id', clientId)
  u.searchParams.set('redirect_uri', RH_REDIRECT_URI)
  u.searchParams.set('state', state)
  u.searchParams.set('code_challenge', b64url(createHash('sha256').update(verifier).digest()))
  u.searchParams.set('code_challenge_method', 'S256')
  u.searchParams.set('resource', RH_MCP_URL)
  if (m.scopes_supported?.length) u.searchParams.set('scope', m.scopes_supported.join(' '))
  return { url: u.toString() }
}

interface TokenReply {
  access_token?: string
  refresh_token?: string
  expires_in?: number
  error?: string
  error_description?: string
}
async function tokenRequest(endpoint: string, form: Record<string, string>): Promise<TokenReply & { status: number }> {
  const res = await fetchImpl(pinned(endpoint, 'token endpoint'), { method: 'POST', headers: FORM, body: new URLSearchParams(form).toString() })
  const j = (await res.json().catch(() => ({}))) as TokenReply
  return { ...j, status: res.status }
}
const tokenProblem = (t: TokenReply & { status: number }) => String(t.error_description || t.error || `HTTP ${t.status}`).slice(0, 300)

async function storeTokens(userId: string, endpoint: string, t: TokenReply, keepRefresh: string | null, fresh: boolean): Promise<string> {
  const refresh = t.refresh_token || keepRefresh
  await db.saveRobinhoodTokens(userId, {
    accessSealed: await sealSecret(t.access_token!, ctx(userId, 'access')),
    refreshSealed: refresh ? await sealSecret(refresh, ctx(userId, 'refresh')) : null,
    tokenEndpoint: endpoint,
    expiresAt: t.expires_in ? Date.now() + Number(t.expires_in) * 1000 : null,
    fresh,
  })
  return t.access_token!
}

/** Finish a login from the address the browser ended on after the user approved (pasted in Settings). */
export async function finishRobinhoodLoginFromUrl(userId: string, pasted: string): Promise<void> {
  let q: URLSearchParams
  try {
    const text = pasted.trim()
    q = new URL(/^[a-z]+:\/\//i.test(text) ? text : `http://x/?${text.replace(/^[^?]*\?/, '')}`).searchParams
  } catch {
    throw new RobinhoodError('That is not the address Robinhood sent the browser to — copy the whole address bar', 'oauth_failed')
  }
  const error = q.get('error')
  if (error) throw new RobinhoodError(`Robinhood declined: ${(q.get('error_description') || error).slice(0, 200)}`, 'oauth_failed')
  const state = q.get('state')
  const code = q.get('code')
  if (!state || !code) throw new RobinhoodError('That address has no sign-in code — copy the whole address bar after you approve', 'oauth_failed')
  await finishRobinhoodLogin(userId, state, code)
}

/** Finish a login from Robinhood's redirect. The state must belong to the signed-in user. */
export async function finishRobinhoodLogin(userId: string, state: string, code: string): Promise<void> {
  const p = pending.get(state)
  pending.delete(state)
  if (!p || p.userId !== userId || Date.now() - p.at > LOGIN_TTL_MS) throw new RobinhoodError('This sign-in expired — start it again from Settings', 'oauth_failed')
  const t = await tokenRequest(p.tokenEndpoint, {
    grant_type: 'authorization_code',
    code,
    redirect_uri: RH_REDIRECT_URI,
    client_id: p.clientId,
    code_verifier: p.verifier,
    resource: RH_MCP_URL,
  })
  if (!t.access_token) throw new RobinhoodError(`Robinhood did not complete the sign-in: ${tokenProblem(t)}`, 'oauth_failed')
  await storeTokens(userId, p.tokenEndpoint, t, null, true)
  sessions.delete(userId)
  // Prove the link end to end and remember what the account exposes.
  try {
    const tools = await robinhoodTools(userId, true)
    await db.setRobinhoodNote(userId, tools.length, null)
  } catch (e) {
    await db.setRobinhoodNote(userId, null, e instanceof Error ? e.message.slice(0, 300) : String(e))
  }
}

export async function disconnectRobinhood(userId: string): Promise<void> {
  sessions.delete(userId)
  toolCache.delete(userId)
  await db.deleteRobinhoodLink(userId)
}

/* ── tokens ──────────────────────────────────────────────────────────── */

const refreshing = new Map<string, Promise<string>>()

async function refresh(userId: string): Promise<string> {
  let run = refreshing.get(userId)
  if (!run) {
    run = (async () => {
      const row = await db.getRobinhoodLink(userId)
      if (!row?.refresh_sealed || !row.client_id || !row.token_endpoint) {
        await db.markRobinhoodNeedsLogin(userId, 'Robinhood asked for a new sign-in')
        throw new RobinhoodError('Robinhood needs to be connected again (Settings → Robinhood)', 'needs_login')
      }
      const old = await openSecret(row.refresh_sealed, ctx(userId, 'refresh'))
      const t = await tokenRequest(row.token_endpoint, { grant_type: 'refresh_token', refresh_token: old, client_id: row.client_id })
      if (!t.access_token) {
        // A refused refresh token is final; anything else (network, 5xx) can be retried later.
        if (t.status === 400 || t.status === 401) {
          await db.markRobinhoodNeedsLogin(userId, tokenProblem(t))
          throw new RobinhoodError('Robinhood needs to be connected again (Settings → Robinhood)', 'needs_login')
        }
        throw new RobinhoodError(`Robinhood did not renew the session: ${tokenProblem(t)}`, 'oauth_failed')
      }
      return storeTokens(userId, row.token_endpoint, t, old, false)
    })().finally(() => refreshing.delete(userId))
    refreshing.set(userId, run)
  }
  return run
}

async function accessToken(userId: string): Promise<string> {
  const row = await db.getRobinhoodLink(userId)
  if (!row?.access_sealed) throw new RobinhoodError('Robinhood is not connected (Settings → Robinhood)', row?.status === 'needs_login' ? 'needs_login' : 'not_connected')
  if (row.expires_at != null && row.expires_at - Date.now() < REFRESH_SKEW_MS && row.refresh_sealed) return refresh(userId)
  return openSecret(row.access_sealed, ctx(userId, 'access'))
}

/* ── MCP (Streamable HTTP) ───────────────────────────────────────────── */

export interface RobinhoodToolDef {
  name: string
  description?: string
  inputSchema?: Record<string, unknown>
  annotations?: Record<string, unknown>
}
interface Rpc {
  result?: { content?: Array<{ type: string; text?: string }>; structuredContent?: unknown; isError?: boolean; tools?: RobinhoodToolDef[]; nextCursor?: string }
  error?: { code?: number; message?: string }
}

const sessions = new Map<string, { id: string | null }>()
const toolCache = new Map<string, { at: number; tools: RobinhoodToolDef[] }>()
let rpcId = 100

function parseRpc(text: string): Rpc | null {
  try {
    const o = JSON.parse(text) as Rpc
    if (o && (o.result !== undefined || o.error !== undefined)) return o
  } catch {
    /* not a complete payload */
  }
  return null
}

/** One JSON-RPC POST; the reply is plain JSON or an SSE stream read until the response arrives. */
async function post(token: string, sid: string | null, method: string, params: unknown, id?: number): Promise<{ rpc: Rpc | null; sid: string | null; status: number }> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    authorization: `Bearer ${token}`,
    'mcp-protocol-version': PROTOCOL_VERSION,
  }
  if (sid) headers['mcp-session-id'] = sid
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), RPC_TIMEOUT_MS)
  try {
    const res = await fetchImpl(RH_MCP_URL, {
      method: 'POST',
      headers,
      body: JSON.stringify(id === undefined ? { jsonrpc: '2.0', method, params } : { jsonrpc: '2.0', id, method, params }),
      signal: ctl.signal,
    })
    const outSid = res.headers.get('mcp-session-id')
    if (id === undefined || !res.body || !res.ok) {
      await res.body?.cancel().catch(() => {})
      return { rpc: null, sid: outSid, status: res.status }
    }
    if (!(res.headers.get('content-type') ?? '').includes('text/event-stream')) return { rpc: parseRpc(await res.text()), sid: outSid, status: res.status }
    const reader = res.body.getReader()
    const dec = new TextDecoder()
    let buf = ''
    try {
      for (;;) {
        const { value, done } = await reader.read()
        if (value) buf += dec.decode(value, { stream: true })
        let sep: number
        while ((sep = buf.search(/\r?\n\r?\n/)) !== -1 || (done && buf)) {
          const evt = sep === -1 ? buf : buf.slice(0, sep)
          buf = sep === -1 ? '' : buf.slice(sep + (buf[sep] === '\r' ? 4 : 2))
          const data = evt
            .split(/\r?\n/)
            .filter((l) => l.startsWith('data:'))
            .map((l) => l.slice(5).trim())
            .join('\n')
          const rpc = data ? parseRpc(data) : null
          if (rpc) return { rpc, sid: outSid, status: res.status }
        }
        if (done) return { rpc: null, sid: outSid, status: res.status }
      }
    } finally {
      reader.cancel().catch(() => {})
    }
  } finally {
    clearTimeout(timer)
  }
}

async function ensureSession(userId: string, token: string): Promise<string | null> {
  const s = sessions.get(userId)
  if (s) return s.id
  const init = await post(token, null, 'initialize', { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'libera', version: '1.0' } }, rpcId++)
  if (init.status === 401) throw Object.assign(new Error('unauthorized'), { status: 401 })
  if (!init.rpc?.result) throw new RobinhoodError(`Robinhood did not open a session (${init.rpc?.error?.message ?? `HTTP ${init.status}`})`, 'mcp_failed')
  await post(token, init.sid, 'notifications/initialized', {})
  sessions.set(userId, { id: init.sid })
  return init.sid
}

/** One MCP request as this user: renews the token on 401 and the session when it expired. */
async function request(userId: string, method: string, params: unknown): Promise<NonNullable<Rpc['result']>> {
  let token = await accessToken(userId)
  for (let attempt = 0; ; attempt++) {
    let status = 0
    let rpc: Rpc | null = null
    try {
      const sid = await ensureSession(userId, token)
      ;({ rpc, status } = await post(token, sid, method, params, rpcId++))
    } catch (e) {
      if ((e as { status?: number }).status === 401) status = 401
      else if (e instanceof RobinhoodError) throw e
      else throw new RobinhoodError(`Robinhood did not answer (${e instanceof Error ? e.message : e})`, 'mcp_failed')
    }
    if (status === 401 && attempt === 0) {
      sessions.delete(userId)
      token = await refresh(userId)
      continue
    }
    // An expired / unknown session: open a new one once.
    if ((status === 404 || status === 400) && attempt === 0) {
      sessions.delete(userId)
      continue
    }
    if (rpc?.error) throw new RobinhoodError(`Robinhood: ${rpc.error.message ?? 'request failed'}`, 'mcp_failed')
    if (!rpc?.result) throw new RobinhoodError(`Robinhood did not answer (HTTP ${status})`, 'mcp_failed')
    return rpc.result
  }
}

/** What the connected account exposes (cached 10 minutes). */
export async function robinhoodTools(userId: string, force = false): Promise<RobinhoodToolDef[]> {
  const hit = toolCache.get(userId)
  if (!force && hit && Date.now() - hit.at < 10 * 60_000) return hit.tools
  const tools: RobinhoodToolDef[] = []
  let cursor: string | undefined
  for (let page = 0; page < 20; page++) {
    const r = await request(userId, 'tools/list', cursor ? { cursor } : {})
    tools.push(...(r.tools ?? []))
    cursor = r.nextCursor
    if (!cursor) break
  }
  toolCache.set(userId, { at: Date.now(), tools })
  return tools
}

/** Call one Robinhood tool. Returns its text (JSON as text) or throws with Robinhood's own error. */
export async function robinhoodCall(userId: string, name: string, args: Record<string, unknown> = {}): Promise<{ text: string; structured: unknown }> {
  const r = await request(userId, 'tools/call', { name, arguments: args })
  const text = (r.content ?? [])
    .filter((c) => c.type === 'text' && c.text)
    .map((c) => c.text)
    .join('\n')
  if (r.isError) throw new RobinhoodError(`Robinhood: ${text.slice(0, 500) || 'the request failed'}`, 'mcp_failed')
  return { text, structured: r.structuredContent ?? null }
}
