/**
 * Storage for the agents structure. Everything here is ADDED beside what was there: an agent is a
 * project row with a few more columns, a workspace / a folder / a group chat are new small tables, and a
 * conversation learns where it belongs through new nullable columns. Nothing existing is rewritten, so
 * the screens from before agents keep reading the same database.
 */
import { nanoid } from 'nanoid'
import { plainText } from '../../../shared/plain'
import type { AgentPalette, AgentRecord, FolderRecord, GroupRecord, WorkspaceRecord } from '../../../shared/agents'
import { PALETTES } from '../../../shared/agents'
import type { Chat, ChatMessage } from '../../../shared/types'
import { exec, prepare } from '../pg'
import * as db from '../../db'

export async function initAgentsDb(): Promise<void> {
  await exec(`
    ALTER TABLE projects ADD COLUMN IF NOT EXISTS label TEXT;
    ALTER TABLE projects ADD COLUMN IF NOT EXISTS palette TEXT;
    ALTER TABLE projects ADD COLUMN IF NOT EXISTS lang TEXT;
    ALTER TABLE projects ADD COLUMN IF NOT EXISTS notify INTEGER DEFAULT 1;
    ALTER TABLE projects ADD COLUMN IF NOT EXISTS pinned INTEGER DEFAULT 0;
    ALTER TABLE projects ADD COLUMN IF NOT EXISTS hidden INTEGER DEFAULT 0;
    ALTER TABLE projects ADD COLUMN IF NOT EXISTS folder_id TEXT;
    ALTER TABLE projects ADD COLUMN IF NOT EXISTS workspace_id TEXT;
    ALTER TABLE projects ADD COLUMN IF NOT EXISTS main INTEGER DEFAULT 0;
    ALTER TABLE projects ADD COLUMN IF NOT EXISTS sort BIGINT;
    ALTER TABLE projects ADD COLUMN IF NOT EXISTS deleted_at BIGINT;

    CREATE TABLE IF NOT EXISTS workspaces (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      name TEXT NOT NULL,
      tint TEXT,
      brokers INTEGER DEFAULT 1,
      is_default INTEGER DEFAULT 0,
      created_at BIGINT,
      updated_at BIGINT,
      deleted_at BIGINT
    );
    CREATE INDEX IF NOT EXISTS workspaces_user ON workspaces (user_id);

    CREATE TABLE IF NOT EXISTS agent_folders (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      workspace_id TEXT,
      name TEXT NOT NULL,
      sort BIGINT,
      created_at BIGINT
    );
    CREATE INDEX IF NOT EXISTS agent_folders_user ON agent_folders (user_id);

    CREATE TABLE IF NOT EXISTS agent_groups (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      workspace_id TEXT,
      name TEXT NOT NULL,
      members TEXT DEFAULT '[]',
      created_at BIGINT,
      updated_at BIGINT,
      deleted_at BIGINT
    );
    CREATE INDEX IF NOT EXISTS agent_groups_user ON agent_groups (user_id);

    ALTER TABLE chats ADD COLUMN IF NOT EXISTS group_id TEXT;
    ALTER TABLE chats ADD COLUMN IF NOT EXISTS temp INTEGER DEFAULT 0;
    ALTER TABLE chats ADD COLUMN IF NOT EXISTS temp_with TEXT;
    ALTER TABLE chats ADD COLUMN IF NOT EXISTS workspace_id TEXT;
    ALTER TABLE chats ADD COLUMN IF NOT EXISTS unread INTEGER DEFAULT 0;
    ALTER TABLE chats ADD COLUMN IF NOT EXISTS wire TEXT;
    CREATE INDEX IF NOT EXISTS chats_project ON chats (project_id);
    CREATE INDEX IF NOT EXISTS chats_group ON chats (group_id);

    ALTER TABLE memory ADD COLUMN IF NOT EXISTS off INTEGER DEFAULT 0;
    -- A note on a stock (kind 'note', 2026-10-08): what it is about, how long it holds, when and why it ended, and
    -- the accounts it was last seen held in (it ends as "position closed" only when all of those can be read).
    ALTER TABLE memory ADD COLUMN IF NOT EXISTS about TEXT;
    ALTER TABLE memory ADD COLUMN IF NOT EXISTS until_kind TEXT;
    ALTER TABLE memory ADD COLUMN IF NOT EXISTS until_at BIGINT;
    ALTER TABLE memory ADD COLUMN IF NOT EXISTS ended_at BIGINT;
    ALTER TABLE memory ADD COLUMN IF NOT EXISTS ended_why TEXT;
    ALTER TABLE memory ADD COLUMN IF NOT EXISTS seen_in TEXT;
    ALTER TABLE memory ADD COLUMN IF NOT EXISTS source_chat TEXT;
    ALTER TABLE tasks ADD COLUMN IF NOT EXISTS agent_id TEXT;
  `)
}

