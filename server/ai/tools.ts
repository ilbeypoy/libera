import { judgeMemory } from './memory-judge'
import { nanoid } from 'nanoid'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join as pathJoin } from 'node:path'
import { evaluateExpression } from '../../shared/math'
import {
  rememberMemory,
  forgetMemory,
  writeNote,
  searchProjectMessages,
  searchChatMessages,
  applyTrade,
  setPosition,
  removePosition,
  setLevels,
  getPosition,
  listLevels,
  saveLevels,
  unsupersedePosition,
  listWatchlist,
  addWatchlist,
  removeWatchlist,
  getTelegramConfig,
  getUserById,
} from '../db'
import { normalizeSymbol } from '../lib/eodhd'
import { effectivePositions, portfolioLive } from '../lib/portfolio-live'
import { heldIn, noteSymbol } from '../lib/notes'
import { tgSend, tgSendDocument } from '../lib/telegram'
import { resolveInWorkspaceAt, outputsDir, ensureWorkspace, workingDir } from '../lib/sandbox'
import { copyInside, readInside, writeInside } from '../lib/safe-fs'
import { verifyReportDeliverable } from '../lib/report-verify'
import { lstat as fsLstat } from 'node:fs/promises'
import { SCHEDULE_TOOL_NAMES, runScheduleTool, scheduleToolSchemas, wakeTelegram } from './schedule-tools'
import { WATCH_TOOL_NAMES, executeWatchTool, watchToolSchemas } from './watch-tools'
import type { WakeGate } from '../lib/wake'
import { marketTools, MARKET_TOOL_NAMES, executeMarketTool } from './market-tools'
import { sandboxTools, SANDBOX_TOOL_NAMES, executeSandboxTool } from './sandbox-tools'
import { webToolSchemas, searchWebSchema, WEB_TOOL_NAMES, executeWebTool } from './web-tools'
import { onOptions, options } from '../lib/options'
import { WORKER_TOOL_NAMES, executeWorkerTool } from './worker-tools'
import { ORDER_TOOL_NAMES, executeOrderTool } from './order-tools'
import { SUBAGENT_TOOL_NAMES, executeSubAgent, type AgentBudget } from './subagent'
import { askDeepSeek, type DeepSeekMode } from './deepseek'
import { EODHD_ALLOWED, EODHD_ALLOWED_SET, normalizeEodhdArgs } from './eodhd-tools'
import { callEodhdTool } from '../lib/eodhd-mcp'
import { withEodhdSource } from '../lib/eodhd-meter'
import { stableKey } from '../lib/cache'
import { cachedResearch, eodhdKind } from '../lib/research-cache'
import { env } from '../env'
import type { ChatStreamEvent, MemoryKind, MemoryScope, ToolEvent } from '../../shared/types'
import type { AgentPersona } from '../../shared/agents'
import { AGENT_TOOL_NAMES, executeAgentTool } from './agent-tools'
import { TABLE_TOOL_NAMES, executeTableTool } from './table-tools'
import type { Turn } from './table'

/**
 * LOCAL function tools — executed on OUR server (not xAI's). These cause the
 * Responses loop to round-trip: Grok calls them, we run them, feed the result
 * back. (Server-side tools like EODHD MCP / web_search run on xAI's side and
 * never reach here.)
 */
