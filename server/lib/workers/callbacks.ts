/**
 * A worker calls back the AI that planned it (the user's idea, 6G): an `askAI` rule, or the
 * session-end review, makes the engine emit 'ask-ai'. Here the AI runs in the worker's own chat
 * (the planning conversation is its context), reads the worker, the stock, the news — and either
 * says why nothing should change, or proposes a change card for that worker. The user gets a
 * Telegram message with the AI's short answer and, if there is one, the link to approve or reject
 * the card. Nothing changes at IBKR until they approve; the AI can't create workers, orders, tasks
 * or messages from here (tool gates in worker-tools / order-tools / tools).
 *
 * Callbacks are serialized per worker and rate limited (they are AI runs the user pays for).
 */
import * as db from '../../db'
import { userLang } from '../user-zone'
import type { WorkerDetail } from '../../../shared/worker'
import { __setWakeTransport, wake, plain } from '../wake'
import type { ChatMessage } from '../../../shared/types'
import { sendTelegram } from '../notify'
import { workers, type WorkerEngineEvent } from './engine'
import { workerLink } from './trade-notify'
import { chatLink as APP_CHAT } from '../notify'

const MIN_GAP_MS = 5 * 60_000
const MAX_PER_DAY = 8
const LIVE = ['waiting', 'working', 'open']

/** The instruction the AI gets for one callback (the chat shows only the short trigger line). */
export function callbackPrompt(w: Pick<WorkerDetail, 'id' | 'name' | 'symbol' | 'status'>, reason: string, review: boolean, lang = 'English'): string {
  return (
    `# WORKER CALLBACK — your worker “${w.name}” (${w.symbol}, ${w.id}) asks for your review\n` +
    `Why: ${review ? 'the session just closed — the daily review the user asked for' : reason}\n` +
    `It is ${w.status} now. You planned it in this chat: the conversation above is its background.\n\n` +
    `Do this:\n` +
    `1. Read it: worker_get("${w.id}") — the plan, what is bought, where the stops and targets are now, fired rules. As needed: ` +
    `stock_profile("${w.symbol}"), today's news about ${w.symbol}, the price.\n` +
    `2. Decide whether anything should change.\n` +
    `   • Nothing: say so briefly with the reason.\n` +
    `   • A change: call worker_draft with revises = "${w.id}" and the worker's CURRENT spec with only that change — it becomes a ` +
    `change card the user approves or rejects from Telegram. To close the position now, add the rule ` +
    `{"id":"exit_now","when":{"on":"elapsed","since":"activated","minutes":1},"then":[{"do":"close"}]}.\n` +
    `3. Never place or change anything yourself and don't create workers, orders or messages — nothing happens until the user ` +
    `approves the card. If a later look would help (e.g. after tomorrow's open), you may schedule one in this chat with schedule_create.\n\n` +
    `Answer in ${lang}, at most 6 short sentences: what you checked, what you found, what you propose (or why nothing). The user ` +
    `reads it on Telegram.`
  )
}

const short = (s: string) => plain(s).slice(0, 900)

type Sender = (userId: string, text: string) => Promise<void>
type TestRunner = (o: { userId: string; chatId: string; history: ChatMessage[]; summary: string | null; prompt: string; workerId: string }) => Promise<ChatMessage>

class WorkerCallbacks {
  private chains = new Map<string, Promise<void>>()
  private recent = new Map<string, number[]>()
  private started = false
  private send: Sender = sendTelegram

  /** Tests: a fake AI run (through the wake runner) and a captured Telegram. */
  __setTransport(o: { runner?: TestRunner; send?: Sender }): void {
    if (o.send) this.send = o.send
    const run = o.runner
    if (run) __setWakeTransport({ runner: (x) => run({ ...x, workerId: x.callbackOf ?? x.gate.id }), send: o.send })
  }

  start(): void {
    if (this.started) return
    this.started = true
    workers.on('event', (e: WorkerEngineEvent) => {
      if (e.kind === 'ask-ai') this.enqueue(e)
    })
  }

