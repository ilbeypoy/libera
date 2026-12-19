/**
 * A simple job is done simply. Run: pnpm exec tsx scripts/test-quick-turns.ts
 *
 * On 2026-10-08 "set an alarm for the morning of 9 December, and one before the close" took 3 min 20 s: Auto thought at
 * the highest level about every message longer than 64 characters, the scheduling tools were one load_tools step
 * away (and loading them put them in front of EODHD's tools, so all of those were read again), the research plan
 * gate held the answer back for one more step, and the lines of different steps ran into each other. Proven here,
 * with the model's answers scripted (nothing leaves the machine):
 *  - Auto asks how deep the message goes (./server/ai/depth) — a QUICK one runs at the low level, without the
 *    research machinery; a DEEP one, one it could not ask about, and Expert think at the high level; small talk
 *    is not asked about at all;
 *  - the scheduling tools are in the list from the first step (not in a scheduled report);
 *  - what a step loads joins the END of the list, in the order loaded, and nothing is listed twice;
 *  - what each step says starts its own paragraph.
 */
process.env.XAI_API_KEY ||= 'scripted-in-tests'

import assert from 'node:assert/strict'
import type { ChatStreamEvent } from '../shared/types'

const db = await import('../server/db')
const { pool } = await import('../server/lib/pg')
const { initAgentsDb, createAgent, listWorkspaces } = await import('../server/lib/agents/db')
const { runConversation, withLazyTools } = await import('../server/ai/run')
const { preloadGroups } = await import('../server/ai/tools')
const { scheduleToolSchemas } = await import('../server/ai/schedule-tools')
const { judgeDepth } = await import('../server/ai/depth')
const { __setGrokScript } = await import('../server/ai/xai')
type GrokTurnRequest = import('../server/ai/xai').GrokTurnRequest
type GrokTurnHandlers = import('../server/ai/xai').GrokTurnHandlers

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
await initAgentsDb()
const stale = await db.getUserByUsernameRaw('test-quick')
if (stale) {
  await pool.query(`DELETE FROM tasks WHERE user_id = $1`, [stale.id])
  await db.deleteUser(stale.id)
}
const user = await db.createUser({ username: 'test-quick', password_hash: 'x', salt: 'x', role: 'user' })

/* ── the scripted model ── */
interface Sent {
  kind: 'depth' | 'memory' | 'main'
  effort?: string
  tools: string[]
  /** What it was sent, as text (the main requests). */
  all?: string
}
let sent: Sent[] = []
let depthSays: string | Error = 'QUICK: setting two alarms with the details given'
/** How long the depth answer takes (the newest model takes 7–17 s; here, milliseconds). */
let depthDelay = 0
/** A step can think until it is stopped (`hold`), or speak first and then think until stopped (`speakThenHold`). */
let steps: { text?: string; call?: { name: string; args: Record<string, unknown> }; calls?: { name: string; args: Record<string, unknown> }[]; hold?: boolean; speakThenHold?: number }[] = []
/** How long each memory judgement takes. */
let judgeDelay = 0
/** What the card judge answers, and what it was shown. */
let draftSays = 'NO: not asked'
const draftAsked: string[] = []
const aborted = () => Object.assign(new Error('aborted'), { name: 'AbortError' })
const nameOf = (t: unknown) => (t as { name?: string }).name ?? ''
__setGrokScript(async (req: GrokTurnRequest, h: GrokTurnHandlers) => {
  const reply = (text: string, calls: { name: string; args: Record<string, unknown> }[] = []) => ({
    text,
    functionCalls: calls.map((c, i) => ({ call_id: `c${sent.length}-${i}`, name: c.name, arguments: JSON.stringify(c.args) })),
    serverToolCalls: [],
    citations: [],
    usage: { input: 100, output: 10, cached: 0, costUsd: 0 },
    output: [],
    via: 'api' as const,
  })
  if (req.instructions.startsWith('You decide how much thought')) {
    sent.push({ kind: 'depth', effort: req.reasoningEffort, tools: [] })
    if (depthDelay) await new Promise((r) => setTimeout(r, depthDelay))
    if (depthSays instanceof Error) throw depthSays
    return reply(depthSays)
  }
  if (req.instructions.startsWith('You decide whether the person asked for ONE card')) {
    sent.push({ kind: 'memory', tools: [], all: JSON.stringify(req.input) })
    draftAsked.push(JSON.stringify(req.input))
    return reply(draftSays)
  }
  if (req.instructions.startsWith('You decide where ONE proposed entry goes')) {
    sent.push({ kind: 'memory', tools: [] })
    if (judgeDelay) await new Promise((r) => setTimeout(r, judgeDelay))
    return reply('SAVE: asked')
  }
  sent.push({ kind: 'main', effort: req.reasoningEffort, tools: (req.tools ?? []).map(nameOf), all: JSON.stringify(req.input) })
  const s = steps.shift() ?? { text: 'Tamam.' }
  const holdOn = (ms?: number) =>
    new Promise((ok, no) => {
      if (h.signal?.aborted) return no(aborted())
      h.signal?.addEventListener('abort', () => no(aborted()), { once: true })
      if (ms) setTimeout(ok, ms)
    })
  if (s.hold) await holdOn()
  if (s.text) h.onText?.(s.text)
  if (s.speakThenHold) await holdOn(s.speakThenHold)
  return reply(s.text ?? '', s.calls ?? (s.call ? [s.call] : []))
})