export const localFunctionTools = [
  {
    type: 'function' as const,
    name: 'calculate',
    description:
      'Evaluate a precise math expression with a real scientific calculator engine ' +
      '(mathjs). Use this for ANY non-trivial arithmetic instead of doing mental math: ' +
      'CAGR, position sizing, compounding, percentage moves, ratios, statistics, ' +
      'logs/exponents/trig, etc. Results are exact and shown to the user as a calc card.',
    parameters: {
      type: 'object',
      properties: {
        expression: {
          type: 'string',
          description:
            'A mathjs expression, e.g. "1500 * (1.07^10)", "log(1000)/log(10)", ' +
            '"(213.4 - 198.1) / 198.1 * 100". Use ^ for powers, * for multiply.',
        },
        scope: {
          type: 'object',
          description: 'Optional named numeric variables, e.g. {"principal":1500,"rate":0.07}.',
          additionalProperties: { type: 'number' },
        },
        precision: {
          type: 'integer',
          description: 'Significant digits in the formatted result (default 12).',
        },
      },
      required: ['expression'],
      additionalProperties: false,
    },
  },
  {
    type: 'function' as const,
    name: 'remember',
    description:
      'Save a DURABLE fact to long-term memory — every future chat sees it. Only when the user explicitly asks you to ' +
      'remember something, or states a lasting preference / rule about how to help them (language, risk profile, a ' +
      'strategy rule for every trade) or a lasting fact about themselves. When they state THEIR intention about one stock ' +
      '(hold it long term, no in-and-out, sell half at X, add if it drops to Y), pass `about` with that stock: it is kept ' +
      'as a note on that stock only — shown when the stock is in front of you, ended when the position is closed, on its ' +
      'date, or when they say something new about it (one call per stock). NEVER for trades, orders, positions, holdings ' +
      'or watchlist symbols (the portfolio and watchlist store those), your own plan, levels or analysis, prices, or ' +
      'anything that only matters now. One short sentence; reuse a label to update it. Every entry is checked before it is written.',
    parameters: {
      type: 'object',
      properties: {
        scope: {
          type: 'string',
          enum: ['account', 'project', 'chat'],
          description:
            'Which memory tier to write to: "account" (default — true everywhere for this user), ' +
            '"project" (only this project), or "chat" (only this conversation). ' +
            'Project/chat fall back to account if there is no current project/chat.',
        },
        kind: {
          type: 'string',
          enum: ['preference', 'fact'],
          description: 'preference = how the user wants to be helped; fact = a lasting fact about the user.',
        },
        about: {
          type: 'string',
          description: 'The one stock this is the user’s stance on (e.g. "AVGO") — it becomes a note on that stock. Leave out for anything else.',
        },
        label: {
          type: 'string',
          description:
            'A short stable key, e.g. "preference:language", "preference:risk", "fact:timezone". ' +
            'Re-using a label (within the same scope) overwrites that memory.',
        },
        value: {
          type: 'string',
          description: 'One or two plain sentences (at most ~400 characters).',
        },
      },
      required: ['kind', 'label', 'value'],
      additionalProperties: false,
    },
  },
  {
    type: 'function' as const,
    name: 'forget',
    description: 'Delete a durable memory by its label (or id). Use when the user asks you to forget something.',
    parameters: {
      type: 'object',
      properties: {
        label: { type: 'string', description: 'The label (or id) of the memory to delete.' },
      },
      required: ['label'],
      additionalProperties: false,
    },
  },
  {
    type: 'function' as const,
    name: 'search_project',
    description:
      "Search the conversations of the OTHER chats in this chat's project for relevant prior " +
      'discussion, decisions, tickers, or data. Use this when the user references earlier work, ' +
      'or to build on what was figured out in sibling chats of the same project. Returns matching ' +
      'snippets with the chat each came from. (Only works when this chat is inside a project.)',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Keywords to search the project’s other chats for.' },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    type: 'function' as const,
    name: 'search_chat',
    description:
      'Search THIS chat\'s OWN message history (full text, all the way back) for something said earlier — ' +
      'a number, a ticker, a decision, what the user asked. Returns the matching messages in order. ' +
      'Use it whenever you need detail from earlier in a long conversation, especially if the older part was ' +
      'compacted out of your context — this reads the real stored messages, so the information is NOT lost.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Keywords to find in this conversation’s earlier messages.' },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    type: 'function' as const,
    name: 'update_plan',
    description:
      'Your private working-memory checklist for a multi-step task. Call it FIRST (before fetching) to lay out ' +
      'the steps, then call it again whenever something changes: mark a step done, add a step you discover is ' +
      'needed, or attach a note (e.g. the FILE PATH where that step\'s data landed, the computed result, or why a ' +
      'step is blocked). You are re-shown this plan at the top of every step, so it is how you remember what you ' +
      'have done, what is left, and where your data is. Pass the FULL current list each time (it replaces the old one). ' +
      'It is internal — the user does not see it. For a trivial one-shot question you do not need it.',
    parameters: {
      type: 'object',
      properties: {
        steps: {
          type: 'array',
          description: 'The complete current checklist, in order.',
          items: {
            type: 'object',
            properties: {
              task: { type: 'string', description: 'The step, short and concrete.' },
              status: { type: 'string', enum: ['todo', 'done', 'blocked'], description: 'todo | done | blocked' },
              note: { type: 'string', description: 'Optional: file path of the data, the result, or why blocked.' },
            },
            required: ['task', 'status'],
          },
        },
      },
      required: ['steps'],
      additionalProperties: false,
    },
  },
  {
    type: 'function' as const,
    name: 'ask_deepseek',
    description:
      "Get a REAL second opinion from DeepSeek — a DIFFERENT AI model — and discuss/debate with it. " +
      "Use whenever the user asks to cross-check, debate, get another model's take, or 'tartış with DeepSeek', " +
      'or for a high-stakes call where an independent view helps. Pass YOUR OWN current analysis in `context` ' +
      "so DeepSeek engages with it rather than starting blank. It returns DeepSeek's answer (and its reasoning); " +
      'then YOU synthesize — state where you and DeepSeek AGREE vs DIFFER and give the user the combined view. ' +
      'Never fabricate what DeepSeek would say — call this tool to actually ask it.',
    parameters: {
      type: 'object',
      properties: {
        question: { type: 'string', description: 'The question/topic to put to DeepSeek.' },
        context: { type: 'string', description: 'Your own analysis and the relevant facts so far, so DeepSeek engages with it (not a blank slate).' },
        mode: {
          type: 'string',
          enum: ['second_opinion', 'debate', 'critique'],
          description: 'second_opinion (default) · debate (argue the counter-case) · critique (find the weaknesses).',
        },
      },
      required: ['question'],
      additionalProperties: false,
    },
  },
  {
    type: 'function' as const,
    name: 'portfolio_buy',
    description:
      "Record a BUY in the user's portfolio: adds shares and updates the holding's average cost. " +
      'Use when the user says they bought something. Confirm the symbol, quantity and price.',
    parameters: {
      type: 'object',
      properties: {
        symbol: { type: 'string', description: 'Ticker, e.g. AAPL or NVDA (US default).' },
        quantity: { type: 'number', description: 'Number of shares bought.' },
        price: { type: 'number', description: 'Price paid per share.' },
        fee: { type: 'number', description: 'Optional commission/fee.' },
        stopLoss: { type: 'number', description: 'Optional stop-loss price to attach to the holding.' },
        takeProfit: { type: 'number', description: 'Optional take-profit price to attach to the holding.' },
        note: { type: 'string' },
      },
      required: ['symbol', 'quantity', 'price'],
      additionalProperties: false,
    },
  },
  {
    type: 'function' as const,
    name: 'portfolio_sell',
    description:
      "Record a SELL in the user's portfolio: reduces the holding (removes it if it hits zero).",
    parameters: {
      type: 'object',
      properties: {
        symbol: { type: 'string' },
        quantity: { type: 'number', description: 'Number of shares sold.' },
        price: { type: 'number', description: 'Price sold per share.' },
        fee: { type: 'number' },
        note: { type: 'string' },
      },
      required: ['symbol', 'quantity', 'price'],
      additionalProperties: false,
    },
  },
  {
    type: 'function' as const,
    name: 'portfolio_set_position',
    description:
      "Set or replace a holding directly (not a trade) — e.g. when the user states their current " +
      'position. Quantity 0 removes the holding.',
    parameters: {
      type: 'object',
      properties: {
        symbol: { type: 'string' },
        quantity: { type: 'number' },
        costBasis: { type: 'number', description: 'Average cost per share.' },
      },
      required: ['symbol', 'quantity'],
      additionalProperties: false,
    },
  },
  {
    type: 'function' as const,
    name: 'portfolio_remove_position',
    description: 'Remove a holding from the portfolio entirely.',
    parameters: {
      type: 'object',
      properties: { symbol: { type: 'string' } },
      required: ['symbol'],
      additionalProperties: false,
    },
  },
  {
    type: 'function' as const,
    name: 'portfolio_set_levels',
    description:
      'Set or clear the stop-loss / take-profit price levels on an existing holding. ' +
      'Pass null to clear a level. Use when the user says "set a stop at X" / "take profit at Y".',
    parameters: {
      type: 'object',
      properties: {
        symbol: { type: 'string' },
        stopLoss: { type: ['number', 'null'], description: 'Stop-loss price, or null to clear.' },
        takeProfit: { type: ['number', 'null'], description: 'Take-profit price, or null to clear.' },
      },
      required: ['symbol'],
      additionalProperties: false,
    },
  },
  {
    type: 'function' as const,
    name: 'watchlist_list',
    description: "List the symbols on the user's watchlist (names they track, no shares). Read this when the user refers to 'my watchlist'.",
    parameters: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    type: 'function' as const,
    name: 'watchlist_add',
    description: "Add a symbol to the user's watchlist. Use when they say 'add X to my watchlist' / 'start tracking X'.",
    parameters: {
      type: 'object',
      properties: { symbol: { type: 'string', description: 'Ticker, e.g. NVDA or NVDA.US.' } },
      required: ['symbol'],
      additionalProperties: false,
    },
  },
  {
    type: 'function' as const,
    name: 'watchlist_remove',
    description: "Remove a symbol from the user's watchlist.",
    parameters: {
      type: 'object',
      properties: { symbol: { type: 'string' } },
      required: ['symbol'],
      additionalProperties: false,
    },
  },
  {
    type: 'function' as const,
    name: 'telegram_send',
    description:
      "Send a message to the user's own Telegram (they connected a bot in Settings → Telegram). " +
      'Use when the user asks to be notified / pinged / messaged on Telegram, or to push them an ' +
      'alert, a price/portfolio summary, or a reminder. Send PLAIN text — Markdown is not rendered. ' +
      "Fails cleanly if the user hasn't connected Telegram yet.",
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'The message to send (plain text, may include emoji and newlines).' },
      },
      required: ['text'],
      additionalProperties: false,
    },
  },
  ...scheduleToolSchemas,
  ...watchToolSchemas,
  ...marketTools,
  ...(env.SANDBOX_ENABLED ? sandboxTools : []),
  ...(env.SANDBOX_ENABLED
    ? [
        {
          type: 'function' as const,
          name: 'present_files',
          description:
            'Deliver finished file(s) to the user for DOWNLOAD. First write the file(s) to /mnt/user-data/outputs in ' +
            'the sandbox, then call this with their paths — the user gets a download link in the chat. Set ' +
            'telegram:true to ALSO send them to the user’s Telegram as documents. Only files under ' +
            '/mnt/user-data/outputs can be presented. This is the ONLY way a generated file reaches the user.',
          parameters: {
            type: 'object',
            properties: {
              files: {
                type: 'array',
                description: 'The deliverables to hand to the user.',
                items: {
                  type: 'object',
                  properties: {
                    path: { type: 'string', description: 'Path under /mnt/user-data/outputs (e.g. /mnt/user-data/outputs/report.pdf, or just the filename).' },
                    title: { type: 'string', description: 'Optional friendly label shown to the user.' },
                  },
                  required: ['path'],
                  additionalProperties: false,
                },
              },
              telegram: { type: 'boolean', description: 'Also send the file(s) to the user’s connected Telegram as documents.' },
            },
            required: ['files'],
            additionalProperties: false,
          },
        },
      ]
    : []),
  ...webToolSchemas,
]
// Our own search tool comes and goes with its option, without a restart.
const syncSearchWeb = () => {
  const list = localFunctionTools as unknown[]
  const at = list.findIndex((t) => (t as { name?: string }).name === 'search_web')
  if (options.searchWeb && searchWebSchema && at < 0) list.push(searchWebSchema)
  else if (!options.searchWeb && at >= 0) list.splice(at, 1)
}
syncSearchWeb()
onOptions(syncSearchWeb)

export interface PlanItem {
  task: string
  status: 'todo' | 'done' | 'blocked'
  /** Optional note: where the data landed (file path), the result, or why it's blocked. */
  note?: string
}

