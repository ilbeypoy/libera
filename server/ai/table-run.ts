/**
 * A table at work in a real conversation: the engine (table.ts) with the user's agents on its seats.
 *
 * It runs as the conversation's one generation for as long as anyone at the table is doing anything —
 * a moment for a greeting, hours for a job — and it can be spoken to the whole time: a line the user
 * writes meanwhile is handed to it, not queued behind it. What the agents say is kept as messages;
 * who is at work and the board travel as events for the screen.
 */
import { portfolioLive } from '../lib/portfolio-live'
import { nanoid } from 'nanoid'
import type { AgentPersona, AgentRecord } from '../../shared/agents'
import { resolveModel } from '../../shared/models'
import type { AtWork, Attachment, BoardJob, ChatMessage, ChatStreamEvent, ToolEvent } from '../../shared/types'
import { addMessage, addUsage, getChat, getChatSummary, getSettings, listMessages, renameChat } from '../db'
import { chatPlace, getAgent, getGroup, setUnread, type ChatPlace } from '../lib/agents/db'
import { personaOf } from '../lib/agents/persona'
import { jobsInFlight, tableStore } from '../lib/agents/table-db'
import { getGeneration, startGeneration, type Generation } from '../lib/generation'
import { publish } from '../lib/user-events'
import { contextOf } from '../lib/wake'
import { compactChat, shouldCompact } from './compact'
import { generateTitle, runConversation } from './run'
import { Table, type Job, type Line, type TableView, type Turn } from './table'
import { briefOnce, checkOnce, debriefOnce, reactOnce, taskLine, workText, type Spent } from './table-voices'
import { aiBlockedReason, recordXaiUsage, withXaiRun, xaiRunFor } from './xai-auth'

/** Steps one turn of work may take before the part is handed back to go on (the work is not cut: it continues). */
const WORK_STEPS = 48

/**
 * The agents at a conversation's table, the one who leads first — or null when it has no table (a plain
 * conversation, or one agent alone). ANY conversation with several agents in it is a table: a group chat, and
 * just as much a temporary chat several agents were brought into (that one keeps its board while it lasts,
 * and no rules or notes afterwards — it is temporary).
 */
export async function tableOf(userId: string, place: ChatPlace): Promise<{ seats: AgentPersona[]; groupId: string | null } | null> {
  let members: AgentRecord[]
  let name: string
  if (place.groupId) {
    const group = await getGroup(userId, place.groupId)
    members = (await Promise.all((group?.members ?? []).map((id) => getAgent(userId, id)))).filter((a) => a != null)
    name = group?.name ?? 'Group'
  } else if (place.temp) {
    members = (await Promise.all(place.tempWith.map((id) => getAgent(userId, id)))).filter((a) => a != null)
    name = 'this temporary chat'
  } else return null
  if (members.length < 2) return null
  const seats = await Promise.all(members.map((a) => personaOf(userId, a, { name, members: members.filter((m) => m.id !== a.id).map((m) => m.name), lead: members[0].name, ...(place.temp ? { temp: true } : {}) })))
  return { seats, groupId: place.groupId }
}

/** The job as the screen shows it: the board without the whole of each result. */
export function boardOf(job: Job | null): BoardJob | null {
  if (!job || job.state === 'done') return null
  const num = (id: string) => job.parts.find((p) => p.id === id)?.n
  return {
    id: job.id,
    state: job.state,
    ...(job.ends ? { ends: job.ends } : {}),
    title: job.title,
    why: job.why,
    done: job.done,
    limits: job.limits,
    lead: job.lead,
    decides: job.decides,
    ...(job.question ? { question: job.question } : {}),
    parts: job.parts.map((p) => ({
      n: p.n,
      title: p.title,
      owner: p.owner,
      needs: p.needs.map(num).filter((n): n is number => n != null),
      state: p.state,
      ...(p.doing ? { doing: p.doing } : {}),
      ...(p.waits ? { waits: p.waits } : {}),
      ...(p.result ? { result: p.result.length > 400 ? `${p.result.slice(0, 400)}…` : p.result } : {}),
      ...(p.startedAt ? { startedAt: p.startedAt } : {}),
    })),
    createdAt: job.createdAt,
  }
}

