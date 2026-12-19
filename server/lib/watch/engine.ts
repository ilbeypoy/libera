/**
 * The watcher engine — workers that never trade.
 *
 * WATCHERS: every 2 seconds each active watcher's rules are judged on EODHD data (lib/watch/market):
 * price / range / today's move / indicators within its hours; the open, a daily time and a moment
 * on their own clock. A rule fires once, or repeats — "rearm" each time its condition BECOMES true,
 * "while" every cooldown while it holds — and its actions tell the user (Telegram + the chat), wake
 * the AI in the watcher's chat (lib/wake.ts: the daily budget, a live stream, quiet checks), pause
 * or end it. A rule's fire is saved BEFORE its actions run, so a restart never fires it twice.
 *
 * SCANS: a market filter (lib/watch/scan) on its own schedule (shared/schedule — claimed atomically
 * like tasks); only NEW hits (not seen for `cooldownDays`) are reported and/or analyzed by the AI.
 */
import { EventEmitter } from 'node:events'
import { nanoid } from 'nanoid'
import * as db from '../../db'
import { etToEpoch, fmtPx } from '../workers/compile'
import { etClock, indicatorTimeframe, readIndicator, type Reading } from '../workers/indicators'
import { atr14Of, isExpr, type Indicator, type Instrument, type Operand, type PriceExpr } from '../../../shared/worker'
import { describeSchedule, epochToLocal, marketHours, nextRun, zonedParts, zonedToEpoch } from '../../../shared/schedule'
import {
  isScan,
  type ScanHit,
  type ScanSpec,
  type WatchAction,
  type WatchRule,
  type WatchRuleState,
  type WatchRuleView,
  type WatchSpec,
  type WatcherDetail,
  type WatcherRecord,
  type WatcherStatus,
} from '../../../shared/watch'
import { wake } from '../wake'
import { chatLink, plain, sendTelegram } from '../notify'
import { withEodhdSource } from '../eodhd-meter'
import { publish } from '../user-events'
import { watchMarket, type WatchMarket } from './market'
import { runScanOnce } from './scan'
import { HOURS_TEXT, conditionText, ruleText, scanText } from './words'
import { alsoTheirs, userLang, userZone } from '../user-zone'

const PASS_MS = 2000
const AI_PER_DAY = 12
const AI_GAP_MS = 2 * 60_000
const ET = 'America/New_York'

type Rec = WatcherRecord & { userId: string }
interface Live {
  rec: Rec
  /** Per rule: the last judgement in words (the card shows it). */
  views: Map<string, { holds: boolean | null; now: string | null }>
  lastAi: number
}

const pct = (x: number) => `${x > 0 ? '+' : ''}${x.toFixed(2)}%`
const etDate = (ms: number) => etClock(ms).date
/** Eastern time, and the user's own clock beside it when that is another one. */
const momentText = (ms: number, tz: string | null = null) => `${epochToLocal(ms, ET).slice(0, 19)} ET${alsoTheirs(ms, tz)}`

/** Is it inside the watcher's hours now? */
function inHours(hours: WatchSpec['hours'], now: number): boolean {
  if (hours === 'always') return true
  const p = zonedParts(now, ET)
  const h = marketHours(p.date)
  if (!h) return false
  return hours === 'session' ? p.sec >= h.open && p.sec < h.close : p.sec >= h.premarket && p.sec < h.afterhours
}

export class WatchEngine extends EventEmitter {
  private live = new Map<string, Live>()
  private started = false
  private passing = false
  private scanning = new Set<string>()
  private market: WatchMarket = watchMarket
  private clock: () => number = () => Date.now()

  /** Tests: a fake market and clock. */
  __set(o: { market?: WatchMarket; clock?: () => number }): void {
    if (o.market) this.market = o.market
    if (o.clock) this.clock = o.clock
  }
  /** Tests: one evaluation pass now (one user's watchers only). */
  async __pass(onlyUser?: string): Promise<void> {
    await this.pass(onlyUser)
  }
  __busy(): boolean {
    return this.scanning.size > 0
  }

