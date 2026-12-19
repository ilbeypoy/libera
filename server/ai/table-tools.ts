/**
 * What an agent can do to the table while it works a part: say a line to it, say that it cannot go
 * on — and, for the one who leads the job, change the plan on the board. Each answers with a
 * sentence the agent can act on (the table's own words, table.ts).
 */
import type { ToolEvent } from '../../shared/types'
import type { Turn } from './table'
import type { LocalToolContext, LocalToolResult } from './tools'

const fn = (name: string, description: string, properties: Record<string, unknown>, required: string[]) => ({ type: 'function' as const, name, description, parameters: { type: 'object', properties, required } })

const tellTable = fn(
  'tell_table',
  'Say one line at the table right now, while you work: something that changes another agent’s part or the whole plan, or a quick answer to a question put to you. Everyone hears it; whoever you name with @ reacts to it. Not for progress reports, and not for your result — that is your final message.',
  { text: { type: 'string', description: 'The line, short. Put @Name before it for whom it matters.' } },
  ['text'],
)
const partBlocked = fn(
  'part_blocked',
  'You cannot go on with your part without an answer. Say whom you need it from and why; then make your final message the one question and end your turn. You are called again when it is answered.',
  { who: { type: 'string', description: 'A name at the table, or "user".' }, why: { type: 'string', description: 'What is missing, in one line.' } },
  ['who', 'why'],
)
const leadTools = [
  fn('add_part', 'Put a new part on the board of the job you lead.', { title: { type: 'string', description: 'The RESULT wanted from it.' }, owner: { type: 'string', description: 'The name of the one agent who does it.' }, needs: { type: 'array', items: { type: 'integer' }, description: 'Numbers of the parts whose result it must have first. Empty: it starts at once.' } }, ['title', 'owner']),
  fn('return_part', 'Send a finished part back to its owner: something in it is wrong or missing. A part can go back twice.', { part: { type: 'integer', description: 'The part’s number on the board.' }, why: { type: 'string', description: 'Exactly what is wrong or missing.' } }, ['part', 'why']),
  fn('reassign_part', 'Give a part that is not finished to another agent at the table.', { part: { type: 'integer', description: 'The part’s number on the board.' }, owner: { type: 'string', description: 'The name of its new owner.' } }, ['part', 'owner']),
  fn('drop_part', 'Take a part off the board: it is not needed, or it was replaced by smaller parts.', { part: { type: 'integer', description: 'The part’s number on the board.' } }, ['part']),
  fn('revise_job', 'Change what the job on the board says, when the user changed what they want. Give only what changes.', { why: { type: 'string', description: 'What the user wants it for.' }, done: { type: 'string', description: 'What must be true for it to be finished.' }, limits: { type: 'string', description: 'What the user ruled out or bounded.' }, criteria: { type: 'string', description: 'The rules candidates are judged by, when they change — said openly, and every name is judged again by them.' } }, []),
]

export const TABLE_TOOL_NAMES = new Set([tellTable.name, partBlocked.name, ...leadTools.map((t) => t.name)])
/** The tools only a job's lead has. */
export const LEAD_TOOL_NAMES = new Set(leadTools.map((t) => t.name))

/** The table tools one turn gets: every worker may speak and may say it is blocked; only the lead changes the plan. */
export const tableTools = (lead: boolean): unknown[] => [tellTable, partBlocked, ...(lead ? leadTools : [])]

const LABEL: Record<string, string> = { tell_table: 'Said at the table', part_blocked: 'Waiting for an answer', add_part: 'Added a part', return_part: 'Sent a part back', reassign_part: 'Gave a part to another', drop_part: 'Dropped a part', revise_job: 'Changed the job' }

export function executeTableTool(name: string, args: Record<string, unknown>, ctx: LocalToolContext, event: ToolEvent): LocalToolResult {
  const t: Turn | undefined = ctx.table
  const s = (v: unknown) => (typeof v === 'string' ? v : v == null ? '' : String(v))
  let said: string
  if (!t) said = 'You are not at a table in this turn.'
  else if (name === 'tell_table') said = t.tell(s(args.text))
  else if (name === 'part_blocked') said = t.blocked(s(args.why), s(args.who))
  else if (name === 'add_part') said = t.addPart(s(args.title), s(args.owner), Array.isArray(args.needs) ? args.needs.map(Number).filter(Number.isFinite) : [])
  else if (name === 'return_part') said = t.returnPart(Number(args.part), s(args.why))
  else if (name === 'reassign_part') said = t.reassign(Number(args.part), s(args.owner))
  else if (name === 'drop_part') said = t.dropPart(Number(args.part))
  else said = t.revise({ why: s(args.why), done: s(args.done), limits: s(args.limits), criteria: s(args.criteria) })
  // (the table answers a refusal as a sentence that starts by saying so)
  const refused = !t || /^(There is no|There is nobody|Only the lead|You cannot|This job is closed|Part \d+ (is not finished|has been sent back twice|is done)|Nothing was said)/.test(said)
  return { output: { ok: !refused, note: said }, event: { ...event, status: refused ? 'error' : 'done', label: refused ? said.slice(0, 90) : (LABEL[name] ?? name), output: { note: said } } }
}
