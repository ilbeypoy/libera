/**
 * Which xAI account pays for a run: the user's own Grok subscription or the server's API key.
 *
 * A run carries its plan in AsyncLocalStorage, so every model call inside it — tool steps,
 * sub-agents, compaction, the chat title — uses the same account, and a switch to the API key
 * mid-run (the subscription's usage ran out) applies to all of them at once. Calls made outside
 * a run keep using the API key, exactly as before.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { xaiKeyOf } from '../lib/keys'
import { env } from '../env'
import * as db from '../db'

// After xAI says the plan's usage ran out, runs start on the API key for a while instead of
// spending a refused request each time; after it, the subscription is tried again.
const EXHAUSTED_BACKOFF_MS = 30 * 60_000

export interface XaiTally {
  requests: number
  input: number
  output: number
  /** API: xAI's billed cost. Subscription: what the API would have billed at list price (tokens ×
   *  the model's rates + server tool calls), since xAI's subscription figure is ~34% of that. */
  costUsd: number
}

export interface XaiRun {
  userId: string
  mode: 'subscription' | 'api'
  fallbackToApi: boolean
  /** No API key stands behind this run (the person has none of their own, and the server's answers only for the admin): only their Grok account can pay. */
  ownOnly: boolean
  /** The API key this run pays with when it is not on a Grok account: the person's own, else — for the admin — the server's. */
  apiKey: string | null
  /** Why this run is on the API key despite a connected subscription (shown under the answer). */
  switched: { at: number; reason: string; midRun: boolean } | null
  /** Opaque items minted on the subscription account (encrypted reasoning, compaction, server
   *  tool traces) — never replayed to the API account. */
  minted: WeakSet<object>
  tally: { subscription: XaiTally; api: XaiTally }
  /** Tells the live chat about a mid-run switch. */
  notify?: (text: string) => void
}

const als = new AsyncLocalStorage<XaiRun>()

export const currentXaiRun = (): XaiRun | undefined => als.getStore()

export function withXaiRun<T>(run: XaiRun | null, fn: () => Promise<T>): Promise<T> {
  return run ? als.run(run, fn) : fn()
}

// Who may be answered by the server's API key: the admin alone.
let adminOverride: Set<string> | null = null
/** Test hook: these users are the admins (null = ask the users table again). */
export function __setXaiAdmins(ids: string[] | null): void {
  adminOverride = ids ? new Set(ids) : null
}
const isAdmin = async (userId: string): Promise<boolean> => (adminOverride ? adminOverride.has(userId) : (await db.getUserById(userId))?.role === 'admin')

const emptyTally = (): XaiTally => ({ requests: 0, input: 0, output: 0, costUsd: 0 })

/** The account plan for a run by `userId`; null = no subscription connected (API key, as before). */
export async function xaiRunFor(userId: string): Promise<XaiRun | null> {
  const row = await db.getXaiSubscription(userId)
  // A person pays for their own runs: with their Grok account, or with an API key of their own (Apps → Grok).
  // Only the admin's runs may be paid by the server's API key. With neither, the run still carries that rule.
  const own = await xaiKeyOf(userId)
  const admin = await isAdmin(userId)
  if (!row && !own && admin) return null
  const apiKey = own ?? (admin ? env.XAI_API_KEY || null : null)
  const run: XaiRun = {
    userId,
    mode: row ? 'subscription' : 'api',
    fallbackToApi: !!apiKey && (row ? row.fallback_to_api !== 0 : true),
    ownOnly: !apiKey,
    apiKey,
    switched: null,
    minted: new WeakSet(),
    tally: { subscription: emptyTally(), api: emptyTally() },
  }
  // A subscription known to be unusable right now doesn't get a request — the API key answers.
  // Without the fallback the run still tries it, so the user gets xAI's own reason.
  if (!row) return run
  const unusable = !row.refresh_sealed
    ? row.status === 'tier_denied'
      ? 'this Grok plan is not allowed to use the xAI API'
      : 'the Grok subscription must be reconnected'
    : row.exhausted_at != null && Date.now() - row.exhausted_at < EXHAUSTED_BACKOFF_MS
      ? 'the Grok subscription’s usage limit was reached recently'
      : null
  if (unusable && run.fallbackToApi) {
    run.mode = 'api'
    run.switched = { at: Date.now(), reason: unusable, midRun: false }
  }
  return run
}

/** Record opaque items the subscription account produced, so the API account never gets them. */
export function mintOpaque(run: XaiRun, items: unknown[]): void {
  for (const it of items) {
    if (!it || typeof it !== 'object') continue
    const type = String((it as { type?: unknown }).type ?? '')
    if (type === 'reasoning' || type === 'compaction' || (type.endsWith('_call') && type !== 'function_call')) run.minted.add(it)
  }
}

/** Log the run's token use split by who paid (after everything in the run finished). */
export async function recordXaiUsage(userId: string, chatId: string | null, model: string | null, run: XaiRun): Promise<void> {
  for (const via of ['subscription', 'api'] as const) {
    const t = run.tally[via]
    if (t.requests) await db.addUsage(userId, chatId, model, t.input, t.output, { via, costUsd: t.costUsd })
  }
}

/** The message meta summary: who paid for this answer. */
export function billingMeta(run: XaiRun | undefined): { via: 'subscription' | 'api' | 'mixed'; switched?: string } | undefined {
  if (!run) return undefined
  const s = run.tally.subscription.requests
  const a = run.tally.api.requests
  const via = s && a ? 'mixed' : s ? 'subscription' : 'api'
  return { via, ...(run.switched ? { switched: run.switched.reason } : {}) }
}

export const GROK_REQUIRED = 'Your agents need an AI account to answer: sign in with your Grok account, or add an xAI API key of your own, in Apps → Grok.'
/** Why this user cannot start an AI run right now (null = they can): a Grok account, a key of their own, or — the admin — the server's key. */
export async function aiBlockedReason(userId: string): Promise<string | null> {
  if (await xaiKeyOf(userId)) return null
  const row = await db.getXaiSubscription(userId)
  if (row?.refresh_sealed) return null
  if (await isAdmin(userId)) return env.XAI_API_KEY ? null : GROK_REQUIRED
  return row?.status === 'tier_denied' ? 'This Grok plan is not allowed to use the xAI API — connect a plan that is, or add an xAI API key of your own, in Apps → Grok.' : GROK_REQUIRED
}
