import { nanoid } from 'nanoid'
import { env } from '../env'
import { resolveModel, clampEffort } from '../../shared/models'
import { runGrokTurn } from './xai'
import { executeLocalTool, type LocalToolContext } from './tools'
import type { ChatStreamEvent, Citation, ToolEvent } from '../../shared/types'

/**
 * The bare agentic step loop, factored out so a SUB-AGENT can reuse it with an
 * isolated context. The ROOT chat loop still lives in run.ts (untouched) — this is a
 * lean, self-contained copy for sub-agents: stream Grok → run any local tool calls →
 * feed results back → repeat until a final answer (or maxSteps).
 *
 * Sub-agent text is NEVER streamed to the client (it would pollute the main answer);
 * only the COMPACT summary returns to the parent. Tool activity IS emitted (tagged with
 * agentId/depth) so the sub-agent's searches show live in the same timeline.
 */
export interface AgentLoopCtx {
  instructions: string
  input: unknown[]
  tools: unknown[]
  cacheKey: string
  maxSteps: number
  toolCtx: LocalToolContext
  /** Tags emitted tool events so the UI can attribute them to this sub-agent. */
  agentId: string
  agentRole?: string
  /** Reasoning depth for this agent's steps. IMPORTANT: when omitted the xAI API
   *  defaults to 'high' — callers should choose deliberately (docs: low = agentic
   *  tool calling, medium = analysis, high/xhigh = the hardest problems). */
  reasoningEffort?: 'low' | 'medium' | 'high' | 'xhigh'
  /** Model id (registry-validated by the caller); defaults to the env model. */
  model?: string
  emit?: (e: ChatStreamEvent) => void | Promise<void>
  signal?: AbortSignal
}

export interface AgentLoopResult {
  text: string
  reasoning: string
  citations: Citation[]
  toolEvents: ToolEvent[]
  usage: { input: number; output: number; cached: number; costUsd: number }
  stepsUsed: number
}

function safeJson(raw: string): unknown {
  try {
    return raw ? JSON.parse(raw) : {}
  } catch {
    return raw
  }
}

export async function runAgentLoop(ctx: AgentLoopCtx): Promise<AgentLoopResult> {
  const { instructions, input, tools, cacheKey, maxSteps, toolCtx, agentId, agentRole, emit, signal } = ctx
  const spec = resolveModel(ctx.model)
  const model = spec.id
  // Clamped to what the model really supports (e.g. 'medium' → 'low' on grok-4.3,
  // whose documented/verified levels are low|high).
  const reasoningEffort = clampEffort(spec, ctx.reasoningEffort ?? 'medium')
  const depth = toolCtx.depth ?? 1
  const tag = (e: ToolEvent): ToolEvent => ({ ...e, agentId, agentRole, depth })

  let text = ''
  let reasoning = ''
  const citations: Citation[] = []
  const seen = new Set<string>()
  const toolEvents: ToolEvent[] = []
  const usage = { input: 0, output: 0, cached: 0, costUsd: 0 }
  let stepsUsed = 0

  for (let step = 0; step < maxSteps; step++) {
    if (signal?.aborted) break // client gone → don't run another (billed) round
    stepsUsed = step + 1
    const turn = await runGrokTurn(
      { model, instructions, input, tools, cacheKey, reasoningEffort },
      {
        // Sub-agent prose is summarized, not streamed — collect only.
        onText: (d) => {
          text += d
        },
        onReasoning: (d) => {
          reasoning += d
        },
        signal,
      },
    )

    for (const st of turn.serverToolCalls) {
      const ev = tag({ id: nanoid(8), name: st.type.replace(/_call$/, ''), status: 'done', label: st.label })
      toolEvents.push(ev)
      await emit?.({ type: 'tool', event: ev })
    }

    if (turn.citations.length) {
      const fresh = turn.citations.filter((c) => c.url && !seen.has(c.url))
      for (const c of fresh) seen.add(c.url)
      citations.push(...fresh)
    }

    if (turn.usage) {
      usage.input += turn.usage.input ?? 0
      usage.output += turn.usage.output ?? 0
      usage.cached += turn.usage.cached ?? 0
      usage.costUsd += turn.usage.costUsd ?? 0
    }

    // Echo the model's output items VERBATIM (encrypted reasoning included) so the next
    // step continues its chain of thought instead of re-thinking from scratch — same
    // documented pattern as the root loop (docs: input=[*response.output, …]). Skip only
    // a function_call we won't execute (hallucinated name → would dangle without output).
    {
      const executedIds = new Set(turn.functionCalls.map((f) => f.call_id))
      for (const item of turn.output) {
        const t = item as { type?: string; call_id?: string }
        if (t?.type === 'function_call' && !(t.call_id != null && executedIds.has(t.call_id))) continue
        input.push(item)
      }
    }

    if (!turn.functionCalls.length) break

    for (const fc of turn.functionCalls) {
      const id = nanoid(8)
      await emit?.({ type: 'tool', event: tag({ id, name: fc.name, status: 'running', input: safeJson(fc.arguments) }) })
      const { output, event } = await executeLocalTool(fc.name, fc.arguments, toolCtx)
      const doneEvent = tag({ ...event, id })
      toolEvents.push(doneEvent)
      await emit?.({ type: 'tool', event: doneEvent })
      input.push({
        type: 'function_call_output',
        call_id: fc.call_id,
        output: typeof output === 'string' ? output : JSON.stringify(output),
      })
    }
  }

  return { text, reasoning, citations, toolEvents, usage, stepsUsed }
}
