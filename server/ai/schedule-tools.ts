/**
 * The AI's scheduling tools: a task that wakes it in THIS chat (the conversation is its context) or
 * produces a report in a new chat, or a plain reminder — any schedule from "in 90 seconds" or
 * "every 30 s in the session" to yearly. Inside a wakeup it may plan its own follow-up (within the
 * user's limits) and adjust or end the task that woke it, and call wake_quiet when a check found
 * nothing worth the user's attention.
 */
import { nanoid } from 'nanoid'
import * as db from '../db'
import { checkTaskInput, firstRun, isDailySchedule, taskLimitFor } from '../lib/task-schedule'
import { publish } from '../lib/user-events'
import { chatPlace, getAgent, setChatPlace, setTaskAgent } from '../lib/agents/db'
import { chatLink, plain, sendTelegram } from '../lib/notify'
import { epochToLocal, nextRuns, tzShort } from '../../shared/schedule'
import { userZone } from '../lib/user-zone'
import type { Task, ToolEvent } from '../../shared/types'
import { MODEL_IDS } from '../../shared/models'
import type { LocalToolContext, LocalToolResult } from './tools'

export const SCHEDULE_TOOL_NAMES = new Set(['schedule_create', 'schedule_list', 'schedule_update', 'schedule_delete', 'wake_quiet'])

const SCHEDULE_PROPS = {
  type: 'object',
  description:
    'WHEN it runs. kind picks the pattern, then only that kind’s fields: ' +
    'once → at ["YYYY-MM-DD HH:MM[:SS]", …] (one or several moments) OR in "90s" / "15m" / "2h" / "1d" (from now); ' +
    'interval → every "30s" / "5m" / "1h" (or seconds), optional window "session" (NYSE regular hours, lines up with 09:30) / "extended" / {from,to}, optional days; ' +
    'daily → times ["HH:MM[:SS]", …]; weekly → weekdays [0=Sun…6=Sat] + times; ' +
    'monthly → monthDays [1–31, -1 = last day] or nth {n: 1–5 or -1, weekday} + times, optional months [1–12] (quarterly = [1,4,7,10]); ' +
    'yearly → dates ["MM-DD"] + times; market → event premarket|open|close|afterhours + offsetMin (e.g. close, -15 = 15 min before the close; ' +
    'follows NYSE holidays and 13:00 early closes); cron → "sec min hour day month weekday". ' +
    'Common: tz (IANA, default America/New_York; the user\'s own zone, named in your instructions, when the time they gave is on their clock), ' +
    'days all|weekdays|trading (NYSE sessions only), start / end "YYYY-MM-DD HH:MM", maxRuns.',
  properties: {
    kind: { type: 'string', enum: ['once', 'interval', 'daily', 'weekly', 'monthly', 'yearly', 'market', 'cron'] },
    at: { type: 'array', items: { type: 'string' }, description: 'once: local moments "YYYY-MM-DD HH:MM[:SS]".' },
    in: { type: 'string', description: 'once: from now, e.g. "90s", "20m", "2h", "1d".' },
    every: { type: 'string', description: 'interval: "30s", "5m", "1h", "2d" (or a number of seconds).' },
    window: { description: 'interval / cron: "session" | "extended" | {"from":"HH:MM","to":"HH:MM"}.' },
    times: { type: 'array', items: { type: 'string' }, description: 'daily / weekly / monthly / yearly: "HH:MM" or "HH:MM:SS".' },
    weekdays: { type: 'array', items: { type: 'number' }, description: 'weekly: 0 = Sun … 6 = Sat.' },
    monthDays: { type: 'array', items: { type: 'number' }, description: 'monthly: 1–31, -1 = the last day.' },
    nth: { type: 'object', properties: { n: { type: 'number' }, weekday: { type: 'number' } }, description: 'monthly: e.g. {"n":1,"weekday":5} = the first Friday.' },
    months: { type: 'array', items: { type: 'number' }, description: 'monthly: only these months.' },
    dates: { type: 'array', items: { type: 'string' }, description: 'yearly: "MM-DD".' },
    event: { type: 'string', enum: ['premarket', 'open', 'close', 'afterhours'] },
    offsetMin: { type: 'number', description: 'market: minutes after the event (negative = before).' },
    cron: { type: 'string' },
    tz: { type: 'string' },
    days: { type: 'string', enum: ['all', 'weekdays', 'trading'] },
    start: { type: 'string' },
    end: { type: 'string' },
    maxRuns: { type: 'number' },
  },
  required: ['kind'],
}

