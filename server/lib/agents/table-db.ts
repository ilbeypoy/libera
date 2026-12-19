/**
 * What a table keeps: the job on its board (one open job a conversation), and — for a group chat —
 * its standing rules in the user's words and the few lines it learned from the jobs it closed.
 */
import type { Job, TableStore } from '../../ai/table'
import { exec, prepare } from '../pg'

export async function initTableDb(): Promise<void> {
  await exec(`
    CREATE TABLE IF NOT EXISTS table_jobs (
      id TEXT PRIMARY KEY,
      chat_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      state TEXT NOT NULL,
      data TEXT NOT NULL,
      created_at BIGINT,
      updated_at BIGINT
    );
    CREATE INDEX IF NOT EXISTS table_jobs_chat ON table_jobs (chat_id, updated_at);
    CREATE INDEX IF NOT EXISTS table_jobs_state ON table_jobs (state);

    ALTER TABLE agent_groups ADD COLUMN IF NOT EXISTS rules TEXT;
    ALTER TABLE agent_groups ADD COLUMN IF NOT EXISTS notes TEXT;
  `)
}

const parse = <T,>(raw: string | null | undefined, fallback: T): T => {
  if (!raw) return fallback
  try {
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

/** The job last on a conversation's board (open or closed). */
export async function lastJob(chatId: string): Promise<Job | null> {
  const r = await prepare(`SELECT data FROM table_jobs WHERE chat_id = ? ORDER BY created_at DESC LIMIT 1`).get<{ data: string }>(chatId)
  return r ? parse<Job | null>(r.data, null) : null
}
/** The job a conversation is on, if it has one that is not closed. */
export async function openJobOf(chatId: string): Promise<Job | null> {
  const j = await lastJob(chatId)
  return j && j.state !== 'done' ? j : null
}
export async function saveJob(chatId: string, userId: string, job: Job): Promise<void> {
  await prepare(
    `INSERT INTO table_jobs (id, chat_id, user_id, state, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET state = EXCLUDED.state, data = EXCLUDED.data, updated_at = EXCLUDED.updated_at`,
  ).run(job.id, chatId, userId, job.state, JSON.stringify(job), job.createdAt, job.updatedAt)
}
/** Put a job away (the user dismissed it from the board). */
export async function dismissJob(chatId: string, userId: string): Promise<boolean> {
  const j = await openJobOf(chatId)
  if (!j) return false
  await saveJob(chatId, userId, { ...j, state: 'done', closedAt: Date.now(), updatedAt: Date.now() })
  return true
}
/** Conversations whose job was in the middle of being worked (asked at start-up, to take them up again). */
export async function jobsInFlight(): Promise<{ chatId: string; userId: string }[]> {
  const rows = await prepare(`SELECT DISTINCT chat_id, user_id FROM table_jobs WHERE state IN ('briefing', 'working', 'closing', 'checking')`).all<{ chat_id: string; user_id: string }>()
  return rows.map((r) => ({ chatId: r.chat_id, userId: r.user_id }))
}

/** A table's own shelf. `groupId` null: a temporary chat — it has a board while it lasts, and keeps nothing else. */
export function tableStore(chatId: string, userId: string, groupId: string | null): TableStore {
  const group = () => (groupId ? prepare(`SELECT rules, notes FROM agent_groups WHERE id = ? AND user_id = ?`).get<{ rules: string | null; notes: string | null }>(groupId, userId) : Promise.resolve(undefined))
  return {
    job: () => openJobOf(chatId),
    save: (job) => saveJob(chatId, userId, job),
    rules: async () => (await group())?.rules ?? '',
    setRules: async (text) => {
      if (groupId) await prepare(`UPDATE agent_groups SET rules = ?, updated_at = ? WHERE id = ? AND user_id = ?`).run(text, Date.now(), groupId, userId)
    },
    notes: async () => parse<string[]>((await group())?.notes, []),
    addNote: async (text) => {
      if (!groupId) return
      const next = [...parse<string[]>((await group())?.notes, []), text].slice(-8)
      await prepare(`UPDATE agent_groups SET notes = ? WHERE id = ? AND user_id = ?`).run(JSON.stringify(next), groupId, userId)
    },
  }
}
