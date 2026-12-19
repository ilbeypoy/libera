/**
 * Skills + MCP-server management routes (per-user). Skills = reusable instruction
 * modules appended to the system prompt when enabled. MCP servers = extra remote
 * MCP endpoints injected into the Grok tool set when enabled.
 */
import { connectorRefusal } from '../lib/mcp-connect'
import { Hono } from 'hono'
import {
  listSkills, createSkill, updateSkill, deleteSkill,
  listMcpServers, createMcpServer, updateMcpServer, deleteMcpServer,
} from '../db'

export const skills = new Hono()

skills.get('/', async (c) => c.json(await listSkills(c.get('user')!.id)))
skills.post('/', async (c) => {
  const b = (await c.req.json().catch(() => ({}))) as { name?: string; instructions?: string }
  const name = (b.name ?? '').trim()
  if (!name) return c.json({ error: 'name required' }, 400)
  return c.json(await createSkill(c.get('user')!.id, name, (b.instructions ?? '').trim()))
})
skills.patch('/:id', async (c) => {
  const b = (await c.req.json().catch(() => ({}))) as { name?: string; instructions?: string; enabled?: boolean }
  const ok = await updateSkill(c.get('user')!.id, c.req.param('id'), {
    name: (b.name ?? '').trim(), instructions: (b.instructions ?? '').trim(), enabled: b.enabled !== false,
  })
  return ok ? c.json({ ok: true }) : c.json({ error: 'not found' }, 404)
})
skills.delete('/:id', async (c) => {
  const ok = await deleteSkill(c.get('user')!.id, c.req.param('id'))
  return ok ? c.json({ ok: true }) : c.json({ error: 'not found' }, 404)
})

export const mcp = new Hono()

mcp.get('/', async (c) => c.json(await listMcpServers(c.get('user')!.id)))
mcp.post('/', async (c) => {
  const b = (await c.req.json().catch(() => ({}))) as { label?: string; url?: string; allowedTools?: string }
  const label = (b.label ?? '').trim()
  const url = (b.url ?? '').trim()
  if (!label || !/^https?:\/\//i.test(url)) return c.json({ error: 'label and a valid http(s) url are required' }, 400)
  const refused = connectorRefusal(url)
  if (refused) return c.json({ error: refused }, 400)
  return c.json(await createMcpServer(c.get('user')!.id, label, url, (b.allowedTools ?? '').trim()))
})
mcp.patch('/:id', async (c) => {
  const b = (await c.req.json().catch(() => ({}))) as { label?: string; url?: string; allowedTools?: string; enabled?: boolean }
  const refused = connectorRefusal(b.url ?? '')
  if (refused) return c.json({ error: refused }, 400)
  const ok = await updateMcpServer(c.get('user')!.id, c.req.param('id'), {
    label: (b.label ?? '').trim(), url: (b.url ?? '').trim(), allowedTools: (b.allowedTools ?? '').trim(), enabled: b.enabled !== false,
  })
  return ok ? c.json({ ok: true }) : c.json({ error: 'not found' }, 404)
})
mcp.delete('/:id', async (c) => {
  const ok = await deleteMcpServer(c.get('user')!.id, c.req.param('id'))
  return ok ? c.json({ ok: true }) : c.json({ error: 'not found' }, 404)
})
