/**
 * Copy trading — a follower's sub-account mirrors a leader's fills.
 *
 * The leader never places an order for anyone. Every order here is sent by the FOLLOWER's own broker
 * session (their own Robinhood link; IBKR for an admin), under limits the follower set and accepted,
 * and the follower can pause, sell out or stop at any time. The leader is told nothing.
 *
 * How a trade is mirrored:
 *  - a leader's executions come from the brokers' own events (stock trades made through this app's
 *    sessions; copy orders themselves never count, so copies do not cascade; a paper account's trades
 *    never reach a real one). Fills of one leader order that arrive together become ONE follower order;
 *    a fill is answered at most once per copy (copy_execs + the unique leader_ref of copy_intents),
 *    whatever a broker replays after a restart;
 *  - a BUY is sized by the share of the leader's account it used, applied to the copy's own value, and
 *    capped by the copy's cash, the follower's position limit and their real available cash. It is
 *    never chased: when the follower's price is above the leader's by more than their slippage, it is
 *    skipped — and a buy that could not go out within a quarter of an hour is dropped;
 *  - a SELL sells the same fraction of the copy's shares as the leader sold of theirs, and always goes;
 *  - orders are market day orders in share quantities (a fraction of a share can be nothing else), sent
 *    in the regular session only; outside it they wait for the open;
 *  - the follower's own fills are written to the copy's ledger, which is the only thing its cash and
 *    positions are ever read from.
 *
 * REHEARSAL is the default (server flag 'copy.live' ≠ '1'): everything above happens except the
 * transmission — the order that would have been sent is recorded and no trade is booked.
 *
 * One process runs this engine (the live app): it keeps the running copies in memory.
 */
import { EventEmitter } from 'node:events'
import { nanoid } from 'nanoid'
import { OrderAction, OrderType, type Order, type TimeInForce } from '@stoqey/ib'
import * as db from '../../db'
import * as cdb from './db'
import type { CopyIntentRow, CopyLedgerRow, CopyLinkRow } from './db'
import { COPY_CONSENT_VERSION, COPY_LEADER_TERMS_VERSION } from './consent'
import { BROKER_LABEL, BROKER_NAMES, brokerOf, canUseIbkr, connectedBrokers, liveSessions, onBroker, refreshBrokerUsers, type BrokerClient, type BrokerName } from '../broker'
import { CLIENT_ID, FINAL_STATUSES, contractFor, type ExecEvent, type LiveOrder, type Quote, type ResolvedContract } from '../ibkr/client'
import { workers } from '../workers/engine'
import { publish } from '../user-events'
import { sendTelegram } from '../notify'
import { cachedQuotes } from '../quote-cache'
import { marketHours, zonedParts, zonedToEpoch } from '../../../shared/schedule'
import {
  COPY_MIN_AMOUNT,
  COPY_MIN_START,
  COPY_MIN_ORDER,
  CopySettingsPatchSchema,
  CopySettingsSchema,
  DEFAULT_COPY_SETTINGS,
  cents,
  floorShares,
  fmtCopyQty,
  fmtCopyUsd,
  foldLedger,
  shares6,
  type CopyBook,
  type CopyDetail,
  type CopyIntentStatus,
  type CopyIntentView,
  type CopyLogLine,
  type CopyOverview,
  type CopyPositionView,
  type CopySettings,
  type CopyStopMode,
  type CopyView,
  type CopyPerson,
  type CopyPoint,
} from '../../../shared/copy'

const ET = 'America/New_York'
const LIVE_FLAG = 'copy.live'
/** A buy leaves this much room in the cash it may use: a market order can fill above the quote it was sized on. */
const CASH_CUSHION = 0.01
/** A stock that cannot be sold while a copy stops is tried this many times, then handed to the follower. */
const STOP_TRIES = 5
const EPS = 1e-9
const LEADER_OFF = 'the leader took the invitation back'
const LEADER_PAPER = 'the leader traded in a paper account'
/** The follower sold the stock out of the copy by hand: the leader's further buys of it are left alone. */
const SAT_OUT = 'you sold it out of this copy yourself'
/** Skips that send no message of their own. */
const QUIET = new Set(['paused', 'broker not connected', 'the copy was stopped', LEADER_OFF, LEADER_PAPER, SAT_OUT])

/** Timings (ms). Tests shorten them through __setCopyTimings. */
const T = {
  /** Fills of one leader order become ONE follower order: the window closes after this much quiet… */
  window: 3_000,
  /** …or this long after its first fill at the latest… */
  windowMax: 15_000,
  /** …or at once when the leader's order is complete (0 = wait out the window; tests). */
  finalFlush: 1,
  tick: 2_000,
  /** A planned buy that could not be sent for this long is dropped. */
  plannedMax: 15 * 60_000,
  quoteWait: 4_000,
  /** A price older than this decides nothing (no buy, no stop-loss). */
  quoteMaxAge: 60_000,
  /** An order that ended at the broker waits this long for its last fills before it is settled. */
  settleGrace: 5_000,
  stopRetry: 30_000,
  /** How often a running copy's value is noted for its line. */
  snapshot: 5 * 60_000,
  /** A stock just bought is not sold to match a leader who is out of it: its own signal may still be on the way. */
  flatGrace: 120_000,
  /** A catch-up sale of one stock is tried once in this long. */
  flatEvery: 3_600_000,
  /** No order goes out in the last moments of the session: it would not fill before the close. */
  closeGuard: 60_000,
  cache: 15_000,
}
export function __setCopyTimings(patch: Partial<typeof T>): void {
  Object.assign(T, patch)
}
let clockOverride: (() => number) | null = null
/** Test hook: the market clock (which session it is). Timestamps stay on the real clock. */
export function __setCopyClock(f: (() => number) | null): void {
  clockOverride = f
}
let liveOverride: boolean | null = null
/** Test hook: live / rehearsal without touching the server flag (null = read the flag). */
export function __setCopyLive(v: boolean | null): void {
  liveOverride = v
}
/** The switch as stored: only '1' is live — missing, or anything else, is rehearsal. */
export const copyLiveFromFlag = (v: string | null | undefined): boolean => v === '1'
let notifier: ((userId: string, text: string) => void) | null = null
/** Test hook: receive the messages instead of Telegram. */
export function __setCopyNotifier(f: ((userId: string, text: string) => void) | null): void {
  notifier = f
}

export type CopyFail = { ok: false; error: string; status: 400 | 403 | 404 | 409 }
export type CopyResult<T = unknown> = ({ ok: true } & T) | CopyFail
const fail = (status: CopyFail['status'], error: string): CopyFail => ({ ok: false, error, status })

const msg = (e: unknown) => (e instanceof Error ? e.message : String(e))
const execBase = (id: string) => id.replace(/\.\d+$/, '')
const usd = fmtCopyUsd
const qtyText = fmtCopyQty
const px = (n: number) => `$${Math.abs(n) >= 1 ? n.toFixed(2) : n.toFixed(4)}`
const parseSettings = (s: string): CopySettings => {
  try {
    const r = CopySettingsSchema.safeParse({ ...DEFAULT_COPY_SETTINGS, ...(JSON.parse(s) as object) })
    if (r.success) return r.data
  } catch {
    /* an unreadable row falls back to the defaults */
  }
  return { ...DEFAULT_COPY_SETTINGS }
}
/** A class share is "BRK B" at IBKR and "BRK.B" at Robinhood. */
/** The stocks a follower sold out of their copy by hand, as the link keeps them. */
function sittingOf(link: CopyLinkRow): string[] {
  try {
    const a: unknown = JSON.parse(link.sitting || '[]')
    return Array.isArray(a) ? a.map(String) : []
  } catch {
    return []
  }
}
const symbolAt = (broker: BrokerName, symbol: string) => (broker === 'robinhood' ? symbol.toUpperCase().replace(/\s+/g, '.') : symbol.toUpperCase().replace(/\./g, ' '))

/** A fill's own time — "20261001 14:32:10 US/Eastern" — in epoch ms (to the second); the receipt time when unreadable. */
function fillMs(e: ExecEvent): number {
  const m = /^(\d{4})(\d{2})(\d{2})\s+(\d{2}):(\d{2}):(\d{2})(?:\s+(\S+))?/.exec(e.time ?? '')
  if (!m) return e.receivedAt
  const at = (tz: string) => zonedToEpoch(tz, `${m[1]}-${m[2]}-${m[3]}`, +m[4] * 3600 + +m[5] * 60 + +m[6])
  try {
    const t = at(m[7] && m[7].includes('/') ? m[7] : ET)
    if (Number.isFinite(t)) return t
  } catch {
    /* an unknown zone name: New York below */
  }
  const t = at(ET)
  return Number.isFinite(t) ? t : e.receivedAt
}

/** Is the regular session on at that instant (and far enough from the close for a market order to fill)? */
function regularAt(ms: number): boolean {
  const p = zonedParts(ms, ET)
  const h = marketHours(p.date)
  return !!h && p.sec >= h.open && p.sec < h.close - T.closeGuard / 1000
}

/**
 * The latest moment a leader's buy may still be mirrored: a fill made in regular hours within a quarter
 * of an hour; one made outside them within a quarter of an hour of the next open. After that the
 * leader's price is history, not a signal.
 */
export function copyBuyDeadline(fillAt: number): number {
  if (regularAt(fillAt)) return fillAt + T.plannedMax
  for (let i = 0; i < 12; i++) {
    const date = zonedParts(fillAt + i * 86_400_000, ET).date
    const h = marketHours(date)
    const open = h ? zonedToEpoch(ET, date, h.open) : null
    if (open != null && open > fillAt) return open + T.plannedMax
  }
  return fillAt + T.plannedMax
}

/** A running copy as the engine holds it: its row and its book, folded from the ledger. */
interface Live {
  link: CopyLinkRow
  settings: CopySettings
  rows: CopyLedgerRow[]
  book: CopyBook
}
interface LeaderFill {
  id: string
  shares: number
  price: number
  at: number
}
/** The fills of one leader order that arrived together. */
interface Window {
  leader: string
  broker: BrokerName
  /** 'rh:<order id>' / 'ib:<perm id>' — the leader's order. */
  order: string
  symbol: string
  side: 'buy' | 'sell'
  fills: LeaderFill[]
  first: number
  timer: NodeJS.Timeout | null
}
interface Watch {
  quote: Quote | null
  since: number
  off: () => void
}
/**
 * One leader order, as a follower needs to know it — and nothing else of the leader's account. It is worked
 * out where the leader's account is (this server, or another one) and applied where the follower's copy is.
 * It carries shares of an account and fractions of a position, never an amount of the leader's money.
 */
export interface CopySignal {
  /** The leader's order ('rh:<id>' / 'ib:<perm id>'). */
  order: string
  /** Its fills: each is dealt with once per copy, and only those made after a copy started count for it. */
  fills: { id: string; shares: number; at: number }[]
  /** When the last of those fills happened (ms). */
  at: number
  /** As the leader's broker writes it. */
  symbol: string
  side: 'buy' | 'sell'
  /** What the leader paid / got per share. */
  price: number
  /** A buy: the share of the leader's account it took (0–1); null = their account value was not known. */
  ratio: number | null
  /** A sale: the fraction of their shares of it the leader sold (0–1). */
  fraction: number
  /** A buy: the leader held none of it before (a position opened anew). A sale: they hold none after. */
  flat: boolean
  /** A buy that only covered a short: nothing ends up long. */
  cover: boolean
  /** Made in a paper (practice) account. */
  paper: boolean
}
/** A person on another server who is copied here: 'peer:<id>' stands where a user id would. */
export const isPeer = (leaderId: string): boolean => leaderId.startsWith('peer:')
/** What the engine needs from the link to other servers (server/lib/copy/fed.ts gives it; absent in tests that do not use it). */
export interface PeerPort {
  /** The name of a person copied from another server. */
  nameOf(leaderId: string): Promise<string | null>
  /** Is that person still letting this follower copy their new buys? */
  allows(leaderId: string, followerId: string): Promise<boolean>
  /** May this follower start copying that person at all (the link is theirs, and it stands)? */
  linked(leaderId: string, followerId: string): Promise<boolean>
  /** A local user's order (made at this broker of theirs), for whoever copies them from another server. */
  publish(leaderId: string, sig: CopySignal, broker: BrokerName): Promise<void>
  /** Is a local user copied from another server at all? */
  copied(leaderId: string): boolean
}
let peers: PeerPort | null = null
export function setPeerPort(p: PeerPort | null): void {
  peers = p
}

