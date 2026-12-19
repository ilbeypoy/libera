/**
 * Secret vault — authenticated encryption for credentials the user enters in the app
 * (first consumer: the IBKR login that the IB Gateway container signs in with).
 *
 * Model:
 *  - One 32-byte master key per server, generated on first use at VAULT_KEY_FILE
 *    (default data/secrets/vault.key; mode 0600 inside a 0700 dir, owned by the app
 *    user). It never leaves the machine and is never stored in the database, so a DB
 *    dump alone reveals nothing.
 *  - AES-256-GCM, a fresh random 96-bit IV per seal, 128-bit auth tag. The ciphertext
 *    is bound to its context via AAD (e.g. "user:<id>:ibkr:password"), so a sealed value
 *    cannot be swapped into another user's or purpose's slot — it would fail to open.
 *  - Plaintext is only ever materialised in process memory, at the moment of use.
 *    The API never returns it; callers get presence + a masked hint only.
 */
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

const KEY_FILE = process.env.VAULT_KEY_FILE || 'data/secrets/vault.key'
const VERSION = 'v1'

let keyPromise: Promise<Buffer> | null = null

async function loadOrCreateKey(): Promise<Buffer> {
  try {
    const key = await readFile(KEY_FILE)
    if (key.length !== 32) throw new Error(`vault key at ${KEY_FILE} must be 32 bytes (found ${key.length})`)
    return key
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
    await mkdir(dirname(KEY_FILE), { recursive: true, mode: 0o700 })
    const key = randomBytes(32)
    // 'wx' = fail if it appeared concurrently; never silently overwrite an existing key
    // (that would orphan every secret sealed with it).
    await writeFile(KEY_FILE, key, { mode: 0o600, flag: 'wx' })
    await chmod(KEY_FILE, 0o600)
    return key
  }
}

function masterKey(): Promise<Buffer> {
  if (!keyPromise) {
    keyPromise = loadOrCreateKey().catch((e) => {
      keyPromise = null // let a later call retry (e.g. after an operator fixes permissions)
      throw e
    })
  }
  return keyPromise
}

/** Encrypt `plaintext`, bound to `context` (AAD). Returns an opaque "v1:<b64>" string. */
export async function sealSecret(plaintext: string, context: string): Promise<string> {
  const key = await masterKey()
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(Buffer.from(context, 'utf8'))
  const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return `${VERSION}:${Buffer.concat([iv, tag, ct]).toString('base64')}`
}

/** Decrypt a value produced by sealSecret with the SAME context. Throws on any tampering. */
export async function openSecret(sealed: string, context: string): Promise<string> {
  const [ver, b64] = sealed.split(':', 2)
  if (ver !== VERSION || !b64) throw new Error('unsupported secret format')
  const raw = Buffer.from(b64, 'base64')
  if (raw.length < 12 + 16 + 1) throw new Error('secret too short')
  const key = await masterKey()
  const decipher = createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12))
  decipher.setAAD(Buffer.from(context, 'utf8'))
  decipher.setAuthTag(raw.subarray(12, 28))
  return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8')
}

/** A non-reversible hint for UIs: first 2 characters + bullets (never the full value). */
export function maskHint(value: string): string {
  const v = value.trim()
  if (v.length <= 2) return '••••'
  return `${v.slice(0, 2)}${'•'.repeat(Math.min(8, v.length - 2))}`
}
