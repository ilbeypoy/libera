/*
 * Libera Bridge — background worker (Chrome MV3 service worker / Firefox event page).
 * It keeps one authenticated WebSocket to the user's OWN Libera server and reads web
 * pages for it, in this browser: a page an agent could not read from the server
 * (many sites answer a data centre differently from a person's browser) is read
 * here, the way the user would see it. Works with no Libera tab open.
 *
 * Two kinds of job, both a plain page view:
 *  • fetch  — a GET with no cookies; the response's bytes go back as they came.
 *  • render — the address is opened in a real tab, the page's own scripts run, the
 *             page is read at a person's pace (see the render handler below), and
 *             the finished document goes back. For pages that are built by scripts,
 *             and for sites that treat a visit with no reading in it as a robot.
 * What goes back is the page itself (HTML, or whatever the address serves). The
 * SERVER turns it into clean Markdown for the agent and keeps the full document in a
 * file. This is for the page or two an agent reads now and then for its owner, not
 * for collecting pages in bulk; the limits below keep it that way.
 *
 * SECURITY MODEL (this must never become a botnet):
 *  • Connects ONLY to the server URL the user configured — jobs can NEVER change it.
 *  • Jobs arrive ONLY over this extension-initiated WS; there is NO externally_connectable,
 *    so web pages cannot inject fetch commands. The only content scripts are the two
 *    of a render, registered for that page's site while it is read and removed after.
 *  • Every job is re-validated client-side (defense in depth): http(s) only, GET
 *    only, private/loopback/link-local hosts refused, size + time capped, and
 *    rate-limited (concurrency + per-minute + per-hour). A plain fetch sends NO
 *    cookies (credentials:'omit'). A rendered tab is an ordinary tab of this browser:
 *    it is only ever navigated to the address, never clicked or typed into — except
 *    the search box of a site listed in site-steps.js, by that site's own steps, with
 *    the words taken from the address and nothing else, and only when the user has
 *    switched "search sites the way I would" on (see handleSiteSearch).
 *  • The device token lives in chrome.storage.local, never exposed to pages.
 *  • The user can pause or revoke at any time (popup / site).
 */

// A person's pointer and keys (human-input.js) and the sites searched that way (site-steps.js). In Firefox these
// are listed before this file in the manifest; a Chrome service worker loads them here.
if (typeof importScripts === 'function') importScripts('human-input.js', 'site-steps.js')

const WS_PING_MS = 20_000
const JOB_TIMEOUT_MS = 25_000
const MAX_BYTES = 5_000_000
const MAX_CONCURRENT = 4
const MAX_PER_MIN = 40
const MAX_PER_HOUR = 500
const RECENT_KEEP = 25
// Render path (a real tab in which the page's own scripts run, read at a person's pace).
// Heavier than a plain fetch, so it gets its own small concurrency cap and its own time budget.
const RENDER_MAX_CONCURRENT = 2
const RENDER_TOTAL_TIMEOUT = 45_000 // hard cap on the whole in-tab render+read (the extractor runs at document_idle)
// A site's search, taken step by step: one at a time in this browser, with a person's gap between two of them.
const SITE_TOTAL_TIMEOUT = 75_000 // from the home page to the results read
const SITE_GAP_MS = [8_000, 20_000] // after one search ends, the next waits this long (a random point in it)
let siteChain = Promise.resolve()
let siteLastEnd = 0

let ws = null
let backoff = 1000
// The server pings every 20s; silence this long means a half-open socket (sleep, Wi-Fi
// change) that never fired onclose — drop it and reconnect instead of sitting "connected".
const WS_SILENCE_MS = 65_000
let lastInbound = 0
let inFlight = 0
let renderInFlight = 0
const renderJobs = new Map() // tabId → { resolve, timer } for the pending render's content-script result
const recentTimes = [] // ms timestamps of completed/attempted fetches (rate window)
let totalToday = 0
let dayStamp = ''
const recent = [] // {t, host, status, ok} — shown in popup

