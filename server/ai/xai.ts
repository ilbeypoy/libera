import { createParser } from 'eventsource-parser'
import { env } from '../env'
import * as db from '../db'
import type { Citation } from '../../shared/types'
import { resolveModel } from '../../shared/models'
import { LOCAL_TOOL_NAMES } from './tools'
import { classifyXaiFailure, XaiAuthError, xaiAccessToken, xaiErrorText, xaiFetch, xaiGrokProxyHeaders, xaiOauthBaseUrl } from '../lib/xai-oauth'
import { currentXaiRun, mintOpaque, type XaiRun } from './xai-auth'

export interface GrokFunctionCall {
  call_id: string
  name: string
  arguments: string
}

export interface GrokTurnResult {
  text: string
  functionCalls: GrokFunctionCall[]
  serverToolCalls: { type: string; label?: string }[]
  citations: Citation[]
  /** costUsd — the EXACT billed cost of this request (docs: cost_in_usd_ticks, 1 USD =
   *  10^10 ticks; includes cache discounts AND server-side tool invocation fees). */
  usage?: { input?: number; output?: number; cached?: number; costUsd?: number }
  output: unknown[]
  /** Which account answered: the user's Grok subscription or the server's API key. */
  via: 'subscription' | 'api'
}

export interface GrokTurnHandlers {
  onText?: (delta: string) => void
  onReasoning?: (delta: string) => void
  signal?: AbortSignal
}

export interface GrokTurnRequest {
  /** 'required': the answer must be a call to one of the tools (a step whose whole answer IS a tool call). */
  toolChoice?: 'auto' | 'required'
  model: string
  instructions: string
  input: unknown[]
  tools: unknown[]
  /**
   * Stable per-conversation id sent as `x-grok-conv-id`. xAI auto-caches the
   * repeated prefix (system prompt + tools + prior input, up to and including
   * tool results) at ~84% off, but only routes cache hits when every step of a
   * turn — and every turn of a chat — carries the SAME conv id. Without it the
   * whole N² resend tail is billed at the full input rate. Pass the chatId.
   */
  cacheKey?: string
  /** Maps the composer's Fast/Expert/Heavy mode → xAI reasoning_effort.
   *  'none' is grok-4.3-only (REST spec: disables reasoning completely). */
  reasoningEffort?: 'none' | 'low' | 'medium' | 'high' | 'xhigh'
  /** Caps the SERVER-SIDE agentic loop (web_search/x_search/…) inside ONE request.
   *  REST spec: `max_turns` (integer|null), "ignored for any non-agentic requests";
   *  unset → the server's global default cap. */
  maxTurns?: number
}

/** The run could not use the Grok subscription and may not fall back to the API key. */
export class XaiSubscriptionError extends Error {}

/** Plain messages + tool I/O only: what any account accepts. */
const PLAIN_ITEM = new Set(['message', 'function_call', 'function_call_output'])
const plainInput = (input: unknown[]) =>
  input.filter((it) => {
    const t = it && typeof it === 'object' ? (it as { type?: unknown }).type : undefined
    return t == null || PLAIN_ITEM.has(String(t))
  })

/** Give up on the subscription for this run: continue on the API key if allowed, else fail clearly. */
function leaveSubscription(run: XaiRun, reason: string): null {
  if (run.ownOnly) throw new XaiSubscriptionError(`Your Grok subscription could not be used (${reason}). Reconnect it in Settings → Grok subscription.`)
  if (!run.fallbackToApi)
    throw new XaiSubscriptionError(
      `The Grok subscription could not be used (${reason}). Turn on “Continue on the API key” or reconnect it in Settings → Grok subscription.`,
    )
  run.mode = 'api'
  if (!run.switched) {
    run.switched = { at: Date.now(), reason, midRun: true }
    run.notify?.(`${reason} — continuing on the API key.`)
  }
  console.log(`[xai] user=${run.userId} subscription → API key: ${reason}`)
  return null
}

/**
 * The subscription attempt (Hermes' xai-oauth recovery): a stale token is refreshed and the call
 * retried once; an entitlement 403 (usage ran out, plan not allowed) is recorded and the run moves
 * to the API key. Returns null when the run left the subscription; any other failure (a bad
 * request, a server error) is handed back unchanged — it isn't about the account.
 */