class CopyEngine extends EventEmitter {
  private live = new Map<string, Live>()
  private loading: Promise<void> | null = null
  private started = false
  private ticking = false
  private syncing = false
  private queues = new Map<string, Promise<void>>()
  /** Broker events are handled one after the other, in the order they arrived. */
  private chain: Promise<void> = Promise.resolve()
  private windows = new Map<string, Window>()
  private byOrder = new Map<number, { copyId: string; intentId: string }>()
  private watches = new Map<string, Watch>()
  private stockNames = new Map<string, string>()
  private userNames = new Map<string, { at: number; name: string }>()
  private allows = new Map<string, { at: number; allow: boolean }>()
  private liveFlag: { at: number; on: boolean } | null = null
  private ibkrOwner = { at: 0, userId: null as string | null }
  /** Fees of recent fills, by execution (kept for two minutes). */
  private fees = new Map<string, { fee: number; at: number }>()
  private lastSync = Date.now()

  /* ── start + state ─────────────────────────────────────────────────── */

  async start(): Promise<void> {
    if (this.started) return
    this.started = true
    await refreshBrokerUsers()
    await this.load()
    for (const it of await cdb.intentsByStatus(['sent'])) if (it.order_id != null) this.byOrder.set(it.order_id, { copyId: it.copy_id, intentId: it.id })
    // Robinhood's hub carries every user's book (the owner is the last argument); IBKR is one session, the admin's.
    for (const name of BROKER_NAMES) {
      onBroker(name, 'execution', (e: ExecEvent, owner: string | null) => this.serial(() => this.onExecution(name, e, owner ?? null)))
      onBroker(name, 'commission', (c: { execId: string; commission: number | null }) => this.onCommission(c))
      onBroker(name, 'order', (lo: LiveOrder, owner: string | null) => this.onLiveOrder(name, lo, owner ?? null))
      onBroker(name, 'connected', (owner: string | null) => void this.onConnected(name, owner ?? null))
    }
    setInterval(() => void this.tick(), T.tick).unref?.()
    for (const s of liveSessions()) void this.onConnected(s.broker, s.user)
    console.log(`[copy] ${this.live.size} running cop${this.live.size === 1 ? 'y' : 'ies'} · ${(await this.isLive()) ? 'LIVE — follower orders are sent' : 'rehearsal — nothing is sent'}`)
  }

  /** The running copies, read once (and kept current by every change made here). */
  private load(): Promise<void> {
    this.loading ??= (async () => {
      await cdb.initCopyDb() // any process that asks about copies has the tables
      for (const link of await cdb.listRunningLinks()) await this.refresh(link.id, link)
    })().catch((e) => {
      this.loading = null
      throw e
    })
    return this.loading
  }

  /** Re-read a copy's row and ledger; a stopped copy leaves the running set. */
  private async refresh(copyId: string, row?: CopyLinkRow | null): Promise<Live | null> {
    const link = row ?? (await cdb.getLink(copyId))
    if (!link || link.status === 'stopped') {
      this.live.delete(copyId)
      return null
    }
    const rows = await cdb.listLedger(copyId)
    const fresh: Live = { link, settings: parseSettings(link.settings), rows, book: foldLedger(rows) }
    const cur = this.live.get(copyId)
    if (cur) return Object.assign(cur, fresh)
    this.live.set(copyId, fresh)
    return fresh
  }

  /** Copies started, stopped or changed outside this process are picked up here, twice a minute. */
  private async resync(): Promise<void> {
    if (Date.now() - this.lastSync < 30_000) return
    this.lastSync = Date.now()
    const rows = await cdb.listRunningLinks()
    for (const r of rows) if (this.live.get(r.id)?.link.updated_at !== r.updated_at) await this.refresh(r.id, r)
    for (const id of [...this.live.keys()]) if (!rows.some((r) => r.id === id)) await this.refresh(id)
  }

  private now(): number {
    return clockOverride ? clockOverride() : Date.now()
  }
  private regular(): boolean {
    return regularAt(this.now())
  }

  /** One copy's work runs in order: its cash and shares are never sized twice at once. */
  private enqueue<R>(copyId: string, fn: () => Promise<R>): Promise<R> {
    const run = (this.queues.get(copyId) ?? Promise.resolve()).then(fn)
    this.queues.set(
      copyId,
      run.then(
        () => {},
        (e) => console.error(`[copy] ${copyId}:`, e),
      ),
    )
    return run
  }
  private serial(fn: () => Promise<void>): void {
    this.chain = this.chain.then(fn).catch((e) => console.error('[copy] broker event:', e))
  }

  /** Tell the follower's open app, and whoever listens here. */
  private changed(link: Pick<CopyLinkRow, 'id' | 'follower_id'>): void {
    publish(link.follower_id, { type: 'copy', copyId: link.id })
    this.emit('change', link.id)
  }
  private tell(userId: string, text: string): void {
    if (notifier) notifier(userId, text)
    else void sendTelegram(userId, text).catch(() => {})
  }
  /** Something a follower has to hear that did not come from an order (a link to another server was removed). */
  notify(userId: string, text: string): void {
    this.tell(userId, text)
  }

  /* ── the global switch ─────────────────────────────────────────────── */

  /** true = follower orders are really sent. Anything else is rehearsal. */
  async isLive(): Promise<boolean> {
    if (liveOverride != null) return liveOverride
    if (!this.liveFlag || Date.now() - this.liveFlag.at > T.cache) this.liveFlag = { at: Date.now(), on: copyLiveFromFlag(await cdb.getFlag(LIVE_FLAG)) }
    return this.liveFlag.on
  }
  async setLive(on: boolean): Promise<void> {
    await cdb.setFlag(LIVE_FLAG, on ? '1' : '0')
    this.liveFlag = { at: Date.now(), on }
    console.log(`[copy] ${on ? 'LIVE — follower orders are sent' : 'rehearsal — nothing is sent'}`)
  }

  /* ── people ────────────────────────────────────────────────────────── */

  private async nameOf(userId: string): Promise<string> {
    const hit = this.userNames.get(userId)
    if (hit && Date.now() - hit.at < 10 * 60_000) return hit.name
    const u = isPeer(userId) ? null : await db.getUserById(userId)
    const name = (isPeer(userId) ? await peers?.nameOf(userId) : u?.name?.trim() || u?.username) || 'Someone'
    this.userNames.set(userId, { at: Date.now(), name })
    return name
  }
  /** The leader's own word: they invited this person to copy them, and have not taken it back. */
  private async leaderAllows(leaderId: string, followerId: string): Promise<boolean> {
    const key = `${leaderId}>${followerId}`
    const hit = this.allows.get(key)
    if (hit && Date.now() - hit.at < T.cache) return hit.allow
    const allow = isPeer(leaderId) ? !!(await peers?.allows(leaderId, followerId)) : await cdb.hasGrant(leaderId, followerId)
    this.allows.set(key, { at: Date.now(), allow })
    return allow
  }
  /** IBKR is one session: it belongs to the user whose login the gateway runs on. */
  private async ibkrUser(): Promise<string | null> {
    if (Date.now() - this.ibkrOwner.at > 30_000) this.ibkrOwner = { at: Date.now(), userId: (await db.getActiveBrokerCredential('ibkr'))?.user_id ?? null }
    return canUseIbkr(this.ibkrOwner.userId) ? this.ibkrOwner.userId : null
  }

  /* ── prices ────────────────────────────────────────────────────────── */

  private wkey(link: Pick<CopyLinkRow, 'follower_id' | 'broker'>, symbol: string): string {
    return `${link.follower_id}|${link.broker}|${symbol}`
  }
  private quoteOf(l: Live, symbol: string): Quote | null {
    return this.watches.get(this.wkey(l.link, symbol))?.quote ?? null
  }
  private lastOf(l: Live, symbol: string): number | null {
    const q = this.quoteOf(l, symbol)
    return q?.last ?? (q?.bid != null && q.ask != null ? (q.bid + q.ask) / 2 : null)
  }
  /** Cash + the shares at the last price (the average cost stands in for a price not known yet). */
  private valueOf(l: Live): number {
    return l.book.cash + l.book.positions.reduce((a, p) => a + p.qty * (this.lastOf(l, p.symbol) ?? p.avg), 0)
  }
  /** The same, only when every share has a fresh price — what a stop-loss may act on. */
  private pricedValue(l: Live): number | null {
    let v = l.book.cash
    for (const p of l.book.positions) {
      const q = this.quoteOf(l, p.symbol)
      if (!q || q.last == null || Date.now() - q.at > T.quoteMaxAge) return null
      v += p.qty * q.last
    }
    return v
  }

  /** One quote subscription per stock per follower, for as long as a copy of theirs holds it. */
  private async syncWatches(): Promise<void> {
    if (this.syncing) return
    this.syncing = true
    try {
      const want = new Map<string, { user: string; broker: BrokerName; symbol: string }>()
      for (const l of this.live.values()) for (const p of l.book.positions) want.set(this.wkey(l.link, p.symbol), { user: l.link.follower_id, broker: l.link.broker, symbol: p.symbol })
      for (const [k, w] of this.watches) {
        // A subscription that went silent while the broker is up is taken again.
        const x = want.get(k)
        const silent = !!x && this.regular() && brokerOf(x.user, x.broker).connection === 'connected' && Date.now() - Math.max(w.quote?.at ?? 0, w.since) > 2 * T.quoteMaxAge
        if (x && !silent) continue
        w.off()
        this.watches.delete(k)
      }
      for (const [k, x] of want) {
        if (this.watches.has(k)) continue
        const bk = brokerOf(x.user, x.broker)
        if (bk.connection !== 'connected') continue
        try {
          const c = await bk.resolveContract({ symbol: x.symbol, secType: 'STK' })
          if (c.longName) this.stockNames.set(x.symbol, c.longName)
          const w: Watch = { quote: null, since: Date.now(), off: () => {} }
          this.watches.set(k, w)
          w.off = bk.watchQuote(c, (q) => (w.quote = q))
        } catch {
          /* the next pass tries again */
        }
      }
    } catch (e) {
      console.error('[copy] quotes:', e)
    } finally {
      this.syncing = false
    }
  }

  /* ── what a copy holds, for the rest of the app ────────────────────── */

  /** Shares held by this user's copies, per stock — a normal sell never touches them. */
  copyShares(userId: string, broker?: BrokerName): Map<string, number> {
    const out = new Map<string, number>()
    for (const l of this.live.values()) {
      if (l.link.follower_id !== userId || (broker && l.link.broker !== broker)) continue
      for (const p of l.book.positions) out.set(p.symbol, shares6((out.get(p.symbol) ?? 0) + p.qty))
    }
    return out
  }
  /** The same, once the running copies are read (a process that never started the engine reads them here). */
  async sharesOf(userId: string, broker?: BrokerName): Promise<Map<string, number>> {
    await this.load()
    return this.copyShares(userId, broker)
  }

  /** The follower's cash that no copy of theirs has set aside (null = the broker has not said yet). */
  private freeCash(userId: string, broker: BrokerName): number | null {
    const bk = brokerOf(userId, broker)
    const funds = bk.summary.availableFunds ?? bk.summary.buyingPower ?? bk.summary.totalCash
    if (bk.connection !== 'connected' || funds == null) return null
    let aside = 0
    for (const l of this.live.values()) if (l.link.follower_id === userId && l.link.broker === broker) aside += Math.max(0, l.book.cash)
    return cents(funds - aside)
  }