/* ── config (server URL + device token) ─────────────────────────────── */
async function getConfig() {
  const c = await chrome.storage.local.get(['serverUrl', 'token', 'paused', 'renderActive', 'siteSteps'])
  // renderActive=true → a rendered page opens in front. Default: in the background, so
  // that it never takes the user away from what they are doing.
  // siteSteps=true → a listed site's search is typed into its box (site-steps.js); off until the user turns it on.
  return {
    serverUrl: c.serverUrl || '',
    token: c.token || '',
    paused: !!c.paused,
    renderActive: c.renderActive === true,
    siteSteps: c.siteSteps === true,
  }
}

/** Could this browser type into a site's box at all: Chrome offers the input channel as a permission to ask for (it is
 *  not there until the user allows it); Firefox has none. */
function siteStepsPossible() {
  return (typeof LiberaInput !== 'undefined' && LiberaInput.available()) || (chrome.runtime.getManifest().optional_permissions || []).includes('debugger')
}

/** Can a site be searched step by step here: switched on, the browser has an input channel, and the user allowed it. */
async function siteStepsReady() {
  const cfg = await getConfig()
  if (!cfg.siteSteps || typeof LiberaInput === 'undefined' || !LiberaInput.available()) return false
  try {
    return await chrome.permissions.contains({ permissions: ['debugger'] })
  } catch {
    return false
  }
}

/* ── client-side SSRF guard (defense in depth; server guards too) ────── */
function isPrivateHost(host) {
  const h = (host || '').toLowerCase().replace(/^\[|\]$/g, '')
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) return true
  // literal IPv4
  const m = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/)
  if (m) {
    const [a, b] = [Number(m[1]), Number(m[2])]
    if (a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224) return true
  }
  // IPv6 loopback / unique-local / link-local
  if (h === '::1' || h === '::' || h.startsWith('fc') || h.startsWith('fd') || h.startsWith('fe8') || h.startsWith('fe9') || h.startsWith('fea') || h.startsWith('feb')) return true
  return false
}

function allowedByRate() {
  const cutoff = Date.now() - 60_000
  while (recentTimes.length && recentTimes[0] < cutoff) recentTimes.shift()
  const lastHour = recentTimes.filter((t) => t > Date.now() - 3_600_000).length
  return inFlight < MAX_CONCURRENT && recentTimes.length < MAX_PER_MIN && lastHour < MAX_PER_HOUR
}

function noteActivity(host, status, ok) {
  const today = new Date().toISOString().slice(0, 10)
  if (today !== dayStamp) {
    dayStamp = today
    totalToday = 0
  }
  totalToday++
  recent.unshift({ t: Date.now(), host, status, ok })
  if (recent.length > RECENT_KEEP) recent.pop()
}

/* ── the fetch handler (only reached for jobs from our authed WS) ────── */
async function handleFetch(job) {
  const reply = (o) => send({ type: 'result', jobId: job.jobId, ...o })
  let host = ''
  try {
    const u = new URL(job.url)
    host = u.hostname
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return reply({ ok: false, error: 'scheme not allowed' })
    if (isPrivateHost(host)) return reply({ ok: false, error: 'refused: private/loopback host' })
  } catch {
    return reply({ ok: false, error: 'bad url' })
  }
  if (!allowedByRate()) return reply({ ok: false, error: 'rate limited' })

  inFlight++
  recentTimes.push(Date.now())
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), Math.min(job.timeoutMs || JOB_TIMEOUT_MS, JOB_TIMEOUT_MS))
  try {
    const res = await fetch(job.url, {
      method: 'GET', // GET only — never POST/PUT on the user's behalf
      redirect: 'follow',
      credentials: 'omit', // never send the user's cookies → can't read their logged-in pages
      signal: ctrl.signal,
    })
    let buf = await res.arrayBuffer()
    let truncated = false
    if (buf.byteLength > MAX_BYTES) {
      buf = buf.slice(0, MAX_BYTES)
      truncated = true
    }
    noteActivity(host, res.status, res.status >= 200 && res.status < 400)
    reply({
      ok: res.status >= 200 && res.status < 400,
      status: res.status,
      finalUrl: res.url || job.url,
      contentType: res.headers.get('content-type') || '',
      bodyB64: abToB64(buf),
      truncated,
    })
  } catch (e) {
    noteActivity(host, 0, false)
    reply({ ok: false, error: e && e.name === 'AbortError' ? 'timeout' : 'fetch error' })
  } finally {
    inFlight--
    clearTimeout(timer)
  }
}

