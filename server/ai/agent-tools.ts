/**
 * Tools an agent has because it is one of several: writing to another agent (it works in its own
 * conversation and its answer comes back), and reading a shared-memory topic in full when the
 * conversation turns to it.
 */
import { lstat, readdir } from 'node:fs/promises'
import { copyInside, openInside } from '../lib/safe-fs'
import { basename, join } from 'node:path'
import { nanoid } from 'nanoid'
import type { ChatMessage, ToolEvent } from '../../shared/types'
import * as db from '../db'
import { PALETTES } from '../../shared/agents'
import { createAgent, getAgent, listAgents, patchAgent, setChatPlace, setUnread, wireChat } from '../lib/agents/db'
import { contextOf } from '../lib/wake'
import { personaOf } from '../lib/agents/persona'
import { ensureWorkspace, outputsDir, resolveInWorkspaceAt, uploadsDir } from '../lib/sandbox'
import { publish as publishUserEvent } from '../lib/user-events'
import type { LocalToolContext, LocalToolResult } from './tools'
import { currentXaiRun } from './xai-auth'

export const AGENT_TOOL_NAMES = new Set(['message_agent', 'recall_topic', 'update_agent', 'create_agent'])

export const messageAgentTool = {
  type: 'function' as const,
  name: 'message_agent',
  description:
    'Write to another of the user’s agents and get its answer back. It works in its own conversation, with its own memory and tools, ' +
    'and the user can open and read what the two of you said. Give it everything it needs in the message: it does not see this conversation. ' +
    'Data, reports and other files are handed over as FILES, never pasted as text: name them in `files` and they are copied into its sandbox; ' +
    'files it writes for you come back into your own sandbox and are listed in the result.',
  parameters: {
    type: 'object',
    properties: {
      agent: { type: 'string', description: 'The name of the agent to write to, exactly as listed under "The team".' },
      message: { type: 'string', description: 'What you ask of it or hand over, complete enough to act on without this conversation.' },
      files: {
        type: 'array',
        items: { type: 'string' },
        description: 'Paths of files in your sandbox to hand over with the message (e.g. "/mnt/user-data/outputs/report.xlsx", "/home/libera/prices.csv"). Up to 20 files; a folder is zipped first.',
      },
    },
    required: ['agent', 'message'],
  },
}

export const recallTopicTool = {
  type: 'function' as const,
  name: 'recall_topic',
  description: 'Read one topic of the shared memory in full. Topics are listed by name with their first line; call this when the conversation is about one of them.',
  parameters: {
    type: 'object',
    properties: { name: { type: 'string', description: 'The topic’s name as listed.' } },
    required: ['name'],
  },
}

/** Setting up the team for the user: what another agent (or this one) is called and is for. */
export const updateAgentTool = {
  type: 'function' as const,
  name: 'update_agent',
  description:
    'Change one of the user’s agents — its name, its label (the one or two words shown beside the name) or the description of its job. ' +
    'Use it only when the user asks you to set up, rename or re-describe an agent. Give only the fields that change. "me" means yourself.',
  parameters: {
    type: 'object',
    properties: {
      agent: { type: 'string', description: 'The agent to change: its name as listed under "The team", or "me" for yourself.' },
      name: { type: 'string', description: 'Its new name (leave out to keep it).' },
      label: { type: 'string', description: 'Its new label: one or two words saying what it is, e.g. "Researcher" (leave out to keep it).' },
      description: { type: 'string', description: 'The new description of its job, in the user’s language: what it is for and how it should work (leave out to keep it).' },
      language: { type: 'string', description: 'The language it answers in, e.g. "Türkçe" or "English" (leave out to keep it).' },
    },
    required: ['agent'],
  },
}

export const createAgentTool = {
  type: 'function' as const,
  name: 'create_agent',
  description: 'Make a new agent for the user. Use it only when the user asks for a new agent. It appears in the tab row at once, with its own memory and conversations.',
  parameters: {
    type: 'object',
    properties: {
      name: { type: 'string', description: 'Its name, short (one or two words).' },
      label: { type: 'string', description: 'One or two words saying what it is, e.g. "Researcher".' },
      description: { type: 'string', description: 'What it is for and how it should work, in the user’s language.' },
      language: { type: 'string', description: 'The language it answers in, e.g. "Türkçe" or "English" (leave out: the language the user writes in).' },
    },
    required: ['name', 'description'],
  },
}

const text = (v: unknown) => (typeof v === 'string' ? v : JSON.stringify(v ?? ''))
const clean = (v: unknown, max: number) => (typeof v === 'string' ? v.replace(/[ \t]+/g, ' ').trim().slice(0, max) : '')

