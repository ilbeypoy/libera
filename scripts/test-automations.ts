/**
 * Automations end to end on the real database with a fake AI: the legacy-task move, the scheduler
 * (second precision, claims, missed and busy runs), in-chat wakeups (context, quiet checks, the
 * AI deciding about Telegram), reports and reminders, the daily budget, and the AI's scheduling
 * tools with their wakeup gates. Run: npm run automations:test (no dev server needed).
 */
import assert from 'node:assert/strict'
import { nanoid } from 'nanoid'
import { forgetZone } from '../server/lib/user-zone'
import * as db from '../server/db'
import { pool } from '../server/lib/pg'
import { migrateTasks, runTask, taskScheduler } from '../server/lib/tasks'
import { __setWakeTransport, contextOf, wake, wakeBudget, type WakeGate } from '../server/lib/wake'
import { executeLocalTool } from '../server/ai/tools'
import { epochToLocal, localToEpoch } from '../shared/schedule'
import type { ChatMessage } from '../shared/types'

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
async function until(what: string, ok: () => Promise<boolean> | boolean, ms = 10_000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (await ok()) return
    await sleep(100)
  }
  throw new Error(`timed out waiting for ${what}`)
}

await db.initDb()
const stale = await db.getUserByUsernameRaw('test-automations')
if (stale) await db.deleteUser(stale.id)
const user = await db.createUser({ username: 'test-automations', password_hash: 'x', salt: 'x', role: 'admin' })
const USER = user.id
await db.saveSettings(USER, { telegramBotToken: '', telegramChatId: '' })

/* ── a fake AI: behaviour per prompt keyword; tool calls go through the real tools ── */
const sent: string[] = []
const calls: { prompt: string; history: ChatMessage[]; gate: WakeGate; mode: string | null; report: boolean }[] = []
let slowMs = 0
__setWakeTransport({
  send: async (_u, text) => void sent.push(text),
  runner: async (o) => {
    calls.push({ prompt: o.prompt, history: o.history, gate: o.gate, mode: o.mode, report: o.report })
    if (slowMs) await sleep(slowMs)
    const ctx = { userId: o.userId, chatId: o.chatId, rootChatId: o.chatId, wake: o.report ? undefined : o.gate, taskRun: o.report, userText: o.prompt }
    let content = 'PAYX 101.20 — aralıkta, yeni haber yok. Plan aynı.'
    if (o.prompt.includes('QUIET')) {
      await executeLocalTool('wake_quiet', JSON.stringify({ note: 'PAYX 101.80, in range, no news' }), ctx)
      content = 'ignored'
    }
    if (o.prompt.includes('PING')) {
      const r = await executeLocalTool('telegram_send', JSON.stringify({ text: 'PAYX bölgeye girdi: 100.90' }), ctx)
      content = `sent: ${JSON.stringify(r.output)}`
    }
    if (o.prompt.includes('FOLLOWUP')) {
      const r = await executeLocalTool('schedule_create', JSON.stringify({ title: 'Re-check', instructions: 'Look again', schedule: { in: '30m' } }), ctx)
      content = JSON.stringify(r.output)
    }
    return { id: nanoid(), chatId: o.chatId, role: 'assistant', content, createdAt: Date.now() }
  },
})

async function newChat(title = 'Test chat') {
  return db.createChat(title, null, null, USER)
}
async function messages(chatId: string) {
  return db.listMessages(chatId)
}
async function runs(taskId: string) {
  return db.listTaskRuns(taskId)
}
/** A task straight into the DB (no input checks — the tests use gaps below the UI minimums). */
async function rawTask(o: Partial<Parameters<typeof db.createTask>[0]> & { schedule: Parameters<typeof db.createTask>[0]['schedule'] }) {
  const now = Date.now()
  return db.createTask({
    userId: USER,
    title: 'T',
    instructions: 'Check PAYX',
    action: 'ai',
    runIn: 'chat',
    chatId: null,
    notify: 'both',
    createdBy: 'user',
    nextRunAt: now + 500,
    ...o,
  })
}
const tick = () => taskScheduler.__tick(USER)
async function drain() {
  await until('runs finished', () => !taskScheduler.__busy(), 15_000)
}

