import { nanoid } from 'nanoid'
import { options } from '../lib/options'
import { env, hasDeepSeek } from '../env'
import { resolveModel, compactAtTokens, clampEffort, type ModelSpec, type ReasoningEffort } from '../../shared/models'
import { prefixChange } from './cache-watch'
import { judgeDepth, type Depth } from './depth'
import { layerInstructions, standingItem } from './layers'
import { freshness, fmtAgeMs, eodhdKind } from '../lib/research-cache'
import { listMemory, getTelegramConfig, listSkills, listMcpServers, listChatTasks, getUserById, getSettings } from '../db'
import { buildSystemPrompt, renderMemory } from './system-prompt'
import { measuredContext } from '../../shared/compaction'
import { runGrokTurn, settleXaiUsage, xaiPost } from './xai'
import { billingMeta, currentXaiRun } from './xai-auth'
import { portfolioLive } from '../lib/portfolio-live'
import { notesText, settleNotes } from '../lib/notes'
import { NOT_RESEARCH, listTurnResearch, researchNote, saveTurnResearch, type ResearchEntry } from '../lib/turn-research'
import { brokerWorded, tradingInstructions, tradingTurnFor, workerToolSchemas } from './worker-tools'
import { orderToolSchemas } from './order-tools'
import { localFunctionTools, executeLocalTool, isEodhdLoaded, loadToolsTool, lazyGroupTools, loadedGroups, loadableCatalogText, preloadGroups, LAZY_LOCAL_NAMES, PARALLEL_SAFE_TOOLS, type PlanItem } from './tools'
import { scheduleToolSchemas, wakeQuietSchema } from './schedule-tools'
import { createAgentTool, messageAgentTool, recallTopicTool, updateAgentTool } from './agent-tools'
import { tableTools, LEAD_TOOL_NAMES } from './table-tools'
import type { Turn } from './table'
import { connectorsForRun } from '../lib/mcp-connect'
import { personaForChat, personaInstructions } from '../lib/agents/persona'
import type { AgentPersona } from '../../shared/agents'
import { epochToLocal, isTradingDay, marketHours, nyseHoliday, zonedParts } from '../../shared/schedule'
import { clockIn, ET as ET_ZONE, userZone, zoneRule } from '../lib/user-zone'
import type { WakeGate } from '../lib/wake'
import { AGENT_MOUNT, CHATS_MOUNT, agentBindingOf, bindAgentSandbox, readManifest, recordManifest, type ManifestEntry } from '../lib/sandbox'
import { getAgent, listAgentChats } from '../lib/agents/db'
import { MARKET_TOOL_NAMES } from './market-tools'
import { subagentTools } from './subagent'
import { getEodhdFunctionTools, eodhdFunctionToolsCached, webSearchTool, xSearchTool } from './eodhd-tools'
import type {
  ActivitySegment,
  Attachment,
  ChatMessage,
  ChatMode,
  ChatStreamEvent,
  Citation,
  ToolEvent,
} from '../../shared/types'

// Inline excerpt cap for TEXT attachments. The FULL file is persisted into the
// sandbox uploads dir (persistUploads), so nothing is lost — the excerpt just keeps
// the conversation small and the directive tells the model where the whole file is.
const ATTACH_INLINE_CHARS = 4000

export function buildUserContent(text: string, attachments?: Attachment[]) {
  let fullText = text
  for (const f of attachments ?? []) {
    if (f.kind === 'text' && f.text) {
      const clipped = f.text.length > ATTACH_INLINE_CHARS
      const excerpt = clipped ? f.text.slice(0, ATTACH_INLINE_CHARS) : f.text
      fullText += `\n\n--- attached file: ${f.name}${clipped ? ` (excerpt — first ${ATTACH_INLINE_CHARS} of ${f.text.length} chars)` : ''} ---\n${excerpt}\n--- end of ${clipped ? 'excerpt' : f.name} ---`
      if (clipped) {
        fullText += f.path
          ? `\n[The COMPLETE ${f.name} (${f.text.length} chars) is saved at ${f.path} (read-only). Do NOT work from this excerpt for any analysis — process the full file in the sandbox with run_python/run_bash (pandas, grep, …) and use those results.]`
          : `\n[NOTE: ${f.name} was truncated at ${ATTACH_INLINE_CHARS} chars and the rest is NOT available — say so if the analysis needs the full file.]`
      }
    }
  }
  // Binary uploads (PDF/Word/Excel/…) are written to the sandbox uploads dir; tell the
  // model where to find them so it can process them with the document skills.
  const uploads = (attachments ?? []).filter((a) => a.kind === 'binary' && a.path)
  if (uploads.length) {
    fullText +=
      `\n\n[Uploaded file(s) are in the sandbox at /mnt/user-data/uploads (read-only):\n` +
      uploads.map((a) => `  • ${a.name} → ${a.path}`).join('\n') +
      `\nTo READ a document the fastest move is \`extract-text <path>\` in run_bash (clean markdown/text for ` +
      `docx/odt/epub/xlsx/pptx/rtf/ipynb); for a PDF use \`pdftotext -layout <path> -\` or pdfplumber. ` +
      `**If the user asked you to read / summarize / analyze / convert an uploaded file, DO it now and answer with ` +
      `the actual content — do NOT ask whether to proceed and do NOT just say that you can.** Only load a skill via ` +
      `load_tools when you need richer editing/creation. To hand a file back, write it to /mnt/user-data/outputs and call present_files.]`
  }
  const content: unknown[] = [{ type: 'input_text', text: fullText }]
  for (const a of attachments ?? []) {
    if (a.kind === 'image' && a.dataUrl) content.push({ type: 'input_image', image_url: a.dataUrl })
  }
  return { type: 'message', role: 'user', content }
}

// Agentic round-trip cap. Every step re-sends the growing context, so fewer steps
// is a super-linear cost win — tunable via env without a redeploy.
const MAX_STEPS = Math.max(1, Number(process.env.AI_MAX_STEPS ?? 24))
// Hard ceiling for the deep-task budget bump (a big multi-part plan gets room to finish the
// deliverable; convergence keeps it from being approached on normal work). Tunable via env.
const BUDGET_CAP = Math.max(MAX_STEPS, Number(process.env.AI_MAX_STEPS_CAP ?? 50))

// Mid-run auto-compaction. A single agentic turn re-sends its growing `input` every step;
// even with oversized tool outputs spilled to files, a long multi-tool run can approach the
// model's context window. When the last request crosses the model-specific threshold
// (proactive — see shared/models.ts compactAtTokens: 75% of the REAL context window, so
// grok-4.3 compacts around 750k and grok-4.6 around 375k; compaction is a QUALITY loss, so
// it fires only when the window itself is at risk) — or a request actually overflows
// (reactive) — we PAUSE, summarize the work so far into a dense progress note, DROP the
// verbose tool exchanges, and CONTINUE from the note.

export function isContextOverflowError(e: unknown): boolean {
  const m = (e instanceof Error ? e.message : String(e)).toLowerCase()
  return /too long|context (length|window)|maximum context|context_length|reduce the length|too many tokens|413/.test(m)
}

/** Keep only prose + compaction items — dropping every function_call / function_call_output
 *  and reasoning item. An earlier server-side compaction blob MUST survive (it stands in
 *  for whole stretches of conversation — docs: never remove/reorder the compaction item). */
export function messageItemsOnly(input: unknown[]): unknown[] {
  return input.filter((it) => {
    const t = (it as { type?: string } | null)?.type
    return t === 'message' || t === 'compaction'
  })
}

/**
 * Summarize the work done so far this turn into a compact progress note and rebuild `input`
 * as: the prose messages (history + the task) + that one note — dropping all the bulky tool
 * exchanges. Always shrinks (the tool exchanges are the bloat); the model summary is a
 * best-effort bonus on top (if the summary call itself overflows we still drop + continue).
 */
export async function compactTurnInput(
  input: unknown[],
  instructions: string,
  cacheKey: string | undefined,
  emit: (e: ChatStreamEvent) => void | Promise<void>,
  model: string = resolveModel(null).id,
  /** The turn's own tool list and effort: sent along unchanged, the note is written from a conversation that is read from cache. */
  same?: { tools: unknown[]; reasoningEffort: ReasoningEffort; /** What stands in front of the conversation and is not part of what is compacted. */ front?: unknown | null },
): Promise<{ items: unknown[]; usage: { input: number; output: number; cached: number } }> {
  const evId = nanoid(8)
  await emit({ type: 'tool', event: { id: evId, name: 'compact', status: 'running', label: 'Compacting context…' } })

  // PRIMARY: xAI's server-side Compaction API (verified live in docs — REST spec lists
  // POST /v1/responses/compact; guide: /developers/advanced-api-usage/context-compaction).
  // It folds the conversation into ONE opaque `compaction` item that preserves prior
  // reasoning and salient state — strictly less lossy than our plain-text note. The
  // note-based flow below stays as the fallback if the endpoint errors.
  try {
    const { res, via } = await xaiPost('/responses/compact', { model, input })
    if (res.ok) {
      const j = (await res.json()) as {
        output?: unknown[]
        usage?: { input_tokens?: number; output_tokens?: number; input_tokens_details?: { cached_tokens?: number } }
      }
      settleXaiUsage(
        via,
        model,
        { input: j.usage?.input_tokens, output: j.usage?.output_tokens, cached: j.usage?.input_tokens_details?.cached_tokens },
        Array.isArray(j.output) ? j.output : [],
      )
      if (Array.isArray(j.output) && j.output.length) {
        await emit({ type: 'tool', event: { id: evId, name: 'compact', status: 'done', label: 'Compacted context (server-side)' } })
        return {
          items: [...j.output], // the compaction item(s) verbatim — new turns get appended AFTER it
          usage: {
            input: j.usage?.input_tokens ?? 0,
            output: j.usage?.output_tokens ?? 0,
            cached: j.usage?.input_tokens_details?.cached_tokens ?? 0,
          },
        }
      }
    } else {
      console.error(`[compact] server-side compaction HTTP ${res.status} — falling back to note-based compaction`)
    }
  } catch (e) {
    console.error('[compact] server-side compaction failed — falling back:', e instanceof Error ? e.message : e)
  }

  const prompt =
    'You are about to run out of context room mid-task. Write a DENSE progress note to yourself that ' +
    'will REPLACE the detailed tool history below (it is being deleted to free space). Include: the data ' +
    'you have ALREADY fetched and the key numbers/findings from it; the EXACT paths of any files where ' +
    'large results were spilled (so you can re-open them); conclusions reached so far; and precisely what ' +
    'still REMAINS to do. Be complete enough to continue WITHOUT re-fetching anything. Do NOT write the ' +
    'final user-facing answer yet — only this internal note. Call no tool: write the note.'
  const usage = { input: 0, output: 0, cached: 0 }
  let summary = ''
  try {
    const turn = await runGrokTurn(
      {
        model,
        instructions,
        input: [...(same?.front ? [same.front] : []), ...input, { type: 'message', role: 'user', content: [{ type: 'input_text', text: prompt }] }],
        // (the tools are there only so that the request starts exactly as the turn's requests do; none is run)
        tools: same?.tools ?? [],
        cacheKey,
        reasoningEffort: same?.reasoningEffort ?? 'low',
      },
      {},
    )
    summary = turn.text.trim()
    if (turn.usage) {
      usage.input += turn.usage.input ?? 0
      usage.output += turn.usage.output ?? 0
      usage.cached += turn.usage.cached ?? 0
    }
  } catch {
    // Even the summary call overflowed → fall through to a mechanical drop (no model).
  }
  const items = messageItemsOnly(input)
  const note = summary
    ? `[Auto-compacted progress note — the detailed tool exchanges earlier this turn were summarized to save context. Continue the task from here; re-open any spilled data files by the paths below, and do NOT re-fetch what is already covered.]\n\n${summary}`
    : '[The context was compacted to free space and some earlier tool detail was dropped. Continue the task; re-run only what you genuinely still need.]'
  items.push({ type: 'message', role: 'user', content: [{ type: 'input_text', text: note }] })
  await emit({ type: 'tool', event: { id: evId, name: 'compact', status: 'done', label: 'Compacted context' } })
  return { items, usage }
}

/**
 * A per-turn "current moment" note injected into the INPUT (not the cached system prompt,
 * so it never busts prefix caching). Gives the model the precise US-Eastern date + time +
 * the live market session, fresh on every turn.
 */
export function buildNowNote(extra?: string, userTz: string | null = null): { type: 'message'; role: 'user'; content: { type: 'input_text'; text: string }[] } {
  const now = Date.now()
  const et = zonedParts(now, 'America/New_York')
  const wd = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][et.wd]
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
  const hms = epochToLocal(now, 'America/New_York').slice(11)
  // (the user's own clock beside the market's, when they are not the same)
  const theirs = userTz && userTz !== ET_ZONE ? ` (${clockIn(now, userTz)} where the user is)` : ''
  const stamp = `${wd}, ${et.d} ${months[et.m - 1]} ${et.y}, ${hms} US Eastern${theirs}`
  const secs = et.sec
  const hours = marketHours(et.date)
  const holiday = nyseHoliday(et.date)
  let session: string
  if (!isTradingDay(et.date)) session = holiday ? `US market CLOSED today (${holiday})` : 'US market CLOSED (weekend)'
  else if (secs < hours!.premarket) session = 'US market closed (overnight)'
  else if (secs < hours!.open) session = 'US PRE-MARKET'
  else if (secs < hours!.close) session = `US regular session OPEN${hours!.early ? ' (early close 13:00 today)' : ''}`
  else if (secs < hours!.afterhours) session = 'US AFTER-HOURS'
  else session = 'US market closed (after-hours ended)'
  return {
    type: 'message',
    role: 'user',
    content: [{ type: 'input_text', text: `[Current moment: ${stamp} — ${session}. (NYSE holidays and early closes are in the calendar.)]${extra ? `\n${extra}` : ''}` }],
  }
}


