import { nanoid } from 'nanoid'
import { writeInside } from '../lib/safe-fs'
import { join } from 'node:path'
import { MARKET_TOOL_NAMES } from './market-tools'
import { getEodhdFunctionTools, webSearchTool, xSearchTool } from './eodhd-tools'
import { ensureWorkspace, workingDir, readManifest } from '../lib/sandbox'
// Type-only (erased at runtime) → no import cycle with tools.ts, which imports US.
import type { LocalToolContext, LocalToolResult } from './tools'
import type { Citation } from '../../shared/types'

/*
 * App-side multi-agent orchestration. spawn_agent / research_agent / parallel_agents are
 * LOCAL function tools the lead (root) agent can call. Each spawns an ISOLATED sub-agent
 * that re-enters the agentic loop (agent-loop.ts) with its own short context + a read-only
 * tool subset, runs in parallel, and returns a COMPACT cited brief — never its transcript —
 * so the parent's context stays small. Built ourselves; no vendor "multi-agent" model.
 *
 * Bounds (env-tunable): DEPTH × BREADTH caps the agent count, each child loop is SHORTER
 * than the root, each child carries a fresh minimal input, and only the summary returns.
 */
// Depth 2 → a sub-agent may itself spawn one more layer of sub-agents (the lead can
// decompose, and a sub-agent can decompose its own slice). Still hard-bounded by
// SUB_MAX_TOTAL across ALL depths so the agent count can never explode.
const SUB_MAX_DEPTH = Math.max(1, Number(process.env.AI_SUB_MAX_DEPTH ?? 2))
const SUB_MAX_BREADTH = Math.max(1, Number(process.env.AI_SUB_MAX_BREADTH ?? 8)) // ≤ children per fan-out (a watchlist has ~10 names → one-worker-per-name needs room)
const SUB_MAX_STEPS = Math.max(1, Number(process.env.AI_SUB_MAX_STEPS ?? 6)) // each child's step loop (< root MAX_STEPS); a per-entity section needs room to fetch statements + read news + X + write
const SUB_CONCURRENCY = Math.max(1, Number(process.env.AI_SUB_CONCURRENCY ?? 3)) // in-flight children at once
const SUB_MAX_TOTAL = Math.max(1, Number(process.env.AI_SUB_MAX_TOTAL ?? 16)) // hard cap on sub-agents per turn (all depths) — one worker per watchlist name + a couple helpers
const SUB_MAX_RETRY = Math.max(0, Number(process.env.AI_SUB_MAX_RETRY ?? 1)) // auto re-trigger a FAILED child this many times
const INLINE_BRIEF = 1500 // brief ≤ this returns inline in full; longer → full brief to a file, this much inline
const CONTEXT_CAP = 2000 // chars of caller-supplied context handed to a child

export const ROLES = ['research', 'fundamentals', 'technical', 'news', 'quant', 'generalist'] as const
export type AgentRole = (typeof ROLES)[number]

const ROLE_PROMPTS: Record<AgentRole, string> = {
  research:
    'You are a focused research analyst. Investigate the task using web_search, x_search, web_fetch and the market-data tools. Cross-check sources; separate fact from speculation.',
  fundamentals:
    'You are a fundamentals analyst. Pull the company financials (md_fundamentals, EODHD statements), key ratios, margins, growth, balance-sheet health, and valuation. Ground every figure in a tool result.',
  technical:
    'You are a technical analyst. Use md_history / md_technicals for price action, trend, moving averages, RSI/MACD, support/resistance and notable levels. Be precise with numbers and dates.',
  news:
    'You are a news/catalyst analyst. Use web_search to DISCOVER the stories, web_fetch to READ the actual article bodies (not just headlines — the real reason is in the body), and x_search to gauge live trader/retail sentiment. Together they reveal what is moving the stock and why. Date every item and cite the source URL.',
  quant:
    'You are a quantitative analyst. Compute returns, correlations, ratios and comparisons over real fetched data (use calculate for the math). State your method briefly.',
  generalist:
    'You are a sharp generalist analyst. Use whatever tools fit the task to get a grounded, accurate answer, and take an action (portfolio, watchlist, task, message) only if the task explicitly asks for it.',
}

