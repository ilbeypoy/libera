/**
 * Robinhood link checks against a fake Robinhood — no network, real Postgres + vault.
 * Run: pnpm robinhood:test
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { initDb } from '../server/db'
import * as db from '../server/db'
import { pool } from '../server/lib/pg'
import {
  __setRobinhoodFetch,
  disconnectRobinhood,
  finishRobinhoodLogin,
  finishRobinhoodLoginFromUrl,
  RH_REDIRECT_URI,
  robinhoodCall,
  robinhoodTools,
  robinhoodUrlOk,
  startRobinhoodLogin,
} from '../server/lib/robinhood/link'

let passed = 0
async function test(name: string, fn: () => Promise<void> | void) {
  try {
    await fn()
    passed++
    console.log(`  ✓ ${name}`)
  } catch (e) {
    console.error(`  ✗ ${name}\n    ${e instanceof Error ? e.stack?.split('\n').slice(0, 3).join('\n    ') : e}`)
    process.exitCode = 1
  }
}

const USER = 'rh-test-user'
const json = (o: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json', ...headers } })
const sse = (o: unknown, headers: Record<string, string> = {}) =>
  new Response(`event: message\ndata: ${JSON.stringify(o)}\n\n`, { status: 200, headers: { 'content-type': 'text/event-stream', ...headers } })

// The fake: one valid access token at a time; refresh rotates both.
const fake = { access: 'acc-1', refresh: 'ref-1', expiresIn: 3600, registers: 0, refreshes: 0, inits: 0, challenge: '', calls: [] as string[], refuseRefresh: false, session: 'sess-1' }
__setRobinhoodFetch(async (input, init) => {
  const url = String(input)
  const body = String(init?.body ?? '')
  assert.ok(robinhoodUrlOk(url), `request left robinhood.com: ${url}`)
  if (url.endsWith('/.well-known/oauth-authorization-server'))
    return json({
      authorization_endpoint: 'https://robinhood.com/oauth',
      token_endpoint: 'https://api.robinhood.com/oauth2/token/',
      registration_endpoint: 'https://agent.robinhood.com/oauth/trading/register',
      scopes_supported: ['internal'],
    })
  if (url.endsWith('/oauth/trading/register')) {
    fake.registers++
    assert.deepEqual(JSON.parse(body).redirect_uris, [RH_REDIRECT_URI])
    return json({ client_id: `client-${fake.registers}` })
  }
  if (url.endsWith('/oauth2/token/')) {
    const f = new URLSearchParams(body)
    if (f.get('grant_type') === 'authorization_code') {
      if (f.get('code') !== 'good-code') return json({ error: 'invalid_grant' }, 400)
      assert.equal(createHash('sha256').update(f.get('code_verifier')!).digest('base64url'), fake.challenge)
      return json({ access_token: fake.access, refresh_token: fake.refresh, expires_in: fake.expiresIn })
    }
    fake.refreshes++
    if (fake.refuseRefresh || f.get('refresh_token') !== fake.refresh) return json({ error: 'invalid_grant' }, 400)
    fake.access = `acc-${fake.refreshes + 1}`
    fake.refresh = `ref-${fake.refreshes + 1}`
    return json({ access_token: fake.access, refresh_token: fake.refresh, expires_in: 3600 })
  }
  // MCP
  const h = new Headers(init?.headers)
  if (h.get('authorization') !== `Bearer ${fake.access}`) return new Response('authentication required', { status: 401 })
  const rpc = JSON.parse(body) as { id?: number; method: string; params?: { name?: string; cursor?: string } }
  if (rpc.method === 'initialize') {
    fake.inits++
    return json({ jsonrpc: '2.0', id: rpc.id, result: { protocolVersion: '2025-06-18', capabilities: {} } }, 200, { 'mcp-session-id': fake.session })
  }
  if (rpc.method === 'notifications/initialized') return new Response(null, { status: 202 })
  if (h.get('mcp-session-id') !== fake.session) return new Response('session not found', { status: 404 })
  fake.calls.push(rpc.method + (rpc.params?.name ? `:${rpc.params.name}` : ''))
  if (rpc.method === 'tools/list')
    return rpc.params?.cursor
      ? sse({ jsonrpc: '2.0', id: rpc.id, result: { tools: [{ name: 'place_equity_order' }] } })
      : sse({ jsonrpc: '2.0', id: rpc.id, result: { tools: [{ name: 'get_accounts', description: 'Accounts' }], nextCursor: 'p2' } })
  if (rpc.method === 'tools/call')
    return rpc.params?.name === 'boom'
      ? json({ jsonrpc: '2.0', id: rpc.id, result: { isError: true, content: [{ type: 'text', text: 'insufficient buying power' }] } })
      : json({ jsonrpc: '2.0', id: rpc.id, result: { content: [{ type: 'text', text: '{"accounts":[1]}' }] } })
  return json({ jsonrpc: '2.0', id: rpc.id, error: { message: 'unknown method' } })
})

async function login(): Promise<void> {
  const { url } = await startRobinhoodLogin(USER)
  const u = new URL(url)
  fake.challenge = u.searchParams.get('code_challenge')!
  // What the user pastes: the loopback address the browser ended on.
  await finishRobinhoodLoginFromUrl(USER, `${RH_REDIRECT_URI}?code=good-code&state=${encodeURIComponent(u.searchParams.get('state')!)}`)
}

await initDb()
await db.deleteRobinhoodLink(USER)
console.log('Robinhood link')

await test('only HTTPS on robinhood.com is accepted', () => {
  assert.ok(robinhoodUrlOk('https://api.robinhood.com/oauth2/token/'))
  assert.ok(!robinhoodUrlOk('http://api.robinhood.com/x'))
  assert.ok(!robinhoodUrlOk('https://robinhood.com.evil.io/x'))
  assert.ok(!robinhoodUrlOk('https://evilrobinhood.com/x'))
})

await test('the sign-in URL carries PKCE, our callback and a one-time state', async () => {
  const { url } = await startRobinhoodLogin(USER)
  const u = new URL(url)
  assert.equal(u.origin + u.pathname, 'https://robinhood.com/oauth')
  assert.equal(u.searchParams.get('redirect_uri'), RH_REDIRECT_URI)
  assert.equal(u.searchParams.get('code_challenge_method'), 'S256')
  assert.equal(u.searchParams.get('client_id'), 'client-1')
  assert.ok((u.searchParams.get('state') ?? '').length >= 30)
})

await test('a state from another user or a second use is refused', async () => {
  const { url } = await startRobinhoodLogin(USER)
  const state = new URL(url).searchParams.get('state')!
  await assert.rejects(finishRobinhoodLogin('someone-else', state, 'good-code'), /expired/)
  await assert.rejects(finishRobinhoodLogin(USER, state, 'good-code'), /expired/)
  assert.equal((await db.getRobinhoodLink(USER))?.access_sealed ?? null, null)
})

await test('a pasted address without a code, or with Robinhood’s refusal, is explained', async () => {
  assert.ok(RH_REDIRECT_URI.startsWith('http://127.0.0.1:'))
  await assert.rejects(finishRobinhoodLoginFromUrl(USER, 'https://robinhood.com/oauth/error'), /no sign-in code/)
  await assert.rejects(finishRobinhoodLoginFromUrl(USER, `${RH_REDIRECT_URI}?error=access_denied`), /declined: access_denied/)
})

await test('login stores sealed tokens, reuses the client and lists the tools (paged)', async () => {
  await login()
  const row = (await db.getRobinhoodLink(USER))!
  assert.equal(row.status, 'active')
  assert.equal(fake.registers, 1)
  assert.ok(row.access_sealed!.startsWith('v1:') && !row.access_sealed!.includes('acc-1'))
  assert.equal(row.tool_count, 2)
  assert.deepEqual((await robinhoodTools(USER)).map((t) => t.name), ['get_accounts', 'place_equity_order'])
})

await test('a tool call returns the text; a tool error is thrown with Robinhood’s words', async () => {
  assert.equal((await robinhoodCall(USER, 'get_accounts')).text, '{"accounts":[1]}')
  await assert.rejects(robinhoodCall(USER, 'boom'), /insufficient buying power/)
})

await test('a 401 renews the token once and the call goes through', async () => {
  fake.access = 'revoked-elsewhere'
  const before = fake.refreshes
  // The fake only accepts the new token after a refresh.
  assert.equal((await robinhoodCall(USER, 'get_accounts')).text, '{"accounts":[1]}')
  assert.equal(fake.refreshes, before + 1)
})

await test('an expired session is reopened', async () => {
  fake.session = 'sess-2'
  const before = fake.inits
  assert.equal((await robinhoodCall(USER, 'get_accounts')).text, '{"accounts":[1]}')
  assert.equal(fake.inits, before + 1)
})

await test('a token near its end is renewed before the call; concurrent calls share one refresh', async () => {
  await pool.query('UPDATE robinhood_links SET expires_at = $1 WHERE user_id = $2', [Date.now() + 60_000, USER])
  const before = fake.refreshes
  await Promise.all([robinhoodCall(USER, 'get_accounts'), robinhoodCall(USER, 'get_accounts'), robinhoodCall(USER, 'get_accounts')])
  assert.equal(fake.refreshes, before + 1)
})

await test('a refused refresh token ends in "needs login" with the tokens wiped', async () => {
  fake.refuseRefresh = true
  fake.access = 'gone'
  await assert.rejects(robinhoodCall(USER, 'get_accounts'), /connected again/)
  const row = (await db.getRobinhoodLink(USER))!
  assert.equal(row.status, 'needs_login')
  assert.equal(row.access_sealed, null)
  await assert.rejects(robinhoodCall(USER, 'get_accounts'), /not connected/)
  fake.refuseRefresh = false
})

await test('disconnect deletes the row', async () => {
  fake.access = 'acc-x'
  await login()
  await disconnectRobinhood(USER)
  assert.equal(await db.getRobinhoodLink(USER), null)
})

console.log(`\n${passed} passed`)
await pool.end()
process.exit(process.exitCode ?? 0)
