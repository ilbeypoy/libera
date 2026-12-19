/**
 * Long-term memory rules and the measured context meter. Run: npm run memctx:test
 *  - memory: positions / watchlist / one trade's plan / long texts are refused with where they belong;
 *    two writes an answer at most; a real preference is saved;
 *  - notes on stocks: a stance on a stock becomes a note on it (not memory), a newer one replaces it, and a note
 *    ends by what happens — the position closed (only when the accounts that held it could be read), its date
 *    passed — and is never in the memory every conversation reads;
 *  - context: the measured prompt is split by each part's share; the answer joins the conversation;
 *    a compaction keeps the fixed parts; compaction triggers on the measurement (fallback: estimate).
 */
import assert from 'node:assert/strict'
import * as db from '../server/db'
import { pool } from '../server/lib/pg'
import { executeLocalTool } from '../server/ai/tools'
import { readVerdict } from '../server/ai/memory-judge'
import { notesText, settleNotes } from '../server/lib/notes'
import { renderMemory } from '../server/ai/system-prompt'
import type { PortfolioLive } from '../shared/portfolio'
import { __setGrokScript } from '../server/ai/xai'
import { shouldCompact } from '../server/ai/compact'
import { approxTokens, compactLimit, compactedContext, estimateContextTokens, measuredContext, tokensText } from '../shared/compaction'
import { MODELS } from '../shared/models'
import type { ChatMessage } from '../shared/types'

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

await db.initDb()
const stale = await db.getUserByUsernameRaw('test-memctx')
if (stale) await db.deleteUser(stale.id)
const user = await db.createUser({ username: 'test-memctx', password_hash: 'x', salt: 'x', role: 'user' })
const chat = await db.createChat('mem test', null, null, user.id)
const ctx = (userText = 'Bundan sonra cevapları hep Türkçe yaz; düşük risk benim kuralım, unutma.') => ({ userId: user.id, chatId: chat.id, rootChatId: chat.id, userText, memoryBudget: { left: 2 }, notesBudget: { left: 6 } })
const call = async (args: Record<string, unknown>, c = ctx()) => (await executeLocalTool('remember', JSON.stringify(args), c)).output as { ok: boolean; error?: string; noted?: string; holds?: string; replaced?: string }

console.log('memory')
const judged: string[] = []
__setGrokScript(async (req) => {
  const told = JSON.stringify(req.input)
  judged.push(told)
  const text = told.includes('MSFT') ? 'NOTE MSFT next: a stance on this stock' : told.includes('kısa vade') ? 'NOTE AVGO next: a new stance on this stock' : told.includes('uzun vade tutacağız') ? 'NOTE AVGO held: their stance on a holding' : told.includes('9 Aralık bilançosuna kadar') ? 'NOTE NVDA 2026-12-09: a stance with its own end' : 'SAVE: asked to keep it'
  return { text, functionCalls: [], serverToolCalls: [], citations: [], usage: { input: 10, output: 5, cached: 0, costUsd: 0 }, output: [], via: 'api' }
})
await test('a position, a watchlist symbol, a trade plan and a long text are refused — with where they go', async () => {
  const pos = await call({ kind: 'portfolio', label: 'position:GOOGL', value: '2.2 shares' })
  assert.equal(pos.ok, false)
  assert.match(pos.error!, /portfolio/)
  const pos2 = await call({ kind: 'fact', label: 'position:AMZN', value: '1.5 shares' })
  assert.equal(pos2.ok, false)
  const wl = await call({ kind: 'watchlist', label: 'watchlist:NVDA', value: 'NVDA' })
  assert.match(wl.error!, /watchlist/)
  const plan = await call({ kind: 'preference', label: 'trade:PAYX', value: 'entry 101, SL 98.5, TP 104.2' })
  assert.match(plan.error!, /worker card/)
  const long = await call({ kind: 'fact', label: 'fact:analysis', value: 'x'.repeat(700) })
  assert.match(long.error!, /one or two sentences/)
  assert.equal((await db.listMemory(user.id, 'global')).length, 0)
})
await test('a real preference is saved; at most two writes an answer', async () => {
  const c = ctx()
  assert.equal((await call({ kind: 'preference', label: 'preference:language', value: 'Answers in Turkish.' }, c)).ok, true)
  assert.equal((await call({ kind: 'preference', label: 'preference:risk', value: 'Low risk, predictable gains.' }, c)).ok, true)
  const third = await call({ kind: 'fact', label: 'fact:city', value: 'Lives in Turkey.' }, c)
  assert.equal(third.ok, false)
  assert.match(third.error!, /at most 2/)
  assert.equal((await db.listMemory(user.id, 'global')).length, 2)
})

await test('every entry is judged before it is written, with the person\'s own message in front of the judge', async () => {
  judged.length = 0
  const job = await call({ kind: 'fact', label: 'job:avgo_close_plan', value: 'Stop $349.' })
  assert.equal(job.ok, false, 'an agent\'s job plan is not memory')
  assert.match(job.error!, /worker card/)
  assert.equal(judged.length, 1, 'read by the judge first (a stance under such a label becomes a note)')
})

