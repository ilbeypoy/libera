/**
 * A user's own MCP servers ("custom connectors"): reading what tools a server offers, and signing in
 * when the server asks for it — the user is sent to the server's own page and brought back (OAuth 2.1
 * with PKCE, the way the MCP authorization spec lays it out: the server names its authorization
 * server, we register as a public client, the user approves there, the code comes back to us).
 *
 *  - Tokens are sealed with the server vault (AES-256-GCM, bound to user + connector), never logged,
 *    never sent to the browser.
 *  - Every address we fetch — the server, its metadata, its token endpoint — is HTTPS and passes the
 *    outbound URL guard (no private or loopback address), so a connector cannot be used to reach
 *    inside our own network.
 *  - The tools themselves are called by the model's provider (xAI's remote MCP), which gets the
 *    address and, when there is one, the access token for that request.
 */
import { createHash, randomBytes } from 'node:crypto'
import { nanoid } from 'nanoid'
import { exec, prepare } from './pg'
import { APP_URL } from './notify'
import { guardFetchUrl } from './url-guard'
import { openSecret, sealSecret } from './vault'

const PROTOCOL_VERSION = '2025-06-18'
const TIMEOUT_MS = 20_000
const REFRESH_SKEW_MS = 2 * 60_000
const SIGNIN_TTL_MS = 15 * 60_000
/** Where a server sends the user back after its sign-in. */
export const MCP_REDIRECT_URI = `${APP_URL}/api/connectors/callback`

export interface ConnectorTool {
  name: string
  description: string
}
export interface Connector {
  id: string
  label: string
  url: string
  description: string
  auth: 'none' | 'token' | 'oauth'
  status: 'active' | 'pending' | 'needs_login'
  enabled: boolean
  tools: ConnectorTool[]
  allowedTools: string[]
  lastError: string | null
}
export type Probe = { kind: 'tools'; tools: ConnectorTool[] } | { kind: 'signin' } | { kind: 'error'; message: string }

export async function initConnectorsDb(): Promise<void> {
  await exec(`
    ALTER TABLE mcp_servers ADD COLUMN IF NOT EXISTS description TEXT;
    ALTER TABLE mcp_servers ADD COLUMN IF NOT EXISTS auth TEXT DEFAULT 'none';
    ALTER TABLE mcp_servers ADD COLUMN IF NOT EXISTS status TEXT DEFAULT 'active';
    ALTER TABLE mcp_servers ADD COLUMN IF NOT EXISTS token_sealed TEXT;
    ALTER TABLE mcp_servers ADD COLUMN IF NOT EXISTS oauth TEXT;
    ALTER TABLE mcp_servers ADD COLUMN IF NOT EXISTS tools TEXT;
    ALTER TABLE mcp_servers ADD COLUMN IF NOT EXISTS last_error TEXT;
  `)
}

/* ── transport (swappable in tests) ──────────────────────────────────── */

const realFetch: typeof fetch = (input, init) => fetch(input, init)
let fetchImpl: typeof fetch = realFetch
let guard: (url: string) => Promise<unknown> = guardFetchUrl
/** Test hook: route every connector request through `f` (and skip the address guard); null restores the network. */
export function __setConnectorFetch(f: typeof fetch | null): void {
  fetchImpl = f ?? realFetch
  guard = f ? async () => {} : guardFetchUrl
}

/** Only HTTPS, and never an address inside our own network. */
async function safe(url: string, what: string): Promise<string> {
  let u: URL
  try {
    u = new URL(url)
  } catch {
    throw new Error(`${what} is not an address`)
  }
  if (u.protocol !== 'https:') throw new Error(`${what} must be an https address`)
  try {
    await guard(u.toString())
  } catch (e) {
    throw new Error(`${what} cannot be used: ${e instanceof Error ? e.message : 'refused'}`)
  }
  return u.toString()
}
async function call(url: string, init: RequestInit, what: string): Promise<Response> {
  const target = await safe(url, what)
  return fetchImpl(target, { ...init, redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) })
}

/* ── the MCP side: say hello, list the tools ─────────────────────────── */