const now = () => Date.now()
const palette = (p: unknown): AgentPalette => (PALETTES.includes(p as AgentPalette) ? (p as AgentPalette) : 'rune')
/** A project from before agents has no face yet: it gets one of its own, the same every time. */
const faceOf = (id: string): AgentPalette => PALETTES[1 + ([...id].reduce((a, c) => a + c.charCodeAt(0), 0) % (PALETTES.length - 1))]

/* ── workspaces ──────────────────────────────────────────────── */

interface WorkspaceRow {
  id: string
  user_id: string
  name: string
  tint: string | null
  brokers: number | null
  is_default: number | null
  created_at: number
}
const toWorkspace = (r: WorkspaceRow): WorkspaceRecord => ({ id: r.id, name: r.name, tint: r.tint ?? '', brokers: r.brokers !== 0, createdAt: r.created_at })

const stmtWorkspaces = prepare(`SELECT * FROM workspaces WHERE user_id = ? AND deleted_at IS NULL ORDER BY is_default DESC, created_at ASC, id ASC`)
const stmtWorkspace = prepare(`SELECT * FROM workspaces WHERE id = ? AND user_id = ? AND deleted_at IS NULL`)
const stmtInsertWorkspace = prepare(
  `INSERT INTO workspaces (id, user_id, name, tint, brokers, is_default, created_at, updated_at)
   VALUES (@id, @user_id, @name, @tint, @brokers, @is_default, @created_at, @updated_at)`,
)

/**
 * One at a time for each key. The app asks for several things at once when it opens; without this, two
 * requests arriving together each found "nothing there yet" and each made the first workspace and the
 * first agent — a user's very first visit ended with two of each (2026-10-04).
 */
const inLine = new Map<string, Promise<unknown>>()
async function oneAtATime<T>(key: string, job: () => Promise<T>): Promise<T> {
  const run = (inLine.get(key) ?? Promise.resolve()).catch(() => undefined).then(job)
  inLine.set(key, run)
  try {
    return await run
  } finally {
    if (inLine.get(key) === run) inLine.delete(key)
  }
}