  /* ── ledger writes ─────────────────────────────────────────────────── */

  private async book(l: Live, r: Pick<CopyLedgerRow, 'kind'> & Partial<CopyLedgerRow>): Promise<boolean> {
    const ok = await cdb.addLedger({
      id: r.id ?? `cl_${nanoid(12)}`,
      copy_id: l.link.id,
      at: r.at ?? Date.now(),
      kind: r.kind,
      symbol: r.symbol ?? null,
      qty: r.qty ?? null,
      price: r.price ?? null,
      amount: r.amount ?? 0,
      ref: r.ref ?? null,
      detail: r.detail ?? null,
    })
    if (ok) await this.refresh(l.link.id, l.link)
    return ok
  }
  /** Shares leave the copy for the follower's own holdings — no cash moves; they count as taken out at their price. */
  private async release(l: Live, symbol: string, qty: number, why: string): Promise<void> {
    const price = this.lastOf(l, symbol) ?? l.book.positions.find((p) => p.symbol === symbol)?.avg ?? 0
    await this.book(l, { kind: 'release', symbol, qty, price, amount: 0, detail: why })
  }

  /* ── leader fills ──────────────────────────────────────────────────── */

  private async onExecution(name: BrokerName, e: ExecEvent, owner: string | null): Promise<void> {
    if (!(e.shares > 0 && e.price > 0)) return
    await this.load()
    const user = owner ?? (await this.ibkrUser())
    // Orders this app placed: is it a follower's copy order? Its fill belongs in that copy's ledger — and
    // it is never a leader's trade (copies do not cascade).
    if (name === 'robinhood' || e.clientId == null || e.clientId === CLIENT_ID) {
      let hit = this.byOrder.get(e.orderId) ?? null
      if (!hit) {
        const it = await cdb.intentByOrder(e.orderId)
        if (it) hit = { copyId: it.copy_id, intentId: it.id }
      }
      if (hit) {
        await this.enqueue(hit.copyId, () => this.onCopyFill(name, e, owner, hit!)).catch(() => {})
        return
      }
      if (String(brokerOf(user, name).liveOrder(e.orderId)?.order.orderRef ?? '').startsWith('lbc:')) return
    }
    if (!user) return
    if (![...this.live.values()].some((l) => l.link.leader_id === user && (l.link.status === 'active' || l.link.status === 'paused')) && !peers?.copied(user)) return
    if (name === 'ibkr' && !this.isStock(brokerOf(user, name), e)) return
    const order = name === 'robinhood' ? `rh:${e.orderId}` : `ib:${e.permId || e.orderId}`
    const key = `${user}|${order}`
    let w = this.windows.get(key)
    if (!w) {
      w = { leader: user, broker: name, order, symbol: String(e.symbol).toUpperCase(), side: e.side === 'BOT' ? 'buy' : 'sell', fills: [], first: Date.now(), timer: null }
      this.windows.set(key, w)
    }
    const f: LeaderFill = { id: execBase(e.execId), shares: e.shares, price: e.price, at: fillMs(e) }
    const i = w.fills.findIndex((x) => x.id === f.id)
    if (i >= 0) w.fills[i] = f // a corrected report replaces the first
    else w.fills.push(f)
    // Ten partial fills are one order here: wait for a moment of quiet (never long).
    if (w.timer) clearTimeout(w.timer)
    w.timer = setTimeout(() => void this.flush(key), Math.max(0, Math.min(T.window, w.first + T.windowMax - Date.now())))
  }

  /** Only stock trades are mirrored: an option or a currency deal at IBKR is not a share order. */
  private isStock(bk: BrokerClient, e: ExecEvent): boolean {
    const known = bk.liveOrder(e.orderId)?.contract?.secType ?? bk.positions.find((p) => p.conId != null && p.conId === e.conId)?.secType
    return known ? String(known) === 'STK' : /^[A-Z][A-Z0-9]{0,5}([ .][A-Z]{1,2})?$/.test(String(e.symbol).toUpperCase())
  }

  /** The window closed: what the leader's account looks like now becomes one signal, for every copy of them — here and on other servers. */
  private async flush(key: string): Promise<void> {
    const w = this.windows.get(key)
    if (!w) return
    this.windows.delete(key)
    if (w.timer) clearTimeout(w.timer)
    const bk = brokerOf(w.leader, w.broker)
    /** Net liquidation: a buy turns cash into shares at the fill price, so it reads the same just before and just after. */
    const equity = bk.summary.netLiquidation
    /** The leader's shares of the stock now — after these fills. */
    const after = bk.positions.filter((p) => p.symbol.toUpperCase() === w.symbol && p.secType === 'STK').reduce((a, p) => a + p.quantity, 0)
    const total = w.fills.reduce((a, f) => a + f.shares, 0)
    if (!(total > 0)) return
    let cost = w.fills.reduce((a, f) => a + f.shares * f.price, 0)
    const price = cost / total
    const sig: CopySignal = { order: w.order, fills: w.fills.map((f) => ({ id: f.id, shares: f.shares, at: f.at })), at: Math.max(...w.fills.map((f) => f.at)), symbol: w.symbol, side: w.side, price, ratio: null, fraction: 1, flat: false, cover: false, paper: bk.isPaper }
    if (w.side === 'sell') {
      // The fraction of their shares the leader sold. Selling past zero (a short) sells everything in a copy.
      const before = after + total
      sig.fraction = before > EPS ? Math.min(1, Math.max(0, total / before)) : 1
      sig.flat = after <= EPS
    } else {
      // A buy that covers a short is not a position being opened: only the part that ends up long counts.
      const before = after - total
      if (before < -EPS) {
        const long = Math.max(0, after)
        if (long <= EPS) sig.cover = true
        else cost *= Math.min(1, long / total)
      }
      sig.flat = before <= EPS
      // The share of their account the leader used (applied, in each copy, to that copy's own value).
      sig.ratio = equity != null && equity > 0 ? Math.min(1, cost / equity) : null
    }
    const targets = [...this.live.values()].filter((l) => l.link.leader_id === w.leader && (l.link.status === 'active' || l.link.status === 'paused'))
    await Promise.all([
      ...targets.map((l) => this.enqueue(l.link.id, () => this.mirror(l.link.id, sig)).catch(() => {})),
      // (whoever copies this person from another server gets the same signal, and nothing more)
      peers?.copied(w.leader) ? peers.publish(w.leader, sig, w.broker).catch((e) => console.warn('[copy] could not publish a signal:', e instanceof Error ? e.message : e)) : Promise.resolve(),
    ])
  }

  /** A link to another server went down, or came back: written into every running copy of that person, and said to its owner once. */
  async linkNote(leaderId: string, ref: string, text: string): Promise<void> {
    await this.load()
    const told = new Set<string>()
    for (const l of [...this.live.values()]) {
      if (l.link.leader_id !== leaderId) continue
      await this.enqueue(l.link.id, async () => {
        await this.book(l, { kind: 'note', ref, detail: text })
        this.changed(l.link)
      }).catch(() => {})
      if (told.has(l.link.follower_id)) continue
      told.add(l.link.follower_id)
      this.tell(l.link.follower_id, `Copy of ${await this.nameOf(leaderId)}: ${text}`)
    }
  }
  /** Does anyone here have a running copy of this person? */
  copiesOf(leaderId: string): number {
    return [...this.live.values()].filter((l) => l.link.leader_id === leaderId).length
  }

  /**
   * The person copied holds none of these stocks any more — their server says so, having looked at their
   * account, not at an order. A copy that still holds one of them missed the sale (a link that was down, a
   * server that was off, an order made elsewhere): it is sold here to match, so that nobody is left holding
   * what the other sold.
   */
  async onPeerFlat(leaderId: string, symbols: string[]): Promise<void> {
    await this.load()
    for (const l of [...this.live.values()]) {
      if (l.link.leader_id !== leaderId || (l.link.status !== 'active' && l.link.status !== 'paused')) continue
      await this.enqueue(l.link.id, async () => {
        for (const raw of symbols) {
          const symbol = symbolAt(l.link.broker, raw)
          if (sittingOf(l.link).includes(symbol)) await this.sit(l, symbol, false)
          const pos = l.book.positions.find((p) => p.symbol === symbol)
          if (!pos || pos.qty <= EPS) continue
          // (an order of this copy for it is under way, or it was bought a moment ago: the signal for that may still be travelling)
          if ((await cdb.openIntents(l.link.id)).some((i) => i.symbol === symbol)) continue
          const bought = [...l.rows].reverse().find((r) => r.kind === 'buy' && r.symbol === symbol)
          if (bought && Date.now() - bought.at < T.flatGrace) continue
          const last = this.lastOf(l, symbol) ?? pos.avg
          let qty = shares6(pos.qty)
          if (l.link.broker === 'ibkr') qty = Math.floor(qty + EPS)
          if (!(qty > 0)) continue
          // (once an hour at most for one stock: an order that failed is not hammered)
          const it = await this.plan(l, { leaderRef: `flat:${symbol}:${Math.floor(Date.now() / T.flatEvery)}`, symbol, side: 'sell', status: 'planned', qty, notional: cents(qty * last), refPrice: last })
          if (!it) continue
          await this.book(l, { kind: 'note', ref: `flat:${symbol}`, detail: `${await this.nameOf(leaderId)} holds no ${symbol} any more and that sale never reached this server: the copy’s ${symbol} is sold to match.` })
          await this.attempt(it.id)
        }
      }).catch(() => {})
    }
  }

  /** A signal that came from another server: for every running copy here of that person. */
  async onPeerSignal(leaderId: string, sig: CopySignal): Promise<void> {
    await this.load()
    const targets = [...this.live.values()].filter((l) => l.link.leader_id === leaderId && (l.link.status === 'active' || l.link.status === 'paused'))
    await Promise.all(targets.map((l) => this.enqueue(l.link.id, () => this.mirror(l.link.id, sig)).catch(() => {})))
  }