  async start(): Promise<void> {
    if (this.started) return
    this.started = true
    for (const r of await db.listActiveWatchers()) this.live.set(r.id, { rec: r, views: new Map(), lastAi: 0 })
    setInterval(() => void withEodhdSource('watch', () => this.pass()), PASS_MS).unref?.()
    setInterval(() => void withEodhdSource('watch', () => this.market.poll()), 5_000).unref?.()
  }

  /** A watcher was made or changed: take it (again) from the database. */
  async reload(id: string): Promise<void> {
    const r = await db.getWatcher(id)
    const cur = this.live.get(id)
    if (!r || r.status !== 'active') {
      this.live.delete(id)
    } else this.live.set(id, { rec: r, views: cur?.views ?? new Map(), lastAi: cur?.lastAi ?? 0 })
    if (r) publish(r.userId, { type: 'watchers' })
  }

  private async pass(onlyUser?: string): Promise<void> {
    if (this.passing) return
    this.passing = true
    try {
      const now = this.clock()
      for (const l of [...this.live.values()]) {
        if (onlyUser && l.rec.userId !== onlyUser) continue
        try {
          if (l.rec.endsAt != null && now >= l.rec.endsAt) {
            await this.setStatus(l.rec, 'done', 'its end time came')
            continue
          }
          if (l.rec.kind === 'scan') await this.scanDue(l, now)
          else await this.evaluate(l, now)
        } catch (e) {
          console.error('[watch]', l.rec.id, e instanceof Error ? e.message : e)
        }
      }
    } finally {
      this.passing = false
    }
  }

  /* ── watchers ─────────────────────────────────────────────────────── */

  private own(spec: WatchSpec): Instrument {
    return { symbol: spec.symbol, secType: spec.secType }
  }

  private instruments(spec: WatchSpec): Instrument[] {
    const out = new Map<string, Instrument>()
    const add = (i?: Instrument) => {
      const x = i ?? this.own(spec)
      out.set(`${x.secType}:${x.symbol}`, x)
    }
    add()
    const ind = (i: Indicator) => add(i.instrument)
    const opnd = (o: Operand) => {
      if (typeof o === 'number') return
      if (isExpr(o)) ind(o.of)
      else ind(o)
    }
    for (const r of spec.rules) {
      const w = r.when
      if (w.on === 'price' || w.on === 'range' || w.on === 'move') add(w.instrument)
      if (w.on === 'indicator') {
        ind(w.left)
        opnd(w.right)
      }
      for (const g of r.if) {
        if (g.kind === 'price') add(g.instrument)
        else {
          ind(g.left)
          opnd(g.right)
        }
      }
    }
    return [...out.values()]
  }

  private reading(spec: WatchSpec, ind: Indicator, mode: 'live' | 'close', now: number): Reading | null {
    if (ind.kind === 'entry') return null
    const inst = ind.instrument ?? this.own(spec)
    const live = this.market.price(inst)?.price ?? null
    if (ind.kind === 'price' && mode === 'live') return live != null ? { now: live, prev: null, barT: null } : null
    const bars = this.market.bars(inst, indicatorTimeframe(ind))
    if (!bars) return null
    const s = this.market.session(inst)
    return readIndicator(ind, mode, { bars, live, vwapBars: ind.kind === 'vwap' ? bars : null, session: { open: s.open, high: s.high, low: s.low }, now })
  }

  private operand(spec: WatchSpec, o: Operand | PriceExpr, mode: 'live' | 'close', now: number): Reading | null {
    if (typeof o === 'number') return { now: o, prev: o, barT: null }
    if (!isExpr(o)) return this.reading(spec, o, mode, now)
    const base = this.reading(spec, o.of, mode, now)
    const off = o.offset
    if (!base || !off) return base
    let shift: (v: number) => number
    if (off.usd != null) shift = (v) => v + off.usd!
    else if (off.pct != null) shift = (v) => v * (1 + off.pct! / 100)
    else {
      const a = this.reading(spec, atr14Of(o), 'close', now)
      if (!a) return null
      shift = (v) => v + off.atr! * a.now
    }
    return { now: shift(base.now), prev: base.prev != null ? shift(base.prev) : null, barT: base.barT }
  }

