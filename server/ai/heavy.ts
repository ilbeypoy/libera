import { brokerWorded, tradingInstructions, tradingTurnFor, workerToolSchemas } from './worker-tools'
import { orderToolSchemas } from './order-tools'
import { nanoid } from 'nanoid'
import { env } from '../env'
import { resolveModel, maxEffort } from '../../shared/models'
import { runGrokTurn } from './xai'
import { runAgentLoop } from './agent-loop'
import { executeLocalTool, type LocalToolContext } from './tools'
import { buildRunContext, withLazyTools, buildUserContent, toInputItem, buildNowNote, type RunOptions } from './run'
import { userZone } from '../lib/user-zone'
import type { ActivitySegment, ChatMessage, ChatStreamEvent, Citation, ToolEvent } from '../../shared/types'

/*
 * HEAVY mode — a faithful replica of Grok 4 Heavy's "study group": the SERVER fans out N
 * FULL-capability agents that each independently attack the SAME query in parallel (each
 * with a different analytical lens for diversity-of-thought), streaming live as tagged
 * lanes; then a Captain SYNTHESIZER critically merges their answers into the best final
 * answer (Mixture-of-Agents). Test-time compute scaling, not hierarchical delegation —
 * every agent is a full peer (same prompt + same full toolset as a normal turn), never a
 * de-tooled subordinate. We DON'T rely on the model choosing to spawn (that failed).
 */
const clampInt = (v: unknown, lo: number, hi: number, d: number) => {
  const n = Math.floor(Number(v))
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d
}
const HEAVY_COUNT = clampInt(process.env.AI_HEAVY_COUNT, 2, 8, 3)
const HEAVY_MAX_STEPS = clampInt(process.env.AI_HEAVY_MAX_STEPS, 1, 10, 6)
const HEAVY_SYNTH_STEPS = clampInt(process.env.AI_HEAVY_SYNTHESIS_STEPS, 1, 8, 4)
const HEAVY_CONCURRENCY = clampInt(process.env.AI_HEAVY_CONCURRENCY, 1, 8, HEAVY_COUNT)
const HEAVY_DIVERSITY = process.env.AI_HEAVY_DIVERSITY !== '0'
const BRIEF_CAP = 4500

// DISTINCT PERSONAS — like Grok 4 Heavy's named specialists, each parallel agent is a
// different character with its own personality, expertise and BIAS, so they genuinely
// disagree and the synthesis has real tension to reconcile (diversity of thought). Each is
// still a full-capability peer with every tool; the persona only changes its ANGLE. Ordered
// so the first 3 (the N=3 default) give the widest spread: balanced lead, bear, bull.
// agentRole = the persona name (shown as the timeline lane label).
interface Persona { name: string; nudge: string }
const PERSONAS: Persona[] = [
  {
    name: 'Atlas · Lead',
    nudge:
      'You are **Atlas**, the balanced senior analyst who anchors the group. Weigh bull and bear honestly and deliver the single strongest, evidence-led take — no spin. Pull the REAL numbers yourself (md_*/EODHD); never guess.',
  },
  {
    name: 'Raven · Bear',
    nudge:
      "You are **Raven**, a ruthless short-seller's mind — the group's skeptic and devil's advocate. Hunt what BREAKS the thesis with hard data: dilution, debt, cash burn, deteriorating fundamentals (md_fundamentals + EODHD statements), accounting flags, hype, value traps, falling knives. Assume the bulls are wrong and prove the downside.",
  },
  {
    name: 'Apex · Bull',
    nudge:
      'You are **Apex**, the contrarian buyer hunting asymmetric upside. When others panic, find the oversold bounce and the mean-reversion — grounded in real md_technicals (RSI/levels) and the actual catalyst, not just optimism. Make the strongest BUY case, with numbers.',
  },
  {
    name: 'Echo · Sentiment',
    nudge:
      'You are **Echo**, the crowd-psychology specialist. Use **x_search HEAVILY** + web_search to read the live panic, retail positioning and the narrative, then judge FEAR/overreaction vs justified — and tie it to the real price move (md_quote/md_history). The crowd is your instrument.',
  },
  {
    name: 'Sage · Value',
    nudge:
      'You are **Sage**, a rigorous value analyst. Go to the REAL financials — md_fundamentals + EODHD statements (balance sheet, earnings, margins, cash flow, valuation multiples). Intrinsic value and the numbers decide; narrative is noise.',
  },
  {
    name: 'Vega · Technical',
    nudge:
      'You are **Vega**, a technical/price-action trader. Pull the REAL chart data — md_technicals + md_history (trend, RSI/MACD/ADX, moving averages, support/resistance, volume). Where are the levels, is it oversold, what does the tape say?',
  },
  {
    name: 'Orion · Macro',
    nudge:
      'You are **Orion**, a macro strategist. Frame it in the bigger picture with real data: rates, the sector and its peers (md_quote across comparables), rotation, the broad-market regime. Idiosyncratic or part of a larger move?',
  },
  {
    name: 'Sigma · Quant',
    nudge:
      'You are **Sigma**, a quant/risk manager. Be numeric: pull real md_history and compute returns, volatility, drawdown, risk-reward and position sizing with `calculate` (or the sandbox for heavier crunching). Quantify the edge AND the risk.',
  },
]