  private async mirror(copyId: string, sig: CopySignal): Promise<void> {
    const l = this.live.get(copyId)
    if (!l || (l.link.status !== 'active' && l.link.status !== 'paused')) return
    // Only what the leader did after this copy started (it starts on a whole second, the precision of a fill's time), each fill once.
    const mine: CopySignal['fills'] = []
    for (const f of sig.fills) if (f.at >= l.link.started_at && !(await cdb.execSeen(copyId, f.id))) mine.push(f)
    if (!mine.length) return
    const ids = mine.map((f) => f.id)
    // (the part of the order that counts for this copy: all of it, unless some fills came before it started or were dealt with already)
    const all = sig.fills.reduce((a, f) => a + f.shares, 0)
    const part = all > 0 ? Math.min(1, mine.reduce((a, f) => a + f.shares, 0) / all) : 1
    const price = sig.price
    const symbol = symbolAt(l.link.broker, sig.symbol)
    const leaderRef = `${sig.order}:${ids[0]}`
    // A trade in a paper account is practice: it never moves a follower's real money.
    const paper = sig.paper && !brokerOf(l.link.follower_id, l.link.broker).isPaper

    if (sig.side === 'sell') {
      if (paper) {
        await cdb.markExecs(copyId, ids)
        return
      }
      // The leader is out of it: a stock the follower had sold out by hand is free to be copied again.
      if (sig.flat && sittingOf(l.link).includes(symbol)) await this.sit(l, symbol, false)
      const f = sig.fraction * part
      await this.shrinkWaitingBuys(l, symbol, f)
      const open = await cdb.openIntents(copyId)
      const held = (l.book.positions.find((p) => p.symbol === symbol)?.qty ?? 0) - open.filter((i) => i.side === 'sell' && i.symbol === symbol).reduce((a, i) => a + Math.max(0, (i.qty ?? 0) - i.filled_qty), 0)
      let qty = held > EPS ? floorShares(f * held) : 0
      // What would be left is not worth an order of its own: it goes too.
      if (qty > 0 && (held - qty) * price < COPY_MIN_ORDER) qty = shares6(held)
      if (l.link.broker === 'ibkr') qty = Math.floor(qty + EPS)
      if (!(qty > 0)) {
        await cdb.markExecs(copyId, ids) // the copy holds none: nothing to do, and never looked at again
        return
      }
      const it = await this.plan(l, { leaderRef, symbol, side: 'sell', status: 'planned', qty, notional: cents(qty * price), refPrice: price }, ids)
      if (it) await this.attempt(it.id)
      return
    }

    // A buy that only covered a short opens nothing.
    if (sig.cover) {
      await cdb.markExecs(copyId, ids)
      return
    }
    let reason: string | null = null
    // A stock the follower sold out by hand: the leader adding to what they still hold is left alone — a
    // position they open anew (they held none before this buy) is a new trade, and is copied again.
    const sat = sittingOf(l.link).includes(symbol)
    if (sat && sig.flat) await this.sit(l, symbol, false)
    if (l.link.status === 'paused') reason = 'paused'
    else if (sat && !sig.flat) reason = SAT_OUT
    else if (!(await this.leaderAllows(l.link.leader_id, l.link.follower_id))) reason = LEADER_OFF
    else if (paper) reason = LEADER_PAPER
    else if (this.now() > copyBuyDeadline(Math.max(...mine.map((f) => f.at)))) reason = 'too late' // learned of long after it happened (a restart, a link that was down)
    else if (sig.ratio == null) reason = 'the leader’s account value is not known'
    if (reason) {
      if (reason === LEADER_OFF) await this.daily(l, 'leader-off', `${await this.nameOf(l.link.leader_id)} took back the invitation to copy them: new buys are no longer copied. Sales are still mirrored; you can stop the copy at any time.`)
      if (reason === LEADER_PAPER) await this.daily(l, 'leader-paper', `${await this.nameOf(l.link.leader_id)} is trading in a paper (practice) account: those trades are not copied into your real account.`)
      await this.plan(l, { leaderRef, symbol, side: 'buy', status: 'skipped', reason, refPrice: price }, ids)
      return
    }
    // The share of their account the leader used, applied to this copy's own value.
    const wanted = cents(sig.ratio! * part * this.valueOf(l))
    if (wanted < COPY_MIN_ORDER) {
      await this.plan(l, { leaderRef, symbol, side: 'buy', status: 'skipped', reason: 'too small', notional: wanted, refPrice: price }, ids)
      return
    }
    const it = await this.plan(l, { leaderRef, symbol, side: 'buy', status: 'planned', notional: wanted, refPrice: price }, ids)
    if (it) await this.attempt(it.id)
  }

  /** Leave a stock alone in this copy (the follower sold it out by hand), or take it up again. */
  private async sit(l: Live, symbol: string, on: boolean): Promise<void> {
    const now = sittingOf(l.link)
    if (now.includes(symbol) === on) return
    await cdb.updateLink(l.link.id, { sitting: JSON.stringify(on ? [...now, symbol] : now.filter((s) => s !== symbol)) })
    await this.refresh(l.link.id)
    this.changed(l.link)
  }
  /** Does the leader hold this stock now? null = their broker is not there to say. */
  private leaderHolds(leaderId: string, symbol: string): boolean | null {
    const bare = (s: string) => s.toUpperCase().replace(/[\s.]/g, '')
    let known = false
    let qty = 0
    for (const b of connectedBrokers(leaderId)) {
      const bk = brokerOf(leaderId, b)
      if (bk.connection !== 'connected') continue
      known = true
      qty += bk.positions.filter((p) => p.secType === 'STK' && bare(p.symbol) === bare(symbol)).reduce((a, p) => a + p.quantity, 0)
    }
    return known ? qty > EPS : null
  }

  /** The leader sold before a waiting buy went out: the buy shrinks by the same fraction. */
  private async shrinkWaitingBuys(l: Live, symbol: string, f: number): Promise<void> {
    for (const it of await cdb.openIntents(l.link.id)) {
      if (it.side !== 'buy' || it.symbol !== symbol || it.status === 'sent') continue
      const left = cents((it.notional ?? 0) * (1 - f))
      if (left < COPY_MIN_ORDER) await this.close(l.link, it, 'skipped', 'the leader sold it again before your order went out')
      else await cdb.updateIntent(it.id, { notional: left })
    }
  }

  /* ── intents ───────────────────────────────────────────────────────── */

  /** Record an order to be made (with the leader fills it answers). null = already there. */
  private async plan(
    l: Live,
    p: { id?: string; leaderRef: string; symbol: string; side: 'buy' | 'sell'; status: CopyIntentStatus; reason?: string | null; notional?: number | null; qty?: number | null; refPrice?: number | null },
    execIds: string[] = [],
  ): Promise<CopyIntentRow | null> {
    const now = Date.now()
    const row: CopyIntentRow = {
      id: p.id ?? `ci_${nanoid(12)}`,
      copy_id: l.link.id,
      leader_ref: p.leaderRef,
      symbol: p.symbol,
      side: p.side,
      status: p.status,
      reason: p.reason ?? null,
      detail: null,
      notional: p.notional ?? null,
      qty: p.qty ?? null,
      ref_price: p.refPrice ?? null,
      order_id: null,
      filled_qty: 0,
      avg_price: null,
      created_at: now,
      updated_at: now,
    }
    if (!(await cdb.createIntent(row, execIds))) return null
    this.changed(l.link)
    if (row.status === 'skipped') await this.say(l.link, row)
    return row
  }

  /** An order reached its end (skipped, failed, rehearsed, filled, partly filled). */
  private async close(link: CopyLinkRow, it: CopyIntentRow, status: CopyIntentStatus, reason: string | null, patch: Partial<CopyIntentRow> = {}): Promise<void> {
    await cdb.updateIntent(it.id, { status, reason, ...patch })
    Object.assign(it, { status, reason, ...patch })
    if (it.order_id != null && status !== 'sent') this.byOrder.delete(it.order_id)
    this.changed(link)
    await this.say(link, it)
  }
  /** An order that waits (for the open, the broker, a price). */
  private async hold(link: CopyLinkRow, it: CopyIntentRow, status: 'planned' | 'queued', reason: string): Promise<void> {
    if (it.status === status && it.reason === reason) return
    await cdb.updateIntent(it.id, { status, reason })
    Object.assign(it, { status, reason })
    this.changed(link)
  }

  /** A short message to the follower for a copied trade, a skip or a failure. */
  private async say(link: CopyLinkRow, it: CopyIntentRow): Promise<void> {
    if (!['skipped', 'failed', 'filled', 'partial'].includes(it.status)) return
    // A pause or a stop is the follower's own doing; a missing broker and a leader who switched off are said once a day — not once per fill.
    if (it.status === 'skipped' && QUIET.has(it.reason ?? '')) return
    this.tell(link.follower_id, `Copy of ${await this.nameOf(link.leader_id)}: ${intentText(it)}`)
  }

  /** Something that would otherwise be said on every fill: once a day, on Telegram and in the copy's log. */
  private async daily(l: Live, ref: string, text: string): Promise<void> {
    const last = await cdb.lastNote(l.link.id, ref)
    if (last && Date.now() - last.at < 24 * 3600_000) return
    await this.book(l, { kind: 'note', ref, detail: text })
    this.changed(l.link)
    this.tell(l.link.follower_id, `Copy of ${await this.nameOf(l.link.leader_id)}: ${text}`)
  }
  /** The follower's broker is not there. */
  private noBroker(l: Live): Promise<void> {
    return this.daily(l, 'no-broker', `${BROKER_LABEL[l.link.broker]} is not connected, so trades cannot be copied. Connect it in Settings.`)
  }

  /**
   * Send a planned / waiting order — or decide that it is not sent. Everything is read again here: the
   * copy's cash and shares, the follower's limits, their broker's price.
   */
  private async attempt(id: string): Promise<void> {
    const it = await cdb.getIntent(id)
    if (!it || (it.status !== 'planned' && it.status !== 'queued')) return
    const l = this.live.get(it.copy_id)
    if (!l) {
      const link = await cdb.getLink(it.copy_id)
      if (link) await this.close(link, it, 'skipped', 'the copy was stopped')
      else await cdb.updateIntent(it.id, { status: 'skipped', reason: 'the copy is gone' }) // its rows were removed: never looked at again
      return
    }
    const link = l.link
    const buy = it.side === 'buy'
    const waited = it.status === 'queued'
    if (buy && link.status !== 'active') return this.close(link, it, 'skipped', link.status === 'paused' ? 'paused' : 'the copy was stopped')
    // A buy is a signal with a short life: planned, a quarter of an hour; waiting for the open, a quarter of an hour past it.
    if (buy && it.status === 'planned' && Date.now() - it.created_at > T.plannedMax) return this.close(link, it, 'skipped', 'too late')
    if (buy && waited && this.now() > copyBuyDeadline(it.created_at)) return this.close(link, it, 'skipped', 'too late')
    const bk = brokerOf(link.follower_id, link.broker)
    if (bk.connection !== 'connected') {
      await this.noBroker(l)
      // A buy that cannot be sent is let go; a sale waits for the broker — it always goes out.
      return buy ? this.close(link, it, 'skipped', 'broker not connected') : this.hold(link, it, 'queued', 'broker not connected')
    }
    const blocked = bk.tradingBlockedReason
    if (blocked) return buy ? this.close(link, it, 'skipped', blocked) : this.hold(link, it, 'queued', blocked)
    if (!this.regular()) return this.hold(link, it, 'queued', 'market closed')
    const open = (await cdb.openIntents(link.id)).filter((x) => x.id !== it.id && x.status === 'sent')
    const whole = link.broker === 'ibkr' // IBKR's API takes whole shares only

    if (!buy) {
      const held = l.book.positions.find((p) => p.symbol === it.symbol)?.qty ?? 0
      const going = open.filter((x) => x.side === 'sell' && x.symbol === it.symbol).reduce((a, x) => a + Math.max(0, (x.qty ?? 0) - x.filled_qty), 0)
      if (bk.summary.account == null) return this.hold(link, it, waited ? 'queued' : 'planned', 'waiting for the account')
      // Never more than the copy holds — and never shares that are not really there, that a worker holds, or that are another copy's.
      const inAccount = bk.positions.filter((p) => p.symbol.toUpperCase() === it.symbol && p.secType === 'STK').reduce((a, p) => a + p.quantity, 0)
      const withWorkers = workers.activeWorkers().filter((x) => x.userId === link.follower_id && x.broker === link.broker && x.symbol === it.symbol && x.side === 'long').reduce((a, x) => a + x.open, 0)
      const withOthers = (this.copyShares(link.follower_id, link.broker).get(it.symbol) ?? 0) - held
      let qty = Math.min(it.qty ?? 0, held - going, Math.max(0, inAccount - withWorkers - withOthers))
      qty = whole ? Math.floor(qty + EPS) : floorShares(qty)
      if (!(qty > 0)) return this.close(link, it, 'skipped', held - going > EPS ? 'the shares are not in your account' : 'the copy holds none')
      const what = `sell ${qtyText(qty)} ${it.symbol} at market`
      if (!(await this.isLive())) return this.close(link, it, 'rehearsed', 'rehearsal — nothing was sent', { qty, detail: `would have sent: ${what}` })
      const c = await this.contract(bk, it.symbol)
      if (!c) return this.hold(link, it, waited ? 'queued' : 'planned', 'waiting for the broker')
      return this.transmit(l, it, bk, c, qty, {})
    }

    const s = l.settings
    const reserved = open.filter((x) => x.side === 'buy').reduce((a, x) => a + Math.max(0, (x.notional ?? 0) - x.filled_qty * (x.avg_price ?? 0)), 0)
    const free = l.book.cash - reserved
    if (free < COPY_MIN_ORDER) return this.close(link, it, 'skipped', 'no cash left in the copy')
    // No single stock above the follower's limit: what the copy holds of it, and what is already on its way.
    const value = this.valueOf(l)
    const pos = l.book.positions.find((p) => p.symbol === it.symbol)
    const has = (pos ? pos.qty * (this.lastOf(l, it.symbol) ?? pos.avg) : 0) + open.filter((x) => x.side === 'buy' && x.symbol === it.symbol).reduce((a, x) => a + Math.max(0, (x.notional ?? 0) - x.filled_qty * (x.avg_price ?? 0)), 0)
    const room = (value * s.maxPositionPct) / 100 - has
    if (room < COPY_MIN_ORDER) return this.close(link, it, 'skipped', `position limit reached (${s.maxPositionPct}% of the copy)`)
    const funds = bk.summary.availableFunds ?? bk.summary.buyingPower ?? bk.summary.totalCash
    if (funds == null) return this.hold(link, it, waited ? 'queued' : 'planned', 'waiting for the account')
    const budget = Math.min(it.notional ?? 0, room, free / (1 + CASH_CUSHION), funds / (1 + CASH_CUSHION))
    if (budget < COPY_MIN_ORDER) return this.close(link, it, 'skipped', funds < COPY_MIN_ORDER ? 'not enough cash in your account' : 'too small')
    // Never chase: the follower's own price, now, against what the leader paid.
    const c = await this.contract(bk, it.symbol)
    const q = c ? await this.quoteNow(bk, link.broker, c) : null
    const ask = q?.ask ?? q?.last ?? null
    if (!c || !q || ask == null || !(ask > 0) || Date.now() - q.at > T.quoteMaxAge) return this.hold(link, it, waited ? 'queued' : 'planned', 'no live price yet')
    if (q.halted) return this.hold(link, it, waited ? 'queued' : 'planned', 'trading is halted')
    const ref = it.ref_price ?? ask
    if (s.slippagePct != null && ask > ref * (1 + s.slippagePct / 100) + EPS)
      return this.close(link, it, 'skipped', waited ? 'price moved' : 'price ran away', { detail: `${px(ask)} now against the leader’s ${px(ref)} — more than your ${s.slippagePct}% limit` })
    const qty = whole ? Math.floor(budget / ask + EPS) : floorShares(budget / ask)
    const notional = cents(qty * ask)
    if (!(qty > 0) || notional < COPY_MIN_ORDER) return this.close(link, it, 'skipped', whole ? 'too small (IBKR takes whole shares only)' : 'too small')
    const what = `buy ${qtyText(qty)} ${it.symbol} at market (about ${usd(notional)})`
    if (!(await this.isLive())) return this.close(link, it, 'rehearsed', 'rehearsal — nothing was sent', { qty, notional, detail: `would have sent: ${what}` })
    return this.transmit(l, it, bk, c, qty, { notional })
  }

