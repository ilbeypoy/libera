/**
 * Worker groups — several workers drafted, approved and run as one plan (shared/groups.ts).
 *
 * Every member is an ordinary worker with its own IBKR brackets; this module only adds the links:
 * one approval for all members (all go to IBKR or none does), one-cancels-others on the first entry
 * fill, rules on a member's events, and rules on the combined P&L valued at the IBKR quotes the
 * account receives. It drives the engine only through its public API and 'lifecycle' events.
 */
import { EventEmitter } from 'node:events'
import { nanoid } from 'nanoid'
import * as db from '../../db'
import { tgSend } from '../telegram'
import type { Quote } from '../ibkr/client'
import { brokerOfConId } from '../broker'
import { workers } from './engine'
import { fmtUsd, stableHash } from './compile'
import {
  GROUP_EVENT_TEXT,
  GroupSpecSchema,
  MEMBER_ACTIVE,
  type GroupAction,
  type GroupDetail,
  type GroupEvent,
  type GroupRecord,
  type GroupRule,
  type GroupRuntime,
  type GroupSpec,
  type GroupStatus,
  type GroupSummary,
} from '../../../shared/groups'
import type { WorkerDetail, WorkerEventKind, WorkerSpec } from '../../../shared/worker'

const DRAFT_TTL_MS = 30 * 60_000
const MKT_DRAFT_TTL_MS = 10 * 60_000
const PNL_EVERY_MS = 250
const MAX_EVENTS = 200

const msg = (e: unknown) => (e instanceof Error ? e.message : String(e))
const round2 = (n: number) => Math.round(n * 100) / 100
const parse = <T,>(s: string | null | undefined, fb: T): T => {
  if (!s) return fb
  try {
    return JSON.parse(s) as T
  } catch {
    return fb
  }
}

/* ── pure: references, summary, hash ─────────────────────────────────── */

/** Replace "@<key>" worker references in a member spec with the sibling's worker id. */
export function resolveMemberRefs(spec: unknown, ids: Record<string, string>): { spec: unknown; errors: string[] } {
  const errors: string[] = []
  const walk = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(walk)
    if (!v || typeof v !== 'object') return v
    const out: Record<string, unknown> = {}
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      if (k === 'workerId' && typeof x === 'string' && x.startsWith('@')) {
        const id = ids[x.slice(1)]
        if (!id) errors.push(`unknown member ${x}`)
        out[k] = id ?? x
      } else out[k] = walk(x)
    }
    return out
  }
  return { spec: walk(spec), errors }
}

/** Checks on the group grammar that the member workers can't see. */
export function validateGroup(g: { members: { key: string; spec?: unknown }[]; oneCancelsOthers: boolean; rules: GroupRule[] }): string[] {
  const errors: string[] = []
  const keys = g.members.map((m) => m.key)
  const dup = keys.find((k, i) => keys.indexOf(k) !== i)
  if (dup) errors.push(`member key "${dup}" is used twice`)
  const has = (k: string) => keys.includes(k)
  const ruleIds = g.rules.map((r) => r.id)
  const dupRule = ruleIds.find((k, i) => ruleIds.indexOf(k) !== i)
  if (dupRule) errors.push(`rule id "${dupRule}" is used twice`)
  for (const r of g.rules) {
    if (r.when.on === 'member' && !has(r.when.member)) errors.push(`rule ${r.id}: unknown member "${r.when.member}"`)
    for (const a of r.then) if ((a.do === 'close' || a.do === 'cancelEntries') && a.member && !has(a.member)) errors.push(`rule ${r.id}: unknown member "${a.member}"`)
  }
  if (g.oneCancelsOthers)
    for (const m of g.members) {
      const start = (m.spec as { start?: { kind?: string; workerId?: string } } | null)?.start
      if (start?.kind === 'afterWorker' && typeof start.workerId === 'string' && start.workerId.startsWith('@'))
        errors.push(`member ${m.key}: one-cancels-others members are alternatives — one cannot wait for another's event`)
    }
  return errors
}

