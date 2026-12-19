import { startDayTape } from './lib/day-tape'
import { CLIENT_ID } from './lib/ibkr/client'
import { MODEL_IDS } from '../shared/models'
import { validTz } from '../shared/schedule'
import { forgetZone } from './lib/user-zone'
import { tradeNotify } from './lib/workers/trade-notify'
import { workerCallbacks } from './lib/workers/callbacks'
import { groups } from './lib/workers/groups'
import { isCommissionPlan } from '../shared/fees'
import { serve } from '@hono/node-server'
import { serveStatic } from '@hono/node-server/serve-static'
import { Hono, type Context } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { logger } from 'hono/logger'
import { streamSSE } from 'hono/streaming'
import { onUserEvent } from './lib/user-events'
import { env, isProd, hasXai, hasEodhd } from './env'
import { getSettings, saveSettings, searchAllMessages, countUsers, initDb, sealPlainTelegramTokens } from './db'
import { ensureSetupCode, setupCodeFile } from './lib/setup-code'
import type { AppSettings } from '../shared/types'
import { authMiddleware, requireAuth, requireAdmin, csrfGuard } from './auth'
import { auth } from './routes/auth'
import { admin } from './routes/admin'
import { chat } from './routes/chat'
import { chats } from './routes/chats'
import { projects } from './routes/projects'
import { memory } from './routes/memory'
import { market } from './routes/market'
import { portfolio } from './routes/portfolio'
import { telegram } from './routes/telegram'
import { tasks } from './routes/tasks'
import { bridge } from './routes/bridge'
import { skills, mcp } from './routes/integrations'
import { robinhoodRoute } from './routes/robinhood'
import { broker } from './routes/broker'
import { workersRoute } from './routes/workers'
import { watchersRoute } from './routes/watchers'
import { watchEngine } from './lib/watch/engine'
import { xaiOauthRoute } from './routes/xai-oauth'
import { agents as agentsRoute } from './routes/agents'
import { stt as sttRoute } from './routes/stt'
import { connectors as connectorsRoute } from './routes/connectors'
import { invites as invitesRoute } from './routes/invites'
import { initInvitesDb } from './lib/invites'
import { initConnectorsDb } from './lib/mcp-connect'
import { initAgentsDb, purgeTempChats } from './lib/agents/db'
import { initTableDb } from './lib/agents/table-db'
import { resumeTables } from './ai/table-run'
import { ordersRoute } from './routes/orders'
import { desk } from './lib/orders/desk'
import { startSnapshotJob } from './lib/snapshots'
import { startEodhdMeter } from './lib/eodhd-meter'
import { startTaskScheduler } from './lib/tasks'
import { attachBrowserBridge } from './lib/browser-bridge'
import { startBrokerSupervisor } from './lib/ibkr/client'
import { startRobinhoodSupervisor } from './lib/robinhood/broker'
import { workers } from './lib/workers/engine'
import { copyRoute } from './routes/copy'
import { copy } from './lib/copy/engine'
import { initCopyDb } from './lib/copy/db'
import { initFedDb, startFed } from './lib/copy/fed'
import { fedRoute } from './routes/fed'
import { keysRoute } from './routes/keys'
import { catalogInfo, refreshCatalog, startCatalog } from './lib/model-catalog'
import { DEFAULT_MODEL } from '../shared/models'
import { initKeysDb, loadKeys } from './lib/keys'
import { loadOptions, options } from './lib/options'
import { sweepWorkingFiles } from './lib/sandbox'

// The Telegram bot token is a secret — never send it to the client. Expose only a
// "configured" flag and the (non-secret) chat ID.
function publicSettings(s: AppSettings): AppSettings {
  return { ...s, telegramBotToken: '', telegramConfigured: (s.telegramBotToken ?? '').trim().length > 0 }
}

const app = new Hono()
// The request log: one-time secrets in an address (an invitation link, a sign-in's code and state, a token in
// the query) are cut out before a line is written — logs are kept, copied and read by more than the user.
const redactLine = (s: string) =>
  s.replace(/(\/(?:invite|join)\/)[^\s/?]+/g, '$1…').replace(/([?&](?:code|state|token|access_token|id_token)=)[^&\s]+/gi, '$1…')
