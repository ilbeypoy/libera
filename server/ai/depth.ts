/**
 * How much thought an Auto turn gets — decided by reading the message, not by its length.
 *
 * Until 2026-10-08 Auto thought hard about every message longer than 64 characters. A spoken "set an alarm for the
 * morning of 9 December, and one before the close" is longer than that: it ran at the highest level, and the
 * research machinery that level switches on (a plan, a gate that holds the answer back until the plan is ticked, a
 * forced synthesis step) turned two alarms into 13 000 tokens of thinking and three and a half minutes. Length says
 * nothing about depth, and neither does a list of words. So a short, separate call reads the message — with the
 * answer before it, since "yes, do it" is as deep as what it approves — and says QUICK or DEEP. When it cannot be
 * asked, or is unsure, the turn thinks: being slow is cheaper than being wrong about money.
 *
 * It is asked of the newest model, the one every answer is written with — which takes 7–17 s even for this one line
 * (measured 2026-10-08: 3–4 s to its first token, 185–450 tokens of thought at its lowest level). So nobody waits for
 * it: the turn starts as real work at once, and a QUICK that comes back while the first step is still only thinking
 * stops that step and takes the turn at the low level instead (./run, depthNow). On 32 clear messages from real use it
 * called no real question QUICK; the ones it gets wrong the other way only take as long as before.
 */
import { runGrokTurn } from './xai'
import { clampEffort, resolveModel } from '../../shared/models'

const RULE =
  `You decide how much thought an assistant should put into its next answer in a chat about money and the markets. ` +
  `Thinking hard takes minutes; thinking little takes seconds.\n\n` +
  `First: when the message approves or answers what the assistant offered or asked just before ("yes", "go ahead", "start", ` +
  `"onaylıyorum başlat"), judge by THAT work — research, a scan, an analysis or a report is DEEP; setting an alarm or a ` +
  `routine is QUICK. The same when it says the assistant stopped or did not finish ("did you stop?", "durdun mu?"): judge by ` +
  `the work left undone.\n` +
  `Answer QUICK only when the message is one of these and nothing more:\n` +
  `- set, change, pause or remove an alarm, reminder, routine, watcher, note or watchlist entry (what it should check LATER is not work now);\n` +
  `- undo or fix an entry they describe (a trade recorded by mistake, a wrong note);\n` +
  `- show or list something that already exists (their holdings, their routines, their memory);\n` +
  `- state their own stance or decision as a statement, asking nothing ("we'll wait", "we'll hold these long term");\n` +
  `- greet, thank, scold or joke, or say who should answer or how;\n` +
  `- ask about the assistant itself or the app (what it will do, why it wrote twice, whether it can see something);\n` +
  `- ask about the assistant's own answer just before — why it concluded that, what it meant, to say it again more simply — when ` +
  `that answer already holds what is needed and nothing new is asked for ("why?", "I didn't get why you said no").\n` +
  `A "why?" about the assistant's own conclusion is QUICK; a "why did it move?" about the market is DEEP.\n` +
  `Everything else is DEEP — above all ANY question about a stock, the market, a position, earnings or money, however short: why ` +
  `something moved, what the assistant expects or thinks, whether a view or an expectation still holds ("still the same, right?"), ` +
  `whether something is enough, what one would do, where to put a level; a complaint that an answer missed what was asked (it has ` +
  `to be done again, properly); any request to research, compare, read or write something up — even when it also says who should do ` +
  `which part; and a short "yes / go ahead / start" ` +
  `after the assistant offered to do work.\n` +
  `When unsure: DEEP.\n` +
  `Answer with exactly one line: "QUICK: <why, in a few words>" or "DEEP: <why, in a few words>".`

export interface Depth {
  deep: boolean
  why: string
  ms: number
}

/** Read the message (and the answer it follows) and say whether the turn should think hard. Never throws.
 *  It is asked of the newest model — the one every answer is written with — at its lowest level. */
export async function judgeDepth(o: { userText: string; before?: string; files?: number }, timeoutMs = 60000): Promise<Depth> {
  const t0 = Date.now()
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    const model = resolveModel(null)
    const before = (o.before ?? '').trim()
    const text =
      (before ? `[The assistant's previous answer — its end]\n${before.length > 1500 ? `…${before.slice(-1500)}` : before}\n\n` : '') +
      `[The person's message${o.files ? ` — with ${o.files} file(s) attached` : ''}]\n${o.userText.slice(0, 4000)}`
    const turn = await runGrokTurn(
      {
        model: model.id,
        instructions: RULE,
        input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text }] }],
        tools: [],
        reasoningEffort: clampEffort(model, 'none'),
      },
      { signal: ctrl.signal },
    )
    const line = (turn.text.trim().split('\n').find((l) => /^(QUICK|DEEP)\b/i.test(l.trim())) ?? turn.text.trim()).trim()
    const deep = !/^QUICK\b/i.test(line)
    return { deep, why: line.replace(/^(QUICK|DEEP)\s*:?\s*/i, '').trim().slice(0, 160) || (deep ? 'unsure' : 'mechanical'), ms: Date.now() - t0 }
  } catch (e) {
    return { deep: true, why: `could not be judged (${String((e as Error)?.message ?? e).slice(0, 60)})`, ms: Date.now() - t0 }
  } finally {
    clearTimeout(timer)
  }
}
