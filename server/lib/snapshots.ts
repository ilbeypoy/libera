import { addSnapshot, getActiveBrokerCredential, listActiveRobinhoodLinks, pruneSnapshots, usersWithPositions } from '../db'
import { portfolioLive } from './portfolio-live'
import { usSession } from './quote-cache'

const KEEP_MS = 400 * 24 * 60 * 60 * 1000 // 400 days

/**
 * Snapshot every user's portfolio value + cost: the whole of it ('all') and each account of it,
 * from the live picture (broker accounts as the brokers report them, recorded holdings at the
 * latest price).
 */
export async function recordSnapshots(): Promise<void> {
  const users = new Set(await usersWithPositions())
  const rh = new Set((await listActiveRobinhoodLinks()).map((r) => r.user_id))
  for (const id of rh) users.add(id)
  const ib = await getActiveBrokerCredential('ibkr')
  if (ib) users.add(ib.user_id)
  const ts = Date.now()
  for (const userId of users) {
    try {
      const p = await portfolioLive(userId)
      if (!p.accounts.length) continue
      // A broker that has not reported yet would write a hole into the history: wait for the next hour.
      if (p.accounts.some((a) => a.live && !a.updatedAt)) continue
      // (A linked broker that is not connected right now would be replaced by stale hand records.)
      if (rh.has(userId) && !p.accounts.some((a) => a.broker === 'robinhood')) continue
      // cost = the capital behind the value (what the holdings cost + cash): a deposit moves both, so the
      // chart can tell money added from money made.
      await addSnapshot(userId, p.totals.value, p.totals.cost + p.totals.cash, ts)
      if (p.accounts.length > 1)
        for (const a of p.accounts) {
          const cost = p.holdings.reduce((s, h) => s + h.parts.filter((x) => x.account === a.id).reduce((t, x) => t + (x.avgCost ?? 0) * x.quantity, 0), 0)
          await addSnapshot(userId, a.value, cost + (a.cash ?? 0), ts, a.id)
        }
    } catch (e) {
      console.warn('[snapshots]', userId, e instanceof Error ? e.message : e)
    }
  }
  await pruneSnapshots(ts - KEEP_MS)
}

export function startSnapshotJob(): void {
  setTimeout(() => void recordSnapshots(), 90_000)
  // Every 15 minutes while US stocks trade (pre-market to after-hours), hourly otherwise.
  let last = Date.now()
  setInterval(() => {
    const open = usSession() !== 'closed'
    if (Date.now() - last < (open ? 14 : 59) * 60_000) return
    last = Date.now()
    void recordSnapshots()
  }, 60_000).unref?.()
}