async function viaSubscription(run: XaiRun, send: (bearer: string) => Promise<Response>): Promise<Response | null> {
  const why = (e: unknown) => (e instanceof XaiAuthError ? e.message : e instanceof Error ? e.message : String(e))
  let token: string
  try {
    token = await xaiAccessToken(run.userId)
  } catch (e) {
    return leaveSubscription(run, why(e))
  }
  let res = await send(token)
  if (res.ok) return res
  let text = await res.text().catch(() => '')
  let kind = classifyXaiFailure(res.status, text)
  if (kind === 'stale') {
    try {
      token = await xaiAccessToken(run.userId, { stale: token })
    } catch (e) {
      return leaveSubscription(run, why(e))
    }
    res = await send(token)
    if (res.ok) return res
    text = await res.text().catch(() => '')
    kind = classifyXaiFailure(res.status, text)
    if (kind === 'stale') kind = 'entitlement' // still refused with a fresh token: stop refreshing
  }
  if (kind === 'entitlement') {
    const reason = `Grok subscription: ${xaiErrorText(text)}`
    await db.markXaiExhausted(run.userId, reason).catch(() => {})
    return leaveSubscription(run, reason)
  }
  if (kind === 'rate_limit') return leaveSubscription(run, 'the Grok subscription is rate-limited right now')
  if (kind === 'client') return leaveSubscription(run, `xAI no longer accepts this way of asking with a Grok plan (${res.status}: ${xaiErrorText(text)}) — it needs an update`)
  return new Response(text, { status: res.status, statusText: res.statusText, headers: res.headers })
}

/**
 * POST a JSON body to xAI with the current run's account: the user's Grok subscription when the
 * run has one (see xai-auth.ts), else the server's API key. Once a run has moved to the API key,
 * opaque items minted on the subscription account are left out of what is sent.
 */
export async function xaiPost(
  path: string,
  body: Record<string, unknown>,
  opts: { signal?: AbortSignal; headers?: Record<string, string> } = {},
): Promise<{ res: Response; via: 'subscription' | 'api' }> {
  const run = currentXaiRun()
  const send = (base: string, bearer: string, b: Record<string, unknown>) => {
    // The Grok Build proxy's own headers first (only when the address is the proxy); the caller's win over them.
    const headers = new Headers(xaiGrokProxyHeaders(base))
    headers.set('content-type', 'application/json')
    for (const [k, v] of Object.entries(opts.headers ?? {})) headers.set(k, v)
    headers.set('authorization', `Bearer ${bearer}`)
    return xaiFetch(`${base}${path}`, { method: 'POST', headers, body: JSON.stringify(b), signal: opts.signal })
  }
  if (run?.mode === 'subscription') {
    // The subscription bearer only ever goes to *.x.ai or to xAI's Grok Build proxy.
    const res = await viaSubscription(run, (bearer) => send(xaiOauthBaseUrl(env.XAI_BASE_URL), bearer, body))
    if (res) return { res, via: 'subscription' }
  }
  // An API key pays from here on: the person's own, else the server's — which answers only for the admin (and for calls outside any user's run).
  if (run?.ownOnly) throw new XaiSubscriptionError('Your Grok account is needed for this — sign in, or add an xAI API key of your own, in Apps → Grok.')
  const apiKey = run?.apiKey ?? env.XAI_API_KEY
  if (!apiKey) throw new XaiSubscriptionError('No AI account is connected: sign in with your Grok account, or add an xAI API key, in Apps → Grok.')
  let b = body
  if (run?.switched && Array.isArray(body.input)) b = { ...body, input: (body.input as unknown[]).filter((it) => !(it && typeof it === 'object' && run.minted.has(it))) }
  let res = await send(env.XAI_BASE_URL, apiKey, b)
  if (!res.ok && run?.switched?.midRun && res.status === 400 && Array.isArray(b.input)) {
    // Something minted on the other account may still be refused: resend plain messages + tool I/O.
    const text = await res.text().catch(() => '')
    const plain = plainInput(b.input as unknown[])
    res =
      plain.length < (b.input as unknown[]).length
        ? await send(env.XAI_BASE_URL, apiKey, { ...b, input: plain })
        : new Response(text, { status: res.status, statusText: res.statusText, headers: res.headers })
  }
  return { res, via: 'api' }
}

/** Server-side tool calls (web_search, x_search, …) are billed per successful call. */
const SERVER_TOOL_CALL_USD = 0.005

/**
 * What a request costs on the API at list price: tokens × the model's rates (2× at long context)
 * plus the server-side tool calls in its output. A subscription request's cost_in_usd_ticks is
 * xAI's own subscription accounting (~34% of list), not what the API key would have paid.
 */
