/**
 * Task rules shared by the routes, the AI tools and the scheduler — quotas, and turning loose input
 * (the Tasks page form, the AI's tool arguments) into a checked task. Deliberately free of any AI
 * imports so all of them can use it without an import cycle.
 */
import { MODEL_IDS } from '../../shared/models'
import { DEFAULT_TZ, describeSchedule, nextRun, nextRuns, runsPerDay, scheduleFromInput, type Schedule } from '../../shared/schedule'
import type { ChatMode, Task, TaskAction, TaskNotify, TaskRunIn } from '../../shared/types'

export const TASK_LIMITS = { daily: 2, occasional: 10 }

/** A schedule that runs about daily or more often takes a "daily" slot; rarer ones an occasional slot. */
export function isDailySchedule(s: Schedule, now = Date.now()): boolean {
  if (s.kind === 'once') return false
  return runsPerDay(s, now, { created: now }) >= 0.7
}

/** Effective quota for a user/kind. `null` = unlimited (admins by default, or an
 *  explicit admin override). A per-user override always wins over the role default. */
export function taskLimitFor(
  user: { role: string; taskDailyLimit: number | null; taskOccasionalLimit: number | null },
  daily: boolean,
): number | null {
  const override = daily ? user.taskDailyLimit : user.taskOccasionalLimit
  if (override != null) return override
  if (user.role === 'admin') return null
  return daily ? TASK_LIMITS.daily : TASK_LIMITS.occasional
}

/** The shortest gap between runs: an AI run takes a while and costs money, a reminder doesn't. */
export const MIN_GAP_SEC: Record<TaskAction, number> = { ai: 60, remind: 10 }

export interface TaskDraft {
  title: string
  instructions: string
  schedule: Schedule
  action: TaskAction
  runIn: TaskRunIn
  chatId: string | null
  notify: TaskNotify
  mode: ChatMode | null
  model: string | null
}

const NOTIFY = new Set<TaskNotify>(['app', 'telegram', 'both', 'auto'])
const MODES = new Set<ChatMode>(['fast', 'auto', 'expert', 'heavy'])

/**
 * Loose input → a checked task, or the reasons it isn't one. `base` is the task being edited
 * (missing fields keep its values). `defaultTz` is the zone of a schedule that names none.
 */
export function checkTaskInput(
  raw: Record<string, unknown>,
  o: { now: number; base?: Task | null; defaultTz?: string; created?: number },
): { ok: true; task: TaskDraft; warnings: string[] } | { ok: false; errors: string[] } {
  const errors: string[] = []
  const base = o.base ?? null
  const has = (k: string) => raw[k] !== undefined
  const action: TaskAction = has('action') ? (raw.action === 'remind' ? 'remind' : 'ai') : (base?.action ?? 'ai')
  const title = (has('title') ? String(raw.title ?? '') : (base?.title ?? '')).trim().slice(0, 120) || 'New task'
  const instructions = (has('instructions') ? String(raw.instructions ?? '') : (base?.instructions ?? '')).trim()
  if (!instructions) errors.push(action === 'remind' ? 'the reminder text is required' : 'instructions are required')
  let schedule: Schedule | null = base?.schedule ?? null
  if (has('schedule')) {
    const r = scheduleFromInput(raw.schedule, o.now, o.defaultTz ?? base?.schedule.tz ?? DEFAULT_TZ)
    if (r.ok) schedule = r.schedule
    else errors.push(...r.errors)
  }
  if (!schedule && !errors.length) errors.push('a schedule is required')
  let runIn: TaskRunIn = has('runIn') ? (raw.runIn === 'chat' ? 'chat' : 'new') : (base?.runIn ?? 'new')
  const chatId = has('chatId') ? (typeof raw.chatId === 'string' && raw.chatId ? raw.chatId : null) : (base?.chatId ?? null)
  if (runIn === 'chat' && !chatId) errors.push('pick the chat it runs in')
  if (runIn === 'new' && has('chatId') && chatId && !has('runIn')) runIn = 'chat'
  let notify: TaskNotify = has('notify') ? (NOTIFY.has(raw.notify as TaskNotify) ? (raw.notify as TaskNotify) : 'app') : (base?.notify ?? 'app')
  // Only an AI run in a chat can decide for itself; a report or a reminder is always worth sending.
  if (notify === 'auto' && (action === 'remind' || runIn === 'new')) notify = 'both'
  const mode = has('mode') ? (MODES.has(raw.mode as ChatMode) ? (raw.mode as ChatMode) : null) : (base?.mode ?? null)
  const model = has('model') ? (MODEL_IDS.includes(raw.model as string) ? (raw.model as string) : null) : (base?.model ?? null)
  if (errors.length || !schedule) return { ok: false, errors }

  const warnings: string[] = []
  const created = o.created ?? base?.createdAt ?? o.now
  const upcoming = nextRuns(schedule, o.now, { created, runs: base?.runCount ?? 0 }, 12)
  if (!upcoming.length) {
    errors.push(schedule.kind === 'once' ? 'that moment has already passed' : 'this schedule has no future runs (check its end, start and max runs)')
    return { ok: false, errors }
  }
  // The gap between runs.
  const min = MIN_GAP_SEC[action]
  let gap = Infinity
  if (schedule.kind === 'interval') gap = schedule.every!
  else for (let i = 1; i < upcoming.length; i++) gap = Math.min(gap, (upcoming[i] - upcoming[i - 1]) / 1000)
  if (gap < min)
    errors.push(
      action === 'ai'
        ? `AI runs need at least ${min} seconds between them (an AI run itself takes a while) — a reminder can repeat faster`
        : `reminders need at least ${min} seconds between them`,
    )
  if (errors.length) return { ok: false, errors }
  if (action === 'ai') {
    const perDay = runsPerDay(schedule, o.now, { created })
    if (perDay >= 20) warnings.push(`about ${Math.round(perDay)} AI runs a day — unlimited on the user’s own Grok subscription; when the API key pays, each counts against the daily AI-wakeup budget`)
  }
  return { ok: true, task: { title, instructions, schedule, action, runIn, chatId: runIn === 'chat' ? chatId : null, notify, mode, model }, warnings }
}

/** The first run of a checked task from now (null = none). */
export function firstRun(t: Pick<TaskDraft, 'schedule'>, now: number, created = now, runs = 0): number | null {
  return nextRun(t.schedule, now, { created, runs })
}

export const scheduleWords = describeSchedule
