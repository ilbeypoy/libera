import type { Attachment, ChatStreamEvent } from '../../shared/types'

/**
 * Background generation hub. A chat answer runs here as a DETACHED promise that is
 * independent of the HTTP request that started it: it streams to whoever is connected,
 * but it runs to completion and persists itself even if the client disconnects (page
 * closed, internet dropped, laptop slept). A reconnecting client can re-attach to a
 * still-running generation via the resume endpoint and replay everything so far.
 *
 * The generation owns its own AbortController — the client disconnect does NOT abort it;
 * only an explicit "stop" does. This is what makes work survive a lost connection.
 *
 * A generation can be SPOKEN TO while it runs: the user is never locked out of a conversation
 * that is answering. `hear` hands a new line to the work in progress (a single agent takes it in
 * at its next step; a table lets everyone at it hear). It answers false once the work has let go
 * of the conversation — then the line starts a new generation.
 */
export interface Generation {
  chatId: string
  buffer: ChatStreamEvent[]
  subscribers: Set<(e: ChatStreamEvent) => void>
  controller: AbortController
  done: Promise<void>
  finished: boolean
  /** Hand a line the user wrote meanwhile (kept as the message `id`) to the work in progress. False: too late, it is over. */
  hear?: (text: string, attachments?: Attachment[], id?: string) => boolean
  /** Stop one agent of a table and let the others go on. False: that agent is not at work here. */
  stopSeat?: (agentId: string) => boolean
  /**
   * A long-running generation (a table at work for hours) keeps no history of events: whoever joins is
   * told where things stand now (who is at work, the board) and gets what follows. Messages are read
   * from the database like any others.
   */
  snapshot?: () => ChatStreamEvent[]
}

const active = new Map<string, Generation>()

/** The live generation for a chat, if one is currently running (or just finished). */
export function getGeneration(chatId: string): Generation | undefined {
  return active.get(chatId)
}

export function isGenerating(chatId: string): boolean {
  const g = active.get(chatId)
  return !!g && !g.finished
}

/** Explicitly cancel an in-flight generation (the only thing that aborts it). */
export function stopGeneration(chatId: string): boolean {
  const g = active.get(chatId)
  if (g && !g.finished) {
    g.controller.abort()
    return true
  }
  return false
}

/** Stop one agent at a table; everyone else there goes on. */
export function stopSeat(chatId: string, agentId: string): boolean {
  const g = active.get(chatId)
  return !!g && !g.finished && !!g.stopSeat?.(agentId)
}

/**
 * Start a detached generation for a chat. `run` receives an `emit` (fan it out to all
 * current + future subscribers) and a `signal` (aborts only on explicit stopGeneration).
 * The returned Generation can be subscribed to for live streaming. The work continues
 * and persists regardless of whether anyone is listening.
 */
export function startGeneration(
  chatId: string,
  run: (emit: (e: ChatStreamEvent) => void, signal: AbortSignal, gen: Generation) => Promise<void>,
): Generation {
  const controller = new AbortController()
  const gen: Generation = {
    chatId,
    buffer: [],
    subscribers: new Set(),
    controller,
    finished: false,
    done: Promise.resolve(),
  }

  const emit = (e: ChatStreamEvent) => {
    if (!gen.snapshot) gen.buffer.push(e)
    for (const sub of gen.subscribers) {
      try {
        sub(e)
      } catch {
        /* a dead/slow subscriber must never break the generation or the others */
      }
    }
  }

  gen.done = (async () => {
    try {
      await run(emit, controller.signal, gen)
    } catch (e) {
      emit({ type: 'error', message: e instanceof Error ? e.message : String(e) })
    } finally {
      gen.hear = undefined
      gen.stopSeat = undefined
      emit({ type: 'done' })
      gen.finished = true
      // Linger briefly so a client that reconnects right at the end can still replay the
      // tail, then drop it to free memory.
      setTimeout(() => {
        if (active.get(chatId) === gen) active.delete(chatId)
      }, 60_000).unref?.()
    }
  })()

  active.set(chatId, gen)
  return gen
}

/**
 * Attach a listener to a generation: it immediately replays every event so far (so a
 * reconnecting client catches up), then receives live events. Returns an unsubscribe fn.
 */
export function subscribe(gen: Generation, cb: (e: ChatStreamEvent) => void): () => void {
  for (const e of gen.snapshot && !gen.finished ? gen.snapshot() : gen.buffer) {
    try {
      cb(e)
    } catch {
      /* ignore */
    }
  }
  if (gen.finished) return () => {}
  gen.subscribers.add(cb)
  return () => gen.subscribers.delete(cb)
}
