/**
 * Per-chat code-execution sandbox.
 *
 * Each chat owns a throwaway, hardened Docker container and a persistent workspace
 * on the host (`data/sandboxes/<chatId>/{uploads,outputs,home}`). The AI fetches
 * market data into files and processes them with pandas — heavy data never enters
 * the model context. Security is by construction (the user's "yetki kapsamında?"):
 *
 *   • --network none by default  → code literally cannot reach the network
 *   • --read-only rootfs         → only the chat's own bind mounts are writable
 *     (uploads is mounted read-only; outputs + /home/libera are read-write)
 *   • the bind mounts are ONLY data/sandboxes/<chatId>/* → no host FS, no .env, no
 *     DB, no other chats' workspaces; skills are baked read-only at /mnt/skills
 *   • --cap-drop ALL + no-new-privileges + --user 65534 (nobody) → no root, no caps
 *   • seccomp/apparmor (Docker defaults) + memory/pids/cpu limits → no fork bombs,
 *     no OOM of the host, killed after SANDBOX_TIMEOUT_MS
 *   • --rm + a fresh container per run → no cross-run state except the chat's files
 *
 * The image carries no app code and no secrets, so the whole attack surface is
 * python + pandas over the chat's own files.
 *
 * An AGENT's conversations share more than one conversation's folder (bindAgentSandbox):
 *   • /mnt/agent            the agent's own folder — read-write, kept for good: what it wants
 *                           to have in every conversation (datasets, notes, scripts, models);
 *   • /mnt/chats/<id>/…     the files of its earlier conversations — read-only.
 * Both belong to that one agent of that one user; a temporary chat gets neither.
 */
import { execFile } from 'node:child_process'
import { mkdir, writeFile, readFile, readdir, stat, lstat, rm, chmod } from 'node:fs/promises'
import { writeInside } from './safe-fs'
import { randomBytes } from 'node:crypto'
import { join, resolve, isAbsolute } from 'node:path'
import { env } from '../env'
import type { Attachment } from '../../shared/types'

export interface SandboxRunResult {
  ok: boolean
  exitCode: number | null
  stdout: string
  stderr: string
  timedOut: boolean
  durationMs: number
  /** Set when the sandbox itself couldn't run (docker missing, image build failed). */
  error?: string
}

const MAX_OUTPUT = 60_000 // chars of stdout/stderr returned to the model

/* ── docker availability + image build (memoized) ─────────────────── */

let dockerOk: boolean | null = null
let imageReady: Promise<void> | null = null

function execDocker(args: string[], opts: { timeoutMs?: number; input?: string } = {}): Promise<{
  code: number | null
  stdout: string
  stderr: string
  timedOut: boolean
}> {
  return new Promise((resolvePromise) => {
    const child = execFile(
      'docker',
      args,
      { timeout: opts.timeoutMs ?? 0, maxBuffer: 64 * 1024 * 1024, encoding: 'utf8' },
      (err, stdout, stderr) => {
        const timedOut = Boolean(err && (err as NodeJS.ErrnoException & { killed?: boolean }).killed)
        const code = err && typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : err ? 1 : 0
        resolvePromise({ code, stdout: stdout ?? '', stderr: stderr ?? '', timedOut })
      },
    )
    if (opts.input !== undefined) {
      child.stdin?.end(opts.input)
    }
  })
}

/** Is the sandbox image there to run (built with `pnpm sandbox:build`)? A test that needs a real container asks this first. */
export async function sandboxImageReady(): Promise<boolean> {
  if (!(await dockerAvailable())) return false
  const r = await execDocker(['image', 'inspect', env.SANDBOX_IMAGE], { timeoutMs: 10_000 })
  return r.code === 0
}

export async function dockerAvailable(): Promise<boolean> {
  if (dockerOk !== null) return dockerOk
  const { code } = await execDocker(['version', '--format', '{{.Server.Version}}'], { timeoutMs: 5000 })
  dockerOk = code === 0
  return dockerOk
}

async function imageExists(): Promise<boolean> {
  const { code } = await execDocker(['image', 'inspect', env.SANDBOX_IMAGE], { timeoutMs: 10_000 })
  return code === 0
}

