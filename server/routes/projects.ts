import { Hono } from 'hono'
import {
  createProject,
  listProjects,
  getProject,
  getProjectUserId,
  renameProject,
  setProjectInstructions,
  deleteProject,
  searchProjectMessages,
} from '../db'

export const projects = new Hono()

projects.get('/', async (c) => c.json(await listProjects(c.get('user')!.id)))

projects.post('/', async (c) => {
  const b = (await c.req.json().catch(() => ({}))) as { name?: string }
  return c.json(await createProject(b.name?.trim() || 'New project', c.get('user')!.id))
})

projects.patch('/:id', async (c) => {
  const id = c.req.param('id')
  if (await getProjectUserId(id) !== c.get('user')!.id) return c.json({ error: 'not found' }, 404)
  const b = (await c.req.json().catch(() => ({}))) as { name?: string; instructions?: string }
  if (typeof b.name === 'string') await renameProject(id, b.name.trim() || 'Untitled project')
  if (typeof b.instructions === 'string') await setProjectInstructions(id, b.instructions)
  return c.json(await getProject(id))
})

projects.delete('/:id', async (c) => {
  const id = c.req.param('id')
  if (await getProjectUserId(id) !== c.get('user')!.id) return c.json({ error: 'not found' }, 404)
  await deleteProject(id)
  return c.json({ ok: true })
})

projects.get('/:id/search', async (c) => {
  const id = c.req.param('id')
  const userId = c.get('user')!.id
  if (await getProjectUserId(id) !== userId) return c.json({ error: 'not found' }, 404)
  return c.json(await searchProjectMessages(userId, id, c.req.query('q') ?? '', c.req.query('exclude') ?? ''))
})
