/**
 * Browser bridge — lets a user's own browser read web pages on the server's behalf,
 * so a page is fetched where the user is, by their own browser, and not from the
 * server. The extension opens a WebSocket here;
 * the server hands it fetch jobs and gets the raw response back, then runs the SAME
 * server-side SSRF guard + extraction on it.
 *
 * Auth: the WS upgrade carries the logged-in user's session (cookie on same origin,
 * or ?token=<session> for the userscript/tests). Jobs are only ever delegated to a
 * browser belonging to the SAME user whose chat triggered the fetch.
 *
 * SECURITY: guardFetchUrl() is still run server-side BEFORE a job is dispatched (and
 * on the returned finalUrl), so the user's browser can't be aimed at its own LAN /
 * localhost / cloud-metadata — reading through the user's browser doesn't widen the SSRF surface.
 */
import { WebSocketServer, WebSocket } from 'ws'
import type { IncomingMessage } from 'node:http'
import { nanoid } from 'nanoid'
import { getSessionUser, resolveBridgeToken } from '../db'
import { guardFetchUrl } from './url-guard'
import { APP_URL } from './notify'

/** The socket was opened by a page of this site (or by no page at all — a program's own connection). */
function sameSite(req: IncomingMessage): boolean {
  const origin = req.headers.origin
  if (!origin || origin === 'null') return !origin
  try {
    const host = new URL(origin).host
    return host === req.headers.host || host === new URL(APP_URL).host || /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host)
  } catch {
    return false
  }
}

interface PendingJob {
  resolve: (r: DelegatedFetch) => void
  timer: NodeJS.Timeout
}

export interface DelegatedFetch {
  ok: boolean
  status: number
  finalUrl: string
  contentType: string
  buffer: Buffer
  truncated: boolean
  error?: string
  /** true when no browser was connected for the user (caller should fall back). */
  noBrowser?: boolean
  /** A site's search taken by its own steps in the browser (extension/site-steps.js): which site, and what of the address a person's search does not set. */
  steps?: string
  left?: string[]
}

const MAX_BYTES = 5_000_000
const JOB_TIMEOUT_MS = 30_000
const RENDER_TIMEOUT_MS = 90_000 // a rendered tab: the page loads, its scripts run, it is read at a person's pace
// A site's search taken step by step (home page, box, typing, results read) — after the one before it and a person's gap.
const SITE_TIMEOUT_MS = 150_000
const HEARTBEAT_MS = 20_000 // < the 30s MV3 service-worker idle-eviction window

// userId → live sockets; socket → its pending jobs (for cleanup on disconnect)
const byUser = new Map<string, Set<WebSocket>>()
const pending = new Map<string, PendingJob>() // jobId → resolver
interface SocketMeta { userId: string; deviceId: string | null; label: string; connectedAt: number; alive: boolean }
const socketMeta = new Map<WebSocket, SocketMeta>()

function cookieToken(req: IncomingMessage): string | null {
  const raw = req.headers['cookie']
  if (!raw) return null
  for (const part of raw.split(';')) {
    const [k, ...v] = part.trim().split('=')
    if (k === 'lb_session') return decodeURIComponent(v.join('='))
  }
  return null
}

function register(userId: string, ws: WebSocket) {
  let set = byUser.get(userId)
  if (!set) byUser.set(userId, (set = new Set()))
  set.add(ws)
}
function unregister(userId: string, ws: WebSocket) {
  const set = byUser.get(userId)
  if (set) {
    set.delete(ws)
    if (!set.size) byUser.delete(userId)
  }
}

export function hasBrowser(userId: string | undefined): boolean {
  return !!userId && (byUser.get(userId)?.size ?? 0) > 0
}

export function browserCount(userId: string): number {
  return byUser.get(userId)?.size ?? 0
}

