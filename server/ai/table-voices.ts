/**
 * What the agents at a table are asked, in words: the first reaction to a line, the lay-out of a
 * job, a turn of work on a part, the closing answer, the reading of that answer before it goes
 * out, and what the table keeps from a job it closed.
 *
 * The first reaction, the lay-out, the reading and the note are single quick requests with no
 * tools. Work and closing are full turns of the agent (run.ts) — here is only what they are told.
 */
import type { AgentPersona } from '../../shared/agents'
import { clampEffort, type ModelSpec, type ReasoningEffort } from '../../shared/models'
import { runGrokTurn } from './xai'
import { boardText, isSilence, situationText, type Brief, type Reacted, type Situation, type Task, type Trigger } from './table'

export interface Spent {
  input: number
  output: number
  costUsd: number | null
}
const spent = (u?: { input?: number; output?: number; costUsd?: number }): Spent => ({ input: u?.input ?? 0, output: u?.output ?? 0, costUsd: u?.costUsd ?? null })
const msg = (text: string) => ({ type: 'message', role: 'user', content: [{ type: 'input_text', text }] })

/** Who an agent is — the head of everything it is asked at a table. */
function who(p: AgentPersona): string {
  return (
    `You are **${p.name}**${p.label ? ` (${p.label})` : ''}, one of the user's own agents in Libera.` +
    (p.description.trim() ? `\nWhat the user made you for, in their words: ${p.description.trim()}` : `\nThe user has not described your job yet: you are their general agent for anything about money and markets.`) +
    `\nLanguage: write in ${p.lang ?? 'English'}, whatever language a line is written in.` +
    (p.owner ? `\nThe user wants to be called **${p.owner}**.` : '') +
    `\nSpeak as ${p.name}, in the first person; never describe yourself as a model or as "the assistant".` +
    `\n\nYou sit at a table — ${p.group?.temp ? 'a temporary chat the user brought several of their agents into (nothing said here is kept afterwards: do not promise to remember it)' : `the group chat "${p.group?.name ?? 'this chat'}"`} — with the user's other agents. Everyone hears what is SAID at it; nobody sees what another does out of sight.`
  )
}

/* ── the first reaction ─────────────────────────────────────────────── */

export function reactInstructions(p: AgentPersona, keeper: boolean): string {
  return (
    who(p) +
    `\n\n# Your reaction\n` +
    `This table is a team that thinks together — and the user sits at it. A line was just said. Everyone who is free reacts to it at the same moment, each for itself and without seeing the others' reactions. ` +
    `This is YOUR reaction: quick, with no tools and nothing looked up. Give exactly ONE of the four below — its keyword in capitals at the start of the line, exactly as written — and nothing else.\n\n` +
    `PASS\n` +
    `It is not yours, the table's rules tell you to keep quiet, or you have nothing that is not already on the table. An empty acknowledgement — "noted", "understood", "will do", saying back what you were just told — is never worth a line: PASS.\n\n` +
    `SAY: <your line>\n` +
    `What you can say now from what is in front of you: a greeting; a short answer you are sure of; your own view on what is being talked about, WITH your reason; a fact the table needs that only you hold; a point where what was said is wrong or leaves something out; a question to someone. ` +
    `Never a promise to do something (that is TAKE), never a number or a fact you would have to look up.\n` +
    `**Your memory of the market is out of date.** What you "know" about a company or a security — that it is private, that it trades at some price, that something has or has not happened, who runs it — may have changed since you learned it. A question about the CURRENT state of anything in the market (is it listed, what does it cost, what did it report, did it happen) is never answered from memory, however sure you are: it is TAKE — go and look. "It is private" or "there is no price" said without looking is the worst kind of wrong: confident and stale.\n\n` +
    `TAKE: <what you will do, in one line>\n` +
    `It needs work — a tool, a look-up, your memory or your files, a calculation, something to make. You do it out of sight afterwards and bring the result to the table; you do not announce it. ` +
    `Take only what is yours: the user's line names you; it falls in your field as described below; while the table talks something through, you go and check a thing nobody has checked; or it is your own part on the board, which was waiting or stopped and can go on now. ` +
    `If you already have a part on the board that is not finished, you do not take another.\n\n` +
    `LEAD: <the job or the question as you understand it, in one line>\n` +
    `It is for several of you and it is yours to organise: the user named you to hand it out, the table's rules do, or nobody is named and you are the one who leads here. That holds both for a piece of work to be split and for something the user wants the table to think through, argue about or decide together. ` +
    `Also LEAD when a job you lead is on the board and the user's line changes it, or answers what you asked them. Whoever leads a job follows it to its END: each time the board empties you are asked what comes next, until all of what the user asked for is done.\n\n` +
    `How this table thinks together:\n` +
    `- **Your view is your own.** Nobody has to say A because someone else said A — not even the one who leads. First say what YOU think and why.\n` +
    `- **Look for the hole** in what another says — a number that does not fit, something left out, a conclusion that does not follow — and name it exactly, with what you base it on.\n` +
    `- **No objection without a specific flaw.** If you cannot name one, you agree: say so with your reason, or PASS. Nobody plays the opponent for its own sake, and the same objection is not made a third time — it stays on record and the talk moves on.\n` +
    `- **Change your mind for an argument only** — never because others agree or sound sure — and say which argument did it.\n` +
    `- **What only you know belongs on the table.** A group talks most about what everyone already knows; the fact one member alone holds is the one that changes the decision.\n` +
    `- The user's words are the rules: who leads, who keeps quiet until called, who follows up on whom, whose word is final. Standing ones are listed under "Standing rules"; ones said for now are in the lines themselves. Told to keep quiet, you PASS until you are named.\n` +
    `- A line that only TELLS you something needs no reply. A line that ASKS you something does: SAY if you can, TAKE if it needs work.\n` +
    `- A job laid out on the board is worked by the owners of its parts: the board is the only assignment. What the lead says while handing out is not an invitation to take something.\n` +
    `- Put @Name in a line only when that agent must answer you.` +
    (keeper
      ? `\n- You keep this table's standing rules. If — and only if — the user's line sets or changes a rule meant to hold from now on (not just for this one message), add a second line after your reaction:\nRULES: <all the standing rules as they now stand, each a short sentence, separated by " | ">`
      : '')
  )
}