const actionText = (a: GroupAction, name: (k: string) => string): string => {
  switch (a.do) {
    case 'closeAll':
      return 'close every member (cancel what is working, sell/cover what is held at market)'
    case 'close':
      return `close ${name(a.member)}`
    case 'cancelEntries':
      return a.member ? `cancel ${name(a.member)}’s entries that have not filled` : 'cancel every member’s entries that have not filled'
    case 'notify':
      return `notify “${a.message}”`
  }
}

export function describeGroupRule(r: GroupRule, name: (k: string) => string): string {
  const when =
    r.when.on === 'pnl'
      ? `When the group’s combined P&L ${r.when.op === '<=' ? '≤' : '≥'} ${fmtUsd(r.when.value)} (realized + open at the last IBKR price, before fees)`
      : `When ${name(r.when.member)} ${GROUP_EVENT_TEXT[r.when.event]}`
  return `${when}: ${r.then.map((a) => actionText(a, name)).join(', then ')}.`
}

/** The group card, computed from the members' compiled plans (never written by the AI). */
export function summarizeGroup(spec: GroupSpec, members: WorkerDetail[]): GroupSummary {
  const byKey = new Map(spec.members.map((m, i) => [m.key, members[i]]))
  const name = (k: string) => `“${byKey.get(k)?.name ?? k}”`
  const loss = (w: WorkerDetail) => w.summary.maxLossNet ?? w.summary.maxLoss
  const sum = round2(members.reduce((a, w) => a + loss(w), 0))
  const legs = members.map((w) => `${w.side.toUpperCase()} ${w.symbol}`).join(' / ')
  const pnlStop = spec.rules.find((r) => r.when.on === 'pnl' && r.when.op === '<=' && r.when.value < 0 && r.then.some((a) => a.do === 'closeAll'))
  let maxLoss = sum
  let maxLossText = `Every member at its stops: ${fmtUsd(sum)} after fees.`
  if (spec.oneCancelsOthers) {
    const worst = members.reduce((a, w) => Math.max(a, loss(w)), 0)
    maxLoss = round2(worst)
    maxLossText = `Only one member is meant to fill: the worst single member ${fmtUsd(worst)} after fees (up to ${fmtUsd(sum)} if two fill in the same instant).`
  } else if (pnlStop && pnlStop.when.on === 'pnl')
    maxLossText += ` The group stop at ${fmtUsd(pnlStop.when.value)} closes every member earlier — run by our engine on IBKR quotes; each member's own stops stay at IBKR as the backstop.`
  const behaviour: string[] = []
  if (spec.oneCancelsOthers)
    behaviour.push(
      'One cancels the others: the first member whose entry fills cancels the other members’ entries that have not filled. Our engine does this ' +
        'within a fraction of a second of the fill (IBKR can’t link brackets across stocks) — if two fill in the same instant, both stay open, each with its own stops.',
    )
  for (const [i, m] of spec.members.entries()) {
    const w = members[i]
    const s = w.spec.start
    const sib = s.kind === 'afterWorker' ? spec.members.find((x) => x.workerId === s.workerId) : undefined
    if (s.kind === 'afterWorker' && sib) behaviour.push(`${name(m.key)} places its orders only when ${name(sib.key)} ${GROUP_EVENT_TEXT[s.event]}.`)
  }
  behaviour.push('Each member keeps its own stops and targets at IBKR, exactly as on its own card.')
  const warnings: string[] = []
  if (spec.rules.some((r) => r.when.on === 'pnl'))
    warnings.push('The combined P&L rules run on the IBKR quotes this account receives — with delayed data they can fire late; the members’ own stops stay at IBKR.')
  if (spec.oneCancelsOthers && members.some((w) => w.spec.entry.orderType === 'MKT'))
    warnings.push('A member with a market entry fills right after approval, so the others are cancelled at once.')
  const syms = members.map((w) => w.symbol)
  if (spec.oneCancelsOthers && new Set(syms).size < syms.length)
    warnings.push('Two members trade the same stock: one filling can look like the other to IBKR’s position — each keeps its own orders.')
  return {
    headline: `${spec.oneCancelsOthers ? `One of ${members.length}` : `${members.length} workers`} · ${legs}`,
    members: spec.members.map((m, i) => {
      const w = members[i]
      return {
        key: m.key,
        workerId: m.workerId,
        name: w.name,
        symbol: w.symbol,
        side: w.side,
        headline: w.summary.headline,
        maxLoss: loss(w),
        bestCase: w.summary.bestCaseNet ?? w.summary.bestCase,
        startText: w.summary.conditionsText[0] ?? null,
      }
    }),
    maxLoss,
    maxLossText,
    behaviour,
    rulesText: spec.rules.map((r) => ({ id: r.id, text: describeGroupRule(r, name) })),
    warnings,
  }
}

