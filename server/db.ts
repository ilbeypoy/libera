import { nanoid } from 'nanoid'
import { createHash } from 'node:crypto'
import { openSecret, sealSecret } from './lib/vault'
import { DEFAULT_MODEL } from '../shared/models'
import { env } from './env'
import { prepare, exec, transaction } from './lib/pg'
import type {
  AppSettings,
  Chat,
  ChatMode,
  ChatMessage,
  Citation,
  Memory,
  MemoryKind,
  MemoryScope,
  NoteUntil,
  MessageHit,
  PortfolioSnapshot,
  Position,
  Project,
  SessionUser,
  Task,
  TaskRun,
  ToolEvent,
  TradeSide,
  Transaction,
  User,
} from '../shared/types'
import { DEFAULT_AUTOMATION } from '../shared/types'
import { DEFAULT_BAND, DEFAULT_INSURANCE } from '../shared/worker'
import { ScheduleSchema, describeSchedule, type Schedule } from '../shared/schedule'
import type { WatchRuntime, WatcherEventRecord, WatcherKind, WatcherRecord, WatcherStatus } from '../shared/watch'

const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000 // 30 days
const now = () => Date.now()

/* ── schema (PostgreSQL) ─────────────────────────────────────── */
/** Create tables + indexes. Must be awaited at startup before serving. Idempotent. */
export async function initDb(): Promise<void> {
  await exec(`
    CREATE TABLE IF NOT EXISTS users (
      id            TEXT PRIMARY KEY,
      username      TEXT NOT NULL UNIQUE,
      name          TEXT,
      password_hash TEXT NOT NULL,
      salt          TEXT NOT NULL,
      role          TEXT NOT NULL DEFAULT 'user',
      tokens_in     BIGINT NOT NULL DEFAULT 0,
      tokens_out    BIGINT NOT NULL DEFAULT 0,
      token_limit   BIGINT,
      task_daily_limit       INTEGER,
      task_occasional_limit  INTEGER,
      created_at    BIGINT NOT NULL,
      last_login    BIGINT
    );
    ALTER TABLE users ADD COLUMN IF NOT EXISTS max_files INTEGER;

    CREATE TABLE IF NOT EXISTS chats (
      id           TEXT PRIMARY KEY,
      title        TEXT NOT NULL DEFAULT 'New chat',
      model        TEXT,
      pinned       INTEGER NOT NULL DEFAULT 0,
      project_id   TEXT,
      user_id      TEXT,
      summary      TEXT,
      compacted_at BIGINT,
      skill_ids    TEXT,
      mcp_ids      TEXT,
      mode         TEXT,
      created_at   BIGINT NOT NULL,
      updated_at   BIGINT NOT NULL
    );
    -- per-chat Skills/MCP selection (JSON arrays; NULL = use the user's default-on set)
    ALTER TABLE chats ADD COLUMN IF NOT EXISTS skill_ids TEXT;
    ALTER TABLE chats ADD COLUMN IF NOT EXISTS mcp_ids TEXT;
    ALTER TABLE chats ADD COLUMN IF NOT EXISTS mode TEXT;
    -- per-chat Trading switch (admin): attaches the IBKR worker tools to this chat's turns
    ALTER TABLE chats ADD COLUMN IF NOT EXISTS trading INTEGER NOT NULL DEFAULT 0;
    -- chats spawned by a scheduled task run: tagged so they're hidden from the
    -- main sidebar (a daily task would otherwise create 365 chats/yr of clutter);
    -- still reachable via the task's run history (task_runs.chat_id).
    ALTER TABLE chats ADD COLUMN IF NOT EXISTS task_id TEXT;

    CREATE TABLE IF NOT EXISTS messages (
      id          TEXT PRIMARY KEY,
      chat_id     TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
      role        TEXT NOT NULL,
      content     TEXT NOT NULL DEFAULT '',
      citations   TEXT,
      tool_events TEXT,
      segments    TEXT,
      meta        TEXT,
      created_at  BIGINT NOT NULL
    );
    ALTER TABLE messages ADD COLUMN IF NOT EXISTS segments TEXT;
    CREATE INDEX IF NOT EXISTS idx_messages_chat ON messages(chat_id, created_at);

    CREATE TABLE IF NOT EXISTS memory (
      id         TEXT PRIMARY KEY,
      user_id    TEXT,
      scope      TEXT NOT NULL DEFAULT 'global',
      scope_id   TEXT,
      kind       TEXT NOT NULL,
      label      TEXT NOT NULL,
      value      TEXT NOT NULL,
      created_at BIGINT NOT NULL,
      updated_at BIGINT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS projects (
      id           TEXT PRIMARY KEY,
      name         TEXT NOT NULL DEFAULT 'New project',
      instructions TEXT,
      user_id      TEXT,
      created_at   BIGINT NOT NULL,
      updated_at   BIGINT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sessions (
      token      TEXT PRIMARY KEY,
      user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at BIGINT NOT NULL,
      expires_at BIGINT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS usage_log (
      id         TEXT PRIMARY KEY,
      user_id    TEXT NOT NULL,
      chat_id    TEXT,
      model      TEXT,
      input      BIGINT NOT NULL DEFAULT 0,
      output     BIGINT NOT NULL DEFAULT 0,
      created_at BIGINT NOT NULL
    );
    -- Who paid: 'api' (the server's xAI key) or 'subscription' (the user's own Grok plan).
    -- cost_usd = xAI's billed cost (api) / what the API would have billed at list price (subscription).
    ALTER TABLE usage_log ADD COLUMN IF NOT EXISTS billing TEXT NOT NULL DEFAULT 'api';
    ALTER TABLE usage_log ADD COLUMN IF NOT EXISTS cost_usd DOUBLE PRECISION;

    CREATE TABLE IF NOT EXISTS user_settings (
      user_id TEXT PRIMARY KEY,
      data    TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS positions (
      id          TEXT PRIMARY KEY,
      user_id     TEXT NOT NULL,
      symbol      TEXT NOT NULL,
      quantity    DOUBLE PRECISION NOT NULL,
      cost_basis  DOUBLE PRECISION NOT NULL,
      stop_loss   DOUBLE PRECISION,
      take_profit DOUBLE PRECISION,
      created_at  BIGINT NOT NULL,
      updated_at  BIGINT NOT NULL,
      UNIQUE(user_id, symbol)
    );

    -- User-curated watchlist: symbols they track (no shares). Read/written by the UI and
    -- by the AI's watchlist_* tools; optionally shown in the ticker tape.
    CREATE TABLE IF NOT EXISTS watchlist (
      user_id  TEXT NOT NULL,
      symbol   TEXT NOT NULL,
      added_at BIGINT NOT NULL,
      PRIMARY KEY (user_id, symbol)
    );

    CREATE TABLE IF NOT EXISTS transactions (
      id         TEXT PRIMARY KEY,
      user_id    TEXT NOT NULL,
      symbol     TEXT NOT NULL,
      side       TEXT NOT NULL,
      quantity   DOUBLE PRECISION NOT NULL,
      price      DOUBLE PRECISION NOT NULL,
      fee        DOUBLE PRECISION NOT NULL DEFAULT 0,
      note       TEXT,
      created_at BIGINT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS portfolio_snapshots (
      id      TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      value   DOUBLE PRECISION NOT NULL,
      cost    DOUBLE PRECISION NOT NULL,
      ts      BIGINT NOT NULL
    );
    -- The value history is kept for the whole portfolio ('all') and for each account of it.
    ALTER TABLE portfolio_snapshots ADD COLUMN IF NOT EXISTS account TEXT NOT NULL DEFAULT 'all';
    CREATE INDEX IF NOT EXISTS idx_snapshots_user_account ON portfolio_snapshots (user_id, account, ts);
    -- A hand-recorded holding that a connected broker account holds itself is shown from the broker
    -- (live) and no longer counted from here: superseded = when that was first seen.
    ALTER TABLE positions ADD COLUMN IF NOT EXISTS superseded BIGINT;
    -- Stop-loss / take-profit notes per symbol (a holding read live from a broker has no row in positions).
    CREATE TABLE IF NOT EXISTS holding_levels (
      user_id     TEXT NOT NULL,
      symbol      TEXT NOT NULL,
      stop_loss   DOUBLE PRECISION,
      take_profit DOUBLE PRECISION,
      updated_at  BIGINT NOT NULL,
      PRIMARY KEY (user_id, symbol)
    );

    CREATE TABLE IF NOT EXISTS tasks (
      id            TEXT PRIMARY KEY,
      user_id       TEXT NOT NULL,
      title         TEXT NOT NULL,
      instructions  TEXT NOT NULL DEFAULT '',
      frequency     TEXT NOT NULL DEFAULT 'daily',
      time_hhmm     TEXT NOT NULL DEFAULT '09:00',
      tz            TEXT NOT NULL DEFAULT 'America/New_York',
      day_of_week   INTEGER,
      day_of_month  INTEGER,
      run_month     INTEGER,
      run_day       INTEGER,
      run_date      TEXT,
      notify        TEXT NOT NULL DEFAULT 'app',
      mode          TEXT,
      enabled       INTEGER NOT NULL DEFAULT 1,
      last_fired_key TEXT,
      last_run_at   BIGINT,
      created_at    BIGINT NOT NULL
    );
    -- AI mode a scheduled task runs in (fast/auto/expert/heavy); NULL = the default ('expert').
    ALTER TABLE tasks ADD COLUMN IF NOT EXISTS mode TEXT;
    -- Model id (registry: grok-4.3 / grok-4.6) the task runs on; NULL = the app default.
    ALTER TABLE tasks ADD COLUMN IF NOT EXISTS model TEXT;

    CREATE TABLE IF NOT EXISTS task_runs (
      id          TEXT PRIMARY KEY,
      task_id     TEXT NOT NULL,
      user_id     TEXT NOT NULL,
      chat_id     TEXT,
      title       TEXT NOT NULL,
      summary     TEXT NOT NULL DEFAULT '',
      status      TEXT NOT NULL DEFAULT 'ok',
      read        INTEGER NOT NULL DEFAULT 0,
      created_at  BIGINT NOT NULL
    );

    -- Automations (2026-09-28): the schedule itself (JSON, shared/schedule.ts) replaces the
    -- frequency/time columns, which stay filled best-effort. A task can run inside its chat.
    ALTER TABLE tasks ADD COLUMN IF NOT EXISTS schedule TEXT;
    ALTER TABLE tasks ADD COLUMN IF NOT EXISTS action TEXT NOT NULL DEFAULT 'ai';
    ALTER TABLE tasks ADD COLUMN IF NOT EXISTS run_in TEXT NOT NULL DEFAULT 'new';
    ALTER TABLE tasks ADD COLUMN IF NOT EXISTS chat_id TEXT;
    ALTER TABLE tasks ADD COLUMN IF NOT EXISTS created_by TEXT NOT NULL DEFAULT 'user';
    ALTER TABLE tasks ADD COLUMN IF NOT EXISTS next_run_at BIGINT;
    ALTER TABLE tasks ADD COLUMN IF NOT EXISTS run_count INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE tasks ADD COLUMN IF NOT EXISTS done_at BIGINT;
    CREATE INDEX IF NOT EXISTS idx_tasks_due ON tasks(enabled, next_run_at);
    CREATE INDEX IF NOT EXISTS idx_tasks_chat ON tasks(chat_id);

    -- Every AI run no one typed (scheduled tasks, watchers, scans, worker callbacks): the daily
    -- budget counts these, and Settings lists them.
    CREATE TABLE IF NOT EXISTS ai_wakes (
      id          TEXT PRIMARY KEY,
      user_id     TEXT NOT NULL,
      source      TEXT NOT NULL,
      source_id   TEXT NOT NULL,
      chat_id     TEXT,
      title       TEXT NOT NULL,
      status      TEXT NOT NULL,
      detail      TEXT NOT NULL DEFAULT '',
      day         TEXT NOT NULL,
      created_at  BIGINT NOT NULL,
      finished_at BIGINT
    );
    CREATE INDEX IF NOT EXISTS idx_ai_wakes_user_day ON ai_wakes(user_id, day);
    -- Who paid for the run: 'subscription' (the user's own Grok plan — not counted against the budget) or 'api'.
    ALTER TABLE ai_wakes ADD COLUMN IF NOT EXISTS via TEXT;

    -- Watchers and scans (2026-09-28): workers that never trade. spec/runtime are JSON (shared/watch.ts).
    CREATE TABLE IF NOT EXISTS watchers (
      id          TEXT PRIMARY KEY,
      user_id     TEXT NOT NULL,
      chat_id     TEXT,
      kind        TEXT NOT NULL,
      name        TEXT NOT NULL,
      spec        TEXT NOT NULL,
      status      TEXT NOT NULL,
      runtime     TEXT NOT NULL DEFAULT '{}',
      created_by  TEXT NOT NULL DEFAULT 'ai',
      next_run_at BIGINT,
      ends_at     BIGINT,
      created_at  BIGINT NOT NULL,
      updated_at  BIGINT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_watchers_user ON watchers(user_id);
    CREATE INDEX IF NOT EXISTS idx_watchers_status ON watchers(status);
    CREATE TABLE IF NOT EXISTS watcher_events (
      id          TEXT PRIMARY KEY,
      watcher_id  TEXT NOT NULL,
      kind        TEXT NOT NULL,
      message     TEXT NOT NULL,
      data        TEXT,
      created_at  BIGINT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_watcher_events ON watcher_events(watcher_id, created_at);

    -- Long-lived per-device pairing tokens for the browser fetch bridge. A user
    -- creates one on the site and pastes it into the extension on any device; the
    -- extension authenticates its WebSocket with it (independent of the site session).
    CREATE TABLE IF NOT EXISTS bridge_tokens (
      id           TEXT PRIMARY KEY,
      token        TEXT NOT NULL UNIQUE,
      user_id      TEXT NOT NULL,
      label        TEXT NOT NULL DEFAULT 'Device',
      created_at   BIGINT NOT NULL,
      last_seen_at BIGINT
    );

    -- User-added remote MCP servers (beyond the built-in EODHD); injected into the
    -- Grok tools when enabled. allowed_tools is a comma list (empty = all).
    CREATE TABLE IF NOT EXISTS mcp_servers (
      id            TEXT PRIMARY KEY,
      user_id       TEXT NOT NULL,
      label         TEXT NOT NULL,
      url           TEXT NOT NULL,
      allowed_tools TEXT,
      enabled       INTEGER NOT NULL DEFAULT 1,
      created_at    BIGINT NOT NULL
    );

    -- Reusable instruction modules ("Skills"). When enabled, their instructions are
    -- appended to the system prompt for that user's chats.
    CREATE TABLE IF NOT EXISTS skills (
      id           TEXT PRIMARY KEY,
      user_id      TEXT NOT NULL,
      name         TEXT NOT NULL,
      instructions TEXT NOT NULL DEFAULT '',
      enabled      INTEGER NOT NULL DEFAULT 1,
      created_at   BIGINT NOT NULL
    );

    -- Per-host fetch-method memory: which method last worked for a host so we go
    -- straight to it next time instead of re-probing (plain fetch → challenge → render).
    -- Global (how a host answers is a property of the host, shared across users).
    CREATE TABLE IF NOT EXISTS host_methods (
      host       TEXT PRIMARY KEY,
      method     TEXT NOT NULL,      -- 'plain' | 'render'
      ok         INTEGER NOT NULL,   -- 1 if that method last succeeded
      status     INTEGER,            -- last HTTP status seen
      tries      INTEGER NOT NULL DEFAULT 0,
      fails      INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      created_at BIGINT NOT NULL,
      updated_at BIGINT NOT NULL
    );

    -- Broker logins entered by the user in the app (Settings → Broker). Both username and
    -- password are sealed with the server vault key (AES-256-GCM, context-bound AAD) — the
    -- DB alone can decrypt nothing. username_hint is a masked display value only.
    CREATE TABLE IF NOT EXISTS broker_credentials (
      user_id       TEXT NOT NULL,
      broker        TEXT NOT NULL,          -- 'ibkr'
      mode          TEXT NOT NULL,          -- 'paper' | 'live'
      username_enc  TEXT NOT NULL,
      password_enc  TEXT NOT NULL,
      username_hint TEXT NOT NULL,
      enabled       INTEGER NOT NULL DEFAULT 1,
      created_at    BIGINT NOT NULL,
      updated_at    BIGINT NOT NULL,
      PRIMARY KEY (user_id, broker)
    );

    -- A user's Grok subscription login (xAI OAuth device code, see server/lib/xai-oauth.ts). Both
    -- tokens are sealed with the server vault key (AES-256-GCM, context-bound AAD).
    CREATE TABLE IF NOT EXISTS xai_subscriptions (
      user_id         TEXT PRIMARY KEY,
      access_sealed   TEXT,
      refresh_sealed  TEXT,
      token_endpoint  TEXT,
      email           TEXT,
      name            TEXT,
      subject         TEXT,
      expires_at      BIGINT,
      last_refresh    BIGINT,
      status          TEXT NOT NULL DEFAULT 'active', -- active | needs_login | tier_denied
      exhausted_at    BIGINT,                         -- last time xAI said the plan's usage ran out
      last_error      TEXT,
      fallback_to_api INTEGER NOT NULL DEFAULT 1,     -- keep answering on the API key when it runs out
      created_at      BIGINT NOT NULL,
      updated_at      BIGINT NOT NULL
    );

    -- A user's Robinhood Agentic account (OAuth to Robinhood's Trading MCP, see
    -- server/lib/robinhood/link.ts). Tokens are sealed with the server vault key; client_id is the
    -- public OAuth client registered for this user + redirect URI.
    CREATE TABLE IF NOT EXISTS robinhood_links (
      user_id         TEXT PRIMARY KEY,
      client_id       TEXT,
      redirect_uri    TEXT,
      access_sealed   TEXT,
      refresh_sealed  TEXT,
      token_endpoint  TEXT,
      expires_at      BIGINT,
      last_refresh    BIGINT,
      status          TEXT NOT NULL DEFAULT 'pending', -- pending | active | needs_login
      tool_count      INTEGER,
      last_error      TEXT,
      connected_at    BIGINT,
      created_at      BIGINT NOT NULL,
      updated_at      BIGINT NOT NULL
    );

    -- Robinhood has no brackets / OCO / trailing stops / conditions: the worker engine's orders are
    -- kept as SYNTHETIC orders (server/lib/robinhood/broker.ts) and worked onto Robinhood. One row
    -- per synthetic order; state is the whole order incl. its current Robinhood leg and its fills.
    CREATE TABLE IF NOT EXISTS rh_orders (
      order_id    BIGINT PRIMARY KEY,
      user_id     TEXT NOT NULL,
      state       TEXT NOT NULL,
      final       INTEGER NOT NULL DEFAULT 0,
      updated_at  BIGINT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS rh_orders_live ON rh_orders (user_id, final);
    CREATE TABLE IF NOT EXISTS rh_meta (
      k TEXT PRIMARY KEY,
      v TEXT NOT NULL
    );

    -- Chat orders ("tickets", see server/lib/orders): one IBKR order (+ optional bracket) the user
    -- asked for in chat. spec/plan/summary are frozen at draft time; approval binds to plan_hash.
    -- orders/fills hold the live IBKR state as JSON (a ticket has at most three orders).
    CREATE TABLE IF NOT EXISTS order_tickets (
      id          TEXT PRIMARY KEY,
      user_id     TEXT NOT NULL,
      chat_id     TEXT,
      symbol      TEXT NOT NULL,
      status      TEXT NOT NULL,
      spec        TEXT NOT NULL,
      plan        TEXT NOT NULL,
      summary     TEXT NOT NULL,
      plan_hash   TEXT NOT NULL,
      checks      TEXT,
      preview     TEXT,
      contract    TEXT,
      account     TEXT,
      orders      TEXT NOT NULL DEFAULT '[]',
      fills       TEXT NOT NULL DEFAULT '[]',
      error       TEXT,
      created_at  BIGINT NOT NULL,
      updated_at  BIGINT NOT NULL,
      approved_at BIGINT,
      ended_at    BIGINT
    );
    CREATE INDEX IF NOT EXISTS idx_order_tickets_user ON order_tickets(user_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_order_tickets_status ON order_tickets(status);

    -- Trade workers: an approved spec compiled into exact IBKR orders (see server/lib/workers).
    -- spec/plan/summary are frozen at draft time; approval binds to plan_hash.
    CREATE TABLE IF NOT EXISTS workers (
      id          TEXT PRIMARY KEY,
      user_id     TEXT NOT NULL,
      name        TEXT NOT NULL,
      symbol      TEXT NOT NULL,
      side        TEXT NOT NULL,
      status      TEXT NOT NULL,
      spec        TEXT NOT NULL,
      plan        TEXT NOT NULL,
      summary     TEXT NOT NULL,
      plan_hash   TEXT NOT NULL,
      checks      TEXT NOT NULL DEFAULT '[]',
      preview     TEXT,
      runtime     TEXT,
      contract    TEXT,
      chat_id     TEXT,
      account     TEXT,
      error       TEXT,
      created_at  BIGINT NOT NULL,
      updated_at  BIGINT NOT NULL,
      approved_at BIGINT,
      ended_at    BIGINT
    );
    -- Every IBKR order a worker placed. (client_id, order_id) is how IBKR events map back;
    -- perm_id is IBKR's permanent id (survives sessions/usernames).
    CREATE TABLE IF NOT EXISTS worker_orders (
      id               TEXT PRIMARY KEY,
      worker_id        TEXT NOT NULL,
      plan_key         TEXT NOT NULL,
      role             TEXT NOT NULL,
      lot              INTEGER NOT NULL,
      tier             INTEGER,
      client_id        INTEGER NOT NULL,
      order_id         INTEGER NOT NULL,
      perm_id          BIGINT,
      parent_order_id  INTEGER,
      action           TEXT NOT NULL,
      order_type       TEXT NOT NULL,
      quantity         DOUBLE PRECISION NOT NULL,
      limit_price      DOUBLE PRECISION,
      stop_price       DOUBLE PRECISION,
      status           TEXT NOT NULL,
      filled           DOUBLE PRECISION NOT NULL DEFAULT 0,
      avg_fill_price   DOUBLE PRECISION,
      cancel_requested INTEGER NOT NULL DEFAULT 0,
      last_error       TEXT,
      created_at       BIGINT NOT NULL,
      updated_at       BIGINT NOT NULL
    );
    -- Fills keyed by IBKR's execution id WITHOUT its correction suffix (….01 → ….02 replaces).
    CREATE TABLE IF NOT EXISTS worker_fills (
      exec_base   TEXT PRIMARY KEY,
      exec_id     TEXT NOT NULL,
      worker_id   TEXT NOT NULL,
      order_row   TEXT NOT NULL,
      order_id    INTEGER NOT NULL,
      role        TEXT NOT NULL,
      lot         INTEGER NOT NULL,
      side        TEXT NOT NULL,
      shares      DOUBLE PRECISION NOT NULL,
      price       DOUBLE PRECISION NOT NULL,
      commission  DOUBLE PRECISION,
      time        TEXT NOT NULL,
      at          BIGINT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS worker_events (
      id         BIGSERIAL PRIMARY KEY,
      worker_id  TEXT NOT NULL,
      at         BIGINT NOT NULL,
      kind       TEXT NOT NULL,
      message    TEXT NOT NULL,
      data       TEXT
    );
    CREATE TABLE IF NOT EXISTS worker_limits (
      user_id    TEXT PRIMARY KEY,
      limits     TEXT NOT NULL,
      updated_at BIGINT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_workers_user ON workers(user_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_workers_status ON workers(status);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_worker_orders_oid ON worker_orders(client_id, order_id);
    CREATE INDEX IF NOT EXISTS idx_worker_orders_worker ON worker_orders(worker_id);
    CREATE INDEX IF NOT EXISTS idx_worker_fills_worker ON worker_fills(worker_id);
    CREATE INDEX IF NOT EXISTS idx_worker_events_worker ON worker_events(worker_id, at);
    -- Worker groups: several workers approved on one card and linked (one-cancels-others, pairs,
    -- combined P&L rules). Members are ordinary workers carrying group_id / group_key.
    CREATE TABLE IF NOT EXISTS worker_groups (
      id          TEXT PRIMARY KEY,
      user_id     TEXT NOT NULL,
      chat_id     TEXT,
      name        TEXT NOT NULL,
      status      TEXT NOT NULL,
      spec        TEXT NOT NULL,
      summary     TEXT NOT NULL,
      plan_hash   TEXT NOT NULL,
      runtime     TEXT,
      error       TEXT,
      created_at  BIGINT NOT NULL,
      updated_at  BIGINT NOT NULL,
      approved_at BIGINT,
      ended_at    BIGINT
    );
    CREATE INDEX IF NOT EXISTS idx_worker_groups_user ON worker_groups(user_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_worker_groups_status ON worker_groups(status);
    ALTER TABLE workers ADD COLUMN IF NOT EXISTS group_id TEXT;
    ALTER TABLE workers ADD COLUMN IF NOT EXISTS group_key TEXT;
    -- A change card (revision draft) points at the running worker it changes; version counts applied changes.
    ALTER TABLE workers ADD COLUMN IF NOT EXISTS revises TEXT;
    ALTER TABLE workers ADD COLUMN IF NOT EXISTS version INTEGER NOT NULL DEFAULT 1;

    CREATE INDEX IF NOT EXISTS idx_chats_project ON chats(project_id);
    CREATE INDEX IF NOT EXISTS idx_chats_user ON chats(user_id);
    CREATE INDEX IF NOT EXISTS idx_memory_user ON memory(user_id);
    CREATE INDEX IF NOT EXISTS idx_projects_user ON projects(user_id);
    CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
    CREATE INDEX IF NOT EXISTS idx_usage_user ON usage_log(user_id);
    CREATE INDEX IF NOT EXISTS idx_positions_user ON positions(user_id);
    CREATE INDEX IF NOT EXISTS idx_transactions_user ON transactions(user_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_snapshots_user ON portfolio_snapshots(user_id, ts);
    CREATE INDEX IF NOT EXISTS idx_tasks_user ON tasks(user_id);
    CREATE INDEX IF NOT EXISTS idx_task_runs_task ON task_runs(task_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_task_runs_user ON task_runs(user_id, read);
    CREATE INDEX IF NOT EXISTS idx_bridge_tokens_user ON bridge_tokens(user_id);
    CREATE INDEX IF NOT EXISTS idx_mcp_servers_user ON mcp_servers(user_id);
    CREATE INDEX IF NOT EXISTS idx_skills_user ON skills(user_id);
  `)
  // purge expired sessions at boot
  await prepare(`DELETE FROM sessions WHERE expires_at < ?`).run(Date.now())
  // Sign-in tokens are kept as their SHA-256 only (a copy of the database must not hand anyone a working session
  // or a paired browser). Ones written before that are turned into theirs in place: nobody is signed out.
  await exec(`
    UPDATE sessions SET token = 'h1:' || encode(sha256(convert_to(token, 'UTF8')), 'hex') WHERE token NOT LIKE 'h1:%';
    UPDATE bridge_tokens SET token = 'h1:' || encode(sha256(convert_to(token, 'UTF8')), 'hex') WHERE token NOT LIKE 'h1:%';
  `)
}

