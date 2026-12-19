/**
 * Browser-bridge test: a mock WS client (stands in for the userscript) connects,
 * receives fetch jobs, and returns canned content — proving delegateFetch routes a
 * fetch through "the user's browser", the SSRF guard still blocks private URLs even
 * on this path, and missing/foreign browsers fall through (noBrowser).
 *
 *   pnpm exec tsx scripts/test-browser-bridge.ts
 */
import http from 'node:http'
import { WebSocket } from 'ws'
import { attachBrowserBridge, delegateFetch, hasBrowser, connectedDeviceIds } from '../server/lib/browser-bridge'
import { getUserByUsernameRaw, createSession, deleteSession, createBridgeToken, deleteBridgeToken } from '../server/db'
import { pool } from '../server/lib/pg'

let pass = 0
let fail = 0
const ok = (n: string, c: boolean, d = '') => {
  if (c) { pass++; console.log(`  ✓ ${n}`) } else { fail++; console.log(`  ✗ ${n}${d ? ` — ${d}` : ''}`) }
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

const PORT = 8791
const CANNED = '<html><head><title>Canned Page</title></head><body><h1>hello from the browser</h1></body></html>'

async function main() {
  const user = await getUserByUsernameRaw(process.env.TEST_USER ?? 'admin')
  if (!user) throw new Error('set TEST_USER to an existing username to test with')
  const { token } = await createSession(user.id)

  const server = http.createServer((_req, res) => {
    res.writeHead(404)
    res.end()
  })
  attachBrowserBridge(server)
  await new Promise<void>((r) => server.listen(PORT, '127.0.0.1', r))

  // Mock userscript: connect, answer fetch jobs with canned bytes.
  const client = new WebSocket(`ws://127.0.0.1:${PORT}/api/agent-bridge?token=${token}`)
  let sawJob = false
  client.on('message', (data) => {
    const msg = JSON.parse(data.toString())
    if (msg.type === 'fetch') {
      sawJob = true
      client.send(JSON.stringify({
        type: 'result', jobId: msg.jobId, ok: true, status: 200,
        finalUrl: msg.url, contentType: 'text/html; charset=utf-8',
        bodyB64: Buffer.from(CANNED, 'utf8').toString('base64'),
      }))
    }
  })
  await new Promise<void>((r, j) => { client.on('open', () => r()); client.on('error', j) })
  await sleep(200) // let the server authenticate + register

  console.log('\n── bridge routing ──')
  ok('browser registered for user', hasBrowser(user.id))
  {
    const r = await delegateFetch(user.id, 'https://example.com/')
    ok('delegateFetch returns the browser-fetched bytes', r.ok && r.buffer.toString('utf8').includes('hello from the browser'),
      r.error || `ok=${r.ok}`)
    ok('the userscript actually received the job', sawJob)
  }

  console.log('\n── SSRF guard still applies on the browser path ──')
  {
    const r = await delegateFetch(user.id, 'http://127.0.0.1/')
    ok('private URL (loopback) refused before reaching the browser', !r.ok && /private|reserved|blocked|refused/i.test(r.error || ''), r.error)
  }
  {
    const r = await delegateFetch(user.id, 'http://192.168.1.1/admin')
    ok('LAN URL refused', !r.ok && /private|reserved|blocked|refused/i.test(r.error || ''), r.error)
  }
  {
    const r = await delegateFetch(user.id, 'http://169.254.169.254/latest/meta-data/')
    ok('cloud-metadata refused', !r.ok && /private|blocked|refused/i.test(r.error || ''), r.error)
  }

  console.log('\n── fallback when no browser ──')
  {
    const r = await delegateFetch('nonexistent-user-id', 'https://example.com/')
    ok('unknown user → noBrowser (caller falls back to server)', !!r.noBrowser)
  }

  console.log('\n── device-token pairing (the extension auth) ──')
  // Simulate the cross-device scenario: a "Home mini-PC" pairs with a DEVICE TOKEN
  // (independent of any site session) and answers fetches; a request triggered from
  // anywhere (phone, scheduled task) routes to it. Close the earlier session socket
  // so the mini-PC is the only connected device.
  client.close()
  await sleep(200)
  const dev = await createBridgeToken(user.id, 'Home mini-PC')
  const miniPc = new WebSocket(`ws://127.0.0.1:${PORT}/api/agent-bridge?token=${dev.token}`)
  let miniSawJob = false
  miniPc.on('message', (data) => {
    const m = JSON.parse(data.toString())
    if (m.type === 'fetch') {
      miniSawJob = true
      miniPc.send(JSON.stringify({
        type: 'result', jobId: m.jobId, ok: true, status: 200, finalUrl: m.url,
        contentType: 'text/html', bodyB64: Buffer.from('<title>From the mini-PC</title>', 'utf8').toString('base64'),
      }))
    }
  })
  await new Promise<void>((r, j) => { miniPc.on('open', () => r()); miniPc.on('error', j) })
  await sleep(200)

  ok('device token authenticates the extension', connectedDeviceIds(user.id).has(dev.id))
  {
    const r = await delegateFetch(user.id, 'https://example.com/')
    ok('request routes to the paired device (cross-device fetch)', r.ok && r.buffer.toString('utf8').includes('mini-PC'), r.error)
    ok('the paired device received the job', miniSawJob)
  }

  console.log('\n── revoke ──')
  await deleteBridgeToken(user.id, dev.id)
  miniPc.close()
  await sleep(150)
  {
    // a fresh connection with the revoked token must be rejected
    const reconnect = new WebSocket(`ws://127.0.0.1:${PORT}/api/agent-bridge?token=${dev.token}`)
    const closed = await new Promise<boolean>((resolve) => {
      reconnect.on('open', () => { setTimeout(() => resolve(false), 600) })
      reconnect.on('close', () => resolve(true))
      reconnect.on('error', () => resolve(true))
    })
    ok('revoked token is rejected on reconnect', closed)
    try { reconnect.close() } catch { /* */ }
  }

  // cleanup
  await new Promise<void>((r) => server.close(() => r()))
  await deleteSession(token)
  await pool.end()

  console.log(`\n${fail === 0 ? '✅ ALL PASS' : '❌ FAILURES'} — ${pass} passed, ${fail} failed`)
  process.exit(fail === 0 ? 0 : 1)
}

main().catch((e) => { console.error('harness error:', e); process.exit(1) })
