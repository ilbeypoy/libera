import { env, hasXaiManagement } from '../env'
import type { XaiBalance } from '@shared/types'

/**
 * Reads the xAI team's LIVE prepaid balance via the Management API. This needs a
 * dedicated MANAGEMENT key (a read-only "xai-token-…" from the xAI Console) — the
 * normal chat key returns 401. team_id auto-resolves from the chat key's
 * /v1/api-key metadata unless XAI_TEAM_ID overrides it. Result is cached briefly.
 *
 * The number the Console shows is NOT the settled `prepaid/balance.total` (that
 * ignores the current cycle's unbilled usage). It's the live postpaid invoice
 * preview: available = prepaidCreditsUsed − prepaidCredits (USD cents, credits are
 * stored negative). e.g. credits −500 ($5 bought) − used −259 → $2.41 remaining.
 * We use the preview as the source of truth and fall back to prepaid/balance.
 */

let cachedTeamId = ''
let cache: { at: number; data: XaiBalance } | null = null
const TTL_MS = 30_000

async function resolveTeamId(): Promise<string> {
  if (env.XAI_TEAM_ID) return env.XAI_TEAM_ID
  if (cachedTeamId) return cachedTeamId
  const res = await fetch(`${env.XAI_BASE_URL}/api-key`, {
    headers: { authorization: `Bearer ${env.XAI_API_KEY}` },
  })
  if (!res.ok) throw new Error(`could not resolve team_id (api-key ${res.status})`)
  const j = (await res.json()) as { team_id?: string }
  if (!j.team_id) throw new Error('api-key response had no team_id')
  cachedTeamId = j.team_id
  return cachedTeamId
}

function toNum(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v)
  return null
}

/** xAI money fields are `{ val: "<USD cents>" }` (sometimes a bare number/string). */
function cents(o: unknown): number | null {
  if (o && typeof o === 'object' && 'val' in o) return toNum((o as { val: unknown }).val)
  return toNum(o)
}

/** Live balance from `postpaid/invoice/preview` — matches the Console figure. */
export function parsePreview(raw: unknown): {
  balance: number | null
  spentThisCycle: number | null
  owed: number | null
  prepaidApplied: number | null
} {
  const ci = (raw && typeof raw === 'object' ? (raw as Record<string, unknown>).coreInvoice : null) as
    | Record<string, unknown>
    | null
  if (!ci) return { balance: null, spentThisCycle: null, owed: null, prepaidApplied: null }
  const credits = cents(ci.prepaidCredits) // e.g. -500  ($5 of prepaid bought, negative = credit)
  const used = cents(ci.prepaidCreditsUsed) ?? 0 // e.g. -500 (this cycle's prepaid burn, all of it)
  const spend = cents(ci.totalWithCorr) // e.g. 1629  (this cycle's TOTAL usage cost, before prepaid)
  const invoice = cents(ci.amountAfterVat) // e.g. 1129  ($11.29 — the REAL amount owed: usage − prepaid + VAT)
  const balance = credits === null ? null : Math.max(0, used - credits) / 100 // remaining prepaid credit
  return {
    balance,
    spentThisCycle: spend === null ? null : spend / 100, // total usage this cycle
    owed: invoice === null ? null : invoice / 100, // what's actually owed after prepaid is applied
    prepaidApplied: used ? -used / 100 : null, // prepaid credit consumed this cycle (used is negative)
  }
}

/** Fallback: settled prepaid credit from `prepaid/balance` (`total.val`, negative = credit). */
export function parsePrepaidBalance(raw: unknown): number | null {
  const total = raw && typeof raw === 'object' ? (raw as Record<string, unknown>).total : null
  const c = cents(total)
  return c === null ? null : -c / 100
}

async function getJson(url: string): Promise<{ ok: boolean; status: number; raw: unknown; text: string }> {
  const res = await fetch(url, { headers: { authorization: `Bearer ${env.XAI_MANAGEMENT_API_KEY}` } })
  const text = await res.text()
  let raw: unknown = text
  try {
    raw = JSON.parse(text)
  } catch {
    /* leave as text */
  }
  return { ok: res.ok, status: res.status, raw, text }
}

export async function getXaiBalance(force = false): Promise<XaiBalance> {
  if (!hasXaiManagement) {
    return { configured: false, ok: false, balance: null, currency: null, raw: null }
  }
  if (!force && cache && Date.now() - cache.at < TTL_MS) return cache.data

  let data: XaiBalance
  try {
    const teamId = await resolveTeamId()
    const base = `${env.XAI_MANAGEMENT_BASE_URL}/v1/billing/teams/${teamId}`

    // Two live reads, combined: the invoice PREVIEW (this cycle's usage + what's owed) and
    // the prepaid BALANCE (the authoritative remaining credit — sums every arbitrary top-up
    // and spend, so nothing is assumed/hard-coded). Prepaid is always consumed before postpaid.
    const [prev, bal] = await Promise.all([
      getJson(`${base}/postpaid/invoice/preview`),
      getJson(`${base}/prepaid/balance`),
    ])
    const pv = prev.ok
      ? parsePreview(prev.raw)
      : { balance: null, spentThisCycle: null, owed: null, prepaidApplied: null }
    // Authoritative remaining prepaid from /prepaid/balance; fall back to the preview's derived value.
    const prepaidLeft = bal.ok ? parsePrepaidBalance(bal.raw) : pv.balance

    if (prev.ok || bal.ok) {
      data = {
        configured: true,
        ok: true,
        balance: prepaidLeft,
        currency: 'USD',
        spentThisCycle: pv.spentThisCycle,
        owed: pv.owed,
        prepaidApplied: pv.prepaidApplied,
        raw: { preview: prev.raw, prepaidBalance: bal.raw },
      }
    } else {
      const r = prev.raw
      const msg =
        r && typeof r === 'object' && 'message' in r ? String((r as { message: unknown }).message) : prev.text.slice(0, 200)
      data = { configured: true, ok: false, balance: null, currency: null, raw: r, error: `xAI ${prev.status}: ${msg}` }
    }
  } catch (err) {
    data = {
      configured: true,
      ok: false,
      balance: null,
      currency: null,
      raw: null,
      error: err instanceof Error ? err.message : String(err),
    }
  }
  cache = { at: Date.now(), data }
  return data
}