console.log('notes on stocks')
await test('the judge\'s line is read: NOTE with the stock and how long, SAVE, DON\'T; anything else is DON\'T', () => {
  assert.deepEqual(readVerdict('NOTE AVGO held: their stance'), { save: false, note: { about: 'AVGO', until: 'held', untilAt: null }, why: 'their stance' })
  const d = readVerdict('NOTE $nvda.us 2026-12-09: until earnings')
  assert.equal(d.note?.about, 'NVDA')
  assert.equal(d.note?.until, 'date')
  assert.equal(new Date(d.note!.untilAt!).toISOString().slice(0, 10), '2026-12-10', 'holds through the 9th in New York')
  assert.equal(readVerdict('NOTE MSFT next: no position yet').note?.until, 'next')
  assert.equal(readVerdict('SAVE: asked').save, true)
  assert.equal(readVerdict("DON'T: matter at hand").save, false)
  const odd = readVerdict('I think this is fine')
  assert.equal(odd.save, false)
  assert.equal(odd.note, undefined)
})
await test('"we\'ll hold these long term, no in-and-out" → a note on the stock, not memory; it is not in what every conversation reads', async () => {
  const said = ctx('9 Aralık sabahına alarm kur, unuturum. Bunu daha uzun vade tutacağız bu hisseleri elimizdekiler. Şu an gir çık yapmayacağız.')
  const before = (await db.listMemory(user.id, 'global')).filter((m) => m.kind !== 'note').length
  const r = await call({ kind: 'fact', label: 'job:avgo_close_plan', about: 'avgo', value: 'Uzun vade tutulacak; gir-çık yok, çok değişken bir durum olmadıkça işlem yok.' }, said)
  assert.equal(r.ok, true)
  assert.equal(r.noted, 'AVGO')
  // the test user holds nothing: "while held" means nothing here, so it holds until something new is said
  assert.match(r.holds!, /something new/)
  const all = await db.listMemory(user.id, 'global')
  assert.equal(all.filter((m) => m.kind !== 'note').length, before, 'long-term memory is unchanged')
  const notes = all.filter((m) => m.kind === 'note')
  assert.equal(notes.length, 1)
  assert.equal(notes[0].about, 'AVGO')
  assert.ok(!renderMemory(all).includes('gir-çık'), 'never in the memory every conversation reads')
})
await test('something new about the stock replaces the note; the old one is kept as ended, with why', async () => {
  const r = await call({ kind: 'fact', label: 'note', about: 'AVGO', value: 'Kısa vade için alındı; hedef $380, tutmazsa çık.' }, ctx('Sattım, şimdi kısa vade için tekrar aldım.'))
  assert.equal(r.ok, true)
  assert.match(r.replaced!, /Uzun vade/)
  const notes = (await db.listNotes(user.id))
  assert.equal(notes.filter((n) => n.endedAt == null).length, 1)
  const ended = notes.find((n) => n.endedAt != null)!
  assert.equal(ended.endedWhy, 'replaced')
  assert.match(String(ended.value), /Uzun vade/)
})
await test('two notes on the same stock written at once: one holds, the other is ended as replaced', async () => {
  const say = (v: string) => call({ kind: 'fact', label: 'note', about: 'MSFT', value: v }, ctx('MSFT için kısa vade düşünüyorum.'))
  const [a, b] = await Promise.all([say('MSFT kısa vade, hedef 520.'), say('MSFT kısa vade, stop 480.')])
  assert.equal(a.ok && b.ok, true)
  const msft = (await db.listNotes(user.id)).filter((n) => n.about === 'MSFT')
  assert.equal(msft.filter((n) => n.endedAt == null).length, 1)
  assert.equal(msft.filter((n) => n.endedWhy === 'replaced').length, 1)
})
await test('a note ends when the position is closed — but not because a broker did not answer', async () => {
  const held: PortfolioLive = {
    accounts: [{ id: 'ib:1234' } as PortfolioLive['accounts'][number]],
    holdings: [{ symbol: 'AVGO', code: 'AVGO.US', parts: [{ account: 'ib:1234' }] } as unknown as PortfolioLive['holdings'][number]],
    orders: [],
    fills: [],
    totals: { value: 0, cash: 0, cost: 0, openPnl: 0, openPnlPct: 0, dayPnl: 0, dayPct: 0 },
    session: 'regular',
    live: true,
    updatedAt: Date.now(),
  }
  const r = await call({ kind: 'fact', label: 'note', about: 'AVGO', value: 'Uzun vade tutacağız, gir-çık yok.' }, ctx('Bunu daha uzun vade tutacağız.'))
  assert.equal(r.ok, true)
  // (written while the test user held nothing: it learns where it is held on the next look)
  const id = (await db.listNotes(user.id)).find((n) => n.endedAt == null)!.id
  await pool.query(`UPDATE memory SET until_kind = 'held' WHERE id = $1`, [id])
  assert.equal((await settleNotes(user.id, held)).filter((n) => n.about === 'AVGO').length, 1)
  assert.deepEqual((await db.listNotes(user.id)).find((n) => n.id === id)!.seenIn, ['ib:1234'], 'it learned where the stock is held')
  assert.match(notesText((await settleNotes(user.id, held)).filter((n) => n.about === 'AVGO'), held), /AVGO \(held; said .*while they hold it\): Uzun vade/)
  const brokerDown: PortfolioLive = { ...held, accounts: [], holdings: [] }
  assert.equal((await settleNotes(user.id, brokerDown)).filter((n) => n.about === 'AVGO').length, 1, 'a broker that is down has not sold anything')
  const sold: PortfolioLive = { ...held, holdings: [] }
  assert.equal((await settleNotes(user.id, sold)).filter((n) => n.about === 'AVGO').length, 0)
  assert.equal((await db.listNotes(user.id)).find((n) => n.id === id)!.endedWhy, 'position closed')
})
await test('a note with a date ends when the date has passed', async () => {
  const r = await call({ kind: 'fact', label: 'note', about: 'NVDA', value: '9 Aralık bilançosuna kadar dokunmuyoruz.' }, ctx('NVDA ya 9 Aralık bilançosuna kadar dokunmuyoruz.'))
  assert.match(r.holds!, /until 2026-12-1/)
  const n = (await db.listNotes(user.id)).find((x) => x.about === 'NVDA' && x.endedAt == null)!
  assert.equal((await settleNotes(user.id, null, Date.parse('2026-12-09T20:00:00Z'))).some((x) => x.id === n.id), true, 'still holds on the day')
  assert.equal((await settleNotes(user.id, null, Date.parse('2026-12-11T15:00:00Z'))).some((x) => x.id === n.id), false)
  assert.equal((await db.listNotes(user.id)).find((x) => x.id === n.id)!.endedWhy, 'its date passed')
})