function abToB64(buf) {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf)
  let bin = ''
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000))
  return btoa(bin)
}

/* ── the render handler ──────────────────────────────────────────────────
 * Open the address in a REAL tab of this browser, the way its owner would open it: the
 * browser navigates and runs the page's own scripts, reading-pace.js goes in at document_start
 * (the pointer movement and small scrolls of a recorded 44-minute session of a person
 * reading), render-extract.js waits like a reader, scrolls through the page and hands the
 * finished document back, and the tab is closed. The server turns the document into
 * Markdown.
 *
 * What it is for: the page or two an agent reads now and then on its owner's behalf, so
 * that the owner's everyday browser and accounts are not taken for a robot. It is not a
 * tool for collecting pages in bulk: one ordinary page view at a time, GET navigation only,
 * at most two tabs at once, inside the rate limits above.
 */

/** Settle a pending render (first answer wins). */
function settleRender(tabId, msg) {
  const j = renderJobs.get(tabId)
  if (!j) return
  renderJobs.delete(tabId)
  clearTimeout(j.timer)
  j.resolve(msg)
}

/**
 * Called each time the render tab finishes loading a document. The two scripts are registered
 * for the site the address belongs to; this covers what that alone left to time out in silence:
 * an address that led to another site (the scripts do not run there: run the same two by hand),
 * an address that is a file and not a page, and an address that led off the public web.
 */
async function afterLoad(tabId, origin, seen) {
  if (!renderJobs.has(tabId)) return
  let landed = null
  try {
    landed = new URL((await chrome.tabs.get(tabId)).url)
  } catch {
    return
  }
  if (seen.has(landed.href)) return
  seen.add(landed.href)
  if ((landed.protocol !== 'http:' && landed.protocol !== 'https:') || isPrivateHost(landed.hostname)) {
    return settleRender(tabId, { error: 'the address led somewhere that is not a public web page' })
  }
  let kind = null
  try {
    const r = await chrome.scripting.executeScript({ target: { tabId }, func: () => document.contentType || 'text/html' })
    kind = r && r[0] && r[0].result
  } catch (e) {
    // (a PDF in the browser's own viewer, a browser error page: there is no document to read)
    return settleRender(tabId, { error: 'this page cannot be read in a tab (' + ((e && e.message) || 'no document') + ')' })
  }
  if (kind && !/html|xml|text\/plain/i.test(kind)) {
    return settleRender(tabId, { error: 'this address is a file (' + kind + '), not a page: it is read with a plain fetch' })
  }
  if (landed.origin !== origin) {
    try {
      await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, files: ['reading-pace.js'] })
      await chrome.scripting.executeScript({ target: { tabId }, files: ['page-clean.js', 'render-extract.js'] })
    } catch (e) {
      settleRender(tabId, { error: 'the page it led to cannot be read (' + ((e && e.message) || e) + ')' })
    }
  }
}

