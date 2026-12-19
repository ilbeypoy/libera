/**
 * Copy trading's own tables. Additive only (CREATE IF NOT EXISTS / ADD COLUMN IF NOT EXISTS), in the
 * house conventions: TEXT ids, BIGINT ms timestamps, INTEGER booleans, JSON as TEXT.
 *
 *  - copy_links    one follower copying one leader (the follower's own switch, limits and consent);
 *  - copy_ledger   the sub-account's book — cash and positions are derived from it, never stored;
 *  - copy_intents  one planned follower order per leader fill; UNIQUE(copy_id, leader_ref) is what makes
 *                  copying idempotent, whatever a broker replays after a restart;
 *  - copy_execs    the leader fills a copy has already dealt with (also the ones that led to nothing);
 *  - server_flags  global switches ('copy.live' = '1' → follower orders are really sent).
 */
import { exec, pool } from '../pg'
import type { CopyIntentStatus, CopyLedgerKind, CopyStatus } from '../../../shared/copy'
import type { BrokerName } from '../../../shared/brokers'

let ready: Promise<void> | null = null
/** Create the tables (once per process; idempotent). The engine also calls it before its first read. */
export function initCopyDb(): Promise<void> {
  ready ??= createTables().catch((e) => {
    ready = null
    throw e
  })
  return ready
}
async function createTables(): Promise<void> {
  await exec(`
    CREATE TABLE IF NOT EXISTS copy_links (
      id              TEXT PRIMARY KEY,
      follower_id     TEXT NOT NULL,
      leader_id       TEXT NOT NULL,
      status          TEXT NOT NULL DEFAULT 'active',
      -- The follower's own broker this copy trades at (its shares live there).
      broker          TEXT NOT NULL DEFAULT 'robinhood',
      settings        TEXT NOT NULL,
      consent_version TEXT,
      consent_at      BIGINT,
      started_at      BIGINT NOT NULL,
      stopped_at      BIGINT,
      stop_reason     TEXT,
      created_at      BIGINT NOT NULL,
      updated_at      BIGINT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_copy_links_leader ON copy_links(leader_id, status);
    CREATE INDEX IF NOT EXISTS idx_copy_links_follower ON copy_links(follower_id);
    -- One running copy per follower and leader, whatever two requests race to do.
    CREATE UNIQUE INDEX IF NOT EXISTS uq_copy_links_running ON copy_links(follower_id, leader_id) WHERE status <> 'stopped';

    CREATE TABLE IF NOT EXISTS copy_ledger (
      id      TEXT PRIMARY KEY,
      seq     BIGSERIAL,
      copy_id TEXT NOT NULL,
      at      BIGINT NOT NULL,
      kind    TEXT NOT NULL,
      symbol  TEXT,
      qty     DOUBLE PRECISION,
      price   DOUBLE PRECISION,
      -- Signed effect on the copy's cash, fees included.
      amount  DOUBLE PRECISION NOT NULL DEFAULT 0,
      ref     TEXT,
      detail  TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_copy_ledger_copy ON copy_ledger(copy_id, seq);
    CREATE INDEX IF NOT EXISTS idx_copy_ledger_ref ON copy_ledger(ref);

    CREATE TABLE IF NOT EXISTS copy_intents (
      id         TEXT PRIMARY KEY,
      copy_id    TEXT NOT NULL,
      leader_ref TEXT NOT NULL,
      symbol     TEXT NOT NULL,
      side       TEXT NOT NULL,
      status     TEXT NOT NULL,
      reason     TEXT,
      detail     TEXT,
      notional   DOUBLE PRECISION,
      qty        DOUBLE PRECISION,
      ref_price  DOUBLE PRECISION,
      order_id   BIGINT,
      filled_qty DOUBLE PRECISION NOT NULL DEFAULT 0,
      avg_price  DOUBLE PRECISION,
      created_at BIGINT NOT NULL,
      updated_at BIGINT NOT NULL,
      UNIQUE (copy_id, leader_ref)
    );
    CREATE INDEX IF NOT EXISTS idx_copy_intents_status ON copy_intents(status);
    CREATE INDEX IF NOT EXISTS idx_copy_intents_order ON copy_intents(order_id);

    CREATE TABLE IF NOT EXISTS copy_execs (
      copy_id   TEXT NOT NULL,
      exec_id   TEXT NOT NULL,
      intent_id TEXT,
      at        BIGINT NOT NULL,
      PRIMARY KEY (copy_id, exec_id)
    );

    CREATE TABLE IF NOT EXISTS copy_grants (
      leader_id TEXT NOT NULL,
      follower_id TEXT NOT NULL,
      created_at BIGINT NOT NULL,
      PRIMARY KEY (leader_id, follower_id)
    );
    -- The terms of being copied the leader accepted when they made this invitation (which words, and when).
    ALTER TABLE copy_grants ADD COLUMN IF NOT EXISTS terms_version TEXT;
    ALTER TABLE copy_grants ADD COLUMN IF NOT EXISTS terms_at BIGINT;
    CREATE TABLE IF NOT EXISTS copy_snapshots (
      copy_id TEXT NOT NULL,
      at BIGINT NOT NULL,
      value DOUBLE PRECISION NOT NULL,
      put_in DOUBLE PRECISION NOT NULL
    );
    CREATE INDEX IF NOT EXISTS copy_snapshots_by_copy ON copy_snapshots (copy_id, at);
    CREATE TABLE IF NOT EXISTS server_flags (
      k TEXT PRIMARY KEY,
      v TEXT NOT NULL
    );

    -- Stocks the follower sold out of the copy by hand (a JSON list): not bought again until the leader is out of them.
    ALTER TABLE copy_links ADD COLUMN IF NOT EXISTS sitting TEXT NOT NULL DEFAULT '[]';

    -- Who invited this user (a follower may copy the person who invited them).
    ALTER TABLE users ADD COLUMN IF NOT EXISTS invited_by TEXT;
  `)
}

