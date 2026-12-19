import { Hono } from 'hono'
import { streamSSE } from 'hono/streaming'
import { nanoid } from 'nanoid'
import { hasXai, env } from '../env'
import { persistUploads } from '../lib/sandbox'
import {
  getChat,
  getChatUserId,
  createChat,
  addMessage,
  listMessages,
  renameChat,
  getProject,
  getProjectUserId,
  addUsage,
  getUserById,
  getChatSummary,
  setChatTools,
  setChatMode,
  setChatModel,
  setChatTrading,
  getSettings,
} from '../db'
import { MODEL_IDS } from '../../shared/models'
import { runConversation, generateTitle } from '../ai/run'
import { aiBlockedReason, recordXaiUsage, withXaiRun, xaiRunFor } from '../ai/xai-auth'
import { startGeneration, getGeneration, stopGeneration, stopSeat, subscribe, type Generation } from '../lib/generation'
import { contextOf } from '../lib/wake'
import { compactChat, shouldCompact } from '../ai/compact'
import { DEFAULT_MAX_FILES, type Attachment, type ChatMessage, type ChatMode, type ChatStreamEvent } from '../../shared/types'
import type { AgentPersona } from '../../shared/agents'
import { chatPlace, getAgent, getGroup, resolveWorkspace, setChatPlace, setUnread } from '../lib/agents/db'
import { personaOf } from '../lib/agents/persona'
import { boardOf, startTable, tableOf } from '../ai/table-run'
import { dismissJob, openJobOf } from '../lib/agents/table-db'
import { publish } from '../lib/user-events'

export const chat = new Hono()

/** Instant local title from the user's first message — never leaves "New chat". */
function quickTitle(message: string): string {
  const firstLine = message.split('\n')[0].trim()
  const clipped = firstLine.length > 52 ? `${firstLine.slice(0, 52).trim()}…` : firstLine
  return clipped || 'New chat'
}