export const groupHash = (spec: GroupSpec, members: { planHash: string }[]) =>
  stableHash({ spec, members: members.map((m, i) => ({ key: spec.members[i].key, planHash: m.planHash })) })

/* ── the supervisor ──────────────────────────────────────────────────── */

interface LiveGroup {
  id: string
  userId: string
  rec: GroupRecord
}

/** What running groups report to listeners ('event'), e.g. Telegram trade notifications. */
export interface GroupDeskEvent {
  userId: string
  groupId: string
  kind: string
  message: string
  data?: Record<string, unknown>
}

const initRuntime = (): GroupRuntime => ({ firedRules: [], winner: null, pnl: null, pnlAt: null, events: [] })

function toRecord(r: db.WorkerGroupRow): GroupRecord {
  return {
    id: r.id,
    name: r.name,
    status: r.status as GroupStatus,
    spec: parse(r.spec, {} as GroupSpec),
    summary: parse(r.summary, {} as GroupSummary),
    planHash: r.plan_hash,
    runtime: parse<GroupRuntime | null>(r.runtime, null),
    chatId: r.chat_id,
    error: r.error,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    approvedAt: r.approved_at,
    endedAt: r.ended_at,
  }
}

class GroupDesk extends EventEmitter {
  private live = new Map<string, LiveGroup>()
  private byWorker = new Map<string, string>()
  private queues = new Map<string, Promise<void>>()
  private lastPx = new Map<string, number>()
  private ended = new Map<string, number>() // member worker id → final realized P&L
  private unwatch = new Map<string, (() => void)[]>()
  private pnlDue = new Set<string>()
  private started = false

  async start(): Promise<void> {
    if (this.started) return
    this.started = true
    workers.on('lifecycle', (e: { userId: string; workerId: string; kind: WorkerEventKind }) => this.onLifecycle(e))
    for (const r of await db.listWorkerGroupRowsByStatus(['active'])) await this.track(r.user_id, toRecord(r))
    setInterval(() => void this.housekeep(), 1_000).unref?.()
  }

  private enqueue(id: string, fn: () => Promise<void> | void): Promise<void> {
    const next = (this.queues.get(id) ?? Promise.resolve()).then(fn).catch((e) => console.error(`[groups] ${id}:`, e))
    this.queues.set(id, next)
    return next
  }

  private async event(g: LiveGroup | { id: string; rec: GroupRecord }, kind: string, message: string, data?: Record<string, unknown>): Promise<void> {
    const rt = (g.rec.runtime ??= initRuntime())
    const e: GroupEvent = { at: Date.now(), kind, message }
    rt.events.push(e)
    if (rt.events.length > MAX_EVENTS) rt.events.splice(0, rt.events.length - MAX_EVENTS)
    await this.persist(g)
    if ('userId' in g) this.emit('event', { userId: g.userId, groupId: g.id, kind, message, data } satisfies GroupDeskEvent)
  }

  private async persist(g: { id: string; rec: GroupRecord }): Promise<void> {
    await db.updateWorkerGroupRow(g.id, { runtime: JSON.stringify(g.rec.runtime) })
    this.emit('change', g.id)
  }

  private memberOf(g: LiveGroup, workerId: string) {
    return g.rec.spec.members.find((m) => m.workerId === workerId)
  }

  private nameOf(g: LiveGroup, key: string): string {
    return `“${g.rec.summary.members.find((m) => m.key === key)?.name ?? key}”`
  }

  private register(g: LiveGroup): void {
    this.live.set(g.id, g)
    for (const m of g.rec.spec.members) this.byWorker.set(m.workerId, g.id)
  }

