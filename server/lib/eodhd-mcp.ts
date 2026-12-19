/**
 * Minimal client for the EODHD remote MCP server (Streamable HTTP transport).
 *
 * Why we run our OWN client instead of handing the MCP to xAI: a remote MCP passed to
 * the Responses API is called on xAI's side, so its (often huge) output lands straight
 * in the model context — our output guard can't see it, and a couple of fat calls
 * overflow the window. By being the client ourselves, every EODHD response comes back
 * to OUR server first, passes through the same spill-to-file guard as every other local
 * tool, and only then (small) reaches the model.
 *
 * The server (mcp.eodhd.com) is a standard Streamable-HTTP MCP: POST a JSON-RPC request,
 * get a `text/event-stream` reply; `initialize` hands back an `mcp-session-id` header
 * that must accompany later calls. We keep one warm session and re-init on expiry.
 */
import { eodhdSlot, recordEodhdTool } from './eodhd-meter'
import { env } from '../env'

import { onEodhdKey } from './keys'
const PROTOCOL_VERSION = '2024-11-05'

interface JsonRpcResult {
  result?: { content?: Array<{ type: string; text?: string }>; isError?: boolean; tools?: McpToolDef[] }
  error?: { code?: number; message?: string }
}
export interface McpToolDef {
  name: string
  description?: string
  inputSchema?: Record<string, unknown>
}

let sessionId: string | null = null
let initialized = false
let initInFlight: Promise<void> | null = null
// (another key: what was set up with the old one is not used again)
onEodhdKey(() => {
  sessionId = null
  initialized = false
})
let rpcId = 10

// The live EODHD endpoint is a STATELESS Streamable-HTTP server (each tools/call is
// its own POST with its own response stream — verified: no session id is issued and
// the connection closes per request), so tool calls are safe to run CONCURRENTLY.
// A small pool keeps batched pulls (e.g. 10× get_fundamentals_data in one agent step,
// now issued in parallel by the tool loop) from serializing into 10× the wall time,
// while still capping pressure on the MCP server. Only the initialize handshake is
// serialized (via ensureInit's single-flight promise).
const MCP_CONCURRENCY = Math.max(1, Number(process.env.EODHD_MCP_CONCURRENCY ?? 4))
let inFlight = 0
const waiters: Array<() => void> = []
async function withSlot<T>(fn: () => Promise<T>): Promise<T> {
  while (inFlight >= MCP_CONCURRENCY) await new Promise<void>((r) => waiters.push(r))
  inFlight++
  try {
    return await fn()
  } finally {
    inFlight--
    waiters.shift()?.()
  }
}

const RPC_TIMEOUT_MS = 45_000

function tryParseRpc(data: string): JsonRpcResult | null {
  try {
    const obj = JSON.parse(data) as JsonRpcResult
    if (obj && (obj.result !== undefined || obj.error !== undefined)) return obj
  } catch {
    /* not a complete JSON-RPC payload */
  }
  return null
}

/**
 * Send one JSON-RPC request and read the SSE reply INCREMENTALLY, resolving the moment
 * the matching response arrives — the MCP stream is long-lived (the server keeps it open
 * for server→client messages), so waiting for EOF (res.text()) would hang forever.
 */
async function rpc(
  method: string,
  params: unknown,
  sid: string | null,
  id?: number,
): Promise<{ result: JsonRpcResult | null; sessionId: string | null; status: number }> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
  }
  if (sid) headers['mcp-session-id'] = sid
  const payload = id === undefined ? { jsonrpc: '2.0', method, params } : { jsonrpc: '2.0', id, method, params }
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), RPC_TIMEOUT_MS)
  const t0 = Date.now()
  if (process.env.EODHD_MCP_DEBUG) console.error(`[mcp] → ${method} id=${id ?? '-'}`)
  try {
    const res = await fetch(env.EODHD_MCP_URL, { method: 'POST', headers, body: JSON.stringify(payload), signal: ctrl.signal })
    const outSession = res.headers.get('mcp-session-id')
    if (process.env.EODHD_MCP_DEBUG) console.error(`[mcp]   ${method} status=${res.status} hasBody=${!!res.body} +${Date.now() - t0}ms`)
    // Notifications expect no response body (202 Accepted) — don't read, just return.
    if (id === undefined || !res.body) return { result: null, sessionId: outSession, status: res.status }
    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    let buf = ''
    try {
      for (;;) {
        const { value, done } = await reader.read()
        if (done) break
        buf += decoder.decode(value, { stream: true })
        // Drain complete SSE events (separated by a blank line).
        let sep: number
        while ((sep = buf.search(/\r?\n\r?\n/)) !== -1) {
          const evt = buf.slice(0, sep)
          buf = buf.slice(sep + (buf[sep] === '\r' ? 4 : 2))
          for (const line of evt.split(/\r?\n/)) {
            if (!line.startsWith('data:')) continue
            const parsed = tryParseRpc(line.slice(5).trim())
            if (parsed) return { result: parsed, sessionId: outSession, status: res.status }
          }
        }
      }
      // Stream ended — try whatever is left in the buffer.
      for (const line of buf.split(/\r?\n/)) {
        if (line.startsWith('data:')) {
          const parsed = tryParseRpc(line.slice(5).trim())
          if (parsed) return { result: parsed, sessionId: outSession, status: res.status }
        }
      }
      return { result: null, sessionId: outSession, status: res.status }
    } finally {
      reader.cancel().catch(() => {})
    }
  } finally {
    clearTimeout(timer)
  }
}

