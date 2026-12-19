/**
 * The AI's watcher and scan tools — workers that never trade. A watcher tells the user and/or wakes
 * the AI in this chat when a market condition on a stock holds; a scan runs a market filter on a
 * schedule and reacts to NEW hits. Both are admin-only for now (like trade workers), live the moment
 * they are made (they place no orders), and are listed with Pause / Delete in the chat and on the
 * Workers page.
 */
import { nanoid } from 'nanoid'
import * as db from '../db'
import { ScanSpecSchema, WatchSpecSchema, type ScanSpec, type WatchSpec, type WatcherRecord } from '../../shared/watch'
import { epochToLocal, localToEpoch, nextRun, nextRuns, scheduleFromInput } from '../../shared/schedule'
import { alsoTheirs, userZone } from '../lib/user-zone'
import { publish } from '../lib/user-events'
import type { ToolEvent } from '../../shared/types'
import type { LocalToolContext, LocalToolResult } from './tools'
import { indicatorJsonSchema as indicator, instrumentJsonSchema as instrument, operandJsonSchema as operand } from './worker-tools'

export const WATCH_TOOL_NAMES = new Set(['watch_create', 'scan_create', 'watch_list', 'watch_update', 'watch_delete', 'scan_run'])
const MAX_ACTIVE = 25
const engine = async () => (await import('../lib/watch/engine')).watchEngine
const words = async () => await import('../lib/watch/words')

