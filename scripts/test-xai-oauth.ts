/**
 * Grok subscription (xAI OAuth) checks against a fake xAI — no network, real Postgres + vault.
 * Run: pnpm xai:test
 */
import './test-env'
import assert from 'node:assert/strict'
import { initDb } from '../server/db'
import * as db from '../server/db'
import { pool } from '../server/lib/pg'
import { sealSecret } from '../server/lib/vault'
import { env } from '../server/env'
import {
  __setXaiFetch,
  classifyXaiFailure,
  deviceLogin,
  isExpiring,
  jwtExp,
  proactiveSkew,
  startDeviceLogin,
  xaiAccessToken,
  xaiGrokProxyHeaders,
  xaiOauthBaseUrl,
  xaiOauthRestBaseUrl,
  xaiUrlProblem,
} from '../server/lib/xai-oauth'
import { __setXaiAdmins, aiBlockedReason, mintOpaque, withXaiRun, xaiRunFor, type XaiRun } from '../server/ai/xai-auth'
import { listPriceUsd, runGrokTurn, XaiSubscriptionError } from '../server/ai/xai'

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
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url')
const jwt = (claims: Record<string, unknown>) => `${b64({ alg: 'none' })}.${b64(claims)}.sig`
const inSecs = (s: number) => Math.floor(Date.now() / 1000) + s

/* ── fake xAI ────────────────────────────────────────────────────────── */

type Call = { url: string; auth: string | null; headers: Headers; form: URLSearchParams | null; json: Record<string, unknown> | null }
const calls: Call[] = []
type Handler = (c: Call) => Response | Promise<Response>
const routes: { match: (c: Call) => boolean; handle: Handler }[] = []
const on = (match: (c: Call) => boolean, handle: Handler) => routes.unshift({ match, handle })
const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } })
const sse = (output: unknown[], usage = { input_tokens: 100, output_tokens: 10, cost_in_usd_ticks: 100_000_000 }) =>
  new Response(`event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: { output, usage } })}\n\n`, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  })

__setXaiFetch(async (input, init) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
  const headers = new Headers(init?.headers)
  const raw = init?.body
  const call: Call = {
    url,
    auth: headers.get('authorization'),
    headers,
    form: raw instanceof URLSearchParams ? raw : null,
    json: typeof raw === 'string' ? (JSON.parse(raw) as Record<string, unknown>) : null,
  }
  calls.push(call)
  const r = routes.find((x) => x.match(call))
  if (!r) throw new Error(`fake xAI: no route for ${url}`)
  return r.handle(call)
})

const DISCOVERY = 'https://auth.x.ai/.well-known/openid-configuration'
const TOKEN = 'https://auth.x.ai/oauth2/token'
on(
  (c) => c.url === DISCOVERY,
  () => json(200, { authorization_endpoint: 'https://auth.x.ai/oauth2/authorize', token_endpoint: TOKEN, revocation_endpoint: 'https://auth.x.ai/oauth2/revoke' }),
)
on(
  (c) => c.url.endsWith('/oauth2/revoke'),
  () => json(200, {}),
)

const U1 = 'test-xai-user-1'
const U2 = 'test-xai-user-2'
const U3 = 'test-xai-user-3' // not an admin
__setXaiAdmins([U1, U2]) // only the admin's runs may fall back to the server's API key
async function cleanup() {
  await pool.query(`DELETE FROM xai_subscriptions WHERE user_id = ANY($1)`, [[U1, U2, U3]])
  await pool.query(`DELETE FROM usage_log WHERE user_id = ANY($1)`, [[U1, U2, U3]])
}
/** Put a token pair in the store directly (as a completed login would). */
async function seed(userId: string, access: string, refresh: string) {
  await db.saveXaiTokens(userId, {
    accessSealed: await sealSecret(access, `user:${userId}:xai-oauth:access`),
    refreshSealed: await sealSecret(refresh, `user:${userId}:xai-oauth:refresh`),
    tokenEndpoint: TOKEN,
    expiresAt: (jwtExp(access) ?? 0) * 1000,
    email: 'me@example.com',
    name: null,
    subject: 'sub-1',
    fresh: true,
  })
}

