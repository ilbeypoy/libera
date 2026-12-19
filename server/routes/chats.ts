import { aiBlockedReason, withXaiRun, xaiRunFor } from '../ai/xai-auth'
import { Hono } from 'hono'
import {
  listChats,
  createChat,
  getChat,
  getChatUserId,
  listMessages,
  renameChat,
  setChatPinned,
  setChatProject,
  deleteChat,
  getProjectUserId,
  addUsage,
  setChatTools,
  setChatMode,
  setChatModel,
  setChatTrading,
} from '../db'
import { compactChat } from '../ai/compact'
import { messagesPage, setUnread } from '../lib/agents/db'
import { clearWorkspace, resolveInWorkspace, outputsDir } from '../lib/sandbox'
import { openInside } from '../lib/safe-fs'
import type { ChatMode } from '../../shared/types'
import { MODEL_IDS } from '../../shared/models'

export const chats = new Hono()

// Friendly content types for the download route (everything else → octet-stream).
const DOWNLOAD_MIME: Record<string, string> = {
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  csv: 'text/csv', json: 'application/json', txt: 'text/plain', md: 'text/markdown',
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', svg: 'image/svg+xml',
  zip: 'application/zip', html: 'text/html',
}

chats.get('/', async (c) => c.json(await listChats(c.get('user')!.id)))

// Manual compaction (the /compact command / header button). Optional focus.
chats.post('/:id/compact', async (c) => {
  const userId = c.get('user')!.id
  const id = c.req.param('id')
  if (await getChatUserId(id) !== userId) return c.json({ error: 'not found' }, 404)
  const { focus } = (await c.req.json().catch(() => ({}))) as { focus?: string }
  // The summary is a model call: it is paid like any run of this user (their own Grok plan unless they are the admin).
  const blocked = await aiBlockedReason(userId)
  if (blocked) return c.json({ error: blocked }, 403)
  try {
    const res = await withXaiRun(await xaiRunFor(userId), () => compactChat(id, focus))
    if (!res) return c.json({ error: 'Not enough conversation to compact yet.' }, 400)
    await addUsage(userId, id, null, res.usage.input, res.usage.output)
    return c.json({ ok: true, compactedAt: res.compactedAt, context: res.context ?? null })
  } catch (e) {
    return c.json({ error: e instanceof Error ? e.message : 'Compaction failed' }, 502)
  }
})

chats.post('/', async (c) => {
  const userId = c.get('user')!.id
  const body = (await c.req.json().catch(() => ({}))) as { title?: string; projectId?: string | null }
  let projectId = body.projectId ?? null
  if (projectId && await getProjectUserId(projectId) !== userId) projectId = null
  return c.json(await createChat(body.title?.trim() || 'New chat', null, projectId, userId))
})

chats.get('/:id', async (c) => {
  const chat = await getChat(c.req.param('id'))
  if (!chat || await getChatUserId(chat.id) !== c.get('user')!.id) return c.json({ error: 'not found' }, 404)
  // A long conversation comes in pieces: the newest `limit` messages, then older ones on demand (`before`).
  const limit = Number(c.req.query('limit'))
  if (Number.isFinite(limit) && limit > 0) {
    const before = Number(c.req.query('before'))
    const page = await messagesPage(chat.id, Number.isFinite(before) && before > 0 ? before : null, Math.min(200, Math.floor(limit)))
    if (chat.unread) await setUnread(chat.id, false)
    return c.json({ chat: { ...chat, unread: false }, messages: page.messages, more: page.more })
  }
  return c.json({ chat, messages: await listMessages(chat.id) })
})