const BRIEF_RULES =
  ' Tag tickers as cashtags ($AAPL). Return ONLY a tight, information-dense brief (a few hundred words max): the key findings, the hard numbers with units, and 2–5 source URLs. No preamble, no sign-off — your output IS the data the lead agent reads.'

function childInstructions(role: AgentRole, today: string): string {
  return (
    `${ROLE_PROMPTS[role]} Today is ${today}. You are a SUB-AGENT handling ONE focused task within a larger ` +
    `research turn. Use your tools to gather real data — never invent a number; assume US markets unless told otherwise.` +
    BRIEF_RULES
  )
}

export interface AgentBudget {
  spawned: number
  usage: { input: number; output: number; cached: number; costUsd: number }
}

export interface AgentResult {
  agentId: string
  role: AgentRole
  task: string
  ok: boolean
  summary: string
  /** Path to the FULL brief in the sandbox when it was too long to return inline. */
  briefFile?: string
  citations: Citation[]
  steps: number
  usage: { input: number; output: number; cached: number; costUsd: number }
  error?: string
}

/* ── tool schemas exposed to the lead agent ───────────────────────────── */
export const subagentTools = [
  {
    type: 'function' as const,
    name: 'research_agent',
    description:
      'Spawn an isolated research sub-agent to investigate ONE focused question. It has web_search, x_search, web_fetch and the market-data tools, runs its own short tool loop in isolation, and returns a tight cited brief. Use it to offload a self-contained piece of research while you keep planning. For several independent questions at once, use parallel_agents instead.',
    parameters: {
      type: 'object',
      properties: {
        question: { type: 'string', description: 'The single, self-contained question for the sub-agent to research.' },
        context: { type: 'string', description: 'Optional brief context (≤2k chars) the sub-agent needs to do the task.' },
      },
      required: ['question'],
    },
  },
  {
    type: 'function' as const,
    name: 'spawn_agent',
    description:
      'Spawn an isolated specialist sub-agent to do ONE focused task and return a brief. Pick the role that fits. Like research_agent but you choose the specialist lens. The sub-agent can also use action tools (portfolio, watchlist, remember, and — outside a scheduled run — create/manage tasks and message the user) and can itself fan out one more layer of sub-agents.',
    parameters: {
      type: 'object',
      properties: {
        role: { type: 'string', enum: [...ROLES], description: 'The specialist lens for the sub-agent.' },
        task: { type: 'string', description: 'The single focused task for the sub-agent.' },
        context: { type: 'string', description: 'Optional brief context (≤2k chars).' },
      },
      required: ['role', 'task'],
    },
  },
  {
    type: 'function' as const,
    name: 'parallel_agents',
    description:
      'Fan out SEVERAL independent sub-agents AT ONCE and get all their briefs back together — the core of deep/"Heavy" research. DECOMPOSE the question into independent sub-tasks, pass them as `tasks`; they run concurrently, each returns a compact cited brief, then YOU synthesize the briefs into the final answer. Far faster than researching each part inline. Use for multi-part questions (e.g. compare several tickers, or gather fundamentals + technicals + news at once).',
    parameters: {
      type: 'object',
      properties: {
        tasks: {
          type: 'array',
          description: `Up to ${SUB_MAX_BREADTH} independent sub-tasks to run in parallel.`,
          items: {
            type: 'object',
            properties: {
              role: { type: 'string', enum: [...ROLES] },
              task: { type: 'string' },
              context: { type: 'string' },
            },
            required: ['task'],
          },
        },
      },
      required: ['tasks'],
    },
  },
]
export const SUBAGENT_TOOL_NAMES = new Set(subagentTools.map((t) => t.name))

