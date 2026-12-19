/**
 * The agents structure over HTTP: workspaces, agents, the folders that tidy them, group chats, an
 * agent's conversations and routines, temporary chats. Every route is the caller's own data.
 */
import { Hono } from 'hono'
import type { AgentsOverview, RoutineRecord } from '../../shared/agents'
import * as db from '../db'
import {
  chatPlace,
  createAgent,
  createFolder,
  createGroup,
  createWorkspace,
  getAgent,
  getGroup,
  listAgentChats,
  listAgents,
  listFolders,
  listGroupChats,
  listGroups,
  listTempChats,
  listWorkspaces,
  mainAgent,
  patchAgent,
  patchGroup,
  patchWorkspace,
  previews,
  removeAgent,
  removeFolder,
  removeGroup,
  removeWorkspace,
  renameFolder,
  resolveWorkspace,
  searchAgentChats,
  setChatPlace,
  setUnread,
  type PlacedChat,
} from '../lib/agents/db'
import { isGenerating } from '../lib/generation'
import { prepare } from '../lib/pg'
import { publish } from '../lib/user-events'

export const agents = new Hono()

const text = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '')
const ids = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').slice(0, 40) : [])
const changed = (userId: string) => publish(userId, { type: 'agents' })

/** A list of conversations with the line that goes under each title, and whether it is answering now. */
async function withPreviews(chats: PlacedChat[]) {
  const pre = await previews(chats.map((c) => c.id))
  return chats.map((c) => ({ ...c, preview: pre.get(c.id) ?? '', busy: isGenerating(c.id) }))
}

/* ── the whole screen ────────────────────────────────────────── */

agents.get('/', async (c) => {
  const userId = c.get('user')!.id
  const ws = await resolveWorkspace(userId, c.req.query('ws'))
  const list = await listAgents(userId, ws.id)
  // An agent is busy while one of its conversations is being answered.
  const open = await prepare(`SELECT id, project_id FROM chats WHERE user_id = ? AND updated_at > ?`).all<{ id: string; project_id: string | null }>(userId, Date.now() - 3600_000)
  const busy = new Set(open.filter((x) => isGenerating(x.id)).map((x) => x.project_id ?? list.find((a) => a.main)?.id ?? ''))
  const out: AgentsOverview = {
    workspaces: await listWorkspaces(userId),
    workspaceId: ws.id,
    agents: list.map((a) => ({ ...a, busy: busy.has(a.id) })),
    folders: await listFolders(userId, ws.id),
    groups: await listGroups(userId, ws.id),
  }
  return c.json(out)
})

/* ── workspaces ──────────────────────────────────────────────── */

agents.post('/workspaces', async (c) => {
  const userId = c.get('user')!.id
  const b = (await c.req.json().catch(() => ({}))) as { name?: string; tint?: string; brokers?: boolean }
  const name = text(b.name, 60)
  if (!name) return c.json({ error: 'a workspace needs a name' }, 400)
  const w = await createWorkspace(userId, name, text(b.tint, 200), b.brokers !== false)
  changed(userId)
  return c.json(w)
})
agents.patch('/workspaces/:id', async (c) => {
  const userId = c.get('user')!.id
  const b = (await c.req.json().catch(() => ({}))) as { name?: string; tint?: string; brokers?: boolean }
  await patchWorkspace(userId, c.req.param('id'), { name: b.name !== undefined ? text(b.name, 60) || undefined : undefined, tint: b.tint !== undefined ? text(b.tint, 200) : undefined, brokers: typeof b.brokers === 'boolean' ? b.brokers : undefined })
  changed(userId)
  return c.json({ ok: true })
})
agents.delete('/workspaces/:id', async (c) => {
  const userId = c.get('user')!.id
  if (!(await removeWorkspace(userId, c.req.param('id')))) return c.json({ error: 'the first workspace stays; another one can be removed' }, 409)
  changed(userId)
  return c.json({ ok: true })
})

/* ── folders (they only tidy the tab row) ────────────────────── */