/** Build the sandbox image if it isn't present yet. Memoized for the process. */
export function ensureImage(): Promise<void> {
  if (!imageReady) {
    imageReady = (async () => {
      if (await imageExists()) return
      const context = resolve('sandbox')
      // eslint-disable-next-line no-console
      console.log(`[sandbox] building ${env.SANDBOX_IMAGE} (first run, ~1-2 min)…`)
      const { code, stderr } = await execDocker(
        ['build', '-t', env.SANDBOX_IMAGE, context],
        { timeoutMs: 10 * 60_000 },
      )
      if (code !== 0) {
        imageReady = null // allow a retry next time
        throw new Error(`sandbox image build failed: ${stderr.slice(-2000)}`)
      }
      // eslint-disable-next-line no-console
      console.log(`[sandbox] image ${env.SANDBOX_IMAGE} ready`)
    })()
  }
  return imageReady
}

/* ── egress proxy (opt-in "full version") ─────────────────────────────
 * When SANDBOX_NET=egress, sandboxes join an --internal docker network whose ONLY
 * link to the outside is a dual-homed allowlist proxy container. The internal
 * network has no route to the internet, so code that ignores HTTP(S)_PROXY simply
 * can't get out — the allowlist (fail-closed) is unbypassable. Default stays
 * --network none (strongest); this is only built when egress mode is requested.
 */
const PROXY_NAME = 'lb-egress-proxy'
let egressReady: Promise<void> | null = null

async function networkExists(name: string): Promise<boolean> {
  const { code } = await execDocker(['network', 'inspect', name], { timeoutMs: 8000 })
  return code === 0
}

async function containerRunning(name: string): Promise<boolean> {
  const { code, stdout } = await execDocker(
    ['inspect', '-f', '{{.State.Running}}', name],
    { timeoutMs: 8000 },
  )
  return code === 0 && stdout.trim() === 'true'
}

/** Ensure the internal sandbox network + the allowlist proxy container are up. */
export function ensureEgress(): Promise<void> {
  if (!egressReady) {
    egressReady = (async () => {
      await ensureImage() // proxy runs on our own image (has python3)
      const net = env.SANDBOX_NET_NAME
      if (!(await networkExists(net))) {
        const { code, stderr } = await execDocker(
          ['network', 'create', '--internal', '--driver', 'bridge', net],
          { timeoutMs: 15_000 },
        )
        if (code !== 0 && !/already exists/i.test(stderr)) throw new Error(`create ${net} failed: ${stderr}`)
      }
      if (!(await containerRunning(PROXY_NAME))) {
        await execDocker(['rm', '-f', PROXY_NAME], { timeoutMs: 10_000 }) // clear any stale
        // Start the proxy on the default bridge (internet), running our baked proxy script.
        const proxyScript = resolve('sandbox/egress-proxy.py')
        const { code, stderr } = await execDocker(
          [
            'run', '-d', '--name', PROXY_NAME,
            '--restart', 'unless-stopped',
            '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
            '--memory', '128m', '--pids-limit', '64',
            '--mount', `type=bind,src=${proxyScript},dst=/proxy.py,readonly`,
            '--env', `ALLOW=${env.SANDBOX_EGRESS_ALLOW}`,
            '--env', `PORT=${env.SANDBOX_EGRESS_PORT}`,
            env.SANDBOX_IMAGE,
            'python3', '/proxy.py',
          ],
          { timeoutMs: 20_000 },
        )
        if (code !== 0) throw new Error(`start ${PROXY_NAME} failed: ${stderr}`)
        // Dual-home it onto the internal network so sandboxes can reach it by name.
        const { code: cc, stderr: ce } = await execDocker(['network', 'connect', net, PROXY_NAME], {
          timeoutMs: 10_000,
        })
        if (cc !== 0 && !/already exists/i.test(ce)) throw new Error(`attach proxy to ${net} failed: ${ce}`)
      }
    })()
  }
  return egressReady
}

export async function teardownEgress(): Promise<void> {
  egressReady = null
  await execDocker(['rm', '-f', PROXY_NAME], { timeoutMs: 10_000 })
  await execDocker(['network', 'rm', env.SANDBOX_NET_NAME], { timeoutMs: 10_000 })
}

/* ── per-chat workspace ───────────────────────────────────────────── */

/* Per-chat layout on the host:
 *   <WORKROOT>/<chatId>/uploads   → /mnt/user-data/uploads  (read-only: the user's files)
 *   <WORKROOT>/<chatId>/outputs   → /mnt/user-data/outputs  (rw: files the AI delivers)
 *   <WORKROOT>/<chatId>/home      → /home/libera            (rw: the AI's cwd + HOME, scratch)
 * Skills are baked read-only into the image at /mnt/skills; /tmp is a tmpfs. */