await initDb()
await cleanup()

/* ── pure ────────────────────────────────────────────────────────────── */

console.log('token timing')
await test('JWT exp is read; a 6h token is not due, a 1-min token is', () => {
  const long = jwt({ exp: inSecs(6 * 3600) })
  const short = jwt({ exp: inSecs(60) })
  assert.equal(jwtExp(long), inSecs(6 * 3600))
  assert.equal(isExpiring(long, proactiveSkew(long)), false)
  assert.equal(isExpiring(short, proactiveSkew(short)), true)
})
await test('short-lived device JWTs refresh 2 min early, long ones 1 h early (Hermes)', () => {
  assert.equal(proactiveSkew(jwt({ exp: inSecs(15 * 60) })), 120)
  assert.equal(proactiveSkew(jwt({ exp: inSecs(5 * 3600) })), 3600)
  assert.equal(proactiveSkew('opaque-token'), 3600)
  assert.equal(isExpiring('opaque-token', 3600), false)
})

console.log('failure classification (xAI bodies quoted from Hermes issues/tests)')
const cases: [number, string, string][] = [
  [403, '{"code":"The caller does not have permission to execute the specified operation","error":"You have either run out of available resources or do not have an active Grok subscription. Manage your subscription at https://grok.com/?_s=usage"}', 'entitlement'],
  [403, '{"code":"personal-team-blocked:spending-limit","error":"You have run out of credits or need a Grok subscription."}', 'entitlement'],
  [403, '{"error":"The OAuth2 access token could not be validated. [WKE=unauthenticated:bad-credentials]"}', 'stale'],
  [401, '{"error":"unauthorized"}', 'stale'],
  [429, '{"error":"Too many requests"}', 'rate_limit'],
  [429, '{"error":"usage limit reached"}', 'entitlement'],
  [426, '{"error":"Upgrade Required"}', 'client'],
  [500, 'upstream error', 'other'],
]
for (const [status, body, want] of cases) await test(`${status} → ${want}: ${body.slice(0, 60)}…`, () => assert.equal(classifyXaiFailure(status, body), want))

console.log('the bearer only goes to https://*.x.ai — and a plan\'s answers to the Grok Build proxy')
await test('endpoint pinning', () => {
  assert.equal(xaiUrlProblem('https://auth.x.ai/oauth2/token'), null)
  assert.equal(xaiUrlProblem('https://api.x.ai/v1'), null)
  assert.equal(xaiUrlProblem('http://auth.x.ai/oauth2/token'), 'scheme')
  assert.equal(xaiUrlProblem('https://evil.example.com/token'), 'origin')
  assert.equal(xaiUrlProblem('https://x.ai.evil.com/token'), 'origin')
  // a name or password in the address, or a backslash: refused whatever the host (Hermes)
  assert.equal(xaiUrlProblem('https://user:pw@api.x.ai/v1'), 'authority')
  assert.equal(xaiUrlProblem('https://evil.example.com\\@api.x.ai/v1'), 'authority')
  // the proxy only where it is asked for, only exactly, only on its own port
  assert.equal(xaiUrlProblem('https://cli-chat-proxy.grok.com/v1'), 'origin')
  assert.equal(xaiUrlProblem('https://cli-chat-proxy.grok.com/v1', { grokProxy: true }), null)
  assert.equal(xaiUrlProblem('https://cli-chat-proxy.grok.com:443/v1', { grokProxy: true }), null)
  assert.equal(xaiUrlProblem('https://cli-chat-proxy.grok.com:8443/v1', { grokProxy: true }), 'port')
  assert.equal(xaiUrlProblem('http://cli-chat-proxy.grok.com/v1', { grokProxy: true }), 'scheme')
  assert.equal(xaiUrlProblem('https://cli-chat-proxy.grok.com.evil.com/v1', { grokProxy: true }), 'origin')
  assert.equal(xaiUrlProblem('https://other.grok.com/v1', { grokProxy: true }), 'origin')
  // a plan's answers: the proxy; a staging *.x.ai address is kept; anything else falls back to the proxy
  assert.equal(xaiOauthBaseUrl(undefined), 'https://cli-chat-proxy.grok.com/v1')
  assert.equal(xaiOauthBaseUrl('https://api.x.ai/v1/'), 'https://cli-chat-proxy.grok.com/v1')
  assert.equal(xaiOauthBaseUrl('https://staging.x.ai/v1'), 'https://staging.x.ai/v1')
  assert.equal(xaiOauthBaseUrl('https://proxy.example.com/v1'), 'https://cli-chat-proxy.grok.com/v1')
  assert.equal(xaiOauthBaseUrl('https://user:pw@api.x.ai/v1'), 'https://cli-chat-proxy.grok.com/v1')
  // REST routes outside the conversation stay on api.x.ai
  assert.equal(xaiOauthRestBaseUrl('https://api.x.ai/v1/'), 'https://api.x.ai/v1')
  assert.equal(xaiOauthRestBaseUrl('https://cli-chat-proxy.grok.com/v1'), 'https://api.x.ai/v1')
  // the proxy's headers go to the proxy only
  assert.deepEqual(xaiGrokProxyHeaders('https://api.x.ai/v1'), {})
  assert.deepEqual(xaiGrokProxyHeaders('https://cli-chat-proxy.grok.com/v1'), {
    'x-xai-token-auth': 'xai-grok-cli',
    'x-authenticateresponse': 'authenticate-response',
    'x-grok-client-mode': 'headless',
    'x-grok-client-version': '1.0.67',
    'x-grok-client-identifier': 'grok-shell',
  })
})