/** What an agent is on, in a few words, from the tool it just reached for. */
function doingOf(e: ToolEvent): string | null {
  const n = e.name
  const arg = (k: string) => (e.input && typeof e.input === 'object' ? String((e.input as Record<string, unknown>)[k] ?? '') : '')
  if (n === 'web_search' || n === 'search_web') return 'searching the web'
  if (n === 'x_search') return 'reading posts on X'
  if (n === 'web_fetch') return 'reading a page'
  if (n === 'run_python' || n === 'run_bash') return 'running code'
  if (n === 'read_file' || n === 'list_files') return 'reading its files'
  if (n === 'message_agent') return arg('agent') ? `asking ${arg('agent')}` : 'asking another agent'
  if (n === 'present_files') return 'handing over a file'
  if (n === 'ask_deepseek') return 'asking for a second opinion'
  if (n === 'remember' || n === 'forget' || n === 'recall_topic' || n === 'search_chat' || n === 'search_project') return 'looking in its memory'
  if (n.startsWith('md_') || n === 'data_fetch' || n.startsWith('portfolio') || n.startsWith('watchlist')) return 'looking at market data'
  if (n === 'tell_table' || n === 'part_blocked' || n === 'update_plan' || n === 'load_tools' || n.endsWith('_part') || n === 'revise_job') return null
  return 'working'
}
const filesIn = (text: string) => [...new Set([...text.matchAll(/\/mnt\/user-data\/outputs\/[^\s)"'`,;*\]]+/g)].map((m) => m[0].replace(/[.:]+$/, '')))]

export interface TableStart {
  userId: string
  chatId: string
  /** What the user just said (already kept as a message). */
  text?: string
  /** What they attached to it (already in the conversation's working folder). */
  attachments?: Attachment[]
  /** Take up the job that was on the board when the server went down. */
  resume?: boolean
  liveSearch?: boolean
  /** The conversation has no title of its own yet: this is what to name it from. */
  titleFrom?: string
}

/** Start the table of a conversation working (on a line the user said, or on the job it was in the middle of). */
export async function startTable(o: TableStart): Promise<Generation | null> {
  const { userId, chatId } = o
  const chat = await getChat(chatId)
  if (!chat) return null
  const place = await chatPlace(chatId)
  const at = await tableOf(userId, place)
  if (!at) return null
  const table = at.seats
  const model = resolveModel(chat.model ?? (await getSettings(userId).catch(() => null))?.model)
  // What the user holds, in a few lines: the quick steps of the table (reacting, laying a job out) have no tools, and
  // without this they ask the user for what their own accounts say.
  const pf = await portfolioLive(userId).catch(() => null)
  const money = (n: number | null | undefined) => (n == null ? '?' : `$${n.toFixed(2)}`)
  const portfolio = pf
    ? (pf.holdings.length
        ? `Worth ${money(pf.totals.value)}, of which cash ${money(pf.totals.cash)}${pf.live ? ' (live from the broker)' : ''}.\n` +
          pf.holdings.map((h) => `- ${h.symbol}: ${Number(h.quantity.toFixed(6))} sh, avg ${money(h.avgCost)}, last ${money(h.last)}, worth ${money(h.value)} (${h.weight.toFixed(0)}%)`).join('\n')
        : `No holdings; cash ${money(pf.totals.cash)}.`)
    : undefined
  const summary = chat.compactedAt != null ? await getChatSummary(chatId) : null
  const xaiRun = await xaiRunFor(userId)
  const context = async () => contextOf(await listMessages(chatId), (await getChat(chatId))?.compactedAt ?? null)
  const before = await context()
  // (the line just said is told to the table itself; what was said before it is what it remembers)
  const lately: Line[] = (o.text != null && before[before.length - 1]?.role === 'user' ? before.slice(0, -1) : before)
    .slice(-300)
    // (in full, with when it was said: a job that is still on the board is taken up with its whole talk; the table shortens what it only glances at)
    .map((m) => ({ by: m.role === 'user' ? null : (m.meta?.agent?.name ?? 'Agent'), text: m.content, at: m.createdAt }))
  const named = (text: string) => table.filter((s) => new RegExp(`@${s.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{N}_])`, 'iu').test(text))

  return startGeneration(chatId, (emit, signal, gen) =>
    withXaiRun(xaiRun, async () => {
      if (xaiRun) xaiRun.notify = (text) => emit({ type: 'notice', text })
      let last: ChatMessage | null = null
      /** The user's latest words: what needs their explicit command (an order, a worker) is read from these. */
      let asked = o.text ?? [...before].reverse().find((m) => m.role === 'user')?.content ?? ''
      /** What they last attached: whoever works for that line gets it with their part. */
      let attached: Attachment[] = o.attachments ?? []
      const bill = async (s: Spent) => {
        if (!xaiRun && (s.input || s.output)) await addUsage(userId, chatId, model.id, s.input, s.output, { costUsd: s.costUsd })
      }
      let view: TableView = { working: [], job: null }
      let sent = ''
      const events = (): ChatStreamEvent[] => {
        const working: AtWork[] = view.working.map((w) => ({ id: w.id, name: w.name, kind: w.kind, since: w.since, ...(w.doing ? { doing: w.doing } : {}), ...(w.part ? { part: w.part } : {}) }))
        return [
          { type: 'room', chatId, working },
          { type: 'board', chatId, job: boardOf(view.job) },
        ]
      }
      gen.snapshot = events
      // Whatever starts a model call — this generation, or a line the user sends in over another request while
      // it runs — the call is made as THIS run: the same account pays for it and the same tally counts it.
      const mine = <T,>(fn: () => Promise<T>): Promise<T> => withXaiRun(xaiRun, fn)

      const t = new Table<AgentPersona, ChatMessage>(
        {
          seats: table,
          store: tableStore(chatId, userId, at.groupId),
          react: (who, sit, why, sig) =>
            mine(async () => {
              // (a discussion is thought through at the level the conversation works at: only Fast keeps it light)
              const r = await reactOnce({ persona: who, keeper: who.id === table[0].id && !!at.groupId, sit, why, model, chatId, signal: sig, effort: chat.mode === 'fast' ? 'low' : 'high' })
              await bill(r.spent)
              return r.reaction
            }),
          brief: (lead, sit, offers, sig) =>
            mine(async () => {
              const r = await briefOnce({ persona: lead, sit, offers, model, chatId, signal: sig })
              await bill(r.spent)
              return r.brief
            }),
          check: (who, sit, draft, sig) =>
            mine(async () => {
              const r = await checkOnce({ persona: who, sit, draft, model, chatId, signal: sig })
              await bill(r.spent)
              return r.verdict
            }),
          ...(at.groupId
            ? {
                debrief: (lead: AgentPersona, sit, sig) =>
                  mine(async () => {
                    const r = await debriefOnce({ persona: lead, sit, model, chatId, signal: sig })
                    await bill(r.spent)
                    return r.note
                  }),
              }
            : {}),
          work: (who, task, sit, turn: Turn) => mine(async () => {
            // What was said at the table is read fresh: the others' lines marked with their names, this agent's as its own.
            // The results of parts are left out of it: they stand on the board this turn is handed (in full where it
            // needs them), and every line kept here is read again at every step of every later turn.
            const history = (await context()).filter((m) => m.meta?.table?.as !== 'part').map((m) => (m.role === 'assistant' && m.meta?.agent && m.meta.agent.id !== who.id ? { ...m, role: 'user' as const, content: `${m.meta.agent.name} (another agent at the table) said:\n${m.content}` } : m))
            const assistant = await runConversation({
              chatId,
              userId,
              history,
              summary,
              userText: workText(task, sit),
              taskLine: taskLine(task, sit),
              attachments: attached,
              gateText: asked,
              liveSearch: o.liveSearch,
              skillIds: chat.skillIds ?? undefined,
              mcpIds: chat.mcpIds ?? undefined,
              // (a part is one agent's own turn: the mode that hands a whole answer to a team of helpers is not for it)
              mode: chat.mode === 'heavy' ? 'expert' : (chat.mode ?? undefined),
              model: chat.model ?? undefined,
              trading: !!chat.trading,
              agent: who,
              ...(place.temp ? { temp: true } : {}),
              table: { turn, lead: sit.job?.lead === who.id, relays: task.kind !== 'part' || task.inputs.length > 0 },
              heard: () => turn.heard().map((text) => ({ text })),
              maxSteps: WORK_STEPS,
              // Out of sight: nothing it writes or does on the way is shown — only what it is on, on the board.
              emit: (e) => {
                if (e.type === 'tool' && e.event.status === 'running') {
                  const d = doingOf(e.event)
                  if (d) turn.doing(d)
                } else if (e.type === 'notice' || e.type === 'error') emit(e)
              },
              signal: turn.signal,
            }).catch((e: unknown) => {
              if (turn.signal.aborted) return null // stopped: what it had half-written is not a result
              throw e
            })
            if (!assistant) return null
            if (!xaiRun) await addUsage(userId, chatId, assistant.meta?.model ?? null, assistant.meta?.usage?.input ?? 0, assistant.meta?.usage?.output ?? 0, { costUsd: assistant.meta?.usage?.costUsd ?? null })
            return { text: assistant.content, kept: assistant, exhausted: !!assistant.meta?.exhausted, files: filesIn(assistant.content) }
          }),
          say: async (who, text, kept, as, part) => {
            const m: ChatMessage = {
              ...(kept ?? { id: nanoid(), chatId, role: 'assistant' as const }),
              content: text,
              meta: { ...kept?.meta, agent: { id: who.id, name: who.name }, ack: undefined, exhausted: undefined, ...(as === 'close' || (as === 'part' && (view.job?.parts.length ?? 0) > 1) ? { table: { as, ...(part ? { part: part.n, title: part.title } : {}) } } : {}) },
              createdAt: Date.now(),
            }
            await addMessage(m)
            emit({ type: 'message', message: m })
            last = m
          },
          show: (v) => {
            view = v
            const ev = events()
            const key = JSON.stringify(ev)
            if (key === sent) return
            sent = key
            for (const e of ev) emit(e)
          },
          log: (line) => console.error(line),
          ...(portfolio ? { portfolio } : {}),
          info: (line) => console.error(line.replace('[table]', `[table] chat=${chatId}`)),
        },
        signal,
      )
      gen.hear = (text, files) => {
        const took = t.hear(text, named(text))
        if (took) (asked = text), files?.length && (attached = files)
        return took
      }
      gen.stopSeat = (id) => {
        if (!table.some((s) => s.id === id)) return false
        t.stop([id])
        return true
      }

      await t.open(lately)
      if (o.resume) t.resume()
      else if (o.text != null) t.hear(o.text, named(o.text))
      await t.run()

      // The table has fallen quiet.
      const said: ChatMessage | null = last
      if (o.titleFrom && said) {
        const title = await generateTitle(o.titleFrom)
        if (title && title.toLowerCase() !== 'new chat') {
          await renameChat(chatId, title)
          emit({ type: 'title', title })
        }
      }
      if (said) {
        const now = await getChat(chatId)
        const liveMsgs = (await listMessages(chatId)).filter((m) => now?.compactedAt == null || m.createdAt > now.compactedAt)
        if (shouldCompact(said, liveMsgs, summary, chat.model ?? undefined, (await getSettings(userId)).compactAt ?? null)) {
          try {
            const res = await compactChat(chatId)
            if (res) {
              if (!xaiRun) await addUsage(userId, chatId, model.id, res.usage.input, res.usage.output)
              emit({ type: 'compacted', compactedAt: res.compactedAt, context: res.context })
            }
          } catch (e) {
            console.error('[compact]', e instanceof Error ? e.message : e)
          }
        }
      }
      if (xaiRun) await recordXaiUsage(userId, chatId, model.id, xaiRun)
      // Nobody was looking when it fell quiet: what was said waits, marked on the group's tab.
      if (said && !gen.subscribers.size && !place.temp) {
        await setUnread(chatId, true)
        publish(userId, { type: 'agents' })
      }
    }),
  )
}

/** After a restart: every table that was in the middle of a job takes it up again from its board. */
export async function resumeTables(): Promise<number> {
  let n = 0
  for (const { chatId, userId } of await jobsInFlight().catch(() => [])) {
    try {
      if (getGeneration(chatId) && !getGeneration(chatId)!.finished) continue
      if (await aiBlockedReason(userId)) continue
      if (await startTable({ userId, chatId, resume: true })) n++
    } catch (e) {
      console.error(`[table] could not take up the job of ${chatId}:`, e instanceof Error ? e.message : e)
    }
  }
  return n
}