chat.post('/', async (c) => {
  const user = c.get('user')!
  const body = (await c.req.json().catch(() => ({}))) as {
    chatId?: string
    message?: string
    liveSearch?: boolean
    attachments?: Attachment[]
    skillIds?: string[]
    mcpIds?: string[]
    mode?: ChatMode
    model?: string
    trading?: boolean
    /** Start the conversation with this agent / in this group chat / as a temporary chat with these agents. */
    agentId?: string
    groupId?: string
    temp?: boolean
    tempWith?: string[]
    workspaceId?: string
  }
  const skillIds = Array.isArray(body.skillIds) ? body.skillIds : undefined
  const mcpIds = Array.isArray(body.mcpIds) ? body.mcpIds : undefined
  const VALID_MODES: ChatMode[] = ['fast', 'auto', 'expert', 'heavy']
  const reqMode = body.mode && VALID_MODES.includes(body.mode) ? body.mode : undefined
  // Per-chat model: only ids from the two-model registry are accepted (anything else
  // is ignored and the chat keeps its stored/default model).
  const reqModel = body.model && MODEL_IDS.includes(body.model) ? body.model : undefined
  const message = (body.message ?? '').trim()
  const maxFiles = user.maxFiles ?? DEFAULT_MAX_FILES
  const attachments = Array.isArray(body.attachments) ? body.attachments.slice(0, maxFiles) : []
  if (!message && attachments.length === 0) return c.json({ error: 'message required' }, 400)

  return streamSSE(c, async (stream) => {
    // `live` flips off when the client leaves (disconnect) — we stop WRITING to the dead
    // socket but the generation itself keeps running server-side (see startGeneration).
    let live = true
    c.req.raw.signal?.addEventListener('abort', () => { live = false }, { once: true })
    const send = async (e: ChatStreamEvent) => {
      if (!live) return
      try {
        await stream.writeSSE({ data: JSON.stringify(e) })
      } catch {
        live = false
      }
    }

    /** Pass a generation's events to this client until it is over, or the client leaves (the work goes on either way). */
    const follow = async (gen: Generation) => {
      const unsub = subscribe(gen, (e) => void send(e))
      await new Promise<void>((resolve) => {
        let settled = false
        const fin = () => {
          if (!settled) {
            settled = true
            resolve()
          }
        }
        gen.done.then(fin, fin)
        if (c.req.raw.signal?.aborted) fin()
        else c.req.raw.signal?.addEventListener('abort', fin, { once: true })
      })
      unsub()
    }

    const blocked = await aiBlockedReason(user.id)
    if (blocked) {
      await send({ type: 'error', message: blocked })
      await send({ type: 'done' })
      return
    }

    const full = await getUserById(user.id)
    if (full?.tokenLimit != null && full.tokensIn + full.tokensOut >= full.tokenLimit) {
      await send({
        type: 'error',
        message: 'You have reached your token usage limit. Please contact the administrator.',
      })
      await send({ type: 'done' })
      return
    }

    let chat = body.chatId ? await getChat(body.chatId) : null
    // Never touch someone else's chat.
    if (chat && await getChatUserId(chat.id) !== user.id) {
      await send({ type: 'error', message: 'Chat not found' })
      await send({ type: 'done' })
      return
    }
    if (!chat) {
      // A new conversation is somebody's: an agent's, a group chat's, or (temporary) nobody's.
      const agent = body.agentId && !body.temp && !body.groupId ? await getAgent(user.id, body.agentId) : null
      const group = body.groupId ? await getGroup(user.id, body.groupId) : null
      chat = await createChat('New chat', null, agent?.id ?? null, user.id)
      if (group) await setChatPlace(chat.id, { groupId: group.id, workspaceId: group.workspaceId })
      else if (body.temp) {
        const ws = await resolveWorkspace(user.id, body.workspaceId)
        const mates: string[] = []
        for (const id of Array.isArray(body.tempWith) ? body.tempWith.slice(0, 8) : []) if (await getAgent(user.id, id)) mates.push(id)
        await setChatPlace(chat.id, { temp: true, tempWith: mates, workspaceId: ws.id })
      }
    }
    const chatId = chat.id
    const place = await chatPlace(chatId)
    // Write any binary uploads into the chat's read-only sandbox uploads dir; this also
    // strips the base64 bytes so they never enter the model context (the AI gets a path).
    const runAttachments = env.SANDBOX_ENABLED ? await persistUploads(chatId, attachments) : attachments
    // Persist this chat's Skill/MCP selection when the client sends one (per-chat tools).
    const effSkillIds = skillIds ?? chat.skillIds ?? undefined
    const effMcpIds = mcpIds ?? chat.mcpIds ?? undefined
    if (skillIds !== undefined || mcpIds !== undefined) {
      await setChatTools(chatId, effSkillIds ?? null, effMcpIds ?? null)
    }
    // Per-chat model mode (fast/expert/heavy): use the request's, else the chat's saved one.
    const effMode = reqMode ?? chat.mode ?? undefined
    if (reqMode !== undefined && reqMode !== chat.mode) await setChatMode(chatId, reqMode)
    // Per-chat model (grok-4.3 / grok-4.6): request's choice, else the chat's saved one.
    const effModel = reqModel ?? chat.model ?? undefined
    // Trading switch: request's value, else the chat's saved one.
    const reqTrading = typeof body.trading === 'boolean' ? body.trading : undefined
    if (reqTrading !== undefined && reqTrading !== !!chat.trading) await setChatTrading(chatId, reqTrading)
    const effTrading = reqTrading ?? !!chat.trading
    if (reqModel !== undefined && reqModel !== chat.model) await setChatModel(chatId, reqModel)
    const project =
      chat.projectId && await getProjectUserId(chat.projectId) === user.id
        ? await getProject(chat.projectId)
        : null

    const attachNote = attachments.length
      ? `${message ? '\n\n' : ''}${attachments.map((a) => `📎 ${a.name}`).join('  ')}`
      : ''
    const titleSource = message || attachments[0]?.name || 'New chat'
    const userMsg: ChatMessage = {
      id: nanoid(),
      chatId,
      role: 'user',
      content: message + attachNote,
      createdAt: Date.now(),
    }
    // The conversation is answering right now — the user is never locked out of it: the line is kept and
    // handed to the work in progress (one agent takes it in at its next step; at a table everyone hears it).
    let kept = false
    const busy = getGeneration(chatId)
    if (busy && !busy.finished) {
      await addMessage(userMsg)
      kept = true
      if (busy.hear?.(message + attachNote, runAttachments, userMsg.id)) return follow(busy)
      // (it let go of the conversation this very moment: the line starts the next answer, after it)
      await busy.done.catch(() => undefined)
    }

    const allMessages = (await listMessages(chatId)).filter((m) => m.id !== userMsg.id)
    // After compaction the AI sees the summary + only the messages past the boundary (quiet automated
    // checks left out but the latest).
    const history = contextOf(allMessages, chat.compactedAt)
    const summary = chat.compactedAt != null ? await getChatSummary(chatId) : null
    const isFirst = allMessages.length === 0
    const needsTitle = isFirst && chat.title === 'New chat'
    if (!kept) await addMessage(userMsg)

    if (needsTitle) {
      const quick = quickTitle(titleSource)
      await renameChat(chatId, quick)
      await send({ type: 'title', title: quick })
    }

    // Who answers. A plain conversation: its agent (worked out by the run itself). A group chat, or a temporary chat
    // several agents were brought into: a table — everyone at it hears the line and reacts at once (ai/table.ts).
    // A temporary chat with one agent: that agent; with none: nobody's.
    const at = await tableOf(user.id, place)
    if (at) {
      const gen = await startTable({ userId: user.id, chatId, text: message + attachNote, attachments: runAttachments, liveSearch: body.liveSearch, ...(needsTitle ? { titleFrom: titleSource } : {}) })
      if (gen) return follow(gen)
    }
    let speaker: AgentPersona | null | undefined
    if (place.groupId) {
      const group = await getGroup(user.id, place.groupId)
      const only = (await Promise.all((group?.members ?? []).map((id) => getAgent(user.id, id)))).filter((a) => a != null)[0]
      if (!only) {
        await send({ type: 'error', message: 'This group chat has no agents in it yet. Add agents to it first.' })
        await send({ type: 'done' })
        return
      }
      speaker = await personaOf(user.id, only)
    } else if (place.temp) {
      const mate = (await Promise.all(place.tempWith.map((id) => getAgent(user.id, id)))).filter((a) => a != null)[0]
      speaker = mate ? await personaOf(user.id, mate) : null
    }
    // In a conversation that had several agents in it, each sees the others' earlier lines marked with their name.
    const seen = (all: ChatMessage[]): ChatMessage[] =>
      place.groupId || place.temp ? all.map((m) => (m.role === 'assistant' && m.meta?.agent && m.meta.agent.id !== speaker?.id ? { ...m, role: 'user' as const, content: `${m.meta.agent.name} (another agent in the room) said:\n${m.content}` } : m)) : all
    /** What the user writes while the answer is being worked on: taken in between two steps of it. */
    const inbox: { text: string; attachments?: Attachment[]; id?: string }[] = []
    let open = true
    // The user's own Grok subscription pays for this answer when connected (else the API key).
    const xaiRun = await xaiRunFor(user.id)

    // Run the answer as a DETACHED background generation: it streams to this connection,
    // but it completes and PERSISTS itself even if the client disconnects mid-answer. The
    // module emits 'done' (and 'error') itself, so we don't here.
    const gen = startGeneration(chatId, (emit, signal, self) => withXaiRun(xaiRun, async () => {
      if (xaiRun) xaiRun.notify = (text) => emit({ type: 'notice', text })
      self.hear = (text, files, id) => {
        if (!open) return false
        inbox.push({ text, attachments: files, id })
        return true
      }
      let last: ChatMessage | null = null
      /** One answer to `text`. What it streams goes to the client; stopped half-way, what was shown is kept. */
      const answer = async (text: string, files: Attachment[], past: ChatMessage[]): Promise<ChatMessage | null> => {
        // Mirror what the user has already seen, so an explicit Stop mid-answer keeps that text
        // (the run throws on abort) instead of dropping the whole answer.
        let shown = ''
        let thought = ''
        const startedAt = Date.now()
        const tee = (e: ChatStreamEvent) => {
          if (e.type === 'text') shown += e.delta
          else if (e.type === 'text_reset') shown = ''
          else if (e.type === 'reasoning') thought += e.delta
          return emit(e)
        }
        const assistant = await runConversation({
          chatId,
          userId: user.id,
          history: seen(past),
          summary,
          userText: text,
          attachments: files,
          liveSearch: body.liveSearch,
          skillIds: effSkillIds,
          mcpIds: effMcpIds,
          mode: effMode,
          model: effModel,
          trading: effTrading,
          projectId: chat!.projectId,
          projectName: project?.name ?? null,
          projectInstructions: project?.instructions ?? null,
          ...(speaker !== undefined ? { agent: speaker } : {}),
          ...(place.temp ? { temp: true, bare: speaker === null } : {}),
          heard: () => inbox.splice(0),
          emit: tee,
          signal, // generation-owned: aborts only on explicit stop, NOT on client disconnect
        }).catch((e: unknown): ChatMessage | null => {
          if (!signal.aborted) throw e
          if (!shown.trim()) return null // stopped before any answer text
          const partial: ChatMessage = {
            id: nanoid(),
            chatId,
            role: 'assistant',
            content: shown,
            meta: { stopped: true, durationMs: Date.now() - startedAt, ...(thought.trim() ? { reasoning: thought.slice(0, 12_000) } : {}), ...(speaker ? { agent: { id: speaker.id, name: speaker.name } } : {}) },
            createdAt: Date.now(),
          }
          emit({ type: 'message', message: partial })
          return partial
        })
        // Stopped before anything was written or run: nothing worth keeping.
        if (!assistant || (assistant.meta?.stopped && !assistant.content.trim() && !assistant.toolEvents?.length)) return null
        if (!xaiRun)
          await addUsage(user.id, chatId, assistant.meta?.model ?? null, assistant.meta?.usage?.input ?? 0, assistant.meta?.usage?.output ?? 0, {
            costUsd: assistant.meta?.usage?.costUsd ?? null,
          })
        return assistant
      }

      let text = message
      let files = runAttachments
      let past = history
      for (;;) {
        const assistant = signal.aborted ? null : await answer(text, files, past)
        if (assistant) {
          await addMessage(assistant)
          last = assistant
        }
        // What the user wrote too late to be taken into that answer is answered next, as its own turn.
        const late = inbox.splice(0)
        if (!late.length || signal.aborted) {
          open = false
          break
        }
        text = late.map((l) => l.text).join('\n\n')
        files = late.flatMap((l) => l.attachments ?? [])
        const now = await getChat(chatId)
        past = contextOf((await listMessages(chatId)).filter((m) => !late.some((l) => l.id === m.id)), now?.compactedAt ?? null)
      }
      const assistant = last
      if (!assistant) return

      if (needsTitle) {
        const title = await generateTitle(titleSource)
        if (title && title.toLowerCase() !== 'new chat') {
          await renameChat(chatId, title)
          emit({ type: 'title', title })
        }
      }

      // Auto-compact once the context the next turn would start with passes the limit (measured by the model).
      const liveMsgs = (await listMessages(chatId)).filter((m) => chat!.compactedAt == null || m.createdAt > chat!.compactedAt!)
      if (shouldCompact(assistant, liveMsgs, summary, effModel, (await getSettings(user.id)).compactAt ?? null)) {
        try {
          const res = await compactChat(chatId)
          if (res) {
            if (!xaiRun) await addUsage(user.id, chatId, assistant.meta?.model ?? null, res.usage.input, res.usage.output)
            emit({ type: 'compacted', compactedAt: res.compactedAt, context: res.context })
          }
        } catch (e) {
          console.error('[compact]', e instanceof Error ? e.message : e)
        }
      }
      // Answer, title and compaction all counted, split by who paid.
      if (xaiRun) await recordXaiUsage(user.id, chatId, assistant.meta?.model ?? null, xaiRun)
      // Nobody was looking when it finished: the answer waits, marked on its agent's tab.
      if (!self.subscribers.size && !place.temp) {
        await setUnread(chatId, true)
        publish(user.id, { type: 'agents' })
      }
    }))

    // Forward the generation's events to this client until it finishes OR the client leaves.
    // If the client leaves, the generation keeps running and persists in the background.
    await follow(gen)
  })
})

