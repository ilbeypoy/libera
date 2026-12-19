/**
 * API keys entered in the app instead of the environment file. Each is sealed by the vault (a key that
 * lives on the machine, not in the database) and is never sent back to a browser: the screens get
 * "set", where it came from and its last four characters.
 *
 *  - market data (EODHD): one key for the whole installation, set by whoever runs it;
 *  - xAI: a key of each person's own — an alternative to signing in with a Grok account.
 *
 * A key in the environment (.env) still works and is what an existing installation keeps using; a key
 * entered in the app takes its place.
 */
import { exec, pool } from './pg'
import { env, setEodhdKey } from '../env'
import { openSecret, sealSecret } from './vault'

let ready: Promise<void> | null = null
export function initKeysDb(): Promise<void> {
  ready ??= exec(`
    CREATE TABLE IF NOT EXISTS api_keys (
      scope TEXT NOT NULL,
      owner TEXT NOT NULL,
      sealed TEXT NOT NULL,
      tail TEXT NOT NULL,
      updated_at BIGINT NOT NULL,
      PRIMARY KEY (scope, owner)
    );
  `).catch((e) => {
    ready = null
    throw e
  })
  return ready
}

type Scope = 'eodhd' | 'xai' | 'brave'
const SERVER = 'server'
const context = (scope: Scope, owner: string) => `key:${scope}:${owner}`
const tailOf = (key: string) => key.slice(-4)

async function read(scope: Scope, owner: string): Promise<{ key: string; tail: string } | null> {
  await initKeysDb()
  const r = (await pool.query('SELECT sealed, tail FROM api_keys WHERE scope = $1 AND owner = $2', [scope, owner])).rows[0] as { sealed: string; tail: string } | undefined
  if (!r) return null
  try {
    return { key: await openSecret(r.sealed, context(scope, owner)), tail: r.tail }
  } catch {
    return null // (sealed with another machine's vault key: as good as not there)
  }
}
async function write(scope: Scope, owner: string, key: string): Promise<void> {
  await initKeysDb()
  await pool.query(
    `INSERT INTO api_keys (scope, owner, sealed, tail, updated_at) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (scope, owner) DO UPDATE SET sealed = EXCLUDED.sealed, tail = EXCLUDED.tail, updated_at = EXCLUDED.updated_at`,
    [scope, owner, await sealSecret(key, context(scope, owner)), tailOf(key), Date.now()],
  )
}
const drop = async (scope: Scope, owner: string) => void (await pool.query('DELETE FROM api_keys WHERE scope = $1 AND owner = $2', [scope, owner]))

export interface KeyInfo {
  set: boolean
  /** Where the key in use came from: entered in the app, or the server's environment. */
  source: 'app' | 'env' | null
  /** Its last four characters (never more). */
  tail: string | null
}

/* ── market data ──────────────────────────────────────────────────────── */

