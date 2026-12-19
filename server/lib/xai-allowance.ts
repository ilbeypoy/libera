/**
 * What is left of the user's Grok plan this week — one figure for all of their agents together.
 *
 * xAI's public API does not say it. Its own command-line client reads it from one route of its CLI
 * backend (https://cli-chat-proxy.grok.com/v1/billing?format=credits, read in xai-org/grok-build:
 * crates/codegen/xai-grok-shell/src/extensions/billing.rs), with the same sign-in our subscription
 * login uses. That route is not documented and xAI may change or close it, so everything here fails
 * soft: no answer simply means "the plan does not say".
 *
 * The subscription token goes to the same host for a plan's answers (the Grok Build proxy, xai-oauth.ts); this
 * route is asked with the same headers the proxy requires there.
 */
import * as db from '../db'
import { XAI_GROK_PROXY_HEADERS, xaiAccessToken, xaiFetch } from './xai-oauth'

const BILLING_URL = 'https://cli-chat-proxy.grok.com/v1/billing?format=credits'
const TTL_MS = 5 * 60_000
const TIMEOUT_MS = 8000

export interface Allowance {
  known: boolean
  percentLeft?: number
  resetsAt?: number | null
  period?: 'weekly' | 'monthly' | null
  plan?: string | null
  note?: string
}

const cache = new Map<string, { at: number; value: Allowance }>()
/** Test hook. */
export function __clearAllowanceCache(): void {
  cache.clear()
}

/** Read the figure out of what the route answers (kept apart so it can be tested without the network). */
export function parseAllowance(body: unknown): Allowance {
  const config = (body as { config?: Record<string, unknown> | null } | null)?.config
  if (!config || typeof config !== 'object') return { known: false, note: 'The plan does not say how much is left' }
  // proto3 leaves a zero out: a missing percentage right after a reset means nothing was used yet.
  const used = typeof config.creditUsagePercent === 'number' && Number.isFinite(config.creditUsagePercent) ? config.creditUsagePercent : 0
  const period = (config.currentPeriod ?? null) as { type?: string; end?: string } | null
  const end = period?.end ?? (typeof config.billingPeriodEnd === 'string' ? config.billingPeriodEnd : null)
  const resetsAt = end ? Date.parse(end) : NaN
  const kind = String(period?.type ?? '')
  return {
    known: true,
    percentLeft: Math.max(0, Math.min(100, 100 - Math.floor(used))),
    resetsAt: Number.isFinite(resetsAt) ? resetsAt : null,
    period: /WEEK/i.test(kind) ? 'weekly' : /MONTH/i.test(kind) ? 'monthly' : null,
    plan: null,
  }
}

async function ask(token: string, subject: string | null): Promise<Response> {
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS)
  try {
    return await xaiFetch(BILLING_URL, {
      method: 'GET',
      headers: { ...XAI_GROK_PROXY_HEADERS, authorization: `Bearer ${token}`, ...(subject ? { 'x-userid': subject } : {}), accept: 'application/json' },
      signal: ctl.signal,
      redirect: 'error',
    })
  } finally {
    clearTimeout(timer)
  }
}

export async function grokAllowance(userId: string): Promise<Allowance> {
  const hit = cache.get(userId)
  if (hit && Date.now() - hit.at < TTL_MS) return hit.value
  const row = await db.getXaiSubscription(userId)
  if (!row?.refresh_sealed) return { known: false, note: 'No Grok plan is connected' }
  let value: Allowance
  try {
    let token = await xaiAccessToken(userId)
    let res = await ask(token, row.subject ?? null)
    if (res.status === 401) {
      token = await xaiAccessToken(userId, { stale: token })
      res = await ask(token, row.subject ?? null)
    }
    value = res.ok ? parseAllowance(await res.json().catch(() => null)) : { known: false, note: 'The plan did not say how much is left' }
  } catch {
    value = { known: false, note: 'The plan did not answer' }
  }
  cache.set(userId, { at: Date.now(), value })
  return value
}