  /** After a restart: a running group, its ended members' final P&L, and its quotes. */
  private async track(userId: string, rec: GroupRecord): Promise<void> {
    const g: LiveGroup = { id: rec.id, userId, rec: { ...rec, runtime: rec.runtime ?? initRuntime() } }
    this.register(g)
    for (const m of rec.spec.members) {
      const s = workers.liveState(m.workerId)
      if (!s) {
        const row = await db.getWorkerRow(m.workerId)
        this.ended.set(m.workerId, parse<{ realized?: number } | null>(row?.runtime, null)?.realized ?? 0)
      }
    }
    this.watchQuotes(g)
  }

  /** Watch the members' IBKR quotes when a rule needs the combined P&L. */
  private watchQuotes(g: LiveGroup): void {
    const rec = g.rec
    if (rec.spec.rules.some((r) => r.when.on === 'pnl')) {
      const offs: (() => void)[] = []
      for (const m of rec.spec.members) {
        const c = workers.liveState(m.workerId)?.contract
        if (!c) continue
        offs.push(
          brokerOfConId(g.userId, c.conId).watchQuote(c, (q: Quote) => {
            const px = q.last ?? (q.bid != null && q.ask != null ? (q.bid + q.ask) / 2 : null)
            if (px == null || !(px > 0)) return
            this.lastPx.set(m.workerId, px)
            this.pnlDue.add(g.id)
          }),
        )
      }
      this.unwatch.set(g.id, offs)
    }
  }

  private untrack(g: LiveGroup): void {
    for (const off of this.unwatch.get(g.id) ?? []) off()
    this.unwatch.delete(g.id)
    this.live.delete(g.id)
    for (const m of g.rec.spec.members) this.byWorker.delete(m.workerId)
  }

  /* ── drafting + approval ───────────────────────────────────────────── */

  async draft(userId: string, input: unknown, opts: { chatId?: string | null } = {}): Promise<{ ok: true; group: GroupDetail } | { ok: false; errors: string[] }> {
    const p = GroupSpecSchema.safeParse(input)
    if (!p.success) return { ok: false, errors: p.error.issues.slice(0, 20).map((i) => `${i.path.join('.')}: ${i.message}`) }
    const g = p.data
    const errors = validateGroup(g)
    if (errors.length) return { ok: false, errors }
    const gid = `g_${nanoid(10)}`
    const ids = Object.fromEntries(g.members.map((m) => [m.key, `w_${nanoid(10)}`]))
    const names = Object.fromEntries(
      g.members.map((m) => {
        const n = (m.spec as { name?: unknown } | null)?.name
        return [ids[m.key], typeof n === 'string' && n.trim() ? n.trim() : m.key]
      }),
    )
    const drafted: WorkerDetail[] = []
    const undo = async (why: string) => {
      for (const w of drafted) await workers.reject(userId, w.id, { viaGroup: true, why })
    }
    for (const m of g.members) {
      const r0 = resolveMemberRefs(m.spec, ids)
      if (r0.errors.length) {
        await undo('The group draft did not compile')
        return { ok: false, errors: r0.errors.map((e) => `member ${m.key}: ${e}`) }
      }
      const r = await workers.draft(userId, r0.spec, { chatId: opts.chatId ?? null, id: ids[m.key], group: { id: gid, key: m.key }, extraNames: names })
      if (!r.ok) {
        await undo('The group draft did not compile')
        return { ok: false, errors: r.errors.map((e) => `member ${m.key}: ${e}`) }
      }
      drafted.push(r.worker)
    }
    const spec: GroupSpec = {
      version: 1,
      name: g.name,
      members: g.members.map((m) => ({ key: m.key, workerId: ids[m.key] })),
      oneCancelsOthers: g.oneCancelsOthers,
      rules: g.rules,
      ...(g.note ? { note: g.note } : {}),
    }
    const summary = summarizeGroup(spec, drafted)
    const now = Date.now()
    await db.insertWorkerGroup({
      id: gid,
      user_id: userId,
      chat_id: opts.chatId ?? null,
      name: g.name,
      status: 'draft',
      spec: JSON.stringify(spec),
      summary: JSON.stringify(summary),
      plan_hash: groupHash(spec, drafted),
      runtime: null,
      error: null,
      created_at: now,
      updated_at: now,
      approved_at: null,
      ended_at: null,
    })
    this.emit('change', gid)
    return { ok: true, group: (await this.detail(userId, gid))! }
  }