/** The user's workspaces; the first call makes the default one (what existed before workspaces lives in it). */
export async function listWorkspaces(userId: string): Promise<WorkspaceRecord[]> {
  let rows = await stmtWorkspaces.all<WorkspaceRow>(userId)
  if (!rows.some((r) => r.is_default)) {
    await oneAtATime(`workspace:${userId}`, async () => {
      if ((await stmtWorkspaces.all<WorkspaceRow>(userId)).some((r) => r.is_default)) return // (made meanwhile by the request ahead)
      const ts = now()
      await stmtInsertWorkspace.run({ id: `ws_${nanoid(10)}`, user_id: userId, name: 'Libera', tint: '', brokers: 1, is_default: 1, created_at: ts, updated_at: ts })
    })
    rows = await stmtWorkspaces.all<WorkspaceRow>(userId)
  }
  // Two default ones, left from a first visit before requests were taken one at a time: the first stays the default.
  const defaults = rows.filter((r) => r.is_default)
  if (defaults.length > 1) {
    for (const extra of defaults.slice(1)) await prepare(`UPDATE workspaces SET is_default = 0, updated_at = ? WHERE id = ? AND user_id = ?`).run(now(), extra.id, userId)
    rows = await stmtWorkspaces.all<WorkspaceRow>(userId)
  }
  return rows.map(toWorkspace)
}
export async function defaultWorkspaceId(userId: string): Promise<string> {
  return (await listWorkspaces(userId))[0].id
}
export async function getWorkspace(userId: string, id: string): Promise<WorkspaceRecord | null> {
  const r = await stmtWorkspace.get<WorkspaceRow>(id, userId)
  return r ? toWorkspace(r) : null
}
/** Which workspace a request is about: the one it names when it is the user's own, else the default one. */
export async function resolveWorkspace(userId: string, asked?: string | null): Promise<{ id: string; isDefault: boolean; brokers: boolean }> {
  const all = await listWorkspaces(userId)
  const w = all.find((x) => x.id === asked) ?? all[0]
  return { id: w.id, isDefault: w.id === all[0].id, brokers: w.brokers }
}
export async function createWorkspace(userId: string, name: string, tint: string, brokers = true): Promise<WorkspaceRecord> {
  await listWorkspaces(userId) // the default one exists first
  const ts = now()
  const row = { id: `ws_${nanoid(10)}`, user_id: userId, name, tint, brokers: brokers ? 1 : 0, is_default: 0, created_at: ts, updated_at: ts }
  await stmtInsertWorkspace.run(row)
  return toWorkspace(row)
}
export async function patchWorkspace(userId: string, id: string, p: { name?: string; tint?: string; brokers?: boolean }): Promise<void> {
  if (p.name !== undefined) await prepare(`UPDATE workspaces SET name = ?, updated_at = ? WHERE id = ? AND user_id = ?`).run(p.name, now(), id, userId)
  if (p.tint !== undefined) await prepare(`UPDATE workspaces SET tint = ?, updated_at = ? WHERE id = ? AND user_id = ?`).run(p.tint, now(), id, userId)
  if (p.brokers !== undefined) await prepare(`UPDATE workspaces SET brokers = ?, updated_at = ? WHERE id = ? AND user_id = ?`).run(p.brokers ? 1 : 0, now(), id, userId)
}
/** Put a workspace away. Its agents and their conversations are kept in the database, only no longer shown. */
export async function removeWorkspace(userId: string, id: string): Promise<boolean> {
  const all = await listWorkspaces(userId)
  if (all.length < 2 || all[0].id === id || !all.some((w) => w.id === id)) return false
  const ts = now()
  await prepare(`UPDATE workspaces SET deleted_at = ? WHERE id = ? AND user_id = ?`).run(ts, id, userId)
  await prepare(`UPDATE projects SET deleted_at = ? WHERE user_id = ? AND workspace_id = ? AND deleted_at IS NULL`).run(ts, userId, id)
  await prepare(`UPDATE agent_groups SET deleted_at = ? WHERE user_id = ? AND workspace_id = ? AND deleted_at IS NULL`).run(ts, userId, id)
  return true
}

/* ── agents ──────────────────────────────────────────────────── */

interface AgentRow {
  id: string
  name: string
  instructions: string | null
  user_id: string | null
  label: string | null
  palette: string | null
  lang: string | null
  notify: number | null
  pinned: number | null
  hidden: number | null
  folder_id: string | null
  workspace_id: string | null
  main: number | null
  sort: number | null
  created_at: number
  updated_at: number
}
const toAgent = (r: AgentRow, defaultWs: string, flags: { unread?: boolean; busy?: boolean } = {}): AgentRecord => ({
  id: r.id,
  name: r.name,
  label: r.label ?? '',
  description: r.instructions ?? '',
  palette: r.palette ? palette(r.palette) : r.main ? 'rune' : faceOf(r.id),
  lang: r.lang ?? null,
  notify: r.notify !== 0,
  pinned: !!r.pinned,
  hidden: !!r.hidden,
  folderId: r.folder_id ?? null,
  workspaceId: r.workspace_id ?? defaultWs,
  main: !!r.main,
  unread: !!flags.unread,
  busy: !!flags.busy,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
})