app.use('*', logger((line, ...rest) => console.log(redactLine(line), ...rest)))

const api = new Hono()
// How big a request may be. Every route is small but two: a chat message carries its attachments (up to the
// composer's 10 × 50 MB, base64), speech to text a recording. Without a limit, one request — even to a route
// that needs no sign-in — could fill the memory of the process that also runs the brokers and the workers.
const MB = 1024 * 1024
const tooBig = (c: Context) => c.json({ error: 'That request is too large.' }, 413)
const limitChat = bodyLimit({ maxSize: 1024 * MB, onError: tooBig })
const limitStt = bodyLimit({ maxSize: 26 * MB, onError: tooBig })
const limitRest = bodyLimit({ maxSize: 4 * MB, onError: tooBig })
api.use('*', (c, next) => {
  const p = c.req.path
  return (p === '/api/chat' || p.startsWith('/api/chat/') ? limitChat : p === '/api/stt' || p.startsWith('/api/stt/') ? limitStt : limitRest)(c, next)
})
api.use('*', authMiddleware)
api.use('*', csrfGuard)

// ── public ───────────────────────────────────────────────
api.get('/health', (c) =>
  c.json({ ok: true, xai: hasXai, eodhd: hasEodhd, model: DEFAULT_MODEL }),
)
api.route('/auth', auth)
// Another installation, for copying across servers: known by its signature, not by a session.
api.route('/fed', fedRoute)

// ── everything below requires a logged-in user ───────────
api.use('*', requireAuth)
api.use('/admin/*', requireAdmin)
api.route('/admin', admin)
api.route('/keys', keysRoute)
// The models on offer (asked from xAI, kept in the database): the app chooses among them in Settings.
api.get('/models', (c) => c.json({ ...catalogInfo(), newest: DEFAULT_MODEL }))
api.post('/models/refresh', async (c) => (c.get('user')!.role === 'admin' ? c.json({ ...(await refreshCatalog()), ...catalogInfo(), newest: DEFAULT_MODEL }) : c.json({ error: 'Only whoever runs this server' }, 403)))

