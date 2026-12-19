/**
 * Tiny in-process TTL cache, shared by the market routes and the AI's compact
 * market-data tools so identical data fetches (same symbol within the TTL) cost
 * one EODHD call regardless of how many times the model or the UI ask.
 */
const store = new Map<string, { at: number; data: unknown }>()

export async function cached<T>(key: string, ttlMs: number, fn: () => Promise<T>): Promise<T> {
  const hit = store.get(key)
  if (hit && Date.now() - hit.at < ttlMs) return hit.data as T
  const data = await fn()
  store.set(key, { at: Date.now(), data })
  // Bounded: charts, news and searches add keys; the oldest go first.
  if (store.size > 4000) for (const k of [...store.keys()].slice(0, 500)) store.delete(k)
  return data
}

function normalize(v: unknown, upcase: boolean): unknown {
  if (Array.isArray(v)) return v.map((x) => normalize(x, upcase))
  if (v && typeof v === 'object') {
    return Object.fromEntries(
      Object.entries(v as Record<string, unknown>)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, val]) => [k, normalize(val, upcase)]),
    )
  }
  if (typeof v === 'string') return upcase ? v.trim().toUpperCase() : v.trim()
  return v
}

/** Stable cache/dedup key from a tool name + args (sorted keys, UPPERCASED scalars —
 *  right for ticker-symbol tools where "nvda" and "NVDA" are the same request). */
export function stableKey(name: string, args: Record<string, unknown>): string {
  return `${name}:${JSON.stringify(normalize(args, true))}`
}

/** Case-PRESERVING variant for URLs/queries: `bit.ly/AbC` and `bit.ly/ABC` are DIFFERENT
 *  resources — uppercasing them (stableKey) would collide the cache and could hand the
 *  model the wrong page. Use this for web_fetch / search keys. */
export function stableKeyExact(name: string, args: Record<string, unknown>): string {
  return `${name}:${JSON.stringify(normalize(args, false))}`
}
