/**
 * The link between two installations, for copying across servers. Two people each run their own Libera,
 * each with their own broker connected; one lets the other copy them. Nothing of either one's account
 * crosses: the copied side sends one signal per order (which stock, the direction, when, the price, the
 * share of the account it took / the fraction that was sold); the copying side sizes and places its own
 * orders on its own machine and sends nothing about its money back.
 *
 *  - Every installation has an identity: an Ed25519 key that signs and an X25519 key for a shared secret.
 *  - The copied person makes a one-time code on their server and gives it to the other by any means. The
 *    code holds that server's address, a token and the fingerprint of its signing key.
 *  - The copying person's server dials out with it (only the copied side needs an address others can
 *    reach). From then on it holds one long request open and the signals arrive on it.
 *  - Every signal is encrypted for that one peer (X25519 → HKDF → AES-256-GCM) and signed (Ed25519), on top
 *    of TLS: what sits between the two servers can neither read nor forge it. Every request the copying
 *    server makes is signed with its own key.
 *  - Signals are numbered and kept for two weeks: a link that was down catches up when it is back (a buy
 *    that is too old by then is skipped by the copy engine's own rule; a sale is always applied).
 */
import { createCipheriv, createDecipheriv, createHash, createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes, sign, verify, type KeyObject } from 'node:crypto'
import { nanoid } from 'nanoid'
import { exec, pool } from '../pg'
import * as db from '../../db'
import { APP_URL } from '../notify'
import { guardFetchUrl } from '../url-guard'
import { publish as publishUserEvent } from '../user-events'
import { brokerOf } from '../broker'
import type { BrokerName } from '../../../shared/brokers'
import * as cdb from './db'
import { COPY_LEADER_TERMS_VERSION } from './consent'
import { copy, setPeerPort, type CopySignal } from './engine'
import type { CopyRemoteState } from '../../../shared/copy'

/** The most of one unfinished event the copying side keeps while it waits for the rest. */
const FEED_MAX_PENDING = 256 * 1024

const b64 = (b: Buffer | Uint8Array) => Buffer.from(b).toString('base64url')
const unb64 = (s: string) => Buffer.from(s, 'base64url')
const q = async <T,>(sql: string, params: unknown[] = []): Promise<T[]> => (await pool.query(sql, params)).rows as T[]

/** Timings (ms); tests shorten them. */
const T = {
  ping: 20_000,
  beat: 10_000,
  retryMin: 1_000,
  retryMax: 30_000,
  skew: 15 * 60_000,
  inviteTtl: 7 * 24 * 3600_000,
  keep: 14 * 24 * 3600_000,
  stale: 45_000,
  /** A link that has been down this long is said to whoever copies over it. */
  downTell: 120_000,
  /** How often the copied side looks at what its people no longer hold, and how long a stock must have been gone before it says so. */
  flat: 60_000,
  flatGrace: 90_000,
}
export function __setFedTimings(patch: Partial<typeof T>): void {
  Object.assign(T, patch)
}
/** Tests (and a developer's two local servers) may link over plain http and to a private address. */
let insecure = process.env.FED_ALLOW_INSECURE === '1'
export function __setFedInsecure(v: boolean): void {
  insecure = v
}
let selfUrl: string | null = null
export function __setFedSelfUrl(u: string | null): void {
  selfUrl = u
}
const myUrl = () => (selfUrl ?? APP_URL).replace(/\/+$/, '')
/** Can another server reach this one? (an https address that is not this machine itself) */
export function reachable(): boolean {
  try {
    const u = new URL(myUrl())
    if (insecure) return true
    return u.protocol === 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)
  } catch {
    return false
  }
}

/* ── tables ───────────────────────────────────────────────────────────── */

let ready: Promise<void> | null = null
export function initFedDb(): Promise<void> {
  ready ??= exec(`
    -- One-time codes a person made so that someone on another server can link to them.
    CREATE TABLE IF NOT EXISTS fed_invites (
      token TEXT PRIMARY KEY,
      leader_id TEXT NOT NULL,
      created_at BIGINT NOT NULL,
      expires_at BIGINT NOT NULL,
      terms_version TEXT,
      used_peer TEXT
    );
    -- The copied side: who on another server is linked to a person here.
    CREATE TABLE IF NOT EXISTS fed_peers (
      id TEXT PRIMARY KEY,
      leader_id TEXT NOT NULL,
      name TEXT NOT NULL,
      host TEXT,
      sign_pub TEXT NOT NULL,
      box_pub TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active',
      -- Only signals after this number are theirs (nothing from before the link).
      first_seq BIGINT NOT NULL DEFAULT 0,
      created_at BIGINT NOT NULL,
      seen_at BIGINT
    );
    CREATE INDEX IF NOT EXISTS idx_fed_peers_leader ON fed_peers(leader_id);
    -- The copied side: what was sent, numbered, kept for a link that was down.
    CREATE TABLE IF NOT EXISTS fed_outbox (
      seq BIGSERIAL PRIMARY KEY,
      leader_id TEXT NOT NULL,
      at BIGINT NOT NULL,
      side TEXT NOT NULL,
      symbol TEXT,
      broker TEXT,
      payload TEXT NOT NULL
    );
    ALTER TABLE fed_outbox ADD COLUMN IF NOT EXISTS symbol TEXT;
    ALTER TABLE fed_outbox ADD COLUMN IF NOT EXISTS broker TEXT;
    CREATE INDEX IF NOT EXISTS idx_fed_outbox_leader ON fed_outbox(leader_id, seq);
    -- The copying side: the people on other servers a user here is linked to.
    CREATE TABLE IF NOT EXISTS fed_leaders (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      url TEXT NOT NULL,
      peer_id TEXT NOT NULL,
      name TEXT NOT NULL,
      sign_pub TEXT NOT NULL,
      box_pub TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active',
      last_seq BIGINT NOT NULL DEFAULT 0,
      created_at BIGINT NOT NULL,
      seen_at BIGINT,
      rtt_ms INTEGER,
      offset_ms BIGINT,
      lag_ms INTEGER,
      error TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_fed_leaders_user ON fed_leaders(user_id);
    -- How long a signal took to get here, kept on the order it led to.
    ALTER TABLE copy_intents ADD COLUMN IF NOT EXISTS lag_ms INTEGER;
  `).catch((e) => {
    ready = null
    throw e
  })
  return ready
}