api.get('/settings', async (c) => c.json(publicSettings(await getSettings(c.get('user')!.id))))
api.post('/settings', async (c) => {
  const patch = (await c.req.json().catch(() => ({}))) as Partial<AppSettings>
  // The token is write-only: a blank value means "leave unchanged" so saving other
  // settings never wipes it. To clear it, use POST /telegram/disconnect.
  if (typeof patch.telegramBotToken === 'string') {
    const t = patch.telegramBotToken.trim()
    if (t) patch.telegramBotToken = t
    else delete patch.telegramBotToken
  }
  if ('commissionPlan' in patch && !isCommissionPlan(patch.commissionPlan)) delete patch.commissionPlan
  if ('agentLang' in patch && patch.agentLang !== 'Türkçe' && patch.agentLang !== 'English') delete patch.agentLang
  if ('timeZone' in patch && !(typeof patch.timeZone === 'string' && validTz(patch.timeZone))) delete patch.timeZone
  forgetZone(c.get('user')!.id)
  if ('model' in patch && patch.model != null && !(MODEL_IDS as string[]).includes(patch.model)) delete patch.model
  if ('insurance' in patch) {
    const i = patch.insurance as Partial<AppSettings['insurance']> | undefined
    const st = i?.stall
    const stallOk =
      st == null ||
      (typeof st.on === 'boolean' &&
        typeof st.sigmas === 'number' &&
        st.sigmas >= 0.5 &&
        st.sigmas <= 5 &&
        [50, 60, 70, 80, 90].includes(st.confidence) &&
        (st.way == null || (Number.isInteger(st.way) && st.way >= 50 && st.way <= 99)) &&
        (st.minutes == null || (Number.isInteger(st.minutes) && st.minutes >= 5 && st.minutes <= 1950)))
    const ok =
      !!i &&
      typeof i.on === 'boolean' &&
      typeof i.protectOthers === 'boolean' &&
      (i.basis === 'own' || i.basis === 'first') &&
      Number.isInteger(i.level) &&
      i.level! >= 50 &&
      i.level! <= 99 &&
      stallOk
    if (ok)
      patch.insurance = {
        on: i!.on!,
        level: i!.level!,
        basis: i!.basis!,
        protectOthers: i!.protectOthers!,
        ...(st ? { stall: { on: st.on, sigmas: st.sigmas, way: st.way ?? null, confidence: st.confidence, minutes: st.minutes ?? null } } : {}),
      }
    else delete patch.insurance
  }
  if ('band' in patch) {
    const b = patch.band as Partial<AppSettings['band']> | undefined
    const side = (x: unknown) => x === 'wait' || x === 'notify' || x === 'skipDay' || x === 'pause' || x === 'cancel'
    const w = b?.window
    const m = b?.margin
    const ok =
      !!b &&
      side(b.below) &&
      side(b.above) &&
      (b.confirm === 'live' || b.confirm === '5m') &&
      Number.isInteger(b.skipOpenMin) &&
      b.skipOpenMin! >= 0 &&
      b.skipOpenMin! <= 120 &&
      Number.isInteger(b.stopBeforeCloseMin) &&
      b.stopBeforeCloseMin! >= 0 &&
      b.stopBeforeCloseMin! <= 120 &&
      typeof b.premarket === 'boolean' &&
      typeof b.dailyNote === 'boolean' &&
      !!w &&
      (w.kind === 'gtc' || (w.kind === 'sessions' && Number.isInteger(w.count) && w.count >= 1 && w.count <= 60)) &&
      !!m &&
      (m.kind === 'auto' ||
        (m.kind === 'usd' && typeof m.usd === 'number' && m.usd > 0 && m.usd <= 100) ||
        (m.kind === 'pct' && typeof m.pct === 'number' && m.pct > 0 && m.pct <= 5))
    if (ok)
      patch.band = {
        window: w!.kind === 'sessions' ? { kind: 'sessions', count: w!.count } : { kind: 'gtc' },
        below: b!.below!,
        above: b!.above!,
        skipOpenMin: b!.skipOpenMin!,
        stopBeforeCloseMin: b!.stopBeforeCloseMin!,
        premarket: b!.premarket!,
        dailyNote: b!.dailyNote!,
        confirm: b!.confirm!,
        margin: m!.kind === 'usd' ? { kind: 'usd', usd: m!.usd } : m!.kind === 'pct' ? { kind: 'pct', pct: m!.pct } : { kind: 'auto' },
      }
    else delete patch.band
  }
  if ('compactAt' in patch) {
    const v = patch.compactAt as unknown
    if (!(v === null || v === 'window' || v === 200_000 || v === 300_000 || v === 400_000)) delete patch.compactAt
  }
  if ('copy' in patch) {
    const cp = patch.copy as Partial<NonNullable<AppSettings['copy']>> | undefined
    if (cp && typeof cp.allow === 'boolean') patch.copy = { allow: cp.allow }
    else delete patch.copy
  }
  if ('automation' in patch) {
    const a = patch.automation as Partial<AppSettings['automation']> | undefined
    const int = (v: unknown, lo: number, hi: number) => Number.isInteger(v) && (v as number) >= lo && (v as number) <= hi
    if (a && int(a.wakeBudget, 0, 1000) && int(a.aiPerChat, 0, 50) && typeof a.aiSchedule === 'boolean')
      patch.automation = { wakeBudget: a.wakeBudget!, aiPerChat: a.aiPerChat!, aiSchedule: a.aiSchedule }
    else delete patch.automation
  }
  return c.json(publicSettings(await saveSettings(c.get('user')!.id, patch)))
})
api.get('/search', async (c) => c.json(await searchAllMessages(c.get('user')!.id, c.req.query('q') ?? '')))
// Server → app pushes (an automation woke the AI in a chat, tasks / watchers changed).
api.get('/events', (c) => {
  const userId = c.get('user')!.id
  return streamSSE(c, async (stream) => {
    let open = true
    const off = onUserEvent(userId, (e) => {
      if (open) void stream.writeSSE({ event: 'event', data: JSON.stringify(e) }).catch(() => (open = false))
    })
    stream.onAbort(() => {
      open = false
      off()
    })
    await stream.writeSSE({ event: 'hello', data: '{}' })
    while (open) {
      await stream.sleep(15_000)
      if (open) await stream.writeSSE({ event: 'ping', data: '{}' }).catch(() => (open = false))
    }
    off()
  })
})
api.route('/chat', chat)
api.route('/chats', chats)
api.route('/projects', projects)
api.route('/memory', memory)
api.route('/market', market)
api.route('/portfolio', portfolio)
api.route('/telegram', telegram)
api.route('/tasks', tasks)
api.route('/bridge', bridge)
api.route('/skills', skills)
api.route('/mcp', mcp)
// Brokers: every user works on their own. Robinhood = the caller's own link; IBKR (one gateway
// session, the admin's) is refused to anyone else inside the route.
api.route('/broker/robinhood', robinhoodRoute)
api.route('/broker', broker)
// Trade workers and orders: each user's own, at their own broker (every method takes the user).
api.route('/workers', workersRoute)
// Watchers and scans (workers that never trade) run on the shared market-data key — admin only.
api.use('/watchers/*', requireAdmin)
api.use('/watchers', requireAdmin)
api.route('/watchers', watchersRoute)
api.route('/orders', ordersRoute)
// Copy trading: a follower's own copies (their own broker, their own limits); the leader sees names only.
api.route('/copy', copyRoute)
// Grok subscription login: each user's own xAI plan pays for their runs.
api.route('/xai-oauth', xaiOauthRoute)
// The agents structure: workspaces, agents, folders, group chats, temporary chats.
api.route('/agents', agentsRoute)
// Speech to text for the composer.
api.route('/stt', sttRoute)
// The user's own MCP servers, with the sign-in a server may ask for.
api.route('/connectors', connectorsRoute)
// Invitations: the only way a new person gets an account of their own.
api.route('/invites', invitesRoute)