  async approve(userId: string, gid: string, hash: string): Promise<{ ok: true; group: GroupDetail } | { ok: false; error: string }> {
    let out: { ok: true; group: GroupDetail } | { ok: false; error: string } = { ok: false, error: 'not processed' }
    await this.enqueue(gid, async () => {
      out = await this.approveInQueue(userId, gid, hash)
    })
    return out
  }

  private async approveInQueue(userId: string, gid: string, hash: string): Promise<{ ok: true; group: GroupDetail } | { ok: false; error: string }> {
    const row = await db.getWorkerGroupRow(gid)
    if (!row || row.user_id !== userId) return { ok: false, error: 'Group not found' }
    if (row.status !== 'draft') return { ok: false, error: `This group is ${row.status}` }
    if (row.plan_hash !== hash) return { ok: false, error: 'The group changed since you reviewed it — review the new card' }
    const rec = toRecord(row)
    const members = await Promise.all(rec.spec.members.map((m) => workers.detail(userId, m.workerId)))
    if (members.some((w) => !w)) return { ok: false, error: 'A member is missing' }
    const ttl = members.some((w) => w!.spec.entry.orderType === 'MKT') ? MKT_DRAFT_TTL_MS : DRAFT_TTL_MS
    if (Date.now() - row.created_at > ttl) {
      await this.finish({ id: gid, rec }, 'expired', null)
      return { ok: false, error: 'This group draft expired — ask for a fresh one (prices may have moved)' }
    }
    // 1) every member through all of its checks, nothing placed
    for (const [i, m] of rec.spec.members.entries()) {
      const r = await workers.approveMember(userId, m.workerId, members[i]!.planHash, true)
      if (!r.ok) return { ok: false, error: `${members[i]!.name}: ${r.error}` }
    }
    // 2) place them; if one fails after others went out, stop those again. The group is registered
    //    first, so a fill that arrives while the others are being placed waits in its queue.
    const approvedAt = Date.now()
    const g: LiveGroup = { id: gid, userId, rec: { ...rec, status: 'active', approvedAt, runtime: initRuntime() } }
    this.register(g)
    const placed: string[] = []
    for (const [i, m] of rec.spec.members.entries()) {
      const r = await workers.approveMember(userId, m.workerId, members[i]!.planHash, false)
      if (!r.ok) {
        for (const id of placed) await workers.close(userId, id, 'the group could not start')
        this.untrack(g)
        const error = `${members[i]!.name} could not start (${r.error}) — the members already placed were stopped`
        await db.updateWorkerGroupRow(gid, { status: 'error', error, ended_at: Date.now() })
        this.emit('change', gid)
        return { ok: false, error }
      }
      placed.push(m.workerId)
    }
    await db.updateWorkerGroupRow(gid, { status: 'active', approved_at: approvedAt, runtime: JSON.stringify(g.rec.runtime) })
    this.watchQuotes(g)
    await this.event(g, 'approved', `Approved by the user (group ${hash.slice(0, 8)}) — ${rec.spec.members.length} workers placed`)
    return { ok: true, group: (await this.detail(userId, gid))! }
  }

  async reject(userId: string, gid: string): Promise<boolean> {
    const row = await db.getWorkerGroupRow(gid)
    if (!row || row.user_id !== userId || row.status !== 'draft') return false
    const rec = toRecord(row)
    for (const m of rec.spec.members) await workers.reject(userId, m.workerId, { viaGroup: true, why: 'Rejected with its group' })
    await this.finish({ id: gid, rec }, 'rejected', null)
    return true
  }

  /** A group edited from its card is replaced by the new draft. */
  async supersede(userId: string, oldId: string, newId: string): Promise<void> {
    const row = await db.getWorkerGroupRow(oldId)
    if (!row || row.user_id !== userId || row.status !== 'draft') return
    const rec = toRecord(row)
    const why = `Replaced by the edited group ${newId}`
    for (const m of rec.spec.members) await workers.reject(userId, m.workerId, { viaGroup: true, why })
    await this.finish({ id: oldId, rec }, 'rejected', why)
  }