  private enqueue(e: WorkerEngineEvent): void {
    const now = Date.now()
    const times = (this.recent.get(e.workerId) ?? []).filter((t) => now - t < 86_400_000)
    if (times.length >= MAX_PER_DAY || (times.length && now - times.at(-1)! < MIN_GAP_MS)) {
      void db.addWorkerEvent(e.workerId, 'ask-ai-skip', `Not asked: ${times.length >= MAX_PER_DAY ? `${MAX_PER_DAY} AI callbacks today already` : 'another callback ran less than 5 minutes ago'} — ${e.message}`)
      return
    }
    times.push(now)
    this.recent.set(e.workerId, times)
    const prev = this.chains.get(e.workerId) ?? Promise.resolve()
    const next = prev
      .then(() => this.run(e))
      .catch((err) => void db.addWorkerEvent(e.workerId, 'ask-ai-failed', `AI callback failed: ${err instanceof Error ? err.message : String(err)}`.slice(0, 400)))
    this.chains.set(e.workerId, next)
  }

  private async run(e: WorkerEngineEvent): Promise<void> {
    const w = await workers.detail(e.userId, e.workerId)
    if (!w || !LIVE.includes(w.status)) return
    const data = (e.data ?? {}) as { reason?: string; review?: boolean }
    const reason = data.reason ?? e.message
    const started = Date.now()
    await db.addWorkerEvent(w.id, 'ask-ai-start', `Asking the AI in its chat: ${reason}`)
    // The chat that planned it (its context), else a fresh one.
    const r = await wake({
      userId: e.userId,
      source: 'worker',
      sourceId: w.id,
      title: `${w.name} · ${w.symbol}`,
      chatId: w.chatId && (await db.getChat(w.chatId)) ? w.chatId : null,
      newChatTitle: `${w.name} · worker`,
      trigger: (await userLang(e.userId)).tr
        ? `🔔 Worker geri çağırdı (${w.id}) — ${data.review ? 'seans sonu incelemesi' : reason}`
        : `🔔 A worker called back (${w.id}) — ${data.review ? 'the review at the close' : reason}`,
      prompt: callbackPrompt(w, reason, !!data.review, (await userLang(e.userId)).name),
      mode: 'expert',
      maxSteps: 25,
      callbackOf: w.id,
      trading: true,
      telegram: null, // the message below carries the card link
    })
    if (r.status === 'skipped') {
      await db.addWorkerEvent(w.id, 'ask-ai-skip', `Not asked: ${r.text}`)
      return
    }
    if (r.status === 'error') throw new Error(r.text)
    // A change card it drew during this run (the newest; older ones were replaced by it).
    let card: string | null = null
    for (const id of await db.listRevisionDraftIds(w.id)) {
      const row = await db.getWorkerRow(id)
      if (row && row.created_at >= started && (!card || row.created_at > ((await db.getWorkerRow(card))?.created_at ?? 0))) card = id
    }
    await db.addWorkerEvent(w.id, 'ai-review', `AI: ${short(r.text).slice(0, 300)}${card ? ` — proposed change ${card}` : ''}`, { cardId: card })
    if ((await db.getSettings(e.userId)).tradeNotify === false) return
    const { tr } = await userLang(e.userId)
    await this.send(
      e.userId,
      (tr
        ? `🤖 ${w.name} · ${w.symbol} — ${data.review ? 'seans sonu incelemesi' : `AI’ya soruldu: ${reason}`}\n${short(r.text) || '(boş cevap)'}\n` +
          (card ? `✏️ Önerilen değişiklik — onayla ya da reddet: ${workerLink(card)}` : 'Değişiklik önerisi yok.')
        : `🤖 ${w.name} · ${w.symbol} — ${data.review ? 'the review at the close' : `the AI was asked: ${reason}`}\n${short(r.text) || '(no answer)'}\n` +
          (card ? `✏️ A change is proposed — approve or reject: ${workerLink(card)}` : 'No change proposed.')) +
        (r.chatId ? `\n💬 ${APP_CHAT(r.chatId)}` : ''),
    )
  }
}

export const workerCallbacks = new WorkerCallbacks()