const stmtAgents = prepare(`SELECT * FROM projects WHERE user_id = ? AND deleted_at IS NULL ORDER BY COALESCE(sort, created_at) ASC, created_at ASC, id ASC`)
const stmtAgent = prepare(`SELECT * FROM projects WHERE id = ? AND deleted_at IS NULL`)

const inWorkspace = (r: { workspace_id: string | null }, ws: { id: string; isDefault: boolean }) => (r.workspace_id ?? (ws.isDefault ? ws.id : null)) === ws.id

/** The agents of one workspace (every project of the user is an agent; rows from before workspaces are in the default one). */
export async function listAgents(userId: string, workspaceId?: string | null): Promise<AgentRecord[]> {
  const ws = await resolveWorkspace(userId, workspaceId)
  let rows = (await stmtAgents.all<AgentRow>(userId)).filter((r) => inWorkspace(r, ws))
  // The default workspace always has its main agent: the conversations from before agents are its own.
  if (ws.isDefault && !rows.some((r) => r.main)) {
    await oneAtATime(`main:${userId}`, async () => {
      if ((await stmtAgents.all<AgentRow>(userId)).some((r) => r.main && inWorkspace(r, ws))) return // (made meanwhile by the request ahead)
      await createAgent(userId, ws.id, { name: 'Libera', label: '', description: '', palette: 'rune', main: true, sort: 0 })
    })
    rows = (await stmtAgents.all<AgentRow>(userId)).filter((r) => inWorkspace(r, ws))
  }
  // Two main agents, left from a first visit before requests were taken one at a time: the first stays the main
  // one (it keeps the conversations from before agents); the other becomes an agent like any other.
  const mains = rows.filter((r) => r.main)
  if (mains.length > 1) {
    for (const extra of mains.slice(1)) await prepare(`UPDATE projects SET main = 0, sort = ?, updated_at = ? WHERE id = ? AND user_id = ?`).run(extra.created_at, now(), extra.id, userId)
    rows = (await stmtAgents.all<AgentRow>(userId)).filter((r) => inWorkspace(r, ws))
  }
  const unread = new Set((await prepare(`SELECT DISTINCT project_id FROM chats WHERE user_id = ? AND unread = 1 AND project_id IS NOT NULL`).all<{ project_id: string }>(userId)).map((x) => x.project_id))
  const looseUnread = !!(await prepare(`SELECT 1 FROM chats WHERE user_id = ? AND unread = 1 AND project_id IS NULL AND group_id IS NULL AND COALESCE(temp, 0) = 0 LIMIT 1`).get(userId))
  return rows.map((r) => toAgent(r, ws.id, { unread: unread.has(r.id) || (!!r.main && looseUnread) }))
}
/** An agent the user owns, whatever its workspace. */
export async function getAgent(userId: string, id: string): Promise<AgentRecord | null> {
  const r = await stmtAgent.get<AgentRow>(id)
  if (!r || r.user_id !== userId) return null
  return toAgent(r, r.workspace_id ?? (await defaultWorkspaceId(userId)))
}
/** The agent that owns the conversations made before agents existed. */
export async function mainAgent(userId: string): Promise<AgentRecord | null> {
  return (await listAgents(userId)).find((a) => a.main) ?? null
}
export async function createAgent(
  userId: string,
  workspaceId: string,
  a: { name: string; label?: string; description?: string; palette?: string; lang?: string | null; main?: boolean; sort?: number },
): Promise<AgentRecord> {
  const p = await db.createProject(a.name, userId)
  await prepare(
    `UPDATE projects SET instructions = @instructions, label = @label, palette = @palette, lang = @lang, workspace_id = @workspace_id, main = @main, sort = @sort WHERE id = @id`,
  ).run({ id: p.id, instructions: a.description ?? '', label: a.label ?? '', palette: palette(a.palette), lang: a.lang ?? null, workspace_id: workspaceId, main: a.main ? 1 : 0, sort: a.sort ?? now() })
  return (await getAgent(userId, p.id))!
}
const AGENT_COLUMNS: Record<string, string> = { name: 'name', label: 'label', description: 'instructions', palette: 'palette', lang: 'lang', notify: 'notify', pinned: 'pinned', hidden: 'hidden', folderId: 'folder_id', sort: 'sort' }
export async function patchAgent(userId: string, id: string, p: Partial<Pick<AgentRecord, 'name' | 'label' | 'description' | 'palette' | 'lang' | 'notify' | 'pinned' | 'hidden' | 'folderId'>> & { sort?: number }): Promise<AgentRecord | null> {
  if (!(await getAgent(userId, id))) return null
  for (const [key, value] of Object.entries(p)) {
    const col = AGENT_COLUMNS[key]
    if (!col || value === undefined) continue
    const v = typeof value === 'boolean' ? (value ? 1 : 0) : key === 'palette' ? palette(value) : value
    await prepare(`UPDATE projects SET ${col} = ?, updated_at = ? WHERE id = ? AND user_id = ?`).run(v, now(), id, userId)
  }
  return getAgent(userId, id)
}
/** Which agent a routine belongs to: the one that made it (kept on the task itself — a report has no conversation to tell by). */
export async function setTaskAgent(taskId: string, agentId: string): Promise<void> {
  await prepare(`UPDATE tasks SET agent_id = ? WHERE id = ?`).run(agentId, taskId)
}
export async function taskAgent(userId: string, taskId: string): Promise<AgentRecord | null> {
  const r = await prepare(`SELECT agent_id FROM tasks WHERE id = ? AND user_id = ?`).get<{ agent_id: string | null }>(taskId, userId)
  return r?.agent_id ? getAgent(userId, r.agent_id) : null
}