async function handleRender(job) {
  const reply = (o) => send({ type: 'result', jobId: job.jobId, via: 'render', ...o })
  let host = ''
  let origin = ''
  try {
    const u = new URL(job.url)
    host = u.hostname
    origin = u.origin
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return reply({ ok: false, error: 'scheme not allowed' })
    if (isPrivateHost(host)) return reply({ ok: false, error: 'refused: private/loopback host' })
  } catch {
    return reply({ ok: false, error: 'bad url' })
  }
  if (renderInFlight >= RENDER_MAX_CONCURRENT || !allowedByRate()) return reply({ ok: false, error: 'rate limited' })

  renderInFlight++
  inFlight++
  recentTimes.push(Date.now())
  const cfg = await getConfig()
  let tabId = null
  const paceId = 'lb-pace-' + job.jobId
  const extractId = 'lb-extract-' + job.jobId
  const seen = new Set()
  const onUpdated = (id, info) => id === tabId && info.status === 'complete' && afterLoad(tabId, origin, seen)
  const onRemoved = (id) => id === tabId && settleRender(tabId, { error: 'the tab was closed before the page could be read' })
  try {
    // reading-pace.js at document_start (runs before the page's scripts) + the extractor at
    // document_idle (fires right after the DOM is interactive — NOT after full load, so
    // there is no waiting on trackers/ads). The extractor posts the rendered DOM back via
    // a runtime message; it is correlated by sender.tab.id.
    await chrome.scripting.registerContentScripts([
      { id: paceId, matches: [origin + '/*'], js: ['reading-pace.js'], runAt: 'document_start', allFrames: true, persistAcrossSessions: false },
      { id: extractId, matches: [origin + '/*'], js: ['page-clean.js', 'render-extract.js'], runAt: 'document_idle', persistAcrossSessions: false },
    ])

    const tab = await chrome.tabs.create({ url: job.url, active: cfg.renderActive })
    tabId = tab.id

    // Wait for the extractor to post its result (or for one of the early endings, or time out).
    const result = await new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (renderJobs.delete(tabId)) resolve(null)
      }, RENDER_TOTAL_TIMEOUT)
      renderJobs.set(tabId, { resolve, timer })
      chrome.tabs.onUpdated.addListener(onUpdated)
      chrome.tabs.onRemoved.addListener(onRemoved)
      // (it may have finished loading before the listeners were there)
      chrome.tabs.get(tabId).then((t) => t && t.status === 'complete' && afterLoad(tabId, origin, seen), () => {})
    })

    if (!result || !result.html) {
      noteActivity(host, 0, false)
      return reply({ ok: false, error: result?.error ? 'render: ' + result.error : 'render: timed out' })
    }
    let bytes = new TextEncoder().encode(result.html)
    let truncated = false
    if (bytes.byteLength > MAX_BYTES) {
      bytes = bytes.slice(0, MAX_BYTES)
      truncated = true
    }
    noteActivity(host, result.status || 200, true)
    reply({
      ok: true,
      status: result.status || 200,
      finalUrl: result.finalUrl || job.url,
      contentType: 'text/html; charset=utf-8',
      bodyB64: abToB64(bytes),
      truncated,
    })
  } catch (e) {
    noteActivity(host, 0, false)
    reply({ ok: false, error: 'render error: ' + ((e && e.message) || e) })
  } finally {
    renderInFlight--
    inFlight--
    chrome.tabs.onUpdated.removeListener(onUpdated)
    chrome.tabs.onRemoved.removeListener(onRemoved)
    if (tabId != null) {
      const j = renderJobs.get(tabId)
      if (j) {
        clearTimeout(j.timer)
        renderJobs.delete(tabId)
      }
      chrome.tabs.remove(tabId).catch(() => {})
    }
    chrome.scripting.unregisterContentScripts({ ids: [paceId, extractId] }).catch(() => {})
  }
}

/* ── a site's search, step by step ───────────────────────────────────────
 * For an address site-steps.js knows (a Google results address): the site's home page is
 * opened in a tab, the pointer goes to its search box and clicks, the words are typed and
 * Enter pressed (human-input.js), and the results page is read like any rendered page. One
 * at a time, with a person's gap between two; the input channel is held only while
 * pointing and typing. What goes back says which site's steps were taken and which parts
 * of the address a person's search does not set (left to the person's own settings).
 */