type SubDir = 'uploads' | 'outputs' | 'home'
/** container mount point ↔ host subdir, ordered for path-prefix matching. */
export const SANDBOX_MOUNTS: { container: string; sub: SubDir; ro: boolean }[] = [
  { container: '/mnt/user-data/uploads', sub: 'uploads', ro: true },
  { container: '/mnt/user-data/outputs', sub: 'outputs', ro: false },
  { container: '/home/libera', sub: 'home', ro: false },
]

/** Host root of a chat's private workspace. Throws if chatId is unsafe. */
export function workspaceDir(chatId: string): string {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(chatId)) throw new Error('invalid chatId')
  return resolve(env.SANDBOX_WORKROOT, chatId)
}
/** Host path of a chat's uploads / outputs / home subdir. */
export function uploadsDir(chatId: string): string { return join(workspaceDir(chatId), 'uploads') }
export function outputsDir(chatId: string): string { return join(workspaceDir(chatId), 'outputs') }
export function workingDir(chatId: string): string { return join(workspaceDir(chatId), 'home') }

/* ── an agent's own folder, and its earlier conversations ─────────────────── */

const ID = /^[A-Za-z0-9_-]{1,64}$/
/** Where an agent's own files live on the host: `<workroot>/_agents/<agentId>/files`. Throws on an unsafe id. */
export function agentFilesDir(agentId: string): string {
  if (!ID.test(agentId)) throw new Error('invalid agent id')
  return resolve(env.SANDBOX_WORKROOT, '_agents', agentId, 'files')
}
export const AGENT_MOUNT = '/mnt/agent'
export const CHATS_MOUNT = '/mnt/chats'
/** How many earlier conversations a run can reach into. */
export const MOST_EARLIER_CHATS = 12

interface AgentBinding {
  agentId: string
  /** Earlier conversations of the same agent whose files are mounted read-only. */
  chats: string[]
}
const bindings = new Map<string, AgentBinding>()
/**
 * A conversation with several agents in it (a table) has several at work in it at the same moment: each
 * is bound under its own key as well, so that one agent's run never gets another agent's folder.
 */
const seatKey = (chatId: string, agentId: string) => `${chatId}\u0000${agentId}`
const bindingFor = (chatId: string, agentId?: string | null): AgentBinding | undefined => (agentId ? (bindings.get(seatKey(chatId, agentId)) ?? bindings.get(chatId)) : bindings.get(chatId))
/** The agent a conversation's sandbox belongs to (null: none — a temporary chat, or a chat from before agents). */
export const agentBindingOf = (chatId: string, agentId?: string | null): AgentBinding | null => bindingFor(chatId, agentId) ?? null

/**
 * A conversation of an agent is about to run: its sandbox also gets the agent's own folder and the
 * files of that agent's earlier conversations. `earlier` comes from the database (the same user's same
 * agent), newest first; only those that have files are kept. An index of them is written into the
 * agent's folder so that the agent can see what there is without listing every folder.
 */
export async function bindAgentSandbox(chatId: string, agentId: string, earlier: { id: string; title: string; at: number }[]): Promise<void> {
  if (!ID.test(chatId) || !ID.test(agentId)) return
  const dir = agentFilesDir(agentId)
  await mkdir(dir, { recursive: true })
  await chmod(dir, 0o777).catch(() => {})
  const have: { id: string; title: string; at: number; files: string[] }[] = []
  for (const c of earlier) {
    if (c.id === chatId || !ID.test(c.id) || have.length >= MOST_EARLIER_CHATS) continue
    const files: string[] = []
    for (const sub of ['outputs', 'home'] as const) {
      const names = await readdir(join(workspaceDir(c.id), sub)).catch(() => [] as string[])
      for (const n of names) if (!n.startsWith('.') && !n.startsWith('_')) files.push(`${sub}/${n}`)
    }
    if (files.length) have.push({ ...c, files })
  }
  bindings.set(chatId, { agentId, chats: have.map((c) => c.id) })
  bindings.set(seatKey(chatId, agentId), { agentId, chats: have.map((c) => c.id) })
  if (bindings.size > 2000) for (const k of [...bindings.keys()].slice(0, 500)) bindings.delete(k)
  const index =
    `# Your earlier conversations\n\nTheir files are readable at ${CHATS_MOUNT}/<id>/outputs and ${CHATS_MOUNT}/<id>/home (read-only). ` +
    `To keep something for good, copy it into ${AGENT_MOUNT}.\n\n` +
    (have.length ? have.map((c) => `## ${c.title.replace(/\s+/g, ' ').slice(0, 80)} — ${new Date(c.at).toISOString().slice(0, 10)}\nid: ${c.id}\n${c.files.slice(0, 40).map((f) => `- ${CHATS_MOUNT}/${c.id}/${f}`).join('\n')}${c.files.length > 40 ? `\n- … ${c.files.length - 40} more` : ''}`).join('\n\n') : '(none with files yet)') +
    '\n'
  await writeInside(join(dir, '_chats.md'), dir, index).catch(() => {})
}

