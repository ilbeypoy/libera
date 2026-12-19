/**
 * IB Gateway container lifecycle (ghcr.io/gnzsnz/ib-gateway — IB Gateway + IBC + socat + VNC).
 *
 * Security model:
 *  - The container publishes ONLY on 127.0.0.1: the TWS API (paper 4002 / live 4001) and
 *    the emergency VNC GUI (5900). Nothing is reachable from the internet; VNC needs an SSH
 *    tunnel to the host.
 *  - The IBKR password is never put in an env var (visible via `docker inspect`). It is
 *    written to a RAM-only tmpfs file (/dev/shm, mode 0644 inside a 0700 dir owned by the
 *    app user) and bind-mounted read-only as TWS_PASSWORD_FILE. It disappears on reboot and
 *    is re-materialised from the vault by the supervisor when needed.
 *  - Live mode is refused unless the operator sets IBKR_ALLOW_LIVE=1 on the server.
 *
 * Session model (from IBKR docs): the gateway auto-restarts daily without re-auth; after
 * IBKR's weekly reset a new login + 2FA (IBKR Mobile push) is required. Restarting the
 * container therefore costs a 2FA approval — the supervisor never restarts a healthy one.
 */
import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { BrokerMode, GatewayPhase, GatewayStatus } from '../../../shared/broker'

export const GATEWAY_IMAGE = process.env.IBKR_GATEWAY_IMAGE || 'ghcr.io/gnzsnz/ib-gateway:stable'
export const GATEWAY_NAME = 'lb-ibgateway'
const SECRET_DIR = process.env.IBKR_SECRET_DIR || '/dev/shm/libera-ibkr'
/** Host ports (bound to 127.0.0.1 only). The image relays paper→4004, live→4003 via socat. */
export const API_PORT: Record<BrokerMode, number> = { paper: 4002, live: 4001 }
const CONTAINER_API_PORT: Record<BrokerMode, number> = { paper: 4004, live: 4003 }

export const liveAllowed = (): boolean => process.env.IBKR_ALLOW_LIVE === '1'

function docker(args: string[], timeoutMs = 60_000): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile('docker', args, { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024, encoding: 'utf8' }, (err, stdout, stderr) => {
      const code = err && typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : err ? 1 : 0
      resolve({ code, stdout: stdout ?? '', stderr: stderr ?? '' })
    })
  })
}

const pwFile = () => join(SECRET_DIR, 'ibkr_pw')
const vncFile = () => join(SECRET_DIR, 'vnc_pw')

/** Write the credential files the container mounts. Plaintext exists only in tmpfs. */
async function materializeSecrets(password: string): Promise<string> {
  await mkdir(SECRET_DIR, { recursive: true, mode: 0o700 })
  await chmod(SECRET_DIR, 0o700)
  // 0644 so the container's uid 1000 can read the bind-mounted file; the 0700 parent dir
  // keeps every other host user out (the container sees the file via the mount, not the dir).
  await writeFile(pwFile(), password, { mode: 0o644 })
  await chmod(pwFile(), 0o644)
  let vnc = await readFile(vncFile(), 'utf8').catch(() => '')
  if (!/^[a-f0-9]{16}$/.test(vnc)) {
    vnc = randomBytes(8).toString('hex')
    await writeFile(vncFile(), vnc, { mode: 0o644 })
  }
  await chmod(vncFile(), 0o644)
  return vnc
}

export async function secretsPresent(): Promise<boolean> {
  try {
    const pw = await readFile(pwFile(), 'utf8')
    return pw.length > 0
  } catch {
    return false
  }
}

async function wipeSecrets(): Promise<void> {
  // Best-effort overwrite before unlink (tmpfs has no journal, but don't leave it lying around).
  await writeFile(pwFile(), randomBytes(64)).catch(() => {})
  await rm(SECRET_DIR, { recursive: true, force: true }).catch(() => {})
}

async function ensureImage(): Promise<void> {
  const has = await docker(['image', 'inspect', GATEWAY_IMAGE], 15_000)
  if (has.code === 0) return
  const pull = await docker(['pull', GATEWAY_IMAGE], 10 * 60_000)
  if (pull.code !== 0) throw new Error(`could not pull ${GATEWAY_IMAGE}: ${pull.stderr.slice(-400)}`)
}

export interface StartOptions {
  username: string
  password: string
  mode: BrokerMode
}