interface Rpc {
  result?: { tools?: { name?: string; description?: string }[]; nextCursor?: string }
  error?: { code?: number; message?: string }
}
function parseRpc(text: string): Rpc | null {
  try {
    const o = JSON.parse(text) as Rpc
    if (o && (o.result !== undefined || o.error !== undefined)) return o
  } catch {
    /* not a whole payload */
  }
  return null
}
/** A JSON-RPC reply arrives as plain JSON or as an event stream; either way, the first payload that is a reply. */
async function readRpc(res: Response): Promise<Rpc | null> {
  const body = await res.text()
  if (!(res.headers.get('content-type') ?? '').includes('text/event-stream')) return parseRpc(body)
  for (const evt of body.split(/\r?\n\r?\n/)) {
    const data = evt
      .split(/\r?\n/)
      .filter((l) => l.startsWith('data:'))
      .map((l) => l.slice(5).trim())
      .join('\n')
    const rpc = data ? parseRpc(data) : null
    if (rpc) return rpc
  }
  return null
}
class NeedsSignIn extends Error {
  constructor(readonly resourceMetadata: string | null) {
    super('the server asks for a sign-in')
  }
}
async function rpc(url: string, bearer: string | null, sid: string | null, method: string, params: unknown, id?: number): Promise<{ rpc: Rpc | null; sid: string | null }> {
  const headers: Record<string, string> = { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': PROTOCOL_VERSION }
  if (bearer) headers.authorization = `Bearer ${bearer}`
  if (sid) headers['mcp-session-id'] = sid
  const res = await call(url, { method: 'POST', headers, body: JSON.stringify(id === undefined ? { jsonrpc: '2.0', method, params } : { jsonrpc: '2.0', id, method, params }) }, 'The server address')
  if (res.status === 401 || res.status === 403) {
    await res.body?.cancel().catch(() => {})
    const m = /resource_metadata="([^"]+)"/i.exec(res.headers.get('www-authenticate') ?? '')
    throw new NeedsSignIn(m?.[1] ?? null)
  }
  const outSid = res.headers.get('mcp-session-id') ?? sid
  if (id === undefined) {
    await res.body?.cancel().catch(() => {})
    return { rpc: null, sid: outSid }
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => {})
    throw new Error(`the server answered ${res.status}`)
  }
  return { rpc: await readRpc(res), sid: outSid }
}
/** The tools a server offers, read the way any MCP client reads them. */
export async function listTools(url: string, bearer: string | null): Promise<ConnectorTool[]> {
  const hello = await rpc(url, bearer, null, 'initialize', { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'Libera', version: '1' } }, 1)
  if (hello.rpc?.error) throw new Error(hello.rpc.error.message || 'the server refused the greeting')
  if (!hello.rpc) throw new Error('the address did not answer like an MCP server')
  await rpc(url, bearer, hello.sid, 'notifications/initialized', {}).catch((e) => {
    if (e instanceof NeedsSignIn) throw e
  })
  const out: ConnectorTool[] = []
  let cursor: string | undefined
  for (let page = 0; page < 10; page++) {
    const r = await rpc(url, bearer, hello.sid, 'tools/list', cursor ? { cursor } : {}, 2 + page)
    if (r.rpc?.error) throw new Error(r.rpc.error.message || 'the server did not list its tools')
    for (const t of r.rpc?.result?.tools ?? []) if (t?.name) out.push({ name: String(t.name).slice(0, 120), description: String(t.description ?? '').replace(/\s+/g, ' ').trim().slice(0, 300) })
    cursor = r.rpc?.result?.nextCursor
    if (!cursor) break
  }
  return out
}

/** What a server says when asked for its tools: the tools, "sign in first", or why it could not be read. */
/** Brokers' own sites: a trading connector of theirs is never added as a custom connector. */
const BROKER_DOMAINS = [
  'robinhood.com',
  'alpaca.markets',
  'interactivebrokers.com',
  'ibkr.com',
  'tradier.com',
  'schwab.com',
  'schwabapi.com',
  'etrade.com',
  'webull.com',
  'tastytrade.com',
  'tradestation.com',
  'public.com',
  'firstrade.com',
]

/**
 * Why this address may not be a custom connector, or null. A connector's tools are called by the AI provider
 * itself, so this server never sees the calls: a broker's own trading connector added here would let an agent
 * place an order with no card and no approval — the one thing the app never allows. A broker is connected in
 * Apps → Brokers, where every order is a card the person approves.
 */