/** Put an agent away: it leaves the screen and its group chats; its conversations and memory stay in the database. */
export async function removeAgent(userId: string, id: string): Promise<boolean> {
  const a = await getAgent(userId, id)
  if (!a || a.main) return false
  await prepare(`UPDATE projects SET deleted_at = ? WHERE id = ? AND user_id = ?`).run(now(), id, userId)
  for (const g of await listGroupRows(userId)) {
    const members = parse<string[]>(g.members, [])
    if (members.includes(id)) await prepare(`UPDATE agent_groups SET members = ?, updated_at = ? WHERE id = ?`).run(JSON.stringify(members.filter((m) => m !== id)), now(), g.id)
  }
  return true
}

/* ── folders ─────────────────────────────────────────────────── */

interface FolderRow {
  id: string
  user_id: string
  workspace_id: string | null
  name: string
  sort: number | null
}
export async function listFolders(userId: string, workspaceId?: string | null): Promise<FolderRecord[]> {
  const ws = await resolveWorkspace(userId, workspaceId)
  const rows = (await prepare(`SELECT * FROM agent_folders WHERE user_id = ? ORDER BY COALESCE(sort, created_at) ASC`).all<FolderRow>(userId)).filter((r) => inWorkspace(r, ws))
  const agents = await stmtAgents.all<AgentRow>(userId)
  return rows.map((r) => ({ id: r.id, name: r.name, workspaceId: ws.id, members: agents.filter((a) => a.folder_id === r.id).map((a) => a.id) }))
}
export async function createFolder(userId: string, workspaceId: string, name: string, members: string[] = []): Promise<string> {
  const id = `f_${nanoid(10)}`
  const ts = now()
  await prepare(`INSERT INTO agent_folders (id, user_id, workspace_id, name, sort, created_at) VALUES (?, ?, ?, ?, ?, ?)`).run(id, userId, workspaceId, name, ts, ts)
  for (const m of members) await patchAgent(userId, m, { folderId: id })
  return id
}
export async function renameFolder(userId: string, id: string, name: string): Promise<void> {
  await prepare(`UPDATE agent_folders SET name = ? WHERE id = ? AND user_id = ?`).run(name, id, userId)
}
/** Disband a folder: the agents inside go back to the row, nothing else changes. */
export async function removeFolder(userId: string, id: string): Promise<void> {
  await prepare(`UPDATE projects SET folder_id = NULL WHERE folder_id = ? AND user_id = ?`).run(id, userId)
  await prepare(`DELETE FROM agent_folders WHERE id = ? AND user_id = ?`).run(id, userId)
}