// Download a deliverable the AI produced (present_files). Only files under the chat's
// /mnt/user-data/outputs are served, and only to the chat's owner.
chats.get('/:id/files/:name', async (c) => {
  const userId = c.get('user')!.id
  const id = c.req.param('id')
  if (await getChatUserId(id) !== userId) return c.json({ error: 'not found' }, 404)
  const name = c.req.param('name')
  let abs: string
  try {
    abs = resolveInWorkspace(id, `/mnt/user-data/outputs/${name}`)
  } catch {
    return c.json({ error: 'bad path' }, 400)
  }
  const root = outputsDir(id)
  if (abs !== root && !abs.startsWith(root + '/')) return c.json({ error: 'bad path' }, 400)
  // Opened through lib/safe-fs: a link the sandbox left in outputs that leads anywhere else is not served.
  const fh = await openInside(abs, root).catch(() => null)
  if (!fh) return c.json({ error: 'not found' }, 404)
  let buf: Buffer<ArrayBuffer>
  try {
    buf = (await fh.readFile()) as Buffer<ArrayBuffer> // a plain ArrayBuffer underneath
  } finally {
    await fh.close().catch(() => {})
  }
  const ext = (name.split('.').pop() || '').toLowerCase()
  return new Response(buf, {
    headers: {
      'Content-Type': DOWNLOAD_MIME[ext] || 'application/octet-stream',
      'Content-Disposition': `attachment; filename="${name.replace(/[\r\n"]/g, '')}"`,
      'Content-Length': String(buf.length),
      'Cache-Control': 'private, no-store',
    },
  })
})

chats.patch('/:id', async (c) => {
  const id = c.req.param('id')
  const userId = c.get('user')!.id
  if (await getChatUserId(id) !== userId) return c.json({ error: 'not found' }, 404)
  const body = (await c.req.json().catch(() => ({}))) as {
    title?: string
    pinned?: boolean
    projectId?: string | null
  }
  if (typeof body.title === 'string') await renameChat(id, body.title.trim() || 'Untitled')
  if (typeof body.pinned === 'boolean') await setChatPinned(id, body.pinned)
  if (body.projectId !== undefined) {
    if (body.projectId === null || await getProjectUserId(body.projectId) === userId) {
      await setChatProject(id, body.projectId)
    }
  }
  return c.json(await getChat(id))
})

// Per-chat Skill/MCP selection (null arrays = use the user's defaults).
chats.patch('/:id/tools', async (c) => {
  const id = c.req.param('id')
  if (await getChatUserId(id) !== c.get('user')!.id) return c.json({ error: 'not found' }, 404)
  const b = (await c.req.json().catch(() => ({}))) as { skillIds?: string[] | null; mcpIds?: string[] | null }
  await setChatTools(id, Array.isArray(b.skillIds) ? b.skillIds : null, Array.isArray(b.mcpIds) ? b.mcpIds : null)
  return c.json({ ok: true })
})

// Per-chat model mode (fast/expert/heavy) — lets the user switch on an idle/empty chat
// too, not just on send. null clears it back to the default.
chats.patch('/:id/mode', async (c) => {
  const id = c.req.param('id')
  if (await getChatUserId(id) !== c.get('user')!.id) return c.json({ error: 'not found' }, 404)
  const b = (await c.req.json().catch(() => ({}))) as { mode?: ChatMode | null }
  const valid: ChatMode[] = ['fast', 'auto', 'expert', 'heavy']
  await setChatMode(id, b.mode && valid.includes(b.mode) ? b.mode : null)
  return c.json({ ok: true })
})

// Per-chat Trading switch — attaches the worker and order tools to this chat's turns (they act on the user's own brokers).
chats.patch('/:id/trading', async (c) => {
  const id = c.req.param('id')
  const user = c.get('user')!
  if (await getChatUserId(id) !== user.id) return c.json({ error: 'not found' }, 404)
  const b = (await c.req.json().catch(() => ({}))) as { enabled?: boolean }
  await setChatTrading(id, !!b.enabled)
  return c.json({ ok: true })
})

// Per-chat model (grok-4.3 / grok-4.6, registry-validated). null clears back to default.
chats.patch('/:id/model', async (c) => {
  const id = c.req.param('id')
  if (await getChatUserId(id) !== c.get('user')!.id) return c.json({ error: 'not found' }, 404)
  const b = (await c.req.json().catch(() => ({}))) as { model?: string | null }
  await setChatModel(id, b.model && MODEL_IDS.includes(b.model) ? b.model : null)
  return c.json({ ok: true })
})

chats.delete('/:id', async (c) => {
  const id = c.req.param('id')
  if (await getChatUserId(id) !== c.get('user')!.id) return c.json({ error: 'not found' }, 404)
  await deleteChat(id)
  await clearWorkspace(id).catch(() => {}) // remove the chat's sandbox files too
  return c.json({ ok: true })
})