/**
 * The agent's WORKING MEMORY, re-injected at the BOTTOM of context every step (freshest =
 * highest attention) so the goal never gets buried under tool output. It pins three things:
 *  1. the task contract (what the user actually asked, verbatim intent),
 *  2. the model's own plan/todo (status + where each step's data landed),
 *  3. the data already on disk in THIS chat (incl. from earlier messages) → reuse, don't re-fetch.
 * It is EPHEMERAL — appended per-call, never stored in `input`, so it doesn't accumulate and the
 * xAI prefix cache still hits (only the tail changes).
 */
function buildWorkingMemoryNote(
  task: string,
  plan: PlanItem[],
  data: ManifestEntry[],
  recentCalls: string[],
  searchLog: string[],
  step: number,
  maxSteps: number,
  now: number,
): { type: 'message'; role: 'user'; content: { type: 'input_text'; text: string }[] } {
  const L: string[] = []
  L.push('[internal working memory — do NOT mention this note to the user, and do NOT switch language because of it]')
  L.push(`Re-anchor before your next action (step ${step}/${maxSteps}):`)
  L.push(`• YOUR TASK (the user asked): ${JSON.stringify(task.replace(/\s+/g, ' ').trim().slice(0, 700))}`)
  const openSteps = plan.filter((p) => p.status === 'todo')
  if (plan.length) {
    const done = plan.filter((p) => p.status === 'done').length
    L.push(`• YOUR PLAN — ${done}/${plan.length} done (keep it current with update_plan: mark done, add steps you discover are needed, note the file path of each step's data):`)
    for (const p of plan) {
      const box = p.status === 'done' ? '[x]' : p.status === 'blocked' ? '[!]' : '[ ]'
      L.push(`   ${box} ${p.task}${p.note ? `  — ${p.note}` : ''}`)
    }
  } else {
    L.push('• No plan yet. If this task has more than one part, call update_plan FIRST with your checklist, then work through it.')
  }
  if (data.length) {
    // Machine freshness verdicts — the fresh/stale DECISION is made in code (per-kind
    // TTLs in research-cache.ts), and handed to the model as a directive, not a vibe.
    L.push('• DATA ALREADY ON DISK in this chat (incl. earlier messages). The fresh/stale verdict below is COMPUTED — follow it:')
    for (const d of data.slice(-16)) {
      const f = freshness(d.kind, d.ts, now)
      const verdict =
        f.status === 'fresh'
          ? `✅ FRESH (${fmtAgeMs(f.ageMs)} old, valid ${fmtAgeMs(f.ttlMs - f.ageMs)} more) → REUSE this file; re-fetching it is a wasted call`
          : `⚠️ STALE (${fmtAgeMs(f.ageMs)} old, limit ${fmtAgeMs(f.ttlMs)}) → re-fetch before relying on it (extend/refresh; the old file is fine for structure)`
      L.push(`   - ${d.path} — ${d.label}${d.rows ? ` (${d.rows} rows)` : ''} · ${verdict}`)
    }
  }
  if (recentCalls.length) {
    L.push('• YOUR RECENT TOOL CALLS (do NOT repeat one of these — a repeat returns the same thing and wastes budget):')
    L.push(`   ${recentCalls.slice(-10).join(' · ')}`)
  }
  if (searchLog.length) {
    L.push(`• SEARCHES ALREADY RUN this chat (${searchLog.length}) — their results are in the context above. Do NOT re-run ANY of these (not even reworded); reuse them, or search something genuinely NEW. Repeating a search you've done is the #1 budget-waster:`)
    for (const q of searchLog.slice(-30)) L.push(`   – ${q}`)
  }
  // Binary convergence gate — maps plan state directly to the next action so the model stops
  // when done instead of running until the step limit.
  if (plan.length) {
    if (openSteps.length === 0) {
      L.push('• CONVERGENCE GATE: every plan step is [x] done or [!] blocked → STOP researching NOW. Do NOT make another tool call. Build any pending deliverable (PDF/file) if the plan calls for it, then write your COMPLETE final answer this turn.')
    } else {
      L.push(`• CONVERGENCE GATE: ${openSteps.length} step(s) still [ ]. Do the NEXT unchecked step ONLY (batch its independent calls into THIS one step), mark it done with update_plan, then re-check. Do NOT write the final answer yet, and do NOT "one more search" on something already done.`)
    }
  } else {
    L.push('• Decide: do you have enough to fully answer? If yes → STOP and write the complete answer now. If not → make the next NEW fetch (not a repeat).')
  }
  L.push('• NEVER fabricate a number or a source. If a deliverable (PDF/chart) is requested you must actually BUILD it in the sandbox and hand it over with present_files — describing it is not delivering it. If something truly cannot be fetched (e.g. a private company with no ticker), mark that step blocked and say so plainly; do not invent it.')
  return { type: 'message', role: 'user', content: [{ type: 'input_text', text: L.join('\n') }] }
}

/**
 * GROUNDING GATE — catch a final answer that CLAIMS tool-sourced research it never did.
 *
 * On a live run the model wrote a full watchlist analysis ("web_fetch ile 10-K okudum", "X'te panik
 * yok", per-stock RSI/volume) having actually called ONLY md_quote + load_tools. We execute every
 * tool, so we KNOW exactly what ran this turn — cross-check the prose against reality and, if it
 * asserts tool use that never happened, send it back to DO the work (tools back on) instead of
 * shipping fabrication. High precision: only an ASSERTED tool use whose tool had zero calls counts,
 * and a NEGATED mention ("web_fetch yapılmadı") is skipped so honest disclosure is never punished.
 */
