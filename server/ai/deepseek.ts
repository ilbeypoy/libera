import { env, hasDeepSeek } from '../env'

/*
 * DeepSeek client for the `ask_deepseek` tool — Grok gets a real SECOND OPINION from a
 * DIFFERENT model and can debate/critique with it. OpenAI-compatible /chat/completions;
 * the key stays server-side; the model is env-selectable (DS_MODEL). DeepSeek is a
 * reasoning model, so it returns reasoning_content alongside the answer.
 */
export type DeepSeekMode = 'second_opinion' | 'debate' | 'critique'

const SYSTEM: Record<DeepSeekMode, string> = {
  second_opinion:
    'You are DeepSeek, giving an INDEPENDENT second opinion to another AI (Grok) on a markets/finance question. Engage with the analysis you are given: say clearly where you AGREE, where you DIFFER, and why. Add anything important it missed. Ground claims, flag uncertainty, no hedging filler. Be concise and substantive.',
  debate:
    "You are DeepSeek, DEBATING another AI (Grok). Take the position/analysis given and argue the strongest COUNTER-case: what it gets wrong, what it overlooks, the risks it underweights. Concede genuinely strong points honestly. Be sharp but fair, and concise. If the context already contains an ONGOING exchange (earlier rounds of Grok↔DeepSeek), this is a continuing debate — respond directly to Grok's LATEST rebuttal: defend, refine, or concede your earlier points; do NOT just restate your opening case.",
  critique:
    "You are DeepSeek, CRITIQUING another AI (Grok)'s analysis. Pinpoint the weak links: hidden assumptions, missing risks, logical gaps, and factual errors. Be specific and constructive, not vague. Concise. If the context shows an ongoing exchange, engage with Grok's latest response rather than repeating prior points.",
}

export interface DeepSeekResult {
  ok: boolean
  answer: string
  reasoning?: string
  model: string
  usage?: { input?: number; output?: number }
  error?: string
}

const DS_TIMEOUT_MS = 60_000
const DS_MAX_TOKENS = 2000

export async function askDeepSeek(
  question: string,
  context: string | undefined,
  mode: DeepSeekMode,
  signal?: AbortSignal,
): Promise<DeepSeekResult> {
  if (!hasDeepSeek) {
    return { ok: false, answer: '', model: env.DS_MODEL, error: 'DeepSeek is not configured (DS_API_KEY missing).' }
  }
  const user = context
    ? `${question}\n\n--- Grok's current analysis / the relevant context ---\n${context.slice(0, 8000)}`
    : question

  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), DS_TIMEOUT_MS)
  const stop = () => ctrl.abort()
  if (signal) signal.addEventListener('abort', stop, { once: true })
  try {
    const res = await fetch(`${env.DS_BASE_URL.replace(/\/+$/, '')}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${env.DS_API_KEY}` },
      body: JSON.stringify({
        model: env.DS_MODEL,
        messages: [
          { role: 'system', content: SYSTEM[mode] },
          { role: 'user', content: user },
        ],
        max_tokens: DS_MAX_TOKENS,
        temperature: 0.4,
        stream: false,
      }),
      signal: ctrl.signal,
    })
    if (!res.ok) {
      const t = await res.text().catch(() => '')
      return { ok: false, answer: '', model: env.DS_MODEL, error: `DeepSeek ${res.status}: ${t.slice(0, 300)}` }
    }
    const data = (await res.json()) as {
      model?: string
      choices?: { message?: { content?: string; reasoning_content?: string } }[]
      usage?: { prompt_tokens?: number; completion_tokens?: number }
    }
    const msg = data.choices?.[0]?.message ?? {}
    const answer = (msg.content ?? '').trim()
    const reasoning = (msg.reasoning_content ?? '').trim() || undefined
    return {
      ok: !!answer,
      answer: answer || '(DeepSeek returned no content)',
      reasoning,
      model: data.model ?? env.DS_MODEL,
      usage: { input: data.usage?.prompt_tokens, output: data.usage?.completion_tokens },
    }
  } catch (e) {
    const aborted = e instanceof Error && e.name === 'AbortError'
    return { ok: false, answer: '', model: env.DS_MODEL, error: aborted ? 'DeepSeek timed out' : e instanceof Error ? e.message : String(e) }
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', stop)
  }
}
