import { nanoid } from 'nanoid'
import * as db from '../db'
import { epochToLocal, nextRun, tzShort, zonedParts } from '../../shared/schedule'
import { alsoTheirs, userLang, userZone } from './user-zone'
import type { Task, TaskRun } from '../../shared/types'
import { wake, type WakeResult } from './wake'
import { chatLink, plain, sendTelegram } from './notify'
import { publish } from './user-events'
import { taskAgent } from './agents/db'

/**
 * Scheduled tasks: the runtime (an AI run in the task's own chat, a report in a new chat, or a plain
 * reminder) and the scheduler — a one-second clock over each task's precomputed next run, so a task
 * can run at 09:29:45 or every 30 seconds as well as yearly. The schedule math is shared/schedule.ts.
 *
 * Each run is CLAIMED in the database before it starts (next_run_at moves on atomically), so a slow
 * run, a restart or a second process can never run it twice. A run due while the server was down
 * runs late when that is still useful (15 minutes; a one-off moment 2 hours), else it is recorded
 * as missed and the task moves on.
 */

const GRACE_MS = 15 * 60_000
const GRACE_ONCE_MS = 2 * 3600_000

const short = (s: string) => plain(s).slice(0, 600)

/** "Mon 28 Sep 08:30:00 ET (07:30 CDT)": Eastern, and the user's own clock when that is another one. */
function momentText(ms: number, tz: string | null = null): string {
  const et = zonedParts(ms, 'America/New_York')
  const wd = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][et.wd]
  const hms = (p: typeof et) => `${String(p.hh).padStart(2, '0')}:${String(p.mm).padStart(2, '0')}:${String(p.ss).padStart(2, '0')}`
  return `${wd} ${et.date} ${hms(et)} ET${alsoTheirs(ms, tz)}`
}

const NOTIFY_LINE: Record<Task['notify'], string> = {
  telegram: "The system sends your answer to the user's Telegram (plain text, with a link to this chat) — don't call telegram_send.",
  both: "The system sends your answer to the user's Telegram (plain text, with a link to this chat) — don't call telegram_send.",
  app: 'Your answer stays in the app (no Telegram) — don’t call telegram_send.',
  auto:
    "You decide about Telegram: call telegram_send (one short plain-text message; the link to this chat is added) ONLY when what you " +
    'found needs the user now — a level broke, the plan changed, something they asked to hear about. Otherwise just answer here.',
}

/** The turn's instructions when a task wakes the AI inside its chat. */
export function chatTaskPrompt(t: Task, runNo: number, others: Task[], lateMin = 0, tz: string | null = null): string {
  const next = t.nextRunAt ? momentText(t.nextRunAt, tz) : 'none — this is its last run'
  const siblings = others.filter((x) => x.id !== t.id && x.enabled && !x.doneAt)
  return (
    `# SCHEDULED WAKEUP — “${t.title}” (task ${t.id}, run #${runNo}${t.schedule.maxRuns ? ` of ${t.schedule.maxRuns}` : ''})\n` +
    `Schedule: ${t.scheduleText}. Now: ${momentText(Date.now(), tz)}${lateMin ? ` — ${lateMin} min late (the server was busy or restarting)` : ''}. Next run: ${next}.\n` +
    `This was scheduled in this conversation — the messages above are its background (the plan, the levels, what the user wants).\n\n` +
    `## What to do now\n${t.instructions}\n\n` +
    `## How a wakeup works\n` +
    `- Do it now with FRESH data (quotes, news, the worker's state…) — never repeat numbers from earlier messages as if they were current.\n` +
    `- Answer in the user's language, briefly: what you checked, what you found, what it means for the plan.\n` +
    `- Nothing worth the user's attention (no change, no level hit, nothing new)? Call wake_quiet with a one-line note (e.g. "PAYX 101.80, in range, no news") ` +
    `INSTEAD of writing an answer — the check is logged quietly: no notification, no clutter in the chat.\n` +
    `- ${NOTIFY_LINE[t.notify]}\n` +
    `- You can adjust this schedule: schedule_update("${t.id}", …) to change or pause it, schedule_delete("${t.id}") once it has done its job (the level broke, ` +
    `the trade is over, the event passed), or schedule_create for a one-off follow-up in this chat. Mention it in your answer.\n` +
    `- No orders and no new workers from a wakeup. An existing worker may get a change card (worker_draft with revises = its id) — the user approves it.` +
    (siblings.length ? `\n- This chat's other schedules: ${siblings.map((x) => `${x.id} “${x.title}” (${x.scheduleText})`).join('; ')}.` : '')
  )
}