const trigger = {
  type: 'object',
  additionalProperties: false,
  description:
    'Set `on` and ONLY that kind’s fields. Examples:\n' +
    '{"on":"price","op":"<=","value":99.5} — this stock (or instrument {...}) trades at/below 99.50\n' +
    '{"on":"range","low":100.3,"high":101.5} — the price is inside the zone (side "outside" = out of it)\n' +
    '{"on":"move","op":"<=","pct":-3} — down 3%+ today vs the prior close (from "open" = vs today’s open)\n' +
    '{"on":"indicator","left":{"kind":"rsi","period":14},"op":"<=","right":30} — live; crossAbove / crossBelow for crosses\n' +
    '{"on":"indicator","left":{"kind":"price"},"op":"crossAbove","right":{"kind":"sma","period":200},"at":"close"} — a daily close above SMA 200\n' +
    '{"on":"open","op":"<=","pct":-3} — a session opens 3%+ below the prior close (or value: a price)\n' +
    '{"on":"daily","at":"15:45"} — each session from 15:45 ET (with guards: judge the day then)\n' +
    '{"on":"time","at":"2026-10-02 09:25"} — a moment (ET)',
  properties: {
    on: { type: 'string', enum: ['price', 'range', 'move', 'indicator', 'open', 'daily', 'time'] },
    instrument,
    left: indicator,
    op: { type: 'string', enum: ['>=', '<=', 'crossAbove', 'crossBelow'] },
    right: operand,
    value: { type: 'number' },
    low: { type: 'number' },
    high: { type: 'number' },
    side: { type: 'string', enum: ['inside', 'outside'] },
    pct: { type: 'number' },
    from: { type: 'string', enum: ['prevClose', 'open'] },
    at: { type: 'string', description: 'indicator: live|close · daily: "HH:MM" ET · time: "YYYY-MM-DD HH:MM" ET' },
  },
  required: ['on'],
}
const guard = {
  type: 'object',
  additionalProperties: false,
  description: 'kind "price" {instrument?, op, value}; kind "indicator" {left, op: >= | <=, right, at: live|close, not?}.',
  properties: {
    kind: { type: 'string', enum: ['price', 'indicator'] },
    instrument,
    left: indicator,
    op: { type: 'string', enum: ['>=', '<='] },
    right: operand,
    value: { type: 'number' },
    at: { type: 'string', enum: ['live', 'close'] },
    not: { type: 'boolean' },
  },
  required: ['kind'],
}
const watchSpec = {
  type: 'object',
  additionalProperties: false,
  properties: {
    name: { type: 'string', description: 'Short name, e.g. "PAYX bölge + yapı".' },
    symbol: { type: 'string', description: 'The stock (or index with secType IND: SPX, NDX, VIX, RUT, DJI).' },
    secType: { type: 'string', enum: ['STK', 'IND'] },
    note: { type: 'string', description: 'The plan and why these levels — you read it when woken.' },
    hours: { type: 'string', enum: ['session', 'extended', 'always'], description: 'When price rules are checked: US session (default), 04:00–20:00 ET, or 24/7.' },
    rules: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'string' },
          when: trigger,
          if: { type: 'array', items: guard },
          then: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              description: 'do "notify" {message} (Telegram + this chat, with the live numbers) · "askAI" {message} (wake YOU in this chat with that question) · "pause" · "end".',
              properties: { do: { type: 'string', enum: ['notify', 'askAI', 'pause', 'end'] }, message: { type: 'string' } },
              required: ['do'],
            },
          },
          repeat: {
            type: 'object',
            additionalProperties: false,
            description: 'Leave out = fire once. mode "rearm" = each time it BECOMES true again; "while" = every cooldownMin while it holds; max = at most N times.',
            properties: { mode: { type: 'string', enum: ['rearm', 'while'] }, cooldownMin: { type: 'integer' }, max: { type: 'integer' } },
          },
        },
        required: ['id', 'when', 'then'],
      },
    },
    until: { type: 'string', description: 'Ends by itself then: "YYYY-MM-DD HH:MM" ET.' },
  },
  required: ['name', 'symbol', 'rules'],
}
const scanSpec = {
  type: 'object',
  additionalProperties: false,
  properties: {
    name: { type: 'string' },
    note: { type: 'string', description: 'What the scan is for — you read it when you analyze the hits.' },
    universe: {
      type: 'object',
      additionalProperties: false,
      description:
        'kind "list" {preset?: sp500 | nasdaq100 | dow30 | watchlist | portfolio, symbols?: [...]} — checked on live prices (best for intraday); ' +
        'kind "screener" {filters: [[field, op, value], …], signals?, sort?, limit ≤ 100} — EODHD screener: fundamentals and 1/5-day returns as of the LAST CLOSE ' +
        '(it picks the candidates; `where` then judges them on live prices; thin OTC names under 50k shares a day are dropped); ' +
        'fields: market_capitalization, earnings_share, dividend_yield, refund_1d_p, refund_5d_p, adjusted_close, avgvol_1d, avgvol_200d, exchange ("us"), sector, industry. ALWAYS add ["exchange","=","us"].',
      properties: {
        kind: { type: 'string', enum: ['list', 'screener'] },
        preset: { type: 'string', enum: ['sp500', 'nasdaq100', 'dow30', 'watchlist', 'portfolio'] },
        symbols: { type: 'array', items: { type: 'string' } },
        filters: { type: 'array', items: { type: 'array', items: {} } },
        signals: { type: 'string' },
        sort: { type: 'string' },
        limit: { type: 'integer' },
      },
      required: ['kind'],
    },
    where: {
      type: 'array',
      description:
        'Every hit must meet all: {"on":"change","op":"<=","pct":-5} today vs the prior close · {"on":"gap","op":"<=","pct":-3} · {"on":"price","op":">=","value":10} · ' +
        '{"on":"fromHigh","op":"<=","pct":-25} (≥ 25% under the 52-week high) · {"on":"rvol","op":">=","value":2} · {"on":"rsi","op":"<=","value":30} · ' +
        '{"on":"sma","period":200,"side":"above"} · {"on":"marketCap","op":">=","value":10000000000} (screener universes).',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          on: { type: 'string', enum: ['change', 'gap', 'price', 'fromHigh', 'rvol', 'rsi', 'sma', 'marketCap'] },
          op: { type: 'string', enum: ['>=', '<='] },
          pct: { type: 'number' },
          value: { type: 'number' },
          period: { type: 'integer' },
          side: { type: 'string', enum: ['above', 'below'] },
        },
        required: ['on'],
      },
    },
    schedule: {
      type: 'object',
      description:
        'When it runs — the task schedule language: e.g. {"kind":"interval","every":"15m","window":"session"}, {"kind":"market","event":"close","offsetMin":20}, ' +
        '{"kind":"daily","times":["09:35","12:00","15:30"],"days":"trading"}. At least a minute apart.',
    },
    newOnly: { type: 'boolean', description: 'Default true: only names not seen in the last cooldownDays trigger.' },
    cooldownDays: { type: 'integer' },
    maxHits: { type: 'integer', description: 'At most this many hits per run are reported / analyzed (default 8).' },
    action: { type: 'string', enum: ['notify', 'askAI', 'both'], description: 'notify = the list; askAI = you analyze the new hits in this chat; both (default).' },
    rank: { type: 'string', enum: ['change', 'gap', 'fromHigh', 'rvol', 'marketCap'], description: 'Order of hits: biggest drop today (default), gap, distance from the high, relative volume, size.' },
  },
  required: ['name', 'universe', 'schedule'],
}