/* ── helpers ─────────────────────────────────────────────────── */
function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback
  try {
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

interface ChatRow {
  id: string
  title: string
  model: string | null
  pinned: number
  project_id: string | null
  user_id: string | null
  created_at: number
  updated_at: number
  summary: string | null
  compacted_at: number | null
  skill_ids: string | null
  mcp_ids: string | null
  mode: string | null
  task_id: string | null
  trading: number | null
  group_id?: string | null
  temp?: number | null
  temp_with?: string | null
  unread?: number | null
  wire?: string | null
}
const toChat = (r: ChatRow): Chat => ({
  id: r.id,
  title: r.title,
  model: r.model,
  pinned: !!r.pinned,
  projectId: r.project_id ?? null,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
  compactedAt: r.compacted_at ?? null,
  skillIds: r.skill_ids ? (parseJson<string[]>(r.skill_ids, []) ) : null,
  mcpIds: r.mcp_ids ? (parseJson<string[]>(r.mcp_ids, []) ) : null,
  mode: (r.mode as ChatMode | null) ?? null,
  taskId: r.task_id ?? null,
  trading: !!r.trading,
  groupId: r.group_id ?? null,
  temp: !!r.temp,
  tempWith: parseJson<string[]>(r.temp_with, []),
  unread: !!r.unread,
  wire: parseJson<Chat['wire']>(r.wire, null),
})

const stmtSetSummary = prepare(`UPDATE chats SET summary = ?, compacted_at = ? WHERE id = ?`)
const stmtGetSummary = prepare(`SELECT summary FROM chats WHERE id = ?`)
/** Store a compaction summary + the timestamp through which it covers messages. */
export async function setChatSummary(chatId: string, summary: string, compactedAt: number): Promise<void> {
  await stmtSetSummary.run(summary, compactedAt, chatId)
}
/** The chat's compaction summary (server-side only — never sent to the client). */
export async function getChatSummary(chatId: string): Promise<string | null> {
  const row = await stmtGetSummary.get<{ summary: string | null }>(chatId)
  return row?.summary ?? null
}

interface MessageRow {
  id: string
  chat_id: string
  role: string
  content: string
  citations: string | null
  tool_events: string | null
  segments: string | null
  meta: string | null
  created_at: number
}
const toMessage = (r: MessageRow): ChatMessage => ({
  id: r.id,
  chatId: r.chat_id,
  role: r.role as ChatMessage['role'],
  content: r.content,
  citations: parseJson<Citation[] | undefined>(r.citations, undefined),
  toolEvents: parseJson<ToolEvent[] | undefined>(r.tool_events, undefined),
  segments: parseJson<ChatMessage['segments']>(r.segments, undefined),
  meta: parseJson<ChatMessage['meta']>(r.meta, undefined),
  createdAt: r.created_at,
})

/* ── chats ───────────────────────────────────────────────────── */
const stmtInsertChat = prepare(
  `INSERT INTO chats (id, title, model, pinned, project_id, user_id, created_at, updated_at, summary, compacted_at, task_id)
   VALUES (@id, @title, @model, @pinned, @project_id, @user_id, @created_at, @updated_at, @summary, @compacted_at, @task_id)`,
)
// Sidebar list: exclude task-run chats (task_id IS NOT NULL) — those live in the task's run history.
const stmtListChats = prepare(`SELECT * FROM chats WHERE user_id = ? AND task_id IS NULL ORDER BY pinned DESC, updated_at DESC`)
const stmtGetChat = prepare(`SELECT * FROM chats WHERE id = ?`)
const stmtTouchChat = prepare(`UPDATE chats SET updated_at = ? WHERE id = ?`)
const stmtRenameChat = prepare(`UPDATE chats SET title = ?, updated_at = ? WHERE id = ?`)
const stmtPinChat = prepare(`UPDATE chats SET pinned = ?, updated_at = ? WHERE id = ?`)
const stmtDeleteChat = prepare(`DELETE FROM chats WHERE id = ?`)

export async function createChat(
  title = 'New chat',
  model: string | null = null,
  projectId: string | null = null,
  userId: string | null = null,
  taskId: string | null = null,
): Promise<Chat> {
  const ts = now()
  const chat: ChatRow = {
    id: nanoid(),
    title,
    model,
    pinned: 0,
    project_id: projectId,
    user_id: userId,
    created_at: ts,
    updated_at: ts,
    summary: null,
    compacted_at: null,
    skill_ids: null,
    mcp_ids: null,
    mode: null,
    task_id: taskId,
    trading: 0,
  }
  await stmtInsertChat.run(chat)
  return toChat(chat)
}
export async function listChats(userId: string): Promise<Chat[]> {
  return (await stmtListChats.all<ChatRow>(userId)).map(toChat)
}
export async function getChat(id: string): Promise<Chat | null> {
  const row = await stmtGetChat.get<ChatRow>(id)
  return row ? toChat(row) : null
}
/** Ownership check helper — returns the owning user id (or null). */
export async function getChatUserId(id: string): Promise<string | null> {
  const row = await stmtGetChat.get<ChatRow>(id)
  return row?.user_id ?? null
}
export async function touchChat(id: string): Promise<void> {
  await stmtTouchChat.run(now(), id)
}
export async function renameChat(id: string, title: string): Promise<void> {
  await stmtRenameChat.run(title, now(), id)
}
export async function setChatPinned(id: string, pinned: boolean): Promise<void> {
  await stmtPinChat.run(pinned ? 1 : 0, now(), id)
}
const stmtSetChatTools = prepare(`UPDATE chats SET skill_ids = @skill_ids, mcp_ids = @mcp_ids, updated_at = @updated_at WHERE id = @id`)
/** Persist a chat's active Skill/MCP selection (null = use the user's defaults). */
export async function setChatTools(id: string, skillIds: string[] | null, mcpIds: string[] | null): Promise<void> {
  await stmtSetChatTools.run({
    id,
    skill_ids: skillIds ? JSON.stringify(skillIds) : null,
    mcp_ids: mcpIds ? JSON.stringify(mcpIds) : null,
    updated_at: now(),
  })
}
const stmtSetChatMode = prepare(`UPDATE chats SET mode = ?, updated_at = ? WHERE id = ?`)
/** Persist a chat's model mode (fast/expert/heavy); null = default ('fast'). */
export async function setChatMode(id: string, mode: ChatMode | null): Promise<void> {
  await stmtSetChatMode.run(mode, now(), id)
}
const stmtSetChatTrading = prepare(`UPDATE chats SET trading = ? WHERE id = ?`)
/** Per-chat Trading switch (worker tools attached to this chat's turns). */
export async function setChatTrading(id: string, on: boolean): Promise<void> {
  await stmtSetChatTrading.run(on ? 1 : 0, id)
}
const stmtSetChatModel = prepare(`UPDATE chats SET model = ?, updated_at = ? WHERE id = ?`)
/** Persist the chat's model id (registry-validated by the routes); null = default. */
export async function setChatModel(id: string, model: string | null): Promise<void> {
  await stmtSetChatModel.run(model, now(), id)
}

export async function deleteChat(id: string): Promise<void> {
  await deleteChatTasks(id)
  // Watchers outlive their chat: their next AI wakeup opens a new one.
  await prepare(`UPDATE watchers SET chat_id = NULL WHERE chat_id = ?`).run(id)
  await stmtDeleteChat.run(id)
}

/* ── per-host fetch-method memory ─────────────────────────────────────── */
export type FetchMethod = 'plain' | 'render'
export interface HostMethod {
  host: string
  method: FetchMethod
  ok: boolean
  status: number | null
  tries: number
  fails: number
  lastError: string | null
  createdAt: number
  updatedAt: number
}
interface HostMethodRow {
  host: string; method: string; ok: number; status: number | null
  tries: number; fails: number; last_error: string | null; created_at: number; updated_at: number
}
const toHostMethod = (r: HostMethodRow): HostMethod => ({
  host: r.host, method: (r.method as FetchMethod), ok: !!r.ok, status: r.status,
  tries: r.tries, fails: r.fails, lastError: r.last_error, createdAt: r.created_at, updatedAt: r.updated_at,
})
const normHost = (h: string): string => h.trim().toLowerCase().replace(/^www\./, '')

const stmtGetHostMethod = prepare(`SELECT * FROM host_methods WHERE host = ?`)
const stmtListHostMethods = prepare(`SELECT * FROM host_methods ORDER BY updated_at DESC`)
const stmtInsertHostMethod = prepare(
  `INSERT INTO host_methods (host, method, ok, status, tries, fails, last_error, created_at, updated_at)
   VALUES (@host, @method, @ok, @status, @tries, @fails, @last_error, @created_at, @updated_at)`,
)
const stmtUpdateHostMethod = prepare(
  `UPDATE host_methods SET method = @method, ok = @ok, status = @status, tries = @tries,
   fails = @fails, last_error = @last_error, updated_at = @updated_at WHERE host = @host`,
)
const stmtDeleteHostMethod = prepare(`DELETE FROM host_methods WHERE host = ?`)

/** The remembered best method for a host, or null if never tried. */
export async function getHostMethod(host: string): Promise<HostMethod | null> {
  const r = await stmtGetHostMethod.get<HostMethodRow>(normHost(host))
  return r ? toHostMethod(r) : null
}
export async function listHostMethods(): Promise<HostMethod[]> {
  return (await stmtListHostMethods.all<HostMethodRow>()).map(toHostMethod)
}
/** Record the outcome of fetching a host with a given method (learns over time). */
export async function recordHostMethod(
  host: string, method: FetchMethod, ok: boolean, status: number | null, error?: string | null,
): Promise<void> {
  const h = normHost(host)
  if (!h) return
  const existing = await stmtGetHostMethod.get<HostMethodRow>(h)
  const ts = now()
  if (existing) {
    await stmtUpdateHostMethod.run({
      host: h, method, ok: ok ? 1 : 0, status: status ?? null,
      tries: existing.tries + 1, fails: existing.fails + (ok ? 0 : 1),
      last_error: error ?? null, updated_at: ts,
    })
  } else {
    await stmtInsertHostMethod.run({
      host: h, method, ok: ok ? 1 : 0, status: status ?? null,
      tries: 1, fails: ok ? 0 : 1, last_error: error ?? null, created_at: ts, updated_at: ts,
    })
  }
}
export async function forgetHostMethod(host: string): Promise<void> {
  await stmtDeleteHostMethod.run(normHost(host))
}

/* ── messages ────────────────────────────────────────────────── */
const stmtInsertMessage = prepare(
  `INSERT INTO messages (id, chat_id, role, content, citations, tool_events, segments, meta, created_at)
   VALUES (@id, @chat_id, @role, @content, @citations, @tool_events, @segments, @meta, @created_at)`,
)
const stmtListMessages = prepare(`SELECT * FROM messages WHERE chat_id = ? ORDER BY created_at ASC, id ASC`)

export async function addMessage(
  msg: Omit<ChatMessage, 'createdAt'> & { createdAt?: number },
): Promise<ChatMessage> {
  const createdAt = msg.createdAt ?? now()
  await stmtInsertMessage.run({
    id: msg.id,
    chat_id: msg.chatId,
    role: msg.role,
    content: msg.content,
    citations: msg.citations ? JSON.stringify(msg.citations) : null,
    tool_events: msg.toolEvents ? JSON.stringify(msg.toolEvents) : null,
    segments: msg.segments ? JSON.stringify(msg.segments) : null,
    meta: msg.meta ? JSON.stringify(msg.meta) : null,
    created_at: createdAt,
  })
  await touchChat(msg.chatId)
  return { ...msg, createdAt }
}
const stmtSetMessageMeta = prepare(`UPDATE messages SET meta = ? WHERE id = ?`)
/** Merge into a saved message's meta (a wakeup marks its trigger line quiet after the run). */
export async function setMessageMeta(id: string, patch: NonNullable<ChatMessage['meta']>): Promise<void> {
  const row = await prepare(`SELECT meta FROM messages WHERE id = ?`).get<{ meta: string | null }>(id)
  await stmtSetMessageMeta.run(JSON.stringify({ ...parseJson<Record<string, unknown>>(row?.meta, {}), ...patch }), id)
}
export async function listMessages(chatId: string): Promise<ChatMessage[]> {
  return (await stmtListMessages.all<MessageRow>(chatId)).map(toMessage)
}

/* ── memory (long-term AI memory) ────────────────────────────── */
const stmtListMemory = prepare(
  `SELECT * FROM memory WHERE user_id = @userId AND scope = @scope AND scope_id IS NOT DISTINCT FROM @scopeId
   ORDER BY kind, updated_at DESC`,
)
const stmtInsertMemory = prepare(
  `INSERT INTO memory (id, user_id, scope, scope_id, kind, label, value, created_at, updated_at)
   VALUES (@id, @user_id, @scope, @scope_id, @kind, @label, @value, @created_at, @updated_at)`,
)
const stmtUpdateMemory = prepare(
  `UPDATE memory SET label = @label, value = @value, kind = @kind, updated_at = @updated_at WHERE id = @id`,
)
const stmtFindMemoryByLabel = prepare(
  `SELECT * FROM memory WHERE user_id = @userId AND scope = @scope AND scope_id IS NOT DISTINCT FROM @scopeId
   AND kind = @kind AND lower(label) = lower(@label) LIMIT 1`,
)
const stmtDeleteMemory = prepare(`DELETE FROM memory WHERE id = ? AND user_id = ?`)
const stmtDeleteMemoryByLabel = prepare(`DELETE FROM memory WHERE user_id = ? AND lower(label) = lower(?)`)

interface MemoryRow {
  id: string
  user_id: string
  scope: string
  scope_id: string | null
  kind: string
  label: string
  value: string
  off?: number | null
  about?: string | null
  until_kind?: string | null
  until_at?: number | string | null
  ended_at?: number | string | null
  ended_why?: string | null
  created_at: number
  updated_at: number
}
const toMemory = (r: MemoryRow): Memory => ({
  id: r.id,
  scope: (r.scope ?? 'global') as MemoryScope,
  scopeId: r.scope_id ?? null,
  kind: r.kind as MemoryKind,
  label: r.label,
  value: parseJson<unknown>(r.value, null),
  off: !!r.off,
  ...(r.kind === 'note'
    ? {
        about: r.about ?? null,
        until: (r.until_kind ?? 'next') as NoteUntil,
        untilAt: r.until_at == null ? null : Number(r.until_at),
        endedAt: r.ended_at == null ? null : Number(r.ended_at),
        endedWhy: r.ended_why ?? null,
      }
    : {}),
  createdAt: r.created_at,
  updatedAt: r.updated_at,
})

export async function listMemory(
  userId: string,
  scope: MemoryScope = 'global',
  scopeId: string | null = null,
): Promise<Memory[]> {
  return (await stmtListMemory.all<MemoryRow>({ userId, scope, scopeId })).map(toMemory)
}
/** Upsert by (user,scope,scopeId,kind,label) so a fact isn't duplicated within a tier. */
export async function rememberMemory(
  userId: string,
  scope: MemoryScope,
  scopeId: string | null,
  kind: MemoryKind,
  label: string,
  value: unknown,
): Promise<Memory> {
  const ts = now()
  const existing = await stmtFindMemoryByLabel.get<MemoryRow>({ userId, scope, scopeId, kind, label })
  if (existing) {
    await stmtUpdateMemory.run({ id: existing.id, kind, label, value: JSON.stringify(value), updated_at: ts })
    return toMemory({ ...existing, kind, label, value: JSON.stringify(value), updated_at: ts })
  }
  const row: MemoryRow = {
    id: nanoid(),
    user_id: userId,
    scope,
    scope_id: scopeId,
    kind,
    label,
    value: JSON.stringify(value),
    created_at: ts,
    updated_at: ts,
  }
  await stmtInsertMemory.run(row)
  return toMemory(row)
}
/** Change one memory by hand: its name, its text, its kind, or whether the agents read it. */
export async function patchMemory(userId: string, id: string, p: { label?: string; value?: unknown; kind?: MemoryKind; off?: boolean }): Promise<Memory | null> {
  const row = await prepare(`SELECT * FROM memory WHERE id = ? AND user_id = ?`).get<MemoryRow>(id, userId)
  if (!row) return null
  const next = { id, label: p.label ?? row.label, value: p.value !== undefined ? JSON.stringify(p.value) : row.value, kind: p.kind ?? row.kind, updated_at: now() }
  await stmtUpdateMemory.run(next)
  if (p.off !== undefined) await prepare(`UPDATE memory SET off = ? WHERE id = ? AND user_id = ?`).run(p.off ? 1 : 0, id, userId)
  return toMemory({ ...row, ...next, off: p.off !== undefined ? (p.off ? 1 : 0) : row.off })
}
export async function forgetMemory(userId: string, idOrLabel: string): Promise<number> {
  const byId = await stmtDeleteMemory.run(idOrLabel, userId)
  if (byId.rowCount > 0) return byId.rowCount
  return (await stmtDeleteMemoryByLabel.run(userId, idOrLabel)).rowCount
}

/* ── notes on stocks (kind 'note', account-wide) — see lib/notes ── */
const stmtNotes = prepare(`SELECT * FROM memory WHERE user_id = @userId AND kind = 'note' ORDER BY ended_at IS NOT NULL, about, created_at DESC`)
const stmtEndNote = prepare(`UPDATE memory SET ended_at = @at, ended_why = @why, updated_at = @at WHERE id = @id AND user_id = @userId AND ended_at IS NULL`)
const stmtNoteSeen = prepare(`UPDATE memory SET seen_in = @seen WHERE id = @id`)
const stmtInsertNote = prepare(
  `INSERT INTO memory (id, user_id, scope, scope_id, kind, label, value, about, until_kind, until_at, seen_in, source_chat, created_at, updated_at)
   VALUES (@id, @userId, 'global', NULL, 'note', @label, @value, @about, @until, @untilAt, @seen, @chat, @at, @at)`,
)

/** Every note of the user on a stock — the ones that hold first, then the ended ones — with the accounts each was last seen held in. */
export async function listNotes(userId: string): Promise<(Memory & { seenIn: string[] })[]> {
  return (await stmtNotes.all<MemoryRow & { seen_in?: string | null }>({ userId })).map((r) => ({ ...toMemory(r), seenIn: parseJson<string[]>(r.seen_in ?? null, []) ?? [] }))
}
/** Write a note on `about`; the one that held until now ends as replaced. Returns the new note and the text it replaced. */
export async function writeNote(
  userId: string,
  n: { about: string; text: string; until: NoteUntil; untilAt: number | null; seenIn: string[]; chatId: string | null },
): Promise<{ note: Memory; replaced: string | null }> {
  const at = now()
  const was = (await listNotes(userId)).find((m) => m.about === n.about && m.endedAt == null)
  if (was) await stmtEndNote.run({ id: was.id, userId, at, why: 'replaced' })
  const id = nanoid()
  await stmtInsertNote.run({ id, userId, label: `note:${n.about}`, value: JSON.stringify(n.text), about: n.about, until: n.until, untilAt: n.untilAt, seen: JSON.stringify(n.seenIn), chat: n.chatId, at })
  const note = (await listNotes(userId)).find((m) => m.id === id)!
  return { note, replaced: was ? (typeof was.value === 'string' ? was.value : JSON.stringify(was.value)) : null }
}
export async function endNote(userId: string, id: string, why: string): Promise<boolean> {
  return (await stmtEndNote.run({ id, userId, at: now(), why })).rowCount > 0
}
export async function setNoteSeen(id: string, accounts: string[]): Promise<void> {
  await stmtNoteSeen.run({ id, seen: JSON.stringify(accounts) })
}

/* ── settings ────────────────────────────────────────────────── */
const DEFAULT_SETTINGS: AppSettings = {
  defaultModel: DEFAULT_MODEL,
  reasoningEffort: 'low',
  theme: 'dark',
  liveSearch: true,
  tickerSymbols: ['SPY.US', 'QQQ.US', 'DIA.US', 'IWM.US'],
  showPortfolioInTicker: false,
  showHoldingsInTicker: false,
  showWatchlistInTicker: false,
  telegramChatId: '',
  telegramBotToken: '',
  automation: { ...DEFAULT_AUTOMATION },
  compactAt: null,
  commissionPlan: 'fixed', // the paper account's plan (whatIf-verified 2026-09-27)
  tradeNotify: true,
  tradeNotifyRules: true,
  // 90%: in the 2026-09-27 tests ≈ free on news-driven drops and a small cost otherwise, while
  // cutting the trades that came close and then hit the stop.
  insurance: { ...DEFAULT_INSURANCE },
  band: { ...DEFAULT_BAND },
}
const stmtGetSettings = prepare(`SELECT data FROM user_settings WHERE user_id = ?`)
const stmtSetSettings = prepare(
  `INSERT INTO user_settings (user_id, data) VALUES (@user_id, @data)
   ON CONFLICT (user_id) DO UPDATE SET data = @data`,
)
export async function getSettings(userId: string): Promise<AppSettings> {
  const row = await stmtGetSettings.get<{ data: string }>(userId)
  return { ...DEFAULT_SETTINGS, ...parseJson<Partial<AppSettings>>(row?.data, {}) }
}
// The Telegram bot token is sealed with the server's vault like every other key (it can send in the user's name).
const SEALED = 'sealed:'
const telegramContext = (userId: string) => `user:${userId}:telegram:bot-token`

export async function saveSettings(userId: string, patch: Partial<AppSettings>): Promise<AppSettings> {
  const p = { ...patch }
  const tg = typeof p.telegramBotToken === 'string' ? p.telegramBotToken.trim() : ''
  if (tg && !tg.startsWith(SEALED)) p.telegramBotToken = SEALED + (await sealSecret(tg, telegramContext(userId)))
  const next = { ...(await getSettings(userId)), ...p }
  await stmtSetSettings.run({ user_id: userId, data: JSON.stringify(next) })
  return next
}
/** The user's Telegram bot credentials (server-side only — never sent to the client). */
export async function getTelegramConfig(userId: string): Promise<{ token: string; chatId: string }> {
  const s = await getSettings(userId)
  const raw = (s.telegramBotToken ?? '').trim()
  let token = raw
  if (raw.startsWith(SEALED)) token = await openSecret(raw.slice(SEALED.length), telegramContext(userId)).catch(() => '')
  else if (raw) await saveSettings(userId, { telegramBotToken: raw }).catch(() => {}) // one kept in plain text before: sealed now
  return { token, chatId: (s.telegramChatId ?? '').trim() }
}
/** Seal the Telegram tokens that were kept in plain text before (at start; each is also sealed when first read). */
export async function sealPlainTelegramTokens(): Promise<number> {
  const rows = await prepare(`SELECT user_id, data FROM user_settings`).all<{ user_id: string; data: string }>()
  let n = 0
  for (const r of rows) {
    const t = parseJson<Partial<AppSettings>>(r.data, {}).telegramBotToken?.trim()
    if (t && !t.startsWith(SEALED)) {
      await saveSettings(r.user_id, { telegramBotToken: t })
      n++
    }
  }
  return n
}

/* ── projects ────────────────────────────────────────────────── */
interface ProjectRow {
  id: string
  name: string
  instructions: string | null
  user_id: string | null
  created_at: number
  updated_at: number
}
const toProject = (r: ProjectRow): Project => ({
  id: r.id,
  name: r.name,
  instructions: r.instructions,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
})
const stmtInsertProject = prepare(
  `INSERT INTO projects (id, name, instructions, user_id, created_at, updated_at)
   VALUES (@id, @name, @instructions, @user_id, @created_at, @updated_at)`,
)
const stmtListProjects = prepare(`SELECT * FROM projects WHERE user_id = ? ORDER BY updated_at DESC`)
const stmtGetProject = prepare(`SELECT * FROM projects WHERE id = ?`)
const stmtRenameProject = prepare(`UPDATE projects SET name = ?, updated_at = ? WHERE id = ?`)
const stmtProjectInstr = prepare(`UPDATE projects SET instructions = ?, updated_at = ? WHERE id = ?`)
const stmtDeleteProject = prepare(`DELETE FROM projects WHERE id = ?`)
const stmtUnfileChats = prepare(`UPDATE chats SET project_id = NULL WHERE project_id = ?`)
const stmtSetChatProject = prepare(`UPDATE chats SET project_id = ?, updated_at = ? WHERE id = ?`)

export async function createProject(name = 'New project', userId: string | null = null): Promise<Project> {
  const ts = now()
  const row: ProjectRow = { id: nanoid(), name, instructions: null, user_id: userId, created_at: ts, updated_at: ts }
  await stmtInsertProject.run(row)
  return toProject(row)
}
export async function listProjects(userId: string): Promise<Project[]> {
  return (await stmtListProjects.all<ProjectRow>(userId)).map(toProject)
}
export async function getProject(id: string): Promise<Project | null> {
  const r = await stmtGetProject.get<ProjectRow>(id)
  return r ? toProject(r) : null
}
export async function getProjectUserId(id: string): Promise<string | null> {
  const r = await stmtGetProject.get<ProjectRow>(id)
  return r?.user_id ?? null
}
export async function renameProject(id: string, name: string): Promise<void> {
  await stmtRenameProject.run(name, now(), id)
}
export async function setProjectInstructions(id: string, instructions: string): Promise<void> {
  await stmtProjectInstr.run(instructions, now(), id)
}
export async function deleteProject(id: string): Promise<void> {
  await stmtUnfileChats.run(id)
  await stmtDeleteProject.run(id)
}
export async function setChatProject(chatId: string, projectId: string | null): Promise<void> {
  await stmtSetChatProject.run(projectId, now(), chatId)
}

/* ── message search (cross-chat, per-chat) ───────────────────── */
interface HitRow {
  id: string
  chat_id: string
  title: string
  role: string
  content: string
  created_at: number
}
const stmtSearchProject = prepare(`
  SELECT m.id, m.chat_id, c.title, m.role, m.content, m.created_at
  FROM messages m JOIN chats c ON c.id = m.chat_id
  WHERE c.user_id = @userId AND c.project_id = @projectId AND m.chat_id != @excludeChatId
    AND m.role IN ('user','assistant') AND m.content ILIKE @like
  ORDER BY m.created_at DESC LIMIT @limit
`)
const stmtSearchAll = prepare(`
  SELECT m.id, m.chat_id, c.title, m.role, m.content, m.created_at
  FROM messages m JOIN chats c ON c.id = m.chat_id
  WHERE c.user_id = @userId AND m.role IN ('user','assistant') AND m.content ILIKE @like
  ORDER BY m.created_at DESC LIMIT @limit
`)
// Per-chat (one conversation), oldest→newest so the AI reads matches in chronological order.
const stmtSearchChat = prepare(`
  SELECT m.id, m.chat_id, c.title, m.role, m.content, m.created_at
  FROM messages m JOIN chats c ON c.id = m.chat_id
  WHERE c.user_id = @userId AND m.chat_id = @chatId
    AND m.role IN ('user','assistant') AND m.content ILIKE @like
  ORDER BY m.created_at ASC LIMIT @limit
`)
function snippet(content: string, query: string): string {
  const i = content.toLowerCase().indexOf(query.toLowerCase())
  if (i < 0) return content.slice(0, 200)
  const start = Math.max(0, i - 80)
  return `${start > 0 ? '…' : ''}${content.slice(start, i + query.length + 140).trim()}…`
}
const toHit = (q: string) => (r: HitRow): MessageHit => ({
  messageId: r.id,
  chatId: r.chat_id,
  chatTitle: r.title,
  role: r.role as MessageHit['role'],
  snippet: snippet(r.content, q),
  createdAt: r.created_at,
})
// A 1-char query is a near-everything ILIKE scan — require ≥2 (the UI does too).
const SEARCH_MIN = 2
export async function searchProjectMessages(
  userId: string,
  projectId: string,
  query: string,
  excludeChatId = '',
  limit = 12,
): Promise<MessageHit[]> {
  const q = query.trim()
  if (q.length < SEARCH_MIN || !userId || !projectId) return []
  const rows = await stmtSearchProject.all<HitRow>({ userId, projectId, excludeChatId, like: `%${q}%`, limit })
  return rows.map(toHit(q))
}
export async function searchAllMessages(userId: string, query: string, limit = 20): Promise<MessageHit[]> {
  const q = query.trim()
  if (q.length < SEARCH_MIN || !userId) return []
  const rows = await stmtSearchAll.all<HitRow>({ userId, like: `%${q}%`, limit })
  return rows.map(toHit(q))
}
export async function searchChatMessages(userId: string, chatId: string, query: string, limit = 30): Promise<MessageHit[]> {
  const q = query.trim()
  if (q.length < SEARCH_MIN || !userId || !chatId) return []
  const rows = await stmtSearchChat.all<HitRow>({ userId, chatId, like: `%${q}%`, limit })
  return rows.map(toHit(q))
}

/* ── users / sessions / usage ────────────────────────────────── */
interface UserRow {
  id: string
  username: string
  name: string | null
  password_hash: string
  salt: string
  role: string
  tokens_in: number
  tokens_out: number
  token_limit: number | null
  task_daily_limit: number | null
  task_occasional_limit: number | null
  max_files: number | null
  created_at: number
  last_login: number | null
}
const toUser = (r: UserRow): User => ({
  id: r.id,
  username: r.username,
  name: r.name,
  role: r.role as User['role'],
  tokensIn: r.tokens_in,
  tokensOut: r.tokens_out,
  tokenLimit: r.token_limit ?? null,
  taskDailyLimit: r.task_daily_limit ?? null,
  taskOccasionalLimit: r.task_occasional_limit ?? null,
  maxFiles: r.max_files ?? null,
  createdAt: r.created_at,
  lastLogin: r.last_login,
})
const toSessionUser = (r: UserRow): SessionUser => ({
  id: r.id,
  username: r.username,
  name: r.name,
  role: r.role as User['role'],
  maxFiles: r.max_files ?? null,
})

const stmtCountUsers = prepare(`SELECT COUNT(*) AS n FROM users`)
const stmtInsertUser = prepare(
  `INSERT INTO users (id, username, name, password_hash, salt, role, tokens_in, tokens_out, created_at, last_login)
   VALUES (@id, @username, @name, @password_hash, @salt, @role, 0, 0, @created_at, NULL)`,
)
const stmtUserByUsername = prepare(`SELECT * FROM users WHERE lower(username) = lower(?)`)
const stmtUserById = prepare(`SELECT * FROM users WHERE id = ?`)
const stmtListUsers = prepare(`SELECT * FROM users ORDER BY role DESC, created_at ASC`)
const stmtSetLastLogin = prepare(`UPDATE users SET last_login = ? WHERE id = ?`)
const stmtAddUsage = prepare(`UPDATE users SET tokens_in = tokens_in + ?, tokens_out = tokens_out + ? WHERE id = ?`)
const stmtInsertUsageLog = prepare(
  `INSERT INTO usage_log (id, user_id, chat_id, model, input, output, created_at, billing, cost_usd)
   VALUES (@id, @user_id, @chat_id, @model, @input, @output, @created_at, @billing, @cost_usd)`,
)
const stmtInsertSession = prepare(
  `INSERT INTO sessions (token, user_id, created_at, expires_at) VALUES (@token, @user_id, @created_at, @expires_at)`,
)
const stmtGetSession = prepare(`SELECT user_id, expires_at FROM sessions WHERE token = ?`)
const stmtDeleteSession = prepare(`DELETE FROM sessions WHERE token = ?`)

/* ── bridge device tokens (browser fetch extension pairing) ───────────── */
const stmtInsertBridgeToken = prepare(
  `INSERT INTO bridge_tokens (id, token, user_id, label, created_at) VALUES (@id, @token, @user_id, @label, @created_at)`,
)
const stmtResolveBridgeToken = prepare(`SELECT id, user_id, label FROM bridge_tokens WHERE token = ?`)
const stmtListBridgeTokens = prepare(
  `SELECT id, label, created_at, last_seen_at FROM bridge_tokens WHERE user_id = ? ORDER BY created_at DESC`,
)
const stmtTouchBridgeToken = prepare(`UPDATE bridge_tokens SET last_seen_at = @ts WHERE id = @id`)
const stmtDeleteBridgeToken = prepare(`DELETE FROM bridge_tokens WHERE id = @id AND user_id = @user_id`)

export interface BridgeToken {
  id: string
  label: string
  createdAt: number
  lastSeenAt: number | null
}

export async function createBridgeToken(userId: string, label: string): Promise<{ id: string; token: string; label: string; createdAt: number }> {
  const id = nanoid()
  const token = `lbx_${nanoid(40)}`
  const createdAt = now()
  const clean = (label || 'Device').trim().slice(0, 60) || 'Device'
  await stmtInsertBridgeToken.run({ id, token: tokenDigest(token), user_id: userId, label: clean, created_at: createdAt })
  return { id, token, label: clean, createdAt }
}

/** Resolve a device token to its owner (and touch last-seen). Null if unknown. */
export async function resolveBridgeToken(token: string): Promise<{ id: string; userId: string; label: string } | null> {
  if (!token) return null
  const r = await stmtResolveBridgeToken.get<{ id: string; user_id: string; label: string }>(tokenDigest(token))
  if (!r) return null
  await stmtTouchBridgeToken.run({ id: r.id, ts: now() })
  return { id: r.id, userId: r.user_id, label: r.label }
}

export async function listBridgeTokens(userId: string): Promise<BridgeToken[]> {
  const rows = await stmtListBridgeTokens.all<{ id: string; label: string; created_at: number; last_seen_at: number | null }>(userId)
  return rows.map((r) => ({ id: r.id, label: r.label, createdAt: r.created_at, lastSeenAt: r.last_seen_at ?? null }))
}

export async function touchBridgeDevice(id: string): Promise<void> {
  await stmtTouchBridgeToken.run({ id, ts: now() })
}

export async function deleteBridgeToken(userId: string, id: string): Promise<boolean> {
  const r = await stmtDeleteBridgeToken.run({ id, user_id: userId })
  return r.rowCount > 0
}

/* ── user MCP servers ─────────────────────────────────────────────────── */
export interface McpServer {
  id: string
  label: string
  url: string
  allowedTools: string[]
  enabled: boolean
}
interface McpRow { id: string; label: string; url: string; allowed_tools: string | null; enabled: number }
const toMcp = (r: McpRow): McpServer => ({
  id: r.id, label: r.label, url: r.url,
  allowedTools: (r.allowed_tools ?? '').split(',').map((s) => s.trim()).filter(Boolean),
  enabled: !!r.enabled,
})
const stmtInsertMcp = prepare(
  `INSERT INTO mcp_servers (id, user_id, label, url, allowed_tools, enabled, created_at)
   VALUES (@id, @user_id, @label, @url, @allowed_tools, @enabled, @created_at)`,
)
const stmtListMcp = prepare(`SELECT id, label, url, allowed_tools, enabled FROM mcp_servers WHERE user_id = ? ORDER BY created_at ASC`)
const stmtUpdateMcp = prepare(
  `UPDATE mcp_servers SET label = @label, url = @url, allowed_tools = @allowed_tools, enabled = @enabled WHERE id = @id AND user_id = @user_id`,
)
const stmtDeleteMcp = prepare(`DELETE FROM mcp_servers WHERE id = @id AND user_id = @user_id`)

export async function listMcpServers(userId: string): Promise<McpServer[]> {
  return (await stmtListMcp.all<McpRow>(userId)).map(toMcp)
}
export async function listEnabledMcpServers(userId: string): Promise<McpServer[]> {
  return (await listMcpServers(userId)).filter((m) => m.enabled)
}
export async function createMcpServer(userId: string, label: string, url: string, allowedTools: string): Promise<McpServer> {
  const id = nanoid()
  await stmtInsertMcp.run({ id, user_id: userId, label: label.slice(0, 80) || 'MCP', url: url.slice(0, 500), allowed_tools: allowedTools || null, enabled: 1, created_at: now() })
  return { id, label, url, allowedTools: allowedTools.split(',').map((s) => s.trim()).filter(Boolean), enabled: true }
}
export async function updateMcpServer(userId: string, id: string, p: { label: string; url: string; allowedTools: string; enabled: boolean }): Promise<boolean> {
  const r = await stmtUpdateMcp.run({ id, user_id: userId, label: p.label.slice(0, 80), url: p.url.slice(0, 500), allowed_tools: p.allowedTools || null, enabled: p.enabled ? 1 : 0 })
  return r.rowCount > 0
}
export async function deleteMcpServer(userId: string, id: string): Promise<boolean> {
  return (await stmtDeleteMcp.run({ id, user_id: userId })).rowCount > 0
}

/* ── Skills (reusable instruction modules) ────────────────────────────── */
export interface Skill {
  id: string
  name: string
  instructions: string
  enabled: boolean
}
interface SkillRow { id: string; name: string; instructions: string; enabled: number }
const toSkill = (r: SkillRow): Skill => ({ id: r.id, name: r.name, instructions: r.instructions, enabled: !!r.enabled })
const stmtInsertSkill = prepare(
  `INSERT INTO skills (id, user_id, name, instructions, enabled, created_at) VALUES (@id, @user_id, @name, @instructions, @enabled, @created_at)`,
)
const stmtListSkills = prepare(`SELECT id, name, instructions, enabled FROM skills WHERE user_id = ? ORDER BY created_at ASC`)
const stmtUpdateSkill = prepare(`UPDATE skills SET name = @name, instructions = @instructions, enabled = @enabled WHERE id = @id AND user_id = @user_id`)
const stmtDeleteSkill = prepare(`DELETE FROM skills WHERE id = @id AND user_id = @user_id`)

export async function listSkills(userId: string): Promise<Skill[]> {
  return (await stmtListSkills.all<SkillRow>(userId)).map(toSkill)
}
export async function listEnabledSkills(userId: string): Promise<Skill[]> {
  return (await listSkills(userId)).filter((s) => s.enabled)
}
export async function createSkill(userId: string, name: string, instructions: string): Promise<Skill> {
  const id = nanoid()
  await stmtInsertSkill.run({ id, user_id: userId, name: name.slice(0, 80) || 'Skill', instructions: instructions.slice(0, 50000), enabled: 1, created_at: now() })
  return { id, name, instructions, enabled: true }
}
export async function updateSkill(userId: string, id: string, p: { name: string; instructions: string; enabled: boolean }): Promise<boolean> {
  const r = await stmtUpdateSkill.run({ id, user_id: userId, name: p.name.slice(0, 80), instructions: p.instructions.slice(0, 8000), enabled: p.enabled ? 1 : 0 })
  return r.rowCount > 0
}
export async function deleteSkill(userId: string, id: string): Promise<boolean> {
  return (await stmtDeleteSkill.run({ id, user_id: userId })).rowCount > 0
}
const stmtClaimChats = prepare(`UPDATE chats SET user_id = ? WHERE user_id IS NULL`)
const stmtClaimMemory = prepare(`UPDATE memory SET user_id = ? WHERE user_id IS NULL`)
const stmtClaimProjects = prepare(`UPDATE projects SET user_id = ? WHERE user_id IS NULL`)

export async function countUsers(): Promise<number> {
  const r = await stmtCountUsers.get<{ n: number }>()
  return r?.n ?? 0
}
export interface NewUser {
  username: string
  password_hash: string
  salt: string
  role?: 'admin' | 'user'
  name?: string | null
}
export async function createUser(u: NewUser): Promise<User> {
  const row = {
    id: nanoid(),
    username: u.username,
    name: u.name ?? null,
    password_hash: u.password_hash,
    salt: u.salt,
    role: u.role ?? 'user',
    created_at: now(),
  }
  await stmtInsertUser.run(row)
  return toUser((await stmtUserById.get<UserRow>(row.id))!)
}
export async function getUserByUsernameRaw(username: string): Promise<UserRow | null> {
  return (await stmtUserByUsername.get<UserRow>(username)) ?? null
}
export async function getUserById(id: string): Promise<User | null> {
  const r = await stmtUserById.get<UserRow>(id)
  return r ? toUser(r) : null
}
const stmtCountAdmins = prepare(`SELECT COUNT(*) AS n FROM users WHERE role = 'admin'`)
export async function countAdmins(): Promise<number> {
  const r = await stmtCountAdmins.get<{ n: number }>()
  return r?.n ?? 0
}
/** A new password for a user (and every other session of theirs is signed out by the caller). */
export async function setUserPassword(id: string, passwordHash: string, salt: string): Promise<boolean> {
  return (await prepare(`UPDATE users SET password_hash = ?, salt = ? WHERE id = ?`).run(passwordHash, salt, id)).rowCount > 0
}
export async function listUsers(): Promise<User[]> {
  return (await stmtListUsers.all<UserRow>()).map(toUser)
}
/**
 * Delete a user and everything kept for them: conversations, memory, settings — and every connection and key
 * that could act for them (broker links and logins, the Grok sign-in, API keys, connector tokens, paired
 * browsers). The caller first lets their workers and copies go without trading (routes/admin.ts).
 */
export async function deleteUser(id: string): Promise<void> {
  // Rows of parts that may not be set up on every server go first, each on its own: one missing table must not
  // keep a user — or their keys — from being deleted.
  for (const sql of [
    `DELETE FROM turn_research WHERE chat_id IN (SELECT id FROM chats WHERE user_id = ?)`,
    `DELETE FROM api_keys WHERE owner = ?`,
    `DELETE FROM invites WHERE inviter_id = ? AND used_by IS NULL`,
    `DELETE FROM copy_grants WHERE leader_id = ? OR follower_id = ?`,
    `DELETE FROM fed_leaders WHERE user_id = ?`,
    `DELETE FROM fed_invites WHERE leader_id = ?`,
    `DELETE FROM fed_outbox WHERE leader_id = ?`,
    `DELETE FROM fed_peers WHERE leader_id = ?`,
    `DELETE FROM table_jobs WHERE user_id = ?`,
    `DELETE FROM workspaces WHERE user_id = ?`,
    `DELETE FROM agent_folders WHERE user_id = ?`,
    `DELETE FROM agent_groups WHERE user_id = ?`,
  ])
    await transaction(async (q) => {
      await q(sql, sql.includes('OR follower_id') ? [id, id] : [id])
    }).catch(() => {})
  await transaction(async (q) => {
    // what could act for them
    await q(`DELETE FROM robinhood_links WHERE user_id = ?`, [id])
    await q(`DELETE FROM broker_credentials WHERE user_id = ?`, [id])
    await q(`DELETE FROM xai_subscriptions WHERE user_id = ?`, [id])
    await q(`DELETE FROM mcp_servers WHERE user_id = ?`, [id])
    await q(`DELETE FROM bridge_tokens WHERE user_id = ?`, [id])
    await q(`DELETE FROM watchers WHERE user_id = ?`, [id])
    // their trading records
    for (const t of ['worker_orders', 'worker_fills', 'worker_events'])
      await q(`DELETE FROM ${t} WHERE worker_id IN (SELECT id FROM workers WHERE user_id = ?)`, [id])
    await q(`DELETE FROM workers WHERE user_id = ?`, [id])
    await q(`DELETE FROM worker_limits WHERE user_id = ?`, [id])
    await q(`DELETE FROM worker_groups WHERE user_id = ?`, [id])
    await q(`DELETE FROM order_tickets WHERE user_id = ?`, [id])
    await q(`DELETE FROM rh_orders WHERE user_id = ?`, [id])
    await q(`DELETE FROM holding_levels WHERE user_id = ?`, [id])
    await q(`DELETE FROM watchlist WHERE user_id = ?`, [id])
    await q(`DELETE FROM ai_wakes WHERE user_id = ?`, [id])
    await q(`DELETE FROM skills WHERE user_id = ?`, [id])
    await q(`DELETE FROM chats WHERE user_id = ?`, [id]) // messages cascade via chat FK
    await q(`DELETE FROM memory WHERE user_id = ?`, [id])
    await q(`DELETE FROM projects WHERE user_id = ?`, [id])
    await q(`DELETE FROM usage_log WHERE user_id = ?`, [id])
    await q(`DELETE FROM tasks WHERE user_id = ?`, [id])
    await q(`DELETE FROM task_runs WHERE user_id = ?`, [id])
    await q(`DELETE FROM positions WHERE user_id = ?`, [id])
    await q(`DELETE FROM transactions WHERE user_id = ?`, [id])
    await q(`DELETE FROM portfolio_snapshots WHERE user_id = ?`, [id])
    await q(`DELETE FROM user_settings WHERE user_id = ?`, [id])
    await q(`DELETE FROM users WHERE id = ?`, [id]) // sessions cascade via user FK
  })
}
export async function setLastLogin(id: string): Promise<void> {
  await stmtSetLastLogin.run(now(), id)
}
/** What the user is called on the screen and by their agents. */
export async function setUserName(id: string, name: string | null): Promise<void> {
  await prepare(`UPDATE users SET name = ? WHERE id = ?`).run(name, id)
}
const stmtSetTokenLimit = prepare(`UPDATE users SET token_limit = ? WHERE id = ?`)
export async function setUserTokenLimit(id: string, limit: number | null): Promise<void> {
  await stmtSetTokenLimit.run(limit, id)
}
const stmtSetTaskLimits = prepare(`UPDATE users SET task_daily_limit = ?, task_occasional_limit = ? WHERE id = ?`)
export async function setUserTaskLimits(id: string, daily: number | null, occasional: number | null): Promise<void> {
  await stmtSetTaskLimits.run(daily, occasional, id)
}
const stmtSetMaxFiles = prepare(`UPDATE users SET max_files = ? WHERE id = ?`)
export async function setUserMaxFiles(id: string, n: number | null): Promise<void> {
  await stmtSetMaxFiles.run(n, id)
}
export async function addUsage(
  userId: string,
  chatId: string | null,
  model: string | null,
  input: number,
  output: number,
  billing: { via?: 'api' | 'subscription'; costUsd?: number | null } = {},
): Promise<void> {
  if (!input && !output) return
  await stmtAddUsage.run(input, output, userId)
  await stmtInsertUsageLog.run({
    id: nanoid(),
    user_id: userId,
    chat_id: chatId,
    model,
    input,
    output,
    created_at: now(),
    billing: billing.via ?? 'api',
    cost_usd: billing.costUsd ?? null,
  })
}

export interface UsageSplit {
  runs: number
  input: number
  output: number
  costUsd: number
}
const stmtUsageSplit = prepare(
  `SELECT billing, COUNT(*) AS runs, COALESCE(SUM(input), 0) AS input, COALESCE(SUM(output), 0) AS output,
          COALESCE(SUM(cost_usd), 0) AS cost
     FROM usage_log WHERE user_id = ? AND created_at >= ? GROUP BY billing`,
)
/** Token use since `since`, split by who paid (the server's API key vs the user's subscription). */
export async function usageByBilling(userId: string, since: number): Promise<Record<'api' | 'subscription', UsageSplit>> {
  const out: Record<'api' | 'subscription', UsageSplit> = {
    api: { runs: 0, input: 0, output: 0, costUsd: 0 },
    subscription: { runs: 0, input: 0, output: 0, costUsd: 0 },
  }
  for (const r of await stmtUsageSplit.all<{ billing: string; runs: string; input: string; output: string; cost: string }>(userId, since)) {
    const k = r.billing === 'subscription' ? 'subscription' : 'api'
    out[k] = { runs: Number(r.runs), input: Number(r.input), output: Number(r.output), costUsd: Number(r.cost) }
  }
  return out
}
/** What is kept of a sign-in token: its SHA-256 (the token itself lives only in the user's cookie / extension). */
export const tokenDigest = (token: string) => `h1:${createHash('sha256').update(token, 'utf8').digest('hex')}`

export async function createSession(userId: string): Promise<{ token: string; expiresAt: number }> {
  const token = nanoid(32)
  const ts = now()
  const expiresAt = ts + SESSION_TTL_MS
  await stmtInsertSession.run({ token: tokenDigest(token), user_id: userId, created_at: ts, expires_at: expiresAt })
  return { token, expiresAt }
}
export async function getSessionUser(token: string): Promise<SessionUser | null> {
  if (!token) return null
  const key = tokenDigest(token)
  const s = await stmtGetSession.get<{ user_id: string; expires_at: number }>(key)
  if (!s) return null
  if (s.expires_at < now()) {
    await stmtDeleteSession.run(key)
    return null
  }
  const u = await stmtUserById.get<UserRow>(s.user_id)
  return u ? toSessionUser(u) : null
}
export async function deleteSession(token: string): Promise<void> {
  await stmtDeleteSession.run(tokenDigest(token))
}
/** Sign a user out everywhere — but in `keep` (the session they are using now). */
export async function deleteOtherSessions(userId: string, keep?: string): Promise<void> {
  await prepare(`DELETE FROM sessions WHERE user_id = ? AND token <> ?`).run(userId, keep ? tokenDigest(keep) : '')
}
export async function claimOrphanData(userId: string): Promise<void> {
  await stmtClaimChats.run(userId)
  await stmtClaimMemory.run(userId)
  await stmtClaimProjects.run(userId)
}

/* ── portfolio ───────────────────────────────────────────────── */
interface PositionRow {
  id: string
  user_id: string
  symbol: string
  quantity: number
  cost_basis: number
  stop_loss: number | null
  take_profit: number | null
  created_at: number
  updated_at: number
  superseded?: number | null
}
const toPosition = (r: PositionRow): Position => ({
  id: r.id,
  symbol: r.symbol,
  quantity: r.quantity,
  costBasis: r.cost_basis,
  stopLoss: r.stop_loss ?? null,
  takeProfit: r.take_profit ?? null,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
})
interface TxnRow {
  id: string
  user_id: string
  symbol: string
  side: string
  quantity: number
  price: number
  fee: number
  note: string | null
  created_at: number
}
const toTxn = (r: TxnRow): Transaction => ({
  id: r.id,
  symbol: r.symbol,
  side: r.side as TradeSide,
  quantity: r.quantity,
  price: r.price,
  fee: r.fee,
  note: r.note,
  createdAt: r.created_at,
})
const stmtListPositions = prepare(`SELECT * FROM positions WHERE user_id = ? ORDER BY symbol ASC`)
const stmtGetPosition = prepare(`SELECT * FROM positions WHERE user_id = ? AND symbol = ?`)
const stmtUpsertPosition = prepare(
  `INSERT INTO positions (id, user_id, symbol, quantity, cost_basis, created_at, updated_at)
   VALUES (@id, @user_id, @symbol, @quantity, @cost_basis, @created_at, @updated_at)
   ON CONFLICT (user_id, symbol) DO UPDATE SET quantity = @quantity, cost_basis = @cost_basis, updated_at = @updated_at`,
)
const stmtRemovePosition = prepare(`DELETE FROM positions WHERE user_id = ? AND symbol = ?`)
const stmtInsertTxn = prepare(
  `INSERT INTO transactions (id, user_id, symbol, side, quantity, price, fee, note, created_at)
   VALUES (@id, @user_id, @symbol, @side, @quantity, @price, @fee, @note, @created_at)`,
)
const stmtListTxns = prepare(`SELECT * FROM transactions WHERE user_id = ? ORDER BY created_at DESC LIMIT ?`)

export async function listPositions(userId: string): Promise<Position[]> {
  return (await stmtListPositions.all<PositionRow>(userId)).map(toPosition)
}
export async function listTransactions(userId: string, limit = 100): Promise<Transaction[]> {
  return (await stmtListTxns.all<TxnRow>(userId, limit)).map(toTxn)
}
/** Manually set/replace a holding (quantity ≤ 0 removes it). */
export async function setPosition(
  userId: string,
  symbol: string,
  quantity: number,
  costBasis: number,
): Promise<Position | null> {
  const ts = now()
  if (quantity <= 0) {
    await stmtRemovePosition.run(userId, symbol)
    return null
  }
  const cur = await stmtGetPosition.get<PositionRow>(userId, symbol)
  await stmtUpsertPosition.run({
    id: cur?.id ?? nanoid(),
    user_id: userId,
    symbol,
    quantity,
    cost_basis: costBasis,
    created_at: cur?.created_at ?? ts,
    updated_at: ts,
  })
  return toPosition((await stmtGetPosition.get<PositionRow>(userId, symbol))!)
}
export async function removePosition(userId: string, symbol: string): Promise<void> {
  await stmtRemovePosition.run(userId, symbol)
}

/* ── watchlist (user-curated symbols, no shares) ─────────────── */
const stmtListWatchlist = prepare(`SELECT symbol FROM watchlist WHERE user_id = ? ORDER BY added_at ASC`)
const stmtAddWatchlist = prepare(
  `INSERT INTO watchlist (user_id, symbol, added_at) VALUES (?, ?, ?) ON CONFLICT (user_id, symbol) DO NOTHING`,
)
const stmtRemoveWatchlist = prepare(`DELETE FROM watchlist WHERE user_id = ? AND symbol = ?`)
export async function listWatchlist(userId: string): Promise<string[]> {
  return (await stmtListWatchlist.all<{ symbol: string }>(userId)).map((r) => r.symbol)
}
export async function addWatchlist(userId: string, symbol: string): Promise<string[]> {
  const s = symbol.trim().toUpperCase()
  if (s) await stmtAddWatchlist.run(userId, s, now())
  return listWatchlist(userId)
}
export async function removeWatchlist(userId: string, symbol: string): Promise<string[]> {
  await stmtRemoveWatchlist.run(userId, symbol.trim().toUpperCase())
  return listWatchlist(userId)
}
export async function getPosition(userId: string, symbol: string): Promise<Position | null> {
  const r = await stmtGetPosition.get<PositionRow>(userId, symbol)
  return r ? toPosition(r) : null
}
const stmtSetLevels = prepare(
  `UPDATE positions SET stop_loss = ?, take_profit = ?, updated_at = ? WHERE user_id = ? AND symbol = ?`,
)
/** Set stop-loss / take-profit on an existing holding (null clears). */
export async function setLevels(
  userId: string,
  symbol: string,
  stopLoss: number | null,
  takeProfit: number | null,
): Promise<Position | null> {
  await stmtSetLevels.run(stopLoss, takeProfit, now(), userId, symbol)
  const r = await stmtGetPosition.get<PositionRow>(userId, symbol)
  return r ? toPosition(r) : null
}
/* ── live portfolio support ─────────────────────────────────── */
const stmtManualRows = prepare(`SELECT * FROM positions WHERE user_id = ? ORDER BY symbol ASC`)
const stmtSupersede = prepare(`UPDATE positions SET superseded = ? WHERE user_id = ? AND symbol = ? AND superseded IS NULL`)
const stmtUnsupersede = prepare(`UPDATE positions SET superseded = NULL WHERE user_id = ? AND symbol = ?`)
const stmtLevels = prepare(`SELECT symbol, stop_loss, take_profit FROM holding_levels WHERE user_id = ?`)
const stmtUpsertLevels = prepare(
  `INSERT INTO holding_levels (user_id, symbol, stop_loss, take_profit, updated_at) VALUES (?, ?, ?, ?, ?)
   ON CONFLICT (user_id, symbol) DO UPDATE SET stop_loss = EXCLUDED.stop_loss, take_profit = EXCLUDED.take_profit, updated_at = EXCLUDED.updated_at`,
)
const stmtUsersWithPositions = prepare(`SELECT DISTINCT user_id FROM positions`)
/** Hand-recorded holdings with their "superseded" mark (see the positions table). */
export async function listManualPositions(userId: string): Promise<(Position & { superseded: number | null })[]> {
  return (await stmtManualRows.all<PositionRow>(userId)).map((r) => ({ ...toPosition(r), superseded: r.superseded ?? null }))
}
export async function supersedePosition(userId: string, symbol: string): Promise<void> {
  await stmtSupersede.run(now(), userId, symbol)
}
/** A holding recorded (again) by hand counts again until a broker account shows the same symbol. */
export async function unsupersedePosition(userId: string, symbol: string): Promise<void> {
  await stmtUnsupersede.run(userId, symbol)
}
/** Stop-loss / take-profit notes by symbol: the per-symbol table first, a recorded holding's own otherwise. */
export async function listLevels(userId: string): Promise<Map<string, { stopLoss: number | null; takeProfit: number | null }>> {
  const out = new Map<string, { stopLoss: number | null; takeProfit: number | null }>()
  for (const r of await stmtManualRows.all<PositionRow>(userId)) if (r.stop_loss != null || r.take_profit != null) out.set(r.symbol, { stopLoss: r.stop_loss, takeProfit: r.take_profit })
  for (const r of await stmtLevels.all<{ symbol: string; stop_loss: number | null; take_profit: number | null }>(userId)) out.set(r.symbol, { stopLoss: r.stop_loss, takeProfit: r.take_profit })
  return out
}
export async function saveLevels(userId: string, symbol: string, stopLoss: number | null, takeProfit: number | null): Promise<void> {
  await stmtUpsertLevels.run(userId, symbol, stopLoss, takeProfit, now())
  await stmtSetLevels.run(stopLoss, takeProfit, now(), userId, symbol) // a recorded holding keeps the same note
}
export async function usersWithPositions(): Promise<string[]> {
  return (await stmtUsersWithPositions.all<{ user_id: string }>()).map((r) => r.user_id)
}

export interface TradeResult {
  positions: Position[]
  transaction: Transaction
}
/** Record a buy/sell, updating the holding (avg-cost on buy; qty down on sell). */
export async function applyTrade(
  userId: string,
  symbol: string,
  side: TradeSide,
  quantity: number,
  price: number,
  fee = 0,
  note: string | null = null,
): Promise<TradeResult> {
  const ts = now()
  const cur = await stmtGetPosition.get<PositionRow>(userId, symbol)
  const q0 = cur?.quantity ?? 0
  const cb0 = cur?.cost_basis ?? 0
  if (side === 'buy') {
    const newQty = q0 + quantity
    const newCb = newQty > 0 ? (q0 * cb0 + quantity * price + fee) / newQty : 0
    await stmtUpsertPosition.run({
      id: cur?.id ?? nanoid(),
      user_id: userId,
      symbol,
      quantity: newQty,
      cost_basis: newCb,
      created_at: cur?.created_at ?? ts,
      updated_at: ts,
    })
  } else {
    const newQty = q0 - quantity
    if (newQty <= 1e-9) {
      await stmtRemovePosition.run(userId, symbol)
    } else {
      await stmtUpsertPosition.run({
        id: cur?.id ?? nanoid(),
        user_id: userId,
        symbol,
        quantity: newQty,
        cost_basis: cb0,
        created_at: cur?.created_at ?? ts,
        updated_at: ts,
      })
    }
  }
  const txn: TxnRow = { id: nanoid(), user_id: userId, symbol, side, quantity, price, fee, note, created_at: ts }
  await stmtInsertTxn.run(txn)
  return { positions: await listPositions(userId), transaction: toTxn(txn) }
}

/* ── portfolio snapshots (hourly value history) ──────────────── */
const stmtInsertSnapshot = prepare(
  `INSERT INTO portfolio_snapshots (id, user_id, value, cost, ts, account) VALUES (@id, @user_id, @value, @cost, @ts, @account)`,
)
const stmtGetSnapshots = prepare(
  `SELECT value, cost, ts FROM portfolio_snapshots WHERE user_id = ? AND ts >= ? AND account = ? ORDER BY ts ASC`,
)
const stmtPruneSnapshots = prepare(`DELETE FROM portfolio_snapshots WHERE ts < ?`)
const stmtAllPositions = prepare(`SELECT user_id, symbol, quantity, cost_basis FROM positions`)

export async function addSnapshot(userId: string, value: number, cost: number, ts: number, account = 'all'): Promise<void> {
  await stmtInsertSnapshot.run({ id: nanoid(), user_id: userId, value, cost, ts, account })
}
export async function getSnapshots(userId: string, sinceTs: number, account = 'all'): Promise<PortfolioSnapshot[]> {
  const rows = await stmtGetSnapshots.all<{ value: number; cost: number; ts: number }>(userId, sinceTs, account)
  return rows.map((r) => ({ ts: r.ts, value: r.value, cost: r.cost }))
}
export async function pruneSnapshots(beforeTs: number): Promise<void> {
  await stmtPruneSnapshots.run(beforeTs)
}
export interface HeldRow {
  userId: string
  symbol: string
  quantity: number
  costBasis: number
}
export async function listAllPositions(): Promise<HeldRow[]> {
  const rows = await stmtAllPositions.all<{ user_id: string; symbol: string; quantity: number; cost_basis: number }>()
  return rows.map((r) => ({ userId: r.user_id, symbol: r.symbol, quantity: r.quantity, costBasis: r.cost_basis }))
}

/* ── scheduled tasks ─────────────────────────────────────────── */
interface TaskRow {
  id: string
  user_id: string
  title: string
  instructions: string
  frequency: string
  time_hhmm: string
  tz: string
  day_of_week: number | null
  day_of_month: number | null
  run_month: number | null
  run_day: number | null
  run_date: string | null
  notify: string
  mode: string | null
  model: string | null
  enabled: number
  last_fired_key: string | null
  last_run_at: number | null
  created_at: number
  schedule: string | null
  action: string
  run_in: string
  chat_id: string | null
  created_by: string
  next_run_at: number | null
  run_count: number
  done_at: number | null
  chat_title?: string | null
}

/** A task saved before schedules existed: its frequency / time columns as a schedule. */
export function legacySchedule(r: Pick<TaskRow, 'frequency' | 'time_hhmm' | 'tz' | 'day_of_week' | 'day_of_month' | 'run_month' | 'run_day' | 'run_date'>): Schedule {
  const time = /^\d{2}:\d{2}$/.test(r.time_hhmm) ? r.time_hhmm : '09:00'
  const tz = r.tz || 'America/New_York'
  const two = (n: number | null, d: number) => String(n ?? d).padStart(2, '0')
  const raw =
    r.frequency === 'once'
      ? { kind: 'once', at: [`${r.run_date ?? '1970-01-01'} ${time}`], tz }
      : r.frequency === 'weekly'
        ? { kind: 'weekly', weekdays: [r.day_of_week ?? 1], times: [time], tz }
        : r.frequency === 'monthly'
          ? { kind: 'monthly', monthDays: [r.day_of_month ?? 1], times: [time], tz }
          : r.frequency === 'yearly'
            ? { kind: 'yearly', dates: [`${two(r.run_month, 1)}-${two(r.run_day, 1)}`], times: [time], tz }
            : { kind: 'daily', times: [time], tz }
  return ScheduleSchema.parse(raw)
}

/** Old columns kept filled best-effort (an older build still reads them). */
function legacyColumns(s: Schedule) {
  const time = (s.times?.[0] ?? s.at?.[0]?.slice(11) ?? '09:30').slice(0, 5)
  const base = { time_hhmm: time, tz: s.tz, day_of_week: null as number | null, day_of_month: null as number | null, run_month: null as number | null, run_day: null as number | null, run_date: null as string | null }
  switch (s.kind) {
    case 'once':
      return { ...base, frequency: 'once', run_date: s.at![0].slice(0, 10) }
    case 'weekly':
      return { ...base, frequency: 'weekly', day_of_week: s.weekdays![0] }
    case 'monthly':
      return { ...base, frequency: 'monthly', day_of_month: s.monthDays?.find((d) => d > 0) ?? 28 }
    case 'yearly':
      return { ...base, frequency: 'yearly', run_month: Number(s.dates![0].slice(0, 2)), run_day: Number(s.dates![0].slice(3, 5)) }
    default:
      return { ...base, frequency: 'daily' }
  }
}

function scheduleOf(r: TaskRow): Schedule {
  if (r.schedule) {
    const p = ScheduleSchema.safeParse(parseJson<unknown>(r.schedule, null))
    if (p.success) return p.data
  }
  return legacySchedule(r)
}

const toTask = (r: TaskRow): Task => {
  const schedule = scheduleOf(r)
  return {
    id: r.id,
    title: r.title,
    instructions: r.instructions,
    schedule,
    scheduleText: describeSchedule(schedule),
    action: r.action === 'remind' ? 'remind' : 'ai',
    runIn: r.run_in === 'chat' && r.chat_id ? 'chat' : 'new',
    chatId: r.chat_id ?? null,
    chatTitle: r.chat_title ?? null,
    notify: (['app', 'telegram', 'both', 'auto'].includes(r.notify) ? r.notify : 'app') as Task['notify'],
    mode: (r.mode as ChatMode | null) ?? null,
    model: r.model ?? null,
    enabled: !!r.enabled,
    createdBy: r.created_by === 'ai' ? 'ai' : 'user',
    nextRunAt: r.next_run_at ?? null,
    runCount: r.run_count ?? 0,
    doneAt: r.done_at ?? null,
    lastRunAt: r.last_run_at,
    createdAt: r.created_at,
  }
}
/** A task plus its owner — used by the scheduler, which spans all users. */
export interface TaskWithUser extends Task {
  userId: string
}
const toTaskWithUser = (r: TaskRow): TaskWithUser => ({ ...toTask(r), userId: r.user_id })

const TASK_SELECT = `SELECT t.*, c.title AS chat_title FROM tasks t LEFT JOIN chats c ON c.id = t.chat_id`
const stmtInsertTask = prepare(
  `INSERT INTO tasks (id, user_id, title, instructions, frequency, time_hhmm, tz, day_of_week, day_of_month, run_month, run_day, run_date, notify, mode, model, enabled, last_fired_key, last_run_at, created_at,
     schedule, action, run_in, chat_id, created_by, next_run_at, run_count, done_at)
   VALUES (@id, @user_id, @title, @instructions, @frequency, @time_hhmm, @tz, @day_of_week, @day_of_month, @run_month, @run_day, @run_date, @notify, @mode, @model, @enabled, @last_fired_key, @last_run_at, @created_at,
     @schedule, @action, @run_in, @chat_id, @created_by, @next_run_at, @run_count, @done_at)`,
)
const stmtListTasks = prepare(`${TASK_SELECT} WHERE t.user_id = ? ORDER BY t.created_at DESC`)
const stmtListChatTasks = prepare(`${TASK_SELECT} WHERE t.user_id = ? AND t.chat_id = ? AND t.run_in = 'chat' ORDER BY t.created_at DESC`)
const stmtGetTask = prepare(`${TASK_SELECT} WHERE t.id = ?`)
const stmtDueTasks = prepare(`${TASK_SELECT} WHERE t.enabled = 1 AND t.next_run_at IS NOT NULL AND t.next_run_at <= ? ORDER BY t.next_run_at`)
const stmtNextDue = prepare(`SELECT MIN(next_run_at) AS at FROM tasks WHERE enabled = 1 AND next_run_at IS NOT NULL`)
const stmtUnscheduled = prepare(`SELECT * FROM tasks WHERE schedule IS NULL`)
const stmtDeleteTask = prepare(`DELETE FROM tasks WHERE id = ?`)
const stmtDeleteTaskRuns = prepare(`DELETE FROM task_runs WHERE task_id = ?`)
const stmtChatTaskIds = prepare(`SELECT id FROM tasks WHERE chat_id = ? AND run_in = 'chat'`)
const stmtSetTaskEnabled = prepare(`UPDATE tasks SET enabled = ?, next_run_at = ?, done_at = ? WHERE id = ?`)
// Claim one run: only the process whose update still sees the old next_run_at runs it.
const stmtClaimRun = prepare(
  `UPDATE tasks SET next_run_at = @next_run_at, run_count = run_count + @inc, last_run_at = @last_run_at, done_at = @done_at
   WHERE id = @id AND enabled = 1 AND next_run_at = @expected`,
)
const stmtUpdateTask = prepare(
  `UPDATE tasks SET title=@title, instructions=@instructions, frequency=@frequency, time_hhmm=@time_hhmm, tz=@tz,
   day_of_week=@day_of_week, day_of_month=@day_of_month, run_month=@run_month, run_day=@run_day, run_date=@run_date,
   notify=@notify, mode=@mode, model=@model, enabled=@enabled, last_fired_key=@last_fired_key,
   schedule=@schedule, action=@action, run_in=@run_in, chat_id=@chat_id, next_run_at=@next_run_at, run_count=@run_count, done_at=@done_at
   WHERE id=@id`,
)

export async function listTasks(userId: string): Promise<Task[]> {
  return (await stmtListTasks.all<TaskRow>(userId)).map(toTask)
}
/** The tasks that run inside this chat. */
export async function listChatTasks(userId: string, chatId: string): Promise<Task[]> {
  return (await stmtListChatTasks.all<TaskRow>(userId, chatId)).map(toTask)
}
export async function getTask(id: string): Promise<Task | null> {
  const r = await stmtGetTask.get<TaskRow>(id)
  return r ? toTask(r) : null
}
export async function getTaskWithUser(id: string): Promise<TaskWithUser | null> {
  const r = await stmtGetTask.get<TaskRow>(id)
  return r ? toTaskWithUser(r) : null
}
export async function getTaskUserId(id: string): Promise<string | null> {
  const r = await stmtGetTask.get<TaskRow>(id)
  return r?.user_id ?? null
}
/** Enabled tasks whose next run is at or before `ms`, soonest first. */
export async function listDueTasks(ms: number): Promise<TaskWithUser[]> {
  return (await stmtDueTasks.all<TaskRow>(ms)).map(toTaskWithUser)
}
/** The soonest next run of any enabled task (null when none is waiting). */
export async function nextTaskDueAt(): Promise<number | null> {
  const r = await stmtNextDue.get<{ at: number | string | null }>()
  return r?.at == null ? null : Number(r.at)
}
/** Tasks saved before schedules existed (their raw rows, for the one-time move). */
export async function listUnscheduledTaskRows(): Promise<TaskRow[]> {
  return await stmtUnscheduled.all<TaskRow>()
}
export type { TaskRow }

export interface NewTask {
  userId: string
  title: string
  instructions: string
  schedule: Schedule
  action: Task['action']
  runIn: Task['runIn']
  chatId: string | null
  notify: Task['notify']
  mode?: ChatMode | null
  model?: string | null
  createdBy: Task['createdBy']
  nextRunAt: number | null
  enabled?: boolean
}
export async function createTask(t: NewTask): Promise<Task> {
  const row: TaskRow = {
    id: nanoid(),
    user_id: t.userId,
    title: t.title,
    instructions: t.instructions,
    ...legacyColumns(t.schedule),
    notify: t.notify,
    mode: t.mode ?? null,
    model: t.model ?? null,
    enabled: t.enabled === false ? 0 : 1,
    last_fired_key: null,
    last_run_at: null,
    created_at: now(),
    schedule: JSON.stringify(t.schedule),
    action: t.action,
    run_in: t.runIn,
    chat_id: t.chatId,
    created_by: t.createdBy,
    next_run_at: t.nextRunAt,
    run_count: 0,
    done_at: t.nextRunAt == null && t.enabled !== false ? now() : null,
  }
  await stmtInsertTask.run(row)
  return (await getTask(row.id))!
}
export interface TaskPatch {
  title?: string
  instructions?: string
  schedule?: Schedule
  action?: Task['action']
  runIn?: Task['runIn']
  chatId?: string | null
  notify?: Task['notify']
  mode?: ChatMode | null
  model?: string | null
  enabled?: boolean
  nextRunAt?: number | null
  runCount?: number
  doneAt?: number | null
}
export async function updateTask(id: string, patch: TaskPatch): Promise<Task | null> {
  const cur = await stmtGetTask.get<TaskRow>(id)
  if (!cur) return null
  const schedule = patch.schedule ?? scheduleOf(cur)
  const next: TaskRow = {
    ...cur,
    ...legacyColumns(schedule),
    title: patch.title ?? cur.title,
    instructions: patch.instructions ?? cur.instructions,
    notify: patch.notify ?? cur.notify,
    mode: patch.mode === undefined ? cur.mode : patch.mode,
    model: patch.model === undefined ? cur.model : patch.model,
    enabled: patch.enabled === undefined ? cur.enabled : patch.enabled ? 1 : 0,
    schedule: JSON.stringify(schedule),
    action: patch.action ?? cur.action,
    run_in: patch.runIn ?? cur.run_in,
    chat_id: patch.chatId === undefined ? cur.chat_id : patch.chatId,
    next_run_at: patch.nextRunAt === undefined ? cur.next_run_at : patch.nextRunAt,
    run_count: patch.runCount ?? cur.run_count,
    done_at: patch.doneAt === undefined ? cur.done_at : patch.doneAt,
  }
  await stmtUpdateTask.run(next)
  return getTask(id)
}
export async function setTaskEnabled(id: string, enabled: boolean, nextRunAt: number | null, doneAt: number | null = null): Promise<void> {
  await stmtSetTaskEnabled.run(enabled ? 1 : 0, nextRunAt, doneAt, id)
}
/**
 * Claim the run due at `expected` and move the task on to `nextRunAt` (null = finished). False
 * when another process claimed it first or it was paused / changed meanwhile — then don't run it.
 */
export async function claimTaskRun(id: string, expected: number, o: { nextRunAt: number | null; counted: boolean; at: number }): Promise<boolean> {
  const r = await stmtClaimRun.run({
    id,
    expected,
    next_run_at: o.nextRunAt,
    inc: o.counted ? 1 : 0,
    last_run_at: o.at,
    done_at: o.nextRunAt == null ? o.at : null,
  })
  return r.rowCount === 1
}
export async function deleteTask(id: string): Promise<void> {
  await stmtDeleteTaskRuns.run(id)
  await stmtDeleteTask.run(id)
}

/* ── AI wakeups (the daily budget + the activity list) ───────── */
export interface WakeRow {
  id: string
  user_id: string
  source: string
  source_id: string
  chat_id: string | null
  title: string
  status: string
  detail: string
  day: string
  created_at: number
  finished_at: number | null
  via?: string | null
}
const stmtAddWake = prepare(
  `INSERT INTO ai_wakes (id, user_id, source, source_id, chat_id, title, status, detail, day, created_at, finished_at, via)
   VALUES (@id, @user_id, @source, @source_id, @chat_id, @title, @status, @detail, @day, @created_at, @finished_at, @via)`,
)
const stmtFinishWake = prepare(`UPDATE ai_wakes SET status = ?, detail = ?, chat_id = COALESCE(?, chat_id), finished_at = ? WHERE id = ?`)
// The budget is about money: a run the user's own Grok subscription paid for is not counted.
const stmtCountWakes = prepare(`SELECT COUNT(*) AS n FROM ai_wakes WHERE user_id = ? AND day = ? AND status <> 'skipped' AND (via IS NULL OR via <> 'subscription')`)
const stmtSetWakeVia = prepare(`UPDATE ai_wakes SET via = ? WHERE id = ?`)
const stmtListWakes = prepare(`SELECT * FROM ai_wakes WHERE user_id = ? ORDER BY created_at DESC LIMIT ?`)
export async function addWake(w: Omit<WakeRow, 'id' | 'created_at' | 'finished_at'> & { finished?: boolean }): Promise<string> {
  const id = nanoid()
  const { finished, ...rest } = w
  await stmtAddWake.run({ ...rest, via: rest.via ?? null, id, created_at: now(), finished_at: finished ? now() : null })
  return id
}
export async function setWakeVia(id: string, via: 'subscription' | 'api'): Promise<void> {
  await stmtSetWakeVia.run(via, id)
}
export async function finishWake(id: string, status: string, detail: string, chatId: string | null = null): Promise<void> {
  await stmtFinishWake.run(status, detail.slice(0, 600), chatId, now(), id)
}
/** AI wakeups of a budget day that ran (or are running) on the paid API key. */
export async function countWakes(userId: string, day: string): Promise<number> {
  const r = await stmtCountWakes.get<{ n: number | string }>(userId, day)
  return Number(r?.n ?? 0)
}
export async function listWakes(userId: string, limit = 50): Promise<WakeRow[]> {
  return await stmtListWakes.all<WakeRow>(userId, limit)
}

/** The chat whose AI made this task (its task_create call's output names the id). */
export async function findTaskOriginChat(taskId: string): Promise<string | null> {
  const like = `%${taskId.replace(/[\\%_]/g, (c) => `\\${c}`)}%`
  const r = await prepare(`SELECT chat_id FROM messages WHERE tool_events LIKE ? ESCAPE '\\' ORDER BY created_at LIMIT 1`).get<{ chat_id: string }>(like)
  return r?.chat_id ?? null
}

/* ── watchers + scans ────────────────────────────────────────── */
export interface WatcherRow {
  id: string
  user_id: string
  chat_id: string | null
  kind: WatcherKind
  name: string
  spec: string
  status: WatcherStatus
  runtime: string
  created_by: string
  next_run_at: number | null
  ends_at: number | null
  created_at: number
  updated_at: number
  chat_title?: string | null
}
const EMPTY_RUNTIME: WatchRuntime = { rules: {}, crossSide: {} }
export const toWatcher = (r: WatcherRow): WatcherRecord => ({
  id: r.id,
  kind: r.kind,
  name: r.name,
  status: r.status,
  chatId: r.chat_id,
  chatTitle: r.chat_title ?? null,
  createdBy: r.created_by === 'user' ? 'user' : 'ai',
  spec: parseJson(r.spec, {} as WatcherRecord['spec']),
  runtime: { ...EMPTY_RUNTIME, ...parseJson<Partial<WatchRuntime>>(r.runtime, {}) },
  nextRunAt: r.next_run_at,
  endsAt: r.ends_at,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
})
const WATCHER_SELECT = `SELECT w.*, c.title AS chat_title FROM watchers w LEFT JOIN chats c ON c.id = w.chat_id`
export async function createWatcher(w: {
  userId: string
  chatId: string | null
  kind: WatcherKind
  name: string
  spec: unknown
  createdBy: 'user' | 'ai'
  nextRunAt?: number | null
  endsAt?: number | null
}): Promise<WatcherRecord> {
  const id = `${w.kind === 'scan' ? 'sc' : 'wt'}_${nanoid(10)}`
  const ts = now()
  await prepare(
    `INSERT INTO watchers (id, user_id, chat_id, kind, name, spec, status, runtime, created_by, next_run_at, ends_at, created_at, updated_at)
     VALUES (@id, @user_id, @chat_id, @kind, @name, @spec, 'active', @runtime, @created_by, @next_run_at, @ends_at, @ts, @ts)`,
  ).run({
    id,
    user_id: w.userId,
    chat_id: w.chatId,
    kind: w.kind,
    name: w.name,
    spec: JSON.stringify(w.spec),
    runtime: JSON.stringify(EMPTY_RUNTIME),
    created_by: w.createdBy,
    next_run_at: w.nextRunAt ?? null,
    ends_at: w.endsAt ?? null,
    ts,
  })
  return (await getWatcher(id))!
}
export async function getWatcher(id: string): Promise<(WatcherRecord & { userId: string }) | null> {
  const r = await prepare(`${WATCHER_SELECT} WHERE w.id = ?`).get<WatcherRow>(id)
  return r ? { ...toWatcher(r), userId: r.user_id } : null
}
export async function listWatchers(userId: string): Promise<WatcherRecord[]> {
  return (await prepare(`${WATCHER_SELECT} WHERE w.user_id = ? ORDER BY w.created_at DESC`).all<WatcherRow>(userId)).map(toWatcher)
}
/** Every active watcher and scan (the engine, across users). */
export async function listActiveWatchers(): Promise<(WatcherRecord & { userId: string })[]> {
  return (await prepare(`${WATCHER_SELECT} WHERE w.status = 'active'`).all<WatcherRow>()).map((r) => ({ ...toWatcher(r), userId: r.user_id }))
}
export async function updateWatcher(
  id: string,
  p: { name?: string; spec?: unknown; status?: WatcherStatus; runtime?: WatchRuntime; nextRunAt?: number | null; endsAt?: number | null; chatId?: string | null },
): Promise<void> {
  const sets: string[] = []
  const vals: unknown[] = []
  const add = (col: string, v: unknown) => {
    sets.push(`${col} = ?`)
    vals.push(v)
  }
  if (p.name !== undefined) add('name', p.name)
  if (p.spec !== undefined) add('spec', JSON.stringify(p.spec))
  if (p.status !== undefined) add('status', p.status)
  if (p.runtime !== undefined) add('runtime', JSON.stringify(p.runtime))
  if (p.nextRunAt !== undefined) add('next_run_at', p.nextRunAt)
  if (p.endsAt !== undefined) add('ends_at', p.endsAt)
  if (p.chatId !== undefined) add('chat_id', p.chatId)
  add('updated_at', now())
  await prepare(`UPDATE watchers SET ${sets.join(', ')} WHERE id = ?`).run(...vals, id)
}
/** Claim a scan's run (only one process runs it); false when someone else did or it changed. */
export async function claimScanRun(id: string, expected: number, next: number | null): Promise<boolean> {
  const r = await prepare(`UPDATE watchers SET next_run_at = ?, updated_at = ? WHERE id = ? AND status = 'active' AND next_run_at = ?`).run(next, now(), id, expected)
  return r.rowCount === 1
}
export async function deleteWatcher(id: string): Promise<void> {
  await prepare(`DELETE FROM watcher_events WHERE watcher_id = ?`).run(id)
  await prepare(`DELETE FROM watchers WHERE id = ?`).run(id)
}
export async function addWatcherEvent(watcherId: string, kind: string, message: string, data?: unknown): Promise<void> {
  await prepare(`INSERT INTO watcher_events (id, watcher_id, kind, message, data, created_at) VALUES (?, ?, ?, ?, ?, ?)`).run(
    nanoid(),
    watcherId,
    kind,
    message.slice(0, 1000),
    data === undefined ? null : JSON.stringify(data),
    now(),
  )
}
export async function listWatcherEvents(watcherId: string, limit = 30): Promise<WatcherEventRecord[]> {
  const rows = await prepare(`SELECT * FROM watcher_events WHERE watcher_id = ? ORDER BY created_at DESC LIMIT ?`).all<{ id: string; kind: string; message: string; data: string | null; created_at: number }>(watcherId, limit)
  return rows.map((r) => ({ id: r.id, kind: r.kind, message: r.message, data: parseJson(r.data, null), createdAt: r.created_at }))
}

/** Deleting a chat takes the tasks that ran inside it along. */
export async function deleteChatTasks(chatId: string): Promise<void> {
  for (const r of await stmtChatTaskIds.all<{ id: string }>(chatId)) await deleteTask(r.id)
}

/* ── task runs (history + in-app notifications) ──────────────── */
interface TaskRunRow {
  id: string
  task_id: string
  user_id: string
  chat_id: string | null
  title: string
  summary: string
  status: TaskRun['status']
  read: number
  created_at: number
}
const toTaskRun = (r: TaskRunRow): TaskRun => ({
  id: r.id,
  taskId: r.task_id,
  chatId: r.chat_id,
  title: r.title,
  summary: r.summary,
  status: r.status,
  read: !!r.read,
  createdAt: r.created_at,
})
const stmtInsertRun = prepare(
  `INSERT INTO task_runs (id, task_id, user_id, chat_id, title, summary, status, read, created_at)
   VALUES (@id, @task_id, @user_id, @chat_id, @title, @summary, @status, 0, @created_at)`,
)
const stmtListRuns = prepare(`SELECT * FROM task_runs WHERE task_id = ? ORDER BY created_at DESC LIMIT 50`)
const stmtUnreadCount = prepare(`SELECT COUNT(*) AS n FROM task_runs WHERE user_id = ? AND read = 0`)
const stmtMarkRunRead = prepare(`UPDATE task_runs SET read = 1 WHERE id = ? AND user_id = ?`)
const stmtMarkUserRunsRead = prepare(`UPDATE task_runs SET read = 1 WHERE user_id = ?`)

export async function addTaskRun(r: {
  taskId: string
  userId: string
  chatId: string | null
  title: string
  summary: string
  status: TaskRun['status']
}): Promise<TaskRun> {
  const row: TaskRunRow = {
    id: nanoid(),
    task_id: r.taskId,
    user_id: r.userId,
    chat_id: r.chatId,
    title: r.title,
    summary: r.summary,
    status: r.status,
    read: 0,
    created_at: now(),
  }
  await stmtInsertRun.run(row)
  return toTaskRun(row)
}
export async function listTaskRuns(taskId: string): Promise<TaskRun[]> {
  return (await stmtListRuns.all<TaskRunRow>(taskId)).map(toTaskRun)
}
export async function unreadRunCount(userId: string): Promise<number> {
  const r = await stmtUnreadCount.get<{ n: number }>(userId)
  return r?.n ?? 0
}
export async function markRunRead(id: string, userId: string): Promise<void> {
  await stmtMarkRunRead.run(id, userId)
}
export async function markAllRunsRead(userId: string): Promise<void> {
  await stmtMarkUserRunsRead.run(userId)
}

/* ── broker credentials (sealed by server/lib/vault.ts) ─────────────── */
export interface BrokerCredentialRow {
  user_id: string
  broker: string
  mode: string
  username_enc: string
  password_enc: string
  username_hint: string
  enabled: number
  created_at: number
  updated_at: number
}
const stmtGetBrokerCred = prepare(`SELECT * FROM broker_credentials WHERE user_id = ? AND broker = ?`)
const stmtFirstEnabledBrokerCred = prepare(
  `SELECT * FROM broker_credentials WHERE broker = ? AND enabled = 1 ORDER BY updated_at DESC LIMIT 1`,
)
const stmtUpsertBrokerCred = prepare(
  `INSERT INTO broker_credentials (user_id, broker, mode, username_enc, password_enc, username_hint, enabled, created_at, updated_at)
   VALUES (@user_id, @broker, @mode, @username_enc, @password_enc, @username_hint, 1, @ts, @ts)
   ON CONFLICT (user_id, broker) DO UPDATE SET
     mode = EXCLUDED.mode, username_enc = EXCLUDED.username_enc, password_enc = EXCLUDED.password_enc,
     username_hint = EXCLUDED.username_hint, enabled = 1, updated_at = EXCLUDED.updated_at`,
)
const stmtSetBrokerCredEnabled = prepare(
  `UPDATE broker_credentials SET enabled = ?, updated_at = ? WHERE user_id = ? AND broker = ?`,
)
const stmtDeleteBrokerCred = prepare(`DELETE FROM broker_credentials WHERE user_id = ? AND broker = ?`)

export async function getBrokerCredential(userId: string, broker: string): Promise<BrokerCredentialRow | null> {
  return (await stmtGetBrokerCred.get<BrokerCredentialRow>(userId, broker)) ?? null
}
/** The single active login for a broker (the gateway runs one session at a time). */
export async function getActiveBrokerCredential(broker: string): Promise<BrokerCredentialRow | null> {
  return (await stmtFirstEnabledBrokerCred.get<BrokerCredentialRow>(broker)) ?? null
}
export async function upsertBrokerCredential(c: {
  userId: string
  broker: string
  mode: string
  usernameEnc: string
  passwordEnc: string
  usernameHint: string
}): Promise<void> {
  await stmtUpsertBrokerCred.run({
    user_id: c.userId,
    broker: c.broker,
    mode: c.mode,
    username_enc: c.usernameEnc,
    password_enc: c.passwordEnc,
    username_hint: c.usernameHint,
    ts: now(),
  })
}
export async function setBrokerCredentialEnabled(userId: string, broker: string, enabled: boolean): Promise<void> {
  await stmtSetBrokerCredEnabled.run(enabled ? 1 : 0, now(), userId, broker)
}
export async function deleteBrokerCredential(userId: string, broker: string): Promise<void> {
  await stmtDeleteBrokerCred.run(userId, broker)
}

/* ── Robinhood (OAuth to its Trading MCP) ──────────────────────────── */
export interface RobinhoodLinkRow {
  user_id: string
  client_id: string | null
  redirect_uri: string | null
  access_sealed: string | null
  refresh_sealed: string | null
  token_endpoint: string | null
  expires_at: number | null
  last_refresh: number | null
  status: 'pending' | 'active' | 'needs_login'
  tool_count: number | null
  last_error: string | null
  connected_at: number | null
  created_at: number
  updated_at: number
}
const stmtGetRh = prepare(`SELECT * FROM robinhood_links WHERE user_id = ?`)
const stmtActiveRh = prepare(`SELECT * FROM robinhood_links WHERE status = 'active' AND access_sealed IS NOT NULL ORDER BY connected_at`)
const stmtRhClient = prepare(
  `INSERT INTO robinhood_links (user_id, client_id, redirect_uri, status, created_at, updated_at)
   VALUES (@user_id, @client_id, @redirect_uri, 'pending', @ts, @ts)
   ON CONFLICT (user_id) DO UPDATE SET client_id = EXCLUDED.client_id, redirect_uri = EXCLUDED.redirect_uri, updated_at = EXCLUDED.updated_at`,
)
const stmtRhLogin = prepare(
  `UPDATE robinhood_links SET access_sealed = @access_sealed, refresh_sealed = @refresh_sealed, token_endpoint = @token_endpoint,
     expires_at = @expires_at, last_refresh = @ts, status = 'active', last_error = NULL, connected_at = @ts, updated_at = @ts
   WHERE user_id = @user_id`,
)
const stmtRhTokens = prepare(
  `UPDATE robinhood_links SET access_sealed = @access_sealed, refresh_sealed = @refresh_sealed, token_endpoint = @token_endpoint,
     expires_at = @expires_at, last_refresh = @ts, updated_at = @ts
   WHERE user_id = @user_id`,
)
const stmtRhNeedsLogin = prepare(
  `UPDATE robinhood_links SET access_sealed = NULL, refresh_sealed = NULL, status = 'needs_login', last_error = ?, updated_at = ? WHERE user_id = ?`,
)
const stmtRhNote = prepare(`UPDATE robinhood_links SET tool_count = COALESCE(?, tool_count), last_error = ?, updated_at = ? WHERE user_id = ?`)
const stmtDeleteRh = prepare(`DELETE FROM robinhood_links WHERE user_id = ?`)

export async function getRobinhoodLink(userId: string): Promise<RobinhoodLinkRow | null> {
  const r = await stmtGetRh.get<RobinhoodLinkRow>(userId)
  if (!r) return null
  for (const k of ['expires_at', 'last_refresh', 'connected_at', 'created_at', 'updated_at'] as const) if (r[k] != null) r[k] = Number(r[k])
  return r
}
/** Every active Robinhood link — one broker session runs per user. */
export async function listActiveRobinhoodLinks(): Promise<RobinhoodLinkRow[]> {
  return stmtActiveRh.all<RobinhoodLinkRow>()
}
export async function saveRobinhoodClient(userId: string, clientId: string, redirectUri: string): Promise<void> {
  await stmtRhClient.run({ user_id: userId, client_id: clientId, redirect_uri: redirectUri, ts: now() })
}
/** Store a token pair. `fresh` = a new login: the link becomes active and old errors clear. */
export async function saveRobinhoodTokens(
  userId: string,
  t: { accessSealed: string; refreshSealed: string | null; tokenEndpoint: string; expiresAt: number | null; fresh: boolean },
): Promise<void> {
  const params = { user_id: userId, access_sealed: t.accessSealed, refresh_sealed: t.refreshSealed, token_endpoint: t.tokenEndpoint, expires_at: t.expiresAt, ts: now() }
  if (t.fresh) await stmtRhLogin.run(params)
  else await stmtRhTokens.run(params)
}
export async function markRobinhoodNeedsLogin(userId: string, error: string): Promise<void> {
  await stmtRhNeedsLogin.run(error.slice(0, 500), now(), userId)
}
export async function setRobinhoodNote(userId: string, toolCount: number | null, error: string | null): Promise<void> {
  await stmtRhNote.run(toolCount, error, now(), userId)
}
export async function deleteRobinhoodLink(userId: string): Promise<void> {
  await stmtDeleteRh.run(userId)
}

/* ── Grok subscription (xAI OAuth) ─────────────────────────────────── */
export interface XaiSubscriptionRow {
  user_id: string
  access_sealed: string | null
  refresh_sealed: string | null
  token_endpoint: string | null
  email: string | null
  name: string | null
  subject: string | null
  expires_at: number | null
  last_refresh: number | null
  status: 'active' | 'needs_login' | 'tier_denied'
  exhausted_at: number | null
  last_error: string | null
  fallback_to_api: number
  created_at: number
  updated_at: number
}
const stmtGetXai = prepare(`SELECT * FROM xai_subscriptions WHERE user_id = ?`)
const stmtUpsertXaiLogin = prepare(
  `INSERT INTO xai_subscriptions (user_id, access_sealed, refresh_sealed, token_endpoint, email, name, subject, expires_at,
                                  last_refresh, status, exhausted_at, last_error, fallback_to_api, created_at, updated_at)
   VALUES (@user_id, @access_sealed, @refresh_sealed, @token_endpoint, @email, @name, @subject, @expires_at,
           @ts, 'active', NULL, NULL, 1, @ts, @ts)
   ON CONFLICT (user_id) DO UPDATE SET
     access_sealed = EXCLUDED.access_sealed, refresh_sealed = EXCLUDED.refresh_sealed,
     token_endpoint = EXCLUDED.token_endpoint, email = EXCLUDED.email, name = EXCLUDED.name,
     subject = EXCLUDED.subject, expires_at = EXCLUDED.expires_at, last_refresh = EXCLUDED.last_refresh,
     status = 'active', exhausted_at = NULL, last_error = NULL, updated_at = EXCLUDED.updated_at`,
)
const stmtUpdateXaiTokens = prepare(
  `UPDATE xai_subscriptions SET access_sealed = @access_sealed, refresh_sealed = @refresh_sealed,
     token_endpoint = @token_endpoint, expires_at = @expires_at, last_refresh = @ts,
     email = COALESCE(@email, email), name = COALESCE(@name, name), subject = COALESCE(@subject, subject),
     updated_at = @ts
   WHERE user_id = @user_id`,
)
const stmtClearXaiTokens = prepare(
  `UPDATE xai_subscriptions SET access_sealed = NULL, refresh_sealed = NULL, status = ?, last_error = ?, updated_at = ?
   WHERE user_id = ?`,
)
const stmtXaiExhausted = prepare(`UPDATE xai_subscriptions SET exhausted_at = ?, last_error = ?, updated_at = ? WHERE user_id = ?`)
const stmtXaiFallback = prepare(`UPDATE xai_subscriptions SET fallback_to_api = ?, updated_at = ? WHERE user_id = ?`)
const stmtDeleteXai = prepare(`DELETE FROM xai_subscriptions WHERE user_id = ?`)

export async function getXaiSubscription(userId: string): Promise<XaiSubscriptionRow | null> {
  const r = await stmtGetXai.get<XaiSubscriptionRow>(userId)
  if (!r) return null
  for (const k of ['expires_at', 'last_refresh', 'exhausted_at', 'created_at', 'updated_at'] as const) if (r[k] != null) r[k] = Number(r[k])
  return r
}
/** Store a token pair. `fresh` = a new login: the grant becomes active again and old errors clear. */
export async function saveXaiTokens(
  userId: string,
  t: {
    accessSealed: string
    refreshSealed: string
    tokenEndpoint: string
    expiresAt: number | null
    email: string | null
    name: string | null
    subject: string | null
    fresh: boolean
  },
): Promise<void> {
  const params = {
    user_id: userId,
    access_sealed: t.accessSealed,
    refresh_sealed: t.refreshSealed,
    token_endpoint: t.tokenEndpoint,
    expires_at: t.expiresAt,
    email: t.email,
    name: t.name,
    subject: t.subject,
    ts: now(),
  }
  if (t.fresh) await stmtUpsertXaiLogin.run(params)
  else await stmtUpdateXaiTokens.run(params)
}
export async function clearXaiTokens(userId: string, status: 'needs_login' | 'tier_denied', error: string): Promise<void> {
  await stmtClearXaiTokens.run(status, error, now(), userId)
}
export async function markXaiExhausted(userId: string, error: string): Promise<void> {
  await stmtXaiExhausted.run(now(), error.slice(0, 500), now(), userId)
}
export async function setXaiFallback(userId: string, on: boolean): Promise<void> {
  await stmtXaiFallback.run(on ? 1 : 0, now(), userId)
}
export async function deleteXaiSubscription(userId: string): Promise<void> {
  await stmtDeleteXai.run(userId)
}

/* ── chat order tickets ─────────────────────────────────────────────── */
export interface TicketRow {
  id: string
  user_id: string
  chat_id: string | null
  symbol: string
  status: string
  spec: string
  plan: string
  summary: string
  plan_hash: string
  checks: string | null
  preview: string | null
  contract: string | null
  account: string | null
  orders: string
  fills: string
  error: string | null
  created_at: number
  updated_at: number
  approved_at: number | null
  ended_at: number | null
}
const TICKET_COLS = new Set(['status', 'checks', 'preview', 'contract', 'account', 'orders', 'fills', 'error', 'approved_at', 'ended_at'])
const numTicket = (r: TicketRow | undefined): TicketRow | null => {
  if (!r) return null
  for (const k of ['created_at', 'updated_at', 'approved_at', 'ended_at'] as const) if (r[k] != null) r[k] = Number(r[k])
  return r
}
const stmtInsertTicket = prepare(
  `INSERT INTO order_tickets (id, user_id, chat_id, symbol, status, spec, plan, summary, plan_hash, checks, preview, contract, account,
                              orders, fills, error, created_at, updated_at, approved_at, ended_at)
   VALUES (@id, @user_id, @chat_id, @symbol, @status, @spec, @plan, @summary, @plan_hash, @checks, @preview, @contract, @account,
           @orders, @fills, @error, @created_at, @updated_at, @approved_at, @ended_at)`,
)
const stmtGetTicket = prepare(`SELECT * FROM order_tickets WHERE id = ?`)
const stmtUserTickets = prepare(`SELECT * FROM order_tickets WHERE user_id = ? ORDER BY created_at DESC LIMIT ?`)
const stmtTicketsByStatus = prepare(`SELECT * FROM order_tickets WHERE status = ANY(?::text[])`)
export async function insertTicket(r: TicketRow): Promise<void> {
  await stmtInsertTicket.run(r)
}
export async function getTicketRow(id: string): Promise<TicketRow | null> {
  return numTicket(await stmtGetTicket.get<TicketRow>(id))
}
export async function listTicketRows(userId: string, limit = 100): Promise<TicketRow[]> {
  return (await stmtUserTickets.all<TicketRow>(userId, limit)).map((r) => numTicket(r)!)
}
export async function listTicketRowsByStatus(statuses: string[]): Promise<TicketRow[]> {
  return (await stmtTicketsByStatus.all<TicketRow>(statuses)).map((r) => numTicket(r)!)
}
export async function updateTicketRow(id: string, patch: Partial<TicketRow>): Promise<void> {
  const keys = Object.keys(patch).filter((k) => TICKET_COLS.has(k))
  if (!keys.length) return
  const sets = keys.map((k) => `${k} = @${k}`)
  sets.push('updated_at = @updated_at')
  await prepare(`UPDATE order_tickets SET ${sets.join(', ')} WHERE id = @id`).run({ ...patch, id, updated_at: now() })
}

/* ── trade workers ──────────────────────────────────────────────────── */
export interface WorkerRow {
  id: string
  user_id: string
  name: string
  symbol: string
  side: string
  status: string
  spec: string
  plan: string
  summary: string
  plan_hash: string
  checks: string
  preview: string | null
  runtime: string | null
  contract: string | null
  chat_id: string | null
  account: string | null
  error: string | null
  created_at: number
  updated_at: number
  approved_at: number | null
  ended_at: number | null
  /** Member of a worker group (worker_groups.id) under this key; null for a stand-alone worker. */
  group_id?: string | null
  group_key?: string | null
  /** A change card: the running worker it changes. */
  revises?: string | null
  version?: number
}
export interface WorkerOrderRow {
  id: string
  worker_id: string
  plan_key: string
  role: string
  lot: number
  tier: number | null
  client_id: number
  order_id: number
  perm_id: number | null
  parent_order_id: number | null
  action: string
  order_type: string
  quantity: number
  limit_price: number | null
  stop_price: number | null
  status: string
  filled: number
  avg_fill_price: number | null
  cancel_requested: number
  last_error: string | null
  created_at: number
  updated_at: number
}
export interface WorkerFillRow {
  exec_base: string
  exec_id: string
  worker_id: string
  order_row: string
  order_id: number
  role: string
  lot: number
  side: string
  shares: number
  price: number
  commission: number | null
  time: string
  at: number
}
export interface WorkerEventRow {
  id: number
  worker_id: string
  at: number
  kind: string
  message: string
  data: string | null
}

const stmtInsertWorker = prepare(
  `INSERT INTO workers (id, user_id, name, symbol, side, status, spec, plan, summary, plan_hash, checks, preview, runtime,
     contract, chat_id, account, error, created_at, updated_at, approved_at, ended_at, group_id, group_key, revises, version)
   VALUES (@id, @user_id, @name, @symbol, @side, @status, @spec, @plan, @summary, @plan_hash, @checks, @preview, @runtime,
     @contract, @chat_id, @account, @error, @created_at, @updated_at, @approved_at, @ended_at, @group_id, @group_key, @revises, @version)`,
)
const stmtGetWorker = prepare(`SELECT * FROM workers WHERE id = ?`)
const stmtListWorkers = prepare(`SELECT * FROM workers WHERE user_id = ? ORDER BY created_at DESC LIMIT ?`)
const stmtWorkersByStatus = prepare(`SELECT * FROM workers WHERE status = ANY(?::text[]) ORDER BY created_at`)

export async function insertWorker(r: WorkerRow): Promise<void> {
  await stmtInsertWorker.run({ group_id: null, group_key: null, revises: null, version: 1, ...r })
}
export async function getWorkerRow(id: string): Promise<WorkerRow | null> {
  return (await stmtGetWorker.get<WorkerRow>(id)) ?? null
}
export async function listWorkerRows(userId: string, limit = 200): Promise<WorkerRow[]> {
  return stmtListWorkers.all<WorkerRow>(userId, limit)
}
export async function listWorkerRowsByStatus(statuses: string[]): Promise<WorkerRow[]> {
  return stmtWorkersByStatus.all<WorkerRow>(statuses)
}
const stmtRevisionDrafts = prepare(`SELECT id FROM workers WHERE revises = ? AND status = 'draft'`)
/** Change cards of a running worker still awaiting approval. */
export async function listRevisionDraftIds(workerId: string): Promise<string[]> {
  return (await stmtRevisionDrafts.all<{ id: string }>(workerId)).map((r) => r.id)
}
const WORKER_COLS = new Set(['name', 'status', 'checks', 'preview', 'runtime', 'contract', 'account', 'error', 'approved_at', 'ended_at', 'spec', 'plan', 'summary', 'plan_hash', 'version'])
/** Patch a worker; always bumps updated_at. Column names are whitelisted. */
export async function updateWorkerRow(id: string, patch: Partial<WorkerRow>): Promise<void> {
  const keys = Object.keys(patch).filter((k) => WORKER_COLS.has(k))
  const sets = keys.map((k) => `${k} = @${k}`)
  sets.push('updated_at = @updated_at')
  await prepare(`UPDATE workers SET ${sets.join(', ')} WHERE id = @id`).run({ ...patch, id, updated_at: now() })
}

export interface WorkerGroupRow {
  id: string
  user_id: string
  chat_id: string | null
  name: string
  status: string
  spec: string
  summary: string
  plan_hash: string
  runtime: string | null
  error: string | null
  created_at: number
  updated_at: number
  approved_at: number | null
  ended_at: number | null
}
const stmtInsertGroup = prepare(
  `INSERT INTO worker_groups (id, user_id, chat_id, name, status, spec, summary, plan_hash, runtime, error, created_at, updated_at, approved_at, ended_at)
   VALUES (@id, @user_id, @chat_id, @name, @status, @spec, @summary, @plan_hash, @runtime, @error, @created_at, @updated_at, @approved_at, @ended_at)`,
)
const stmtGetGroup = prepare(`SELECT * FROM worker_groups WHERE id = ?`)
const stmtUserGroups = prepare(`SELECT * FROM worker_groups WHERE user_id = ? ORDER BY created_at DESC LIMIT ?`)
const stmtGroupsByStatus = prepare(`SELECT * FROM worker_groups WHERE status = ANY(?::text[]) ORDER BY created_at`)
const stmtGroupMembers = prepare(`SELECT * FROM workers WHERE group_id = ? ORDER BY created_at`)
export async function insertWorkerGroup(r: WorkerGroupRow): Promise<void> {
  await stmtInsertGroup.run(r)
}
export async function getWorkerGroupRow(id: string): Promise<WorkerGroupRow | null> {
  return (await stmtGetGroup.get<WorkerGroupRow>(id)) ?? null
}
export async function listWorkerGroupRows(userId: string, limit = 100): Promise<WorkerGroupRow[]> {
  return stmtUserGroups.all<WorkerGroupRow>(userId, limit)
}
export async function listWorkerGroupRowsByStatus(statuses: string[]): Promise<WorkerGroupRow[]> {
  return stmtGroupsByStatus.all<WorkerGroupRow>(statuses)
}
export async function listGroupMemberRows(groupId: string): Promise<WorkerRow[]> {
  return stmtGroupMembers.all<WorkerRow>(groupId)
}
const GROUP_COLS = new Set(['status', 'runtime', 'error', 'approved_at', 'ended_at', 'summary'])
export async function updateWorkerGroupRow(id: string, patch: Partial<WorkerGroupRow>): Promise<void> {
  const keys = Object.keys(patch).filter((k) => GROUP_COLS.has(k))
  const sets = keys.map((k) => `${k} = @${k}`)
  sets.push('updated_at = @updated_at')
  await prepare(`UPDATE worker_groups SET ${sets.join(', ')} WHERE id = @id`).run({ ...patch, id, updated_at: now() })
}

const stmtInsertWorkerOrder = prepare(
  `INSERT INTO worker_orders (id, worker_id, plan_key, role, lot, tier, client_id, order_id, perm_id, parent_order_id, action,
     order_type, quantity, limit_price, stop_price, status, filled, avg_fill_price, cancel_requested, last_error, created_at, updated_at)
   VALUES (@id, @worker_id, @plan_key, @role, @lot, @tier, @client_id, @order_id, @perm_id, @parent_order_id, @action,
     @order_type, @quantity, @limit_price, @stop_price, @status, @filled, @avg_fill_price, @cancel_requested, @last_error, @created_at, @updated_at)`,
)
const stmtWorkerOrders = prepare(`SELECT * FROM worker_orders WHERE worker_id = ? ORDER BY lot, created_at`)
export async function insertWorkerOrder(r: WorkerOrderRow): Promise<void> {
  await stmtInsertWorkerOrder.run(r)
}
export async function listWorkerOrderRows(workerId: string): Promise<WorkerOrderRow[]> {
  return stmtWorkerOrders.all<WorkerOrderRow>(workerId)
}
const ORDER_COLS = new Set(['perm_id', 'status', 'filled', 'avg_fill_price', 'cancel_requested', 'last_error', 'limit_price', 'stop_price', 'quantity'])
export async function updateWorkerOrderRow(id: string, patch: Partial<WorkerOrderRow>): Promise<void> {
  const keys = Object.keys(patch).filter((k) => ORDER_COLS.has(k))
  if (!keys.length) return
  const sets = keys.map((k) => `${k} = @${k}`)
  sets.push('updated_at = @updated_at')
  await prepare(`UPDATE worker_orders SET ${sets.join(', ')} WHERE id = @id`).run({ ...patch, id, updated_at: now() })
}

const stmtUpsertFill = prepare(
  `INSERT INTO worker_fills (exec_base, exec_id, worker_id, order_row, order_id, role, lot, side, shares, price, commission, time, at)
   VALUES (@exec_base, @exec_id, @worker_id, @order_row, @order_id, @role, @lot, @side, @shares, @price, NULL, @time, @at)
   ON CONFLICT (exec_base) DO UPDATE SET exec_id = EXCLUDED.exec_id, shares = EXCLUDED.shares, price = EXCLUDED.price, time = EXCLUDED.time
   WHERE EXCLUDED.exec_id > worker_fills.exec_id`,
)
const stmtWorkerFills = prepare(`SELECT * FROM worker_fills WHERE worker_id = ? ORDER BY at, exec_id`)
const stmtFillCommission = prepare(`UPDATE worker_fills SET commission = ? WHERE exec_base = ?`)
/** True when the row was inserted or replaced by a correction. */
export async function upsertWorkerFill(r: Omit<WorkerFillRow, 'commission'>): Promise<boolean> {
  return (await stmtUpsertFill.run(r)).rowCount > 0
}
export async function listWorkerFillRows(workerId: string): Promise<WorkerFillRow[]> {
  return stmtWorkerFills.all<WorkerFillRow>(workerId)
}
export async function setWorkerFillCommission(execBase: string, commission: number): Promise<void> {
  await stmtFillCommission.run(commission, execBase)
}

const stmtAddWorkerEvent = prepare(`INSERT INTO worker_events (worker_id, at, kind, message, data) VALUES (?, ?, ?, ?, ?) RETURNING id`)
const stmtWorkerEvents = prepare(`SELECT * FROM worker_events WHERE worker_id = ? ORDER BY id DESC LIMIT ?`)
export async function addWorkerEvent(workerId: string, kind: string, message: string, data?: unknown): Promise<WorkerEventRow> {
  const at = now()
  const r = await stmtAddWorkerEvent.get<{ id: number }>(workerId, at, kind, message, data === undefined ? null : JSON.stringify(data))
  return { id: r!.id, worker_id: workerId, at, kind, message, data: data === undefined ? null : JSON.stringify(data) }
}
export async function listWorkerEventRows(workerId: string, limit = 300): Promise<WorkerEventRow[]> {
  return stmtWorkerEvents.all<WorkerEventRow>(workerId, limit)
}

const stmtGetWorkerLimits = prepare(`SELECT limits FROM worker_limits WHERE user_id = ?`)
const stmtSetWorkerLimits = prepare(
  `INSERT INTO worker_limits (user_id, limits, updated_at) VALUES (?, ?, ?)
   ON CONFLICT (user_id) DO UPDATE SET limits = EXCLUDED.limits, updated_at = EXCLUDED.updated_at`,
)
export async function getWorkerLimitsRaw(userId: string): Promise<string | null> {
  return (await stmtGetWorkerLimits.get<{ limits: string }>(userId))?.limits ?? null
}
export async function setWorkerLimitsRaw(userId: string, limits: string): Promise<void> {
  await stmtSetWorkerLimits.run(userId, limits, now())
}