console.log('the move from frequency/time to schedules')
await test('a one-off task the AI made in a chat now runs in that chat', async () => {
  const chat = await newChat('Quality Fear Selling Stocks')
  const id = nanoid()
  const date = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10)
  await pool.query(
    `INSERT INTO tasks (id, user_id, title, instructions, frequency, time_hhmm, tz, run_date, notify, mode, enabled, created_at)
     VALUES ($1,$2,'PAYX izleme','Check PAYX','once','08:30','America/New_York',$3,'both','fast',1,$4)`,
    [id, USER, date, Date.now()],
  )
  await db.addMessage({ id: nanoid(), chatId: chat.id, role: 'assistant', content: 'Kurdum.', toolEvents: [{ id: 'e1', name: 'task_create', status: 'done', label: 'x', output: { ok: true, task: { id } } }], createdAt: Date.now() })
  const legacyDaily = nanoid()
  await pool.query(
    `INSERT INTO tasks (id, user_id, title, instructions, frequency, time_hhmm, tz, notify, enabled, created_at)
     VALUES ($1,$2,'Daily report','Report','daily','09:30','America/Chicago','telegram',0,$3)`,
    [legacyDaily, USER, Date.now()],
  )
  await migrateTasks()
  const t = (await db.getTask(id))!
  assert.equal(t.runIn, 'chat')
  assert.equal(t.chatId, chat.id)
  assert.equal(t.schedule.kind, 'once')
  assert.equal(t.nextRunAt, localToEpoch(`${date} 08:30`, 'America/New_York'))
  const d = (await db.getTask(legacyDaily))!
  assert.equal(d.runIn, 'new')
  assert.equal(d.schedule.kind, 'daily')
  assert.equal(d.schedule.tz, 'America/Chicago')
  assert.equal(d.nextRunAt, null, 'disabled → no next run')
  await db.deleteTask(id)
  await db.deleteTask(legacyDaily)
})

console.log('the scheduler')
await test('a task due in half a second runs in its chat: trigger line, answer, run record, Telegram with the chat link', async () => {
  const chat = await newChat()
  await db.addMessage({ id: nanoid(), chatId: chat.id, role: 'user', content: 'PAYX’i izleyelim: 100.30–101.50 bandı.', createdAt: Date.now() })
  const moment = Date.now() + 1000
  const t = await rawTask({ title: 'PAYX pre-market', chatId: chat.id, nextRunAt: Math.ceil(moment / 1000) * 1000, schedule: { kind: 'once', at: [epochToLocal(moment + 999, 'America/New_York')], tz: 'America/New_York', days: 'all' } })
  sent.length = 0
  calls.length = 0
  await sleep(2100)
  await tick()
  await drain()
  const ms = await messages(chat.id)
  assert.deepEqual(ms.map((m) => m.role), ['user', 'user', 'assistant'])
  assert.ok(ms[1].content.startsWith('⏰ PAYX pre-market') && ms[1].meta?.trigger?.id === t.id)
  assert.equal(ms[2].meta?.trigger?.kind, 'task')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].history.length, 1, 'the conversation is its context')
  assert.ok(calls[0].prompt.includes('SCHEDULED WAKEUP') && calls[0].prompt.includes('Check PAYX'))
  assert.ok(sent.some((x) => x.startsWith('⏰ PAYX pre-market') && x.includes(`/c/${chat.id}`)))
  const r = await runs(t.id)
  assert.equal(r[0].status, 'ok')
  const after = (await db.getTask(t.id))!
  assert.equal(after.runCount, 1)
  assert.ok(after.doneAt, 'no more moments → finished')
  assert.equal(after.nextRunAt, null)
})
await test('claims are atomic: two claims of the same run — one wins', async () => {
  const t = await rawTask({ schedule: { kind: 'interval', every: 60, tz: 'America/New_York', days: 'all' }, nextRunAt: Date.now() - 10, chatId: (await newChat()).id })
  const [a, b] = await Promise.all([
    db.claimTaskRun(t.id, t.nextRunAt!, { nextRunAt: Date.now() + 60_000, counted: true, at: Date.now() }),
    db.claimTaskRun(t.id, t.nextRunAt!, { nextRunAt: Date.now() + 60_000, counted: true, at: Date.now() }),
  ])
  assert.equal([a, b].filter(Boolean).length, 1)
  await db.deleteTask(t.id)
})
await test('an interval keeps going: runs counted, next run moves on', async () => {
  const chat = await newChat()
  const t = await rawTask({ chatId: chat.id, notify: 'app', schedule: { kind: 'interval', every: 1, tz: 'America/New_York', days: 'all' }, nextRunAt: Date.now() + 200 })
  calls.length = 0
  for (let i = 0; i < 3; i++) {
    await sleep(1_100)
    await tick()
    await drain()
  }
  const cur = (await db.getTask(t.id))!
  assert.ok(cur.runCount >= 2 && cur.runCount <= 3, `runs ${cur.runCount}`)
  assert.ok(cur.nextRunAt! > Date.now() - 1000)
  assert.equal(calls.length, cur.runCount)
  await db.deleteTask(t.id)
})
await test('a run due while the previous one is still going is skipped (and recorded)', async () => {
  const chat = await newChat()
  const t = await rawTask({ chatId: chat.id, notify: 'app', schedule: { kind: 'interval', every: 1, tz: 'America/New_York', days: 'all' }, nextRunAt: Date.now() + 100 })
  slowMs = 2_500
  await sleep(200)
  await tick() // starts run 1 (slow)
  await sleep(1_200)
  await tick() // due again while run 1 is going
  slowMs = 0
  await drain()
  const r = await runs(t.id)
  assert.ok(r.some((x) => x.status === 'skipped' && x.summary.includes('previous run was still going')), JSON.stringify(r.map((x) => x.summary)))
  await db.updateTask(t.id, { enabled: false, nextRunAt: null })
  await db.deleteTask(t.id)
})
await test('a run missed while the server was down is recorded and the task moves to its next time', async () => {
  const chat = await newChat()
  const t = await rawTask({ chatId: chat.id, schedule: { kind: 'daily', times: ['09:30'], tz: 'America/New_York', days: 'all' }, nextRunAt: Date.now() - 3 * 3600_000 })
  calls.length = 0
  await tick()
  await drain()
  assert.equal(calls.length, 0)
  const r = await runs(t.id)
  assert.equal(r[0].status, 'skipped')
  assert.ok(r[0].summary.startsWith('Missed the run'))
  const cur = (await db.getTask(t.id))!
  assert.ok(cur.nextRunAt! > Date.now() && cur.runCount === 0)
  await db.deleteTask(t.id)
})
await test('a one-off moment up to 2 hours late still runs (late, and says so)', async () => {
  const chat = await newChat()
  const t = await rawTask({ chatId: chat.id, schedule: { kind: 'once', at: ['2030-01-01 00:00'], tz: 'America/New_York', days: 'all' }, nextRunAt: Date.now() - 20 * 60_000 })
  calls.length = 0
  await tick()
  await drain()
  assert.equal(calls.length, 1)
  assert.ok(calls[0].prompt.includes('min late'))
  const ms = await messages(chat.id)
  assert.ok(ms[0].content.includes('min late'))
  await db.deleteTask(t.id)
})