export function listPriceUsd(model: string, usage: { input?: number; output?: number; cached?: number } | undefined, output: unknown[]): number {
  const { price, longContextAt } = resolveModel(model)
  const input = usage?.input ?? 0
  const cached = Math.min(usage?.cached ?? 0, input)
  const scale = input >= longContextAt ? 2 : 1
  const tokens = (((input - cached) * price.input + cached * price.cachedInput + (usage?.output ?? 0) * price.output) * scale) / 1e6
  const serverCalls = output.filter((it) => {
    const type = String((it as { type?: unknown } | null)?.type ?? '')
    return type.endsWith('_call') && type !== 'function_call'
  }).length
  return tokens + serverCalls * SERVER_TOOL_CALL_USD
}

/** Count a finished request against the run's account; subscription requests bill the API nothing. */
export function settleXaiUsage<U extends { input?: number; output?: number; cached?: number; costUsd?: number }>(
  via: 'subscription' | 'api',
  model: string,
  usage: U | undefined,
  output: unknown[],
): U | undefined {
  const run = currentXaiRun()
  if (run) {
    const t = run.tally[via]
    t.requests++
    t.input += usage?.input ?? 0
    t.output += usage?.output ?? 0
    t.costUsd += via === 'subscription' ? listPriceUsd(model, usage, output) : (usage?.costUsd ?? listPriceUsd(model, usage, output))
    if (via === 'subscription') mintOpaque(run, output)
  }
  return via === 'subscription' && usage ? { ...usage, costUsd: 0 } : usage
}

/**
 * Run ONE streaming request against the xAI Responses API (/v1/responses).
 * Streams text via handlers.onText; returns the final assembled text, any LOCAL
 * function calls that need executing, server-side tool activity, and citations.
 *
 * The final `response.completed` event is treated as the source of truth, so we
 * stay resilient even if an intermediate streaming event name differs.
 */
/** No byte from xAI for this long = the stream died silently (seen 2026-09-29: a turn hung 13+ min). */
const STALL_MS = Math.max(30_000, Number(process.env.XAI_STALL_MS ?? 150_000) || 150_000)

/** Tests answer in the model's place: what a request gets back is scripted, and nothing leaves the machine. */
let scripted: ((req: GrokTurnRequest, handlers: GrokTurnHandlers) => Promise<GrokTurnResult>) | null = null
export function __setGrokScript(fn: typeof scripted): void {
  scripted = fn
}

/**
 * Run ONE streaming request, guarded by a stall watchdog: if xAI sends nothing for STALL_MS the
 * request is cut and — when no answer text was streamed yet, so nothing ran and nothing is shown
 * twice — sent again (up to 2 retries). The caller's own abort (Stop) still ends it at once.
 */
export async function runGrokTurn(req: GrokTurnRequest, handlers: GrokTurnHandlers = {}): Promise<GrokTurnResult> {
  if (scripted) return scripted(req, handlers)
  for (let attempt = 0; ; attempt++) {
    let textSeen = false
    const guarded: GrokTurnHandlers = {
      ...handlers,
      onText: (d) => {
        textSeen = true
        handlers.onText?.(d)
      },
    }
    try {
      return await runGrokTurnOnce(req, guarded)
    } catch (e) {
      const stalled = e instanceof Error && (e as Error & { stalled?: boolean }).stalled
      if (!stalled || handlers.signal?.aborted || textSeen || attempt >= 2) throw e
      console.warn(`[xai] stream stalled (no data for ${Math.round(STALL_MS / 1000)}s) — retrying the step (${attempt + 1}/2)`)
    }
  }
}

async function runGrokTurnOnce(req: GrokTurnRequest, handlers: GrokTurnHandlers): Promise<GrokTurnResult> {
  // One controller per request: the caller's abort flows in; the watchdog can cut it on its own.
  const ctl = new AbortController()
  const onAbort = () => ctl.abort()
  if (handlers.signal?.aborted) ctl.abort()
  else handlers.signal?.addEventListener('abort', onAbort, { once: true })
  let stalled = false
  let timer: ReturnType<typeof setTimeout> | null = null
  const arm = () => {
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => {
      stalled = true
      ctl.abort()
    }, STALL_MS)
  }
  const stallError = () => Object.assign(new Error(`xAI stream stalled — no data for ${Math.round(STALL_MS / 1000)}s`), { stalled: true })
  arm()
  try {
    return await runGrokStream(req, handlers, ctl.signal, arm)
  } catch (e) {
    if (stalled) throw stallError()
    throw e
  } finally {
    if (timer) clearTimeout(timer)
    handlers.signal?.removeEventListener('abort', onAbort)
  }
}

