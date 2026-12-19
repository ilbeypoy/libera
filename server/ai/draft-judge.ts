/**
 * Whether the person asked for THIS card — an order or a worker — judged from their own words, not from a word list.
 *
 * A card is drafted only at the person's request: the agent of the moment must never decide to trade on its own.
 * The request used to be read off a list of words ("al", "sat", "worker kur"…) in the message alone, and a person who
 * wrote "tamam, artık order oluşturup bana sunabilirsin" after a long talk about buying a stock got no card — no listed
 * word — twice. The list still lets the plain cases through at once; when it does not, a short,
 * separate call reads the person's message with what was said just before it and the card the agent wants to draft,
 * and says whether they asked for that: the same stock, the same direction, in any words or language. A question, a
 * thought, "should I…?", a "don't" is not a request; when unsure, no card. A card is a draft: nothing reaches the broker
 * until the person confirms it on the card.
 */
import { clampEffort, resolveModel } from '../../shared/models'
// (the model call and the chat are reached when a card is judged, not when the trading tools load: imported at the top,
// they closed a loop through the tools and the workers that left a module half-made — scripts/test-workers.ts)

const RULE =
  `You decide whether the person asked for ONE card to be drafted for them: an order (buy or sell a stock) or a trading ` +
  `worker (a plan that buys/sells by rules). The card is a draft they still confirm themselves, but it must never be drafted ` +
  `unless they asked for it.\n\n` +
  `YES when their latest message — read with what the assistant said just before it — asks for this card to be made, in any ` +
  `words or language, even broken: "make the order", "order oluştur", "kartı çıkar", "do it", "tamam al", "go ahead", ` +
  `"buy it", "yap şunu", an approval of the very order the assistant had laid out. The card must be what they asked for: the ` +
  `same stock and the same direction (buy vs sell) — and for a worker, a worker.\n` +
  `NO when they only ask a question, ask whether to buy or sell ("should I…?", "alsam mı?"), think aloud, say not to, talk ` +
  `about a price, or when the card is for another stock, the other direction, or something they did not ask for. When unsure: NO.\n\n` +
  `Answer with exactly one line: "YES BUY: <why>", "YES SELL: <why>" or "NO: <why>" (a few words).`

/** The assistant's last answer before the person's latest message (what "do it" refers to). */
async function lastAnswer(chatId: string | undefined): Promise<string> {
  if (!chatId) return ''
  const { messagesPage } = await import('../lib/agents/db')
  const { messages } = await messagesPage(chatId, null, 6).catch(() => ({ messages: [] as { role: string; content: string }[] }))
  const before = messages.slice(0, messages.map((m) => m.role).lastIndexOf('user'))
  const a = [...before].reverse().find((m) => m.role === 'assistant' && m.content?.trim())
  return a ? a.content.trim().slice(-2500) : ''
}

export interface DraftVerdict {
  yes: boolean
  side: 'BUY' | 'SELL' | null
  why: string
}

/** Did the person ask for this card? Never throws: a judgement that cannot be had is a NO. */
export async function judgeDraft(o: { kind: 'order' | 'worker'; userText: string; chatId?: string; draft: string }): Promise<DraftVerdict> {
  try {
    const { runGrokTurn } = await import('./xai')
    const model = resolveModel(null)
    const before = await lastAnswer(o.chatId)
    const text =
      (before ? `[What the assistant said just before]\n${before}\n\n` : '') +
      `[The person's latest message]\n${o.userText.slice(0, 3000) || '(none)'}\n\n` +
      `[The card the assistant wants to draft — ${o.kind === 'order' ? 'an order' : 'a worker'}]\n${o.draft.slice(0, 1200)}`
    const turn = await runGrokTurn({
      model: model.id,
      instructions: RULE,
      input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text }] }],
      tools: [],
      reasoningEffort: clampEffort(model, 'low'),
    })
    return readDraftVerdict(turn.text)
  } catch (e) {
    return { yes: false, side: null, why: `it could not be checked (${String((e as Error)?.message ?? e).slice(0, 60)})` }
  }
}

/** The judge's one line, read. Anything else is a NO. */
export function readDraftVerdict(text: string): DraftVerdict {
  const line = (text.trim().split('\n').find((l) => /^(YES|NO)\b/i.test(l.trim())) ?? text.trim()).trim()
  const m = line.match(/^YES(?:\s+(BUY|SELL))?\b\s*:?\s*(.*)$/i)
  if (m) return { yes: true, side: m[1] ? (m[1].toUpperCase() as 'BUY' | 'SELL') : null, why: m[2].trim().slice(0, 160) || 'asked for it' }
  return { yes: false, side: null, why: line.replace(/^NO\b\s*:?\s*/i, '').trim().slice(0, 160) || 'not asked for' }
}

/** A card in a line, for the judge. */
export function describeDraft(spec: unknown): string {
  const s = (spec ?? {}) as Record<string, unknown>
  const pick = ['action', 'side', 'symbol', 'quantity', 'shares', 'sizing', 'orderType', 'type', 'limit', 'limitPrice', 'stop', 'name', 'broker', 'account', 'entry']
  const shown: Record<string, unknown> = {}
  for (const k of pick) if (s[k] != null) shown[k] = s[k]
  return JSON.stringify(Object.keys(shown).length ? shown : s)
}