async function run(userText: string, mode: 'auto' | 'expert' = 'auto', extra: Record<string, unknown> = {}, agentId: string | null = null) {
  const chat = await db.createChat('quick test', null, agentId, user.id)
  const events: ChatStreamEvent[] = []
  sent = []
  const t0 = Date.now()
  const msg = await runConversation({ chatId: chat.id, userId: user.id, history: [], userText, mode, emit: (e) => void events.push(e), ...extra })
  return { msg, events, ms: Date.now() - t0, chat }
}

const ALARM =
  '9 Aralık sabahına, ııı, alarm kur, unuturum unuturuz. Iıı, bi de akşam kapanıştan önce de, ııı, bana Telegram’dan bildirim gönder. ' +
  'Iıı o günlerdeki beklentilerimizde nasıl olacak bakalım.'

console.log('how deep a turn goes')
await test('the alarm: asked once, QUICK → every step at the low level, scheduling tools at hand, no sub-agents, two steps', async () => {
  depthSays = 'QUICK: setting two alarms with the details given'
  steps = [
    {
      text: 'Kuruyorum.',
      call: { name: 'schedule_create', args: { title: '9 Aralık sabah', instructions: 'AVGO sonuç günü: beklentiye bak.', schedule: { kind: 'once', at: [`${new Date().getFullYear() + 1}-12-09 08:00`], tz: 'America/Chicago' }, where: 'this_chat', action: 'remind', notify: 'app' } },
    },
    { text: 'Kuruldu: 9 Aralık 08:00.' },
  ]
  const { msg } = await run(ALARM)
  const main = sent.filter((x) => x.kind === 'main')
  assert.equal(sent.filter((x) => x.kind === 'depth').length, 1)
  assert.equal(main.length, 2, `two steps, not ${main.length}`)
  assert.ok(main.every((x) => x.effort === 'low'), `efforts: ${main.map((x) => x.effort)}`)
  for (const t of scheduleToolSchemas) assert.ok(main[0].tools.includes(t.name), `${t.name} in the first step`)
  assert.ok(!main[0].tools.includes('research_agent') && !main[0].tools.includes('parallel_agents'), 'no sub-agents for a quick job')
  assert.equal(msg.meta?.reasoningEffort, 'low')
  assert.equal(msg.content, 'Kuruyorum.\n\nKuruldu: 9 Aralık 08:00.')
  const tasks = await db.listTasks(user.id)
  assert.equal(tasks.length, 1)
})