/** The turn's instructions when a report task runs in a fresh chat. */
function reportPrompt(t: Task, stamp: string, toTg: boolean): string {
  // The saved prompt often READS like a scheduling request ("every morning do X") — without this
  // framing the AI would just create ANOTHER task. Make it crystal clear this is the task FIRING NOW.
  return (
    `# SCHEDULED TASK — EXECUTE IT NOW (do NOT create a task)\n` +
    `You are running your saved automated task **"${t.title}"**, firing right now (${stamp}). ` +
    `ACTUALLY CARRY OUT the instructions below and PRODUCE THE FULL REPORT as your answer — do the research, pull REAL data (md_*/EODHD screener, x_search, web_fetch, run_python), run the analysis. ` +
    `Scheduling AND delivery are already handled by the system, so: do NOT create / schedule / update / mention any task, and do NOT call telegram_send or any notify tool — just write the report as your message${toTg ? ' (the system sends it to Telegram)' : ''}. Answer in the language the instructions ask for.\n\n` +
    `One exception: if the instructions below say when this job is OVER (a date, an event, a level, "until …") and that has now happened, ` +
    `end it after writing the report with schedule_delete("${t.id}") and say in the report that it was the last one. Never delete it for any other reason.\n\n` +
    `--- TASK INSTRUCTIONS ---\n${t.instructions}`
  )
}

/** Run a task once (the scheduler, or the user's "Run now"). */
export async function runTask(t: db.TaskWithUser, o: { manual?: boolean; lateMin?: number } = {}): Promise<TaskRun> {
  const runNo = t.runCount + (o.manual ? 1 : 0)
  const record = async (chatId: string | null, summary: string, status: TaskRun['status']) => {
    const run = await db.addTaskRun({ taskId: t.id, userId: t.userId, chatId, title: t.title, summary, status })
    publish(t.userId, { type: 'tasks' })
    return run
  }
  const user = await db.getUserById(t.userId)
  if (user?.tokenLimit != null && user.tokensIn + user.tokensOut >= user.tokenLimit) return record(null, 'Skipped — token usage limit reached.', 'skipped')
  const toTg = t.notify === 'telegram' || t.notify === 'both'

  // A reminder: the text itself, no AI.
  if (t.action === 'remind') {
    const text = `⏰ ${t.title}${t.instructions && t.instructions !== t.title ? `\n${t.instructions}` : ''}`
    let chatId: string | null = null
    if (t.runIn === 'chat' && t.chatId && (await db.getChat(t.chatId))) {
      chatId = t.chatId
      await db.addMessage({ id: nanoid(), chatId, role: 'assistant', content: text, meta: { trigger: { kind: 'task', id: t.id, title: t.title } }, createdAt: Date.now() })
      publish(t.userId, { type: 'wake', chatId, phase: 'done', title: t.title })
    }
    if (toTg) await sendTelegram(t.userId, chatId ? `${text}\n💬 ${chatLink(chatId)}` : text)
    return record(chatId, short(text), 'ok')
  }

  let r: WakeResult
  if (t.runIn === 'chat' && t.chatId) {
    const others = await db.listChatTasks(t.userId, t.chatId)
    r = await wake({
      userId: t.userId,
      source: 'task',
      sourceId: t.id,
      title: t.title,
      chatId: t.chatId,
      trigger: await userLang(t.userId).then(({ tr }) =>
        tr
          ? `⏰ ${t.title} — ${o.manual ? 'elle çalıştırıldı' : `zamanlanmış çalışma #${runNo}`}${o.lateMin ? ` (${o.lateMin} dk gecikmeli)` : ''}`
          : `⏰ ${t.title} — ${o.manual ? 'run by hand' : `scheduled run #${runNo}`}${o.lateMin ? ` (${o.lateMin} min late)` : ''}`,
      ),
      prompt: chatTaskPrompt(t, runNo, others, o.lateMin, await userZone(t.userId)),
      mode: t.mode,
      model: t.model,
      aiMade: t.createdBy === 'ai',
      aiNotifies: t.notify === 'auto',
      telegram: toTg ? { header: `⏰ ${t.title}`, full: true } : null,
      budget: !o.manual,
    })
  } else {
    const stamp = `${epochToLocal(Date.now(), t.schedule.tz).slice(0, 16)} ${tzShort(t.schedule.tz)}`
    r = await wake({
      userId: t.userId,
      source: 'task',
      sourceId: t.id,
      title: t.title,
      chatId: null,
      newChatTitle: `${t.title} · ${stamp.slice(0, 10)}`,
      hiddenTaskId: t.id,
      agentId: (await taskAgent(t.userId, t.id))?.id ?? null,
      trigger: t.instructions,
      prompt: reportPrompt(t, stamp, toTg),
      mode: t.mode ?? 'expert', // a scheduled report runs deep by default
      model: t.model,
      maxSteps: 30, // a deep multi-stock screen needs many tool round-trips (background run, latency irrelevant)
      report: true,
      telegram: toTg ? { header: `🗓️ ${t.title}`, full: true } : null,
      budget: !o.manual,
    })
  }
  return record(r.chatId, short(r.text) || '(no content)', r.status === 'quiet' ? 'quiet' : r.status)
}