interface PeerRow {
  id: string
  leader_id: string
  name: string
  host: string | null
  sign_pub: string
  box_pub: string
  status: 'active' | 'off'
  first_seq: string | number
  created_at: string | number
  seen_at: string | number | null
}
interface LeaderRow {
  id: string
  user_id: string
  url: string
  peer_id: string
  name: string
  sign_pub: string
  box_pub: string
  status: 'active' | 'off' | 'gone'
  last_seq: string | number
  created_at: string | number
  seen_at: string | number | null
  rtt_ms: number | null
  offset_ms: string | number | null
  lag_ms: number | null
  error: string | null
}

/* ── this installation's identity ─────────────────────────────────────── */

interface Identity {
  signPriv: KeyObject
  signPub: string
  boxPriv: KeyObject
  boxPub: string
}
let me: Identity | null = null
async function identity(): Promise<Identity> {
  if (me) return me
  await cdb.initCopyDb()
  let sp = await cdb.getFlag('fed.sign.priv')
  let bp = await cdb.getFlag('fed.box.priv')
  if (!sp || !bp) {
    sp = b64(generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'der' }))
    bp = b64(generateKeyPairSync('x25519').privateKey.export({ type: 'pkcs8', format: 'der' }))
    await cdb.setFlag('fed.sign.priv', sp)
    await cdb.setFlag('fed.box.priv', bp)
    // (two processes starting at once: whoever wrote last is what both read back)
    sp = (await cdb.getFlag('fed.sign.priv'))!
    bp = (await cdb.getFlag('fed.box.priv'))!
  }
  const signPriv = createPrivateKey({ key: unb64(sp), type: 'pkcs8', format: 'der' })
  const boxPriv = createPrivateKey({ key: unb64(bp), type: 'pkcs8', format: 'der' })
  me = { signPriv, boxPriv, signPub: b64(createPublicKey(signPriv).export({ type: 'spki', format: 'der' })), boxPub: b64(createPublicKey(boxPriv).export({ type: 'spki', format: 'der' })) }
  return me
}
const pubKey = (spki: string) => createPublicKey({ key: unb64(spki), type: 'spki', format: 'der' })
/** A signing key, short enough to read out loud: what a code pins the other server to. */
export const fingerprint = (signPub: string) => createHash('sha256').update(unb64(signPub)).digest('hex').slice(0, 32)

const secrets = new Map<string, Buffer>()
/** The secret two installations share (each works it out from its own private key and the other's public one). */
async function secretWith(theirBoxPub: string): Promise<Buffer> {
  const hit = secrets.get(theirBoxPub)
  if (hit) return hit
  const id = await identity()
  const dh = diffieHellman({ privateKey: id.boxPriv, publicKey: pubKey(theirBoxPub) })
  const salt = createHash('sha256').update([id.boxPub, theirBoxPub].sort().join('|')).digest()
  const key = Buffer.from(hkdfSync('sha256', dh, salt, 'libera-copy-link-v1', 32))
  secrets.set(theirBoxPub, key)
  return key
}
function seal(key: Buffer, text: string, aad: string): { n: string; c: string } {
  const n = randomBytes(12)
  const ci = createCipheriv('aes-256-gcm', key, n)
  ci.setAAD(Buffer.from(aad))
  const c = Buffer.concat([ci.update(text, 'utf8'), ci.final(), ci.getAuthTag()])
  return { n: b64(n), c: b64(c) }
}
function unseal(key: Buffer, n: string, c: string, aad: string): string {
  const buf = unb64(c)
  const de = createDecipheriv('aes-256-gcm', key, unb64(n))
  de.setAAD(Buffer.from(aad))
  de.setAuthTag(buf.subarray(buf.length - 16))
  return Buffer.concat([de.update(buf.subarray(0, buf.length - 16)), de.final()]).toString('utf8')
}

/* ── the code a person hands over ─────────────────────────────────────── */

/** `lbr1.<base64url of {u: this server, t: token, k: fingerprint of its signing key}>` */
function encodeCode(o: { u: string; t: string; k: string }): string {
  return `lbr1.${b64(Buffer.from(JSON.stringify(o)))}`
}
function decodeCode(code: string): { u: string; t: string; k: string } | null {
  const m = /^lbr1\.([A-Za-z0-9_-]+)$/.exec(code.trim())
  if (!m) return null
  try {
    const o = JSON.parse(unb64(m[1]).toString('utf8')) as { u?: unknown; t?: unknown; k?: unknown }
    return typeof o.u === 'string' && typeof o.t === 'string' && typeof o.k === 'string' ? { u: o.u.replace(/\/+$/, ''), t: o.t, k: o.k } : null
  } catch {
    return null
  }
}