export async function ensureWorkspace(chatId: string): Promise<string> {
  const root = workspaceDir(chatId)
  // The container runs as uid 65534 (nobody); the host dirs are owned by the
  // server's uid, so chmod each per-chat subdir 0777 (chmod beats umask). These
  // are gitignored and hold only the chat's own files — nothing sensitive.
  for (const m of SANDBOX_MOUNTS) {
    const d = join(root, m.sub)
    await mkdir(d, { recursive: true })
    await chmod(d, 0o777).catch(() => {})
  }
  return root
}

/* ── Data manifest — chat-scoped, PERSISTENT across messages ─────────────────
 * A small server-only index (NOT mounted into the container) of the data files this
 * chat has already pulled. It lets a LATER message in the same chat reuse what's on
 * disk instead of re-fetching it: run.ts surfaces this list to the model every turn.
 * Lives next to (not inside) the sandboxed dirs, so the AI can't tamper with it and
 * it shares the workspace's lifecycle (cleared exactly when the data files are). */
export interface ManifestEntry {
  path: string // container path, e.g. /home/libera/aapl_1D.csv
  label: string // human/AI-readable: what it is (kind, symbols, range)
  rows?: number
  ts: number // when it was fetched (ms) — drives staleness decisions
  /** Data kind (see lib/research-cache.ts DataKind) — drives the CODE-side TTL that
   *  decides fresh vs stale; the model is TOLD the verdict, it doesn't guess it. */
  kind?: string
}
function manifestPath(chatId: string): string {
  return join(workspaceDir(chatId), '.manifest.json')
}
export async function readManifest(chatId: string): Promise<ManifestEntry[]> {
  try {
    const raw = await readFile(manifestPath(chatId), 'utf8')
    const arr = JSON.parse(raw)
    return Array.isArray(arr) ? (arr as ManifestEntry[]) : []
  } catch {
    return []
  }
}
/** Record (or refresh, by path) a data file the chat now holds. Best-effort; never throws. */
export async function recordManifest(chatId: string, entry: ManifestEntry): Promise<void> {
  try {
    await ensureWorkspace(chatId)
    const list = (await readManifest(chatId)).filter((e) => e.path !== entry.path)
    list.push(entry)
    // Bound it so a very long chat can't grow the index without limit (keep most recent).
    const trimmed = list.slice(-100)
    await writeFile(manifestPath(chatId), JSON.stringify(trimmed), 'utf8')
  } catch {
    /* manifest is an optimization — losing it just means a redundant re-fetch */
  }
}

/** Map a container path (or a path relative to the /home/libera cwd) to its host
 *  path, refusing anything that escapes the chat's own dirs. */
export function resolveInWorkspace(chatId: string, p: string, agentId?: string | null): string {
  return resolveInWorkspaceAt(chatId, p, agentId).abs
}

/**
 * The same, with the folder the path must stay in (`base`). This checks the path as TEXT only: the sandbox can
 * leave a symbolic link in its folders, so the file itself is opened through ./safe-fs (readInside / openInside /
 * writeInside / copyInside) with this `base` — never with a plain readFile/writeFile.
 */