  /**
   * The follower's price, now. Robinhood's quotes are polled, so the answer is a read made AFTER the
   * question — never one from before the leader's fill; IBKR streams, its latest tick is the price.
   */
  private quoteNow(bk: BrokerClient, broker: BrokerName, c: ResolvedContract): Promise<Quote | null> {
    if (broker !== 'robinhood') return bk.snapshotQuote(c, T.quoteWait).catch(() => null)
    return new Promise((resolve) => {
      const since = Date.now()
      let off: () => void = () => {}
      const t = setTimeout(() => {
        off()
        resolve(null)
      }, T.quoteWait)
      off = bk.watchQuote(c, (q) => {
        if (q.at < since || (q.ask == null && q.last == null)) return
        clearTimeout(t)
        queueMicrotask(() => off())
        resolve(q)
      })
    })
  }

  private async contract(bk: BrokerClient, symbol: string): Promise<ResolvedContract | null> {
    try {
      const c = await bk.resolveContract({ symbol, secType: 'STK' })
      if (c.longName) this.stockNames.set(symbol, c.longName)
      return c
    } catch {
      return null
    }
  }

  /** A market day order at the follower's own broker. The order is on record before it is sent. */
  private async transmit(l: Live, it: CopyIntentRow, bk: BrokerClient, c: ResolvedContract, qty: number, patch: Partial<CopyIntentRow>): Promise<void> {
    let orderId: number
    try {
      orderId = await bk.allocateOrderIds(1)
    } catch (e) {
      return this.hold(l.link, it, it.status === 'queued' ? 'queued' : 'planned', msg(e).slice(0, 200))
    }
    await cdb.updateIntent(it.id, { status: 'sent', reason: null, order_id: orderId, qty, ...patch })
    Object.assign(it, { status: 'sent', reason: null, order_id: orderId, qty, ...patch })
    this.byOrder.set(orderId, { copyId: l.link.id, intentId: it.id })
    const order: Order = {
      action: it.side === 'buy' ? OrderAction.BUY : OrderAction.SELL,
      orderType: OrderType.MKT,
      totalQuantity: qty,
      tif: 'DAY' as TimeInForce,
      transmit: true,
      account: bk.primaryAccount ?? undefined,
      orderRef: `lbc:${l.link.id}:${it.id}`,
    }
    try {
      bk.submit(orderId, contractFor(c), order)
      this.changed(l.link)
    } catch (e) {
      await this.close(l.link, it, 'failed', `the order was not sent (${msg(e).slice(0, 200)})`)
    }
  }

  /* ── the follower's own fills ──────────────────────────────────────── */

  private async onCopyFill(name: BrokerName, e: ExecEvent, owner: string | null, hit: { copyId: string; intentId: string }): Promise<void> {
    const it = await cdb.getIntent(hit.intentId)
    const link = this.live.get(hit.copyId)?.link ?? (await cdb.getLink(hit.copyId))
    if (!it || !link || link.broker !== name) return
    // The fill of another user's order is never booked here.
    if (owner != null ? owner !== link.follower_id : !canUseIbkr(link.follower_id)) return
    const base = execBase(e.execId)
    const buy = e.side === 'BOT'
    const gross = cents(e.shares * e.price)
    const fee = this.fees.get(base)?.fee ?? 0
    const fresh = await cdb.addLedger({
      id: `f:${link.id}:${base}`,
      copy_id: link.id,
      at: fillMs(e),
      kind: buy ? 'buy' : 'sell',
      symbol: it.symbol,
      qty: e.shares,
      price: e.price,
      amount: buy ? -(gross + fee) : gross - fee,
      ref: base,
      detail: it.id,
    })
    if (!fresh) return // this fill is already in the book (a replay)
    const filled = shares6(it.filled_qty + e.shares)
    const avg = ((it.avg_price ?? 0) * it.filled_qty + e.price * e.shares) / filled
    const done = filled >= (it.qty ?? 0) - 1e-6
    const status: CopyIntentStatus = done ? 'filled' : it.status === 'sent' ? 'sent' : 'partial'
    await cdb.updateIntent(it.id, { filled_qty: filled, avg_price: avg, status, reason: done ? null : it.reason })
    Object.assign(it, { filled_qty: filled, avg_price: avg, status, reason: done ? null : it.reason })
    const l = await this.refresh(link.id)
    if (!l) await this.closeOut(link.id) // a fill that arrived after the copy ended: its shares and cash are the follower's own
    else if (l.book.cash < -0.004) await this.book(l, { kind: 'note', ref: 'cash', detail: `The fill cost more than the copy had: its cash is ${usd(l.book.cash)}. No buy goes out until money is added or something is sold.` })
    if (done) {
      this.byOrder.delete(e.orderId)
      await this.say(link, it)
    }
    this.changed(link)
    void this.syncWatches()
  }

  /**
   * A fill's fees are part of its cash effect. Robinhood sends them with the fill, so they are noted at
   * once and the fill is booked with them; IBKR's commission report comes after the fill and is added
   * to the line already written.
   */
  private onCommission(c: { execId: string; commission: number | null }): void {
    if (c.commission == null || !(c.commission > 0)) return
    const base = execBase(c.execId)
    const fee = cents(c.commission)
    this.fees.set(base, { fee, at: Date.now() })
    for (const [k, v] of this.fees) if (Date.now() - v.at > 120_000 || this.fees.size > 1_000) this.fees.delete(k)
    this.serial(async () => {
      for (const r of await cdb.ledgerByRef(base)) {
        const gross = cents((r.qty ?? 0) * (r.price ?? 0))
        const amount = r.kind === 'buy' ? -(gross + fee) : gross - fee
        if (Math.abs(r.amount - amount) < 0.005) continue // booked with the fill
        await this.enqueue(r.copy_id, async () => {
          await cdb.setLedgerAmount(r.id, amount)
          const link = (await this.refresh(r.copy_id))?.link ?? (await cdb.getLink(r.copy_id))
          if (link?.status === 'stopped') await this.closeOut(link.id)
          if (link) this.changed(link)
        }).catch(() => {})
      }
    })
  }

  /** An order ended at a broker: a leader's (its fills are all in), or a follower's copy order. */
  private onLiveOrder(name: BrokerName, lo: LiveOrder, owner: string | null): void {
    if (!FINAL_STATUSES.has(lo.status)) return
    // A leader's order is complete: no need to wait out the window — the follower's price is freshest now.
    // (Robinhood only: its book moves the position with the fill; IBKR's position report trails its fills.)
    if (name === 'robinhood' && owner && T.finalFlush && [...this.live.values()].some((l) => l.link.leader_id === owner)) {
      const key = `${owner}|rh:${lo.orderId}`
      this.serial(async () => void this.flush(key)) // after the fills that came before this event
    }
    const hit = this.byOrder.get(lo.orderId)
    if (!hit || (name === 'ibkr' && lo.clientId != null && lo.clientId !== CLIENT_ID)) return
    this.serial(() => this.enqueue(hit.copyId, () => this.settle(hit.intentId, lo, false)))
  }

  /** Close an order that is over at the broker with what really filled. */
  private async settle(intentId: string, lo: LiveOrder | null, force: boolean): Promise<void> {
    const it = await cdb.getIntent(intentId)
    if (!it || it.status !== 'sent') return
    // Its last fills are still on their way: the next pass settles it.
    if (!force && lo && lo.filled > it.filled_qty + 1e-6) return
    const link = this.live.get(it.copy_id)?.link ?? (await cdb.getLink(it.copy_id))
    if (!link) return
    if (it.filled_qty >= (it.qty ?? 0) - 1e-6) return this.close(link, it, 'filled', null)
    if (it.filled_qty > 0) return this.close(link, it, 'partial', 'the order ended before all of it filled')
    const why = lo?.lastError?.message.replace(/^Order rejected - reason:\s*/i, '') ?? (lo ? `the order was ${lo.status.toLowerCase()} at the broker` : 'the order was not found at the broker')
    return this.close(link, it, 'failed', why.slice(0, 240))
  }

  /** A broker session is (back) up: fills that happened meanwhile are asked for again — each is taken once. */
  private async onConnected(name: BrokerName, owner: string | null): Promise<void> {
    try {
      await this.load()
      const user = owner ?? (await this.ibkrUser())
      if (!user) return
      const leads = [...this.live.values()].some((l) => l.link.leader_id === user)
      const follows = [...this.live.values()].some((l) => l.link.follower_id === user && l.link.broker === name)
      if (leads || follows) await brokerOf(user, name).replayExecutions()
    } catch {
      /* the next connect asks again */
    }
  }

  /* ── the clock pass ────────────────────────────────────────────────── */