/** Device-token ids of this user's currently-connected browsers (for live UI status). */
export function connectedDeviceIds(userId: string): Set<string> {
  const out = new Set<string>()
  for (const ws of byUser.get(userId) ?? []) {
    const m = socketMeta.get(ws)
    if (m?.deviceId) out.add(m.deviceId)
  }
  return out
}

/** Attach the bridge to the running HTTP server (call once after serve()). */
export function attachBrowserBridge(server: import('node:http').Server): void {
  const wss = new WebSocketServer({ server, path: '/api/agent-bridge', maxPayload: MAX_BYTES + 1_000_000 })

  // Heartbeat: an MV3 service worker is evicted after ~30s idle, which kills the
  // extension's WS — but the *server* socket can linger in CLOSE_WAIT, so hasBrowser()
  // stays true and we ship fetch jobs into the void (→ 30s timeouts, silent server
  // fallback). Pinging every 20s does double duty: each inbound app-level message
  // resets the SW idle timer (keeps a live extension alive), and a socket that misses
  // a ping is terminated so it drops out of the registry and we fall back immediately.
  const beat = setInterval(() => {
    for (const [ws, meta] of socketMeta) {
      if (!meta.alive) {
        try { ws.terminate() } catch { /* already gone */ }
        continue
      }
      meta.alive = false
      try { ws.send(JSON.stringify({ type: 'ping', t: Date.now() })) } catch { /* drops on next round */ }
    }
  }, HEARTBEAT_MS)
  beat.unref?.()
  wss.on('close', () => clearInterval(beat))

  wss.on('connection', async (ws: WebSocket, req: IncomingMessage) => {
    // Authenticate the socket to a user. The extension uses a long-lived DEVICE
    // token (?token=lbx_…); the in-page userscript falls back to the site session
    // (cookie or ?token=<session>). Device tokens win so a paired device keeps
    // working with no site tab / expired cookie.
    let token = cookieToken(req)
    try {
      const url = new URL(req.url ?? '', 'http://localhost')
      token = url.searchParams.get('token') || token
    } catch {
      /* ignore */
    }
    let userId: string | null = null
    let deviceId: string | null = null
    let label = 'Browser'
    if (token) {
      const dev = await resolveBridgeToken(token)
      if (dev) {
        userId = dev.userId
        deviceId = dev.id
        label = dev.label
      } else if (sameSite(req)) {
        // A site session (not a paired device) is taken only from a page of this very site: another page that
        // could use the cookie must not register itself as the user's browser and answer their agents' reads.
        const user = await getSessionUser(token)
        if (user) {
          userId = user.id
          label = 'In-page (userscript)'
        }
      }
    }
    if (!userId) {
      ws.close(4001, 'unauthorized')
      return
    }
    register(userId, ws)
    socketMeta.set(ws, { userId, deviceId, label, connectedAt: Date.now(), alive: true })
    ws.send(JSON.stringify({ type: 'hello', device: label }))

    ws.on('message', (data) => {
      const meta = socketMeta.get(ws)
      if (meta) meta.alive = true // any traffic (result or pong) proves it's alive
      let msg: { type?: string; jobId?: string; ok?: boolean; status?: number; finalUrl?: string; contentType?: string; bodyB64?: string; error?: string; steps?: unknown; left?: unknown }
      try {
        msg = JSON.parse(data.toString())
      } catch {
        return
      }
      if (msg.type === 'result' && msg.jobId) {
        const job = pending.get(msg.jobId)
        if (!job) return
        pending.delete(msg.jobId)
        clearTimeout(job.timer)
        const buffer = msg.bodyB64 ? Buffer.from(msg.bodyB64, 'base64') : Buffer.alloc(0)
        job.resolve({
          ok: !!msg.ok && !msg.error,
          status: msg.status ?? 0,
          finalUrl: msg.finalUrl ?? '',
          contentType: msg.contentType ?? '',
          buffer: buffer.length > MAX_BYTES ? buffer.subarray(0, MAX_BYTES) : buffer,
          truncated: buffer.length > MAX_BYTES,
          error: msg.error,
          ...(typeof msg.steps === 'string' ? { steps: msg.steps.slice(0, 40), left: Array.isArray(msg.left) ? msg.left.filter((k: unknown) => typeof k === 'string').slice(0, 20) : [] } : {}),
        })
      }
    })

    const cleanup = () => {
      unregister(userId!, ws)
      socketMeta.delete(ws)
    }
    ws.on('close', cleanup)
    ws.on('error', cleanup)
  })
}