console.log('wakeups')
await test('a quiet check: logged collapsed, no Telegram, left out of later context (but the latest)', async () => {
  const chat = await newChat()
  const t = await rawTask({ chatId: chat.id, instructions: 'QUIET check', schedule: { kind: 'interval', every: 60, tz: 'America/New_York', days: 'all' } })
  sent.length = 0
  for (let i = 0; i < 2; i++) await runTask((await db.getTaskWithUser(t.id))!, { manual: true })
  const ms = await messages(chat.id)
  assert.equal(ms.length, 4)
  assert.ok(ms.every((m) => m.meta?.quiet))
  assert.ok(ms[3].content.startsWith('🔕 PAYX 101.80'))
  assert.equal(sent.length, 0)
  assert.equal((await runs(t.id))[0].status, 'quiet')
  const ctx = contextOf(ms, null)
  assert.deepEqual(ctx.map((m) => m.id), [ms[2].id, ms[3].id], 'only the latest quiet pair stays in context')
  await db.deleteTask(t.id)
})
await test('notify = auto: the AI decides — its telegram_send goes out with the chat link, the answer is not forwarded', async () => {
  const chat = await newChat()
  const t = await rawTask({ chatId: chat.id, notify: 'auto', instructions: 'PING if in zone', schedule: { kind: 'interval', every: 60, tz: 'America/New_York', days: 'all' } })
  sent.length = 0
  await db.saveSettings(USER, { telegramBotToken: '', telegramChatId: '' })
  await runTask((await db.getTaskWithUser(t.id))!, { manual: true })
  // No bot configured for the test user: the tool reports ok, the real sender skips; the runner's copy is not sent.
  const answer = (await messages(chat.id)).at(-1)!
  assert.ok(answer.content.includes('"ok":true'), answer.content)
  assert.equal(sent.length, 0, 'the system does not forward the answer itself')
  assert.equal(calls.at(-1)!.gate.state.telegramSent, 1)
  await db.deleteTask(t.id)
})
await test('with notify = both, telegram_send inside the wakeup is refused (the system delivers)', async () => {
  const chat = await newChat()
  const t = await rawTask({ chatId: chat.id, notify: 'both', instructions: 'PING', schedule: { kind: 'interval', every: 60, tz: 'America/New_York', days: 'all' } })
  await runTask((await db.getTaskWithUser(t.id))!, { manual: true })
  const answer = (await messages(chat.id)).at(-1)!
  assert.ok(answer.content.includes('the system delivers'), answer.content)
  await db.deleteTask(t.id)
})
await test('a report runs in a new hidden chat with the report framing', async () => {
  const t = await rawTask({ runIn: 'new', chatId: null, title: 'Weekly wrap', instructions: 'Summarize the week', schedule: { kind: 'weekly', weekdays: [5], times: ['16:30'], tz: 'America/New_York', days: 'all' } })
  calls.length = 0
  const r = await runTask((await db.getTaskWithUser(t.id))!, { manual: true })
  assert.equal(r.status, 'ok')
  assert.ok(calls[0].report && calls[0].prompt.includes('SCHEDULED TASK — EXECUTE IT NOW'))
  assert.equal(calls[0].mode, 'expert')
  const chat = (await db.getChat(r.chatId!))!
  assert.equal(chat.taskId, t.id, 'hidden from the sidebar')
  await db.deleteTask(t.id)
})
await test('a reminder posts in its chat without an AI run', async () => {
  const chat = await newChat()
  const t = await rawTask({ chatId: chat.id, action: 'remind', title: 'Earnings call', instructions: 'PAYX call in 10 min', schedule: { kind: 'once', at: ['2030-01-01 00:00'], tz: 'America/New_York', days: 'all' } })
  calls.length = 0
  const r = await runTask((await db.getTaskWithUser(t.id))!, { manual: true })
  assert.equal(calls.length, 0)
  assert.equal(r.status, 'ok')
  const m = (await messages(chat.id)).at(-1)!
  assert.ok(m.role === 'assistant' && m.content.includes('PAYX call in 10 min') && m.meta?.trigger?.kind === 'task')
  await db.deleteTask(t.id)
})
await test('the daily budget: past it a wakeup is skipped and the user told once', async () => {
  await db.saveSettings(USER, { automation: { wakeBudget: 1, aiSchedule: true, aiPerChat: 8 } })
  await pool.query(`DELETE FROM ai_wakes WHERE user_id = $1`, [USER])
  const chat = await newChat()
  sent.length = 0
  const a = await wake({ userId: USER, source: 'task', sourceId: 'x', title: 'A', chatId: chat.id, trigger: 'A', prompt: 'go' })
  const b = await wake({ userId: USER, source: 'task', sourceId: 'x', title: 'B', chatId: chat.id, trigger: 'B', prompt: 'go' })
  const c = await wake({ userId: USER, source: 'task', sourceId: 'x', title: 'C', chatId: chat.id, trigger: 'C', prompt: 'go' })
  assert.equal(a.status, 'ok')
  assert.equal(b.status, 'skipped')
  assert.equal(c.status, 'skipped')
  assert.equal(sent.filter((x) => x.includes('bütçesi doldu')).length, 1)
  const manual = await wake({ userId: USER, source: 'task', sourceId: 'x', title: 'D', chatId: chat.id, trigger: 'D', prompt: 'go', budget: false })
  assert.equal(manual.status, 'ok', '“Run now” is not counted')
  await db.saveSettings(USER, { automation: { wakeBudget: 40, aiSchedule: true, aiPerChat: 8 } })
})
await test('on the user’s own Grok subscription the budget is not in force; back on the API key it is', async () => {
  await db.saveSettings(USER, { automation: { wakeBudget: 1, aiSchedule: true, aiPerChat: 8 } })
  await pool.query(`DELETE FROM ai_wakes WHERE user_id = $1`, [USER])
  await db.saveXaiTokens(USER, { accessSealed: 'v1:x', refreshSealed: 'v1:y', tokenEndpoint: 'https://auth.x.ai/token', expiresAt: Date.now() + 3600_000, email: null, name: null, subject: null, fresh: true })
  const chat = await newChat()
  sent.length = 0
  const runs = []
  for (const t of ['A', 'B', 'C', 'D']) runs.push(await wake({ userId: USER, source: 'task', sourceId: 'x', title: t, chatId: chat.id, trigger: t, prompt: 'go' }))
  assert.deepEqual(runs.map((r) => r.status), ['ok', 'ok', 'ok', 'ok'])
  assert.deepEqual(await wakeBudget(USER), { used: 0, max: 1, unlimited: true })
  assert.equal(sent.filter((x) => x.includes('bütçesi doldu')).length, 0)
  // The subscription goes away: the API key pays again and the budget counts from there.
  await pool.query(`DELETE FROM xai_subscriptions WHERE user_id = $1`, [USER])
  const e = await wake({ userId: USER, source: 'task', sourceId: 'x', title: 'E', chatId: chat.id, trigger: 'E', prompt: 'go' })
  const f = await wake({ userId: USER, source: 'task', sourceId: 'x', title: 'F', chatId: chat.id, trigger: 'F', prompt: 'go' })
  assert.deepEqual([e.status, f.status], ['ok', 'skipped'])
  assert.deepEqual(await wakeBudget(USER), { used: 1, max: 1, unlimited: false })
  await db.saveSettings(USER, { automation: { wakeBudget: 40, aiSchedule: true, aiPerChat: 8 } })
})
await test('wakeups of one chat run one after another', async () => {
  const chat = await newChat()
  slowMs = 400
  calls.length = 0
  const started = Date.now()
  await Promise.all([1, 2, 3].map((i) => wake({ userId: USER, source: 'task', sourceId: `s${i}`, title: `W${i}`, chatId: chat.id, trigger: `W${i}`, prompt: 'go', budget: false })))
  slowMs = 0
  assert.ok(Date.now() - started >= 1150, 'serialized')
  const ms = await messages(chat.id)
  assert.deepEqual(ms.map((m) => m.role), ['user', 'assistant', 'user', 'assistant', 'user', 'assistant'])
})