/* ── device-code login ───────────────────────────────────────────────── */

console.log('device-code login')
const ACCESS1 = jwt({ exp: inSecs(6 * 3600), n: 1 })
await test('pending → slow_down → approved: tokens sealed in the DB, email from the id_token', async () => {
  let polls = 0
  on(
    (c) => c.url === 'https://auth.x.ai/oauth2/device/code',
    () =>
      json(200, {
        device_code: 'dc-1',
        user_code: 'ABCD-EFGH',
        verification_uri: 'https://accounts.x.ai/device',
        verification_uri_complete: 'https://accounts.x.ai/device?user_code=ABCD-EFGH',
        expires_in: 60,
        interval: 1,
      }),
  )
  on(
    (c) => c.url === TOKEN && c.form?.get('grant_type') === 'urn:ietf:params:oauth:grant-type:device_code',
    () => {
      polls++
      if (polls === 1) return json(400, { error: 'authorization_pending' })
      if (polls === 2) return json(400, { error: 'slow_down' })
      return json(200, { access_token: ACCESS1, refresh_token: 'r1', id_token: jwt({ email: 'me@example.com', sub: 'sub-1' }) })
    },
  )
  const v = await startDeviceLogin(U1)
  assert.equal(v.state, 'pending')
  assert.equal(v.userCode, 'ABCD-EFGH')
  const dc = calls.find((c) => c.url === 'https://auth.x.ai/oauth2/device/code')!
  assert.equal(dc.form?.get('client_id'), 'b1a00492-073a-47ea-816f-4c329264a828')
  assert.equal(dc.form?.get('scope'), 'openid profile email offline_access grok-cli:access api:access')
  for (let i = 0; i < 40 && deviceLogin(U1, v.sessionId)?.state === 'pending'; i++) await sleep(250)
  assert.equal(deviceLogin(U1, v.sessionId)?.state, 'connected')
  assert.equal(polls, 3)
  const row = await db.getXaiSubscription(U1)
  assert.equal(row?.email, 'me@example.com')
  assert.ok(row?.access_sealed && !row.access_sealed.includes(ACCESS1.slice(0, 20)), 'stored sealed, not in clear')
  assert.equal(await xaiAccessToken(U1), ACCESS1)
})

/* ── refresh ─────────────────────────────────────────────────────────── */