function waitForTab(tabId, ok, ms, what) {
  return new Promise((resolve, reject) => {
    let done = false
    const finish = (f) => {
      if (done) return
      done = true
      clearTimeout(timer)
      chrome.tabs.onUpdated.removeListener(onUpd)
      chrome.tabs.onRemoved.removeListener(onRem)
      f()
    }
    const check = (t) => {
      try {
        if (t && t.status === 'complete' && t.url && ok(new URL(t.url))) finish(() => resolve(t))
      } catch {}
    }
    const onUpd = (id, _info, t) => id === tabId && check(t)
    const onRem = (id) => id === tabId && finish(() => reject(new Error('the tab was closed')))
    const timer = setTimeout(() => finish(() => reject(new Error(what))), ms)
    chrome.tabs.onUpdated.addListener(onUpd)
    chrome.tabs.onRemoved.addListener(onRem)
    chrome.tabs.get(tabId).then(check, () => {})
  })
}

function handleSiteSearch(job, plan) {
  // (one at a time: the next waits for the one before it, then for a person's gap)
  const run = siteChain.then(() => siteSearch(job, plan))
  siteChain = run.catch(() => {})
  return run
}

async function siteSearch(job, plan) {
  const reply = (o) => send({ type: 'result', jobId: job.jobId, via: 'render', steps: plan.site.id, left: plan.left, ...o })
  const home = new URL(plan.home)
  if (renderInFlight >= RENDER_MAX_CONCURRENT || !allowedByRate()) return reply({ ok: false, error: 'rate limited' })
  const started = Date.now()
  const gap = SITE_GAP_MS[0] + Math.random() * (SITE_GAP_MS[1] - SITE_GAP_MS[0])
  const wait = Math.max(0, siteLastEnd + gap - started)
  if (wait > 0) await new Promise((r) => setTimeout(r, wait))
  renderInFlight++
  inFlight++
  recentTimes.push(Date.now())
  const cfg = await getConfig()
  let tabId = null
  const left = () => SITE_TOTAL_TIMEOUT - (Date.now() - started - wait)
  try {
    // (reading-pace.js is not put in here: the pointer of these steps comes through the browser's own input, and a
    // movement a page script makes is one the site can tell apart — isTrusted false — next to it)
    const tab = await chrome.tabs.create({ url: plan.home, active: cfg.renderActive })
    tabId = tab.id
    const opened = await waitForTab(tabId, (u) => u.protocol === 'https:', Math.min(25_000, left()), 'the home page did not open')
    const at = new URL(opened.url)
    if (at.hostname !== home.hostname) throw new Error(`${plan.site.name} sent this browser to ${at.hostname} first (answer it there once, by hand)`)
    await new Promise((r) => setTimeout(r, 800 + Math.random() * 1700)) // the page just opened: a moment, as a person takes

    // Where the box is, and how big the view is (read with a plain look at the page — nothing runs through the input channel).
    const [{ result: spot }] = await chrome.scripting.executeScript({
      target: { tabId },
      func: (selectors) => {
        for (const sel of selectors) {
          for (const el of document.querySelectorAll(sel)) {
            const r = el.getBoundingClientRect()
            const st = getComputedStyle(el)
            if (r.width > 20 && r.height > 10 && st.visibility !== 'hidden' && st.display !== 'none') {
              return { x: r.left, y: r.top, w: r.width, h: r.height, filled: (el.value || '').length, vw: innerWidth, vh: innerHeight }
            }
          }
        }
        return null
      },
      args: [plan.site.box],
    })
    if (!spot) throw new Error(`the ${plan.site.name} search box was not found on its home page`)

    await LiberaInput.withTab(tabId, async (hands) => {
      // somewhere in the box, nearer its left half — where a person aims
      const x = spot.x + spot.w * (0.15 + Math.random() * 0.45)
      const y = spot.y + spot.h * (0.35 + Math.random() * 0.3)
      await hands.moveTo(x, y, { w: spot.vw, h: spot.vh })
      await hands.click()
      await new Promise((r) => setTimeout(r, 250 + Math.random() * 600))
      await hands.type(plan.words)
      await hands.press('Enter')
    })

    // The results: a look over them, then read like any page (the extractor is put in once the results are there).
    await waitForTab(tabId, (u) => plan.site.landed(u), Math.min(25_000, left()), 'the search did not start after Enter')
    await new Promise((r) => setTimeout(r, 500 + Math.random() * 1000))
    await LiberaInput.withTab(tabId, (hands) => hands.glance({ w: spot.vw, h: spot.vh }))
    const result = await new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (renderJobs.delete(tabId)) resolve(null)
      }, Math.max(5_000, left()))
      renderJobs.set(tabId, { resolve, timer })
      chrome.scripting.executeScript({ target: { tabId }, files: ['page-clean.js', 'render-extract.js'] }).catch((e) => settleRender(tabId, { error: 'the results could not be read (' + ((e && e.message) || e) + ')' }))
    })
    if (!result || !result.html) throw new Error(result?.error || 'the results were not read in time')
    let bytes = new TextEncoder().encode(result.html)
    let truncated = false
    if (bytes.byteLength > MAX_BYTES) {
      bytes = bytes.slice(0, MAX_BYTES)
      truncated = true
    }
    noteActivity(home.hostname, 200, true)
    reply({ ok: true, status: 200, finalUrl: result.finalUrl || job.url, contentType: 'text/html; charset=utf-8', bodyB64: abToB64(bytes), truncated })
  } catch (e) {
    noteActivity(home.hostname, 0, false)
    reply({ ok: false, error: `${plan.site.name} search: ${(e && e.message) || e}` })
  } finally {
    renderInFlight--
    inFlight--
    siteLastEnd = Date.now()
    if (tabId != null) {
      const j = renderJobs.get(tabId)
      if (j) {
        clearTimeout(j.timer)
        renderJobs.delete(tabId)
      }
      chrome.tabs.remove(tabId).catch(() => {})
    }
  }
}