export async function executeAgentTool(name: string, args: Record<string, unknown>, ctx: LocalToolContext, event: ToolEvent): Promise<LocalToolResult> {
  const fail = (why: string, label = why): LocalToolResult => ({ output: { ok: false, error: why }, event: { ...event, status: 'error', label: label.slice(0, 90), output: { ok: false, error: why } } })
  const userId = ctx.userId ?? ''

  if (name === 'recall_topic') {
    const want = String(args.name ?? '').trim().toLowerCase()
    const own = ctx.projectId ? await db.listMemory(userId, 'project', ctx.projectId) : []
    const all = [...(await db.listMemory(userId, 'global')), ...own].filter((m) => m.kind === 'topic' && !m.off)
    const hit = all.find((m) => m.label.toLowerCase() === want) ?? all.find((m) => m.label.toLowerCase().includes(want))
    if (!hit) return fail(`no topic called "${String(args.name ?? '')}" — the topics are: ${all.map((m) => m.label).join(', ') || 'none'}`)
    return { output: { ok: true, name: hit.label, text: text(hit.value) }, event: { ...event, status: 'done', label: `Read the topic “${hit.label}”`, output: { name: hit.label } } }
  }

  if (name === 'update_agent' || name === 'create_agent') {
    const me = ctx.agent
    if (!me) return fail('only an agent can set up the team')
    if (ctx.nested) return fail('another agent wrote to you: the team is set up only when the user asks, in their own conversation')
    if (ctx.temp) return fail('not in a temporary chat: nothing here is kept')
    const mine = await getAgent(userId, me.id)
    if (!mine) return fail('you are no longer there')
    const all = await listAgents(userId, mine.workspaceId)
    const newName = clean(args.name, 40)
    const taken = (n: string, but?: string) => all.some((a) => a.id !== but && a.name.toLowerCase() === n.toLowerCase())
    const lang = clean(args.language, 24) || undefined

    if (name === 'create_agent') {
      const description = clean(args.description, 4000)
      if (!newName) return fail('the new agent needs a name')
      if (taken(newName)) return fail(`there is already an agent called ${newName}`)
      // a face none of the others wears yet, as far as there is one
      const used = new Set(all.map((a) => a.palette))
      const made = await createAgent(userId, mine.workspaceId, { name: newName, label: clean(args.label, 40), description, palette: PALETTES.find((p) => !used.has(p)) ?? PALETTES[all.length % PALETTES.length], lang: lang ?? (await db.getSettings(userId)).agentLang ?? null })
      publishUserEvent(userId, { type: 'agents' })
      return { output: { ok: true, agentId: made.id, name: made.name, label: made.label }, event: { ...event, status: 'done', label: `Made the agent ${made.name}`, output: { agentId: made.id, agentName: made.name } } }
    }

    const want = clean(args.agent, 60).toLowerCase()
    const target = ['me', 'myself', 'self', 'ben', 'kendim', mine.name.toLowerCase()].includes(want) ? mine : (all.find((a) => a.name.toLowerCase() === want) ?? (want.length >= 2 ? all.find((a) => a.name.toLowerCase().startsWith(want)) : undefined))
    if (!target) return fail(`there is no agent called "${String(args.agent ?? '')}" — the agents: ${all.map((a) => a.name).join(', ')}`)
    const patch: { name?: string; label?: string; description?: string; lang?: string } = {}
    if (newName && newName !== target.name) {
      if (taken(newName, target.id)) return fail(`there is already an agent called ${newName}`)
      patch.name = newName
    }
    if (typeof args.label === 'string' && clean(args.label, 40) !== target.label) patch.label = clean(args.label, 40)
    if (typeof args.description === 'string' && clean(args.description, 4000) !== target.description) patch.description = clean(args.description, 4000)
    if (lang && lang !== target.lang) patch.lang = lang
    const changed = Object.keys(patch)
    if (!changed.length) return fail(`nothing to change: ${target.name} already is as you describe`)
    const now = await patchAgent(userId, target.id, patch)
    publishUserEvent(userId, { type: 'agents' })
    const what = changed.map((k) => ({ name: 'name', label: 'label', description: 'job', lang: 'language' })[k]).join(', ')
    return { output: { ok: true, agentId: target.id, name: now?.name ?? target.name, changed, was: Object.fromEntries(changed.map((k) => [k, (target as unknown as Record<string, unknown>)[k === 'lang' ? 'lang' : k]])) }, event: { ...event, status: 'done', label: `Changed ${target.name}: ${what}`, output: { agentId: target.id, agentName: now?.name ?? target.name, changed } } }
  }

  // message_agent
  const me = ctx.agent
  if (!me) return fail('only an agent can write to another agent')
  if (ctx.nested) return fail('you were written to by another agent: answer it yourself, do not pass the work on')
  if (ctx.temp) return fail('not in a temporary chat: nothing leaves it')
  const want = String(args.agent ?? '').trim().toLowerCase()
  const message = String(args.message ?? '').trim()
  if (!message) return fail('the message is empty')
  const mate = me.team.find((t) => t.name.toLowerCase() === want) ?? me.team.find((t) => t.name.toLowerCase().startsWith(want) && want.length >= 2)
  if (!mate) return fail(`there is no agent called "${String(args.agent ?? '')}" — the team: ${me.team.map((t) => t.name).join(', ') || 'nobody else'}`)
  const target = await getAgent(userId, mate.id)
  if (!target) return fail(`${mate.name} is no longer there`)

  // The talk between the two is a conversation of the agent that was written to: the user finds it on that agent's page.
  // Two agents have ONE talk for the conversation it came out of: what is written now continues what was
  // written before there, so the one written to knows what the two already said to each other.
  const title = message.split('\n')[0].trim().slice(0, 60) || `From ${me.name}`
  const wire = { from: me.id, to: target.id, ...(ctx.chatId ? { origin: ctx.chatId } : {}) }
  const going = ctx.chatId ? await wireChat(userId, wire) : null
  const chat = going ?? (await db.createChat(title, null, target.id, userId))
  if (!going) await setChatPlace(chat.id, { wire, workspaceId: target.workspaceId })
  const said = going ? contextOf(await db.listMessages(chat.id), going.compactedAt ?? null) : []
  const trigger = { kind: 'agent' as const, id: me.id, title: me.name }
  // Files go as files: copied out of this conversation's sandbox into the other's uploads (it reads them there).
  let handed: Handed[] = []
  try {
    handed = await handOver(ctx.chatId, chat.id, Array.isArray(args.files) ? args.files.map(String) : [], '')
  } catch (e) {
    if (!going) await db.deleteChat(chat.id).catch(() => undefined)
    return fail(e instanceof Error ? e.message : String(e))
  }
  const withFiles = handed.length ? `\n\nFiles handed over with this message (in your sandbox, read-only):\n${handed.map((f) => `- ${f.path} (${sizeText(f.size)})`).join('\n')}` : ''
  const started = Date.now()
  await db.addMessage({ id: nanoid(), chatId: chat.id, role: 'user', content: message + (handed.length ? `\n\n${handed.map((f) => `📎 ${f.name} (${sizeText(f.size)})`).join('\n')}` : ''), meta: { trigger }, createdAt: Date.now() })
  // The run loop has already shown this call as running (the line "Messaged X" appears at the moment it happens);
  // the other agent's page learns that a conversation was opened for it.
  publishUserEvent(userId, { type: 'agents' })

  const { runConversation } = await import('./run') // dynamic → run.ts imports this file
  let answer: ChatMessage
  try {
    answer = await runConversation({
      chatId: chat.id,
      userId,
      history: said,
      userText:
        `${me.name}${me.label ? ` (${me.label})` : ''}, another of the user's agents, writes to you:\n\n${message}${withFiles}` +
        `\n\n[To hand files back to ${me.name}, write them to /mnt/user-data/outputs/ — every file you put there during this answer is copied into ${me.name}'s sandbox. Hand data over as a file, not pasted into the answer.]`,
      agent: await personaOf(userId, target),
      nested: true,
      mode: 'auto',
      maxSteps: 16,
      emit: () => {},
      signal: ctx.signal,
    })
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e)
    await db.addMessage({ id: nanoid(), chatId: chat.id, role: 'assistant', content: `Could not finish: ${why}`, meta: { agent: { id: target.id, name: target.name } }, createdAt: Date.now() })
    return fail(`${target.name} could not finish: ${why}`, `${target.name} could not finish`)
  }
  answer.meta = { ...answer.meta, agent: { id: target.id, name: target.name } }
  await db.addMessage(answer)
  // Paid by the server's key (no subscription run in hand): this answer is counted like any other.
  if (!currentXaiRun()) await db.addUsage(userId, chat.id, answer.meta?.model ?? null, answer.meta?.usage?.input ?? 0, answer.meta?.usage?.output ?? 0, { costUsd: answer.meta?.usage?.costUsd ?? null })
  await setUnread(chat.id, true)
  publishUserEvent(userId, { type: 'agents' })
  // What it wrote for the sender during this answer comes back the same way: as files in the sender's sandbox.
  const back = ctx.chatId ? await handBack(chat.id, ctx.chatId, started, target.name).catch(() => [] as Handed[]) : []
  const out = {
    ok: true,
    agent: target.name,
    agentId: target.id,
    agentName: target.name,
    chatId: chat.id,
    answer: answer.content.slice(0, 8000),
    ...(handed.length ? { filesSent: handed.map((f) => f.name) } : {}),
    ...(back.length ? { filesReceived: back.map((f) => ({ path: f.path, size: f.size })), note: `${target.name} handed you ${back.length} file(s): they are in your sandbox at the paths above (read-only). Work on them with code; do not ask for them again.` } : {}),
  }
  return { output: out, event: { ...event, status: 'done', label: `Messaged ${target.name}`, output: { agentId: target.id, agentName: target.name, chatId: chat.id } } }
}

