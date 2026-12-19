/**
 * Whether something may go into long-term memory — judged apart from the agent that wants to write it.
 *
 * Long-term memory steers every later conversation, so what goes in matters more than what the agent of the moment
 * feels is worth keeping. On 2026-10-08 "we'll hold these longer, no in-and-out for now" — said about that day's
 * decision — went into an agent's memory as a standing rule. A list of trigger words cannot tell the two apart (the
 * user may ask in any language, in broken words, in the middle of something else), so a short, separate call reads
 * the user's own message and the proposed entry and decides, with one rule: keep what they asked to keep, and what
 * is lasting about them; nothing that belongs to the matter at hand; when unsure, nothing.
 *
 * A stance on one stock is neither: it is real and the person means it, but it is about that stock and lasts as long as
 * the position (or the date it names, or until they say something new). That becomes a NOTE on the stock (../lib/notes),
 * shown only beside it and ended by what happens — never a line in the memory every conversation reads.
 */
import { runGrokTurn } from './xai'
import { clampEffort, resolveModel } from '../../shared/models'

const RULE =
  `You decide where ONE proposed entry goes, if anywhere. Long-term memory is read in EVERY later conversation and steers it, so a wrong entry does lasting harm; a missed one is cheap.\n\n` +
  `NOTE when the person states their OWN intention or stance about a specific stock or fund — how long they will hold it, what would make them sell or buy, what they will or won't do with it ("we'll hold these long term", "no in-and-out for now", "I'll sell half at 400", "if it drops to 330 I'll add"). It is kept with that stock alone, shown only when it is in front of the agent, and it ends by itself. A stance on one stock is a NOTE even when they ask for it to be kept. Only what the person said or clearly agreed to — never the agent's own levels or conclusions.\n` +
  `SAVE (memory every conversation reads) only when one of these holds:\n` +
  `1. The person asks, in their message, for this (or something that covers it) to be kept — in any words and any language, even broken, even in the middle of other things ("hafızaya kaydet", "bunu unutma", "remember", "记住", "aklında tut", "not al"…).\n` +
  `2. It is a lasting preference, rule or fact about the person themselves — how they want to be helped, a rule they set for every case, who they are — that will still be true and useful in unrelated conversations months from now.\n` +
  `DON'T when it belongs to the matter at hand: a plan, levels, prices, a reminder or alarm, the state of a job or an analysis — even if it is said firmly, unless they asked for it to be kept. DON'T when it is the agent's own conclusion rather than the person's. When unsure: DON'T.\n\n` +
  `Answer with exactly one line, one of:\n` +
  `"NOTE <TICKER> <UNTIL>: <why, in a few words>" — TICKER is the one stock the entry is about (e.g. AVGO); UNTIL is "held" (while they hold it — the usual case for a stance on a holding), a date YYYY-MM-DD when the stance itself names when it stops ("until the December 9 earnings" → that day), or "next" (until they say something new about it — e.g. a plan for a stock they do not hold yet)\n` +
  `"SAVE: <why, in a few words>"\n` +
  `"DON'T: <why, in a few words>"`

export interface MemoryVerdict {
  save: boolean
  /** Not long-term memory but a note on this stock, holding as long as `until` says. */
  note?: { about: string; until: 'held' | 'date' | 'next'; untilAt: number | null }
  why: string
}

export async function judgeMemory(o: { userText: string; label: string; value: string; scope: string; about?: string }): Promise<MemoryVerdict> {
  const model = resolveModel(null)
  const turn = await runGrokTurn({
    model: model.id,
    instructions: RULE,
    input: [
      {
        type: 'message',
        role: 'user',
        content: [
          {
            type: 'input_text',
            text: `[The person's message]\n${o.userText.slice(0, 6000) || '(none: this turn was not started by the person)'}\n\n[The proposed entry — ${o.scope} memory${o.about ? `, about ${o.about}` : ''}]\n${o.label}: ${o.value}`,
          },
        ],
      },
    ],
    tools: [],
    reasoningEffort: clampEffort(model, 'low'),
  })
  return readVerdict(turn.text)
}

/** The judge's one line, read. Anything else is a DON'T. */
export function readVerdict(text: string): MemoryVerdict {
  const line = (text.trim().split('\n').find((l) => /^(SAVE|NOTE|DON'?T)\b/i.test(l.trim())) ?? text.trim()).trim()
  const why = (line.replace(/^(SAVE|DON'?T)\s*:?\s*/i, '').replace(/^NOTE\s+\S+\s+\S+\s*:?\s*/i, '').trim().slice(0, 200))
  const n = line.match(/^NOTE\s+\$?([A-Za-z0-9.^-]{1,15})\s+(held|next|\d{4}-\d{2}-\d{2})\b/i)
  if (n) {
    const until = /^\d/.test(n[2]) ? 'date' : (n[2].toLowerCase() as 'held' | 'next')
    // (a dated note holds through its day, in New York)
    const untilAt = until === 'date' ? Date.parse(`${n[2]}T23:59:59-05:00`) : null
    return { save: false, note: { about: n[1].replace(/\.US$/i, '').toUpperCase(), until: until === 'date' && !Number.isFinite(untilAt) ? 'next' : until, untilAt: Number.isFinite(untilAt) ? untilAt : null }, why: why || 'a stance on this stock' }
  }
  const save = /^SAVE\b/i.test(line)
  return { save, why: why || (save ? 'asked or lasting' : 'not asked, not lasting') }
}
