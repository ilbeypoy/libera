/**
 * Notes on stocks — what the person said they intend to do with one ("we'll hold these long term, no in-and-out"),
 * kept with that stock and nowhere else, and ended by what happens rather than left to go stale.
 *
 * On 2026-10-08 such a remark went into an agent's long-term memory as a standing rule: read in every conversation,
 * true forever, and still there after the shares were sold and bought again for a short trade. OpenAI names the same
 * failure in its own memory ("saved memories tend to go stale over time and eventually become incorrect or
 * irrelevant"; a stance has to "stay current over time" — openai.com/index/chatgpt-memory-dreaming, June 2026) and keeps
 * a project's memory inside that project. So a stance is a note on ONE stock: shown only beside that stock, and over
 * when the position is closed, when its date passes, or when the person says something new about the stock (the new
 * note replaces it). An ended note is kept, with when and why, but never read as current.
 */
import type { Memory, NoteUntil } from '../../shared/types'
import type { PortfolioLive } from '../../shared/portfolio'
import { endNote, listNotes, setNoteSeen } from '../db'

const day = (ms: number) => new Date(ms).toISOString().slice(0, 10)
const textOf = (m: Memory) => (typeof m.value === 'string' ? m.value : JSON.stringify(m.value))

/** "AVGO", "avgo.us", "$AVGO" → "AVGO". */
export function noteSymbol(s: string): string {
  return s.trim().replace(/^\$/, '').replace(/\.US$/i, '').toUpperCase()
}

/** The accounts that hold `symbol` now (empty: not held). */
export function heldIn(pf: PortfolioLive | null, symbol: string): string[] {
  const h = pf?.holdings.find((x) => noteSymbol(x.code) === symbol)
  return h ? [...new Set(h.parts.map((p) => p.account))] : []
}

/**
 * Bring the user's notes up to date with what happened: a note that held "while held" ends when every account it was
 * last seen in can be read and none of them holds the stock any more (an account that did not answer decides
 * nothing — a broker that is down has not sold anything); a dated note ends when its day has passed. Notes that are
 * still held learn the accounts they are in now. Returns the notes that hold.
 */
export async function settleNotes(userId: string, pf: PortfolioLive | null, now = Date.now()): Promise<Memory[]> {
  const notes = (await listNotes(userId)).filter((n) => n.endedAt == null)
  const current: Memory[] = []
  const readable = new Set([...(pf?.accounts.map((a) => a.id) ?? []), 'manual'])
  for (const n of notes) {
    const about = n.about ?? ''
    if (n.until === 'date' && n.untilAt != null && n.untilAt < now) {
      await endNote(userId, n.id, 'its date passed')
      continue
    }
    if (n.until === 'held' && pf) {
      const inNow = heldIn(pf, about)
      if (inNow.length) {
        if (inNow.join() !== n.seenIn.join()) await setNoteSeen(n.id, inNow)
      } else if (n.seenIn.length && n.seenIn.every((a) => readable.has(a))) {
        await endNote(userId, n.id, 'position closed')
        continue
      }
    }
    current.push(n)
  }
  return current
}

const untilText = (until: NoteUntil | null | undefined, untilAt: number | null | undefined) =>
  until === 'held' ? 'while they hold it' : until === 'date' && untilAt ? `until ${day(untilAt)}` : 'until they say something new about it'

/** The notes that hold, for the turn's context (after the cached prefix, with the portfolio). '' when there are none. */
export function notesText(notes: Memory[], pf: PortfolioLive | null): string {
  if (!notes.length) return ''
  const lines = notes.map((n) => {
    const about = n.about ?? '?'
    const held = heldIn(pf, about).length > 0
    return `- ${about} (${held ? 'held' : 'not held'}; said ${day(n.createdAt)}, holds ${untilText(n.until, n.untilAt)}): ${textOf(n)}`
  })
  return (
    `# Their notes on stocks\n` +
    `What THEY said they intend to do with a stock. Each applies to that stock alone — never as a rule for others — and only while it holds: ` +
    `it ends by itself when the position is closed, on its date, or when they say something new about the stock (remember with about: that stock). ` +
    `Weigh it when that stock is in front of you; a new fact that cuts against it is worth saying, not hiding.\n` +
    lines.join('\n')
  )
}