// Concurrency-limited map; fn never throws (callers catch) so order is preserved.
async function runLimited<T, R>(items: T[], limit: number, fn: (t: T, i: number) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length)
  let next = 0
  const worker = async () => {
    while (true) {
      const i = next++
      if (i >= items.length) break
      out[i] = await fn(items[i], i)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  return out
}

interface AgentCandidate {
  role: string
  text: string
  ok: boolean
  citations: Citation[]
  steps: number
}

export async function runHeavyMode(opts: RunOptions): Promise<ChatMessage> {
  // Heavy is the premium mode: lanes analyze at 'high'; the Captain synthesizes at the
  // model's CEILING ('xhigh' on grok-4.6 — the docs' "hardest problems" tier).
  const model = resolveModel(opts.model)
  const synthEffort = maxEffort(model)
  const { instructions, baseTools: rawBaseTools, fresh } = await buildRunContext(opts)
  // update_plan only does something WITH the main loop's per-step working-memory re-injection
  // (run.ts); heavy mode has no such re-anchor and passes no planState, so exposing it here would
  // silently drop the model's plan updates. Strip it from every heavy-mode agent + the synthesizer.
  const baseTools = rawBaseTools.filter((t) => (t as { name?: string }).name !== 'update_plan')
  // Trade-worker tools: only the synthesizer (depth 0) gets them, and only on a Trading turn.
  const trading = await tradingTurnFor({ userId: opts.userId, userText: opts.userText, chatTrading: !!opts.trading, taskRun: opts.taskRun })
  const messageId = nanoid()
  const turnStartedAt = Date.now()
  await opts.emit({ type: 'start', messageId, chatId: opts.chatId, ...(opts.agent ? { agent: { id: opts.agent.id, name: opts.agent.name } } : {}) })

  // Accumulators for the single final message (lanes + synth).
  const toolEvents: ToolEvent[] = []
  const segments: ActivitySegment[] = []
  const allCitations: Citation[] = []
  const seenCites = new Set<string>()
  const usage = { input: 0, output: 0, cached: 0, costUsd: 0 }
  const turnCache = new Map<string, Awaited<ReturnType<typeof executeLocalTool>>>() // SHARED → identical md_*/EODHD fetched once across all agents
  const agentBudget = { spawned: 0, usage: { input: 0, output: 0, cached: 0, costUsd: 0 } }
  // SHARED single-flight guard → heavy-mode lanes can't double-fire the same external mutation.
  const mutationGuard = new Map<string, ReturnType<typeof executeLocalTool>>()
  const memoryBudget = { left: 2 } // long-term memory: at most two writes an answer, across all agents
  const notesBudget = { left: 6 }
  // Shared circuit breaker across lanes + synth (identical failing call refused after 3 tries).
  const failCounts = new Map<string, number>()

  const addCite = (c: Citation) => {
    if (c.url && !seenCites.has(c.url)) {
      seenCites.add(c.url)
      allCitations.push(c)
    }
  }
  // Each agent's tool activity is folded into THIS message's toolEvents + segments (tagged
  // with its agentId) so it persists + interleaves as a lane, then forwarded to the client.
  const laneEmit = (e: ChatStreamEvent) => {
    if (e.type === 'tool' && e.event.agentId) {
      const i = toolEvents.findIndex((t) => t.id === e.event.id)
      if (i >= 0) toolEvents[i] = e.event
      else {
        toolEvents.push(e.event)
        segments.push({ kind: 'tool', eventId: e.event.id })
      }
    }
    return opts.emit(e)
  }

  // The shared conversation input (history + the user's actual query). Each agent gets a
  // COPY (the loop appends to it) and works the SAME problem.
  const baseInput: unknown[] = []
  for (const m of opts.history) {
    if ((m.role === 'user' || m.role === 'assistant') && m.content?.trim()) baseInput.push(toInputItem(m.role, m.content))
  }
  baseInput.push(buildNowNote(fresh || undefined, await userZone(opts.userId))) // fresh date/time/session and the portfolio as it stands now, after the cached prefix
  baseInput.push(buildUserContent(opts.userText, opts.attachments))

  // ── 1) FAN OUT: N full-capability agents on the same query, in parallel ──────────────
  // Shared "deep research" mandate so every agent grounds in REAL market data (not web
  // summaries) — this is Heavy: rigorous analysis, not a quick take.
  const DEPTH =
    `\n\n# This is HEAVY deep-research mode — GROUND EVERYTHING IN REAL DATA\n` +
    `You are one of several expert agents analyzing this IN PARALLEL. Do NOT answer from web-article summaries alone. Pull the ACTUAL numbers with your tools:\n` +
    `- For a market scan / "find candidates", call \`load_tools(["eodhd"])\` then use \`stock_screener\` to find REAL names by the actual criteria (% drop, volume, RSI) — don't just web_search a "biggest losers" list.\n` +
    `- For each name, pull \`md_quote\` / \`md_technicals\` / \`md_fundamentals\` for the real numbers; for news/catalysts use \`web_search\` + \`web_fetch\` (read the article bodies, not headlines), and \`x_search\` for live sentiment.\n` +
    `- Use \`calculate\`${env.SANDBOX_ENABLED ? ' or the code sandbox (run_python over data_fetch files)' : ''} for any real quantitative work.\n` +
    `Give your strongest INDEPENDENT analysis from your angle, grounded in tool results — never guess a number.`
  const personas = Array.from({ length: HEAVY_COUNT }, (_, i) => PERSONAS[HEAVY_DIVERSITY ? i % PERSONAS.length : 0])
  const candidates = await runLimited<Persona, AgentCandidate>(personas, HEAVY_CONCURRENCY, async (persona, i) => {
    const agentId = `heavy-${i}`
    const ins = HEAVY_DIVERSITY ? `${instructions}${DEPTH}\n\n# Your persona\n${persona.nudge}` : `${instructions}${DEPTH}`
    const toolCtx: LocalToolContext = {
      userId: opts.userId,
      projectId: opts.projectId ?? null,
      chatId: opts.chatId,
      turnCache,
      signal: opts.signal,
      depth: 1,
      agentPath: [agentId],
      rootChatId: opts.chatId,
      emit: laneEmit,
      agentBudget,
      mutationGuard,
      failCounts,
      taskRun: opts.taskRun,
      callbackOf: opts.callbackOf,
      wake: opts.wake,
      memoryBudget,
      notesBudget,
    }
    try {
      const res = await runAgentLoop({
        instructions: ins,
        input: [...baseInput],
        tools: withLazyTools(baseTools, opts.chatId),
        cacheKey: `${opts.chatId}:heavy:${i}`, // each agent its own xAI cache lane
        maxSteps: HEAVY_MAX_STEPS,
        toolCtx,
        agentId,
        agentRole: persona.name,
        model: model.id,
        reasoningEffort: 'high', // full-peer analysts — explicit, not API-default
        emit: laneEmit,
        signal: opts.signal,
      })
      for (const c of res.citations) addCite(c)
      usage.input += res.usage.input
      usage.output += res.usage.output
      usage.cached += res.usage.cached
      usage.costUsd += res.usage.costUsd ?? 0
      return { role: persona.name, text: (res.text || '').trim(), ok: !!(res.text || '').trim(), citations: res.citations, steps: res.stepsUsed }
    } catch (e) {
      return { role: persona.name, text: '', ok: false, citations: [], steps: 0 }
    }
  })

  const good = candidates.filter((a) => a.ok && a.text)

  // ── 2) SYNTHESIZE (the Captain): critically merge the candidates into the final answer ──
  // Stream the synthesizer's text to the client as the message body. It has the FULL toolset
  // too, so it can verify a number or pull one more fact when the agents disagree.
  let fullText = ''
  let reasoningText = ''
  let firstTokenAt = 0

  if (!good.length) {
    // Every agent failed — degrade gracefully to the longest candidate (or a notice).
    fullText = candidates.map((c) => c.text).sort((a, b) => b.length - a.length)[0] || '⚠️ Heavy mode produced no answer — please retry.'
    await opts.emit({ type: 'text', delta: fullText })
  } else if (good.length === 1) {
    // Only one survived — stream it as-is (no synthesis needed).
    fullText = good[0].text
    await opts.emit({ type: 'text', delta: fullText })
  } else {
    const briefs = good.map((a, i) => `### Agent ${i + 1} — "${a.role}" lens\n${a.text.slice(0, BRIEF_CAP)}`).join('\n\n')
    const synthInstructions =
      instructions +
      tradingInstructions(trading) +
      `\n\n# SYNTHESIS — you are the lead (Captain) of a parallel "study group"\n` +
      `${good.length} independent, full-capability agents each analyzed the user's request IN PARALLEL, each from a different angle (neutral, bear-case, deep-data, sentiment, macro, quant). Their analyses are given below. Produce the BEST possible FINAL answer by CRITICALLY combining them:\n` +
      `- Do NOT just concatenate or pick one. Reconcile them.\n` +
      `- Where agents AGREE, state it with confidence. Where they DISAGREE on a fact/number, prefer the one backed by a tool result — verify with a quick tool call if it matters — or surface the disagreement honestly.\n` +
      `- Keep the strongest evidence from each; drop weak/unsupported claims; fill any gap.\n` +
      `- Write the polished final answer directly to the user in the house style (cashtags like $NVDA, tables, dense + precise). Do NOT narrate "the agents said…" — just deliver the best synthesized answer.`
    const synthInput: unknown[] = [
      ...baseInput,
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: `[The parallel analyses to synthesize — not from me, from your agents]\n\n${briefs}` }] },
    ]

    const synthTools = trading.on ? [...withLazyTools(baseTools, opts.chatId), ...brokerWorded([...workerToolSchemas, ...orderToolSchemas], trading.userId)] : withLazyTools(baseTools, opts.chatId)
    const safeJson = (raw: string) => {
      try {
        return raw ? JSON.parse(raw) : {}
      } catch {
        return raw
      }
    }
    const synthCtx: LocalToolContext = {
      userId: opts.userId, userText: opts.userText, tradingTurn: trading.on, projectId: opts.projectId ?? null, chatId: opts.chatId,
      turnCache, signal: opts.signal, depth: 0, rootChatId: opts.chatId, emit: opts.emit, agentBudget, mutationGuard, failCounts,
      taskRun: opts.taskRun, callbackOf: opts.callbackOf, wake: opts.wake, memoryBudget, notesBudget,
    }

    for (let step = 0; step < HEAVY_SYNTH_STEPS; step++) {
      if (opts.signal?.aborted) break
      const turn = await runGrokTurn(
        { model: model.id, instructions: synthInstructions, input: synthInput, tools: synthTools, cacheKey: `${opts.chatId}:heavy:synth`, reasoningEffort: synthEffort },
        {
          onText: (d) => {
            if (!firstTokenAt) firstTokenAt = Date.now()
            fullText += d
            void opts.emit({ type: 'text', delta: d })
          },
          onReasoning: (d) => {
            reasoningText += d
            void opts.emit({ type: 'reasoning', delta: d })
          },
          signal: opts.signal,
        },
      )
      for (const st of turn.serverToolCalls) {
        const ev: ToolEvent = { id: nanoid(8), name: st.type.replace(/_call$/, ''), status: 'done', label: st.label }
        toolEvents.push(ev)
        segments.push({ kind: 'tool', eventId: ev.id })
        await opts.emit({ type: 'tool', event: ev })
      }
      for (const c of turn.citations) addCite(c)
      if (turn.usage) {
        usage.input += turn.usage.input ?? 0
        usage.output += turn.usage.output ?? 0
        usage.cached += turn.usage.cached ?? 0
        usage.costUsd += turn.usage.costUsd ?? 0
      }
      // Verbatim echo (encrypted reasoning + messages + tool calls) — same documented
      // continuity pattern as the main loop; skip only un-executed function_calls.
      {
        const executedIds = new Set(turn.functionCalls.map((f) => f.call_id))
        for (const item of turn.output) {
          const t = item as { type?: string; call_id?: string }
          if (t?.type === 'function_call' && !(t.call_id != null && executedIds.has(t.call_id))) continue
          synthInput.push(item)
        }
      }
      if (!turn.functionCalls.length) break
      for (const fc of turn.functionCalls) {
        const id = nanoid(8)
        await opts.emit({ type: 'tool', event: { id, name: fc.name, status: 'running', input: safeJson(fc.arguments) } })
        const { output, event } = await executeLocalTool(fc.name, fc.arguments, synthCtx)
        const done: ToolEvent = { ...event, id }
        toolEvents.push(done)
        segments.push({ kind: 'tool', eventId: done.id })
        await opts.emit({ type: 'tool', event: done })
        synthInput.push({ type: 'function_call_output', call_id: fc.call_id, output: typeof output === 'string' ? output : JSON.stringify(output) })
      }
    }
  }

  usage.input += agentBudget.usage.input
  usage.output += agentBudget.usage.output
  usage.cached += agentBudget.usage.cached
  usage.costUsd += agentBudget.usage.costUsd ?? 0
  if (allCitations.length) await opts.emit({ type: 'citations', citations: allCitations })

  const cachePct = usage.input ? Math.round((usage.cached / usage.input) * 100) : 0
  console.log(
    `[cost] chat=${opts.chatId} HEAVY agents=${candidates.length}/${good.length} steps=synth in=${usage.input} cached=${usage.cached} (${cachePct}%) out=${usage.output} cost=$${usage.costUsd.toFixed(4)}`,
  )

  const thinkingMs = (firstTokenAt || Date.now()) - turnStartedAt
  const durationMs = Date.now() - turnStartedAt
  const message: ChatMessage = {
    id: messageId,
    chatId: opts.chatId,
    role: 'assistant',
    content: fullText,
    citations: allCitations.length ? allCitations : undefined,
    toolEvents: toolEvents.length ? toolEvents : undefined,
    segments: segments.length ? segments : undefined,
    meta: {
      model: model.id,
      mode: 'heavy',
      reasoningEffort: synthEffort,
      usage,
      thinkingMs,
      durationMs,
      ...(reasoningText.trim() ? { reasoning: reasoningText.slice(0, 12_000) } : {}),
      ...(opts.agent ? { agent: { id: opts.agent.id, name: opts.agent.name } } : {}),
    },
    createdAt: Date.now(),
  }
  await opts.emit({ type: 'message', message })
  return message
}