export function resolveInWorkspaceAt(chatId: string, p: string, agentId?: string | null): { abs: string; base: string } {
  const root = workspaceDir(chatId)
  const norm = p.replace(/\/+$/, '')
  // The agent's own folder, and its earlier conversations (only for a conversation that is bound to an agent).
  const bound = bindingFor(chatId, agentId)
  if (norm === AGENT_MOUNT || norm.startsWith(AGENT_MOUNT + '/')) {
    if (!bound) throw new Error('this conversation has no agent folder')
    const base = agentFilesDir(bound.agentId)
    const abs = resolve(base, norm.slice(AGENT_MOUNT.length).replace(/^\//, ''))
    if (abs !== base && !abs.startsWith(base + '/')) throw new Error('path escapes workspace')
    return { abs, base }
  }
  if (norm.startsWith(CHATS_MOUNT + '/')) {
    const [id, sub, ...rest] = norm.slice(CHATS_MOUNT.length + 1).split('/')
    if (!bound || !bound.chats.includes(id) || (sub !== 'outputs' && sub !== 'home')) throw new Error('that is not one of this agent’s earlier conversations')
    const base = join(workspaceDir(id), sub)
    const abs = resolve(base, rest.join('/'))
    if (abs !== base && !abs.startsWith(base + '/')) throw new Error('path escapes workspace')
    return { abs, base }
  }
  for (const m of SANDBOX_MOUNTS) {
    if (norm === m.container || norm.startsWith(m.container + '/')) {
      const base = join(root, m.sub)
      const abs = resolve(base, norm.slice(m.container.length).replace(/^\//, ''))
      if (abs !== base && !abs.startsWith(base + '/')) throw new Error('path escapes workspace')
      return { abs, base }
    }
  }
  // Bare/relative paths resolve against the working dir (cwd = /home/libera).
  if (isAbsolute(p)) throw new Error('path is outside the sandbox workspace')
  const base = join(root, 'home')
  const abs = resolve(base, p)
  if (abs !== base && !abs.startsWith(base + '/')) throw new Error('path escapes workspace')
  return { abs, base }
}

export interface WorkspaceFile {
  name: string
  /** which area the file lives in */
  dir: SubDir
  /** the path as the sandbox sees it, e.g. /mnt/user-data/outputs/report.pdf */
  path: string
  size: number
  modified: number
}

export async function listWorkspace(chatId: string): Promise<WorkspaceFile[]> {
  await ensureWorkspace(chatId)
  const root = workspaceDir(chatId)
  const out: WorkspaceFile[] = []
  for (const m of SANDBOX_MOUNTS) {
    const d = join(root, m.sub)
    const names = await readdir(d).catch(() => [] as string[])
    for (const name of names) {
      if (name.startsWith('.') || name.startsWith('_run')) continue
      try {
        const s = await lstat(join(d, name)) // a link the sandbox left is not listed (and not followed)
        if (s.isFile()) out.push({ name, dir: m.sub, path: `${m.container}/${name}`, size: s.size, modified: s.mtimeMs })
      } catch {
        /* ignore races */
      }
    }
  }
  return out.sort((a, b) => b.modified - a.modified)
}

export async function clearWorkspace(chatId: string): Promise<void> {
  await rm(workspaceDir(chatId), { recursive: true, force: true })
}

/** Persist the user's attachments into the chat's read-only uploads dir:
 *  binaries are base64-decoded, and TEXT attachments are written IN FULL too (the
 *  inline context excerpt is capped, so without this a big pasted CSV would be
 *  silently truncated — the file is the lossless copy the model can process with
 *  code). Returns copies with the bytes stripped and `path` set to the sandbox view. */
export async function persistUploads(chatId: string, attachments: Attachment[]): Promise<Attachment[]> {
  const out: Attachment[] = []
  let ensured = false
  const used = new Set<string>()
  for (const a of attachments) {
    const isBinary = a.kind === 'binary' && !!a.dataUrl
    const isText = a.kind === 'text' && typeof a.text === 'string' && a.text.length > 0
    if (!isBinary && !isText) { out.push(a); continue }
    if (!ensured) { await ensureWorkspace(chatId); ensured = true }
    let safe = (a.name.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80) || 'upload').replace(/^\.+/, '')
    if (!safe) safe = 'upload'
    while (used.has(safe)) safe = `_${safe}` // avoid clobbering a same-named earlier upload
    used.add(safe)
    try {
      if (isBinary) {
        const comma = a.dataUrl!.indexOf(',')
        const b64 = comma >= 0 ? a.dataUrl!.slice(comma + 1) : a.dataUrl!
        await writeFile(join(uploadsDir(chatId), safe), Buffer.from(b64, 'base64'))
        out.push({ ...a, dataUrl: undefined, path: `/mnt/user-data/uploads/${safe}` })
      } else {
        await writeFile(join(uploadsDir(chatId), safe), a.text!, 'utf8')
        // Keep the text for the inline excerpt; buildUserContent caps it and points
        // at this full file. (Text attachments are small enough to persist in the DB.)
        out.push({ ...a, path: `/mnt/user-data/uploads/${safe}` })
      }
    } catch {
      out.push({ ...a, dataUrl: undefined }) // drop the bytes regardless — never echo them into context
    }
  }
  return out
}

/* ── the hardened runner ──────────────────────────────────────────── */

interface RunOpts {
  chatId: string
  /** The agent whose run this is (a conversation with several agents: each gets its OWN folder mounted). */
  agentId?: string | null
  /** argv to run inside the container, e.g. ['python3','/home/libera/_run_ab12.py'] or ['bash','-lc', cmd]. */
  argv: string[]
  signal?: AbortSignal
  /** Override default --network none with the allowlisted egress network. */
  egress?: boolean
  /** Per-run wall clock override (ms) — clamped to SANDBOX_TIMEOUT_MAX_MS. Lets a
   *  long compile / LaTeX build / heavy computation ask for more than the default. */
  timeoutMs?: number
}

/**
 * Run argv inside a fresh hardened container with the chat's workspace mounted.
 * Never throws for in-container failures — returns {ok:false,...}; only throws if
 * the sandbox infrastructure is unavailable (and even that is reported via .error).
 */
export async function runInSandbox(opts: RunOpts): Promise<SandboxRunResult> {
  const started = Date.now()
  const fail = (error: string): SandboxRunResult => ({
    ok: false, exitCode: null, stdout: '', stderr: '', timedOut: false, durationMs: Date.now() - started, error,
  })

  if (!env.SANDBOX_ENABLED) return fail('sandbox disabled (SANDBOX_ENABLED=0)')
  if (!(await dockerAvailable())) return fail('Docker is not available on the host')
  try {
    await ensureImage()
  } catch (e) {
    return fail(e instanceof Error ? e.message : 'image build failed')
  }

  const work = await ensureWorkspace(opts.chatId)
  let useEgress = opts.egress ?? env.SANDBOX_NET === 'egress'

  if (useEgress) {
    try {
      await ensureEgress()
    } catch (e) {
      // Resilience over connectivity: if the allowlist proxy can't come up, run the
      // job OFFLINE (--network none) instead of failing the whole tool call — most
      // sandbox work (pandas, LaTeX, doc conversion) needs no network at all.
      console.error('[sandbox] egress unavailable, running without network:', e instanceof Error ? e.message : e)
      useEgress = false
    }
  }

  // An agent's conversation: its own folder (read-write, kept), and its earlier conversations' files (read-only).
  const agentMounts: string[] = []
  const bound = bindingFor(opts.chatId, opts.agentId)
  if (bound) {
    const dir = agentFilesDir(bound.agentId)
    await mkdir(dir, { recursive: true })
    await chmod(dir, 0o777).catch(() => {})
    agentMounts.push('--mount', `type=bind,src=${dir},dst=${AGENT_MOUNT}`)
    for (const id of bound.chats) {
      for (const sub of ['outputs', 'home'] as const) {
        const src = join(workspaceDir(id), sub)
        if (await stat(src).then((x) => x.isDirectory(), () => false)) agentMounts.push('--mount', `type=bind,src=${src},dst=${CHATS_MOUNT}/${id}/${sub},readonly`)
      }
    }
  }

  const proxyUrl = `http://${PROXY_NAME}:${env.SANDBOX_EGRESS_PORT}`
  const networkArgs = useEgress ? ['--network', env.SANDBOX_NET_NAME] : ['--network', 'none']
  const egressEnv = useEgress
    ? [
        '--env', `HTTP_PROXY=${proxyUrl}`, '--env', `http_proxy=${proxyUrl}`,
        '--env', `HTTPS_PROXY=${proxyUrl}`, '--env', `https_proxy=${proxyUrl}`,
        // allowlist host(s) resolvable; the proxy itself enforces the real boundary
        '--env', `NO_PROXY=`, '--env', `no_proxy=`,
      ]
    : []

  // A name of its own, so the container itself can be stopped: killing the docker client alone leaves it running.
  const name = `lb-run-${randomBytes(6).toString('hex')}`
  const quota = diskBytes(env.SANDBOX_DISK)
  const writable = [join(work, 'home'), join(work, 'outputs'), ...(bound ? [agentFilesDir(bound.agentId)] : [])]
  const args = [
    'run', '--rm', '-i',
    '--name', name,
    // no single file larger than the run may add in all
    '--ulimit', `fsize=${quota}:${quota}`,
    // identity & privilege
    '--user', '65534:65534',
    '--cap-drop', 'ALL',
    '--security-opt', 'no-new-privileges',
    // filesystem: read-only root; the chat's three areas are bind-mounted (uploads
    // read-only), skills are baked read-only into the image, /tmp is a small tmpfs.
    '--read-only',
    '--mount', `type=bind,src=${join(work, 'uploads')},dst=/mnt/user-data/uploads,readonly`,
    '--mount', `type=bind,src=${join(work, 'outputs')},dst=/mnt/user-data/outputs`,
    '--mount', `type=bind,src=${join(work, 'home')},dst=/home/libera`,
    ...agentMounts,
    '--tmpfs', '/tmp:rw,noexec,nosuid,size=64m',
    '--workdir', '/home/libera',
    // resource caps
    '--memory', env.SANDBOX_MEMORY,
    '--memory-swap', env.SANDBOX_MEMORY, // disable swap → hard memory cap
    '--cpus', env.SANDBOX_CPUS,
    '--pids-limit', String(env.SANDBOX_PIDS),
    // network
    ...networkArgs,
    // no env leakage; explicitly nothing from the host except (optionally) the proxy
    '--env', 'HOME=/home/libera',
    ...egressEnv,
    env.SANDBOX_IMAGE,
    ...opts.argv,
  ]

  const timeoutMs = Math.min(
    Math.max(1000, opts.timeoutMs ?? env.SANDBOX_TIMEOUT_MS),
    env.SANDBOX_TIMEOUT_MAX_MS,
  )
  // The folders the run can write to are on the host's own disk: a run that keeps writing could fill it (and stop
  // the database with it). What it adds is measured every few seconds; past the limit the run is stopped. (A
  // folder already over the limit can still be cleaned up: only growth counts.)
  const startUse = await diskUse(writable)
  let overDisk = false
  const stop = new AbortController()
  const onOuterAbort = () => stop.abort()
  opts.signal?.addEventListener('abort', onOuterAbort, { once: true })
  if (opts.signal?.aborted) stop.abort()
  const watch = setInterval(() => {
    void diskUse(writable).then((n) => {
      if (n - startUse > quota && !overDisk) {
        overDisk = true
        stop.abort()
      }
    })
  }, DISK_POLL_MS)
  let res: { code: number | null; stdout: string; stderr: string; timedOut: boolean }
  try {
    res = await execDockerAbortable(args, stop.signal, timeoutMs, name)
  } finally {
    clearInterval(watch)
    opts.signal?.removeEventListener('abort', onOuterAbort)
  }
  const { code, stdout, timedOut } = res
  const stderr = overDisk
    ? `${res.stderr}\n[stopped: this run wrote more than ${env.SANDBOX_DISK} into its folders — delete what is not needed, and write less]`
    : res.stderr
  return {
    ok: code === 0 && !timedOut && !overDisk,
    exitCode: code,
    // Never SILENTLY drop output: an oversized stream is written IN FULL to a file in
    // the chat's working dir and the returned text says exactly where the rest lives.
    stdout: await clipWithSpill(opts.chatId, 'stdout', stdout),
    stderr: await clipWithSpill(opts.chatId, 'stderr', stderr),
    timedOut: timedOut && !overDisk,
    durationMs: Date.now() - started,
  }
}

/** Cap a stream for the model, spilling the FULL text to a workspace file first so
 *  nothing is lost — the clipped tail is replaced by a loud pointer to that file. */
async function clipWithSpill(chatId: string, stream: 'stdout' | 'stderr', s: string): Promise<string> {
  if (s.length <= MAX_OUTPUT) return s
  const file = `_${stream}_${Date.now().toString(36)}.txt`
  try {
    await writeInside(join(workingDir(chatId), file), workingDir(chatId), s)
    return (
      s.slice(0, MAX_OUTPUT) +
      `\n…[${stream} truncated here — the COMPLETE ${s.length}-char output was saved to ` +
      `/home/libera/${file}; read it in ranges with read_file or process it with run_python. ` +
      `Do NOT re-run the command to see more.]`
    )
  } catch {
    return s.slice(0, MAX_OUTPUT) + `\n…[truncated ${s.length - MAX_OUTPUT} chars — spill failed; print less next time]`
  }
}

const DISK_POLL_MS = 3000

/** "4g", "512m", "100k" or bytes → bytes (a bad value means 4 GiB). */
export function diskBytes(v: string): number {
  const m = /^\s*(\d+(?:\.\d+)?)\s*([kmgt]?)b?\s*$/i.exec(v)
  if (!m) return 4 * 1024 ** 3
  const n = Number(m[1]) * 1024 ** ' kmgt'.indexOf((m[2] || ' ').toLowerCase())
  return Math.max(1024 * 1024, Math.floor(n))
}

/** Bytes the folders take on disk (links are not followed). */
async function diskUse(dirs: string[]): Promise<number> {
  return new Promise((done) => {
    execFile('du', ['-s', '-B1', '-x', '--', ...dirs], { timeout: 10_000 }, (_err, out) => {
      done(String(out ?? '').split('\n').reduce((a, l) => a + (Number(l.split('\t')[0]) || 0), 0))
    })
  })
}

/** docker run with both a hard timeout AND AbortSignal. Either one stops the container itself, by its name. */
function execDockerAbortable(
  args: string[],
  signal?: AbortSignal,
  timeoutMs = env.SANDBOX_TIMEOUT_MS,
  name?: string,
): Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean }> {
  return new Promise((resolvePromise) => {
    let timedOut = false
    const stopContainer = () => {
      if (name) execFile('docker', ['kill', name], { timeout: 30_000 }, () => {})
    }
    // (taken off again when the run ends: a long turn makes many runs on one signal, and listeners left behind pile up)
    const kill = () => {
      child.kill('SIGKILL')
      stopContainer()
    }
    const child = execFile(
      'docker',
      args,
      { timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: 64 * 1024 * 1024, encoding: 'utf8' },
      (err, stdout, stderr) => {
        const killed = Boolean(err && (err as NodeJS.ErrnoException & { killed?: boolean }).killed)
        if (killed) {
          timedOut = true
          stopContainer() // the client was killed (on the clock or by the abort): the container would run on
        }
        const code =
          err && typeof (err as { code?: unknown }).code === 'number'
            ? (err as { code: number }).code
            : err
              ? 1
              : 0
        signal?.removeEventListener('abort', kill)
        resolvePromise({ code, stdout: stdout ?? '', stderr: stderr ?? '', timedOut })
      },
    )
    child.stdin?.end()
    if (signal) {
      if (signal.aborted) child.kill('SIGKILL')
      else signal.addEventListener('abort', kill, { once: true })
    }
  })
}

/** Write a script into the workspace and run it (python or bash). */
export async function runScript(
  chatId: string,
  lang: 'python' | 'bash',
  code: string,
  opts: { signal?: AbortSignal; egress?: boolean; timeoutMs?: number; agentId?: string | null } = {},
): Promise<SandboxRunResult> {
  await ensureWorkspace(chatId)
  // Every run has a script file of its own: several agents may be running code in one conversation at the
  // same moment (a table), and none may start another's script. It is removed when the run is over.
  const file = `_run_${randomBytes(5).toString('hex')}.${lang === 'python' ? 'py' : 'sh'}`
  const host = join(workingDir(chatId), file)
  // The AI's script lands in the working dir (cwd = /home/libera on the host).
  await writeInside(host, workingDir(chatId), code)
  const argv = lang === 'python' ? ['python3', `/home/libera/${file}`] : ['bash', `/home/libera/${file}`]
  try {
    return await runInSandbox({ chatId, agentId: opts.agentId, argv, signal: opts.signal, egress: opts.egress, timeoutMs: opts.timeoutMs })
  } finally {
    await rm(host, { force: true }).catch(() => {})
  }
}

/* ── working files are not kept for ever ─────────────────────────────────── */

/**
 * A conversation's working folder (/home/libera: fetched data, scripts, scratch) is emptied of what has not
 * been touched for `days` days. What is kept: the agent's own folder, every conversation's deliverables
 * (outputs) and the files the user gave it (uploads). 0 = keep everything. Returns how much went.
 */
export async function sweepWorkingFiles(days: number): Promise<{ files: number; bytes: number }> {
  let files = 0
  let bytes = 0
  if (!(days > 0)) return { files, bytes }
  const cutoff = Date.now() - days * 86_400_000
  const root = resolve(env.SANDBOX_WORKROOT)
  for (const chat of await readdir(root).catch(() => [] as string[])) {
    if (chat.startsWith('_') || !ID.test(chat)) continue
    const home = join(root, chat, 'home')
    const gone: string[] = []
    for (const name of await readdir(home).catch(() => [] as string[])) {
      try {
        const st = await stat(join(home, name))
        if (!st.isFile() || Math.max(st.mtimeMs, st.atimeMs) > cutoff) continue
        await rm(join(home, name), { force: true })
        files++
        bytes += st.size
        gone.push(`/home/libera/${name}`)
      } catch {
        /* a file that went meanwhile */
      }
    }
    // (what the conversation was told it has on disk must not name what is gone)
    if (gone.length) {
      const left = (await readManifest(chat)).filter((e) => !gone.includes(e.path))
      await writeFile(manifestPath(chat), JSON.stringify(left), 'utf8').catch(() => {})
    }
  }
  return { files, bytes }
}