/* ── rows ─────────────────────────────────────────────────────────────── */

export interface CopyLinkRow {
  id: string
  follower_id: string
  leader_id: string
  status: CopyStatus
  broker: BrokerName
  settings: string
  consent_version: string | null
  consent_at: number | null
  started_at: number
  stopped_at: number | null
  stop_reason: string | null
  /** JSON list of the stocks sold out by hand and left alone since. */
  sitting?: string | null
  created_at: number
  updated_at: number
}

export interface CopyLedgerRow {
  id: string
  seq: number
  copy_id: string
  at: number
  kind: CopyLedgerKind
  symbol: string | null
  qty: number | null
  price: number | null
  amount: number
  ref: string | null
  detail: string | null
}

export interface CopyIntentRow {
  id: string
  copy_id: string
  leader_ref: string
  symbol: string
  side: 'buy' | 'sell'
  status: CopyIntentStatus
  reason: string | null
  detail: string | null
  notional: number | null
  qty: number | null
  ref_price: number | null
  order_id: number | null
  filled_qty: number
  avg_price: number | null
  /** Copied from another server: how long after the leader's fill its signal was here (ms). */
  lag_ms?: number | null
  created_at: number
  updated_at: number
}

const q = async <T,>(sql: string, params: unknown[] = []): Promise<T[]> => (await pool.query(sql, params)).rows as T[]
/** `SET a = $2, b = $3 …` for a patch (the columns come from code, never from a request). */
function setClause(patch: Record<string, unknown>, first: number): { sql: string; values: unknown[] } {
  const keys = Object.keys(patch).filter((k) => patch[k] !== undefined)
  return { sql: keys.map((k, i) => `${k} = $${first + i}`).join(', '), values: keys.map((k) => patch[k]) }
}

/* ── links ────────────────────────────────────────────────────────────── */

/** false = this follower already has a running copy of this leader. */
export async function insertLink(r: CopyLinkRow): Promise<boolean> {
  const res = await pool.query(
    `INSERT INTO copy_links (id, follower_id, leader_id, status, broker, settings, consent_version, consent_at, started_at, stopped_at, stop_reason, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) ON CONFLICT DO NOTHING`,
    [r.id, r.follower_id, r.leader_id, r.status, r.broker, r.settings, r.consent_version, r.consent_at, r.started_at, r.stopped_at, r.stop_reason, r.created_at, r.updated_at],
  )
  return (res.rowCount ?? 0) > 0
}
export async function getLink(id: string): Promise<CopyLinkRow | null> {
  return (await q<CopyLinkRow>('SELECT * FROM copy_links WHERE id = $1', [id]))[0] ?? null
}
export async function updateLink(id: string, patch: Partial<Omit<CopyLinkRow, 'id'>>): Promise<void> {
  const s = setClause({ ...patch, updated_at: Date.now() }, 2)
  await pool.query(`UPDATE copy_links SET ${s.sql} WHERE id = $1`, [id, ...s.values])
}
/** Every copy that is not over. */
export const listRunningLinks = (): Promise<CopyLinkRow[]> => q<CopyLinkRow>(`SELECT * FROM copy_links WHERE status <> 'stopped' ORDER BY created_at`)
export const listLinksOfFollower = (followerId: string, limit = 50): Promise<CopyLinkRow[]> =>
  q<CopyLinkRow>('SELECT * FROM copy_links WHERE follower_id = $1 ORDER BY created_at DESC LIMIT $2', [followerId, limit])