  /** Does the rule's trigger hold now, and what does it look at (null = its data hasn't arrived). */
  private trigger(l: Live, rule: WatchRule, st: WatchRuleState, now: number): { holds: boolean | null; text: string | null } {
    const spec = l.rec.spec as WatchSpec
    const t = rule.when
    const px = (i?: Instrument) => this.market.price(i ?? this.own(spec))
    const name = (i?: Instrument) => (i ?? this.own(spec)).symbol
    const today = etDate(now)
    const firedToday = st.lastAt != null && etDate(st.lastAt) === today
    switch (t.on) {
      case 'price': {
        const p = px(t.instrument)
        if (!p) return { holds: null, text: null }
        return { holds: t.op === '>=' ? p.price >= t.value : p.price <= t.value, text: `${name(t.instrument)} ${fmtPx(p.price)}` }
      }
      case 'range': {
        const p = px(t.instrument)
        if (!p) return { holds: null, text: null }
        const inside = p.price >= t.low && p.price <= t.high
        return { holds: t.side === 'inside' ? inside : !inside, text: `${name(t.instrument)} ${fmtPx(p.price)} (${inside ? 'inside' : p.price < t.low ? 'below' : 'above'} ${fmtPx(t.low)}–${fmtPx(t.high)})` }
      }
      case 'move': {
        const inst = t.instrument ?? this.own(spec)
        const p = px(inst)
        const s = this.market.session(inst)
        const base = t.from === 'open' ? s.open : s.prevClose
        if (!p || !base) return { holds: null, text: null }
        const m = ((p.price - base) / base) * 100
        return { holds: t.op === '>=' ? m >= t.pct : m <= t.pct, text: `${name(inst)} ${fmtPx(p.price)} (${pct(m)} vs ${t.from === 'open' ? 'the open' : 'the prior close'})` }
      }
      case 'indicator': {
        const L = this.reading(spec, t.left, t.at, now)
        const R = this.operand(spec, t.right, t.at, now)
        if (!L || !R) return { holds: null, text: null }
        const text = `${L.now.toFixed(2)} vs ${R.now.toFixed(2)}`
        if (t.at === 'close') {
          // Only a bar that closed after the watcher started counts.
          const tfMs = t.left.timeframe === '1d' ? 16 * 3600_000 : ({ '5m': 300_000, '15m': 900_000, '1h': 3_600_000 } as const)[t.left.timeframe]
          if (L.barT == null || L.barT + tfMs <= l.rec.createdAt) return { holds: false, text }
          if (t.op === '>=') return { holds: L.now >= R.now, text }
          if (t.op === '<=') return { holds: L.now <= R.now, text }
          if (L.prev == null || R.prev == null) return { holds: false, text }
          return { holds: t.op === 'crossAbove' ? L.prev <= R.prev && L.now > R.now : L.prev >= R.prev && L.now < R.now, text }
        }
        if (t.op === '>=') return { holds: L.now >= R.now, text }
        if (t.op === '<=') return { holds: L.now <= R.now, text }
        const above = L.now > R.now
        const key = rule.id
        const was = l.rec.runtime.crossSide[key]
        l.rec.runtime.crossSide[key] = above
        if (was == null) return { holds: false, text }
        return { holds: t.op === 'crossAbove' ? !was && above : was && !above, text }
      }
      case 'open': {
        const h = marketHours(today)
        if (!h) return { holds: false, text: 'no session today' }
        const openAt = zonedToEpoch(ET, today, h.open)
        const closeAt = zonedToEpoch(ET, today, h.close)
        if (now < openAt || now >= closeAt || openAt < l.rec.createdAt || firedToday) return { holds: false, text: null }
        const s = this.market.session(this.own(spec))
        if (s.open == null || s.prevClose == null) return { holds: null, text: null }
        const ref = t.value ?? s.prevClose * (1 + (t.pct ?? 0) / 100)
        return { holds: t.op === '>=' ? s.open >= ref : s.open <= ref, text: `opened ${fmtPx(s.open)} (${pct(((s.open - s.prevClose) / s.prevClose) * 100)})` }
      }
      case 'daily': {
        const p = zonedParts(now, ET)
        const h = marketHours(p.date)
        const at = Number(t.at.slice(0, 2)) * 3600 + Number(t.at.slice(3, 5)) * 60
        if (!h || firedToday) return { holds: false, text: null }
        return { holds: p.sec >= at && p.sec < (at < h.close ? h.close : 20 * 3600), text: `${t.at} ET` }
      }
      case 'time': {
        const at = etToEpoch(t.at)
        return { holds: now >= at, text: `${t.at} ET` }
      }
    }
  }