export interface LocalToolContext {
  userId?: string
  /** The agent this turn speaks as (its team is who message_agent may write to). */
  agent?: AgentPersona | null
  /** A temporary chat: what is known is used, nothing new is kept. */
  temp?: boolean
  /** This run answers another agent's message (it may not pass the work on). */
  nested?: boolean
  /** A turn of work at a table: what the agent can do to the table while it works. */
  table?: Turn
  /** The lane this turn's loaded tool groups are kept under (run.ts `laneOf`): the conversation — or, at a table, this agent in it. */
  toolLane?: string
  /** The user's message for this turn — gates actions that need an explicit command (worker_draft). */
  userText?: string
  /** Trade-worker tools are attached this turn (Trading switch on, or an explicit worker command). */
  tradingTurn?: boolean
  projectId?: string | null
  chatId?: string
  /** Per-conversation memo so identical read-only market tool calls cost one fetch. */
  turnCache?: Map<string, LocalToolResult>
  /** Aborts in-flight work (e.g. a running sandbox container) when the client disconnects. */
  signal?: AbortSignal
  // ── multi-agent plumbing (set when running inside / spawning sub-agents) ──
  /** 0 = root agent; sub-agents run at depth ≥ 1. Bounds recursion. */
  depth?: number
  agentPath?: string[]
  /** The originating chat id — used for per-sub-agent cache namespacing. */
  rootChatId?: string
  /** Lets a spawned sub-agent stream its tool activity into the same timeline. */
  emit?: (e: ChatStreamEvent) => void | Promise<void>
  /** Shared per-turn budget/counter across all sub-agents (spawn cap + usage roll-up). */
  agentBudget?: AgentBudget
  /** Shared per-turn single-flight map for external mutations, keyed by (tool+user+args).
   *  The first call's in-flight Promise is stored; a concurrent/later identical call AWAITS
   *  it and returns the SAME real result instead of double-firing the world-changing action
   *  (buy, telegram, task…). A failed call is released so a genuine retry can still run. */
  mutationGuard?: Map<string, Promise<LocalToolResult>>
  /** The model's working-memory plan (todo) for THIS turn. update_plan writes into it; run.ts
   *  re-injects it at the bottom of context every step so the goal/progress never gets buried. */
  planState?: { items: PlanItem[] }
  /** True when this turn is a scheduled-task EXECUTION — blocks task/telegram tools so the
   *  task does its work instead of creating another task (the system handles scheduling/delivery). */
  taskRun?: boolean
  /** A worker called the AI back: only a change card for this worker may be drafted (no orders, tasks, Telegram). */
  callbackOf?: string
  /** An automation woke the AI in a chat (a scheduled task, a watcher, a scan, a worker callback) — not the user. */
  wake?: WakeGate
  /** Long-term memory writes left this turn (shared by the root and its sub-agents). */
  memoryBudget?: { left: number }
  /** Notes on stocks left this turn ("hold all three long term" is three notes). */
  notesBudget?: { left: number }
  /** Per-turn failure counter (tool+args → consecutive failures) backing the circuit
   *  breaker. Shared across the root and all sub-agents of a turn, like mutationGuard. */
  failCounts?: Map<string, number>
}

// Sub-agent tool NAMES must be routable as local calls (xai.ts checks this set) even
// though their schemas are added to the request conditionally (run.ts, gated by env).
export const LOCAL_TOOL_NAMES = new Set([
  ...localFunctionTools.map((t) => t.name),
  ...SUBAGENT_TOOL_NAMES,
  ...EODHD_ALLOWED, // EODHD long-tail now runs through OUR client → treated as local calls
  // Trade-worker tools are never in the base set or the load_tools catalog; run.ts attaches
  // them only on a Trading turn (see worker-tools.ts), but their calls must stay routable.
  ...WORKER_TOOL_NAMES,
  ...ORDER_TOOL_NAMES,
  'load_tools',
  'wake_quiet', // attached by run.ts on a wakeup only
  ...AGENT_TOOL_NAMES, // message_agent / recall_topic: attached by run.ts when the agent has a team / the memory has topics
  ...TABLE_TOOL_NAMES, // attached by run.ts to a turn of work at a table
  'lay_out_job', // the one call a job's lead answers with when it lays the job out (table-voices.ts)
])

/* ── lazy "tool search" (progressive disclosure) ──────────────────────────
 * The biggest fixed per-turn cost is tool schemas (a plain "hi" cost ~24k tokens, mostly
 * the 40-tool EODHD MCP). So the long-tail / rarely-used tools are NOT shipped every turn;
 * the model pulls a GROUP in with load_tools([...]) only when the task needs it. The model
 * stays fully aware via a one-line catalog in its instructions — it just loads details on
 * demand. Everyday md_* + calculate + web tools stay always-on. Loaded state is per-chat
 * (stays loaded for the rest of the conversation → cache-stable). */
/* ── built-in document skills (lazy "guide" groups) ────────────────────────
 * Each skill (reading / pdf / docx / pptx / xlsx) is a folder of the repository's tools/ — a
 * SKILL.md that says how, and the scripts it names — copied read-only into the sandbox image
 * at /mnt/skills/<name>. Here it becomes a lazy tool: one line in the catalog always, the whole
 * SKILL.md returned by load_tools([...]) when a task needs it. The work itself runs in the
 * run_python / run_bash sandbox. SKILL.md is the single source of truth (read at startup).
 * An old name still loads the skill that took its place. */
const SKILLS_DIR = pathJoin(dirname(fileURLToPath(import.meta.url)), '../../tools')

function loadSkillGuide(name: string): string {
  let body = ''
  try {
    const md = readFileSync(pathJoin(SKILLS_DIR, name, 'SKILL.md'), 'utf8')
    body = md.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '').trim() // strip YAML frontmatter
  } catch {
    /* SKILL.md missing — the header below still says where things are */
  }
  return (
    `This skill is installed read-only at /mnt/skills/${name}/ in the run_python / run_bash sandbox. Every command in the guide ` +
    `is written out in full: run it as it stands. \`extract-text\`, soffice, pandoc, pdftotext, qpdf, pdflatex and node are on the PATH. ` +
    `Files the user uploaded are in /mnt/user-data/uploads (read-only: give the full path), you work in /home/libera, and whatever ` +
    `the user should receive is written to /mnt/user-data/outputs and then handed over with \`present_files\`. If the user only ` +
    `asked you to read or summarise a file, do it now and answer; do not ask whether to go ahead.\n\n` +
    (body || `(The guide for ${name} is not installed on this server.)`)
  )
}

const BUILTIN_SKILLS: { name: string; catalog: string }[] = [
  { name: 'reading', catalog: 'reading — read ANY file somebody hands you (Word, Excel, PowerPoint, PDF also scanned, images by OCR in 12 script groups, epub, html, csv, zip): text, tables, pages as pictures' },
  { name: 'pdf', catalog: 'pdf — MAKE a PDF report in the house look from Markdown (with real charts); fill PDF forms, write on scanned forms, merge/split/rotate/protect/shrink PDFs' },
  { name: 'docx', catalog: 'docx — make/change Word .docx (headings, tables, pictures, page numbers), tracked changes and comments, convert to PDF' },
  { name: 'pptx', catalog: 'pptx — build a PowerPoint deck from an outline in the house look, change an existing deck, check it for overflow, preview pictures, convert to PDF' },
  { name: 'xlsx', catalog: 'xlsx — make/change Excel .xlsx with live formulas, formatting and charts; calculate it and list formula errors; convert csv/xls' },
]
/** Names a skill used to have: asking for one of them loads the skill that does that work now. */
const SKILL_ALIASES: Record<string, string> = { 'pdf-reading': 'reading', 'file-reading': 'reading' }
const builtinSkillGroups: Record<string, { catalog: string; localNames: string[]; guide: string }> = Object.fromEntries(
  BUILTIN_SKILLS.map((s) => [s.name, { catalog: s.catalog, localNames: [], guide: loadSkillGuide(s.name) }]),
)

const LAZY_GROUPS: Record<string, { catalog: string; localNames: string[]; mcp?: boolean; guide?: string; admin?: boolean }> = {
  eodhd: {
    catalog:
      'eodhd — long-tail market data: stock SCREENERS, earnings/IPO/split/dividend CALENDARS, insider trades + US CONGRESSIONAL trades, quantitative news-SENTIMENT scores (get_sentiment_data: daily normalized score per ticker), options, macro indicators, central-bank policy rates, treasury yields, AND full financial statements + raw/intraday histories + bulk pulls (a too-large result auto-spills to a file, so these are safe to call). INDEX CONSTITUENTS (e.g. the full S&P 500) do NOT need this group: data_fetch(kind:\'fundamentals\', symbol:\'^GSPC\', sections:\'Components\') writes all 503 components (Code/Name/Sector/Weight) to a file',
    localNames: [],
    mcp: true,
  },
  portfolio: {
    catalog: "portfolio — record the user's buys/sells & edit holdings, stop-loss / take-profit levels; AND their WATCHLIST (list / add / remove tracked symbols)",
    localNames: ['portfolio_buy', 'portfolio_sell', 'portfolio_set_position', 'portfolio_remove_position', 'portfolio_set_levels', 'watchlist_list', 'watchlist_add', 'watchlist_remove'],
  },
  scheduling: {
    catalog: 'scheduling — wake yourself later in THIS chat or run a report / reminder on any schedule (seconds to yearly, market open/close, cron)',
    localNames: ['schedule_create', 'schedule_list', 'schedule_update', 'schedule_delete'],
  },
  telegram: {
    catalog: "telegram — send the user a message on their connected Telegram",
    localNames: ['telegram_send'],
  },
  watching: {
    catalog:
      'watching — WATCHERS (a stock’s price / zone / % move / indicator / opening-gap alerts that tell the user and/or wake you in THIS chat; ' +
      'real-time, no orders) and market SCANS (a filter over many stocks on a schedule; only new hits trigger). “Haber ver / uyar / izle / ' +
      'tetikle” on a market condition → a watcher; “piyasayı tara” → a scan',
    localNames: [...WATCH_TOOL_NAMES],
    admin: true,
  },
  // reading / pdf / docx / pptx / xlsx — generated from SKILL.md
  ...builtinSkillGroups,
}
export const LAZY_LOCAL_NAMES = new Set(Object.values(LAZY_GROUPS).flatMap((g) => g.localNames))
const NAME_TO_GROUP = new Map<string, string>()
for (const [g, def] of Object.entries(LAZY_GROUPS)) {
  NAME_TO_GROUP.set(g, g)
  for (const n of def.localNames) NAME_TO_GROUP.set(n, g)
}
for (const n of EODHD_ALLOWED) NAME_TO_GROUP.set(n, 'eodhd')

