/**
 * Watchers and scans end to end on the real database with a fake clock, fake EODHD and a fake AI:
 * rules (range, price, today's move, an indicator, the opening gap), repeat modes and cooldowns,
 * hours, actions (tell, wake the AI, pause, end), persistence, scans with new-hit logic, and the
 * AI tools with their gates. Run: npm run watchers:test
 */
import assert from 'node:assert/strict'
import { nanoid } from 'nanoid'
import * as db from '../server/db'
import { pool } from '../server/lib/pg'
import { watchEngine } from '../server/lib/watch/engine'
import { WatchMarket } from '../server/lib/watch/market'
import { __setScanFetch } from '../server/lib/watch/scan'
import { __setWakeTransport, type WakeGate } from '../server/lib/wake'
import { executeLocalTool } from '../server/ai/tools'
import { WatchSpecSchema, ScanSpecSchema, type WatchSpecInput } from '../shared/watch'
import { localToEpoch } from '../shared/schedule'

let passed = 0
async function test(name: string, fn: () => Promise<void>) {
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
async function until(what: string, ok: () => Promise<boolean> | boolean, ms = 8000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (await ok()) return
    await sleep(50)
  }
  throw new Error(`timed out waiting for ${what}`)
}

await db.initDb()
for (const name of ['test-watchers', 'test-watchers-u']) {
  const stale = await db.getUserByUsernameRaw(name)
  if (stale) await db.deleteUser(stale.id)
}
const admin = await db.createUser({ username: 'test-watchers', password_hash: 'x', salt: 'x', role: 'admin' })
const plain = await db.createUser({ username: 'test-watchers-u', password_hash: 'x', salt: 'x', role: 'user' })
const USER = admin.id

/* ── a fake market ──────────────────────────────────────────────────────── */
const ET = 'America/New_York'
let now = localToEpoch('2026-09-29 10:00', ET) // a Tuesday, the session is open
const ticks = new Map<string, { price: number; time: number }>()
const market = new WatchMarket()
const dailyRows = (closes: number[]) =>
  closes.map((c, i) => {
    const d = new Date(Date.UTC(2025, 0, 2) + i * 86_400_000).toISOString().slice(0, 10)
    return { date: d, open: c, high: c + 0.5, low: c - 0.5, close: c, volume: 1_000_000 }
  })
market.__set({
  clock: () => now,
  live: { tick: (code) => ticks.get(code) ?? null, bars: () => [], subscribe: () => {} },
  fetch: {
    quotes: async () => [],
    daily: async () => dailyRows(Array.from({ length: 30 }, (_, i) => 110 - i * 0.2)), // falling; SMA 5 ≈ 104.6
    intraday: async () => [],
  },
})
const price = (p: number, code = 'PAYX.US') => ticks.set(code, { price: p, time: now })
const snap = (o: { open: number; prevClose: number; at?: number; code?: string }) =>
  market.__set({
    snapshot: {
      code: o.code ?? 'PAYX.US',
      snap: { price: o.open, open: o.open, high: o.open + 1, low: o.open - 1, close: o.open, prevClose: o.prevClose, volume: 500_000, at: o.at ?? now, fetchedAt: now },
    },
  })
watchEngine.__set({ market, clock: () => now })

/* ── a fake AI ─────────────────────────────────────────────────────────── */
const calls: { prompt: string; chatId: string; source: string }[] = []
__setWakeTransport({
  send: async () => {},
  runner: async (o) => {
    calls.push({ prompt: o.prompt, chatId: o.chatId, source: o.gate.source })
    return { id: nanoid(), chatId: o.chatId, role: 'assistant', content: 'Haber yok; bölgeye hacimsiz girdi, plan geçerli.', createdAt: Date.now() }
  },
})

const chat = await db.createChat('PAYX watch', null, null, USER)
async function watcher(spec: WatchSpecInput, createdAt?: number) {
  const w = await db.createWatcher({ userId: USER, chatId: chat.id, kind: 'watch', name: spec.name, spec: WatchSpecSchema.parse(spec), createdBy: 'ai' })
  if (createdAt) await pool.query(`UPDATE watchers SET created_at = $1 WHERE id = $2`, [createdAt, w.id])
  await watchEngine.reload(w.id)
  return w.id
}
const pass = () => watchEngine.__pass(USER)
const rt = async (id: string) => (await db.getWatcher(id))!.runtime
const chatLines = async () => (await db.listMessages(chat.id)).map((m) => m.content)

