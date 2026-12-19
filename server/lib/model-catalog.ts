/**
 * The models on offer, asked from xAI instead of written into the code. Twice a day the server asks the
 * account which models it can use (GET /v1/models) and reads each one's own page on docs.x.ai (a plain
 * Markdown page per model: context window, reasoning efforts, prices). The list is kept in the database,
 * handed to the engine and the app (shared/models.ts → setCatalog), and the newest is what is used unless
 * a person chose another in Settings; a choice that is no longer offered falls back to the newest. When xAI
 * cannot be asked, what was known last stays.
 */
import { env } from '../env'
import { catalog, setCatalog, type ModelSpec, type ReasoningEffort } from '../../shared/models'
import * as cdb from './copy/db'
import { xaiKeyOf } from './keys'
import { pool } from './pg'

const FLAG = 'models.catalog'
const DOCS = 'https://docs.x.ai/developers/models'
const EVERY = 12 * 3600_000
const EFFORTS: ReasoningEffort[] = ['none', 'low', 'medium', 'high', 'xhigh']
/** The main line only ("grok-4.7"): dated snapshots, image/video models and special variants are not what agents think with. */
const MAINLINE = /^grok-\d+(\.\d+)?$/

let fetchedAt = 0
let source: 'xai' | 'stored' | 'built-in' = 'built-in'
export const catalogInfo = () => ({ at: fetchedAt, source, models: catalog() })

/** Something to ask xAI with: the server's key, else a key someone entered, else nothing (then what is known stays). */
async function bearer(): Promise<string | null> {
  if (env.XAI_API_KEY) return env.XAI_API_KEY
  const r = (await pool.query(`SELECT owner FROM api_keys WHERE scope = 'xai' ORDER BY updated_at DESC LIMIT 5`).catch(() => ({ rows: [] }))).rows as { owner: string }[]
  for (const x of r) {
    const k = await xaiKeyOf(x.owner).catch(() => null)
    if (k) return k
  }
  return null
}

const money = (s: string | undefined) => (s ? Number(s.replace(/[$,]/g, '')) : NaN)
/** One model's own page, read into what the engine needs. null = no such page, or not a model that reasons. */
export function parseModelPage(id: string, md: string): Omit<ModelSpec, 'created'> | null {
  const label = /^#\s+(.+)$/m.exec(md)?.[1]?.trim()
  const context = Number(/Context window:\*\*\s*([\d,]+)\s*tokens/i.exec(md)?.[1]?.replace(/,/g, ''))
  const efforts = (/Reasoning efforts \(supported\):\*\*\s*(.+)$/im.exec(md)?.[1] ?? '').split(',').map((x) => x.replace(/[`\s]/g, '')).filter((x): x is ReasoningEffort => (EFFORTS as string[]).includes(x))
  const row = (name: string) => new RegExp(`^\\|\\s*${name}\\s*\\|\\s*(\\$[\\d.,]+)\\s*\\|\\s*(\\$[\\d.,]+)?`, 'im').exec(md)
  const input = money(row('Input')?.[1])
  const cachedInput = money(row('Cached input')?.[1])
  const output = money(row('Output')?.[1])
  const long = /<\s*(\d+)k prompt tokens/i.exec(md)?.[1]
  if (!label || !(context > 0) || !efforts.length || !Number.isFinite(input) || !Number.isFinite(output)) return null
  const about = md.split('\n').map((l) => l.trim()).find((l) => l && !l.startsWith('#'))
  const k = context >= 1_000_000 ? `${context / 1_000_000}M` : `${Math.round(context / 1000)}k`
  return {
    id,
    label,
    blurb: `${k} context · $${input} in, $${output} out per 1M tokens`,
    context,
    longContextAt: long ? Number(long) * 1000 : 200_000,
    price: { input, cachedInput: Number.isFinite(cachedInput) ? cachedInput : input, output },
    efforts: EFFORTS.filter((e) => efforts.includes(e)),
    ...(about ? { about: about.slice(0, 200) } : {}),
  }
}

/** Ask xAI now. Returns what changed, or why nothing did. */
export async function refreshCatalog(): Promise<{ ok: boolean; models: string[]; note?: string }> {
  const key = await bearer()
  const known = new Map(catalog().map((m) => [m.id, m]))
  let ids: { id: string; created: number }[] = [...known.values()].map((m) => ({ id: m.id, created: m.created ?? 0 }))
  let asked = false
  if (key) {
    try {
      const res = await fetch(`${env.XAI_BASE_URL}/models`, { headers: { authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(15_000) })
      if (res.ok) {
        const j = (await res.json()) as { data?: { id?: string; created?: number }[] }
        const offered = (j.data ?? []).filter((m): m is { id: string; created?: number } => typeof m.id === 'string' && MAINLINE.test(m.id)).map((m) => ({ id: m.id, created: (m.created ?? 0) * 1000 }))
        if (offered.length) {
          ids = offered
          asked = true
        }
      }
    } catch {
      /* what is known stays */
    }
  }
  const out: ModelSpec[] = []
  for (const m of ids) {
    let spec: Omit<ModelSpec, 'created'> | null = null
    try {
      // (asked plainly: with an Accept header for Markdown the same address answers 404)
      const res = await fetch(`${DOCS}/${encodeURIComponent(m.id)}.md`, { signal: AbortSignal.timeout(15_000) })
      if (res.ok) spec = parseModelPage(m.id, await res.text())
    } catch {
      /* its page could not be read: what is known of it stays */
    }
    const base = spec ?? known.get(m.id)
    if (base) out.push({ ...base, created: m.created || known.get(m.id)?.created || 0 })
  }
  if (!out.length) return { ok: false, models: catalog().map((m) => m.id), note: 'xAI could not be asked: the list stays as it was' }
  setCatalog(out)
  fetchedAt = Date.now()
  source = asked ? 'xai' : 'stored'
  await cdb.initCopyDb()
  await cdb.setFlag(FLAG, JSON.stringify({ at: fetchedAt, models: catalog() }))
  return { ok: true, models: catalog().map((m) => m.id), ...(asked ? {} : { note: 'No account to ask which models are offered: the known ones were read again from their pages' }) }
}

/** At start: what was kept in the database, then a fresh look when that is old — and again twice a day. */
export async function startCatalog(): Promise<void> {
  try {
    await cdb.initCopyDb()
    const raw = await cdb.getFlag(FLAG)
    if (raw) {
      const j = JSON.parse(raw) as { at?: number; models?: ModelSpec[] }
      if (Array.isArray(j.models) && j.models.length) {
        setCatalog(j.models)
        fetchedAt = j.at ?? 0
        source = 'stored'
      }
    }
  } catch {
    /* the built-in list stands */
  }
  const look = () => void refreshCatalog().then((r) => r.ok && console.log(`[models] on offer: ${r.models.join(', ')} · newest ${r.models[0]}`), () => undefined)
  if (Date.now() - fetchedAt > EVERY) look()
  setInterval(look, EVERY).unref?.()
}