export const scheduleToolSchemas = [
  {
    type: 'function' as const,
    name: 'schedule_create',
    description:
      'Schedule work for yourself or a reminder for the user — from seconds to years. Use it when the user asks for something later or ' +
      'repeatedly ("remind me", "every morning", "check PAYX at 09:25 Monday", "every 5 minutes in the session"), or when you tell them you ' +
      'will check again (say when). where = "this_chat" (default): you wake up IN this conversation with all of it as context — use it for ' +
      'follow-ups of what you discussed here; "new_chat": a standalone report in a fresh chat each run. action "remind" sends the text as ' +
      'is (no AI run). Confirm the schedule to the user in their words, in Eastern time and on their own clock.',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Short name.' },
        instructions: {
          type: 'string',
          description:
            'For an AI run: what YOU do at each run, written to yourself — what to check with which tools, the levels that matter and why, ' +
            'what to report, when to stay quiet and when to end the task. For a reminder: the message itself.',
        },
        schedule: SCHEDULE_PROPS,
        where: { type: 'string', enum: ['this_chat', 'new_chat'], description: 'Default this_chat.' },
        action: { type: 'string', enum: ['ai', 'remind'], description: 'Default ai.' },
        notify: {
          type: 'string',
          enum: ['app', 'telegram', 'both', 'auto'],
          description:
            'app = only in the app; telegram / both = every answer also to Telegram; auto = you decide each run (telegram_send only when it matters) — best for frequent checks. Default: auto for a chat task, both for a report or reminder.',
        },
        mode: { type: 'string', enum: ['fast', 'auto', 'expert', 'heavy'], description: 'AI mode of each run (default: the chat’s; a report: expert).' },
        model: { type: 'string', enum: [...MODEL_IDS] },
      },
      required: ['title', 'instructions', 'schedule'],
      additionalProperties: false,
    },
  },
  {
    type: 'function' as const,
    name: 'schedule_list',
    description:
      "The user's scheduled tasks with their next runs — this chat's (default) or all; long instructions are cut. With an id: that one task with its whole instructions (read it before you change them — schedule_update replaces them).",
    parameters: { type: 'object', properties: { scope: { type: 'string', enum: ['this_chat', 'all'] }, id: { type: 'string' } }, additionalProperties: false },
  },
  {
    type: 'function' as const,
    name: 'schedule_update',
    description: 'Change a scheduled task by id — only the fields given (schedule replaces the whole schedule). enabled false pauses it, true resumes.',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        title: { type: 'string' },
        instructions: { type: 'string' },
        schedule: SCHEDULE_PROPS,
        notify: { type: 'string', enum: ['app', 'telegram', 'both', 'auto'] },
        mode: { type: 'string', enum: ['fast', 'auto', 'expert', 'heavy'] },
        model: { type: 'string', enum: [...MODEL_IDS] },
        enabled: { type: 'boolean' },
      },
      required: ['id'],
      additionalProperties: false,
    },
  },
  {
    type: 'function' as const,
    name: 'schedule_delete',
    description: 'Delete a scheduled task by id (e.g. once it has done its job).',
    parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
  },
]