/* ── the scheduler ───────────────────────────────────────────────────── */

class TaskScheduler {
  private ticking = false
  private inFlight = new Set<string>()
  private started = false

  start(): void {
    if (this.started) return
    this.started = true
    void migrateTasks()
      .catch((e) => console.error('[tasks] migrate', e instanceof Error ? e.message : e))
      .finally(() => {
        setInterval(() => void this.tick(), 1000).unref?.()
      })
  }

  /** Tests: one pass over one user's due tasks (other users' tasks are left alone). */
  async __tick(onlyUser: string): Promise<void> {
    return this.tick(onlyUser)
  }
  /** Tests: wait for the runs this process started. */
  __busy(): boolean {
    return this.inFlight.size > 0
  }

  /** Every second: the tasks due now (an indexed query over a handful of rows). */
  private async tick(onlyUser?: string): Promise<void> {
    if (this.ticking) return
    this.ticking = true
    try {
      for (const t of await db.listDueTasks(Date.now())) if (!onlyUser || t.userId === onlyUser) await this.fire(t)
    } catch (e) {
      console.error('[tasks] tick', e instanceof Error ? e.message : e)
    } finally {
      this.ticking = false
    }
  }

  private async fire(t: db.TaskWithUser): Promise<void> {
    const now = Date.now()
    const due = t.nextRunAt!
    const late = now - due
    const missed = late > (t.schedule.kind === 'once' ? GRACE_ONCE_MS : GRACE_MS)
    const busy = this.inFlight.has(t.id)
    const counted = !missed && !busy
    const next = nextRun(t.schedule, Math.max(now, due), { created: t.createdAt, runs: t.runCount + (counted ? 1 : 0) })
    if (!(await db.claimTaskRun(t.id, due, { nextRunAt: next, counted, at: now }))) return
    if (missed || busy) {
      await db.addTaskRun({
        taskId: t.id,
        userId: t.userId,
        chatId: t.chatId,
        title: t.title,
        summary: await userZone(t.userId).then((tz) => (missed ? `Missed the run due ${momentText(due, tz)} — the server was down then.` : `Skipped the run due ${momentText(due, tz)} — the previous run was still going.`)),
        status: 'skipped',
      })
      publish(t.userId, { type: 'tasks' })
      return
    }
    this.inFlight.add(t.id)
    const lateMin = late > 90_000 ? Math.round(late / 60_000) : 0
    void runTask({ ...t, runCount: t.runCount + 1, nextRunAt: next }, { lateMin })
      .catch((e) => console.error('[tasks] run', t.id, e instanceof Error ? e.message : e))
      .finally(() => this.inFlight.delete(t.id))
  }
}

export const taskScheduler = new TaskScheduler()

export function startTaskScheduler(): void {
  taskScheduler.start()
}

/**
 * Tasks saved before schedules existed: their frequency / time become a schedule, their next run is
 * worked out, and a one-off check the AI made in a chat now runs IN that chat (what it was for).
 */
export async function migrateTasks(): Promise<void> {
  for (const r of await db.listUnscheduledTaskRows()) {
    const schedule = db.legacySchedule(r)
    let chatId: string | null = null
    if (r.frequency === 'once' && r.enabled) chatId = await db.findTaskOriginChat(r.id)
    const next = r.enabled ? nextRun(schedule, Date.now(), { created: r.created_at }) : null
    await db.updateTask(r.id, {
      schedule,
      runIn: chatId ? 'chat' : 'new',
      chatId,
      nextRunAt: next,
      doneAt: r.enabled && next == null ? Date.now() : null,
    })
    console.log(`[tasks] moved "${r.title}" to a schedule${chatId ? ` — runs in chat ${chatId}` : ''}; next ${next ? new Date(next).toISOString() : 'none'}`)
  }
}