type Res<T> = ({ ok: true } & T) | { ok: false; status: 400 | 403 | 404 | 409 | 502; error: string }
const fail = (status: 400 | 403 | 404 | 409 | 502, error: string) => ({ ok: false as const, status, error })

/* ══ the copied side ═══════════════════════════════════════════════════ */

/** The local people who have someone on another server linked to them (kept in memory: asked on every fill). */
const copiedHere = new Set<string>()
async function loadCopied(): Promise<void> {
  copiedHere.clear()
  for (const r of await q<{ leader_id: string }>('SELECT DISTINCT leader_id FROM fed_peers')) copiedHere.add(r.leader_id)
}

/** Make a one-time code: whoever enters it on their own server is linked to me. */
export async function createInvite(leaderId: string, termsVersion?: string | null): Promise<Res<{ code: string; expiresAt: number }>> {
  await initFedDb()
  // Being copied has terms of its own, accepted with every invitation — on this server or another.
  if (termsVersion !== COPY_LEADER_TERMS_VERSION) return fail(400, 'Read and accept the terms of being copied first')
  if (!reachable()) return fail(409, 'This server has no address another server can reach (it needs a public https address, set as PUBLIC_APP_URL)')
  const id = await identity()
  const token = nanoid(32)
  const now = Date.now()
  await pool.query('INSERT INTO fed_invites (token, leader_id, created_at, expires_at, terms_version) VALUES ($1, $2, $3, $4, $5)', [token, leaderId, now, now + T.inviteTtl, termsVersion])
  return { ok: true, code: encodeCode({ u: myUrl(), t: token, k: fingerprint(id.signPub) }), expiresAt: now + T.inviteTtl }
}

/** Take back the codes of mine that nobody has used yet (one that was shown to the wrong person, or is no longer wanted). */
export async function cancelInvites(leaderId: string): Promise<number> {
  await initFedDb()
  return (await pool.query('DELETE FROM fed_invites WHERE leader_id = $1 AND used_peer IS NULL', [leaderId])).rowCount ?? 0
}

/** Another server presents a code (public route): it becomes a peer of the person who made it. */
export async function acceptInvite(b: { token?: unknown; name?: unknown; signPub?: unknown; boxPub?: unknown; host?: unknown }): Promise<Res<{ peer: string; name: string; signPub: string; boxPub: string; sig: string }>> {
  await initFedDb()
  if (typeof b.token !== 'string' || typeof b.signPub !== 'string' || typeof b.boxPub !== 'string') return fail(400, 'token, signPub and boxPub are required')
  try {
    pubKey(b.signPub)
    pubKey(b.boxPub)
  } catch {
    return fail(400, 'the keys are not valid')
  }
  const name = String(b.name ?? '').trim().slice(0, 60) || 'Someone'
  const host = typeof b.host === 'string' ? b.host.trim().slice(0, 120) || null : null
  const peerId = `fp_${nanoid(14)}`
  // (taken in one statement: two requests with the same code make one peer)
  const took = await pool.query('UPDATE fed_invites SET used_peer = $2 WHERE token = $1 AND used_peer IS NULL AND expires_at > $3 RETURNING leader_id', [b.token, peerId, Date.now()])
  const leaderId = took.rows[0]?.leader_id as string | undefined
  if (!leaderId) return fail(404, 'This code is not valid any more: it was used already, or it has run out')
  const leader = await db.getUserById(leaderId)
  if (!leader) return fail(404, 'The person who made this code is no longer there')
  const first = Number((await q<{ m: string | null }>('SELECT max(seq) AS m FROM fed_outbox'))[0]?.m ?? 0)
  await pool.query('INSERT INTO fed_peers (id, leader_id, name, host, sign_pub, box_pub, status, first_seq, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)', [peerId, leaderId, name, host, b.signPub, b.boxPub, 'active', first, Date.now()])
  copiedHere.add(leaderId)
  const id = await identity()
  // Signed, so that the other server knows the answer came from the key its code names.
  const sig = b64(sign(null, Buffer.from(`accept|${b.token}|${peerId}|${b.signPub}|${id.boxPub}`), id.signPriv))
  return { ok: true, peer: peerId, name: leader.name?.trim() || leader.username, signPub: id.signPub, boxPub: id.boxPub, sig }
}

const nonces = new Map<string, number>()
/** Who is asking? Every request of a linked server is signed with its own key: `Fed <peer>.<ms>.<nonce>.<signature>`. */
export async function peerOf(method: string, path: string, header: string | undefined): Promise<PeerRow | null> {
  await initFedDb()
  const m = /^Fed ([A-Za-z0-9_-]+)\.(\d+)\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/.exec(header ?? '')
  if (!m) return null
  const [, peerId, ts, nonce, sig] = m
  if (Math.abs(Date.now() - Number(ts)) > T.skew) return null
  const peer = (await q<PeerRow>('SELECT * FROM fed_peers WHERE id = $1', [peerId]))[0]
  if (!peer) return null
  let good = false
  try {
    good = verify(null, Buffer.from(`${method}\n${path}\n${ts}\n${nonce}`), pubKey(peer.sign_pub), unb64(sig))
  } catch {
    good = false
  }
  if (!good) return null
  // (a request heard once is not accepted a second time)
  const key = `${peerId}.${nonce}`
  if (nonces.has(key)) return null
  nonces.set(key, Date.now())
  if (nonces.size > 5000) for (const [k, at] of nonces) if (Date.now() - at > 2 * T.skew) nonces.delete(k)
  return peer
}