console.log('refresh (single-use refresh tokens)')
let refreshes: string[] = []
let nextAccess = 2
on(
  (c) => c.url === TOKEN && c.form?.get('grant_type') === 'refresh_token',
  (c) => {
    const used = c.form!.get('refresh_token')!
    refreshes.push(used)
    const n = nextAccess++
    return json(200, { access_token: jwt({ exp: inSecs(6 * 3600), n }), refresh_token: `r${n}` })
  },
)
await test('three concurrent callers → ONE refresh; the rotated refresh token is stored', async () => {
  await seed(U1, jwt({ exp: inSecs(60), n: 1 }), 'r1')
  refreshes = []
  const [a, b, c] = await Promise.all([xaiAccessToken(U1), xaiAccessToken(U1), xaiAccessToken(U1)])
  assert.equal(refreshes.length, 1, `refreshed ${refreshes.length}×`)
  assert.deepEqual(refreshes, ['r1'])
  assert.ok(a === b && b === c)
  assert.equal(jwtExp(a)! > inSecs(5 * 3600), true)
})
await test('a rejected (stale) token forces one refresh — with the rotated refresh token', async () => {
  refreshes = []
  const cur = await xaiAccessToken(U1)
  const fresh = await xaiAccessToken(U1, { stale: cur })
  assert.notEqual(fresh, cur)
  assert.deepEqual(refreshes, ['r2'])
  const again = await xaiAccessToken(U1, { stale: 'some-older-token' })
  assert.equal(again, fresh, 'already rotated by someone else → no second refresh')
  assert.equal(refreshes.length, 1)
})
await test('refresh 400 → needs reconnect: tokens cleared, the next run starts on the API key', async () => {
  on(
    (c) => c.url === TOKEN && c.form?.get('grant_type') === 'refresh_token' && c.form.get('refresh_token') === 'dead',
    () => json(400, { error: 'invalid_grant' }),
  )
  await seed(U1, jwt({ exp: inSecs(30), n: 9 }), 'dead')
  await assert.rejects(xaiAccessToken(U1), (e: Error & { code?: string }) => e.code === 'needs_login')
  const row = await db.getXaiSubscription(U1)
  assert.equal(row?.status, 'needs_login')
  assert.equal(row?.refresh_sealed, null)
  const run = await xaiRunFor(U1)
  assert.equal(run?.mode, 'api')
  assert.match(run?.switched?.reason ?? '', /reconnected/)
})

/* ── runs: subscription first, API key when it runs out ──────────────── */

