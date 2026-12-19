import { existsSync } from 'node:fs'
import { resolve } from 'node:path'

/**
 * Local stock logos live in data/logos/<EXCHANGE>/<CODE>.png (≈46k files). We serve
 * them ourselves instead of hot-linking EODHD's CDN — offline, no extra requests.
 */
const LOGO_DIR = resolve(process.cwd(), 'data', 'logos')
const SAFE = /^[A-Za-z0-9.\-^]{1,32}$/

/** Absolute path to a logo file if it exists (path-traversal-guarded), else null. */
export function logoFile(exchange: string, code: string): string | null {
  if (!SAFE.test(exchange) || !SAFE.test(code)) return null
  const path = resolve(LOGO_DIR, exchange, `${code}.png`)
  if (path !== resolve(LOGO_DIR, exchange, `${code}.png`) || !path.startsWith(LOGO_DIR)) return null
  return existsSync(path) ? path : null
}

/** Split a CODE.EXCHANGE symbol into { code, exchange } (on the LAST dot). */
export function splitSymbol(symbol: string): { code: string; exchange: string } | null {
  const i = symbol.lastIndexOf('.')
  if (i <= 0) return null
  return { code: symbol.slice(0, i), exchange: symbol.slice(i + 1) }
}

/** App-served logo URL for a full symbol if we have the file locally, else null. */
export function localLogoUrl(symbol: string): string | null {
  const s = splitSymbol(symbol)
  if (!s) return null
  return logoFile(s.exchange, s.code) ? `/api/market/logo/${s.exchange}/${s.code}` : null
}
