/**
 * Waking the AI without the user typing: a scheduled task, a watcher, a market scan or a worker
 * calling back. One runner for all of them:
 *
 *  1. the daily AI-wakeup budget (Settings → Automations) — a wakeup past it is skipped and the user
 *     told once that day;
 *  2. the chat: its own (the conversation is the context) or a fresh one (a report); wakeups of one
 *     chat run one at a time, after an answer the user is waiting for;
 *  3. the run streams like a typed turn (an open chat shows it live), its trigger line and answer
 *     are saved with `meta.trigger`; a check that found nothing worth attention ends quietly
 *     (wake_quiet) — kept, collapsed, left out of later context, not sent anywhere;
 *  4. usage is billed like a typed turn, the chat compacts when it grows, and the answer goes to
 *     Telegram with a link to the chat when asked to.
 */
import { nanoid } from 'nanoid'
import * as db from '../db'
import { runConversation } from '../ai/run'
import { aiBlockedReason, recordXaiUsage, withXaiRun, xaiRunFor } from '../ai/xai-auth'
import { compactChat, shouldCompact } from '../ai/compact'
import { zonedParts } from '../../shared/schedule'
import type { ChatMessage, ChatMode } from '../../shared/types'
import { isGenerating, startGeneration } from './generation'
import { publish } from './user-events'
import { setUnread } from './agents/db'
import { APP_URL, chatLink, plain, sendTelegram } from './notify'

export { chatLink, plain, sendTelegram }

export type WakeSource = 'task' | 'worker' | 'watch' | 'scan'

/** What a woken run may do (tools read it; see LocalToolContext.wake). */
export interface WakeGate {
  source: WakeSource
  id: string
  chatId: string
  /** The AI made the automation itself — its words are not a user command. */
  aiMade: boolean
  /** notify = auto: the AI itself decides whether to message Telegram (telegram_send is open, once). */
  aiNotifies: boolean
  /** Filled by the tools during the run. */
  state: { quiet: string | null; telegramSent: number }
}

export interface WakeRequest {
  userId: string
  source: WakeSource
  sourceId: string
  title: string
  /** Run inside this chat; null → a new chat called `newChatTitle`. */
  chatId: string | null
  newChatTitle?: string
  /** A new chat stays out of the sidebar (a report's run chat, reached from its history). */
  hiddenTaskId?: string
  /** The agent a new chat belongs to (the routine's own agent writes its report; unset: the main agent). */
  agentId?: string | null
  /** The line the chat shows for this wakeup ("⏰ …"). */
  trigger: string
  /** The turn's instructions for the AI. */
  prompt: string
  mode?: ChatMode | null
  model?: string | null
  maxSteps?: number
  /** A report run (new chat): it produces the report, it never schedules or messages. */
  report?: boolean
  /** A worker callback: only a change card for this worker. */
  callbackOf?: string
  aiMade?: boolean
  aiNotifies?: boolean
  /** Attach the trade-worker tools (default: the chat's own Trading switch). */
  trading?: boolean
  /** Telegram after the run (skipped for quiet runs and when the AI notifies itself). */
  telegram?: { header: string; full: boolean; footer?: string } | null
  /** false = don't count against the daily budget (a test run the user pressed). */
  budget?: boolean
}

export interface WakeResult {
  status: 'ok' | 'quiet' | 'error' | 'skipped'
  chatId: string | null
  message: ChatMessage | null
  /** The answer's text (or the quiet note / the reason it was skipped / the error). */
  text: string
}

/** The budget day: US Eastern, like everything market-side. */
export const wakeDay = (ms = Date.now()) => zonedParts(ms, 'America/New_York').date

const WAIT_BUSY_MS = 15 * 60_000
const chains = new Map<string, Promise<unknown>>()
const budgetNoticeSent = new Map<string, string>()

/** Does the user's own Grok subscription pay for a run right now (else the server's API key does)? */
async function onSubscription(userId: string): Promise<boolean> {
  const plan = await xaiRunFor(userId).catch(() => null)
  return plan?.mode === 'subscription'
}