export const watchToolSchemas = [
  {
    type: 'function' as const,
    name: 'watch_create',
    description:
      'Set a WATCHER on a stock: a worker that never trades. When a rule holds it tells the user (Telegram + this chat, with the live ' +
      'numbers) and/or wakes YOU in this chat to look at it (news, the plan) — or pauses / ends. Data: EODHD real-time US trades ' +
      '(pre/after-hours too), independent of IBKR. Use it when the user wants to be alerted / woken when something happens ("… ' +
      'bölgeye girerse haber ver", "99.50’yi kırarsa bana sor", "%3 düşerse", "RSI 30’un altına inerse", "açılışta gap down olursa"), or ' +
      'when you (in a wakeup) need to catch a level the moment it trades. It is live at once (no approval — it places no orders); tell ' +
      'the user what it watches and how it reaches them. Every level the user states becomes a rule; the note is never executed.\n' +
      'Example — PAYX zone 100.30–101.50 (tell + wake me each time it enters, at most every 30 min), structure break ≤ 99.50 (tell and ' +
      'end), no-chase ≥ 102.20 (tell once):\n' +
      '{"name":"PAYX bölge","symbol":"PAYX","hours":"extended","note":"…","rules":[{"id":"zone","when":{"on":"range","low":100.3,"high":101.5},' +
      '"then":[{"do":"notify","message":"PAYX alım bölgesinde"},{"do":"askAI","message":"Bölgeye girdi — haber / hacim ne diyor, plan geçerli mi?"}],' +
      '"repeat":{"mode":"rearm","cooldownMin":30}},{"id":"break","when":{"on":"price","op":"<=","value":99.5},"then":[{"do":"notify","message":"Yapı kırıldı (≤ 99.50)"},{"do":"end"}]},' +
      '{"id":"chase","when":{"on":"price","op":">=","value":102.2},"then":[{"do":"notify","message":"102.20 üstü — kovalama"}]}]}',
    parameters: { type: 'object', additionalProperties: false, properties: { spec: watchSpec }, required: ['spec'] },
  },
  {
    type: 'function' as const,
    name: 'scan_create',
    description:
      'Set a market SCAN: a filter over many stocks on a schedule (seconds to yearly) that reacts only to NEW hits — the list to the ' +
      'user and/or YOU analyzing them in this chat (why each dropped; justified vs fear-selling). Use it for "piyasayı tara, … olanları ' +
      'bul ve haber ver", a daily fear-selling screen, "S&P 500’de %5+ düşenler". runNow: true also runs it once now and returns the ' +
      'hits to you. Live at once; tell the user what, when and how.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: { spec: scanSpec, runNow: { type: 'boolean' } },
      required: ['spec'],
    },
  },
  {
    type: 'function' as const,
    name: 'watch_list',
    description: 'The user’s watchers and scans — this chat’s (default) or all — with their status, rules in words and last fires / hits.',
    parameters: { type: 'object', additionalProperties: false, properties: { scope: { type: 'string', enum: ['this_chat', 'all'] } } },
  },
  {
    type: 'function' as const,
    name: 'watch_update',
    description: 'Change a watcher or scan by id: spec = its full new spec (read it with watch_list first; change only what is asked), status = active | paused | done.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: { id: { type: 'string' }, spec: { type: 'object' }, status: { type: 'string', enum: ['active', 'paused', 'done'] } },
      required: ['id'],
    },
  },
  {
    type: 'function' as const,
    name: 'watch_delete',
    description: 'Delete a watcher or scan by id.',
    parameters: { type: 'object', additionalProperties: false, properties: { id: { type: 'string' } }, required: ['id'] },
  },
  {
    type: 'function' as const,
    name: 'scan_run',
    description: 'Run a scan now and get its hits (all of them, best first; they count as seen, so the schedule won’t report them again as new).',
    parameters: { type: 'object', additionalProperties: false, properties: { id: { type: 'string' } }, required: ['id'] },
  },
]