async function runGrokStream(req: GrokTurnRequest, handlers: GrokTurnHandlers, signal: AbortSignal, alive: () => void): Promise<GrokTurnResult> {
  const body: Record<string, unknown> = {
    model: req.model,
    instructions: req.instructions,
    input: req.input,
    stream: true,
    store: false,
    // ZDR-style reasoning continuity (docs: "Returning encrypted thinking content" +
    // prompt-caching "What Breaks Caching"): with store:false the model's chain of
    // thought is LOST between agentic steps unless we ask for the encrypted reasoning
    // items and echo them back verbatim in the next request's input. Omitting this is
    // xAI's documented #1 cause of cache misses — and it forces a from-scratch re-think
    // every step. The caller (run.ts / agent-loop.ts) echoes `output` verbatim.
    include: ['reasoning.encrypted_content'],
  }
  // Responses-API cache routing (docs: prompt-caching/maximizing-cache-hits): the
  // documented field for /v1/responses is `prompt_cache_key` in the BODY — it "functions
  // identically to setting x-grok-conv-id" (which is the Chat Completions mechanism).
  // We send both: the body field is the contract, the header is belt-and-suspenders.
  if (req.cacheKey) body.prompt_cache_key = req.cacheKey
  // Reasoning controls go in the NESTED Responses-API `reasoning` object. The flat
  // `reasoning_effort` form is silently IGNORED by xAI — verified empirically against
  // grok-4.3: flat high ≈ flat low (~330 reasoning tokens) while nested high yields
  // ~530–770, i.e. Expert was secretly running at Fast depth. `summary:'detailed'`
  // also makes the model surface its real planning as the visible "Thought".
  if (req.reasoningEffort) body.reasoning = { effort: req.reasoningEffort, summary: 'detailed' }
  if (req.maxTurns && Number.isFinite(req.maxTurns)) body.max_turns = Math.max(1, Math.floor(req.maxTurns))
  // xAI rejects tool_choice when no tools are provided (e.g. summary/title calls).
  if (req.tools.length) {
    body.tools = req.tools
    body.tool_choice = req.toolChoice ?? 'auto'
    body.parallel_tool_calls = true
  }

  const headers: Record<string, string> = {}
  // Route all calls of a conversation to the same backend so the auto-cached
  // prefix actually hits (an unknown header is harmlessly ignored if unsupported).
  if (req.cacheKey) headers['x-grok-conv-id'] = req.cacheKey

  let { res, via } = await xaiPost('/responses', body, { signal, headers })

  if (!res.ok) {
    const errText = await res.text().catch(() => '')
    // Safety net: if a model rejects the `include` field (encrypted reasoning is
    // documented per-model — "some models"), retry once without it rather than
    // failing the whole agentic step. Continuity degrades; the run survives.
    if (res.status === 400 && /include|encrypted/i.test(errText) && body.include) {
      delete body.include
      ;({ res, via } = await xaiPost('/responses', body, { signal, headers }))
    }
    if (!res.ok) {
      const err2 = res.bodyUsed ? errText : await res.text().catch(() => errText)
      throw new Error(`xAI ${res.status} ${res.statusText}: ${(err2 || errText).slice(0, 600)}`)
    }
  }
  if (!res.body) throw new Error('xAI response had no body')

  let text = ''
  const fnByCallId = new Map<string, GrokFunctionCall>()
  const serverToolCalls: { type: string; label?: string }[] = []
  const citations: Citation[] = []
  const citeUrls = new Set<string>()
  let usage: { input?: number; output?: number; cached?: number; costUsd?: number } | undefined
  let finalOutput: unknown[] = []
  let streamError: Error | null = null

  const addCitation = (c: Citation) => {
    if (!c.url || citeUrls.has(c.url)) return
    citeUrls.add(c.url)
    citations.push(c)
  }

  const handleAnnotations = (anns: any[] | undefined) => {
    for (const a of anns ?? []) {
      if (a && typeof a.url === 'string') {
        addCitation({
          url: a.url,
          title: a.title,
          snippet: a.snippet ?? a.text,
          source: a.type === 'x_citation' ? 'x' : 'web',
        })
      }
    }
  }

  const collectFromOutput = (output: any[]) => {
    for (const item of output ?? []) {
      if (!item || typeof item !== 'object') continue
      if (item.type === 'function_call') {
        const callId = item.call_id ?? item.id
        if (callId && LOCAL_TOOL_NAMES.has(item.name)) {
          fnByCallId.set(callId, {
            call_id: callId,
            name: item.name,
            arguments:
              typeof item.arguments === 'string'
                ? item.arguments
                : JSON.stringify(item.arguments ?? {}),
          })
        }
      } else if (item.type === 'message') {
        for (const part of item.content ?? []) {
          if (part?.type === 'output_text') handleAnnotations(part.annotations)
        }
      } else if (typeof item.type === 'string' && item.type.endsWith('_call')) {
        // xAI reports X-search / web-search sub-ops as `custom_tool_call` with the
        // real operation in action.name (e.g. x_keyword_search). Normalize so the UI
        // shows "Searched X" / "Searched the web" instead of a generic chip.
        const op: string = item.action?.name ?? item.name ?? ''
        let type: string = item.type
        if (item.type === 'custom_tool_call') {
          if (op.startsWith('x_')) type = 'x_search_call'
          else if (/web|browse|search/i.test(op)) type = 'web_search_call'
        }
        serverToolCalls.push({
          type,
          label: item.action?.query ?? item.query ?? op,
        })
        // The sources xAI actually searched live on the search-call item (action.sources),
        // NOT only in the model's inline citations. Capture them so the UI shows the links
        // even when the model didn't sprinkle citation markers into its prose.
        const sources = item.action?.sources ?? item.sources ?? item.action?.results ?? item.results
        if (Array.isArray(sources)) {
          const isX = type === 'x_search_call'
          for (const s of sources) {
            const url = typeof s === 'string' ? s : s?.url ?? s?.link
            if (url) addCitation({ url, title: s?.title, snippet: s?.snippet ?? s?.text ?? s?.description, source: isX ? 'x' : 'web' })
          }
        }
      }
    }
  }

  const parser = createParser({
    onEvent(ev) {
      let obj: any
      try {
        obj = JSON.parse(ev.data)
      } catch {
        return
      }
      const type: string = obj?.type ?? ev.event ?? ''

      if (type.endsWith('output_text.delta') && typeof obj.delta === 'string') {
        text += obj.delta
        handlers.onText?.(obj.delta)
      } else if (type.includes('reasoning') && type.endsWith('.delta') && typeof obj.delta === 'string') {
        handlers.onReasoning?.(obj.delta)
      } else if (type === 'response.output_item.done' && obj.item) {
        collectFromOutput([obj.item])
      } else if (type.endsWith('annotation.added') && obj.annotation) {
        handleAnnotations([obj.annotation])
      } else if (type === 'response.completed' || type === 'response.done') {
        const response = obj.response ?? obj
        finalOutput = response.output ?? []
        collectFromOutput(finalOutput as any[])
        if (Array.isArray(response.citations)) {
          for (const c of response.citations) {
            if (typeof c === 'string') addCitation({ url: c })
            else if (c?.url) addCitation({ url: c.url, title: c.title })
          }
        }
        if (response.usage) {
          const ticks = Number(response.usage.cost_in_usd_ticks)
          usage = {
            input: response.usage.input_tokens,
            output: response.usage.output_tokens,
            // Tokens served from xAI's prefix cache (billed ~84% cheaper). Lets us
            // verify the conv-id caching is actually firing.
            cached:
              response.usage.input_tokens_details?.cached_tokens ??
              response.usage.cached_tokens ??
              response.usage.prompt_tokens_details?.cached_tokens,
            // Exact billed cost (verified live docs: /developers/cost-tracking —
            // 1 USD = 10^10 ticks; includes cache discounts + tool invocation fees).
            ...(Number.isFinite(ticks) ? { costUsd: ticks / 1e10 } : {}),
          }
        }
        if (!text) {
          for (const item of finalOutput as any[]) {
            if (item?.type === 'message') {
              for (const part of item.content ?? []) {
                if (part?.type === 'output_text') text += part.text ?? ''
              }
            }
          }
        }
      } else if (type === 'response.failed' || type === 'response.error' || type === 'error') {
        streamError = new Error(
          obj.response?.error?.message ?? obj.error?.message ?? obj.message ?? 'xAI stream error',
        )
      }
    },
  })

  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      alive() // data arrived: the stall watchdog starts over
      parser.feed(decoder.decode(value, { stream: true }))
      if (streamError) break
    }
  } finally {
    reader.releaseLock()
  }

  if (streamError) throw streamError

  return {
    text,
    functionCalls: [...fnByCallId.values()],
    serverToolCalls,
    citations,
    usage: settleXaiUsage(via, req.model, usage, finalOutput),
    output: finalOutput,
    via,
  }
}
