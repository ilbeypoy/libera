import { Hono } from 'hono'
import { listMemory, rememberMemory, forgetMemory, patchMemory, endNote } from '../db'
import type { MemoryKind, MemoryScope } from '../../shared/types'

export const memory = new Hono()

const KINDS: MemoryKind[] = ['portfolio', 'watchlist', 'preference', 'fact', 'topic', 'note']
const SCOPES: MemoryScope[] = ['global', 'project', 'chat']

function asScope(s: unknown): MemoryScope {
  return SCOPES.includes(s as MemoryScope) ? (s as MemoryScope) : 'global'
}

memory.get('/', async (c) => {
  const scope = asScope(c.req.query('scope'))
  const scopeId = scope === 'global' ? null : c.req.query('scopeId') ?? null
  return c.json(await listMemory(c.get('user')!.id, scope, scopeId))
})

memory.post('/', async (c) => {
  const b = (await c.req.json().catch(() => ({}))) as {
    scope?: string
    scopeId?: string | null
    kind?: string
    label?: string
    value?: unknown
  }
  if (!b.label) return c.json({ error: 'label required' }, 400)
  const kind = (KINDS.includes(b.kind as MemoryKind) ? b.kind : 'fact') as MemoryKind
  const scope = asScope(b.scope)
  const scopeId = scope === 'global' ? null : b.scopeId ?? null
  return c.json(await rememberMemory(c.get('user')!.id, scope, scopeId, kind, b.label, b.value ?? ''))
})

memory.patch('/:id', async (c) => {
  const b = (await c.req.json().catch(() => ({}))) as { label?: string; value?: unknown; kind?: string; off?: boolean; end?: boolean }
  // A note on a stock is ended by hand like any that ends by itself: kept, with when and why, no longer read.
  if (b.end) return (await endNote(c.get('user')!.id, c.req.param('id'), 'ended by you')) ? c.json({ ended: true }) : c.json({ error: 'not found or already ended' }, 404)
  const m = await patchMemory(c.get('user')!.id, c.req.param('id'), {
    label: typeof b.label === 'string' && b.label.trim() ? b.label.trim() : undefined,
    value: b.value,
    kind: KINDS.includes(b.kind as MemoryKind) ? (b.kind as MemoryKind) : undefined,
    off: typeof b.off === 'boolean' ? b.off : undefined,
  })
  return m ? c.json(m) : c.json({ error: 'not found' }, 404)
})

memory.delete('/:id', async (c) =>
  c.json({ removed: await forgetMemory(c.get('user')!.id, c.req.param('id')) }),
)
