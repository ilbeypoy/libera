/**
 * /api/orders — chat orders ("tickets"), admin only while IBKR trading is in its paper phase.
 * A ticket reaches IBKR only through POST /:id/approve with the hash of the exact card reviewed.
 */
import { Hono } from 'hono'
import { streamSSE } from 'hono/streaming'
import { desk } from '../lib/orders/desk'
import { getTicketRow } from '../db'

export const ordersRoute = new Hono()

const uid = (c: { get: (k: 'user') => { id: string } | null }) => c.get('user')!.id
const body = async (c: { req: { json: () => Promise<unknown> } }) => ((await c.req.json().catch(() => ({}))) ?? {}) as Record<string, unknown>

ordersRoute.get('/', async (c) => c.json(await desk.list(uid(c))))

// Whose ticket an id is (it never changes): a stream only ever tells a user about their own.
const ticketOwner = new Map<string, string | null>()
async function ownsTicket(userId: string, id: string): Promise<boolean> {
  if (!ticketOwner.has(id)) {
    const owner = (await getTicketRow(id))?.user_id ?? null
    if (owner) ticketOwner.set(id, owner)
    return owner === userId
  }
  return ticketOwner.get(id) === userId
}

ordersRoute.get('/stream', (c) =>
  streamSSE(c, async (stream) => {
    const userId = uid(c)
    let open = true
    const onChange = (id: string) => {
      void ownsTicket(userId, id).then((mine) => {
        if (mine && open) void stream.writeSSE({ event: 'change', data: JSON.stringify({ id }) }).catch(() => (open = false))
      })
    }
    desk.on('change', onChange)
    stream.onAbort(() => {
      open = false
      desk.off('change', onChange)
    })
    await stream.writeSSE({ event: 'hello', data: '{}' })
    while (open) {
      await stream.sleep(15_000)
      if (open) await stream.writeSSE({ event: 'ping', data: '{}' }).catch(() => (open = false))
    }
    desk.off('change', onChange)
  }),
)

/** Compile an order the user filled in on the ticket into a draft + its system-computed card. Places nothing. */
ordersRoute.post('/draft', async (c) => {
  const b = await body(c)
  const r = await desk.draft(uid(c), b.spec, { chatId: null, shortAllowed: false })
  return r.ok ? c.json(r.ticket) : c.json({ errors: r.errors }, 400)
})

ordersRoute.get('/:id', async (c) => {
  const t = await desk.detail(uid(c), c.req.param('id'))
  return t ? c.json(t) : c.json({ error: 'Not found' }, 404)
})

ordersRoute.post('/:id/approve', async (c) => {
  const b = await body(c)
  if (typeof b.planHash !== 'string') return c.json({ error: 'planHash required' }, 400)
  const r = await desk.approve(uid(c), c.req.param('id'), b.planHash)
  return r.ok ? c.json(r.ticket) : c.json({ error: r.error }, 409)
})

ordersRoute.post('/:id/reject', async (c) => c.json({ ok: await desk.reject(uid(c), c.req.param('id')) }))

ordersRoute.post('/:id/cancel', async (c) => {
  const r = await desk.cancel(uid(c), c.req.param('id'))
  return r.ok ? c.json(r) : c.json(r, 409)
})
