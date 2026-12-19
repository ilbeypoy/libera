/**
 * Custom connectors (the user's own MCP servers) against a fake server and a fake sign-in: reading
 * the tools, the "sign in first" answer, the redirect to the server's page with PKCE, coming back,
 * sealed tokens, their refresh, and what the run loop is handed. No network; real Postgres and vault.
 * Also: the weekly allowance reader's parsing. Run: npx tsx scripts/test-connectors.ts
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { initDb } from '../server/db'
import { pool } from '../server/lib/pg'
import { MCP_REDIRECT_URI, __setConnectorFetch, bearerFor, connectorsForRun, createConnector, finishSignIn, getConnector, initConnectorsDb, listConnectors, patchConnector, probe, refreshTools, removeConnector, startSignIn } from '../server/lib/mcp-connect'
import { parseAllowance } from '../server/lib/xai-allowance'

const U = 'conn-test-user'
const V = 'conn-test-other'
let passed = 0
const test = async (name: string, fn: () => Promise<void> | void) => {
  try {
    await fn()
    passed++
    console.log(`  ✓ ${name}`)
  } catch (e) {
    console.error(`  ✗ ${name}`)
    throw e
  }
}

/* ── a fake MCP server with a fake sign-in ───────────────────────────── */
const TOOLS = [
  { name: 'search_filings', description: 'Find filings by company' },
  { name: 'read_filing', description: 'Read one filing' },
  { name: 'watch_company', description: 'Follow a company' },
]
const fake = {
  open: 'https://open.example.com/mcp',
  locked: 'https://mcp.example.com/filings',
  tokens: new Set<string>(['static-token']),
  refresh: new Map<string, string>(),
  codes: new Map<string, { challenge: string; resource: string }>(),
  registered: 0,
  refreshes: 0,
  refreshFails: false,
  sse: false,
  seen: [] as string[],
}
const reply = (body: unknown, init: ResponseInit = {}) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' }, ...init })
const fetchFake: typeof fetch = async (input, init) => {
  const url = String(input)
  fake.seen.push(`${init?.method ?? 'GET'} ${url}`)
  const u = new URL(url)
  const auth = new Headers(init?.headers).get('authorization')?.replace(/^Bearer /, '') ?? null
  if (url === fake.open || url === fake.locked) {
    if (url === fake.locked && (!auth || !fake.tokens.has(auth))) return new Response('', { status: 401, headers: { 'www-authenticate': 'Bearer resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource/filings"' } })
    const msg = JSON.parse(String(init?.body ?? '{}')) as { id?: number; method: string }
    if (msg.id === undefined) return new Response('', { status: 202 })
    const result = msg.method === 'initialize' ? { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'fake' } } : { tools: TOOLS }
    const payload = { jsonrpc: '2.0', id: msg.id, result }
    if (fake.sse) return new Response(`event: message\ndata: ${JSON.stringify(payload)}\n\n`, { status: 200, headers: { 'content-type': 'text/event-stream', 'mcp-session-id': 's1' } })
    return reply(payload, { headers: { 'content-type': 'application/json', 'mcp-session-id': 's1' } })
  }
  if (u.pathname.startsWith('/.well-known/oauth-protected-resource')) return reply({ resource: fake.locked, authorization_servers: ['https://auth.example.com'], scopes_supported: ['filings.read'] })
  if (url === 'https://auth.example.com/.well-known/oauth-authorization-server') return reply({ authorization_endpoint: 'https://auth.example.com/authorize', token_endpoint: 'https://auth.example.com/token', registration_endpoint: 'https://auth.example.com/register' })
  if (url === 'https://auth.example.com/register') {
    fake.registered++
    const b = JSON.parse(String(init?.body)) as { redirect_uris: string[]; token_endpoint_auth_method: string }
    assert.deepEqual(b.redirect_uris, [MCP_REDIRECT_URI])
    assert.equal(b.token_endpoint_auth_method, 'none')
    return reply({ client_id: `client-${fake.registered}` }, { status: 201 })
  }
  if (url === 'https://auth.example.com/token') {
    const f = new URLSearchParams(String(init?.body))
    if (f.get('grant_type') === 'authorization_code') {
      const c = fake.codes.get(f.get('code') ?? '')
      if (!c) return reply({ error: 'invalid_grant' }, { status: 400 })
      // PKCE: the verifier must hash to the challenge sent to the sign-in page
      if (createHash('sha256').update(f.get('code_verifier') ?? '').digest('base64url') !== c.challenge) return reply({ error: 'invalid_grant', error_description: 'bad verifier' }, { status: 400 })
      if (f.get('resource') !== c.resource || f.get('redirect_uri') !== MCP_REDIRECT_URI) return reply({ error: 'invalid_request' }, { status: 400 })
      fake.tokens.add('access-1')
      fake.refresh.set('refresh-1', 'access-2')
      return reply({ access_token: 'access-1', refresh_token: 'refresh-1', expires_in: 3600 })
    }
    if (f.get('grant_type') === 'refresh_token') {
      fake.refreshes++
      const next = fake.refreshFails ? null : fake.refresh.get(f.get('refresh_token') ?? '')
      if (!next) return reply({ error: 'invalid_grant', error_description: 'the refresh token was revoked' }, { status: 400 })
      fake.tokens.add(next)
      return reply({ access_token: next, expires_in: 3600 })
    }
  }
  return new Response('not found', { status: 404 })
}