await test('a question that needs judgement: DEEP → the high level', async () => {
  depthSays = 'DEEP: a view on a position'
  steps = [{ text: 'Bakıyorum.' }]
  await run('Hâlâ uzun vade için beklentimiz aynı ama değil mi? AVGO bugün neden düştü, tez bozuldu mu?')
  const main = sent.filter((x) => x.kind === 'main')
  assert.ok(main.length >= 1 && main.every((x) => x.effort === 'high'), `efforts: ${main.map((x) => x.effort)}`)
})

await test('when the depth cannot be asked, the turn thinks (slow is cheaper than wrong)', async () => {
  depthSays = new Error('network down')
  steps = [{ text: 'Bakıyorum.' }]
  await run('AVGO için bilanço öncesi neye dikkat etmeliyim, opsiyon fiyatlaması ne diyor?')
  assert.ok(sent.filter((x) => x.kind === 'main').every((x) => x.effort === 'high'))
  const d = await judgeDepth({ userText: 'x'.repeat(80) })
  assert.equal(d.deep, true)
  depthSays = 'something else entirely'
  assert.equal((await judgeDepth({ userText: 'x'.repeat(80) })).deep, true, 'an answer it cannot read is DEEP')
})

await test('small talk is not asked about (it keeps the conversation’s level); Expert is not asked about and thinks', async () => {
  depthSays = 'DEEP: should not be asked'
  steps = [{ text: 'Rica ederim.' }]
  await run('teşekkürler')
  assert.equal(sent.filter((x) => x.kind === 'depth').length, 0)
  assert.ok(sent.filter((x) => x.kind === 'main').every((x) => x.effort === 'low'))
  steps = [{ text: 'Kuruyorum.' }]
  await run(ALARM, 'expert')
  assert.equal(sent.filter((x) => x.kind === 'depth').length, 0)
  assert.ok(sent.filter((x) => x.kind === 'main').every((x) => x.effort === 'high'))
})

await test('a scheduled report gets no scheduling tools but the one that ends it', async () => {
  depthSays = 'QUICK: x'
  steps = [{ text: 'Rapor.' }]
  await run('Sabah raporu: piyasaya bak.', 'expert', { taskRun: true })
  const first = sent.find((x) => x.kind === 'main')!
  assert.ok(first.tools.includes('schedule_delete') && !first.tools.includes('schedule_create'))
})

await test('the depth answer comes while the first step is still thinking at the high level: that step is stopped and taken again lightly', async () => {
  depthSays = 'QUICK: an alarm with the details given'
  depthDelay = 60
  steps = [{ hold: true }, { text: 'Kuruldu.' }]
  const { msg } = await run(ALARM)
  depthDelay = 0
  const main = sent.filter((x) => x.kind === 'main')
  assert.deepEqual(main.map((x) => x.effort), ['high', 'low'], 'started as real work, taken again lightly')
  assert.ok(main[0].tools.includes('research_agent') && !main[1].tools.includes('research_agent'), 'and without the research machinery')
  assert.equal(msg.content, 'Kuruldu.')
  assert.equal(msg.meta?.reasoningEffort, 'low')
})

await test('DEEP, however late, changes nothing; QUICK after the first step began to answer changes nothing', async () => {
  depthSays = 'DEEP: a view on a position'
  depthDelay = 40
  const work = { name: 'calculate', args: { expression: '1+1' } }
  try {
    steps = [{ speakThenHold: 120, text: 'Bakıyorum.', call: work }, { text: 'Tez duruyor.' }]
    await run('Hâlâ uzun vade için beklentimiz aynı ama değil mi?')
    assert.deepEqual(sent.filter((x) => x.kind === 'main').map((x) => x.effort), ['high', 'high'])
    depthSays = 'QUICK: x'
    steps = [{ speakThenHold: 120, text: 'Kuruyorum.', call: work }, { text: 'Kuruldu.' }]
    const { msg } = await run(ALARM)
    assert.deepEqual(sent.filter((x) => x.kind === 'main').map((x) => x.effort), ['high', 'high'], 'what it began to say is not said twice')
    assert.equal(msg.content, 'Kuruyorum.\n\nKuruldu.')
  } finally {
    depthDelay = 0
  }
})