/* ── helpers ──────────────────────────────────────────────────────────── */
function parseArgs(raw: string): Record<string, unknown> {
  try {
    return raw ? (JSON.parse(raw) as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}
function normRole(v: unknown): AgentRole {
  return ROLES.includes(v as AgentRole) ? (v as AgentRole) : 'generalist'
}
function today(): string {
  return new Date().toISOString().slice(0, 10)
}
// Concurrency-limited map. fn never throws (runOneAgent catches), so order is preserved.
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

// Read/research + memory + portfolio: safe for a sub-agent to use directly.
const CHILD_ACTION_TOOLS = [
  'remember', 'forget',
  'portfolio_buy', 'portfolio_sell', 'portfolio_set_position', 'portfolio_remove_position', 'portfolio_set_levels',
  'watchlist_add', 'watchlist_remove',
]
// "Trigger" tools (schedule a future AI run / message the user). Withheld during a scheduled
// task run so a task can't spawn more tasks or spam Telegram (task→task loop / fan-out spam).
const CHILD_TRIGGER_TOOLS = ['schedule_create', 'schedule_list', 'schedule_update', 'schedule_delete', 'telegram_send']

/** Does this child's task/role actually need the ~35 EODHD long-tail schemas? Shipping
 *  them to EVERY child costs a large fixed schema block per child-step; a news/sentiment
 *  worker never calls them. Fundamentals/quant always get them; others only when the
 *  task text asks for that kind of data (or the root chat already loaded the group). */
function childNeedsEodhd(role: AgentRole, task: string, rootLoaded: boolean): boolean {
  if (role === 'fundamentals' || role === 'quant') return true
  if (rootLoaded) return true
  return /screen|statement|fundamental|balance|cash ?flow|income|insider|option|macro|treasury|yield|constituent|index|calendar|earnings|ipo|split|dividend|intraday|bulk/i.test(
    task,
  )
}

async function childTools(childDepth: number, ctx: LocalToolContext, role: AgentRole, task: string): Promise<unknown[]> {
  // dynamic → breaks the tools.ts ↔ subagent.ts cycle
  const { localFunctionTools, isEodhdLoaded } = await import('./tools')
  const allow = new Set<string>([
    ...MARKET_TOOL_NAMES, 'web_fetch', 'search_web', 'calculate', 'search_project',
    ...CHILD_ACTION_TOOLS,
  ])
  // Let sub-agents trigger our AI (create/manage tasks) and message the user — EXCEPT inside a
  // scheduled-task execution, where that would risk a task→task loop or notification spam.
  if (!ctx.taskRun && !ctx.callbackOf && !ctx.wake) for (const n of CHILD_TRIGGER_TOOLS) allow.add(n)
  const out: unknown[] = (localFunctionTools as { name: string }[]).filter((t) => allow.has(t.name))
  // EODHD long-tail as LOCAL function tools (responses pass our output guard) — only for
  // children whose work needs them (see childNeedsEodhd).
  if (childNeedsEodhd(role, task, isEodhdLoaded(ctx.toolLane ?? ctx.chatId))) out.push(...(await getEodhdFunctionTools()))
  out.push(webSearchTool(), xSearchTool())
  // Only let a child spawn its own children if depth still permits (bounds the tree; the agent
  // COUNT is independently capped by SUB_MAX_TOTAL across all depths).
  if (childDepth < SUB_MAX_DEPTH) out.push(...subagentTools)
  return out
}

async function runOneAgent(
  role: AgentRole,
  task: string,
  context: string | undefined,
  ctx: LocalToolContext,
  budget: AgentBudget,
  attempt = 0,
): Promise<AgentResult> {
  const { runAgentLoop } = await import('./agent-loop') // dynamic → no top-level cycle
  // True hard cap: a parallel fan-out dispatches its whole batch after a single pre-batch
  // gate, so without this check it could overshoot SUB_MAX_TOTAL by up to breadth-1. Bail
  // cheaply (no loop, no tokens) once the per-turn budget is spent.
  if (budget.spawned >= SUB_MAX_TOTAL) {
    return { agentId: `${role}-cap`, role, task, ok: false, summary: '', citations: [], steps: 0, usage: { input: 0, output: 0, cached: 0, costUsd: 0 }, error: 'sub-agent budget exhausted' }
  }
  const seq = budget.spawned++
  const agentId = `${role}-${seq}`
  const childDepth = (ctx.depth ?? 0) + 1
  const rootChatId = ctx.rootChatId ?? ctx.chatId ?? 'root'
  // Hand the child the shared data the chat already fetched, so it READS those files instead of
  // re-pulling history/quotes the lead agent (or a sibling) already put on disk — the sub-agents
  // don't get the root's working-memory re-anchor, so without this they'd re-fetch blindly.
  const priorData = ctx.chatId ? await readManifest(ctx.chatId) : []
  const dataNote = priorData.length
    ? 'Shared data already on disk in this chat (READ these with read_file / run_python — do NOT re-fetch them):\n' +
      priorData.slice(-12).map((d) => `  - ${d.path} — ${d.label}${d.rows ? ` (${d.rows} rows)` : ''}`).join('\n')
    : ''
  const taskText = [
    task,
    context ? `Context from the lead agent:\n${String(context).slice(0, CONTEXT_CAP)}` : '',
    dataNote,
  ].filter(Boolean).join('\n\n')
  const input: unknown[] = [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: taskText }] }]
  const childCtx: LocalToolContext = {
    userId: ctx.userId,
    projectId: ctx.projectId ?? null,
    chatId: ctx.chatId,
    turnCache: ctx.turnCache, // shared memo → two children fetching the same ticker hit it once
    signal: ctx.signal,
    depth: childDepth,
    agentPath: [...(ctx.agentPath ?? ['root']), agentId],
    rootChatId,
    emit: ctx.emit,
    agentBudget: budget,
    mutationGuard: ctx.mutationGuard, // shared → a child can't double-fire a mutation the root/another child did
    failCounts: ctx.failCounts, // shared circuit breaker — a child can't re-loop a call the turn already burned
    taskRun: ctx.taskRun, // carry the scheduled-run flag so children also withhold task/telegram tools
    callbackOf: ctx.callbackOf,
    wake: ctx.wake,
    memoryBudget: ctx.memoryBudget,
    notesBudget: ctx.notesBudget,
  }

  let result: AgentResult
  try {
    const res = await runAgentLoop({
      instructions: childInstructions(role, today()),
      input,
      tools: await childTools(childDepth, childCtx, role, task),
      // Stable across THIS child's steps, unique per child → its own clean xAI cache bucket.
      cacheKey: `${rootChatId}:sub:${role}:${seq}`,
      maxSteps: SUB_MAX_STEPS,
      toolCtx: childCtx,
      agentId,
      agentRole: role,
      // Workers gather + analyze (docs' 'medium' band); the deep synthesis belongs to
      // the lead. Explicit — omitting it would silently default the API to 'high'.
      reasoningEffort: 'medium',
      emit: ctx.emit,
      signal: ctx.signal,
    })
    budget.usage.input += res.usage.input
    budget.usage.output += res.usage.output
    budget.usage.cached += res.usage.cached
    budget.usage.costUsd += res.usage.costUsd ?? 0
    // The FULL brief is preserved — short ones return inline,
    // long ones are written to a file in the shared sandbox and the parent gets a short
    // summary + the file path (read it in ranges with read_file). Nothing is truncated away.
    const fullBrief = (res.text || '').trim()
    let summary = fullBrief
    let briefFile: string | undefined
    if (fullBrief.length > INLINE_BRIEF) {
      let filed = false
      if (ctx.chatId) {
        try {
          await ensureWorkspace(ctx.chatId)
          const fname = `_agent_${role}_${seq}_${nanoid(4)}.md`
          await writeInside(join(workingDir(ctx.chatId), fname), workingDir(ctx.chatId), fullBrief)
          briefFile = `/home/libera/${fname}`
          summary = `${fullBrief.slice(0, INLINE_BRIEF)}\n\n…[brief truncated here; the FULL version is in ${briefFile} — read it with read_file (offset/limit) if you need the rest]`
          filed = true
        } catch (e) {
          console.error(`[subagent] brief file write failed (${fullBrief.length} chars):`, e instanceof Error ? e.message : e)
        }
      }
      // Couldn't write a file → DON'T silently drop the tail. Return the FULL brief inline; the
      // parent's output guard will spill/cap it if it's oversized, so nothing is lost here.
      if (!filed) summary = fullBrief
    }
    result = {
      agentId, role, task, ok: !!fullBrief, summary: summary || '(no answer produced)', briefFile,
      citations: res.citations, steps: res.stepsUsed, usage: res.usage,
    }
  } catch (e) {
    result = {
      agentId, role, task, ok: false, summary: '', citations: [], steps: 0,
      usage: { input: 0, output: 0, cached: 0, costUsd: 0 }, error: e instanceof Error ? e.message : String(e),
    }
  }

  // Auto re-trigger ONLY on a hard failure (errored or empty brief). Strictly bounded so
  // it can never waste tokens or loop: ≤ SUB_MAX_RETRY times, each retry consumes the same
  // per-turn spawn budget (so it can't exceed SUB_MAX_TOTAL), and a weak-but-present brief
  // is NOT retried. Aborted turns don't retry.
  if (!result.ok && attempt < SUB_MAX_RETRY && budget.spawned < SUB_MAX_TOTAL && !ctx.signal?.aborted) {
    const nudge =
      `${task}\n\n(Your previous attempt returned no usable brief. Call your tools, then output a concise cited brief — do not stop until you have the answer.)`
    return runOneAgent(role, nudge, context, ctx, budget, attempt + 1)
  }
  return result
}