const envEodhd = env.EODHD_API_KEY
let eodhdChanged: (() => void)[] = []
/** Called when the market-data key changes (connections made with the old one are dropped). */
export function onEodhdKey(f: () => void): void {
  eodhdChanged.push(f)
}
/** At start: a key entered in the app takes the place of the environment's. */
export async function loadKeys(): Promise<void> {
  const k = await read('eodhd', SERVER).catch(() => null)
  if (k) setEodhdKey(k.key)
  const b = await read('brave', SERVER).catch(() => null)
  if (b) env.BRAVE_API_KEY = b.key
}
export async function eodhdKeyInfo(): Promise<KeyInfo> {
  const k = await read('eodhd', SERVER).catch(() => null)
  return k ? { set: true, source: 'app', tail: k.tail } : envEodhd ? { set: true, source: 'env', tail: tailOf(envEodhd) } : { set: false, source: null, tail: null }
}
/** Is this a key EODHD accepts? (its own "user" call: one request, no data) */
async function checkEodhd(key: string): Promise<string | null> {
  try {
    const res = await fetch(`https://eodhd.com/api/user?api_token=${encodeURIComponent(key)}&fmt=json`, { signal: AbortSignal.timeout(12_000) })
    if (res.status === 401 || res.status === 403) return 'EODHD did not accept this key'
    return res.ok ? null : `EODHD answered ${res.status}: try again in a moment`
  } catch {
    return 'EODHD could not be reached to check the key: try again in a moment'
  }
}
export async function saveEodhdKey(key: string): Promise<{ ok: true } | { ok: false; error: string }> {
  key = key.trim()
  if (!/^[A-Za-z0-9._-]{8,80}$/.test(key)) return { ok: false, error: 'That does not look like an EODHD key' }
  const bad = await checkEodhd(key)
  if (bad) return { ok: false, error: bad }
  await write('eodhd', SERVER, key)
  setEodhdKey(key)
  for (const f of eodhdChanged) f()
  return { ok: true }
}
export async function clearEodhdKey(): Promise<void> {
  await drop('eodhd', SERVER)
  setEodhdKey(envEodhd || null)
  for (const f of eodhdChanged) f()
}

/* ── Brave search (only for the optional search_web tool) ─────────────── */

const envBrave = env.BRAVE_API_KEY
export async function braveKeyInfo(): Promise<KeyInfo> {
  const k = await read('brave', SERVER).catch(() => null)
  return k ? { set: true, source: 'app', tail: k.tail } : envBrave ? { set: true, source: 'env', tail: tailOf(envBrave) } : { set: false, source: null, tail: null }
}
export async function saveBraveKey(key: string): Promise<{ ok: true } | { ok: false; error: string }> {
  key = key.trim()
  if (!/^[A-Za-z0-9._-]{16,120}$/.test(key)) return { ok: false, error: 'That does not look like a Brave Search API key' }
  await write('brave', SERVER, key)
  env.BRAVE_API_KEY = key
  return { ok: true }
}
export async function clearBraveKey(): Promise<void> {
  await drop('brave', SERVER)
  env.BRAVE_API_KEY = envBrave
}

/* ── xAI: a key of one's own ──────────────────────────────────────────── */

const xaiCache = new Map<string, string | null>()
/** A person's own xAI API key (null: none). */
export async function xaiKeyOf(userId: string): Promise<string | null> {
  if (xaiCache.has(userId)) return xaiCache.get(userId)!
  const k = (await read('xai', userId).catch(() => null))?.key ?? null
  xaiCache.set(userId, k)
  return k
}
export async function xaiKeyInfo(userId: string): Promise<KeyInfo> {
  const k = await read('xai', userId).catch(() => null)
  return k ? { set: true, source: 'app', tail: k.tail } : { set: false, source: null, tail: null }
}
async function checkXai(key: string): Promise<string | null> {
  try {
    const res = await fetch(`${env.XAI_BASE_URL}/models`, { headers: { authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(12_000) })
    if (res.status === 400 || res.status === 401 || res.status === 403) return 'xAI did not accept this key'
    return res.ok ? null : `xAI answered ${res.status}: try again in a moment`
  } catch {
    return 'xAI could not be reached to check the key: try again in a moment'
  }
}
export async function saveXaiKey(userId: string, key: string): Promise<{ ok: true } | { ok: false; error: string }> {
  key = key.trim()
  if (!/^xai-[A-Za-z0-9_-]{16,200}$/.test(key)) return { ok: false, error: 'An xAI API key starts with “xai-”' }
  const bad = await checkXai(key)
  if (bad) return { ok: false, error: bad }
  await write('xai', userId, key)
  xaiCache.set(userId, key)
  return { ok: true }
}
export async function clearXaiKey(userId: string): Promise<void> {
  await drop('xai', userId)
  xaiCache.set(userId, null)
}
/** Test hook. */
export function __setXaiKey(userId: string, key: string | null): void {
  xaiCache.set(userId, key)
}