agents.post('/folders', async (c) => {
  const userId = c.get('user')!.id
  const b = (await c.req.json().catch(() => ({}))) as { name?: string; members?: string[]; ws?: string }
  const name = text(b.name, 40)
  if (!name) return c.json({ error: 'a folder needs a name' }, 400)
  const ws = await resolveWorkspace(userId, b.ws)
  const id = await createFolder(userId, ws.id, name, ids(b.members))
  changed(userId)
  return c.json({ id })
})
agents.patch('/folders/:id', async (c) => {
  const userId = c.get('user')!.id
  const b = (await c.req.json().catch(() => ({}))) as { name?: string }
  const name = text(b.name, 40)
  if (name) await renameFolder(userId, c.req.param('id'), name)
  changed(userId)
  return c.json({ ok: true })
})
agents.delete('/folders/:id', async (c) => {
  const userId = c.get('user')!.id
  await removeFolder(userId, c.req.param('id'))
  changed(userId)
  return c.json({ ok: true })
})

/* ── group chats ─────────────────────────────────────────────── */

agents.post('/groups', async (c) => {
  const userId = c.get('user')!.id
  const b = (await c.req.json().catch(() => ({}))) as { name?: string; members?: string[]; ws?: string }
  const name = text(b.name, 40)
  if (!name) return c.json({ error: 'a group chat needs a name' }, 400)
  const ws = await resolveWorkspace(userId, b.ws)
  const members: string[] = []
  for (const id of ids(b.members)) if (await getAgent(userId, id)) members.push(id)
  const g = await createGroup(userId, ws.id, name, members)
  changed(userId)
  return c.json(g)
})
agents.patch('/groups/:id', async (c) => {
  const userId = c.get('user')!.id
  const b = (await c.req.json().catch(() => ({}))) as { name?: string; members?: string[] }
  let members: string[] | undefined
  if (b.members !== undefined) {
    members = []
    for (const id of ids(b.members)) if (await getAgent(userId, id)) members.push(id)
  }
  const g = await patchGroup(userId, c.req.param('id'), { name: b.name !== undefined ? text(b.name, 40) || undefined : undefined, members })
  if (!g) return c.json({ error: 'not found' }, 404)
  changed(userId)
  return c.json(g)
})
agents.delete('/groups/:id', async (c) => {
  const userId = c.get('user')!.id
  await removeGroup(userId, c.req.param('id'))
  changed(userId)
  return c.json({ ok: true })
})
agents.get('/groups/:id/chats', async (c) => {
  const userId = c.get('user')!.id
  if (!(await getGroup(userId, c.req.param('id')))) return c.json({ error: 'not found' }, 404)
  return c.json(await withPreviews(await listGroupChats(userId, c.req.param('id'))))
})

/* ── temporary chats ─────────────────────────────────────────── */

agents.get('/temp', async (c) => {
  const userId = c.get('user')!.id
  const ws = await resolveWorkspace(userId, c.req.query('ws'))
  return c.json(await withPreviews(await listTempChats(userId, ws.id, ws.isDefault)))
})
/** Bring agents into a temporary chat, or take them out. */
agents.patch('/temp/:chatId', async (c) => {
  const userId = c.get('user')!.id
  const chatId = c.req.param('chatId')
  if ((await db.getChatUserId(chatId)) !== userId || !(await chatPlace(chatId)).temp) return c.json({ error: 'not found' }, 404)
  const b = (await c.req.json().catch(() => ({}))) as { with?: string[] }
  const mates: string[] = []
  for (const id of ids(b.with).slice(0, 8)) if (await getAgent(userId, id)) mates.push(id)
  await setChatPlace(chatId, { tempWith: mates })
  return c.json({ ok: true, with: mates })
})

/* ── conversations ───────────────────────────────────────────── */

agents.post('/chats/:id/unread', async (c) => {
  const userId = c.get('user')!.id
  const chatId = c.req.param('id')
  if ((await db.getChatUserId(chatId)) !== userId) return c.json({ error: 'not found' }, 404)
  const b = (await c.req.json().catch(() => ({}))) as { on?: boolean }
  await setUnread(chatId, b.on !== false)
  changed(userId)
  return c.json({ ok: true })
})