export const listLinksOfLeader = (leaderId: string): Promise<CopyLinkRow[]> =>
  q<CopyLinkRow>(`SELECT * FROM copy_links WHERE leader_id = $1 AND status <> 'stopped' ORDER BY created_at`, [leaderId])

/* ── ledger ───────────────────────────────────────────────────────────── */

/** Write one line of a copy's book. false = that line (the same fill) is already written. */
export async function addLedger(r: Omit<CopyLedgerRow, 'seq'>): Promise<boolean> {
  const res = await pool.query(
    `INSERT INTO copy_ledger (id, copy_id, at, kind, symbol, qty, price, amount, ref, detail) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) ON CONFLICT (id) DO NOTHING`,
    [r.id, r.copy_id, r.at, r.kind, r.symbol, r.qty, r.price, r.amount, r.ref, r.detail],
  )
  return (res.rowCount ?? 0) > 0
}
/** Oldest first, in the order the lines were written. */
export const listLedger = (copyId: string): Promise<CopyLedgerRow[]> => q<CopyLedgerRow>('SELECT * FROM copy_ledger WHERE copy_id = $1 ORDER BY seq', [copyId])
/** The fill lines of one execution (its fees arrive after it). */
export const ledgerByRef = (ref: string): Promise<CopyLedgerRow[]> => q<CopyLedgerRow>(`SELECT * FROM copy_ledger WHERE ref = $1 AND kind IN ('buy', 'sell')`, [ref])
export async function setLedgerAmount(id: string, amount: number): Promise<void> {
  await pool.query('UPDATE copy_ledger SET amount = $2 WHERE id = $1', [id, amount])
}
export async function lastNote(copyId: string, ref: string): Promise<CopyLedgerRow | null> {
  return (await q<CopyLedgerRow>(`SELECT * FROM copy_ledger WHERE copy_id = $1 AND kind = 'note' AND ref = $2 ORDER BY seq DESC LIMIT 1`, [copyId, ref]))[0] ?? null
}

/* ── intents ──────────────────────────────────────────────────────────── */

/**
 * Record a planned follower order together with the leader fills it answers, in one transaction.
 * false = already there (the same leader fill, replayed or seen by another process): nothing is written.
 */
export async function createIntent(r: CopyIntentRow, execIds: string[]): Promise<boolean> {
  const c = await pool.connect()
  try {
    await c.query('BEGIN')
    const ins = await c.query(
      `INSERT INTO copy_intents (id, copy_id, leader_ref, symbol, side, status, reason, detail, notional, qty, ref_price, order_id, filled_qty, avg_price, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16) ON CONFLICT DO NOTHING`,
      [r.id, r.copy_id, r.leader_ref, r.symbol, r.side, r.status, r.reason, r.detail, r.notional, r.qty, r.ref_price, r.order_id, r.filled_qty, r.avg_price, r.created_at, r.updated_at],
    )
    let ok = (ins.rowCount ?? 0) > 0
    for (const id of ok ? execIds : []) {
      const e = await c.query('INSERT INTO copy_execs (copy_id, exec_id, intent_id, at) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING', [r.copy_id, id, r.id, r.created_at])
      if (!(e.rowCount ?? 0)) ok = false // that fill is already answered by another order
    }
    await c.query(ok ? 'COMMIT' : 'ROLLBACK')
    return ok
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {})
    throw e
  } finally {
    c.release()
  }
}
export async function getIntent(id: string): Promise<CopyIntentRow | null> {
  return (await q<CopyIntentRow>('SELECT * FROM copy_intents WHERE id = $1', [id]))[0] ?? null
}
export async function updateIntent(id: string, patch: Partial<Omit<CopyIntentRow, 'id' | 'copy_id' | 'leader_ref'>>): Promise<void> {
  const s = setClause({ ...patch, updated_at: Date.now() }, 2)
  await pool.query(`UPDATE copy_intents SET ${s.sql} WHERE id = $1`, [id, ...s.values])
}
export async function intentByOrder(orderId: number): Promise<CopyIntentRow | null> {
  return (await q<CopyIntentRow>('SELECT * FROM copy_intents WHERE order_id = $1 LIMIT 1', [orderId]))[0] ?? null
}
export const listIntents = (copyId: string, limit = 200): Promise<CopyIntentRow[]> =>
  q<CopyIntentRow>('SELECT * FROM copy_intents WHERE copy_id = $1 ORDER BY created_at DESC LIMIT $2', [copyId, limit])
export const intentsByStatus = (statuses: CopyIntentStatus[]): Promise<CopyIntentRow[]> =>
  q<CopyIntentRow>('SELECT * FROM copy_intents WHERE status = ANY($1::text[]) ORDER BY created_at', [statuses])