export function connectorRefusal(url: string): string | null {
  let host = ''
  try {
    host = new URL(url.trim()).hostname.toLowerCase().replace(/\.$/, '')
  } catch {
    return null
  }
  const hit = BROKER_DOMAINS.find((d) => host === d || host.endsWith(`.${d}`))
  return hit
    ? `${host} is a broker's own address: a broker is connected in Apps → Brokers, where every order is a card you approve — not as a custom connector, whose orders nobody would see first`
    : null
}

export async function probe(url: string, bearer?: string | null): Promise<Probe> {
  try {
    return { kind: 'tools', tools: await listTools(url, bearer ?? null) }
  } catch (e) {
    if (e instanceof NeedsSignIn) return bearer ? { kind: 'error', message: 'The server did not accept that token.' } : { kind: 'signin' }
    return { kind: 'error', message: e instanceof Error ? e.message.replace(/^./, (c) => c.toUpperCase()) : 'The server did not answer' }
  }
}

/* ── the sign-in side ────────────────────────────────────────────────── */

interface AuthMeta {
  authorization_endpoint: string
  token_endpoint: string
  registration_endpoint?: string
  scopes_supported?: string[]
}
const json = async <T,>(url: string, what: string): Promise<T | null> => {
  try {
    const res = await call(url, { headers: { accept: 'application/json' } }, what)
    if (!res.ok) {
      await res.body?.cancel().catch(() => {})
      return null
    }
    return (await res.json()) as T
  } catch {
    return null
  }
}
/** Where a server's sign-in lives: the server names its authorization server, which describes itself. */
async function discover(serverUrl: string): Promise<{ meta: AuthMeta; scopes: string[] }> {
  const u = new URL(serverUrl)
  let hint: string | null = null
  try {
    await listTools(serverUrl, null)
  } catch (e) {
    if (e instanceof NeedsSignIn) hint = e.resourceMetadata
  }
  const path = u.pathname.replace(/\/+$/, '')
  const resource =
    (hint ? await json<{ authorization_servers?: string[]; scopes_supported?: string[] }>(hint, 'The sign-in description') : null) ??
    (path ? await json<{ authorization_servers?: string[]; scopes_supported?: string[] }>(`${u.origin}/.well-known/oauth-protected-resource${path}`, 'The sign-in description') : null) ??
    (await json<{ authorization_servers?: string[]; scopes_supported?: string[] }>(`${u.origin}/.well-known/oauth-protected-resource`, 'The sign-in description'))
  const issuer = resource?.authorization_servers?.[0] ?? u.origin
  const i = new URL(issuer)
  const ipath = i.pathname.replace(/\/+$/, '')
  const candidates = [`${i.origin}/.well-known/oauth-authorization-server${ipath}`, `${i.origin}/.well-known/openid-configuration${ipath}`, `${i.origin}${ipath}/.well-known/openid-configuration`, `${i.origin}/.well-known/oauth-authorization-server`]
  for (const c of [...new Set(candidates)]) {
    const meta = await json<AuthMeta>(c, 'The sign-in description')
    if (meta?.authorization_endpoint && meta.token_endpoint) return { meta, scopes: resource?.scopes_supported ?? meta.scopes_supported ?? [] }
  }
  throw new Error('This server asks for a sign-in but does not say where to sign in.')
}

interface OAuthState {
  client_id: string
  authorization_endpoint: string
  token_endpoint: string
  /** A sign-in under way. */
  state?: string
  verifier_sealed?: string
  started_at?: number
  access_sealed?: string
  refresh_sealed?: string
  expires_at?: number
}
const b64url = (b: Buffer) => b.toString('base64url')
const ctx = (userId: string, id: string, field: string) => `mcp:${userId}:${id}:${field}`

