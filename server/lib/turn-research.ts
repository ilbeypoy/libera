/**
 * What an agent looked up for an answer, kept with that answer — so the next question builds on it instead of
 * looking it all up again.
 *
 * The raw data an agent fetches is kept on disk (the research cache), but the conversation an agent is given holds
 * only the answers it wrote: on 2026-11-19, asked "and why?" or "write the plan again", it re-read SpaceX's first
 * weeks and re-ran the same numbers every time ("SpaceX IPO verilerini tekrar inceledim…"), minutes each. Now what
 * every tool returned to it in a turn — the very text it read: quotes, pages, the output of its Python — is kept
 * with the turn's time, and put back in front of the answer it was for whenever the conversation is sent again.
 * Each line carries when it was fetched, so a price from an hour ago reads as an hour old. It is written after every
 * step, so a turn that was stopped half-way keeps what it had found. A table's turns keep nothing here (at a table
 * each agent hears only what is said), and neither do the agents another agent writes to.
 */
import { prepare, exec } from './pg'
import { epochToLocal } from '../../shared/schedule'

export interface ResearchEntry {
  name: string
  args: string
  output: string
  at: number
}
export interface TurnResearch {
  id: string
  chatId: string
  startedAt: number
  entries: ResearchEntry[]
  /** Pages the provider's own web / X search drew on (they come back as sources, not as text). */
  cited: { url: string; title?: string }[]
}

/** Calls that look nothing up: changes, deliveries, bookkeeping. Everything else a tool returned is kept. */
export const NOT_RESEARCH =
  /^(update_plan|load_tools|remember|forget|schedule_(create|update|delete)|watch_(create|update|delete)|scan_create|telegram_send|wake_quiet|present_files|portfolio_(buy|sell|set_|remove)|watchlist_(add|remove)|tell_table|part_blocked|add_part|return_part|reassign_part|drop_part|revise_job|update_agent|create_agent)/

const ITEM_CHARS = 5000
const NOTE_CHARS = 24000

let ready: Promise<void> | null = null
function table(): Promise<void> {
  ready ??= exec(`
    CREATE TABLE IF NOT EXISTS turn_research (
      id         TEXT PRIMARY KEY,
      chat_id    TEXT NOT NULL,
      started_at BIGINT NOT NULL,
      data       TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS turn_research_chat ON turn_research (chat_id, started_at);
  `)
  return ready
}

const stmtSave = prepare(
  `INSERT INTO turn_research (id, chat_id, started_at, data) VALUES (@id, @chatId, @startedAt, @data)
   ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data`,
)
const stmtList = prepare(`SELECT id, chat_id, started_at, data FROM turn_research WHERE chat_id = @chatId AND started_at >= @since ORDER BY started_at`)

/** Keep (or bring up to date) what a turn has looked up so far. */
export async function saveTurnResearch(r: TurnResearch): Promise<void> {
  if (!r.entries.length && !r.cited.length) return
  await table()
  await stmtSave.run({ id: r.id, chatId: r.chatId, startedAt: r.startedAt, data: JSON.stringify({ entries: r.entries, cited: r.cited }) })
}

/** A conversation's turns' research since a moment (its oldest message still in the context), oldest first. */
export async function listTurnResearch(chatId: string, since: number): Promise<TurnResearch[]> {
  await table()
  const rows = await stmtList.all<{ id: string; chat_id: string; started_at: string | number; data: string }>({ chatId, since })
  return rows.map((r) => {
    const d = JSON.parse(r.data) as { entries?: ResearchEntry[]; cited?: { url: string; title?: string }[] }
    return { id: r.id, chatId: r.chat_id, startedAt: Number(r.started_at), entries: d.entries ?? [], cited: d.cited ?? [] }
  })
}

const et = (ms: number) => `${epochToLocal(ms, 'America/New_York').slice(0, 16).replace('T', ' ')} ET`
const cut = (s: string, n: number) => (s.length <= n ? s : `${s.slice(0, n)}… (cut here: it was ${s.length} characters)`)

/** The research of one turn, as it is put in front of the answer it was for. Fixed text: it never changes once written. */
export function researchNote(r: TurnResearch): string {
  const lines: string[] = []
  let used = 0
  for (const e of r.entries) {
    const line = `• ${e.name} ${cut(e.args, 400)} — at ${et(e.at)}\n${cut(e.output, ITEM_CHARS)}`
    if (used + line.length > NOTE_CHARS) {
      lines.push(`• … and ${r.entries.length - lines.length} more look-ups (left out here for length)`)
      break
    }
    lines.push(line)
    used += line.length
  }
  if (r.cited.length) lines.push(`• the web / X search drew on: ${r.cited.slice(0, 20).map((c) => (c.title ? `${c.title} <${c.url}>` : c.url)).join('; ')}`)
  return (
    `[internal record, not from the user — what you looked up for your answer below, from ${et(r.startedAt)}. ` +
    `Each item says when it was fetched: use what is still good for the question, refresh only what has gone stale.]\n` +
    lines.join('\n')
  )
}