  private guardsHold(l: Live, rule: WatchRule, now: number): boolean | null {
    const spec = l.rec.spec as WatchSpec
    for (const g of rule.if) {
      if (g.kind === 'price') {
        const p = this.market.price(g.instrument ?? this.own(spec))
        if (!p) return null
        if (!(g.op === '>=' ? p.price >= g.value : p.price <= g.value)) return false
        continue
      }
      const L = this.reading(spec, g.left, g.at, now)
      const R = this.operand(spec, g.right, g.at, now)
      if (!L || !R) return null
      const ok = g.op === '>=' ? L.now >= R.now : L.now <= R.now
      if (g.not ? ok : !ok) return false
    }
    return true
  }

  private async evaluate(l: Live, now: number): Promise<void> {
    const spec = l.rec.spec as WatchSpec
    this.market.want(this.instruments(spec))
    const open = inHours(spec.hours, now)
    let dirty = false
    for (const rule of spec.rules) {
      const st = (l.rec.runtime.rules[rule.id] ??= { fires: 0, lastAt: null, armed: true, done: false, holds: null })
      if (st.done) continue
      const clock = rule.when.on === 'time' || rule.when.on === 'daily' || rule.when.on === 'open'
      if (!clock && !open) {
        l.views.set(rule.id, { holds: null, now: l.views.get(rule.id)?.now ?? null })
        continue
      }
      const t = this.trigger(l, rule, st, now)
      const g = t.holds ? this.guardsHold(l, rule, now) : t.holds
      const holds = t.holds == null ? null : t.holds && g === true
      l.views.set(rule.id, { holds, now: t.text })
      if (holds == null) continue
      st.holds = holds
      if (!holds) {
        if (!st.armed) {
          st.armed = true
          dirty = true
        }
        continue
      }
      const r = rule.repeat
      const cool = st.lastAt == null || now - st.lastAt >= (r?.cooldownMin ?? 0) * 60_000
      const go = !r ? st.fires === 0 : cool && (r.mode === 'while' || st.armed)
      if (!go) continue
      st.fires++
      st.lastAt = now
      st.armed = false
      if (!r || (r.max != null && st.fires >= r.max)) st.done = true
      // Saved before the actions run: a restart never fires it twice.
      await db.updateWatcher(l.rec.id, { runtime: l.rec.runtime })
      dirty = false
      await this.fire(l, rule, t.text ?? '', now)
      if (!this.live.has(l.rec.id)) return
    }
    if (dirty) await db.updateWatcher(l.rec.id, { runtime: l.rec.runtime })
    // Every rule has fired for good: the watcher is done.
    if (spec.rules.every((r) => l.rec.runtime.rules[r.id]?.done)) await this.setStatus(l.rec, 'done', 'all its rules have fired')
  }

  private async fire(l: Live, rule: WatchRule, nowText: string, now: number): Promise<void> {
    const spec = l.rec.spec as WatchSpec
    const words = ruleText(rule, spec.symbol)
    await db.addWatcherEvent(l.rec.id, 'fire', `Rule ${rule.id} fired — ${nowText}`, { ruleId: rule.id, now: nowText })
    publish(l.rec.userId, { type: 'watchers' })
    this.emit('fire', { id: l.rec.id, ruleId: rule.id, now: nowText })
    const notify = rule.then.filter((a): a is Extract<WatchAction, { do: 'notify' }> => a.do === 'notify')
    const ask = rule.then.find((a): a is Extract<WatchAction, { do: 'askAI' }> => a.do === 'askAI')
    for (const a of notify) await this.tell(l, `👁 ${spec.name} — ${a.message}`, `${nowText} · ${momentText(now, await userZone(l.rec.userId))}`)
    if (ask) void this.askAI(l, rule, ask, words, nowText, now)
    for (const a of rule.then) {
      if (a.do === 'pause') {
        await this.tell(l, `⏸ ${spec.name} ${(await userLang(l.rec.userId)).tr ? 'duraklatıldı' : 'paused'}${a.message ? ` — ${a.message}` : ''}`, nowText)
        await this.setStatus(l.rec, 'paused', `rule ${rule.id}`)
        return
      }
      if (a.do === 'end') {
        await this.tell(l, `🏁 ${spec.name} bitti${a.message ? ` — ${a.message}` : ''}`, nowText)
        await this.setStatus(l.rec, 'done', `rule ${rule.id}`)
        return
      }
    }
  }