/**
 * The user's budget today: {used, max, unlimited}. The budget limits what the paid API key spends:
 * while the user's own Grok subscription pays, wakeups are unlimited and not counted.
 */
export async function wakeBudget(userId: string): Promise<{ used: number; max: number; unlimited: boolean }> {
  const s = await db.getSettings(userId)
  return { used: await db.countWakes(userId, wakeDay()), max: s.automation.wakeBudget, unlimited: await onSubscription(userId) }
}

type Runner = (o: {
  userId: string
  chatId: string
  history: ChatMessage[]
  summary: string | null
  prompt: string
  mode: ChatMode | null
  model: string | null
  maxSteps: number
  trading: boolean
  report: boolean
  callbackOf?: string
  gate: WakeGate
  emit: Parameters<Parameters<typeof startGeneration>[1]>[0]
  signal: AbortSignal
}) => Promise<ChatMessage>

const aiRunner: Runner = async (o) => {
  const xaiRun = await xaiRunFor(o.userId)
  const msg = await withXaiRun(xaiRun, () =>
    runConversation({
      chatId: o.chatId,
      userId: o.userId,
      history: o.history,
      summary: o.summary,
      userText: o.prompt,
      liveSearch: true,
      trading: o.trading,
      taskRun: o.report,
      callbackOf: o.callbackOf,
      wake: o.report ? undefined : o.gate,
      mode: o.mode ?? undefined,
      model: o.model ?? undefined,
      maxSteps: o.maxSteps,
      emit: o.emit,
      signal: o.signal,
    }),
  )
  if (xaiRun) await recordXaiUsage(o.userId, o.chatId, msg.meta?.model ?? null, xaiRun)
  else
    await db.addUsage(o.userId, o.chatId, msg.meta?.model ?? null, msg.meta?.usage?.input ?? 0, msg.meta?.usage?.output ?? 0, {
      costUsd: msg.meta?.usage?.costUsd ?? null,
    })
  return msg
}

let runner: Runner = aiRunner
let sender: (userId: string, text: string) => Promise<void> = sendTelegram

/** Tests: a fake AI run and a captured Telegram. */
export function __setWakeTransport(o: { runner?: Runner; send?: (userId: string, text: string) => Promise<void> }): void {
  if (o.runner) runner = o.runner
  if (o.send) sender = o.send
}

/** Messages the AI sees: quiet wakeups are left out (the last one stays, so it knows the latest check). */
export function contextOf(all: ChatMessage[], compactedAt: number | null): ChatMessage[] {
  const live = compactedAt != null ? all.filter((m) => m.createdAt > compactedAt) : all
  let lastQuiet = -1
  live.forEach((m, i) => {
    if (m.meta?.quiet && m.role === 'assistant') lastQuiet = i
  })
  return live.filter((m, i) => !m.meta?.quiet || i === lastQuiet || i === lastQuiet - 1)
}

/** Run one wakeup (queued behind the chat's other wakeups). */
export function wake(req: WakeRequest): Promise<WakeResult> {
  const key = req.chatId ?? `new:${req.sourceId}:${nanoid(6)}`
  const prev = chains.get(key) ?? Promise.resolve()
  const next = prev.catch(() => {}).then(() => runWake(req))
  chains.set(key, next)
  void next.finally(() => {
    if (chains.get(key) === next) chains.delete(key)
  })
  return next
}