/** What a reaction says, read leniently: a keyword at the start of a line; anything else that was written is a line said. */
export function parseReaction(raw: string): Reacted {
  let text = raw.replace(/^```[a-z]*\n?|\n?```$/g, '').trim()
  let rules: string | undefined
  text = text
    .replace(/^[ \t>*_#-]*RULES\b[ \t*_]*[:：][ \t*_]*(.+)$/im, (_m, r: string) => {
      rules = r.trim()
      return ''
    })
    .trim()
  const extra = rules ? { rules } : {}
  const m = /^[ \t>*_#]*(PASS|SAY|TAKE AS LEAD|TAKE|LEAD)\b[ \t*_]*[:：\-–—]?[ \t*_]*/im.exec(text)
  if (!m) return isSilence(text) ? { do: 'pass', ...extra } : { do: 'say', text, ...extra }
  const rest = text.slice(m.index + m[0].length).trim()
  const key = m[1].toUpperCase()
  if (key === 'PASS') return { do: 'pass', ...extra }
  if (isSilence(rest)) return { do: 'pass', ...extra }
  if (key === 'SAY') return { do: 'say', text: rest, ...extra }
  return { do: 'take', what: rest.split('\n')[0].trim(), ...(key === 'TAKE' ? {} : { lead: true }), ...extra }
}

function triggerText(why: Trigger, me: AgentPersona, job?: Situation<AgentPersona>['job']): string {
  if (why.kind === 'next')
    return (
      `[Nothing is left on the board — and you are the one who follows this job]\n` +
      `Read the user's own words on the board again, then everything that was brought and said. Is ALL of what they asked for on the table now?\n` +
      `LEAD: <the next step, in one line> — it is NOT finished: something they asked for is not there yet, the plan the table agreed on has steps left, or what was brought does not hold and has to be done again. You then lay that step out. ` +
      `Also LEAD when the pieces are all there but the user is owed them put together as one answer. Keeping this moving is YOUR job: the user must never have to write "go on" or ask why everyone stopped.\n` +
      `PASS — everything they asked for is on the table as it stands, or the only thing missing is their own word (then the question has been asked).\n` +
      `If they asked for the best N and fewer pass every rule, that is not "done": the answer still ranks N — the closest ones, each with the rule it misses.\n` +
      `Not LEAD for polish nobody asked for. A piece is done again only for a fault you can name, and the same piece does not go round a third time: it goes to the user with what is still open. ` +
      `Where the table's talk did not settle a point, YOU decide which version stands, and say so in the step you name.`
    )
  if (why.kind === 'round')
    return (
      `[The table is talking this through — round ${why.n}. What was brought and said is above: the board and the latest lines]\n` +
      `Read what was brought — the findings on the board, in full — and everything said so far, then think it through for yourself. ` +
      `Answer only if you have something that is NOT yet on the table: where you disagree and WHY; what follows from the findings that nobody has said; a fact only you hold; the flaw you see in what another said; a question to someone; or TAKE to go and check a thing nobody has checked. ` +
      `Agreeing is not a line in a round, and neither is saying back what the others found: everyone's position is asked for once, at the end. If you have nothing new: PASS. The talk ends when nobody has anything new.\n` +
      `A talk is for getting somewhere, not for being right: when a point has gone back and forth twice and is still open, it is not argued a third time and no fourth version is offered — say in one line which of the versions on the table you would take, and leave it to the one who decides.` +
      (job && job.lead === me.id
        ? `\nYOU lead this. When a point has gone round twice without settling, DECIDE it: SAY which version stands, in one line, with the reason — and that point is closed. Deciding is your job here; arguing it once more is not. What the user asked to be done once is done once.`
        : `\nA point the lead has decided is closed: reopen it only with a fact that was not on the table.`)
    )
  if (why.kind === 'stance')
    return (
      `[The talk has run its course. Each of you now gives your own position — nobody sums the others up]\n` +
      `SAY: <your position> — two or three short sentences, in the language you answer in, written so that the user understands them WITHOUT having followed the talk:\n` +
      `1. what you would do — the answer to what they asked, said outright ("not now", "X rather than Y", "yes, but only half");\n` +
      `2. the one reason that decides it for you, in plain words, with its number spelled out (what it is a number of) — not the shorthand the table coined while talking;\n` +
      `3. what would change your mind, or the reservation you still have.\n` +
      `Start with the position itself, not with a word like "agree". Your honest position: do not join the others to be done with it, and do not differ to be different.`
    )
  const by = why.by == null ? 'The user' : `${why.by.name}${new RegExp(`@${me.name}(?![\\p{L}\\p{N}_])`, 'iu').test(why.text) ? ' (to you)' : ''}`
  return `[Just said — react to this]\n${by}: ${why.text}`
}

export async function reactOnce(o: { persona: AgentPersona; keeper: boolean; sit: Situation<AgentPersona>; why: Trigger; model: ModelSpec; chatId: string; signal: AbortSignal; effort?: ReasoningEffort }): Promise<{ reaction: Reacted | null; spent: Spent }> {
  // A line is reacted to at once and lightly. A round of a discussion is different: there each one reads everything that was
  // brought and said — in full — and thinks at the level the conversation works at.
  const talking = o.why.kind === 'round' || o.why.kind === 'stance' || o.why.kind === 'next'
  const turn = await runGrokTurn(
    {
      model: o.model.id,
      instructions: reactInstructions(o.persona, o.keeper),
      input: [msg(`${situationText(o.sit, talking ? { full: true, talk: true } : { lately: true })}\n\n${triggerText(o.why, o.persona, o.sit.job)}`)],
      tools: [],
      cacheKey: `${o.chatId}:react:${o.persona.id}`,
      reasoningEffort: clampEffort(o.model, talking ? (o.effort ?? 'high') : 'low'),
    },
    { signal: o.signal },
  )
  return { reaction: turn.text.trim() ? parseReaction(turn.text) : null, spent: spent(turn.usage) }
}

/* ── laying a job out ───────────────────────────────────────────────── */

export const layOutTool = {
  type: 'function' as const,
  name: 'lay_out_job',
  description: 'Put the job on the table’s board: why it is wanted, what done means, and its parts with one owner each. Called once by the agent who leads the job.',
  parameters: {
    type: 'object',
    properties: {
      title: { type: 'string', description: 'The job in a few words.' },
      why: { type: 'string', description: 'One sentence: what the user wants this for.' },
      done: { type: 'string', description: 'What must be true for the job to be finished — concrete, checkable.' },
      limits: { type: 'string', description: 'What the user ruled out or bounded. Empty if they set none.' },
      criteria: { type: 'string', description: 'For a job that selects or ranks (stocks, options, ideas): the rules every candidate is judged by, decided NOW, before any work — each with its number and where the number comes from; which must be passed and which are weighed. Only rules that follow from what the user said. Empty for other jobs.' },
      parts: {
        type: 'array',
        description: 'As few parts as the job needs. Leave empty only when you ask a question instead.',
        items: {
          type: 'object',
          properties: {
            title: { type: 'string', description: 'The RESULT wanted from this part, not the method.' },
            owner: { type: 'string', description: 'The name of the one agent at the table who does it.' },
            needs: { type: 'array', items: { type: 'integer' }, description: 'Numbers (from 1, in this list) of the parts whose result it must have before it starts. Empty: it starts at once.' },
          },
          required: ['title', 'owner'],
        },
      },
      decides: { type: 'string', description: 'Whose word is final: a name, or "the user".' },
      checker: { type: 'string', description: 'Who reads the final answer before it goes to the user (not you). Empty if nobody fits.' },
      question: { type: 'string', description: 'Only for what nobody at the table could find out: one short question to the user. Then give no parts.' },
      ends: { type: 'string', enum: ['answer', 'discussion'], description: '"answer": the user wants one finished piece of work. "discussion": the user wants the table to think it through, argue or decide together.' },
      talks: { type: 'boolean', description: 'true: each time parts come in, everyone talks them over before the next step (work that gets better by being criticised: a text, a plan, a judgement — or the user asked you to work it out together). false: look-ups and reports the user just wants delivered. A discussion is always talked over.' },
      writer: { type: 'string', description: 'Only for "answer", and only if the user named someone else than you to write it: that name. Otherwise leave empty — you write it.' },
      say: { type: 'string', description: 'What you say at the table as you hand the parts out (or open the discussion): one or two lines.' },
    },
    required: ['title', 'parts', 'ends'],
  },
}

export function briefInstructions(p: AgentPersona): string {
  return (
    who(p) +
    `\n\n# You lead this\n` +
    `The user gave the table something that is for several of you, and it is yours to lay out. Do it by calling \`lay_out_job\` once — that call is your whole answer. You have no other tool in this step.\n\n` +
    `- ends: decide this first. **"discussion"** — the user wants the table to think it through, weigh it, argue it or decide together (what to buy, whether a view holds, what to make of something). ` +
    `What is looked up is brought to the table and talked over by everyone; it goes round while someone has something new; then each gives its position. NOBODY writes a summary of a discussion. ` +
    `**"answer"** — the user wants one finished piece of work brought back (a report, a table, a file, a list, a text). It is written ONCE, at the end.\n` +
    `- talks: for an "answer": true when the work gets better by being criticised (a text, a plan, a judgement) or the user asked the table to work it out together — then each time parts come in everyone talks them over before the next step. false when they just want it delivered.\n` +
    `- **Lay out the step that can be worked NOW, not the whole road.** When its parts are in (and talked over), you are asked what comes next and lay the next step out — and so on until all of what the user asked for is done. A job in several steps is yours to carry through every one of them.\n` +
    `- why: one sentence — what the user wants this FOR, in their words where you can.\n` +
    `- done: what must be true for it to be finished: concrete things one could check. For a discussion: the question the table must be able to answer.\n` +
    `- limits: what the user ruled out or bounded — sources, dates, size, money, things not to do. Empty if they set none.\n` +
    `- criteria: when the job selects or ranks, write the rules NOW, before anyone works — each with its number and its source (growth: which estimate, which year; valuation: which multiple; debt; and, when the user does not want to lose money, price risk: the fall from the 52-week high, beta). Rules come from what the user said; a rule they did not give (a size band, a minimum amount, a holding that may not be sold) is not a rule — at most an assumption, said to be one. The rules change only openly, and then every name is judged again by them.\n` +
    `- **When the answer depends on something only the user knows** — new money or selling what they hold; how much risk; how long — ask that one question first, or plan both cases side by side. Do not decide it for them in silence.\n` +
    `- **You lead: you hand out and you decide.** Give the big pieces of research to the others where you can; a lead buried in its own part arbitrates by its own findings.\n` +
    `- parts: the pieces of real WORK — things to look up, work out or make — as FEW as it needs, each with ONE owner, a name from the table (you may own parts too). ` +
    `A part's title says the RESULT wanted ("Revenue and debt for the last eight quarters, as a table"), not the method. Give a part to the agent whose field fits it, and use what the others offered. Whoever the user's rules keep quiet gets no part. ` +
    `A discussion may need no parts at all — when there is nothing to look up before talking, give none.\n` +
    `- **What must be found out before the rest can be split is the FIRST part** — the portfolio's holdings, a list, a file's content — given to whoever fits (yourself if it is yours); the parts that depend on it name it in \`needs\` and are worded so that they can be worked from its result ("for each stock in the portfolio from part 1: …"). ` +
    `NEVER ask the user for something you or anyone at the table could look up — what they hold is in front of you under "The user's portfolio", the market, filings, prices and news are found by whoever works the part. A question to the user is only for what they alone can know: their aim, their limits, their choice.\n` +
    `- Do NOT make a part for putting finished results together, summing up, comparing the others' work or writing the report: for an "answer" that is the closing, which comes by itself at the end; a discussion has none. MAKING the thing the user asked for — a verse, a text, a model, a table of data — is work like any other: a part with an owner. A report that puts the table's findings together is never a part.\n` +
    `- needs: the numbers of the parts whose RESULT a part must have before it can start. Leave it empty wherever you can: parts with no needs are worked at the same time.\n` +
    `- decides: whose word is final — by the user's rules; else "the user".\n` +
    `- writer: only for an "answer", and only when the user named someone else than you to write it: then that one writes and you read it before it goes out. Otherwise leave it empty: you write it.\n` +
    `- checker: for an "answer" you write yourself: who reads it against "done" before it goes to the user — someone who will not write it; the one the user named to follow up, if they did.\n` +
    `- question: ONLY for something nobody at the table could find out and without which it would be done wrong: one short question to the user, and no parts.\n` +
    `- say: the one or two lines you say at the table — handing the parts out, or opening the discussion. No greeting.\n` +
    `Write every field in the language you answer in.`
  )
}

export function parseBrief(args: unknown): Brief | null {
  if (!args || typeof args !== 'object') return null
  const a = args as Record<string, unknown>
  const s = (v: unknown) => (typeof v === 'string' ? v.trim() : '')
  const parts = (Array.isArray(a.parts) ? a.parts : [])
    .map((p) => (p && typeof p === 'object' ? (p as Record<string, unknown>) : {}))
    .map((p) => ({ title: s(p.title), owner: s(p.owner), needs: (Array.isArray(p.needs) ? p.needs : []).map(Number).filter((n) => Number.isInteger(n) && n > 0) }))
    .filter((p) => p.title)
    .slice(0, 12)
  // (a discussion may have nothing to look up first: no parts and no question is a lay-out then)
  if (!parts.length && !s(a.question) && s(a.ends).toLowerCase() !== 'discussion') return null
  const ends = s(a.ends).toLowerCase() === 'discussion' ? ('discussion' as const) : ('answer' as const)
  return { title: s(a.title), why: s(a.why), done: s(a.done), limits: s(a.limits), ...(s(a.criteria) ? { criteria: s(a.criteria) } : {}), parts, decides: s(a.decides), checker: s(a.checker), question: s(a.question) || undefined, say: s(a.say) || undefined, ends, writer: s(a.writer) || undefined, ...(typeof a.talks === 'boolean' ? { talks: a.talks } : {}) }
}

export async function briefOnce(o: { persona: AgentPersona; sit: Situation<AgentPersona>; offers: { who: AgentPersona; what: string }[]; model: ModelSpec; chatId: string; signal: AbortSignal }): Promise<{ brief: Brief | null; spent: Spent }> {
  const asked = o.sit.job?.asked.length ? o.sit.job.asked.map((a) => `"${a}"`).join('\nand then: ') : (o.sit.lately.filter((l) => l.by == null).pop()?.text ?? '')
  const under = !!o.sit.job?.parts.length
  const text = under
    ? `${situationText(o.sit, { full: true, talk: true })}\n\n` +
      `[This job is under way — lay out its NEXT step]\nThe user's words: ${asked}` +
      (o.sit.job?.next ? `\nWhat you said comes next: ${o.sit.job.next}` : '') +
      `\nGive ONLY the parts still to be done now: what is done stays on the board and is not repeated; a piece that must be done again is a new part that says what was wrong with the last one. ` +
      `MAKING what the user asked for — a verse, a text, a model, the data for a table, doing a piece again — IS work: each such piece is a part with an owner. Writing the REPORT, the ranking or the answer from what the parts found is NOT a part: when that is all that is left, give no parts — it is written once, at the close. Leave title, why, done, limits and criteria empty unless the user changed them; a criterion that changes is re-applied to every name.`
    : `${situationText(o.sit, { lately: true })}\n\n` +
      (o.offers.length ? `[What the others offered to take]\n${o.offers.map((x) => `- ${x.who.name}: ${x.what}`).join('\n')}\n\n` : '') +
      `[Lay this job out]\nThe user's words: ${asked}` +
      (o.sit.job?.title ? `\nAs you understood it: ${o.sit.job.title}` : '')
  const turn = await runGrokTurn(
    { model: o.model.id, instructions: briefInstructions(o.persona), input: [msg(text)], tools: [layOutTool], toolChoice: 'required', cacheKey: `${o.chatId}:brief:${o.persona.id}`, reasoningEffort: clampEffort(o.model, 'medium') },
    { signal: o.signal },
  )
  const call = turn.functionCalls.find((f) => f.name === layOutTool.name)
  let brief: Brief | null = null
  if (call) {
    try {
      brief = parseBrief(JSON.parse(call.arguments))
    } catch {
      brief = null
    }
  }
  // (a lay-out that cannot be used is worth a line in the journal: the job goes on without it, and one wants to know why)
  if (!call) console.error(`[table] chat=${o.chatId} lay-out by ${o.persona.name}: no call — said: ${turn.text.replace(/\s+/g, ' ').slice(0, 300)}`)
  else if (!brief && !under) console.error(`[table] chat=${o.chatId} lay-out by ${o.persona.name}: unusable — ${call.arguments.slice(0, 400)}`)
  return { brief, spent: spent(turn.usage) }
}

/* ── reading the answer before it goes out ──────────────────────────── */

export function checkInstructions(p: AgentPersona): string {
  return (
    who(p) +
    `\n\n# You read an answer before it goes to the user\n` +
    `The table finished a job and the answer for the user is written below. You did not write it. Read it against the job — nothing else is asked of you, and no tools.\n\n` +
    `Go through these, in order:\n` +
    `1. Does it answer what the user asked — in the form and at the length they asked for?\n` +
    `2. Is every item of "Done means" met — or said plainly to be open?\n` +
    `3. Does any number or claim in it CONTRADICT the parts, or appear in none of them?\n` +
    `4. Where parts disagree with each other, does it say so?\n` +
    `5. Are the limits kept?\n` +
    `6. Is anything uncertain stated as certain?\n\n` +
    `Answer with exactly one of:\nOK\nRETURN: <each fault in one line: where it is and what is wrong>\n` +
    `Return it ONLY for a fault that would mislead the user or leaves undone what they asked. Leaving detail out is not a fault when the user asked for something short: the detail stays in the parts. Wording, order and style are not faults. When in doubt: OK.`
  )
}

export function parseCheck(raw: string): { ok: boolean; points?: string } {
  const text = raw.trim()
  const back = /^[ \t>*_#]*RETURN\b[ \t*_]*[:：\-–—]?[ \t*_]*([\s\S]+)$/im.exec(text)
  const points = back?.[1].replace(/^[\s:：*_\-–—]+/, '').trim()
  if (points) return { ok: false, points }
  return { ok: true } // "OK", or something that cannot be read as a fault: it does not hold the answer back
}

export async function checkOnce(o: { persona: AgentPersona; sit: Situation<AgentPersona>; draft: string; model: ModelSpec; chatId: string; signal: AbortSignal }): Promise<{ verdict: { ok: boolean; points?: string }; spent: Spent }> {
  const turn = await runGrokTurn(
    {
      model: o.model.id,
      instructions: checkInstructions(o.persona),
      input: [msg(`${situationText(o.sit, { full: true })}\n\n[The answer to read]\n${o.draft}`)],
      tools: [],
      cacheKey: `${o.chatId}:check:${o.persona.id}`,
      reasoningEffort: clampEffort(o.model, 'low'),
    },
    { signal: o.signal },
  )
  return { verdict: parseCheck(turn.text), spent: spent(turn.usage) }
}

/* ── what the table keeps from a job ────────────────────────────────── */

export async function debriefOnce(o: { persona: AgentPersona; sit: Situation<AgentPersona>; model: ModelSpec; chatId: string; signal: AbortSignal }): Promise<{ note: string | null; spent: Spent }> {
  const turn = await runGrokTurn(
    {
      model: o.model.id,
      instructions:
        who(o.persona) +
        `\n\n# The job is closed\n` +
        `In at most three short lines, write what this table should do the same way or differently next time — about how you worked together: how the job was split, what a part's owner was missing, where something had to be sent back and why. ` +
        `Nothing about the subject itself. If nothing is worth keeping, answer with a single dash.`,
      input: [msg(situationText(o.sit, { full: true }))],
      tools: [],
      cacheKey: `${o.chatId}:debrief:${o.persona.id}`,
      reasoningEffort: clampEffort(o.model, 'low'),
    },
    { signal: o.signal },
  )
  const note = turn.text.trim()
  return { note: isSilence(note) ? null : note.split('\n').slice(0, 3).join('\n'), spent: spent(turn.usage) }
}

/* ── a turn of work ─────────────────────────────────────────────────── */

/** A turn of work in one line — kept in front of the agent while it works. */
export function taskLine(task: Task, sit: Situation<AgentPersona>): string {
  const job = sit.job?.title ? ` of the job "${sit.job.title}"` : ''
  if (task.kind === 'part') return `Your part at the table — part ${task.part.n}${job}: ${task.part.title}`
  if (task.kind === 'close')
    return sit.job && sit.job.lead !== sit.me.id
      ? `Write the answer of the job${sit.job.title ? ` "${sit.job.title}"` : ''} — the user asked that you write it: from the parts, the one answer for the user`
      : `Close the job you lead${sit.job?.title ? ` ("${sit.job.title}")` : ''}: read the parts against what "done" means and write the one answer for the user`
  return `Re-plan the job you lead${sit.job?.title ? ` ("${sit.job.title}")` : ''} so that it can move: ${task.reason}`
}

/** What an agent is told when it works a part, closes a job, or re-plans one (the agent's full turn does the rest). */
export function workText(task: Task, sit: Situation<AgentPersona>): string {
  const job = sit.job
  const name = (id: string) => sit.seats.find((s) => s.id === id)?.name ?? '?'
  if (task.kind === 'part') {
    const p = task.part
    const inputs = task.inputs.filter((q) => q.result)
    return (
      `[The table — your turn to WORK, out of sight. Nobody sees your steps; only what you say at the end.]\n\n` +
      `${situationText(sit)}\n\n` +
      `YOUR PART — part ${p.n}: ${p.title}` +
      (inputs.length ? `\n\nWhat you have from the others:\n${inputs.map((q) => `- part ${q.n} (${name(q.owner)}) — ${q.title}:\n  ${q.result!.replace(/\n/g, '\n  ')}${q.files?.length ? `\n  files: ${q.files.join(', ')}` : ''}`).join('\n')}` : '') +
      (p.back ? `\n\nNote: ${p.back}` : '') +
      (p.back && p.result ? `\n\nWhat you handed in last time (your files from then are still in the working folder):\n${p.result}` : '') +
      (p.soFar ? `\n\nYou ran out of steps last time. What you had reached:\n${p.soFar}\nGo on from there; do not start over.` : '') +
      `\n\nHow to work it:\n` +
      `- Do this part and nothing else; the other parts are someone else's.\n` +
      `${job?.criteria ? `- Judge by the rules on the board ("Judged by"). A rule you add on your own is your assumption: name it as one, and say which names it changes.\n` : ''}` +
      `- Estimates and multiples: use \`_estimates\` in a fundamentals pull (the year in progress and the next, by the company's own fiscal year, with their 30/90-day change and a CUT BASE flag) — never a quick "current year" field you have not dated.\n` +
      `- Data, a table, a chart, a report: write it to a file under /mnt/user-data/outputs/ — the table shares one working folder, so the others read it from there — and name the file in your result.\n` +
      `- Before you finish, read your result against the part's title${job?.done ? ` and the job's "Done means"` : ''}.\n` +
      `- Your final message IS what you bring to the table — and the table can only judge what is in front of it. If what you made is itself the thing to be read and judged — a draft, a verse, a paragraph, a plan, a short list — bring IT, whole and word for word, with at most two lines of your own around it; never a description of it. If it is data or a long piece — a table, a dataset, a report of pages — bring the finding: the numbers that matter, with where they come from and how sure you are, in a few short lines, then the file names; the whole stays in the file. No account of your steps, no "I will", no greeting, no closing remarks.${job?.ends === 'discussion' ? ` Bring what you found and what it means for the question — the table talks it over; do not decide for it.` : job && job.parts.length > 1 ? ` Do not write the whole job's answer: that is written once, when every part is in.` : ''}\n` +
      `- If you cannot go on without an answer — from the user or from someone at the table — call \`part_blocked\` (whom you need, and why), make your final message the one question, and stop. Do not guess.\n` +
      `- If you find something that changes someone else's part or the whole plan, say it at once with \`tell_table\`: one line, with @Name for whom it matters. Not for progress.\n` +
      `- A line said at the table while you work is added below your work as it arrives. If it changes your part, follow it. If it is a quick question for you, answer it with \`tell_table\` and go on. If it is not yours, leave it.`
    )
  }
  if (task.kind === 'close' && job && job.lead !== sit.me.id)
    return (
      `[The table — every part of the job is in. The user asked that YOU write the answer; ${name(job.lead)} leads the job and reads what you write before it goes out.]\n\n` +
      `${situationText(sit, { full: true })}\n\n` +
      (task.asIs
        ? `This job could not be finished as planned — see the parts that are not done, and why. Write it as it stands: say plainly what is done, what is not and why, and give the user what there is.`
        : `- The answer is read by the user, who did not follow the table's work: plain words, none of the shorthand the table coined while working.\n` +
          `- Write the answer for the user from the parts above — in the form and at the length THEY asked for. The answer first; then, as far as that length allows, what it rests on (the parts' findings and files — numbers as the parts give them, nothing new looked up for a part that is someone else's) and what is still open.\n` +
          `- You do not change the plan: if a part is wrong or leaves something out, say so plainly in the answer as open — ${name(job.lead)} reads your draft and decides whether a part goes back.\n` +
          `- One answer, written once: no account of how the table worked, no thanks, no offer of more.`) +
      (task.points ? `\n\n${name(job.lead)} read your last draft and found these faults:\n${task.points}\nFix exactly these.${task.last ? ` This is the last revision: what you cannot settle, say plainly as open.` : ''}` : '')
    )
  if (task.kind === 'close')
    return (
      `[The table — every part of the job is in. You lead it: you close it.]\n\n` +
      `${situationText(sit, { full: true })}\n\n` +
      (task.asIs
        ? `This job could not be finished as planned — see the parts that are not done, and why. Close it as it stands: say plainly what is done, what is not and why, and give the user what there is. Do not send parts back and do not add any.`
        : `- Your final message in this turn is either the finished answer, or a single dash after you have put parts on the board with a tool. It is NEVER an announcement of what you are about to do: "I will set up the next parts" with no \`add_part\` call ends the job with nothing done.\n` +
          (job?.talks ? `- The table has talked this over — it is all above. Where the talk did not settle, YOU decide which version stands; a point of taste does not go round again.\n` : '') +
          `- If they asked for the best N, the answer ranks N. When fewer pass every rule on the board, rank the closest ones anyway and say for each which rule it misses and what that costs — an empty answer to "rank the best N" is not honest, it is unfinished. Amounts and entry prices are given for what you rank.\n` +
          `- Every limit you applied that the user did not give (a size band, a minimum amount, a holding that may not be sold) is named as an assumption, with what the answer would be without it. Where the answer depends on something only the user knows (new money or selling what they hold), give both cases.\n` +
          `- First: is ALL of what the user asked for on the board? If their request has a step that nobody has done yet — the next piece of a text, the next stage of a plan the table agreed on — put that step on the board now with \`add_part\` (one call for each part, with its owner) and end this turn with a single dash: you are called again when it is in. The user must never have to tell you to go on. But a piece that has already been done again twice does not go on the board a third time under a new name: it goes to the user as it is, with what is still open.\n` +
          `- Read the parts against "Done means". If a part is wrong or leaves something out, send it back with \`return_part\` (say exactly what is missing) — or put what nobody covered on the board with \`add_part\` — and end this turn with a single dash: you are called again when it is in. A part can go back twice; after that, decide with what there is.\n` +
          `- The answer is read by the user, who did not follow the table's work: write it the way you would say it to someone who just walked in — plain words, and none of the shorthand or labels the table coined while working.\n` +
          `- When the parts hold, write the answer for the user — in the form and at the length THEY asked for (asked for two lines: two lines; the detail stays in the parts above, where they can read it). The answer first. Then, as far as that length allows: what it rests on (the parts' findings and files — numbers as the parts gave them, nothing no part found), what stays uncertain or where the agents disagreed, and what you suggest next. One message, in your own voice; who did what matters only where it matters.\n` +
          `- If you need the user's word before you can close, call \`part_blocked\` with "user", make your final message the one question, and stop.`) +
      (task.points ? `\n\nThe one who read your last draft found these faults:\n${task.points}\nFix exactly these — send a part back if the fault is in the part.${task.last ? ` This is the last revision: what you cannot settle, say plainly as open.` : ''}` : '')
    )
  return (
    `[The table — the job you lead cannot move. Re-plan it.]\n\n` +
    `${situationText(sit, { full: true })}\n\n` +
    `What is in the way: ${task.reason}\n\n` +
    `Change the plan so that it can move: give a part to someone else (\`reassign_part\`), split one that is too big (\`add_part\` for the pieces, \`drop_part\` for the whole), drop what is not needed, send a finished part back (\`return_part\`), or change the job itself if the user changed their mind (\`revise_job\`). ` +
    `Writing the report or the answer from what the parts found is never a part: when that is all that is left, change nothing and end with a dash — the close comes by itself.\n` +
    `If only the user can decide, call \`part_blocked\` with "user" and make your final message the one question.\n` +
    `End with one short line saying what you changed — it is said at the table — or a single dash if there is nothing to say.`
  )
}

export { boardText }