  /** A line for the user: into the watcher's chat and to Telegram. */
  private async tell(l: Live, head: string, detail: string): Promise<void> {
    const chatId = l.rec.chatId && (await db.getChat(l.rec.chatId)) ? l.rec.chatId : null
    if (chatId) {
      await db.addMessage({
        id: nanoid(),
        chatId,
        role: 'assistant',
        content: `${head}\n\n${detail}`,
        meta: { trigger: { kind: l.rec.kind, id: l.rec.id, title: l.rec.name } },
        createdAt: Date.now(),
      })
      publish(l.rec.userId, { type: 'wake', chatId, phase: 'done', title: l.rec.name })
    }
    await sendTelegram(l.rec.userId, `${head}\n${detail}${chatId ? `\n💬 ${chatLink(chatId)}` : ''}`)
  }

  private async askAI(l: Live, rule: WatchRule, a: { message: string }, words: string, nowText: string, now: number): Promise<void> {
    const spec = l.rec.spec as WatchSpec
    const rt = l.rec.runtime
    const day = etDate(now)
    if (rt.aiDay !== day) {
      rt.aiDay = day
      rt.aiCount = 0
    }
    if ((rt.aiCount ?? 0) >= AI_PER_DAY || now - l.lastAi < AI_GAP_MS) {
      await db.addWatcherEvent(l.rec.id, 'ask-ai-skip', `AI not woken: ${(rt.aiCount ?? 0) >= AI_PER_DAY ? `${AI_PER_DAY} AI wakeups today already` : 'the last one was under 2 minutes ago'}`)
      return
    }
    rt.aiCount = (rt.aiCount ?? 0) + 1
    l.lastAi = now
    await db.updateWatcher(l.rec.id, { runtime: rt })
    const chatId = await this.chatOf(l)
    const r = await wake({
      userId: l.rec.userId,
      source: 'watch',
      sourceId: l.rec.id,
      title: spec.name,
      chatId,
      trigger: `👁 ${spec.name} tetiklendi — ${nowText}`,
      prompt: watchPrompt(l.rec, spec, rule, a.message, words, nowText, now, { tz: await userZone(l.rec.userId), lang: (await userLang(l.rec.userId)).name }),
      aiMade: l.rec.createdBy === 'ai',
      telegram: { header: `👁 ${spec.name} — AI`, full: false },
    })
    await db.addWatcherEvent(l.rec.id, r.status === 'ok' ? 'ai' : `ai-${r.status}`, r.status === 'ok' ? `AI: ${plain(r.text).slice(0, 300)}` : r.text.slice(0, 300), { chatId: r.chatId })
    publish(l.rec.userId, { type: 'watchers' })
  }

  /** The watcher's chat — a new one when it has none (deleted, or made in the app). */
  private async chatOf(l: Live): Promise<string> {
    if (l.rec.chatId && (await db.getChat(l.rec.chatId))) return l.rec.chatId
    const chat = await db.createChat(`${l.rec.kind === 'scan' ? '📡' : '👁'} ${l.rec.name}`, null, null, l.rec.userId)
    await db.updateWatcher(l.rec.id, { chatId: chat.id })
    l.rec.chatId = chat.id
    return chat.id
  }

  async setStatus(rec: Pick<Rec, 'id' | 'userId' | 'kind' | 'spec' | 'createdAt' | 'runtime'>, status: WatcherStatus, why: string): Promise<void> {
    const patch: Parameters<typeof db.updateWatcher>[1] = { status }
    if (rec.kind === 'scan' && status === 'active') {
      const s = rec.spec as ScanSpec
      patch.nextRunAt = nextRun(s.schedule, this.clock(), { created: rec.createdAt })
    }
    // Resumed rules start armed again (a condition that held while paused fires when it next becomes true).
    if (status === 'active' && rec.kind === 'watch') {
      for (const st of Object.values(rec.runtime.rules)) st.armed = !st.holds
      patch.runtime = rec.runtime
    }
    await db.updateWatcher(rec.id, patch)
    await db.addWatcherEvent(rec.id, status, `${status === 'active' ? 'Resumed' : status === 'paused' ? 'Paused' : 'Ended'} — ${why}`)
    await this.reload(rec.id)
  }