const GROUNDING_NEG =
  // Turkish negative-past — passive (yapılmadı) AND active/first-person (okumadım, incelemedim,
  // bakmadım, çağırmadım, veremedim, okuyamadım): the shared signature is a "m[ae]d[ıi]" cluster.
  // Plus English negations. NEG only SUPPRESSES a flag, so over-matching here is the safe direction.
  /(m[ae]d[ıiİI]|olmadan|olmaks[ıi]z[ıi]n|yerine|not\s+(?:called|read|use[d]?|fetch|check|pull)|did\s*n['’o]?t|was(?:n['’]?t| not)|were\s+not|couldn['’]?t|without|hi[çc]bir|(?:ama[zm]|eme[zm])(?:[ıi]z|s[ıi]n)?\b|am[ıi]yor|emiyor)/i

// A tool NAME is only a mention ("x_search ile tarayabilirim", "web_fetch aracım var"); it is a
// claim of having USED it only with a used-it verb or an "according to" in the same clause.
const TOOL_USE =
  /(kulland[ıi]m|kullan[ıi]ld[ıi]|ça[ğg][ıi]rd[ıi]m|ça[ğg]r[ıi]ld[ıi]|çal[ıi][şs]t[ıi]rd[ıi]m|bakt[ıi]m|bak[ıi]ld[ıi]|okudum|okundu|çektim|çekildi|inceledim|incelendi|tarad[ıi]m|tarand[ıi]|getirdim|[ae] göre|\b(?:used|called|ran|fetched|searched|read|checked|pulled|according to)\b)/i

// The term itself is declared absent — "X sentiment yok", "twitter desteklenmiyor", "10-K: eksik"
// (a capability/limitation list, not a claim). Only when the absence word comes RIGHT after the
// term: "X'te panik yok" asserts something about X and must still be flagged.
const GROUNDING_ABSENT =
  /^[\s,;:'’"”)\]*—–-]*(?:yok\b|de[ğg]il|bulunmuyor|bulunmaz|desteklen(?:mi|me)|desteklemi|eksik|mevcut de[ğg]il|kapsam d[ıi][şs][ıi]|not\s+(?:supported|available|included)|unsupported|missing|n\/a\b|none\b)/i

/**
 * The first ASSERTED (non-negated, non-absence) match, quoted with a little context — or null.
 * Options narrow what counts as an assertion (see ClaimOpts).
 */
// Same idea for a whole clause: "Haber, earnings takvimi, X sentiment, dilution **yok**." — the
// absence at the end of a list covers every item in it. Only used for FEATURE nouns (X sentiment,
// 10-K, analyst notes); a content claim about X ("X'te satış baskısı yok") stays strict.
const CLAUSE_ABSENT =
  /(\byok\b|de[ğg]il|bulunmuyor|bulunmaz|desteklen(?:mi|me)|desteklemi|eksik|mevcut de[ğg]il|kapsam d[ıi][şs][ıi]|okumaz|not\s+(?:supported|available|included)|unsupported|missing|\bnone\b|n\/a\b)/i

interface ClaimOpts {
  /** The match's own clause must also say the thing was USED (TOOL_USE) — for tool names. */
  needsUse?: boolean
  /** Verbs in the pattern are positive-only; a nearby unrelated negation must not excuse it. */
  ignoreNeg?: boolean
  /** An absence word anywhere in the clause makes it a limitation list, not a claim. */
  clauseAbsence?: boolean
}

function grClaim(answer: string, re: RegExp, o: ClaimOpts = {}): string | null {
  const g = new RegExp(re.source, re.flags.includes('g') ? re.flags : re.flags + 'g')
  for (const m of answer.matchAll(g)) {
    const i = m.index ?? 0
    const end = i + m[0].length
    if (GROUNDING_ABSENT.test(answer.slice(end, end + 32))) continue
    const around = answer.slice(Math.max(0, i - 48), end + 48)
    if (!o.ignoreNeg && GROUNDING_NEG.test(around)) continue
    if (o.needsUse || o.clauseAbsence) {
      const from = Math.max(answer.lastIndexOf('.', i), answer.lastIndexOf(';', i), answer.lastIndexOf('\n', i)) + 1
      const stops = ['.', ';', '\n'].map((c) => answer.indexOf(c, end)).filter((x) => x >= 0)
      const clause = answer.slice(from, stops.length ? Math.min(...stops) : answer.length)
      if (o.clauseAbsence && CLAUSE_ABSENT.test(clause)) continue
      if (o.needsUse && !TOOL_USE.test(clause)) continue
    }
    return answer.slice(Math.max(0, i - 30), end + 30).replace(/\s+/g, ' ').trim()
  }
  return null
}

/** Return human-readable violations if the answer claims tool work that `called` shows never ran. */
export function detectFabricatedProvenance(answer: string, called: Set<string>, team: string[] = [], where: { temp?: boolean } = {}): string[] {
  if (!answer.trim()) return []
  const v: string[] = []
  // A temporary chat keeps nothing: promising to remember there is a promise that cannot be kept.
  if (where.temp) {
    const m = /(hat[ıi]rlayaca[ğg][ıi]m|akl[ıi]mda tutaca[ğg][ıi]m|akl[ıi]mda\b|unutmayaca[ğg][ıi]m|unutmam\b|not (?:ald[ıi]m|ettim|ediyorum)|kaydettim|kaydediyorum|haf[ıi]zama (?:yazd[ıi]m|kaydettim|ald[ıi]m)|I(?:'ll| will) remember|I(?:'ve| have) (?:saved|noted|remembered)|saved (?:it )?to (?:my )?memory)/iu.exec(answer)
    if (m) v.push(`promises to remember, but this is a temporary chat: nothing said here is kept — say that plainly and tell the user to say it on your own page if they want it kept — at “${m[0]}”`)
  }
  // Saying another agent was asked, or what it answered, is only true when message_agent really ran.
  if (!called.has('message_agent'))
    for (const name of team) {
      const n = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      const said = '(?:sordum|sorduk|soruldu|ilettim|iletildi|aktard[ıi]m|devrettim|yazd[ıi]m|dan[ıi][şs]t[ıi]m|cevab[ıi]|cevap verdi|yan[ıi]tlad[ıi]|yan[ıi]t[ıi]|dedi|s[öo]yledi|asked|messaged|handed|wrote to|consulted|answered|replied|said|says|told me)'
      const m = new RegExp(`${n}[^.\\n]{0,60}${said}|${said}[^.\\n]{0,40}${n}`, 'iu').exec(answer)
      if (m) v.push(`says ${name} was asked or what ${name} answered, but message_agent was NEVER called this turn — nothing was sent to ${name} — at “${m[0].slice(0, 120)}”`)
    }
  const has = (...names: string[]) => names.some((n) => called.has(n))
  // Each violation quotes the sentence it was found in — the journal shows WHY a draft was
  // sent back, and the model knows exactly which words to fix.
  const check = (re: RegExp, allowed: boolean, why: string, o: ClaimOpts = {}) => {
    if (allowed) return
    const at = grClaim(answer, re, o)
    if (at) v.push(`${why} — at “${at}”`)
  }
  check(/\bweb[_ ]?fetch\b/i, has('web_fetch'), 'claims it used web_fetch, but web_fetch was NEVER called this turn', { needsUse: true })
  check(/\bx[_ ]?search\b/i, has('x_search'), 'claims it used x_search, but x_search was NEVER called this turn', { needsUse: true })
  if (/\bmd_news\b/i.test(answer)) v.push('references md_news, which does not exist and was not called')
  // What is ON X is a content claim (strict); "X sentiment" / "twitter" are feature nouns.
  check(/(X['’]?te\b|twitter['’]?(?:da|daki)\b)/i, has('x_search'), 'claims X / sentiment analysis, but x_search was NEVER called')
  check(/(X sentiment|twitter|sentiment[’'a-zçğıöşü]* incele|duygu analiz)/i, has('x_search'), 'claims X / sentiment analysis, but x_search was NEVER called', { clauseAbsence: true })
  check(
    /(10-?[KQ]\b|analist not|haber g[öo]vde|okunan (?:kaynak|haber|earnings|rapor)|press release|bas[ıi]n b[üu]lten|SEC filing|filing[’']?[iı]?\s+incele)/i,
    has('web_fetch', 'web_search', 'search_web'),
    'claims it read news / filings / analyst notes, but no web_fetch/web_search was called',
    { clauseAbsence: true },
  )
  // "read the article/source" (as opposed to just searching) requires web_fetch specifically —
  // searching returns snippets, not article bodies. Searched-but-never-fetched then claiming to
  // have READ is the exact gap behind the unsupported-news failure.
  check(
    /(web_?fetch ile|linke? (git|gir)|makale(yi)? oku|içeri[ğg]i(ni)? oku|read the (article|full))/i,
    has('web_fetch'),
    'claims it OPENED/READ article bodies, but web_fetch was never called (web_search returns only snippets, not the article)',
  )
  // Claimed the deliverable was handed over, but present_files never SUCCEEDED this turn.
  check(
    /(teslim edildi|teslim ettim|ba[şs]ar[ıi]yla (teslim|sun)|(has been|was|successfully) delivered|dosya[^.]{0,25}(sunuldu|teslim edildi|indirebilir))/i,
    has('present_files_ok'),
    'claims the file was delivered/handed over, but present_files never SUCCEEDED this turn — the file was NOT actually delivered',
  )
  // Saying a trade worker is being/was set up when no draft exists misleads the user — only a
  // successful worker_draft (which itself requires the user's explicit command) makes it true.
  check(
    // "set up / started" is always about the live thing; "created / prepared" only when it names the
    // DRAFT ("worker spec'ini hazırladım" is plan text written in the answer, not a system draft).
    /((?:worker|workflow)[^.\n]{0,60}?(?:kuruyorum|kurdum|kuruldu|ba[şs]lat[ıi]yorum|ba[şs]latt[ıi]m)|(?:worker|workflow)\S*\s+tasla[ğg]\S*[^.\n]{0,40}?(?:olu[şs]turuyorum|olu[şs]turdum|olu[şs]turuldu|haz[ıi]rl[ıi]yorum|haz[ıi]rlad[ıi]m)|\b(?:creating|created|setting up|drafting|drafted)\s+(?:\S+\s+){0,3}?(?:worker|workflow))/i,
    has('worker_draft_ok'),
    'says a trade worker is being/was set up, but NO worker draft was created this turn — do not claim it; just answer the user',
    { ignoreNeg: true },
  )
  return v
}

/** Did this tool bring data in (a quote, a page, a computation, another agent's answer) — as opposed to doing something? */
const ACTION_TOOL = /^(tell_table|part_blocked|add_part|return_part|reassign_part|drop_part|revise_job|remember|forget|update_plan|load_tools|recall_topic|telegram_send|wake_quiet|calculate|present_files|search_chat|search_project|schedule_|watch_|scan_|portfolio_|watchlist_|worker_draft|worker_group_draft|order_draft)/
export const gathersData = (tool: string): boolean => !ACTION_TOOL.test(tool)

/** Defence-in-depth: only record paths that live inside the sandbox dirs (no traversal). */
function isSafeArtifactPath(p: string): boolean {
  return (p.startsWith('/home/libera/') || p.startsWith('/mnt/user-data/')) && !p.includes('..')
}

/** Data kind of a tool's artifact — drives the CODE-side freshness TTL in the manifest. */
function artifactKind(name: string, args: Record<string, unknown>): string {
  if (name === 'data_fetch') {
    const k = String(args.kind ?? '')
    if (k === 'history') return /^(1m|5m|15m|1h)$/.test(String(args.timeframe)) ? 'intraday' : 'history'
    if (k === 'fundamentals') return 'statements'
    if (k === 'news') return 'news'
    if (k === 'quote') return 'quote'
    return 'other'
  }
  if (name === 'web_fetch') return 'web'
  if (name === 'search_web') return 'serp'
  if (name === 'md_history') return 'history'
  if (name === 'md_quote') return 'quote'
  if (name === 'md_fundamentals') return 'fundamentals'
  if (name === 'md_technicals') return 'technicals'
  if (name.startsWith('get_') || name.startsWith('mp_') || /screener/.test(name)) return eodhdKind(name)
  return 'other'
}

/** Pull a data-file artifact out of a tool result, for the manifest (cross-message reuse). */
function artifactFromResult(name: string, args: Record<string, unknown>, output: unknown, now: number): ManifestEntry | null {
  if (!output || typeof output !== 'object') return null
  const o = output as Record<string, unknown>
  const kind = artifactKind(name, args)
  if (name === 'data_fetch' && o.ok && typeof o.file === 'string' && !/[/\\]/.test(o.file)) {
    const sym = typeof args.symbol === 'string' ? args.symbol : ''
    const tf = typeof args.timeframe === 'string' ? args.timeframe : ''
    const range = typeof args.from === 'string' ? ` ${args.from}..${typeof args.to === 'string' ? args.to : 'now'}` : ''
    const label = `${args.kind ?? 'data'} ${sym} ${tf}${range}`.replace(/\s+/g, ' ').trim()
    return { path: `/home/libera/${o.file}`, label, rows: typeof o.rows === 'number' ? o.rows : undefined, ts: now, kind }
  }
  // web_fetch persists the COMPLETE fetched document to a file — index it so later
  // messages reuse the saved copy instead of re-fetching the URL.
  if (name === 'web_fetch' && typeof o.full_document === 'string' && isSafeArtifactPath(o.full_document)) {
    const title = typeof o.title === 'string' && o.title ? o.title.slice(0, 80) : String(o.finalUrl ?? args.url ?? 'page')
    return { path: o.full_document, label: `full web document: ${title}`, ts: now, kind: 'web' }
  }
  if (typeof o.spilled_to_file === 'string' && isSafeArtifactPath(o.spilled_to_file)) {
    return { path: o.spilled_to_file, label: `${name} result (large; spilled to file)`, ts: now, kind }
  }
  return null
}

export function toInputItem(role: 'user' | 'assistant', text: string) {
  return {
    type: 'message',
    role,
    content: [{ type: role === 'assistant' ? 'output_text' : 'input_text', text }],
  }
}

function safeJson(raw: string): unknown {
  try {
    return raw ? JSON.parse(raw) : {}
  } catch {
    return raw
  }
}

// "Auto" mode: cheaply decide low (Fast) vs high (Expert) reasoning from the question
// itself — no classifier call, so it costs zero extra tokens. Long or analytical asks → high.
/**
 * Auto mode picks the reasoning effort. We bias to HIGH (quality) for ANYTHING
 * substantive, and only drop to LOW for genuinely trivial small-talk — a message
 * whose ENTIRE content is greetings / thanks / one-word acks. That keeps "selam"
 * cheap (the token win) while letting every real question actually think. A
 * keyword allowlist was too stingy: "MU hakkında ne düşünüyorsun" has no keyword
 * yet clearly deserves deep reasoning.
 */
function autoWantsExpert(text: string): boolean {
  const t = (text || '').trim().toLowerCase()
  if (!t) return false
  if (t.length > 64) return true // any real question → think
  // LOW only when the whole message is nothing but small-talk tokens.
  const trivial =
    /^((selam|merhaba|sa|slm|naber|nbr|hey|hi|hello|yo|günaydın|gunaydin|iyi günler|teşekkürler?|teşekkür ederim|tesekkurler?|sağ ?ol|sagol|thanks|thank you|thx|ok|okay|tamam|peki|eyvallah|görüşürüz|gorusuruz|evet|hayır|hayir)[\s!.,?😊🙏👍❤️🔥]*)+$/
  return !trivial.test(t)
}

export interface RunOptions {
  chatId: string
  userId: string
  history: ChatMessage[]
  userText: string
  liveSearch?: boolean
  attachments?: Attachment[]
  projectId?: string | null
  projectName?: string | null
  projectInstructions?: string | null
  /** Per-chat active Skill / MCP ids. undefined ⇒ use the user's default-on set. */
  skillIds?: string[] | null
  mcpIds?: string[] | null
  /** Model mode: fast (low reasoning, default) / expert (high) / heavy (high + sub-agents). */
  mode?: ChatMode | null
  /** Model id from the registry (shared/models.ts). Anything else falls back to the default. */
  model?: string | null
  /** Chat's Trading switch (admin): attach the trade-worker tools to this turn. */
  trading?: boolean
  /** Set for a scheduled-task EXECUTION: blocks task/telegram tools so it does the work. */
  taskRun?: boolean
  /** A worker called the AI back (callbacks.ts): it may only propose a change card for this worker. */
  callbackOf?: string
  /** An automation woke the AI in this chat (lib/wake.ts): its gates, and wake_quiet is attached. */
  wake?: WakeGate
  /** Override the per-run step budget (default MAX_STEPS). Tasks raise it for deep multi-stock analysis. */
  maxSteps?: number
  /** Compaction summary of the earlier (truncated) part of this conversation. */
  summary?: string | null
  /**
   * The agent this answer speaks as. Left out, it is worked out from the conversation (its agent, or the
   * main agent for a conversation from before agents); null = nobody (a temporary chat with no agent in it).
   */
  agent?: AgentPersona | null
  /** A temporary chat: what is known is used, nothing new is kept. */
  temp?: boolean
  /** No memory and no portfolio in the prompt (a temporary chat nobody was brought into). */
  bare?: boolean
  /** This run answers another agent's message. */
  nested?: boolean
  /**
   * What was said while this answer is being worked on (taken once each call): the user's own lines in a
   * conversation, the table's lines in a group chat. It is taken in between two steps, so the work goes on with it.
   */
  heard?: () => { text: string; attachments?: Attachment[] }[]
  /**
   * A turn of work at a table (table.ts): what the agent can do to the table while it works, and whether it
   * leads the job. `relays`: the turn passes on what OTHER agents found (the closing answer, a part built on
   * other parts) — what it says of their sources is their work, not a claim about its own tools.
   */
  table?: { turn: Turn; lead: boolean; relays?: boolean }
  /**
   * The user's own words this turn answers, when `userText` is not them (at a table the agent is told its
   * part in the table's words). What needs the user's explicit command is read from these.
   */
  gateText?: string
  /** The task in one line, for the note that keeps it in front of the agent while it works (default: `userText`). */
  taskLine?: string
  emit: (e: ChatStreamEvent) => void | Promise<void>
  signal?: AbortSignal
}

export interface RunContext {
  instructions: string
  baseTools: unknown[]
  /** Characters of the instructions that are memory / the compaction summary (the context meter splits by them). */
  memoryChars: number
  summaryChars: number
  /**
   * What is true only at this moment — the portfolio as the broker reports it now. It rides in the turn's own
   * note at the END of the input (buildNowNote), never in the instructions: a figure that changes from one
   * message to the next, sitting in the middle of the instructions, makes everything after it — the rest of the
   * instructions, every tool definition, the whole conversation — a prompt-cache miss on every new message
   * (xAI: "front-load static content", "any change to earlier messages breaks the cache"). Measured before
   * this was moved (2026-10-01…06, 141 turns): 14% of a turn's starting context came from the cache.
   */
  fresh: string
}

/**
 * Build the SHARED system prompt + base toolset for a turn (memory, project, skills,
 * portfolio, scheduling, telegram, sandbox, web_fetch, deepseek, the loadable-tools
 * catalog, and the full base tool set incl. user MCPs). Used by BOTH the normal loop AND
 * Heavy mode — so every Heavy agent is a byte-identical, FULL-capability peer.
 */
export async function buildRunContext(opts: RunOptions): Promise<RunContext> {
  const admin = (await getUserById(opts.userId))?.role === 'admin'
  const globalMem = opts.bare ? [] : await listMemory(opts.userId, 'global')
  const projectMem = opts.projectId ? await listMemory(opts.userId, 'project', opts.projectId) : []
  const chatMem = await listMemory(opts.userId, 'chat', opts.chatId)
  let instructions = buildSystemPrompt(globalMem)
  let memoryChars = renderMemory(globalMem).length
  if (opts.agent) {
    const own = projectMem.length ? renderMemory(projectMem) : ''
    instructions += personaInstructions(opts.agent, own, { temp: opts.temp, nested: opts.nested, auto: !!(opts.wake || opts.taskRun || opts.callbackOf) })
    memoryChars += own.length
  } else if (opts.temp) {
    instructions +=
      `\n\n# This is a temporary chat\nNobody's agent is in the room: answer from general knowledge and your tools. ` +
      `Nothing said here is kept — do not write to memory, do not set up routines or watchers.`
  } else if (opts.projectName) {
    instructions +=
      `\n\n# Project context\nThis chat belongs to the project **"${opts.projectName}"**. ` +
      "Call `search_project` to pull relevant prior discussion, decisions, tickers, or data from " +
      "the project's OTHER chats whenever it would help build on earlier work."
    if (opts.projectInstructions?.trim()) {
      instructions += `\nProject instructions from the user: ${opts.projectInstructions.trim()}`
    }
    if (projectMem.length) {
      instructions += `\nProject memory:\n${renderMemory(projectMem)}`
      memoryChars += renderMemory(projectMem).length
    }
  }
  if (chatMem.length) {
    instructions += `\n\n# This chat's memory\n${renderMemory(chatMem)}`
    memoryChars += renderMemory(chatMem).length
  }
  // User Skills: per-chat selection (opts.skillIds) if set, else the user's default-on set.
  const allSkills = await listSkills(opts.userId)
  const activeSkills =
    opts.skillIds != null ? allSkills.filter((s) => opts.skillIds!.includes(s.id)) : allSkills.filter((s) => s.enabled)
  if (activeSkills.length) {
    instructions +=
      `\n\n# Skills\nThe user enabled these reusable instruction modules — apply the relevant one(s):\n\n` +
      activeSkills.map((s) => `## ${s.name}\n${s.instructions}`).join('\n\n')
  }
  if (opts.summary?.trim()) {
    instructions +=
      `\n\n# Conversation so far (compacted)\nThe earlier part of this conversation was summarized to save context. ` +
      `Treat everything below as established context you already know; the messages after it continue from here. ` +
      `Don't re-introduce yourself or repeat this back.\n\n${opts.summary.trim()}`
  }
  // The portfolio as it really is: live from the connected broker accounts, plus what is recorded by hand.
  const pf = opts.bare ? null : await portfolioLive(opts.userId).catch(() => null)
  let fresh = ''
  if (pf?.holdings.length) {
    const acct = new Map(pf.accounts.map((a) => [a.id, a]))
    const usd = (n: number | null | undefined) => (n == null ? '?' : `$${n.toFixed(2)}`)
    fresh =
      `# The user's portfolio (current holdings${pf.live ? ', read live from the broker' : ''})\n` +
      (pf.accounts.length > 1 || pf.live
        ? pf.accounts
            .map((a) => `Account "${a.name}"${a.mask ? ` ••${a.mask.slice(-4)}` : ''}: value ${usd(a.value)}${a.cash != null ? `, cash ${usd(a.cash)}` : ''}${a.buyingPower != null ? `, buying power ${usd(a.buyingPower)}` : ''}${a.live ? (a.tradable ? ' — orders and workers can trade it' : ' — read-only (no orders from here)') : ' — recorded by hand'}`)
            .join('\n') + '\n'
        : '') +
      pf.holdings
        .map(
          (h) =>
            `- ${h.code}: ${h.quantity} @ ${usd(h.avgCost)} avg` +
            (h.parts.length > 1 || pf.accounts.length > 1 ? ` (${h.parts.map((x) => `${x.quantity} in ${acct.get(x.account)?.name ?? x.account}`).join(', ')})` : '') +
            (h.stopLoss ? `, SL $${h.stopLoss}` : '') +
            (h.takeProfit ? `, TP $${h.takeProfit}` : ''),
        )
        .join('\n') +
      (pf.live
        ? `\nThese come from the broker itself — never edit them: portfolio_buy / portfolio_sell / portfolio_set_position only RECORD ` +
          `holdings the user keeps somewhere else (another broker, not connected here). Stop-loss / take-profit NOTES on any holding: ` +
          `portfolio_set_levels (a note, not an order). `
        : `\nRecord trades with portfolio_buy / portfolio_sell, edit holdings with ` +
          `portfolio_set_position / portfolio_remove_position, and set stop-loss / take-profit with portfolio_set_levels. `) +
      `Fetch live prices to compute current value, P&L, weights, and to check whether any stop/target levels are near or breached.`
  }
  // The user's notes on stocks ride with the portfolio, after the cached prefix — brought up to date first with what
  // happened (a position closed, a date passed), so an ended stance is never read as current (../lib/notes).
  const notes = opts.bare ? [] : await settleNotes(opts.userId, pf).catch(() => [])
  const noted = notesText(notes, pf)
  if (noted) fresh = fresh ? `${fresh}\n\n${noted}` : noted

  instructions +=
    `\n\n# Scheduling — wake yourself later, reports, reminders\n` +
    `With \`schedule_create\` / \`schedule_list\` / \`schedule_update\` / \`schedule_delete\` you ` +
    `schedule work on ANY timing, from seconds to years: "in 90s", a list of exact moments (seconds allowed), every N ` +
    `seconds / minutes / hours (optionally only during the US session), several times a day, weekdays, monthly (the 1st Friday = ` +
    `NFP), quarterly, yearly, each NYSE session's open / close ± minutes (holidays and 13:00 early closes handled), or cron.\n` +
    `- where "this_chat" (default): at each run you wake up IN THIS conversation, with all of it as your context, and answer ` +
    `here — for follow-ups of what you discussed (re-check a level at the open, a pre-market look Monday 09:25, again after the ` +
    `Fed). When you tell the user you will check something later, SCHEDULE it (say when) — never just promise. ` +
    `When they ask for a reminder or an alarm, set exactly that and say so in a line: do not rewrite their other routines or write to memory around it unless they asked. ` +
    `A run's instructions are read when it runs, maybe months later: say what to look at and why, never today's figures — the holdings, prices, levels and the user's notes reach it as they are then.\n` +
    `- "new_chat": a standalone report each run (a morning brief, a weekly wrap). action "remind": a plain reminder, no AI run.\n` +
    `- notify "auto" lets you decide each run whether it is worth a Telegram message (best for frequent checks); a run that ` +
    `finds nothing ends quietly.\n` +
    `- An AI run needs ≥ 60 s between runs (a reminder ≥ 10 s).` +
    (admin ? ` To catch a price / zone / % move / indicator level THE MOMENT it trades, set a watcher instead (load_tools(["watching"])); to screen the market on a schedule, a scan.` : '') +
    `\n` +
    `**${zoneRule(await userZone(opts.userId))}**`

  const tg = await getTelegramConfig(opts.userId)
  if (tg.token && tg.chatId) {
    instructions +=
      `\n\n# Telegram\nThe user has connected their Telegram. Use the \`telegram_send\` tool to message ` +
      `them there when they ask to be notified/pinged, or to push an alert, price/portfolio summary, ` +
      `or reminder. Send plain text (no Markdown).`
  }

  if (env.SANDBOX_ENABLED) {
    instructions +=
      `\n\n# Your Linux sandbox — a FULL compute environment, and your default way of working with data\n` +
      `This chat owns a persistent, isolated Linux machine. **THE PRIME DIRECTIVE: never READ big data — write CODE that runs on it.** ` +
      `Raw data does not belong in this conversation: it belongs in a FILE, processed by a program, with only the RESULT printed. ` +
      `Reading a large file chunk-by-chunk into context to "analyze" it by eye is the #1 failure mode here — one \`run_python\` ` +
      `with pandas answers in a single step what twenty \`read_file\` pages cannot.\n` +
      `**What the machine really has (use all of it):**\n` +
      `- \`run_python\` — Python 3.12 with pandas, numpy, scipy, pyarrow, matplotlib, reportlab, pdfplumber and more.\n` +
      `- \`run_bash\` — the whole toolbox: gcc/g++/make (write and compile C/C++ when speed matters), node + npm, git, grep/awk/jq, ` +
      `pdflatex + texlive, libreoffice, poppler/tesseract OCR, pandoc. Not a Python-only box — use whatever language fits.\n` +
      `- **Network via a fail-closed allowlist proxy**: \`pip install --user <pkg>\` and \`npm install <pkg>\` WORK (PyPI/npm are ` +
      `allowlisted), and code can call the EODHD API. Any other host is refused — for web content use \`web_fetch\`, which saves ` +
      `the full document to a file for you.\n` +
      `- **The filesystem PERSISTS across turns**: /home/libera (your cwd — scratch, data, installed packages), ` +
      `/mnt/user-data/uploads (the user's files, read-only), /mnt/user-data/outputs (write deliverables here, then \`present_files\`). ` +
      `Long job? Pass \`timeout_seconds\` (up to 600) instead of letting it get killed; save intermediate results to files so a ` +
      `follow-up run continues instead of restarting.\n` +
      (agentBindingOf(opts.chatId, opts.agent?.id)
        ? `- **Your own folder: \`${AGENT_MOUNT}\`** — yours in EVERY conversation you have, and never cleared. Keep there what you will want again: datasets you built, notes, scripts, models. ` +
          `The files of your earlier conversations are readable (read-only) under \`${CHATS_MOUNT}/<id>/outputs\` and \`${CHATS_MOUNT}/<id>/home\`; \`${AGENT_MOUNT}/_chats.md\` lists them. ` +
          `Before fetching or building something again, look whether you already have it. /home/libera is this conversation's scratch: what is left untouched there for a long time is cleared.\n`
        : '') +
      `**The data workflow:**\n` +
      `1. \`data_fetch\` pulls EODHD datasets straight to a file — including BULK, comma-separated tickers in ONE call ` +
      `("AAPL,MSFT,NVDA,AMD" → one combined CSV). Full statements, long/intraday histories, multi-ticker pulls: always this path.\n` +
      `2. \`run_python\` computes over the files and prints ONLY the result you need (a ranking, a stat line, a table).\n` +
      `3. Deliverables (PDF/chart/model) get BUILT here and handed over with \`present_files\`.\n` +
      `**Reuse is decided FOR you:** every step you are shown the data files already on disk with a COMPUTED verdict — ` +
      `✅ FRESH (reuse the file; re-fetching is a wasted call) or ⚠️ STALE (refresh before relying on it). Follow the verdict; ` +
      `don't re-derive it. Search results and fetched pages are also served from a research cache automatically — a repeated ` +
      `fetch of the same thing costs nothing but also TELLS you it was a repeat.\n` +
      `**Auto-spill / auto-save:** any oversized tool result, stdout, or fetched document is saved IN FULL to a file and you get ` +
      `its path (\`spilled_to_file\` / \`full_document\` / a note in stdout). The data is NEVER lost. When you see a path: do not ` +
      `re-run the call and do not page through the whole file — run code on it (\`run_python\`, or \`run_bash\` grep) and print the answer.\n` +
      `**Worked example (fear-selling screen):** screener → ONE \`data_fetch(kind:'history', symbol:'A,B,C,…')\` → ONE \`run_python\` ` +
      `computing drawdown/RSI/volume-spike per name and printing the ranked table. For a single quick number the \`md_*\` tools ` +
      `are still fastest — the sandbox is for everything where computation beats eyeballing.`
  }

  if (env.WEB_FETCH_ENABLED) {
    instructions +=
      `\n\n# Reading a specific page (web_fetch) — a CORE tool, not a last resort\n\`web_fetch\` pulls the ACTUAL ` +
      `content of a URL (news article, company IR/press page, SEC filing, **PDF/Office docs like 10-Ks/earnings decks**, ` +
      `anything \`web_search\`/\`x_search\` surfaced or the user linked). search finds/summarizes; web_fetch reads the real ` +
      `thing. **Use it actively:** whenever your answer leans on WHY something happened, a catalyst, a guidance/earnings ` +
      `number, or any claim you'd otherwise be guessing from a headline, OPEN the primary source and read it — a search ` +
      `snippet is a teaser, the real answer is in the body. When a search turns up a source that actually matters, fetch ` +
      `it; don't reason off the snippet alone. **Almost always pass \`extract:"<exactly what you need>"\`** (the metric, the ` +
      `reason for the move) — you get a focused distilled answer instead of the whole page; it's both cheaper (a full page ` +
      `re-enters context on EVERY later step) AND more accurate. Omit extract ONLY when you must read the whole document. ` +
      `Ads are stripped; if the result is near-empty or \`antiAdblockSuspected\`, retry once with \`blockAds:false\`. Keep ` +
      `\`md_*\`/EODHD for hard numbers.` +
      (options.searchWeb
        ? `\n\nThere's also \`search_web\` (query → a clean list of {title, url, snippet}). Use it to DISCOVER sources, ` +
          `then \`web_fetch\` the best 1–3 to actually READ them — don't stop at the snippet when the real explanation is one fetch away.`
        : '')
  }

  if (hasDeepSeek) {
    instructions +=
      `\n\n# Second opinion & debate — ask_deepseek\nYou can consult **DeepSeek** (a DIFFERENT AI) via the \`ask_deepseek\` tool — for a genuine second opinion, or to truly DEBATE a view. Always pass your OWN current analysis in \`context\` so it engages with your actual reasoning, and pick \`mode\`: second_opinion (default), debate, or critique.\n` +
      `**A single call is a second opinion — NOT a debate.** When the user says "tartış" / asks you to debate, argue, or stress-test a view, run a REAL multi-round exchange: call \`ask_deepseek(mode:'debate')\`; when it replies, do NOT wrap up yet — take its strongest point, push back, and CALL \`ask_deepseek\` AGAIN, passing the running exchange (your claim → DeepSeek's reply → your rebuttal) in \`context\`. Go 2–3 rounds, until you genuinely converge or reach a clear, well-understood disagreement. ONLY THEN synthesize: where you and DeepSeek ended up agreeing vs differing, and your combined view.\n` +
      `**Never make up what DeepSeek would say — actually call the tool, every round.**`
  }

  // A/B cost toggle: AB_LEGACY=1 restores the old firehose (no md_* tools, no MCP
  // allowlist) so the two configs can be measured head-to-head. Default = the cheap path.
  const legacy = process.env.AB_LEGACY === '1'
  // baseTools = the always-on set: everyday md_* + calculate + web tools + memory/search.
  // The long-tail (EODHD MCP) and rarely-used action groups (portfolio/scheduling/telegram)
  // are EXCLUDED here and loaded lazily via load_tools, so a simple turn stays small.
  const baseTools: unknown[] = (legacy
    ? localFunctionTools.filter((t) => !MARKET_TOOL_NAMES.has((t as { name: string }).name))
    : [...localFunctionTools]
  )
    .filter((t) => hasDeepSeek || (t as { name: string }).name !== 'ask_deepseek')
    .filter((t) => !LAZY_LOCAL_NAMES.has((t as { name: string }).name))
    // A temporary chat keeps nothing: the memory tools are not even offered there.
    .filter((t) => !opts.temp || !['remember', 'forget'].includes((t as { name: string }).name))
  baseTools.push(loadToolsTool)
  // Alarms, reminders and routines are asked for all the time: their tools are at hand from the start, not one load_tools
  // step away (a scheduled report does its work instead of scheduling more, and a temporary chat keeps nothing).
  const schedulingAtHand = !opts.taskRun && !opts.temp
  if (schedulingAtHand) baseTools.push(...scheduleToolSchemas)
  // One of several agents: it may write to the others. Topics of the shared memory are read on demand.
  if (opts.agent?.team.length && !opts.nested && !opts.temp) baseTools.push(messageAgentTool)
  // …and, when the user asks, set the team up: rename or re-describe an agent, or make a new one.
  if (opts.agent && !opts.nested && !opts.temp) baseTools.push(updateAgentTool, createAgentTool)
  if ([...globalMem, ...projectMem].some((m) => m.kind === 'topic' && !m.off)) baseTools.push(recallTopicTool)
  // Working a part at a table: it may speak to the table and say it is blocked; the job's lead may change the plan.
  if (opts.table) baseTools.push(...tableTools(opts.table.lead))
  if (opts.liveSearch !== false) baseTools.push(webSearchTool(), xSearchTool())
  // A watcher / scan card's "Edit in chat" names its id: its tools come along.
  if (admin && /\b(?:wt|sc)_[A-Za-z0-9_-]{6,}/.test(opts.userText)) preloadGroups(laneOf(opts), ['watching'])
  // A report may end itself once its job is over (its prompt says when): of the scheduling tools it gets that one alone.
  if (opts.taskRun) baseTools.push(scheduleToolSchemas.find((t) => t.name === 'schedule_delete')!)
  // A wakeup starts with its scheduling tools, its watchers (admin) and Telegram when it decides about messaging itself.
  if (opts.wake) {
    baseTools.push(wakeQuietSchema)
    preloadGroups(opts.chatId, [...(admin ? ['watching'] : []), ...(opts.wake.aiNotifies ? ['telegram'] : [])])
  }
  // Catalog so the model KNOWS every capability and how to get it (stays fully capable —
  // it just loads the details on demand instead of carrying them every turn).
  instructions +=
    `\n\n# Loadable tools (keep context lean)\nYour everyday tools — \`md_quote\`/\`md_history\`/\`md_fundamentals\`/\`md_technicals\`/\`md_search\`, \`calculate\`, \`web_fetch\`, web/X search, \`remember\`/\`forget\`, \`search_chat\` (search THIS chat's earlier messages — use it to recall detail from earlier in a long conversation, even after older turns were compacted out of context), \`search_project\`${hasDeepSeek ? ', `ask_deepseek`' : ''} — are ALWAYS available; use them directly.\n` +
    `These extra groups are NOT loaded by default to save context — call \`load_tools([...])\` with the group name FIRST when a task needs one (they become callable on your next step):\n` +
    loadableCatalogText(admin, schedulingAtHand ? ['scheduling'] : []) +
    `\nLoad only what the task needs; don't load anything for a simple chat or everyday quote/news.`
  // The user's own MCP servers: this chat's selection (opts.mcpIds) if set, else the ones switched on —
  // each with the token it needs today (a sign-in that ran out leaves its server out of this run).
  if (!opts.bare)
    for (const s of await connectorsForRun(opts.userId, opts.mcpIds)) {
      baseTools.push({
        type: 'mcp' as const,
        server_label: s.label.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 40) || 'mcp',
        server_url: s.url,
        ...(s.description ? { server_description: s.description } : {}),
        ...(s.allowedTools.length ? { allowed_tools: s.allowedTools } : {}),
        ...(s.authorization ? { authorization: s.authorization } : {}),
      })
    }
  // Warm the EODHD local-tool schema cache (one tools/list to the MCP server per server
  // lifetime) so the per-step sync tool assembly has them ready when eodhd is loaded.
  await getEodhdFunctionTools()
  return { instructions, baseTools, memoryChars, summaryChars: opts.summary?.trim().length ?? 0, fresh }
}

/** Append this chat's lazily-loaded tools (local EODHD long-tail + loaded local groups) to a base set. */
/**
 * The lane one agent's requests travel in: the conversation — or, at a table, THIS agent in the conversation.
 * Two things are kept by lane. The model's prompt cache: several agents answer in one conversation at a table,
 * each with instructions of its own, and under one shared key they push each other's cached prompt out (measured
 * 2026-10-05 on a five-agent job: 67% of the input came from the cache, where one agent alone gets ~97%).
 * And the tool groups an agent loaded: loaded for the whole conversation, one agent's `load_tools` changed the
 * tool list of the others in the middle of their turns — which also throws their cached prompt away.
 */
export const laneOf = (o: { chatId: string; table?: unknown; agent?: { id: string } | null }): string => (o.table && o.agent ? `${o.chatId}:${o.agent.id}` : o.chatId)

export function withLazyTools(baseTools: unknown[], chatId?: string): unknown[] {
  // What a chat loads joins the END of the list, in the order it was loaded: the provider's cache reads a request from
  // its start, so a group put in front of tools that were already there makes it read all of them again (on
  // 2026-10-08 the scheduling group went in front of EODHD's ~50 000 characters). EODHD runs through OUR local client
  // (so every response passes the output guard); if its schemas are not ready yet it adds nothing and md_* still work.
  const have = new Set(baseTools.map((t) => (t as { name?: string }).name))
  const extra: unknown[] = []
  for (const g of loadedGroups(chatId))
    for (const t of g === 'eodhd' ? eodhdFunctionToolsCached() : lazyGroupTools(g)) {
      const name = (t as { name?: string }).name
      if (have.has(name)) continue // (already in the list: the scheduling tools are there from the start)
      have.add(name)
      extra.push(t)
    }
  return extra.length ? [...baseTools, ...extra] : baseTools
}

/** On a typed turn: this chat's active schedules, so the AI knows what already wakes it here (and doesn't double them). */
async function chatSchedulesNote(opts: RunOptions): Promise<string | undefined> {
  if (opts.wake || opts.taskRun) return undefined
  const tasks = (await listChatTasks(opts.userId, opts.chatId).catch(() => [])).filter((t) => t.enabled && !t.doneAt)
  if (!tasks.length) return undefined
  const when = (ms: number | null) => (ms ? `${epochToLocal(ms, 'America/New_York').slice(5, 16)} ET` : '—')
  return (
    `[Scheduled in this chat: ${tasks.map((t) => `“${t.title}” (${t.id}) — ${t.scheduleText}, next ${when(t.nextRunAt)}${t.createdBy === 'ai' ? ', made by you' : ''}`).join('; ')}. ` +
    `Change them with schedule_update / schedule_delete.]`
  )
}

/** The sandbox of an agent's conversation: the agent's own folder, and its earlier conversations' files (newest first, those that have any). */
async function bindAgent(userId: string, chatId: string, agentId: string): Promise<void> {
  const agent = await getAgent(userId, agentId)
  if (!agent) return
  const chats = await listAgentChats(userId, agent)
  await bindAgentSandbox(chatId, agentId, chats.filter((c) => c.id !== chatId).sort((x, y) => y.updatedAt - x.updatedAt).slice(0, 60).map((c) => ({ id: c.id, title: c.title, at: c.updatedAt })))
}

/**
 * Auto picks the effort from the line — but only until the conversation has thought: after that, small talk
 * stays at the level the conversation already runs at (changing it would throw the prompt cache away twice,
 * once going down and once coming back).
 */
export function stickyEffort(mode: ChatMode, userText: string, history: ChatMessage[], agentId?: string): ReasoningEffort {
  const picked = effortForMode(mode, userText)
  if (mode !== 'auto' || picked !== 'none') return picked
  for (let i = history.length - 1; i >= 0; i--) {
    const m = history[i]
    if (m.role !== 'assistant' || !m.meta?.reasoningEffort) continue
    if (agentId && m.meta.agent && m.meta.agent.id !== agentId) continue
    return m.meta.reasoningEffort === 'high' ? 'high' : picked
  }
  return picked
}

export function effortForMode(mode: ChatMode, userText: string): ReasoningEffort {
  // Auto + pure small-talk → 'none' (grok-4.3's documented zero-reasoning level; on a
  // model without it, clampEffort raises it to the model's floor). Everything real thinks.
  return mode === 'fast' ? 'low' : mode === 'auto' ? (autoWantsExpert(userText) ? 'high' : 'none') : 'high'
}

/**
 * The agentic loop for Fast / Auto / Expert. HEAVY mode is delegated to runHeavyMode —
 * a server-orchestrated fan-out of N full-capability agents + a synthesizer (the real
 * Grok-Heavy "study group" model), not a single inline loop.
 */
export async function runConversation(opts: RunOptions): Promise<ChatMessage> {
  // Auto, on a line the person wrote: how hard this turn thinks is read from the message itself (./depth) — asked now,
  // so the answer is in by the time the context is built. Small talk needs no asking; other turns keep their own rule.
  const typedAuto = (opts.mode ?? 'auto') === 'auto' && !opts.table && !opts.wake && !opts.taskRun && !opts.callbackOf && !opts.nested
  const depthAsk =
    typedAuto && autoWantsExpert(opts.userText)
      ? judgeDepth({ userText: opts.userText, before: [...opts.history].reverse().find((m) => m.role === 'assistant' && m.content?.trim())?.content, files: opts.attachments?.length })
      : null
  // What it answers, kept as soon as it is in: QUICK while the first step has neither said nor called anything stops
  // that step (or the step has not begun yet), and the turn goes light from there (see takeQuick, in the loop).
  const depthNow = { quick: false, firstOpen: true, firstStep: null as AbortController | null, said: null as Depth | null }
  void depthAsk?.then((d) => {
    depthNow.said = d
    const now = !d.deep && depthNow.firstOpen
    console.log(`[depth] chat=${opts.chatId} ${d.deep ? 'DEEP' : 'QUICK'} ${d.ms}ms — ${d.why}${d.deep ? '' : now ? ' → the turn goes light' : ' (first step already answering: kept)'}`)
    if (!now) return
    depthNow.quick = true
    depthNow.firstStep?.abort()
  })
  // Every answer is some agent's: named by the caller, or the one this conversation belongs to.
  if (opts.agent === undefined) {
    const who = await personaForChat(opts.userId, opts.chatId).catch(() => null)
    opts = { ...opts, agent: who?.persona ?? null, temp: opts.temp ?? who?.place.temp }
  }
  if (opts.agent) opts = { ...opts, projectId: opts.agent.id, projectName: opts.agent.name }
  const mode: ChatMode = opts.mode ?? 'auto'
  if (mode === 'heavy') {
    const { runHeavyMode } = await import('./heavy') // dynamic → avoids an import cycle
    return runHeavyMode(opts)
  }
  // The model is a per-chat choice from the two-model registry (grok-4.3 / grok-4.6);
  // it drives the compaction threshold, effort clamping, and what we bill/report.
  // (a conversation's own choice first, then the model the person chose for their agents; else — or when that one is no longer offered — the newest)
  const settings = await getSettings(opts.userId).catch(() => null)
  const model: ModelSpec = resolveModel(opts.model ?? settings?.model)
  const compactAt = compactAtTokens(model)
  const lane = laneOf(opts)
  // An agent's conversation works in more than its own folder: the agent's kept folder and the files of its earlier conversations.
  if (opts.agent && !opts.temp) await bindAgent(opts.userId, opts.chatId, opts.agent.id).catch(() => undefined)
  const ctxBuilt = await buildRunContext(opts)
  const { baseTools } = ctxBuilt
  let { instructions } = ctxBuilt
  // Trade-worker tools ride ONLY on a Trading turn (switch on, or an explicit worker command) —
  // never in the base prompt or the load_tools catalog, so the model cannot pull them in itself.
  const trading = await tradingTurnFor({ userId: opts.userId, userText: opts.gateText ?? opts.userText, chatTrading: !!opts.trading, taskRun: opts.taskRun })
  // Layered: what is the same for every agent and conversation stays the instructions; this agent's own part (date, memory,
  // who it is, its table, team and routines — and what a trading turn adds) opens the conversation instead. See ./layers.
  const layers = settings?.promptLayout === 'layered' ? layerInstructions(instructions, tradingInstructions(trading)) : null
  const standing = layers ? standingItem(layers.own) : null
  if (layers) instructions = layers.fixed
  else instructions += tradingInstructions(trading)
  // The effort level sits in FRONT of everything the provider caches for a conversation: a turn at another level
  // reads the whole conversation again. That costs seconds; thinking hard about an alarm costs minutes — so in Auto a
  // request the person wrote goes as deep as the message asks (./depth). It is not waited for: the newest model takes
  // 7–17 s to say even that (measured 2026-10-08), so the turn starts as real work at once, and when the answer comes
  // back QUICK while the first step is still only thinking, that step is stopped and taken again lightly (below).
  // Small talk keeps the conversation's level (a "thanks" is not worth reading it all again), and so do the turns
  // nobody typed. Work at a table is always real work.
  let reasoningEffort: ReasoningEffort = opts.table
    ? effortForMode(mode === 'auto' ? 'expert' : mode, opts.userText)
    : depthAsk
      ? 'high'
      : stickyEffort(mode, opts.userText, opts.history, opts.agent?.id)
  // Rebuilt each step so a mid-turn load_tools takes effect on the next step.
  // Deep runs (expert / scheduled tasks) get the sub-agent tools so the model can DECOMPOSE a big
  // multi-entity job — one worker per entity writing its complete section — instead of doing all of
  // it thin in one loop (the real watchlist run had NO way to spawn agents, so it ran everything
  // inline and went shallow + out of budget). Fast/auto stays lean without them.
  let wantsAgents = reasoningEffort === 'high' || !!opts.taskRun
  const buildTools = (): unknown[] => {
    if (standing) {
      // Layered: the list is kept in an order in which nothing that differs between agents, and nothing that is loaded
      // later, stands in front of what all of them share — so a tool that joins the list costs only what comes after it.
      const leadOnly = (t: unknown) => LEAD_TOOL_NAMES.has((t as { name?: string }).name ?? '')
      return withLazyTools(
        [
          ...baseTools.filter((t) => !leadOnly(t)),
          ...(wantsAgents ? subagentTools : []),
          ...baseTools.filter(leadOnly),
          ...(trading.on ? brokerWorded([...workerToolSchemas, ...orderToolSchemas], trading.userId) : []),
        ],
        lane,
      )
    }
    // (what is fixed for the whole turn first, what a step may load last — see withLazyTools)
    return withLazyTools(
      [...baseTools, ...(trading.on ? brokerWorded([...workerToolSchemas, ...orderToolSchemas], trading.userId) : []), ...(wantsAgents ? subagentTools : [])],
      lane,
    )
  }

  // Layered, all agents of a conversation send the same front: they travel under ONE cache key, so that what the first of
  // them made the provider read is there for the others (measured: both branches stay cached under one key).
  const cacheLane = standing ? opts.chatId : lane
  const input: unknown[] = standing ? [standing] : []
  // What was looked up for an earlier answer stands in front of that answer (../lib/turn-research): the next question
  // builds on it instead of fetching and working it all out again. A turn's research goes before the first answer
  // written after the turn began (a stopped turn's answer is saved under another id, so the time is what ties them).
  const keepsResearch = !opts.table && !opts.nested && !!opts.chatId
  const oldest = opts.history[0]?.createdAt
  const research = keepsResearch && oldest != null ? await listTurnResearch(opts.chatId, oldest).catch(() => []) : []
  let r = 0
  for (const m of opts.history) {
    if (m.role === 'user' || m.role === 'assistant') {
      if (m.role === 'assistant')
        for (; r < research.length && research[r].startedAt <= m.createdAt; r++) input.push(toInputItem('user', researchNote(research[r])))
      if (m.content?.trim()) input.push(toInputItem(m.role, m.content))
    }
  }
  // (the moment, this conversation's schedules, and the portfolio as it stands now: after the cached prefix)
  input.push(buildNowNote([await chatSchedulesNote(opts), ctxBuilt.fresh].filter(Boolean).join('\n\n') || undefined, await userZone(opts.userId)))
  input.push(buildUserContent(opts.userText, opts.attachments))
  // What this turn sends, part by part (characters) — the measured prompt size is split by these shares.
  const sentChars = {
    system: Math.max(0, instructions.length - ctxBuilt.memoryChars - ctxBuilt.summaryChars),
    memory: ctxBuilt.memoryChars,
    tools: JSON.stringify(buildTools()).length,
    conversation: ctxBuilt.summaryChars + JSON.stringify(input).length,
  }
  let firstInput = 0 // the prompt tokens xAI reports for this turn's first request = the context the turn starts with

  const messageId = nanoid()
  await opts.emit({ type: 'start', messageId, chatId: opts.chatId, ...(opts.agent ? { agent: { id: opts.agent.id, name: opts.agent.name } } : {}) })

  let fullText = ''
  let reasoningText = ''
  const turnStartedAt = Date.now()
  const turnResearch: ResearchEntry[] = []
  let firstTokenAt = 0
  const allCitations: Citation[] = []
  const seenCites = new Set<string>()
  const toolEvents: ToolEvent[] = []
  // Chronological interleave (reasoning blocks + tool slices) for the timeline.
  const segments: ActivitySegment[] = []
  const pushReasoningSeg = (delta: string) => {
    const last = segments[segments.length - 1]
    if (last && last.kind === 'reasoning') last.text += delta
    else segments.push({ kind: 'reasoning', text: delta })
  }
  // Wrapped emit handed to sub-agents: a spawned agent's streamed tool activity is folded
  // into THIS message's toolEvents + segments (tagged with agentId) so it both interleaves
  // live AND persists for reload — then forwarded to the client like any other event.
  const recordSubAgentEmit = (e: ChatStreamEvent) => {
    if (e.type === 'tool' && e.event.agentId) {
      // A sub-agent's tools (web_fetch / x_search / …) count as ACTUALLY run for the grounding gate —
      // otherwise decomposing the research into workers makes the lead's "web_fetch ile okudum" read
      // as fabrication (the child ran it, not the root) and the gate wrongly bounces the answer.
      if (e.event.name && e.event.status !== 'error') calledTools.add(e.event.name)
      const i = toolEvents.findIndex((t) => t.id === e.event.id)
      if (i >= 0) toolEvents[i] = e.event
      else {
        toolEvents.push(e.event)
        segments.push({ kind: 'tool', eventId: e.event.id })
      }
    }
    return opts.emit(e)
  }
  const usage = { input: 0, output: 0, cached: 0, costUsd: 0 }
  // Memoizes identical read-only market-tool calls across the whole agentic turn.
  const turnCache = new Map<string, Awaited<ReturnType<typeof executeLocalTool>>>()
  // Shared across every sub-agent this turn: spawn counter (cap + cache seq) + usage roll-up.
  const agentBudget = { spawned: 0, usage: { input: 0, output: 0, cached: 0, costUsd: 0 } }
  // Shared per-turn single-flight guard so parallel sub-agents (or the root) can't double-fire
  // the same world-changing action (buy/sell, telegram, task create/edit) — see executeLocalTool.
  const mutationGuard = new Map<string, ReturnType<typeof executeLocalTool>>()
  // Per-turn circuit breaker state (identical failing call → refused after 3 attempts).
  const failCounts = new Map<string, number>()
  // Long-term memory takes at most two writes an answer (shared with sub-agents).
  const memoryBudget = { left: 2 }
  const notesBudget = { left: 6 }
  // Working memory (re-anchored every step): the model's plan + the data files this chat already
  // holds. `planState` is THIS turn's todo; `priorData` is the persistent cross-message manifest
  // (so a later message reuses earlier files instead of re-fetching); `turnArtifacts` are files
  // created this turn. See buildWorkingMemoryNote.
  const planState: { items: PlanItem[] } = { items: [] }
  const priorData = opts.chatId ? await readManifest(opts.chatId) : []
  const turnArtifacts: ManifestEntry[] = []
  // Compact log of recent tool calls (name + key arg) → shown in the re-anchor so the model can
  // SEE it's about to repeat a search it already ran (the #1 budget-waster on the real run).
  const recentCalls: string[] = []
  // Every tool name ACTUALLY executed this turn (local function calls + xAI server tools like
  // web_search/x_search). The grounding gate checks the final answer's claims against this.
  const calledTools = new Set<string>()
  // FULL deduped list of search queries run this chat — surfaced every step so the model can SEE
  // it's about to re-run a search it already did (the real run fired 60 web_searches, 30 of them
  // verbatim duplicates; recentCalls only shows the last ~10 so the dupes slipped through).
  const searchLog: string[] = []
  const logSearch = (q: string) => {
    const s = q.trim().slice(0, 140)
    if (s && !searchLog.some((x) => x.toLowerCase() === s.toLowerCase())) searchLog.push(s)
  }

  // One-shot view of the STATIC prefix re-sent (then cached) every step — surfaces
  // tool-schema bloat (the biggest fixed cost) and the instructions size.
  const tools0 = buildTools()
  const toolsKChars = Math.round(JSON.stringify(tools0).length / 1000)
  console.log(
    `[ctx] chat=${opts.chatId} tools=${tools0.length} (${toolsKChars}k) instr=${Math.round(instructions.length / 1000)}k layout=${standing ? `layered(own ${Math.round((layers?.own.length ?? 0) / 1000)}k)` : 'classic'} eodhd=${isEodhdLoaded(lane) ? 'on' : 'lazy'} trading=${trading.on ? trading.reason : 'off'}`,
  )

  let stepsUsed = 0
  const maxSteps = Math.max(1, opts.maxSteps ?? MAX_STEPS)
  // Budget = a SAFETY BELT, not the finish line. We do NOT raise the floor (convergence + no-repeat
  // keep normal tasks well under it). But a genuinely large multi-part plan needs room to actually
  // finish the deliverable, so on a deep run we raise the ceiling in proportion to the plan size —
  // capped — and only once the model has laid out a real plan. The convergence gate stops it the
  // moment the plan is done, so this ceiling is rarely approached.
  let effectiveMaxSteps = maxSteps
  const bumpBudget = () => {
    if (deepSynth && planState.items.length > 5) {
      effectiveMaxSteps = Math.min(BUDGET_CAP, Math.max(maxSteps, planState.items.length * 6))
    }
  }
  // Forced final-synthesis (deep runs only): once the model has gathered its data and is
  // about to answer, make it do ONE dedicated "think it all through" turn FIRST. Its
  // premature draft is suppressed; only the synthesis turn's answer reaches the user — so
  // there's always a real connect-the-dots reasoning pass before the final answer.
  let toolCallsMade = false
  let finalPhase = false
  // Answer text already streamed to the client since the last discard. Dropping a draft
  // server-side must also clear it on screen, or the rewrite is shown stacked under it.
  let streamedDraft = false
  // The short thing an agent says before it goes to work ("on it") — kept as the answer's opening line.
  let ackText = ''
  const discardDraft = (reason: 'final' | 'revise') => {
    if (reason === 'final' && !ackText && fullText.trim() && fullText.trim().length <= 280) ackText = fullText.trim()
    fullText = ''
    if (streamedDraft) void opts.emit({ type: 'text_reset', reason })
    streamedDraft = false
  }
  let nudgesUsed = 0 // how many times we pushed the model back to finish its plan (bounded)
  let announcedOnly = false // the reply was only the "on it" sentence once already (see SAID IT WAS ON IT)
  let groundingRetries = 0 // how many times the grounding gate sent a fabricated answer back (bounded)
  // One corrective rewrite is enough; every retry re-runs the whole answer (time + cost).
  const GROUNDING_CAP = Math.max(0, Number(process.env.AI_GROUNDING_RETRIES ?? 1))
  let lastInputTokens = 0 // input tokens of the previous request → drives proactive compaction
  let deepSynth = reasoningEffort === 'high' || !!opts.taskRun
  // How deep, answered while the first step thinks (depthNow, above). QUICK in time: the turn is taken at the low level,
  // without the research machinery (sub-agents, the plan gate, the forced synthesis). Arriving later, or DEEP, it changes nothing.
  const takeQuick = () => {
    depthNow.quick = false
    reasoningEffort = 'low'
    wantsAgents = !!opts.taskRun
    deepSynth = !!opts.taskRun
  }
  // The model stopped by itself (it was not the step budget that ended the loop).
  let finished = false
  for (let step = 0; step < effectiveMaxSteps; step++) {
    if (opts.signal?.aborted) break // client disconnected → stop billing for more rounds
    stepsUsed = step + 1
    bumpBudget() // re-evaluate the ceiling as the plan grows

    // What was said while this answer was being worked on is taken in here, between two steps: the
    // work goes on with it instead of being stopped and started over.
    const added = opts.heard?.() ?? []
    if (added.length) {
      const head = opts.table ? '[Said at the table while you work]' : '[The user added this while you were working — take it into account from here on]'
      input.push(buildUserContent(`${head}\n${added.map((a) => a.text).join('\n')}`, added.flatMap((a) => a.attachments ?? [])))
      finalPhase = false // (told to write the answer, it may now have something to look up again)
    }

    // Proactive auto-compact: if the previous request neared the context window, summarize
    // the work so far and drop the bulky tool exchanges BEFORE sending the next one.
    if (lastInputTokens >= compactAt && !finalPhase) {
      const { items, usage: cu } = await compactTurnInput(standing ? input.slice(1) : input, instructions, cacheLane, opts.emit, model.id, { tools: buildTools(), reasoningEffort: clampEffort(model, reasoningEffort), front: standing })
      input.length = 0
      input.push(...(standing ? [standing] : []), ...items)
      usage.input += cu.input
      usage.output += cu.output
      usage.cached += cu.cached
      lastInputTokens = 0
    }

    // Rebuilt each step: if the model just called load_tools, the EODHD long-tail joins now.
    // The forced synthesis phase keeps the SAME tools and tool_choice as the gathering steps: any
    // change to them changes the prompt prefix and the whole request misses xAI's cache (measured
    // 2026-09-27 with web_search/x_search in the list — same tools: 97% cached; tools dropped or
    // tool_choice "none": 2%). The synthesis note tells the model not to call tools; if it still
    // does, that step is sent again without tools (the old, uncached way).
    if (step === 0 && depthNow.quick) takeQuick()
    const tools = buildTools()
    let stepSpoke = false
    const handlers = {
      onText: (d: string) => {
        if (step === 0) depthNow.firstOpen = false // (it has started to answer: it is no longer taken again)
        // Deep run still gathering → suppress a premature draft answer; we force a
        // synthesis turn first and only THAT turn's text is the real answer. (After an action alone —
        // a memory, a routine — nothing was gathered: what it writes next IS the answer.)
        if (deepSynth && toolCallsMade && !finalPhase && [...calledTools].some(gathersData)) return
        if (!firstTokenAt) firstTokenAt = Date.now()
        // What a later step says starts a paragraph of its own (it was run on: "…kenara yazıyorum.Rutin duruyor.").
        if (!stepSpoke && fullText && !/\s$/.test(fullText)) {
          fullText += '\n\n'
          void opts.emit({ type: 'text', delta: '\n\n' })
        }
        stepSpoke = true
        fullText += d
        streamedDraft = true
        void opts.emit({ type: 'text', delta: d })
      },
      onReasoning: (d: string) => {
        reasoningText += d
        pushReasoningSeg(d)
        void opts.emit({ type: 'reasoning', delta: d })
      },
      signal: opts.signal,
    }
    // Working-memory re-anchor: append the task contract + plan + on-disk data as the FRESHEST
    // item, so the goal/progress is never buried. Ephemeral (not stored in `input`) → no
    // accumulation, and the xAI prefix cache still hits (only the tail changes). Skipped in the
    // forced-synthesis phase (the model is told to answer, not re-plan) and for trivial chats.
    const anchorOn = !finalPhase && (deepSynth || toolCallsMade || planState.items.length > 0 || priorData.length > 0 || turnArtifacts.length > 0)
    const withAnchor = (): unknown[] =>
      anchorOn
        ? [...input, buildWorkingMemoryNote(opts.taskLine ?? opts.userText, planState.items, [...priorData, ...turnArtifacts], recentCalls, searchLog, stepsUsed, effectiveMaxSteps, Date.now())]
        : input
    let turnInput = withAnchor()
    // cacheKey = the lane → all steps of this turn, and this agent's later turns, share xAI's auto-cached prefix.
    // Reactive auto-compact: if the request STILL overflows the window, compact once and retry it.
    let turn!: Awaited<ReturnType<typeof runGrokTurn>>
    let reactiveCompacted = false
    let takenAgain = false
    let front = ''
    // Effort by phase: gathering runs at the mode's effort; the forced synthesis phase
    // (no tool calls, connect-the-dots) always gets the model's full 'high' — quality-first.
    const stepEffort: ReasoningEffort = finalPhase ? clampEffort(model, 'high') : clampEffort(model, reasoningEffort)
    for (;;) {
      try {
        const req = { model: model.id, instructions, input: turnInput, cacheKey: cacheLane, reasoningEffort: stepEffort }
        front = prefixChange(lane, { ...req, tools })
        // (the first step can be stopped by the depth answer as well as by the user — see depthNow)
        const ctrl = new AbortController()
        const stop = () => ctrl.abort()
        opts.signal?.addEventListener('abort', stop, { once: true })
        if (opts.signal?.aborted) ctrl.abort()
        if (step === 0 && depthNow.firstOpen) depthNow.firstStep = ctrl
        try {
          turn = await runGrokTurn({ ...req, tools }, { ...handlers, signal: ctrl.signal })
        } finally {
          opts.signal?.removeEventListener('abort', stop)
          depthNow.firstStep = null
        }
        if (step === 0) depthNow.firstOpen = false
        if (finalPhase && turn.functionCalls.length && !opts.signal?.aborted) {
          // Told to answer from what it has, it called a tool anyway: drop this attempt (its
          // calls are never run or echoed) and ask again with no tools at all.
          console.log(`[synth] chat=${opts.chatId} tool call in the synthesis step (${turn.functionCalls.map((f) => f.name).join(',')}) → sent again without tools`)
          if (turn.usage) {
            usage.input += turn.usage.input ?? 0
            usage.output += turn.usage.output ?? 0
            usage.cached += turn.usage.cached ?? 0
            usage.costUsd += turn.usage.costUsd ?? 0
          }
          discardDraft('final')
          turn = await runGrokTurn({ ...req, tools: [] }, handlers)
        }
        break
      } catch (e) {
        // QUICK came back while the first step was still only thinking: it is taken again, lightly.
        if (depthNow.quick && step === 0 && !opts.signal?.aborted) {
          takenAgain = true
          break
        }
        if (isContextOverflowError(e) && !reactiveCompacted) {
          reactiveCompacted = true
          const { items, usage: cu } = await compactTurnInput(standing ? input.slice(1) : input, instructions, cacheLane, opts.emit, model.id, { tools, reasoningEffort: stepEffort, front: standing })
          input.length = 0
          input.push(...(standing ? [standing] : []), ...items)
          usage.input += cu.input
          usage.output += cu.output
          usage.cached += cu.cached
          lastInputTokens = 0
          turnInput = withAnchor() // rebuild on the compacted input
          continue
        }
        throw e
      }
    }
    if (takenAgain) {
      step--
      continue
    }
    lastInputTokens = turn.usage?.input ?? lastInputTokens
    if (!firstInput && turn.usage?.input) firstInput = turn.usage.input

    for (const st of turn.serverToolCalls) {
      const ev: ToolEvent = {
        id: nanoid(8),
        name: st.type.replace(/_call$/, ''),
        status: 'done',
        label: st.label,
      }
      calledTools.add(ev.name) // e.g. web_search / x_search actually ran → grounding gate sees it
      if ((ev.name === 'web_search' || ev.name === 'x_search') && st.label) logSearch(st.label)
      toolEvents.push(ev)
      segments.push({ kind: 'tool', eventId: ev.id })
      await opts.emit({ type: 'tool', event: ev })
    }

    if (turn.citations.length) {
      const fresh = turn.citations.filter((c) => c.url && !seenCites.has(c.url))
      for (const c of fresh) seenCites.add(c.url)
      if (fresh.length) {
        allCitations.push(...fresh)
        await opts.emit({ type: 'citations', citations: fresh })
      }
    }

    if (turn.usage) {
      usage.input += turn.usage.input ?? 0
      usage.output += turn.usage.output ?? 0
      usage.cached += turn.usage.cached ?? 0
      usage.costUsd += turn.usage.costUsd ?? 0
      // Per-step audit line — so a cost question ("why did this turn cost X?") is
      // answered from the journal, not reconstructed from guesses.
      const ci = turn.usage.input ? Math.round(((turn.usage.cached ?? 0) / turn.usage.input) * 100) : 0
      console.log(
        `[step] chat=${opts.chatId} n=${stepsUsed} in=${turn.usage.input ?? 0} cached=${turn.usage.cached ?? 0} (${ci}%) out=${turn.usage.output ?? 0}` +
          (turn.usage.costUsd != null ? ` cost=$${turn.usage.costUsd.toFixed(4)}` : '') +
          (turn.via === 'subscription' ? ' via=subscription' : '') +
          // what of ours changed in front since this lane's last request — `kept` with little read from cache is the provider's side
          ` front=${front}`,
      )
    }

    // REASONING CONTINUITY (docs: generate-text "Adding encrypted thinking content" —
    // `input=[*response.output, …]`): echo the model's output items VERBATIM into the
    // next request — the encrypted `reasoning` items, its message items, its tool-call
    // items. Without this the model loses its own chain of thought EVERY step and
    // re-thinks from scratch (and xAI's prompt-caching doc names the omission as the
    // top cause of cache misses). Only guard: a function_call we did not execute (a
    // hallucinated tool name filtered by LOCAL_TOOL_NAMES) must not be echoed, or the
    // API would see a call with no output.
    {
      const executedIds = new Set(turn.functionCalls.map((f) => f.call_id))
      for (const item of turn.output) {
        const t = item as { type?: string; call_id?: string }
        if (t?.type === 'function_call' && !(t.call_id != null && executedIds.has(t.call_id))) continue
        input.push(item)
      }
    }

    if (!turn.functionCalls.length) {
      // SAID IT WAS ON IT, AND STOPPED THERE. An agent tells the user in one short sentence that it is on a real job and
      // then does the work (persona.ts, "How you work"). Now and then the model writes only that sentence and ends its
      // reply — its own reasoning says it is about to call the tools — and the turn closed on "Patron, bakıyorum: …"
      // with nothing done (3 of 13 typed messages in a week of real use). A real job (the deep level) whose reply is one
      // short sentence and no tool at all is that sentence, not an answer: it stays as the opening line ("on it"), the
      // agent is told the user has seen it and to do the work now. Once a turn; a second short reply is taken as it is.
      const said = fullText.trim()
      const looksOnIt =
        !announcedOnly &&
        !toolCallsMade &&
        !finalPhase &&
        reasoningEffort === 'high' &&
        autoWantsExpert(opts.userText) && // (a "thanks" after real work keeps the high level, and "you're welcome" is its whole answer)
        !!opts.agent &&
        !opts.agent.group &&
        !opts.table &&
        !opts.nested &&
        !opts.wake &&
        !opts.taskRun &&
        !opts.callbackOf &&
        !!said &&
        said.length <= 280 &&
        !opts.signal?.aborted
      // (the depth answer may still be on its way: when it could matter it is waited for a few seconds — "just say you
      // understand" was judged QUICK half a second after the reply, and the reply was pushed to "do the work" all the same)
      const depthSaid = looksOnIt && depthAsk && !depthNow.said ? await Promise.race([depthAsk, new Promise<null>((r) => setTimeout(() => r(null), 8000))]) : depthNow.said
      if (
        looksOnIt &&
        !(depthSaid && !depthSaid.deep)
      ) {
        announcedOnly = true
        console.log(`[onit] chat=${opts.chatId} the reply was only "${said.slice(0, 100)}" — told to do the work`)
        discardDraft('final') // (kept as the opening line: the user goes on seeing it, with "working" under it)
        input.push(toInputItem('assistant', said))
        input.push({
          type: 'message',
          role: 'user',
          content: [
            {
              type: 'input_text',
              text:
                '[internal note from the system, not from the user — do NOT answer this note itself and do NOT switch language] ' +
                'Your reply was only the sentence saying you are on it; the user has seen it. Nothing has been done yet: do the work now, in this turn — call the tools you need — and finish with the result. ' +
                'Do not repeat that sentence.',
            },
          ],
        })
        continue
      }
      // PLAN-GATED stop: the model is trying to stop, but if its own plan still has open [ ] steps
      // and budget remains, push it back to FINISH them (on the real failure it stopped at 6/10 and
      // never built the PDF). Bounded by `nudgesUsed` so it can NEVER loop forever; once the model
      // marks the remaining steps done/blocked (or we hit the nudge cap) it's allowed to answer.
      const openSteps = planState.items.filter((p) => p.status === 'todo')
      if (deepSynth && openSteps.length > 0 && !finalPhase && stepsUsed < effectiveMaxSteps && nudgesUsed < 3) {
        nudgesUsed++
        discardDraft('final') // drop any premature draft
        input.push({
          type: 'message',
          role: 'user',
          content: [
            {
              type: 'input_text',
              text:
                '[internal note — do NOT switch language] You are NOT done — your plan still has unfinished steps: ' +
                openSteps.map((p) => JSON.stringify(p.task)).join(', ') +
                '. Do NOT write the final answer yet. Complete the next unfinished step now — actually run the tools and BUILD any requested deliverable (e.g. generate the PDF in the sandbox and call present_files; a described report is not a delivered one). ' +
                'If a step genuinely cannot be done, mark it blocked with update_plan and note why; otherwise finish it. Then continue.',
            },
          ],
        })
        continue
      }
      // GROUNDING GATE: a finished answer must not CLAIM tool work that never happened. We know every
      // tool that actually ran this turn (calledTools); if the prose asserts web_fetch/x_search/news/
      // sentiment it never called, DROP the draft, turn tools back ON, and force it to actually fetch
      // (or drop the unsupported claims). Bounded so it can never loop forever.
      if (fullText.trim() && groundingRetries < GROUNDING_CAP && !opts.signal?.aborted && !opts.table?.relays) {
        // (at a table what another agent said was heard there: naming it is not a claim to have written to it)
        const violations = detectFabricatedProvenance(fullText, calledTools, opts.agent && !opts.nested && !opts.temp && !opts.table ? opts.agent.team.map((t) => t.name) : [], { temp: opts.temp })
        if (violations.length) {
          groundingRetries++
          console.log(`[ground] chat=${opts.chatId} retry=${groundingRetries}/${GROUNDING_CAP} ${violations.join(' | ').slice(0, 600)}`)
          finalPhase = false // re-open tools so it can do the real research
          discardDraft('revise') // the saved message will be the corrected one
          input.push({
            type: 'message',
            role: 'user',
            content: [
              {
                type: 'input_text',
                text:
                  '[internal note from the system, not from the user — do NOT switch language] STOP: your answer CLAIMS something you did NOT actually do — ' +
                  violations.join('; ') +
                  '. That is fabrication and is not allowed. Your tools are back ON now. EITHER (a) actually CALL those tools THIS turn — web_search/web_fetch to read the real article/filing bodies, x_search for real sentiment, md_technicals/md_fundamentals/data_fetch for real RSI/volume/fundamentals — for EVERY name you analyze, then write the answer grounded ONLY in those real results; OR (b) if you will not fetch them, DELETE every claim of having used a tool and every tool-sourced number, and state plainly which things you did NOT check. Never say you used a tool you did not call, and never present a number you did not fetch.',
              },
            ],
          })
          continue
        }
      }
      // Deep run that gathered data and is about to answer → force ONE synthesis turn first. Only when
      // something was actually LOOKED UP: after an action alone (a memory, a routine, a line to another
      // agent that was refused) there is nothing to connect, and the note would be answered as if it
      // were the question.
      if (deepSynth && toolCallsMade && !finalPhase && [...calledTools].some(gathersData)) {
        finalPhase = true
        discardDraft('final') // drop any draft that slipped through before suppression engaged
        input.push({
          type: 'message',
          role: 'user',
          content: [
            {
              type: 'input_text',
              text:
                '[internal note from the system, not from the user — do NOT answer this note itself and do NOT switch language because of it] ' +
                'You now have everything you gathered this turn (prices, technicals, pages you read, X sentiment, what another agent answered — whatever you fetched is ALL in the context above). USE it; never claim you ' +
                "didn't or couldn't fetch something (e.g. X sentiment) that you actually already did. " +
                'Before you answer, take a real beat and think it ALL through in your reasoning: lay your findings side by side, ' +
                'connect them, resolve any contradictions, sanity-check the numbers against each other, and reach your conclusion. ' +
                'THEN write your complete final answer **in the SAME language the user asked in**. ' +
                'Write EVERY ticker as a $cashtag (e.g. $DELL, $NVDA — never bare "DELL"). ' +
                'Do NOT call any tool in this step — answer from what you already have.',
            },
          ],
        })
        continue
      }
      finished = true
      break
    }

    toolCallsMade = true
    // The function_call items were already echoed verbatim above (with the model's
    // reasoning); here we only do the bookkeeping, then execute and append outputs.
    for (const fc of turn.functionCalls) {
      calledTools.add(fc.name) // grounding gate: what the model ACTUALLY ran this turn
      // Log a compact signature (tool + key arg) for the re-anchor's "don't repeat" list. update_plan
      // is internal bookkeeping, not research → don't surface it as a repeatable call.
      if (fc.name !== 'update_plan') {
        const a = safeJson(fc.arguments) as Record<string, unknown>
        const key = a && typeof a === 'object' ? String(a.query ?? a.symbol ?? a.symbols ?? a.url ?? a.expression ?? '').slice(0, 40) : ''
        recentCalls.push(key ? `${fc.name}(${key})` : fc.name)
        if (fc.name === 'search_web' && a && typeof a === 'object' && a.query) logSearch(String(a.query))
      }
    }
    // PARALLEL EXECUTION of independent read-only calls (the documented pattern — the
    // model already batches tool_use into one response; a client that then executes them
    // one-by-one throws the parallelism away). Read-only calls (PARALLEL_SAFE_TOOLS) run
    // concurrently (≤4 in flight); everything else (sandbox runs, mutations, sub-agents)
    // runs sequentially in its original order. Results are appended in original order so
    // the input stays deterministic.
    const rootCtx = {
      userId: opts.userId,
      userText: opts.gateText ?? opts.userText,
      tradingTurn: trading.on,
      projectId: opts.projectId ?? null,
      agent: opts.agent ?? null,
      table: opts.table?.turn,
      toolLane: lane,
      temp: opts.temp,
      nested: opts.nested,
      chatId: opts.chatId,
      turnCache,
      signal: opts.signal,
      depth: 0,
      agentPath: ['root'],
      rootChatId: opts.chatId,
      emit: recordSubAgentEmit, // sub-agent tool activity → persisted + interleaved in this timeline
      agentBudget,
      mutationGuard,
      failCounts,
      planState,
      taskRun: opts.taskRun,
      callbackOf: opts.callbackOf,
      wake: opts.wake,
      memoryBudget,
      notesBudget,
    }
    let inFlight = 0
    const waiters: Array<() => void> = []
    const acquire = async () => {
      while (inFlight >= 4) await new Promise<void>((r) => waiters.push(r))
      inFlight++
    }
    const release = () => {
      inFlight--
      waiters.shift()?.()
    }
    const startCall = async (fc: (typeof turn.functionCalls)[number], hidden: boolean, id: string) => {
      // Client disconnected mid-step → don't run more tools, but STILL pair every echoed
      // function_call with an output so `input` never carries a dangling call.
      if (opts.signal?.aborted) {
        return { output: { aborted: true, note: 'cancelled — client disconnected' }, event: { id, name: fc.name, status: 'error', label: 'aborted' } as ToolEvent }
      }
      if (!hidden) {
        segments.push({ kind: 'tool', eventId: id })
        await opts.emit({ type: 'tool', event: { id, name: fc.name, status: 'running', input: safeJson(fc.arguments) } })
      }
      return executeLocalTool(fc.name, fc.arguments, rootCtx)
    }
    let seqChain: Promise<unknown> = Promise.resolve()
    const pending = turn.functionCalls.map((fc) => {
      const hidden = fc.name === 'update_plan' // private working memory → off the user timeline
      const id = nanoid(8)
      let p: Promise<{ output: unknown; event: ToolEvent }>
      // (remember too: each entry waits for its own judge — 20–50 s on the newest model, measured 2026-10-08 — and three
      // of them one after another kept a turn waiting two minutes; its writes are taken one at a time in ./tools)
      if (PARALLEL_SAFE_TOOLS.has(fc.name) || fc.name === 'remember') {
        p = (async () => {
          await acquire()
          try {
            return await startCall(fc, hidden, id)
          } finally {
            release()
          }
        })()
      } else {
        p = seqChain.then(() => startCall(fc, hidden, id))
        seqChain = p.catch(() => {})
      }
      return { fc, hidden, id, p }
    })
    for (const { fc, hidden, id, p } of pending) {
      const { output, event } = await p
      const doneEvent: ToolEvent = { ...event, id }
      // A SUCCESSFUL delivery lets the grounding gate allow a "teslim edildi" claim; a failed one
      // does NOT — so the model can't say the file was handed over when present_files errored. Only
      // credit it when NO file in the call errored (a mixed call where the PDF was refused but a
      // side file went through must NOT license a "PDF delivered" claim).
      if (fc.name === 'present_files' && event.status !== 'error') {
        const o = output as { files?: Array<{ error?: string }> } | null
        if (!Array.isArray(o?.files) || !o!.files.some((f) => f?.error)) calledTools.add('present_files_ok')
      }
      // Likewise only a draft that was really created licenses "worker taslağını kurdum".
      if ((fc.name === 'worker_draft' || fc.name === 'worker_group_draft') && event.status !== 'error') calledTools.add('worker_draft_ok')
      if (!hidden) {
        toolEvents.push(doneEvent)
        await opts.emit({ type: 'tool', event: doneEvent })
      }
      // Record any data file this produced into the manifest (persists across messages) and the
      // in-turn artifact list → the working-memory note tells the model to reuse it, not re-fetch.
      if (event.status !== 'error' && opts.chatId) {
        const art = artifactFromResult(fc.name, safeJson(fc.arguments) as Record<string, unknown>, output, Date.now())
        if (art) {
          turnArtifacts.push(art)
          void recordManifest(opts.chatId, art)
        }
      }
      // SYSTEMIC: make EVERY failed tool unmistakable to the model (not just the sandbox).
      // When a tool's event is an error, wrap its result with a loud `failed` marker so the
      // model can't silently treat the call as if it had worked. One place → all local tools.
      let modelOutput: unknown = output
      if (event.status === 'error') {
        const detail = output && typeof output === 'object' ? (output as Record<string, unknown>) : { detail: output }
        modelOutput = {
          failed: true,
          note: `The \`${fc.name}\` tool call FAILED — it did NOT do what you asked. Do NOT proceed as if it succeeded and do NOT tell the user it worked. Read the error below, fix the cause (or try another way), and retry; only treat it as done once a call actually succeeds.`,
          ...detail,
        }
      }
      const handed = typeof modelOutput === 'string' ? modelOutput : JSON.stringify(modelOutput)
      input.push({
        type: 'function_call_output',
        call_id: fc.call_id,
        output: handed,
      })
      // (kept with this answer for the questions that follow — what it read, as it read it)
      if (keepsResearch && !hidden && event.status !== 'error' && !NOT_RESEARCH.test(fc.name)) turnResearch.push({ name: fc.name, args: fc.arguments, output: handed, at: Date.now() })
    }
    if (keepsResearch && turnResearch.length) void saveTurnResearch({ id: messageId, chatId: opts.chatId, startedAt: turnStartedAt, entries: turnResearch, cited: allCitations.map((c) => ({ url: c.url, title: c.title })) }).catch(() => undefined)
  }

  // Guaranteed final answer: if we exhausted the step budget mid-research (the model
  // kept chaining tools and never wrote prose), force ONE synthesis turn that is told not to
  // call tools, so the user ALWAYS gets a written answer instead of an empty message. It keeps
  // the run's tools: dropping them changed the prompt prefix and the whole request missed the
  // cache (measured: 97% cached vs 2%). A turn that calls a tool anyway and writes nothing is
  // sent again without tools.
  if (!fullText.trim() && !opts.signal?.aborted) {
    // Reached here = the step budget ran out before the model wrote an answer. Be HONEST about it:
    // if plan steps are still open, the work is INCOMPLETE — name the gaps, forbid fabrication, do
    // NOT pretend a described deliverable was delivered.
    const incomplete = planState.items.filter((p) => p.status === 'todo').map((p) => JSON.stringify(p.task))
    const forcedText = incomplete.length
      ? 'You have run out of research steps before finishing. These plan steps are STILL INCOMPLETE: ' +
        incomplete.join(', ') +
        '. Write the best answer you can from the REAL data you actually gathered above — and for each incomplete part, state plainly "I ran out of steps before I could do X" rather than inventing numbers or claiming a deliverable (e.g. a PDF) exists when it was never built. NEVER fabricate. Lead with the conclusion, then the real evidence with sources. Do NOT call any more tools.'
      : 'You have gathered your data (plan complete). Write the COMPLETE final answer from everything above — lead with the conclusion, then the evidence and numbers, every figure from a real tool result. Do NOT call any more tools.'
    input.push({
      type: 'message',
      role: 'user',
      content: [{ type: 'input_text', text: forcedText }],
    })
    // The one guaranteed synthesis pass — always full 'high' effort (quality-first).
    const finalReq = { model: model.id, instructions, input, cacheKey: cacheLane, reasoningEffort: clampEffort(model, 'high') }
    const finalHandlers = {
      onText: (d: string) => {
        if (!firstTokenAt) firstTokenAt = Date.now()
        fullText += d
        void opts.emit({ type: 'text', delta: d })
      },
      onReasoning: (d: string) => {
        reasoningText += d
        pushReasoningSeg(d)
        void opts.emit({ type: 'reasoning', delta: d })
      },
      signal: opts.signal,
    }
    let finalTurn = await runGrokTurn({ ...finalReq, tools: buildTools() }, finalHandlers)
    if (!fullText.trim() && finalTurn.functionCalls.length && !opts.signal?.aborted) {
      console.log(`[synth] chat=${opts.chatId} tool call in the forced final answer (${finalTurn.functionCalls.map((f) => f.name).join(',')}) → sent again without tools`)
      if (finalTurn.usage) {
        usage.input += finalTurn.usage.input ?? 0
        usage.output += finalTurn.usage.output ?? 0
        usage.cached += finalTurn.usage.cached ?? 0
        usage.costUsd += finalTurn.usage.costUsd ?? 0
      }
      finalTurn = await runGrokTurn({ ...finalReq, tools: [] }, finalHandlers)
    }
    if (finalTurn.citations.length) {
      const fresh = finalTurn.citations.filter((c) => c.url && !seenCites.has(c.url))
      for (const c of fresh) seenCites.add(c.url)
      if (fresh.length) {
        allCitations.push(...fresh)
        await opts.emit({ type: 'citations', citations: fresh })
      }
    }
    if (finalTurn.usage) {
      usage.input += finalTurn.usage.input ?? 0
      usage.output += finalTurn.usage.output ?? 0
      usage.cached += finalTurn.usage.cached ?? 0
      usage.costUsd += finalTurn.usage.costUsd ?? 0
    }
  }

  // Fold sub-agent token usage into the turn total so cost reflects the whole tree.
  usage.input += agentBudget.usage.input
  usage.output += agentBudget.usage.output
  usage.cached += agentBudget.usage.cached
  usage.costUsd += agentBudget.usage.costUsd ?? 0

  // Cost instrumentation: cached/input shows whether xAI's prefix cache is firing
  // (high ratio = the N² resend tail is billed at the ~84%-cheaper cached rate).
  const cachePct = usage.input ? Math.round((usage.cached / usage.input) * 100) : 0
  console.log(
    `[cost] chat=${opts.chatId} steps=${stepsUsed} agents=${agentBudget.spawned} in=${usage.input} cached=${usage.cached} (${cachePct}%) out=${usage.output} cost=$${usage.costUsd.toFixed(4)}`,
  )

  const thinkingMs = (firstTokenAt || Date.now()) - turnStartedAt
  const durationMs = Date.now() - turnStartedAt
  // (a turn that only searched with the provider's own web / X search keeps at least what it drew on)
  if (keepsResearch && (turnResearch.length || allCitations.length))
    await saveTurnResearch({ id: messageId, chatId: opts.chatId, startedAt: turnStartedAt, entries: turnResearch, cited: allCitations.map((c) => ({ url: c.url, title: c.title })) }).catch(() => undefined)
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
      mode,
      reasoningEffort,
      usage,
      thinkingMs,
      durationMs,
      // Persist the reasoning trace (capped) so "Thought for Ns" expands on reload too.
      ...(reasoningText.trim() ? { reasoning: reasoningText.slice(0, 12_000) } : {}),
      ...(opts.signal?.aborted ? { stopped: true } : {}),
      ...(!finished && !opts.signal?.aborted ? { exhausted: true } : {}),
      ...(opts.agent ? { agent: { id: opts.agent.id, name: opts.agent.name } } : {}),
      ...(ackText && ackText !== fullText.trim() ? { ack: ackText } : {}),
      ...(currentXaiRun() ? { billing: billingMeta(currentXaiRun()) } : {}),
      ...(firstInput ? { context: measuredContext(firstInput, sentChars, fullText.length, model, (await getSettings(opts.userId)).compactAt ?? null) } : {}),
    },
    createdAt: Date.now(),
  }
  await opts.emit({ type: 'message', message })
  return message
}

/** Quick one-shot, non-streaming title generation for a fresh chat. */
export async function generateTitle(userText: string): Promise<string | null> {
  try {
    const turn = await runGrokTurn(
      {
        model: resolveModel(null).id,
        instructions:
          'You generate a 2-5 word title for a chat based on the user\'s first message. ' +
          'Reply with ONLY the title — no quotes, no punctuation at the end, Title Case.',
        input: [toInputItem('user', userText)],
        tools: [],
        // A title needs no deep thinking — without this the API defaults to HIGH effort.
        reasoningEffort: 'low',
      },
      {},
    )
    const title = turn.text.trim().replace(/^["']|["']$/g, '').slice(0, 60)
    return title || null
  } catch {
    return null
  }
}