/** A copy's orders that are not over: planned, waiting or at the broker. */
export const openIntents = (copyId: string): Promise<CopyIntentRow[]> =>
  q<CopyIntentRow>(`SELECT * FROM copy_intents WHERE copy_id = $1 AND status IN ('planned', 'queued', 'sent') ORDER BY created_at`, [copyId])
export const intentsLike = (copyId: string, leaderRefPrefix: string): Promise<CopyIntentRow[]> =>
  q<CopyIntentRow>('SELECT * FROM copy_intents WHERE copy_id = $1 AND leader_ref LIKE $2 ORDER BY created_at', [copyId, `${leaderRefPrefix.replace(/[\\%_]/g, '\\$&')}%`])

/* ── leader fills already dealt with ──────────────────────────────────── */

export async function execSeen(copyId: string, execId: string): Promise<boolean> {
  return (await q('SELECT 1 FROM copy_execs WHERE copy_id = $1 AND exec_id = $2', [copyId, execId])).length > 0
}
/** A leader fill that led to no order (the copy held none of that stock) is still dealt with — once. */
export async function markExecs(copyId: string, execIds: string[]): Promise<void> {
  for (const id of execIds) await pool.query('INSERT INTO copy_execs (copy_id, exec_id, intent_id, at) VALUES ($1, $2, NULL, $3) ON CONFLICT DO NOTHING', [copyId, id, Date.now()])
}

/* ── flags ────────────────────────────────────────────────────────────── */

export async function getFlag(k: string): Promise<string | null> {
  return (await q<{ v: string }>('SELECT v FROM server_flags WHERE k = $1', [k]))[0]?.v ?? null
}
export async function setFlag(k: string, v: string): Promise<void> {
  await pool.query('INSERT INTO server_flags (k, v) VALUES ($1, $2) ON CONFLICT (k) DO UPDATE SET v = EXCLUDED.v', [k, v])
}

/* ── who may copy whom: a leader invites a person to copy them ──────────── */

export async function hasGrant(leaderId: string, followerId: string): Promise<boolean> {
  return (await q('SELECT 1 FROM copy_grants WHERE leader_id = $1 AND follower_id = $2', [leaderId, followerId])).length > 0
}
export async function addGrant(leaderId: string, followerId: string, termsVersion: string): Promise<void> {
  await pool.query(
    `INSERT INTO copy_grants (leader_id, follower_id, created_at, terms_version, terms_at) VALUES ($1, $2, $3, $4, $3)
     ON CONFLICT (leader_id, follower_id) DO UPDATE SET terms_version = EXCLUDED.terms_version, terms_at = EXCLUDED.terms_at`,
    [leaderId, followerId, Date.now(), termsVersion],
  )
}
export async function removeGrant(leaderId: string, followerId: string): Promise<void> {
  await pool.query('DELETE FROM copy_grants WHERE leader_id = $1 AND follower_id = $2', [leaderId, followerId])
}
/** The people a leader invited to copy them. */
export const grantsOfLeader = (leaderId: string) => q<{ follower_id: string; created_at: string | number }>('SELECT follower_id, created_at FROM copy_grants WHERE leader_id = $1 ORDER BY created_at', [leaderId])
/** The people who invited this one to copy them. */
export const grantsForFollower = (followerId: string) => q<{ leader_id: string; created_at: string | number }>('SELECT leader_id, created_at FROM copy_grants WHERE follower_id = $1 ORDER BY created_at', [followerId])

/* ── what a copy was worth, moment by moment (its line on the page) ──── */

export async function addSnapshot(copyId: string, at: number, value: number, putIn: number): Promise<void> {
  await pool.query('INSERT INTO copy_snapshots (copy_id, at, value, put_in) VALUES ($1, $2, $3, $4)', [copyId, at, value, putIn])
}
export const listSnapshots = async (copyId: string): Promise<{ at: number; value: number; putIn: number }[]> =>
  (await q<{ at: string | number; value: number; put_in: number }>('SELECT at, value, put_in FROM copy_snapshots WHERE copy_id = $1 ORDER BY at', [copyId])).map((r) => ({ at: Number(r.at), value: Number(r.value), putIn: Number(r.put_in) }))

/* ── who invited whom ─────────────────────────────────────────────────── */

export async function getInvitedBy(userId: string): Promise<string | null> {
  return (await q<{ invited_by: string | null }>('SELECT invited_by FROM users WHERE id = $1', [userId]))[0]?.invited_by ?? null
}
export async function setInvitedBy(userId: string, inviterId: string | null): Promise<void> {
  await pool.query('UPDATE users SET invited_by = $2 WHERE id = $1', [userId, inviterId])
}