console.log('runs on the subscription')
const SUB = jwt({ exp: inSecs(6 * 3600), n: 100 })
const reasoningItem = { type: 'reasoning', id: 'rs_1', encrypted_content: 'enc-by-subscription' }
let firstOutput: unknown[] = []
let apiCalls = 0
await test('a request goes to the Grok Build proxy with the subscription bearer and the proxy\'s headers; the API is billed nothing', async () => {
  await seed(U2, SUB, 'r-sub')
  on(
    (c) => c.url.endsWith('/responses') && c.auth === `Bearer ${SUB}`,
    () => sse([reasoningItem, { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'hello' }] }]),
  )
  const run = (await xaiRunFor(U2))!
  const turn = await withXaiRun(run, () => runGrokTurn({ model: 'grok-4.3', instructions: 'x', input: [{ role: 'user', content: 'hi' }], tools: [] }))
  assert.equal(turn.via, 'subscription')
  assert.equal(turn.text, 'hello')
  assert.equal(turn.usage?.costUsd, 0)
  assert.equal(run.tally.subscription.requests, 1)
  // What the API would have billed at list price (100 in × $1.25 + 10 out × $2.50 per 1M) —
  // not xAI's subscription figure ($0.01 here), which is its own discounted accounting.
  assert.ok(Math.abs(run.tally.subscription.costUsd - 0.00015) < 1e-12)
  const sent = calls.at(-1)!
  assert.equal(sent.url, 'https://cli-chat-proxy.grok.com/v1/responses')
  assert.equal(sent.headers.get('x-xai-token-auth'), 'xai-grok-cli')
  assert.equal(sent.headers.get('x-authenticateresponse'), 'authenticate-response')
  assert.equal(sent.headers.get('x-grok-client-mode'), 'headless')
  assert.equal(sent.headers.get('x-grok-client-version'), '1.0.67')
  assert.equal(sent.headers.get('x-grok-client-identifier'), 'grok-shell')
  assert.equal(sent.headers.get('content-type'), 'application/json')
  firstOutput = turn.output
})
await test('list price: cached tokens at the cached rate, 2× at long context, $0.005 per server tool call', () => {
  // Real grok-4.3 request (probe 2026-09-27): xAI billed exactly $0.0029991 on the API key.
  assert.ok(Math.abs(listPriceUsd('grok-4.3', { input: 6384, cached: 6208, output: 615 }, []) - 0.0029991) < 1e-12)
  const search = { type: 'web_search_call', id: 'ws_1' }
  const fnCall = { type: 'function_call', call_id: 'c1', name: 'md_quote', arguments: '{}' }
  assert.ok(Math.abs(listPriceUsd('grok-4.6', { input: 1000, output: 100 }, [search, fnCall]) - (0.0026 + 0.005)) < 1e-12)
  assert.ok(Math.abs(listPriceUsd('grok-4.6', { input: 200_000, output: 0 }, []) - 0.8) < 1e-12)
})
await test('stale-token 403 → refresh → the same call succeeds on the subscription', async () => {
  const run = (await xaiRunFor(U2))!
  let first = true
  on(
    (c) => c.url.endsWith('/responses') && c.auth === `Bearer ${SUB}`,
    () => {
      if (first) {
        first = false
        return json(403, { error: 'The OAuth2 access token could not be validated. [WKE=unauthenticated:bad-credentials]' })
      }
      return sse([])
    },
  )
  on(
    (c) => c.url.endsWith('/responses') && !!c.auth && c.auth !== `Bearer ${SUB}` && c.auth !== `Bearer ${env.XAI_API_KEY}`,
    () => sse([{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'after refresh' }] }]),
  )
  refreshes = []
  const turn = await withXaiRun(run, () => runGrokTurn({ model: 'grok-4.3', instructions: 'x', input: [{ role: 'user', content: 'hi' }], tools: [] }))
  assert.equal(turn.via, 'subscription')
  assert.equal(turn.text, 'after refresh')
  assert.deepEqual(refreshes, ['r-sub'])
  assert.equal(run.switched, null)
})
await test('the proxy refuses this client (426) → the same run goes on on the API key at api.x.ai, and says why', async () => {
  const tok = await xaiAccessToken(U2)
  on(
    (c) => c.url.endsWith('/responses') && c.auth === `Bearer ${tok}`,
    () => json(426, { error: 'Upgrade Required' }),
  )
  on(
    (c) => c.url.endsWith('/responses') && c.auth === `Bearer ${env.XAI_API_KEY}`,
    (c) => {
      assert.ok(c.url.startsWith('https://api.x.ai/v1/'), c.url)
      assert.equal(c.headers.get('x-xai-token-auth'), null, 'the proxy headers stay with the proxy')
      return sse([{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'on the key' }] }])
    },
  )
  const run = (await xaiRunFor(U2))!
  const turn = await withXaiRun(run, () => runGrokTurn({ model: 'grok-4.3', instructions: 'x', input: [{ role: 'user', content: 'hi' }], tools: [] }))
  assert.equal(turn.via, 'api')
  assert.equal(turn.text, 'on the key')
  assert.match(run.switched?.reason ?? '', /no longer accepts .*426/)
  assert.equal((await db.getXaiSubscription(U2))?.status, 'active', 'not the account: nothing is marked used up')
})
await test('usage ran out mid-run → the API key finishes the SAME run, without the subscription’s encrypted items', async () => {
  const U2token = await xaiAccessToken(U2)
  on(
    (c) => c.url.endsWith('/responses') && c.auth === `Bearer ${U2token}`,
    () => json(403, { code: 'The caller does not have permission to execute the specified operation', error: 'You have either run out of available resources or do not have an active Grok subscription.' }),
  )
  let apiBody: Record<string, unknown> | null = null
  on(
    (c) => c.url.endsWith('/responses') && c.auth === `Bearer ${env.XAI_API_KEY}`,
    (c) => {
      apiCalls++
      apiBody = c.json
      return sse([{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'via api' }] }])
    },
  )
  const run: XaiRun = (await xaiRunFor(U2))!
  // Same run as the first request: it already holds the reasoning item the subscription minted.
  mintOpaque(run, firstOutput)
  const notices: string[] = []
  run.notify = (t) => notices.push(t)
  const input = [{ role: 'user', content: 'hi' }, ...firstOutput, { role: 'user', content: 'go on' }]
  const turn = await withXaiRun(run, () => runGrokTurn({ model: 'grok-4.3', instructions: 'x', input, tools: [] }))
  assert.equal(turn.via, 'api')
  assert.equal(turn.text, 'via api')
  assert.equal(run.mode, 'api')
  assert.equal(run.switched?.midRun, true)
  assert.equal(notices.length, 1)
  assert.match(notices[0], /run out of available resources.*continuing on the API key/)
  const sent = JSON.stringify(apiBody)
  assert.ok(!sent.includes('enc-by-subscription'), 'the subscription’s encrypted reasoning never reaches the API account')
  assert.ok(sent.includes('go on') && sent.includes('hello'), 'the conversation itself is kept')
  assert.ok((await db.getXaiSubscription(U2))?.exhausted_at, 'exhaustion recorded')
})
await test('the next run starts on the API key right away (no wasted refused request)', async () => {
  const before = calls.length
  const run = (await xaiRunFor(U2))!
  assert.equal(run.mode, 'api')
  assert.equal(run.switched?.midRun, false)
  const turn = await withXaiRun(run, () => runGrokTurn({ model: 'grok-4.3', instructions: 'x', input: [{ role: 'user', content: 'hi' }], tools: [] }))
  assert.equal(turn.via, 'api')
  assert.equal(calls.length - before, 1, 'one request, straight to the API key')
})
await test('with “continue on the API key” off, the run stops with xAI’s own reason', async () => {
  await db.setXaiFallback(U2, false)
  const run = (await xaiRunFor(U2))!
  assert.equal(run.mode, 'subscription', 'no fallback → the subscription is tried even after a recent exhaustion')
  await assert.rejects(
    withXaiRun(run, () => runGrokTurn({ model: 'grok-4.3', instructions: 'x', input: [{ role: 'user', content: 'hi' }], tools: [] })),
    (e: Error) => e instanceof XaiSubscriptionError && /run out of available resources/.test(e.message),
  )
  await db.setXaiFallback(U2, true)
})
await test('after a switch, if the API still refuses an opaque item, plain messages + tool I/O are resent', async () => {
  on(
    (c) => c.url.endsWith('/responses') && c.auth === `Bearer ${env.XAI_API_KEY}`,
    (c) => {
      const items = (c.json?.input as { type?: string }[]) ?? []
      if (items.some((it) => it.type === 'web_search_call')) return json(400, { error: 'Invalid encrypted content in input' })
      return sse([{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'plain ok' }] }])
    },
  )
  const run = (await xaiRunFor(U2))!
  run.mode = 'subscription'
  run.switched = null
  const U2token = await xaiAccessToken(U2)
  on(
    (c) => c.url.endsWith('/responses') && c.auth === `Bearer ${U2token}`,
    () => json(403, { error: 'You have run out of credits or need a Grok subscription.' }),
  )
  const opaque = { type: 'web_search_call', id: 'ws_1', action: { query: 'x' } }
  const turn = await withXaiRun(run, () =>
    runGrokTurn({ model: 'grok-4.3', instructions: 'x', input: [{ role: 'user', content: 'hi' }, opaque, { type: 'function_call_output', call_id: 'c1', output: '{}' }], tools: [] }),
  )
  assert.equal(turn.text, 'plain ok')
  const last = calls.at(-1)!.json!.input as { type?: string }[]
  assert.ok(!last.some((it) => it.type === 'web_search_call') && last.some((it) => it.type === 'function_call_output'))
})
await test('outside a run nothing changes: the API key, as before', async () => {
  const turn = await runGrokTurn({ model: 'grok-4.3', instructions: 'x', input: [{ role: 'user', content: 'hi' }], tools: [] })
  assert.equal(turn.via, 'api')
  assert.equal(calls.at(-1)!.auth, `Bearer ${env.XAI_API_KEY}`)
})