/* ── routines: the tasks that wake an agent ──────────────────── */

async function routinesOf(userId: string): Promise<RoutineRecord[]> {
  const main = await mainAgent(userId)
  const owner = new Map(
    (
      await prepare(`SELECT t.id, t.agent_id, c.project_id FROM tasks t LEFT JOIN chats c ON c.id = t.chat_id WHERE t.user_id = ?`).all<{ id: string; agent_id: string | null; project_id: string | null }>(userId)
    ).map((r) => [r.id, r.agent_id ?? r.project_id ?? main?.id ?? null]),
  )
  return (await db.listTasks(userId))
    .filter((t) => !t.doneAt)
    .map((t) => ({ id: t.id, agentId: owner.get(t.id) ?? null, chatId: t.chatId, name: t.title, instruction: t.instructions, when: t.scheduleText, nextRunAt: t.nextRunAt, lastRunAt: t.lastRunAt, on: t.enabled, createdBy: t.createdBy }))
}
agents.get('/routines', async (c) => c.json(await routinesOf(c.get('user')!.id)))

/* ── agents ──────────────────────────────────────────────────── */

agents.post('/', async (c) => {
  const userId = c.get('user')!.id
  const b = (await c.req.json().catch(() => ({}))) as { name?: string; label?: string; description?: string; palette?: string; lang?: string | null; ws?: string }
  const name = text(b.name, 40)
  if (!name) return c.json({ error: 'an agent needs a name' }, 400)
  const ws = await resolveWorkspace(userId, b.ws)
  const all = await listAgents(userId, ws.id)
  if (all.some((a) => a.name.toLowerCase() === name.toLowerCase())) return c.json({ error: `there is already an agent called ${name} here` }, 409)
  if (all.length >= 40) return c.json({ error: 'forty agents in one workspace is the limit' }, 409)
  const a = await createAgent(userId, ws.id, { name, label: text(b.label, 40), description: text(b.description, 4000), palette: b.palette, lang: text(b.lang, 30) || null })
  changed(userId)
  return c.json(a)
})
agents.patch('/:id', async (c) => {
  const userId = c.get('user')!.id
  const b = (await c.req.json().catch(() => ({}))) as Record<string, unknown>
  const p: Parameters<typeof patchAgent>[2] = {}
  if (typeof b.name === 'string' && text(b.name, 40)) p.name = text(b.name, 40)
  if (typeof b.label === 'string') p.label = text(b.label, 40)
  if (typeof b.description === 'string') p.description = text(b.description, 4000)
  if (typeof b.palette === 'string') p.palette = b.palette as never
  if (b.lang === null || typeof b.lang === 'string') p.lang = text(b.lang, 30) || null
  for (const k of ['notify', 'pinned', 'hidden'] as const) if (typeof b[k] === 'boolean') p[k] = b[k] as boolean
  if (b.folderId === null || typeof b.folderId === 'string') p.folderId = (b.folderId as string | null) || null
  const a = await patchAgent(userId, c.req.param('id'), p)
  if (!a) return c.json({ error: 'not found' }, 404)
  changed(userId)
  return c.json(a)
})
agents.delete('/:id', async (c) => {
  const userId = c.get('user')!.id
  if (!(await removeAgent(userId, c.req.param('id')))) return c.json({ error: 'the main agent stays; any other one can be removed' }, 409)
  changed(userId)
  return c.json({ ok: true })
})
agents.get('/:id/chats', async (c) => {
  const userId = c.get('user')!.id
  const a = await getAgent(userId, c.req.param('id'))
  if (!a) return c.json({ error: 'not found' }, 404)
  return c.json(await withPreviews(await listAgentChats(userId, a)))
})
agents.get('/:id/search', async (c) => {
  const userId = c.get('user')!.id
  const a = await getAgent(userId, c.req.param('id'))
  if (!a) return c.json({ error: 'not found' }, 404)
  const q = (c.req.query('q') ?? '').trim()
  return c.json(q.length < 2 ? [] : await searchAgentChats(userId, a, q))
})
