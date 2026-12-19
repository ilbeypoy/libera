import { env } from '../env'
import { resolveModel } from '../../shared/models'
import { runGrokTurn } from './xai'
import { toInputItem } from './run'
import { getChat, listMessages, getChatSummary, setChatSummary, setMessageMeta } from '../db'
import { COMPACT_KEEP_RECENT, compactLimit, compactedContext, estimateContextTokens, type CompactSetting, type ContextUsage } from '../../shared/compaction'
import type { ChatMessage } from '../../shared/types'

/**
 * Conversation compaction: summarize the older
 * messages into a faithful, structured recap so the AI can keep going without the
 * full transcript. The user keeps seeing every message; only what we send the model
 * shrinks to (summary + the last COMPACT_KEEP_RECENT messages).
 */

const SUMMARY_INSTRUCTIONS =
  `You are compacting a long conversation between a user and **Libera**, an AI investment-research ` +
  `assistant, so it can continue without exceeding the context window. Produce a faithful, ` +
  `information-dense recap that lets Libera carry on seamlessly.\n\n` +
  `RULES: Include ONLY what actually appears — never invent facts, numbers, or intent. Preserve the ` +
  `user's exact requests and every concrete figure (tickers, prices, levels, metrics, dates). Be ` +
  `concise but lose nothing decision-relevant. Output ONLY the summary, using these sections (skip ` +
  `a section only if genuinely empty):\n\n` +
  `## Intent\nWhat the user is ultimately trying to do or decide.\n\n` +
  `## Key facts & data\nConcrete tickers, prices, levels, metrics, theses, and conclusions established — with the numbers.\n\n` +
  `## Decisions & actions\nTrades recorded, holdings/levels changed, charts shown, memory saved, searches run — anything done.\n\n` +
  `## User messages\nA chronological, condensed list of EVERY user message/request, preserving their exact asks.\n\n` +
  `## Open threads\nUnanswered questions, follow-ups, and pending tasks.\n\n` +
  `## Current focus\nWhat was being discussed at the end / where to pick up next.`

function transcript(messages: ChatMessage[]): string {
  return messages
    .filter((m) => (m.role === 'user' || m.role === 'assistant') && m.content?.trim())
    .map((m) => `${m.role === 'user' ? 'User' : 'Libera'}: ${m.content.trim()}`)
    .join('\n\n')
}

export interface CompactResult {
  compactedAt: number
  summary: string
  usage: { input: number; output: number }
  /** The context after it (the meter's new reading), when the chat had a measured one. */
  context?: ContextUsage
}

/**
 * Should this chat compact now? On the context its last answer measured (xAI's own prompt count +
 * the answer); a chat without a measurement yet falls back to the text estimate.
 */
export function shouldCompact(
  last: ChatMessage | null | undefined,
  live: ChatMessage[],
  summary: string | null,
  modelId: string | null | undefined,
  choice: CompactSetting | null = null,
): boolean {
  const c = last?.meta?.context
  const used = c?.tokens ?? estimateContextTokens(live, summary)
  const limit = c?.limit ?? compactLimit(resolveModel(modelId), choice)
  return used > limit
}

async function summarize(
  messages: ChatMessage[],
  prevSummary: string | null,
  focus?: string,
): Promise<{ summary: string; usage: { input: number; output: number } }> {
  let instructions = SUMMARY_INSTRUCTIONS
  if (prevSummary?.trim()) {
    instructions +=
      `\n\nAn earlier portion of this same conversation was already summarized below. Fold it into a ` +
      `single, updated summary that covers both it and the new messages:\n"""\n${prevSummary.trim()}\n"""`
  }
  if (focus?.trim()) instructions += `\n\nThe user asked you to focus the summary especially on: ${focus.trim()}`

  const turn = await runGrokTurn(
    {
      model: resolveModel(null).id,
      instructions,
      input: [toInputItem('user', `Conversation to summarize:\n\n${transcript(messages)}`)],
      tools: [],
      // Summarization is faithful transcription work, not problem solving — without
      // this the API silently defaults to HIGH reasoning effort.
      reasoningEffort: 'low',
    },
    {},
  )
  return { summary: turn.text.trim(), usage: { input: turn.usage?.input ?? 0, output: turn.usage?.output ?? 0 } }
}

/**
 * Compact a chat: summarize everything except the last COMPACT_KEEP_RECENT messages
 * (folding in any prior summary), then persist the new summary + boundary. Returns
 * null when there's nothing meaningful left to compact.
 */
export async function compactChat(chatId: string, focus?: string): Promise<CompactResult | null> {
  const chat = await getChat(chatId)
  if (!chat) return null
  const all = await listMessages(chatId)
  const live = chat.compactedAt != null ? all.filter((m) => m.createdAt > chat.compactedAt!) : all
  if (live.length <= COMPACT_KEEP_RECENT + 1) return null // not enough to bother

  const toSummarize = live.slice(0, live.length - COMPACT_KEEP_RECENT)
  if (!toSummarize.length) return null

  const { summary, usage } = await summarize(toSummarize, await getChatSummary(chatId), focus)
  if (!summary) return null

  const compactedAt = toSummarize[toSummarize.length - 1].createdAt
  await setChatSummary(chatId, summary, compactedAt)
  // The meter's new reading: the fixed parts stay, the conversation is now the summary + what was kept.
  const kept = live.slice(live.length - COMPACT_KEEP_RECENT)
  const measured = [...kept].reverse().find((m) => m.role === 'assistant' && m.meta?.context)
  let context: ContextUsage | undefined
  if (measured?.meta?.context) {
    const chars = summary.length + kept.reduce((a, m) => a + (m.meta?.quiet ? 0 : (m.content?.length ?? 0)), 0)
    context = compactedContext(measured.meta.context, chars)
    await setMessageMeta(measured.id, { context })
  }
  return { compactedAt, summary, usage, context }
}