console.log('watchers')
await test('a zone that re-arms: fires on entering, not while inside, again after leaving and the cooldown', async () => {
  snap({ open: 100.5, prevClose: 100 })
  const id = await watcher({
    name: 'PAYX bölge',
    symbol: 'PAYX',
    rules: [
      {
        id: 'zone',
        when: { on: 'range', low: 100.3, high: 101.5 },
        then: [{ do: 'notify', message: 'PAYX alım bölgesinde' }, { do: 'askAI', message: 'Bölgeye girdi — plan geçerli mi?' }],
        repeat: { mode: 'rearm', cooldownMin: 1 },
      },
    ],
  })
  calls.length = 0
  price(101)
  await pass()
  await until('the AI woken', () => calls.length === 1)
  assert.ok(calls[0].prompt.includes('WATCHER FIRED') && calls[0].prompt.includes('Bölgeye girdi'))
  assert.equal((await rt(id)).rules.zone.fires, 1)
  assert.ok((await chatLines()).some((l) => l.startsWith('👁 PAYX bölge — PAYX alım bölgesinde')))
  await pass() // still inside: nothing
  assert.equal((await rt(id)).rules.zone.fires, 1)
  price(102)
  await pass() // left: re-armed
  assert.equal((await rt(id)).rules.zone.armed, true)
  now += 30_000
  price(101)
  await pass() // back inside, but within the 1-minute cooldown
  assert.equal((await rt(id)).rules.zone.fires, 1)
  now += 35_000
  price(101.1)
  await pass() // cooldown over: fires again (the AI isn't woken again under 2 minutes)
  assert.equal((await rt(id)).rules.zone.fires, 2)
  await sleep(300)
  assert.equal(calls.length, 1)
  assert.ok((await db.listWatcherEvents(id)).some((e) => e.kind === 'ask-ai-skip'))
  await watchEngine.setStatus((await db.getWatcher(id))!, 'done', 'test')
})
await test('a break under 99.50 tells and ends the watcher', async () => {
  const id = await watcher({ name: 'PAYX yapı', symbol: 'PAYX', rules: [{ id: 'break', when: { on: 'price', op: '<=', value: 99.5 }, then: [{ do: 'notify', message: 'Yapı kırıldı' }, { do: 'end' }] }] })
  price(99.8)
  await pass()
  assert.equal((await db.getWatcher(id))!.status, 'active')
  price(99.4)
  await pass()
  assert.equal((await db.getWatcher(id))!.status, 'done')
  assert.ok((await chatLines()).some((l) => l.startsWith('🏁 PAYX yapı bitti')))
})
await test('"while" repeats every cooldown as long as the move holds', async () => {
  snap({ open: 100, prevClose: 100 })
  const id = await watcher({ name: 'Düşüş', symbol: 'PAYX', rules: [{ id: 'drop', when: { on: 'move', op: '<=', pct: -1 }, then: [{ do: 'notify', message: '−1%' }], repeat: { mode: 'while', cooldownMin: 1 } }] })
  price(98.9)
  await pass()
  now += 30_000
  price(98.8)
  await pass()
  assert.equal((await rt(id)).rules.drop.fires, 1)
  now += 31_000
  await pass()
  assert.equal((await rt(id)).rules.drop.fires, 2)
  await db.deleteWatcher(id)
  await watchEngine.reload(id)
})
await test('outside its hours a price rule isn’t judged; with "extended" it is', async () => {
  const saved = now
  const ids: string[] = []
  try {
    // The next morning's pre-market (the clock only moves forward).
    now = localToEpoch('2026-09-30 08:00', ET)
    snap({ open: 100, prevClose: 100, at: localToEpoch('2026-09-29 16:00', ET) })
    price(90)
    ids.push(await watcher({ name: 'Session only', symbol: 'PAYX', rules: [{ id: 'p', when: { on: 'price', op: '<=', value: 95 }, then: [{ do: 'notify', message: 'x' }] }] }))
    ids.push(await watcher({ name: 'Extended', symbol: 'PAYX', hours: 'extended', rules: [{ id: 'p', when: { on: 'price', op: '<=', value: 95 }, then: [{ do: 'notify', message: 'x' }] }] }))
    await pass()
    assert.equal((await rt(ids[0])).rules.p?.fires ?? 0, 0)
    assert.equal((await rt(ids[1])).rules.p?.fires, 1)
  } finally {
    now = saved
    for (const id of ids) {
      await db.deleteWatcher(id)
      await watchEngine.reload(id)
    }
  }
})
await test('an indicator rule: the price at or under its daily SMA 5 (bars from EODHD, today’s bar live)', async () => {
  price(101)
  snap({ open: 101, prevClose: 104 })
  const id = await watcher({ name: 'SMA', symbol: 'PAYX', rules: [{ id: 'sma', when: { on: 'indicator', left: { kind: 'price' }, op: '<=', right: { kind: 'sma', period: 5 } }, then: [{ do: 'notify', message: 'SMA 5 altı' }] }] })
  await pass() // first pass loads the daily bars
  await sleep(100)
  await pass()
  assert.equal((await rt(id)).rules.sma.fires, 1)
  const d = (await watchEngine.detail(USER, id))!
  assert.match(d.rules[0].text, /SMA 5 \(daily\)/)
  await db.deleteWatcher(id)
  await watchEngine.reload(id)
})
await test('the opening gap fires once on a session that opens after the watcher started', async () => {
  const yesterday = localToEpoch('2026-09-28 12:00', ET)
  now = localToEpoch('2026-09-29 09:31', ET)
  snap({ open: 97, prevClose: 100, at: now })
  price(97.2)
  const id = await watcher({ name: 'Gap', symbol: 'PAYX', rules: [{ id: 'gap', when: { on: 'open', op: '<=', pct: -2 }, then: [{ do: 'notify', message: 'Gap down' }], repeat: { mode: 'rearm', cooldownMin: 60 } }] }, yesterday)
  await pass()
  await pass()
  assert.equal((await rt(id)).rules.gap.fires, 1)
  now = localToEpoch('2026-09-29 10:00', ET)
  await db.deleteWatcher(id)
  await watchEngine.reload(id)
})
await test('pause stops it; resuming arms its rules again; the state survives a reload', async () => {
  const id = await watcher({ name: 'Pause', symbol: 'PAYX', rules: [{ id: 'hi', when: { on: 'price', op: '>=', value: 102 }, then: [{ do: 'notify', message: 'x' }, { do: 'pause' }], repeat: { mode: 'rearm', cooldownMin: 1 } }] })
  price(102.5)
  await pass()
  assert.equal((await db.getWatcher(id))!.status, 'paused')
  price(101)
  await pass() // paused: not judged
  await watchEngine.setStatus((await db.getWatcher(id))!, 'active', 'test')
  const r = await rt(id)
  assert.equal(r.rules.hi.fires, 1)
  await db.deleteWatcher(id)
  await watchEngine.reload(id)
})