type Send = (event: string, data: string) => void
const streams = new Map<string, Set<Send>>() // peer id → its open requests
const touch = (peerId: string) => void pool.query('UPDATE fed_peers SET seen_at = $2 WHERE id = $1', [peerId, Date.now()]).catch(() => undefined)

/** One signal, wrapped for one peer: encrypted for it alone and signed by this server. */
async function wrap(peer: PeerRow, seq: number, payload: string): Promise<string> {
  const id = await identity()
  const { n, c } = seal(await secretWith(peer.box_pub), JSON.stringify({ sig: JSON.parse(payload), sent: Date.now() }), `${peer.id}|${seq}`)
  return JSON.stringify({ q: seq, n, c, s: b64(sign(null, Buffer.from(`${peer.id}|${seq}|${n}|${c}`), id.signPriv)) })
}
/** A peer whose invitation was taken back still hears the sales (nobody is left holding what was sold) — not the buys. */
const mayHear = (peer: PeerRow, side: string) => peer.status === 'active' || side === 'sell'

/** A linked server opens its feed: what it missed first, then everything as it happens. Returns the way to close it. */
export async function openFeed(peer: PeerRow, since: number, send: Send): Promise<() => void> {
  const from = Math.max(since, Number(peer.first_seq))
  const set = streams.get(peer.id) ?? new Set<Send>()
  streams.set(peer.id, set)
  touch(peer.id)
  send('hello', JSON.stringify({ t: Date.now(), status: peer.status }))
  const missed = await q<{ seq: string | number; side: string; payload: string }>('SELECT seq, side, payload FROM fed_outbox WHERE leader_id = $1 AND seq > $2 ORDER BY seq LIMIT 500', [peer.leader_id, from])
  for (const r of missed) if (mayHear(peer, r.side)) send('sig', await wrap(peer, Number(r.seq), r.payload))
  set.add(send)
  return () => {
    set.delete(send)
    if (!set.size) streams.delete(peer.id)
  }
}
/** The clock of this server, for the other to measure the link by. */
export function pinged(peer: PeerRow): { t: number; status: string } {
  touch(peer.id)
  return { t: Date.now(), status: peer.status }
}

/** A local person's order, for whoever copies them from another server. */
async function publishSignal(leaderId: string, sig: CopySignal, broker: BrokerName): Promise<void> {
  await initFedDb()
  const payload = JSON.stringify(sig)
  const seq = Number((await q<{ seq: string | number }>('INSERT INTO fed_outbox (leader_id, at, side, symbol, broker, payload) VALUES ($1, $2, $3, $4, $5, $6) RETURNING seq', [leaderId, Date.now(), sig.side, sig.symbol, broker, payload]))[0].seq)
  for (const peer of await q<PeerRow>('SELECT * FROM fed_peers WHERE leader_id = $1', [leaderId])) {
    if (!mayHear(peer, sig.side)) continue
    const set = streams.get(peer.id)
    if (!set?.size) continue
    const data = await wrap(peer, seq, payload)
    for (const send of set) send('sig', data)
  }
}

const flatSince = new Map<string, number>()
/**
 * Now and then: which of the stocks a person's followers were told they bought does that person hold none
 * of any more? Said to each open link — so that a sale which never got through (this server was off, the link
 * was down, the order was made elsewhere) is made up for on the other side. It says nothing a follower was
 * not told already: only that a stock they heard was bought is gone. An account that is not there, or has
 * not said what it holds, is never read as "holds nothing".
 */
export async function flatPass(): Promise<void> {
  for (const leaderId of copiedHere) {
    const peers = (await q<PeerRow>('SELECT * FROM fed_peers WHERE leader_id = $1', [leaderId])).filter((p) => streams.get(p.id)?.size)
    if (!peers.length) continue
    const bought = await q<{ symbol: string; broker: string; seq: string | number }>(`SELECT symbol, broker, max(seq) AS seq FROM fed_outbox WHERE leader_id = $1 AND side = 'buy' AND symbol IS NOT NULL AND broker IS NOT NULL GROUP BY symbol, broker`, [leaderId])
    const flat: { symbol: string; seq: number }[] = []
    for (const r of bought) {
      const key = `${leaderId}|${r.broker}|${r.symbol}`
      const bk = brokerOf(leaderId, r.broker as BrokerName)
      const net = bk.summary.netLiquidation
      const cash = bk.summary.totalCash
      // (connected, its value known, and — if it lists no shares at all — its value is its cash: then the list can be believed)
      const sure = bk.connection === 'connected' && net != null && (bk.positions.length > 0 || (cash != null && Math.abs(net - cash) <= Math.max(1, 0.01 * Math.abs(net))))
      const holds = bk.positions.filter((p) => p.secType === 'STK' && p.symbol.toUpperCase() === r.symbol).reduce((a, p) => a + p.quantity, 0)
      if (!sure || holds > 1e-9) {
        flatSince.delete(key)
        continue
      }
      const since = flatSince.get(key) ?? Date.now()
      flatSince.set(key, since)
      if (Date.now() - since >= T.flatGrace) flat.push({ symbol: r.symbol, seq: Number(r.seq) })
    }
    if (!flat.length) continue
    const id = await identity()
    for (const peer of peers) {
      // (only stocks whose buy this very peer was told of)
      const symbols = [...new Set(flat.filter((f) => f.seq > Number(peer.first_seq)).map((f) => f.symbol))]
      if (!symbols.length) continue
      const t = Date.now()
      const { n, c } = seal(await secretWith(peer.box_pub), JSON.stringify({ flat: symbols }), `${peer.id}|flat|${t}`)
      const data = JSON.stringify({ t, n, c, s: b64(sign(null, Buffer.from(`${peer.id}|flat|${t}|${n}|${c}`), id.signPriv)) })
      for (const send of streams.get(peer.id) ?? []) send('flat', data)
    }
  }
}