await test('three entries for memory in one step wait for their judges together, not one after another', async () => {
  depthSays = 'QUICK: x'
  judgeDelay = 300
  const r = (label: string, value: string) => ({ name: 'remember', args: { kind: 'preference', label, value } })
  steps = [{ calls: [r('preference:a', 'Kısa yaz.'), r('preference:b', 'Türkçe yaz.'), r('preference:c', 'Düşük risk.')] }, { text: 'Tamam.' }]
  const t0 = Date.now()
  await run('Bundan sonra kısa ve Türkçe yaz, düşük risk benim kuralım; hafızana kaydet.')
  const took = Date.now() - t0
  judgeDelay = 0
  assert.equal(sent.filter((x) => x.kind === 'memory').length, 3)
  assert.ok(took < 800, `took ${took} ms — three judges of 300 ms each ran together`)
  await pool.query(`DELETE FROM memory WHERE user_id = $1`, [user.id])
})

console.log('said it was on it, and stopped there')
const ws = (await listWorkspaces(user.id))[0]
const ahmet = await createAgent(user.id, ws.id, { name: 'Ahmet', label: 'Lead', description: 'Decides.', palette: 'aether' })
await test('a real job whose reply is only "on it" is not the end: the sentence stays as the opening line and the work is done', async () => {
  depthSays = 'DEEP: a view on a position'
  steps = [{ text: 'Patron, bakıyorum: Google’un zararı ve Nvidia’nın düşüşü.' }, { call: { name: 'calculate', args: { expression: '2+2' } } }, { text: 'Satma Patron: Google tezi duruyor.' }]
  const { msg } = await run('Google’umuzu satıp Nvidia’ya geçelim mi? Nvidia yüzde yirmi beş düştü.', 'auto', {}, ahmet.id)
  const main = sent.filter((x) => x.kind === 'main')
  assert.equal(main.length, 3, `three steps, not ${main.length}`)
  assert.match(main[1].all!, /Your reply was only the sentence saying you are on it/)
  assert.equal(msg.content, 'Satma Patron: Google tezi duruyor.')
  assert.equal(msg.meta?.ack, 'Patron, bakıyorum: Google’un zararı ve Nvidia’nın düşüşü.')
})

await test('only once a turn; a quick job, and a short answer after tools ran, are taken as they are', async () => {
  depthSays = 'DEEP: x'
  steps = [{ text: 'Bakıyorum.' }, { text: 'Kısa cevap.' }]
  const twice = await run('Nvidia mı Google mı, uzun vadede hangisi?', 'auto', {}, ahmet.id)
  assert.equal(sent.filter((x) => x.kind === 'main').length, 2, 'told once, then the second short reply stands')
  assert.equal(twice.msg.content, 'Kısa cevap.')
  depthSays = 'QUICK: a routine with the details given'
  steps = [{ text: 'Kuruldu.' }]
  await run('Her sabah 9’da bana portföy özeti gönder.', 'auto', {}, ahmet.id)
  assert.equal(sent.filter((x) => x.kind === 'main').length, 1, 'a quick job is not pushed')
  depthSays = 'DEEP: x'
  steps = [{ call: { name: 'calculate', args: { expression: '1+1' } } }, { text: 'İki.' }]
  await run('Bunu hesapla ve yorumla: bir artı bir kaç eder, ne anlama gelir?', 'auto', {}, ahmet.id)
  assert.equal(sent.filter((x) => x.kind === 'main').length, 2, 'after a tool ran, a short answer is the answer')
})

await test('a sum sent in quotes is worked out, not handed back as text', async () => {
  const { executeLocalTool } = await import('../server/ai/tools')
  for (const q of ['"412.5 * 3.2"', "'412.5 * 3.2'", '412.5 * 3.2']) {
    const r = (await executeLocalTool('calculate', JSON.stringify({ expression: q }), { userId: user.id } as never)).output as { result?: unknown }
    assert.equal(Number(r.result).toFixed(3), '1320.000', `${q} → ${JSON.stringify(r)}`)
  }
})

