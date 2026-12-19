/**
 * The broker HTTP routes, per user: IBKR answers the admin alone (a non-admin can neither read it
 * nor start, stop or re-login the gateway), Robinhood answers each caller about their own link, and
 * an order can only be cancelled by the user it belongs to. (No network; real Postgres for order ids.)
 * Run: npx tsx scripts/test-broker-routes.ts
 */
import assert from 'node:assert/strict'
import { Hono } from 'hono'
import { initDb } from '../server/db'
import { pool } from '../server/lib/pg'
import { broker } from '../server/routes/broker'
import { __setIbkrUsers, ibkrAllowed } from '../server/lib/broker'
import { robinhoodOf } from '../server/lib/robinhood/broker'

const ADMIN = 'route-test-admin'
const ALICE = 'route-test-alice'
const BOB = 'route-test-bob'

const app = new Hono<{ Variables: { user: { id: string; role: string } | null } }>()
app.use('*', async (c, next) => {
  const id = c.req.header('x-user')
  c.set('user', id ? { id, role: id === ADMIN ? 'admin' : 'user' } : null)
  await next()
})
app.route('/broker', broker)
const call = (user: string, method: string, path: string, body?: unknown) =>
  app.request(`/broker${path}`, { method, headers: { 'x-user': user, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })

let passed = 0
async function test(name: string, fn: () => Promise<void>) {
  try {
    await fn()
    passed++
    console.log(`  ✓ ${name}`)
  } catch (e) {
    console.error(`  ✗ ${name}\n    ${e instanceof Error ? e.stack?.split('\n').slice(0, 4).join('\n    ') : e}`)
    process.exitCode = 1
  }
}

await initDb()
__setIbkrUsers([ADMIN])
console.log('Broker routes, per user')

await test('IBKR is refused to everyone but the admin — reading it and every gateway action', async () => {
  for (const [method, path, body] of [
    ['GET', '/status'],
    ['GET', '/snapshot'],
    ['GET', '/stream'],
    ['PUT', '/credentials', { username: 'x', password: 'y', mode: 'paper' }],
    ['DELETE', '/credentials'],
    ['POST', '/gateway/start'],
    ['POST', '/gateway/stop'],
    ['POST', '/orders', { symbol: 'ABC', action: 'BUY', quantity: 1, orderType: 'MKT' }],
  ] as [string, string, unknown?][]) {
    const r = await call(BOB, method, path, body)
    assert.equal(r.status, 403, `${method} ${path} → ${r.status}`)
  }
  // Naming Robinhood in the query opens nothing that acts on IBKR: the login and the gateway stay shut.
  for (const [method, path, body] of [
    ['PUT', '/credentials?broker=robinhood', { username: 'x', password: 'y', mode: 'paper' }],
    ['DELETE', '/credentials?broker=robinhood'],
    ['POST', '/gateway/start?broker=robinhood'],
    ['POST', '/gateway/stop?broker=robinhood'],
    ['DELETE', '/orders?broker=robinhood'],
    ['POST', '/anything?broker=robinhood'],
  ] as [string, string, unknown?][]) {
    const r = await call(BOB, method, path, body)
    assert.equal(r.status, 403, `${method} ${path} → ${r.status}`)
  }
})

await test('Robinhood answers each caller about their own link only', async () => {
  const r = await call(BOB, 'GET', '/snapshot?broker=robinhood')
  assert.equal(r.status, 200)
  const snap = (await r.json()) as { status: { broker: string; connection: string; accounts: string[] }; positions: unknown[]; orders: unknown[] }
  assert.equal(snap.status.broker, 'robinhood')
  assert.equal(snap.status.connection, 'disconnected')
  assert.deepEqual([snap.status.accounts, snap.positions, snap.orders], [[], [], []])
  const o = await call(BOB, 'POST', '/orders?broker=robinhood', { symbol: 'ABC', action: 'BUY', quantity: 1, orderType: 'MKT' })
  assert.equal(o.status, 400) // his own book is not connected: nothing is placed anywhere
})

await test('an order is cancelled only by its owner: another user’s id is “not found”, an IBKR id too', async () => {
  const id = await robinhoodOf(ALICE).allocateOrderIds(1)
  assert.equal((await call(BOB, 'DELETE', `/orders/${id}`)).status, 404)
  assert.equal((await call(BOB, 'DELETE', '/orders/17')).status, 404)
  assert.equal((await call(BOB, 'DELETE', '/orders/abc')).status, 404)
  // The owner reaches her own book (which holds no such order yet → her book's own error, not a 404).
  assert.notEqual((await call(ALICE, 'DELETE', `/orders/${id}`)).status, 404)
})

await test('IBKR is one person’s: with a login stored, only that admin has it — another admin does not', () => {
  assert.deepEqual(ibkrAllowed(['a', 'b', 'c'], null), ['a', 'b', 'c']) // nothing stored yet: any admin may set it up
  assert.deepEqual(ibkrAllowed(['a', 'b', 'c'], 'b'), ['b'])
  assert.deepEqual(ibkrAllowed(['a', 'b'], 'someone-who-is-not-an-admin'), []) // a login left by a former admin opens it to nobody
})

console.log(`\n${passed} passed${process.exitCode ? ', some FAILED' : ''}`)
await pool.end()
process.exit(process.exitCode ?? 0)