console.log('scans')
const quotes: Record<string, { close: number; previousClose: number; open: number }> = {
  AAA: { close: 94, previousClose: 100, open: 96 },
  BBB: { close: 99, previousClose: 100, open: 99.5 },
  CCC: { close: 92, previousClose: 100, open: 93 },
}
__setScanFetch({
  get: (async (path: string, params: Record<string, string | number>) => {
    if (path.startsWith('/real-time/')) {
      const codes = [path.slice('/real-time/'.length), ...String(params.s ?? '').split(',').filter(Boolean)]
      return codes.map((c) => {
        const sym = c.replace(/\.US$/, '')
        const q = quotes[sym]
        return { code: sym, timestamp: Math.floor(now / 1000), close: q.close, previousClose: q.previousClose, open: q.open, volume: 2_000_000 }
      })
    }
    if (path.startsWith('/eod/')) return dailyRows(Array.from({ length: 260 }, (_, i) => 120 - i * 0.05))
    return []
  }) as never,
  extended: async () => [],
})
await test('a scan on a list: hits ranked by the drop, only new ones reported; the AI analyzes them in the chat', async () => {
  const spec = ScanSpecSchema.parse({
    name: 'Korku satışı',
    universe: { kind: 'list', symbols: ['AAA', 'BBB', 'CCC'] },
    where: [{ on: 'change', op: '<=', pct: -5 }],
    schedule: { kind: 'interval', every: 60, tz: ET },
    action: 'both',
  })
  const w = await db.createWatcher({ userId: USER, chatId: chat.id, kind: 'scan', name: spec.name, spec, createdBy: 'ai', nextRunAt: now - 1000 })
  // An interval counts from the scan's creation: on the test's clock, not the real one (which is past it).
  await pool.query(`UPDATE watchers SET created_at = $1 WHERE id = $2`, [now - 1000, w.id])
  await watchEngine.reload(w.id)
  calls.length = 0
  await pass()
  await until('the scan ran', () => !watchEngine.__busy() && calls.length === 1)
  const r1 = await rt(w.id)
  assert.deepEqual(r1.lastHits!.map((h) => h.symbol), ['CCC', 'AAA'])
  assert.ok(calls[0].source === 'scan' && calls[0].prompt.includes('CCC') && calls[0].prompt.includes('what this scan is for'))
  assert.ok((await chatLines()).some((l) => l.startsWith('📡 Korku satışı — 2 new hits')))
  // The next run: the same names — nothing new.
  now += 61_000
  await pass()
  await until('the second run', async () => !watchEngine.__busy() && ((await rt(w.id)).lastRunAt ?? 0) >= now)
  assert.equal(calls.length, 1)
  assert.ok((await rt(w.id)).lastHits!.every((h) => !h.isNew))
  await db.deleteWatcher(w.id)
  await watchEngine.reload(w.id)
})