  private async tick(): Promise<void> {
    if (this.ticking) return
    this.ticking = true
    try {
      await this.load()
      await this.resync()
      const open = this.regular()
      // 1. Orders that wait: for the open (a buy is priced again, a sale always goes), the broker, a price.
      const jobs: Promise<void>[] = []
      for (const it of await cdb.intentsByStatus(['planned', 'queued'])) {
        if (it.status === 'queued' && it.reason === 'market closed' && !open) continue
        jobs.push(this.enqueue(it.copy_id, () => this.attempt(it.id)).catch(() => {}))
      }
      await Promise.all(jobs)
      // 2. Orders at the broker whose end was not seen (a restart, an event that never came).
      for (const it of await cdb.intentsByStatus(['sent'])) {
        const link = this.live.get(it.copy_id)?.link ?? (await cdb.getLink(it.copy_id))
        if (!link) {
          await cdb.updateIntent(it.id, { status: 'failed', reason: 'the copy is gone' })
          continue
        }
        const bk = brokerOf(link.follower_id, link.broker)
        if (bk.connection !== 'connected') continue
        const lo = it.order_id != null ? bk.liveOrder(it.order_id) : null
        if ((lo && !FINAL_STATUSES.has(lo.status)) || Date.now() - it.updated_at < T.settleGrace) continue
        await this.enqueue(link.id, () => this.settle(it.id, lo, true)).catch(() => {})
      }
      // 3. The safety net: a copy that lost the share of its money the follower set stops.
      if (open)
        for (const l of [...this.live.values()]) {
          const at = l.settings.stopAtPct
          if (at == null || (l.link.status !== 'active' && l.link.status !== 'paused') || !l.book.positions.length || !(l.book.putIn > 0)) continue
          const value = this.pricedValue(l)
          if (value == null || value > l.book.putIn * (1 - at / 100) + EPS) continue
          await this.enqueue(l.link.id, () => this.stopNow(l.link.id, l.settings.onStop, 'stop-loss', `its value ${usd(value)} is ${at}% or more below the ${usd(l.book.putIn)} put in`)).catch(() => {})
        }
      // 4. Copies that are selling out.
      for (const l of [...this.live.values()]) if (l.link.status === 'stopping') await this.enqueue(l.link.id, () => this.progressStop(l.link.id)).catch(() => {})
      await this.syncWatches()
      await this.snapshots()
    } catch (e) {
      console.error('[copy] tick:', e)
    } finally {
      this.ticking = false
    }
  }
  /** Test hook: close every open window of leader fills now. */
  async __flush(): Promise<void> {
    await this.chain
    await Promise.all([...this.windows.keys()].map((k) => this.flush(k)))
  }
  /** Test hook: one clock pass now. */
  async __tick(): Promise<void> {
    for (let i = 0; i < 200 && this.ticking; i++) await new Promise((r) => setTimeout(r, 5))
    await this.tick()
  }

  /* ── stopping ──────────────────────────────────────────────────────── */

  /** Stop a copy (inside its queue): nothing new goes out; its shares are sold, or become the follower's own. */
  private async stopNow(copyId: string, mode: CopyStopMode, reason: string, why?: string): Promise<void> {
    const l = this.live.get(copyId)
    if (!l) return
    const first = l.link.status !== 'stopping'
    for (const it of await cdb.openIntents(copyId)) {
      const goes = it.side === 'sell' && mode === 'sell' // a sale already on its way is part of selling out
      if (goes) continue
      if (it.status === 'sent') {
        try {
          if (it.order_id != null) brokerOf(l.link.follower_id, l.link.broker).cancel(it.order_id)
        } catch {
          /* it fills or ends on its own; its fill is still booked */
        }
      } else await this.close(l.link, it, 'skipped', 'the copy was stopped')
    }
    if (first) this.tell(l.link.follower_id, `Copy of ${await this.nameOf(l.link.leader_id)} is stopping (${reason})${why ? `: ${why}` : ''}. ${mode === 'sell' ? 'Its shares are being sold.' : 'Its shares stay in your account as your own.'}`)
    if (mode === 'keep') {
      for (const p of [...l.book.positions]) await this.release(l, p.symbol, p.qty, 'kept as your own shares')
      return this.finishStop(copyId, reason)
    }
    await cdb.updateLink(copyId, { status: 'stopping', stop_reason: reason })
    await this.refresh(copyId)
    this.changed(l.link)
    await this.progressStop(copyId)
  }

  /** Sell what a stopping copy still holds; when nothing is left and nothing is on its way, it is over. */
  private async progressStop(copyId: string): Promise<void> {
    const l = this.live.get(copyId)
    if (!l || l.link.status !== 'stopping') return
    const open = await cdb.openIntents(copyId)
    const liveNow = await this.isLive()
    for (const p of [...l.book.positions]) {
      if (open.some((i) => i.side === 'sell' && i.symbol === p.symbol)) continue
      if (!liveNow) {
        await this.release(l, p.symbol, p.qty, 'rehearsal: nothing was sold — the shares stay in your account')
        continue
      }
      const tries = await cdb.intentsLike(copyId, `stop:${p.symbol}:`)
      const last = tries[tries.length - 1]
      if (last && Date.now() - last.updated_at < T.stopRetry) continue
      if (tries.length >= STOP_TRIES) {
        await this.release(l, p.symbol, p.qty, `could not be sold (${last?.reason ?? 'no reason given'}) — the shares stay in your account`)
        this.tell(l.link.follower_id, `Copy of ${await this.nameOf(l.link.leader_id)}: ${qtyText(p.qty)} ${p.symbol} could not be sold (${last?.reason ?? 'no reason given'}). The shares stay in your account as your own.`)
        continue
      }
      const it = await this.plan(l, { leaderRef: `stop:${p.symbol}:${tries.length + 1}`, symbol: p.symbol, side: 'sell', status: 'planned', qty: p.qty, refPrice: this.lastOf(l, p.symbol) })
      if (it) await this.attempt(it.id)
    }
    if (l.book.positions.length || (await cdb.openIntents(copyId)).length) return
    // The fees of its last fill may still be on their way (IBKR reports them after the fill): the copy closes once they can be in.
    const lastTrade = [...l.rows].reverse().find((r) => r.kind === 'buy' || r.kind === 'sell')
    if (lastTrade && Date.now() - lastTrade.at < T.settleGrace) return
    await this.finishStop(copyId, l.link.stop_reason ?? 'stopped')
  }

  private async finishStop(copyId: string, reason: string): Promise<void> {
    const link = this.live.get(copyId)?.link ?? (await cdb.getLink(copyId))
    if (!link) return
    const back = await this.closeOut(copyId)
    await cdb.updateLink(copyId, { status: 'stopped', stopped_at: Date.now(), stop_reason: reason })
    this.live.delete(copyId)
    this.changed(link)
    this.tell(link.follower_id, `Copy of ${await this.nameOf(link.leader_id)} is closed (${reason}). ${back > 0 ? `${usd(back)} is no longer set aside — it is your own cash again.` : 'Nothing is set aside any more.'}`)
    void this.syncWatches()
  }

  /** A copy that is over holds nothing: leftover shares are the follower's own, and its cash is no longer set aside. */
  private async closeOut(copyId: string): Promise<number> {
    const book = foldLedger(await cdb.listLedger(copyId))
    const at = Date.now()
    const row = (r: Pick<CopyLedgerRow, 'kind'> & Partial<CopyLedgerRow>) =>
      cdb.addLedger({ id: `cl_${nanoid(12)}`, copy_id: copyId, at, kind: r.kind, symbol: r.symbol ?? null, qty: r.qty ?? null, price: r.price ?? null, amount: r.amount ?? 0, ref: 'close', detail: r.detail ?? null })
    for (const p of book.positions) await row({ kind: 'release', symbol: p.symbol, qty: p.qty, price: p.avg, detail: 'kept as your own shares' })
    if (book.cash > 0.004) await row({ kind: 'withdraw', amount: -book.cash, detail: 'no longer set aside' })
    else if (book.cash < -0.004) await row({ kind: 'deposit', amount: -book.cash, detail: 'covered from your own cash' })
    return Math.max(0, book.cash)
  }

  /* ── what the follower does ────────────────────────────────────────── */

  private mine(userId: string, id: string): Live | null {
    const l = this.live.get(id)
    return l && l.link.follower_id === userId ? l : null
  }