/** Take a link back (new buys stop reaching them; sales still do), or remove it altogether. */
export async function setPeer(leaderId: string, peerId: string, to: 'off' | 'active' | 'gone'): Promise<Res<{}>> {
  await initFedDb()
  const peer = (await q<PeerRow>('SELECT * FROM fed_peers WHERE id = $1 AND leader_id = $2', [peerId, leaderId]))[0]
  if (!peer) return fail(404, 'That link is not there')
  if (to === 'gone') await pool.query('DELETE FROM fed_peers WHERE id = $1', [peerId])
  else await pool.query('UPDATE fed_peers SET status = $2 WHERE id = $1', [peerId, to])
  for (const send of streams.get(peerId) ?? []) send('state', JSON.stringify({ status: to }))
  if (to === 'gone') streams.delete(peerId)
  await loadCopied()
  return { ok: true }
}
/** The other server says it is leaving. */
export async function peerLeft(peer: PeerRow): Promise<void> {
  await pool.query('DELETE FROM fed_peers WHERE id = $1', [peer.id])
  streams.delete(peer.id)
  await loadCopied()
}

/* ══ the copying side ══════════════════════════════════════════════════ */

const hostOf = (url: string) => {
  try {
    return new URL(url).host
  } catch {
    return url
  }
}
/** The address a code names must be one that may be dialled: https, and not this network's inside. */
async function checkUrl(u: string): Promise<string | null> {
  let url: URL
  try {
    url = new URL(u)
  } catch {
    return 'The code names no server address'
  }
  if (insecure) return null
  if (url.protocol !== 'https:') return 'The other server must be reached over https'
  try {
    await guardFetchUrl(url.toString())
    return null
  } catch {
    return 'The other server’s address is not one this server may dial'
  }
}
async function signedHeader(method: string, path: string, peerId: string): Promise<string> {
  const id = await identity()
  const ts = Date.now()
  const nonce = nanoid(16)
  return `Fed ${peerId}.${ts}.${nonce}.${b64(sign(null, Buffer.from(`${method}\n${path}\n${ts}\n${nonce}`), id.signPriv))}`
}

/** Enter a code someone on another server gave me: my server links to theirs. */
export async function linkWith(userId: string, code: string): Promise<Res<{ leader: { id: string; name: string; host: string } }>> {
  await initFedDb()
  const o = decodeCode(String(code ?? ''))
  if (!o) return fail(400, 'That is not a link code (it starts with “lbr1.”)')
  const bad = await checkUrl(o.u)
  if (bad) return fail(400, bad)
  if (o.u === myUrl()) return fail(400, 'That code is from this very server: the person can invite you here directly')
  const user = await db.getUserById(userId)
  const id = await identity()
  let res: Response
  try {
    res = await fetch(`${o.u}/api/fed/accept`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: o.t, name: user?.name?.trim() || user?.username || 'Someone', signPub: id.signPub, boxPub: id.boxPub, host: reachable() ? hostOf(myUrl()) : null }), redirect: 'error', signal: AbortSignal.timeout(15_000) })
  } catch {
    return fail(502, `The other server (${hostOf(o.u)}) could not be reached`)
  }
  const body = (await res.json().catch(() => null)) as { peer?: string; name?: string; signPub?: string; boxPub?: string; sig?: string; error?: string } | null
  if (!res.ok || !body?.peer || !body.signPub || !body.boxPub || !body.sig) return fail(res.status === 404 ? 404 : 502, body?.error ?? `The other server answered ${res.status}`)
  // The answer must come from the very key the code names — or someone stands in between.
  let good = fingerprint(body.signPub) === o.k
  try {
    good &&= verify(null, Buffer.from(`accept|${o.t}|${body.peer}|${id.signPub}|${body.boxPub}`), pubKey(body.signPub), unb64(body.sig))
  } catch {
    good = false
  }
  if (!good) {
    // (what the other side wrote down for this attempt is taken back, as far as it will listen)
    const path = '/api/fed/leave'
    await fetch(`${o.u}${path}`, { method: 'POST', headers: { authorization: await signedHeader('POST', path, body.peer) }, redirect: 'error', signal: AbortSignal.timeout(8_000) }).catch(() => undefined)
    return fail(502, 'The other server could not prove it is the one this code was made on. Nothing was linked.')
  }
  const row = { id: `pl_${nanoid(12)}`, name: String(body.name ?? 'Someone').slice(0, 60) }
  await pool.query('INSERT INTO fed_leaders (id, user_id, url, peer_id, name, sign_pub, box_pub, status, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)', [row.id, userId, o.u, body.peer, row.name, body.signPub, body.boxPub, 'active', Date.now()])
  publishUserEvent(userId, { type: 'copy', copyId: '' })
  void follow(row.id)
  return { ok: true, leader: { id: `peer:${row.id}`, name: row.name, host: hostOf(o.u) } }
}