/** (Re)create the gateway container. Costs a 2FA approval — call only on purpose. */
export async function startGateway(o: StartOptions): Promise<void> {
  if (o.mode === 'live' && !liveAllowed()) throw new Error('live trading is disabled on this server (IBKR_ALLOW_LIVE is not set)')
  await ensureImage()
  await docker(['rm', '-f', GATEWAY_NAME], 30_000)
  await materializeSecrets(o.password)
  const args = [
    'run', '-d', '--name', GATEWAY_NAME,
    // Host reboot wipes the tmpfs secret → the strict --mount below makes the restart fail
    // instead of logging in with an empty password; the supervisor re-materialises + starts.
    '--restart', 'unless-stopped',
    '--memory', '1536m',
    '--security-opt', 'no-new-privileges',
    '-p', `127.0.0.1:${API_PORT[o.mode]}:${CONTAINER_API_PORT[o.mode]}`,
    '-p', '127.0.0.1:5900:5900',
    '--mount', `type=bind,src=${pwFile()},dst=/run/secrets/ibkr_pw,readonly`,
    '--mount', `type=bind,src=${vncFile()},dst=/run/secrets/vnc_pw,readonly`,
    '-e', `TWS_USERID=${o.username}`,
    '-e', 'TWS_PASSWORD_FILE=/run/secrets/ibkr_pw',
    '-e', `TRADING_MODE=${o.mode}`,
    '-e', 'READ_ONLY_API=no',
    '-e', 'VNC_SERVER_PASSWORD_FILE=/run/secrets/vnc_pw',
    // 2FA: IBC fills username/password, then waits for the IBKR Mobile approval. If the push
    // is missed it restarts and re-prompts instead of dying.
    '-e', 'TWOFA_TIMEOUT_ACTION=restart',
    '-e', 'RELOGIN_AFTER_TWOFA_TIMEOUT=yes',
    // Daily restart WITHOUT re-authentication (IBKR's native auto-restart, 974+).
    '-e', 'AUTO_RESTART_TIME=11:45 PM',
    '-e', 'TIME_ZONE=America/New_York',
    // Master client id 0 → our connection also sees orders placed from TWS/mobile.
    '-e', 'TWS_MASTER_CLIENT_ID=0',
    '-e', 'JAVA_HEAP_SIZE=1024',
    GATEWAY_IMAGE,
  ]
  const r = await docker(args, 60_000)
  if (r.code !== 0) throw new Error(`gateway start failed: ${r.stderr.slice(-400)}`)
}

/** Start an existing (stopped) container, e.g. after a host reboot wiped the tmpfs secret. */
export async function resumeGateway(password: string): Promise<void> {
  await materializeSecrets(password)
  const r = await docker(['start', GATEWAY_NAME], 60_000)
  if (r.code !== 0) throw new Error(`gateway resume failed: ${r.stderr.slice(-400)}`)
}

export async function stopGateway(opts: { wipe?: boolean } = {}): Promise<void> {
  await docker(['rm', '-f', GATEWAY_NAME], 30_000)
  if (opts.wipe !== false) await wipeSecrets()
}

export async function containerState(): Promise<{ exists: boolean; running: boolean; status: string | null; startedAt: string | null }> {
  const r = await docker(['inspect', '-f', '{{.State.Status}}|{{.State.Running}}|{{.State.StartedAt}}', GATEWAY_NAME], 10_000)
  if (r.code !== 0) return { exists: false, running: false, status: null, startedAt: null }
  const [status, running, startedAt] = r.stdout.trim().split('|')
  return { exists: true, running: running === 'true', status: status || null, startedAt: startedAt || null }
}

// Lines that could conceivably carry a credential are dropped before anything leaves the server.
const SENSITIVE = /pass(word)?|pwd|secret|token/i

async function logTail(lines = 60): Promise<string[]> {
  const r = await docker(['logs', '--tail', String(lines), GATEWAY_NAME], 10_000)
  if (r.code !== 0) return []
  return `${r.stdout}\n${r.stderr}`
    .split('\n')
    .map((l) => l.replace(/\s+$/, ''))
    // socat retries every few seconds while the gateway is logged out → pure noise that
    // buries IBC's login/2FA lines; window focus events are equally uninformative.
    .filter(
      (l) =>
        l &&
        l.length <= 300 && // JVM launch/classpath dumps are kilobytes long and say nothing useful
        !SENSITIVE.test(l) &&
        !/socat\[\d+\]|event=(Lost focus|Deactivated|Activated|Focused)/.test(l),
    )
    .slice(-lines)
}

/** Heuristic phase from IBC's log; the API connection is the definitive "logged in" signal. */
function phaseFromLogs(tail: string[]): GatewayPhase | null {
  for (let i = tail.length - 1; i >= 0; i--) {
    const l = tail[i]
    if (/login failed|unrecognized username|invalid (user|credentials)|authentication failed/i.test(l)) return 'login_failed'
    // Narrow on purpose: the image echoes its config at boot (e.g. "TWOFA_TIMEOUT_ACTION=…"),
    // which must not read as a live 2FA prompt.
    if (/second factor|ibkr mobile/i.test(l) && !/=/.test(l)) return 'awaiting_2fa'
    if (/login has completed|configuration tasks completed|api.*(listening|ready)/i.test(l)) return 'running'
  }
  return null
}

export async function gatewayStatus(apiConnected: boolean): Promise<GatewayStatus> {
  const st = await containerState()
  const tail = st.exists ? await logTail() : []
  let phase: GatewayPhase
  if (!st.exists) phase = 'absent'
  else if (!st.running) phase = 'stopped'
  else if (apiConnected) phase = 'running'
  else phase = phaseFromLogs(tail) ?? 'starting'
  const vncPassword = st.exists ? (await readFile(vncFile(), 'utf8').catch(() => '')) || null : null
  return { phase, containerStatus: st.status, startedAt: st.startedAt, image: GATEWAY_IMAGE, logTail: tail.slice(-25), vncPassword }
}