interface Row {
  id: string
  user_id: string
  label: string
  url: string
  allowed_tools: string | null
  enabled: number
  description: string | null
  auth: string | null
  status: string | null
  token_sealed: string | null
  oauth: string | null
  tools: string | null
  last_error: string | null
}
const parse = <T,>(raw: string | null | undefined, fallback: T): T => {
  if (!raw) return fallback
  try {
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}
const toConnector = (r: Row): Connector => ({
  id: r.id,
  label: r.label,
  url: r.url,
  description: r.description ?? '',
  auth: r.auth === 'oauth' || r.auth === 'token' ? r.auth : 'none',
  status: r.status === 'pending' || r.status === 'needs_login' ? r.status : 'active',
  enabled: !!r.enabled,
  tools: parse<ConnectorTool[]>(r.tools, []),
  allowedTools: (r.allowed_tools ?? '').split(',').map((s) => s.trim()).filter(Boolean),
  lastError: r.last_error ?? null,
})
const rowOf = (userId: string, id: string) => prepare(`SELECT * FROM mcp_servers WHERE id = ? AND user_id = ?`).get<Row>(id, userId)

export async function listConnectors(userId: string): Promise<Connector[]> {
  return (await prepare(`SELECT * FROM mcp_servers WHERE user_id = ? ORDER BY created_at ASC`).all<Row>(userId)).map(toConnector)
}
export async function getConnector(userId: string, id: string): Promise<Connector | null> {
  const r = await rowOf(userId, id)
  return r ? toConnector(r) : null
}

/** Add a server that needs no sign-in (or takes a token): its tools are read first, so a wrong address is refused here. */
export async function createConnector(userId: string, c: { label: string; url: string; description?: string; token?: string; allowedTools?: string[] }): Promise<Connector> {
  const url = await safe(c.url.trim(), 'The server address')
  const token = c.token?.trim() || null
  const p = await probe(url, token)
  if (p.kind === 'signin') throw new Error('This server asks for a sign-in.')
  if (p.kind === 'error') throw new Error(p.message)
  const id = nanoid()
  await prepare(
    `INSERT INTO mcp_servers (id, user_id, label, url, allowed_tools, enabled, created_at, description, auth, status, token_sealed, tools)
     VALUES (@id, @user_id, @label, @url, @allowed_tools, 1, @created_at, @description, @auth, 'active', @token_sealed, @tools)`,
  ).run({
    id,
    user_id: userId,
    label: c.label.trim().slice(0, 80) || 'Connector',
    url: url.slice(0, 500),
    allowed_tools: (c.allowedTools ?? []).filter((n) => p.tools.some((t) => t.name === n)).join(',') || null,
    created_at: Date.now(),
    description: (c.description ?? '').trim().slice(0, 300),
    auth: token ? 'token' : 'none',
    token_sealed: token ? await sealSecret(token, ctx(userId, id, 'token')) : null,
    tools: JSON.stringify(p.tools),
  })
  return (await getConnector(userId, id))!
}

export async function patchConnector(userId: string, id: string, p: { label?: string; description?: string; enabled?: boolean; allowedTools?: string[] }): Promise<Connector | null> {
  const r = await rowOf(userId, id)
  if (!r) return null
  const known = new Set(parse<ConnectorTool[]>(r.tools, []).map((t) => t.name))
  await prepare(`UPDATE mcp_servers SET label = @label, description = @description, enabled = @enabled, allowed_tools = @allowed_tools WHERE id = @id AND user_id = @user_id`).run({
    id,
    user_id: userId,
    label: p.label?.trim().slice(0, 80) || r.label,
    description: p.description !== undefined ? p.description.trim().slice(0, 300) : r.description,
    enabled: p.enabled !== undefined ? (p.enabled ? 1 : 0) : r.enabled,
    allowed_tools: p.allowedTools !== undefined ? p.allowedTools.filter((n) => !known.size || known.has(n)).join(',') || null : r.allowed_tools,
  })
  return getConnector(userId, id)
}
export async function removeConnector(userId: string, id: string): Promise<boolean> {
  return (await prepare(`DELETE FROM mcp_servers WHERE id = ? AND user_id = ?`).run(id, userId)).rowCount > 0
}

/**
 * Start a sign-in: for a new server (a row is made, waiting) or for one already added. The answer is
 * the server's own page to send the user to; it brings them back to MCP_REDIRECT_URI.
 */
export async function startSignIn(userId: string, c: { id?: string; label?: string; url?: string; description?: string }): Promise<{ url: string; id: string }> {
  const existing = c.id ? await rowOf(userId, c.id) : null
  if (c.id && !existing) throw new Error('That connector is not there')
  const serverUrl = await safe((existing?.url ?? c.url ?? '').trim(), 'The server address')
  const { meta, scopes } = await discover(serverUrl)
  const authorize = await safe(meta.authorization_endpoint, 'The sign-in page')
  const tokenEndpoint = await safe(meta.token_endpoint, 'The sign-in server')
  // A public client, registered for this user and this server (kept for the next sign-in).
  const before = parse<OAuthState | null>(existing?.oauth, null)
  let clientId = before?.token_endpoint === tokenEndpoint ? before.client_id : ''
  if (!clientId) {
    if (!meta.registration_endpoint) throw new Error('This server does not let an app register itself, so it cannot be connected here yet.')
    const res = await call(
      meta.registration_endpoint,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ client_name: 'Libera', redirect_uris: [MCP_REDIRECT_URI], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none' }),
      },
      'The sign-in server',
    )
    const reg = (await res.json().catch(() => ({}))) as { client_id?: string }
    if (!res.ok || !reg.client_id) throw new Error('The server did not accept Libera as an app.')
    clientId = reg.client_id
  }
  const id = existing?.id ?? nanoid()
  const state = b64url(randomBytes(24))
  const verifier = b64url(randomBytes(48))
  const oauth: OAuthState = { ...(before && before.token_endpoint === tokenEndpoint ? before : {}), client_id: clientId, authorization_endpoint: authorize, token_endpoint: tokenEndpoint, state, verifier_sealed: await sealSecret(verifier, ctx(userId, id, 'verifier')), started_at: Date.now() }
  if (existing) await prepare(`UPDATE mcp_servers SET oauth = ?, auth = 'oauth' WHERE id = ? AND user_id = ?`).run(JSON.stringify(oauth), id, userId)
  else
    await prepare(
      `INSERT INTO mcp_servers (id, user_id, label, url, allowed_tools, enabled, created_at, description, auth, status, oauth)
       VALUES (@id, @user_id, @label, @url, NULL, 0, @created_at, @description, 'oauth', 'pending', @oauth)`,
    ).run({ id, user_id: userId, label: (c.label ?? '').trim().slice(0, 80) || 'Connector', url: serverUrl.slice(0, 500), created_at: Date.now(), description: (c.description ?? '').trim().slice(0, 300), oauth: JSON.stringify(oauth) })
  const q = new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: MCP_REDIRECT_URI, code_challenge: b64url(createHash('sha256').update(verifier).digest()), code_challenge_method: 'S256', state, resource: serverUrl })
  if (scopes.length) q.set('scope', scopes.join(' '))
  return { url: `${authorize}${authorize.includes('?') ? '&' : '?'}${q.toString()}`, id }
}