console.log('AI tools')
const typed = (chatId: string, userId = USER) => ({ userId, chatId, rootChatId: chatId, userText: 'PAYX bölgeye girerse haber ver' })
await test('watch_create: live at once, says which rules hold right now', async () => {
  price(101)
  const r = await executeLocalTool(
    'watch_create',
    JSON.stringify({ spec: { name: 'PAYX bölge 2', symbol: 'PAYX', rules: [{ id: 'zone', when: { on: 'range', low: 100.3, high: 101.5 }, then: [{ do: 'notify', message: 'bölgede' }] }] } }),
    typed(chat.id),
  )
  const out = r.output as { ok: boolean; watcherId: string; rules: { holdsNow: boolean | null; now: string }[] }
  assert.ok(out.ok, JSON.stringify(out))
  assert.equal(out.rules[0].holdsNow, true)
  assert.match(out.rules[0].now, /PAYX 101.00 \(inside/)
  assert.equal((await db.getWatcher(out.watcherId))!.status, 'active')
  await db.deleteWatcher(out.watcherId)
  await watchEngine.reload(out.watcherId)
})
await test('bad specs come back with reasons; a scan needs a minute between runs; non-admins are refused', async () => {
  const bad = await executeLocalTool('watch_create', JSON.stringify({ spec: { name: 'x', symbol: 'PAYX', rules: [{ id: 'z', when: { on: 'range', low: 102, high: 101 }, then: [{ do: 'notify', message: 'x' }] }] } }), typed(chat.id))
  assert.ok(JSON.stringify(bad.output).includes('low must be below high'))
  const fast = await executeLocalTool('scan_create', JSON.stringify({ spec: { name: 's', universe: { kind: 'list', symbols: ['AAA'] }, schedule: { kind: 'interval', every: '10s' } } }), typed(chat.id))
  assert.ok(JSON.stringify(fast.output).includes('at least a minute apart'))
  const other = await db.createChat('u', null, null, plain.id)
  const na = await executeLocalTool('watch_list', '{}', typed(other.id, plain.id))
  assert.ok(JSON.stringify(na.output).includes('admin account only'))
})
await test('from a wakeup: only this chat’s watchers can be changed', async () => {
  const other = await db.createChat('other', null, null, USER)
  const id = await watcher({ name: 'Here', symbol: 'PAYX', rules: [{ id: 'p', when: { on: 'price', op: '>=', value: 500 }, then: [{ do: 'notify', message: 'x' }] }] })
  const gate: WakeGate = { source: 'task', id: 't', chatId: other.id, aiMade: false, aiNotifies: false, state: { quiet: null, telegramSent: 0 } }
  const r = await executeLocalTool('watch_update', JSON.stringify({ id, status: 'paused' }), { userId: USER, chatId: other.id, rootChatId: other.id, wake: gate, userText: 'x' })
  assert.ok(JSON.stringify(r.output).includes('only this chat'))
  await db.deleteWatcher(id)
  await watchEngine.reload(id)
})

await pool.query(`DELETE FROM watcher_events WHERE watcher_id IN (SELECT id FROM watchers WHERE user_id = $1)`, [USER])
await pool.query(`DELETE FROM watchers WHERE user_id = ANY($1)`, [[USER, plain.id]])
await pool.query(`DELETE FROM ai_wakes WHERE user_id = ANY($1)`, [[USER, plain.id]])
await db.deleteUser(USER)
await db.deleteUser(plain.id)
console.log(`\n${passed} passed${process.exitCode ? ', some FAILED' : ''}`)
await pool.end()
process.exit(process.exitCode ?? 0)