/** Remove a link from my side (a copy that still runs on it is stopped first). */
export async function unlink(userId: string, leaderId: string): Promise<Res<{}>> {
  await initFedDb()
  const row = await leaderRow(leaderId)
  if (!row || row.user_id !== userId) return fail(404, 'That link is not there')
  if ((await cdb.listLinksOfFollower(userId)).some((l) => l.leader_id === leaderId && l.status !== 'stopped')) return fail(409, 'A copy still runs on this link: stop it first')
  clients.get(row.id)?.stop()
  clients.delete(row.id)
  if (row.status !== 'gone') {
    const path = '/api/fed/leave'
    await fetch(`${row.url}${path}`, { method: 'POST', headers: { authorization: await signedHeader('POST', path, row.peer_id) }, redirect: 'error', signal: AbortSignal.timeout(8_000) }).catch(() => undefined)
  }
  await pool.query('DELETE FROM fed_leaders WHERE id = $1', [row.id])
  publishUserEvent(userId, { type: 'copy', copyId: '' })
  return { ok: true }
}

const leaderRow = async (leaderId: string): Promise<LeaderRow | null> => (await q<LeaderRow>('SELECT * FROM fed_leaders WHERE id = $1', [leaderId.replace(/^peer:/, '')]))[0] ?? null
const patchLeader = async (id: string, patch: Partial<Record<keyof LeaderRow, unknown>>) => {
  const keys = Object.keys(patch)
  if (keys.length) await pool.query(`UPDATE fed_leaders SET ${keys.map((k, i) => `${k} = $${i + 2}`).join(', ')} WHERE id = $1`, [id, ...keys.map((k) => (patch as Record<string, unknown>)[k])])
}

interface Client {
  stop: () => void
  connected: boolean
}
const clients = new Map<string, Client>()

/** Keep one request open to a person's server and apply what arrives on it; dial again whenever it drops. */
async function follow(id: string): Promise<void> {
  if (clients.has(id)) return
  const ctl = new AbortController()
  const client: Client = { stop: () => ctl.abort(), connected: false }
  clients.set(id, client)
  let wait = T.retryMin
  /** Since when nothing reaches us, and whether that was said. */
  let downAt: number | null = null
  let told = false
  const hhmm = (ms: number) => `${new Date(ms).toISOString().slice(11, 16)} UTC`
  while (!ctl.signal.aborted) {
    const row = await leaderRow(id)
    if (!row || row.status === 'gone') break
    try {
      await measure(row)
      const path = '/api/fed/feed'
      const res = await fetch(`${row.url}${path}?since=${Number(row.last_seq)}`, { headers: { authorization: await signedHeader('GET', path, row.peer_id), accept: 'text/event-stream' }, redirect: 'error', signal: ctl.signal })
      if (res.status === 401 || res.status === 404) {
        // (the other side removed the link: what runs on it hears nothing any more)
        await gone(row)
        break
      }
      if (!res.ok || !res.body) throw new Error(`the other server answered ${res.status}`)
      client.connected = true
      wait = T.retryMin
      await patchLeader(id, { error: null, seen_at: Date.now() })
      publishUserEvent(row.user_id, { type: 'copy', copyId: '' })
      if (told && downAt != null) await copy.linkNote(`peer:${id}`, 'link-up', `The link to their server (${hostOf(row.url)}) is back; it was down for ${Math.max(1, Math.round((Date.now() - downAt) / 60_000))} min. What was missed is made up for now: their sales are applied at the prices there are; their buys that are too old by now are skipped.`)
      downAt = null
      told = false
      await read(res.body, row, ctl.signal)
    } catch (e) {
      if (ctl.signal.aborted) break
      await patchLeader(id, { error: e instanceof Error ? e.message.slice(0, 200) : 'the link dropped' }).catch(() => undefined)
    }
    if (client.connected) {
      client.connected = false
      publishUserEvent(row.user_id, { type: 'copy', copyId: '' })
    }
    if (ctl.signal.aborted || (await leaderRow(id))?.status === 'gone') break
    // Down for a while, with a copy running over it: its owner has to know that nothing reaches it — sales included.
    downAt ??= Date.now()
    if (!told && Date.now() - downAt >= T.downTell && copy.copiesOf(`peer:${id}`) > 0) {
      told = true
      await copy.linkNote(`peer:${id}`, 'link-down', `Their server (${hostOf(row.url)}) cannot be reached since ${hhmm(downAt)}. Until it is back, nothing they do reaches this copy — their sales neither. The copy keeps what it holds; its own stop, if you set one, still works, and you can sell out of it or stop it yourself at any time.`).catch(() => undefined)
    }
    await new Promise((r) => setTimeout(r, wait))
    wait = Math.min(T.retryMax, wait * 2)
  }
  client.connected = false
  if (clients.get(id) === client) clients.delete(id)
}

async function gone(row: LeaderRow): Promise<void> {
  await patchLeader(row.id, { status: 'gone', error: 'The link was removed on the other server' })
  publishUserEvent(row.user_id, { type: 'copy', copyId: '' })
  // (said in the copy that runs over it, and to its owner: from here on that copy is on its own)
  await copy.linkNote(`peer:${row.id}`, 'link-gone', `The link to their server (${hostOf(row.url)}) was removed on their server. This copy no longer hears their trades — their sales neither: stop it, or look after what it holds yourself.`).catch(() => undefined)
}

/** How far apart the two servers are: the time a question takes there and back, and the difference of their clocks. */
async function measure(row: LeaderRow): Promise<void> {
  const path = '/api/fed/ping'
  const t0 = Date.now()
  const res = await fetch(`${row.url}${path}`, { headers: { authorization: await signedHeader('GET', path, row.peer_id) }, redirect: 'error', signal: AbortSignal.timeout(10_000) })
  const t1 = Date.now()
  if (res.status === 401 || res.status === 404) return
  const b = (await res.json().catch(() => null)) as { t?: number; status?: string } | null
  if (!res.ok || typeof b?.t !== 'number') throw new Error(`the other server answered ${res.status}`)
  const patch: Partial<Record<keyof LeaderRow, unknown>> = { rtt_ms: t1 - t0, offset_ms: Math.round(b.t - (t0 + t1) / 2), seen_at: t1 }
  if ((b.status === 'active' || b.status === 'off') && b.status !== row.status) patch.status = b.status
  await patchLeader(row.id, patch)
}