  /* ── scans ────────────────────────────────────────────────────────── */

  private async scanDue(l: Live, now: number): Promise<void> {
    const due = l.rec.nextRunAt
    if (due == null || now < due || this.scanning.has(l.rec.id)) return
    const spec = l.rec.spec as ScanSpec
    const next = nextRun(spec.schedule, Math.max(now, due), { created: l.rec.createdAt })
    if (!(await db.claimScanRun(l.rec.id, due, next))) return
    l.rec.nextRunAt = next
    // A run due long ago (the server was down) is skipped, like a task's.
    if (now - due > 15 * 60_000) {
      await db.addWatcherEvent(l.rec.id, 'skipped', `Missed the run due ${momentText(due, await userZone(l.rec.userId))} — the server was down then`)
      if (next == null) await this.setStatus(l.rec, 'done', 'its schedule has no more runs')
      return
    }
    this.scanning.add(l.rec.id)
    void this.scan(l, false)
      .catch((e) => void db.addWatcherEvent(l.rec.id, 'error', `Scan failed: ${e instanceof Error ? e.message : String(e)}`))
      .finally(() => {
        this.scanning.delete(l.rec.id)
        if (next == null && this.live.has(l.rec.id)) void this.setStatus(l.rec, 'done', 'its schedule has no more runs')
      })
  }

  /** Run a scan now; report and / or analyze its new hits. */
  async scan(l: Live, manual: boolean): Promise<ScanHit[]> {
    const spec = l.rec.spec as ScanSpec
    const now = this.clock()
    const res = await withEodhdSource('scan', () => runScanOnce(spec, l.rec.userId, now))
    const rt = l.rec.runtime
    const seen = (rt.seen ??= {})
    const fresh = (s: string) => seen[s] == null || now - seen[s] > spec.cooldownDays * 86_400_000
    const hits = res.hits.map((h) => ({ ...h, isNew: fresh(h.symbol) }))
    for (const h of hits) seen[h.symbol] = now
    // Forget names not seen for 90 days.
    for (const [s, t] of Object.entries(seen)) if (now - t > 90 * 86_400_000) delete seen[s]
    rt.lastHits = hits.slice(0, 25)
    rt.lastRunAt = now
    await db.updateWatcher(l.rec.id, { runtime: rt })
    const report = (spec.newOnly ? hits.filter((h) => h.isNew) : hits).slice(0, spec.maxHits)
    await db.addWatcherEvent(
      l.rec.id,
      'run',
      `${manual ? 'Run now' : 'Ran'}: ${res.universe} names, ${res.checked} with prices, ${hits.length} hit${hits.length === 1 ? '' : 's'}${spec.newOnly ? `, ${hits.filter((h) => h.isNew).length} new` : ''}${report.length ? ` — ${report.map((h) => h.symbol).join(', ')}` : ''}`,
      { hits: hits.length, report: report.map((h) => h.symbol) },
    )
    publish(l.rec.userId, { type: 'watchers' })
    if (!report.length) return hits
    const table = report.map(hitLine).join('\n')
    const { tr } = await userLang(l.rec.userId)
    const found = tr ? `${report.length} ${spec.newOnly ? 'yeni ' : ''}sonuç` : `${report.length} ${spec.newOnly ? 'new ' : ''}${report.length === 1 ? 'hit' : 'hits'}`
    if (spec.action !== 'askAI') await this.tell(l, `📡 ${spec.name} — ${found}`, table)
    if (spec.action !== 'notify') {
      const rtAi = l.rec.runtime
      const day = etDate(now)
      if (rtAi.aiDay !== day) {
        rtAi.aiDay = day
        rtAi.aiCount = 0
      }
      if ((rtAi.aiCount ?? 0) < AI_PER_DAY) {
        rtAi.aiCount = (rtAi.aiCount ?? 0) + 1
        await db.updateWatcher(l.rec.id, { runtime: rtAi })
        const chatId = await this.chatOf(l)
        const r = await wake({
          userId: l.rec.userId,
          source: 'scan',
          sourceId: l.rec.id,
          title: spec.name,
          chatId,
          trigger: `📡 ${spec.name}: ${found} — ${report.map((h) => h.symbol).join(', ')}`,
          prompt: scanPrompt(l.rec, spec, report, res.universe, now, { tz: await userZone(l.rec.userId), lang: (await userLang(l.rec.userId)).name }),
          mode: 'expert',
          maxSteps: 30,
          aiMade: l.rec.createdBy === 'ai',
          telegram: { header: `📡 ${spec.name} — AI analizi`, full: true },
          budget: !manual,
        })
        await db.addWatcherEvent(l.rec.id, r.status === 'ok' ? 'ai' : `ai-${r.status}`, r.status === 'ok' ? `AI: ${plain(r.text).slice(0, 300)}` : r.text.slice(0, 300), { chatId: r.chatId })
      } else await db.addWatcherEvent(l.rec.id, 'ask-ai-skip', `AI not woken: ${AI_PER_DAY} AI analyses today already`)
    }
    return hits
  }

