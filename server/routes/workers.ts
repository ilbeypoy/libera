/**
 * /api/workers — trade workers (admin only while IBKR trading is in its paper phase).
 *
 * A worker only ever reaches IBKR through POST /:id/approve with the hash of the exact plan
 * the user reviewed; drafting places nothing.
 */
import { withEodhdSource } from '../lib/eodhd-meter'
import { Hono } from 'hono'
import { streamSSE } from 'hono/streaming'
import { workers } from '../lib/workers/engine'
import { groups } from '../lib/workers/groups'
import { getChatUserId, getWorkerGroupRow, getWorkerRow } from '../db'
import { excursion, journal, whatIf } from '../lib/workers/journal-service'

export const workersRoute = new Hono()
// EODHD calls these routes make (the journal's bars, drafts' calendars) are counted as the workers' (lib/eodhd-meter).
workersRoute.use('*', async (c, next) => {
  await withEodhdSource('app:workers', () => next())
})

const uid = (c: { get: (k: 'user') => { id: string } | null }) => c.get('user')!.id
const body = async (c: { req: { json: () => Promise<unknown> } }) => ((await c.req.json().catch(() => ({}))) ?? {}) as Record<string, unknown>

workersRoute.get('/', async (c) => c.json(await workers.list(uid(c))))

workersRoute.get('/limits', async (c) => c.json(await workers.getLimits(uid(c))))
workersRoute.put('/limits', async (c) => {
  try {
    return c.json(await workers.setLimits(uid(c), await body(c)))
  } catch (e) {
    return c.json({ error: e instanceof Error ? e.message : String(e) }, 400)
  }
})

/**
 * The chat a worker reports to and wakes the AI in — only one of the caller's own. (A worker's callbacks run
 * the AI in that chat: someone else's chat id here would let one user read and write another's conversation.)
 */
async function ownChatId(userId: string, chatId: unknown): Promise<string | null | false> {
  if (typeof chatId !== 'string' || !chatId) return null
  return (await getChatUserId(chatId)) === userId ? chatId : false
}

/** Compile a spec into a draft + its system-computed approval card. Places nothing. */
workersRoute.post('/draft', async (c) => {
  const b = await body(c)
  const chatId = await ownChatId(uid(c), b.chatId)
  if (chatId === false) return c.json({ errors: ['chat not found'] }, 404)
  const r = await workers.draft(uid(c), b.spec, { chatId })
  return r.ok ? c.json(r.worker) : c.json({ errors: r.errors }, 400)
})

workersRoute.post('/kill-all', async (c) => c.json({ stopped: await workers.killAll(uid(c)) }))

/* Worker groups: several workers approved on one card and linked (one-cancels-others, pairs, combined P&L). */
workersRoute.get('/groups', async (c) => c.json(await groups.list(uid(c))))
workersRoute.get('/groups/:gid', async (c) => {
  const g = await groups.detail(uid(c), c.req.param('gid'))
  return g ? c.json(g) : c.json({ error: 'Not found' }, 404)
})
workersRoute.post('/groups/:gid/approve', async (c) => {
  const b = await body(c)
  if (typeof b.planHash !== 'string') return c.json({ error: 'planHash required' }, 400)
  const r = await groups.approve(uid(c), c.req.param('gid'), b.planHash)
  return r.ok ? c.json(r.group) : c.json({ error: r.error }, 409)
})
workersRoute.post('/groups/:gid/reject', async (c) =>
  (await groups.reject(uid(c), c.req.param('gid'))) ? c.json({ ok: true }) : c.json({ error: 'Not a pending draft' }, 409),
)
workersRoute.post('/groups/:gid/close', async (c) => {
  const r = await groups.close(uid(c), c.req.param('gid'))
  return r.ok ? c.json(r) : c.json(r, 409)
})

// Change notifications for the Workers page / chat cards (clients refetch what they show).
// Whose worker / group an id is (it never changes): a stream only ever tells a user about their own.
const changeOwner = new Map<string, string>()
async function ownsChange(userId: string, id: string): Promise<boolean> {
  let owner = changeOwner.get(id) ?? null
  if (!owner) {
    owner = (await getWorkerRow(id))?.user_id ?? (await getWorkerGroupRow(id))?.user_id ?? null
    if (owner) changeOwner.set(id, owner)
  }
  return owner === userId
}

workersRoute.get('/stream', (c) => {
  const userId = uid(c)
  return streamSSE(c, async (stream) => {
    let open = true
    const onChange = (id: string) => {
      void ownsChange(userId, id).then((mine) => {
        if (mine && open) void stream.writeSSE({ event: 'change', data: JSON.stringify({ id }) }).catch(() => (open = false))
      })
    }
    workers.on('change', onChange)
    groups.on('change', onChange)
    stream.onAbort(() => {
      open = false
      workers.off('change', onChange)
      groups.off('change', onChange)
    })
    await stream.writeSSE({ event: 'hello', data: JSON.stringify({ userId }) })
    while (open) {
      await stream.sleep(15_000)
      if (open) await stream.writeSSE({ event: 'ping', data: '{}' }).catch(() => (open = false))
    }
    workers.off('change', onChange)
    groups.off('change', onChange)
  })
})

/* The trade journal: every trade, how each lot exited, how far it ran — and "what if" on the same bars. */
workersRoute.get('/journal', async (c) => c.json(await journal(uid(c))))
workersRoute.get('/journal/:id/excursion', async (c) => c.json(await excursion(uid(c), c.req.param('id'))))
workersRoute.post('/journal/whatif', async (c) => {
  const b = await body(c)
  const ids = Array.isArray(b.ids) ? b.ids.filter((x): x is string => typeof x === 'string') : undefined
  return c.json(await whatIf(uid(c), ids))
})

workersRoute.get('/:id', async (c) => {
  const w = await workers.detail(uid(c), c.req.param('id'))
  return w ? c.json(w) : c.json({ error: 'Not found' }, 404)
})

workersRoute.post('/:id/approve', async (c) => {
  const b = await body(c)
  if (typeof b.planHash !== 'string') return c.json({ error: 'planHash required' }, 400)
  const r = await workers.approve(uid(c), c.req.param('id'), b.planHash)
  return r.ok ? c.json(r.worker) : c.json({ error: r.error, checks: r.checks }, 409)
})

workersRoute.post('/:id/reject', async (c) =>
  (await workers.reject(uid(c), c.req.param('id'))) ? c.json({ ok: true }) : c.json({ error: 'Not a pending draft' }, 409),
)

/** A change to a running worker (the panel's quick edit): the new spec becomes a change card to approve. */
workersRoute.post('/:id/revise', async (c) => {
  const b = await body(c)
  const chatId = await ownChatId(uid(c), b.chatId)
  if (chatId === false) return c.json({ errors: ['chat not found'] }, 404)
  const r = await workers.draft(uid(c), b.spec, { revises: c.req.param('id'), chatId })
  return r.ok ? c.json(r.worker) : c.json({ errors: r.errors }, 400)
})

workersRoute.post('/:id/close', async (c) => {
  const r = await workers.close(uid(c), c.req.param('id'))
  return r.ok ? c.json(r) : c.json(r, 409)
})

workersRoute.post('/:id/resume', async (c) => {
  const r = await workers.resume(uid(c), c.req.param('id'))
  return r.ok ? c.json(r) : c.json(r, 409)
})
