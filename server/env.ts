import 'dotenv/config'

function str(name: string, fallback = ''): string {
  const v = process.env[name]
  return v === undefined || v === '' ? fallback : v
}

const EODHD_API_KEY = str('EODHD_API_KEY')

export const env = {
  PORT: Number(process.env.PORT ?? 8787),
  // Bind address. Default: this machine only (a reverse proxy in front reaches it; nothing else does). Set
  // 0.0.0.0 only if the app must be reached from other machines directly — e.g. inside a container.
  HOST: str('HOST', '127.0.0.1'),
  NODE_ENV: str('NODE_ENV', 'development'),
  DB_PATH: str('DB_PATH', 'data/libera.db'),
  // PostgreSQL connection (the app's primary store). Override per-environment.
  DATABASE_URL: str('DATABASE_URL', 'postgres://libera:libera@127.0.0.1:5434/libera'),

  EODHD_API_KEY,
  EODHD_MCP_URL:
    str('EODHD_MCP_URL') ||
    `https://mcp.eodhd.com/v1/mcp?apikey=${EODHD_API_KEY}`,

  XAI_API_KEY: str('XAI_API_KEY'),
  XAI_BASE_URL: str('XAI_BASE_URL', 'https://api.x.ai/v1'),

  // Management API: a SEPARATE "management key" (created in the xAI Console, not the
  // chat key) is required to read the team's prepaid balance. Optional — the admin
  // balance card stays hidden if unset. team_id is auto-resolved from the chat key
  // unless overridden here.
  XAI_MANAGEMENT_API_KEY: str('XAI_MANAGEMENT_API_KEY'),
  XAI_MANAGEMENT_BASE_URL: str('XAI_MANAGEMENT_BASE_URL', 'https://management-api.x.ai'),
  XAI_TEAM_ID: str('XAI_TEAM_ID'),

  // ── Code-execution sandbox (per-chat isolated Linux) ───────────────────
  // Each chat gets its own throwaway, hardened Docker container + a persistent
  // workspace (uploads/outputs/home). The AI fetches data to files and processes
  // it with pandas there, so heavy data never enters the context. Off if no docker.
  SANDBOX_ENABLED: str('SANDBOX_ENABLED', '1') !== '0',
  SANDBOX_IMAGE: str('SANDBOX_IMAGE', 'libera-sandbox:latest'),
  SANDBOX_WORKROOT: str('SANDBOX_WORKROOT', 'data/sandboxes'),
  SANDBOX_MEMORY: str('SANDBOX_MEMORY', '2g'),
  SANDBOX_CPUS: str('SANDBOX_CPUS', '2'),
  SANDBOX_PIDS: Number(str('SANDBOX_PIDS', '256')),
  // Default per-run wall clock. 30s was silently killing every pdflatex / LibreOffice /
  // multi-ticker pandas job (the #1 mechanical cause of "long task never finishes"):
  // the model saw timedOut, retried, and burned its step budget on repeat kills.
  // 4 minutes covers a LaTeX report build with charts; a tool call may request more,
  // capped at SANDBOX_TIMEOUT_MAX_MS.
  SANDBOX_TIMEOUT_MS: Number(str('SANDBOX_TIMEOUT_MS', '240000')),
  SANDBOX_TIMEOUT_MAX_MS: Number(str('SANDBOX_TIMEOUT_MAX_MS', '600000')),
  // How much one run may add to a conversation's folders (and the largest file it may write) — lib/sandbox.ts.
  SANDBOX_DISK: str('SANDBOX_DISK', '4g'),
  // Network: 'egress' (default — an internal docker net whose ONLY route out is the
  // fail-closed allowlist proxy below; raw connections have no route at all) or
  // 'none' (strongest: code can't reach anything). Egress is what lets the model
  // `pip install --user` / `npm install` and hit the EODHD API from inside its code.
  SANDBOX_NET: str('SANDBOX_NET', 'egress'),
  // Hosts the egress proxy permits (fail-closed: anything else is refused; suffix
  // match covers subdomains). Data API + the Python/Node package registries.
  // NOTE: the proxy container reads ALLOW at start — restart it (teardownEgress or
  // `docker rm -f lb-egress-proxy`) after changing this list.
  SANDBOX_EGRESS_ALLOW: str(
    'SANDBOX_EGRESS_ALLOW',
    'eodhd.com,pypi.org,files.pythonhosted.org,registry.npmjs.org',
  ),
  SANDBOX_EGRESS_PORT: Number(str('SANDBOX_EGRESS_PORT', '8899')),
  SANDBOX_NET_NAME: str('SANDBOX_NET_NAME', 'lb-sandbox-net'),

  // ── web_fetch (read a specific URL → ad-stripped Markdown) ─────────────
  // The server fetches the page itself and strips ads with uBlock Origin filter
  // lists. SSRF-guarded (private IPs refused).
  WEB_FETCH_ENABLED: str('WEB_FETCH_ENABLED', '1') !== '0',
  // Browser bridge: when a user's extension is paired, a page is read through THEIR
  // browser, where they are; otherwise by the server itself. Still SSRF-guarded
  // server-side.
  WEB_FETCH_BROWSER_BRIDGE: str('WEB_FETCH_BROWSER_BRIDGE', '1') !== '0',
  // Brave Search API — used by our search_web tool (kept in the codebase even when
  // the tool isn't offered to the AI).
  BRAVE_API_KEY: str('BRAVE_API_KEY'),
  // Offer our own `search_web` tool to the AI? Default OFF — web search goes through
  // Grok's built-in web_search/x_search (Live). Flip to 1 to expose our Brave tool.
  SEARCH_WEB_ENABLED: str('SEARCH_WEB_ENABLED', '0') !== '0',

  // ── DeepSeek (the `ask_deepseek` second-opinion / debate tool) ────────
  // OpenAI-compatible API. The key stays server-side; the model is env-selectable.
  DS_API_KEY: str('DS_API_KEY'),
  DS_MODEL: str('DS_MODEL', 'deepseek-v4-pro'),
  DS_BASE_URL: str('DS_BASE_URL', 'https://api.deepseek.com'),
}

export const isProd = env.NODE_ENV === 'production'
export const hasXai = Boolean(env.XAI_API_KEY)
/** Is market data connected? It changes while the server runs: the key can be entered in the app (lib/keys.ts). */
export let hasEodhd = Boolean(env.EODHD_API_KEY)
const fixedMcpUrl = str('EODHD_MCP_URL')
/** The market-data key in use: one entered in the app, else the environment's, else none. */
export function setEodhdKey(key: string | null): void {
  env.EODHD_API_KEY = key ?? ''
  env.EODHD_MCP_URL = fixedMcpUrl || `https://mcp.eodhd.com/v1/mcp?apikey=${env.EODHD_API_KEY}`
  hasEodhd = Boolean(env.EODHD_API_KEY)
}
export const hasXaiManagement = Boolean(env.XAI_MANAGEMENT_API_KEY)
export const hasDeepSeek = Boolean(env.DS_API_KEY)