  async runScanNow(userId: string, id: string): Promise<{ ok: boolean; error?: string }> {
    const rec = await db.getWatcher(id)
    if (!rec || rec.userId !== userId || rec.kind !== 'scan') return { ok: false, error: 'scan not found' }
    if (this.scanning.has(id)) return { ok: false, error: 'it is running right now' }
    const l = this.live.get(id) ?? { rec, views: new Map(), lastAi: 0 }
    this.scanning.add(id)
    void this.scan(l, true)
      .catch((e) => void db.addWatcherEvent(id, 'error', `Scan failed: ${e instanceof Error ? e.message : String(e)}`))
      .finally(() => this.scanning.delete(id))
    return { ok: true }
  }

  /* ── views ────────────────────────────────────────────────────────── */

  async detail(userId: string, id: string): Promise<WatcherDetail | null> {
    const rec = await db.getWatcher(id)
    if (!rec || rec.userId !== userId) return null
    const l = this.live.get(id)
    const events = await db.listWatcherEvents(id, 30)
    const now = this.clock()
    if (isScan(rec.spec)) {
      const s = rec.spec
      return {
        ...rec,
        quote: null,
        rules: s.where.map((c, i) => ({ id: `c${i + 1}`, text: conditionText(c), now: null, holds: null, fires: 0, lastAt: null, done: false })),
        hoursText: scanText(s),
        checkingNow: this.scanning.has(id),
        scheduleText: describeSchedule(s.schedule),
        events,
      }
    }
    const spec = rec.spec
    const own = { symbol: spec.symbol, secType: spec.secType }
    this.market.want(this.instruments(spec))
    const p = this.market.price(own)
    const sess = this.market.session(own)
    const rules: WatchRuleView[] = spec.rules.map((r) => {
      const st = rec.runtime.rules[r.id]
      const v = l?.views.get(r.id)
      return { id: r.id, text: ruleText(r, spec.symbol), now: v?.now ?? null, holds: v?.holds ?? null, fires: st?.fires ?? 0, lastAt: st?.lastAt ?? null, done: !!st?.done }
    })
    return {
      ...rec,
      quote: p ? { price: p.price, changePct: sess.prevClose ? ((p.price - sess.prevClose) / sess.prevClose) * 100 : null, source: p.source, at: p.at } : null,
      rules,
      hoursText: HOURS_TEXT[spec.hours],
      checkingNow: rec.status === 'active' && inHours(spec.hours, now),
      scheduleText: null,
      events,
    }
  }

  /** Readings for a watcher that is not saved yet (the AI's draft): each rule's condition now. */
  preview(spec: WatchSpec, now = this.clock()): { id: string; text: string; now: string | null; holds: boolean | null }[] {
    const fake: Live = { rec: { id: 'preview', kind: 'watch', name: spec.name, status: 'active', chatId: null, chatTitle: null, createdBy: 'ai', spec, runtime: { rules: {}, crossSide: {} }, nextRunAt: null, endsAt: null, createdAt: now, updatedAt: now, userId: '' }, views: new Map(), lastAi: 0 }
    this.market.want(this.instruments(spec))
    return spec.rules.map((r) => {
      const st: WatchRuleState = { fires: 0, lastAt: null, armed: true, done: false, holds: null }
      const t = this.trigger(fake, r, st, now)
      const g = t.holds ? this.guardsHold(fake, r, now) : t.holds
      return { id: r.id, text: ruleText(r, spec.symbol), now: t.text, holds: t.holds == null ? null : t.holds && g === true }
    })
  }
}