console.log('a card is drafted when the person asked for it — in their own words')
await test('"order oluştur" after the order was laid out: the judge reads it with what was said before, and the card goes ahead', async () => {
  const { executeOrderTool } = await import('../server/ai/order-tools')
  const { readDraftVerdict } = await import('../server/ai/draft-judge')
  assert.deepEqual(readDraftVerdict('YES BUY: approves the ANT buy laid out'), { yes: true, side: 'BUY', why: 'approves the ANT buy laid out' })
  assert.equal(readDraftVerdict('NO: only a question').yes, false)
  assert.equal(readDraftVerdict('maybe').yes, false, 'anything else is a NO')
  const chat = await db.createChat('card test', null, ahmet.id, user.id)
  await db.addMessage({ id: `a-${Date.now()}`, chatId: chat.id, role: 'assistant', content: 'Patron, $ANT için kart: MCP hesabı, 4 hisse, market alış. Trading açıkken "al" dersen basarım.', createdAt: Date.now() - 2000 })
  const said = 'tamam actim trading cardi artik order olusturup abna suanabilirsin'
  await db.addMessage({ id: `u-${Date.now()}`, chatId: chat.id, role: 'user', content: said, createdAt: Date.now() - 1000 })
  const ctx = { userId: user.id, chatId: chat.id, rootChatId: chat.id, userText: said, tradingTurn: true }
  const spec = { action: 'BUY', symbol: 'ANT', quantity: 4, orderType: 'MKT' }
  draftAsked.length = 0
  draftSays = 'NO: talks about the card, asks for nothing'
  const no = (await executeOrderTool('order_draft', { spec }, ctx as never)).output as { error?: string }
  assert.equal(no.error, 'not_requested')
  draftSays = 'YES BUY: approves the ANT buy laid out just before'
  const yes = (await executeOrderTool('order_draft', { spec }, ctx as never)).output as { error?: string }
  assert.notEqual(yes.error, 'not_requested', 'past the request check (what follows is the broker’s own checks)')
  assert.match(draftAsked[1], /4 hisse, market alış/, 'the judge saw what was said just before')
  assert.ok(draftAsked[1].includes('symbol') && draftAsked[1].includes('ANT') && draftAsked[1].includes('BUY'), 'and the card itself')
  draftSays = 'YES SELL: wrong way round'
  const way = (await executeOrderTool('order_draft', { spec }, ctx as never)).output as { error?: string }
  assert.match(String(way.error), /asked to sell/, 'a card the other way round is refused')
  draftAsked.length = 0
  await executeOrderTool('order_draft', { spec }, { ...ctx, userText: 'ANT al, 4 hisse' } as never)
  assert.equal(draftAsked.length, 0, '"al" is read at once, nobody is asked')
})

