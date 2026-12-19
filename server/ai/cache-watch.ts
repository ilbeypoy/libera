/**
 * What of OURS changed between two requests of one conversation lane.
 *
 * The provider's prompt cache matches a request from its very start: the effort level, then the
 * instructions, then the tool list, then the conversation. Whatever differs first is where reading
 * from cache stops, and everything after it is processed again at the full price. So when a step
 * comes back with little read from cache, the question is always the same: did we change something
 * in front, or did the provider not have it (a server that had not seen this conversation, or an
 * entry it dropped)? This keeps, per lane, a fingerprint of the last request and says which.
 */
import { createHash } from 'node:crypto'

interface Print {
  effort: string
  instructions: string
  tools: string
  items: string[]
  at: number
}

const seen = new Map<string, Print>()
const KEEP_MS = 3 * 3600_000
const sha = (s: string) => createHash('sha1').update(s).digest('base64url').slice(0, 12)

/** Compare this request with the lane's last one, remember it, and say what changed in front (in a few words). */
export function prefixChange(lane: string, req: { instructions: string; tools: unknown[]; input: unknown[]; reasoningEffort?: string }, now = Date.now()): string {
  const next: Print = {
    effort: req.reasoningEffort ?? '-',
    instructions: req.instructions,
    tools: JSON.stringify(req.tools),
    items: req.input.map((it) => sha(JSON.stringify(it))),
    at: now,
  }
  const prev = seen.get(lane)
  seen.set(lane, next)
  if (seen.size > 400) for (const [k, v] of seen) if (now - v.at > KEEP_MS) seen.delete(k)
  if (!prev) return 'first-in-lane'
  const idle = Math.round((now - prev.at) / 1000)
  const after = idle >= 120 ? ` idle=${idle}s` : ''
  if (prev.effort !== next.effort) return `effort:${prev.effort}>${next.effort}${after}`
  if (prev.instructions !== next.instructions) {
    let c = 0
    while (c < prev.instructions.length && prev.instructions[c] === next.instructions[c]) c++
    return `instructions@${c}/${next.instructions.length}${after}`
  }
  if (prev.tools !== next.tools) {
    let c = 0
    while (c < prev.tools.length && prev.tools[c] === next.tools[c]) c++
    return `tools@${c}/${next.tools.length}${after}`
  }
  let k = 0
  while (k < prev.items.length && k < next.items.length && prev.items[k] === next.items[k]) k++
  // (the last item of a step is a note that is replaced by the next step: losing only that one is the normal case)
  if (k < prev.items.length - 1) return `conversation@${k}/${prev.items.length}${after}`
  return `kept${after}`
}