/* ── dispatch (called from tools.ts executeLocalTool) ─────────────────── */
export async function executeSubAgent(name: string, rawArgs: string, ctx: LocalToolContext): Promise<LocalToolResult> {
  const args = parseArgs(rawArgs)
  const id = nanoid(8)
  const callerDepth = ctx.depth ?? 0
  if (!ctx.agentBudget) ctx.agentBudget = { spawned: 0, usage: { input: 0, output: 0, cached: 0, costUsd: 0 } }
  // Never let the double-fire guard be silently absent: if a caller didn't supply one, create
  // it here so this whole sub-agent subtree shares a single-flight guard for mutations.
  if (!ctx.mutationGuard) ctx.mutationGuard = new Map()
  const budget = ctx.agentBudget

  if (callerDepth >= SUB_MAX_DEPTH) {
    const msg = 'max sub-agent depth reached — research this directly instead of spawning'
    return { output: { error: msg }, event: { id, name, status: 'error', label: msg } }
  }
  if (budget.spawned >= SUB_MAX_TOTAL) {
    const msg = `sub-agent budget exhausted (${SUB_MAX_TOTAL} this turn) — synthesize what you have`
    return { output: { error: msg }, event: { id, name, status: 'error', label: msg } }
  }

  if (name === 'parallel_agents') {
    const raw = Array.isArray(args.tasks) ? args.tasks : []
    const tasks = raw
      .slice(0, SUB_MAX_BREADTH)
      .map((t) => {
        const o = (t ?? {}) as Record<string, unknown>
        return { role: normRole(o.role), task: String(o.task ?? '').slice(0, 4000), context: o.context ? String(o.context) : undefined }
      })
      .filter((t) => t.task)
    if (!tasks.length) return { output: { error: 'no tasks provided' }, event: { id, name, status: 'error', label: 'no tasks' } }
    const results = await runLimited(tasks, SUB_CONCURRENCY, (t) => runOneAgent(t.role, t.task, t.context, ctx, budget))
    const okN = results.filter((r) => r.ok).length
    return {
      output: {
        results: results.map((r) => ({
          role: r.role, task: r.task, ok: r.ok, summary: r.summary,
          ...(r.briefFile ? { brief_file: r.briefFile } : {}),
          sources: r.citations.slice(0, 8).map((c) => c.url), ...(r.error ? { error: r.error } : {}),
        })),
      },
      event: {
        id, name, status: okN ? 'done' : 'error', label: `${okN}/${results.length} agents`,
        output: { agents: results.map((r) => ({ role: r.role, ok: r.ok, steps: r.steps })) },
      },
    }
  }

  // single agent: research_agent (always 'research') or spawn_agent (chosen role)
  const role = name === 'research_agent' ? 'research' : normRole(args.role)
  const task = String((name === 'research_agent' ? args.question : args.task) ?? '').slice(0, 4000)
  if (!task) return { output: { error: 'no task/question provided' }, event: { id, name, status: 'error', label: 'no task' } }
  const context = args.context ? String(args.context) : undefined
  const r = await runOneAgent(role, task, context, ctx, budget)
  return {
    output: {
      role: r.role, ok: r.ok, summary: r.summary,
      ...(r.briefFile ? { brief_file: r.briefFile } : {}),
      sources: r.citations.slice(0, 8).map((c) => c.url), steps: r.steps, ...(r.error ? { error: r.error } : {}),
    },
    event: {
      id, name, status: r.ok ? 'done' : 'error',
      label: `${r.role}${r.error ? ': ' + r.error : ` · ${r.steps} steps`}`,
      output: { summary: r.summary.slice(0, 400) },
    },
  }
}