type Result = LocalToolResult
const zodErrors = (e: { issues: { path: (string | number)[]; message: string }[] }) => e.issues.map((i) => `${i.path.join('.') || 'spec'}: ${i.message}`)

/** A scan's loose input → a checked spec (the schedule in the task language, at least a minute apart). */
function checkScan(raw: unknown, now: number): { ok: true; spec: ScanSpec } | { ok: false; errors: string[] } {
  const r = (raw && typeof raw === 'object' ? { ...(raw as Record<string, unknown>) } : {}) as Record<string, unknown>
  const s = scheduleFromInput(r.schedule, now)
  if (!s.ok) return { ok: false, errors: s.errors.map((e) => `schedule.${e}`) }
  r.schedule = s.schedule
  const p = ScanSpecSchema.safeParse(r)
  if (!p.success) return { ok: false, errors: zodErrors(p.error) }
  const runs = nextRuns(p.data.schedule, now, { created: now }, 6)
  if (!runs.length) return { ok: false, errors: ['schedule: no future runs'] }
  for (let i = 1; i < runs.length; i++) if (runs[i] - runs[i - 1] < 60_000) return { ok: false, errors: ['schedule: scans run at least a minute apart'] }
  return { ok: true, spec: p.data }
}

async function brief(w: WatcherRecord) {
  const wd = await words()
  const base = { id: w.id, kind: w.kind, name: w.name, status: w.status, madeBy: w.createdBy, chat: w.chatId }
  if (w.kind === 'scan') {
    const s = w.spec as ScanSpec
    return { ...base, scan: wd.scanText(s), next: w.nextRunAt ? `${epochToLocal(w.nextRunAt, 'America/New_York')} ET` : null, lastHits: (w.runtime.lastHits ?? []).slice(0, 8).map((h) => h.symbol), spec: s }
  }
  const s = w.spec as WatchSpec
  return {
    ...base,
    symbol: s.symbol,
    hours: wd.HOURS_TEXT[s.hours],
    rules: s.rules.map((r) => ({ id: r.id, text: wd.ruleText(r, s.symbol), fires: w.runtime.rules[r.id]?.fires ?? 0, done: !!w.runtime.rules[r.id]?.done })),
    spec: s,
  }
}