console.log('context')
const m46 = MODELS['grok-4.6']
const m43 = MODELS['grok-4.3']
await test('the limit: 300k by default (the quality-first default), 200k / 400k / near the window on request, never past 90%', () => {
  assert.equal(compactLimit(m46), 300_000)
  assert.equal(compactLimit(m43), 300_000)
  assert.equal(compactLimit(m46, 200_000), 200_000)
  assert.equal(compactLimit(m46, 400_000), 400_000)
  assert.equal(compactLimit(m46, 'window'), 450_000)
  assert.equal(compactLimit({ context: 128_000, longContextAt: 200_000 }), 115_200)
})
await test('the measured prompt is split by the parts’ shares; the answer joins the conversation', () => {
  // The 2026-09-28 08:30 wakeup: 34k chars of instructions, 78k chars of tools, ~130k chars of conversation; xAI said 83,977.
  const c = measuredContext(83_977, { system: 33_000, tools: 78_000, memory: 1_000, conversation: 131_000 }, 3_500, m46, null, 1)
  assert.equal(c.tokens, 83_977 + approxTokens(3_500))
  assert.equal(c.parts.system + c.parts.tools + c.parts.memory + c.parts.conversation, c.tokens)
  assert.ok(c.parts.tools > c.parts.system && c.parts.conversation > c.parts.tools)
  assert.equal(c.limit, 300_000)
  assert.equal(c.window, 500_000)
  assert.equal(c.measured, true)
})
await test('a compaction keeps the fixed parts and replaces the conversation', () => {
  const c = measuredContext(190_000, { system: 30_000, tools: 60_000, memory: 2_000, conversation: 500_000 }, 2_000, m46, null, 1)
  const after = compactedContext(c, 40_000, 2)
  assert.equal(after.parts.system, c.parts.system)
  assert.equal(after.parts.tools, c.parts.tools)
  assert.equal(after.parts.conversation, approxTokens(40_000))
  assert.ok(after.tokens < c.tokens / 2)
  assert.equal(after.measured, false)
})
await test('compaction runs on the measurement, else on the estimate', () => {
  const msg = (tokens: number): ChatMessage => ({
    id: 'a',
    chatId: 'c',
    role: 'assistant',
    content: 'short',
    meta: { context: { tokens, limit: 200_000, window: 500_000, parts: { system: 0, tools: 0, memory: 0, conversation: tokens }, measured: true, at: 1 } },
    createdAt: 1,
  })
  assert.equal(shouldCompact(msg(150_000), [], null, 'grok-4.6'), false)
  assert.equal(shouldCompact(msg(201_000), [], null, 'grok-4.6'), true)
  // No measurement: ~130k chars of Turkish text ≈ 37k + 25k fixed → far from the limit.
  const live = [{ id: 'u', chatId: 'c', role: 'user', content: 'x'.repeat(130_000), createdAt: 1 }] as ChatMessage[]
  assert.equal(estimateContextTokens(live), approxTokens(130_000) + 25_000)
  assert.equal(shouldCompact(null, live, null, 'grok-4.6'), false)
  assert.equal(tokensText(83_977), '84k')
  assert.equal(tokensText(1_000_000), '1M')
})

await pool.query(`DELETE FROM memory WHERE user_id = $1`, [user.id])
await db.deleteUser(user.id)
console.log(`\n${passed} passed${process.exitCode ? ', some FAILED' : ''}`)
await pool.end()
process.exit(process.exitCode ?? 0)