console.log('what was looked up stays in front of the answer it was for')
await test('the next question sees what the last answer was built on — with its time, before that answer, the same text every time', async () => {
  const { saveTurnResearch, listTurnResearch } = await import('../server/lib/turn-research')
  const chat = await db.createChat('research test', null, ahmet.id, user.id)
  const ask = async (text: string) => {
    const at = Date.now()
    await db.addMessage({ id: `u-${at}`, chatId: chat.id, role: 'user', content: text, createdAt: at })
    const history = (await db.listMessages(chat.id)).filter((m) => m.id !== `u-${at}`)
    const msg = await runConversation({ chatId: chat.id, userId: user.id, history, userText: text, mode: 'auto', emit: () => undefined, agent: undefined })
    await db.addMessage({ ...msg, createdAt: Date.now() })
    return msg
  }
  depthSays = 'DEEP: a view on a position'
  steps = [{ call: { name: 'calculate', args: { expression: '97.62 / 83' } } }, { text: 'Arzın yaklaşık %17,6 üstünde; bu fiyattan alım yok, ' + 'gerekçesi uzun uzun burada. '.repeat(10) }]
  sent = []
  await ask('ANT arzın ne kadar üstünde, alınır mı?')
  const saved = await listTurnResearch(chat.id, 0)
  assert.equal(saved.length, 1)
  assert.equal(saved[0].entries[0].name, 'calculate')
  assert.match(saved[0].entries[0].output, /1\.17/)
  steps = [{ text: 'Çünkü arzın %17,6 üstünde: SpaceX’te bu bölge tuzaktı, ' + 'ayrıntısı burada. '.repeat(10) }]
  sent = []
  await ask('neden?')
  const second = sent.find((x) => x.kind === 'main')!.all!
  const note = second.indexOf('what you looked up for your answer below')
  assert.ok(note > 0, 'the record is sent')
  assert.ok(second.indexOf('ANT arzın ne kadar üstünde') < note && note < second.indexOf('Arzın yaklaşık %17,6 üstünde'), 'between the question and the answer it was for')
  assert.match(second, /calculate .*97\.62 \/ 83.* — at \d{4}-\d{2}-\d{2} \d{2}:\d{2} ET/, 'with what was asked and when')
  steps = [{ text: 'Tamam Patron, ' + 'bekliyoruz ve gerekçesi bu. '.repeat(10) }]
  sent = []
  await ask('peki ne zaman alırız?')
  const third = sent.find((x) => x.kind === 'main')!.all!
  const cutAt = (all: string) => all.slice(0, all.indexOf('Arzın yaklaşık %17,6 üstünde'))
  assert.equal(cutAt(third), cutAt(second), 'what stands in front of the earlier answer is the same text each time (it stays cached)')
  // a turn stopped half-way: its answer is saved under another id, a little later — the record still goes before it
  const t0 = Date.now()
  await saveTurnResearch({ id: 'stopped-turn', chatId: chat.id, startedAt: t0, entries: [{ name: 'md_quote', args: '{"symbol":"ANT.US"}', output: '{"last":96.85}', at: t0 }], cited: [] })
  await db.addMessage({ id: `u-stop-${t0}`, chatId: chat.id, role: 'user', content: 'son fiyat?', createdAt: t0 - 5 })
  await db.addMessage({ id: `a-stop-${t0}`, chatId: chat.id, role: 'assistant', content: 'Patron, fiyata bakıyorum.', meta: { stopped: true }, createdAt: t0 + 4000 })
  steps = [{ text: 'Son fiyat 96,85 idi; ' + 'ayrıntı burada. '.repeat(12) }]
  sent = []
  await ask('devam et')
  const fourth = sent.find((x) => x.kind === 'main')!.all!
  assert.ok(fourth.indexOf('"last":96.85') < fourth.indexOf('Patron, fiyata bakıyorum.'), 'the stopped turn keeps what it had found')
})

console.log('the tool list')
await test('what a chat loads joins the end, in the order loaded; nothing twice', () => {
  const base = [{ name: 'md_quote' }, ...scheduleToolSchemas]
  const lane = `lane-${Date.now()}`
  preloadGroups(lane, ['telegram'])
  preloadGroups(lane, ['portfolio'])
  preloadGroups(lane, ['scheduling'])
  const names = withLazyTools(base, lane).map(nameOf)
  assert.deepEqual(names.slice(0, base.length), base.map(nameOf), 'what was there stays in front, unchanged')
  assert.equal(names[base.length], 'telegram_send', 'the first group loaded comes first')
  assert.ok(names.indexOf('portfolio_buy') > names.indexOf('telegram_send'))
  assert.equal(names.filter((n) => n === 'schedule_create').length, 1, 'scheduling, already there, is not listed again')
})

await pool.query(`DELETE FROM tasks WHERE user_id = $1`, [user.id])
await db.deleteUser(user.id)
console.log(`\n${passed} passed${process.exitCode ? ', some FAILED' : ''}`)
await pool.end()
process.exit(process.exitCode ?? 0)
