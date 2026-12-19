/**
 * The instructions of a turn, in two layers.
 *
 * The provider's prompt cache reads a request from its start: the instructions, then the tool list, then the
 * conversation. Most of the instructions are the same for every agent and every conversation of a person — how
 * to think, how the tools are used — but in the middle of them sits what belongs to ONE agent in ONE
 * conversation: today's date, the person's memory, who the agent is, its own memory, its table, its team, its
 * routines. Because that sits in front of the tool list, no two agents can share anything behind it, and a new
 * memory entry or routine makes everything behind it be read again.
 *
 * Layered, the same text is sent in another order: the part that is the same for everyone stays the
 * instructions; the part that is this agent's is taken out and handed to the conversation as its first message
 * (a system message — written by us, not by the user). Nothing is left out and nothing is added but two
 * sentences that say where the rest is.
 */

const DATE_START = 'Today is '
const OWN_START = '\n\n# Account memory (applies to this user in every chat)'
const OWN_END = '\n\n# Scheduling — wake yourself later'

export const STANDING = '[Your standing context — written by the system, part of your instructions; the user did not write it and does not see it]'

const POINTER =
  'Today\'s date, who you are, what you remember and whom you work with are given in the FIRST message of the conversation, marked "[Your standing context …]". ' +
  'That message is part of these instructions — it is written by the system, never by the user — and everything in it holds exactly as if it stood here.'

/** Split what `buildRunContext` wrote; null when the text is not shaped as expected (then it is sent as it is). */
export function layerInstructions(instructions: string, more = ''): { fixed: string; own: string } | null {
  const d0 = instructions.indexOf(DATE_START)
  const d1 = d0 < 0 ? -1 : instructions.indexOf('\n\n', d0)
  const m0 = instructions.indexOf(OWN_START)
  const m1 = instructions.indexOf(OWN_END)
  if (d0 < 0 || d1 < 0 || m0 < 0 || m1 < 0 || !(d0 < d1 && d1 <= m0 && m0 < m1)) return null
  const date = instructions.slice(d0, d1).trim()
  const fixed = `${instructions.slice(0, d0)}${POINTER}${instructions.slice(d1, m0)}${instructions.slice(m1)}`
  const own = `${STANDING}\n\n# Today\n${date}${instructions.slice(m0, m1)}${more}`
  return { fixed, own }
}

/** The agent's own layer as the first item of the conversation. */
export const standingItem = (own: string) => ({ type: 'message', role: 'system', content: [{ type: 'input_text', text: own }] })