const loadedByChat = new Map<string, Set<string>>()
export function loadedGroups(chatId?: string): Set<string> {
  return (chatId ? loadedByChat.get(chatId) : undefined) ?? new Set<string>()
}
/** Load groups for a chat up front (a wakeup starts with its scheduling tools). */
export function preloadGroups(chatId: string, groups: string[]): void {
  const set = loadedByChat.get(chatId) ?? new Set<string>()
  groups.forEach((g) => set.add(g))
  loadedByChat.set(chatId, set)
}
export function isEodhdLoaded(chatId?: string): boolean {
  return loadedGroups(chatId).has('eodhd')
}
export function loadableCatalogText(admin = false, atHand: string[] = []): string {
  // List every tool BY NAME under its group so the model always knows exactly what it has
  // (names are cheap; only the full schemas are deferred). Load the group to use them.
  return Object.entries(LAZY_GROUPS)
    .filter(([key, g]) => (admin || !g.admin) && !atHand.includes(key))
    .map(([key, g]) => {
      // Guide groups (e.g. pdf) have no callable schema — the work is done in the sandbox.
      if (g.guide) return `- ${g.catalog}\n  → load_tools(["${key}"]) for the full how-to, then DO the work in the run_python / run_bash sandbox`
      const names = key === 'eodhd' ? EODHD_ALLOWED : g.localNames
      return `- ${g.catalog}\n  → load_tools(["${key}"]) then call: ${names.join(', ')}`
    })
    .join('\n')
}
const LAZY_SCHEMA_BY_NAME = new Map(localFunctionTools.filter((t) => LAZY_LOCAL_NAMES.has(t.name)).map((t) => [t.name, t]))
/** Memory writes of one user, one at a time: remember runs alongside other calls (its judge is slow), but two notes on
 *  the same stock written at once must not both end the same old one and both stay current. */
const memoryWrites = new Map<string, Promise<unknown>>()
function oneAtATime<T>(userId: string, write: () => Promise<T>): Promise<T> {
  const next = (memoryWrites.get(userId) ?? Promise.resolve()).then(write, write)
  memoryWrites.set(userId, next.catch(() => undefined))
  return next
}

/** The LOCAL tool schemas of one lazy group (none for EODHD, whose tools come from its own client, or for a guide group). */
export function lazyGroupTools(group: string): unknown[] {
  return (LAZY_GROUPS[group]?.localNames ?? []).map((n) => LAZY_SCHEMA_BY_NAME.get(n)).filter((s) => !!s) as unknown[]
}

export const loadToolsTool = {
  type: 'function' as const,
  name: 'load_tools',
  description:
    "Load a group of tools that isn't in your context yet so you can use it (this keeps everyday context small and fast). " +
    'Groups: "eodhd" (screeners, index constituents, calendars, insider trades, options, macro/treasury, full statements), ' +
    '"portfolio" (record trades / edit holdings & SL-TP), "telegram" (message the user), ' +
    'and the document skills "reading" (read any uploaded file: Word, Excel, PowerPoint, PDF, scans and images by OCR), "pdf", "docx", ' +
    '"pptx", "xlsx" (MAKE or change PDFs / Word / PowerPoint / Excel files), all in the code sandbox. ' +
    'Call this FIRST when a task needs one — the tools become callable on your NEXT step. Everyday quotes/history/fundamentals/' +
    'news/technicals (md_*), calculate, web_fetch, web/x search and the schedule_* tools (alarms, reminders, routines) are ALWAYS available and need no loading.',
  parameters: {
    type: 'object',
    additionalProperties: false,
    properties: {
      tools: { type: 'array', items: { type: 'string' }, description: 'Group names to load, e.g. ["eodhd"] or ["portfolio"].' },
    },
    required: ['tools'],
  },
}

// Any LOCAL tool result whose JSON is larger than this is SPILLED to a file in the
// chat sandbox instead of returned inline — large payloads re-enter the context on
// every step of the stateless loop (N²) and a few of them overflow the window
// ("prompt is too long"). Override with TOOL_OUTPUT_SPILL_CHARS.
const MAX_TOOL_OUTPUT_CHARS = Math.max(2000, Number(process.env.TOOL_OUTPUT_SPILL_CHARS) || 8000)

/**
 * Output guard for EVERY local tool. If the result is small, it passes through
 * untouched. If it's over the threshold, the FULL result is written to a file in the
 * chat's sandbox workspace (/home/libera) and only a SMALL notice — path, size, a
 * short preview — comes back, telling the model the data is in the file (read it with
 * run_python / read_file). Nothing is lost (unlike a blind truncation), and a giant
 * payload never bloats the conversation. Falls back to a preview-only trim when there's
 * no chat context to write into.
 */
async function guardOutput(output: unknown, name: string, ctx: LocalToolContext): Promise<unknown> {
  // Threshold is measured on the COMPACT serialization (what would actually bloat context).
  let compact: string
  try {
    compact = JSON.stringify(output)
  } catch {
    // Non-serializable (circular ref / BigInt / Map / …): NEVER hand it back raw — run.ts
    // would crash re-stringifying it. Return a safe placeholder notice instead.
    return {
      too_large_for_context: false,
      note: `This ${name} result could not be serialized to JSON (e.g. a circular reference) — no data could be passed back. Try a different call or narrower request.`,
    }
  }
  if (compact == null || compact.length <= MAX_TOOL_OUTPUT_CHARS) return output
  // Write the file PRETTY (or raw, if already a string) so it has real LINES — that makes
  // line_count meaningful and lets the model read it back in ranges (read_file offset+limit).
  const fileContent = typeof output === 'string' ? output : JSON.stringify(output, null, 2)
  const charCount = fileContent.length
  const lineCount = (fileContent.match(/\n/g)?.length ?? 0) + 1
  const preview = fileContent.slice(0, 1500)
  // No chat to spill into → degrade to a preview-only trim (lossy, but never crash the turn).
  if (!ctx.chatId) {
    return {
      too_large_for_context: true,
      char_count: charCount,
      line_count: lineCount,
      note: 'This result is too large for the context and there is no sandbox to write it to — only a preview is shown. Narrow the query (date range, fewer fields/rows).',
      preview,
    }
  }
  try {
    await ensureWorkspace(ctx.chatId)
    const ext = typeof output === 'string' ? 'txt' : 'json'
    const file = `_spill_${name}_${nanoid(6)}.${ext}`
    await writeInside(pathJoin(workingDir(ctx.chatId), file), workingDir(ctx.chatId), fileContent)
    // Structural hint so the model can write correct processing code WITHOUT reading
    // the file first: top-level keys for an object, element keys + length for an array.
    let shape: Record<string, unknown> = {}
    if (Array.isArray(output)) {
      const first = output[0]
      shape = {
        structure: `JSON array of ${output.length} items`,
        ...(first && typeof first === 'object' ? { item_keys: Object.keys(first as object).slice(0, 25) } : {}),
      }
    } else if (output && typeof output === 'object') {
      shape = { structure: 'JSON object', top_level_keys: Object.keys(output as object).slice(0, 25) }
    }
    return {
      too_large_for_context: true,
      spilled_to_file: `/home/libera/${file}`,
      char_count: charCount,
      line_count: lineCount,
      ...shape,
      note:
        `This ${name} result was too large for the context, so the FULL output was written to the file above — ` +
        `there is no inline data here. Write CODE over it: run_python (pandas / json.load) and print only what you ` +
        `need — the structure info above is enough to write that code without reading the file first. For a quick ` +
        `peek, read_file with offset+limit works, but never page through the whole file, and do not repeat this ` +
        `call — it will not return inline.`,
      preview,
    }
  } catch {
    // Spill failed (e.g. FS issue) — fall back to a preview so we never crash the turn.
    return {
      too_large_for_context: true,
      char_count: charCount,
      line_count: lineCount,
      note: 'This result is too large for the context; the file spill failed, so only a preview is shown.',
      preview,
    }
  }
}

export interface LocalToolResult {
  output: unknown
  event: ToolEvent
}

