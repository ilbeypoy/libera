/**
 * The first account of a new server — the one that runs it — is made with a one-time code that only whoever
 * started the server can read: it is printed in the server's log and kept in a file next to the vault key
 * (data/secrets/setup-code, readable by the server's own user alone). Without it, the first stranger to open a
 * freshly installed server could make themselves its admin before its owner did. The code stays the same until
 * the first account exists, and is then deleted.
 */
import { randomInt, timingSafeEqual } from 'node:crypto'
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

const FILE = join(dirname(process.env.VAULT_KEY_FILE || 'data/secrets/vault.key'), 'setup-code')
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789' // no 0/O, 1/I: read off a screen and typed
const norm = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, '')

export const setupCodeFile = FILE

/** The code (made once, then kept until the first account exists). */
export async function ensureSetupCode(): Promise<string> {
  const have = await readFile(FILE, 'utf8').catch(() => '')
  if (norm(have).length === 12) return have.trim()
  const raw = Array.from({ length: 12 }, () => ALPHABET[randomInt(ALPHABET.length)]).join('')
  const code = `${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8)}`
  await mkdir(dirname(FILE), { recursive: true, mode: 0o700 })
  await writeFile(FILE, `${code}\n`, { mode: 0o600 })
  await chmod(FILE, 0o600).catch(() => {})
  return code
}

/** Is this the code? (Case, spaces and dashes do not matter.) */
export async function setupCodeMatches(given: unknown): Promise<boolean> {
  const want = norm(await readFile(FILE, 'utf8').catch(() => ''))
  const got = norm(typeof given === 'string' ? given : '')
  if (want.length !== 12 || got.length !== want.length) return false
  return timingSafeEqual(Buffer.from(got), Buffer.from(want))
}

/** The first account exists: the code is of no further use. */
export async function dropSetupCode(): Promise<void> {
  await rm(FILE, { force: true })
}