/**
 * Cancel an in-flight generation for a chat (explicit stop — the only thing that aborts it). At a table,
 * `agentId` stops that one agent and lets the others go on.
 */
chat.post('/:chatId/stop', async (c) => {
  const user = c.get('user')!
  const chatId = c.req.param('chatId')
  if ((await getChatUserId(chatId)) !== user.id) return c.json({ error: 'Chat not found' }, 404)
  const body = (await c.req.json().catch(() => ({}))) as { agentId?: string }
  if (typeof body.agentId === 'string' && body.agentId) return c.json({ stopped: stopSeat(chatId, body.agentId) })
  return c.json({ stopped: stopGeneration(chatId) })
})

/** Where a conversation stands: whether it is answering right now, and the job on its table's board. */
chat.get('/:chatId/job', async (c) => {
  const user = c.get('user')!
  const chatId = c.req.param('chatId')
  if ((await getChatUserId(chatId)) !== user.id) return c.json({ error: 'Chat not found' }, 404)
  const gen = getGeneration(chatId)
  return c.json({ generating: !!gen && !gen.finished, job: boardOf(await openJobOf(chatId)) })
})

/** Put a job that is stopped or waiting away: it leaves the board (what was said stays in the conversation). */
chat.post('/:chatId/job/dismiss', async (c) => {
  const user = c.get('user')!
  const chatId = c.req.param('chatId')
  if ((await getChatUserId(chatId)) !== user.id) return c.json({ error: 'Chat not found' }, 404)
  const gen = getGeneration(chatId)
  if (gen && !gen.finished) {
    stopGeneration(chatId)
    await gen.done.catch(() => undefined)
  }
  return c.json({ ok: await dismissJob(chatId, user.id) })
})

