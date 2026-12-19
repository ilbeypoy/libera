import { Hono } from 'hono'
import * as db from '../db'
import { runTask } from '../lib/tasks'
import { checkTaskInput, isDailySchedule, taskLimitFor, firstRun } from '../lib/task-schedule'
import { wakeBudget } from '../lib/wake'
import { publish } from '../lib/user-events'
import { DEFAULT_TZ, describeSchedule, nextRun, nextRuns, runsPerDay, scheduleFromInput } from '../../shared/schedule'
import type { SchedulePreview, Task, TaskLimits } from '../../shared/types'

export const tasks = new Hono()

async function activeCount(uid: string, daily: boolean, except?: string): Promise<number> {
  const now = Date.now()
  return (await db.listTasks(uid)).filter((t) => t.id !== except && t.enabled && !t.doneAt && isDailySchedule(t.schedule, now) === daily).length
}

async function limitsFor(uid: string): Promise<TaskLimits> {
  const user = await db.getUserById(uid)
  const cap = (daily: boolean) => (user ? taskLimitFor(user, daily) : daily ? 2 : 10)
  const d = cap(true)
  const o = cap(false)
  return {
    daily: { used: await activeCount(uid, true), max: d, unlimited: d == null },
    occasional: { used: await activeCount(uid, false), max: o, unlimited: o == null },
    wakes: await wakeBudget(uid),
  }
}

/** The chat must be the user's own. */
async function ownChat(uid: string, chatId: string | null): Promise<boolean> {
  return !chatId || (await db.getChatUserId(chatId)) === uid
}

const changed = (uid: string) => publish(uid, { type: 'tasks' })

// ── static routes first (so they win over /:id) ──────────────────
tasks.get('/', async (c) => c.json(await db.listTasks(c.get('user')!.id)))
tasks.get('/limits', async (c) => c.json(await limitsFor(c.get('user')!.id)))
tasks.get('/unread', async (c) => c.json({ count: await db.unreadRunCount(c.get('user')!.id) }))
tasks.post('/read', async (c) => {
  await db.markAllRunsRead(c.get('user')!.id)
  return c.json({ ok: true })
})
/** The tasks that run inside a chat (the chat's schedule strip). */
tasks.get('/chat/:chatId', async (c) => {
  const uid = c.get('user')!.id
  const chatId = c.req.param('chatId')
  if (!(await ownChat(uid, chatId))) return c.json({ error: 'not found' }, 404)
  return c.json(await db.listChatTasks(uid, chatId))
})
/** Every AI run no one typed, newest first (Settings → Automations). */
tasks.get('/wakes', async (c) => {
  const uid = c.get('user')!.id
  const rows = await db.listWakes(uid, 80)
  return c.json({
    budget: await wakeBudget(uid),
    wakes: rows.map((w) => ({ id: w.id, source: w.source, sourceId: w.source_id, chatId: w.chat_id, title: w.title, status: w.status, detail: w.detail, at: w.created_at, finishedAt: w.finished_at })),
  })
})
/** What a schedule means: its words, its next runs, its runs a day — or why it isn't one. */
tasks.post('/preview', async (c) => {
  const b = (await c.req.json().catch(() => ({}))) as { schedule?: unknown; created?: number; runs?: number }
  const now = Date.now()
  const r = scheduleFromInput(b.schedule, now, DEFAULT_TZ)
  if (!r.ok) return c.json({ ok: false, errors: r.errors } satisfies SchedulePreview)
  const ctx = { created: typeof b.created === 'number' ? b.created : now, runs: typeof b.runs === 'number' ? b.runs : 0 }
  return c.json({
    ok: true,
    text: describeSchedule(r.schedule),
    runs: nextRuns(r.schedule, now, ctx, 6),
    perDay: Math.round(runsPerDay(r.schedule, now, ctx) * 10) / 10,
  } satisfies SchedulePreview)
})