function hitLine(h: ScanHit): string {
  const bits = [
    h.price != null ? fmtPx(h.price) : null,
    h.changePct != null ? pct(h.changePct) : null,
    h.gapPct != null ? `gap ${pct(h.gapPct)}` : null,
    h.fromHighPct != null ? `52h zirveden ${h.fromHighPct.toFixed(0)}%` : null,
    h.rsi != null ? `RSI ${h.rsi.toFixed(0)}` : null,
    h.rvol != null ? `hacim ${h.rvol.toFixed(1)}×` : null,
  ].filter(Boolean)
  return `${h.symbol}${h.name ? ` (${h.name.slice(0, 28)})` : ''} · ${bits.join(' · ')}`
}

/** The AI's instructions when a watcher wakes it. */
/** Whose clock and whose language a prompt is written for. */
type For = { tz: string | null; lang: string }
const ANYONE: For = { tz: null, lang: 'English' }

export function watchPrompt(rec: Rec, spec: WatchSpec, rule: WatchRule, question: string, words: string, nowText: string, now: number, who: For = ANYONE): string {
  return (
    `# WATCHER FIRED — “${spec.name}” (${rec.id}) on ${spec.symbol}\n` +
    `Rule ${rule.id}: ${words}\nWhat it saw: ${nowText} — ${momentText(now, who.tz)} (EODHD data).\n` +
    (spec.note ? `Why the watcher exists: ${spec.note}\n` : '') +
    `The question it asks you: ${question}\n\n` +
    `Do this:\n` +
    `1. Check it NOW with fresh data: the price and today's move, today's news on ${spec.symbol} (web_search / x_search), the levels ` +
    `(md_technicals; stock_profile if the trading tools are on) and the plan in the conversation above.\n` +
    `2. Answer briefly in the user's language: what happened, why (if you can tell), what it means for the plan, what you would do.\n` +
    `3. You may adjust this watcher (watch_update "${rec.id}": move a level, pause or end it) or schedule a follow-up here ` +
    `(schedule_create). A worker for this stock may get a change card (worker_draft with revises = its id) — the user approves it.\n` +
    `4. A false alarm with nothing worth their attention? Call wake_quiet with a one-line note instead of an answer.\n` +
    `No orders and no new workers from here.`
  )
}

/** The AI's instructions when a scan finds new names. */
export function scanPrompt(rec: Rec, spec: ScanSpec, hits: ScanHit[], universe: number, now: number, who: For = ANYONE): string {
  const rows = hits.map((h) => `- ${hitLine(h)}${h.sector ? ` · ${h.sector}` : ''}${h.marketCap ? ` · mcap $${(h.marketCap / 1e9).toFixed(1)}B` : ''}`).join('\n')
  return (
    `# SCAN RESULTS — “${spec.name}” (${rec.id}), ${momentText(now, who.tz)}\n` +
    `Filter: ${scanText(spec)}. ${universe} names checked; ${hits.length} ${spec.newOnly ? 'NEW ' : ''}hit(s):\n${rows}\n` +
    (spec.note ? `\nWhat this scan is for: ${spec.note}\n` : '') +
    `\nDo this:\n` +
    `1. For each hit, find out WHY it moved today (web_search / x_search for today's news, md_fundamentals / md_technicals for the ` +
    `numbers) — never guess.\n` +
    `2. Judge each against what this scan is for (its name and its filter say): does the move have a reason in the ` +
    `fundamentals or the news, or not? Name the evidence.\n` +
    `3. Rank the best opportunities (at most 3) with the levels that matter; say plainly which ones to skip and why.\n` +
    `4. For a name worth following you may set a watcher on its levels (watch_create) or schedule a re-check in this chat ` +
    `(schedule_create) — say so. No orders and no new workers from here.\n` +
    `Answer in ${who.lang}, compact: a short line per hit, then the ranking.`
  )
}

export const watchEngine = new WatchEngine()