/**
 * Re-attach to an in-flight generation (resume after a reconnect / reload). Replays
 * everything streamed so far, then streams the rest live. If nothing is running, closes
 * immediately (the finished answer is already persisted and loaded via the messages API).
 */
chat.get('/:chatId/stream', async (c) => {
  const user = c.get('user')!
  const chatId = c.req.param('chatId')
  if ((await getChatUserId(chatId)) !== user.id) return c.json({ error: 'Chat not found' }, 404)
  return streamSSE(c, async (stream) => {
    let live = true
    c.req.raw.signal?.addEventListener('abort', () => { live = false }, { once: true })
    const send = async (e: ChatStreamEvent) => {
      if (!live) return
      try {
        await stream.writeSSE({ data: JSON.stringify(e) })
      } catch {
        live = false
      }
    }
    const gen = getGeneration(chatId)
    if (!gen) {
      await send({ type: 'done' })
      return
    }
    const unsub = subscribe(gen, (e) => void send(e))
    await new Promise<void>((resolve) => {
      let settled = false
      const fin = () => {
        if (!settled) {
          settled = true
          resolve()
        }
      }
      gen.done.then(fin, fin)
      if (c.req.raw.signal?.aborted) fin()
      else c.req.raw.signal?.addEventListener('abort', fin, { once: true })
    })
    unsub()
  })
})