/** Read the open request: one event after another, until it ends. */
async function read(body: ReadableStream<Uint8Array>, row: LeaderRow, signal: AbortSignal): Promise<void> {
  const reader = body.getReader()
  const dec = new TextDecoder()
  let buf = ''
  let last = Date.now()
  let lastPing = Date.now()
  // (a request that has gone silent is given up: the other side beats every few seconds)
  const watch = setInterval(() => {
    if (Date.now() - last > T.stale) void reader.cancel().catch(() => undefined)
    else if (Date.now() - lastPing > T.ping) {
      lastPing = Date.now()
      void leaderRow(row.id).then((r) => r && measure(r).catch(() => undefined))
    }
  }, Math.min(5_000, T.beat))
  try {
    while (!signal.aborted) {
      const { done, value } = await reader.read()
      if (done) break
      last = Date.now()
      buf += dec.decode(value, { stream: true })
      // A signal is a few hundred bytes: a server that sends on and on without ending an event is cut off.
      if (buf.length > FEED_MAX_PENDING) throw new Error('the other server sent an event that never ended')
      let i: number
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, i)
        buf = buf.slice(i + 2)
        const event = /^event: ?(.*)$/m.exec(block)?.[1]?.trim() ?? 'message'
        const data = block.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trimStart()).join('\n')
        if (event === 'sig') await onSignal(row.id, data)
        else if (event === 'flat') await onFlat(row.id, data)
        else if (event === 'state') await onState(row.id, data)
      }
    }
  } finally {
    clearInterval(watch)
    void reader.cancel().catch(() => undefined)
  }
}

async function onState(id: string, data: string): Promise<void> {
  const row = await leaderRow(id)
  if (!row) return
  let status: unknown
  try {
    status = (JSON.parse(data) as { status?: unknown }).status
  } catch {
    return
  }
  if (status === 'gone') {
    await gone(row)
    clients.get(id)?.stop()
  } else if ((status === 'off' || status === 'active') && status !== row.status) {
    await patchLeader(id, { status })
    publishUserEvent(row.user_id, { type: 'copy', copyId: '' })
  }
}

/** One signal arrived: only what this very server's key can open and the other server's key signed is applied, each number once. */
async function onSignal(id: string, data: string): Promise<void> {
  const row = await leaderRow(id)
  if (!row) return
  let m: { q?: unknown; n?: unknown; c?: unknown; s?: unknown }
  try {
    m = JSON.parse(data) as typeof m
  } catch {
    return
  }
  if (typeof m.q !== 'number' || typeof m.n !== 'string' || typeof m.c !== 'string' || typeof m.s !== 'string') return
  if (m.q <= Number(row.last_seq)) return
  let inner: { sig?: CopySignal; sent?: number }
  try {
    if (!verify(null, Buffer.from(`${row.peer_id}|${m.q}|${m.n}|${m.c}`), pubKey(row.sign_pub), unb64(m.s))) throw new Error('bad signature')
    inner = JSON.parse(unseal(await secretWith(row.box_pub), m.n, m.c, `${row.peer_id}|${m.q}`)) as typeof inner
  } catch {
    console.warn(`[copy] a signal from ${hostOf(row.url)} was not from the linked server, or was changed on the way: left alone`)
    return
  }
  const sig = cleanSignal(inner.sig)
  if (!sig) return
  const now = Date.now()
  // The other server's clock, brought to this one's: how long after the fill the signal was here.
  const offset = Number(row.offset_ms ?? 0)
  const lag = Math.max(0, Math.round(now - (sig.at - offset)))
  await copy.onPeerSignal(`peer:${row.id}`, sig)
  await pool.query(`UPDATE copy_intents SET lag_ms = $1 WHERE lag_ms IS NULL AND leader_ref LIKE $2 AND copy_id IN (SELECT id FROM copy_links WHERE leader_id = $3)`, [Math.min(lag, 2_000_000_000), `${sig.order.replace(/[%_\\]/g, '')}:%`, `peer:${row.id}`])
  await patchLeader(id, { last_seq: m.q, lag_ms: Math.min(lag, 2_000_000_000), seen_at: now })
}

/** "They hold none of these any more": believed only from the linked server's own key, and only while it is fresh. */
async function onFlat(id: string, data: string): Promise<void> {
  const row = await leaderRow(id)
  if (!row) return
  let symbols: unknown
  try {
    const m = JSON.parse(data) as { t?: unknown; n?: unknown; c?: unknown; s?: unknown }
    if (typeof m.t !== 'number' || typeof m.n !== 'string' || typeof m.c !== 'string' || typeof m.s !== 'string') return
    // (an old one heard again could sell what was bought back since)
    if (Math.abs(Date.now() - (m.t - Number(row.offset_ms ?? 0))) > 5 * 60_000) return
    if (!verify(null, Buffer.from(`${row.peer_id}|flat|${m.t}|${m.n}|${m.c}`), pubKey(row.sign_pub), unb64(m.s))) return
    symbols = (JSON.parse(unseal(await secretWith(row.box_pub), m.n, m.c, `${row.peer_id}|flat|${m.t}`)) as { flat?: unknown }).flat
  } catch {
    return
  }
  if (!Array.isArray(symbols)) return
  const list = symbols.filter((x): x is string => typeof x === 'string' && /^[A-Z][A-Z0-9]{0,5}([ .][A-Z]{1,2})?$/.test(x)).slice(0, 200)
  if (list.length) await copy.onPeerFlat(`peer:${row.id}`, list)
}