/* ── WebSocket lifecycle ─────────────────────────────────────────────── */
function send(obj) {
  if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj))
}

async function connect() {
  const { serverUrl, token, paused } = await getConfig()
  if (paused || !serverUrl || !token) return
  if (ws && (ws.readyState === 0 || ws.readyState === 1)) return
  let wsUrl
  try {
    wsUrl = serverUrl.replace(/\/+$/, '').replace(/^http/, 'ws') + '/api/agent-bridge?token=' + encodeURIComponent(token)
  } catch {
    return
  }
  let sock
  try {
    sock = new WebSocket(wsUrl)
  } catch {
    return scheduleReconnect()
  }
  ws = sock
  lastInbound = Date.now()
  sock.onopen = () => {
    backoff = 1000
    lastInbound = Date.now()
  }
  sock.onmessage = (ev) => {
    lastInbound = Date.now()
    let msg
    try {
      msg = JSON.parse(ev.data)
    } catch {
      return
    }
    // 'fetch' (plain, no cookies) and 'render' (the page opened in a tab). An address that is a listed
    // site's search is never fetched plainly and, when the user switched it on, is searched step by step.
    if ((msg.type === 'fetch' || msg.type === 'render') && msg.url && msg.jobId) {
      const plan = typeof LiberaSites !== 'undefined' ? LiberaSites.stepsFor(msg.url) : null
      if (!plan) return msg.type === 'fetch' ? handleFetch(msg) : handleRender(msg)
      siteStepsReady().then((ready) => (ready ? handleSiteSearch(msg, plan) : handleRender(msg)))
    } else if (msg.type === 'ping') send({ type: 'pong' })
  }
  // Handlers of an old socket must not clobber a newer one.
  sock.onclose = () => {
    if (ws !== sock) return
    ws = null
    scheduleReconnect()
  }
  sock.onerror = () => {
    try {
      sock.close()
    } catch {}
  }
}