/**
 * Ask one of the user's connected browsers to fetch a URL with a plain (cookieless)
 * fetch(). Returns noBrowser:true if none is connected so the caller can fall back.
 */
export async function delegateFetch(
  userId: string | undefined,
  rawUrl: string,
  opts: { signal?: AbortSignal } = {},
): Promise<DelegatedFetch> {
  return delegateJob('fetch', JOB_TIMEOUT_MS, userId, rawUrl, opts)
}

/**
 * Ask one of the user's connected browsers to RENDER a URL in a tab — the page loads as it
 * would for the user, its own scripts run, and the finished document comes back. Heavier and
 * slower than delegateFetch: for pages that are built by scripts, or that answered a plain
 * fetch with something other than the page. The tab is read at a person's pace (see the
 * extension); a site that still refuses the user's browser is reported as it answered.
 */
export async function delegateRender(
  userId: string | undefined,
  rawUrl: string,
  opts: { signal?: AbortSignal; siteSearch?: boolean } = {},
): Promise<DelegatedFetch> {
  return delegateJob('render', opts.siteSearch ? SITE_TIMEOUT_MS : RENDER_TIMEOUT_MS, userId, rawUrl, opts)
}

async function delegateJob(
  kind: 'fetch' | 'render',
  timeoutMs: number,
  userId: string | undefined,
  rawUrl: string,
  opts: { signal?: AbortSignal } = {},
): Promise<DelegatedFetch> {
  const fail = (error: string, extra: Partial<DelegatedFetch> = {}): DelegatedFetch => ({
    ok: false, status: 0, finalUrl: rawUrl, contentType: '', buffer: Buffer.alloc(0), truncated: false, error, ...extra,
  })
  if (!userId) return fail('no user', { noBrowser: true })
  const set = byUser.get(userId)
  const open = set ? [...set].filter((s) => s.readyState === WebSocket.OPEN) : []
  // Prefer a socket that answered the last heartbeat. After an MV3 SW eviction a
  // stale socket can still read as OPEN for a few seconds before it's reaped — aiming
  // a job at it would just time out while a freshly-reconnected live socket sits idle.
  const ws = open.find((s) => socketMeta.get(s)?.alive) ?? open[0]
  if (!ws) return fail('no browser connected', { noBrowser: true })

  // SSRF gate BEFORE we aim the user's browser at anything (blocks their LAN).
  let guarded
  try {
    guarded = await guardFetchUrl(rawUrl)
  } catch (e) {
    return fail(e instanceof Error ? e.message : 'blocked URL')
  }

  const jobId = nanoid()
  const result = await new Promise<DelegatedFetch>((resolve) => {
    const timer = setTimeout(() => {
      pending.delete(jobId)
      resolve(fail(`browser ${kind} timed out`))
    }, timeoutMs)
    pending.set(jobId, { resolve, timer })
    if (opts.signal) {
      opts.signal.addEventListener('abort', () => {
        if (pending.delete(jobId)) {
          clearTimeout(timer)
          resolve(fail('aborted'))
        }
      }, { once: true })
    }
    ws.send(JSON.stringify({ type: kind, jobId, url: guarded.url, timeoutMs: timeoutMs - 2000 }))
  })

  // Re-guard the final URL the browser actually landed on (redirects).
  if (result.ok && result.finalUrl) {
    try {
      await guardFetchUrl(result.finalUrl)
    } catch (e) {
      return fail(`redirect blocked: ${e instanceof Error ? e.message : e}`)
    }
  }
  return result
}