app.route('/api', api)

// In production the Hono server also serves the built SPA (incl. /c/<id> routes).
if (isProd) {
  // Cache policy (set after the static handler builds the response, keyed off the result):
  //  • fingerprinted bundles under /assets/ are immutable → cache a year
  //  • any HTML (index.html / SPA fallback) must NEVER be cached, else the browser keeps
  //    loading a stale index.html that points at an old bundle hash and never sees deploys.
  app.use('*', async (c, next) => {
    await next()
    if (c.req.path.startsWith('/assets/')) {
      c.header('Cache-Control', 'public, max-age=31536000, immutable')
    } else if ((c.res.headers.get('content-type') ?? '').includes('text/html')) {
      c.header('Cache-Control', 'no-cache, no-store, must-revalidate')
    }
  })
  app.use('/assets/*', serveStatic({ root: './dist' }))
  app.use('/*', serveStatic({ root: './dist' }))
  app.get('*', serveStatic({ path: './dist/index.html' }))
}

// Bring up the schema before we accept any request, then start the background jobs.
async function start() {
  await initDb()
  await sealPlainTelegramTokens().then((n) => n && console.log(`[vault] sealed ${n} Telegram token(s) kept in plain text before`)).catch((e) => console.error('[vault] sealing Telegram tokens:', e))
  await initAgentsDb()
  await initTableDb()
  await initConnectorsDb()
  await initInvitesDb()
  await initCopyDb()
  await initFedDb()
  await initKeysDb()
  await loadKeys() // (a market-data key entered in the app takes the place of the environment's)
  await startCatalog() // (which models xAI offers now: the newest is the default)
  await loadOptions() // (the installation's general options, set in Settings)
  // Temporary chats are kept a day; the old ones are cleared now and every hour.
  void purgeTempChats().catch(() => {})
  // The day's tape: minute candles of what people hold and watch, kept through the trading day (the live process only).
  if (CLIENT_ID === 0 || process.env.DAY_TAPE === '1') void startDayTape().catch((e) => console.error('[tape]', e instanceof Error ? e.message : e))
  // Working files nobody touched for a long time are cleared, once a day (the live process only; agents' own folders and deliverables stay).
  if (CLIENT_ID === 0) {
    const sweep = () => void sweepWorkingFiles(options.scratchDays).then((r) => r.files && console.log(`[sandbox] cleared ${r.files} working file(s) not touched for ${options.scratchDays} days (${Math.round(r.bytes / 1024 / 1024)} MB)`), () => undefined)
    setTimeout(sweep, 10 * 60_000).unref?.()
    setInterval(sweep, 24 * 3600_000).unref?.()
  }
  setInterval(() => void purgeTempChats().catch(() => {}), 3600_000).unref()
  startEodhdMeter() // counts every EODHD call by source; hourly summary in the log
  startSnapshotJob()
  // The engine subscribes to IBKR events before the session starts, so nothing is missed.
  await workers.start()
  await desk.start()
  await groups.start()
  // Leader fills are mirrored by exactly ONE process (a smoke boot shares the database); COPY_ENGINE=1 forces it.
  if (CLIENT_ID === 0 || process.env.COPY_ENGINE === '1') {
    await copy.start()
    // (the links to other servers belong to the same one process)
    await startFed().catch((e) => console.warn('[copy] the links to other servers did not start:', e instanceof Error ? e.message : e))
  }
  // Only the live app (IBKR client 0) messages the user — a smoke boot on another client id shares
  // the database and would send every notification twice. TRADE_NOTIFY=1 forces it (local tests).
  if (CLIENT_ID === 0 || process.env.TRADE_NOTIFY === '1') {
    // Scheduled tasks run in the live app only — a smoke-test boot (another client id) must never run them too.
    startTaskScheduler()
    await watchEngine.start() // watchers + scans message the user and wake the AI — the live app only
    tradeNotify.start()
    workerCallbacks.start() // a worker calling the AI back (an AI run) — the live app only, like its messages
  }
  startBrokerSupervisor()
  // Robinhood's order book is worked by exactly ONE process: a second one (a smoke boot shares the
  // database) would work the same orders a second time. The live app only; ROBINHOOD_BROKER=1 forces it.
  if (CLIENT_ID === 0 || process.env.ROBINHOOD_BROKER === '1') startRobinhoodSupervisor()

  const server = serve({ fetch: app.fetch, port: env.PORT, hostname: env.HOST }, async (info) => {
    const users = await countUsers()
    console.log(`\n  ▒ Libera server  →  http://localhost:${info.port}`)
    console.log(
      `  xAI:   ${hasXai ? 'a key in the environment' : 'no key in the environment — each person signs in with Grok or adds a key in Apps'} · newest model ${DEFAULT_MODEL}`,
    )
    console.log(`  EODHD: ${hasEodhd ? 'ready' : 'NO KEY'}`)
    if (users > 0) console.log(`  Auth:  ${users} user(s)\n`)
    else {
      // Nobody has an account yet: the first one is made with a code from here, not by whoever arrives first.
      const code = await ensureSetupCode()
      console.log(`  Auth:  first-run setup — open the app and make the first account with this setup code:\n\n           ${code}\n\n         (it is also in ${setupCodeFile}, readable by this server's user only)\n`)
    }
  })
  // A table that was in the middle of a job when the server went down takes it up again from its board
  // (the live process only: a second process on the same database must not work the same job twice).
  if (CLIENT_ID === 0) setTimeout(() => void resumeTables().then((n) => n && console.log(`[table] took up ${n} job(s) that were in the middle of being worked`), () => undefined), 8000).unref?.()
  // Browser bridge: lets a user's own browser read pages on the server's behalf.
  if (env.WEB_FETCH_BROWSER_BRIDGE) attachBrowserBridge(server as unknown as import('node:http').Server)
}

start().catch((err) => {
  console.error('[startup] failed:', err)
  process.exit(1)
})