function scheduleReconnect() {
  setTimeout(connect, backoff)
  backoff = Math.min(backoff * 2, 30_000)
}

// Keep the MV3 worker warm: a periodic ping resets the idle timer; the alarm wakes
// the worker if it was evicted and reconnects.
function keepAlive() {
  if (ws && ws.readyState === 1 && Date.now() - lastInbound > WS_SILENCE_MS) {
    const dead = ws
    ws = null
    try {
      dead.close()
    } catch {}
    return connect()
  }
  if (ws && ws.readyState === 1) send({ type: 'ping' })
  else connect()
}
setInterval(keepAlive, WS_PING_MS)
chrome.alarms?.create('lb-keepalive', { periodInMinutes: 0.5 })
chrome.alarms?.onAlarm.addListener((a) => a.name === 'lb-keepalive' && keepAlive())
chrome.runtime.onStartup?.addListener(connect)
chrome.runtime.onInstalled?.addListener(connect)
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return
  // Only connection-affecting keys should bounce the socket — not e.g. renderActive.
  if (!('serverUrl' in changes) && !('token' in changes) && !('paused' in changes)) return
  try {
    ws && ws.close()
  } catch {}
  ws = null
  connect()
})

/* ── messaging: the render tab's result + the popup (inside the extension only) ── */
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  // The result render-extract.js posts from a render tab — correlated by the tab's id.
  if (msg?.type === 'RENDER_RESULT' && sender?.tab?.id != null) {
    settleRender(sender.tab.id, msg)
    return
  }
  if (msg?.type === 'status') {
    Promise.all([getConfig(), chrome.permissions.contains({ permissions: ['debugger'] }).catch(() => false)]).then(([cfg, allowed]) => {
      sendResponse({
        siteStepsAllowed: allowed,
        connected: !!ws && ws.readyState === 1,
        configured: !!cfg.serverUrl && !!cfg.token,
        paused: cfg.paused,
        serverUrl: cfg.serverUrl,
        renderActive: cfg.renderActive,
        siteSteps: cfg.siteSteps,
        siteStepsPossible: siteStepsPossible(),
        sites: typeof LiberaSites !== 'undefined' ? LiberaSites.SITES.map((x) => x.name) : [],
        totalToday,
        recent,
        version: chrome.runtime.getManifest().version,
      })
    })
    return true
  }
  if (msg?.type === 'save') {
    chrome.storage.local.set({ serverUrl: msg.serverUrl || '', token: msg.token || '' }).then(() => sendResponse({ ok: true }))
    return true
  }
  if (msg?.type === 'pause') {
    chrome.storage.local.set({ paused: !!msg.paused }).then(() => {
      if (msg.paused) {
        try {
          ws && ws.close()
        } catch {}
        ws = null
      } else connect()
      sendResponse({ ok: true })
    })
    return true
  }
  if (msg?.type === 'renderMode') {
    chrome.storage.local.set({ renderActive: !!msg.active }).then(() => sendResponse({ ok: true }))
    return true
  }
  // (the permission itself is asked for in the popup, where the user's click is)
  if (msg?.type === 'siteSteps') {
    chrome.storage.local.set({ siteSteps: !!msg.on }).then(() => sendResponse({ ok: true }))
    return true
  }
  if (msg?.type === 'clear') {
    chrome.storage.local.remove(['token']).then(() => {
      try {
        ws && ws.close()
      } catch {}
      ws = null
      sendResponse({ ok: true })
    })
    return true
  }
})

connect()