/** A signal is taken only in the shape it must have: nothing in it is trusted to be more than numbers and short words. */
function cleanSignal(x: unknown): CopySignal | null {
  const s = x as Partial<CopySignal> | null
  if (!s || typeof s !== 'object') return null
  const num = (v: unknown) => typeof v === 'number' && Number.isFinite(v)
  if (typeof s.order !== 'string' || !/^[A-Za-z0-9:_.-]{1,80}$/.test(s.order)) return null
  if (typeof s.symbol !== 'string' || !/^[A-Z][A-Z0-9]{0,5}([ .][A-Z]{1,2})?$/.test(s.symbol)) return null
  if (s.side !== 'buy' && s.side !== 'sell') return null
  if (!num(s.price) || !(s.price! > 0) || !num(s.at) || !num(s.fraction)) return null
  if (!Array.isArray(s.fills) || !s.fills.length || s.fills.length > 200) return null
  const fills: CopySignal['fills'] = []
  for (const f of s.fills) {
    if (!f || typeof f.id !== 'string' || !/^[A-Za-z0-9:_.-]{1,120}$/.test(f.id) || !num(f.shares) || !(f.shares > 0) || !num(f.at)) return null
    fills.push({ id: f.id, shares: f.shares, at: f.at })
  }
  const ratio = s.ratio == null ? null : num(s.ratio) ? Math.min(1, Math.max(0, s.ratio)) : null
  return { order: s.order, fills, at: s.at!, symbol: s.symbol, side: s.side, price: s.price!, ratio, fraction: Math.min(1, Math.max(0, s.fraction!)), flat: s.flat === true, cover: s.cover === true, paper: s.paper === true }
}

/* ══ what the copy engine and the screens ask ══════════════════════════ */

/** What a user sees of the links to other servers: the people there they may copy, and who there is linked to them. */
export async function remoteState(userId: string): Promise<CopyRemoteState> {
  await initFedDb()
  const leaders = (await q<LeaderRow>('SELECT * FROM fed_leaders WHERE user_id = $1 ORDER BY created_at', [userId])).map((r) => ({
    id: `peer:${r.id}`,
    name: r.name,
    host: hostOf(r.url),
    status: r.status,
    connected: !!clients.get(r.id)?.connected,
    rttMs: r.rtt_ms,
    lagMs: r.lag_ms,
    seenAt: r.seen_at == null ? null : Number(r.seen_at),
    since: Number(r.created_at),
    ...(r.error && !clients.get(r.id)?.connected ? { error: r.error } : {}),
  }))
  const peers = (await q<PeerRow>('SELECT * FROM fed_peers WHERE leader_id = $1 ORDER BY created_at', [userId])).map((r) => ({ id: r.id, name: r.name, host: r.host, status: r.status, connected: !!streams.get(r.id)?.size, seenAt: r.seen_at == null ? null : Number(r.seen_at), since: Number(r.created_at) }))
  const invites = (await q<{ expires_at: string | number }>('SELECT expires_at FROM fed_invites WHERE leader_id = $1 AND used_peer IS NULL AND expires_at > $2', [userId, Date.now()])).length
  return { reachable: reachable(), host: hostOf(myUrl()), leaders, peers, openInvites: invites }
}

/** Start the link: the engine learns whom to ask about people on other servers, and every link is dialled. */
export async function startFed(): Promise<void> {
  await initFedDb()
  await identity()
  await loadCopied()
  setPeerPort({
    nameOf: async (leaderId) => (await leaderRow(leaderId))?.name ?? null,
    allows: async (leaderId, followerId) => {
      const r = await leaderRow(leaderId)
      return !!r && r.user_id === followerId && r.status === 'active'
    },
    linked: async (leaderId, followerId) => {
      const r = await leaderRow(leaderId)
      return !!r && r.user_id === followerId && r.status !== 'gone'
    },
    publish: publishSignal,
    copied: (leaderId) => copiedHere.has(leaderId),
  })
  for (const r of await q<{ id: string }>(`SELECT id FROM fed_leaders WHERE status <> 'gone'`)) void follow(r.id)
  // What was sent long ago is not kept; codes that ran out go with it.
  const sweep = () => {
    void pool.query('DELETE FROM fed_outbox WHERE at < $1', [Date.now() - T.keep]).catch(() => undefined)
    void pool.query('DELETE FROM fed_invites WHERE expires_at < $1', [Date.now() - T.keep]).catch(() => undefined)
  }
  sweep()
  setInterval(sweep, 6 * 3600_000).unref?.()
  const pass = () => void flatPass().catch(() => undefined)
  const loop = () => setTimeout(() => (pass(), loop()), T.flat).unref?.()
  loop()
  const n = (await q<{ n: number }>('SELECT count(*)::int AS n FROM fed_leaders'))[0]?.n ?? 0
  console.log(`[copy] links to other servers: ${n} followed there, ${copiedHere.size} copied from there · this server is ${reachable() ? `reachable as ${hostOf(myUrl())}` : 'not reachable from outside (it can still copy others)'}`)
}
/** Test hook: every open request and every dialling loop ends. */
export function __stopFed(): void {
  for (const c of clients.values()) c.stop()
  clients.clear()
  streams.clear()
  setPeerPort(null)
}
export const __beat = () => T.beat