/* ── group chats ─────────────────────────────────────────────── */

interface GroupRow {
  id: string
  user_id: string
  workspace_id: string | null
  name: string
  members: string | null
  created_at: number
  updated_at: number
}
const parse = <T,>(raw: string | null | undefined, fallback: T): T => {
  if (!raw) return fallback
  try {
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}
const listGroupRows = (userId: string) => prepare(`SELECT * FROM agent_groups WHERE user_id = ? AND deleted_at IS NULL ORDER BY created_at ASC`).all<GroupRow>(userId)

export async function listGroups(userId: string, workspaceId?: string | null): Promise<GroupRecord[]> {
  const ws = await resolveWorkspace(userId, workspaceId)
  const unread = new Set((await prepare(`SELECT DISTINCT group_id FROM chats WHERE user_id = ? AND unread = 1 AND group_id IS NOT NULL`).all<{ group_id: string }>(userId)).map((x) => x.group_id))
  return (await listGroupRows(userId)).filter((r) => inWorkspace(r, ws)).map((r) => ({ id: r.id, name: r.name, workspaceId: ws.id, members: parse<string[]>(r.members, []), unread: unread.has(r.id), createdAt: r.created_at, updatedAt: r.updated_at }))
}
export async function getGroup(userId: string, id: string): Promise<GroupRecord | null> {
  const r = await prepare(`SELECT * FROM agent_groups WHERE id = ? AND user_id = ? AND deleted_at IS NULL`).get<GroupRow>(id, userId)
  return r ? { id: r.id, name: r.name, workspaceId: r.workspace_id ?? (await defaultWorkspaceId(userId)), members: parse<string[]>(r.members, []), unread: false, createdAt: r.created_at, updatedAt: r.updated_at } : null
}
export async function createGroup(userId: string, workspaceId: string, name: string, members: string[]): Promise<GroupRecord> {
  const id = `gc_${nanoid(10)}`
  const ts = now()
  await prepare(`INSERT INTO agent_groups (id, user_id, workspace_id, name, members, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`).run(id, userId, workspaceId, name, JSON.stringify(members), ts, ts)
  return (await getGroup(userId, id))!
}
export async function patchGroup(userId: string, id: string, p: { name?: string; members?: string[] }): Promise<GroupRecord | null> {
  if (p.name !== undefined) await prepare(`UPDATE agent_groups SET name = ?, updated_at = ? WHERE id = ? AND user_id = ?`).run(p.name, now(), id, userId)
  if (p.members !== undefined) await prepare(`UPDATE agent_groups SET members = ?, updated_at = ? WHERE id = ? AND user_id = ?`).run(JSON.stringify([...new Set(p.members)]), now(), id, userId)
  return getGroup(userId, id)
}
/** Disband a group chat: it leaves the screen; what was said in it stays in the database. */
export async function removeGroup(userId: string, id: string): Promise<void> {
  await prepare(`UPDATE agent_groups SET deleted_at = ? WHERE id = ? AND user_id = ?`).run(now(), id, userId)
}

/* ── conversations ───────────────────────────────────────────── */

export interface ChatPlace {
  groupId: string | null
  temp: boolean
  tempWith: string[]
  workspaceId: string | null
  unread: boolean
  /** A conversation one agent opened with another: who wrote to whom, and out of which conversation. */
  wire: { from: string; to: string; origin?: string } | null
}
interface PlaceRow {
  group_id: string | null
  temp: number | null
  temp_with: string | null
  workspace_id: string | null
  unread: number | null
  wire: string | null
}
const toPlace = (r: PlaceRow | undefined): ChatPlace => ({ groupId: r?.group_id ?? null, temp: !!r?.temp, tempWith: parse<string[]>(r?.temp_with, []), workspaceId: r?.workspace_id ?? null, unread: !!r?.unread, wire: parse<ChatPlace['wire']>(r?.wire, null) })
/** Where a conversation belongs (a group chat, a temporary chat, a talk between two agents). */
export async function chatPlace(chatId: string): Promise<ChatPlace> {
  return toPlace(await prepare(`SELECT group_id, temp, temp_with, workspace_id, unread, wire FROM chats WHERE id = ?`).get<PlaceRow>(chatId))
}
export async function setChatPlace(chatId: string, p: Partial<{ groupId: string | null; temp: boolean; tempWith: string[]; workspaceId: string | null; wire: ChatPlace['wire'] }>): Promise<void> {
  if (p.groupId !== undefined) await prepare(`UPDATE chats SET group_id = ? WHERE id = ?`).run(p.groupId, chatId)
  if (p.temp !== undefined) await prepare(`UPDATE chats SET temp = ? WHERE id = ?`).run(p.temp ? 1 : 0, chatId)
  if (p.tempWith !== undefined) await prepare(`UPDATE chats SET temp_with = ? WHERE id = ?`).run(JSON.stringify(p.tempWith), chatId)
  if (p.workspaceId !== undefined) await prepare(`UPDATE chats SET workspace_id = ? WHERE id = ?`).run(p.workspaceId, chatId)
  if (p.wire !== undefined) await prepare(`UPDATE chats SET wire = ? WHERE id = ?`).run(p.wire ? JSON.stringify(p.wire) : null, chatId)
}
/** The talk these two agents already have for this conversation, if they have one. */
export async function wireChat(userId: string, wire: { from: string; to: string; origin?: string }): Promise<Chat | null> {
  if (!wire.origin) return null
  const rows = await prepare(`SELECT id, wire FROM chats WHERE user_id = ? AND project_id = ? AND wire IS NOT NULL ORDER BY updated_at DESC LIMIT 200`).all<{ id: string; wire: string | null }>(userId, wire.to)
  const hit = rows.find((r) => {
    const w = parse<ChatPlace['wire']>(r.wire, null)
    return w?.from === wire.from && w.to === wire.to && w.origin === wire.origin
  })
  return hit ? ((await db.getChat(hit.id)) ?? null) : null
}
export async function setUnread(chatId: string, on: boolean): Promise<void> {
  await prepare(`UPDATE chats SET unread = ? WHERE id = ?`).run(on ? 1 : 0, chatId)
}

export type PlacedChat = Chat & ChatPlace & { preview?: string }
type ChatRowLike = Record<string, unknown> & PlaceRow & { id: string; title: string; model: string | null; pinned: number; project_id: string | null; created_at: number; updated_at: number; compacted_at: number | null; skill_ids: string | null; mcp_ids: string | null; mode: string | null; task_id: string | null; trading: number | null }
const toPlaced = (r: ChatRowLike): PlacedChat => ({
  id: r.id,
  title: r.title,
  model: r.model,
  pinned: !!r.pinned,
  projectId: r.project_id ?? null,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
  compactedAt: r.compacted_at ?? null,
  skillIds: r.skill_ids ? parse<string[]>(r.skill_ids, []) : null,
  mcpIds: r.mcp_ids ? parse<string[]>(r.mcp_ids, []) : null,
  mode: (r.mode as Chat['mode']) ?? null,
  taskId: r.task_id ?? null,
  trading: !!r.trading,
  ...toPlace(r),
})

/** An agent's conversations, newest first. The main agent also owns the ones from before agents existed. */
export async function listAgentChats(userId: string, agent: AgentRecord): Promise<PlacedChat[]> {
  const rows = agent.main
    ? await prepare(
        `SELECT * FROM chats WHERE user_id = ? AND task_id IS NULL AND group_id IS NULL AND COALESCE(temp, 0) = 0 AND (project_id = ? OR project_id IS NULL) ORDER BY pinned DESC, updated_at DESC`,
      ).all<ChatRowLike>(userId, agent.id)
    : await prepare(`SELECT * FROM chats WHERE user_id = ? AND task_id IS NULL AND group_id IS NULL AND COALESCE(temp, 0) = 0 AND project_id = ? ORDER BY pinned DESC, updated_at DESC`).all<ChatRowLike>(userId, agent.id)
  return rows.map(toPlaced)
}
export async function listGroupChats(userId: string, groupId: string): Promise<PlacedChat[]> {
  return (await prepare(`SELECT * FROM chats WHERE user_id = ? AND group_id = ? ORDER BY pinned DESC, updated_at DESC`).all<ChatRowLike>(userId, groupId)).map(toPlaced)
}
/** Temporary chats are kept a day. */
export const TEMP_TTL_MS = 24 * 3600_000
export async function listTempChats(userId: string, workspaceId: string, isDefault: boolean): Promise<PlacedChat[]> {
  const rows = await prepare(`SELECT * FROM chats WHERE user_id = ? AND temp = 1 AND updated_at > ? ORDER BY updated_at DESC`).all<ChatRowLike>(userId, now() - TEMP_TTL_MS)
  return rows.filter((r) => (r.workspace_id ?? (isDefault ? workspaceId : null)) === workspaceId).map(toPlaced)
}
/** Temporary chats older than a day are gone for good — that is what they are for. */
export async function purgeTempChats(): Promise<number> {
  const old = await prepare(`SELECT id FROM chats WHERE temp = 1 AND updated_at < ?`).all<{ id: string }>(now() - TEMP_TTL_MS)
  for (const c of old) await db.deleteChat(c.id)
  return old.length
}

/** One page of a conversation: the newest `limit` messages older than `before` (all of it when no limit is asked). */
export async function messagesPage(chatId: string, before: number | null, limit: number): Promise<{ messages: ChatMessage[]; more: boolean }> {
  const all = await db.listMessages(chatId)
  const older = before == null ? all : all.filter((m) => m.createdAt < before)
  const page = older.slice(Math.max(0, older.length - limit))
  return { messages: page, more: older.length > page.length }
}

/** The first words said in each of these conversations' last answers — the line under a title in a list. */
export async function previews(chatIds: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  if (!chatIds.length) return out
  const rows = await prepare(
    `SELECT DISTINCT ON (chat_id) chat_id, content FROM messages WHERE chat_id = ANY(?::text[]) AND role = 'assistant' ORDER BY chat_id, created_at DESC`,
  ).all<{ chat_id: string; content: string }>(chatIds)
  for (const r of rows) out.set(r.chat_id, plainText(r.content))
  return out
}

/** Find words in an agent's conversations (titles and what was said). */
export async function searchAgentChats(userId: string, agent: AgentRecord, q: string): Promise<{ chatId: string; title: string; snippet: string; at: number }[]> {
  const like = `%${q.replace(/[%_\\]/g, (m) => `\\${m}`)}%`
  const rows = await prepare(
    `SELECT c.id AS chat_id, c.title, m.content, m.created_at FROM chats c LEFT JOIN messages m ON m.chat_id = c.id AND m.content ILIKE @like
     WHERE c.user_id = @userId AND c.task_id IS NULL AND c.group_id IS NULL AND COALESCE(c.temp, 0) = 0
       AND (c.project_id = @agentId ${agent.main ? 'OR c.project_id IS NULL' : ''}) AND (c.title ILIKE @like OR m.id IS NOT NULL)
     ORDER BY COALESCE(m.created_at, c.updated_at) DESC LIMIT 60`,
  ).all<{ chat_id: string; title: string; content: string | null; created_at: number | null }>({ like, userId, agentId: agent.id })
  const seen = new Set<string>()
  const out: { chatId: string; title: string; snippet: string; at: number }[] = []
  const low = q.toLowerCase()
  for (const r of rows) {
    if (seen.has(r.chat_id)) continue
    seen.add(r.chat_id)
    const text = plainText(r.content ?? '', 100_000)
    const i = text.toLowerCase().indexOf(low)
    out.push({ chatId: r.chat_id, title: r.title, snippet: i < 0 ? '' : `${i > 50 ? '…' : ''}${text.slice(Math.max(0, i - 50), i + 110)}`, at: r.created_at ?? 0 })
  }
  return out
}