async function runWake(req: WakeRequest): Promise<WakeResult> {
  const day = wakeDay()
  // No run without an account to pay for it: only the admin's wakeups may use the server's key.
  const blocked = runner === aiRunner ? await aiBlockedReason(req.userId) : null // (a test's own runner needs no account)
  if (blocked) return { status: 'skipped', chatId: req.chatId ?? null, message: null, text: `Skipped — ${blocked}` }
  const settings = await db.getSettings(req.userId)
  // 1. The budget — only when the paid API key would answer (the user's own subscription is unlimited).
  const subscribed = await onSubscription(req.userId)
  const via = subscribed ? 'subscription' : 'api'
  if (req.budget !== false && !subscribed) {
    const used = await db.countWakes(req.userId, day)
    const max = settings.automation.wakeBudget
    if (used >= max) {
      const text = `Skipped — today's AI-wakeup budget (${max}) is used up`
      await db.addWake({ user_id: req.userId, source: req.source, source_id: req.sourceId, chat_id: req.chatId, title: req.title, status: 'skipped', detail: text, day, finished: true, via })
      if (budgetNoticeSent.get(req.userId) !== day) {
        budgetNoticeSent.set(req.userId, day)
        await sender(
          req.userId,
          `⚠️ Günlük AI uyandırma bütçesi doldu (${max}) — şu an Grok aboneliği yerine API anahtarı çalışıyor. Abonelik geri gelene kadar kalan zamanlanmış görevler, izleyiciler ve taramalar AI'yı çalıştırmadan atlanacak.\n` +
            `Artırmak için: Ayarlar → Automations — ${APP_URL}`,
        )
      }
      return { status: 'skipped', chatId: req.chatId, message: null, text }
    }
  }

  // 2. The chat.
  let chat = req.chatId ? await db.getChat(req.chatId) : null
  // The AI is woken only in a chat of the user it runs for (whatever stored the chat id — a task, a watcher, a
  // worker — a chat of someone else is treated as gone: never read, never written).
  if (chat && (await db.getChatUserId(chat.id)) !== req.userId) {
    console.warn(`[wake] ${req.source} ${req.sourceId}: chat ${chat.id} is not user ${req.userId}'s — skipped`)
    chat = null
  }
  if (req.chatId && !chat) {
    const text = 'Skipped — its chat was deleted'
    await db.addWake({ user_id: req.userId, source: req.source, source_id: req.sourceId, chat_id: null, title: req.title, status: 'skipped', detail: text, day, finished: true })
    return { status: 'skipped', chatId: null, message: null, text }
  }
  if (!chat) chat = await db.createChat(req.newChatTitle ?? req.title, null, req.agentId ?? null, req.userId, req.hiddenTaskId ?? null)
  const chatId = chat.id
  const wakeId = await db.addWake({ user_id: req.userId, source: req.source, source_id: req.sourceId, chat_id: chatId, title: req.title, status: 'running', detail: '', day, via })
  // An answer the user is waiting for in this chat goes first.
  const waitFrom = Date.now()
  while (isGenerating(chatId) && Date.now() - waitFrom < WAIT_BUSY_MS) await new Promise((r) => setTimeout(r, 2000))
  if (isGenerating(chatId)) {
    const text = 'Skipped — the chat was busy with another answer for 15 minutes'
    await db.finishWake(wakeId, 'skipped', text)
    return { status: 'skipped', chatId, message: null, text }
  }

  // 3. The run.
  chat = (await db.getChat(chatId)) ?? chat
  const trigger = { kind: req.source, id: req.sourceId, title: req.title }
  const history = contextOf(await db.listMessages(chatId), chat.compactedAt)
  const summary = chat.compactedAt != null ? await db.getChatSummary(chatId) : null
  const triggerMsgId = nanoid()
  const triggerAt = Date.now()
  await db.addMessage({ id: triggerMsgId, chatId, role: 'user', content: req.trigger, meta: { trigger }, createdAt: triggerAt })
  const gate: WakeGate = {
    source: req.source,
    id: req.sourceId,
    chatId,
    aiMade: !!req.aiMade,
    aiNotifies: !!req.aiNotifies,
    state: { quiet: null, telegramSent: 0 },
  }
  const user = await db.getUserById(req.userId)
  const trading = req.trading ?? (!!user && !!chat.trading)
  let answer: ChatMessage | null = null
  let failure: string | null = null
  const gen = startGeneration(chatId, async (emit, signal) => {
    try {
      const msg = await runner({
        userId: req.userId,
        chatId,
        history,
        summary,
        prompt: req.prompt,
        // Heavy (a panel of agents) is for a question the user sits with — a wakeup runs as expert at most.
        mode: ((m) => (m === 'heavy' && !req.report ? 'expert' : m))(req.mode ?? chat!.mode ?? null),
        model: req.model ?? chat!.model ?? null,
        maxSteps: req.maxSteps ?? 25,
        trading,
        report: !!req.report,
        callbackOf: req.callbackOf,
        gate,
        emit,
        signal,
      })
      const quiet = gate.state.quiet
      answer = {
        ...msg,
        content: quiet ? `🔕 ${quiet}` : msg.content,
        meta: { ...msg.meta, trigger, ...(quiet ? { quiet: true } : {}) },
        // Always after its trigger line (a fast run can finish within the same millisecond).
        createdAt: Math.max(msg.createdAt, triggerAt + 1),
      }
      await db.addMessage(answer)
      if (quiet) await db.setMessageMeta(triggerMsgId, { trigger, quiet: true })
      emit({ type: 'message', message: answer })
    } catch (e) {
      failure = e instanceof Error ? e.message : String(e)
      throw e
    }
  })
  // Announced once the generation is live, so an open chat attaches to THIS run (not the last one's tail).
  publish(req.userId, { type: 'wake', chatId, phase: 'start', title: req.title })
  await gen.done
  publish(req.userId, { type: 'wake', chatId, phase: 'done', title: req.title })

  if (!answer) {
    const text = failure ?? 'The run stopped before it answered'
    await db.addMessage({ id: nanoid(), chatId, role: 'assistant', content: `⚠️ Otomatik çalışma tamamlanamadı: ${text}`, meta: { trigger }, createdAt: Math.max(Date.now(), triggerAt + 1) })
    await db.finishWake(wakeId, 'error', text, chatId)
    return { status: 'error', chatId, message: null, text }
  }
  const done = answer as ChatMessage
  // What really paid: a run that fell back to the API key part-way counts against the budget.
  const paidBy = done.meta?.billing?.via
  if (paidBy) await db.setWakeVia(wakeId, paidBy === 'subscription' ? 'subscription' : 'api')

  // 4. Compaction, like a typed turn (on the context this answer measured).
  try {
    const fresh = await db.getChat(chatId)
    const live = (await db.listMessages(chatId)).filter((m) => fresh?.compactedAt == null || m.createdAt > fresh.compactedAt)
    if (shouldCompact(done, live, summary, done.meta?.model ?? chat.model, settings.compactAt ?? null))
      await withXaiRun(runner === aiRunner ? await xaiRunFor(req.userId) : null, () => compactChat(chatId)) // paid like the run itself
  } catch (e) {
    console.error('[wake] compact', e instanceof Error ? e.message : e)
  }

  const quiet = gate.state.quiet
  await db.finishWake(wakeId, quiet ? 'quiet' : 'ok', quiet ?? plain(done.content).slice(0, 300), chatId)
  // An answer nobody asked for just now waits, marked on its agent's tab (a quiet check leaves no mark).
  if (!quiet && !req.hiddenTaskId) {
    await setUnread(chatId, true).catch(() => {})
    publish(req.userId, { type: 'agents' })
  }
  // With notify = auto the AI messaged Telegram itself (or chose not to).
  if (!quiet && req.telegram && !req.aiNotifies) {
    const body = req.telegram.full ? plain(done.content) : plain(done.content).slice(0, 900)
    await sender(req.userId, `${req.telegram.header}\n\n${body || '(boş cevap)'}${req.telegram.footer ? `\n${req.telegram.footer}` : ''}\n💬 ${chatLink(chatId)}`)
  }
  return { status: quiet ? 'quiet' : 'ok', chatId, message: done, text: quiet ?? done.content }
}