/** Read-only tools that are SAFE to execute concurrently within one step (no workspace
 *  writes, no external mutations, internally serialized where needed — EODHD MCP calls
 *  already run through a single serialized session). run_python/run_bash are excluded:
 *  two concurrent containers over the same workspace could interleave file writes. */
export const PARALLEL_SAFE_TOOLS = new Set<string>([
  ...MARKET_TOOL_NAMES,
  ...EODHD_ALLOWED,
  ...WEB_TOOL_NAMES,
  'data_fetch', 'read_file', 'list_files', 'search_chat', 'search_project', 'calculate',
])

/** Per-turn circuit breaker (shared via ctx.failCounts across root + sub-agents): after
 *  N identical failed attempts of the SAME tool with the SAME args, further identical
 *  attempts are refused with a structured `circuit_open` error instead of executed —
 *  breaking the classic agent retry death-loop (fail → retry same call → fail …).
 *  present_files is exempt: retrying it with the same path AFTER rebuilding the file is
 *  the intended fix loop. */
const CIRCUIT_MAX_FAILURES = 3
const CIRCUIT_EXEMPT = new Set(['present_files', 'update_plan', 'load_tools'])

// World-mutating / external-effect tools. Each is allowed to run AT MOST ONCE per turn for a
// given (tool, args, user) so concurrent sub-agents can't double-fire it (duplicate telegram,
// a position opened twice, the same task created twice). Pure reads are NOT here.
const MUTATION_GUARDED = new Set<string>([
  'portfolio_buy', 'portfolio_sell', 'portfolio_set_position', 'portfolio_remove_position', 'portfolio_set_levels',
  'watchlist_add', 'watchlist_remove', 'telegram_send', 'remember', 'forget',
  'schedule_create', 'schedule_update', 'schedule_delete', 'worker_draft', 'worker_group_draft', 'order_draft',
  'watch_create', 'scan_create', 'watch_update', 'watch_delete',
])

async function applyToolLevels(userId: string, symbol: string, sl: unknown, tp: unknown): Promise<void> {
  if (sl === undefined && tp === undefined) return
  // Notes are per symbol — a holding read live from a broker has no recorded row but keeps them too.
  const cur = (await listLevels(userId)).get(symbol) ?? { stopLoss: null, takeProfit: null }
  const norm = (v: unknown): number | null | undefined =>
    v === undefined ? undefined : v === null ? null : Number(v) > 0 ? Number(v) : null
  const slN = norm(sl)
  const tpN = norm(tp)
  await saveLevels(userId, symbol, slN === undefined ? cur.stopLoss : slN, tpN === undefined ? cur.takeProfit : tpN)
}