export async function executeWatchTool(name: string, args: Record<string, unknown>, ctx: LocalToolContext): Promise<Result> {
  const event: ToolEvent = { id: nanoid(8), name, status: 'running', input: args }
  const done = (output: Record<string, unknown>, label: string): Result => ({ output, event: { ...event, status: 'done', label, output } })
  const fail = (error: string, extra: Record<string, unknown> = {}): Result => {
    const output = { ok: false, error, ...extra }
    return { output, event: { ...event, status: 'error', label: `${name} — ${error.slice(0, 90)}`, output } }
  }
  const user = ctx.userId ? await db.getUserById(ctx.userId) : null
  if (!user || user.role !== 'admin') return fail('Watchers and scans are available to the admin account only.')
  if (ctx.taskRun || (ctx.depth ?? 0) > 0) return fail('Watchers are set from the main chat or a wakeup, not a report run or a sub-agent.')
  const wake = ctx.wake
  const chatId = wake?.chatId ?? ctx.rootChatId ?? ctx.chatId ?? null
  const eng = await engine()
  const now = Date.now()
  const mine = async (id: string) => {
    const w = await db.getWatcher(id)
    if (!w || w.userId !== user.id) return 'not found'
    if (wake && w.chatId !== wake.chatId) return 'from a wakeup you can change only this chat’s watchers'
    return w
  }

  if (name === 'watch_list') {
    const all = (await db.listWatchers(user.id)).filter((w) => args.scope === 'all' || !chatId || w.chatId === chatId).filter((w) => w.status !== 'done' || now - w.updatedAt < 3 * 86_400_000)
    return done({ watchers: await Promise.all(all.map(brief)) }, `${all.length} watcher(s)`)
  }

  if (name === 'watch_delete') {
    const w = await mine(String(args.id ?? ''))
    if (typeof w === 'string') return fail(w)
    await db.deleteWatcher(w.id)
    await eng.reload(w.id)
    publish(user.id, { type: 'watchers' })
    return done({ ok: true, deleted: w.id }, `Deleted “${w.name}”`)
  }

  if (name === 'scan_run') {
    const w = await mine(String(args.id ?? ''))
    if (typeof w === 'string') return fail(w)
    if (w.kind !== 'scan') return fail('that is a watcher, not a scan')
    const { runScanOnce } = await import('../lib/watch/scan')
    const res = await runScanOnce(w.spec as ScanSpec, user.id)
    const rt = w.runtime
    const seen = (rt.seen ??= {})
    for (const h of res.hits) seen[h.symbol] = now
    rt.lastHits = res.hits.slice(0, 25)
    rt.lastRunAt = now
    await db.updateWatcher(w.id, { runtime: rt })
    await db.addWatcherEvent(w.id, 'run', `Run from chat: ${res.universe} names, ${res.hits.length} hits`)
    await eng.reload(w.id)
    return done({ ok: true, universe: res.universe, checked: res.checked, hits: res.hits.slice(0, 30) }, `Scan — ${res.hits.length} hit(s)`)
  }

  if (name === 'watch_update') {
    const w = await mine(String(args.id ?? ''))
    if (typeof w === 'string') return fail(w)
    if (args.spec !== undefined) {
      if (w.kind === 'scan') {
        const c = checkScan(args.spec, now)
        if (!c.ok) return fail('The scan does not check — fix these and call again.', { errors: c.errors })
        await db.updateWatcher(w.id, { spec: c.spec, name: c.spec.name, nextRunAt: nextRun(c.spec.schedule, now, { created: w.createdAt }) })
      } else {
        const p = WatchSpecSchema.safeParse(args.spec)
        if (!p.success) return fail('The watcher does not check — fix these and call again.', { errors: zodErrors(p.error) })
        // Rules that stay keep their history; a changed rule starts fresh.
        const rt = w.runtime
        const old = new Map((w.spec as WatchSpec).rules.map((r) => [r.id, JSON.stringify(r)]))
        for (const r of p.data.rules) if (old.get(r.id) !== JSON.stringify(r)) delete rt.rules[r.id]
        await db.updateWatcher(w.id, { spec: p.data, name: p.data.name, runtime: rt, endsAt: p.data.until ? localToEpoch(p.data.until, 'America/New_York') : null })
      }
      await db.addWatcherEvent(w.id, 'edit', `Changed by the AI${wake ? ' in a wakeup' : ''}`)
    }
    const status = args.status
    if (status === 'active' || status === 'paused' || status === 'done') {
      const fresh = (await db.getWatcher(w.id))!
      await eng.setStatus(fresh, status, `set by the AI${wake ? ' in a wakeup' : ''}`)
    } else await eng.reload(w.id)
    const after = (await db.getWatcher(w.id))!
    return done({ ok: true, watcher: await brief(after) }, `Updated “${after.name}”`)
  }

  // create (watch / scan)
  const active = (await db.listWatchers(user.id)).filter((w) => w.status === 'active')
  if (active.length >= MAX_ACTIVE) return fail(`there are already ${active.length} active watchers and scans (the limit is ${MAX_ACTIVE}) — end or delete some first`)
  if (wake) {
    const settings = await db.getSettings(user.id)
    if (!settings.automation.aiSchedule) return fail('the user turned off AI-made follow-ups (Settings → Automations) — say what you would watch instead')
    const here = active.filter((w) => w.chatId === wake.chatId && w.createdBy === 'ai').length
    if (here >= settings.automation.aiPerChat) return fail(`this chat already has ${here} active AI-made watchers (the limit is ${settings.automation.aiPerChat})`)
  }
  if (!chatId) return fail('no chat to report into')

  if (name === 'scan_create') {
    const c = checkScan(args.spec, now)
    if (!c.ok) return fail('The scan does not check — fix these and call again.', { errors: c.errors })
    const w = await db.createWatcher({ userId: user.id, chatId, kind: 'scan', name: c.spec.name, spec: c.spec, createdBy: 'ai', nextRunAt: nextRun(c.spec.schedule, now, { created: now }) })
    await db.addWatcherEvent(w.id, 'created', `Made by the AI${wake ? ' in a wakeup' : ''}`)
    await eng.reload(w.id)
    let first: Record<string, unknown> = {}
    if (args.runNow) {
      const { runScanOnce } = await import('../lib/watch/scan')
      const res = await runScanOnce(c.spec, user.id)
      const rt = w.runtime
      rt.seen = Object.fromEntries(res.hits.map((h) => [h.symbol, now]))
      rt.lastHits = res.hits.slice(0, 25)
      rt.lastRunAt = now
      await db.updateWatcher(w.id, { runtime: rt })
      await eng.reload(w.id)
      first = { firstRun: { universe: res.universe, checked: res.checked, hits: res.hits.slice(0, 20) } }
    }
    const wd = await words()
    return done(
      {
        ok: true,
        scanId: w.id,
        scan: wd.scanText(c.spec),
        nextRuns: await userZone(ctx.userId).then((tz) => nextRuns(c.spec.schedule, now, { created: now }, 3).map((t) => `${epochToLocal(t, 'America/New_York')} ET${alsoTheirs(t, tz)}`)),
        ...first,
        note: 'Tell the user in a sentence or two what it scans, when, and how new hits reach them; its card is under your reply (Pause / Delete).',
      },
      `Scan — ${c.spec.name}`,
    )
  }

  // watch_create
  const p = WatchSpecSchema.safeParse(args.spec)
  if (!p.success) return fail('The watcher does not check — fix these and call again.', { errors: zodErrors(p.error) })
  const spec = p.data
  const endsAt = spec.until ? localToEpoch(spec.until, 'America/New_York') : null
  const w = await db.createWatcher({ userId: user.id, chatId, kind: 'watch', name: spec.name, spec, createdBy: 'ai', endsAt })
  await db.addWatcherEvent(w.id, 'created', `Made by the AI${wake ? ' in a wakeup' : ''}`)
  await eng.reload(w.id)
  // Give the data a moment, then say what each rule sees now.
  await new Promise((r) => setTimeout(r, 1500))
  const now2 = eng.preview(spec)
  const wd = await words()
  return done(
    {
      ok: true,
      watcherId: w.id,
      hours: wd.HOURS_TEXT[spec.hours],
      rules: now2.map((r) => ({ id: r.id, text: r.text, now: r.now ?? 'no data yet', holdsNow: r.holds })),
      note:
        'FIRST compare `rules` with what the user asked: a level missing or wrong → watch_update it now. A rule with holdsNow = true fires ' +
        'on the next check (within seconds) — say so if that was not meant. Then tell the user in one or two sentences what it watches and ' +
        'how it reaches them (Telegram + this chat; you get woken for askAI rules). Its card with Pause / Delete is under your reply.',
    },
    `Watcher — ${spec.name}`,
  )
}
