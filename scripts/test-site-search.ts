/**
 * A site's search is read only the way a person searches it. Run: pnpm sitesearch:test
 *
 * google.com/search?q=… is never fetched by this server and never by a cookieless request from the user's
 * browser: it goes to that browser as a tab job (where the extension types into Google's own box — proven
 * end to end with a real Chromium and the extension in the session's harness, sitesteps/run.mjs), it is given
 * the longer time a search takes, and the agent is told it was searched in the user's browser. With no browser
 * connected it is not read at all. No request leaves the machine here: a mock device answers.
 */
process.env.XAI_API_KEY ||= 'scripted-in-tests'

import assert from 'node:assert/strict'
import http from 'node:http'
import { WebSocket } from 'ws'
import * as db from '../server/db'
import { pool } from '../server/lib/pg'
import { attachBrowserBridge } from '../server/lib/browser-bridge'
import { executeWebTool } from '../server/ai/web-tools'
import { siteSearchOf } from '../server/lib/site-search'

let passed = 0
async function test(name: string, fn: () => Promise<void> | void) {
  try {
    await fn()
    passed++
    console.log(`  ✓ ${name}`)
  } catch (e) {
    console.error(`  ✗ ${name}\n    ${e instanceof Error ? (e.stack ?? e.message) : e}`)
    process.exitCode = 1
  }
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

await db.initDb()
const stale = await db.getUserByUsernameRaw('test-sitesearch')
if (stale) await db.deleteUser(stale.id)
const user = await db.createUser({ username: 'test-sitesearch', password_hash: 'x', salt: 'x', role: 'user' })
const chat = await db.createChat('site search test', null, null, user.id)
const ctx = { userId: user.id, chatId: chat.id, rootChatId: chat.id }
// (each run searches words of its own: what was read is kept in the research cache, and a second run would be served from it)
const RUN = Date.now().toString(36)
const web = async (url: string) => (await executeWebTool('web_fetch', { url }, ctx as never)) as { output: Record<string, unknown>; event: { label?: string } }

console.log('which addresses are a search')
await test('Google results addresses (any Google domain), with words to search for — nothing else', () => {
  assert.deepEqual(siteSearchOf('https://www.google.com/search?q=AVGO+earnings&hl=tr&num=10'), { site: 'google', name: 'Google', words: 'AVGO earnings' })
  assert.equal(siteSearchOf('https://google.com.tr/search?q=broadcom')?.site, 'google')
  assert.equal(siteSearchOf('https://www.google.de/search?q=x')?.site, 'google')
  assert.equal(siteSearchOf('https://www.google.com/search?q=%20'), null, 'nothing to type')
  assert.equal(siteSearchOf('https://www.google.com/maps?q=x'), null)
  assert.equal(siteSearchOf('https://news.google.com/search?q=x'), null)
  assert.equal(siteSearchOf('https://www.google.evil.com/search?q=x'), null)
  assert.equal(siteSearchOf('https://example.com/search?q=x'), null)
})

console.log('no browser connected')
await test('a Google search is not read at all — not from this server — and the agent is told to use its own search', async () => {
  const r = await web(`https://www.google.com/search?q=no+browser+here+${RUN}`)
  assert.equal(r.output.ok, false)
  assert.match(String(r.output.error), /only through the user's own browser/)
  assert.match(String(r.output.error), /web_search/)
})

console.log('a browser connected')
const PORT = 8792
const server = http.createServer((_q, s) => (s.writeHead(404), s.end()))
attachBrowserBridge(server)
await new Promise<void>((r) => server.listen(PORT, '127.0.0.1', r))
const { token } = await db.createSession(user.id)
const jobs: { type: string; url: string; timeoutMs: number }[] = []
const device = new WebSocket(`ws://127.0.0.1:${PORT}/api/agent-bridge?token=${token}`)
const RESULTS = `<html><head><title>AVGO - Google Search</title></head><body><div id="search">${Array.from({ length: 6 }, (_, i) => `<div class="g"><a href="https://example${i}.com/"><h3>Result ${i + 1}: Broadcom fiscal Q4 date</h3></a><div>Broadcom reports after the close; analysts expect AI semiconductor revenue to lead. Snippet ${i + 1}.</div></div>`).join('')}</div></body></html>`
device.on('message', (d) => {
  const m = JSON.parse(String(d))
  if (m.type !== 'fetch' && m.type !== 'render') return
  jobs.push({ type: m.type, url: m.url, timeoutMs: m.timeoutMs })
  const google = /google\.com\/search/.test(m.url)
  device.send(JSON.stringify({ type: 'result', jobId: m.jobId, ok: true, status: 200, finalUrl: m.url.replace(/&hl=[^&]*|&num=[^&]*/g, ''), contentType: 'text/html; charset=utf-8', bodyB64: Buffer.from(RESULTS).toString('base64'), via: 'render', ...(google ? { steps: 'google', left: ['hl', 'num'] } : {}) }))
})
await new Promise<void>((r, j) => (device.on('open', () => r()), device.on('error', j)))
await sleep(250)

await test('a Google search goes to the browser as a tab job only (never a plain fetch), with the time a search takes', async () => {
  jobs.length = 0
  const r = await web(`https://www.google.com/search?q=AVGO+bilan%C3%A7o+tarihi+${RUN}&hl=tr&num=10`)
  assert.equal(r.output.ok, true, String(r.output.error))
  assert.deepEqual(jobs.map((j) => j.type), ['render'])
  assert.ok(jobs[0].timeoutMs >= 140_000, `waited ${jobs[0].timeoutMs} ms`)
  assert.match(String(r.output.markdown), /Result 6/)
})

await test('the agent is told it was searched in the user’s browser, and which settings of the address were left to theirs', async () => {
  const r = await web(`https://www.google.com/search?q=broadcom+guidance+${RUN}&hl=tr&num=10`)
  assert.match(String(r.output.searched), /typed into the site's search box \(google\)/)
  assert.match(String(r.output.searched), /hl, num/)
  assert.match(String(r.event.label), /searched in your browser/)
})

device.close()
server.close()
await pool.query(`DELETE FROM sessions WHERE user_id = $1`, [user.id])
await db.deleteUser(user.id)
console.log(`\n${passed} passed${process.exitCode ? ', some FAILED' : ''}`)
await pool.end()
process.exit(process.exitCode ?? 0)