/** Only in a wakeup: end this check quietly. */
export const wakeQuietSchema = {
  type: 'function' as const,
  name: 'wake_quiet',
  description:
    'This wakeup found nothing worth the user’s attention: log it quietly with a one-line note (what you saw) — no notification, and ' +
    'the chat shows it collapsed. Call it INSTEAD of writing an answer, as your last step.',
  parameters: { type: 'object', properties: { note: { type: 'string', description: 'One line: e.g. "PAYX 101.80, in range, no news".' } }, required: ['note'], additionalProperties: false },
}

type Result = LocalToolResult
const fmt = (t: number, tz: string) => `${epochToLocal(t, tz).slice(0, 19)} ${tzShort(tz)}`

/** A task as the AI sees it (in a list its instructions are cut; asked for by id, they are whole). */
function brief(t: Task, whole = false) {
  const tz = t.schedule.tz
  return {
    id: t.id,
    title: t.title,
    schedule: t.scheduleText,
    where: t.runIn === 'chat' ? `chat ${t.chatId}${t.chatTitle ? ` “${t.chatTitle}”` : ''}` : 'a new chat each run',
    action: t.action,
    notify: t.notify,
    status: !t.enabled ? 'paused' : t.doneAt ? 'finished' : 'active',
    next: t.nextRunAt ? fmt(t.nextRunAt, tz) : null,
    runs: t.runCount,
    madeBy: t.createdBy,
    instructions: whole || t.instructions.length <= 400 ? t.instructions : `${t.instructions.slice(0, 400)}… (cut — schedule_list with id "${t.id}" shows all of it)`,
  }
}