console.log('a user who is not the admin')
await test('no Grok plan connected: the AI is refused up front and the server’s API key is never used', async () => {
  assert.match((await aiBlockedReason(U3))!, /sign in with your Grok account, or add an xAI API key of your own/)
  assert.equal(await aiBlockedReason(U1), null)
  const run = (await xaiRunFor(U3))!
  assert.equal(run.ownOnly, true)
  assert.equal(run.fallbackToApi, false)
  const before = calls.length
  await assert.rejects(
    withXaiRun(run, () => runGrokTurn({ model: 'grok-4.3', instructions: 'x', input: [{ role: 'user', content: 'hi' }], tools: [] })),
    /Grok account is needed/,
  )
  assert.ok(!calls.slice(before).some((c) => c.auth === `Bearer ${env.XAI_API_KEY}`), 'the API key was used')
})
await test('an API key of their own instead of a Grok plan: their runs are paid by it, never by the server’s', async () => {
  const { __setXaiKey } = await import('../server/lib/keys')
  __setXaiKey(U3, 'xai-their-own-key-0000000000')
  try {
    assert.equal(await aiBlockedReason(U3), null)
    const run = (await xaiRunFor(U3))!
    assert.equal(run.mode, 'api')
    assert.equal(run.ownOnly, false)
    assert.equal(run.apiKey, 'xai-their-own-key-0000000000')
    const before = calls.length
    const turn = await withXaiRun(run, () => runGrokTurn({ model: 'grok-4.3', instructions: 'x', input: [{ role: 'user', content: 'hi' }], tools: [] }))
    assert.equal(turn.via, 'api')
    assert.ok(calls.slice(before).length > 0 && calls.slice(before).every((c) => c.auth === 'Bearer xai-their-own-key-0000000000'), 'another key was used')
  } finally {
    __setXaiKey(U3, null)
  }
  assert.match((await aiBlockedReason(U3))!, /Grok account/)
})
await test('their own plan answers; when its usage runs out the run stops — no switch to the API key, whatever the setting says', async () => {
  const MINE = jwt({ exp: inSecs(6 * 3600), n: 300 })
  await seed(U3, MINE, 'r-mine')
  await db.setXaiFallback(U3, true) // the stored switch is the admin's feature: it must not apply
  assert.equal(await aiBlockedReason(U3), null)
  on(
    (c) => c.url.endsWith('/responses') && c.auth === `Bearer ${MINE}`,
    () => sse([{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'mine' }] }]),
  )
  let run = (await xaiRunFor(U3))!
  assert.equal(run.fallbackToApi, false)
  const turn = await withXaiRun(run, () => runGrokTurn({ model: 'grok-4.3', instructions: 'x', input: [{ role: 'user', content: 'hi' }], tools: [] }))
  assert.equal(turn.via, 'subscription')
  assert.equal(run.tally.api.requests, 0)
  on(
    (c) => c.url.endsWith('/responses') && c.auth === `Bearer ${MINE}`,
    () => new Response(JSON.stringify({ error: 'You have run out of credits or need a Grok subscription.' }), { status: 403 }),
  )
  run = (await xaiRunFor(U3))!
  const before = calls.length
  await assert.rejects(
    withXaiRun(run, () => runGrokTurn({ model: 'grok-4.3', instructions: 'x', input: [{ role: 'user', content: 'hi' }], tools: [] })),
    /Your Grok subscription could not be used/,
  )
  assert.ok(!calls.slice(before).some((c) => c.auth === `Bearer ${env.XAI_API_KEY}`), 'the API key was used')
  // Right after: still their own plan or nothing.
  run = (await xaiRunFor(U3))!
  assert.equal(run.mode, 'subscription')
  assert.equal(run.ownOnly, true)
})

console.log(`\n${passed} passed${process.exitCode ? ', some FAILED' : ''}`)
await cleanup()
__setXaiFetch(null)
process.exit(process.exitCode ?? 0)