  /**
   * Start copying. The follower switches it on themselves: the leader must allow copying and have
   * invited them (an admin may copy anyone who allows it), the money must really be free in the
   * follower's own account, and the consent text must be accepted in its current version.
   */
  async startCopy(followerId: string, leaderId: string, amount: number, settings: unknown, consentVersion: string | null | undefined, asked?: BrokerName | null): Promise<CopyResult<{ copy: CopyView }>> {
    await this.load()
    // (the person copied is a user here, or — 'peer:…' — someone on another server this follower is linked to)
    const [follower, leader] = await Promise.all([db.getUserById(followerId), isPeer(leaderId) ? null : db.getUserById(leaderId)])
    if (!follower || (!isPeer(leaderId) && !leader) || followerId === leaderId) return fail(404, 'There is nobody to copy under that name')
    // Being copied is the leader's own decision, made for this person: without their invitation nobody copies them.
    if (isPeer(leaderId) ? !(await peers?.linked(leaderId, followerId)) : !(await cdb.hasGrant(leaderId, followerId))) return fail(403, 'This person has not invited you to copy them')
    this.allows.delete(`${leaderId}>${followerId}`)
    if (consentVersion !== COPY_CONSENT_VERSION) return fail(400, 'Read and accept the current terms first')
    const parsed = CopySettingsSchema.safeParse({ ...DEFAULT_COPY_SETTINGS, ...(settings && typeof settings === 'object' ? settings : {}) })
    if (!parsed.success) return fail(400, parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '))
    if ([...this.live.values()].some((l) => l.link.follower_id === followerId && l.link.leader_id === leaderId)) return fail(409, 'You are already copying this person')
    amount = cents(Number(amount))
    if (!Number.isFinite(amount) || amount < COPY_MIN_START) return fail(400, `A copy starts with at least ${usd(COPY_MIN_START)}: with less, their smaller trades would come out under ${usd(COPY_MIN_ORDER)} here, which a broker does not take`)
    // The copy trades in the follower's OWN account: Robinhood for everyone, IBKR only for the admin who has it.
    const up = connectedBrokers(followerId)
    if (asked && !up.includes(asked)) return fail(409, `${BROKER_LABEL[asked] ?? asked} is not connected`)
    const broker = asked ?? (up.includes('robinhood') ? 'robinhood' : up[0])
    if (!broker) return fail(409, `Connect ${canUseIbkr(followerId) ? 'Robinhood or IBKR' : 'Robinhood'} first — a copy trades in your own account`)
    const blocked = brokerOf(followerId, broker).tradingBlockedReason
    if (blocked) return fail(409, blocked)
    const free = this.freeCash(followerId, broker)
    if (free == null) return fail(409, 'Your available cash is not known yet — try again in a moment')
    if (amount > free + EPS) return fail(400, `You have ${usd(Math.max(0, free))} free to set aside (your available cash, less what your other copies hold)`)
    const now = Date.now()
    const link: CopyLinkRow = {
      id: `cp_${nanoid(12)}`,
      follower_id: followerId,
      leader_id: leaderId,
      status: 'active',
      broker,
      settings: JSON.stringify(parsed.data),
      consent_version: consentVersion,
      consent_at: now,
      // The next whole second: a fill's own time is known to the second, and only fills AFTER the start count.
      started_at: Math.ceil(now / 1000) * 1000,
      stopped_at: null,
      stop_reason: null,
      created_at: now,
      updated_at: now,
    }
    if (!(await cdb.insertLink(link))) return fail(409, 'You are already copying this person')
    await cdb.addLedger({ id: `cl_${nanoid(12)}`, copy_id: link.id, at: now, kind: 'deposit', symbol: null, qty: null, price: null, amount, ref: 'start', detail: null })
    const l = (await this.refresh(link.id, link))!
    this.changed(link)
    return { ok: true, copy: await this.viewOf(l.link, l.rows) }
  }

  /** Add money to a copy: it must be free in the follower's own account. */
  async deposit(userId: string, id: string, amount: number): Promise<CopyResult<{ copy: CopyView }>> {
    await this.load()
    if (!this.mine(userId, id)) return fail(404, 'Copy not found')
    return this.enqueue(id, async () => {
      const l = this.mine(userId, id)
      if (!l || (l.link.status !== 'active' && l.link.status !== 'paused')) return fail(409, 'This copy is stopping — nothing can be added')
      amount = cents(Number(amount))
      if (!Number.isFinite(amount) || amount < COPY_MIN_AMOUNT) return fail(400, `The least you can add is ${usd(COPY_MIN_AMOUNT)}`)
      const free = this.freeCash(userId, l.link.broker)
      if (free == null) return fail(409, 'Your available cash is not known yet — try again in a moment')
      if (amount > free + EPS) return fail(400, `You have ${usd(Math.max(0, free))} free to add (your available cash, less what your copies hold)`)
      await this.book(l, { kind: 'deposit', amount })
      this.changed(l.link)
      return { ok: true as const, copy: await this.viewOf(l.link, l.rows) }
    })
  }

  /** Take money out: only the copy's free cash (not what a buy on its way will use). */
  async withdraw(userId: string, id: string, amount: number): Promise<CopyResult<{ copy: CopyView }>> {
    await this.load()
    if (!this.mine(userId, id)) return fail(404, 'Copy not found')
    return this.enqueue(id, async () => {
      const l = this.mine(userId, id)
      if (!l || (l.link.status !== 'active' && l.link.status !== 'paused')) return fail(409, 'This copy is stopping — its cash comes back when it is closed')
      amount = cents(Number(amount))
      if (!Number.isFinite(amount) || amount <= 0) return fail(400, 'Say how much to take out')
      const going = (await cdb.openIntents(id)).filter((x) => x.status === 'sent' && x.side === 'buy').reduce((a, x) => a + Math.max(0, (x.notional ?? 0) - x.filled_qty * (x.avg_price ?? 0)), 0)
      const free = cents(l.book.cash - going)
      if (amount > free + EPS) return fail(400, `The copy has ${usd(Math.max(0, free))} in free cash — sell something out of it to take out more`)
      // A running copy keeps enough inside to follow small trades; everything comes out by stopping it.
      const room = cents(Math.min(free, this.valueOf(l) - COPY_MIN_START))
      if (amount > room + EPS) return fail(400, `A copy keeps at least ${usd(COPY_MIN_START)} inside, so that small trades can still be copied: ${room >= 0.01 ? `you can take out up to ${usd(room)} now` : 'nothing can be taken out now'}. To take out everything, stop the copy.`)
      await this.book(l, { kind: 'withdraw', amount: -amount })
      this.changed(l.link)
      return { ok: true as const, copy: await this.viewOf(l.link, l.rows) }
    })
  }

  /** Paused: the leader's new buys are skipped; their sales are still mirrored. */
  async pause(userId: string, id: string): Promise<CopyResult<{ copy: CopyView }>> {
    return this.setStatus(userId, id, 'active', 'paused')
  }
  async resume(userId: string, id: string): Promise<CopyResult<{ copy: CopyView }>> {
    return this.setStatus(userId, id, 'paused', 'active')
  }
  private async setStatus(userId: string, id: string, from: 'active' | 'paused', to: 'active' | 'paused'): Promise<CopyResult<{ copy: CopyView }>> {
    await this.load()
    if (!this.mine(userId, id)) return fail(404, 'Copy not found')
    return this.enqueue(id, async () => {
      const l = this.mine(userId, id)
      if (!l) return fail(404, 'Copy not found')
      if (l.link.status === to) return { ok: true as const, copy: await this.viewOf(l.link, l.rows) }
      if (l.link.status !== from) return fail(409, `This copy is ${l.link.status}`)
      await cdb.updateLink(id, { status: to })
      await this.refresh(id)
      this.changed(l.link)
      return { ok: true as const, copy: await this.viewOf(l.link, l.rows) }
    })
  }

  /** The follower sells one stock (or a part of it) out of the copy: a market sale of the copy's own shares. */
  async sellOut(userId: string, id: string, symbol: string, fraction: number): Promise<CopyResult<{ intent: CopyIntentView }>> {
    await this.load()
    if (!this.mine(userId, id)) return fail(404, 'Copy not found')
    const sym = String(symbol ?? '').trim().toUpperCase().replace(/\.US$/, '')
    if (!(typeof fraction === 'number' && fraction > 0 && fraction <= 1)) return fail(400, 'fraction must be above 0 and at most 1')
    if (!(await this.isLive())) return fail(409, 'Copying is in rehearsal on this server: nothing is sent. To sell the shares yourself, stop the copy and keep them.')
    return this.enqueue(id, async () => {
      const l = this.mine(userId, id)
      if (!l || (l.link.status !== 'active' && l.link.status !== 'paused')) return fail(409, 'This copy is stopping — its shares are already being sold')
      const pos = l.book.positions.find((p) => p.symbol === sym)
      const going = (await cdb.openIntents(id)).filter((x) => x.side === 'sell' && x.symbol === sym).reduce((a, x) => a + Math.max(0, (x.qty ?? 0) - x.filled_qty), 0)
      const held = (pos?.qty ?? 0) - going
      if (!pos || held <= EPS) return fail(400, `The copy holds no ${sym} to sell`)
      const last = this.lastOf(l, sym) ?? pos.avg
      let qty = fraction >= 1 ? shares6(held) : floorShares(held * fraction)
      if ((held - qty) * last < COPY_MIN_ORDER) qty = shares6(held)
      if (l.link.broker === 'ibkr') qty = Math.floor(qty + EPS)
      if (!(qty > 0)) return fail(400, 'That is less than can be sold')
      const key = nanoid(10)
      const it = await this.plan(l, { id: `manual-${key}`, leaderRef: `manual:${key}`, symbol: sym, side: 'sell', status: 'planned', qty, notional: cents(qty * last), refPrice: last })
      if (!it) return fail(409, 'Could not record the sale — try again')
      // Out of it altogether, by the follower's own hand: the copy does not open it again while the leader
      // still holds theirs (a buy still waiting to go out is dropped too).
      if (qty >= shares6(held) - EPS && this.leaderHolds(l.link.leader_id, sym) !== false) {
        await this.sit(l, sym, true)
        for (const w of await cdb.openIntents(id)) if (w.side === 'buy' && w.symbol === sym && w.status !== 'sent') await this.close(l.link, w, 'skipped', SAT_OUT)
      }
      await this.attempt(it.id)
      return { ok: true as const, intent: intentView((await cdb.getIntent(it.id)) ?? it) }
    })
  }

  /** A stock the follower had sold out by hand is copied again from the leader's next buy of it. */
  async copyAgain(userId: string, id: string, symbol: string): Promise<CopyResult<{ copy: CopyView }>> {
    await this.load()
    if (!this.mine(userId, id)) return fail(404, 'Copy not found')
    const sym = String(symbol ?? '').trim().toUpperCase().replace(/\.US$/, '')
    return this.enqueue(id, async () => {
      const l = this.mine(userId, id)
      if (!l) return fail(404, 'Copy not found')
      await this.sit(l, sym, false)
      return { ok: true as const, copy: await this.viewOf(l.link, l.rows) }
    })
  }

  /** Stop a copy: sell everything it holds, or keep the shares as the follower's own. Its cash is free either way. */
  async stopCopy(userId: string, id: string, mode: CopyStopMode): Promise<CopyResult<{ copy: CopyView }>> {
    await this.load()
    if (mode !== 'sell' && mode !== 'keep') return fail(400, 'mode must be "sell" or "keep"')
    if (!this.mine(userId, id)) return (await this.linkOfFollower(userId, id)) ? fail(409, 'This copy is already stopped') : fail(404, 'Copy not found')
    return this.enqueue(id, async () => {
      if (this.mine(userId, id)) await this.stopNow(id, mode, 'stopped by you')
      const link = await cdb.getLink(id)
      return { ok: true as const, copy: await this.viewOf(link!) }
    })
  }

  /**
   * The user was deleted by whoever runs the server: every copy they follow, and every copy of them, stops the
   * way that sells nothing ("keep": the shares stay in the follower's account as their own), and their
   * invitations go. Returns how many copies were stopped.
   */
  async endFor(userId: string, reason: string): Promise<number> {
    await this.load()
    const theirs = [...this.live.values()].filter((l) => l.link.follower_id === userId || l.link.leader_id === userId)
    for (const l of theirs) await this.enqueue(l.link.id, () => this.stopNow(l.link.id, 'keep', reason)).catch(() => {})
    for (const k of [...this.allows.keys()]) if (k.startsWith(`${userId}>`) || k.endsWith(`>${userId}`)) this.allows.delete(k)
    return theirs.length
  }

  async updateSettings(userId: string, id: string, patch: unknown): Promise<CopyResult<{ copy: CopyView }>> {
    await this.load()
    if (!this.mine(userId, id)) return fail(404, 'Copy not found')
    const p = CopySettingsPatchSchema.safeParse(patch)
    if (!p.success) return fail(400, p.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '))
    return this.enqueue(id, async () => {
      const l = this.mine(userId, id)
      if (!l) return fail(404, 'Copy not found')
      const next = CopySettingsSchema.safeParse({ ...l.settings, ...p.data })
      if (!next.success) return fail(400, next.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '))
      await cdb.updateLink(id, { settings: JSON.stringify(next.data) })
      await this.refresh(id)
      this.changed(l.link)
      return { ok: true as const, copy: await this.viewOf(l.link, l.rows) }
    })
  }

  /* ── what the app shows ────────────────────────────────────────────── */

  private async linkOfFollower(userId: string, id: string): Promise<CopyLinkRow | null> {
    const link = this.live.get(id)?.link ?? (await cdb.getLink(id))
    return link && link.follower_id === userId ? link : null
  }

  private async viewOf(link: CopyLinkRow, ledger?: CopyLedgerRow[]): Promise<CopyView> {
    const l = this.live.get(link.id)
    const rows = ledger ?? l?.rows ?? (await cdb.listLedger(link.id))
    const book = foldLedger(rows)
    // Today's trades of the copy (the New York day), for today's gain.
    const today = zonedParts(Date.now(), ET).date
    const flow = new Map<string, { bought: number; cost: number; sold: number; got: number }>()
    for (const r of rows) {
      if (!r.symbol || (r.kind !== 'buy' && r.kind !== 'sell' && r.kind !== 'release') || zonedParts(r.at, ET).date !== today) continue
      const f = flow.get(r.symbol) ?? { bought: 0, cost: 0, sold: 0, got: 0 }
      if (r.kind === 'buy') (f.bought += r.qty ?? 0), (f.cost += (r.qty ?? 0) * (r.price ?? 0))
      else (f.sold += r.qty ?? 0), (f.got += (r.qty ?? 0) * (r.price ?? 0))
      flow.set(r.symbol, f)
    }
    let day = 0
    let stocks = 0
    // For SHOWING only: where the follower's broker has no price just now (the market is closed, the
    // broker is away), the app's own market data stands in. No order is ever sized or sent on it.
    const shown = new Map<string, { last: number; close: number | null }>()
    const missing = book.positions.filter((p) => {
      const q = l ? this.quoteOf(l, p.symbol) : null
      return q?.last == null && !(q?.bid != null && q.ask != null)
    })
    if (missing.length)
      for (const q of await cachedQuotes(missing.map((p) => `${p.symbol}.US`)).catch(() => [])) if (q.price > 0) shown.set(q.symbol.replace(/\.US$/i, '').toUpperCase(), { last: q.price, close: q.previousClose > 0 ? q.previousClose : null })
    const positions: CopyPositionView[] = book.positions.map((p) => {
      const own = l ? this.quoteOf(l, p.symbol) : null
      const alt = shown.get(p.symbol)
      const q = own?.last != null || (own?.bid != null && own.ask != null) ? own : alt ? { last: alt.last, bid: null, ask: null, close: alt.close } : own
      const known = q?.last ?? (q?.bid != null && q.ask != null ? (q.bid + q.ask) / 2 : null)
      const last = known ?? p.avg
      const value = p.qty * last
      const f = flow.get(p.symbol)
      flow.delete(p.symbol)
      // Value now − what was held at yesterday's close × that close − today's buys + today's sales.
      const d = q?.close != null && known != null ? value - (p.qty - (f?.bought ?? 0) + (f?.sold ?? 0)) * q.close - (f?.cost ?? 0) + (f?.got ?? 0) : 0
      day += d
      stocks += value
      const name = this.stockNames.get(p.symbol)
      return { symbol: p.symbol, ...(name ? { name } : {}), qty: p.qty, avg: p.avg, last, day: cents(d), value: cents(value), gain: cents((last - p.avg) * p.qty), gainPct: p.avg > 0 ? (last / p.avg - 1) * 100 : 0, ...(known == null ? { stale: true } : {}) }
    })
    // Bought and sold again today: what that made.
    for (const f of flow.values()) if (f.sold <= f.bought + 1e-6) day += f.got - f.cost
    const value = cents(book.cash + stocks)
    const gain = cents(value - book.putIn)
    return {
      id: link.id,
      leader: { id: link.leader_id, name: await this.nameOf(link.leader_id) },
      status: link.status,
      since: link.started_at,
      putIn: book.putIn,
      cash: book.cash,
      value,
      day: cents(day),
      dayPct: value - day > 0 ? (day / (value - day)) * 100 : 0,
      gain,
      gainPct: book.deposited > 0 ? (gain / book.deposited) * 100 : 0,
      positions: positions.sort((a, b) => b.value - a.value),
      trades: rows.filter((r) => r.kind === 'buy' || r.kind === 'sell').length,
      sitting: sittingOf(l?.link ?? link),
      free: this.freeCash(link.follower_id, link.broker),
      settings: l?.settings ?? parseSettings(link.settings),
      live: await this.isLive(),
      ...(link.stop_reason ? { stopReason: link.stop_reason } : {}),
      broker: link.broker,
      deposited: book.deposited,
      withdrawn: book.withdrawn,
    }
  }

  /** Whom I can invite to copy me: whoever runs the server sees everyone; anyone else names a person by their username. */
  async people(userId: string): Promise<CopyPerson[]> {
    const me = await db.getUserById(userId)
    if (me?.role !== 'admin') return []
    return (await db.listUsers()).filter((u) => u.id !== userId).map((u) => ({ id: u.id, name: u.name?.trim() || u.username, username: u.username }))
  }
  /** Invite someone who has an account here to copy my trades (they start it themselves, with their own money). */
  async invite(leaderId: string, who: { userId?: string; username?: string }, termsVersion?: string | null): Promise<CopyResult<{ person: CopyPerson }>> {
    // Being copied has terms of its own (no advice, no payment of any kind, no promise): accepted with every invitation, in their current version.
    if (termsVersion !== COPY_LEADER_TERMS_VERSION) return fail(400, 'Read and accept the terms of being copied first')
    const u = who.userId ? await db.getUserById(who.userId) : who.username ? await db.getUserByUsernameRaw(who.username.trim().replace(/^@/, '')) : null
    if (!u || u.id === leaderId) return fail(404, 'Nobody here has that username')
    await cdb.addGrant(leaderId, u.id, termsVersion)
    this.allows.delete(`${leaderId}>${u.id}`)
    publish(u.id, { type: 'copy', copyId: '' }) // (their Copy trading page shows the invitation at once)
    return { ok: true, person: { id: u.id, name: u.name?.trim() || u.username, username: u.username } }
  }
  /** Take an invitation back: nothing new of mine is copied by them (their sales still follow mine; they can stop at any time). */
  async uninvite(leaderId: string, followerId: string): Promise<void> {
    await cdb.removeGrant(leaderId, followerId)
    this.allows.delete(`${leaderId}>${followerId}`)
    publish(followerId, { type: 'copy', copyId: '' })
  }

  /** What a copy was worth over time, for its line: kept every few minutes while it runs, and now. */
  async history(userId: string, id: string): Promise<CopyPoint[] | null> {
    const link = await this.linkOfFollower(userId, id)
    if (!link) return null
    const pts = await cdb.listSnapshots(id)
    const view = await this.viewOf(this.live.get(id)?.link ?? link)
    const all = [...pts, { at: Date.now(), value: view.value, putIn: view.putIn }]
    // (a long history is thinned to what a line can show)
    const step = Math.ceil(all.length / 400)
    return step <= 1 ? all : all.filter((_, i) => i % step === 0 || i === all.length - 1)
  }
  private snapAt = new Map<string, { at: number; rows: number }>()
  /** Note what each running copy is worth: when something was traded, and every few minutes besides. */
  private async snapshots(): Promise<void> {
    for (const l of this.live.values()) {
      if (l.link.status === 'stopped') continue
      const last = this.snapAt.get(l.link.id)
      const traded = !last || last.rows !== l.rows.length
      if (!traded && Date.now() - last.at < T.snapshot) continue
      // (outside the session a price may be old: the book's own figure stands in, as on the page)
      const value = this.pricedValue(l) ?? (traded ? this.valueOf(l) : null)
      if (value == null) continue
      this.snapAt.set(l.link.id, { at: Date.now(), rows: l.rows.length })
      await cdb.addSnapshot(l.link.id, Date.now(), cents(value), l.book.putIn).catch(() => undefined)
    }
  }

  /** The follower's running copies (the portfolio shows them as sub-accounts). */
  async views(userId: string): Promise<CopyView[]> {
    await this.load()
    const out: CopyView[] = []
    for (const l of this.live.values()) if (l.link.follower_id === userId) out.push(await this.viewOf(l.link, l.rows))
    return out
  }

  async detail(userId: string, id: string): Promise<CopyDetail | null> {
    await this.load()
    const link = await this.linkOfFollower(userId, id)
    if (!link) return null
    const rows = this.live.get(id)?.rows ?? (await cdb.listLedger(id))
    const intents = await cdb.listIntents(id)
    // (copied from another server: a fill says how long after the leader's own its signal was here)
    const lag = new Map(intents.filter((i) => i.lag_ms != null).map((i) => [i.id, i.lag_ms!]))
    const log: CopyLogLine[] = rows.map((r) => ({ at: r.at, kind: r.kind, text: ledgerText(r) + ((r.kind === 'buy' || r.kind === 'sell') && r.detail && lag.has(r.detail) ? ` Their trade was known here ${lagText(lag.get(r.detail)!)} after it filled.` : '') }))
    // A filled order is told by its fills above; everything else an order went through is told here.
    for (const it of intents) if (it.status !== 'filled') log.push({ at: it.updated_at, kind: it.status, text: intentText(it) })
    return { ...(await this.viewOf(link, rows)), log: log.sort((a, b) => b.at - a.at).slice(0, 300), intents: intents.map(intentView) }
  }

  async overview(userId: string): Promise<CopyOverview> {
    await this.load()
    const mine = await cdb.listLinksOfFollower(userId, 30)
    const running = mine.filter((r) => r.status !== 'stopped')
    // Whom I may copy: the people who invited me to.
    const leaders: CopyOverview['leaders'] = []
    for (const g of await cdb.grantsForFollower(userId)) if (await db.getUserById(g.leader_id)) leaders.push({ id: g.leader_id, name: await this.nameOf(g.leader_id), copying: running.some((r) => r.leader_id === g.leader_id) })
    const copies: CopyView[] = []
    for (const r of [...running, ...mine.filter((r) => r.status === 'stopped').slice(0, 10)]) copies.push(await this.viewOf(this.live.get(r.id)?.link ?? r))
    // Whom I invited, and whether each has started (the latest copy of each; nothing of their money).
    const followers: CopyOverview['followers'] = []
    const links = await cdb.listLinksOfLeader(userId)
    const seen = new Set<string>()
    for (const g of await cdb.grantsOfLeader(userId)) {
      const r = links.find((x) => x.follower_id === g.follower_id && x.status !== 'stopped')
      seen.add(g.follower_id)
      followers.push({ id: g.follower_id, name: await this.nameOf(g.follower_id), since: r?.started_at ?? Number(g.created_at), status: r?.status ?? 'invited' })
    }
    // (someone still copying after the invitation was taken back: their sales are still mirrored)
    for (const r of links) if (r.status !== 'stopped' && !seen.has(r.follower_id)) followers.push({ id: r.follower_id, name: await this.nameOf(r.follower_id), since: r.started_at, status: r.status })
    const up = connectedBrokers(userId)
    const home = up.includes('robinhood') ? 'robinhood' : up[0]
    return { live: await this.isLive(), free: home ? this.freeCash(userId, home) : null, leaders, copies, followers }
  }
}

/* ── plain sentences ─────────────────────────────────────────────────── */

const intentView = (it: CopyIntentRow): CopyIntentView => ({
  id: it.id,
  at: it.created_at,
  updatedAt: it.updated_at,
  symbol: it.symbol,
  side: it.side,
  status: it.status,
  reason: it.reason,
  detail: it.detail,
  notional: it.notional,
  qty: it.qty,
  refPrice: it.ref_price,
  ...(it.lag_ms != null ? { lagMs: it.lag_ms } : {}),
  filledQty: it.filled_qty,
  avgPrice: it.avg_price,
})

/** A delay, as it is said: "0.4 s", "12 s", "3 min". */
export const lagText = (ms: number): string => (ms < 10_000 ? `${(ms / 1000).toFixed(1)} s` : ms < 120_000 ? `${Math.round(ms / 1000)} s` : `${Math.round(ms / 60_000)} min`)

/** What happened to an order, as one sentence. */
export function intentText(it: Pick<CopyIntentRow, 'side' | 'symbol' | 'status' | 'reason' | 'detail' | 'qty' | 'notional' | 'filled_qty' | 'avg_price'>): string {
  const buy = it.side === 'buy'
  const done = `${buy ? 'Bought' : 'Sold'} ${qtyText(it.filled_qty)} ${it.symbol}${it.avg_price != null ? ` at ${px(it.avg_price)} (${usd(it.filled_qty * it.avg_price)})` : ''}`
  const size = it.qty != null ? `${qtyText(it.qty)} ` : ''
  switch (it.status) {
    case 'filled':
      return `${done}.`
    case 'partial':
      return `${done} of ${qtyText(it.qty ?? 0)} — ${it.reason ?? 'the rest was not filled'}.`
    case 'skipped':
      return `Skipped ${buy ? 'buying' : 'selling'} ${it.symbol} — ${it.reason ?? 'no reason given'}${it.detail ? ` (${it.detail})` : ''}.`
    case 'failed':
      return `Could not ${buy ? 'buy' : 'sell'} ${size}${it.symbol} — ${it.reason ?? 'no reason given'}.`
    case 'rehearsed':
      return `Rehearsal, nothing was sent — ${it.detail ?? `would have ${buy ? 'bought' : 'sold'} ${it.symbol}`}.`
    case 'queued':
      return `Waiting to ${buy ? 'buy' : 'sell'} ${buy && it.notional != null ? `${usd(it.notional)} of ` : size}${it.symbol} — ${it.reason ?? 'market closed'}.`
    case 'sent':
      return `${buy ? 'Buying' : 'Selling'} ${size}${it.symbol} at market…`
    default:
      return `About to ${buy ? 'buy' : 'sell'} ${it.symbol}${it.reason ? ` — ${it.reason}` : ''}.`
  }
}

/** One line of a copy's book, as one sentence. */
export function ledgerText(r: Pick<CopyLedgerRow, 'kind' | 'symbol' | 'qty' | 'price' | 'amount' | 'detail'>): string {
  const trade = `${qtyText(r.qty ?? 0)} ${r.symbol ?? ''} at ${px(r.price ?? 0)}`
  switch (r.kind) {
    case 'deposit':
      return `Added ${usd(r.amount)}${r.detail ? ` (${r.detail})` : ''}.`
    case 'withdraw':
      return `Took out ${usd(-r.amount)}${r.detail ? ` (${r.detail})` : ''}.`
    case 'buy':
      return `Bought ${trade} (${usd(-r.amount)}).`
    case 'sell':
      return `Sold ${trade} (${usd(r.amount)}).`
    case 'release':
      return `${qtyText(r.qty ?? 0)} ${r.symbol ?? ''} left the copy${r.detail ? ` — ${r.detail}` : ''}.`
    default:
      return r.detail ?? ''
  }
}

export const copy = new CopyEngine()