export async function runScheduleTool(name: string, args: Record<string, unknown>, ctx: LocalToolContext, event: ToolEvent): Promise<Result> {
  const userId = ctx.userId ?? ''
  const done = (output: Record<string, unknown>, label: string): Result => ({ output, event: { ...event, status: 'done', label, output } })
  const fail = (error: string, extra: Record<string, unknown> = {}): Result => {
    const output = { ok: false, error, ...extra }
    return { output, event: { ...event, status: 'error', label: error.slice(0, 120), output } }
  }
  if (ctx.taskRun) {
    // A report does its work; the one thing it may do to its own schedule is end it, once its job is over.
    const own = ctx.chatId ? ((await db.getChat(ctx.chatId))?.taskId ?? null) : null
    if (!(name === 'schedule_delete' && own && String(args.id ?? '') === own))
      return fail(`A scheduled report does its work; the system handles scheduling and delivery.${own ? ` The one thing it may do is end itself — schedule_delete("${own}") — when its instructions say the job is over.` : ''}`)
  }
  const wake = ctx.wake
  const chatId = wake?.chatId ?? ctx.rootChatId ?? ctx.chatId ?? null
  const settings = await db.getSettings(userId)
  const changed = () => publish(userId, { type: 'tasks' })

  if (name === 'wake_quiet') {
    if (!wake) return fail('wake_quiet is only for a wakeup — just answer the user.')
    const note = String(args.note ?? '').trim().slice(0, 300) || 'Nothing new.'
    wake.state.quiet = note
    return done({ ok: true, note: 'Logged quietly. Stop here — do not write an answer.' }, `Quiet check — ${note}`)
  }

  if (name === 'schedule_list') {
    if (args.id) {
      const t = await db.getTask(String(args.id))
      if (!t || (await db.getTaskUserId(t.id)) !== userId) return fail(`task ${String(args.id)} not found`)
      return done({ task: brief(t, true) }, `“${t.title}”`)
    }
    const all = args.scope === 'all' || !chatId ? await db.listTasks(userId) : await db.listChatTasks(userId, chatId)
    const tasks = all.filter((t) => !t.doneAt || Date.now() - t.doneAt < 3 * 86_400_000).map((t) => brief(t))
    return done({ tasks }, `${tasks.length} scheduled task(s)`)
  }

  // An id must be the user's — and inside a wakeup, a task of this chat.
  const ownTask = async (id: string): Promise<Task | string> => {
    const t = await db.getTask(id)
    if (!t || (await db.getTaskUserId(id)) !== userId) return `task ${id} not found`
    if (wake && t.chatId !== wake.chatId) return 'from a wakeup you can change only this chat’s tasks'
    return t
  }

  if (name === 'schedule_delete') {
    const t = await ownTask(String(args.id ?? ''))
    if (typeof t === 'string') return fail(t)
    await db.deleteTask(t.id)
    changed()
    return done({ ok: true, deleted: t.id }, `Deleted “${t.title}”`)
  }

  const now = Date.now()
  if (name === 'schedule_update') {
    const cur = await ownTask(String(args.id ?? ''))
    if (typeof cur === 'string') return fail(cur)
    const { id: _id, enabled, ...rest } = args
    const r = checkTaskInput(rest, { now, base: cur })
    if (!r.ok) return fail('The change does not work — fix these and call again.', { errors: r.errors })
    const on = enabled === undefined ? cur.enabled : !!enabled
    const next = on ? firstRun(r.task, now, cur.createdAt, cur.runCount) : null
    const t = (await db.updateTask(cur.id, { ...r.task, enabled: on, nextRunAt: next, doneAt: on && next == null ? now : null }))!
    changed()
    return done({ ok: true, task: brief(t), ...(r.warnings.length ? { warnings: r.warnings } : {}) }, `Updated “${t.title}” — ${on ? t.scheduleText : 'paused'}`)
  }

  // schedule_create
  const where = args.where === 'new_chat' ? 'new' : 'chat'
  if (where === 'chat' && !chatId) return fail('no chat to run in — use where "new_chat"')
  if (wake && where === 'new') return fail('from a wakeup you can schedule only a follow-up in this chat')
  if (wake && !settings.automation.aiSchedule) return fail('the user turned off AI-scheduled follow-ups (Settings → Automations) — say what you would check instead')
  if (where === 'chat') {
    const mine = (await db.listChatTasks(userId, chatId!)).filter((t) => t.createdBy === 'ai' && t.enabled && !t.doneAt)
    if (mine.length >= settings.automation.aiPerChat)
      return fail(`this chat already has ${mine.length} active AI-made schedules (the limit is ${settings.automation.aiPerChat}) — update or delete one first`, {
        existing: mine.map((t) => brief(t)),
      })
  }
  const notifyDefault = where === 'chat' && args.action !== 'remind' ? 'auto' : 'both'
  const input = { ...args, runIn: where, chatId: where === 'chat' ? chatId : null, notify: args.notify ?? notifyDefault }
  const r = checkTaskInput(input, { now })
  if (!r.ok) return fail('The schedule does not work — fix these and call again.', { errors: r.errors })
  const user = await db.getUserById(userId)
  const daily = isDailySchedule(r.task.schedule, now)
  const cap = user ? taskLimitFor(user, daily) : daily ? 2 : 10
  if (cap != null) {
    const used = (await db.listTasks(userId)).filter((t) => t.enabled && !t.doneAt && isDailySchedule(t.schedule, now) === daily).length
    if (used >= cap) return fail(`task limit reached (${cap} ${daily ? 'daily' : 'occasional'}) — an admin can raise it`)
  }
  // Asked for by another agent (on the user's word): the routine is this agent's own, so it wakes in a conversation
  // of its own on this agent's page — not in the talk between the two agents.
  let task = r.task
  let own: string | null = null
  if (where === 'chat' && ctx.nested && ctx.agent) {
    const me = await getAgent(userId, ctx.agent.id)
    const from = ctx.chatId ? (await chatPlace(ctx.chatId)).wire?.from : null
    const asker = from ? await getAgent(userId, from) : null
    const chat = await db.createChat(String(r.task.title).slice(0, 60), null, ctx.agent.id, userId)
    if (me) await setChatPlace(chat.id, { workspaceId: me.workspaceId })
    // (the two lines that open the conversation are said in the agent's own language)
    const tr = ctx.agent.lang ? /t[üu]rk/i.test(ctx.agent.lang) : /[çğıöşüÇĞİÖŞÜ]/.test(`${r.task.title} ${r.task.instructions}`)
    await db.addMessage({
      id: nanoid(),
      chatId: chat.id,
      role: 'user',
      content: `${tr ? 'Bunu kendi rutinin olarak kur (kullanıcı benim aracılığımla istedi):' : 'Set this up as a routine of your own (the user asked for it through me):'}\n\n${r.task.instructions}`,
      meta: { trigger: { kind: 'agent', id: asker?.id ?? ctx.agent.id, title: asker?.name ?? ctx.agent.name } },
      createdAt: now,
    })
    await db.addMessage({
      id: nanoid(),
      chatId: chat.id,
      role: 'assistant',
      content: tr ? `Rutin kuruldu: “${r.task.title}”. Kendi başıma çalıştırıp bulduklarımı bu sohbete yazacağım.` : `Routine set up: “${r.task.title}”. I run it by myself and write what I find in this conversation.`,
      meta: { agent: { id: ctx.agent.id, name: ctx.agent.name } },
      createdAt: now + 1,
    })
    task = { ...r.task, chatId: chat.id }
    own = chat.id
  }
  const t = await db.createTask({ userId, ...task, createdBy: 'ai', nextRunAt: firstRun(task, now) })
  // The routine belongs to the agent that made it (a report has no conversation to tell by).
  if (ctx.agent) await setTaskAgent(t.id, ctx.agent.id)
  if (own) publish(userId, { type: 'agents' })
  changed()
  const tz = t.schedule.tz
  // each run in the schedule's own zone, and beside it on the other clock that matters: the user's, or the market's
  const theirs = await userZone(userId)
  const other = theirs && theirs !== tz ? theirs : tz !== 'America/New_York' ? 'America/New_York' : null
  const upcoming = nextRuns(t.schedule, now, { created: t.createdAt }, 3).map((x) => (other ? `${fmt(x, tz)} = ${fmt(x, other)}` : fmt(x, tz)))
  return done(
    {
      ok: true,
      task: brief(t),
      nextRuns: upcoming,
      ...(r.warnings.length ? { warnings: r.warnings } : {}),
      note: own
        ? 'It is your own routine now: it runs in a conversation of its own on your page and is listed under your routines. Tell the agent that asked, in one or two sentences, what will run when (ET and Turkish time). The id is for your tools only — never show it.'
        : 'Tell the user in one or two sentences what will run when (their time and ET) and how it reaches them. It is listed on your page under Routines, where they can pause or delete it. It is done: do not ask for approval, and never show the id (it is for your tools only).',
    },
    `Scheduled “${t.title}” — ${t.scheduleText}`,
  )
}

/** telegram_send inside a wakeup whose task lets the AI decide (notify = auto): at most two messages, the chat link added. */
export async function wakeTelegram(text: string, ctx: LocalToolContext, event: ToolEvent): Promise<Result | null> {
  const wake = ctx.wake
  if (!wake) return null
  if (!wake.aiNotifies) {
    const output = { ok: false, error: 'the system delivers this wakeup’s answer — just answer here' }
    return { output, event: { ...event, status: 'error', label: 'telegram_send — not in this wakeup', output } }
  }
  if (wake.state.telegramSent >= 2) {
    const output = { ok: false, error: 'already messaged the user twice in this wakeup' }
    return { output, event: { ...event, status: 'error', label: output.error, output } }
  }
  wake.state.telegramSent++
  await sendTelegram(ctx.userId ?? '', `${plain(text)}\n💬 ${chatLink(wake.chatId)}`)
  const output = { ok: true }
  return { output, event: { ...event, id: event.id ?? nanoid(8), status: 'done', label: 'Sent Telegram message', output } }
}