  /** Stop every member (the card's "Stop group"). */
  async close(userId: string, gid: string): Promise<{ ok: boolean; error?: string }> {
    const g = this.live.get(gid)
    if (!g || g.userId !== userId) return { ok: false, error: 'This group is not running' }
    await this.enqueue(gid, async () => {
      await this.event(g, 'stop', 'Stopped by the user — closing every member')
      for (const m of g.rec.spec.members) if (workers.liveState(m.workerId)) await workers.close(userId, m.workerId, 'group stopped by the user')
    })
    return { ok: true }
  }

  private async finish(g: { id: string; rec: GroupRecord }, status: GroupStatus, error: string | null): Promise<void> {
    g.rec.status = status
    await db.updateWorkerGroupRow(g.id, { status, ended_at: Date.now(), ...(error ? { error } : {}) })
    this.emit('change', g.id)
  }

  /* ── running ───────────────────────────────────────────────────────── */

  private onLifecycle(e: { userId: string; workerId: string; kind: WorkerEventKind }): void {
    const gid = this.byWorker.get(e.workerId)
    const g = gid ? this.live.get(gid) : undefined
    if (!g) return
    void this.enqueue(g.id, async () => {
      if (!this.live.has(g.id)) return
      const m = this.memberOf(g, e.workerId)
      if (!m) return
      const rt = (g.rec.runtime ??= initRuntime())
      if (e.kind === 'entryFilled' && g.rec.spec.oneCancelsOthers) {
        if (!rt.winner) {
          rt.winner = m.key
          await this.event(g, 'oca', `${this.nameOf(g, m.key)} filled first — cancelling the other members’ unfilled entries`, { winner: m.key })
          for (const o of g.rec.spec.members)
            if (o.key !== m.key && workers.liveState(o.workerId))
              await workers.cancelEntries(g.userId, o.workerId, `group: ${this.nameOf(g, m.key)} filled first (one cancels the others)`)
        } else if (rt.winner !== m.key)
          await this.event(g, 'oca-race', `${this.nameOf(g, m.key)} also filled before its entry could be cancelled — it keeps its own stops`, { member: m.key })
      }
      if (e.kind === 'closed') {
        const row = await db.getWorkerRow(e.workerId)
        this.ended.set(e.workerId, parse<{ realized?: number } | null>(row?.runtime, null)?.realized ?? 0)
      }
      for (const r of g.rec.spec.rules)
        if (r.when.on === 'member' && r.when.member === m.key && r.when.event === e.kind && !rt.firedRules.includes(r.id)) await this.fire(g, r)
      await this.maybeEnd(g)
    })
  }

  private async fire(g: LiveGroup, r: GroupRule): Promise<void> {
    const rt = g.rec.runtime!
    rt.firedRules.push(r.id)
    await this.event(g, 'rule', `Rule ${r.id} fired — ${describeGroupRule(r, (k) => this.nameOf(g, k))}${rt.pnl != null ? ` (combined P&L ${fmtUsd(rt.pnl)})` : ''}`, {
      ruleId: r.id,
      pnl: rt.pnl,
    })
    for (const a of r.then) {
      const targets = (k?: string) => g.rec.spec.members.filter((m) => !k || m.key === k).filter((m) => workers.liveState(m.workerId))
      switch (a.do) {
        case 'closeAll':
          for (const m of targets()) await workers.close(g.userId, m.workerId, `group rule ${r.id}`)
          break
        case 'close':
          for (const m of targets(a.member)) await workers.close(g.userId, m.workerId, `group rule ${r.id}`)
          break
        case 'cancelEntries':
          for (const m of targets(a.member)) await workers.cancelEntries(g.userId, m.workerId, `group rule ${r.id}`)
          break
        case 'notify':
          await this.notify(g, a.message)
          break
      }
    }
  }