const wipe = () => pool.query(`DELETE FROM mcp_servers WHERE user_id = ANY($1)`, [[U, V]])

async function main() {
  await initDb()
  await initConnectorsDb()
  await wipe()
  __setConnectorFetch(fetchFake)

  await test('an open server: its tools are read, as JSON or as an event stream', async () => {
    const p = await probe(fake.open)
    assert.equal(p.kind, 'tools')
    assert.deepEqual(p.kind === 'tools' && p.tools.map((t) => t.name), ['search_filings', 'read_filing', 'watch_company'])
    fake.sse = true
    const q = await probe(fake.open)
    assert.equal(q.kind === 'tools' && q.tools.length, 3)
    fake.sse = false
  })

  await test('a server that wants a sign-in says so; a wrong token is refused plainly', async () => {
    assert.deepEqual(await probe(fake.locked), { kind: 'signin' })
    const bad = await probe(fake.locked, 'nope')
    assert.equal(bad.kind, 'error')
    assert.equal((await probe(fake.locked, 'static-token')).kind, 'tools')
    assert.equal((await probe('https://nowhere.example.com/mcp')).kind, 'error')
  })

  let openId = ''
  await test('adding an open server keeps its tools; only its own tools can be chosen', async () => {
    const c = await createConnector(U, { label: 'Açık', url: fake.open, description: 'Açık bir sunucu', allowedTools: ['read_filing', 'not_a_tool'] })
    openId = c.id
    assert.equal(c.auth, 'none')
    assert.equal(c.status, 'active')
    assert.deepEqual(c.allowedTools, ['read_filing'])
    assert.equal(c.tools.length, 3)
    await assert.rejects(() => createConnector(U, { label: 'x', url: 'http://open.example.com/mcp' }), /https/)
    await assert.rejects(() => createConnector(U, { label: 'x', url: fake.locked }), /sign-in/)
  })

  await test('a token is sealed, never stored as it is, and sent with the run', async () => {
    const c = await createConnector(U, { label: 'Jetonlu', url: fake.locked, token: 'static-token' })
    assert.equal(c.auth, 'token')
    const raw = (await pool.query(`SELECT token_sealed FROM mcp_servers WHERE id = $1`, [c.id])).rows[0].token_sealed as string
    assert.ok(raw.startsWith('v1:') && !raw.includes('static-token'))
    assert.equal(await bearerFor(U, c.id), 'static-token')
    assert.equal(await bearerFor(V, c.id), null) // not another user's
    await removeConnector(U, c.id)
  })

  let lockedId = ''
  await test('sign-in: the user is sent to the server’s own page with PKCE, and a waiting row is kept', async () => {
    const r = await startSignIn(U, { label: 'Filings', url: fake.locked, description: 'Şirket bildirimleri' })
    lockedId = r.id
    const u = new URL(r.url)
    assert.equal(u.origin + u.pathname, 'https://auth.example.com/authorize')
    assert.equal(u.searchParams.get('response_type'), 'code')
    assert.equal(u.searchParams.get('client_id'), 'client-1')
    assert.equal(u.searchParams.get('redirect_uri'), MCP_REDIRECT_URI)
    assert.equal(u.searchParams.get('code_challenge_method'), 'S256')
    assert.equal(u.searchParams.get('resource'), fake.locked)
    assert.equal(u.searchParams.get('scope'), 'filings.read')
    assert.ok((u.searchParams.get('state') ?? '').length > 20)
    const c = (await getConnector(U, r.id))!
    assert.equal(c.status, 'pending')
    assert.equal(c.enabled, false)
    assert.equal((await connectorsForRun(U)).some((x) => x.label === 'Filings'), false) // not usable until the user is back
    fake.codes.set('code-1', { challenge: u.searchParams.get('code_challenge')!, resource: fake.locked })
    ;(globalThis as { __state?: string }).__state = u.searchParams.get('state')!
  })

  await test('coming back: a wrong or foreign state is refused; the right one stores sealed tokens and reads the tools', async () => {
    const state = (globalThis as { __state?: string }).__state!
    await assert.rejects(() => finishSignIn(U, 'not-the-state', 'code-1'), /not known/)
    await assert.rejects(() => finishSignIn(V, state, 'code-1'), /not known/) // another user cannot finish it
    await assert.rejects(() => finishSignIn(U, state, 'wrong-code'))
    assert.equal(await finishSignIn(U, state, 'code-1'), lockedId)
    const c = (await getConnector(U, lockedId))!
    assert.equal(c.status, 'active')
    assert.equal(c.enabled, true)
    assert.equal(c.auth, 'oauth')
    assert.equal(c.tools.length, 3)
    const raw = (await pool.query(`SELECT oauth FROM mcp_servers WHERE id = $1`, [lockedId])).rows[0].oauth as string
    assert.ok(!raw.includes('access-1') && !raw.includes('refresh-1') && !raw.includes('"state"')) // sealed; the one-time state is gone
    assert.equal(await bearerFor(U, lockedId), 'access-1')
  })

  await test('the run is handed each usable server with today’s token and only the allowed tools', async () => {
    await patchConnector(U, lockedId, { allowedTools: ['search_filings', 'read_filing'] })
    const run = await connectorsForRun(U)
    assert.deepEqual(run.map((x) => [x.label, x.authorization, x.allowedTools]), [
      ['Açık', null, ['read_filing']],
      ['Filings', 'access-1', ['search_filings', 'read_filing']],
    ])
    assert.equal(run[1].description, 'Şirket bildirimleri')
    await patchConnector(U, openId, { enabled: false })
    assert.deepEqual((await connectorsForRun(U)).map((x) => x.label), ['Filings'])
    assert.deepEqual((await connectorsForRun(U, [openId])).map((x) => x.label), ['Açık']) // a chat's own selection wins over the switch
    assert.equal((await connectorsForRun(V)).length, 0)
  })

  await test('a token about to run out is refreshed once, even when asked twice at the same moment', async () => {
    await pool.query(`UPDATE mcp_servers SET oauth = jsonb_set(oauth::jsonb, '{expires_at}', to_jsonb($1::bigint))::text WHERE id = $2`, [Date.now() + 30_000, lockedId])
    const [a, b] = await Promise.all([bearerFor(U, lockedId), bearerFor(U, lockedId)])
    assert.equal(a, 'access-2')
    assert.equal(b, 'access-2')
    assert.equal(fake.refreshes, 1)
    assert.equal((await refreshTools(U, lockedId))?.tools.length, 3)
  })

  await test('a sign-in that ran out marks the server, leaves it out of the run, and can be started again with the same app', async () => {
    fake.refreshFails = true
    await pool.query(`UPDATE mcp_servers SET oauth = jsonb_set(oauth::jsonb, '{expires_at}', to_jsonb($1::bigint))::text WHERE id = $2`, [Date.now() - 1000, lockedId])
    await assert.rejects(() => bearerFor(U, lockedId), /revoked/)
    const c = (await getConnector(U, lockedId))!
    assert.equal(c.status, 'needs_login')
    assert.match(c.lastError ?? '', /revoked/)
    assert.equal((await connectorsForRun(U)).some((x) => x.label === 'Filings'), false)
    const again = await startSignIn(U, { id: lockedId })
    assert.equal(new URL(again.url).searchParams.get('client_id'), 'client-1') // not registered a second time
    assert.equal(fake.registered, 1)
    await assert.rejects(() => startSignIn(V, { id: lockedId }), /not there/)
  })

  await test('nothing of one user is another’s', async () => {
    assert.equal((await listConnectors(V)).length, 0)
    assert.equal(await getConnector(V, lockedId), null)
    assert.equal(await patchConnector(V, lockedId, { enabled: true }), null)
    assert.equal(await removeConnector(V, lockedId), false)
  })

  await test('the weekly allowance: what is left, when it resets, and a plan that does not say', () => {
    const a = parseAllowance({ config: { creditUsagePercent: 42.5, currentPeriod: { type: 'USAGE_PERIOD_TYPE_WEEKLY', start: '2026-06-01T00:00:00Z', end: '2026-06-08T00:00:00Z' } } })
    assert.deepEqual([a.known, a.percentLeft, a.period, a.resetsAt], [true, 58, 'weekly', Date.parse('2026-06-08T00:00:00Z')])
    const fresh = parseAllowance({ config: { currentPeriod: { type: 'USAGE_PERIOD_TYPE_WEEKLY', end: '2026-06-08T00:00:00Z' } } }) // a zero is left out right after a reset
    assert.equal(fresh.percentLeft, 100)
    assert.equal(parseAllowance({ config: { creditUsagePercent: 99.9 } }).percentLeft, 1)
    assert.equal(parseAllowance({ config: { creditUsagePercent: 140 } }).percentLeft, 0)
    assert.equal(parseAllowance({ config: null }).known, false)
    assert.equal(parseAllowance(null).known, false)
    assert.equal(parseAllowance({ config: { creditUsagePercent: 10, billingPeriodEnd: '2026-07-01T00:00:00Z' } }).resetsAt, Date.parse('2026-07-01T00:00:00Z'))
  })

  __setConnectorFetch(null)
  await wipe()
  console.log(`\n${passed} tests passed`)
  await pool.end()
}

main().catch(async (e) => {
  console.error(e)
  __setConnectorFetch(null)
  await wipe().catch(() => {})
  await pool.end().catch(() => {})
  process.exit(1)
})