interface TokenReply {
  access_token?: string
  refresh_token?: string
  expires_in?: number
  error?: string
  error_description?: string
}
async function tokenRequest(endpoint: string, form: Record<string, string>): Promise<TokenReply & { status: number }> {
  const res = await call(endpoint, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' }, body: new URLSearchParams(form).toString() }, 'The sign-in server')
  return { ...((await res.json().catch(() => ({}))) as TokenReply), status: res.status }
}
async function storeTokens(userId: string, id: string, o: OAuthState, t: TokenReply): Promise<OAuthState> {
  const next: OAuthState = {
    client_id: o.client_id,
    authorization_endpoint: o.authorization_endpoint,
    token_endpoint: o.token_endpoint,
    access_sealed: await sealSecret(t.access_token!, ctx(userId, id, 'access')),
    refresh_sealed: t.refresh_token ? await sealSecret(t.refresh_token, ctx(userId, id, 'refresh')) : o.refresh_sealed,
    expires_at: Date.now() + Math.max(60, Number(t.expires_in) || 3600) * 1000,
  }
  await prepare(`UPDATE mcp_servers SET oauth = ?, status = 'active', last_error = NULL WHERE id = ? AND user_id = ?`).run(JSON.stringify(next), id, userId)
  return next
}

/** The user came back from the server's page: trade the code for the permission, read the tools, switch it on. */
export async function finishSignIn(userId: string, state: string, code: string): Promise<string> {
  const rows = await prepare(`SELECT * FROM mcp_servers WHERE user_id = ? AND oauth IS NOT NULL`).all<Row>(userId)
  const row = rows.find((r) => parse<OAuthState | null>(r.oauth, null)?.state === state)
  const o = row ? parse<OAuthState | null>(row.oauth, null) : null
  if (!row || !o?.verifier_sealed || !o.started_at) throw new Error('That sign-in is not known here. Start it again from Apps.')
  if (Date.now() - o.started_at > SIGNIN_TTL_MS) throw new Error('That sign-in took too long. Start it again from Apps.')
  const verifier = await openSecret(o.verifier_sealed, ctx(userId, row.id, 'verifier'))
  const t = await tokenRequest(o.token_endpoint, { grant_type: 'authorization_code', code, redirect_uri: MCP_REDIRECT_URI, client_id: o.client_id, code_verifier: verifier, resource: row.url })
  if (t.status !== 200 || !t.access_token) throw new Error(t.error_description || t.error || 'The server did not complete the sign-in.')
  await storeTokens(userId, row.id, o, t)
  try {
    const tools = await listTools(row.url, t.access_token)
    await prepare(`UPDATE mcp_servers SET tools = ?, enabled = 1 WHERE id = ? AND user_id = ?`).run(JSON.stringify(tools), row.id, userId)
  } catch (e) {
    await prepare(`UPDATE mcp_servers SET enabled = 1, last_error = ? WHERE id = ? AND user_id = ?`).run(`Signed in, but the tools could not be read: ${e instanceof Error ? e.message : 'no answer'}`, row.id, userId)
  }
  return row.id
}

const refreshing = new Map<string, Promise<string | null>>()
/** The token to send with a request to this server right now (refreshed when it is about to run out); null = none needed. */
export async function bearerFor(userId: string, id: string): Promise<string | null> {
  const r = await rowOf(userId, id)
  if (!r) return null
  if (r.auth === 'token') return r.token_sealed ? openSecret(r.token_sealed, ctx(userId, id, 'token')) : null
  if (r.auth !== 'oauth') return null
  const o = parse<OAuthState | null>(r.oauth, null)
  if (!o?.access_sealed) throw new Error('needs a sign-in')
  if ((o.expires_at ?? 0) - Date.now() > REFRESH_SKEW_MS) return openSecret(o.access_sealed, ctx(userId, id, 'access'))
  const key = `${userId}:${id}`
  const running = refreshing.get(key)
  if (running) return running
  const job = (async () => {
    try {
      if (!o.refresh_sealed) throw new Error('the sign-in ran out')
      const t = await tokenRequest(o.token_endpoint, { grant_type: 'refresh_token', refresh_token: await openSecret(o.refresh_sealed, ctx(userId, id, 'refresh')), client_id: o.client_id, resource: r.url })
      if (t.status !== 200 || !t.access_token) throw new Error(t.error_description || t.error || 'the sign-in ran out')
      await storeTokens(userId, id, o, t)
      return t.access_token
    } catch (e) {
      await prepare(`UPDATE mcp_servers SET status = 'needs_login', last_error = ? WHERE id = ? AND user_id = ?`).run(e instanceof Error ? e.message : 'the sign-in ran out', id, userId)
      throw e
    } finally {
      refreshing.delete(key)
    }
  })()
  refreshing.set(key, job)
  return job
}

/** Read a server's tools again and keep the list. */
export async function refreshTools(userId: string, id: string): Promise<Connector | null> {
  const r = await rowOf(userId, id)
  if (!r) return null
  const tools = await listTools(r.url, await bearerFor(userId, id))
  await prepare(`UPDATE mcp_servers SET tools = ?, last_error = NULL WHERE id = ? AND user_id = ?`).run(JSON.stringify(tools), id, userId)
  return getConnector(userId, id)
}

/** The servers to hand to the model for this run: switched on, usable, each with the token it needs today. */
export async function connectorsForRun(userId: string, ids?: string[] | null): Promise<{ label: string; url: string; description: string; allowedTools: string[]; authorization: string | null }[]> {
  const out: { label: string; url: string; description: string; allowedTools: string[]; authorization: string | null }[] = []
  for (const c of await listConnectors(userId)) {
    if (ids != null ? !ids.includes(c.id) : !c.enabled) continue
    if (c.status !== 'active') continue
    if (connectorRefusal(c.url)) continue // (one added before brokers were refused is never handed to the AI)
    try {
      out.push({ label: c.label, url: c.url, description: c.description, allowedTools: c.allowedTools, authorization: await bearerFor(userId, c.id) })
    } catch {
      /* its sign-in ran out: it is marked, and left out of this run */
    }
  }
  return out
}