  private async notify(g: LiveGroup, text: string): Promise<void> {
    await this.event(g, 'notify', text)
    try {
      const { token, chatId } = await db.getTelegramConfig(g.userId)
      if (token && chatId) await tgSend(token, chatId, `🤖 ${g.rec.name} (group)\n${text}`)
    } catch (e) {
      await this.event(g, 'notify-failed', `Telegram: ${msg(e)}`)
    }
  }

  /** Combined P&L: realized of every member + open shares at the last IBKR price. */
  private async evaluatePnl(g: LiveGroup): Promise<void> {
    let total = 0
    for (const m of g.rec.spec.members) {
      const s = workers.liveState(m.workerId)
      if (!s) {
        total += this.ended.get(m.workerId) ?? 0
        continue
      }
      if (s.open === 0) {
        total += s.realized
        continue
      }
      const px = this.lastPx.get(m.workerId)
      if (px == null) return // an open member without a price yet: no verdict
      total += workers.pnlOf(m.workerId, px) ?? 0
    }
    const rt = g.rec.runtime!
    const pnl = round2(total)
    const changed = pnl !== rt.pnl
    rt.pnl = pnl
    rt.pnlAt = Date.now()
    for (const r of g.rec.spec.rules)
      if (r.when.on === 'pnl' && !rt.firedRules.includes(r.id) && (r.when.op === '<=' ? pnl <= r.when.value : pnl >= r.when.value)) await this.fire(g, r)
    if (changed) await this.persist(g)
  }

  private async maybeEnd(g: LiveGroup): Promise<void> {
    if (g.rec.spec.members.some((m) => workers.liveState(m.workerId))) return
    const rows = await Promise.all(g.rec.spec.members.map((m) => db.getWorkerRow(m.workerId)))
    if (rows.some((r) => r && MEMBER_ACTIVE.includes(r.status as never))) return
    const filled = rows.some((r) => r?.status === 'done')
    if (g.rec.spec.rules.some((r) => r.when.on === 'pnl')) await this.evaluatePnl(g).catch(() => {})
    await this.event(g, 'ended', filled ? 'Every member has ended' : 'Ended without a fill', { filled })
    await this.finish(g, filled ? 'done' : 'cancelled', null)
    this.untrack(g)
  }

  private housekeepAt = 0
  private async housekeep(): Promise<void> {
    for (const gid of [...this.pnlDue]) {
      const g = this.live.get(gid)
      this.pnlDue.delete(gid)
      if (g) void this.enqueue(gid, () => this.evaluatePnl(g))
    }
    for (const g of this.live.values()) void this.enqueue(g.id, () => this.maybeEnd(g))
    if (Date.now() - this.housekeepAt < 60_000) return
    this.housekeepAt = Date.now()
    for (const r of await db.listWorkerGroupRowsByStatus(['draft'])) {
      const rec = toRecord(r)
      const members = await Promise.all(rec.spec.members.map((m) => db.getWorkerRow(m.workerId)))
      // The members expire on their own clock (market entries sooner) — the group follows the first.
      if (members.some((w) => !w || w.status !== 'draft')) {
        for (const m of rec.spec.members) await workers.reject(r.user_id, m.workerId, { viaGroup: true, why: 'Its group expired' })
        await this.finish({ id: r.id, rec }, 'expired', null)
      }
    }
  }

  /* ── reads ─────────────────────────────────────────────────────────── */

  async list(userId: string): Promise<GroupRecord[]> {
    return (await db.listWorkerGroupRows(userId)).map((r) => this.live.get(r.id)?.rec ?? toRecord(r))
  }

  async detail(userId: string, gid: string): Promise<GroupDetail | null> {
    const row = await db.getWorkerGroupRow(gid)
    if (!row || row.user_id !== userId) return null
    const rec = this.live.get(gid)?.rec ?? toRecord(row)
    const members = (await Promise.all(rec.spec.members.map((m) => workers.detail(userId, m.workerId)))).filter((w): w is WorkerDetail => !!w)
    return { ...rec, members }
  }

  groupOfWorker(workerId: string): string | null {
    return this.byWorker.get(workerId) ?? null
  }
}

export const groups = new GroupDesk()

// keep the type import meaningful for type-only builds
export type { WorkerSpec }