function parseArgs(raw: string): Record<string, unknown> {
  try {
    return raw ? (JSON.parse(raw) as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

/**
 * Public entry. For world-mutating tools it applies a per-turn SINGLE-FLIGHT guard so two
 * concurrent sub-agents (or the root) can't double-fire the same external action: the first
 * call's in-flight promise is shared, and an identical concurrent/later call awaits it and
 * returns that SAME real result (tagged `deduped`) instead of executing again. A failed call
 * is released so a genuine retry can still run. Everything else passes straight through.
 */
export async function executeLocalTool(name: string, rawArguments: string, ctx: LocalToolContext = {}): Promise<LocalToolResult> {
  // EODHD calls an AI tool makes are counted as the AI's (lib/eodhd-meter).
  return withEodhdSource(ctx.wake ? `ai:wake-${ctx.wake.source}` : ctx.taskRun ? 'ai:report' : 'ai', () => executeLocalToolTagged(name, rawArguments, ctx))
}

async function executeLocalToolTagged(
  name: string,
  rawArguments: string,
  ctx: LocalToolContext = {},
): Promise<LocalToolResult> {
  // A worker callback runs on its own: it never messages, schedules or remembers on the user's behalf
  // (the system sends its result; the only action it may take is a change card for that worker).
  if ((ctx.callbackOf || ctx.wake) && /^(remember|forget|watchlist_(add|remove)|portfolio_)/.test(name)) {
    const out = { ok: false, error: 'not available when an automation woke you — the user did not ask for it now; say it in your answer instead' }
    return { output: out, event: { id: nanoid(8), name, status: 'error', input: {}, label: `${name} — not in a wakeup`, output: out } }
  }
  // A temporary chat keeps nothing: no memory, no routines, no watchers come out of it.
  if (ctx.temp && /^(remember|forget|schedule_(create|update|delete)|watch_(create|update|delete)|scan_create|watchlist_(add|remove)|portfolio_)/.test(name)) {
    const out = { ok: false, error: 'this is a temporary chat — nothing said here is kept. Tell the user to ask on your own page if they want it kept.' }
    return { output: out, event: { id: nanoid(8), name, status: 'error', input: {}, label: `${name} — not in a temporary chat`, output: out } }
  }
  // Circuit breaker: refuse the Nth identical retry of a call that keeps failing.
  if (ctx.failCounts && !CIRCUIT_EXEMPT.has(name)) {
    const cKey = `${name}:${stableKey(name, parseArgs(rawArguments))}`
    const fails = ctx.failCounts.get(cKey) ?? 0
    if (fails >= CIRCUIT_MAX_FAILURES) {
      const out = {
        failed: true,
        error_type: 'circuit_open',
        note:
          `CIRCUIT OPEN: this EXACT ${name} call already failed ${fails} times this turn and will not be executed again. ` +
          `Repeating it cannot succeed — change the parameters, use a different tool/approach, or mark this step blocked and say so honestly.`,
      }
      return { output: out, event: { id: nanoid(8), name, status: 'error', label: `${name} — circuit open (${fails} failures)`, output: out } }
    }
    const result = await executeLocalToolGuarded(name, rawArguments, ctx)
    if (result.event.status === 'error') ctx.failCounts.set(cKey, fails + 1)
    else ctx.failCounts.delete(cKey)
    return result
  }
  return executeLocalToolGuarded(name, rawArguments, ctx)
}

async function executeLocalToolGuarded(
  name: string,
  rawArguments: string,
  ctx: LocalToolContext = {},
): Promise<LocalToolResult> {
  if (MUTATION_GUARDED.has(name) && ctx.mutationGuard) {
    const sig = `${name}:${ctx.userId ?? ''}:${stableKey(name, parseArgs(rawArguments))}`
    const existing = ctx.mutationGuard.get(sig)
    if (existing) {
      const prior = await existing
      const out =
        prior.output && typeof prior.output === 'object'
          ? { ...(prior.output as Record<string, unknown>), deduped: true, dedup_note: 'An identical action was already issued this turn; this IS its real result (it executed exactly once). If it shows an error, the action did not happen — report that honestly.' }
          : { deduped: true, result: prior.output }
      return { output: out, event: { ...prior.event, id: nanoid(8), label: `${prior.event.label} (deduped)` } }
    }
    const p = executeLocalToolInner(name, rawArguments, ctx)
    ctx.mutationGuard.set(sig, p)
    // Release a FAILED mutation so a later legitimate retry can run; a successful one stays
    // deduped for the rest of the turn (don't repeat a real external action).
    void p.then(
      (r) => { if (r.event.status === 'error') ctx.mutationGuard!.delete(sig) },
      () => ctx.mutationGuard!.delete(sig),
    )
    return p
  }
  return executeLocalToolInner(name, rawArguments, ctx)
}

async function executeLocalToolInner(
  name: string,
  rawArguments: string,
  ctx: LocalToolContext = {},
): Promise<LocalToolResult> {
  const args = parseArgs(rawArguments)
  const event: ToolEvent = { id: nanoid(8), name, status: 'running', input: args }

  if (AGENT_TOOL_NAMES.has(name)) return executeAgentTool(name, args, ctx, event)
  if (TABLE_TOOL_NAMES.has(name)) return executeTableTool(name, args, ctx, event)

  // Compact market-data tools: read-only, so memoize identical calls within the turn
  // (kills the "same fat tool called 4×" cost) and cap any oversized output.
  if (MARKET_TOOL_NAMES.has(name)) {
    const key = stableKey(name, args)
    const cache = ctx.turnCache
    const hit = cache?.get(key)
    if (hit) return { output: hit.output, event: { ...event, status: 'done', label: `${name} (cached)`, output: hit.output } }
    try {
      const output = await guardOutput(await executeMarketTool(name, args), name, ctx)
      const result: LocalToolResult = { output, event: { ...event, status: 'done', label: name, output } }
      cache?.set(key, result)
      return result
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      return { output: { error: message }, event: { ...event, status: 'error', label: message, output: { error: message } } }
    }
  }

  // EODHD long-tail tools — run through OUR MCP client so the response comes back HERE
  // first and passes the output guard (an EODHD call like get_fundamentals_data is ~960k
  // chars; it spills to a file instead of overflowing context). Read-only → memoized per
  // turn AND TTL-cached on disk across chats/restarts (kind-specific TTLs live in
  // research-cache.ts; an expired entry is a miss, so re-fetch is automatic).
  if (EODHD_ALLOWED_SET.has(name)) {
    // Fix the model's known arg-shape mistakes (e.g. stock_screener sort/filters) BEFORE caching
    // or calling, so the cache key matches the real call and a slightly-off call still succeeds.
    const eargs = normalizeEodhdArgs(name, args)
    const key = stableKey(name, eargs)
    const cache = ctx.turnCache
    const hit = cache?.get(key)
    if (hit) return { output: hit.output, event: { ...event, status: 'done', label: `${name} (cached)`, output: hit.output } }
    try {
      const { data: raw } = await cachedResearch(eodhdKind(name), key, async () => {
        const r = await callEodhdTool(name, eargs)
        // Never cache an error payload — a transient MCP failure must not poison the TTL window.
        if (r && typeof r === 'object' && 'error' in (r as Record<string, unknown>)) {
          throw Object.assign(new Error(String((r as Record<string, unknown>).error)), { eodhdError: r })
        }
        return r
      }).catch((e: Error & { eodhdError?: unknown }) =>
        e.eodhdError !== undefined ? { data: e.eodhdError, at: Date.now(), hit: false } : Promise.reject(e),
      )
      const isErr = !!raw && typeof raw === 'object' && 'error' in (raw as Record<string, unknown>)
      const output = await guardOutput(raw, name, ctx)
      if (isErr) {
        const msg = String((raw as Record<string, unknown>).error).slice(0, 100)
        return { output, event: { ...event, status: 'error', label: `${name} — ${msg}`, output } }
      }
      const result: LocalToolResult = { output, event: { ...event, status: 'done', label: name, output } }
      cache?.set(key, result)
      return result
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      return { output: { error: message }, event: { ...event, status: 'error', label: message, output: { error: message } } }
    }
  }

  // Code-execution sandbox tools (data_fetch / run_python / run_bash / list_files / read_file).
  // Guard the heavy-output ones: data_fetch returns only a shape, but run_python/run_bash can
  // emit a lot of stdout — over the threshold it spills to a file rather than flooding context.
  // read_file/list_files are exempt: read_file IS the deliberate read-back path (already capped
  // at 40KB), and re-spilling its content into another file would be pointless.
  if (SANDBOX_TOOL_NAMES.has(name)) {
    const { output, event: sev } = await executeSandboxTool(name, args, ctx)
    const guarded = name === 'read_file' || name === 'list_files' ? output : await guardOutput(output, name, ctx)
    return { output: guarded, event: { ...sev, id: event.id, input: args } }
  }

  // Web fetch (server-side: fetch + uBlock filters + readability → markdown).
  // The tool self-bounds its markdown (the article body is the point), but a runaway page
  // can still blow past the threshold — guard it so an oversized fetch spills to a file too.
  if (WEB_TOOL_NAMES.has(name)) {
    const { output, event: wev } = await executeWebTool(name, args, ctx)
    return { output: await guardOutput(output, name, ctx), event: { ...wev, id: event.id, input: args } }
  }

  // Trade workers: gated drafting (explicit user command only) + read-only listing.
  if (WORKER_TOOL_NAMES.has(name)) return executeWorkerTool(name, args, ctx)
  if (ORDER_TOOL_NAMES.has(name)) return executeOrderTool(name, args, ctx)

  // Multi-agent: spawn isolated sub-agents that re-enter the loop (see subagent.ts).
  // Pass rawArguments (it parses its own args) and the full ctx (depth/budget/emit/etc).
  // Guard the result too — a parallel_agents fan-out can return a big combined summary that
  // would otherwise flood context; oversized → spill to a file like any other tool.
  if (SUBAGENT_TOOL_NAMES.has(name)) {
    const result = await executeSubAgent(name, rawArguments, ctx)
    return { output: await guardOutput(result.output, name, ctx), event: result.event }
  }

  // load_tools: pull a lazy tool GROUP into context (eodhd / portfolio / scheduling / telegram).
  if (name === 'load_tools') {
    const req = Array.isArray(args.tools) ? args.tools.map((x) => String(x).toLowerCase().trim()) : []
    const groups = new Set<string>()
    for (const r of req) {
      const g = NAME_TO_GROUP.get(r) ?? NAME_TO_GROUP.get(SKILL_ALIASES[r] ?? '')
      if (g) { groups.add(g); continue }
      if (/screen|index|constituent|calendar|earnings|ipo|split|dividend|insider|option|macro|treasury|yield|statement|fundamental|eodhd/.test(r)) groups.add('eodhd')
      else if (/portfolio|holding|position|\bbuy\b|\bsell\b|trade|stop.?loss|take.?profit|watch.?list|tracking/.test(r)) groups.add('portfolio')
      else if (/watch(er)?s?\b|alert|alarm|scan|screen.?on|izle|tara|uyar/.test(r)) groups.add('watching')
      else if (/task|schedul|remind|cron|automat|daily|weekly|recurring/.test(r)) groups.add('scheduling')
      else if (/telegram/.test(r)) groups.add('telegram')
      // document skills (more specific verbs first to avoid generic "read/file" cascades)
      // (reading first: "read this pdf / docx / deck" is reading, whatever the format)
      else if (/\bread|extract|inspect|summari[sz]e|what does .* say|\bocr\b|scan(ned)?|epub|\.odt|\.rtf|\.ipynb|pdf.*(text|table)/.test(r)) groups.add('reading')
      else if (/\bdocx\b|word doc|\.docx|tracked change|redline|comment/.test(r)) groups.add('docx')
      else if (/\bpptx\b|powerpoint|slide|presentation|deck|\.pptx/.test(r)) groups.add('pptx')
      else if (/\bxlsx\b|excel|spreadsheet|workbook|\.xlsx|formula|recalc/.test(r)) groups.add('xlsx')
      else if (/\bpdf\b|report|fillable|form|merge|split|watermark|pdflatex/.test(r)) groups.add('pdf')
    }
    // Admin-only groups (watchers) stay closed to everyone else.
    if (groups.has('watching') && !(ctx.userId && (await getUserById(ctx.userId))?.role === 'admin')) groups.delete('watching')
    // A scheduled report must DO its work, not schedule/notify — block those groups. A wakeup may schedule
    // its follow-up; it messages Telegram itself only when its task lets it decide.
    if (ctx.taskRun) {
      groups.delete('scheduling')
      groups.delete('telegram')
      groups.delete('watching')
    }
    if (ctx.wake && !ctx.wake.aiNotifies) groups.delete('telegram')
    // (at a table each agent loads for itself: one agent's tools must not change under the others while they work)
    const lane = ctx.toolLane ?? ctx.chatId
    if (lane && groups.size) {
      const set = loadedByChat.get(lane) ?? new Set<string>()
      groups.forEach((g) => set.add(g))
      loadedByChat.set(lane, set)
    }
    const loaded = [...groups]
    // Guide groups (the document skills) ship no callable schema — their "tool" IS the
    // how-to, returned inline so the model can immediately use it in the sandbox.
    const guides: Record<string, string> = {}
    for (const g of loaded) {
      const def = LAZY_GROUPS[g]
      if (def?.guide) guides[`${g.replace(/-/g, '_')}_guide`] = def.guide
    }
    const out = loaded.length
      ? { loaded, note: `Loaded: ${loaded.join(', ')}. These tools are now callable on your NEXT step.`, ...guides }
      : { loaded: [], note: `Nothing matched. Loadable groups: ${Object.keys(LAZY_GROUPS).join(', ')}.` }
    return { output: out, event: { ...event, status: 'done', label: loaded.length ? `Loaded: ${loaded.join(', ')}` : 'load_tools (no match)', output: out } }
  }

  // present_files: hand finished deliverables (in /mnt/user-data/outputs) to the user as
  // download links, and optionally push them to Telegram.
  if (name === 'present_files') {
    const chatId = ctx.chatId
    if (!chatId) return { output: { ok: false, error: 'no chat context' }, event: { ...event, status: 'error', label: 'no chat' } }
    const reqFiles = Array.isArray(args.files) ? args.files : []
    const outRoot = outputsDir(chatId)
    const files: { name: string; title?: string; size?: number; url?: string; error?: string }[] = []
    for (const f of reqFiles) {
      const p = String((f as { path?: unknown })?.path ?? '')
      const title = (f as { title?: unknown })?.title ? String((f as { title?: unknown }).title) : undefined
      const base = (p.split('/').pop() || '').trim()
      if (!base) { files.push({ name: p, error: 'empty path' }); continue }
      try {
        const at = resolveInWorkspaceAt(chatId, p.includes('/') ? p : `/mnt/user-data/outputs/${base}`, ctx.agent?.id)
        let abs = at.abs
        if (abs !== outRoot && !abs.startsWith(outRoot + '/')) {
          // Auto-stage: the model often builds the file in /home/libera and forgets to copy it to
          // outputs (the #1 reason a finished PDF was never delivered). If it really exists in the
          // workspace, copy it into outputs and deliver — instead of a dead-end "wrong dir" error.
          // (copied through lib/safe-fs: a link that leads out of the sandbox's folders is refused)
          try {
            await ensureWorkspace(chatId)
            const dest = resolveInWorkspaceAt(chatId, `/mnt/user-data/outputs/${base}`)
            await copyInside(abs, at.base, dest.abs, dest.base)
            abs = dest.abs
          } catch (e) {
            const msg = e instanceof Error ? e.message : ''
            files.push({ name: base, title, error: /not a file|outside/.test(msg) ? msg : 'file not found in the workspace — build it first, then present it' }); continue
          }
        }
        // A link is not delivered: only a regular file that is really there (lstat does not follow).
        const st = await fsLstat(abs)
        if (!st.isFile()) { files.push({ name: base, title, error: 'not a file' }); continue }
        // Structural gate: a PDF report is only DELIVERED if it passes verification (house theme,
        // no stub/placeholder text, all charts present, clean pdflatex log). A hollow report is
        // refused with the concrete gaps so the model fixes + rebuilds instead of shipping it.
        if (/\.pdf$/i.test(base)) {
          try {
            const v = await verifyReportDeliverable(chatId, base)
            if (!v.ok) {
              files.push({ name: base, title, error: `NOT DELIVERED — the report failed verification. Fix these, rebuild the PDF, and call present_files again: ${v.issues.join(' | ')}` })
              continue
            }
          } catch (e) {
            console.error('[present_files] report verification crashed — allowing delivery:', e instanceof Error ? e.message : e)
          }
        }
        files.push({ name: base, title, size: st.size, url: `/api/chats/${chatId}/files/${encodeURIComponent(base)}` })
      } catch {
        files.push({ name: base, title, error: 'not found in /mnt/user-data/outputs' })
      }
    }
    const ready = files.filter((f) => f.url)
    let telegram: string | undefined
    if (args.telegram && ready.length && ctx.userId) {
      try {
        const { token, chatId: tgChat } = await getTelegramConfig(ctx.userId)
        if (!token || !tgChat) telegram = 'Telegram not connected'
        else {
          for (const f of ready) {
            const out = resolveInWorkspaceAt(chatId, `/mnt/user-data/outputs/${f.name}`)
            const bytes = await readInside(out.abs, out.base)
            await tgSendDocument(token, tgChat, f.name, bytes, f.title)
          }
          telegram = `sent ${ready.length} file(s) to Telegram`
        }
      } catch (e) {
        telegram = `Telegram delivery failed: ${e instanceof Error ? e.message : 'error'}`
      }
    }
    const output = { ok: ready.length > 0, files, ...(telegram ? { telegram } : {}) }
    const label = ready.length ? `Delivered ${ready.length} file(s)${telegram ? ' (+Telegram)' : ''}` : 'present_files — no valid files'
    return { output, event: { ...event, status: ready.length ? 'done' : 'error', label, output } }
  }

  // ask_deepseek: a REAL second opinion / debate with a different model (see deepseek.ts).
  if (name === 'ask_deepseek') {
    const mode: DeepSeekMode = ['second_opinion', 'debate', 'critique'].includes(String(args.mode))
      ? (args.mode as DeepSeekMode)
      : 'second_opinion'
    const question = String(args.question ?? '').slice(0, 6000)
    if (!question) return { output: { error: 'no question provided' }, event: { ...event, status: 'error', label: 'no question' } }
    const context = args.context ? String(args.context) : undefined
    const r = await askDeepSeek(question, context, mode, ctx.signal)
    if (!r.ok) {
      return { output: { error: r.error || 'DeepSeek failed' }, event: { ...event, status: 'error', label: r.error || 'DeepSeek error', output: { error: r.error } } }
    }
    // Compact back into Grok's context: the answer + a trimmed reasoning excerpt.
    const out = {
      source: 'deepseek', model: r.model, mode, answer: r.answer.slice(0, 4000),
      ...(r.reasoning ? { reasoning: r.reasoning.slice(0, 1500) } : {}),
    }
    return {
      output: out,
      event: { ...event, status: 'done', label: `DeepSeek · ${r.model}`, output: { model: r.model, mode, answer: r.answer.slice(0, 800), reasoning: r.reasoning?.slice(0, 1000) } },
    }
  }

  try {
    if (name === 'search_project') {
      const query = String(args.query ?? '')
      if (!ctx.projectId) {
        const out = {
          note:
            'This chat is not inside a project, so there are no sibling chats to search. ' +
            'Tell the user they can move this chat into a project to enable cross-chat search.',
        }
        return { output: out, event: { ...event, status: 'done', label: 'Not in a project', output: out } }
      }
      const hits = await searchProjectMessages(ctx.userId ?? '', ctx.projectId, query, ctx.chatId ?? '')
      const out = {
        count: hits.length,
        hits: hits.map((h) => ({ chat: h.chatTitle, role: h.role, text: h.snippet })),
      }
      return {
        output: await guardOutput(out, name, ctx),
        event: { ...event, status: 'done', label: `Searched project · ${hits.length} hit(s)`, output: out },
      }
    }

    if (name === 'search_chat') {
      const query = String(args.query ?? '')
      if (!ctx.chatId) {
        const out = { note: 'No chat context to search.' }
        return { output: out, event: { ...event, status: 'done', label: 'no chat', output: out } }
      }
      const hits = await searchChatMessages(ctx.userId ?? '', ctx.chatId, query)
      const out = {
        count: hits.length,
        hits: hits.map((h) => ({ role: h.role, when: new Date(h.createdAt).toISOString().slice(0, 10), text: h.snippet })),
        ...(hits.length ? {} : { note: 'No earlier message in this chat matched. Try different keywords.' }),
      }
      return {
        output: await guardOutput(out, name, ctx),
        event: { ...event, status: 'done', label: `Searched this chat · ${hits.length} hit(s)`, output: out },
      }
    }

    if (name === 'update_plan') {
      const raw = Array.isArray(args.steps) ? args.steps : []
      const items: PlanItem[] = raw.slice(0, 40).map((s) => {
        const o = (s ?? {}) as Record<string, unknown>
        const status: PlanItem['status'] = o.status === 'done' ? 'done' : o.status === 'blocked' ? 'blocked' : 'todo'
        return { task: String(o.task ?? '').slice(0, 300), status, ...(o.note ? { note: String(o.note).slice(0, 300) } : {}) }
      }).filter((s) => s.task)
      if (ctx.planState) ctx.planState.items = items
      const done = items.filter((s) => s.status === 'done').length
      const out = { ok: true, recorded: items.length, done, remaining: items.length - done }
      // Invisible to the user (run.ts suppresses the timeline chip); status carries to the model.
      return { output: out, event: { ...event, status: 'done', label: `plan · ${done}/${items.length}`, output: out } }
    }

    if (name === 'calculate') {
      // (a model now and then wraps the expression in quotes — "412.5 * 3.2" — which read as a piece of text, not a sum)
      const expression = String(args.expression ?? '').trim().replace(/^(["'`])([\s\S]*)\1$/, '$2')
      const scope = (args.scope as Record<string, number>) ?? {}
      const precision = typeof args.precision === 'number' ? args.precision : 12
      const calc = evaluateExpression(expression, scope, precision)
      return {
        output: calc,
        event: { ...event, status: 'done', label: `${calc.expression} = ${calc.result}`, output: calc },
      }
    }

    if (name === 'remember') {
      const kind = (args.kind as MemoryKind) ?? 'fact'
      const label = String(args.label ?? '').trim()
      // Memory is for durable preferences and facts; everything with its own home is refused with where it goes.
      const text = typeof args.value === 'string' ? args.value : JSON.stringify(args.value ?? '')
      const refuse = (why: string): LocalToolResult => {
        const out = { ok: false, saved: false, error: why }
        return { output: out, event: { ...event, status: 'error', label: `Not saved to memory — ${why.slice(0, 70)}`, output: out } }
      }
      if (kind === 'portfolio' || /^(position|holding|portfolio)s?[:_]/i.test(label))
        return refuse('positions and holdings live in the portfolio (portfolio_set_position / portfolio_buy), not in memory')
      if (kind === 'watchlist' || /^watch-?lists?[:_]/i.test(label)) return refuse('watchlist symbols live in the watchlist (watchlist_add), not in memory')
      if (text.length > 600) return refuse('a memory is one or two sentences (≤ 600 characters) — keep only the durable point')
      // Where an entry goes is judged apart from the agent that wants to write it: long-term memory when the user asked
      // for it (in any words or language) or it is lasting about them; a note on ONE stock when it is their stance on
      // it; nowhere when it is the matter at hand (see ./memory-judge, ../lib/notes).
      const about = args.about ? noteSymbol(String(args.about)) : ''
      const judged = await judgeMemory({ userText: ctx.userText ?? '', label, value: text, scope: String(args.scope ?? 'account'), about: about || undefined }).catch(() => ({ save: false, note: undefined, why: 'it could not be checked just now' }))
      if (judged.note) {
        if (ctx.notesBudget) {
          if (ctx.notesBudget.left <= 0) return refuse('at most 6 notes on stocks per answer')
          ctx.notesBudget.left--
        }
        const symbol = about || judged.note.about
        const pf = await portfolioLive(ctx.userId ?? '').catch(() => null)
        const seenIn = heldIn(pf, symbol)
        // "while held" means nothing for a stock that is not held: it holds until something new is said about it
        const until = judged.note.until === 'held' && pf && !seenIn.length ? 'next' : judged.note.until
        const { note, replaced } = await oneAtATime(ctx.userId ?? '', () => writeNote(ctx.userId ?? '', { about: symbol, text, until, untilAt: until === 'date' ? judged.note!.untilAt : null, seenIn, chatId: ctx.chatId ?? null }))
        const span = until === 'held' ? 'while they hold it' : until === 'date' && note.untilAt ? `until ${new Date(note.untilAt).toISOString().slice(0, 10)}` : 'until they say something new about it'
        const out = {
          ok: true,
          noted: symbol,
          holds: span,
          ...(replaced ? { replaced } : {}),
          note: `Kept as a note on ${symbol}, not in long-term memory: it is shown only with ${symbol} and ends by itself (${span}).${replaced ? ' It replaces the earlier note — anything from that one that still holds belongs in this one.' : ''}`,
        }
        return { output: out, event: { ...event, status: 'done', label: `Noted for ${symbol} (${span})`, output: note } }
      }
      if (/^(trades?|orders?|workers?|plans?|setups?|positions?|jobs?|routines?|schedules?|alarms?|reminders?)[:_]/i.test(label))
        return refuse('one trade’s plan, levels or status belong in its worker card and this chat, not in long-term memory')
      if (!judged.save) return refuse(`not for long-term memory — ${judged.why}. If it matters now, say it in your answer; tell the user it was not saved only if they asked`)
      if (ctx.memoryBudget) {
        if (ctx.memoryBudget.left <= 0) return refuse('at most 2 memories per answer — the rest is not long-term')
        ctx.memoryBudget.left--
      }
      const scopeArg = String(args.scope ?? 'account')
      let scope: MemoryScope = scopeArg === 'project' ? 'project' : scopeArg === 'chat' ? 'chat' : 'global'
      let scopeId: string | null = null
      if (scope === 'project') {
        if (ctx.projectId) scopeId = ctx.projectId
        else scope = 'global'
      } else if (scope === 'chat') {
        if (ctx.chatId) scopeId = ctx.chatId
        else scope = 'global'
      }
      const mem = await oneAtATime(ctx.userId ?? '', () => rememberMemory(ctx.userId ?? '', scope, scopeId, kind, label, args.value))
      const tier = scope === 'global' ? 'account' : scope
      return {
        output: { ok: true, id: mem.id, label: mem.label, scope: tier },
        event: { ...event, status: 'done', label: `Remembered ${mem.label} (${tier})`, output: mem },
      }
    }

    if (name === 'forget') {
      const label = String(args.label ?? '')
      const removed = await forgetMemory(ctx.userId ?? '', label)
      return {
        output: { ok: removed > 0, removed },
        event: { ...event, status: 'done', label: `Forgot ${label}`, output: { removed } },
      }
    }

    if (name === 'portfolio_buy' || name === 'portfolio_sell') {
      const side = name === 'portfolio_buy' ? 'buy' : 'sell'
      const symbol = normalizeSymbol(String(args.symbol ?? ''))
      const quantity = Number(args.quantity) || 0
      const price = Number(args.price) || 0
      if (!symbol || quantity <= 0) throw new Error('symbol and a positive quantity are required')
      const res = await applyTrade(
        ctx.userId ?? '',
        symbol,
        side,
        quantity,
        price,
        Number(args.fee) || 0,
        args.note ? String(args.note) : null,
      )
      await applyToolLevels(ctx.userId ?? '', symbol, args.stopLoss, args.takeProfit)
      return {
        output: { ok: true, transaction: res.transaction, positions: res.positions },
        event: { ...event, status: 'done', label: `${side} ${quantity} ${symbol} @ $${price}`, output: res.transaction },
      }
    }

    if (name === 'portfolio_set_position') {
      const symbol = normalizeSymbol(String(args.symbol ?? ''))
      const quantity = Number(args.quantity) || 0
      const costBasis = Number(args.costBasis) || 0
      const pos = await setPosition(ctx.userId ?? '', symbol, quantity, costBasis)
      if (pos) await unsupersedePosition(ctx.userId ?? '', symbol)
      if (pos) await applyToolLevels(ctx.userId ?? '', symbol, args.stopLoss, args.takeProfit)
      return {
        output: { ok: true, position: pos },
        event: {
          ...event,
          status: 'done',
          label: pos ? `Set ${symbol} = ${quantity} @ $${costBasis}` : `Removed ${symbol}`,
          output: pos,
        },
      }
    }

    if (name === 'portfolio_remove_position') {
      const symbol = normalizeSymbol(String(args.symbol ?? ''))
      await removePosition(ctx.userId ?? '', symbol)
      return {
        output: { ok: true },
        event: { ...event, status: 'done', label: `Removed ${symbol} from portfolio`, output: { ok: true } },
      }
    }

    if (name === 'portfolio_set_levels') {
      const symbol = normalizeSymbol(String(args.symbol ?? ''))
      await applyToolLevels(ctx.userId ?? '', symbol, args.stopLoss, args.takeProfit)
      const pos = (await effectivePositions(ctx.userId ?? '')).find((x) => x.symbol === symbol) ?? null
      return {
        output: { ok: !!pos, position: pos, ...(pos ? {} : { error: `${symbol} is not in the portfolio` }) },
        event: {
          ...event,
          status: 'done',
          label: `${symbol} SL ${pos?.stopLoss ?? '—'} / TP ${pos?.takeProfit ?? '—'}`,
          output: pos,
        },
      }
    }

    if (name === 'watchlist_list') {
      const list = await listWatchlist(ctx.userId ?? '')
      return {
        output: { ok: true, watchlist: list },
        event: { ...event, status: 'done', label: `Watchlist · ${list.length} symbols`, output: { watchlist: list } },
      }
    }

    if (name === 'watchlist_add') {
      const symbol = normalizeSymbol(String(args.symbol ?? ''))
      const list = await addWatchlist(ctx.userId ?? '', symbol)
      return {
        output: { ok: true, watchlist: list },
        event: { ...event, status: 'done', label: `Added ${symbol} to watchlist`, output: { watchlist: list } },
      }
    }

    if (name === 'watchlist_remove') {
      const symbol = normalizeSymbol(String(args.symbol ?? ''))
      const list = await removeWatchlist(ctx.userId ?? '', symbol)
      return {
        output: { ok: true, watchlist: list },
        event: { ...event, status: 'done', label: `Removed ${symbol} from watchlist`, output: { watchlist: list } },
      }
    }

    if (name === 'telegram_send') {
      const text = String(args.text ?? '').trim()
      if (!text) throw new Error('text is required')
      const woke = await wakeTelegram(text, ctx, event)
      if (woke) return woke
      const { token, chatId } = await getTelegramConfig(ctx.userId ?? '')
      if (!token || !chatId) {
        const out = {
          ok: false,
          error: 'Telegram is not connected. Ask the user to add their bot token and chat ID in Settings → Telegram.',
        }
        return { output: out, event: { ...event, status: 'done', label: 'Telegram not connected', output: out } }
      }
      try {
        await tgSend(token, chatId, text)
        const out = { ok: true }
        return { output: out, event: { ...event, status: 'done', label: 'Sent Telegram message', output: out } }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        const out = { ok: false, error: `Telegram send failed: ${message}` }
        return { output: out, event: { ...event, status: 'error', label: out.error, output: out } }
      }
    }

    if (SCHEDULE_TOOL_NAMES.has(name)) return await runScheduleTool(name, args, ctx, event)
    if (WATCH_TOOL_NAMES.has(name)) return await executeWatchTool(name, args, ctx)

    throw new Error(`Unknown local tool: ${name}`)
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    return {
      output: { error: message },
      event: { ...event, status: 'error', label: message, output: { error: message } },
    }
  }
}