tasks.post('/', async (c) => {
  const uid = c.get('user')!.id
  const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>
  const now = Date.now()
  const r = checkTaskInput(body, { now })
  if (!r.ok) return c.json({ error: r.errors.join('; ') }, 400)
  if (!(await ownChat(uid, r.task.chatId))) return c.json({ error: 'chat not found' }, 404)
  const daily = isDailySchedule(r.task.schedule, now)
  const user = await db.getUserById(uid)
  const cap = user ? taskLimitFor(user, daily) : daily ? 2 : 10
  if (cap != null && (await activeCount(uid, daily)) >= cap)
    return c.json({ error: `You've reached your limit of ${cap} ${daily ? 'daily' : 'occasional'} tasks.` }, 400)
  const task = await db.createTask({ userId: uid, ...r.task, createdBy: 'user', nextRunAt: firstRun(r.task, now) })
  changed(uid)
  return c.json({ ...task, warnings: r.warnings })
})

tasks.patch('/:id', async (c) => {
  const uid = c.get('user')!.id
  const id = c.req.param('id')
  const cur = await db.getTask(id)
  if (!cur || (await db.getTaskUserId(id)) !== uid) return c.json({ error: 'not found' }, 404)
  const b = (await c.req.json().catch(() => ({}))) as Record<string, unknown>
  const now = Date.now()
  // Pause / resume only.
  if ('enabled' in b && Object.keys(b).length === 1) return c.json(await setEnabled(cur, !!b.enabled, uid))
  const r = checkTaskInput(b, { now, base: cur })
  if (!r.ok) return c.json({ error: r.errors.join('; ') }, 400)
  if (!(await ownChat(uid, r.task.chatId))) return c.json({ error: 'chat not found' }, 404)
  const enabled = b.enabled === undefined ? cur.enabled : !!b.enabled
  const next = enabled ? nextRun(r.task.schedule, now, { created: cur.createdAt, runs: cur.runCount }) : null
  const task = await db.updateTask(id, { ...r.task, enabled, nextRunAt: next, doneAt: enabled && next == null ? now : null })
  changed(uid)
  return c.json({ ...task, warnings: r.warnings })
})

async function setEnabled(t: Task, enabled: boolean, uid: string): Promise<Task | null> {
  const now = Date.now()
  const next = enabled ? nextRun(t.schedule, now, { created: t.createdAt, runs: t.runCount }) : null
  await db.setTaskEnabled(t.id, enabled, next, enabled && next == null ? now : null)
  changed(uid)
  return db.getTask(t.id)
}

tasks.delete('/:id', async (c) => {
  const uid = c.get('user')!.id
  const id = c.req.param('id')
  if ((await db.getTaskUserId(id)) !== uid) return c.json({ error: 'not found' }, 404)
  await db.deleteTask(id)
  changed(uid)
  return c.json({ ok: true })
})

tasks.get('/:id/runs', async (c) => {
  const id = c.req.param('id')
  if ((await db.getTaskUserId(id)) !== c.get('user')!.id) return c.json({ error: 'not found' }, 404)
  return c.json(await db.listTaskRuns(id))
})

// "Run now" — regardless of the schedule (doesn't count as a scheduled run or against the budget). A task
// that runs in its chat starts there (the app opens the chat and follows it live); a report is awaited.
tasks.post('/:id/run', async (c) => {
  const id = c.req.param('id')
  const t = await db.getTaskWithUser(id)
  if (!t || t.userId !== c.get('user')!.id) return c.json({ error: 'not found' }, 404)
  if (t.runIn === 'chat' && t.chatId) {
    void runTask(t, { manual: true }).catch((e) => console.error('[tasks] run now', e instanceof Error ? e.message : e))
    return c.json({ started: true, chatId: t.chatId })
  }
  return c.json(await runTask(t, { manual: true }))
})

tasks.post('/runs/:id/read', async (c) => {
  await db.markRunRead(c.req.param('id'), c.get('user')!.id)
  return c.json({ ok: true })
})