console.log('the AI’s scheduling tools')
const typed = (chatId: string) => ({ userId: USER, chatId, rootChatId: chatId, userText: 'Pazartesi 09:25’te PAYX’e bak' })
await test("schedule_create in a typed turn: runs in this chat, made by the AI, next runs in ET and on the user's own clock", async () => {
  await db.saveSettings(USER, { timeZone: 'America/Chicago' })
  forgetZone(USER)
  const chat = await newChat()
  const r = await executeLocalTool(
    'schedule_create',
    JSON.stringify({ title: 'PAYX 09:25', instructions: 'Check PAYX vs the zone', schedule: { kind: 'once', at: ['2030-06-03 09:25:30'] } }),
    typed(chat.id),
  )
  const out = r.output as { ok: boolean; task: { id: string; where: string; notify: string }; nextRuns: string[] }
  assert.ok(out.ok, JSON.stringify(out))
  assert.ok(out.task.where.startsWith(`chat ${chat.id}`))
  assert.equal(out.task.notify, 'auto')
  assert.ok(out.nextRuns[0].startsWith('2030-06-03 09:25:30 ET = 2030-06-03 08:25:30 Chicago'), out.nextRuns[0])
  const t = (await db.getTask(out.task.id))!
  assert.equal(t.createdBy, 'ai')
  assert.equal(t.nextRunAt, localToEpoch('2030-06-03 09:25:30', 'America/New_York'))
})
await test('bad schedules come back with reasons; AI runs need a minute between them', async () => {
  const chat = await newChat()
  const r1 = await executeLocalTool('schedule_create', JSON.stringify({ title: 'x', instructions: 'y', schedule: { kind: 'interval', every: '10s' } }), typed(chat.id))
  assert.ok(JSON.stringify(r1.output).includes('at least 60 seconds'), JSON.stringify(r1.output))
  const r2 = await executeLocalTool('schedule_create', JSON.stringify({ title: 'x', instructions: 'y', schedule: { kind: 'once', at: ['2020-01-01 09:00'] } }), typed(chat.id))
  assert.ok(JSON.stringify(r2.output).includes('already passed'))
  const r3 = await executeLocalTool('schedule_create', JSON.stringify({ title: 'x', instructions: 'y', action: 'remind', schedule: { kind: 'interval', every: '10s', maxRuns: 3 } }), typed(chat.id))
  assert.ok((r3.output as { ok: boolean }).ok, 'a reminder may repeat every 10 s')
})
await test('inside a wakeup: a follow-up in this chat is fine; another chat’s task or a new-chat report is not', async () => {
  const chat = await newChat()
  const other = await newChat('other')
  const t = await rawTask({ chatId: chat.id, instructions: 'FOLLOWUP', schedule: { kind: 'interval', every: 60, tz: 'America/New_York', days: 'all' } })
  const foreign = await rawTask({ chatId: other.id, schedule: { kind: 'interval', every: 60, tz: 'America/New_York', days: 'all' } })
  await runTask((await db.getTaskWithUser(t.id))!, { manual: true })
  const followUp = JSON.parse((await messages(chat.id)).at(-1)!.content) as { ok: boolean; task: { id: string } }
  assert.ok(followUp.ok)
  assert.equal((await db.getTask(followUp.task.id))!.chatId, chat.id)
  const gate: WakeGate = { source: 'task', id: t.id, chatId: chat.id, aiMade: false, aiNotifies: false, state: { quiet: null, telegramSent: 0 } }
  const ctx = { userId: USER, chatId: chat.id, rootChatId: chat.id, wake: gate, userText: 'x' }
  const del = await executeLocalTool('schedule_delete', JSON.stringify({ id: foreign.id }), ctx)
  assert.ok(JSON.stringify(del.output).includes('only this chat'))
  const rep = await executeLocalTool('schedule_create', JSON.stringify({ title: 'r', instructions: 'r', where: 'new_chat', schedule: { in: '1h' } }), ctx)
  assert.ok(JSON.stringify(rep.output).includes('only a follow-up in this chat'))
  const mem = await executeLocalTool('remember', JSON.stringify({ kind: 'fact', label: 'x', value: 'y' }), ctx)
  assert.ok(JSON.stringify(mem.output).includes('not available when an automation woke you'))
  const stop = await executeLocalTool('schedule_update', JSON.stringify({ id: t.id, enabled: false }), ctx)
  assert.ok((stop.output as { ok: boolean }).ok)
  assert.equal((await db.getTask(t.id))!.nextRunAt, null)
})
await test('AI follow-ups off in Settings, and the per-chat cap', async () => {
  const chat = await newChat()
  const gate: WakeGate = { source: 'task', id: 'x', chatId: chat.id, aiMade: false, aiNotifies: false, state: { quiet: null, telegramSent: 0 } }
  const ctx = { userId: USER, chatId: chat.id, rootChatId: chat.id, wake: gate, userText: 'x' }
  await db.saveSettings(USER, { automation: { wakeBudget: 40, aiSchedule: false, aiPerChat: 2 } })
  const off = await executeLocalTool('schedule_create', JSON.stringify({ title: 'f', instructions: 'f', schedule: { in: '1h' } }), ctx)
  assert.ok(JSON.stringify(off.output).includes('turned off'))
  await db.saveSettings(USER, { automation: { wakeBudget: 40, aiSchedule: true, aiPerChat: 2 } })
  for (let i = 0; i < 2; i++) assert.ok(((await executeLocalTool('schedule_create', JSON.stringify({ title: `f${i}`, instructions: 'f', schedule: { in: `${i + 1}h` } }), typed(chat.id))).output as { ok: boolean }).ok)
  const cap = await executeLocalTool('schedule_create', JSON.stringify({ title: 'f3', instructions: 'f', schedule: { in: '3h' } }), typed(chat.id))
  assert.ok(JSON.stringify(cap.output).includes('limit is 2'))
  await db.saveSettings(USER, { automation: { wakeBudget: 40, aiSchedule: true, aiPerChat: 8 } })
})
await test('wake_quiet outside a wakeup is refused', async () => {
  const chat = await newChat()
  const r = await executeLocalTool('wake_quiet', JSON.stringify({ note: 'x' }), typed(chat.id))
  assert.ok(JSON.stringify(r.output).includes('only for a wakeup'))
})
await test('deleting a chat deletes the tasks that run in it', async () => {
  const chat = await newChat()
  const t = await rawTask({ chatId: chat.id, schedule: { kind: 'interval', every: 60, tz: 'America/New_York', days: 'all' } })
  await db.deleteChat(chat.id)
  assert.equal(await db.getTask(t.id), null)
})

await pool.query(`DELETE FROM ai_wakes WHERE user_id = $1`, [USER])
await db.deleteUser(USER)
console.log(`\n${passed} passed${process.exitCode ? ', some FAILED' : ''}`)
await pool.end()
process.exit(process.exitCode ?? 0)