/* ── files between agents ─────────────────────────────────────────────── */

interface Handed {
  name: string
  /** Where the receiving sandbox sees it. */
  path: string
  size: number
}
const MOST_FILES = 20
const MOST_BYTES = 200 * 1024 * 1024
const sizeText = (n: number) => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : n >= 1024 ? `${Math.round(n / 1024)} KB` : `${n} B`)
const safeName = (n: string) => (n.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80) || 'file').replace(/^\.+/, '') || 'file'

/** Copy files out of one conversation's sandbox into another's uploads. Throws a sentence the model can act on. */
export async function handOver(fromChat: string | undefined, toChat: string, paths: string[], prefix: string): Promise<Handed[]> {
  const wanted = [...new Set(paths.map((p) => p.trim()).filter(Boolean))]
  if (!wanted.length) return []
  if (!fromChat) throw new Error('there is no sandbox in this conversation to take files from')
  if (wanted.length > MOST_FILES) throw new Error(`at most ${MOST_FILES} files go with one message — zip them into one archive first`)
  const found: { host: string; base: string; name: string; size: number }[] = []
  let total = 0
  for (const p of wanted) {
    let at: { abs: string; base: string }
    try {
      at = resolveInWorkspaceAt(fromChat, p)
    } catch {
      throw new Error(`"${p}" is not a path in your sandbox`)
    }
    if ((await lstat(at.abs).catch(() => null))?.isDirectory())
      throw new Error(`"${p}" is a folder — zip it first (e.g. \`zip -r out.zip folder\`) and hand over the archive`)
    // Opened through lib/safe-fs: a link that leads out of the sandbox's folders is not handed over.
    const fh = await openInside(at.abs, at.base).catch((e: Error) => {
      if (/outside/.test(e.message)) throw new Error(`"${p}" ${e.message.replace(/^.*? leads/, 'leads')}`)
      return null
    })
    if (!fh) throw new Error(`there is no file at "${p}" in your sandbox — write it first, then hand it over`)
    const size = (await fh.stat()).size
    await fh.close().catch(() => {})
    total += size
    found.push({ host: at.abs, base: at.base, name: basename(at.abs), size })
  }
  if (total > MOST_BYTES) throw new Error(`these files are ${sizeText(total)} together; at most ${sizeText(MOST_BYTES)} go with one message`)
  await ensureWorkspace(toChat)
  const dir = uploadsDir(toChat)
  const taken = new Set(await readdir(dir).catch(() => [] as string[]))
  const out: Handed[] = []
  for (const f of found) {
    let name = safeName(prefix + f.name)
    while (taken.has(name)) name = `_${name}`
    taken.add(name)
    await copyInside(f.host, f.base, join(dir, name), dir, 0o644)
    out.push({ name, path: `/mnt/user-data/uploads/${name}`, size: f.size })
  }
  return out
}

/** What the answering agent wrote to its outputs during this answer goes back to the one that asked. */
export async function handBack(fromChat: string, toChat: string, since: number, who: string): Promise<Handed[]> {
  const dir = outputsDir(fromChat)
  const fresh: string[] = []
  for (const name of await readdir(dir).catch(() => [] as string[])) {
    if (name.startsWith('.') || name.startsWith('_run')) continue
    const st = await lstat(join(dir, name)).catch(() => null) // a link is not a file that was written
    if (st?.isFile() && st.mtimeMs >= since - 1000) fresh.push(`/mnt/user-data/outputs/${name}`)
  }
  if (!fresh.length) return []
  return handOver(fromChat, toChat, fresh.slice(0, MOST_FILES), `${safeName(who)}-`)
}