async function doInit(): Promise<void> {
  const init = await rpc(
    'initialize',
    { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'libera', version: '1.0' } },
    null,
    1,
  )
  // A Streamable-HTTP server MAY hand back an `mcp-session-id` to carry on later calls, or it MAY
  // be STATELESS — EODHD's `eodhd-datasets-legacy` closes the connection after each request and
  // issues NO session id. Support both: keep the id if given, otherwise run session-less (send no
  // session header). Requiring an id here is what broke every EODHD call against the legacy server.
  sessionId = init.sessionId // string on a stateful server, null on a stateless one
  // The handshake requires the `initialized` notification before tools/* are accepted.
  await rpc('notifications/initialized', {}, sessionId)
  initialized = true
}

/** Run the MCP handshake once. On a stateless server `sessionId` stays null and that's expected. */
async function ensureInit(): Promise<void> {
  if (initialized) return
  if (!initInFlight) {
    initInFlight = doInit().finally(() => {
      initInFlight = null
    })
  }
  return initInFlight
}

/** Call an EODHD MCP tool and return its parsed payload (object/array) or `{ error }`. */
export async function callEodhdTool(name: string, args: Record<string, unknown>): Promise<unknown> {
  await eodhdSlot() // under the per-minute cap (the key is shared)
  recordEodhdTool(name) // counted in EODHD's units (lib/eodhd-meter)
  return withSlot(() => callEodhdToolInner(name, args))
}

async function callEodhdToolInner(name: string, args: Record<string, unknown>): Promise<unknown> {
  const run = async (): Promise<JsonRpcResult | null> => {
    await ensureInit()
    const { result, status } = await rpc('tools/call', { name, arguments: args ?? {} }, sessionId, rpcId++)
    // 404/400 with no parsable payload usually means a (stateful) session expired → re-handshake + retry.
    if (!result && (status === 404 || status === 400)) {
      initialized = false
      sessionId = null
      return null
    }
    return result
  }
  // Honour the documented contract: a thrown error (timeout/abort, network) becomes `{ error }`,
  // never an exception the caller has to catch.
  let parsed: JsonRpcResult | null
  try {
    parsed = await run()
    if (parsed === null) parsed = await run() // one re-init + retry on a dropped session
  } catch (e) {
    sessionId = null // a transport failure may have killed the session — re-init next time
    return { error: `EODHD MCP call ${name} failed: ${e instanceof Error ? e.message : String(e)}` }
  }

  if (!parsed) return { error: `EODHD MCP call ${name} returned no parsable response` }
  if (parsed.error) return { error: parsed.error.message || `EODHD MCP error (${parsed.error.code ?? '?'})` }
  const content = parsed.result?.content ?? []
  const text = content.find((c) => c.type === 'text')?.text
  if (text == null) return parsed.result ?? {}
  // The tool's data is a JSON string inside the text block — hand back the parsed object
  // (so the guard measures real size and the model sees structured data), else the text.
  let payload: unknown
  try {
    payload = JSON.parse(text)
  } catch {
    payload = text
  }
  // The MCP marks a failed call (bad args, upstream error) with isError; surface it as an
  // error object so the caller flags the tool event red instead of treating junk as data.
  if (parsed.result?.isError) {
    const msg = typeof payload === 'string' ? payload : ((payload as Record<string, unknown>)?.error ?? text)
    return { error: String(msg).slice(0, 400) }
  }
  return payload
}

let toolDefsCache: McpToolDef[] | null = null
/** Fetch (once, cached) the full tool catalog from the EODHD MCP server. */
export async function listEodhdTools(): Promise<McpToolDef[]> {
  if (toolDefsCache) return toolDefsCache
  return withSlot(async () => {
    if (toolDefsCache) return toolDefsCache
    await ensureInit()
    const { result } = await rpc('tools/list', {}, sessionId, rpcId++)
    const tools = result?.result?.tools ?? []
    if (tools.length) toolDefsCache = tools
    return tools
  })
}
